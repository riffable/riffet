use riffet_mux::protocol::{Frame, MuxClient, KIND_EVT_JSON, KIND_EVT_OUTPUT, KIND_RES_JSON};
use serde_json::json;
use std::fs;
use std::io::{BufRead, BufReader};
use std::net::Shutdown;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn bin_path() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_riffet-mux"))
}

struct TempMuxDir {
    path: PathBuf,
}

impl TempMuxDir {
    fn new(name: &str) -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        // Keep path short for macOS sockaddr_un.sun_path (104-byte limit)
        let dir = PathBuf::from(format!("/tmp/rmx-{}-{}-{}", name, std::process::id(), n));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self { path: dir }
    }
}

impl Drop for TempMuxDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

struct SpawnedHost {
    child: Child,
    pid: u32,
    sock: PathBuf,
}

impl SpawnedHost {
    fn start(dir: &Path, id: &str, dead_retention_ms: u64) -> Self {
        let sock_dir = dir.join("sockets");
        let state_dir = dir.join("state");
        let sock = sock_dir.join(format!("{id}.sock"));

        let mut child = Command::new(bin_path())
            .args([
                "serve",
                "--socket",
                sock.to_str().unwrap(),
                "--state-dir",
                state_dir.to_str().unwrap(),
                "--terminal-id",
                id,
                "--dead-retention-ms",
                &dead_retention_ms.to_string(),
            ])
            .env("HOST_LEAK_VAR", "MUST_NOT_LEAK_TO_PTY_CHILD")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn riffet-mux serve");

        let stdout = child.stdout.take().expect("stdout pipe");
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line).expect("read READY line");
        if !line.starts_with("READY ") {
            let mut err_buf = String::new();
            if let Some(mut se) = child.stderr.take() {
                use std::io::Read;
                let _ = se.read_to_string(&mut err_buf);
            }
            panic!(
                "expected READY <pid> for sock {}, got stdout={:?}, stderr={:?}",
                sock.display(),
                line,
                err_buf
            );
        }
        let pid: u32 = line
            .trim()
            .strip_prefix("READY ")
            .unwrap()
            .parse()
            .expect("parse READY pid");

        Self { child, pid, sock }
    }
}

impl Drop for SpawnedHost {
    fn drop(&mut self) {
        unsafe {
            libc::kill(self.pid as libc::pid_t, libc::SIGTERM);
        }
        let _ = self.child.wait();
    }
}

