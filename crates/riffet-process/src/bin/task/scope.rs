//! Optional whole-task completion. The configured directory is a service operator's
//! grant to create private leaves. Never migrate or signal the delegation itself.
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::MetadataExt;
use std::path::Path;

pub struct Scope {
    events: File,
    join: File,
    kill: File,
    pub stopped: bool,
    #[cfg(target_os = "linux")]
    _leaf: linux::Leaf,
}

impl Scope {
    pub fn create(root: &Path, dir: &Path) -> io::Result<Self> {
        #[cfg(target_os = "linux")]
        return linux::create(root, dir);
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (root, dir);
            Err(io::ErrorKind::Unsupported.into())
        }
    }

    pub fn registration(&self) -> io::Result<(RawFd, u64, u64)> {
        let meta = self.events.metadata()?;
        Ok((self.join.as_raw_fd(), meta.dev(), meta.ino()))
    }

    // Before the launch and after a durable result, an empty leaf can be removed.
    // In between, an error must preserve the original events inode for recovery.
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

    pub fn stop(&mut self) -> io::Result<()> {
        use std::io::Write;
        if self.populated()? {
            // Never look up the name again. A replacement at the old pathname
            // must not receive the original task's cancellation.
            self.kill.write_all(b"1")?;
            self.stopped = true;
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use crate::check;
    use std::ffi::CString;
    use std::io::Read;
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Component;

    const MOUNT: &str = "/sys/fs/cgroup";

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
        if fs.f_type != libc::CGROUP2_SUPER_MAGIC {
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

    pub(super) fn create(root: &Path, dir: &Path) -> io::Result<Scope> {
        let root = delegation(root)?;
        let id = dir
            .file_name()
            .and_then(|v| v.to_str())
            .ok_or(io::ErrorKind::InvalidInput)?;
        if !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let name = CString::new(format!("riffet-task-{id}"))?;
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
        check(unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) })?;
        Ok(scope)
    }
}
