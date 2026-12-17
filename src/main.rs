use std::env;
use std::ffi::{c_void, CString, OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{self, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

// Minimal Linux libc bindings so this compiles with zero external crates.
#[repr(C)]
struct PollFd {
    fd: i32,
    events: i16,
    revents: i16,
}

const LOCK_EX: i32 = 2;
const POLLIN: i16 = 0x0001;
const IN_CLOEXEC: i32 = 0o2000000;
const IN_NONBLOCK: i32 = 0o4000;
const IN_CLOSE_WRITE: u32 = 0x0000_0008;
const IN_MOVED_TO: u32 = 0x0000_0080;
const IN_CREATE: u32 = 0x0000_0100;
const F_DUPFD_CLOEXEC: i32 = 1030;
const SIGHUP: i32 = 1;
const SIGINT: i32 = 2;
const SIGTERM: i32 = 15;
const S_IFMT: u32 = 0o170000;
const S_IFIFO: u32 = 0o010000;
const S_IFREG: u32 = 0o100000;

extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
    fn kill(pid: i32, sig: i32) -> i32;
    fn setsid() -> i32;
    fn inotify_init1(flags: i32) -> i32;
    fn inotify_add_watch(fd: i32, pathname: *const i8, mask: u32) -> i32;
    fn poll(fds: *mut PollFd, nfds: usize, timeout: i32) -> i32;
    fn read(fd: i32, buf: *mut c_void, count: usize) -> isize;
    fn close(fd: i32) -> i32;
    fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    fn signal(sig: i32, handler: extern "C" fn(i32)) -> usize;
    fn getpid() -> i32;
}

static SIGNALED: AtomicBool = AtomicBool::new(false);
static CHILD_PID: AtomicI32 = AtomicI32::new(0);

extern "C" fn handle_signal(_sig: i32) {
    SIGNALED.store(true, Ordering::SeqCst);
    let pid = CHILD_PID.load(Ordering::SeqCst);
    if pid > 0 {
        unsafe {
            kill(pid, SIGTERM);
        }
    }
}

fn install_signal_handlers() {
    unsafe {
        signal(SIGHUP, handle_signal);
        signal(SIGINT, handle_signal);
        signal(SIGTERM, handle_signal);
    }
}

fn pid_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    unsafe { kill(pid, 0) == 0 }
}

fn stdin_is_pipe_or_file() -> bool {
    use std::mem::ManuallyDrop;
    use std::os::fd::FromRawFd;
    let stdin_file = ManuallyDrop::new(unsafe { File::from_raw_fd(0) });
    if let Ok(meta) = stdin_file.metadata() {
        let ftype = meta.mode() & S_IFMT;
        return ftype == S_IFIFO || ftype == S_IFREG;
    }
    false
}

// Standard FIPS 180-4 SHA-256 (used only for non-default namespace tags).
fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64) * 8;
    let mut msg = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    let mut w = [0u32; 64];
    for chunk in msg.chunks_exact(64) {
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    let mut hex = String::with_capacity(64);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for word in h {
        for shift in (0..8).rev() {
            let nib = ((word >> (shift * 4)) & 0xf) as usize;
            hex.push(HEX[nib] as char);
        }
    }
    hex
}

