//! Filesystem change watching.
//!
//! Linux: a dedicated thread running `inotify` with non-blocking reads and
//! `poll`, debouncing bursts (~120 ms). Watch exhaustion (`ENOSPC`/`EMFILE`)
//! and queue overflow mark the watcher degraded instead of panicking or
//! rescan-looping.
//!
//! Other Unix (macOS): a compile-safe fallback that watches the mtimes of
//! `.git/index` and `.git/HEAD` and requests a rescan when they change.

#[cfg(target_os = "linux")]
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;
#[cfg(target_os = "linux")]
use std::time::Instant;

#[derive(Debug, Clone)]
pub enum WatchMsg {
    /// Debounced changed/created/deleted relative paths.
    Dirty(Vec<String>),
    /// The git index/HEAD changed (or the portable fallback fired): the
    /// tracked set should be reconciled with a rescan.
    Rescan,
}

pub type WatchCallback = Arc<dyn Fn(WatchMsg) + Send + Sync + 'static>;

pub struct WatcherHandle {
    stop: Arc<AtomicBool>,
    thread: Mutex<Option<JoinHandle<()>>>,
    pub degraded: Arc<AtomicBool>,
    pub reason: Arc<Mutex<Option<String>>>,
}

impl WatcherHandle {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    pub fn is_degraded(&self) -> bool {
        self.degraded.load(Ordering::SeqCst)
    }

    pub fn reason(&self) -> Option<String> {
        self.reason.lock().ok().and_then(|g| g.clone())
    }
}

impl Drop for WatcherHandle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Ok(mut guard) = self.thread.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
    }
}

fn mark_degraded(
    degraded: &AtomicBool,
    reason: &Mutex<Option<String>>,
    message: impl Into<String>,
) {
    degraded.store(true, Ordering::SeqCst);
    if let Ok(mut g) = reason.lock() {
        *g = Some(message.into());
    }
}

/// Start watching `root` plus the given relative directories.
pub fn spawn(
    root: &Path,
    dirs: &[String],
    max_watches: usize,
    callback: WatchCallback,
) -> std::io::Result<WatcherHandle> {
    spawn_with_state_dir(root, dirs, None, max_watches, callback)
}

/// Start watching `root` plus `dirs`, excluding `state_dir` (unless `root`
/// itself lives inside `state_dir`).
pub fn spawn_with_state_dir(
    root: &Path,
    dirs: &[String],
    state_dir: Option<&Path>,
    max_watches: usize,
    callback: WatchCallback,
) -> std::io::Result<WatcherHandle> {
    let stop = Arc::new(AtomicBool::new(false));
    let degraded = Arc::new(AtomicBool::new(false));
    let reason = Arc::new(Mutex::new(None::<String>));

    #[cfg(target_os = "linux")]
    {
        let stop_t = Arc::clone(&stop);
        let degraded_t = Arc::clone(&degraded);
        let reason_t = Arc::clone(&reason);
        let root_t = root.to_path_buf();
        let dirs_t = dirs.to_vec();
        let state_t = state_dir.map(Path::to_path_buf);
        let cb = callback;
        let handle = thread::Builder::new()
            .name("riffet-index-watch".into())
            .spawn(move || {
                run_linux(
                    &root_t,
                    &dirs_t,
                    state_t.as_deref(),
                    max_watches,
                    stop_t,
                    degraded_t,
                    reason_t,
                    cb,
                );
            })?;
        Ok(WatcherHandle {
            stop,
            thread: Mutex::new(Some(handle)),
            degraded,
            reason,
        })
    }

    #[cfg(not(target_os = "linux"))]
    {
        let _ = (dirs, state_dir, max_watches);
        // Non-Linux uses the git-mtime fallback only; mark degraded immediately
        // before returning so callers run freshness checks right away.
        mark_degraded(
            &degraded,
            &reason,
            "os file watcher unavailable on this platform; using git-mtime fallback",
        );
        let stop_t = Arc::clone(&stop);
        let degraded_t = Arc::clone(&degraded);
        let reason_t = Arc::clone(&reason);
        let root_t = root.to_path_buf();
        let cb = callback;
        let handle = thread::Builder::new()
            .name("riffet-index-watch-fallback".into())
            .spawn(move || run_fallback(&root_t, stop_t, degraded_t, reason_t, cb))?;
        Ok(WatcherHandle {
            stop,
            thread: Mutex::new(Some(handle)),
            degraded,
            reason,
        })
    }
}

