use crate::protocol::{
    Frame, FrameDecoder, MuxClient, FRAME_HEADER_LEN, KIND_EVT_JSON, KIND_EVT_OUTPUT,
    KIND_INPUT_BYTES, KIND_RES_JSON, MAX_FRAME_PAYLOAD,
};
use crate::server::{run_serve, write_file_atomic_0600, ServeConfig};
use crate::surface;
use crate::vt::{
    AppearanceConfig, VtEngine, DEFAULT_SCROLLBACK_MAX_BYTES, DEFAULT_SCROLLBACK_MAX_LINES,
};
use crate::{MUX_BUILD_HASH, MUX_VERSION, PROTOCOL_VERSION, VT_VERSION};
use serde_json::{json, Value};
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

mod log_grep;
mod pty_stdio;

static CLI_SIGWINCH_PIPE_WR: AtomicI32 = AtomicI32::new(-1);
static CLI_TERM_PIPE_WR: AtomicI32 = AtomicI32::new(-1);

extern "C" fn cli_sigwinch_handler(sig: libc::c_int) {
    let fd = CLI_SIGWINCH_PIPE_WR.load(Ordering::Relaxed);
    if fd >= 0 {
        let byte = (sig as u8).to_ne_bytes();
        unsafe {
            let _ = libc::write(fd, byte.as_ptr() as *const libc::c_void, 1);
        }
    }
}

extern "C" fn cli_term_handler(sig: libc::c_int) {
    let fd = CLI_TERM_PIPE_WR.load(Ordering::Relaxed);
    if fd >= 0 {
        let byte = (sig as u8).to_ne_bytes();
        unsafe {
            let _ = libc::write(fd, byte.as_ptr() as *const libc::c_void, 1);
        }
    }
}

struct CliSignalPipe {
    rd: RawFd,
    wr: RawFd,
    slot: &'static AtomicI32,
    signals: Vec<libc::c_int>,
}

impl CliSignalPipe {
    fn install(
        slot: &'static AtomicI32,
        handler: extern "C" fn(libc::c_int),
        signals: &[libc::c_int],
    ) -> io::Result<Self> {
        let mut fds = [-1 as RawFd; 2];
        if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
            return Err(io::Error::last_os_error());
        }
        for &fd in &fds {
            unsafe {
                let fd_flags = libc::fcntl(fd, libc::F_GETFD);
                if fd_flags >= 0 {
                    let _ = libc::fcntl(fd, libc::F_SETFD, fd_flags | libc::FD_CLOEXEC);
                }
                let fl_flags = libc::fcntl(fd, libc::F_GETFL);
                if fl_flags >= 0 {
                    let _ = libc::fcntl(fd, libc::F_SETFL, fl_flags | libc::O_NONBLOCK);
                }
            }
        }
        slot.store(fds[1], Ordering::SeqCst);
        unsafe {
            for &sig in signals {
                let mut sa: libc::sigaction = std::mem::zeroed();
                sa.sa_sigaction = handler as *const () as usize;
                libc::sigemptyset(&mut sa.sa_mask);
                sa.sa_flags = libc::SA_RESTART;
                libc::sigaction(sig, &sa, std::ptr::null_mut());
            }
        }
        Ok(Self {
            rd: fds[0],
            wr: fds[1],
            slot,
            signals: signals.to_vec(),
        })
    }

    fn rd(&self) -> RawFd {
        self.rd
    }

    fn drain(&self) -> bool {
        let mut terminate = false;
        let mut buf = [0u8; 64];
        loop {
            let n =
                unsafe { libc::read(self.rd, buf.as_mut_ptr() as *mut libc::c_void, buf.len()) };
            if n <= 0 {
                return terminate;
            }
            terminate |= buf[..n as usize].iter().any(|&s| {
                matches!(s as i32, libc::SIGTERM | libc::SIGINT | libc::SIGHUP)
            });
        }
    }
}

impl Drop for CliSignalPipe {
    fn drop(&mut self) {
        self.slot.store(-1, Ordering::SeqCst);
        unsafe {
            for &sig in &self.signals {
                libc::signal(sig, libc::SIG_DFL);
            }
            libc::close(self.rd);
            libc::close(self.wr);
        }
    }
}

fn query_tty_size(fd: libc::c_int) -> Option<(u16, u16)> {
    let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
    if unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, &mut ws) } == 0
        && ws.ws_col > 0
        && ws.ws_row > 0
    {
        Some((ws.ws_col, ws.ws_row))
    } else {
        None
    }
}

fn flush_nonblock(fd: libc::c_int, buf: &mut Vec<u8>, offset: &mut usize) -> io::Result<()> {
    while *offset < buf.len() {
        let rem = &buf[*offset..];
        let n = unsafe { libc::write(fd, rem.as_ptr() as *const libc::c_void, rem.len()) };
        if n > 0 {
            *offset += n as usize;
            if *offset >= buf.len() {
                buf.clear();
                *offset = 0;
            }
        } else if n == 0 {
            return Err(io::Error::new(io::ErrorKind::WriteZero, "socket closed"));
        } else {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            if err.kind() == io::ErrorKind::WouldBlock {
                return Ok(());
            }
            return Err(err);
        }
    }
    Ok(())
}

pub fn run_cli<I: IntoIterator<Item = String>>(args: I) -> i32 {
    let args: Vec<String> = args.into_iter().collect();
    if args.len() < 2 {
        print_usage();
        return 2;
    }

    match args[1].as_str() {
        "version" | "--version" | "-V" => {
            if args.get(2).map(|s| s.as_str()) == Some("--json") {
                println!(
                    "{}",
                    json!({
                        "version": MUX_VERSION,
                        "vtVersion": VT_VERSION,
                        "protocolVersion": PROTOCOL_VERSION,
                        "buildHash": MUX_BUILD_HASH,
                    })
                );
            } else {
                println!(
                    "riffet-mux {} (libghostty-vt {}, build {})",
                    MUX_VERSION, VT_VERSION, MUX_BUILD_HASH
                );
            }
            0
        }
        "log-grep" => match log_grep::run(&args[2..]) {
            Ok(()) => 0,
            Err(error) => {
                eprintln!("riffet-mux log-grep: {error}");
                1
            }
        },
        "pty-stdio" => match pty_stdio::run(&args[2..]) {
            Ok(code) => code,
            Err(error) => {
                eprintln!("riffet-mux pty-stdio: {error}");
                1
            }
        },
        "serve" => cmd_serve(&args[2..]),
        "list" => cmd_list(&args[2..]),
        "capture" => cmd_capture(&args[2..]),
        "attach" => cmd_attach(&args[2..]),
        "inspect" => cmd_inspect(&args[2..]),
        "search" => cmd_search(&args[2..]),
        "snapshot" => cmd_snapshot(&args[2..]),
        "record" => cmd_record(&args[2..]),
        "replay" => cmd_replay(&args[2..]),
        "hook" => crate::hook::cmd_hook(&args[2..]),
        "statusline" => crate::hook::cmd_statusline(&args[2..]),
        "-h" | "--help" | "help" => {
            print_usage();
            0
        }
        other => {
            eprintln!("unknown subcommand: {}", other);
            print_usage();
            2
        }
    }
}