fn wait_for_text(client: &mut MuxClient, needle: &str, timeout: Duration) -> String {
    let deadline = Instant::now() + timeout;
    loop {
        let res = client
            .request_json(&json!({ "op": "read_text", "mode": "plain_trimmed" }))
            .expect("read_text");
        let text = res["text"].as_str().unwrap_or("").to_string();
        if text.contains(needle) {
            return text;
        }
        if Instant::now() >= deadline {
            panic!("timed out waiting for {:?}; last text:\n{}", needle, text);
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn integration_lifecycle_perms_idempotent_create_reconnect_and_cli() {
    let tmp = TempMuxDir::new("lifecycle");
    let host = SpawnedHost::start(&tmp.path, "term-1", 60_000);

    // Check socket dir 0700 and socket file 0600 permissions
    let dir_mode = fs::metadata(host.sock.parent().unwrap())
        .unwrap()
        .permissions()
        .mode()
        & 0o777;
    let sock_mode = fs::metadata(&host.sock).unwrap().permissions().mode() & 0o777;
    assert_eq!(dir_mode, 0o700, "socket parent dir must be 0700");
    assert_eq!(sock_mode, 0o600, "socket file must be 0600");

    let mut c1 = MuxClient::connect(&host.sock).expect("connect c1");
    let hello = c1.request_json(&json!({ "op": "hello" })).unwrap();
    assert_eq!(hello["ok"], true);
    assert_eq!(hello["protocolVersion"], 1);
    assert_eq!(hello["vtVersion"], "1.0.2");

    // Idempotent create
    let create1 = c1
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", "echo FIRST_READY; cat"],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    assert_eq!(create1["ok"], true);
    assert_eq!(create1["alreadyCreated"], false);
    let pty_pid = create1["pid"].as_u64().unwrap();

    let create2 = c1
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", "echo SHOULD_NOT_RUN"],
            "env": { "PATH": "/usr/bin:/bin" }
        }))
        .unwrap();
    assert_eq!(create2["ok"], true);
    assert_eq!(create2["alreadyCreated"], true);
    assert_eq!(create2["pid"].as_u64().unwrap(), pty_pid);

    wait_for_text(&mut c1, "FIRST_READY", Duration::from_secs(5));

    // Metadata set/get
    let _ = c1
        .request_json(&json!({ "op": "set_meta", "meta": { "tag": "alpha" } }))
        .unwrap();
    let meta = c1.request_json(&json!({ "op": "get_meta" })).unwrap();
    assert_eq!(meta["meta"]["tag"], "alpha");

    // Subscribe, verify RES_BYTES seed, send input, verify monotonic seq + 1 EVT_OUTPUT
    let (sub_meta, seed) = c1
        .request_bytes(&json!({ "op": "subscribe", "maxScrollbackRows": 50 }))
        .unwrap();
    assert_eq!(sub_meta["ok"], true);
    let base_seq = sub_meta["seq"].as_u64().unwrap();
    assert!(String::from_utf8_lossy(&seed).contains("FIRST_READY"));

    c1.send_input(b"ECHO_ONE\n", true).unwrap();
    let mut got_echo = String::new();
    let mut expected_seq = base_seq + 1;
    c1.stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    while !got_echo.contains("ECHO_ONE") {
        let frame = c1.read_frame().expect("read subscribed frame");
        if frame.kind == KIND_EVT_OUTPUT {
            let (seq, _rev, _mono, raw) = frame.decode_evt_output().unwrap();
            assert_eq!(seq, expected_seq, "EVT_OUTPUT seq must strictly increment");
            expected_seq += 1;
            got_echo.push_str(&String::from_utf8_lossy(raw));
        }
    }

    // Disconnect c1; host & child must survive
    drop(c1);

    // Reconnect c2 and verify seed contains prior output + live continuation works
    let mut c2 = MuxClient::connect(&host.sock).expect("connect c2");
    let (_m2, seed2) = c2
        .request_bytes(&json!({ "op": "subscribe", "maxScrollbackRows": 50 }))
        .unwrap();
    let s2 = String::from_utf8_lossy(&seed2);
    assert!(s2.contains("FIRST_READY"));
    assert!(s2.contains("ECHO_ONE"));

    // Verify CLI subcommands: list & capture
    let list_out = Command::new(bin_path())
        .args(["list", "--socket-dir", host.sock.parent().unwrap().to_str().unwrap()])
        .output()
        .expect("run list");
    assert!(list_out.status.success());
    let list_stdout = String::from_utf8_lossy(&list_out.stdout);
    assert!(list_stdout.contains("term-1"), "list output:\n{list_stdout}");

    let cap_out = Command::new(bin_path())
        .args(["capture", "--socket", host.sock.to_str().unwrap()])
        .output()
        .expect("run capture");
    assert!(cap_out.status.success());
    let cap_stdout = String::from_utf8_lossy(&cap_out.stdout);
    assert!(cap_stdout.contains("ECHO_ONE"), "capture output:\n{cap_stdout}");

    // Kill and ack_destroy
    let kill_res = c2
        .request_json(&json!({ "op": "kill", "graceMs": 1000 }))
        .unwrap();
    assert_eq!(kill_res["ok"], true);
    assert_eq!(kill_res["paneDead"], true);
    let _ = c2.request_json(&json!({ "op": "ack_destroy" })).unwrap();
}

