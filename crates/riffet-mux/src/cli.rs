use crate::protocol::{
    Frame, FrameDecoder, MuxClient, KIND_EVT_JSON, KIND_EVT_OUTPUT, KIND_INPUT_BYTES,
};
use crate::server::{run_serve, ServeConfig};
use crate::{MUX_VERSION, VT_VERSION};
use serde_json::json;
use std::fs;
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::path::PathBuf;

pub fn run_cli<I: IntoIterator<Item = String>>(args: I) -> i32 {
    let args: Vec<String> = args.into_iter().collect();
    if args.len() < 2 {
        print_usage();
        return 2;
    }

    match args[1].as_str() {
        "version" | "--version" | "-V" => {
            println!("riffet-mux {} (libghostty-vt {})", MUX_VERSION, VT_VERSION);
            0
        }
        "serve" => cmd_serve(&args[2..]),
        "list" => cmd_list(&args[2..]),
        "capture" => cmd_capture(&args[2..]),
        "attach" => cmd_attach(&args[2..]),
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
         \x20 riffet-mux serve --socket <sockPath> --state-dir <stateDir> --terminal-id <id> [--dead-retention-ms 300000]\n\
         \x20 riffet-mux list --socket-dir <dir>\n\
         \x20 riffet-mux capture --socket <sockPath> [--scrollback N] [--styled]\n\
         \x20 riffet-mux attach --socket <sockPath> [--write]"
    );
}

fn cmd_serve(args: &[String]) -> i32 {
    let mut socket_path: Option<PathBuf> = None;
    let mut state_dir: Option<PathBuf> = None;
    let mut terminal_id: Option<String> = None;
    let mut dead_retention_ms: u64 = 300_000;
    let mut detach_stdio = true;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--socket" if i + 1 < args.len() => {
                socket_path = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--state-dir" if i + 1 < args.len() => {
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
        detach_stdio,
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

    let (_meta, seed_bytes) = match client.request_bytes(&json!({
        "op": "subscribe",
        "wantSeed": true,
        "maxScrollbackRows": 10000
    })) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("subscribe failed: {}", e);
            return 1;
        }
    };

    let _raw_guard = RawTermGuard::enter(libc::STDIN_FILENO);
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
    ];

    fn flush_nonblock(fd: libc::c_int, buf: &mut Vec<u8>, offset: &mut usize) -> io::Result<()> {
        while *offset < buf.len() {
            let rem = &buf[*offset..];
            let n = unsafe {
                libc::write(fd, rem.as_ptr() as *const libc::c_void, rem.len())
            };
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

    'attach: loop {
        pollfds[0].events = libc::POLLIN
            | if write_offset < write_buf.len() {
                libc::POLLOUT
            } else {
                0
            };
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
                    decoder.push(&buf[..n as usize]);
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
                                if v.get("event").and_then(|e| e.as_str()) == Some("exit") {
                                    let _ = out.flush();
                                    return 0;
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
    0
}
