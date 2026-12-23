//! Thin POSIX socket helpers for non-blocking WireGuard transport I/O.

use std::io;
use std::net::{SocketAddr, ToSocketAddrs};
use std::os::unix::io::RawFd;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use crate::config::Protocol;
use crate::error::{Result, WgError};

pub fn resolve_addr(host: &str, port: u16) -> Result<SocketAddr> {
    let mut addrs = (host, port).to_socket_addrs().map_err(WgError::Io)?;
    addrs
        .next()
        .ok_or_else(|| WgError::Config(format!("no address resolved for {host}:{port}")))
}

pub fn set_nonblocking(fd: RawFd) -> Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL, 0) };
    if flags < 0 {
        return Err(io::Error::last_os_error().into());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error().into());
    }
    Ok(())
}

/// Set `FD_CLOEXEC` portably. Linux can pass `SOCK_CLOEXEC`/`O_CLOEXEC` at creation, but
/// Apple targets have neither `SOCK_CLOEXEC` nor `pipe2`, so every fd is closed-on-exec here.
pub fn set_cloexec(fd: RawFd) {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD, 0);
        if flags >= 0 {
            let _ = libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
        }
    }
}

/// Non-blocking, close-on-exec wakeup pipe (`pipe2` is Linux-only).
pub fn create_wake_pipe() -> Result<[RawFd; 2]> {
    let mut fds = [0i32; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error().into());
    }
    for fd in fds {
        set_cloexec(fd);
        if let Err(err) = set_nonblocking(fd) {
            close_fd(fds[0]);
            close_fd(fds[1]);
            return Err(err);
        }
    }
    Ok(fds)
}

pub fn create_socket(addr: SocketAddr, protocol: Protocol) -> Result<RawFd> {
    let domain = if addr.is_ipv4() {
        libc::AF_INET
    } else {
        libc::AF_INET6
    };
    let kind = match protocol {
        Protocol::Udp => libc::SOCK_DGRAM,
        Protocol::Tcp => libc::SOCK_STREAM,
    };
    // No `SOCK_CLOEXEC` on Apple; set it after creation via fcntl.
    let fd = unsafe { libc::socket(domain, kind, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error().into());
    }
    set_cloexec(fd);
    Ok(fd)
}

pub fn connect_start(fd: RawFd, addr: SocketAddr) -> Result<()> {
    let (storage, len) = sockaddr_storage(&addr);
    let rc = unsafe {
        libc::connect(
            fd,
            &storage as *const libc::sockaddr_storage as *const libc::sockaddr,
            len,
        )
    };
    if rc == 0 {
        return Ok(());
    }
    let err = io::Error::last_os_error();
    match err.raw_os_error() {
        Some(libc::EINPROGRESS) => Ok(()),
        _ => Err(err.into()),
    }
}