fn print_usage() {
    eprintln!(
        "Usage:\n\
         \x20 riffet-mux version\n\
         \x20 riffet-mux log-grep <stream.bin>  (JSON query on stdin)\n\
         \x20 riffet-mux serve --socket <sockPath> --state-dir <stateDir> --terminal-id <id> [--dead-retention-ms 300000] [--uncreated-ttl-ms 30000] [--cgroup-root <dir>] [--no-detach]\n\
         \x20 riffet-mux pty-stdio <shell> <cols> <rows>  (fd 3: cols, rows as u16le)\n\
         \x20 riffet-mux list --socket-dir <dir>\n\
         \x20 riffet-mux capture --socket <sockPath> [--scrollback N] [--styled]\n\
         \x20 riffet-mux attach --socket <sockPath> [--write] [--follow-size] [--stream-mode raw|sync_paced] [--scrollback N]\n\
         \x20 riffet-mux inspect --socket <sockPath> [--json]\n\
         \x20 riffet-mux search --socket <sockPath> <needle> [--max N] [--json]\n\
         \x20 riffet-mux snapshot --socket <sockPath> --out <file>\n\
         \x20 riffet-mux record --socket <sockPath> --out <file> [--max-bytes N] [--no-seed]\n\
         \x20 riffet-mux replay --trace <path> [--cols N] [--rows M] [--at-actions]\n\
         \x20 riffet-mux hook [--descriptor <path>] [--config <path>] [--owner <id>] [<timeoutMs>]\n\
         \x20 riffet-mux statusline [--descriptor <path>] [--forward <cmd>]"
    );
}

fn cmd_serve(args: &[String]) -> i32 {
    let mut socket_path: Option<PathBuf> = None;
    let mut state_dir: Option<PathBuf> = None;
    let mut terminal_id: Option<String> = None;
    let mut dead_retention_ms: u64 = 300_000;
    let mut uncreated_ttl_ms: u64 = 30_000;
    let mut detach_stdio = true;
    let mut cgroup_root: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket" if i + 1 < args.len() => {
                socket_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--state-dir" if i + 1 < args.len() => {
                // Keep this in argv (do not move it to env/secret): Riffet's ps-based orphan
                // sweep reads `--state-dir` from /proc/<pid>/argv to find the server.lock owner.
                state_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--terminal-id" if i + 1 < args.len() => {
                terminal_id = Some(args[i + 1].clone());
                i += 2;
            }
            "--dead-retention-ms" if i + 1 < args.len() => {
                match args[i + 1].parse::<u64>() {
                    Ok(v) => dead_retention_ms = v,
                    Err(_) => {
                        eprintln!("invalid --dead-retention-ms: {}", args[i + 1]);
                        return 2;
                    }
                }
                i += 2;
            }
            "--uncreated-ttl-ms" if i + 1 < args.len() => {
                match args[i + 1].parse::<u64>() {
                    Ok(v) => uncreated_ttl_ms = v,
                    Err(_) => {
                        eprintln!("invalid --uncreated-ttl-ms: {}", args[i + 1]);
                        return 2;
                    }
                }
                i += 2;
            }
            "--cgroup-root" if i + 1 < args.len() => {
                cgroup_root = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--no-detach" => {
                detach_stdio = false;
                i += 1;
            }
            other => {
                eprintln!("unknown option for serve: {}", other);
                return 2;
            }
        }
    }

    let (Some(socket_path), Some(state_dir), Some(terminal_id)) =
        (socket_path, state_dir, terminal_id)
    else {
        eprintln!("serve requires --socket, --state-dir, and --terminal-id");
        return 2;
    };

    let cfg = ServeConfig {
        socket_path,
        state_dir,
        terminal_id,
        dead_retention_ms,
        uncreated_ttl_ms,
        detach_stdio,
        cgroup_root,
    };
    if let Err(e) = run_serve(cfg) {
        eprintln!("serve error: {}", e);
        return 1;
    }
    0
}

fn cmd_list(args: &[String]) -> i32 {
    let mut socket_dir: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket-dir" if i + 1 < args.len() => {
                socket_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            other => {
                eprintln!("unknown option for list: {}", other);
                return 2;
            }
        }
    }
    let Some(dir) = socket_dir else {
        eprintln!("list requires --socket-dir <dir>");
        return 2;
    };

    let entries = match fs::read_dir(&dir) {
        Ok(e) => e,
        Err(e) => {
            eprintln!("cannot read socket dir {}: {}", dir.display(), e);
            return 1;
        }
    };

    let mut paths: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|x| x.path()))
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("sock"))
        .collect();
    paths.sort();

    println!(
        "{:<24} {:<8} {:<8} {:<10} {:<16} {}",
        "TERMINAL_ID", "PID", "STATE", "SIZE", "FG_CMD", "SOCKET"
    );
    for path in paths {
        let Ok(mut client) = MuxClient::connect(&path) else {
            continue;
        };
        let Ok(status) = client.request_json(&json!({ "op": "status" })) else {
            continue;
        };
        if !status.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            continue;
        }
        let id = status
            .get("terminalId")
            .and_then(|v| v.as_str())
            .unwrap_or("-");
        let pid = status
            .get("daemonPid")
            .and_then(|v| v.as_u64())
            .map(|n| n.to_string())
            .unwrap_or_else(|| "-".into());
        let state = if status.get("alive").and_then(|v| v.as_bool()).unwrap_or(false) {
            "alive"
        } else if status
            .get("paneDead")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            "dead"
        } else if status
            .get("restored")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            "restored"
        } else {
            "idle"
        };
        let cols = status.get("cols").and_then(|v| v.as_u64()).unwrap_or(0);
        let rows = status.get("rows").and_then(|v| v.as_u64()).unwrap_or(0);
        let size = format!("{}x{}", cols, rows);
        let fg = status
            .get("fgCommand")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("-");
        println!(
            "{:<24} {:<8} {:<8} {:<10} {:<16} {}",
            id,
            pid,
            state,
            size,
            fg,
            path.display()
        );
    }
    0
}

