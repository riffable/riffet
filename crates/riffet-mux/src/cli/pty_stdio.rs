//! One login PTY owned by the calling socket. No VT, persistent listener or recording.
use super::{cli_term_handler, flush_nonblock, CliSignalPipe, CLI_TERM_PIPE_WR};
use crate::pty::{set_cloexec, set_nonblock, PtySpawnSpec, UnixPty};
use crate::server::MAX_PTY_DRAIN_BYTES;
use std::io;
use std::os::fd::RawFd;

const CONTROL: RawFd = 3;

pub(super) fn run(args: &[String]) -> io::Result<i32> {
    if args.len() < 3 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let command = &args[0];
    let cols = &args[1];
    let rows = &args[2];
    let spawn_args: Vec<String> = if args.len() == 3 {
        vec!["-l".into()]
    } else if args[3] == "--" {
        args[4..].to_vec()
    } else {
        return Err(io::ErrorKind::InvalidInput.into());
    };
    set_cloexec(CONTROL)?;
    for fd in [libc::STDIN_FILENO, libc::STDOUT_FILENO, CONTROL] {
        set_nonblock(fd)?;
    }
    let signals = CliSignalPipe::install(
        &CLI_TERM_PIPE_WR,
        cli_term_handler,
        &[libc::SIGCHLD, libc::SIGTERM, libc::SIGINT, libc::SIGHUP],
    )?;
    let mut pty = UnixPty::spawn(PtySpawnSpec {
        command,
        args: &spawn_args,
        cwd: None,
        env: &std::env::vars().collect(),
        secret_env: &Default::default(),
        cols: cols.parse().map_err(|_| io::ErrorKind::InvalidInput)?,
        rows: rows.parse().map_err(|_| io::ErrorKind::InvalidInput)?,
        cell_width_px: 0,
        cell_height_px: 0,
        cgroup_join_fd: None,
    })?;
    let mut exit = None;
    let result = relay(&pty, &signals, &mut exit);
    // A closed control channel also covers an abrupt death of the Node server.
    // Once waitpid has reaped the leader this PID no longer belongs to us.
    if exit.is_none() {
        pty.escalate_sigkill();
        pty.close_master();
        while unsafe { libc::waitpid(pty.pid, std::ptr::null_mut(), 0) } == -1
            && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted
        {}
    }
    result
}

fn watch(fd: RawFd, events: i16) -> libc::pollfd {
    libc::pollfd {
        fd: if events == 0 { -1 } else { fd },
        events,
        revents: 0,
    }
}

fn read(fd: RawFd, buf: &mut [u8]) -> io::Result<Option<usize>> {
    let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
    if n >= 0 {
        return Ok(Some(n as usize));
    }
    let error = io::Error::last_os_error();
    match error.kind() {
        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted => Ok(None),
        _ => Err(error),
    }
}

fn relay(pty: &UnixPty, signals: &CliSignalPipe, exit: &mut Option<i32>) -> io::Result<i32> {
    let mut buf = [0; 16384];
    let mut size = [0; 4];
    let mut used = 0;
    let (mut input, mut output) = (Vec::new(), Vec::new());
    let (mut sent, mut written) = (0, 0);
    let (mut stdin_open, mut master_open) = (true, true);
    let mut drained = 0;
    loop {
        if exit.is_none() {
            if let Some((code, signal)) = pty.try_wait() {
                *exit = Some(code.unwrap_or_else(|| 128 + signal.unwrap_or(0)));
                input.clear();
                stdin_open = false;
            }
        }
        // One pending chunk in either direction. Even when the reader stalls,
        // resize, revocation and SIGCHLD stay reachable.
        let mut master_events = 0;
        if master_open && output.is_empty() {
            master_events |= libc::POLLIN;
        }
        if master_open && !input.is_empty() {
            master_events |= libc::POLLOUT;
        }
        let mut fds = [
            watch(signals.rd(), libc::POLLIN),
            watch(CONTROL, libc::POLLIN),
            watch(pty.master_fd, master_events),
            watch(
                0,
                if stdin_open && input.is_empty() {
                    libc::POLLIN
                } else {
                    0
                },
            ),
            watch(1, if !output.is_empty() { libc::POLLOUT } else { 0 }),
        ];
        // Background jobs may hold the tty after the login shell exits.
        let draining = exit.is_some() && output.is_empty();
        let timeout = if draining { 0 } else { -1 };
        let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as _, timeout) };
        if rc < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        if draining && (fds[2].revents == 0 || drained >= MAX_PTY_DRAIN_BYTES) {
            return Ok(exit.unwrap());
        }
        if fds[0].revents != 0 && signals.drain() {
            return Ok(128 + libc::SIGTERM);
        }
        if fds[1].revents != 0 {
            match read(CONTROL, &mut size[used..])? {
                Some(0) => return Ok(128 + libc::SIGHUP),
                Some(n) => {
                    used += n;
                    if used == size.len() {
                        let [a, b, c, d] = size;
                        if master_open && exit.is_none() {
                            pty.resize(
                                u16::from_le_bytes([a, b]),
                                u16::from_le_bytes([c, d]),
                                0,
                                0,
                            )?;
                        }
                        used = 0;
                    }
                }
                None => {}
            }
        }
        if fds[4].revents != 0 {
            flush_nonblock(1, &mut output, &mut written)?;
        }
        if fds[3].revents != 0 {
            match read(0, &mut buf)? {
                Some(0) => stdin_open = false,
                Some(n) => input.extend_from_slice(&buf[..n]),
                None => {}
            }
        }
        if fds[2].revents != 0 && output.is_empty() {
            match read(pty.master_fd, &mut buf) {
                Ok(Some(0)) => master_open = false,
                Err(error) if error.raw_os_error() == Some(libc::EIO) => master_open = false,
                Err(error) => return Err(error),
                Ok(Some(n)) => {
                    output.extend_from_slice(&buf[..n]);
                    if draining {
                        drained += n;
                    }
                }
                Ok(None) => {}
            }
        }
        if master_open && fds[2].revents & libc::POLLOUT != 0 {
            flush_nonblock(pty.master_fd, &mut input, &mut sent)?;
        }
    }
}
