//! Security and path-policy predicates.
//!
//! Faithful port of `apps/server/src/workspace/scope.ts` (`isGitMetadataPath`,
//! `SECRET_NAME`) and the task's safety rules. All paths here are project
//! relative with `/` separators.

use std::fs;
use std::io::{self, Read as _};
use std::path::Path;
use std::time::UNIX_EPOCH;

/// Returns true when any `/` segment is a `.git` metadata component, allowing
/// the trailing dots/spaces spellings that appear on case-insensitive or
/// Windows filesystems (`.git.`, `.git `, `.git.. `).
///
/// Mirrors `/^\.git[. ]*$/i` tested against every path segment.
pub fn is_git_metadata_path(rel: &str) -> bool {
    rel.split('/').any(is_git_segment)
}

/// Segment-level test: `.git` followed only by dots and spaces, ASCII
/// case-insensitive — exactly `/^\.git[. ]*$/i`.
pub fn is_git_segment(segment: &str) -> bool {
    let bytes = segment.as_bytes();
    if bytes.len() < 4 || !bytes[..4].eq_ignore_ascii_case(b".git") {
        return false;
    }
    bytes[4..].iter().all(|c| *c == b'.' || *c == b' ')
}

/// Matches the `SECRET_NAME` regular expression from `scope.ts`:
///
/// ```text
/// ^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.+\.(?:pem|key|p12|pfx|keystore|jks))$
/// ```
///
/// ASCII case-insensitive and allocation-free (the walker is hot on 500k
/// paths).
pub fn is_secret_filename(name: &str) -> bool {
    let b = name.as_bytes();

    // `.env` exactly, or `.env.<at least one char>`.
    if b.eq_ignore_ascii_case(b".env") {
        return true;
    }
    if b.len() > b".env.".len() && b[..b".env.".len()].eq_ignore_ascii_case(b".env.") {
        return true;
    }

    // SSH identity names, optionally `_sk`.
    const ID_NAMES: &[&[u8]] = &[
        b"id_rsa",
        b"id_rsa_sk",
        b"id_dsa",
        b"id_dsa_sk",
        b"id_ecdsa",
        b"id_ecdsa_sk",
        b"id_ed25519",
        b"id_ed25519_sk",
    ];
    if ID_NAMES
        .iter()
        .any(|candidate| candidate.eq_ignore_ascii_case(b))
    {
        return true;
    }

    // `*.pem|*.key|...` with at least one character before the final dot.
    const EXTENSIONS: &[&[u8]] = &[b".pem", b".key", b".p12", b".pfx", b".keystore", b".jks"];
    EXTENSIONS
        .iter()
        .any(|ext| b.len() > ext.len() && b[b.len() - ext.len()..].eq_ignore_ascii_case(ext))
}

/// Returns true when any `/` segment matches a secret filename rule.
pub fn is_secret_path(rel: &str) -> bool {
    rel.split('/').any(is_secret_filename)
}

/// Whether a project-relative path is safe to enumerate/read.
///
/// Rejects empty paths, absolute paths, NUL bytes, empty/`.`/`..` segments,
/// git metadata and credential filenames.
pub fn is_safe_relative(rel: &str) -> bool {
    if rel.is_empty() || rel.contains('\0') || rel.starts_with('/') || rel.ends_with('/') {
        return false;
    }
    for seg in rel.split('/') {
        if seg.is_empty()
            || seg == "."
            || seg == ".."
            || is_git_segment(seg)
            || is_secret_filename(seg)
        {
            return false;
        }
    }
    true
}

/// Strip leading `./` prefixes and validate that the resulting relative path
/// is safe to access within a workspace root.
pub fn normalize_rel(rel: &str) -> Option<&str> {
    let mut norm = rel;
    while let Some(rest) = norm.strip_prefix("./") {
        norm = rest;
    }
    if is_safe_relative(norm) {
        Some(norm)
    } else {
        None
    }
}

/// Extract modification time in nanoseconds since the Unix epoch from already
/// fetched `Metadata` (avoiding a second path-based `stat` syscall).
pub fn metadata_mtime_ns(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

/// Returns true when `path` is a symlink itself (never following it).
pub fn is_symlink(path: &Path) -> io::Result<bool> {
    Ok(fs::symlink_metadata(path)?.file_type().is_symlink())
}

/// `symlink_metadata(...).is_file()`: a regular file that is not a symlink.
pub fn is_regular_file_no_follow(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(meta) => meta.file_type().is_file(),
        Err(_) => false,
    }
}