fn find_in_path(name: &OsStr) -> Option<PathBuf> {
    let name_bytes = name.as_bytes();
    if name_bytes.is_empty() {
        return None;
    }
    if name_bytes.contains(&b'/') {
        let p = PathBuf::from(name);
        return is_executable(&p).then_some(p);
    }
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn is_executable(path: &Path) -> bool {
    fs::metadata(path)
        .map(|m| m.is_file() && (m.mode() & 0o111) != 0)
        .unwrap_or(false)
}

fn ensure_dir_700(dir: &Path) -> io::Result<()> {
    if dir.is_dir() {
        return Ok(());
    }
    fs::create_dir_all(dir)?;
    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    Ok(())
}

fn make_temp_dir(parent: &Path, prefix: &str) -> io::Result<PathBuf> {
    let pid = unsafe { getpid() } as u64;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mut seed = nanos ^ (pid.wrapping_mul(0x9e3779b97f4a7c15));
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    for _ in 0..128 {
        let mut suffix = String::with_capacity(6);
        for _ in 0..6 {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            suffix.push(CHARS[(seed as usize) % CHARS.len()] as char);
        }
        let candidate = parent.join(format!("{prefix}{suffix}"));
        match fs::create_dir(&candidate) {
            Ok(()) => {
                let _ = fs::set_permissions(&candidate, fs::Permissions::from_mode(0o700));
                return Ok(candidate);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "failed to create temp directory",
    ))
}

struct TempDirGuard {
    path: PathBuf,
}
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn resolve_project_dir() -> PathBuf {
    if let Some(dir) = env::var_os("APPLESEARCH_PROJECT_DIR") {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    if let Ok(exe) = env::current_exe() {
        if let Some(parent) = exe.parent() {
            return parent.to_path_buf();
        }
    }
    env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

// -------------------- --run --------------------

fn find_terminal() -> Result<Vec<OsString>, ()> {
    let mut candidates: Vec<OsString> = Vec::with_capacity(13);
    if let Some(term) = env::var_os("TERMINAL") {
        if !term.is_empty() {
            candidates.push(term);
        }
    }
    for name in [
        "xdg-terminal-exec",
        "kitty",
        "foot",
        "alacritty",
        "wezterm",
        "ghostty",
        "konsole",
        "gnome-terminal",
        "kgx",
        "xfce4-terminal",
        "xterm",
    ] {
        candidates.push(OsString::from(name));
    }
    for name in candidates {
        let Some(exe) = find_in_path(&name) else {
            continue;
        };
        let base = Path::new(&name)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let mut out = vec![exe.into_os_string()];
        match base {
            "xdg-terminal-exec" | "kitty" | "foot" => {}
            "wezterm" => {
                out.push(OsString::from("start"));
                out.push(OsString::from("--"));
            }
            "gnome-terminal" => out.push(OsString::from("--")),
            "xfce4-terminal" => out.push(OsString::from("-x")),
            _ => out.push(OsString::from("-e")),
        }
        return Ok(out);
    }
    eprintln!("No terminal emulator found for this application");
    Err(())
}

fn start_app(args: &[OsString]) -> i32 {
    let mut use_terminal = false;
    let mut directory = OsString::new();
    let mut i = 0;
    while i < args.len() && args[i] != "--" {
        if args[i] == "--terminal" {
            use_terminal = true;
        } else if args[i] == "--directory" {
            if i + 1 < args.len() {
                directory = args[i + 1].clone();
                i += 1;
            }
        }
        i += 1;
    }
    if i >= args.len() || args.len() - i < 2 {
        eprintln!("This application has no command to run");
        return 1;
    }
    let mut cmd_args: Vec<OsString> = Vec::new();
    if use_terminal {
        match find_terminal() {
            Ok(term) => cmd_args.extend(term),
            Err(()) => return 1,
        }
    }
    cmd_args.extend_from_slice(&args[i + 1..]);

    if let Some(sd_run) = find_in_path(OsStr::new("systemd-run")) {
        let mut cmd = Command::new(sd_run);
        cmd.args(["--user", "--quiet", "--collect", "--property=ExitType=cgroup"]);
        for name in [
            "WAYLAND_DISPLAY",
            "DISPLAY",
            "XDG_CURRENT_DESKTOP",
            "XDG_SESSION_TYPE",
            "XDG_SESSION_DESKTOP",
            "HYPRLAND_INSTANCE_SIGNATURE",
            "SWAYSOCK",
        ] {
            if let Some(val) = env::var_os(name) {
                let mut opt = OsString::from("--setenv=");
                opt.push(name);
                opt.push("=");
                opt.push(val);
                cmd.arg(opt);
            }
        }
        if !directory.is_empty() {
            let mut opt = OsString::from("--working-directory=");
            opt.push(&directory);
            cmd.arg(opt);
        }
        cmd.arg("--").args(&cmd_args).stdin(Stdio::null());
        if let Ok(status) = cmd.status() {
            if status.success() {
                return 0;
            }
        }
        eprintln!("systemd-run failed, starting directly");
    }

    let work_dir = if !directory.is_empty() {
        PathBuf::from(&directory)
    } else {
        env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/"))
    };
    let mut cmd = Command::new(&cmd_args[0]);
    cmd.args(&cmd_args[1..])
        .current_dir(work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    unsafe {
        cmd.pre_exec(|| {
            setsid();
            Ok(())
        });
    }
    match cmd.spawn() {
        Ok(_) => 0,
        Err(e) => {
            eprintln!("Failed to start application: {e}");
            1
        }
    }
}

// -------------------- --download --------------------

fn move_file_cross_fs(src: &Path, dst: &Path) -> io::Result<()> {
    match fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(_) => {
            fs::copy(src, dst)?;
            fs::remove_file(src)?;
            Ok(())
        }
    }
}

fn is_twitter_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("https://") {
        r
    } else if let Some(r) = lower.strip_prefix("http://") {
        r
    } else {
        return false;
    };
    let host = rest.split('/').next().unwrap_or("");
    for domain in ["x.com", "twitter.com", "vxtwitter.com", "fxtwitter.com", "fixupx.com"] {
        if host == domain || host.ends_with(&format!(".{domain}")) {
            return true;
        }
    }
    false
}

fn canonicalize_download_url(url: &str) -> String {
    let trimmed = url.trim();
    let no_frag = trimmed.split('#').next().unwrap_or(trimmed);
    if is_twitter_url(no_frag) {
        let after_scheme = no_frag
            .find("://")
            .map(|p| &no_frag[p + 3..])
            .unwrap_or(no_frag);
        if let Some(slash) = after_scheme.find('/') {
            let path = after_scheme[slash..].split('?').next().unwrap_or("");
            if path.contains("/status/") {
                return format!("https://x.com{}", path.trim_end_matches('/'));
            }
        }
    }
    no_frag.to_string()
}

fn files_identical(a: &Path, b: &Path) -> bool {
    let (Ok(ma), Ok(mb)) = (fs::metadata(a), fs::metadata(b)) else {
        return false;
    };
    if !ma.is_file() || !mb.is_file() || ma.len() != mb.len() {
        return false;
    }
    let (Ok(mut fa), Ok(mut fb)) = (File::open(a), File::open(b)) else {
        return false;
    };
    let mut ba = [0u8; 65536];
    let mut bb = [0u8; 65536];
    let mut remaining = ma.len();
    while remaining > 0 {
        let chunk = (remaining as usize).min(ba.len());
        if fa.read_exact(&mut ba[..chunk]).is_err() || fb.read_exact(&mut bb[..chunk]).is_err() {
            return false;
        }
        if ba[..chunk] != bb[..chunk] {
            return false;
        }
        remaining -= chunk as u64;
    }
    true
}

fn download_media(args: &[OsString]) -> i32 {
    let mut target_dir = String::new();
    let mut url = String::new();
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--directory" {
            if i + 1 < args.len() {
                target_dir = args[i + 1].to_string_lossy().into_owned();
                i += 1;
            }
        } else if args[i] == "--" {
            if i + 1 < args.len() {
                url = args[i + 1].to_string_lossy().into_owned();
            }
            break;
        } else {
            url = args[i].to_string_lossy().into_owned();
        }
        i += 1;
    }

    if url.is_empty() {
        eprintln!("No URL to download");
        return 2;
    }
    let Some(ytdlp_bin) = find_in_path(OsStr::new("yt-dlp")) else {
        eprintln!("yt-dlp is not installed");
        return 127;
    };

    let home = env::var("HOME").unwrap_or_default();
    let target_path = if target_dir.is_empty() {
        if let Ok(xdg_dl) = env::var("XDG_DOWNLOAD_DIR") {
            if !xdg_dl.is_empty() {
                PathBuf::from(xdg_dl)
            } else {
                Path::new(&home).join("Downloads")
            }
        } else {
            Path::new(&home).join("Downloads")
        }
    } else if target_dir == "~" {
        PathBuf::from(&home)
    } else if let Some(rest) = target_dir.strip_prefix("~/") {
        Path::new(&home).join(rest)
    } else {
        PathBuf::from(&target_dir)
    };
    if fs::create_dir_all(&target_path).is_err() {
        return 1;
    }

    // Persistent URL-to-file cache so re-pasting the same URL reuses the existing download immediately.
    let cache_home = env::var("XDG_CACHE_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{home}/.cache"));
    let dl_cache_dir = Path::new(&cache_home).join("applesearch/downloads");
    let canonical_url = canonicalize_download_url(&url);
    let cache_key = sha256_hex(format!("{}\n{}", target_path.to_string_lossy(), canonical_url).as_bytes());
    let cache_file = dl_cache_dir.join(&cache_key);
    if let Ok(cached) = fs::read_to_string(&cache_file) {
        let mut lines = cached.lines();
        let cached_file = lines.next().unwrap_or("");
        let cached_thumb = lines.next().unwrap_or("");
        let cached_meta = lines.next().unwrap_or("");
        if !cached_file.is_empty()
            && fs::metadata(cached_file)
                .map(|m| m.is_file() && m.len() > 0)
                .unwrap_or(false)
        {
            if !cached_meta.is_empty() {
                println!("AIAL_META {cached_meta}");
            }
            if !cached_thumb.is_empty() && Path::new(cached_thumb).is_file() {
                println!("AIAL_THUMB {cached_thumb}");
            }
            println!("AIAL_FILE {cached_file}");
            return 0;
        }
    }

    let stage_root = PathBuf::from(env::var("XDG_RUNTIME_DIR").unwrap_or_else(|_| "/tmp".into()))
        .join("applesearch");
    if ensure_dir_700(&stage_root).is_err() {
        return 1;
    }

    // Keep at most 20 recent preview thumbnails in tmpfs.
    if let Ok(entries) = fs::read_dir(&stage_root) {
        let mut thumbs: Vec<(SystemTime, PathBuf)> = entries
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with("thumb-"))
            .map(|e| {
                let mtime = e
                    .metadata()
                    .and_then(|m| m.modified())
                    .unwrap_or(UNIX_EPOCH);
                (mtime, e.path())
            })
            .collect();
        if thumbs.len() > 20 {
            thumbs.sort_by(|a, b| b.0.cmp(&a.0));
            for (_, p) in thumbs.into_iter().skip(20) {
                let _ = fs::remove_file(p);
            }
        }
    }

    install_signal_handlers();

    let Ok(dl_dir) = make_temp_dir(&stage_root, "dl-") else {
        return 1;
    };
    let _guard = TempDirGuard {
        path: dl_dir.clone(),
    };
    let err_file = dl_dir.join(".stderr");
    let path_file = dl_dir.join(".filepath");
    let meta_file = dl_dir.join(".meta");

    let has_ffmpeg = find_in_path(OsStr::new("ffmpeg")).is_some()
        || File::open(&ytdlp_bin)
            .and_then(|mut f| {
                let mut buf = [0u8; 8192];
                let n = f.read(&mut buf)?;
                Ok(buf[..n].windows(6).any(|w| w == b"ffmpeg"))
            })
            .unwrap_or(false);

    let Ok(stderr_f) = File::create(&err_file) else {
        return 1;
    };

    let mut cmd = Command::new(&ytdlp_bin);
    cmd.args([
        "--ies",
        "all,-generic",
        "--no-playlist",
        "--playlist-items",
        "1",
        "--no-simulate",
        "--progress",
        "--progress-delta",
        "0.15",
        "--newline",
        "--no-warnings",
        "--write-thumbnail",
    ]);
    if has_ffmpeg {
        cmd.args(["--convert-thumbnails", "jpg"]);
    }
    cmd.args([
        "-S",
        "ext:mp4:m4a",
        "-o",
        &format!("{}/%(title).80B.%(ext)s", dl_dir.to_string_lossy()),
        "--progress-template",
        "download:AIAL_PROGRESS %(progress._percent_str)s",
        "--progress-template",
        "postprocess:AIAL_PROGRESS merging",
        "--print",
        "before_dl:AIAL_META %(extractor_key)s\t%(uploader)s\t%(title)s",
        "--print-to-file",
        "before_dl:%(extractor_key)s\t%(uploader)s\t%(title)s",
    ])
    .arg(&meta_file)
    .args(["--print-to-file", "after_move:%(filepath)s"])
    .arg(&path_file)
    .arg("--")
    .arg(&url)
    .stderr(Stdio::from(stderr_f));

    let Ok(mut child) = cmd.spawn() else {
        return 1;
    };
    CHILD_PID.store(child.id() as i32, Ordering::SeqCst);
    if SIGNALED.load(Ordering::SeqCst) {
        let _ = child.kill();
    }
    let status = child.wait();
    CHILD_PID.store(0, Ordering::SeqCst);

    if SIGNALED.load(Ordering::SeqCst) {
        return 130;
    }

    let rc = status.ok().and_then(|s| s.code()).unwrap_or(1);
    if rc != 0 {
        let err_text = fs::read_to_string(&err_file).unwrap_or_default();
        let unsupported = err_text.contains("Unsupported URL");
        if !err_text.is_empty() {
            let _ = io::stderr().write_all(err_text.as_bytes());
        }
        return if unsupported { 3 } else { rc };
    }

    let video_line = fs::read_to_string(&path_file)
        .ok()
        .and_then(|s| s.lines().next().map(|l| l.to_string()))
        .unwrap_or_default();
    let video_path = PathBuf::from(&video_line);
    if video_line.is_empty() || !video_path.is_file() {
        return 1;
    }

    let meta_line = fs::read_to_string(&meta_file)
        .ok()
        .and_then(|s| s.lines().next().map(|l| l.to_string()))
        .unwrap_or_default();
    let (extractor, uploader) = {
        let mut parts = meta_line.split('\t');
        (
            parts.next().unwrap_or("").to_string(),
            parts.next().unwrap_or("").to_string(),
        )
    };

    let base_name = video_path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let (mut stem, ext) = match base_name.rfind('.') {
        Some(dot) => (base_name[..dot].to_string(), base_name[dot..].to_string()),
        None => (base_name.clone(), String::new()),
    };

    if extractor.to_ascii_lowercase().starts_with("twitter") || is_twitter_url(&url) {
        let stripped = if !uploader.is_empty() && stem.starts_with(&format!("{uploader} - ")) {
            Some(&stem[uploader.len() + 3..])
        } else if let Some(pos) = stem.find(" - ") {
            Some(&stem[pos + 3..])
        } else {
            None
        };
        if let Some(s) = stripped {
            let trimmed = s.trim_start();
            if !trimmed.is_empty() {
                stem = trimmed.to_string();
            }
        }
    }

    // Reuse an existing identical video instead of creating duplicate "(2)", "(3)", ... copies.
    let mut dest = target_path.join(format!("{stem}{ext}"));
    let mut reused = false;
    let mut n = 2u32;
    while dest.exists() {
        if dest.is_file() && files_identical(&video_path, &dest) {
            reused = true;
            break;
        }
        dest = target_path.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    if !reused && move_file_cross_fs(&video_path, &dest).is_err() {
        return 1;
    }

    let dl_suffix = dl_dir
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.strip_prefix("dl-"))
        .unwrap_or("tmp");
    let mut thumb_out: Option<PathBuf> = None;
    if let Ok(entries) = fs::read_dir(&dl_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let ext_raw = match path.extension().and_then(|e| e.to_str()) {
                Some(e) => e,
                None => continue,
            };
            match ext_raw.to_ascii_lowercase().as_str() {
                "jpg" | "jpeg" | "png" | "gif" | "bmp" => {
                    let thumb = stage_root.join(format!("thumb-{dl_suffix}.{ext_raw}"));
                    if move_file_cross_fs(&path, &thumb).is_ok() {
                        thumb_out = Some(thumb);
                        break;
                    }
                }
                _ => {}
            }
        }
    }

    if ensure_dir_700(&dl_cache_dir).is_ok() {
        let thumb_str = thumb_out
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        let cache_content = format!("{}\n{}\n{}\n", dest.to_string_lossy(), thumb_str, meta_line);
        let tmp_cache = dl_cache_dir.join(format!("{cache_key}.tmp.{}", unsafe { getpid() }));
        if fs::write(&tmp_cache, cache_content).is_ok() {
            let _ = fs::rename(&tmp_cache, &cache_file);
        }
    }

    if let Some(t) = thumb_out {
        println!("AIAL_THUMB {}", t.to_string_lossy());
    }
    println!("AIAL_FILE {}", dest.to_string_lossy());
    0
}