fn cmd_capture(args: &[String]) -> i32 {
    let mut socket_path: Option<PathBuf> = None;
    let mut scrollback: Option<usize> = None;
    let mut styled = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket" if i + 1 < args.len() => {
                socket_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--scrollback" if i + 1 < args.len() => {
                match args[i + 1].parse::<usize>() {
                    Ok(n) => scrollback = Some(n),
                    Err(_) => {
                        eprintln!("invalid --scrollback: {}", args[i + 1]);
                        return 2;
                    }
                }
                i += 2;
            }
            "--styled" => {
                styled = true;
                i += 1;
            }
            other => {
                eprintln!("unknown option for capture: {}", other);
                return 2;
            }
        }
    }
    let Some(sock) = socket_path else {
        eprintln!("capture requires --socket <sockPath>");
        return 2;
    };

    let mut client = match MuxClient::connect(&sock) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("connect failed: {}", e);
            return 1;
        }
    };

    let mode = if styled { "styled" } else { "plain_trimmed" };
    let mut req = json!({ "op": "read_text", "mode": mode });
    if let Some(sb) = scrollback {
        req["scrollbackRows"] = json!(sb);
    }
    match client.request_json(&req) {
        Ok(resp) => {
            if !resp.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                eprintln!("capture error: {}", resp);
                return 1;
            }
            let text = resp.get("text").and_then(|v| v.as_str()).unwrap_or("");
            let mut stdout = io::stdout().lock();
            let _ = stdout.write_all(text.as_bytes());
            if !text.ends_with('\n') {
                let _ = stdout.write_all(b"\n");
            }
            let _ = stdout.flush();
            0
        }
        Err(e) => {
            eprintln!("capture RPC failed: {}", e);
            1
        }
    }
}

struct RawTermGuard {
    fd: libc::c_int,
    orig: Option<libc::termios>,
}

impl RawTermGuard {
    fn enter(fd: libc::c_int) -> Self {
        let mut orig: libc::termios = unsafe { std::mem::zeroed() };
        if unsafe { libc::isatty(fd) } == 1 && unsafe { libc::tcgetattr(fd, &mut orig) } == 0 {
            let mut raw = orig;
            unsafe {
                libc::cfmakeraw(&mut raw);
                let _ = libc::tcsetattr(fd, libc::TCSANOW, &raw);
            }
            Self {
                fd,
                orig: Some(orig),
            }
        } else {
            Self { fd, orig: None }
        }
    }
}

impl Drop for RawTermGuard {
    fn drop(&mut self) {
        if let Some(ref orig) = self.orig {
            unsafe {
                let _ = libc::tcsetattr(self.fd, libc::TCSANOW, orig);
            }
        }
    }
}

