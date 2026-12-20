//! Filesystem change watching.
//!
//! Linux: a dedicated thread running `inotify` with non-blocking reads and
//! `poll`, coalescing single saves separately from multi-file bursts. Watch
//! exhaustion marks coverage as degraded. Directory moves, ignore rule
//! changes, and queue overflow rebuild watches and trigger a rescan.
//!
//! macOS: Core Services FSEvents reports file changes, dropped event ranges,
//! and root replacements. The Git-mtime fallback also supports other Unix hosts.

#[cfg(target_os = "linux")]
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(any(target_os = "linux", target_os = "macos"))]
use std::sync::mpsc::sync_channel;
#[cfg(target_os = "linux")]
use std::sync::mpsc::SyncSender;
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

#[cfg(any(target_os = "macos", test))]
mod macos;

pub struct WatcherHandle {
    stop: Arc<AtomicBool>,
    thread: Mutex<Option<JoinHandle<()>>>,
    pub degraded: Arc<AtomicBool>,
    pub reason: Arc<Mutex<Option<String>>>,
}

impl WatcherHandle {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(thread) = self.thread.lock().unwrap().as_ref() {
            thread.thread().unpark();
        }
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
        self.stop();
        if let Ok(Some(handle)) = self.thread.get_mut().map(Option::take) {
            let _ = handle.join();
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
    spawn_inner(root, Some(dirs), state_dir, max_watches, callback)
}

/// Register a lightweight recursive watch without building a search path table.
/// Linux attaches the root first and acknowledges after enumerating subdirectories.
pub(crate) fn spawn_recursive(
    root: &Path,
    state_dir: Option<&Path>,
    max_watches: usize,
    callback: WatchCallback,
) -> std::io::Result<WatcherHandle> {
    spawn_inner(root, None, state_dir, max_watches, callback)
}

fn spawn_inner(
    root: &Path,
    dirs: Option<&[String]>,
    state_dir: Option<&Path>,
    max_watches: usize,
    callback: WatchCallback,
) -> std::io::Result<WatcherHandle> {
    let stop = Arc::new(AtomicBool::new(false));
    let degraded = Arc::new(AtomicBool::new(false));
    let reason = Arc::new(Mutex::new(None::<String>));

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let stop_t = Arc::clone(&stop);
        let degraded_t = Arc::clone(&degraded);
        let reason_t = Arc::clone(&reason);
        let root_t = root.to_path_buf();
        #[cfg(target_os = "linux")]
        let dirs_t = dirs.map(<[String]>::to_vec);
        #[cfg(target_os = "macos")]
        let _ = (dirs, max_watches);
        let (ready, ready_rx) = sync_channel(1);
        let state_t = state_dir.map(Path::to_path_buf);
        let cb = callback;
        let handle = thread::Builder::new()
            .name("riffet-index-watch".into())
            .spawn(move || {
                #[cfg(target_os = "linux")]
                run_linux(
                    &root_t,
                    dirs_t.as_deref(),
                    state_t.as_deref(),
                    max_watches,
                    stop_t,
                    degraded_t,
                    reason_t,
                    cb,
                    ready,
                );
                #[cfg(target_os = "macos")]
                macos::run(
                    &root_t,
                    state_t.as_deref(),
                    stop_t,
                    degraded_t,
                    reason_t,
                    cb,
                    ready,
                );
            })?;
        ready_rx.recv().map_err(std::io::Error::other)?;
        Ok(WatcherHandle {
            stop,
            thread: Mutex::new(Some(handle)),
            degraded,
            reason,
        })
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (dirs, state_dir, max_watches);
        // Hosts without a native watcher use the same Git-mtime fallback.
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

#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn build_root_gitignore(
    root: &Path,
    common_dir: Option<&str>,
) -> Option<ignore::gitignore::Gitignore> {
    let mut gb = ignore::gitignore::GitignoreBuilder::new(root);
    if let Some(cd) = common_dir {
        let exclude = Path::new(cd).join("info").join("exclude");
        if crate::scope::is_regular_file_no_follow(&exclude) {
            let _ = gb.add(exclude);
        }
    }
    add_workspace_ignore_files(&mut gb, root);
    gb.build().ok()
}

#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn add_workspace_ignore_files(
    builder: &mut ignore::gitignore::GitignoreBuilder,
    directory: &Path,
) -> bool {
    let mut added = false;
    for name in [".gitignore", ".ignore"] {
        let path = directory.join(name);
        if crate::scope::is_regular_file_no_follow(&path) {
            let _ = builder.add(path);
            added = true;
        }
    }
    added
}