// -------------------- Main launcher & menu --------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum Action {
    Toggle,
    Hide,
    Quit,
    Menu,
}

impl Action {
    fn as_str(self) -> &'static str {
        match self {
            Action::Toggle => "toggle",
            Action::Hide => "hide",
            Action::Quit => "quit",
            Action::Menu => "menu",
        }
    }
}

fn sanitize_tag(s: &str) -> String {
    s.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-') {
                b as char
            } else {
                '_'
            }
        })
        .collect()
}

const SOURCE_FILES: &[&str] = &[
    "shell.qml",
    "Config.qml",
    "Spring.qml",
    "Theme.qml",
    "rofi-search.js",
    "launch.sh",
    "fonts/Geist.ttf",
    "fonts/OFL.txt",
];

fn mtime_ns(path: &Path) -> Option<(i64, i64)> {
    let m = fs::metadata(path).ok()?;
    Some((m.mtime(), m.mtime_nsec()))
}

fn sources_fresh_with_ref(project_dir: &Path, ref_time: (i64, i64)) -> bool {
    // Files inside the immutable Nix store never change on disk.
    if project_dir.as_os_str().as_bytes().starts_with(b"/nix/store/") {
        return true;
    }
    for rel in SOURCE_FILES {
        let Some(t) = mtime_ns(&project_dir.join(rel)) else {
            return false;
        };
        if t > ref_time {
            return false;
        }
    }
    true
}