fn cmd_attach(args: &[String]) -> i32 {
    let mut socket_path: Option<PathBuf> = None;
    let mut allow_write = false;
    let mut follow_size = false;
    let mut stream_mode = "raw".to_string();
    let mut scrollback: usize = 10_000;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket" if i + 1 < args.len() => {
                socket_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--write" => {
                allow_write = true;
                i += 1;
            }
            "--follow-size" => {
                follow_size = true;
                i += 1;
            }
            "--stream-mode" if i + 1 < args.len() => {
                let m = args[i + 1].as_str();
                if m != "raw" && m != "sync_paced" {
                    eprintln!("invalid --stream-mode '{}' (expected raw or sync_paced)", m);
                    return 2;
                }
                stream_mode = m.to_string();
                i += 2;
            }
            "--scrollback" if i + 1 < args.len() => {
                match args[i + 1].parse::<usize>() {
                    Ok(n) => scrollback = n,
                    Err(_) => {
                        eprintln!("invalid --scrollback: {}", args[i + 1]);
                        return 2;
                    }
                }
                i += 2;
            }
            other => {
                eprintln!("unknown option for attach: {}", other);
                return 2;
            }
        }
    }
    let Some(sock) = socket_path else {
        eprintln!("attach requires --socket <sockPath>");
        return 2;
    };

    let mut client = match MuxClient::connect(&sock) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("connect failed: {}", e);
            return 1;
        }
    };

    let winch_pipe = match CliSignalPipe::install(
        &CLI_SIGWINCH_PIPE_WR,
        cli_sigwinch_handler,
        &[libc::SIGWINCH],
    ) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("install SIGWINCH handler failed: {}", e);
            return 1;
        }
    };

    // Bring SIGTERM through a self-pipe so the poll loop can break and run RawTermGuard's
    // termios restore instead of being killed by the default disposition in raw mode.
    let term_pipe = match CliSignalPipe::install(
        &CLI_TERM_PIPE_WR,
        cli_term_handler,
        &[libc::SIGTERM],
    ) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("install SIGTERM handler failed: {}", e);
            return 1;
        }
    };

    if follow_size {
        if let Some((cols, rows)) = query_tty_size(libc::STDOUT_FILENO) {
            let _ = client.request_json(&json!({
                "op": "resize",
                "cols": cols,
                "rows": rows,
            }));
        }
    }

    let (_meta, seed_bytes) = match client.request_bytes(&json!({
        "op": "subscribe",
        "wantSeed": true,
        "maxScrollbackRows": scrollback,
        "streamMode": stream_mode,
    })) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("subscribe failed: {}", e);
            return 1;
        }
    };

    let raw_guard = RawTermGuard::enter(libc::STDIN_FILENO);
    {
        let mut out = io::stdout().lock();
        let _ = out.write_all(&seed_bytes);
        let _ = out.flush();
    }

    let sock_fd = client.stream.as_raw_fd();
    unsafe {
        let f = libc::fcntl(sock_fd, libc::F_GETFL);
        if f >= 0 {
            let _ = libc::fcntl(sock_fd, libc::F_SETFL, f | libc::O_NONBLOCK);
        }
    }

    let mut decoder = FrameDecoder::new();
    let mut write_buf: Vec<u8> = Vec::new();
    let mut write_offset: usize = 0;
    let mut buf = [0u8; 8192];
    let mut detached_by_user = false;
    let mut pollfds = [
        libc::pollfd {
            fd: sock_fd,
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: libc::STDIN_FILENO,
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: winch_pipe.rd(),
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: term_pipe.rd(),
            events: libc::POLLIN,
            revents: 0,
        },
    ];

    'attach: loop {
        pollfds[0].events = libc::POLLIN
            | if write_offset < write_buf.len() {
                libc::POLLOUT
            } else {
                0
            };
        pollfds[0].revents = 0;
        pollfds[1].revents = 0;
        pollfds[2].revents = 0;
        pollfds[3].revents = 0;
        let rc = unsafe { libc::poll(pollfds.as_mut_ptr(), pollfds.len() as _, -1) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }

        if (pollfds[3].revents & libc::POLLIN) != 0 && term_pipe.drain() {
            break;
        }

        if (pollfds[2].revents & libc::POLLIN) != 0 {
            winch_pipe.drain();
            if allow_write || follow_size {
                if let Some((cols, rows)) = query_tty_size(libc::STDOUT_FILENO) {
                    let req_id = client.alloc_req_id();
                    let frame = Frame::req_json(
                        req_id,
                        &json!({ "op": "resize", "cols": cols, "rows": rows }),
                    );
                    write_buf.extend_from_slice(&frame.encode());
                    if flush_nonblock(sock_fd, &mut write_buf, &mut write_offset).is_err() {
                        break 'attach;
                    }
                }
            }
        }

        if (pollfds[0].revents & libc::POLLOUT) != 0 {
            if flush_nonblock(sock_fd, &mut write_buf, &mut write_offset).is_err() {
                break;
            }
        }

        if (pollfds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0 {
            let mut saw_eof = false;
            loop {
                let n = unsafe {
                    libc::read(sock_fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len())
                };
                if n > 0 {
                    if !decoder.push_bounded(&buf[..n as usize], MAX_FRAME_PAYLOAD + FRAME_HEADER_LEN)
                    {
                        saw_eof = true;
                        break;
                    }
                } else if n == 0 {
                    saw_eof = true;
                    break;
                } else {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    if err.kind() == io::ErrorKind::WouldBlock {
                        break;
                    }
                    saw_eof = true;
                    break;
                }
            }
            let mut out = io::stdout().lock();
            loop {
                match decoder.next_frame() {
                    Ok(Some(frame)) => {
                        if frame.kind == KIND_EVT_OUTPUT {
                            if let Ok((_seq, _rev, _mono, raw)) = frame.decode_evt_output() {
                                let _ = out.write_all(raw);
                            }
                        } else if frame.kind == KIND_EVT_JSON {
                            if let Ok(v) =
                                serde_json::from_slice::<serde_json::Value>(&frame.payload)
                            {
                                if v["event"] == "input_rejected" {
                                    let reason = if v["code"] == "TERMINAL_WRITE_INCOMPLETE" {
                                        "Incomplete write. Restart the terminal."
                                    } else {
                                        "Terminal input is busy. Keystrokes were not sent."
                                    };
                                    eprint!("\r\n{reason}\r\n");
                                }
                                if v.get("event").and_then(|e| e.as_str()) == Some("exit") {
                                    let _ = out.flush();
                                    break 'attach;
                                }
                            }
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        let _ = out.flush();
                        break 'attach;
                    }
                }
            }
            let _ = out.flush();
            if saw_eof {
                break;
            }
        }

        if (pollfds[1].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0 {
            let n = loop {
                let n = unsafe {
                    libc::read(
                        libc::STDIN_FILENO,
                        buf.as_mut_ptr() as *mut libc::c_void,
                        buf.len(),
                    )
                };
                if n < 0 {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    if err.kind() == io::ErrorKind::WouldBlock {
                        break -2;
                    }
                }
                break n;
            };
            if n == -2 {
                continue;
            }
            if n <= 0 {
                break;
            }
            let slice = &buf[..n as usize];
            // Ctrl-] (0x1d) detaches cleanly
            if let Some(pos) = slice.iter().position(|&b| b == 0x1d) {
                if allow_write && pos > 0 {
                    let frame = Frame::new(KIND_INPUT_BYTES, 0, slice[..pos].to_vec());
                    write_buf.extend_from_slice(&frame.encode());
                    let _ = flush_nonblock(sock_fd, &mut write_buf, &mut write_offset);
                }
                detached_by_user = true;
                break;
            }
            if allow_write {
                let frame = Frame::new(KIND_INPUT_BYTES, 0, slice.to_vec());
                write_buf.extend_from_slice(&frame.encode());
                if flush_nonblock(sock_fd, &mut write_buf, &mut write_offset).is_err() {
                    break;
                }
            }
        }
    }

    drop(raw_guard);
    if detached_by_user {
        eprintln!("\n[riffet-mux] detached");
    }
    0
}

fn cmd_inspect(args: &[String]) -> i32 {
    let mut socket_path: Option<PathBuf> = None;
    let mut as_json = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket" if i + 1 < args.len() => {
                socket_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--json" => {
                as_json = true;
                i += 1;
            }
            other => {
                eprintln!("unknown option for inspect: {}", other);
                return 2;
            }
        }
    }
    let Some(sock) = socket_path else {
        eprintln!("inspect requires --socket <sockPath>");
        return 2;
    };

    let mut client = match MuxClient::connect(&sock) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("connect failed: {}", e);
            return 1;
        }
    };

    let status = match client.request_json(&json!({ "op": "status" })) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("status RPC failed: {}", e);
            return 1;
        }
    };
    if !status.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        eprintln!("status error: {}", status);
        return 1;
    }

    let metrics = match client.request_json(&json!({ "op": "metrics" })) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("metrics RPC failed: {}", e);
            return 1;
        }
    };
    let grid_diag = match client.request_json(&json!({ "op": "grid_diagnostics" })) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("grid_diagnostics RPC failed: {}", e);
            return 1;
        }
    };
    let cmd_blocks = match client.request_json(&json!({ "op": "command_blocks", "limit": 10 })) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("command_blocks RPC failed: {}", e);
            return 1;
        }
    };
    let rec_status = match client.request_json(&json!({ "op": "recording_status" })) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("recording_status RPC failed: {}", e);
            return 1;
        }
    };

    if as_json {
        let aggregate = json!({
            "status": status,
            "metrics": metrics,
            "gridDiagnostics": grid_diag,
            "commandBlocks": cmd_blocks,
            "recording": rec_status,
        });
        match serde_json::to_string_pretty(&aggregate) {
            Ok(s) => println!("{}", s),
            Err(e) => {
                eprintln!("json format failed: {}", e);
                return 1;
            }
        }
        return 0;
    }

    let tid = status
        .get("terminalId")
        .and_then(|v| v.as_str())
        .unwrap_or("-");
    let state = if status.get("alive").and_then(|v| v.as_bool()).unwrap_or(false) {
        "alive"
    } else if status
        .get("paneDead")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        "dead"
    } else if status
        .get("restored")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        "restored"
    } else {
        "idle"
    };
    let daemon_pid = status.get("daemonPid").and_then(|v| v.as_u64()).unwrap_or(0);
    let child_pid = status
        .get("childPid")
        .and_then(|v| v.as_i64())
        .map(|n| n.to_string())
        .unwrap_or_else(|| "-".into());
    let cols = status.get("cols").and_then(|v| v.as_u64()).unwrap_or(0);
    let rows = status.get("rows").and_then(|v| v.as_u64()).unwrap_or(0);
    let alt = status
        .get("alternateScreen")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let title = status.get("title").and_then(|v| v.as_str()).unwrap_or("");
    let cwd = status.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
    let fg_cmd = status
        .get("fgCommand")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    println!(
        "Terminal: {} [{}]  daemonPid={} childPid={}",
        tid, state, daemon_pid, child_pid
    );
    println!(
        "Size:     {}x{}  screen={}  fg={}  cwd={}",
        cols,
        rows,
        if alt { "alternate" } else { "primary" },
        if fg_cmd.is_empty() { "-" } else { fg_cmd },
        if cwd.is_empty() { "-" } else { cwd }
    );
    if !title.is_empty() {
        println!("Title:    {}", title);
    }

    if let Some(diag) = grid_diag.get("diagnostics") {
        let cx = diag.get("cursorX").and_then(|v| v.as_u64()).unwrap_or(0);
        let cy = diag.get("cursorY").and_then(|v| v.as_u64()).unwrap_or(0);
        let cvis = diag
            .get("cursorVisible")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let sb = diag
            .get("scrollbackRows")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let total = diag.get("totalRows").and_then(|v| v.as_u64()).unwrap_or(0);
        let ground = diag
            .get("vtGround")
            .and_then(|v| v.as_bool())
            .unwrap_or(true);
        let sync = diag
            .get("syncActive")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let bp = diag
            .get("bracketedPaste")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let mouse = diag
            .get("mouseTracking")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let kitty = diag
            .get("kittyKeyboardFlags")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        println!(
            "Grid:     cursor=({},{}) vis={} scrollback={}/{} ground={} sync={}",
            cx, cy, cvis, sb, total, ground, sync
        );
        println!(
            "Modes:    bracketedPaste={} mouseTracking={} kittyFlags={}",
            bp, mouse, kitty
        );
    }

    let mem = metrics
        .get("memoryUsageBytes")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let rss = metrics.get("processRssBytes").and_then(|v| v.as_u64());
    let vt_heap = metrics.get("vtHeapBytes").and_then(|v| v.as_u64());
    let build_hash = metrics
        .get("buildHash")
        .and_then(|v| v.as_str())
        .or_else(|| status.get("buildHash").and_then(|v| v.as_str()));
    let uptime = metrics
        .get("uptimeMs")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let seq = metrics
        .get("outputSeq")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let rev = metrics
        .get("outputRevision")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let quiet = metrics.get("quietMs").and_then(|v| v.as_u64()).unwrap_or(0);
    let clients = metrics.get("clients").and_then(|v| v.as_u64()).unwrap_or(0);
    let subs = metrics
        .get("subscribers")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let drops = metrics
        .get("outputDrops")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let wakeups = metrics
        .get("pollWakeups")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let rss_str = rss
        .map(|b| format!(" rss={}B", b))
        .unwrap_or_default();
    let heap_str = vt_heap
        .map(|b| format!(" vtHeap={}B", b))
        .unwrap_or_default();
    let build_str = build_hash
        .map(|h| format!(" build={}", &h[..h.len().min(12)]))
        .unwrap_or_default();
    println!(
        "Metrics:  mem={}B{}{} uptime={}ms seq={} rev={} quiet={}ms clients={} subs={} drops={} wakeups={}{}",
        mem, rss_str, heap_str, uptime, seq, rev, quiet, clients, subs, drops, wakeups, build_str
    );

    if rec_status
        .get("active")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        let rpath = rec_status
            .get("path")
            .and_then(|v| v.as_str())
            .unwrap_or("-");
        let rbytes = rec_status
            .get("bytesWritten")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let rmax = rec_status
            .get("maxBytes")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let revts = rec_status
            .get("eventsWritten")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        let rtrunc = rec_status
            .get("truncated")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        println!(
            "Record:   active path={} bytes={}/{} events={} truncated={}",
            rpath, rbytes, rmax, revts, rtrunc
        );
    } else {
        println!("Record:   inactive");
    }

    if let Some(blocks) = cmd_blocks.get("blocks").and_then(|v| v.as_array()) {
        if !blocks.is_empty() {
            println!("Blocks (recent {}):", blocks.len());
            for b in blocks {
                let id = b.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
                let st = b.get("status").and_then(|v| v.as_str()).unwrap_or("-");
                let ec = b
                    .get("exitCode")
                    .and_then(|v| v.as_i64())
                    .map(|n| n.to_string())
                    .unwrap_or_else(|| "-".into());
                let cmd = b
                    .get("command")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("-");
                println!("  #{} [{}] exit={} {}", id, st, ec, cmd);
            }
        }
    }

    0
}

