// Qt otherwise advances animations by the primary screen's frame interval,
// which runs them too fast and unevenly on a higher refresh rate monitor.
//@ pragma Env QSG_USE_SIMPLE_ANIMATION_DRIVER=1
// Qt's default subpixel text antialiasing leaves colour fringes on the text.
//@ pragma Env QSG_DISTANCEFIELD_ANTIALIASING=gray
import QtQuick
import QtQuick.Controls
import QtQuick.Shapes
import Quickshell
import Quickshell.Io
import Quickshell.Wayland
import Quickshell.Widgets
import Quickshell.Hyprland
import "rofi-search.js" as RofiSearch

ShellRoot {
    id: root

    Config { id: config }
    Theme { id: theme; overrides: config.colors; palettePath: config.palette }
    FontLoader { id: bundledFont; source: "fonts/Geist.ttf" }
    // The bundled Geist unless config.json names another family.
    readonly property string fontFamily: config.fontFamily || bundledFont.name

    property bool opened: Quickshell.env("APPLESEARCH_HIDDEN") !== "1"
    // Keyboard focus stays on the panel until the Escape key that closed it is released,
    // so neither the pressed key nor its release leaks to the app behind it.
    property bool escapeHeld: false
    property var results: []
    property int selected: 0
    property bool selectionExplicit: false
    property var hoverPosition: null
    // Lines piped to launch.sh, which waits at menuResult for the one picked, dmenu style.
    property var menuEntries: []
    property string menuResult: ""
    readonly property bool menuMode: menuEntries.length > 0
    // Typing ! first turns the field into a shell command to run, not an application to find.
    // The ! itself is not kept in the field; Backspace in the empty field leaves the mode.
    property bool shellMode: false
    // A query whose first word is one of config.shellCommands, such as "reboot" or "pkill firefox",
    // turns it on too, keeping the word. It goes off again once the word is no longer one of them.
    property bool shellDetected: false
    // Enabled automatically when yt-dlp is installed on the user's PATH.
    property bool ytdlpAvailable: false
    property real lastYtdlpProbe: 0
    property string downloadUrl: ""
    // "", "pending", "downloading", "ready", "unsupported", "error"
    property string downloadState: ""
    property real downloadProgress: -1
    property string downloadTitle: ""
    property string downloadFile: ""
    property string downloadThumb: ""
    property int downloadJobId: 0
    property var downloadProcess: null
    // Keeps the ItemGrabResult alive so Drag.imageSource remains valid while dragging.
    property var downloadDragGrab: null
    property bool draggingVideo: false
    property bool grabSuspended: false
    readonly property bool downloadMode: ytdlpAvailable && !menuMode && !shellMode
        && downloadUrl.length > 0 && downloadState !== "unsupported"
    readonly property bool titleShown: downloadMode && downloadTitle.length > 0
    onTitleShownChanged: if (titleShown) input.selectAll()
    // A menu of copied images opens transparent until the thumbnails in view have loaded, so they
    // are in place when the card appears instead of replacing their icons in front of the user.
    property bool menuHeld: false
    property real menuHeldSince: 0
    // A menu replacing the one on screen waits here while its thumbnails load, then swaps in whole.
    property var pendingMenu: null
    property real pendingSince: 0
    // The entries whose thumbnails are being loaded for it.
    property var preloadEntries: []
    property var targetScreen: Quickshell.screens[0]
    // Hyprland reports its monitors a few milliseconds after the panel starts, so a cold
    // start does not know the focused one yet. The panel stays unmapped until a screen is
    // chosen, which waits for Hyprland for at most 300 ms, instead of opening on the first.
    property bool screenPending: true
    // A closed panel keeps its window mapped, drawing nothing and taking no input, so opening
    // only asks for keyboard focus. A new window gets none until its first frame is on screen,
    // and keys typed until then went to the app below. A fullscreen window has its monitor to
    // itself, where Hyprland can scan it out directly, so the window goes while one is focused.
    readonly property bool keepMapped: !(Hyprland.focusedMonitor?.activeWorkspace?.hasFullscreen ?? false)
    readonly property string namespace: Quickshell.env("APPLESEARCH_NAMESPACE") || "aial"
    readonly property string ctlPath: Quickshell.env("APPLESEARCH_CTL")
    property int ctlSeenOffset: 0
    readonly property string directory: Quickshell.env("APPLESEARCH_SOURCE_DIR") || decodeURIComponent(Qt.resolvedUrl(".").toString().replace(/^file:\/\//, "").replace(/\/$/, ""))
    readonly property string launcherBin: Quickshell.env("APPLESEARCH_BIN") || (directory + "/launch.sh")
    // A menu has no search field, so its lines start at the top of the card.
    readonly property int searchHeight: menuMode ? 0 : 72
    // The rows set in the config fit; a longer list scrolls. Without results only the search row shows.
    readonly property int resultsHeight: results.length ? Math.min(results.length, config.rows) * 62 + 16 : 0
    readonly property bool isHyprland: Quickshell.env("HYPRLAND_INSTANCE_SIGNATURE").length > 0
    // Result names stay dimmer until selected, then move toward white (black on light palettes).
    readonly property color titleColor: Qt.alpha(theme.base05, 0.8)
    readonly property color selectedTitleColor: Qt.tint(theme.base05, theme.dark ? "#80ffffff" : "#80000000")
    readonly property color fullSelectedTitleColor: Qt.tint(titleColor, selectedTitleColor)
    onOpenedChanged: hoverPosition = null

    // Apps are searched as in wave-launcher: the same entries, its port of
    // rofi's drun matching and order, and its default settings.
    property int appReloadCounter: 0
    property var iconUrlCache: ({})
    Connections {
        target: DesktopEntries
        function onApplicationsChanged() {
            root.iconUrlCache = ({});
            root.appReloadCounter++;
        }
    }
    readonly property var applications: {
        root.appReloadCounter;
        let entries = Array.from(DesktopEntries.applications.values);
        let seen = {};
        let unique = [];
        for (let i = 0; i < entries.length; i++) {
            let entry = entries[i];
            if (entry.noDisplay || seen[entry.id])
                continue;
            seen[entry.id] = true;
            unique.push(entry);
        }
        return unique;
    }
    readonly property var preparedApplications: RofiSearch.indexApplications(
        applications.map(entry => RofiSearch.prepareApplication(entry)))
    // Apps installed or removed while a query is open update its results.
    onPreparedApplicationsChanged: if (!menuMode) matchApps()

    // Launches are recorded in rofi's drun history format, which lists recently
    // launched apps first. Panels in other namespaces share the file.
    property var drunHistory: ({})
    property string drunCacheText: ""
    FileView {
        id: drunCache
        path: (Quickshell.env("XDG_CACHE_HOME") || Quickshell.env("HOME") + "/.cache") + "/applesearch.druncache"
        blockLoading: true
        watchChanges: true
        printErrors: false
        onLoaded: {
            let content = text();
            if (content === root.drunCacheText)
                return;
            root.drunCacheText = content;
            root.drunHistory = RofiSearch.parseDrunHistory(content);
        }
        onFileChanged: reload()
    }

    // Precomputed regexes reused across keystrokes and clipboard lines.
    readonly property var reCalcDigit: /\d/
    readonly property var reCalcOp: /[-+*\/^%!]/
    readonly property var reUrl: /^https?:\/\/[^\s/$.?#].\S*$/i
    readonly property var reTwitterUrl: /^https?:\/\/([^/]*\.)?(x|twitter|vxtwitter|fxtwitter|fixupx)\.com\//i
    readonly property var rePasswordShape: /^\S{8,64}$/
    readonly property var rePasswordSkip: /^[~.]|@.+\.[a-z]{2,}$|\.[a-z]{2,4}$/i
    readonly property var rePasswordLower: /[a-z]/
    readonly property var rePasswordUpper: /[A-Z]/
    readonly property var rePasswordSymbol: /[^a-zA-Z\d]/
    readonly property var reDigitsOnly: /^\d+$/
    readonly property var reCliphistImage: /^\[\[ binary data .* \d+x\d+ \]\]$/
    readonly property var reCliphistSize: /^\[\[ binary data (.*) \S+ \d+x\d+ \]\]$/

    readonly property var calcResult: menuMode || shellMode || downloadMode ? null : calculate(input.text)
    readonly property var effectiveSearchOptions: Object.assign({
        drunHistory: config.historyEnabled ? drunHistory : ({}),
        useDrunHistory: config.historyEnabled,
        returnResults: true
    }, config.searchOptions)

    function searchApplications(text) {
        if (text.trim().length === 0)
            return [];
        // rofi-search.js still lets the history order name matches, so it gets none when it is off.
        return RofiSearch.search(text, preparedApplications, effectiveSearchOptions);
    }

    function firstWordOf(text) {
        let len = text.length;
        for (let i = 0; i < len; i++) {
            if (text.charCodeAt(i) <= 32)
                return text.slice(0, i);
        }
        return text;
    }

    function startsWithDigit(text) {
        let len = text.length;
        for (let i = 0; i < len; i++) {
            let c = text.charCodeAt(i);
            if (c <= 32)
                continue;
            return c >= 48 && c <= 57;
        }
        return false;
    }

    // The value of an arithmetic query like "2+2" or "(3+4)*2^3", shown after it as "=4". Null when
    // the text is not an expression with at least one operator. Parsed by hand rather than eval'd.
    function calculate(text) {
        if (!text || text.length < 2)
            return null;
        let hasDigit = false;
        let hasOp = false;
        for (let i = 0; i < text.length; i++) {
            let c = text.charCodeAt(i);
            if (c >= 48 && c <= 57)
                hasDigit = true;
            else if (c === 43 || c === 45 || c === 42 || c === 47 || c === 94 || c === 37 || c === 33)
                hasOp = true;
            if (hasDigit && hasOp)
                break;
        }
        if (!hasDigit || !hasOp)
            return null;
        let tokens = text.replace(/\s+/g, "").replace(/[×x]/g, "*").replace(/÷/g, "/").replace(/,/g, ".")
                         .match(/\d+\.?\d*|\.\d+|[-+*\/^%!()]|./g);
        if (!tokens)
            return null;
        let at = 0;
        let fail = false;
        function primary() {
            let token = tokens[at++];
            if (token === "(") {
                let value = sum();
                if (tokens[at++] !== ")")
                    fail = true;
                return value;
            }
            if (token === "-") return -power();
            if (token === "+") return power();
            if (token !== undefined && /^(\d|\.\d)/.test(token)) return parseFloat(token);
            fail = true;
            return 0;
        }
        // n! for a whole n from 0 to 170, the last whose factorial fits in a double.
        function postfix() {
            let value = primary();
            while (tokens[at] === "!") {
                at++;
                if (!Number.isInteger(value) || value < 0 || value > 170) {
                    fail = true;
                    return 0;
                }
                let result = 1;
                for (let i = 2; i <= value; i++)
                    result *= i;
                value = result;
            }
            return value;
        }
        function power() {
            let base = postfix();
            if (tokens[at] === "^") {
                at++;
                return Math.pow(base, power());
            }
            return base;
        }
        function product() {
            let value = power();
            while (tokens[at] === "*" || tokens[at] === "/" || tokens[at] === "%") {
                let op = tokens[at++];
                let right = power();
                value = op === "*" ? value * right : op === "/" ? value / right : value % right;
            }
            return value;
        }
        function sum() {
            let value = product();
            while (tokens[at] === "+" || tokens[at] === "-") {
                let op = tokens[at++];
                let right = product();
                value = op === "+" ? value + right : value - right;
            }
            return value;
        }
        let value = sum();
        if (fail || at !== tokens.length || !isFinite(value))
            return null;
        return String(parseFloat(value.toPrecision(12)));
    }

    function extractUrl(text) {
        if (text.length < 10 || text.indexOf("://") === -1)
            return "";
        let trimmed = text.trim();
        return reUrl.test(trimmed) ? trimmed : "";
    }

    function probeYtdlp(force) {
        let now = Date.now();
        if (!force && (ytdlpAvailable || (lastYtdlpProbe > 0 && now - lastYtdlpProbe < 30000)))
            return;
        lastYtdlpProbe = now;
        if (!ytdlpProbe.running)
            ytdlpProbe.running = true;
    }

    function stopDownloadProcess() {
        downloadDelay.stop();
        downloadJobId++;
        if (downloadProcess) {
            let proc = downloadProcess;
            downloadProcess = null;
            if (proc.running)
                proc.running = false;
            else
                proc.destroy();
        }
    }

    function clearDownload() {
        stopDownloadProcess();
        downloadUrl = "";
        downloadState = "";
        downloadProgress = -1;
        downloadTitle = "";
        downloadFile = "";
        downloadThumb = "";
        downloadDragGrab = null;
        draggingVideo = false;
        grabSuspended = false;
        grabResumeTimer.stop();
    }

    function updateDownload(text) {
        let rawUrl = !menuMode && !shellMode ? extractUrl(text) : "";
        if (rawUrl && !ytdlpAvailable)
            probeYtdlp(true);
        let url = ytdlpAvailable ? rawUrl : "";
        if (!url) {
            if (downloadUrl || downloadState)
                clearDownload();
            return;
        }
        if (url === downloadUrl && (downloadState === "pending" || downloadState === "downloading" || downloadState === "ready"))
            return;
        stopDownloadProcess();
        downloadUrl = url;
        downloadState = "pending";
        downloadProgress = -1;
        downloadTitle = "";
        downloadFile = "";
        downloadThumb = "";
        downloadDragGrab = null;
        downloadDelay.restart();
    }

    function cleanDownloadTitle(extractor, uploader, title, url) {
        let result = (title || "").trim();
        let lowerExt = (extractor || "").toLowerCase();
        let isTwitter = lowerExt.startsWith("twitter")
            || reTwitterUrl.test(url || "");
        if (isTwitter && result) {
            let stripped = "";
            if (uploader && result.startsWith(uploader + " - ")) {
                stripped = result.slice(uploader.length + 3);
            } else {
                let sep = result.indexOf(" - ");
                if (sep > 0)
                    stripped = result.slice(sep + 3);
            }
            stripped = stripped.replace(/\s+https?:\/\/t\.co\/\S+\s*$/i, "").trim();
            if (stripped)
                result = stripped;
        }
        return result;
    }

    function startDownload() {
        if (!downloadUrl || downloadState !== "pending")
            return;
        downloadState = "downloading";
        downloadProgress = -1;
        let job = ++downloadJobId;
        let cmd = [launcherBin, "--download"];
        if (config.downloadDirectory)
            cmd.push("--directory", config.downloadDirectory);
        cmd.push("--", downloadUrl);
        let proc = downloadProcessComponent.createObject(root, {
            jobId: job,
            command: cmd
        });
        downloadProcess = proc;
        proc.running = true;
    }

    function matchApps() {
        // A shell command, media download, or arithmetic query stays in the bar with no result rows.
        if (shellMode || downloadMode || (!menuMode && (startsWithDigit(input.text) || calcResult !== null))) {
            results = [];
            selected = 0;
            selectionExplicit = false;
            return;
        }
        // A row picked with the keys or pointer stays selected if it is still listed.
        let previous = selectionExplicit && selected >= 0 && selected < results.length ? results[selected].id : "";
        results = searchApplications(input.text);
        let same = previous ? results.findIndex(result => result.id === previous) : -1;
        selected = Math.max(0, same);
        selectionExplicit = same >= 0;
    }

    function launch(entry) {
        hidePanel();
        // launch.sh starts the app in its own systemd unit, with the session's
        // environment rather than Quickshell's, and in a terminal if it asks for one.
        let options = entry.runInTerminal ? ["--terminal"] : [];
        if (entry.workingDirectory)
            options.push("--directory", entry.workingDirectory);
        Quickshell.execDetached([launcherBin, "--run", ...options, "--", ...Array.from(entry.command)]);
        if (config.historyEnabled) {
            let history = RofiSearch.recordDrunLaunch(drunCacheText, entry.id, config.historySize);
            drunCacheText = history;
            drunHistory = RofiSearch.parseDrunHistory(history);
            drunCache.setText(history);
        }
    }

    function runShell(command) {
        hidePanel();
        // Like an app, in its own systemd unit with the session's environment.
        Quickshell.execDetached([launcherBin, "--run", "--", "sh", "-c", command]);
    }

    // The screen the panel opens on: the focused monitor's, once Hyprland has told us it.
    function chooseScreen() {
        if (isHyprland && !Hyprland.focusedMonitor) {
            screenPending = true;
            monitorTimer.restart();
            return;
        }
        monitorTimer.stop();
        targetScreen = Quickshell.screens.find(s => s.name === Hyprland.focusedMonitor?.name) || Quickshell.screens[0];
        screenPending = false;
    }

    function showPanel() {
        escapeHeld = false;
        escapeTimer.stop();
        if (menuMode) {
            // A search replaces a menu, even one still fading out.
            answerMenu(null);
            answerPending();
            resetPanel();
        }
        if (panel.shown) {
            // Reopening during the close fade reverses it and keeps the query. A
            // launch that closed the panel may have reordered its results.
            matchApps();
        } else {
            chooseScreen();
            clearDownload();
            shellMode = false;
            shellDetected = false;
            input.text = "";
            results = [];
            selected = 0;
            selectionExplicit = false;
            presence.velocity = 0;
            presence.value = 0;
        }
        // The field takes the keys as soon as the window has keyboard focus.
        if (!menuMode)
            input.forceActiveFocus();
        panel.fade = 1;
        opened = true;
        focusTimer.restart();
        // Refresh config/theme asynchronously after presenting the frame so open has zero I/O stall.
        Qt.callLater(() => {
            config.refresh();
            theme.refresh();
            probeYtdlp(false);
        });
    }

    function releaseEscape() {
        if (!escapeHeld)
            return;
        escapeHeld = false;
        escapeTimer.stop();
        if (!opened)
            grab.active = false;
    }

    function hidePanel(holdEscape) {
        // Hiding without picking a line cancels a menu.
        answerMenu(null);
        answerPending();
        if (downloadState === "pending" || downloadState === "downloading")
            clearDownload();
        // Closing with Escape fades the card out at once, while holding keyboard
        // focus until the key is released so it does not leak to the app behind.
        escapeHeld = Boolean(holdEscape);
        if (escapeHeld) {
            navigation.forceActiveFocus();
            escapeTimer.restart();
        } else {
            escapeTimer.stop();
            grab.active = false;
        }
        grabSuspended = false;
        grabResumeTimer.stop();
        opened = false;
        menuHeld = false;
        panel.fade = 0;
        focusTimer.stop();
    }

    // Runs once the close animation has hidden the window.
    function resetPanel() {
        menuHeld = false;
        menuEntries = [];
        clearDownload();
        shellMode = false;
        shellDetected = false;
        input.text = "";
        // A menu's text is always empty, so clearing it leaves the lines.
        results = [];
    }

    // A menu has no search: it lists the lines in their order, so clipboard
    // history stays newest first.
    function showMenu(lines, result, images, imageCache) {
        // The rows are all built at once, so a huge input lists only its first 100 lines.
        let count = Math.min(lines.length, 100);
        let entries = new Array(count);
        for (let i = 0; i < count; i++)
            entries[i] = menuEntry(lines[i], images, imageCache);
        // A newer menu replaces one still waiting to replace the one on screen.
        answerPending();
        if (opened && menuMode && entries.slice(0, config.rows).some(entry => entry.image)) {
            // Its thumbnails are in new files, so the rows would show empty slots while they
            // load again. The menu stays as it is until they have, and the rows change in one step.
            pendingMenu = {entries: entries, result: result};
            preloadEntries = entries.slice(0, config.rows);
            pendingSince = Date.now();
            Qt.callLater(checkPendingMenuReady);
            return;
        }
        openMenu(entries, result);
    }

    function openMenu(entries, result) {
        // A menu replacing one already on screen has nothing to wait for.
        let fresh = !panel.shown;
        // Replaces a search, or a menu still waiting for its answer.
        showPanel();
        clearDownload();
        shellMode = false;
        shellDetected = false;
        input.text = "";
        menuResult = result;
        menuEntries = entries;
        results = menuEntries;
        selected = 0;
        selectionExplicit = false;
        hoverPosition = null;
        menuHeld = fresh && menuEntries.slice(0, config.rows).some(entry => entry.image);
        menuHeldSince = Date.now();
        navigation.forceActiveFocus();
        if (menuHeld)
            Qt.callLater(checkMenuReady);
    }

    function checkMenuReady() {
        if (menuHeld && !thumbnailsPending())
            releaseMenu();
    }

    function checkPendingMenuReady() {
        if (pendingMenu !== null && !preloading())
            applyPendingMenu();
    }

    function applyPendingMenu() {
        let next = pendingMenu;
        // Cleared before opening, which would cancel it, but the thumbnails stay loaded until the rows are built.
        pendingMenu = null;
        openMenu(next.entries, next.result);
        preloadEntries = [];
    }

    // Cancels the menu waiting to replace the one on screen, which its launch.sh is waiting on.
    function answerPending() {
        if (!pendingMenu)
            return;
        let file = menuFile.createObject(root, {path: pendingMenu.result, preload: false});
        file.setText("cancelled\n");
        file.destroy();
        pendingMenu = null;
        preloadEntries = [];
    }

    // Whether the thumbnails of the menu waiting to replace this one are still loading.
    function preloading() {
        for (let i = 0; i < preload.count; ++i) {
            let image = preload.itemAt(i);
            if (image && image.status === Image.Loading)
                return true;
        }
        return false;
    }

    // Whether an image in the rows shown is still loading.
    function thumbnailsPending() {
        for (let i = 0; i < rows.count; ++i) {
            let row = rows.itemAt(i);
            if (row && row.active && row.thumbnailPending)
                return true;
        }
        return false;
    }

    function releaseMenu() {
        menuHeld = false;
        // Start both fade-in and vertical expansion from here so the open animation never plays invisibly.
        expansion.velocity = 0;
        expansion.value = Math.min(72, expansion.target);
        presence.velocity = 0;
        presence.value = 0;
    }

    // A copied line that looks like a password: one word of 8 to 64 characters with a digit and at least
    // three of lowercase, uppercase, digits and symbols. Anything made only of words (a repo name like
    // "user/some-repo", a file name with an extension, a hyphenated phrase) or shaped like a URL, path or address is not.
    function looksLikePassword(text) {
        if (!rePasswordShape.test(text) || !reCalcDigit.test(text) || text.indexOf("/") !== -1 || rePasswordSkip.test(text))
            return false;
        let classes = 1; // digit already matched
        if (rePasswordLower.test(text)) classes++;
        if (rePasswordUpper.test(text)) classes++;
        if (rePasswordSymbol.test(text)) classes++;
        return classes >= 3;
    }

    // Like rofi -display-columns 2, a line shows the column after its first
    // tab, so cliphist's "id<TAB>preview" lines show just the preview.
    function menuEntry(line, images, imageCache) {
        let tabAt = line.indexOf("\t");
        let secondTab = tabAt >= 0 ? line.indexOf("\t", tabAt + 1) : -1;
        let col0 = tabAt >= 0 ? line.slice(0, tabAt) : line;
        let title = tabAt >= 0 ? (secondTab >= 0 ? line.slice(tabAt + 1, secondTab) : line.slice(tabAt + 1)) : line;
        // cliphist lists a copied image as "id<TAB>[[ binary data 2 MiB png 1920x1080 ]]".
        // launch.sh decodes it into the images folder, in a file named by its id.
        let image = tabAt > 0 && secondTab === -1 && reDigitsOnly.test(col0) && reCliphistImage.test(title);
        // It is listed as "Image 2 MiB"; the line itself still goes back to launch.sh unchanged.
        let size = image ? reCliphistSize.exec(title) : null;
        // A password is listed as round dots, one per character up to 12; the line still goes back unchanged.
        let trimmedTitle = image ? "" : title.trim();
        let hidden = !image && looksLikePassword(trimmedTitle);
        // Prefer the stable cache path when available so Qt's QPixmapCache hits across menu opens.
        let imageUrl = "";
        if (image) {
            if (imageCache) {
                let meta = title.slice(15, -3).replace(/[^a-zA-Z0-9_.-]/g, "_");
                imageUrl = fileUrl(imageCache + "/" + col0 + "-" + meta);
            } else if (images) {
                imageUrl = fileUrl(images + "/" + col0);
            }
        }
        return {title: hidden ? "" : size ? "Image " + size[1] : title, dots: hidden ? Math.min(12, trimmedTitle.length) : 0, kind: "line", line: line, icon: image ? "image-x-generic" : "text-x-generic",
                image: imageUrl};
    }

    // Tells launch.sh which line was picked, once; null cancels the menu.
    function answerMenu(line) {
        if (!menuResult)
            return;
        let file = menuFile.createObject(root, {path: menuResult, preload: false});
        file.setText(line === null ? "cancelled\n" : "selected\n" + line + "\n");
        file.destroy();
        menuResult = "";
    }

    function activate() {
        if (shellMode) {
            let command = input.text.trim();
            if (command)
                runShell(command);
            return;
        }
        if (downloadMode) {
            if (!draggingVideo && downloadState === "ready" && downloadFile) {
                let file = downloadFile;
                hidePanel();
                Quickshell.execDetached([launcherBin, "--run", "--", "xdg-open", file]);
            }
            return;
        }
        if (!results.length || selected < 0 || selected >= results.length)
            return;
        if (menuMode) {
            answerMenu(results[selected].line);
            hidePanel();
        } else {
            launch(results[selected].entry);
        }
    }

    function fileUrl(path) {
        return "file://" + encodeURI(path).replace(/#/g, "%23").replace(/\?/g, "%3F");
    }

    function iconUrl(result) {
        if (!result)
            return "";
        let fallback = result.kind === "app" ? "application-x-executable" : "text-x-generic";
        let icon = result.icon || fallback;
        let key = icon + "\x00" + fallback;
        let cached = iconUrlCache[key];
        if (cached !== undefined)
            return cached;
        let url = icon.startsWith("/") ? fileUrl(icon) : Quickshell.iconPath(icon, fallback);
        iconUrlCache[key] = url;
        return url;
    }

    function selectResult(index) {
        selected = index;
        selectionExplicit = true;
    }

    function hoverResult(index, position) {
        // Delegates also receive hover events when results appear or reorder.
        // Only actual movement in window coordinates should change selection.
        let previous = hoverPosition;
        hoverPosition = position;
        if (previous && (previous.x !== position.x || previous.y !== position.y))
            selectResult(index);
    }

    function readFirstLines(text, maxLines) {
        let lines = [];
        let start = 0;
        let len = text.length;
        while (start < len && lines.length < maxLines) {
            let nl = text.indexOf("\n", start);
            if (nl === -1) {
                let end = len > start && text.charCodeAt(len - 1) === 13 ? len - 1 : len;
                lines.push(text.slice(start, end));
                break;
            }
            let end = nl > start && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
            lines.push(text.slice(start, end));
            start = nl + 1;
        }
        return lines;
    }

    function handleShowMenu(linesPath, resultPath, imagesPath, imageCachePath) {
        if (root.opened && root.menuMode) {
            // Asking for a menu while one is open closes it, as its keybind toggles it. The
            // request is cancelled too, so its launch.sh exits instead of waiting for a pick.
            let cancelled = menuFile.createObject(root, {path: resultPath, preload: false});
            cancelled.setText("cancelled\n");
            cancelled.destroy();
            root.hidePanel();
            return Quickshell.processId;
        }
        let file = menuFile.createObject(root, {path: linesPath});
        let lines = root.readFirstLines(file.text(), 100);
        file.destroy();
        root.showMenu(lines, resultPath, imagesPath, imageCachePath || "");
        return Quickshell.processId;
    }

    function dispatchFastCtl(line) {
        if (line === "toggle") {
            if (root.opened) root.hidePanel(); else root.showPanel();
        } else if (line === "present") {
            root.showPanel();
        } else if (line === "hide") {
            root.hidePanel();
        } else if (line === "quit") {
            Qt.quit();
        } else if (line.startsWith("menu\t")) {
            let parts = line.split("\t");
            if (parts.length >= 4)
                root.handleShowMenu(parts[1], parts[2], parts[3], parts[4] || "");
        }
    }

    // Fast inotify control channel written by aial/launch.sh to bypass ~32 ms qs ipc startup.
    FileView {
        id: fastCtl
        path: root.ctlPath
        watchChanges: false
        blockLoading: true
        blockAllReads: true
        blockWrites: true
        atomicWrites: false
        printErrors: false
        onFileChanged: reload()
        onLoaded: {
            let content = text();
            if (content.length <= root.ctlSeenOffset)
                return;
            let pos = root.ctlSeenOffset;
            while (pos < content.length) {
                let nl = content.indexOf("\n", pos);
                if (nl === -1)
                    break;
                let line = content.slice(pos, nl);
                pos = nl + 1;
                if (line.length > 0)
                    root.dispatchFastCtl(line);
            }
            root.ctlSeenOffset = pos;
        }
    }

    Component.onCompleted: {
        drunCacheText = drunCache.text();
        drunHistory = RofiSearch.parseDrunHistory(drunCacheText);
        drunCache.blockLoading = false;
        if (ctlPath) {
            let header = "ready\t" + Quickshell.processId + "\n";
            root.ctlSeenOffset = header.length;
            fastCtl.setText(header);
            fastCtl.watchChanges = true;
        }
        probeYtdlp(true);
        chooseScreen();
        if (opened) {
            presence.value = 0;
            focusTimer.start();
        }
    }

    // A longer list scrolls to keep the selected one in view.
    onSelectedChanged: {
        let top = Math.min(Math.max(scroll.target, (selected - config.rows + 1) * 62), selected * 62);
        scroll.target = Math.max(0, Math.min(top, (results.length - config.rows) * 62));
    }
    onResultsChanged: {
        scroll.target = 0;
        scroll.settle();
    }

    // launch.sh hands a menu its lines in one file and waits for the answer in
    // another. Each file gets a new FileView: after a path change, one still
    // returns the last file's text and skips writing text it wrote before.
    Component {
        id: menuFile
        FileView { blockLoading: true; blockWrites: true; atomicWrites: true; printErrors: false }
    }

    Process {
        id: ytdlpProbe
        command: ["sh", "-c", "command -v yt-dlp >/dev/null 2>&1"]
        onExited: exitCode => {
            let available = exitCode === 0;
            root.ytdlpAvailable = available;
            if (available && input.text.length > 0 && !root.downloadUrl) {
                root.updateDownload(input.text);
                root.matchApps();
            } else if (!available && (root.downloadUrl || root.downloadState)) {
                root.clearDownload();
                root.matchApps();
            }
        }
    }

    Timer {
        id: downloadDelay
        interval: 150
        onTriggered: root.startDownload()
    }

    Component {
        id: downloadProcessComponent
        Process {
            id: proc
            property int jobId: 0
            stdout: SplitParser {
                onRead: data => {
                    if (proc.jobId !== root.downloadJobId)
                        return;
                    let line = data.trim();
                    if (line.startsWith("AIAL_META ")) {
                        let parts = line.slice(10).split("\t");
                        let extractor = parts[0] || "";
                        let uploader = parts[1] || "";
                        let rawTitle = parts.slice(2).join("\t");
                        root.downloadTitle = root.cleanDownloadTitle(extractor, uploader, rawTitle, root.downloadUrl);
                    } else if (line.startsWith("AIAL_TITLE ")) {
                        root.downloadTitle = root.cleanDownloadTitle("", "", line.slice(11), root.downloadUrl);
                    } else if (line.startsWith("AIAL_PROGRESS ")) {
                        let raw = line.slice(14).trim();
                        if (raw === "merging") {
                            root.downloadProgress = 1;
                        } else {
                            let pct = parseFloat(raw.replace("%", ""));
                            if (isFinite(pct) && pct >= 0 && pct <= 100)
                                root.downloadProgress = pct / 100;
                        }
                    } else if (line.startsWith("AIAL_THUMB ")) {
                        root.downloadThumb = line.slice(11).trim();
                    } else if (line.startsWith("AIAL_FILE ")) {
                        root.downloadFile = line.slice(10).trim();
                    }
                }
            }
            onExited: exitCode => {
                if (root.downloadProcess === proc)
                    root.downloadProcess = null;
                if (proc.jobId === root.downloadJobId && root.downloadState === "downloading") {
                    if (exitCode === 0 && root.downloadFile) {
                        if (!root.downloadTitle) {
                            let name = root.downloadFile.split("/").pop() || "";
                            root.downloadTitle = name.replace(/\.[^.]+$/, "") || name;
                        }
                        root.downloadProgress = 1;
                        root.downloadState = "ready";
                    } else if (exitCode === 3) {
                        root.downloadState = "unsupported";
                        root.matchApps();
                    } else {
                        root.downloadState = "error";
                    }
                }
                proc.destroy();
            }
        }
    }

    IpcHandler {
        target: "spotlight"
        function toggle(): void { if (root.opened) root.hidePanel(); else root.showPanel(); }
        function present(): void { root.showPanel(); }
        function hide(): void { root.hidePanel(); }
        function quit(): void { Qt.quit(); }
        function processId(): int { return Quickshell.processId; }
        function search(query: string): void {
            if (!root.opened || root.menuMode)
                root.showPanel();
            input.text = query;
        }
        // Returns this process ID, which launch.sh watches in case the
        // instance stops before answering.
        function showMenu(linesPath: string, resultPath: string, imagesPath: string): int {
            return root.handleShowMenu(linesPath, resultPath, imagesPath);
        }
        function state(): string {
            return JSON.stringify({visible: root.opened, query: input.text, apps: root.applications.length,
                                   results: root.results.map(result => ({id: result.id, title: result.title, kind: result.kind,
                                                                         icon: result.icon, line: result.line,
                                                                         image: result.image})),
                                   selected: root.selected, menu: root.menuMode, shell: root.shellMode, scroll: scroll.target,
                                   download: {available: root.ytdlpAvailable, active: root.downloadMode,
                                              state: root.downloadState, progress: root.downloadProgress,
                                              title: root.downloadTitle, file: root.downloadFile, thumb: root.downloadThumb},
                                   height: card.height + 36, surfaceHeight: panel.height,
                                   screen: panel.screen.name, namespace: root.namespace,
                                   font: {family: root.fontFamily, ready: bundledFont.status === FontLoader.Ready},
                                   theme: {source: theme.path, base00: theme.base00.toString(),
                                           base05: theme.base05.toString(), accent: theme.base0D.toString(), dark: theme.dark},
                                   config: {source: config.path, opacity: config.opacity, cornerRadius: config.cornerRadius,
                                            borderOpacity: config.borderOpacity, width: config.width, topOffset: config.topOffset,
                                            rows: config.rows, placeholder: config.placeholder,
                                            font: {family: config.fontFamily, size: config.fontSize, searchSize: config.searchFontSize},
                                            search: config.searchOptions,
                                            history: {enable: config.historyEnabled, size: config.historySize},
                                            download: {directory: config.downloadDirectory}}});
        }
    }

    // Fallback timeout if a huge image takes too long; normal release happens immediately on Image.Ready.
    Timer {
        interval: 300
        repeat: false
        running: root.menuHeld
        onTriggered: if (root.menuHeld) root.releaseMenu()
    }

    Timer {
        interval: 300
        repeat: false
        running: root.pendingMenu !== null
        onTriggered: if (root.pendingMenu !== null) root.applyPendingMenu()
    }

    // Nix may replace a config or palette symlink without changing the watched target.
    Timer { interval: 2000; repeat: true; running: root.opened; onTriggered: { config.refresh(); theme.refresh(); } }
    Timer {
        id: monitorTimer
        interval: 300
        onTriggered: {
            root.targetScreen = Quickshell.screens[0];
            root.screenPending = false;
            if (root.opened)
                focusTimer.restart();
        }
    }
    Connections {
        target: Hyprland
        function onFocusedMonitorChanged() {
            // A closed panel moves to the focused monitor ahead of opening there.
            if (!root.screenPending) {
                if (!panel.shown && !root.escapeHeld)
                    root.chooseScreen();
                return;
            }
            root.chooseScreen();
            if (root.opened)
                focusTimer.restart();
        }
    }
    Timer {
        id: focusTimer
        interval: 30
        onTriggered: {
            (root.menuMode ? navigation : input).forceActiveFocus();
            if (root.isHyprland && !panel.videoPressed && !root.draggingVideo) {
                root.grabSuspended = false;
                grab.active = true;
            }
        }
    }
    Timer {
        id: grabResumeTimer
        interval: 50
        onTriggered: {
            if (root.opened && root.isHyprland && !panel.videoPressed && !root.draggingVideo) {
                root.grabSuspended = false;
                grab.active = true;
            }
        }
    }
    // Fallback in case the Escape release event never arrives, so focus cannot stay held.
    Timer {
        id: escapeTimer
        interval: 750
        onTriggered: root.releaseEscape()
    }

    PanelWindow {
        id: panel
        screen: root.targetScreen
        // Open, or fading out after closing.
        readonly property bool shown: !root.screenPending && (root.opened || fade > 0)
        visible: shown || (!root.screenPending && (root.escapeHeld || root.keepMapped))
        onShownChanged: if (!shown) root.resetPanel()
        // Closing fades the card out in place; reopening fades it back in.
        property real fade: root.opened ? 1 : 0
        Behavior on fade {
            // A fresh open sets it while hidden, leaving that fade to the pop.
            enabled: panel.shown
            NumberAnimation { duration: 120; easing.type: Easing.OutQuad }
        }
        color: "transparent"
        anchors.top: true
        margins.top: Math.min(Math.round(screen.height * config.topOffset), Math.max(0, screen.height - openHeight))
        readonly property int sidePad: 36
        readonly property int cardWidth: Math.min(config.width, screen.width - 48) - 32
        readonly property int openWidth: cardWidth + 2 * sidePad
        // The surface keeps one size while open; only the card inside it animates.
        readonly property int openHeight: Math.min(72 + config.rows * 62 + 16 + 36, screen.height)
        // A closed panel shrinks to a pixel, leaving Hyprland no area to blur behind it.
        implicitWidth: shown ? openWidth : 1
        implicitHeight: shown ? openHeight : 1
        // Clicks pass through as soon as the panel starts closing.
        mask: Region { item: root.opened ? card : null; radius: card.radius }
        exclusionMode: ExclusionMode.Ignore
        WlrLayershell.namespace: root.namespace
        WlrLayershell.layer: WlrLayer.Overlay
        // Suspend HyprlandFocusGrab only while pressing/dragging the finished video (never on hover)
        // so moving the mouse never closes the panel, while Wayland start_drag still drops cleanly.
        readonly property bool videoPressed: videoTile.visible && (videoTilePress.active || videoTitlePress.active)
        onVideoPressedChanged: {
            if (!root.opened || !root.isHyprland)
                return;
            if (videoPressed) {
                grabResumeTimer.stop();
                root.grabSuspended = true;
                grab.active = false;
            } else if (!root.draggingVideo) {
                grabResumeTimer.restart();
            }
        }
        WlrLayershell.keyboardFocus: root.escapeHeld ? WlrKeyboardFocus.Exclusive
            : !root.opened ? WlrKeyboardFocus.None
            : (panel.videoPressed || root.draggingVideo) ? WlrKeyboardFocus.OnDemand
            : WlrKeyboardFocus.Exclusive

        HyprlandFocusGrab {
            id: grab
            windows: [panel]
            onCleared: {
                root.releaseEscape();
                if (root.opened && !root.draggingVideo && !root.grabSuspended)
                    root.hidePanel();
            }
        }

        // Loads the thumbnails of a menu waiting to replace this one. The rows built afterwards
        // find them in the cache, so they are there at once.
        Item {
            visible: false
            Repeater {
                id: preload
                model: root.preloadEntries
                // Set up as a thumbnail is, so the rows find what it loaded.
                delegate: Image {
                    required property var modelData
                    width: 46; height: 46
                    source: modelData.image
                    sourceSize.width: 46
                    sourceSize.height: 46
                    fillMode: Image.PreserveAspectCrop
                    asynchronous: true
                    onStatusChanged: {
                        if (root.pendingMenu !== null && (status === Image.Ready || status === Image.Error))
                            Qt.callLater(root.checkPendingMenuReady);
                    }
                }
            }
        }

        // A new result count redirects the motion without restarting it.
        Spring {
            id: expansion
            target: Math.min(root.searchHeight + root.resultsHeight, panel.openHeight - 36)
            enabled: panel.shown
        }

        // Opening expands the card slightly on both left and right edges, then shrinks quickly to normal width.
        Spring {
            id: presence
            target: 1
            response: 0.2
            damping: 1
            precision: 0.002
            enabled: panel.shown
        }
        // The search icon turns from a magnifying glass into a shell prompt.
        Spring {
            id: shellIcon
            target: root.shellMode ? 1 : 0
            response: 0.28
            damping: 0.8
            precision: 0.002
            enabled: panel.shown
        }
        // The search icon turns from a magnifying glass into a download arrow for media URLs.
        Spring {
            id: downloadIcon
            target: root.downloadMode ? 1 : 0
            response: 0.28
            damping: 0.8
            precision: 0.002
            enabled: panel.shown
        }
        // The selection highlight glides to the selected row.
        Spring {
            id: selection
            target: root.selected * 62
            response: 0.1
            enabled: panel.shown
        }
        // A long list scrolls with the same motion, so the highlight moves with its row.
        Spring {
            id: scroll
            response: 0.1
            enabled: panel.shown
        }

        // Extra horizontal width on each side while opening, shrinking cleanly to 0 without scaling text.
        readonly property real spawnStretch: root.menuMode ? 0 : 32 * (1 - presence.value)

        // The card's fill and the border Hyprland draws on floating windows (base05 at 0x33
        // alpha, 1 px). Edges that land between pixels shimmer while springs move, so this
        // follows the card's edges snapped to whole device pixels.
        Item {
            id: shape
            readonly property real ratio: Math.max(1, panel.devicePixelRatio)
            function snap(value) { return Math.round(value * ratio) / ratio; }
            readonly property real snapLeft: snap(card.x)
            readonly property real snapTop: snap(card.y)
            readonly property real snapRight: snap(card.x + card.width)
            readonly property real snapBottom: snap(card.y + card.height)
            x: snapLeft
            y: snapTop
            width: snapRight - snapLeft
            height: snapBottom - snapTop
            opacity: card.opacity

            // Stops 1 px inside the edge, so the border is drawn over the desktop like a window's.
            Rectangle {
                anchors.fill: parent
                anchors.margins: 1
                radius: Math.max(0, card.radius - 1)
                color: Qt.alpha(theme.base00, config.opacity)
            }
            Rectangle {
                anchors.fill: parent
                radius: card.radius
                color: "transparent"
                border.width: 1
                border.color: Qt.alpha(theme.base05, config.borderOpacity)
            }
        }

        Rectangle {
            id: card
            x: panel.sidePad - panel.spawnStretch
            y: 12
            width: panel.cardWidth + 2 * panel.spawnStretch
            height: expansion.value
            radius: config.cornerRadius
            color: "transparent"
            opacity: root.menuHeld ? 0 : Math.min(1, presence.value * 2.5) * panel.fade
            clip: true

            Item {
                id: searchRow
                // Keep the search icon and text stationary while the card's left/right edges pull in.
                x: panel.spawnStretch
                width: panel.cardWidth
                height: 72
                visible: !root.menuMode
                // Keep rightReserve constant throughout download mode so text width never shifts mid-swipe.
                readonly property int rightReserve: root.downloadMode ? 96 : 24
                // Sweeps an invisible empty-space fade left-to-right: dissolves the URL ahead of
                // the gap and fades the video title in behind it, with no visible bar or cursor.
                property real titleSwipe: 0
                readonly property bool titleSwiping: root.titleShown && titleSwipe < 1
                NumberAnimation {
                    id: titleSwipeAnim
                    target: searchRow
                    property: "titleSwipe"
                    from: 0
                    to: 1
                    duration: 620
                    easing.type: Easing.InOutCubic
                }
                Connections {
                    target: root
                    function onTitleShownChanged() {
                        titleSwipeAnim.stop();
                        if (root.titleShown && panel.shown) {
                            searchRow.titleSwipe = 0;
                            titleSwipeAnim.start();
                        } else {
                            searchRow.titleSwipe = root.titleShown ? 1 : 0;
                        }
                    }
                }

                Item {
                    x: 24
                    anchors.verticalCenter: parent.verticalCenter
                    width: 23
                    height: 23
                    opacity: 0.65
                    readonly property real altIcon: Math.min(1, shellIcon.value + downloadIcon.value)

                    Item {
                        anchors.fill: parent
                        opacity: Math.max(0, Math.min(1, 1 - parent.altIcon))
                        scale: 1 - 0.35 * parent.altIcon
                        rotation: -40 * parent.altIcon
                        visible: opacity > 0
                        Rectangle {
                            width: 15; height: 15; radius: 8
                            color: "transparent"
                            border.width: 1.7; border.color: theme.base05
                            x: 1; y: 1
                        }
                        Rectangle {
                            width: 9; height: 1.7; radius: 1
                            color: theme.base05; rotation: 45
                            x: 13; y: 17
                        }
                    }

                    // A terminal window holding a prompt.
                    Item {
                        anchors.fill: parent
                        opacity: Math.max(0, Math.min(1, shellIcon.value))
                        scale: 0.65 + 0.35 * shellIcon.value
                        rotation: 40 * (1 - Math.min(1, shellIcon.value))
                        visible: opacity > 0
                        Rectangle {
                            width: 23; height: 19; radius: 5
                            color: "transparent"
                            border.width: 1.7; border.color: theme.base05
                            y: 2
                        }
                        // The prompt: a chevron and a cursor, stroked with round ends and joins.
                        Shape {
                            anchors.fill: parent
                            layer.enabled: true
                            layer.samples: 4
                            ShapePath {
                                strokeColor: theme.base05
                                strokeWidth: 1.7
                                fillColor: "transparent"
                                capStyle: ShapePath.RoundCap
                                joinStyle: ShapePath.RoundJoin
                                PathPolyline { path: [Qt.point(6.4, 8), Qt.point(10.4, 11.5), Qt.point(6.4, 15)] }
                            }
                            ShapePath {
                                strokeColor: theme.base05
                                strokeWidth: 1.7
                                fillColor: "transparent"
                                capStyle: ShapePath.RoundCap
                                PathPolyline { path: [Qt.point(12.6, 15), Qt.point(16.6, 15)] }
                            }
                        }
                    }

                    // A download arrow into a tray, matching the shell prompt's stroke style.
                    Item {
                        anchors.fill: parent
                        opacity: Math.max(0, Math.min(1, downloadIcon.value))
                        scale: 0.65 + 0.35 * downloadIcon.value
                        rotation: 40 * (1 - Math.min(1, downloadIcon.value))
                        visible: opacity > 0
                        Shape {
                            anchors.fill: parent
                            layer.enabled: true
                            layer.samples: 4
                            ShapePath {
                                strokeColor: theme.base05
                                strokeWidth: 1.7
                                fillColor: "transparent"
                                capStyle: ShapePath.RoundCap
                                joinStyle: ShapePath.RoundJoin
                                PathPolyline { path: [Qt.point(11.5, 3), Qt.point(11.5, 14.5)] }
                            }
                            ShapePath {
                                strokeColor: theme.base05
                                strokeWidth: 1.7
                                fillColor: "transparent"
                                capStyle: ShapePath.RoundCap
                                joinStyle: ShapePath.RoundJoin
                                PathPolyline { path: [Qt.point(7, 10.5), Qt.point(11.5, 15), Qt.point(16, 10.5)] }
                            }
                            ShapePath {
                                strokeColor: theme.base05
                                strokeWidth: 1.7
                                fillColor: "transparent"
                                capStyle: ShapePath.RoundCap
                                joinStyle: ShapePath.RoundJoin
                                PathPolyline { path: [Qt.point(3.5, 15.5), Qt.point(3.5, 19), Qt.point(19.5, 19), Qt.point(19.5, 15.5)] }
                            }
                        }
                    }
                }

                // The empty field's hint, drawn here instead of as the field's placeholderText so it
                // can change with the search icon: one slides up and out as the other comes in.
                Repeater {
                    model: [
                        {text: config.placeholder, shell: false},
                        {text: "Run a shell command", shell: true}
                    ]
                    Text {
                        required property var modelData
                        readonly property real amount: Math.max(0, Math.min(1, modelData.shell ? shellIcon.value : 1 - shellIcon.value))
                        x: input.x
                        // Rises 8 px as it leaves, and settles from 8 px below as it arrives.
                        y: (searchRow.height - height) / 2 + (modelData.shell ? 8 * (1 - shellIcon.value) : -8 * shellIcon.value)
                        width: input.width
                        text: modelData.text
                        textFormat: Text.PlainText
                        renderType: Text.NativeRendering
                        elide: Text.ElideRight
                        font.family: root.fontFamily
                        font.pixelSize: config.searchFontSize
                        font.weight: Font.Normal
                        color: Qt.alpha(theme.base05, 0.65)
                        opacity: amount
                        visible: input.length === 0 && input.preeditText === "" && amount > 0
                    }
                }

                // The result of an arithmetic query, in gray after the typed text.
                Text {
                    readonly property var value: root.calcResult
                    x: input.x + input.leftPadding + input.contentWidth + 10
                    y: (searchRow.height - height) / 2
                    width: Math.max(0, input.x + input.width - x)
                    text: "= " + value
                    textFormat: Text.PlainText
                    renderType: Text.NativeRendering
                    elide: Text.ElideRight
                    font.family: root.fontFamily
                    font.pixelSize: config.searchFontSize
                    color: Qt.alpha(theme.base05, 0.5)
                    visible: value !== null
                }

                TextField {
                    id: input
                    x: 62
                    width: Math.max(0, parent.width - x - searchRow.rightReserve)
                    height: parent.height
                    padding: 0
                    renderType: Text.NativeRendering
                    font.family: root.fontFamily
                    font.pixelSize: config.searchFontSize
                    font.weight: Font.Normal
                    color: theme.base05
                    selectionColor: theme.base0D
                    selectedTextColor: theme.base00
                    background: Item {}
                    focus: true
                    selectByMouse: !root.titleShown && !overflows
                    readonly property bool overflows: contentWidth > width
                    // Hide the raw TextField when eliding long text or running the title swipe.
                    opacity: (root.titleShown || overflows) ? 0 : 1
                    // The caret waits for the first typed character; the placeholder shows without it.
                    // Gaining focus turns it on, so an empty field turns it straight off again.
                    onCursorVisibleChanged: if (cursorVisible && length === 0) cursorVisible = false
                    onLengthChanged: cursorVisible = length > 0 && activeFocus
                    Accessible.name: "Search applications"
                    onTextChanged: {
                        if (!root.menuMode && !root.shellMode && text.startsWith("!")) {
                            root.shellMode = true;
                            // The change this makes runs the rest.
                            text = text.slice(1);
                            return;
                        }
                        // A mode turned on with ! stays on whatever is typed.
                        if (!root.menuMode && (!root.shellMode || root.shellDetected)) {
                            root.shellDetected = Boolean(config.shellCommandSet[root.firstWordOf(text)]);
                            root.shellMode = root.shellDetected;
                        }
                        root.updateDownload(text);
                        root.selectionExplicit = false;
                        root.hoverPosition = null;
                        root.matchApps();
                    }
                    Keys.forwardTo: [navigation]
                    Keys.onPressed: event => {
                        if (event.key === Qt.Key_Backspace && root.shellMode && length === 0) {
                            root.shellMode = false;
                            root.matchApps();
                            event.accepted = true;
                        }
                    }
                }

                // Keep overflowing queries anchored at the left with trailing "..." instead of scrolling.
                Text {
                    anchors.fill: input
                    verticalAlignment: Text.AlignVCenter
                    text: input.text
                    textFormat: Text.PlainText
                    renderType: Text.NativeRendering
                    elide: Text.ElideRight
                    font: input.font
                    color: theme.base05
                    visible: !root.titleShown && input.overflows
                }

                // Invisible empty-space fade transition: draws each unmodified string once into a
                // Canvas (zero kerning jitter) and masks it per-pixel with a destination-in alpha gradient.
                Item {
                    id: titleTransition
                    x: input.x
                    y: 0
                    width: input.width
                    height: parent.height
                    visible: root.titleShown
                    clip: true

                    FontMetrics {
                        id: titleFontMetrics
                        font: input.font
                    }
                    TextMetrics {
                        id: urlMetrics
                        font: input.font
                        elide: Text.ElideRight
                        elideWidth: Math.max(1, titleTransition.width)
                        text: root.titleShown ? input.text : ""
                    }
                    TextMetrics {
                        id: titleMetrics
                        font: input.font
                        elide: Text.ElideRight
                        elideWidth: Math.max(1, titleTransition.width)
                        text: root.downloadTitle
                    }
                    readonly property real feather: 90
                    readonly property real gap: 55
                    readonly property real span: Math.max(120, Math.min(width, Math.max(urlMetrics.advanceWidth, titleMetrics.advanceWidth)))
                    readonly property real eatFront: searchRow.titleSwipe * (span + feather * 2 + gap)
                    readonly property real revealFront: eatFront - feather - gap
                    readonly property string canvasFont: config.searchFontSize + "px \"" + root.fontFamily.replace(/"/g, "\\\"") + "\""
                    readonly property real baselineY: Math.floor((height - Math.ceil(titleFontMetrics.height)) / 2)
                        + Math.floor(titleFontMetrics.ascent)

                    Connections {
                        target: searchRow
                        function onTitleSwipeChanged() {
                            if (searchRow.titleSwiping) {
                                urlCanvas.requestPaint();
                                titleCanvas.requestPaint();
                            }
                        }
                    }

                    // Outgoing URL dissolving left-to-right ahead of the empty gap.
                    Canvas {
                        id: urlCanvas
                        anchors.fill: parent
                        visible: searchRow.titleSwiping
                        onVisibleChanged: if (visible) requestPaint()
                        onPaint: {
                            let ctx = getContext("2d");
                            ctx.save();
                            ctx.clearRect(0, 0, width, height);
                            ctx.font = titleTransition.canvasFont;
                            ctx.fillStyle = theme.base05.toString();
                            ctx.textBaseline = "alphabetic";
                            ctx.fillText(urlMetrics.elidedText, 0, titleTransition.baselineY);

                            ctx.globalCompositeOperation = "destination-in";
                            let grad = ctx.createLinearGradient(titleTransition.eatFront - titleTransition.feather, 0,
                                                                titleTransition.eatFront, 0);
                            grad.addColorStop(0, "rgba(255,255,255,0)");
                            grad.addColorStop(1, "rgba(255,255,255,1)");
                            ctx.fillStyle = grad;
                            ctx.fillRect(0, 0, width, height);
                            ctx.restore();
                        }
                    }

                    // Incoming video title fading in left-to-right behind the empty gap.
                    Canvas {
                        id: titleCanvas
                        anchors.fill: parent
                        visible: searchRow.titleSwiping
                        onVisibleChanged: if (visible) requestPaint()
                        onPaint: {
                            let ctx = getContext("2d");
                            ctx.save();
                            ctx.clearRect(0, 0, width, height);
                            ctx.font = titleTransition.canvasFont;
                            ctx.fillStyle = theme.base05.toString();
                            ctx.textBaseline = "alphabetic";
                            ctx.fillText(titleMetrics.elidedText, 0, titleTransition.baselineY);

                            ctx.globalCompositeOperation = "destination-in";
                            let grad = ctx.createLinearGradient(titleTransition.revealFront - titleTransition.feather, 0,
                                                                titleTransition.revealFront, 0);
                            grad.addColorStop(0, "rgba(255,255,255,1)");
                            grad.addColorStop(1, "rgba(255,255,255,0)");
                            ctx.fillStyle = grad;
                            ctx.fillRect(0, 0, width, height);
                            ctx.restore();
                        }
                    }

                    // Crisp plain title once the swipe finishes; draggable once the video is ready.
                    Text {
                        anchors.fill: parent
                        verticalAlignment: Text.AlignVCenter
                        text: root.downloadTitle
                        textFormat: Text.PlainText
                        renderType: Text.NativeRendering
                        elide: Text.ElideRight
                        font: input.font
                        color: theme.base05
                        visible: searchRow.titleSwipe >= 1
                    }

                    PointHandler {
                        id: videoTitlePress
                        enabled: videoTile.visible
                        acceptedButtons: Qt.LeftButton
                    }

                    DragHandler {
                        id: videoTitleDrag
                        target: null
                        enabled: videoTile.visible
                    }

                    HoverHandler {
                        id: videoTitleHover
                        enabled: videoTile.visible
                        cursorShape: videoTitleDrag.active ? Qt.ClosedHandCursor : Qt.OpenHandCursor
                    }
                }

                // Inline download progress on the right side of the bar while yt-dlp runs.
                Row {
                    anchors.right: parent.right
                    anchors.rightMargin: 20
                    anchors.verticalCenter: parent.verticalCenter
                    spacing: 10
                    visible: root.downloadMode && (root.downloadState === "pending" || root.downloadState === "downloading")

                    Text {
                        anchors.verticalCenter: parent.verticalCenter
                        text: Math.round(root.downloadProgress * 100) + "%"
                        textFormat: Text.PlainText
                        renderType: Text.NativeRendering
                        font.family: root.fontFamily
                        font.pixelSize: config.fontSize
                        font.weight: Font.Medium
                        color: Qt.alpha(theme.base05, 0.55)
                        visible: root.downloadProgress >= 0
                    }

                    Item {
                        width: 22
                        height: 22
                        anchors.verticalCenter: parent.verticalCenter

                        Rectangle {
                            anchors.fill: parent
                            radius: 11
                            color: "transparent"
                            border.width: 2
                            border.color: Qt.alpha(theme.base05, 0.16)
                        }

                        Shape {
                            id: progressRing
                            anchors.fill: parent
                            layer.enabled: true
                            layer.samples: 4
                            rotation: 0
                            RotationAnimation on rotation {
                                from: 0
                                to: 360
                                duration: 900
                                loops: Animation.Infinite
                                running: progressRing.visible && root.downloadProgress < 0
                                onRunningChanged: if (!running) progressRing.rotation = 0
                            }
                            ShapePath {
                                strokeColor: theme.base0D
                                strokeWidth: 2
                                fillColor: "transparent"
                                capStyle: ShapePath.RoundCap
                                PathAngleArc {
                                    centerX: 11
                                    centerY: 11
                                    radiusX: 10
                                    radiusY: 10
                                    startAngle: -90
                                    sweepAngle: root.downloadProgress >= 0 ? Math.max(12, root.downloadProgress * 360) : 100
                                }
                            }
                        }
                    }
                }

                Text {
                    anchors.right: parent.right
                    anchors.rightMargin: 20
                    anchors.verticalCenter: parent.verticalCenter
                    text: "Failed"
                    textFormat: Text.PlainText
                    renderType: Text.NativeRendering
                    font.family: root.fontFamily
                    font.pixelSize: config.fontSize
                    color: Qt.alpha(theme.base05, 0.5)
                    visible: root.downloadMode && root.downloadState === "error"
                }

                // Finished video tile on the right side of the bar; dragging it exports the file via text/uri-list.
                Item {
                    id: videoTile
                    anchors.right: parent.right
                    anchors.rightMargin: 13
                    anchors.verticalCenter: parent.verticalCenter
                    width: 46
                    height: 46
                    property real entrance: 0
                    NumberAnimation {
                        id: videoTileEntrance
                        target: videoTile
                        property: "entrance"
                        from: 0
                        to: 1
                        duration: 240
                        easing.type: Easing.OutCubic
                    }
                    visible: root.downloadMode && root.downloadState === "ready" && root.downloadFile.length > 0
                    opacity: entrance
                    scale: (0.8 + 0.2 * entrance) * ((videoDragHandler.active || videoTitleDrag.active) ? 0.94 : videoHover.hovered ? 1.05 : 1.0)
                    Behavior on scale { NumberAnimation { duration: 120; easing.type: Easing.OutQuad } }
                    Accessible.name: root.downloadTitle || "Downloaded video"

                    function refreshDragPreview() {
                        if (!visible)
                            return;
                        Qt.callLater(() => {
                            if (!videoTile.visible)
                                return;
                            videoTileVisual.grabToImage(result => {
                                if (root.downloadState === "ready")
                                    root.downloadDragGrab = result;
                            }, Qt.size(46, 46));
                        });
                    }
                    onVisibleChanged: {
                        videoTileEntrance.stop();
                        if (visible) {
                            entrance = 0;
                            videoTileEntrance.start();
                            refreshDragPreview();
                        } else {
                            entrance = 0;
                        }
                    }

                    Drag.dragType: Drag.Automatic
                    Drag.supportedActions: Qt.CopyAction
                    Drag.mimeData: root.downloadFile ? ({ "text/uri-list": root.fileUrl(root.downloadFile) + "\r\n" }) : ({})
                    Drag.imageSource: root.downloadDragGrab ? root.downloadDragGrab.url : ""
                    Drag.hotSpot.x: width / 2
                    Drag.hotSpot.y: height / 2
                    Drag.active: (videoDragHandler.active || videoTitleDrag.active) && visible
                    Drag.onDragStarted: {
                        grabResumeTimer.stop();
                        root.grabSuspended = true;
                        root.draggingVideo = true;
                        grab.active = false;
                    }
                    Drag.onDragFinished: dropAction => {
                        root.draggingVideo = false;
                        if (dropAction !== Qt.IgnoreAction)
                            root.hidePanel();
                        else if (root.opened && root.isHyprland)
                            grabResumeTimer.restart();
                    }

                    Item {
                        id: videoTileVisual
                        anchors.fill: parent

                        ClippingRectangle {
                            anchors.fill: parent
                            radius: Math.max(0, card.radius - 13)
                            color: Qt.alpha(theme.base05, 0.1)

                            Image {
                                id: videoThumb
                                anchors.fill: parent
                                source: videoTile.visible && root.downloadThumb ? root.fileUrl(root.downloadThumb) : ""
                                sourceSize.width: 92
                                sourceSize.height: 92
                                fillMode: Image.PreserveAspectCrop
                                asynchronous: true
                                onStatusChanged: {
                                    if (status === Image.Ready || status === Image.Error)
                                        videoTile.refreshDragPreview();
                                }
                            }

                            Rectangle {
                                anchors.fill: parent
                                color: Qt.rgba(0, 0, 0, 0.24)
                                visible: videoThumb.status === Image.Ready
                            }

                            // Play triangle badge so the tile unmistakably reads as a video.
                            Shape {
                                anchors.centerIn: parent
                                width: 16
                                height: 16
                                layer.enabled: true
                                layer.samples: 4
                                ShapePath {
                                    strokeWidth: 0
                                    fillColor: videoThumb.status === Image.Ready ? "#e6ffffff" : theme.base05
                                    PathPolyline { path: [Qt.point(4.5, 2.5), Qt.point(13.5, 8), Qt.point(4.5, 13.5), Qt.point(4.5, 2.5)] }
                                }
                            }
                        }

                        Rectangle {
                            anchors.fill: parent
                            radius: Math.max(0, card.radius - 13)
                            color: "transparent"
                            border.width: 1
                            border.color: videoHover.hovered ? Qt.alpha(theme.base0D, 0.85) : Qt.alpha(theme.base05, 0.25)
                        }
                    }

                    PointHandler {
                        id: videoTilePress
                        enabled: videoTile.visible
                        acceptedButtons: Qt.LeftButton
                    }

                    DragHandler {
                        id: videoDragHandler
                        target: null
                        enabled: videoTile.visible
                    }

                    HoverHandler {
                        id: videoHover
                        cursorShape: videoDragHandler.active ? Qt.ClosedHandCursor : Qt.OpenHandCursor
                    }
                }

            }

            // Moves through the results and picks one. The search field passes its
            // keys here first; a menu, which has no search field, focuses this instead.
            Item {
                id: navigation
                Keys.onPressed: event => {
                    if (event.key === Qt.Key_Escape) {
                        event.accepted = true;
                        if (root.opened && !event.isAutoRepeat)
                            root.hidePanel(true);
                        else if (root.escapeHeld)
                            escapeTimer.restart();
                        return;
                    }
                    // Swallow stray keys while waiting for Escape to be released.
                    if (root.escapeHeld)
                        event.accepted = true;
                }
                Keys.onReleased: event => {
                    if (event.key === Qt.Key_Escape && !event.isAutoRepeat && root.escapeHeld) {
                        event.accepted = true;
                        root.releaseEscape();
                    }
                }
                // Like the wheel, the keys stop at the first and last rows.
                Keys.onDownPressed: event => {
                    if (root.results.length)
                        root.selectResult(Math.min(root.selected + 1, root.results.length - 1));
                    event.accepted = true;
                }
                Keys.onUpPressed: event => {
                    if (root.results.length)
                        root.selectResult(Math.max(root.selected - 1, 0));
                    event.accepted = true;
                }
                // Tab and Shift+Tab step the same way as Down and Up.
                Keys.onTabPressed: event => {
                    if (root.results.length)
                        root.selectResult(Math.min(root.selected + 1, root.results.length - 1));
                    event.accepted = true;
                }
                Keys.onBacktabPressed: event => {
                    if (root.results.length)
                        root.selectResult(Math.max(root.selected - 1, 0));
                    event.accepted = true;
                }
                Keys.onReturnPressed: root.activate()
                Keys.onEnterPressed: root.activate()
            }

            Rectangle {
                x: 20; y: 72
                width: parent.width - 40; height: 1
                color: Qt.alpha(theme.base05, 0.09)
                visible: searchRow.visible && root.results.length > 0
            }

            Item {
                id: rowsContainer
                x: 8
                y: root.searchHeight + 8
                width: parent.width - 16
                // Keep rows inside the rounded corners while the card grows.
                height: Math.max(0, card.height - y - 8)
                clip: true
                visible: root.results.length > 0
                // Fixed cyclic viewport pool: only (config.rows + 2) delegates ever exist,
                // eliminating per-keystroke QML object churn and off-screen per-frame bindings.
                readonly property int poolSize: config.rows + 2
                readonly property int firstVisibleRow: Math.max(0, Math.floor(scroll.value / 62))

                // The wheel scrolls a long list a row per notch and leaves the selection where
                // it is, so the highlight scrolls away with its row.
                WheelHandler {
                    target: null
                    // Touchpads scroll too, and Qt reports some mouse wheels as one.
                    acceptedDevices: PointerDevice.Mouse | PointerDevice.TouchPad
                    onWheel: event => {
                        let limit = Math.max(0, (root.results.length - config.rows) * 62);
                        scroll.target = Math.max(0, Math.min(scroll.target - event.angleDelta.y / 120 * 62, limit));
                    }
                }

                // One highlight moves between the rows, drawn beneath them.
                // Rows past the seventh scroll up from under the clip.
                Rectangle {
                    y: selection.value - scroll.value
                    width: parent.width
                    // Stops at the bottom of the rows shown, so while the card grows its
                    // corners there stay round instead of being cut off.
                    height: Math.max(0, Math.min(62, parent.height - y))
                    // Concentric with the card's corners, which are 8 px further out.
                    radius: Math.max(0, card.radius - 8)
                    color: Qt.alpha(theme.base02, 0.26)
                }

                Repeater {
                    id: rows
                    model: rowsContainer.poolSize
                    delegate: Item {
                        id: resultRow
                        required property int index
                        readonly property int rowIndex: {
                            let base = rowsContainer.firstVisibleRow;
                            let size = rowsContainer.poolSize;
                            return base + ((index - (base % size) + size) % size);
                        }
                        readonly property bool active: rowIndex < root.results.length
                        readonly property var modelData: active ? root.results[rowIndex] : null
                        readonly property string imageSource: modelData && modelData.image ? modelData.image : ""
                        // 1 under the highlight, 0 a row away, so the name brightens as it arrives.
                        readonly property real lit: active ? Math.max(0, 1 - Math.abs(selection.value - rowIndex * 62) / height) : 0
                        readonly property color textColor: lit <= 0 ? root.titleColor
                            : lit >= 1 ? root.fullSelectedTitleColor
                            : Qt.tint(root.titleColor, Qt.alpha(root.selectedTitleColor, lit))
                        // In the rows shown, or scrolling into them.
                        readonly property bool inView: active && y + height > 0 && y < config.rows * 62
                        property real boundAt: 0
                        onImageSourceChanged: boundAt = Date.now()
                        // A copied image that could not be loaded, so the row shows its icon instead.
                        readonly property bool imageFailed: imageSource.length > 0 && thumbnail.item !== null && thumbnail.item.failed
                        // A copied image shown here that has not finished loading.
                        readonly property bool thumbnailPending: imageSource.length > 0 && inView
                            && !(thumbnail.item && thumbnail.item.settled)
                        visible: active
                        y: rowIndex * 62 - scroll.value
                        width: card.width - 16
                        height: 62

                        Image {
                            id: resultIcon
                            x: 16; y: 14
                            width: 32; height: 32
                            source: resultRow.inView && showing ? root.iconUrl(resultRow.modelData) : ""
                            sourceSize.width: 32
                            sourceSize.height: 32
                            fillMode: Image.PreserveAspectFit
                            asynchronous: true
                            // A copied image shows only its thumbnail, with no placeholder icon while it loads.
                            readonly property bool showing: resultRow.active && (resultRow.imageSource.length === 0 || resultRow.imageFailed)
                            visible: showing
                        }

                        Rectangle {
                            x: 20; y: 17
                            width: 23; height: 28; radius: 4
                            color: theme.base01
                            border.color: theme.base03
                            visible: resultIcon.visible && resultIcon.status === Image.Error
                            Text {
                                anchors.centerIn: parent
                                text: resultRow.modelData && resultRow.modelData.kind === "app" ? "⌘" : "≡"
                                renderType: Text.NativeRendering
                                font.pixelSize: 15
                                color: theme.base05
                            }
                        }

                        // A copied image, cropped to a square whose corners are concentric
                        // with the card's, 16 px further out.
                        Loader {
                            id: thumbnail
                            readonly property bool ready: item !== null && item.ready
                            x: 8; y: 8
                            width: 46; height: 46
                            active: resultRow.imageSource.length > 0
                            opacity: 0
                            visible: opacity > 0
                            onLoaded: {
                                if (root.menuHeld)
                                    Qt.callLater(root.checkMenuReady);
                            }
                            // One that is there as its row is built, from the cache, shows at once.
                            // One that loads fades in.
                            onReadyChanged: {
                                fadeIn.stop();
                                if (!ready)
                                    opacity = 0;
                                else if (root.menuHeld || Date.now() - resultRow.boundAt < 30)
                                    opacity = 1;
                                else
                                    fadeIn.start();
                            }
                            NumberAnimation { id: fadeIn; target: thumbnail; property: "opacity"; to: 1; duration: 140; easing.type: Easing.OutQuad }
                            sourceComponent: ClippingRectangle {
                                readonly property bool ready: picture.status === Image.Ready
                                readonly property bool failed: picture.status === Image.Error
                                readonly property bool settled: ready || failed
                                onSettledChanged: {
                                    if (settled && root.menuHeld)
                                        Qt.callLater(root.checkMenuReady);
                                }
                                radius: Math.max(0, card.radius - 16)
                                color: "transparent"
                                Image {
                                    id: picture
                                    anchors.fill: parent
                                    source: resultRow.inView ? resultRow.imageSource : ""
                                    sourceSize.width: 46
                                    sourceSize.height: 46
                                    fillMode: Image.PreserveAspectCrop
                                    asynchronous: true
                                }
                            }
                        }

                        // A copied password, as round dots in the title's colour, sized from the font so they match its text.
                        Row {
                            x: 64
                            y: (parent.height - height) / 2
                            spacing: Math.round(config.fontSize * 0.3)
                            visible: Boolean(resultRow.modelData && resultRow.modelData.dots)
                            Repeater {
                                model: resultRow.modelData && resultRow.modelData.dots ? resultRow.modelData.dots : 0
                                Rectangle {
                                    width: Math.round(config.fontSize * 0.5); height: width; radius: width / 2
                                    color: resultRow.textColor
                                }
                            }
                        }

                        Text {
                            x: 64
                            y: (parent.height - height) / 2
                            width: parent.width - x - 20
                            text: resultRow.modelData ? resultRow.modelData.title : ""
                            textFormat: Text.PlainText
                            renderType: Text.NativeRendering
                            elide: Text.ElideRight
                            font.family: root.fontFamily
                            font.pixelSize: config.fontSize
                            font.weight: Font.Medium
                            color: resultRow.textColor
                        }
                        MouseArea {
                            anchors.fill: parent
                            hoverEnabled: true
                            cursorShape: Qt.PointingHandCursor
                            onPositionChanged: mouse => {
                                if (resultRow.active)
                                    root.hoverResult(resultRow.rowIndex, mapToItem(panel.contentItem, mouse.x, mouse.y));
                            }
                            onClicked: {
                                if (resultRow.active) {
                                    root.selectResult(resultRow.rowIndex);
                                    root.activate();
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