// Parses cliphist image lines: "^([0-9]+)\t[[ binary data ([^\t]* [0-9]+x[0-9]+) ]]$"
fn parse_cliphist_image_line(line: &str) -> Option<(&str, &str)> {
    let tab = line.find('\t')?;
    let id = &line[..tab];
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let rest = &line[tab + 1..];
    if rest.contains('\t') {
        return None;
    }
    let inner = rest.strip_prefix("[[ binary data ")?.strip_suffix(" ]]")?;
    // Verify trailing " WxH" dimensions.
    let sp = inner.rfind(' ')?;
    let dims = &inner[sp + 1..];
    let x = dims.find('x')?;
    let w = &dims[..x];
    let h = &dims[x + 1..];
    if w.is_empty()
        || h.is_empty()
        || !w.bytes().all(|b| b.is_ascii_digit())
        || !h.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some((id, inner))
}

fn copy_stdin_and_collect_images(lines_path: &Path) -> io::Result<(u64, Vec<(String, String)>)> {
    let mut out = File::create(lines_path)?;
    let mut stdin = io::stdin().lock();
    let mut buf = [0u8; 65536];
    let mut total: u64 = 0;
    let mut line_count: usize = 0;
    let mut line_buf: Vec<u8> = Vec::with_capacity(256);
    let mut targets: Vec<(String, String)> = Vec::new();

    loop {
        let n = stdin.read(&mut buf)?;
        if n == 0 {
            break;
        }
        let chunk = &buf[..n];
        out.write_all(chunk)?;
        total += n as u64;

        if line_count < 100 {
            let mut start = 0;
            for (idx, &b) in chunk.iter().enumerate() {
                if b == b'\n' {
                    line_buf.extend_from_slice(&chunk[start..idx]);
                    if line_buf.last() == Some(&b'\r') {
                        line_buf.pop();
                    }
                    if let Ok(line) = std::str::from_utf8(&line_buf) {
                        if let Some((id, meta)) = parse_cliphist_image_line(line) {
                            targets.push((id.to_string(), sanitize_tag(meta)));
                        }
                    }
                    line_buf.clear();
                    line_count += 1;
                    start = idx + 1;
                    if line_count >= 100 {
                        break;
                    }
                }
            }
            if line_count < 100 && start < n {
                line_buf.extend_from_slice(&chunk[start..]);
            }
        }
    }

    if line_count < 100 && !line_buf.is_empty() {
        if line_buf.last() == Some(&b'\r') {
            line_buf.pop();
        }
        if let Ok(line) = std::str::from_utf8(&line_buf) {
            if let Some((id, meta)) = parse_cliphist_image_line(line) {
                targets.push((id.to_string(), sanitize_tag(meta)));
            }
        }
    }

    Ok((total, targets))
}