#[test]
fn integration_env_isolation_and_secret_env_not_in_ps() {
    let tmp = TempMuxDir::new("env-iso");
    let host = SpawnedHost::start(&tmp.path, "env-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    let secret_val = "ULTRA_SECRET_VALUE_99182736";
    let res = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", "echo VIS=$VISIBLE_OK SEC=$MY_SECRET LEAK=${HOST_LEAK_VAR:-NONE}; sleep 10"],
            "env": {
                "PATH": "/usr/bin:/bin",
                "TERM": "xterm-256color",
                "VISIBLE_OK": "yes42"
            },
            "secretEnv": {
                "MY_SECRET": secret_val
            }
        }))
        .unwrap();
    assert_eq!(res["ok"], true);

    let text = wait_for_text(&mut client, "LEAK=NONE", Duration::from_secs(5));
    assert!(text.contains("VIS=yes42"), "child missing env:\n{text}");
    assert!(
        text.contains(&format!("SEC={secret_val}")),
        "child missing secretEnv:\n{text}"
    );
    assert!(
        !text.contains("MUST_NOT_LEAK_TO_PTY_CHILD"),
        "host env leaked into PTY child:\n{text}"
    );

    // Confirm riffet-mux daemon's own command line & env in `ps` NEVER contain the secret
    let ps_out = Command::new("ps")
        .args(["eww", "-p", &host.pid.to_string()])
        .output()
        .expect("run ps eww");
    let ps_text = String::from_utf8_lossy(&ps_out.stdout);
    assert!(
        !ps_text.contains(secret_val),
        "secretEnv leaked into mux daemon ps output!"
    );

    let _ = client.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_exit_retention_exit_code_and_pgrp_cleanup() {
    // 1. Exit code 42 + final output drain + retention until ack_destroy
    {
        let tmp = TempMuxDir::new("exit-code");
        let host = SpawnedHost::start(&tmp.path, "exit-term", 30_000);
        let mut client = MuxClient::connect(&host.sock).unwrap();

        let _ = client.request_bytes(&json!({ "op": "subscribe" })).unwrap();
        let _ = client
            .request_json(&json!({
                "op": "create",
                "cols": 80,
                "rows": 24,
                "cwd": "/tmp",
                "command": "/bin/sh",
                "args": ["-c", "echo FINAL_BEFORE_EXIT; exit 42"],
                "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
            }))
            .unwrap();

        client
            .stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let exit_evt = loop {
            let f = client.read_frame().expect("read exit event");
            if f.kind == KIND_EVT_JSON {
                let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
                if v["event"] == "exit" {
                    break v;
                }
            }
        };
        assert_eq!(exit_evt["exitCode"], 42);

        // Final output & surface_frame must still be retained while dead
        let frame_res = client
            .request_json(&json!({ "op": "surface_frame" }))
            .unwrap();
        assert_eq!(frame_res["frame"]["paneDead"], true);
        let joined = client
            .request_json(&json!({ "op": "read_text", "mode": "plain_trimmed" }))
            .unwrap();
        assert!(joined["text"]
            .as_str()
            .unwrap()
            .contains("FINAL_BEFORE_EXIT"));

        // ack_destroy cleanly exits daemon and removes socket file
        let ack = client
            .request_json(&json!({ "op": "ack_destroy" }))
            .unwrap();
        assert_eq!(ack["ok"], true);
        drop(client);

        let deadline = Instant::now() + Duration::from_secs(3);
        while host.sock.exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!host.sock.exists(), "socket file must be removed after ack_destroy");
    }

    // 2. Process group cleanup: grandchild spawned by shell must die on kill(graceMs)
    {
        let tmp = TempMuxDir::new("pgrp-kill");
        let host = SpawnedHost::start(&tmp.path, "pgrp-term", 30_000);
        let mut client = MuxClient::connect(&host.sock).unwrap();
        let pidfile = tmp.path.join("grandchild.pid");

        let cmd = format!(
            "sleep 60 & echo $! > {}; echo GRANDCHILD_READY; wait",
            pidfile.display()
        );
        let _ = client
            .request_json(&json!({
                "op": "create",
                "cols": 80,
                "rows": 24,
                "cwd": "/tmp",
                "command": "/bin/sh",
                "args": ["-c", cmd],
                "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
            }))
            .unwrap();

        wait_for_text(&mut client, "GRANDCHILD_READY", Duration::from_secs(5));
        let gc_pid: libc::pid_t = fs::read_to_string(&pidfile)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert_eq!(unsafe { libc::kill(gc_pid, 0) }, 0, "grandchild should be alive");

        let kill_res = client
            .request_json(&json!({ "op": "kill", "graceMs": 500 }))
            .unwrap();
        assert_eq!(kill_res["ok"], true);
        assert_eq!(kill_res["paneDead"], true);
        assert!(kill_res["signal"].as_i64().is_some());

        // Give OS a brief moment to finish reaping grandchild
        let deadline = Instant::now() + Duration::from_secs(2);
        while unsafe { libc::kill(gc_pid, 0) } == 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_ne!(
            unsafe { libc::kill(gc_pid, 0) },
            0,
            "grandchild pid {} must be killed with process group",
            gc_pid
        );

        let _ = client.request_json(&json!({ "op": "ack_destroy" }));
    }
}

