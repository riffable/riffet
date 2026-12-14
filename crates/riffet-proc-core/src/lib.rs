//! Shared, minimal OS process primitives used by both `riffet-mux` and `riffet-process`.
//!
//! Intentionally keeps a zero-privilege surface: depends only on `libc`, contains no C shims,
//! no Mach task-port / `proc_signal_with_audittoken` weak imports, and no signal-sending APIs.

pub mod cgroup;

use std::io;
use std::os::fd::RawFd;

/// Resident memory snapshot of a local process in bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProcessMemoryInfo {
    /// Resident memory in bytes (`VmRSS` on Linux, `ri_phys_footprint` with `ri_resident_size`
    /// fallback on macOS).
    pub rss_bytes: u64,
    /// Private anonymous resident memory in bytes (`RssAnon` on Linux, when reported).
    pub anon_rss_bytes: Option<u64>,
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

/// Verify that the connected Unix domain socket peer runs under the same effective UID.
pub fn verify_peer_uid(fd: RawFd) -> io::Result<()> {
    let my_uid = unsafe { libc::geteuid() };

    #[cfg(target_os = "macos")]
    {
        let mut peer_uid: libc::uid_t = 0;
        let mut peer_gid: libc::gid_t = 0;
        let rc = unsafe { libc::getpeereid(fd, &mut peer_uid, &mut peer_gid) };
        if rc != 0 {
            return Err(io::Error::last_os_error());
        }
        if peer_uid != my_uid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("peer uid {} != host uid {}", peer_uid, my_uid),
            ));
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
        let mut len: libc::socklen_t = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        let rc = unsafe {
            libc::getsockopt(
                fd,
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                &mut cred as *mut libc::ucred as *mut libc::c_void,
                &mut len,
            )
        };
        if rc != 0 {
            return Err(io::Error::last_os_error());
        }
        if cred.uid != my_uid {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                format!("peer uid {} != host uid {}", cred.uid, my_uid),
            ));
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (fd, my_uid);
        Ok(())
    }
}

/// Stable host boot/PID-namespace prefix shared by all `v1:` instance identities on this machine:
/// - Linux: `v1:linux:<boot_id>:<pid_ns>`
/// - macOS: `v1:darwin:<bootsessionuuid>`
pub fn boot_scope() -> io::Result<&'static str> {
    #[cfg(target_os = "linux")]
    {
        linux::boot_scope()
    }
    #[cfg(target_os = "macos")]
    {
        darwin::boot_scope()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        Err(io::ErrorKind::Unsupported.into())
    }
}

