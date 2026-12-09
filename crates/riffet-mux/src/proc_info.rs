use std::io;
use std::os::fd::RawFd;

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

/// Best-effort lookup of a process's short command name by PID.
pub fn process_name(pid: libc::pid_t) -> Option<String> {
    if pid <= 0 {
        return None;
    }

    #[cfg(target_os = "macos")]
    {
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

    #[cfg(target_os = "linux")]
    {
        let content = std::fs::read_to_string(format!("/proc/{}/comm", pid)).ok()?;
        let trimmed = content.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed)
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

/// Best-effort lookup of a process's current working directory by PID.
pub fn process_cwd(pid: libc::pid_t) -> Option<String> {
    if pid <= 0 {
        return None;
    }

    #[cfg(target_os = "macos")]
    {
        let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
        let rc = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDVNODEPATHINFO,
                0,
                &mut info as *mut libc::proc_vnodepathinfo as *mut libc::c_void,
                size,
            )
        };
        if rc <= 0 {
            return None;
        }
        let path_bytes = unsafe {
            std::slice::from_raw_parts(
                info.pvi_cdir.vip_path.as_ptr() as *const u8,
                info.pvi_cdir.vip_path.len(),
            )
        };
        let end = path_bytes.iter().position(|&b| b == 0).unwrap_or(path_bytes.len());
        let path = String::from_utf8_lossy(&path_bytes[..end]).to_string();
        if path.is_empty() {
            None
        } else {
            Some(path)
        }
    }

    #[cfg(target_os = "linux")]
    {
        let p = std::fs::read_link(format!("/proc/{}/cwd", pid)).ok()?;
        Some(p.to_string_lossy().into_owned())
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        None
    }
}