#[cfg(unix)]
fn is_benign_open_rejection(err: &io::Error) -> bool {
    matches!(
        err.raw_os_error(),
        Some(
            libc::ENOENT
                | libc::ENOTDIR
                | libc::ELOOP
                | libc::EISDIR
                | libc::EACCES
                | libc::EPERM
                | libc::ENAMETOOLONG
                | libc::ENXIO
        )
    )
}

/// Pin one workspace directory during a scan. Relative opens still reject
/// symlinks at every component, including the final one.
pub(crate) struct ScanRoot {
    #[cfg(unix)]
    dir: fs::File,
    #[cfg(not(unix))]
    path: std::path::PathBuf,
}

impl ScanRoot {
    pub(crate) fn open(root: &Path) -> io::Result<Option<Self>> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            let dir = fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY)
                .open(root);
            match dir {
                Ok(dir) => Ok(Some(Self { dir })),
                Err(e) if is_benign_open_rejection(&e) => Ok(None),
                Err(e) => Err(e),
            }
        }
        #[cfg(not(unix))]
        Ok(Some(Self {
            path: root.to_owned(),
        }))
    }

    #[cfg(unix)]
    pub(crate) fn open_relative(&self, norm: &str) -> io::Result<fs::File> {
        use std::ffi::CString;
        use std::os::fd::{AsRawFd, FromRawFd};
        let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;
        let mut parent = &self.dir;

        #[cfg(target_os = "linux")]
        {
            let path = CString::new(norm)?;
            // SAFETY: open_how is an extensible integer-only C structure.
            let mut how: libc::open_how = unsafe { std::mem::zeroed() };
            how.flags = flags as u64;
            how.resolve = libc::RESOLVE_BENEATH | libc::RESOLVE_NO_SYMLINKS;
            // SAFETY: the pinned directory, NUL-terminated path and how outlive the call.
            let fd = unsafe {
                libc::syscall(
                    libc::SYS_openat2,
                    parent.as_raw_fd(),
                    path.as_ptr(),
                    &how,
                    std::mem::size_of_val(&how),
                )
            };
            if fd >= 0 {
                // SAFETY: the fresh fd has exactly one owner.
                return Ok(unsafe { fs::File::from_raw_fd(fd as _) });
            }
            let err = io::Error::last_os_error();
            // Older kernels, syscall filters, and paths longer than PATH_MAX
            // still use the component walk. Never follow a rejected symlink.
            if !matches!(
                err.raw_os_error(),
                Some(libc::ENOSYS | libc::EPERM | libc::ENAMETOOLONG | libc::EAGAIN)
            ) {
                return Err(err);
            }
        }

        let mut dir;
        let mut parts = norm.split('/').peekable();
        while let Some(seg) = parts.next() {
            let c_seg = CString::new(seg)?;
            let last = parts.peek().is_none();
            let flags = if last {
                flags
            } else {
                flags | libc::O_DIRECTORY
            };
            // SAFETY: parent is held by self or dir, and c_seg is NUL-terminated.
            let fd = unsafe { libc::openat(parent.as_raw_fd(), c_seg.as_ptr(), flags) };
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: the fresh fd has exactly one owner.
            dir = unsafe { fs::File::from_raw_fd(fd) };
            if last {
                return Ok(dir);
            }
            parent = &dir;
        }
        unreachable!("normalize_rel rejects empty paths")
    }

    fn regular(&self, rel: &str, max_bytes: u64) -> io::Result<Option<(fs::File, fs::Metadata)>> {
        let Some(norm) = normalize_rel(rel) else {
            return Ok(None);
        };
        #[cfg(unix)]
        {
            let file = loop {
                match self.open_relative(norm) {
                    Ok(f) => break f,
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) if is_benign_open_rejection(&e) => return Ok(None),
                    Err(e) => return Err(e),
                }
            };
            let meta = file.metadata()?;
            if !meta.file_type().is_file() || meta.len() > max_bytes {
                return Ok(None);
            }
            Ok(Some((file, meta)))
        }
        #[cfg(not(unix))]
        {
            let mut cur = self.path.clone();
            let mut parts = norm.split('/').peekable();
            while let Some(seg) = parts.next() {
                cur.push(seg);
                let meta = match fs::symlink_metadata(&cur) {
                    Ok(m) => m,
                    Err(_) => return Ok(None),
                };
                if meta.file_type().is_symlink() {
                    return Ok(None);
                }
                if parts.peek().is_some() {
                    if !meta.file_type().is_dir() {
                        return Ok(None);
                    }
                } else {
                    if !meta.file_type().is_file() || meta.len() > max_bytes {
                        return Ok(None);
                    }
                    let file = match fs::File::open(&cur) {
                        Ok(f) => f,
                        Err(_) => return Ok(None),
                    };
                    let fmeta = file.metadata()?;
                    if !fmeta.file_type().is_file() || fmeta.len() > max_bytes {
                        return Ok(None);
                    }
                    return Ok(Some((file, fmeta)));
                }
            }
            Ok(None)
        }
    }

    /// Recheck the byte limit after reading in case the file grew since metadata().
    pub(crate) fn read_into(
        &self,
        rel: &str,
        max_bytes: u64,
        buf: &mut Vec<u8>,
    ) -> io::Result<Option<fs::Metadata>> {
        let Some((file, meta)) = self.regular(rel, max_bytes)? else {
            return Ok(None);
        };
        buf.clear();
        let limit = max_bytes.saturating_add(1);
        file.take(limit).read_to_end(buf)?;
        if buf.len() as u64 > max_bytes {
            buf.clear();
            return Ok(None);
        }
        Ok(Some(meta))
    }
}

