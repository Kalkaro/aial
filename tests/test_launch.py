"""launch.sh's piped menus and namespaces, against a stand-in qs that answers like
the panel, and its app launches, against stand-in commands."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]

# Pretends to be Quickshell. Starting the daemon prints to stdout, as the real
# one does; ipc calls need a started instance. showMenu notes the images it is
# given, then answers with the line numbered FAKE_PICK, "cancel" cancels, and
# "never" leaves the menu open.
FAKE_QS = '''
import json, os, sys
from pathlib import Path
state = Path(os.environ["FAKE_QS_STATE"])
if sys.argv[1] != "ipc":
    print("No running instances")
    state.write_text(os.environ.get("APPLESEARCH_HIDDEN", ""))
    Path(f"{state}.namespace").write_text(os.environ["APPLESEARCH_NAMESPACE"])
    sys.exit(0)
if not state.exists():
    sys.exit(255)
call = sys.argv[sys.argv.index("spotlight") + 1:]
with open(f"{state}.calls", "a") as calls:
    calls.write(json.dumps(call) + "\\n")
if call[0] == "showMenu":
    images = Path(call[3])
    Path(f"{state}.images").write_text(json.dumps({image.name: image.read_text() for image in images.iterdir()}
                                                  if images.is_dir() else None))
    pick = os.environ["FAKE_PICK"]
    if pick != "never":
        lines = Path(call[1]).read_text().splitlines()
        Path(call[2] + ".tmp").write_text("cancelled\\n" if pick == "cancel" else f"selected\\n{lines[int(pick)]}\\n")
        os.replace(call[2] + ".tmp", call[2])
if call[0] in ("showMenu", "processId"):
    print(os.environ["FAKE_QS_PID"])
'''

# Stands in for systemd-run, a terminal or an app: records its arguments and
# working directory, then exits with STATUS.
FAKE_COMMAND = '''
import json, os, sys
from pathlib import Path
record = Path(os.environ["RECORDS"], Path(sys.argv[0]).name + ".json")
Path(f"{record}.tmp").write_text(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd()}))
os.replace(f"{record}.tmp", record)
sys.exit(STATUS)
'''

# Stands in for cliphist: decoding an ID prints "image ID", except for 404, an
# entry deleted since it was listed.
FAKE_CLIPHIST = '''
import sys
if sys.argv[1:2] != ["decode"] or sys.argv[2] == "404":
    sys.exit(1)
print(f"image {sys.argv[2]}", end="")
'''


class MenuTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        base = Path(self.temp.name)
        (base / "bin").mkdir()
        (base / "run").mkdir(mode=0o700)
        qs = base / "bin/qs"
        qs.write_text(f"#!{sys.executable}" + FAKE_QS)
        qs.chmod(0o755)
        self.state = base / "instance"
        self.runtime = base / "run"
        # The menu watches this process as the instance's.
        self.instance = subprocess.Popen(["sleep", "60"])
        self.env = {key: value for key, value in os.environ.items() if not key.startswith("APPLESEARCH_")}
        self.env.update(PATH=f"{base / 'bin'}{os.pathsep}{os.environ['PATH']}", XDG_RUNTIME_DIR=str(self.runtime),
                        WAYLAND_DISPLAY="wayland-test", FAKE_QS_STATE=str(self.state),
                        FAKE_QS_PID=str(self.instance.pid), FAKE_PICK="1")

    def tearDown(self):
        self.instance.kill()
        self.instance.wait()
        self.temp.cleanup()

    def launch(self, *args, lines=None, pick="1"):
        return subprocess.Popen([str(ROOT / "launch.sh"), *args], env=dict(self.env, FAKE_PICK=pick), text=True,
                                stdin=subprocess.DEVNULL if lines is None else subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def menu(self, lines, *args, pick="1"):
        process = self.launch(*args, lines=lines, pick=pick)
        return process.communicate(lines, timeout=10)[0], process.returncode

    def calls(self):
        path = Path(f"{self.state}.calls")
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def images(self):
        """The files in the last menu's images folder when it opened."""
        return json.loads(Path(f"{self.state}.images").read_text())

    def wait_for_call(self, name):
        deadline = time.monotonic() + 10
        while not any(call[0] == name for call in self.calls()):
            self.assertLess(time.monotonic(), deadline, f"no {name} call")
            time.sleep(0.02)

    def test_piped_lines_print_the_chosen_one_and_nothing_else(self):
        output, code = self.menu("1\tfirst\n2\tsecond  with\ttabs\n")
        # Even when the menu starts the instance, its log stays off stdout.
        self.assertEqual((output, code), ("2\tsecond  with\ttabs\n", 0))
        self.assertEqual(self.state.read_text(), "1", "a menu starts the panel hidden")
        show = next(call for call in self.calls() if call[0] == "showMenu")
        self.assertEqual(Path(show[3]), Path(show[1]).with_name("images"))
        self.assertEqual(self.images(), {})
        self.assertEqual(list((self.runtime / "applesearch").glob("menu.*")), [])
        # The running instance takes the next menu.
        self.assertEqual(self.menu("only\n", pick="0"), ("only\n", 0))

    def test_cliphist_images_are_decoded_for_the_menu(self):
        cliphist = Path(self.env["PATH"].split(os.pathsep)[0], "cliphist")
        cliphist.write_text(f"#!{sys.executable}" + FAKE_CLIPHIST)
        cliphist.chmod(0o755)
        image = "9\t[[ binary data 2 MiB png 1920x1080 ]]\n"
        lines = (image + "8\tplain text\n"
                 # Not cliphist's image lines: a third column, no ID.
                 + "7\t[[ binary data 1 KiB gif 1x1 ]]\textra\n"
                 + "[[ binary data 1 KiB png 1x1 ]]\n"
                 + "404\t[[ binary data 3 KiB jpeg 10x10 ]]\n"
                 + "".join(f"{n}\tfiller\n" for n in range(100, 195))
                 # The 101st line, past those the menu lists.
                 + "5\t[[ binary data 1 KiB png 2x2 ]]\n")
        self.assertEqual(self.menu(lines, pick="0"), (image, 0))
        self.assertEqual(self.images(), {"9": "image 9"})
        # A last line without a line break counts too.
        self.assertEqual(self.menu("3\t[[ binary data 1 KiB bmp 2x2 ]]", pick="0"),
                         ("3\t[[ binary data 1 KiB bmp 2x2 ]]\n", 0))
        self.assertEqual(self.images(), {"3": "image 3"})

    def test_the_default_namespace_is_aial_and_runs_in_place(self):
        process = self.launch("--hidden")
        output, _ = process.communicate(timeout=10)
        self.assertEqual((output, process.returncode), ("", 0))
        self.assertEqual(Path(f"{self.state}.namespace").read_text(), "aial")
        self.assertEqual(list((self.runtime / "applesearch").glob("config-*")), [])

    def test_a_namespace_runs_from_a_copy_of_every_source_file(self):
        process = self.launch("-n", "other", "--hidden")
        output, _ = process.communicate(timeout=10)
        self.assertEqual((output, process.returncode), ("", 0))
        self.assertEqual(Path(f"{self.state}.namespace").read_text(), "other")
        (copy,) = (self.runtime / "applesearch").glob("config-*")
        self.assertEqual({path.name for path in copy.iterdir()},
                         {path.name for path in ROOT.glob("*.qml")} | {"rofi-search.js", "fonts"})
        self.assertEqual({path.name for path in (copy / "fonts").iterdir()}, {"Geist.ttf", "OFL.txt"})

    def test_cancelled_and_empty_menus_exit_1(self):
        self.assertEqual(self.menu("a\nb\n", pick="cancel"), ("", 1))
        self.state.unlink()
        self.assertEqual(self.menu(""), ("", 1))
        self.assertFalse(self.state.exists(), "empty input does not start the panel")

    def test_other_launches_run_while_a_menu_waits(self):
        menu = self.launch(lines="a\nb\n", pick="never")
        menu.stdin.write("a\nb\n")
        menu.stdin.close()
        self.wait_for_call("showMenu")
        toggle = self.launch()
        self.assertEqual(toggle.wait(timeout=5), 0)
        self.assertEqual(self.calls()[-1], ["toggle"])
        # A menu whose instance stopped without answering ends instead of waiting forever.
        self.instance.kill()
        self.instance.wait()
        self.assertEqual(menu.wait(timeout=5), 1)
        self.assertEqual(menu.stdout.read(), "")
        menu.stdout.close()
        menu.stderr.close()
        toggle.stdout.close()
        toggle.stderr.close()

    def test_fast_ctl_bypasses_qs_ipc(self):
        # Start once via qs ipc so instance_file is written.
        proc = self.launch("--hidden")
        proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 0)
        calls_before = len(self.calls())
        # Simulate shell.qml creating its inotify-watched control file.
        ctl = self.runtime / "applesearch" / "ctl-wayland-test"
        ctl.write_text(f"ready\t{self.instance.pid}\n")
        # Subsequent toggles append straight to ctl without invoking qs ipc.
        proc2 = self.launch()
        proc2.communicate(timeout=10)
        self.assertEqual(proc2.returncode, 0)
        self.assertEqual(len(self.calls()), calls_before)
        self.assertEqual(ctl.read_text().splitlines(), [f"ready\t{self.instance.pid}", "toggle"])

    def test_cliphist_image_cache_avoids_repeated_decodes(self):
        cache_dir = Path(self.temp.name) / "xdg-cache"
        (cache_dir / "cliphist").mkdir(parents=True)
        (cache_dir / "cliphist" / "db").write_bytes(b"fake-db")
        self.env["XDG_CACHE_HOME"] = str(cache_dir)
        log = Path(self.temp.name) / "decode.log"
        cliphist = Path(self.env["PATH"].split(os.pathsep)[0], "cliphist")
        cliphist.write_text(
            f"#!{sys.executable}\nimport sys\n"
            f"open({str(log)!r}, 'a').write(sys.argv[2] + '\\n')\n"
            f"print(f'image {{sys.argv[2]}}', end='')\n"
        )
        cliphist.chmod(0o755)
        lines = "11\t[[ binary data 1 MiB png 640x480 ]]\n12\t[[ binary data 2 MiB png 800x600 ]]\n"
        self.assertEqual(self.menu(lines, pick="0"), ("11\t[[ binary data 1 MiB png 640x480 ]]\n", 0))
        self.assertEqual(self.images(), {"11": "image 11", "12": "image 12"})
        self.assertEqual(sorted(log.read_text().splitlines()), ["11", "12"])
        # Second open reuses cached images via hardlink without invoking cliphist again.
        self.assertEqual(self.menu(lines, pick="1"), ("12\t[[ binary data 2 MiB png 800x600 ]]\n", 0))
        self.assertEqual(self.images(), {"11": "image 11", "12": "image 12"})
        self.assertEqual(sorted(log.read_text().splitlines()), ["11", "12"])

    def test_fast_ctl_menu_passes_stable_imgcache_path(self):
        # Start once so instance_file exists, then attach a fake ready ctl file.
        proc = self.launch("--hidden")
        proc.communicate(timeout=10)
        self.assertEqual(proc.returncode, 0)
        ctl = self.runtime / "applesearch" / "ctl-wayland-test"
        ctl.write_text(f"ready\t{self.instance.pid}\n")

        cache_dir = Path(self.temp.name) / "xdg-cache"
        (cache_dir / "cliphist").mkdir(parents=True)
        (cache_dir / "cliphist" / "db").write_bytes(b"fake-db")
        self.env["XDG_CACHE_HOME"] = str(cache_dir)
        cliphist = Path(self.env["PATH"].split(os.pathsep)[0], "cliphist")
        cliphist.write_text(f"#!{sys.executable}" + FAKE_CLIPHIST)
        cliphist.chmod(0o755)

        lines = "11\t[[ binary data 1 MiB png 640x480 ]]\n"
        menu_proc = self.launch(lines=lines)
        menu_proc.stdin.write(lines)
        menu_proc.stdin.close()

        deadline = time.monotonic() + 5
        menu_line = ""
        while time.monotonic() < deadline:
            ctl_lines = ctl.read_text().splitlines()
            if len(ctl_lines) >= 2:
                menu_line = ctl_lines[1]
                break
            time.sleep(0.01)
        self.assertTrue(menu_line.startswith("menu\t"), f"expected menu ctl line, got {menu_line!r}")
        parts = menu_line.split("\t")
        self.assertEqual(len(parts), 5, f"expected 5 columns with imgcache path, got {parts!r}")
        self.assertTrue(Path(parts[4]).is_dir())
        self.assertTrue((Path(parts[4]) / "11-1_MiB_png_640x480").is_file())
        # Answer the menu so the launcher exits cleanly.
        Path(parts[2]).write_text("selected\n" + lines)
        out, _ = menu_proc.communicate(timeout=5)
        self.assertEqual((out, menu_proc.returncode), (lines, 0))