fn decode_images(
    menu_dir: &Path,
    instance_dir: &Path,
    targets: Vec<(String, String)>,
) -> Option<PathBuf> {
    let images_dir = menu_dir.join("images");
    let _ = fs::create_dir(&images_dir);

    if targets.is_empty() {
        return None;
    }
    let Some(cliphist_bin) = find_in_path(OsStr::new("cliphist")) else {
        return None;
    };

    // Persistent decoded image cache keyed by cliphist DB (dev, ino) + entry id + descriptor.
    let cache_home = env::var("XDG_CACHE_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{}/.cache", env::var("HOME").unwrap_or_default()));
    let db_path = Path::new(&cache_home).join("cliphist/db");
    let cache_dir: Option<PathBuf> = fs::metadata(&db_path).ok().and_then(|m| {
        if !m.is_file() {
            return None;
        }
        let d = instance_dir.join(format!("imgcache-{}-{}", m.dev(), m.ino()));
        ensure_dir_700(&d).ok()?;
        Some(d)
    });

    // Fast path: hardlink all already-cached images immediately, collect misses for parallel decode.
    let mut to_decode: Vec<(String, PathBuf, Option<PathBuf>)> = Vec::new();
    for (id, meta) in targets {
        let out = images_dir.join(&id);
        if let Some(ref cdir) = cache_dir {
            let cached = cdir.join(format!("{id}-{meta}"));
            if fs::metadata(&cached).map(|m| m.len() > 0).unwrap_or(false) {
                if fs::hard_link(&cached, &out).is_ok() || fs::copy(&cached, &out).is_ok() {
                    continue;
                }
            }
            to_decode.push((id, out, Some(cached)));
        } else {
            to_decode.push((id, out, None));
        }
    }
    if to_decode.is_empty() {
        return cache_dir;
    }

    let workers = to_decode.len().min(8);
    let queue = Arc::new(std::sync::Mutex::new(to_decode));
    let cliphist_arc = Arc::new(cliphist_bin);
    let pid = unsafe { getpid() };

    let mut handles = Vec::with_capacity(workers);
    for tid in 0..workers {
        let q = Arc::clone(&queue);
        let bin = Arc::clone(&cliphist_arc);
        handles.push(thread::spawn(move || loop {
            let job = {
                let mut guard = q.lock().unwrap();
                guard.pop()
            };
            let Some((id, out, cached_opt)) = job else {
                break;
            };
            match cached_opt {
                Some(cached) => {
                    let tmp = PathBuf::from(format!(
                        "{}.tmp.{}.{}",
                        cached.to_string_lossy(),
                        pid,
                        tid
                    ));
                    let ok = File::create(&tmp)
                        .ok()
                        .and_then(|f| {
                            Command::new(&*bin)
                                .args(["decode", &id])
                                .stdout(Stdio::from(f))
                                .stderr(Stdio::null())
                                .status()
                                .ok()
                        })
                        .map(|s| s.success())
                        .unwrap_or(false);
                    if ok && fs::metadata(&tmp).map(|m| m.len() > 0).unwrap_or(false) {
                        if fs::rename(&tmp, &cached).is_ok() {
                            if fs::hard_link(&cached, &out).is_err() {
                                let _ = fs::copy(&cached, &out);
                            }
                        } else {
                            let _ = fs::remove_file(&tmp);
                        }
                    } else {
                        let _ = fs::remove_file(&tmp);
                        let _ = fs::remove_file(&out);
                    }
                }
                None => {
                    let ok = File::create(&out)
                        .ok()
                        .and_then(|f| {
                            Command::new(&*bin)
                                .args(["decode", &id])
                                .stdout(Stdio::from(f))
                                .stderr(Stdio::null())
                                .status()
                                .ok()
                        })
                        .map(|s| s.success())
                        .unwrap_or(false);
                    if !ok {
                        let _ = fs::remove_file(&out);
                    }
                }
            }
        }));
    }
    for h in handles {
        let _ = h.join();
    }
    cache_dir
}

fn header_matches_pid(buf: &[u8], pid: i32) -> bool {
    let line = match buf.iter().position(|&b| b == b'\n') {
        Some(pos) => {
            if pos > 0 && buf[pos - 1] == b'\r' {
                &buf[..pos - 1]
            } else {
                &buf[..pos]
            }
        }
        None => buf,
    };
    let Some(rest) = line.strip_prefix(b"ready\t") else {
        return false;
    };
    let mut num = [0u8; 16];
    let mut n = pid as u32;
    let mut i = num.len();
    if n == 0 {
        i -= 1;
        num[i] = b'0';
    } else {
        while n > 0 {
            i -= 1;
            num[i] = b'0' + (n % 10) as u8;
            n /= 10;
        }
    }
    rest == &num[i..]
}

