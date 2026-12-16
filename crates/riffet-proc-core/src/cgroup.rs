//! Delegated Linux cgroup v2 leaf scope shared by `riffet-task` and `riffet-mux`.
//!
//! The configured directory is an operator grant to create private, exclusive leaves.
//! Never adopt an existing leaf, never migrate into or signal the delegation root itself.

use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

/// Point-in-time memory accounting read from a leaf cgroup's `memory.current` and `memory.events`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CgroupMemoryStats {
    pub current_bytes: Option<u64>,
    pub oom_kills: Option<u64>,
}

pub struct Scope {
    events: File,
    join: File,
    kill: File,
    pub stopped: bool,
    #[cfg(target_os = "linux")]
    _leaf: linux::Leaf,
}

impl Scope {
    /// Creates a brand-new exclusive leaf directory named `leaf_name` (ASCII `[A-Za-z0-9_-]`)
    /// underneath the validated delegated cgroup v2 directory `root`.
    ///
    /// When `enable_subreaper` is true (Linux), marks the calling host process as
    /// `PR_SET_CHILD_SUBREAPER` so adopted orphans are reaped before the leaf drains.
    pub fn create(root: &Path, leaf_name: &str, enable_subreaper: bool) -> io::Result<Self> {
        #[cfg(target_os = "linux")]
        return linux::create(root, leaf_name, enable_subreaper);
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (root, leaf_name, enable_subreaper);
            Err(io::ErrorKind::Unsupported.into())
        }
    }

    /// Raw file descriptor for `cgroup.procs` (`O_WRONLY | O_CLOEXEC`), intended for child
    /// `pre_exec` writes of `b"0"` before `execve`.
    pub fn join_fd(&self) -> RawFd {
        self.join.as_raw_fd()
    }

    /// Returns `(join_fd, events_dev, events_ino)` for handshake registration.
    pub fn registration(&self) -> io::Result<(RawFd, u64, u64)> {
        let meta = self.events.metadata()?;
        Ok((self.join.as_raw_fd(), meta.dev(), meta.ino()))
    }

    /// Controls whether dropping the `Scope` removes the empty leaf directory.
    /// Before launch and after a durable result, an empty leaf can be removed; in between,
    /// retaining it preserves the original `cgroup.events` inode for post-crash recovery.
    pub fn preserve_evidence(&mut self, retain: bool) {
        #[cfg(target_os = "linux")]
        {
            self._leaf.retain = retain;
        }
        #[cfg(not(target_os = "linux"))]
        let _ = retain;
    }

    pub fn event_fd(&self) -> RawFd {
        self.events.as_raw_fd()
    }

    pub fn populated(&mut self) -> io::Result<bool> {
        use std::io::{Read, Seek};
        self.events.rewind()?;
        let mut data = String::new();
        self.events.read_to_string(&mut data)?;
        match data.lines().find(|s| s.starts_with("populated ")) {
            Some("populated 0") => Ok(false),
            Some("populated 1") => Ok(true),
            _ => Err(io::ErrorKind::InvalidData.into()),
        }
    }

    /// Sends `cgroup.kill` to the pinned leaf FD if any member is still populated.
    pub fn stop(&mut self) -> io::Result<()> {
        use std::io::Write;
        if self.populated()? {
            // Never look up the name again. A replacement at the old pathname
            // must not receive the original scope's cancellation.
            self.kill.write_all(b"1")?;
            self.stopped = true;
        }
        Ok(())
    }

    /// Best-effort read of `memory.current` and `memory.events` (`oom_kill`) from the pinned leaf.
    pub fn memory_stats(&self) -> Option<CgroupMemoryStats> {
        #[cfg(target_os = "linux")]
        return linux::memory_stats(&self._leaf);
        #[cfg(not(target_os = "linux"))]
        None
    }
}