#[test]
fn integration_pty_unique_query_replies_with_multiple_viewers() {
    let tmp = TempMuxDir::new("query-reply");
    let host = SpawnedHost::start(&tmp.path, "query-term", 30_000);

    // Attach TWO viewers before starting the child to verify only the host replies once!
    let mut v1 = MuxClient::connect(&host.sock).unwrap();
    let mut v2 = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
stty raw -echo
printf '\033[4;9H\033[6n'
dd bs=1 count=6 2>/dev/null | od -An -tx1 | tr -d ' \n'
printf '\r\n'
printf '\033[c'
dd bs=1 count=9 2>/dev/null | od -An -tx1 | tr -d ' \n'
printf '\r\n'
printf '\033]10;?\007'
dd bs=1 count=24 2>/dev/null | od -An -tx1 | tr -d ' \n'
printf '\r\n'
printf '\033]11;?\007'
dd bs=1 count=24 2>/dev/null | od -An -tx1 | tr -d ' \n'
printf '\r\n'
printf 'QUERY_DONE\r\n'
"#;

    let _ = v1
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" },
            "foreground": "#112233",
            "background": "#445566"
        }))
        .unwrap();

    let _ = v1.request_bytes(&json!({ "op": "subscribe" })).unwrap();
    let _ = v2.request_bytes(&json!({ "op": "subscribe" })).unwrap();

    let text = wait_for_text(&mut v1, "QUERY_DONE", Duration::from_secs(5));
    // DSR 6n: "\x1b[4;9R" = 1b 5b 34 3b 39 52
    assert!(
        text.contains("1b5b343b3952"),
        "expected DSR 6n reply 1b5b343b3952, got:\n{text}"
    );
    // DA1: "\x1b[?62;22c" = 1b 5b 3f 36 32 3b 32 32 63
    assert!(
        text.contains("1b5b3f36323b323263"),
        "expected DA1 reply 1b5b3f36323b323263, got:\n{text}"
    );
    // OSC 10: "\x1b]10;rgb:1111/2222/3333\x07"
    let osc10_hex = b"\x1b]10;rgb:1111/2222/3333\x07"
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect::<String>();
    assert!(
        text.contains(&osc10_hex),
        "expected OSC 10 reply {osc10_hex}, got:\n{text}"
    );
    // OSC 11: "\x1b]11;rgb:4444/5555/6666\x07"
    let osc11_hex = b"\x1b]11;rgb:4444/5555/6666\x07"
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect::<String>();
    assert!(
        text.contains(&osc11_hex),
        "expected OSC 11 reply {osc11_hex}, got:\n{text}"
    );

    let _ = v1.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_half_close_eof_does_not_drop_frames_and_status_created_at() {
    let before_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;

    let tmp = TempMuxDir::new("half-eof");
    let host = SpawnedHost::start(&tmp.path, "eof-term", 30_000);

    // 1. Send `status` frame and IMMEDIATELY half-close write end (Shutdown::Write).
    //    Server must drain the frame, enqueue the response, flush it, and NOT drop the frame on EOF!
    {
        let mut c = MuxClient::connect(&host.sock).unwrap();
        c.stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let req_id = c.alloc_req_id();
        c.send_frame(&Frame::req_json(req_id, &json!({ "op": "status" })))
            .unwrap();
        c.stream.shutdown(Shutdown::Write).unwrap();

        let resp_frame = c
            .read_frame()
            .expect("must receive status response after immediate Shutdown::Write");
        assert_eq!(resp_frame.kind, KIND_RES_JSON);
        assert_eq!(resp_frame.req_id, req_id);
        let st: serde_json::Value = serde_json::from_slice(&resp_frame.payload).unwrap();
        assert_eq!(st["ok"], true);
        assert_eq!(st["created"], false);
        let created_at = st["createdAt"]
            .as_u64()
            .expect("status must include numeric createdAt");
        let after_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        assert!(
            created_at >= before_ms.saturating_sub(1000) && created_at <= after_ms + 1000,
            "unexpected createdAt {created_at} outside [{before_ms}, {after_ms}]"
        );
    }

    // 2. Create terminal, verify status.createdAt updates & subscribe reports inGround
    let mut c2 = MuxClient::connect(&host.sock).unwrap();
    let _ = c2
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", "echo READY; sleep 30"],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    wait_for_text(&mut c2, "READY", Duration::from_secs(5));

    let st_after = c2.request_json(&json!({ "op": "status" })).unwrap();
    assert_eq!(st_after["created"], true);
    let pty_created_at = st_after["createdAt"].as_u64().unwrap();
    assert!(pty_created_at >= before_ms.saturating_sub(1000));

    let (sub_meta, _seed) = c2.request_bytes(&json!({ "op": "subscribe" })).unwrap();
    assert_eq!(sub_meta["inGround"], true);

    let _ = c2
        .request_json(&json!({ "op": "kill", "graceMs": 999_999 }))
        .unwrap();
    drop(c2);

    // 3. Send `ack_destroy` and IMMEDIATELY half-close write end (Shutdown::Write).
    //    Server must process ack_destroy, reply ok: true, and exit cleanly removing the socket.
    {
        let mut c3 = MuxClient::connect(&host.sock).unwrap();
        c3.stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let req_id = c3.alloc_req_id();
        c3.send_frame(&Frame::req_json(req_id, &json!({ "op": "ack_destroy" })))
            .unwrap();
        c3.stream.shutdown(Shutdown::Write).unwrap();

        let resp_frame = c3
            .read_frame()
            .expect("must receive ack_destroy response after immediate Shutdown::Write");
        assert_eq!(resp_frame.kind, KIND_RES_JSON);
        assert_eq!(resp_frame.req_id, req_id);
        let resp: serde_json::Value = serde_json::from_slice(&resp_frame.payload).unwrap();
        assert_eq!(resp["ok"], true);
    }

    let deadline = Instant::now() + Duration::from_secs(3);
    while host.sock.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(
        !host.sock.exists(),
        "daemon must process ack_destroy and remove socket even after immediate Shutdown::Write"
    );
}