#[cfg(any(target_os = "linux", target_os = "macos", test))]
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
        let mut nb = ignore::gitignore::GitignoreBuilder::new(dir);
        if add_workspace_ignore_files(&mut nb, dir) {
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
    dirs: Option<&[String]>,
    state_dir: Option<&Path>,
    max_watches: usize,
    stop: Arc<AtomicBool>,
    degraded: Arc<AtomicBool>,
    reason: Arc<Mutex<Option<String>>>,
    callback: WatchCallback,
    ready: SyncSender<()>,
) {
    use std::os::unix::fs::MetadataExt;

    let identity = || {
        std::fs::metadata(root)
            .ok()
            .map(|info| (info.dev(), info.ino()))
    };
    let root_identity = identity();
    let mut ready = Some(ready);
    let mut dirs = dirs;
    while !stop.load(Ordering::SeqCst) {
        let fd = unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) };
        if fd < 0 {
            mark_degraded(
                &degraded,
                &reason,
                format!("inotify_init1 failed: {}", std::io::Error::last_os_error()),
            );
            if let Some(ready) = ready.take() {
                let _ = ready.send(());
            } else {
                callback(WatchMsg::Rescan);
            }
            // Git-mtime fallback keeps observing checkout and commit changes.
            run_fallback(root, stop, degraded, reason, callback);
            return;
        }
        let rewatch = watch_linux(
            fd,
            root,
            dirs.take(),
            state_dir,
            max_watches,
            || root_identity.is_some() && identity() == root_identity,
            &stop,
            &degraded,
            &reason,
            &callback,
            &mut ready,
        );
        unsafe { libc::close(fd) };
        if !rewatch {
            return;
        }
    }
}