fn fast_ctl_send(
    ctl_file: &Path,
    pid: i32,
    action: Action,
    menu_dir: Option<&Path>,
    img_cache: Option<&Path>,
) -> bool {
    let Ok(mut f) = OpenOptions::new().read(true).append(true).open(ctl_file) else {
        return false;
    };
    let mut hdr_buf = [0u8; 64];
    let Ok(n) = f.read(&mut hdr_buf) else {
        return false;
    };
    if n == 0 || !header_matches_pid(&hdr_buf[..n], pid) {
        return false;
    }
    if !pid_alive(pid) {
        return false;
    }
    match action {
        Action::Toggle => f.write_all(b"toggle\n").is_ok(),
        Action::Hide => f.write_all(b"hide\n").is_ok(),
        Action::Quit => f.write_all(b"quit\n").is_ok(),
        Action::Menu => {
            let md = menu_dir.unwrap();
            let payload = if let Some(cdir) = img_cache {
                format!(
                    "menu\t{}\t{}\t{}\t{}\n",
                    md.join("lines").to_string_lossy(),
                    md.join("result").to_string_lossy(),
                    md.join("images").to_string_lossy(),
                    cdir.to_string_lossy()
                )
            } else {
                format!(
                    "menu\t{}\t{}\t{}\n",
                    md.join("lines").to_string_lossy(),
                    md.join("result").to_string_lossy(),
                    md.join("images").to_string_lossy()
                )
            };
            f.write_all(payload.as_bytes()).is_ok()
        }
    }
}

fn fast_ctl_quit(ctl_file: &Path, pid: i32) -> bool {
    fast_ctl_send(ctl_file, pid, Action::Quit, None, None)
}

fn qs_ipc_request(
    qs_bin: &Path,
    target_args: &[&OsStr],
    action: Action,
    menu_dir: Option<&Path>,
) -> Option<i32> {
    let mut cmd = Command::new(qs_bin);
    cmd.arg("ipc").args(target_args).args(["call", "spotlight"]);
    if action == Action::Menu {
        let md = menu_dir.unwrap();
        cmd.arg("showMenu")
            .arg(md.join("lines"))
            .arg(md.join("result"))
            .arg(md.join("images"))
            .stderr(Stdio::null());
        let output = cmd.output().ok()?;
        if !output.status.success() {
            return None;
        }
        let s = String::from_utf8_lossy(&output.stdout);
        s.trim().parse::<i32>().ok()
    } else {
        cmd.arg(action.as_str())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let status = cmd.status().ok()?;
        status.success().then_some(0)
    }
}

fn record_instance(qs_bin: &Path, config_dir: &Path, instance_file: &Path, project_dir: &Path) -> Option<i32> {
    let output = Command::new(qs_bin)
        .args(["ipc", "-p"])
        .arg(config_dir)
        .args(["call", "spotlight", "processId"])
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let pid_str = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let pid = pid_str.parse::<i32>().ok()?;
    let tmp = PathBuf::from(format!("{}.tmp", instance_file.to_string_lossy()));
    let content = format!(
        "{}\n{}\n{}\n",
        pid,
        qs_bin.to_string_lossy(),
        project_dir.to_string_lossy()
    );
    if fs::write(&tmp, content).is_ok() {
        let _ = fs::rename(&tmp, instance_file);
    }
    Some(pid)
}

fn finish_menu(menu_dir: &Path, menu_pid: i32, lock_file: Option<File>) -> i32 {
    // Drop the launch lock immediately so other launches proceed while the menu is open.
    drop(lock_file);

    let result_path = menu_dir.join("result");
    let has_result = || fs::metadata(&result_path).map(|m| m.len() > 0).unwrap_or(false);

    if !has_result() {
        // Watch menu_dir via Linux inotify for sub-millisecond pickup with 0% CPU.
        let in_fd = unsafe { inotify_init1(IN_CLOEXEC | IN_NONBLOCK) };
        let mut watch_ok = false;
        if in_fd >= 0 {
            if let Ok(c_dir) = CString::new(menu_dir.as_os_str().as_bytes()) {
                let wd = unsafe {
                    inotify_add_watch(in_fd, c_dir.as_ptr(), IN_MOVED_TO | IN_CLOSE_WRITE | IN_CREATE)
                };
                watch_ok = wd >= 0;
            }
        }
        let mut buf = [0u8; 4096];
        while !has_result() {
            if SIGNALED.load(Ordering::SeqCst) || !pid_alive(menu_pid) {
                if in_fd >= 0 {
                    unsafe { close(in_fd) };
                }
                return 1;
            }
            if watch_ok {
                let mut pfd = PollFd {
                    fd: in_fd,
                    events: POLLIN,
                    revents: 0,
                };
                let rc = unsafe { poll(&mut pfd, 1, 50) };
                if rc > 0 {
                    loop {
                        let n = unsafe { read(in_fd, buf.as_mut_ptr() as *mut c_void, buf.len()) };
                        if n <= 0 {
                            break;
                        }
                    }
                }
            } else {
                thread::sleep(Duration::from_millis(10));
            }
        }
        if in_fd >= 0 {
            unsafe { close(in_fd) };
        }
    }

    let Ok(text) = fs::read_to_string(&result_path) else {
        return 1;
    };
    let mut lines = text.lines();
    if lines.next() != Some("selected") {
        return 1;
    }
    let chosen = lines.next().unwrap_or("");
    println!("{chosen}");
    0
}