fn cmd_search(args: &[String]) -> i32 {
    let mut socket_path: Option<PathBuf> = None;
    let mut needle: Option<String> = None;
    let mut max_matches: Option<usize> = None;
    let mut as_json = false;
    let mut positional_only = false;

    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if !positional_only {
            match arg {
                "--" => {
                    positional_only = true;
                    i += 1;
                    continue;
                }
                "--socket" if i + 1 < args.len() => {
                    socket_path = Some(PathBuf::from(&args[i + 1]));
                    i += 2;
                    continue;
                }
                "--max" if i + 1 < args.len() => {
                    match args[i + 1].parse::<usize>() {
                        Ok(n) => max_matches = Some(n),
                        Err(_) => {
                            eprintln!("invalid --max: {}", args[i + 1]);
                            return 2;
                        }
                    }
                    i += 2;
                    continue;
                }
                "--json" => {
                    as_json = true;
                    i += 1;
                    continue;
                }
                s if s.starts_with('-') => {
                    eprintln!("unknown option for search: {}", s);
                    return 2;
                }
                _ => {}
            }
        }
        if needle.is_none() {
            needle = Some(args[i].clone());
            i += 1;
        } else {
            eprintln!("unexpected extra argument for search: {}", args[i]);
            return 2;
        }
    }

    let (Some(sock), Some(needle)) = (socket_path, needle) else {
        eprintln!("search requires --socket <sockPath> <needle>");
        return 2;
    };

    let mut client = match MuxClient::connect(&sock) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("connect failed: {}", e);
            return 1;
        }
    };

    let mut req = json!({ "op": "search", "needle": needle });
    if let Some(m) = max_matches {
        req["maxMatches"] = json!(m);
    }

    let resp = match client.request_json(&req) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("search RPC failed: {}", e);
            return 1;
        }
    };
    if !resp.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        eprintln!("search error: {}", resp);
        return 1;
    }

    if as_json {
        match serde_json::to_string_pretty(&resp) {
            Ok(s) => println!("{}", s),
            Err(e) => {
                eprintln!("json format failed: {}", e);
                return 1;
            }
        }
        return 0;
    }

    let total = resp
        .get("totalMatches")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let screen = resp
        .get("activeScreen")
        .and_then(|v| v.as_str())
        .unwrap_or("primary");
    println!("{} matches (screen={}):", total, screen);
    if let Some(matches) = resp.get("matches").and_then(|v| v.as_array()) {
        for (idx, m) in matches.iter().enumerate() {
            let sr = m.get("startRow").and_then(|v| v.as_u64()).unwrap_or(0);
            let sc = m.get("startCol").and_then(|v| v.as_u64()).unwrap_or(0);
            let er = m.get("endRow").and_then(|v| v.as_u64()).unwrap_or(0);
            let ec = m.get("endCol").and_then(|v| v.as_u64()).unwrap_or(0);
            if let Some(vr) = m.get("viewportStartRow").and_then(|v| v.as_u64()) {
                println!(
                    "  [{}] row {}:{}..{}:{} (viewport row {})",
                    idx + 1,
                    sr,
                    sc,
                    er,
                    ec,
                    vr
                );
            } else {
                println!("  [{}] row {}:{}..{}:{} (scrollback)", idx + 1, sr, sc, er, ec);
            }
        }
    }
    0
}