#[test]
fn integration_set_appearance_reset_restores_defaults() {
    let tmp = TempMuxDir::new("app-reset");
    let host = SpawnedHost::start(&tmp.path, "app-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
stty raw -echo
printf 'READY_1\r\n'
read _line
printf '\033]10;?\007'
dd bs=1 count=24 2>/dev/null | od -An -tx1 | tr -d ' \n'
printf '\r\n'
printf '\033]11;?\007'
dd bs=1 count=24 2>/dev/null | od -An -tx1 | tr -d ' \n'
printf '\r\n'
printf '\033[?996n'
dd bs=1 count=9 2>/dev/null | od -An -tx1 | tr -d ' \n'
printf '\r\n'
printf 'AFTER_RESET_DONE\r\n'
"#;

    let _ = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" },
            "foreground": "#112233",
            "background": "#445566",
            "scheme": "light"
        }))
        .unwrap();

    wait_for_text(&mut client, "READY_1", Duration::from_secs(5));

    // Reset appearance back to defaults before triggering queries
    let reset_res = client
        .request_json(&json!({ "op": "set_appearance", "reset": true }))
        .unwrap();
    assert_eq!(reset_res["ok"], true);

    client.send_input(b"\n", true).unwrap();
    let text = wait_for_text(&mut client, "AFTER_RESET_DONE", Duration::from_secs(5));

    let default_osc10_hex = b"\x1b]10;rgb:e5e5/e7e7/ebeb\x07"
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect::<String>();
    let default_osc11_hex = b"\x1b]11;rgb:0b0b/0e0e/1414\x07"
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect::<String>();
    let default_dark_hex = b"\x1b[?997;1n"
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect::<String>();

    assert!(
        text.contains(&default_osc10_hex),
        "expected default OSC 10 {default_osc10_hex}, got:\n{text}"
    );
    assert!(
        text.contains(&default_osc11_hex),
        "expected default OSC 11 {default_osc11_hex}, got:\n{text}"
    );
    assert!(
        text.contains(&default_dark_hex),
        "expected default dark scheme {default_dark_hex}, got:\n{text}"
    );

    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}
