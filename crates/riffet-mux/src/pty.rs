//! Cross-platform PTY backend abstraction (`PtyBackend`) and Unix implementation (`UnixPty`).
//!
//! Platform extension boundary:
//! - Unix (macOS / Linux): [`UnixPty`] uses `openpty(3)` + `fork(2)` + `execve(2)` and exposes
//!   the non-blocking master `RawFd` for the server's `poll(2)` event loop.
//! - Future Windows support: implement [`PtyBackend`] for a `ConPty` backend backed by
//!   `CreatePseudoConsole` / `ResizePseudoConsole` and anonymous pipes, then switch the
//!   `PtyChild` type alias under `#[cfg(windows)]` without touching upper-layer session logic.

use crate::proc_info;
use std::collections::BTreeMap;
use std::ffi::CString;
use std::io;
use std::os::fd::RawFd;
use std::path::Path;
use std::ptr;

pub struct PtySpawnSpec<'a> {
    pub command: &'a str,
    pub args: &'a [String],
    pub cwd: Option<&'a str>,
    pub env: &'a BTreeMap<String, String>,
    pub secret_env: &'a BTreeMap<String, String>,
    pub cols: u16,
    pub rows: u16,
    pub cell_width_px: u32,
    pub cell_height_px: u32,
    pub cgroup_join_fd: Option<RawFd>,
}

/// Platform-agnostic interface for a spawned pseudo-terminal child process.
pub trait PtyBackend {
    fn master_fd(&self) -> RawFd;
    fn pid(&self) -> libc::pid_t;
    fn pgid(&self) -> libc::pid_t;
    fn is_closed(&self) -> bool;
    fn resize(
        &self,
        cols: u16,
        rows: u16,
        cell_width_px: u32,
        cell_height_px: u32,
    ) -> io::Result<()>;
    fn try_wait(&self) -> Option<(Option<i32>, Option<i32>)>;
    fn signal_group(&self, signal: libc::c_int);
    fn escalate_sigkill(&self);
    fn foreground_command(&self) -> Option<String>;
    fn foreground_cwd(&self) -> Option<String>;
    fn is_password_input(&self) -> bool;
    fn close_master(&mut self);
}

pub struct UnixPty {
    pub master_fd: RawFd,
    pub pid: libc::pid_t,
    pub pgid: libc::pid_t,
    pub closed: bool,
}

pub type PtyChild = UnixPty;

pub(crate) fn set_cloexec(fd: RawFd) -> io::Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub(crate) fn set_nonblock(fd: RawFd) -> io::Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Resolve `command` using ONLY the PATH inside the provided environment (never host env).
fn resolve_executable(command: &str, env_map: &BTreeMap<String, String>) -> io::Result<CString> {
    if command.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "command must not be empty",
        ));
    }
    if command.contains('/') {
        return CString::new(command).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidInput, "command contains interior NUL")
        });
    }

    let path_str = env_map
        .get("PATH")
        .map(|s| s.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("/usr/bin:/bin");

    for dir in path_str.split(':') {
        let dir = if dir.is_empty() { "." } else { dir };
        let candidate = Path::new(dir).join(command);
        if let Some(s) = candidate.to_str() {
            if let Ok(cstr) = CString::new(s) {
                let mut st: libc::stat = unsafe { std::mem::zeroed() };
                if unsafe { libc::stat(cstr.as_ptr(), &mut st) } == 0
                    && (st.st_mode & libc::S_IFMT) == libc::S_IFREG
                    && unsafe { libc::access(cstr.as_ptr(), libc::X_OK) } == 0
                {
                    return Ok(cstr);
                }
            }
        }
    }

    Err(io::Error::new(
        io::ErrorKind::NotFound,
        format!("command not found in isolated PATH: {}", command),
    ))
}