#[cfg(target_os = "linux")]
#[allow(clippy::too_many_arguments)]
fn watch_linux(
    fd: i32,
    root: &Path,
    dirs: Option<&[String]>,
    state_dir: Option<&Path>,
    max_watches: usize,
    same_root: impl Fn() -> bool,
    stop: &AtomicBool,
    degraded: &AtomicBool,
    reason: &Mutex<Option<String>>,
    callback: &WatchCallback,
    ready: &mut Option<SyncSender<()>>,
) -> bool {
    use std::os::unix::ffi::OsStrExt;

    if !same_root() {
        mark_degraded(degraded, reason, "workspace root changed while listening");
        if let Some(ready) = ready.take() {
            let _ = ready.send(());
        } else {
            callback(WatchMsg::Rescan);
        }
        return false;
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
    let mut coverage_error = None;

    let mask = libc::IN_CREATE
        | libc::IN_DELETE
        | libc::IN_MODIFY
        | libc::IN_ATTRIB
        | libc::IN_MOVED_FROM
        | libc::IN_MOVED_TO
        | libc::IN_CLOSE_WRITE
        | libc::IN_DELETE_SELF
        | libc::IN_MOVE_SELF
        | libc::IN_DONT_FOLLOW
        | libc::IN_ONLYDIR;

    let add_watch = |path: &Path,
                     wd_map: &mut HashMap<i32, PathBuf>,
                     count: &mut usize,
                     exhausted: &mut bool,
                     coverage_error: &mut Option<String>|
     -> Option<i32> {
        if *count >= max_watches {
            if !*exhausted {
                *exhausted = true;
                *coverage_error = Some(format!("inotify watch cap reached ({max_watches})"));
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
            }
            *coverage_error = Some(format!("could not watch a workspace directory: {err}"));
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
            &mut coverage_error,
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
        &mut coverage_error,
    ) {
        wd_map.insert(wd, root.to_path_buf());
    }
    if let Some(dirs) = dirs {
        for dir in dirs {
            if watch_exhausted || stop.load(Ordering::SeqCst) {
                break;
            }
            if dir.is_empty()
                || state_rel
                    .as_deref()
                    .is_some_and(|state| path_in_prefix(dir, state))
                || !crate::scope::is_safe_relative(dir)
            {
                continue;
            }
            add_watch(
                &root.join(dir),
                &mut wd_map,
                &mut watch_count,
                &mut watch_exhausted,
                &mut coverage_error,
            );
        }
    } else {
        let watch_root = root.to_path_buf();
        let excluded_state = state_rel.clone();
        let mut walk = ignore::WalkBuilder::new(root);
        walk.hidden(false)
            .follow_links(false)
            .require_git(false)
            .filter_entry(move |entry| {
                if entry.depth() == 0 {
                    return true;
                }
                let Ok(rel) = entry.path().strip_prefix(&watch_root) else {
                    return false;
                };
                let Some(rel) = rel.to_str() else { return true };
                crate::scope::is_safe_relative(rel)
                    && !excluded_state
                        .as_deref()
                        .is_some_and(|state| path_in_prefix(rel, state))
            });
        for entry in walk.build() {
            if watch_exhausted || stop.load(Ordering::SeqCst) {
                break;
            }
            match entry {
                Ok(entry)
                    if entry.depth() > 0 && entry.file_type().is_some_and(|kind| kind.is_dir()) =>
                {
                    if entry.path().to_str().is_none() {
                        coverage_error =
                            Some("workspace contains a directory whose name is not UTF-8".into());
                        continue;
                    }
                    add_watch(
                        entry.path(),
                        &mut wd_map,
                        &mut watch_count,
                        &mut watch_exhausted,
                        &mut coverage_error,
                    );
                }
                Ok(_) => {}
                Err(_) => {
                    coverage_error = Some("could not enumerate all workspace directories".into());
                }
            }
        }
    }
    if !same_root() {
        coverage_error = Some("workspace root changed while listening".into());
    }
    if let Some(error) = coverage_error.take() {
        mark_degraded(degraded, reason, error);
    } else {
        *reason.lock().unwrap() = None;
        degraded.store(false, Ordering::SeqCst);
    }
    if let Some(ready) = ready.take() {
        let _ = ready.send(());
    } else {
        // The old descriptor is closed, and changes after this point arrive on
        // the new descriptor. Recover any interval between them with one scan.
        callback(WatchMsg::Rescan);
    }

    let mut local_gi = build_root_gitignore(root, git_info.common_dir.as_deref());
    let (global_gi, _) = ignore::gitignore::Gitignore::global();

    const DEBOUNCE_MS: u64 = 120;
    let single_save_ms = std::env::var("RIFFET_INDEX_SINGLE_SAVE_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(4)
        .clamp(1, DEBOUNCE_MS);
    let mut finished_write = false;
    const MAX_WAIT_MS: u64 = 600;
    let max_pending = crate::change_log::replay_path_limit();

    let mut pending: HashSet<String> = HashSet::new();
    let mut git_changed = false;
    let mut rewatch = false;
    let mut first_event: Option<Instant> = None;
    let mut last_event: Option<Instant> = None;
    let mut buf = [0u8; 64 * 1024];

    'watch: while !stop.load(Ordering::SeqCst) {
        if !same_root() {
            mark_degraded(degraded, reason, "workspace root changed while listening");
            git_changed = true;
            break;
        }
        // A completed single save need not wait for a full build burst. A later modify
        // reopens the window. Unfinished writes and multi-path changes keep the usual delay.
        let debounce_ms = if finished_write && !git_changed && pending.len() == 1 {
            single_save_ms
        } else {
            DEBOUNCE_MS
        };
        let should_flush = match (last_event, first_event) {
            (Some(last), Some(first)) => {
                last.elapsed() >= Duration::from_millis(debounce_ms)
                    || first.elapsed() >= Duration::from_millis(MAX_WAIT_MS)
            }
            _ => false,
        };
        if should_flush {
            if rewatch {
                return true;
            }
            flush(callback, &mut pending, &mut git_changed);
            last_event = None;
            first_event = None;
            finished_write = false;
            continue;
        }

        let timeout_ms = match (last_event, first_event) {
            (Some(last), Some(first)) => {
                let rem_debounce = debounce_ms.saturating_sub(last.elapsed().as_millis() as u64);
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
            mark_degraded(degraded, reason, format!("poll failed: {err}"));
            git_changed = true;
            break;
        }
        if pfd.revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
            mark_degraded(
                degraded,
                reason,
                "inotify descriptor stopped accepting events",
            );
            git_changed = true;
            break;
        }
        if pr == 0 || pfd.revents & libc::POLLIN == 0 {
            continue;
        }

        let mut got = false;
        loop {
            let n = unsafe { libc::read(fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len()) };
            if n < 0 {
                let error = std::io::Error::last_os_error();
                match error.kind() {
                    std::io::ErrorKind::Interrupted => continue,
                    std::io::ErrorKind::WouldBlock => break,
                    _ => {
                        mark_degraded(
                            degraded,
                            reason,
                            format!("could not read inotify events: {error}"),
                        );
                        git_changed = true;
                        break 'watch;
                    }
                }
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
                let name = match std::str::from_utf8(
                    name_bytes.split(|b| *b == 0).next().unwrap_or(b""),
                ) {
                    Ok(name) if !name.contains('\\') => name,
                    _ => {
                        git_changed = true;
                        off = name_start + name_len;
                        continue;
                    }
                };

                if header.mask & libc::IN_Q_OVERFLOW != 0 {
                    mark_degraded(
                        degraded,
                        reason,
                        "inotify event queue overflow (IN_Q_OVERFLOW)",
                    );
                    rewatch = true;
                    git_changed = true;
                    off = name_start + name_len;
                    continue;
                }

                if header.mask & libc::IN_IGNORED != 0 {
                    if let Some(path) = wd_map.remove(&header.wd) {
                        watch_count = watch_count.saturating_sub(1);
                        if path == root {
                            mark_degraded(
                                degraded,
                                reason,
                                "inotify stopped watching the workspace root",
                            );
                            git_changed = true;
                            break 'watch;
                        }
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
                            name,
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
                    rewatch = true;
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
                if matches!(rel.rsplit('/').next(), Some(".gitignore" | ".ignore")) {
                    // Previously excluded subdirectories may now be visible.
                    rewatch = true;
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

                if is_dir && header.mask & (libc::IN_DELETE | libc::IN_MOVED_FROM) != 0 {
                    git_changed = true;
                }

                // New directory: watch it (real directory only, no symlink) and
                // walk any already-created children inside it.
                if header.mask & (libc::IN_CREATE | libc::IN_MOVED_TO) != 0 && !name.is_empty() {
                    if let Ok(md) = std::fs::symlink_metadata(&full) {
                        if md.file_type().is_dir() {
                            // A scoped snapshot can include files populated before
                            // inotify attached, including links and unsupported types.
                            pending.insert(rel.clone());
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
                                    &mut coverage_error,
                                );
                                if watch_exhausted {
                                    break;
                                }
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
                                                    if pending.len() < max_pending {
                                                        pending.insert(frel);
                                                    } else {
                                                        git_changed = true;
                                                    }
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
                    finished_write = header.mask & (libc::IN_CLOSE_WRITE | libc::IN_MOVED_TO) != 0;
                    pending.insert(rel);
                }
                if pending.len() > max_pending {
                    pending.clear();
                    git_changed = true;
                }

                off = name_start + name_len;
            }
        }
        if let Some(error) = coverage_error.take() {
            mark_degraded(degraded, reason, error);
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
    flush(callback, &mut pending, &mut git_changed);
    false
}

#[cfg(target_os = "linux")]
fn flush(callback: &WatchCallback, pending: &mut HashSet<String>, git_changed: &mut bool) {
    if *git_changed {
        callback(WatchMsg::Rescan);
        *git_changed = false;
        pending.clear();
    }
    if !pending.is_empty() {
        let mut paths: Vec<String> = pending.drain().collect();
        paths.sort();
        callback(WatchMsg::Dirty(paths));
    }
}

// ── Portable fallback when a native stream is unavailable ───────────────────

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
