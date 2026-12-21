//! FSEvents batch translation is exercised on all test hosts. Only the stream
//! and its system-framework imports require a Darwin target.

use super::{build_root_gitignore, is_path_gitignored};
use crate::scope::is_safe_relative;
use ignore::gitignore::Gitignore;
use std::path::{Path, PathBuf};

// FSEventStreamEventFlags from the CoreServices FSEvents.h header.
const MUST_SCAN_SUBDIRS: u32 = 0x0000_0001;
const USER_DROPPED: u32 = 0x0000_0002;
const KERNEL_DROPPED: u32 = 0x0000_0004;
const EVENT_IDS_WRAPPED: u32 = 0x0000_0008;
const HISTORY_DONE: u32 = 0x0000_0010;
const ROOT_CHANGED: u32 = 0x0000_0020;
const MOUNT: u32 = 0x0000_0040;
const UNMOUNT: u32 = 0x0000_0080;
const ITEM_IS_DIR: u32 = 0x0002_0000;
const INCOMPLETE: u32 =
    MUST_SCAN_SUBDIRS | USER_DROPPED | KERNEL_DROPPED | EVENT_IDS_WRAPPED | MOUNT | UNMOUNT;

#[derive(Debug, PartialEq, Eq)]
enum Event<'a> {
    Ignore,
    Dirty(&'a str),
    Rescan,
    Retire,
}

struct Scope {
    root: PathBuf,
    excluded_state: Option<PathBuf>,
    git_dir: Option<PathBuf>,
    git_common: Option<PathBuf>,
    local_ignore: Option<Gitignore>,
    global_ignore: Gitignore,
}

impl Scope {
    fn new(root: PathBuf, state_dir: Option<&Path>, git: crate::trigram::GitInfo) -> Self {
        let root = crate::paths::canonicalize_best_effort(&root);
        let excluded_state = state_dir
            .map(crate::paths::canonicalize_best_effort)
            .filter(|state| state.starts_with(&root) && state != &root);
        let git_dir = git.git_dir.map(PathBuf::from);
        let git_common = git.common_dir.map(PathBuf::from);
        let local_ignore =
            build_root_gitignore(&root, git_common.as_ref().and_then(|path| path.to_str()));
        let (global_ignore, _) = Gitignore::global();
        Self {
            root,
            excluded_state,
            git_dir,
            git_common,
            local_ignore,
            global_ignore,
        }
    }

    fn reload_ignores(&mut self) {
        self.local_ignore = build_root_gitignore(
            &self.root,
            self.git_common.as_ref().and_then(|path| path.to_str()),
        );
    }

    fn classify<'a>(&mut self, path: &'a Path, flags: u32) -> Event<'a> {
        if flags & ROOT_CHANGED != 0 {
            return Event::Retire;
        }
        if flags & INCOMPLETE != 0 {
            return Event::Rescan;
        }
        if flags & HISTORY_DONE != 0 {
            return Event::Ignore;
        }
        // Git administration paths may be outside the working tree. Only
        // checkout and ignore state influence the public change stream.
        let admin_path = [&self.git_dir, &self.git_common]
            .into_iter()
            .flatten()
            .find_map(|admin| path.strip_prefix(admin).ok());
        if let Some(relative) = admin_path {
            if relative.as_os_str().is_empty() {
                return Event::Rescan;
            }
            if relative == Path::new("info/exclude") {
                self.reload_ignores();
                return Event::Rescan;
            }
            return match relative.to_str() {
                Some("HEAD" | "index" | "packed-refs" | "commondir" | "gitdir") => Event::Rescan,
                Some(path) if path.starts_with("refs/heads/") && !path.ends_with(".lock") => {
                    Event::Rescan
                }
                _ => Event::Ignore,
            };
        }
        if self
            .excluded_state
            .as_ref()
            .is_some_and(|state| path.starts_with(state))
        {
            return Event::Ignore;
        }
        let Ok(relative) = path.strip_prefix(&self.root) else {
            return Event::Rescan;
        };
        let Some(relative) = relative.to_str() else {
            return Event::Rescan;
        };
        if relative.is_empty() || relative == ".git" {
            return Event::Rescan;
        }
        if !is_safe_relative(relative) {
            return Event::Ignore;
        }
        if relative.contains('\\') {
            return Event::Rescan;
        }
        if relative.rsplit('/').next().is_some_and(|name| {
            name.eq_ignore_ascii_case(".gitignore") || name.eq_ignore_ascii_case(".ignore")
        }) {
            self.reload_ignores();
            return Event::Rescan;
        }
        let is_dir = flags & ITEM_IS_DIR != 0;
        if is_path_gitignored(
            &self.root,
            self.local_ignore.as_ref(),
            &self.global_ignore,
            path,
            is_dir,
        ) {
            return Event::Ignore;
        }
        if is_dir {
            // A single directory event can describe renamed, removed or newly
            // visible children that did not receive their own events.
            return Event::Rescan;
        }
        Event::Dirty(relative)
    }
}