/// Canonical `v1:` instance identity for `pid` (same-euid non-zombie process).
///
/// Format matches `apps/server/src/process/index.ts#sameBoot` and `#sameScope`:
/// - Linux: `v1:linux:<boot_id>:<pid_ns>:<starttime_ticks>`
/// - macOS: `v1:darwin:<bootsessionuuid>:<start_tvsec>:<start_tvusec>`
pub fn start_id(pid: i32) -> io::Result<String> {
    if pid <= 0 {
        return Err(invalid());
    }
    #[cfg(target_os = "linux")]
    {
        linux::start_id(pid)
    }
    #[cfg(target_os = "macos")]
    {
        darwin::start_id(pid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        Err(io::ErrorKind::Unsupported.into())
    }
}

/// Canonical `v1:` instance identity for the current process.
pub fn self_start_id() -> io::Result<String> {
    start_id(std::process::id() as i32)
}

/// Best-effort lookup of a process's short command name by PID.
pub fn process_name(pid: libc::pid_t) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        linux::process_name(pid)
    }
    #[cfg(target_os = "macos")]
    {
        darwin::process_name(pid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// Strict UTF-8 lookup of a process's current working directory by PID.
pub fn cwd_strict(pid: i32) -> io::Result<String> {
    if pid <= 0 {
        return Err(invalid());
    }
    #[cfg(target_os = "linux")]
    {
        linux::cwd_strict(pid)
    }
    #[cfg(target_os = "macos")]
    {
        darwin::cwd_strict(pid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        Err(io::ErrorKind::Unsupported.into())
    }
}

/// Best-effort lookup of a process's current working directory by PID (lossy UTF-8).
pub fn process_cwd(pid: libc::pid_t) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        linux::process_cwd(pid)
    }
    #[cfg(target_os = "macos")]
    {
        darwin::process_cwd(pid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// Best-effort read of `pid`'s OS resident memory footprint using a unified cross-crate definition:
/// Linux `/proc/<pid>/status` (`VmRSS` + `RssAnon`, with `/proc/<pid>/statm` fallback),
/// macOS `proc_pid_rusage(RUSAGE_INFO_V2)` (`ri_phys_footprint` with `ri_resident_size` fallback).
pub fn memory_info(pid: i32) -> Option<ProcessMemoryInfo> {
    if pid <= 0 {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        linux::memory_info(pid)
    }
    #[cfg(target_os = "macos")]
    {
        darwin::memory_info(pid)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = pid;
        None
    }
}

/// Best-effort read of the current process's OS resident memory footprint.
pub fn self_memory_info() -> Option<ProcessMemoryInfo> {
    memory_info(std::process::id() as i32)
}

#[cfg(target_os = "linux")]
mod linux {
    use super::{invalid, ProcessMemoryInfo};
    use std::fs;
    use std::io::{self, Read};
    use std::os::unix::fs::MetadataExt;
    use std::sync::OnceLock;

    pub(super) fn boot_scope() -> io::Result<&'static str> {
        static SCOPE: OnceLock<String> = OnceLock::new();
        if let Some(scope) = SCOPE.get() {
            return Ok(scope.as_str());
        }
        let id = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return Err(invalid());
        }
        let ns = fs::read_link("/proc/self/ns/pid")?;
        let scope = format!("v1:linux:{trimmed}:{}", ns.display());
        Ok(SCOPE.get_or_init(|| scope).as_str())
    }

    pub(super) fn start_id(pid: i32) -> io::Result<String> {
        let mut file = fs::File::open(format!("/proc/{pid}/stat"))?;
        if file.metadata()?.uid() != unsafe { libc::geteuid() } {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        let mut data = Vec::with_capacity(512);
        file.read_to_end(&mut data)?;
        let right = data.iter().rposition(|b| *b == b')').ok_or_else(invalid)?;
        let mut fields = std::str::from_utf8(&data[right + 1..])
            .map_err(|_| invalid())?
            .split_ascii_whitespace();
        let state = fields.next().ok_or_else(invalid)?;
        if matches!(state, "Z" | "X" | "x") {
            return Err(io::Error::from_raw_os_error(libc::ESRCH));
        }
        // Field 22 (starttime) is 19 tokens after state (field 3): skip 18 tokens.
        let tick: u64 = fields
            .nth(18)
            .and_then(|s| s.parse().ok())
            .ok_or_else(invalid)?;
        Ok(format!("{}:{tick}", boot_scope()?))
    }

    pub(super) fn process_name(pid: libc::pid_t) -> Option<String> {
        let content = fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
        let trimmed = content.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    }

    pub(super) fn cwd_strict(pid: i32) -> io::Result<String> {
        fs::read_link(format!("/proc/{pid}/cwd"))?
            .into_os_string()
            .into_string()
            .map_err(|_| invalid())
    }

    pub(super) fn process_cwd(pid: libc::pid_t) -> Option<String> {
        let p = fs::read_link(format!("/proc/{pid}/cwd")).ok()?;
        Some(p.to_string_lossy().into_owned())
    }

    pub(super) fn memory_info(pid: i32) -> Option<ProcessMemoryInfo> {
        if let Ok(status) = fs::read_to_string(format!("/proc/{pid}/status")) {
            let mut vm_rss_kb: Option<u64> = None;
            let mut rss_anon_kb: Option<u64> = None;
            for line in status.lines() {
                if let Some(rest) = line.strip_prefix("VmRSS:") {
                    vm_rss_kb = rest
                        .split_whitespace()
                        .next()
                        .and_then(|s| s.parse::<u64>().ok());
                } else if let Some(rest) = line.strip_prefix("RssAnon:") {
                    rss_anon_kb = rest
                        .split_whitespace()
                        .next()
                        .and_then(|s| s.parse::<u64>().ok());
                }
                if vm_rss_kb.is_some() && rss_anon_kb.is_some() {
                    break;
                }
            }
            if let Some(rss_kb) = vm_rss_kb {
                return Some(ProcessMemoryInfo {
                    rss_bytes: rss_kb.saturating_mul(1024),
                    anon_rss_bytes: rss_anon_kb.map(|kb| kb.saturating_mul(1024)),
                });
            }
        }
        let statm = fs::read_to_string(format!("/proc/{pid}/statm")).ok()?;
        let resident_pages = statm.split_whitespace().nth(1)?.parse::<u64>().ok()?;
        let page_size = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
        if page_size <= 0 {
            return None;
        }
        Some(ProcessMemoryInfo {
            rss_bytes: resident_pages.saturating_mul(page_size as u64),
            anon_rss_bytes: None,
        })
    }
}

#[cfg(target_os = "macos")]
mod darwin {
    use super::{invalid, ProcessMemoryInfo};
    use std::io;
    use std::mem::size_of;
    use std::sync::OnceLock;

    pub(super) fn boot_scope() -> io::Result<&'static str> {
        static SCOPE: OnceLock<String> = OnceLock::new();
        if let Some(scope) = SCOPE.get() {
            return Ok(scope.as_str());
        }
        let mut bytes = [0u8; 64];
        let mut len = bytes.len();
        let n = unsafe {
            libc::sysctlbyname(
                c"kern.bootsessionuuid".as_ptr(),
                bytes.as_mut_ptr().cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        if n != 0 || len <= 1 || len > bytes.len() {
            return Err(invalid());
        }
        let boot = std::str::from_utf8(&bytes[..len - 1]).map_err(|_| invalid())?;
        Ok(SCOPE.get_or_init(|| format!("v1:darwin:{boot}")).as_str())
    }

    fn info<T>(pid: i32, flavor: i32) -> io::Result<T> {
        let mut data = std::mem::MaybeUninit::<T>::uninit();
        let size = size_of::<T>() as i32;
        let n = unsafe { libc::proc_pidinfo(pid, flavor, 0, data.as_mut_ptr().cast(), size) };
        if n != size {
            return Err(if n <= 0 {
                io::Error::last_os_error()
            } else {
                invalid()
            });
        }
        Ok(unsafe { data.assume_init() })
    }

    pub(super) fn start_id(pid: i32) -> io::Result<String> {
        let b: libc::proc_bsdinfo = info(pid, libc::PROC_PIDTBSDINFO)?;
        if b.pbi_uid != unsafe { libc::geteuid() } {
            return Err(io::ErrorKind::PermissionDenied.into());
        }
        if b.pbi_status == libc::SZOMB {
            return Err(io::Error::from_raw_os_error(libc::ESRCH));
        }
        if b.pbi_pid != pid as u32 {
            return Err(invalid());
        }
        Ok(format!(
            "{}:{}:{}",
            boot_scope()?,
            b.pbi_start_tvsec,
            b.pbi_start_tvusec
        ))
    }

    pub(super) fn process_name(pid: libc::pid_t) -> Option<String> {
        let mut buf = [0u8; 256];
        let n = unsafe {
            libc::proc_name(
                pid,
                buf.as_mut_ptr() as *mut libc::c_void,
                buf.len() as u32,
            )
        };
        if n <= 0 {
            return None;
        }
        let end = buf.iter().position(|&b| b == 0).unwrap_or(n as usize);
        let name = String::from_utf8_lossy(&buf[..end]).trim().to_string();
        if name.is_empty() {
            None
        } else {
            Some(name)
        }
    }

    fn vnode_cwd_bytes(pid: i32) -> io::Result<Vec<u8>> {
        let paths: libc::proc_vnodepathinfo = info(pid, libc::PROC_PIDVNODEPATHINFO)?;
        let raw = paths.pvi_cdir.vip_path.as_flattened();
        let bytes = unsafe { std::slice::from_raw_parts(raw.as_ptr().cast::<u8>(), raw.len()) };
        let slice = bytes.split(|b| *b == 0).next().unwrap_or_default();
        if slice.is_empty() {
            return Err(invalid());
        }
        Ok(slice.to_vec())
    }

    pub(super) fn cwd_strict(pid: i32) -> io::Result<String> {
        let bytes = vnode_cwd_bytes(pid)?;
        String::from_utf8(bytes).map_err(|_| invalid())
    }

    pub(super) fn process_cwd(pid: libc::pid_t) -> Option<String> {
        let bytes = vnode_cwd_bytes(pid).ok()?;
        let path = String::from_utf8_lossy(&bytes).into_owned();
        if path.is_empty() {
            None
        } else {
            Some(path)
        }
    }

    pub(super) fn memory_info(pid: i32) -> Option<ProcessMemoryInfo> {
        let mut rusage: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::proc_pid_rusage(
                pid,
                libc::RUSAGE_INFO_V2,
                &mut rusage as *mut libc::rusage_info_v2 as *mut libc::rusage_info_t,
            )
        };
        if rc != 0 {
            return None;
        }
        let rss_bytes = if rusage.ri_phys_footprint > 0 {
            rusage.ri_phys_footprint
        } else {
            rusage.ri_resident_size
        };
        Some(ProcessMemoryInfo {
            rss_bytes,
            anon_rss_bytes: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::net::UnixStream;

    #[test]
    fn self_start_id_has_expected_v1_format() {
        let id = self_start_id().unwrap();
        let scope = boot_scope().unwrap();
        assert!(id.starts_with(scope), "id={id} scope={scope}");
        #[cfg(target_os = "linux")]
        assert!(id.starts_with("v1:linux:"));
        #[cfg(target_os = "macos")]
        assert!(id.starts_with("v1:darwin:"));
        assert_eq!(start_id(std::process::id() as i32).unwrap(), id);
        assert!(start_id(0).is_err());
        assert!(start_id(-1).is_err());
    }

    #[test]
    fn self_memory_name_and_cwd_succeed() {
        let mem = self_memory_info().expect("memory info available");
        assert!(mem.rss_bytes > 0);
        let pid = std::process::id() as libc::pid_t;
        assert!(process_name(pid).is_some_and(|n| !n.is_empty()));
        let strict = cwd_strict(pid).unwrap();
        assert_eq!(process_cwd(pid).as_deref(), Some(strict.as_str()));
    }

    #[test]
    fn verify_peer_uid_accepts_same_user_socketpair() {
        use std::os::fd::AsRawFd;
        let (a, _b) = UnixStream::pair().unwrap();
        verify_peer_uid(a.as_raw_fd()).unwrap();
    }
}