pub fn zeroize_bytes(bytes: &mut [u8]) {
    for b in bytes.iter_mut() {
        unsafe {
            ptr::write_volatile(b, 0);
        }
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
}

pub fn zeroize_string_map(map: BTreeMap<String, String>) {
    for (k, v) in map {
        let mut kb = k.into_bytes();
        zeroize_bytes(&mut kb);
        let mut vb = v.into_bytes();
        zeroize_bytes(&mut vb);
    }
}

struct ZeroizeVecs(Vec<Vec<u8>>);

impl Drop for ZeroizeVecs {
    fn drop(&mut self) {
        for buf in &mut self.0 {
            zeroize_bytes(buf);
        }
    }
}

struct ZeroizeStringMap(Option<BTreeMap<String, String>>);

impl Drop for ZeroizeStringMap {
    fn drop(&mut self) {
        if let Some(map) = self.0.take() {
            zeroize_string_map(map);
        }
    }
}

impl UnixPty {
    pub fn spawn(spec: PtySpawnSpec<'_>) -> io::Result<Self> {
        // Merge strictly env + secret_env (secret_env overrides env; NEVER inherit host env!)
        let mut merged_map = spec.env.clone();
        for (k, v) in spec.secret_env {
            merged_map.insert(k.clone(), v.clone());
        }
        let merged_env = ZeroizeStringMap(Some(merged_map));
        let merged_ref = merged_env.0.as_ref().unwrap();

        let program_c = resolve_executable(spec.command, merged_ref)?;

        // Prepare argv: [command, args..., NULL]
        let mut argv_storage = Vec::with_capacity(spec.args.len() + 1);
        argv_storage.push(CString::new(spec.command).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidInput, "command contains NUL")
        })?);
        for arg in spec.args {
            argv_storage.push(CString::new(arg.as_str()).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidInput, "arg contains NUL")
            })?);
        }
        let mut argv_ptrs: Vec<*const libc::c_char> =
            argv_storage.iter().map(|s| s.as_ptr()).collect();
        argv_ptrs.push(ptr::null());

        // Prepare envp strictly from merged_env (zero host env inherited)
        let mut env_storage = ZeroizeVecs(Vec::with_capacity(merged_ref.len()));
        for (k, v) in merged_ref {
            if k.as_bytes().contains(&0) || v.as_bytes().contains(&0) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "env entry contains NUL",
                ));
            }
            let mut entry = Vec::with_capacity(k.len() + 1 + v.len() + 1);
            entry.extend_from_slice(k.as_bytes());
            entry.push(b'=');
            entry.extend_from_slice(v.as_bytes());
            entry.push(0);
            env_storage.0.push(entry);
        }
        let mut envp_ptrs: Vec<*const libc::c_char> = env_storage
            .0
            .iter()
            .map(|s| s.as_ptr() as *const libc::c_char)
            .collect();
        envp_ptrs.push(ptr::null());

        let cwd_c = match spec.cwd {
            Some(dir) if !dir.is_empty() => Some(CString::new(dir).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidInput, "cwd contains NUL")
            })?),
            _ => None,
        };

        let mut master_fd: RawFd = -1;
        let mut slave_fd: RawFd = -1;
        let cols = spec.cols.max(1);
        let rows = spec.rows.max(1);
        let mut ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: (cols as u32)
                .saturating_mul(spec.cell_width_px)
                .min(u16::MAX as u32) as u16,
            ws_ypixel: (rows as u32)
                .saturating_mul(spec.cell_height_px)
                .min(u16::MAX as u32) as u16,
        };
        if unsafe {
            libc::openpty(
                &mut master_fd,
                &mut slave_fd,
                ptr::null_mut(),
                ptr::null_mut(),
                &mut ws,
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        if let Err(e) = set_cloexec(master_fd)
            .and_then(|_| set_cloexec(slave_fd))
            .and_then(|_| set_nonblock(master_fd))
        {
            unsafe {
                libc::close(master_fd);
                libc::close(slave_fd);
            }
            return Err(e);
        }

        // Exec error notification pipe
        let mut err_pipe = [-1 as RawFd; 2];
        if unsafe { libc::pipe(err_pipe.as_mut_ptr()) } != 0 {
            let e = io::Error::last_os_error();
            unsafe {
                libc::close(master_fd);
                libc::close(slave_fd);
            }
            return Err(e);
        }
        let _ = set_cloexec(err_pipe[0]);
        let _ = set_cloexec(err_pipe[1]);

        let pid = unsafe { libc::fork() };
        if pid < 0 {
            let e = io::Error::last_os_error();
            unsafe {
                libc::close(master_fd);
                libc::close(slave_fd);
                libc::close(err_pipe[0]);
                libc::close(err_pipe[1]);
            }
            return Err(e);
        }

        if pid == 0 {
            // Child process: async-signal-safe syscalls only!
            unsafe {
                libc::close(master_fd);
                libc::close(err_pipe[0]);

                // Reset signals to defaults & unblock all signals
                let mut empty_set: libc::sigset_t = std::mem::zeroed();
                libc::sigemptyset(&mut empty_set);
                libc::sigprocmask(libc::SIG_SETMASK, &empty_set, ptr::null_mut());
                for &sig in &[
                    libc::SIGPIPE,
                    libc::SIGINT,
                    libc::SIGQUIT,
                    libc::SIGTERM,
                    libc::SIGCHLD,
                    libc::SIGHUP,
                    libc::SIGTSTP,
                    libc::SIGTTIN,
                    libc::SIGTTOU,
                ] {
                    libc::signal(sig, libc::SIG_DFL);
                }

                if libc::setsid() < 0 {
                    write_err_and_exit(err_pipe[1]);
                }

                if libc::ioctl(slave_fd, libc::TIOCSCTTY as _, 0) < 0 {
                    write_err_and_exit(err_pipe[1]);
                }

                if libc::dup2(slave_fd, 0) < 0
                    || libc::dup2(slave_fd, 1) < 0
                    || libc::dup2(slave_fd, 2) < 0
                {
                    write_err_and_exit(err_pipe[1]);
                }
                if slave_fd > 2 {
                    libc::close(slave_fd);
                }

                if let Some(ref c) = cwd_c {
                    if libc::chdir(c.as_ptr()) != 0 {
                        write_err_and_exit(err_pipe[1]);
                    }
                }

                if let Some(join_fd) = spec.cgroup_join_fd {
                    let zero: [u8; 1] = [b'0'];
                    let written = libc::write(join_fd, zero.as_ptr().cast(), 1);
                    if written != 1 {
                        if written < 0 {
                            write_err_and_exit(err_pipe[1]);
                        }
                        let err: i32 = libc::EIO;
                        let bytes = err.to_ne_bytes();
                        let _ = libc::write(
                            err_pipe[1],
                            bytes.as_ptr() as *const libc::c_void,
                            bytes.len(),
                        );
                        libc::_exit(126);
                    }
                    libc::close(join_fd);
                }

                libc::execve(program_c.as_ptr(), argv_ptrs.as_ptr(), envp_ptrs.as_ptr());
                write_err_and_exit(err_pipe[1]);
            }
        }

        // Parent process
        unsafe {
            libc::close(slave_fd);
            libc::close(err_pipe[1]);
        }

        // Wait for either EOF (execve succeeded) or errno i32 (execve/chdir failed)
        let mut err_buf = [0u8; 4];
        let mut read_total = 0usize;
        while read_total < 4 {
            let n = unsafe {
                libc::read(
                    err_pipe[0],
                    err_buf[read_total..].as_mut_ptr() as *mut libc::c_void,
                    4 - read_total,
                )
            };
            if n == 0 {
                break;
            }
            if n < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            read_total += n as usize;
        }
        unsafe {
            libc::close(err_pipe[0]);
        }

        // Explicitly zero secret env storage via volatile writes before dropping
        drop(envp_ptrs);
        drop(env_storage);
        drop(merged_env);

        if read_total == 4 {
            let child_errno = i32::from_ne_bytes(err_buf);
            let mut status: libc::c_int = 0;
            unsafe {
                libc::waitpid(pid, &mut status, 0);
                libc::close(master_fd);
            }
            return Err(io::Error::from_raw_os_error(child_errno));
        }

        Ok(Self {
            master_fd,
            pid,
            pgid: pid,
            closed: false,
        })
    }

    pub fn resize(
        &self,
        cols: u16,
        rows: u16,
        cell_width_px: u32,
        cell_height_px: u32,
    ) -> io::Result<()> {
        if self.closed {
            return Ok(());
        }
        let cols = cols.max(1);
        let rows = rows.max(1);
        let ws = libc::winsize {
            ws_row: rows,
            ws_col: cols,
            ws_xpixel: (cols as u32)
                .saturating_mul(cell_width_px)
                .min(u16::MAX as u32) as u16,
            ws_ypixel: (rows as u32)
                .saturating_mul(cell_height_px)
                .min(u16::MAX as u32) as u16,
        };
        if unsafe { libc::ioctl(self.master_fd, libc::TIOCSWINSZ, &ws) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn try_wait(&self) -> Option<(Option<i32>, Option<i32>)> {
        let mut status: libc::c_int = 0;
        loop {
            let rc = unsafe { libc::waitpid(self.pid, &mut status, libc::WNOHANG) };
            if rc == self.pid {
                return (libc::WIFEXITED(status) || libc::WIFSIGNALED(status))
                    .then(|| decode_wait_status(status));
            }
            if rc >= 0 || io::Error::last_os_error().kind() != io::ErrorKind::Interrupted {
                return None;
            }
        }
    }

    /// Send `sig` to the entire child process group and direct child pid (non-blocking).
    pub fn signal_group(&self, sig: libc::c_int) {
        unsafe {
            let _ = libc::killpg(self.pgid, sig);
            let _ = libc::kill(self.pid, sig);
        }
    }

    /// Escalate to `SIGKILL` on the process group and flush PTY queues (non-blocking).
    pub fn escalate_sigkill(&self) {
        unsafe {
            let _ = libc::killpg(self.pgid, libc::SIGKILL);
            let _ = libc::kill(self.pid, libc::SIGKILL);
            if !self.closed && self.master_fd >= 0 {
                let _ = libc::tcflush(self.master_fd, libc::TCIOFLUSH);
            }
        }
    }

    pub fn foreground_pid(&self) -> Option<libc::pid_t> {
        if self.closed {
            return None;
        }
        let fg = unsafe { libc::tcgetpgrp(self.master_fd) };
        if fg > 0 {
            Some(fg)
        } else {
            Some(self.pid)
        }
    }

    pub fn foreground_command(&self) -> Option<String> {
        let fg = self.foreground_pid()?;
        proc_info::process_name(fg).or_else(|| proc_info::process_name(self.pid))
    }

    pub fn foreground_cwd(&self) -> Option<String> {
        let fg = self.foreground_pid()?;
        proc_info::process_cwd(fg).or_else(|| proc_info::process_cwd(self.pid))
    }

    pub fn is_password_input(&self) -> bool {
        if self.closed || self.master_fd < 0 {
            return false;
        }
        let mut termios: libc::termios = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::tcgetattr(self.master_fd, &mut termios) };
        rc == 0
            && (termios.c_lflag & libc::ICANON) != 0
            && (termios.c_lflag & libc::ECHO) == 0
    }

    pub fn close_master(&mut self) {
        if !self.closed && self.master_fd >= 0 {
            unsafe {
                libc::close(self.master_fd);
            }
            self.master_fd = -1;
            self.closed = true;
        }
    }
}

impl PtyBackend for UnixPty {
    fn master_fd(&self) -> RawFd {
        self.master_fd
    }

    fn pid(&self) -> libc::pid_t {
        self.pid
    }

    fn pgid(&self) -> libc::pid_t {
        self.pgid
    }

    fn is_closed(&self) -> bool {
        self.closed
    }

    fn resize(
        &self,
        cols: u16,
        rows: u16,
        cell_width_px: u32,
        cell_height_px: u32,
    ) -> io::Result<()> {
        UnixPty::resize(self, cols, rows, cell_width_px, cell_height_px)
    }

    fn try_wait(&self) -> Option<(Option<i32>, Option<i32>)> {
        UnixPty::try_wait(self)
    }

    fn signal_group(&self, signal: libc::c_int) {
        UnixPty::signal_group(self, signal)
    }

    fn escalate_sigkill(&self) {
        UnixPty::escalate_sigkill(self)
    }

    fn foreground_command(&self) -> Option<String> {
        UnixPty::foreground_command(self)
    }

    fn foreground_cwd(&self) -> Option<String> {
        UnixPty::foreground_cwd(self)
    }

    fn is_password_input(&self) -> bool {
        UnixPty::is_password_input(self)
    }

    fn close_master(&mut self) {
        UnixPty::close_master(self)
    }
}

impl Drop for UnixPty {
    fn drop(&mut self) {
        self.close_master();
    }
}

pub fn decode_wait_status(status: libc::c_int) -> (Option<i32>, Option<i32>) {
    if libc::WIFEXITED(status) {
        (Some(libc::WEXITSTATUS(status)), None)
    } else if libc::WIFSIGNALED(status) {
        (None, Some(libc::WTERMSIG(status)))
    } else {
        (None, None)
    }
}

unsafe fn write_err_and_exit(err_fd: RawFd) -> ! {
    #[cfg(target_os = "macos")]
    let errno_val = *libc::__error();
    #[cfg(target_os = "linux")]
    let errno_val = *libc::__errno_location();
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let errno_val: i32 = libc::EIO;

    let bytes = errno_val.to_ne_bytes();
    let _ = libc::write(err_fd, bytes.as_ptr() as *const libc::c_void, bytes.len());
    libc::_exit(127);
}