// ── Linux inotify ────────────────────────────────────────────────────────────

#[cfg(target_os = "linux")]
#[repr(C)]
struct InotifyEventHeader {
    wd: i32,
    mask: u32,
    cookie: u32,
    len: u32,
}

#[cfg(target_os = "linux")]
fn build_root_gitignore(
    root: &Path,
    common_dir: Option<&str>,
) -> Option<ignore::gitignore::Gitignore> {
    let mut gb = ignore::gitignore::GitignoreBuilder::new(root);
    let root_gi = root.join(".gitignore");
    if root_gi.is_file() {
        let _ = gb.add(root_gi);
    }
    if let Some(cd) = common_dir {
        let exclude = Path::new(cd).join("info").join("exclude");
        if exclude.is_file() {
            let _ = gb.add(exclude);
        }
    }
    gb.build().ok()
}

#[cfg(target_os = "linux")]
fn is_path_gitignored(
    root: &Path,
    local: Option<&ignore::gitignore::Gitignore>,
    global: &ignore::gitignore::Gitignore,
    full: &Path,
    is_dir: bool,
) -> bool {
    // Check nested `.gitignore` files from closest ancestor up to `root`.
    let mut cur = full.parent();
    while let Some(dir) = cur {
        if dir == root || !dir.starts_with(root) {
            break;
        }
        let nested = dir.join(".gitignore");
        if nested.is_file() {
            let mut nb = ignore::gitignore::GitignoreBuilder::new(dir);
            let _ = nb.add(&nested);
            if let Ok(ngi) = nb.build() {
                let m = ngi.matched_path_or_any_parents(full, is_dir);
                if m.is_ignore() {
                    return true;
                }
                if m.is_whitelist() {
                    return false;
                }
            }
        }
        cur = dir.parent();
    }
    if let Some(gi) = local {
        let m = gi.matched_path_or_any_parents(full, is_dir);
        if m.is_ignore() {
            return true;
        }
        if m.is_whitelist() {
            return false;
        }
    }
    global.matched_path_or_any_parents(full, is_dir).is_ignore()
}

#[cfg(target_os = "linux")]
fn path_in_prefix(rel: &str, prefix: &str) -> bool {
    if rel == prefix {
        return true;
    }
    let rb = rel.as_bytes();
    let pb = prefix.as_bytes();
    rb.len() > pb.len() && &rb[..pb.len()] == pb && rb[pb.len()] == b'/'
}

