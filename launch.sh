#!/usr/bin/env bash
set -euo pipefail

script_path="${BASH_SOURCE[0]}"
if [[ "$script_path" == */* ]]; then
    cd -- "${script_path%/*}"
fi
project_dir="$PWD"

# Delegate to the native Rust launcher when built and up to date.
if [[ -x "$project_dir/aial" && ! "$project_dir/src/main.rs" -nt "$project_dir/aial" ]]; then
    exec "$project_dir/aial" "$@"
fi

# Sets terminal to $TERMINAL or the first of these installed, with the
# arguments that go before the command it runs.
find_terminal() {
    local name executable
    for name in ${TERMINAL:+"$TERMINAL"} xdg-terminal-exec kitty foot alacritty wezterm ghostty \
            konsole gnome-terminal kgx xfce4-terminal xterm; do
        executable="$(command -v -- "$name")" || continue
        case "${name##*/}" in
            xdg-terminal-exec|kitty|foot) terminal=("$executable") ;;
            wezterm) terminal=("$executable" start --) ;;
            gnome-terminal) terminal=("$executable" --) ;;
            xfce4-terminal) terminal=("$executable" -x) ;;
            *) terminal=("$executable" -e) ;;
        esac
        return
    done
    printf 'No terminal emulator found for this application\n' >&2
    exit 1
}