pub fn wait_connect(fd: RawFd, wake: RawFd, stop: &AtomicBool, timeout: Duration) -> Result<()> {
    let deadline = Instant::now() + timeout;
    loop {
        if stop.load(Ordering::Acquire) {
            return Err(WgError::Config("session stopped before connect".into()));
        }
        let mut pfds = [
            libc::pollfd {
                fd,
                events: libc::POLLOUT,
                revents: 0,
            },
            libc::pollfd {
                fd: wake,
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        let remaining = deadline.saturating_duration_since(Instant::now());
        let wait_ms = remaining.as_millis().min(200) as i32;
        let rc = unsafe { libc::poll(pfds.as_mut_ptr(), pfds.len() as _, wait_ms) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return Err(err.into());
        }
        if pfds[1].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
            return Err(WgError::Config("session stopped during connect".into()));
        }
        if pfds[0].revents & (libc::POLLOUT | libc::POLLHUP | libc::POLLERR) != 0 {
            let mut so_err: libc::c_int = 0;
            let mut len = std::mem::size_of::<libc::c_int>() as libc::socklen_t;
            let rc = unsafe {
                libc::getsockopt(
                    fd,
                    libc::SOL_SOCKET,
                    libc::SO_ERROR,
                    &mut so_err as *mut _ as *mut libc::c_void,
                    &mut len,
                )
            };
            if rc == 0 && so_err == 0 {
                return Ok(());
            }
            let code = if so_err != 0 { so_err } else { libc::EIO };
            return Err(io::Error::from_raw_os_error(code).into());
        }
        if Instant::now() >= deadline {
            return Err(WgError::Config("connect timed out".into()));
        }
    }
}

pub fn write_all_fd(fd: RawFd, mut buf: &[u8], wake: RawFd, stop: &AtomicBool) -> Result<()> {
    while !buf.is_empty() {
        if stop.load(Ordering::Acquire) {
            return Err(WgError::Config("session stopping".into()));
        }
        let n = unsafe { libc::write(fd, buf.as_ptr() as *const libc::c_void, buf.len()) };
        if n >= 0 {
            buf = &buf[n as usize..];
            continue;
        }
        let err = io::Error::last_os_error();
        if err.kind() == io::ErrorKind::Interrupted {
            continue;
        }
        if err.kind() == io::ErrorKind::WouldBlock {
            wait_writable(fd, wake, stop)?;
            continue;
        }
        return Err(err.into());
    }
    Ok(())
}

fn wait_writable(fd: RawFd, wake: RawFd, stop: &AtomicBool) -> Result<()> {
    let mut pfds = [
        libc::pollfd {
            fd,
            events: libc::POLLOUT,
            revents: 0,
        },
        libc::pollfd {
            fd: wake,
            events: libc::POLLIN,
            revents: 0,
        },
    ];
    loop {
        let rc = unsafe { libc::poll(pfds.as_mut_ptr(), pfds.len() as _, 200) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            return Err(err.into());
        }
        if pfds[1].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0
            || stop.load(Ordering::Acquire)
        {
            return Err(WgError::Config("session stopping".into()));
        }
        if pfds[0].revents & (libc::POLLOUT | libc::POLLHUP | libc::POLLERR) != 0 {
            return Ok(());
        }
    }
}

fn sockaddr_storage(addr: &SocketAddr) -> (libc::sockaddr_storage, libc::socklen_t) {
    let mut storage: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
    match addr {
        SocketAddr::V4(v4) => {
            let sa = unsafe {
                &mut *(&mut storage as *mut libc::sockaddr_storage as *mut libc::sockaddr_in)
            };
            sa.sin_family = libc::AF_INET as libc::sa_family_t;
            sa.sin_port = v4.port().to_be();
            sa.sin_addr.s_addr = u32::from_ne_bytes(v4.ip().octets());
            (
                storage,
                std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
            )
        }
        SocketAddr::V6(v6) => {
            let sa = unsafe {
                &mut *(&mut storage as *mut libc::sockaddr_storage as *mut libc::sockaddr_in6)
            };
            sa.sin6_family = libc::AF_INET6 as libc::sa_family_t;
            sa.sin6_port = v6.port().to_be();
            sa.sin6_flowinfo = v6.flowinfo();
            sa.sin6_addr.s6_addr = v6.ip().octets();
            sa.sin6_scope_id = v6.scope_id();
            (
                storage,
                std::mem::size_of::<libc::sockaddr_in6>() as libc::socklen_t,
            )
        }
    }
}

pub fn close_fd(fd: RawFd) {
    if fd >= 0 {
        unsafe {
            libc::close(fd);
        }
    }
}

pub fn is_retryable(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
    )
}

pub fn errno_tag(err: &io::Error) -> String {
    match err.raw_os_error() {
        Some(code) => errno_name(code)
            .map(str::to_string)
            .unwrap_or_else(|| format!("E{code}")),
        None => "io_error".to_string(),
    }
}

fn errno_name(code: i32) -> Option<&'static str> {
    Some(match code {
        libc::ECONNRESET => "ECONNRESET",
        libc::ECONNABORTED => "ECONNABORTED",
        libc::ECONNREFUSED => "ECONNREFUSED",
        libc::EPIPE => "EPIPE",
        libc::ETIMEDOUT => "ETIMEDOUT",
        libc::EHOSTUNREACH => "EHOSTUNREACH",
        libc::EHOSTDOWN => "EHOSTDOWN",
        libc::ENETUNREACH => "ENETUNREACH",
        libc::ENETDOWN => "ENETDOWN",
        libc::ENOTCONN => "ENOTCONN",
        libc::ESHUTDOWN => "ESHUTDOWN",
        libc::EPROTO => "EPROTO",
        libc::EIO => "EIO",
        libc::EBADF => "EBADF",
        _ => return None,
    })
}