fn cmd_snapshot(args: &[String]) -> i32 {
    let mut socket_path: Option<PathBuf> = None;
    let mut out_path: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket" if i + 1 < args.len() => {
                socket_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--out" if i + 1 < args.len() => {
                out_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            other => {
                eprintln!("unknown option for snapshot: {}", other);
                return 2;
            }
        }
    }

    let (Some(sock), Some(out_file)) = (socket_path, out_path) else {
        eprintln!("snapshot requires --socket <sockPath> --out <file>");
        return 2;
    };

    let mut client = match MuxClient::connect(&sock) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("connect failed: {}", e);
            return 1;
        }
    };

    let (meta, bytes) = match client.request_bytes(&json!({ "op": "export_snapshot" })) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("export_snapshot failed: {}", e);
            return 1;
        }
    };

    if let Err(e) = write_file_atomic_0600(&out_file, &bytes) {
        eprintln!("write snapshot to {} failed: {}", out_file.display(), e);
        return 1;
    }

    let cols = meta.get("cols").and_then(|v| v.as_u64()).unwrap_or(0);
    let rows = meta.get("rows").and_then(|v| v.as_u64()).unwrap_or(0);
    let sb = meta
        .get("scrollbackRows")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let alt = meta
        .get("alternateScreen")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    println!(
        "snapshot written to {} ({} bytes, {}x{}, scrollback={}, alternate={})",
        out_file.display(),
        bytes.len(),
        cols,
        rows,
        sb,
        alt
    );
    0
}