fn read_instance_file(path: &Path) -> Option<(i32, PathBuf, PathBuf, (i64, i64))> {
    let mut f = File::open(path).ok()?;
    let meta = f.metadata().ok()?;
    let mtime = (meta.mtime(), meta.mtime_nsec());
    let mut stack_buf = [0u8; 512];
    let n = f.read(&mut stack_buf).ok()?;
    let mut heap_buf: Vec<u8>;
    let bytes: &[u8] = if n < stack_buf.len() {
        &stack_buf[..n]
    } else {
        heap_buf = Vec::with_capacity(1024);
        heap_buf.extend_from_slice(&stack_buf);
        f.read_to_end(&mut heap_buf).ok()?;
        &heap_buf
    };
    let text = std::str::from_utf8(bytes).ok()?;
    let mut lines = text.lines();
    let pid: i32 = lines.next()?.trim().parse().ok()?;
    let qs = PathBuf::from(lines.next()?);
    let dir = PathBuf::from(lines.next().unwrap_or(""));
    Some((pid, qs, dir, mtime))
}

fn copy_atomic(src: &Path, dst: &Path) -> io::Result<()> {
    let tmp = PathBuf::from(format!("{}.tmp", dst.to_string_lossy()));
    fs::copy(src, &tmp)?;
    fs::rename(&tmp, dst)?;
    Ok(())
}