#[cfg(target_os = "macos")]
mod native;
#[cfg(target_os = "macos")]
pub(super) use native::run;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_metadata_and_invalidation_flags_preserve_coverage_boundaries() {
        let root = crate::paths::canonicalize_best_effort(
            &std::env::temp_dir().join(format!("riffet-test-event-scope-{}", std::process::id())),
        );
        let mut scope = Scope::new(
            root.clone(),
            Some(&root.join(".state")),
            crate::trigram::GitInfo::default(),
        );
        scope.global_ignore = Gitignore::empty();
        assert_eq!(
            scope.classify(&root.join("data.bin"), 0x0001_0400),
            Event::Dirty("data.bin")
        );
        for flags in [
            MUST_SCAN_SUBDIRS,
            USER_DROPPED,
            KERNEL_DROPPED,
            EVENT_IDS_WRAPPED,
            MOUNT,
            UNMOUNT,
            ITEM_IS_DIR,
        ] {
            assert_eq!(scope.classify(&root.join("data.bin"), flags), Event::Rescan);
        }
        assert_eq!(
            scope.classify(&root, ROOT_CHANGED | MUST_SCAN_SUBDIRS),
            Event::Retire
        );
        assert_eq!(scope.classify(&root, HISTORY_DONE), Event::Ignore);
        assert_eq!(
            scope.classify(&root.join(".state/private"), 0),
            Event::Ignore
        );
        assert_eq!(scope.classify(&root.join(".env"), 0), Event::Ignore);
        assert_eq!(scope.classify(&root.join("a\\b"), 0), Event::Rescan);
        assert_eq!(
            scope.classify(&root.join("nested/.ignore"), 0),
            Event::Rescan
        );
    }
}

#[cfg(all(test, target_os = "macos"))]
mod filesystem_tests {
    use crate::watcher::{self, WatchMsg};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::mpsc::{self, Receiver};
    use std::sync::Arc;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    struct Fixture(PathBuf);

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn watch(root: &Path, state: &Path) -> (watcher::WatcherHandle, Receiver<WatchMsg>) {
        let (tx, rx) = mpsc::channel();
        let input = Arc::new(move |event| {
            let _ = tx.send(event);
        });
        let watch = watcher::spawn_recursive(root, Some(state), 1024, input).unwrap();
        assert!(!watch.is_degraded(), "{:?}", watch.reason());
        (watch, rx)
    }

    fn wait_for(rx: &Receiver<WatchMsg>, mut predicate: impl FnMut(&WatchMsg) -> bool) {
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            let message = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .expect("matching FSEvents message");
            if predicate(&message) {
                return;
            }
        }
    }

    #[test]
    fn fsevents_observes_worktree_files_and_retires_the_old_root() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let fixture = Fixture(
            std::env::temp_dir().join(format!("riffet-fsevents-{}-{stamp}", std::process::id())),
        );
        let ordinary = fixture.0.join("ordinary");
        let git = fixture.0.join("git");
        let state = ordinary.join(".riffet-state");
        fs::create_dir_all(&state).unwrap();
        fs::create_dir(&git).unwrap();
        fs::write(ordinary.join(".ignore"), "ignored.bin\n").unwrap();
        fs::write(ordinary.join("file.bin"), [0, 1, 2]).unwrap();
        fs::write(ordinary.join("ignored.bin"), [0]).unwrap();
        fs::write(state.join("private.bin"), [0]).unwrap();
        assert!(Command::new("git")
            .args(["init", "-q"])
            .current_dir(&git)
            .status()
            .unwrap()
            .success());
        fs::write(git.join("unstaged.txt"), b"old").unwrap();
        assert!(Command::new("git")
            .args(["add", "unstaged.txt"])
            .current_dir(&git)
            .status()
            .unwrap()
            .success());
        let (old, changes) = watch(&ordinary, &state);
        let (git_watch, git_changes) = watch(&git, &state);
        fs::write(ordinary.join("ignored.bin"), [1]).unwrap();
        fs::write(state.join("private.bin"), [1]).unwrap();
        fs::write(ordinary.join("file.bin"), [0, 1, 3]).unwrap();
        wait_for(&changes, |message| match message {
            WatchMsg::Dirty(paths) => {
                assert!(!paths
                    .iter()
                    .any(|path| path == "ignored.bin" || path.starts_with(".riffet-state/")));
                paths.iter().any(|path| path == "file.bin")
            }
            WatchMsg::Rescan => false,
        });
        while let Ok(message) = changes.recv_timeout(Duration::from_millis(250)) {
            if let WatchMsg::Dirty(paths) = message {
                assert!(!paths
                    .iter()
                    .any(|path| path == "ignored.bin" || path.starts_with(".riffet-state/")));
            }
        }
        fs::set_permissions(ordinary.join("file.bin"), fs::Permissions::from_mode(0o755)).unwrap();
        wait_for(
            &changes,
            |message| matches!(message, WatchMsg::Dirty(paths) if paths.iter().any(|path| path == "file.bin")),
        );
        fs::write(git.join("unstaged.txt"), b"new").unwrap();
        assert_eq!(
            Command::new("git")
                .args(["diff", "--quiet"])
                .current_dir(&git)
                .status()
                .unwrap()
                .code(),
            Some(1)
        );
        wait_for(
            &git_changes,
            |message| matches!(message, WatchMsg::Dirty(paths) if paths.iter().any(|path| path == "unstaged.txt")),
        );
        fs::rename(&ordinary, fixture.0.join("replaced")).unwrap();
        fs::create_dir(&ordinary).unwrap();
        wait_for(&changes, |message| {
            matches!(message, WatchMsg::Rescan) && old.is_degraded()
        });
        assert!(old.reason().unwrap().contains("root changed"));
        drop(old);
        drop(git_watch);
        while git_changes.try_recv().is_ok() {}
        fs::write(git.join("unstaged.txt"), b"after stop").unwrap();
        assert!(git_changes
            .recv_timeout(Duration::from_millis(350))
            .is_err());
    }
}