fn cmd_record(args: &[String]) -> i32 {
    let mut socket_path: Option<PathBuf> = None;
    let mut out_path: Option<PathBuf> = None;
    let mut max_bytes: Option<u64> = None;
    let mut include_seed = true;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket" if i + 1 < args.len() => {
                socket_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--out" if i + 1 < args.len() => {
                out_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--max-bytes" if i + 1 < args.len() => {
                match args[i + 1].parse::<u64>() {
                    Ok(n) => max_bytes = Some(n),
                    Err(_) => {
                        eprintln!("invalid --max-bytes: {}", args[i + 1]);
                        return 2;
                    }
                }
                i += 2;
            }
            "--no-seed" => {
                include_seed = false;
                i += 1;
            }
            other => {
                eprintln!("unknown option for record: {}", other);
                return 2;
            }
        }
    }

    let (Some(sock), Some(out_file)) = (socket_path, out_path) else {
        eprintln!("record requires --socket <sockPath> --out <file>");
        return 2;
    };

    let resolved_out = if out_file.is_relative() {
        std::env::current_dir()
            .map(|cwd| cwd.join(&out_file))
            .unwrap_or(out_file)
    } else {
        out_file
    };

    let term_pipe = match CliSignalPipe::install(
        &CLI_TERM_PIPE_WR,
        cli_term_handler,
        &[libc::SIGINT, libc::SIGTERM],
    ) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("install signal handler failed: {}", e);
            return 1;
        }
    };

    let mut client = match MuxClient::connect(&sock) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("connect failed: {}", e);
            return 1;
        }
    };

    let mut start_req = json!({
        "op": "start_recording",
        "path": resolved_out.to_string_lossy(),
        "includeInitialSeed": include_seed,
    });
    if let Some(mb) = max_bytes {
        start_req["maxBytes"] = json!(mb);
    }

    let start_resp = match client.request_json(&start_req) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("start_recording RPC failed: {}", e);
            return 1;
        }
    };
    if !start_resp
        .get("ok")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
    {
        eprintln!("start_recording error: {}", start_resp);
        return 1;
    }

    eprintln!(
        "recording to {} (send SIGINT/SIGTERM to stop)...",
        resolved_out.display()
    );

    let sock_fd = client.stream.as_raw_fd();
    unsafe {
        let f = libc::fcntl(sock_fd, libc::F_GETFL);
        if f >= 0 {
            let _ = libc::fcntl(sock_fd, libc::F_SETFL, f | libc::O_NONBLOCK);
        }
    }

    let mut decoder = FrameDecoder::new();
    let mut buf = [0u8; 4096];
    let mut sock_eof = false;
    let mut pollfds = [
        libc::pollfd {
            fd: sock_fd,
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: term_pipe.rd(),
            events: libc::POLLIN,
            revents: 0,
        },
    ];

    'wait: loop {
        pollfds[0].revents = 0;
        pollfds[1].revents = 0;
        let rc = unsafe { libc::poll(pollfds.as_mut_ptr(), 2, -1) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        if (pollfds[1].revents & libc::POLLIN) != 0 {
            term_pipe.drain();
            break 'wait;
        }
        if (pollfds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0 {
            loop {
                let n = unsafe {
                    libc::read(sock_fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len())
                };
                if n > 0 {
                    if !decoder.push_bounded(&buf[..n as usize], MAX_FRAME_PAYLOAD + FRAME_HEADER_LEN)
                    {
                        sock_eof = true;
                        break;
                    }
                } else if n == 0 {
                    sock_eof = true;
                    break;
                } else {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    if err.kind() == io::ErrorKind::WouldBlock {
                        break;
                    }
                    sock_eof = true;
                    break;
                }
            }
            loop {
                match decoder.next_frame() {
                    Ok(Some(frame)) => {
                        if frame.kind == KIND_EVT_JSON {
                            if let Ok(v) = serde_json::from_slice::<Value>(&frame.payload) {
                                if v.get("event").and_then(|e| e.as_str()) == Some("exit") {
                                    break 'wait;
                                }
                            }
                        }
                    }
                    Ok(None) => break,
                    Err(_) => {
                        sock_eof = true;
                        break 'wait;
                    }
                }
            }
            if sock_eof {
                break 'wait;
            }
        }
    }

    if sock_eof {
        println!(
            "recording ended (target daemon exited): {}",
            resolved_out.display()
        );
        return 0;
    }

    // Request stop_recording on the existing non-blocking socket and wait for its RES_JSON
    let stop_req_id = client.alloc_req_id();
    let mut write_buf = Frame::req_json(stop_req_id, &json!({ "op": "stop_recording" })).encode();
    let mut write_offset = 0usize;
    let deadline = Instant::now() + Duration::from_secs(3);

    let stop_resp: Option<Value> = loop {
        if write_offset < write_buf.len() {
            if flush_nonblock(sock_fd, &mut write_buf, &mut write_offset).is_err() {
                break None;
            }
        }
        while let Ok(Some(frame)) = decoder.next_frame() {
            if frame.kind == KIND_RES_JSON && frame.req_id == stop_req_id {
                if let Ok(v) = serde_json::from_slice::<Value>(&frame.payload) {
                    return print_stop_recording_summary(&v);
                }
            }
        }
        let now = Instant::now();
        if now >= deadline {
            break None;
        }
        let rem_ms = deadline.duration_since(now).as_millis().min(3000) as libc::c_int;
        let mut pfd = libc::pollfd {
            fd: sock_fd,
            events: libc::POLLIN
                | if write_offset < write_buf.len() {
                    libc::POLLOUT
                } else {
                    0
                },
            revents: 0,
        };
        let rc = unsafe { libc::poll(&mut pfd, 1, rem_ms) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break None;
        }
        if rc == 0 {
            break None;
        }
        if (pfd.revents & libc::POLLOUT) != 0 {
            if flush_nonblock(sock_fd, &mut write_buf, &mut write_offset).is_err() {
                break None;
            }
        }
        if (pfd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0 {
            let mut got_eof = false;
            loop {
                let n = unsafe {
                    libc::read(sock_fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len())
                };
                if n > 0 {
                    if !decoder.push_bounded(&buf[..n as usize], MAX_FRAME_PAYLOAD + FRAME_HEADER_LEN)
                    {
                        got_eof = true;
                        break;
                    }
                } else if n == 0 {
                    got_eof = true;
                    break;
                } else {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    if err.kind() == io::ErrorKind::WouldBlock {
                        break;
                    }
                    got_eof = true;
                    break;
                }
            }
            if got_eof {
                while let Ok(Some(frame)) = decoder.next_frame() {
                    if frame.kind == KIND_RES_JSON && frame.req_id == stop_req_id {
                        if let Ok(v) = serde_json::from_slice::<Value>(&frame.payload) {
                            return print_stop_recording_summary(&v);
                        }
                    }
                }
                break None;
            }
        }
    };

    if let Some(resp) = stop_resp {
        return print_stop_recording_summary(&resp);
    }

    eprintln!("stop_recording timed out or connection closed");
    1
}

fn print_stop_recording_summary(resp: &Value) -> i32 {
    if !resp.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        eprintln!("stop_recording error: {}", resp);
        return 1;
    }
    let path = resp.get("path").and_then(|v| v.as_str()).unwrap_or("-");
    let bytes = resp
        .get("bytesWritten")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let events = resp
        .get("eventsWritten")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let truncated = resp
        .get("truncated")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    println!(
        "recording saved to {} ({} bytes, {} events, truncated={})",
        path, bytes, events, truncated
    );
    0
}

fn capture_replay_frame(
    vt: &mut VtEngine,
    output_revision: u64,
    surface_epoch: u64,
    captured_at_ms: u64,
    last_output_at_ms: u64,
) -> Result<surface::SurfaceFrame, String> {
    let quiet_ms = captured_at_ms.saturating_sub(last_output_at_ms);
    let mut frame = surface::capture_surface_frame_with_opts(
        vt,
        surface::SurfaceCaptureOpts::default(),
        false,
        output_revision,
        captured_at_ms,
        last_output_at_ms,
        quiet_ms,
    )?;
    frame.surface_epoch = surface_epoch;
    Ok(frame)
}