fn main() {
    let project_dir = resolve_project_dir();

    let args: Vec<OsString> = env::args_os().skip(1).collect();
    if let Some(first) = args.first() {
        if first == "--run" {
            process::exit(start_app(&args[1..]));
        }
        if first == "--download" {
            process::exit(download_media(&args[1..]));
        }
    }

    let mut namespace = String::from("aial");
    let mut action = Action::Toggle;
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].to_string_lossy();
        match arg.as_ref() {
            "-n" | "--namespace" => {
                if i + 1 >= args.len() {
                    eprintln!("{arg} requires a namespace, e.g. -n 123");
                    process::exit(2);
                }
                let val = args[i + 1].to_string_lossy();
                if val.is_empty() || val.starts_with('-') {
                    eprintln!("{arg} requires a namespace, e.g. -n 123");
                    process::exit(2);
                }
                namespace = val.into_owned();
                i += 1;
            }
            s if s.starts_with("--namespace=") => {
                namespace = s["--namespace=".len()..].to_string();
            }
            "--hidden" => action = Action::Hide,
            "--stop" => action = Action::Quit,
            "--help" | "-h" => {
                println!(
                    "Usage: ./launch.sh [-n NAMESPACE] [--hidden | --stop]\n\
                     \x20      COMMAND | ./launch.sh [-n NAMESPACE]\n\
                     \x20 default          Show Spotlight; toggle it if already running.\n\
                     \x20 piped lines      Pick one, dmenu style; print it, or exit 1 if cancelled.\n\
                     \x20 -n, --namespace  Wayland namespace and instance name (default: aial).\n\
                     \x20 --hidden         Start in the background without showing the panel.\n\
                     \x20 --stop           Stop the selected namespace."
                );
                process::exit(0);
            }
            other => {
                eprintln!("Unknown option: {other}");
                process::exit(2);
            }
        }
        i += 1;
    }

    if namespace.is_empty() {
        eprintln!("Namespace must not be empty.");
        process::exit(2);
    }

    if action == Action::Toggle && stdin_is_pipe_or_file() {
        action = Action::Menu;
    }

    let instance_dir = if let Ok(v) = env::var("XDG_RUNTIME_DIR") {
        if !v.is_empty() {
            PathBuf::from(v).join("applesearch")
        } else {
            PathBuf::from(env::var("HOME").unwrap_or_default()).join(".cache/applesearch")
        }
    } else if let Ok(v) = env::var("XDG_CACHE_HOME") {
        if !v.is_empty() {
            PathBuf::from(v).join("applesearch")
        } else {
            PathBuf::from(env::var("HOME").unwrap_or_default()).join(".cache/applesearch")
        }
    } else {
        PathBuf::from(env::var("HOME").unwrap_or_default()).join(".cache/applesearch")
    };

    let display_raw = env::var("WAYLAND_DISPLAY")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| env::var("DISPLAY").ok().filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "default".to_string());
    let mut instance_tag = sanitize_tag(&display_raw);
    let mut config_dir = project_dir.clone();
    if namespace != "aial" {
        let hash = sha256_hex(namespace.as_bytes());
        instance_tag.push('-');
        instance_tag.push_str(&hash);
        config_dir = instance_dir.join(format!("config-{instance_tag}"));
    }

    let instance_file = instance_dir.join(format!("instance-{instance_tag}"));
    let ctl_file = instance_dir.join(format!("ctl-{instance_tag}"));

    let mut _menu_guard: Option<TempDirGuard> = None;
    let mut menu_dir: Option<PathBuf> = None;
    let mut img_cache: Option<PathBuf> = None;
    if action == Action::Menu {
        if ensure_dir_700(&instance_dir).is_err() {
            process::exit(1);
        }
        install_signal_handlers();
        let Ok(md) = make_temp_dir(&instance_dir, "menu.") else {
            process::exit(1);
        };
        _menu_guard = Some(TempDirGuard { path: md.clone() });
        let lines_path = md.join("lines");
        let Ok((total_bytes, image_targets)) = copy_stdin_and_collect_images(&lines_path) else {
            drop(_menu_guard);
            process::exit(1);
        };
        if total_bytes == 0 {
            drop(_menu_guard);
            process::exit(1);
        }
        img_cache = decode_images(&md, &instance_dir, image_targets);
        menu_dir = Some(md);
    }

    // Ultra-fast lock-free warm path: minimal syscalls, zero forks, zero dir stat.
    if let Some((inst_pid, _inst_qs, inst_dir, inst_mtime)) = read_instance_file(&instance_file) {
        if action == Action::Quit
            || (inst_dir == project_dir && sources_fresh_with_ref(&project_dir, inst_mtime))
        {
            if fast_ctl_send(
                &ctl_file,
                inst_pid,
                action,
                menu_dir.as_deref(),
                img_cache.as_deref(),
            ) {
                if action == Action::Quit {
                    let _ = fs::remove_file(&instance_file);
                }
                let code = if action == Action::Menu {
                    finish_menu(menu_dir.as_deref().unwrap(), inst_pid, None)
                } else {
                    0
                };
                drop(_menu_guard);
                process::exit(code);
            }
        }
    }

    // Locked fallback & cold-start path.
    if ensure_dir_700(&instance_dir).is_err() {
        drop(_menu_guard);
        process::exit(1);
    }
    let Some(qs_bin) = find_in_path(OsStr::new("qs")).or_else(|| find_in_path(OsStr::new("quickshell"))) else {
        eprintln!("Install Quickshell 0.3+ first: https://quickshell.org");
        drop(_menu_guard);
        process::exit(1);
    };

    let lock_path = instance_dir.join(format!("launch-{instance_tag}.lock"));
    let lock_file = OpenOptions::new()
        .create(true)
        .write(true)
        .open(&lock_path)
        .ok();
    if let Some(ref lf) = lock_file {
        unsafe {
            flock(lf.as_raw_fd(), LOCK_EX);
        }
    }

    if let Some((inst_pid, inst_qs, inst_dir, inst_mtime)) = read_instance_file(&instance_file) {
        if is_executable(&inst_qs) {
            if action == Action::Quit
                || (inst_dir == project_dir && sources_fresh_with_ref(&project_dir, inst_mtime))
            {
                let pid_os = OsString::from(inst_pid.to_string());
                let sent_pid = if fast_ctl_send(
                    &ctl_file,
                    inst_pid,
                    action,
                    menu_dir.as_deref(),
                    img_cache.as_deref(),
                ) {
                    Some(inst_pid)
                } else {
                    qs_ipc_request(
                        &inst_qs,
                        &[OsStr::new("--pid"), pid_os.as_os_str()],
                        action,
                        menu_dir.as_deref(),
                    )
                };
                if let Some(mpid) = sent_pid {
                    if action == Action::Quit {
                        let _ = fs::remove_file(&instance_file);
                    }
                    let code = if action == Action::Menu {
                        finish_menu(menu_dir.as_deref().unwrap(), mpid, lock_file)
                    } else {
                        0
                    };
                    drop(_menu_guard);
                    process::exit(code);
                }
            } else {
                let pid_os = OsString::from(inst_pid.to_string());
                let quit_sent = fast_ctl_quit(&ctl_file, inst_pid)
                    || qs_ipc_request(
                        &inst_qs,
                        &[OsStr::new("--pid"), pid_os.as_os_str()],
                        Action::Quit,
                        None,
                    )
                    .is_some();
                if quit_sent {
                    for _ in 0..10 {
                        if !pid_alive(inst_pid) {
                            break;
                        }
                        thread::sleep(Duration::from_millis(30));
                    }
                }
            }
        }
        let _ = fs::remove_file(&instance_file);
    }

    if let Some(mpid) = qs_ipc_request(
        &qs_bin,
        &[OsStr::new("-p"), config_dir.as_os_str()],
        action,
        menu_dir.as_deref(),
    ) {
        if action != Action::Quit {
            let _ = record_instance(&qs_bin, &config_dir, &instance_file, &project_dir);
        }
        let code = if action == Action::Menu {
            finish_menu(menu_dir.as_deref().unwrap(), mpid, lock_file)
        } else {
            0
        };
        drop(_menu_guard);
        process::exit(code);
    }

    if action == Action::Quit {
        drop(_menu_guard);
        process::exit(0);
    }

    if config_dir != project_dir {
        if ensure_dir_700(&config_dir).is_err()
            || fs::create_dir_all(config_dir.join("fonts")).is_err()
        {
            drop(_menu_guard);
            process::exit(1);
        }
        for font_file in ["Geist.ttf", "OFL.txt"] {
            let _ = copy_atomic(
                &project_dir.join("fonts").join(font_file),
                &config_dir.join("fonts").join(font_file),
            );
        }
        for qml_file in [
            "Config.qml",
            "Theme.qml",
            "Spring.qml",
            "rofi-search.js",
            "shell.qml",
        ] {
            let _ = copy_atomic(&project_dir.join(qml_file), &config_dir.join(qml_file));
        }
    }

    // Start the resident Quickshell daemon; stdout goes to stderr so menu stdout stays pure.
    let self_bin = env::current_exe().unwrap_or_else(|_| project_dir.join("aial"));
    let mut daemon = Command::new(&qs_bin);
    daemon
        .args(["-n", "-p"])
        .arg(&config_dir)
        .arg("-d")
        .env("APPLESEARCH_NAMESPACE", &namespace)
        .env("APPLESEARCH_SOURCE_DIR", &project_dir)
        .env("APPLESEARCH_CTL", &ctl_file)
        .env("APPLESEARCH_BIN", &self_bin)
        .stdout(Stdio::from(unsafe {
            // Duplicate stderr fd (2) with CLOEXEC so Command::spawn dups it to fd 1 without leaking an extra fd.
            use std::os::fd::FromRawFd;
            let fd = fcntl(2, F_DUPFD_CLOEXEC, 3);
            File::from_raw_fd(fd)
        }));
    if action == Action::Hide || action == Action::Menu {
        daemon.env("APPLESEARCH_HIDDEN", "1");
    }
    let _ = daemon.status();

    let recorded_pid = record_instance(&qs_bin, &config_dir, &instance_file, &project_dir);

    if action == Action::Menu {
        let mpid = recorded_pid
            .filter(|&p| fast_ctl_send(&ctl_file, p, action, menu_dir.as_deref(), img_cache.as_deref()))
            .or_else(|| {
                qs_ipc_request(
                    &qs_bin,
                    &[OsStr::new("-p"), config_dir.as_os_str()],
                    action,
                    menu_dir.as_deref(),
                )
            });
        match mpid {
            Some(pid) => {
                let code = finish_menu(menu_dir.as_deref().unwrap(), pid, lock_file);
                drop(_menu_guard);
                process::exit(code);
            }
            None => {
                eprintln!("aial started, but its menu did not open");
                drop(_menu_guard);
                process::exit(1);
            }
        }
    }

    drop(_menu_guard);
    process::exit(0);
}