/// Reject unsafe paths, symlinks, non-regular files and files exceeding the limit.
pub fn open_regular_within(
    root: &Path,
    rel: &str,
    max_bytes: u64,
) -> io::Result<Option<(fs::File, fs::Metadata)>> {
    let Some(dir) = ScanRoot::open(root)? else {
        return Ok(None);
    };
    dir.regular(rel, max_bytes)
}

/// Read a regular file into a reusable buffer, rejecting unsafe or oversized files.
pub fn read_regular_within_into(
    root: &Path,
    rel: &str,
    max_bytes: u64,
    buf: &mut Vec<u8>,
) -> io::Result<Option<fs::Metadata>> {
    let Some(dir) = ScanRoot::open(root)? else {
        return Ok(None);
    };
    dir.read_into(rel, max_bytes, buf)
}

/// Read a regular file strictly contained inside `root`, bounded to `max_bytes`.
pub fn read_regular_within(
    root: &Path,
    rel: &str,
    max_bytes: u64,
) -> io::Result<Option<(Vec<u8>, fs::Metadata)>> {
    let Some((file, meta)) = open_regular_within(root, rel, max_bytes)? else {
        return Ok(None);
    };
    let mut buf = Vec::with_capacity((meta.len() as usize).min(64 * 1024));
    let limit = max_bytes.saturating_add(1);
    file.take(limit).read_to_end(&mut buf)?;
    if buf.len() as u64 > max_bytes {
        return Ok(None);
    }
    Ok(Some((buf, meta)))
}

/// Returns true iff `rel` resolves to a regular file within `root` without
/// traversing any symlinks.
pub fn is_regular_file_within(root: &Path, rel: &str) -> bool {
    matches!(open_regular_within(root, rel, u64::MAX), Ok(Some(_)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn git_segments() {
        assert!(is_git_metadata_path(".git"));
        assert!(is_git_metadata_path(".GIT/config"));
        assert!(is_git_metadata_path("repo/.git./config"));
        assert!(is_git_metadata_path("a/b/.git.. /HEAD"));
        assert!(!is_git_metadata_path("src/git/config.rs"));
        assert!(!is_git_metadata_path(".github/workflows/ci.yml"));
        assert!(!is_git_metadata_path(".gitignore"));
    }

    #[test]
    fn secret_names() {
        for name in [
            ".env",
            ".env.local",
            ".env.production",
            "id_rsa",
            "id_dsa",
            "id_ecdsa",
            "id_ed25519",
            "id_rsa_sk",
            "id_ed25519_sk",
            "cert.pem",
            "server.KEY",
            "bundle.p12",
            "keystore.jks",
            "x.pfx",
        ] {
            assert!(is_secret_filename(name), "expected secret: {name}");
        }
        for name in [
            "environment.ts",
            "id_rsax",
            "pem",
            ".pem",
            "keys/",
            "app.key.example",
            "notsecret.txt",
        ] {
            assert!(!is_secret_filename(name), "expected safe: {name}");
        }
    }

    #[test]
    fn safe_relative_boundaries() {
        assert!(is_safe_relative("src/main.rs"));
        assert!(!is_safe_relative(""));
        assert!(!is_safe_relative("/etc/passwd"));
        assert!(!is_safe_relative("a/../../etc"));
        assert!(!is_safe_relative(".env"));
        assert!(!is_safe_relative("x/.git/config"));
        assert!(rel_has_nul());
    }

    fn rel_has_nul() -> bool {
        !is_safe_relative("a\0b")
    }
}