# The panel starts apps with --run [--terminal] [--directory DIR] -- COMMAND...
# A transient systemd user service starts each from the session's environment
# rather than Quickshell's, whose Qt plugin paths, and whatever the shell that
# started it had, can crash apps on start. It also keeps the app in its own cgroup.
start_app() {
    local directory="" name terminal=() options=()
    while (( $# )) && [[ "$1" != -- ]]; do
        case "$1" in
            --terminal) find_terminal ;;
            --directory) directory="$2"; shift ;;
        esac
        shift
    done
    if (( $# < 2 )); then
        printf 'This application has no command to run\n' >&2
        exit 1
    fi
    shift
    set -- "${terminal[@]}" "$@"
    if command -v systemd-run >/dev/null; then
        # ExitType=cgroup keeps the unit, and the app, alive after a launcher script exits.
        options=(--user --quiet --collect --property=ExitType=cgroup)
        # Tie the app to this session's display even if the compositor never
        # exported these to the systemd user manager.
        for name in WAYLAND_DISPLAY DISPLAY XDG_CURRENT_DESKTOP XDG_SESSION_TYPE XDG_SESSION_DESKTOP \
                HYPRLAND_INSTANCE_SIGNATURE SWAYSOCK; do
            [[ -z "${!name+set}" ]] || options+=("--setenv=$name=${!name}")
        done
        [[ -z "$directory" ]] || options+=("--working-directory=$directory")
        systemd-run "${options[@]}" -- "$@" </dev/null && exit 0
        printf 'systemd-run failed, starting directly\n' >&2
    fi
    cd -- "${directory:-$HOME}"
    exec setsid -f "$@" </dev/null >/dev/null 2>&1
}

# Downloads a single media URL with the user's yt-dlp into a temporary staging
# folder, then moves the finished video into ~/Downloads (or --directory DIR)
# while keeping any thumbnail in $XDG_RUNTIME_DIR. Emits structured AIAL_* lines
# on stdout and exits 3 when yt-dlp has no extractor for the URL.
download_media() {
    local target_dir="" url=""
    while (( $# )); do
        case "$1" in
            --directory)
                target_dir="${2:-}"
                shift
                ;;
            --)
                shift
                url="${1:-}"
                break
                ;;
            *)
                url="$1"
                ;;
        esac
        shift || break
    done
    if [[ -z "$url" ]]; then
        printf 'No URL to download\n' >&2
        exit 2
    fi
    local ytdlp_bin
    ytdlp_bin="$(command -v yt-dlp || true)"
    if [[ -z "$ytdlp_bin" ]]; then
        printf 'yt-dlp is not installed\n' >&2
        exit 127
    fi

    if [[ -z "$target_dir" ]]; then
        target_dir="${XDG_DOWNLOAD_DIR:-$HOME/Downloads}"
    elif [[ "$target_dir" == "~" ]]; then
        target_dir="$HOME"
    elif [[ "$target_dir" == "~/"* ]]; then
        target_dir="$HOME/${target_dir#"~/"}"
    fi
    mkdir -p "$target_dir"

    # Persistent URL-to-file cache so re-pasting the same URL reuses the existing download immediately.
    local dl_cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/applesearch/downloads"
    local canonical_url="${url%%#*}"
    local lower_canon="${canonical_url,,}"
    if [[ "$lower_canon" =~ ^https?://([^/]*\.)?(x|twitter|vxtwitter|fxtwitter|fixupx)\.com(/.*)$ ]]; then
        local tw_path="${canonical_url#*://}"
        tw_path="/${tw_path#*/}"
        tw_path="${tw_path%%\?*}"
        tw_path="${tw_path%/}"
        if [[ "$tw_path" == *"/status/"* ]]; then
            canonical_url="https://x.com$tw_path"
        fi
    fi
    local cache_file=""
    if command -v sha256sum >/dev/null 2>&1; then
        local cache_hash
        cache_hash="$(printf '%s\n%s' "$target_dir" "$canonical_url" | sha256sum)"
        cache_file="$dl_cache_dir/${cache_hash%% *}"
        if [[ -f "$cache_file" ]]; then
            local cached_file="" cached_thumb="" cached_meta=""
            {
                IFS= read -r cached_file || true
                IFS= read -r cached_thumb || true
                IFS= read -r cached_meta || true
            } < "$cache_file"
            if [[ -n "$cached_file" && -s "$cached_file" ]]; then
                [[ -z "$cached_meta" ]] || printf 'AIAL_META %s\n' "$cached_meta"
                [[ -z "$cached_thumb" || ! -f "$cached_thumb" ]] || printf 'AIAL_THUMB %s\n' "$cached_thumb"
                printf 'AIAL_FILE %s\n' "$cached_file"
                exit 0
            fi
        fi
    fi

    local stage_root="${XDG_RUNTIME_DIR:-/tmp}/applesearch"
    mkdir -p -m 700 "$stage_root"
    # Keep at most 20 recent preview thumbnails in tmpfs.
    local old_thumbs=()
    mapfile -t old_thumbs < <(ls -1dt -- "$stage_root"/thumb-* 2>/dev/null | tail -n +21 || true)
    if (( ${#old_thumbs[@]} )); then
        rm -f -- "${old_thumbs[@]}"
    fi

    local dl_dir err_file path_file meta_file yt_pid=""
    dl_dir="$(mktemp -d "$stage_root/dl-XXXXXX")"
    err_file="$dl_dir/.stderr"
    path_file="$dl_dir/.filepath"
    meta_file="$dl_dir/.meta"
    cleanup_download() {
        if [[ -n "$yt_pid" ]]; then
            kill "$yt_pid" 2>/dev/null || true
            wait "$yt_pid" 2>/dev/null || true
        fi
        rm -rf -- "$dl_dir"
    }
    trap 'cleanup_download; exit 130' HUP INT TERM

    local extra_args=()
    # Convert thumbnails to JPEG (which Qt reads without a WebP plugin) only when ffmpeg is available.
    if command -v ffmpeg >/dev/null 2>&1 || head -c 8192 -- "$ytdlp_bin" 2>/dev/null | grep -q 'ffmpeg'; then
        extra_args+=(--convert-thumbnails jpg)
    fi

    local rc=0
    "$ytdlp_bin" \
        --ies "all,-generic" \
        --no-playlist \
        --playlist-items 1 \
        --no-simulate \
        --progress \
        --progress-delta 0.15 \
        --newline \
        --no-warnings \
        --write-thumbnail \
        "${extra_args[@]}" \
        -S "ext:mp4:m4a" \
        -o "$dl_dir/%(title).80B.%(ext)s" \
        --progress-template "download:AIAL_PROGRESS %(progress._percent_str)s" \
        --progress-template "postprocess:AIAL_PROGRESS merging" \
        --print $'before_dl:AIAL_META %(extractor_key)s\t%(uploader)s\t%(title)s' \
        --print-to-file $'before_dl:%(extractor_key)s\t%(uploader)s\t%(title)s' "$meta_file" \
        --print-to-file "after_move:%(filepath)s" "$path_file" \
        -- "$url" 2> "$err_file" &
    yt_pid=$!
    wait "$yt_pid" || rc=$?
    yt_pid=""

    if (( rc != 0 )); then
        local unsupported=0
        if grep -q 'Unsupported URL' "$err_file" 2>/dev/null; then
            unsupported=1
        fi
        cat "$err_file" >&2 2>/dev/null || true
        rm -rf -- "$dl_dir"
        (( unsupported )) && exit 3
        exit "$rc"
    fi

    local video_file=""
    [[ -f "$path_file" ]] && IFS= read -r video_file < "$path_file" || true
    if [[ -z "$video_file" || ! -f "$video_file" ]]; then
        rm -rf -- "$dl_dir"
        exit 1
    fi

    local extractor="" uploader="" raw_title="" meta_line=""
    if [[ -f "$meta_file" ]]; then
        IFS= read -r meta_line < "$meta_file" || true
        IFS=$'\t' read -r extractor uploader raw_title <<< "$meta_line" || true
    fi

    local base_name="${video_file##*/}"
    local ext="" stem="$base_name"
    if [[ "$base_name" == *.* ]]; then
        ext=".${base_name##*.}"
        stem="${base_name%.*}"
    fi
    # Strip "Poster Name - " from X.com / Twitter filenames so only the post text remains.
    local lower_ext_key="${extractor,,}" lower_url="${url,,}"
    if [[ "$lower_ext_key" == twitter* || "$lower_url" =~ ^https?://([^/]*\.)?(x|twitter|vxtwitter|fxtwitter|fixupx)\.com/ ]]; then
        local stripped=""
        if [[ -n "$uploader" && "$stem" == "$uploader - "* ]]; then
            stripped="${stem#"$uploader - "}"
        elif [[ "$stem" == *" - "* ]]; then
            stripped="${stem#* - }"
        fi
        stripped="${stripped#"${stripped%%[![:space:]]*}"}"
        if [[ -n "$stripped" ]]; then
            stem="$stripped"
        fi
    fi

    # Reuse an existing identical video instead of creating duplicate "(2)", "(3)", ... copies.
    files_identical() {
        local a="$1" b="$2"
        if command -v cmp >/dev/null 2>&1; then
            cmp -s -- "$a" "$b"
            return $?
        elif command -v sha256sum >/dev/null 2>&1; then
            local ha hb
            ha="$(sha256sum -- "$a" 2>/dev/null)" || return 1
            hb="$(sha256sum -- "$b" 2>/dev/null)" || return 1
            [[ "${ha%% *}" == "${hb%% *}" ]]
            return $?
        fi
        return 1
    }

    local dest="$target_dir/$stem$ext"
    local reused=0 n=2
    while [[ -e "$dest" ]]; do
        if [[ -f "$dest" ]] && files_identical "$video_file" "$dest"; then
            reused=1
            break
        fi
        dest="$target_dir/$stem ($n)$ext"
        (( n++ ))
    done
    if (( ! reused )); then
        mv -- "$video_file" "$dest"
    fi

    # Keep a Qt-readable thumbnail in tmpfs so the user's download folder stays clean.
    local candidate thumb="" lower=""
    for candidate in "$dl_dir"/*; do
        [[ -f "$candidate" ]] || continue
        lower="${candidate,,}"
        case "$lower" in
            *.jpg|*.jpeg|*.png|*.gif|*.bmp)
                local thumb_ext="${candidate##*.}"
                thumb="$stage_root/thumb-${dl_dir##*dl-}.$thumb_ext"
                mv -- "$candidate" "$thumb"
                break
                ;;
        esac
    done
    rm -rf -- "$dl_dir"

    if [[ -n "$cache_file" ]]; then
        mkdir -p -m 700 "$dl_cache_dir"
        printf '%s\n%s\n%s\n' "$dest" "$thumb" "$meta_line" > "$cache_file.tmp.$$" &&
            mv -f -- "$cache_file.tmp.$$" "$cache_file" || rm -f -- "$cache_file.tmp.$$"
    fi

    [[ -z "$thumb" ]] || printf 'AIAL_THUMB %s\n' "$thumb"
    printf 'AIAL_FILE %s\n' "$dest"
    exit 0
}

case "${1:-}" in
    --run) shift; start_app "$@" ;;
    --download) shift; download_media "$@" ;;
esac

namespace=aial
action=toggle
while (( $# )); do
    case "$1" in
        -n|--namespace)
            if (( $# < 2 )) || [[ -z "$2" || "$2" == -* ]]; then
                printf '%s requires a namespace, e.g. -n 123\n' "$1" >&2
                exit 2
            fi
            namespace="$2"
            shift
            ;;
        --namespace=*) namespace="${1#*=}" ;;
        --hidden) action=hide ;;
        --stop) action=quit ;;
        --help|-h)
            printf '%s\n' 'Usage: ./launch.sh [-n NAMESPACE] [--hidden | --stop]' \
                '       COMMAND | ./launch.sh [-n NAMESPACE]' \
                '  default          Show Spotlight; toggle it if already running.' \
                '  piped lines      Pick one, dmenu style; print it, or exit 1 if cancelled.' \
                '  -n, --namespace  Wayland namespace and instance name (default: aial).' \
                '  --hidden         Start in the background without showing the panel.' \
                '  --stop           Stop the selected namespace.'
            exit 0
            ;;
        *) printf 'Unknown option: %s\n' "$1" >&2; exit 2 ;;
    esac
    shift
done
if [[ -z "$namespace" ]]; then
    printf 'Namespace must not be empty.\n' >&2
    exit 2
fi
# Piped lines turn the panel into a picker that prints the chosen one, e.g.
#   cliphist list | ./launch.sh | cliphist decode | wl-copy
if [[ "$action" == toggle && ( -p /dev/stdin || -f /dev/stdin ) ]]; then
    action=menu
fi
export APPLESEARCH_NAMESPACE="$namespace"
export APPLESEARCH_SOURCE_DIR="$project_dir"

# One resident instance per display and namespace, shared by both launchers.
instance_dir="${XDG_RUNTIME_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}}/applesearch"
display_tag="${WAYLAND_DISPLAY:-${DISPLAY:-default}}"
display_tag="${display_tag//[^a-zA-Z0-9_.-]/_}"
[[ -d "$instance_dir" ]] || mkdir -p -m 700 "$instance_dir"
instance_tag="$display_tag"
config_dir="$project_dir"
if [[ "$namespace" != aial ]]; then
    # Hash the name so arbitrary namespace strings cannot collide or form paths.
    namespace_hash="$(printf '%s' "$namespace" | sha256sum)"
    instance_tag+="-${namespace_hash%% *}"
    config_dir="$instance_dir/config-$instance_tag"
fi
instance_file="$instance_dir/instance-$instance_tag"
ctl_file="$instance_dir/ctl-$instance_tag"
export APPLESEARCH_CTL="$ctl_file"

# cliphist lists a copied image as "ID<TAB>[[ binary data 2 MiB png 1920x1080 ]]".
# The menu shows those in its first 100 lines, all it lists, as thumbnails,
# decoded here into its images folder, each in a file named by its ID.
decode_images() {
    local line id meta key cached out line_no=0
    local pattern=$'^([0-9]+)\t\\[\\[ binary data ([^\t]* [0-9]+x[0-9]+) \\]\\]$'
    local ids=() metas=()
    mkdir "$menu_dir/images"
    while IFS= read -r line || [[ -n "$line" ]]; do
        (( ++line_no > 100 )) && break
        [[ "$line" =~ $pattern ]] || continue
        ids+=("${BASH_REMATCH[1]}")
        metas+=("${BASH_REMATCH[2]}")
    done < "$menu_dir/lines"
    (( ${#ids[@]} )) || return 0
    command -v cliphist >/dev/null || return 0

    # Cache decoded clipboard images across menu opens keyed by cliphist DB inode + entry ID/metadata.
    local db_path="${XDG_CACHE_HOME:-$HOME/.cache}/cliphist/db"
    local cache_dir="" db_tag=""
    img_cache_dir=""
    if [[ -f "$db_path" ]]; then
        db_tag="$(stat -Lc '%d-%i' -- "$db_path" 2>/dev/null || true)"
        if [[ -n "$db_tag" ]]; then
            cache_dir="$instance_dir/imgcache-$db_tag"
            [[ -d "$cache_dir" ]] || mkdir -p -m 700 "$cache_dir"
            img_cache_dir="$cache_dir"
        fi
    fi

    local i active=0 max_jobs=8
    local pids=()
    for (( i = 0; i < ${#ids[@]}; i++ )); do
        id="${ids[i]}"
        meta="${metas[i]//[^a-zA-Z0-9_.-]/_}"
        out="$menu_dir/images/$id"
        if [[ -n "$cache_dir" ]]; then
            cached="$cache_dir/${id}-${meta}"
            if [[ -s "$cached" ]] && ln -f -- "$cached" "$out" 2>/dev/null; then
                continue
            fi
            (
                local tmp="$cached.tmp.$$"
                if cliphist decode "$id" > "$tmp" 2>/dev/null && [[ -s "$tmp" ]]; then
                    mv -f -- "$tmp" "$cached" && ln -f -- "$cached" "$out" 2>/dev/null || cp -f -- "$cached" "$out"
                else
                    rm -f -- "$tmp" "$out"
                fi
            ) &
        else
            (
                if ! cliphist decode "$id" > "$out" 2>/dev/null; then
                    rm -f -- "$out"
                fi
            ) &
        fi
        pids+=("$!")
        (( ++active ))
        if (( active >= max_jobs )); then
            wait "${pids[0]}" 2>/dev/null || true
            pids=("${pids[@]:1}")
            (( active-- ))
        fi
    done
    if (( ${#pids[@]} )); then
        wait "${pids[@]}" 2>/dev/null || true
    fi
}

if [[ "$action" == menu ]]; then
    # The lines wait here, readable only by this user, until the menu answers.
    menu_dir="$(mktemp -d "$instance_dir/menu.XXXXXX")"
    trap 'rm -rf -- "$menu_dir"' EXIT
    # Bash skips the EXIT trap when a signal ends it.
    trap 'exit 1' HUP INT TERM
    cat > "$menu_dir/lines"
    # As with dmenu, no lines means nothing was picked.
    [[ -s "$menu_dir/lines" ]] || exit 1
    decode_images
fi

# Zero-fork check that no source file is newer than the running instance record.
sources_fresh() {
    local ref="$1"
    ! [[ shell.qml -nt "$ref" || Config.qml -nt "$ref" || Spring.qml -nt "$ref" ||
         Theme.qml -nt "$ref" || rofi-search.js -nt "$ref" || launch.sh -nt "$ref" ||
         fonts/Geist.ttf -nt "$ref" || fonts/OFL.txt -nt "$ref" ]]
}

# Exits once the action is done; a menu first waits for its line and prints it.
finish() {
    [[ "$action" == menu ]] || exit 0
    # Let other launches through while the menu is open.
    exec 9>&- 2>/dev/null || true
    if [[ ! -s "$menu_dir/result" ]]; then
        # Zero-fork wait using a dummy FIFO with bash's built-in read timeout.
        mkfifo "$menu_dir/.wait"
        exec 8<>"$menu_dir/.wait"
        while [[ ! -s "$menu_dir/result" ]]; do
            # An instance that stopped can no longer answer.
            kill -0 "$menu_pid" 2>/dev/null || exit 1
            read -r -t 0.008 -u 8 || true
        done
        exec 8>&-
    fi
    mapfile -t result < "$menu_dir/result"
    [[ "${result[0]:-}" == selected ]] || exit 1
    printf '%s\n' "${result[1]:-}"
    exit 0
}

# Fast lock-free, zero-fork path: append directly to Quickshell's inotify-watched ctl file.
fast_ctl_send() {
    local pid="$1" hdr=""
    [[ -f "$ctl_file" ]] || return 1
    IFS= read -r hdr < "$ctl_file" || return 1
    [[ "$hdr" == $'ready\t'"$pid" ]] || return 1
    kill -0 "$pid" 2>/dev/null || return 1
    if [[ "$action" == menu ]]; then
        menu_pid="$pid"
        if [[ -n "${img_cache_dir:-}" ]]; then
            printf 'menu\t%s\t%s\t%s\t%s\n' "$menu_dir/lines" "$menu_dir/result" "$menu_dir/images" "$img_cache_dir" >> "$ctl_file"
        else
            printf 'menu\t%s\t%s\t%s\n' "$menu_dir/lines" "$menu_dir/result" "$menu_dir/images" >> "$ctl_file"
        fi
    else
        printf '%s\n' "$action" >> "$ctl_file"
    fi
}

if [[ -f "$instance_file" ]]; then
    inst_pid="" inst_qs="" inst_dir=""
    {
        IFS= read -r inst_pid || true
        IFS= read -r inst_qs || true
        IFS= read -r inst_dir || true
    } < "$instance_file"
    if [[ "$inst_pid" =~ ^[0-9]+$ ]] && { [[ "$action" == quit ]] || { [[ "$inst_dir" == "$project_dir" ]] && sources_fresh "$instance_file"; }; }; then
        if fast_ctl_send "$inst_pid"; then
            [[ "$action" != quit ]] || rm -f "$instance_file"
            finish
        fi
    fi
fi

qs_bin="$(command -v qs || command -v quickshell || true)"
if [[ -z "$qs_bin" ]]; then
    printf 'Install Quickshell 0.3+ first: https://quickshell.org\n' >&2
    exit 1
fi

exec 9>"$instance_dir/launch-$instance_tag.lock"
flock -x 9

# Runs the action in an instance, through the qs ipc command given.
request() {
    if [[ "$action" == menu ]]; then
        # The menu replies with its process ID, watched while it is open.
        menu_pid="$("$@" call spotlight showMenu "$menu_dir/lines" "$menu_dir/result" "$menu_dir/images" 2>/dev/null)" &&
            [[ "$menu_pid" =~ ^[0-9]+$ ]]
    else
        "$@" call spotlight "$action" >/dev/null 2>&1
    fi
}

if [[ -f "$instance_file" ]]; then
    mapfile -t instance < "$instance_file"
    if [[ "${instance[0]:-}" =~ ^[0-9]+$ && -x "${instance[1]:-}" ]]; then
        if [[ "$action" == quit ]] || { [[ "${instance[2]:-}" == "$project_dir" ]] && sources_fresh "$instance_file"; }; then
            if fast_ctl_send "${instance[0]}" || request "${instance[1]}" ipc --pid "${instance[0]}"; then
                [[ "$action" != quit ]] || rm -f "$instance_file"
                finish
            fi
        elif { ctl_hdr=""; [[ -f "$ctl_file" ]] && IFS= read -r ctl_hdr < "$ctl_file" && [[ "$ctl_hdr" == $'ready\t'"${instance[0]}" ]] && kill -0 "${instance[0]}" 2>/dev/null && printf 'quit\n' >> "$ctl_file"; } \
             || "${instance[1]}" ipc --pid "${instance[0]}" call spotlight quit >/dev/null 2>&1; then
            for _ in {1..10}; do
                kill -0 "${instance[0]}" 2>/dev/null || break
                sleep 0.03
            done
        fi
    fi
    rm -f "$instance_file"
fi

record_instance() {
    local instance_pid
    instance_pid="$("$qs_bin" ipc -p "$config_dir" call spotlight processId)"
    if [[ "$instance_pid" =~ ^[0-9]+$ ]]; then
        printf '%s\n' "$instance_pid" "$qs_bin" "$project_dir" > "$instance_file.tmp"
        mv -f "$instance_file.tmp" "$instance_file"
    fi
}

if request "$qs_bin" ipc -p "$config_dir"; then
    [[ "$action" == quit ]] || record_instance
    finish
fi
[[ "$action" != quit ]] || exit 0
if [[ "$action" == hide || "$action" == menu ]]; then
    export APPLESEARCH_HIDDEN=1
fi
if [[ "$config_dir" != "$project_dir" ]]; then
    # Quickshell deduplicates by config path; each namespace needs its own QML.
    # Apps still start through the original project's launch.sh.
    mkdir -p -m 700 "$config_dir"
    mkdir -p "$config_dir/fonts"
    for font_file in Geist.ttf OFL.txt; do
        cp "$project_dir/fonts/$font_file" "$config_dir/fonts/$font_file.tmp"
        mv -f "$config_dir/fonts/$font_file.tmp" "$config_dir/fonts/$font_file"
    done
    for qml_file in Config.qml Theme.qml Spring.qml rofi-search.js shell.qml; do
        cp "$project_dir/$qml_file" "$config_dir/$qml_file.tmp"
        mv -f "$config_dir/$qml_file.tmp" "$config_dir/$qml_file"
    done
fi
# Do not pass the launch lock to the resident daemon. Its startup log goes to
# stderr, as stdout carries a menu's chosen line.
"$qs_bin" -n -p "$config_dir" -d 9>&- >&2
record_instance
if [[ "$action" == menu ]] && ! request "$qs_bin" ipc -p "$config_dir"; then
    printf 'aial started, but its menu did not open\n' >&2
    exit 1
fi
finish