/// Validates that `name` is safe as a single leaf directory name under a delegated cgroup root.
pub fn is_valid_leaf_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Parses `oom_kill <n>` from a Linux cgroup v2 `memory.events` file.
pub fn parse_memory_events_oom_kills(content: &str) -> Option<u64> {
    content.lines().find_map(|line| {
        let mut parts = line.split_ascii_whitespace();
        if parts.next()? == "oom_kill" {
            parts.next()?.parse::<u64>().ok()
        } else {
            None
        }
    })
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::ffi::CString;
    use std::io::Read;
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Component;

    const MOUNT: &str = "/sys/fs/cgroup";

    fn check(n: i32) -> io::Result<i32> {
        if n < 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(n)
        }
    }

    fn open(parent: &File, name: &std::ffi::CStr, flags: i32) -> io::Result<File> {
        let flags = flags | libc::O_CLOEXEC | libc::O_NOFOLLOW;
        let fd = check(unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), flags) })?;
        Ok(unsafe { File::from_raw_fd(fd) })
    }

    fn delegation(root: &Path) -> io::Result<File> {
        let reject = io::ErrorKind::PermissionDenied;
        let relative = root.strip_prefix(MOUNT).map_err(|_| reject)?;
        let mut parent = File::open(MOUNT)?;
        let mount = parent.metadata()?;
        let mut fs: libc::statfs = unsafe { std::mem::zeroed() };
        check(unsafe { libc::fstatfs(parent.as_raw_fd(), &mut fs) })?;
        if fs.f_type != libc::CGROUP2_SUPER_MAGIC as _ {
            return Err(io::ErrorKind::Unsupported.into());
        }
        for part in relative.components() {
            let Component::Normal(name) = part else {
                return Err(reject.into());
            };
            parent = open(&parent, &CString::new(name.as_bytes())?, libc::O_DIRECTORY)?;
        }
        let meta = parent.metadata()?;
        if meta.ino() == mount.ino()
            || meta.dev() != mount.dev()
            || meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o022 != 0
        {
            return Err(reject.into());
        }
        let mut kind = String::new();
        open(&parent, c"cgroup.type", libc::O_RDONLY)?.read_to_string(&mut kind)?;
        if kind.trim() != "domain"
            || open(&parent, c"cgroup.procs", libc::O_RDONLY)?.read(&mut [0])? != 0
        {
            return Err(reject.into());
        }
        Ok(parent)
    }

    pub(super) struct Leaf {
        root: File,
        name: CString,
        dir: File,
        pub(super) retain: bool,
    }

    impl Drop for Leaf {
        fn drop(&mut self) {
            if self.retain {
                return;
            }
            // At most remove our own empty directory, never a subtree or a replacement.
            let Ok(current) = open(&self.root, &self.name, libc::O_DIRECTORY) else {
                return;
            };
            if let (Ok(a), Ok(b)) = (self.dir.metadata(), current.metadata()) {
                if a.ino() == b.ino() && a.dev() == b.dev() {
                    unsafe {
                        libc::unlinkat(
                            self.root.as_raw_fd(),
                            self.name.as_ptr(),
                            libc::AT_REMOVEDIR,
                        );
                    }
                }
            }
        }
    }

    pub(super) fn create(root: &Path, leaf_name: &str, enable_subreaper: bool) -> io::Result<Scope> {
        let root = delegation(root)?;
        if !is_valid_leaf_name(leaf_name) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let name = CString::new(leaf_name)?;
        // No adoption of existing directories, even if they appear empty.
        check(unsafe { libc::mkdirat(root.as_raw_fd(), name.as_ptr(), 0o700) })?;
        let dir = open(&root, &name, libc::O_DIRECTORY)?;
        let leaf = Leaf {
            root,
            name,
            dir,
            retain: false,
        };
        let mut scope = Scope {
            events: open(&leaf.dir, c"cgroup.events", libc::O_RDONLY)?,
            join: open(&leaf.dir, c"cgroup.procs", libc::O_WRONLY)?,
            kill: open(&leaf.dir, c"cgroup.kill", libc::O_WRONLY)?,
            stopped: false,
            _leaf: leaf,
        };
        if scope.populated()? {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        if enable_subreaper {
            check(unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) })?;
        }
        Ok(scope)
    }

    pub(super) fn memory_stats(leaf: &Leaf) -> Option<CgroupMemoryStats> {
        let mut current_bytes = None;
        if let Ok(mut f) = open(&leaf.dir, c"memory.current", libc::O_RDONLY) {
            let mut s = String::new();
            if f.read_to_string(&mut s).is_ok() {
                current_bytes = s.trim().parse::<u64>().ok();
            }
        }
        let mut oom_kills = None;
        if let Ok(mut f) = open(&leaf.dir, c"memory.events", libc::O_RDONLY) {
            let mut s = String::new();
            if f.read_to_string(&mut s).is_ok() {
                oom_kills = parse_memory_events_oom_kills(&s);
            }
        }
        if current_bytes.is_none() && oom_kills.is_none() {
            None
        } else {
            Some(CgroupMemoryStats {
                current_bytes,
                oom_kills,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaf_name_validation_rejects_traversal_and_empty() {
        assert!(is_valid_leaf_name("riffet-task-abc123"));
        assert!(is_valid_leaf_name("riffet-mux-550e8400-e29b-41d4"));
        assert!(!is_valid_leaf_name(""));
        assert!(!is_valid_leaf_name("../escape"));
        assert!(!is_valid_leaf_name("a/b"));
        assert!(!is_valid_leaf_name("a b"));
    }

    #[test]
    fn parses_cgroup_memory_events_oom_kill() {
        let sample = "low 0\nhigh 0\nmax 3\noom 2\noom_kill 2\noom_group_kill 0\n";
        assert_eq!(parse_memory_events_oom_kills(sample), Some(2));
        assert_eq!(parse_memory_events_oom_kills("low 0\n"), None);
    }
}
