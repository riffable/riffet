//! Windows CLI entrypoint for `riffet-mux.exe` (`version`, `pty-stdio`, `log-grep`).
//!
//! `pty-stdio <shell> <cols> <rows> [--ctrl-pipe <\\.\pipe\...>] [-- <args...>]`
//! bridges stdin/stdout to a native Win32 ConPTY and watches the optional control named pipe
//! for 4-byte little-endian `(u16 cols, u16 rows)` resize frames; pipe EOF kills the ConPTY job tree.

#![cfg(windows)]

#[path = "cli/log_grep.rs"]
mod log_grep;

use crate::conpty::spawn_conpty;
use crate::{MUX_BUILD_HASH, MUX_VERSION, PROTOCOL_VERSION, VT_VERSION};
use serde_json::json;
use std::fs::OpenOptions;
use std::io::{self, Read, Write};
use std::thread;
use std::time::Duration;

pub fn run_cli<I>(args: I) -> i32
where
    I: IntoIterator<Item = String>,
{
    let raw: Vec<String> = args.into_iter().skip(1).collect();
    if raw.is_empty() {
        eprintln!("usage: riffet-mux <version|pty-stdio|log-grep> ...");
        return 2;
    }
    match raw[0].as_str() {
        "version" | "--version" | "-V" => cmd_version(&raw[1..]),
        "pty-stdio" => match cmd_pty_stdio(&raw[1..]) {
            Ok(code) => code,
            Err(err) => {
                eprintln!("riffet-mux pty-stdio: {}", err);
                1
            }
        },
        "log-grep" => match log_grep::run(&raw[1..]) {
            Ok(()) => 0,
            Err(err) => {
                eprintln!("riffet-mux log-grep: {}", err);
                1
            }
        },
        other => {
            eprintln!("riffet-mux (windows): unsupported subcommand '{}'", other);
            2
        }
    }
}

fn cmd_version(args: &[String]) -> i32 {
    let as_json = args.iter().any(|a| a == "--json");
    if as_json {
        println!(
            "{}",
            json!({
                "version": MUX_VERSION,
                "vt": VT_VERSION,
                "protocol": PROTOCOL_VERSION,
                "buildHash": MUX_BUILD_HASH,
                "backend": "conpty",
            })
        );
    } else {
        println!(
            "riffet-mux {} (vt {}, proto {}, build {}, conpty)",
            MUX_VERSION, VT_VERSION, PROTOCOL_VERSION, MUX_BUILD_HASH
        );
    }
    0
}

fn cmd_pty_stdio(args: &[String]) -> io::Result<i32> {
    if args.len() < 3 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected: <shell> <cols> <rows> [--ctrl-pipe <pipe>] [-- <args...>]",
        ));
    }
    let command = &args[0];
    let cols: u16 = args[1]
        .parse()
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid cols"))?;
    let rows: u16 = args[2]
        .parse()
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "invalid rows"))?;

    let mut ctrl_pipe: Option<String> = None;
    let mut spawn_args: Vec<String> = Vec::new();
    let mut i = 3;
    while i < args.len() {
        if args[i] == "--" {
            spawn_args.extend_from_slice(&args[i + 1..]);
            break;
        }
        if args[i] == "--ctrl-pipe" {
            if i + 1 >= args.len() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "--ctrl-pipe requires a pipe path",
                ));
            }
            ctrl_pipe = Some(args[i + 1].clone());
            i += 2;
            continue;
        }
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("unexpected argument: {}", args[i]),
        ));
    }

    let spawned = spawn_conpty(command, &spawn_args, None, cols, rows)?;
    let control = spawned.control.clone();
    let writer = spawned.writer;
    let reader = spawned.reader;

    // Control pipe thread: 4-byte LE (cols, rows) resize frames; EOF kills the ConPTY tree.
    if let Some(pipe_path) = ctrl_pipe {
        let ctrl_ctl = control.clone();
        thread::spawn(move || {
            let mut file_opt = None;
            for attempt in 0..20 {
                match OpenOptions::new().read(true).open(&pipe_path) {
                    Ok(f) => {
                        file_opt = Some(f);
                        break;
                    }
                    Err(_) => {
                        if attempt + 1 < 20 {
                            thread::sleep(Duration::from_millis(25));
                        }
                    }
                }
            }
            let mut file = match file_opt {
                Some(f) => f,
                None => {
                    ctrl_ctl.terminate();
                    return;
                }
            };
            let mut frame = [0u8; 4];
            loop {
                match file.read_exact(&mut frame) {
                    Ok(()) => {
                        let new_cols = u16::from_le_bytes([frame[0], frame[1]]);
                        let new_rows = u16::from_le_bytes([frame[2], frame[3]]);
                        let _ = ctrl_ctl.resize(new_cols, new_rows);
                    }
                    Err(_) => {
                        // Control pipe closed (client disconnected or parent died): reap child tree.
                        ctrl_ctl.terminate();
                        return;
                    }
                }
            }
        });
    }

    // Output pump: ConPTY output pipe -> stdout with immediate flush for 0ms interactive latency.
    let out_thread = thread::spawn(move || {
        let mut stdout = io::stdout().lock();
        let mut buf = [0u8; 16384];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if stdout.write_all(&buf[..n]).is_err() {
                        break;
                    }
                    let _ = stdout.flush();
                }
                Err(_) => break,
            }
        }
    });

    // Input pump: stdin -> ConPTY input pipe (detached so child exit never blocks on stdin).
    thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        let mut buf = [0u8; 4096];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) => {
                    writer.close();
                    break;
                }
                Ok(n) => {
                    if writer.write_all(&buf[..n]).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    let exit_code = control.wait().unwrap_or(1);
    control.close_console();
    let _ = out_thread.join();
    Ok(exit_code)
}