fn cmd_replay(args: &[String]) -> i32 {
    let mut trace_path: Option<PathBuf> = None;
    let mut cols_override: Option<u16> = None;
    let mut rows_override: Option<u16> = None;
    let mut at_actions = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--trace" => {
                if i + 1 >= args.len() {
                    eprintln!("replay: --trace requires a path");
                    return 2;
                }
                trace_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--cols" => {
                if i + 1 >= args.len() {
                    eprintln!("replay: --cols requires a positive integer");
                    return 2;
                }
                match args[i + 1].parse::<u16>() {
                    Ok(n) if (1..=1000).contains(&n) => cols_override = Some(n),
                    _ => {
                        eprintln!("invalid --cols (expected 1..=1000): {}", args[i + 1]);
                        return 2;
                    }
                }
                i += 2;
            }
            "--rows" => {
                if i + 1 >= args.len() {
                    eprintln!("replay: --rows requires a positive integer");
                    return 2;
                }
                match args[i + 1].parse::<u16>() {
                    Ok(n) if (1..=1000).contains(&n) => rows_override = Some(n),
                    _ => {
                        eprintln!("invalid --rows (expected 1..=1000): {}", args[i + 1]);
                        return 2;
                    }
                }
                i += 2;
            }
            "--at-actions" => {
                at_actions = true;
                i += 1;
            }
            other => {
                eprintln!("unknown option for replay: {}", other);
                return 2;
            }
        }
    }

    let Some(path) = trace_path else {
        eprintln!("replay requires --trace <path>");
        return 2;
    };

    let file = match fs::File::open(&path) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("replay: failed to open {}: {}", path.display(), e);
            return 1;
        }
    };
    let reader = BufReader::new(file);
    let mut lines = reader.lines().enumerate();

    let header: Value = loop {
        match lines.next() {
            Some((idx, Ok(line))) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(trimmed) {
                    Ok(v) if v.is_object() => break v,
                    Ok(_) => {
                        eprintln!(
                            "replay line {}: expected asciicast v2 JSON object header",
                            idx + 1
                        );
                        return 1;
                    }
                    Err(e) => {
                        eprintln!("replay line {}: invalid header JSON: {}", idx + 1, e);
                        return 1;
                    }
                }
            }
            Some((idx, Err(e))) => {
                eprintln!("replay line {}: read error: {}", idx + 1, e);
                return 1;
            }
            None => {
                eprintln!("replay: trace file is empty: {}", path.display());
                return 1;
            }
        }
    };

    if header.get("version").and_then(|v| v.as_u64()) != Some(2) {
        eprintln!(
            "replay: unsupported asciicast header version (expected 2): {}",
            header
        );
        return 1;
    }

    let header_cols = header
        .get("width")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0)
        .map(|n| n.clamp(1, 1000) as u16)
        .unwrap_or(80);
    let header_rows = header
        .get("height")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0)
        .map(|n| n.clamp(1, 1000) as u16)
        .unwrap_or(24);
    let cols = cols_override.unwrap_or(header_cols);
    let rows = rows_override.unwrap_or(header_rows);

    let mut vt = match VtEngine::new(
        cols,
        rows,
        DEFAULT_SCROLLBACK_MAX_BYTES,
        DEFAULT_SCROLLBACK_MAX_LINES,
        AppearanceConfig::default(),
    ) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("replay: failed to initialize VT engine: {}", e);
            return 1;
        }
    };

    let mut output_revision: u64 = 0;
    let mut surface_epoch: u64 = 0;
    let mut last_ts: f64 = 0.0;
    let mut last_ts_ms: u64 = 0;

    let mut stdout = io::stdout().lock();

    for (idx, line_res) in lines {
        let line_num = idx + 1;
        let line = match line_res {
            Ok(l) => l,
            Err(e) => {
                eprintln!("replay line {}: read error: {}", line_num, e);
                return 1;
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("replay line {}: invalid event JSON: {}", line_num, e);
                return 1;
            }
        };
        let Some(arr) = parsed.as_array() else {
            eprintln!("replay line {}: expected JSON array event", line_num);
            return 1;
        };
        if arr.len() < 3 {
            eprintln!(
                "replay line {}: expected [ts, kind, data] array of length >= 3",
                line_num
            );
            return 1;
        }
        let Some(ts) = arr[0].as_f64().filter(|t| t.is_finite()) else {
            eprintln!("replay line {}: invalid event timestamp", line_num);
            return 1;
        };
        let Some(kind) = arr[1].as_str() else {
            eprintln!("replay line {}: event kind must be a string", line_num);
            return 1;
        };
        let Some(data) = arr[2].as_str() else {
            eprintln!("replay line {}: event data must be a string", line_num);
            return 1;
        };

        let clamped_ts = ts.max(0.0);
        let ts_ms = (clamped_ts * 1000.0).round() as u64;
        last_ts = clamped_ts;

        match kind {
            "o" => {
                vt.vt_write(data.as_bytes());
                let _ = vt.take_pty_replies();
                output_revision = output_revision.saturating_add(1);
                last_ts_ms = ts_ms;
            }
            "r" => {
                let Some((c_str, r_str)) = data.split_once('x').or_else(|| data.split_once('X'))
                else {
                    eprintln!(
                        "replay line {}: invalid resize dimensions {:?}",
                        line_num, data
                    );
                    return 1;
                };
                let (Ok(new_cols), Ok(new_rows)) =
                    (c_str.trim().parse::<u16>(), r_str.trim().parse::<u16>())
                else {
                    eprintln!(
                        "replay line {}: invalid resize dimensions {:?}",
                        line_num, data
                    );
                    return 1;
                };
                if new_cols == 0 || new_rows == 0 {
                    eprintln!(
                        "replay line {}: resize dimensions must be positive: {:?}",
                        line_num, data
                    );
                    return 1;
                }
                if let Err(e) = vt.resize(new_cols.min(1000), new_rows.min(1000), None, None) {
                    eprintln!("replay line {}: resize failed: {}", line_num, e);
                    return 1;
                }
                let _ = vt.take_pty_replies();
                surface_epoch = surface_epoch.saturating_add(1);
            }
            "k" | "p" | "m" => {
                if at_actions {
                    let frame = match capture_replay_frame(
                        &mut vt,
                        output_revision,
                        surface_epoch,
                        ts_ms,
                        last_ts_ms,
                    ) {
                        Ok(f) => f,
                        Err(e) => {
                            eprintln!("replay line {}: capture_surface_frame failed: {}", line_num, e);
                            return 1;
                        }
                    };
                    let rec = json!({
                        "event": kind,
                        "ts": clamped_ts,
                        "data": data,
                        "frame": frame,
                    });
                    if let Err(e) = writeln!(stdout, "{}", rec) {
                        eprintln!("replay: stdout write failed: {}", e);
                        return 1;
                    }
                }
            }
            _ => {}
        }
    }

    let end_ts_ms = (last_ts * 1000.0).round() as u64;
    let end_frame = match capture_replay_frame(
        &mut vt,
        output_revision,
        surface_epoch,
        end_ts_ms,
        last_ts_ms,
    ) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("replay: final capture_surface_frame failed: {}", e);
            return 1;
        }
    };
    let end_rec = json!({
        "event": "end",
        "ts": last_ts,
        "frame": end_frame,
    });
    if let Err(e) = writeln!(stdout, "{}", end_rec) {
        eprintln!("replay: stdout write failed: {}", e);
        return 1;
    }
    if let Err(e) = stdout.flush() {
        eprintln!("replay: stdout flush failed: {}", e);
        return 1;
    }
    0
}