class RunTests(unittest.TestCase):
    """--run, which the panel starts apps with."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name).resolve()
        self.bin = self.base / "bin"
        self.records = self.base / "records"
        self.bin.mkdir()
        self.records.mkdir()
        # Nothing else is on PATH, so no real terminal or systemd-run is found.
        for tool in ("dirname", "setsid"):
            (self.bin / tool).symlink_to(shutil.which(tool))
        self.env = dict(PATH=str(self.bin), HOME=str(self.base), RECORDS=str(self.records))

    def tearDown(self):
        self.temp.cleanup()

    def fake(self, name, status=0):
        path = self.bin / name
        path.write_text(f"#!{sys.executable}" + FAKE_COMMAND.replace("STATUS", str(status)))
        path.chmod(0o755)
        return path

    def run_app(self, *args, **env):
        return subprocess.run([shutil.which("bash"), str(ROOT / "launch.sh"), "--run", *args],
                              env=dict(self.env, **env), text=True, capture_output=True, timeout=10)

    def record(self, name):
        """What a fake was run with. Apps started directly run in the background."""
        path = self.records / f"{name}.json"
        deadline = time.monotonic() + 5
        while not path.exists():
            self.assertLess(time.monotonic(), deadline, f"{name} did not run")
            time.sleep(0.02)
        return json.loads(path.read_text())

    def test_apps_start_in_a_systemd_unit_with_the_session_display(self):
        self.fake("systemd-run")
        result = self.run_app("--directory", "/srv", "--", "mpv", "--player-operation-mode=pseudo-gui", "a b",
                              WAYLAND_DISPLAY="wayland-7", XDG_CURRENT_DESKTOP="Hyprland")
        self.assertEqual(result.returncode, 0, result.stderr)
        command = self.record("systemd-run")["argv"]
        for option in ("--user", "--collect", "--property=ExitType=cgroup", "--setenv=WAYLAND_DISPLAY=wayland-7",
                       "--setenv=XDG_CURRENT_DESKTOP=Hyprland", "--working-directory=/srv"):
            self.assertIn(option, command)
        self.assertFalse([option for option in command if option.startswith("--setenv=DISPLAY")],
                         "unset variables are left out")
        self.assertEqual(command[command.index("--"):], ["--", "mpv", "--player-operation-mode=pseudo-gui", "a b"])

    def test_apps_start_directly_without_a_working_systemd_run(self):
        self.fake("mpv")
        directory = self.base / "work"
        directory.mkdir()
        self.assertEqual(self.run_app("--directory", str(directory), "--", "mpv", "a b").returncode, 0)
        self.assertEqual(self.record("mpv"), {"argv": ["a b"], "cwd": str(directory)})
        (self.records / "mpv.json").unlink()
        # For example, without a user bus.
        self.fake("systemd-run", status=1)
        result = self.run_app("--", "mpv")
        self.assertIn("starting directly", result.stderr)
        self.assertEqual(self.record("mpv"), {"argv": [], "cwd": str(self.base)})

    def test_terminal_apps_prefer_terminal_then_known_emulators(self):
        self.fake("systemd-run")
        alacritty, foot = self.fake("alacritty"), self.fake("foot")
        self.run_app("--terminal", "--", "btop", TERMINAL="alacritty")
        self.assertEqual(self.record("systemd-run")["argv"][-4:], ["--", str(alacritty), "-e", "btop"])
        self.run_app("--terminal", "--", "btop")
        self.assertEqual(self.record("systemd-run")["argv"][-3:], ["--", str(foot), "btop"])
        alacritty.unlink()
        foot.unlink()
        (self.records / "systemd-run.json").unlink()
        result = self.run_app("--terminal", "--", "btop")
        self.assertEqual((result.returncode, result.stderr), (1, "No terminal emulator found for this application\n"))
        self.assertFalse((self.records / "systemd-run.json").exists())

    def test_an_entry_without_a_command_starts_nothing(self):
        self.fake("systemd-run")
        result = self.run_app("--")
        self.assertEqual((result.returncode, result.stderr), (1, "This application has no command to run\n"))
        self.assertFalse((self.records / "systemd-run.json").exists())


FAKE_YTDLP = '''
import json, os, signal, sys, time
from pathlib import Path

args = sys.argv[1:]
mode = os.environ.get("FAKE_YTDLP_MODE", "ok")
out_tmpl = args[args.index("-o") + 1]
dl_dir = Path(out_tmpl).parent
# --print-to-file appears twice: meta file and filepath file.
ptf = [i for i, a in enumerate(args) if a == "--print-to-file"]
meta_file = Path(args[ptf[0] + 2])
path_file = Path(args[ptf[1] + 2])
url = args[-1]

if os.environ.get("FAKE_YTDLP_RECORD"):
    Path(os.environ["FAKE_YTDLP_RECORD"]).write_text(json.dumps(args))

if mode == "unsupported":
    print(f"ERROR: Unsupported URL: {url}", file=sys.stderr)
    sys.exit(1)
if mode == "error":
    print("ERROR: Private video", file=sys.stderr)
    sys.exit(1)
if mode == "hang":
    Path(os.environ["FAKE_YTDLP_STARTED"]).write_text(str(os.getpid()))
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
    time.sleep(30)
    sys.exit(0)

if mode == "twitter":
    extractor, uploader, title = "Twitter", "Poster Name", "Poster Name - Look at this clip"
else:
    extractor, uploader, title = "Youtube", "Channel", "Demo Video"

print(f"AIAL_META {extractor}\\t{uploader}\\t{title}", flush=True)
print("AIAL_PROGRESS  50.0%", flush=True)
meta_file.write_text(f"{extractor}\\t{uploader}\\t{title}\\n")
video = dl_dir / f"{title}.mp4"
video.write_bytes(os.environ.get("FAKE_YTDLP_CONTENT", "fake-video").encode())
if mode != "no-thumb":
    (dl_dir / f"{title}.jpg").write_bytes(b"fake-jpg")
if os.environ.get("FAKE_YTDLP_CALLS"):
    with open(os.environ["FAKE_YTDLP_CALLS"], "a") as fh:
        fh.write(url + "\\n")
path_file.write_text(str(video) + "\\n")
'''


class DownloadTests(unittest.TestCase):
    """--download, which the panel runs against the user's yt-dlp."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.base = Path(self.temp.name).resolve()
        self.bin = self.base / "bin"
        self.runtime = self.base / "run"
        self.bin.mkdir()
        self.runtime.mkdir(mode=0o700)
        for tool in ("dirname", "mkdir", "mktemp", "ls", "tail", "rm", "mv", "head", "grep", "cat", "sha256sum"):
            (self.bin / tool).symlink_to(shutil.which(tool))
        self.env = dict(PATH=str(self.bin), HOME=str(self.base), XDG_RUNTIME_DIR=str(self.runtime))

    def tearDown(self):
        self.temp.cleanup()

    def install_ytdlp(self, marker=""):
        path = self.bin / "yt-dlp"
        path.write_text(f"#!{sys.executable}\n{marker}" + FAKE_YTDLP)
        path.chmod(0o755)
        return path

    def run_download(self, *args, **env):
        return subprocess.run([shutil.which("bash"), str(ROOT / "launch.sh"), "--download", *args],
                              env=dict(self.env, **env), text=True, capture_output=True, timeout=10)

    def test_missing_ytdlp_exits_127(self):
        result = self.run_download("--", "https://example.com/watch?v=1")
        self.assertEqual(result.returncode, 127)
        self.assertIn("yt-dlp is not installed", result.stderr)

    def test_successful_download_saves_to_downloads_and_keeps_thumb_in_runtime(self):
        self.install_ytdlp()
        record = self.base / "args.json"
        result = self.run_download("--", "https://youtu.be/abc", FAKE_YTDLP_RECORD=str(record))
        self.assertEqual(result.returncode, 0, result.stderr)
        lines = result.stdout.splitlines()
        self.assertIn("AIAL_META Youtube\tChannel\tDemo Video", lines)
        self.assertIn("AIAL_PROGRESS  50.0%", lines)
        thumb = Path(next(line.removeprefix("AIAL_THUMB ") for line in lines if line.startswith("AIAL_THUMB ")))
        video = Path(next(line.removeprefix("AIAL_FILE ") for line in lines if line.startswith("AIAL_FILE ")))
        self.assertEqual(video, self.base / "Downloads/Demo Video.mp4")
        self.assertTrue(video.is_file())
        self.assertTrue(thumb.is_file())
        self.assertEqual(thumb.parent, self.runtime / "applesearch")
        self.assertEqual([p.name for p in (self.base / "Downloads").iterdir()], ["Demo Video.mp4"])
        args = json.loads(record.read_text())
        self.assertIn("--no-playlist", args)
        self.assertIn("--playlist-items", args)
        self.assertNotIn("--convert-thumbnails", args, "skipped without ffmpeg")

    def test_custom_directory_and_collision_avoidance(self):
        self.install_ytdlp()
        first = self.run_download("--directory", "~/Videos", "--", "https://youtu.be/abc",
                                  FAKE_YTDLP_CONTENT="video-one")
        second = self.run_download("--directory", "~/Videos", "--", "https://youtu.be/def",
                                   FAKE_YTDLP_CONTENT="video-two")
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(second.returncode, 0, second.stderr)
        file1 = Path(next(l.removeprefix("AIAL_FILE ") for l in first.stdout.splitlines() if l.startswith("AIAL_FILE ")))
        file2 = Path(next(l.removeprefix("AIAL_FILE ") for l in second.stdout.splitlines() if l.startswith("AIAL_FILE ")))
        self.assertEqual(file1, self.base / "Videos/Demo Video.mp4")
        self.assertEqual(file2, self.base / "Videos/Demo Video (2).mp4")

    def test_duplicate_url_reuses_existing_file_without_redownloading(self):
        self.install_ytdlp()
        calls = self.base / "ytdlp.calls"
        first = self.run_download("--directory", "~/Videos", "--", "https://x.com/poster/status/123?s=20&t=abc",
                                  FAKE_YTDLP_MODE="twitter", FAKE_YTDLP_CALLS=str(calls))
        second = self.run_download("--directory", "~/Videos", "--", "https://twitter.com/poster/status/123",
                                   FAKE_YTDLP_MODE="twitter", FAKE_YTDLP_CALLS=str(calls))
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(second.returncode, 0, second.stderr)
        file1 = Path(next(l.removeprefix("AIAL_FILE ") for l in first.stdout.splitlines() if l.startswith("AIAL_FILE ")))
        file2 = Path(next(l.removeprefix("AIAL_FILE ") for l in second.stdout.splitlines() if l.startswith("AIAL_FILE ")))
        self.assertEqual(file1, self.base / "Videos/Look at this clip.mp4")
        self.assertEqual(file2, file1)
        self.assertIn("AIAL_META Twitter\tPoster Name\tPoster Name - Look at this clip", second.stdout.splitlines())
        self.assertEqual(calls.read_text().splitlines(), ["https://x.com/poster/status/123?s=20&t=abc"])
        self.assertEqual([p.name for p in (self.base / "Videos").iterdir()], ["Look at this clip.mp4"])
        # Deleting the file triggers a fresh download again.
        file1.unlink()
        third = self.run_download("--directory", "~/Videos", "--", "https://twitter.com/poster/status/123",
                                  FAKE_YTDLP_MODE="twitter", FAKE_YTDLP_CALLS=str(calls))
        self.assertEqual(third.returncode, 0, third.stderr)
        self.assertEqual(len(calls.read_text().splitlines()), 2)
        self.assertTrue(file1.is_file())

    def test_identical_content_from_different_url_reuses_existing_file(self):
        self.install_ytdlp()
        first = self.run_download("--directory", "~/Videos", "--", "https://youtu.be/abc")
        second = self.run_download("--directory", "~/Videos", "--", "https://www.youtube.com/watch?v=abc")
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(second.returncode, 0, second.stderr)
        file1 = Path(next(l.removeprefix("AIAL_FILE ") for l in first.stdout.splitlines() if l.startswith("AIAL_FILE ")))
        file2 = Path(next(l.removeprefix("AIAL_FILE ") for l in second.stdout.splitlines() if l.startswith("AIAL_FILE ")))
        self.assertEqual(file1, self.base / "Videos/Demo Video.mp4")
        self.assertEqual(file2, file1)
        self.assertEqual([p.name for p in (self.base / "Videos").iterdir()], ["Demo Video.mp4"])

    def test_twitter_poster_name_is_stripped_from_filename(self):
        self.install_ytdlp()
        result = self.run_download("--", "https://x.com/poster/status/123", FAKE_YTDLP_MODE="twitter")
        self.assertEqual(result.returncode, 0, result.stderr)
        video = Path(next(l.removeprefix("AIAL_FILE ") for l in result.stdout.splitlines() if l.startswith("AIAL_FILE ")))
        self.assertEqual(video, self.base / "Downloads/Look at this clip.mp4")
        self.assertTrue(video.is_file())

    def test_convert_thumbnails_enabled_when_ffmpeg_is_present(self):
        self.install_ytdlp()
        ffmpeg = self.bin / "ffmpeg"
        ffmpeg.write_text("#!/bin/sh\nexit 0\n")
        ffmpeg.chmod(0o755)
        record = self.base / "args.json"
        result = self.run_download("--", "https://youtu.be/abc", FAKE_YTDLP_RECORD=str(record))
        self.assertEqual(result.returncode, 0, result.stderr)
        args = json.loads(record.read_text())
        self.assertIn("--convert-thumbnails", args)

    def test_unsupported_url_exits_3_and_cleans_up(self):
        self.install_ytdlp()
        result = self.run_download("--", "https://github.com/Kalkaro/aial", FAKE_YTDLP_MODE="unsupported")
        self.assertEqual(result.returncode, 3)
        self.assertEqual(list((self.runtime / "applesearch").glob("dl-*")), [])

    def test_failed_download_exits_nonzero_and_cleans_up(self):
        self.install_ytdlp()
        result = self.run_download("--", "https://x.com/user/status/1", FAKE_YTDLP_MODE="error")
        self.assertEqual(result.returncode, 1)
        self.assertEqual(list((self.runtime / "applesearch").glob("dl-*")), [])

    def test_sigterm_cancels_ytdlp_and_removes_partial_directory(self):
        self.install_ytdlp()
        started = self.base / "started"
        proc = subprocess.Popen(
            [shutil.which("bash"), str(ROOT / "launch.sh"), "--download", "--", "https://youtu.be/slow"],
            env=dict(self.env, FAKE_YTDLP_MODE="hang", FAKE_YTDLP_STARTED=str(started)),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        deadline = time.monotonic() + 5
        while not started.exists():
            self.assertLess(time.monotonic(), deadline, "yt-dlp did not start")
            time.sleep(0.02)
        proc.terminate()
        proc.wait(timeout=5)
        proc.stdout.close()
        proc.stderr.close()
        self.assertEqual(list((self.runtime / "applesearch").glob("dl-*")), [])


if __name__ == "__main__":
    unittest.main()