#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
fn run_linux(
    root: &Path,
    dirs: &[String],
    state_dir: Option<&Path>,
    max_watches: usize,
    stop: Arc<AtomicBool>,
    degraded: Arc<AtomicBool>,
    reason: Arc<Mutex<Option<String>>>,
    callback: WatchCallback,
) {
    use std::os::unix::ffi::OsStrExt;

    let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
    if fd < 0 {
        mark_degraded(
            &degraded,
            &reason,
            format!("inotify_init1 failed: {}", std::io::Error::last_os_error()),
        );
        // Fall back to `.git/index` and `.git/HEAD` mtime reconciliation so git
        // checkouts and commits still refresh even on EMFILE-saturated hosts.
        run_fallback(root, stop, degraded, reason, callback);
        return;
    }

    let root_canon = crate::paths::canonicalize_best_effort(root);
    let state_canon = state_dir.map(crate::paths::canonicalize_best_effort);
    let root_inside_state = state_canon
        .as_ref()
        .is_some_and(|s| root_canon.starts_with(s));
    let state_rel: Option<String> = if !root_inside_state {
        state_canon
            .as_ref()
            .and_then(|s| s.strip_prefix(&root_canon).ok())
            .map(|r| r.to_string_lossy().replace('\\', "/"))
            .filter(|r| !r.is_empty())
    } else {
        None
    };

    let mut wd_map: HashMap<i32, PathBuf> = HashMap::new();
    let mut git_wds: HashSet<i32> = HashSet::new();
    let mut watch_count = 0usize;
    let mut watch_exhausted = false;

    let mask = libc::IN_CREATE
        | libc::IN_DELETE
        | libc::IN_MODIFY
        | libc::IN_MOVED_FROM
        | libc::IN_MOVED_TO
        | libc::IN_CLOSE_WRITE
        | libc::IN_DELETE_SELF
        | libc::IN_MOVE_SELF
        | libc::IN_DONT_FOLLOW;

    let add_watch = |path: &Path,
                     wd_map: &mut HashMap<i32, PathBuf>,
                     count: &mut usize,
                     exhausted: &mut bool|
     -> Option<i32> {
        if *count >= max_watches {
            if !*exhausted {
                *exhausted = true;
                mark_degraded(
                    &degraded,
                    &reason,
                    format!("inotify watch cap reached ({max_watches})"),
                );
            }
            return None;
        }
        if *exhausted {
            return None;
        }
        let cpath = match std::ffi::CString::new(path.as_os_str().as_bytes()) {
            Ok(c) => c,
            Err(_) => return None,
        };
        let wd = unsafe { libc::inotify_add_watch(fd, cpath.as_ptr(), mask) };
        if wd < 0 {
            let err = std::io::Error::last_os_error();
            if matches!(err.raw_os_error(), Some(libc::ENOSPC) | Some(libc::EMFILE)) {
                *exhausted = true;
                mark_degraded(
                    &degraded,
                    &reason,
                    format!("inotify watch limit reached: {err}"),
                );
            }
            return None;
        }
        if wd_map.insert(wd, path.to_path_buf()).is_none() {
            *count += 1;
        }
        Some(wd)
    };

    // 1. Register `.git` admin directory watches FIRST so HEAD/index changes
    // are always observed even when the workspace exceeds `max_watches`.
    let git_info = crate::trigram::detect_git_info(root);
    let mut git_dirs: Vec<PathBuf> = Vec::new();
    if let Some(gd) = &git_info.git_dir {
        let p = PathBuf::from(gd);
        if p.is_dir() {
            git_dirs.push(p);
        }
    }
    let root_git = root.join(".git");
    if std::fs::symlink_metadata(&root_git)
        .map(|m| m.file_type().is_dir())
        .unwrap_or(false)
    {
        git_dirs.push(root_git);
    }
    git_dirs.sort();
    git_dirs.dedup();
    for git_dir in git_dirs {
        if let Some(wd) = add_watch(
            &git_dir,
            &mut wd_map,
            &mut watch_count,
            &mut watch_exhausted,
        ) {
            git_wds.insert(wd);
        }
    }

    // 2. Watch `root` and tracked subdirectories up to `max_watches`.
    // Watch `root_canon` for the root itself (so a symlinked workspace root
    // alias still attaches), while storing `root` in `wd_map` for `strip_prefix`;
    // every subdirectory beneath `root` strictly enforces `IN_DONT_FOLLOW`.
    if let Some(wd) = add_watch(
        &root_canon,
        &mut wd_map,
        &mut watch_count,
        &mut watch_exhausted,
    ) {
        wd_map.insert(wd, root.to_path_buf());
    }
    for dir in dirs {
        if dir.is_empty() {
            continue;
        }
        if let Some(sr) = &state_rel {
            if path_in_prefix(dir, sr) {
                continue;
            }
        }
        if crate::scope::is_git_metadata_path(dir) || crate::scope::is_secret_path(dir) {
            continue;
        }
        add_watch(
            &root.join(dir),
            &mut wd_map,
            &mut watch_count,
            &mut watch_exhausted,
        );
    }

    let mut local_gi = build_root_gitignore(root, git_info.common_dir.as_deref());
    let (global_gi, _) = ignore::gitignore::Gitignore::global();

    const DEBOUNCE_MS: u64 = 120;
    const MAX_WAIT_MS: u64 = 600;

    let mut pending: HashSet<String> = HashSet::new();
    let mut git_changed = false;
    let mut first_event: Option<Instant> = None;
    let mut last_event: Option<Instant> = None;
    let mut buf = [0u8; 64 * 1024];

    while !stop.load(Ordering::SeqCst) {
        if !root.exists() {
            break;
        }
        // Debounce: flush 120 ms after the last burst event, or at most
        // 600 ms after the first un-flushed event so continuous writes cannot
        // starve flushes.
        let should_flush = match (last_event, first_event) {
            (Some(last), Some(first)) => {
                last.elapsed() >= Duration::from_millis(DEBOUNCE_MS)
                    || first.elapsed() >= Duration::from_millis(MAX_WAIT_MS)
            }
            _ => false,
        };
        if should_flush {
            flush(&callback, &mut pending, &mut git_changed);
            last_event = None;
            first_event = None;
            continue;
        }

        let timeout_ms = match (last_event, first_event) {
            (Some(last), Some(first)) => {
                let rem_debounce = DEBOUNCE_MS.saturating_sub(last.elapsed().as_millis() as u64);
                let rem_max = MAX_WAIT_MS.saturating_sub(first.elapsed().as_millis() as u64);
                rem_debounce.min(rem_max).max(1) as i32
            }
            _ => 500,
        };
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let pr = unsafe { libc::poll(&mut pfd, 1, timeout_ms) };
        if pr < 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            mark_degraded(&degraded, &reason, format!("poll failed: {err}"));
            break;
        }
        if pr == 0 || pfd.revents & libc::POLLIN == 0 {
            continue;
        }

        let mut got = false;
        loop {
            let n = unsafe { libc::read(fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len()) };
            if n < 0 {
                // Non-blocking read: EAGAIN means the buffer is drained.
                break;
            }
            if n == 0 {
                break;
            }
            got = true;
            let n = n as usize;
            let mut off = 0usize;
            while off + std::mem::size_of::<InotifyEventHeader>() <= n {
                let header = unsafe {
                    std::ptr::read_unaligned(buf.as_ptr().add(off) as *const InotifyEventHeader)
                };
                let name_start = off + std::mem::size_of::<InotifyEventHeader>();
                let name_len = header.len as usize;
                let name_end = (name_start + name_len).min(n);
                let name_bytes = &buf[name_start..name_end];
                let name =
                    String::from_utf8_lossy(name_bytes.split(|b| *b == 0).next().unwrap_or(b""))
                        .to_string();

                if header.mask & libc::IN_Q_OVERFLOW != 0 {
                    mark_degraded(
                        &degraded,
                        &reason,
                        "inotify event queue overflow (IN_Q_OVERFLOW)",
                    );
                    git_changed = true;
                    off = name_start + name_len;
                    continue;
                }

                if header.mask & libc::IN_IGNORED != 0 {
                    if wd_map.remove(&header.wd).is_some() {
                        watch_count = watch_count.saturating_sub(1);
                    }
                    git_wds.remove(&header.wd);
                    off = name_start + name_len;
                    continue;
                }

                // Events on a dedicated git admin watcher (including an
                // external linked-worktree gitdir) request a rescan unless they
                // are transient lock/fetch bookkeeping files that never alter
                // HEAD, the index, or the working tree.
                if git_wds.contains(&header.wd) {
                    let transient_git_admin = name.ends_with(".lock")
                        || matches!(
                            name.as_str(),
                            "FETCH_HEAD" | "ORIG_HEAD" | "COMMIT_EDITMSG" | "gc.pid"
                        );
                    if !transient_git_admin {
                        git_changed = true;
                    }
                    off = name_start + name_len;
                    continue;
                }

                if header.mask & libc::IN_MOVE_SELF != 0 {
                    // The watched directory itself was moved/renamed so its
                    // cached path in `wd_map` is now stale; drop the watch and
                    // trigger a rescan.
                    if wd_map.remove(&header.wd).is_some() {
                        watch_count = watch_count.saturating_sub(1);
                        unsafe {
                            libc::inotify_rm_watch(fd, header.wd);
                        }
                    }
                    git_changed = true;
                    off = name_start + name_len;
                    continue;
                }

                let Some(watched) = wd_map.get(&header.wd).cloned() else {
                    off = name_start + name_len;
                    continue;
                };
                let full = if name.is_empty() {
                    watched.clone()
                } else {
                    watched.join(&name)
                };

                let rel = match full.strip_prefix(root) {
                    Ok(r) => r.to_string_lossy().replace('\\', "/"),
                    Err(_) => {
                        off = name_start + name_len;
                        continue;
                    }
                };
                if rel.is_empty() {
                    off = name_start + name_len;
                    continue;
                }

                // Git metadata paths trigger rescan (for real `.git`) or are
                // ignored without descending.
                if rel == ".git" || rel.starts_with(".git/") {
                    git_changed = true;
                    off = name_start + name_len;
                    continue;
                }
                if crate::scope::is_git_metadata_path(&rel) || crate::scope::is_secret_path(&rel) {
                    off = name_start + name_len;
                    continue;
                }
                if let Some(sr) = &state_rel {
                    if path_in_prefix(&rel, sr) {
                        off = name_start + name_len;
                        continue;
                    }
                }

                // Editing a `.gitignore` changes ignore rules: rebuild root
                // matcher and request a rescan.
                if rel == ".gitignore" || rel.ends_with("/.gitignore") {
                    local_gi = build_root_gitignore(root, git_info.common_dir.as_deref());
                    git_changed = true;
                    pending.insert(rel);
                    off = name_start + name_len;
                    continue;
                }

                let is_dir = (header.mask & libc::IN_ISDIR != 0)
                    || std::fs::symlink_metadata(&full)
                        .map(|m| m.file_type().is_dir())
                        .unwrap_or(false);

                if is_path_gitignored(root, local_gi.as_ref(), &global_gi, &full, is_dir) {
                    off = name_start + name_len;
                    continue;
                }

                // New directory: watch it (real directory only, no symlink) and
                // walk any already-created children inside it.
                if header.mask & (libc::IN_CREATE | libc::IN_MOVED_TO) != 0 && !name.is_empty() {
                    if let Ok(md) = std::fs::symlink_metadata(&full) {
                        if md.file_type().is_dir() {
                            let mut stack = vec![full.clone()];
                            while let Some(dir_path) = stack.pop() {
                                let Ok(drel_os) = dir_path.strip_prefix(root) else {
                                    continue;
                                };
                                let drel = drel_os.to_string_lossy().replace('\\', "/");
                                if drel.is_empty()
                                    || crate::scope::is_git_metadata_path(&drel)
                                    || crate::scope::is_secret_path(&drel)
                                    || state_rel
                                        .as_deref()
                                        .is_some_and(|sr| path_in_prefix(&drel, sr))
                                    || is_path_gitignored(
                                        root,
                                        local_gi.as_ref(),
                                        &global_gi,
                                        &dir_path,
                                        true,
                                    )
                                {
                                    continue;
                                }
                                add_watch(
                                    &dir_path,
                                    &mut wd_map,
                                    &mut watch_count,
                                    &mut watch_exhausted,
                                );
                                if let Ok(rd) = std::fs::read_dir(&dir_path) {
                                    for entry in rd.flatten() {
                                        let ep = entry.path();
                                        let Ok(eft) = entry.file_type() else {
                                            continue;
                                        };
                                        if eft.is_symlink() {
                                            continue;
                                        }
                                        if eft.is_dir() {
                                            stack.push(ep);
                                        } else if eft.is_file() {
                                            if let Ok(frel_os) = ep.strip_prefix(root) {
                                                let frel =
                                                    frel_os.to_string_lossy().replace('\\', "/");
                                                if crate::scope::is_safe_relative(&frel)
                                                    && !state_rel
                                                        .as_deref()
                                                        .is_some_and(|sr| path_in_prefix(&frel, sr))
                                                    && !is_path_gitignored(
                                                        root,
                                                        local_gi.as_ref(),
                                                        &global_gi,
                                                        &ep,
                                                        false,
                                                    )
                                                {
                                                    pending.insert(frel);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            off = name_start + name_len;
                            continue;
                        }
                    }
                }

                if !is_dir && crate::scope::is_safe_relative(&rel) {
                    pending.insert(rel);
                }

                off = name_start + name_len;
            }
        }
        if got {
            let now = Instant::now();
            if first_event.is_none() {
                first_event = Some(now);
            }
            last_event = Some(now);
        }
    }

    // Best-effort final flush.
    flush(&callback, &mut pending, &mut git_changed);
    unsafe { libc::close(fd) };
}

#[cfg(target_os = "linux")]
fn flush(callback: &WatchCallback, pending: &mut HashSet<String>, git_changed: &mut bool) {
    if *git_changed {
        callback(WatchMsg::Rescan);
        *git_changed = false;
    }
    if !pending.is_empty() {
        let mut paths: Vec<String> = pending.drain().collect();
        paths.sort();
        callback(WatchMsg::Dirty(paths));
    }
}

// ── Portable git-mtime fallback (macOS and Linux EMFILE fallback) ───────────

fn run_fallback(
    root: &Path,
    stop: Arc<AtomicBool>,
    degraded: Arc<AtomicBool>,
    reason: Arc<Mutex<Option<String>>>,
    callback: WatchCallback,
) {
    // Resolve the real index/HEAD locations so linked worktrees (`.git` file
    // pointing at an external admin dir) are monitored too.
    let git_info = crate::trigram::detect_git_info(root);
    let mut targets: Vec<PathBuf> = Vec::new();
    if let Some(index) = git_info.index_path {
        targets.push(PathBuf::from(index));
    }
    if let Some(git_dir) = git_info.git_dir {
        targets.push(PathBuf::from(git_dir).join("HEAD"));
    }
    if targets.is_empty() {
        targets.push(root.join(".git/index"));
        targets.push(root.join(".git/HEAD"));
    }
    let mut signatures: Vec<(PathBuf, u64)> =
        targets.iter().map(|p| (p.clone(), mtime_ns(p))).collect();
    let mut missing_reported = false;
    while !stop.load(Ordering::SeqCst) {
        if !root.exists() {
            return;
        }
        for _ in 0..20 {
            if stop.load(Ordering::SeqCst) {
                return;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let mut changed = false;
        for (i, path) in targets.iter().enumerate() {
            let m = mtime_ns(path);
            if m != signatures[i].1 {
                if m == 0 && signatures[i].1 == 0 {
                    // Still absent.
                } else {
                    changed = true;
                }
                signatures[i].1 = m;
            }
        }
        if changed {
            callback(WatchMsg::Rescan);
        }
        if !missing_reported && targets.iter().all(|p| !p.exists()) {
            // Not a git checkout: fallback simply stays quiet.
            missing_reported = true;
            let _ = degraded;
            let _ = reason;
        }
    }
}

fn mtime_ns(path: &Path) -> u64 {
    std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}
