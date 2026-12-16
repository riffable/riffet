use riffet_mux::protocol::{
    Frame, MuxClient, KIND_EVT_JSON, KIND_EVT_OUTPUT, KIND_INPUT_BYTES, KIND_RES_JSON,
};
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
        Self::start_with_uncreated_ttl(dir, id, dead_retention_ms, None)
    }

    fn start_with_uncreated_ttl(
        dir: &Path,
        id: &str,
        dead_retention_ms: u64,
        uncreated_ttl_ms: Option<u64>,
    ) -> Self {
        Self::start_with_opts(dir, id, dead_retention_ms, uncreated_ttl_ms, None)
    }

    fn start_with_opts(
        dir: &Path,
        id: &str,
        dead_retention_ms: u64,
        uncreated_ttl_ms: Option<u64>,
        cgroup_root: Option<&Path>,
    ) -> Self {
        let sock_dir = dir.join("sockets");
        let state_dir = dir.join("state");
        let sock = sock_dir.join(format!("{id}.sock"));

        let mut args = vec![
            "serve".to_string(),
            "--socket".to_string(),
            sock.to_str().unwrap().to_string(),
            "--state-dir".to_string(),
            state_dir.to_str().unwrap().to_string(),
            "--terminal-id".to_string(),
            id.to_string(),
            "--dead-retention-ms".to_string(),
            dead_retention_ms.to_string(),
        ];
        if let Some(ttl) = uncreated_ttl_ms {
            args.push("--uncreated-ttl-ms".to_string());
            args.push(ttl.to_string());
        }
        if let Some(cg) = cgroup_root {
            args.push("--cgroup-root".to_string());
            args.push(cg.to_str().unwrap().to_string());
        }

        let mut child = Command::new(bin_path())
            .args(&args)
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

#[test]
fn integration_nonblocking_kill_escalates_without_stalling_other_clients() {
    let tmp = TempMuxDir::new("nb-kill");
    let host = SpawnedHost::start(&tmp.path, "nb-kill-term", 30_000);

    let mut c1 = MuxClient::connect(&host.sock).unwrap();
    let mut c2 = MuxClient::connect(&host.sock).unwrap();

    let _ = c1
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", "trap '' TERM; echo TRAP_READY; sleep 30"],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();

    wait_for_text(&mut c1, "TRAP_READY", Duration::from_secs(5));

    let early_ack = c2.request_json(&json!({ "op": "ack_destroy" })).unwrap();
    assert_eq!(early_ack["code"], "MUX_EXIT_UNCONFIRMED");
    assert!(host.sock.exists());

    // Initiate kill(SIGTERM, graceMs: 1200) on connection A without waiting yet
    let kill_started = Instant::now();
    let kill_req_id = c1.alloc_req_id();
    c1.send_frame(&Frame::req_json(
        kill_req_id,
        &json!({ "op": "kill", "signal": "SIGTERM", "graceMs": 1200 }),
    ))
    .unwrap();

    // Give the host a brief moment to enter Grace stage, then query status on connection B
    std::thread::sleep(Duration::from_millis(60));
    let t_status = Instant::now();
    let st = c2.request_json(&json!({ "op": "status" })).unwrap();
    let status_latency = t_status.elapsed();
    assert_eq!(st["ok"], true);
    assert!(
        status_latency < Duration::from_millis(150),
        "status RPC on connection B stalled during kill grace: {:?}",
        status_latency
    );
    assert_eq!(
        st["alive"], true,
        "child trapping SIGTERM should still be alive during grace window"
    );

    // Wait for connection A's kill response (must escalate to SIGKILL after grace)
    c1.stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let kill_resp = loop {
        let f = c1.read_frame().expect("read kill response on c1");
        if f.req_id == kill_req_id {
            assert_eq!(f.kind, KIND_RES_JSON);
            break serde_json::from_slice::<serde_json::Value>(&f.payload).unwrap();
        }
    };
    let kill_elapsed = kill_started.elapsed();
    assert_eq!(kill_resp["ok"], true);
    assert_eq!(kill_resp["paneDead"], true);
    assert_eq!(kill_resp["signal"], libc::SIGKILL);
    assert_eq!(kill_resp["exitConfirmed"], true);
    assert!(
        kill_elapsed >= Duration::from_millis(1000),
        "kill should have waited for grace window before SIGKILL, elapsed={:?}",
        kill_elapsed
    );

    let _ = c2.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_dual_lane_backpressure_survives_and_keeps_control_alive() {
    let tmp = TempMuxDir::new("backpressure");
    let host = SpawnedHost::start(&tmp.path, "bp-term", 30_000);

    let mut probe = MuxClient::connect(&host.sock).unwrap();
    let mut slow = MuxClient::connect(&host.sock).unwrap();

    let _ = probe
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", "yes 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();

    // Slow client subscribes and intentionally stops reading so output queue overflows > 4 MiB
    let (sub_meta, _seed) = slow
        .request_bytes(&json!({ "op": "subscribe", "wantSeed": true }))
        .unwrap();
    assert_eq!(sub_meta["ok"], true);

    // Wait until host records at least 1 output drop on the slow client
    let drop_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let st = probe.request_json(&json!({ "op": "status" })).unwrap();
        if st["outputDrops"].as_u64().unwrap_or(0) >= 1 {
            break;
        }
        if Instant::now() >= drop_deadline {
            panic!("timed out waiting for output backpressure drop; status={st}");
        }
        std::thread::sleep(Duration::from_millis(30));
    }

    // On the EXACT SAME slow connection, send status RPC and Ctrl+C input, then drain frames
    let status_req_id = slow.alloc_req_id();
    slow.send_frame(&Frame::req_json(status_req_id, &json!({ "op": "status" })))
        .unwrap();
    let ctrlc_req_id = slow.alloc_req_id();
    slow.send_frame(&Frame::new(KIND_INPUT_BYTES, ctrlc_req_id, vec![0x03]))
        .unwrap();

    slow.stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let mut saw_output_lagged = false;
    let mut saw_status_ok = false;
    let mut saw_ctrlc_ok = false;

    while !(saw_output_lagged && saw_status_ok && saw_ctrlc_ok) {
        let f = slow
            .read_frame()
            .expect("slow client connection must stay alive after output backpressure");
        if f.kind == KIND_EVT_JSON {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            if v["event"] == "output_lagged" {
                assert!(
                    v["droppedBytes"].as_u64().unwrap_or(0) > 0,
                    "output_lagged must report droppedBytes > 0: {v}"
                );
                assert!(v["seq"].as_u64().unwrap_or(0) > 0);
                saw_output_lagged = true;
            }
        } else if f.kind == KIND_RES_JSON && f.req_id == status_req_id {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            assert_eq!(v["ok"], true);
            assert!(v["outputDrops"].as_u64().unwrap_or(0) >= 1);
            saw_status_ok = true;
        } else if f.kind == KIND_RES_JSON && f.req_id == ctrlc_req_id {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            assert_eq!(v["ok"], true);
            saw_ctrlc_ok = true;
        }
    }

    // Verify Ctrl+C actually stopped `yes`
    let exit_deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let st = slow.request_json(&json!({ "op": "status" })).unwrap();
        if st["paneDead"] == true {
            break;
        }
        if Instant::now() >= exit_deadline {
            panic!("Ctrl+C on slow connection did not terminate child; status={st}");
        }
        std::thread::sleep(Duration::from_millis(30));
    }

    let _ = slow.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_idle_zero_busy_wakeups() {
    let tmp = TempMuxDir::new("idle-wake");
    let host = SpawnedHost::start(&tmp.path, "idle-term", 30_000);

    let mut c1 = MuxClient::connect(&host.sock).unwrap();
    let _ = c1
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", "echo IDLE_READY; exec sleep 30"],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();

    wait_for_text(&mut c1, "IDLE_READY", Duration::from_secs(5));

    // Allow initial 300ms + 600ms backoff probes to settle before measuring
    std::thread::sleep(Duration::from_millis(1100));

    let m1 = c1.request_json(&json!({ "op": "metrics" })).unwrap();
    assert_eq!(m1["ok"], true);
    for key in [
        "memoryUsageBytes",
        "vtProcessingError",
        "cursorAtPrompt",
        "ptyWriteQueueBytes",
        "outputDrops",
        "pollWakeups",
        "subscribers",
        "clients",
        "uptimeMs",
        "outputSeq",
        "outputRevision",
        "quietMs",
    ] {
        assert!(m1.get(key).is_some(), "metrics missing field {key}: {m1}");
    }
    let w1 = m1["pollWakeups"].as_u64().unwrap();

    // Close all connections and stay silent for 1.5s
    drop(c1);
    std::thread::sleep(Duration::from_millis(1500));

    let mut c2 = MuxClient::connect(&host.sock).unwrap();
    let m2 = c2.request_json(&json!({ "op": "metrics" })).unwrap();
    let w2 = m2["pollWakeups"].as_u64().unwrap();
    let delta = w2.saturating_sub(w1);
    assert!(
        delta <= 5,
        "expected minimal pollWakeups during 1.5s idle window (no 250ms busy loop), got delta={delta} (w1={w1}, w2={w2})"
    );

    let _ = c2.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = c2.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_uncreated_orphan_ttl_exits_and_cleans_socket() {
    let tmp = TempMuxDir::new("orphan-ttl");
    let mut host = SpawnedHost::start_with_uncreated_ttl(&tmp.path, "orphan-term", 30_000, Some(200));

    let mut lock_os = host.sock.as_os_str().to_os_string();
    lock_os.push(".lock");
    let lock_path = PathBuf::from(lock_os);

    let deadline = Instant::now() + Duration::from_secs(1);
    let status = loop {
        if let Some(st) = host.child.try_wait().expect("try_wait orphan daemon") {
            break st;
        }
        if Instant::now() >= deadline {
            panic!("uncreated daemon did not exit within 1s (ttl=200ms)");
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(
        status.success(),
        "uncreated orphan daemon should exit cleanly, got {:?}",
        status
    );
    assert!(
        !host.sock.exists(),
        "socket must be cleaned up after uncreated TTL exit"
    );
    assert!(
        !lock_path.exists(),
        "lock file must be cleaned up after uncreated TTL exit"
    );
}

#[test]
fn integration_pixel_geometry_sync_on_create_and_resize() {
    let tmp = TempMuxDir::new("pixel-geom");
    let host = SpawnedHost::start(&tmp.path, "px-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    // Verify new hello capabilities
    let hello = client.request_json(&json!({ "op": "hello" })).unwrap();
    let caps: Vec<&str> = hello["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    for required in ["dual_lane_backpressure", "nonblocking_kill", "metrics"] {
        assert!(
            caps.contains(&required),
            "hello.capabilities missing {required}: {caps:?}"
        );
    }

    let python = std::env::var("PATH")
        .unwrap_or_else(|_| "/usr/bin:/bin".to_string())
        .split(':')
        .map(|d| Path::new(d).join("python3"))
        .find(|p| p.is_file())
        .expect("python3 must be available in PATH for TIOCGWINSZ test");

    let py_script = r#"
import fcntl, struct, sys, termios
def report(tag):
    r, c, x, y = struct.unpack('HHHH', fcntl.ioctl(0, termios.TIOCGWINSZ, b'\x00' * 8))
    print(f'{tag}={r}x{c}:{x}x{y}', flush=True)
report('INIT')
sys.stdin.readline()
report('AFTER')
"#;

    let create_res = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cellWidthPx": 9,
            "cellHeightPx": 18,
            "cwd": "/tmp",
            "command": python.to_str().unwrap(),
            "args": ["-c", py_script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    assert_eq!(create_res["ok"], true);

    let init_text = wait_for_text(&mut client, "INIT=24x80:720x432", Duration::from_secs(5));
    assert!(init_text.contains("INIT=24x80:720x432"));

    // Verify subscribe meta exposes continuationOverflow
    let (sub_meta, _seed) = client
        .request_bytes(&json!({ "op": "subscribe", "wantSeed": true }))
        .unwrap();
    assert_eq!(sub_meta["continuationOverflow"], false);

    // Resize with explicit cell pixel dimensions: 90*10=900, 30*20=600
    let resize_res = client
        .request_json(&json!({
            "op": "resize",
            "cols": 90,
            "rows": 30,
            "cellWidthPx": 10,
            "cellHeightPx": 20
        }))
        .unwrap();
    assert_eq!(resize_res["ok"], true);

    client.send_input(b"\n", true).unwrap();
    let after_text = wait_for_text(&mut client, "AFTER=30x90:900x600", Duration::from_secs(5));
    assert!(after_text.contains("AFTER=30x90:900x600"));

    // Verify incremental fields on status
    let st = client.request_json(&json!({ "op": "status" })).unwrap();
    assert_eq!(st["ok"], true);
    for key in [
        "memoryUsageBytes",
        "vtProcessingError",
        "cursorAtPrompt",
        "ptyWriteQueueBytes",
        "outputDrops",
        "pollWakeups",
    ] {
        assert!(st.get(key).is_some(), "status missing field {key}: {st}");
    }

    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_surface_frame_since_revision_delta_overscan_and_rich_profile() {
    let tmp = TempMuxDir::new("surface-delta");
    let host = SpawnedHost::start(&tmp.path, "surf-term", 30_000);
    let mut c1 = MuxClient::connect(&host.sock).unwrap();
    let mut c2 = MuxClient::connect(&host.sock).unwrap();

    // Verify all M2-C hello.capabilities
    let hello = c1.request_json(&json!({ "op": "hello" })).unwrap();
    let caps: Vec<&str> = hello["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    for required in [
        "surface_delta",
        "surface_watch",
        "surface_overscan",
        "scrollback_paging",
        "search",
        "mouse_encode",
        "command_blocks",
        "modern_events",
        "sync_paced_stream",
        "capability_profiles",
    ] {
        assert!(
            caps.contains(&required),
            "hello.capabilities missing {required}: {caps:?}"
        );
    }

    let script = r#"
stty raw -echo
i=0
while [ $i -lt 30 ]; do
    printf 'HIST_LINE_%02d\r\n' "$i"
    i=$((i + 1))
done
printf 'INITIAL_DONE\r\n'
read _line
printf '\033[2;1H\033[2KDELTA_ROW_TWO'
printf '\033[24;1H'
read _line2
"#;

    let create_res = c1
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" },
            "capabilityProfile": "rich",
            "kittyImageStorageLimit": 8388608
        }))
        .unwrap();
    assert_eq!(create_res["ok"], true);

    wait_for_text(&mut c1, "INITIAL_DONE", Duration::from_secs(5));

    // 1. Baseline full surface_frame
    let f1 = c1.request_json(&json!({ "op": "surface_frame" })).unwrap();
    assert_eq!(f1["ok"], true);
    assert_eq!(f1["frame"]["delta"], false);
    assert_eq!(f1["frame"]["rowsData"].as_array().unwrap().len(), 24);
    let rev1 = f1["frame"]["outputRevision"].as_u64().unwrap();

    // 2. sinceRevision == current revision -> unchanged fast path
    let unchanged = c1
        .request_json(&json!({ "op": "surface_frame", "sinceRevision": rev1 }))
        .unwrap();
    assert_eq!(unchanged["ok"], true);
    assert_eq!(unchanged["unchanged"], true);
    assert_eq!(unchanged["outputRevision"], rev1);
    assert!(unchanged.get("frame").is_none());

    // 3. Mutate a single row and request deltaOnly with matching sinceRevision
    c1.send_input(b"\n", true).unwrap();
    wait_for_text(&mut c1, "DELTA_ROW_TWO", Duration::from_secs(5));

    let f2 = c1
        .request_json(&json!({
            "op": "surface_frame",
            "sinceRevision": rev1,
            "deltaOnly": true
        }))
        .unwrap();
    assert_eq!(f2["ok"], true);
    assert_eq!(f2["frame"]["delta"], true, "expected delta frame: {f2}");
    let delta_rows = f2["frame"]["rowsData"].as_array().unwrap();
    assert!(
        !delta_rows.is_empty() && delta_rows.len() < 24,
        "expected partial dirty rows (< 24), got {}",
        delta_rows.len()
    );
    assert!(
        delta_rows
            .iter()
            .any(|r| r["text"].as_str().unwrap_or("").contains("DELTA_ROW_TWO")),
        "delta rows missing DELTA_ROW_TWO: {delta_rows:?}"
    );
    let rev2 = f2["frame"]["outputRevision"].as_u64().unwrap();
    assert!(rev2 > rev1);

    // 4. Multi-client safety: c2 still at stale rev1 requesting deltaOnly must safely fall back to full frame
    let f2_stale = c2
        .request_json(&json!({
            "op": "surface_frame",
            "sinceRevision": rev1,
            "deltaOnly": true
        }))
        .unwrap();
    assert_eq!(f2_stale["ok"], true);
    assert_eq!(
        f2_stale["frame"]["delta"], false,
        "stale client must fall back to full frame"
    );
    assert_eq!(f2_stale["frame"]["rowsData"].as_array().unwrap().len(), 24);

    // 5. overscanAbove includes scrollback rows with negative viewportY
    let f_over = c1
        .request_json(&json!({
            "op": "surface_frame",
            "overscanAbove": 4
        }))
        .unwrap();
    assert_eq!(f_over["ok"], true);
    assert_eq!(f_over["frame"]["overscanAbove"], 4);
    let over_rows = f_over["frame"]["rowsData"].as_array().unwrap();
    assert_eq!(over_rows.len(), 28);
    assert!(
        over_rows[0]["viewportY"].as_i64().unwrap_or(0) < 0,
        "first overscan row should have negative viewportY: {}",
        over_rows[0]
    );
    assert!(
        over_rows[..4]
            .iter()
            .any(|r| r["text"].as_str().unwrap_or("").contains("HIST_LINE_")),
        "overscan rows should contain scrollback history: {:?}",
        &over_rows[..4]
    );

    // 6. Resize invalidates sinceRevision unchanged shortcut
    let resize_res = c1
        .request_json(&json!({ "op": "resize", "cols": 90, "rows": 24 }))
        .unwrap();
    assert_eq!(resize_res["ok"], true);
    let after_resize = c1
        .request_json(&json!({ "op": "surface_frame", "sinceRevision": rev2 }))
        .unwrap();
    assert_eq!(after_resize["ok"], true);
    assert!(
        after_resize.get("unchanged").is_none(),
        "resize must invalidate unchanged shortcut: {after_resize}"
    );
    assert_eq!(after_resize["frame"]["cols"], 90);

    let _ = c1.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = c1.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_watch_surface_sync_frame_quiet_and_unwatch() {
    let tmp = TempMuxDir::new("watch-surface");
    let host = SpawnedHost::start(&tmp.path, "watch-term", 30_000);
    let mut watcher = MuxClient::connect(&host.sock).unwrap();
    let mut driver = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
stty -echo
printf 'WATCH_INIT\r\n'
while IFS= read -r cmd; do
    case "$cmd" in
        sync)
            printf '\033[?2026hSYNC_WATCH_TOKEN\r\n\033[?2026l'
            ;;
        quiet)
            printf 'QUIET_WATCH_TOKEN\r\n'
            ;;
        after)
            printf 'AFTER_UNWATCH_TOKEN\r\n'
            ;;
        quit)
            break
            ;;
    esac
done
"#;

    let _ = driver
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();

    wait_for_text(&mut driver, "WATCH_INIT", Duration::from_secs(5));

    let watch_res = watcher
        .request_json(&json!({
            "op": "watch_surface",
            "mode": "sync_or_quiet",
            "quietMs": 60,
            "maxIntervalMs": 300
        }))
        .unwrap();
    assert_eq!(watch_res["ok"], true);

    watcher
        .stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();

    // 1. DECSET 2026 sync frame closure triggers immediate surface_frame push with reason="sync_frame"
    driver.send_input(b"sync\n", true).unwrap();
    let sync_evt = loop {
        let f = watcher.read_frame().expect("read sync watch frame");
        if f.kind == KIND_EVT_JSON {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            if v["event"] == "surface_frame" {
                break v;
            }
        }
    };
    assert_eq!(sync_evt["reason"], "sync_frame", "sync_evt={sync_evt}");
    let sync_rows = sync_evt["frame"]["rowsData"].as_array().unwrap();
    assert!(
        sync_rows
            .iter()
            .any(|r| r["text"].as_str().unwrap_or("").contains("SYNC_WATCH_TOKEN")),
        "sync watch frame missing SYNC_WATCH_TOKEN"
    );

    // 2. Normal output triggers surface_frame push after quietMs with reason="quiet"
    driver.send_input(b"quiet\n", true).unwrap();
    let quiet_evt = loop {
        let f = watcher.read_frame().expect("read quiet watch frame");
        if f.kind == KIND_EVT_JSON {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            if v["event"] == "surface_frame" {
                break v;
            }
        }
    };
    assert_eq!(quiet_evt["reason"], "quiet", "quiet_evt={quiet_evt}");
    let quiet_rows = quiet_evt["frame"]["rowsData"].as_array().unwrap();
    assert!(
        quiet_rows
            .iter()
            .any(|r| r["text"].as_str().unwrap_or("").contains("QUIET_WATCH_TOKEN")),
        "quiet watch frame missing QUIET_WATCH_TOKEN"
    );

    // 3. unwatch_surface stops further surface_frame pushes
    let unwatch = watcher
        .request_json(&json!({ "op": "unwatch_surface" }))
        .unwrap();
    assert_eq!(unwatch["ok"], true);

    driver.send_input(b"after\n", true).unwrap();
    wait_for_text(&mut driver, "AFTER_UNWATCH_TOKEN", Duration::from_secs(5));

    watcher
        .stream
        .set_read_timeout(Some(Duration::from_millis(200)))
        .unwrap();
    while let Ok(f) = watcher.read_frame() {
        if f.kind == KIND_EVT_JSON {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            assert_ne!(
                v["event"], "surface_frame",
                "received unexpected surface_frame after unwatch_surface: {v}"
            );
        }
    }

    let _ = driver.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = driver.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_scrollback_paging_and_native_search() {
    let tmp = TempMuxDir::new("sb-search");
    let host = SpawnedHost::start(&tmp.path, "sb-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
i=0
while [ $i -lt 60 ]; do
    if [ $i -eq 5 ] || [ $i -eq 25 ] || [ $i -eq 55 ]; then
        printf 'ROW_%02d NEEDLE_ALPHA\r\n' "$i"
    else
        printf 'ROW_%02d filler_line\r\n' "$i"
    fi
    i=$((i + 1))
done
printf 'PAGING_DONE\r\n'
sleep 30
"#;

    let _ = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 10,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();

    wait_for_text(&mut client, "PAGING_DONE", Duration::from_secs(5));

    // Page 1: rows 0..10
    let (meta1, body1) = client
        .request_bytes(&json!({
            "op": "read_scrollback_range",
            "screen": "primary",
            "startRow": 0,
            "rowCount": 10,
            "mode": "plain"
        }))
        .unwrap();
    assert_eq!(meta1["ok"], true);
    assert_eq!(meta1["screen"], "primary");
    assert_eq!(meta1["startRow"], 0);
    assert_eq!(meta1["returnedRows"], 10);
    let total_sb = meta1["totalScrollbackRows"].as_u64().unwrap();
    assert!(
        total_sb >= 45,
        "expected >= 45 scrollback rows, got {total_sb}"
    );
    let text1 = String::from_utf8_lossy(&body1);
    assert!(text1.contains("ROW_00"), "page 1 missing ROW_00:\n{text1}");
    assert!(text1.contains("ROW_09"), "page 1 missing ROW_09:\n{text1}");
    assert!(!text1.contains("ROW_10"), "page 1 should not contain ROW_10");

    // Page 2: rows 10..20
    let (meta2, body2) = client
        .request_bytes(&json!({
            "op": "read_scrollback_range",
            "screen": "primary",
            "startRow": 10,
            "rowCount": 10,
            "mode": "plain"
        }))
        .unwrap();
    assert_eq!(meta2["ok"], true);
    assert_eq!(meta2["startRow"], 10);
    assert_eq!(meta2["returnedRows"], 10);
    let text2 = String::from_utf8_lossy(&body2);
    assert!(text2.contains("ROW_10"), "page 2 missing ROW_10:\n{text2}");
    assert!(text2.contains("ROW_19"), "page 2 missing ROW_19:\n{text2}");

    // Native search across scrollback + active viewport
    let search_res = client
        .request_json(&json!({
            "op": "search",
            "needle": "needle_alpha",
            "maxMatches": 10
        }))
        .unwrap();
    assert_eq!(search_res["ok"], true);
    assert_eq!(search_res["activeScreen"], "primary");
    assert_eq!(search_res["totalMatches"], 3, "search_res={search_res}");
    let matches = search_res["matches"].as_array().unwrap();
    assert_eq!(matches.len(), 3);
    let mut rows: Vec<u64> = matches
        .iter()
        .map(|m| m["startRow"].as_u64().unwrap())
        .collect();
    rows.sort_unstable();
    assert_eq!(rows, vec![5, 25, 55], "expected matches on rows 5, 25, 55: {matches:?}");
    assert!(
        matches.iter().any(|m| m["startRow"] == 5 && m.get("viewportStartRow").is_none()),
        "scrollback match on row 5 should omit viewportStartRow: {matches:?}"
    );
    assert!(
        matches.iter().any(|m| m["startRow"] == 55 && m["viewportStartRow"].as_u64().is_some()),
        "active viewport match on row 55 should report viewportStartRow: {matches:?}"
    );

    let _ = client.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_modern_terminal_events_and_command_blocks() {
    let tmp = TempMuxDir::new("modern-evts");
    let host = SpawnedHost::start(&tmp.path, "evts-term", 30_000);
    let mut listener = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
printf '\033]7;file://localhost/tmp/mux-demo\007'
printf '\033]133;A\007$ \033]133;B\007echo ok\033]133;C\007ok\r\n\033]133;D;0\007'
printf '\033]133;A\007$ \033]133;B\007failcmd\033]133;C\007err\r\n\033]133;D;7\007'
printf '\033]9;4;1;65\007'
printf '\033]9;4;0\007'
printf '\033]777;notify;BuildDone;All green\007'
printf '\033]9;QuickAlert\007'
printf '\007'
printf 'MODERN_DONE\r\n'
exit 0
"#;

    let _ = listener
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();

    listener
        .stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();

    let mut progress_evts = Vec::new();
    let mut notif_evts = Vec::new();
    let mut bell_total = 0u64;
    let mut block_evts = Vec::new();

    loop {
        let f = listener.read_frame().expect("read modern event frame");
        if f.kind == KIND_EVT_JSON {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            match v["event"].as_str().unwrap_or("") {
                "progress" => progress_evts.push(v),
                "notification" => notif_evts.push(v),
                "bell" => bell_total += v["count"].as_u64().unwrap_or(0),
                "command_block" => block_evts.push(v),
                "exit" => break,
                _ => {}
            }
        }
    }

    assert!(
        progress_evts
            .iter()
            .any(|e| e["state"] == "set" && e["progress"] == 65),
        "missing OSC 9;4 progress set 65 event: {progress_evts:?}"
    );
    assert!(
        progress_evts.iter().any(|e| e["state"] == "remove"),
        "missing OSC 9;4 progress remove event: {progress_evts:?}"
    );
    assert!(
        notif_evts
            .iter()
            .any(|e| e["title"] == "BuildDone" && e["body"] == "All green"),
        "missing OSC 777 notification: {notif_evts:?}"
    );
    assert!(
        notif_evts.iter().any(|e| e["body"] == "QuickAlert"),
        "missing OSC 9 notification: {notif_evts:?}"
    );
    assert!(bell_total >= 1, "expected at least 1 bell event");
    assert!(
        block_evts
            .iter()
            .any(|e| e["block"]["status"] == "completed" && e["block"]["exitCode"] == 0),
        "missing completed command_block event: {block_evts:?}"
    );
    assert!(
        block_evts
            .iter()
            .any(|e| e["block"]["status"] == "failed" && e["block"]["exitCode"] == 7),
        "missing failed command_block event: {block_evts:?}"
    );

    // Query command_blocks RPC
    let blocks_res = listener
        .request_json(&json!({ "op": "command_blocks", "limit": 16 }))
        .unwrap();
    assert_eq!(blocks_res["ok"], true);
    let blocks = blocks_res["blocks"].as_array().unwrap();
    assert_eq!(blocks.len(), 2, "blocks={blocks:?}");
    assert_eq!(blocks[0]["status"], "completed");
    assert_eq!(blocks[0]["exitCode"], 0);
    assert_eq!(blocks[0]["cwd"], "/tmp/mux-demo");
    assert_eq!(blocks[1]["status"], "failed");
    assert_eq!(blocks[1]["exitCode"], 7);

    let _ = listener.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_send_mouse_sgr_roundtrip() {
    let tmp = TempMuxDir::new("send-mouse");
    let host = SpawnedHost::start(&tmp.path, "mouse-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    // Enable X10/normal + SGR 1006 mouse tracking; expect press "\x1b[<0;3;4M" (9B) + release "\x1b[<0;3;4m" (9B)
    let script = r#"
stty raw -echo
printf '\033[?1000h\033[?1006hMOUSE_READY\r\n'
dd bs=1 count=18 2>/dev/null | od -An -tx1 | tr -d ' \n'
printf '\r\nMOUSE_DONE\r\n'
"#;

    let _ = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cellWidthPx": 10,
            "cellHeightPx": 20,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();

    wait_for_text(&mut client, "MOUSE_READY", Duration::from_secs(5));

    // x=25 -> col 2 (1-based 3), y=65 -> row 3 (1-based 4)
    let press_res = client
        .request_json(&json!({
            "op": "send_mouse",
            "action": "press",
            "button": "left",
            "x": 25.0,
            "y": 65.0
        }))
        .unwrap();
    assert_eq!(press_res["ok"], true);
    assert_eq!(press_res["bytesWritten"], 9);

    let release_res = client
        .request_json(&json!({
            "op": "send_mouse",
            "action": "release",
            "button": "left",
            "x": 25.0,
            "y": 65.0
        }))
        .unwrap();
    assert_eq!(release_res["ok"], true);
    assert_eq!(release_res["bytesWritten"], 9);

    let text = wait_for_text(&mut client, "MOUSE_DONE", Duration::from_secs(5));
    let expected_hex: String = b"\x1b[<0;3;4M\x1b[<0;3;4m"
        .iter()
        .map(|b| format!("{:02x}", b))
        .collect();
    assert!(
        text.contains(&expected_hex),
        "expected SGR press+release hex {expected_hex}, got:\n{text}"
    );

    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_subscribe_sync_paced_coalesces_and_flushes_on_sync_close() {
    let tmp = TempMuxDir::new("sync-paced");
    let host = SpawnedHost::start(&tmp.path, "paced-term", 30_000);
    let mut paced = MuxClient::connect(&host.sock).unwrap();
    let mut driver = MuxClient::connect(&host.sock).unwrap();

    let python = std::env::var("PATH")
        .unwrap_or_else(|_| "/usr/bin:/bin".to_string())
        .split(':')
        .map(|d| Path::new(d).join("python3"))
        .find(|p| p.is_file())
        .expect("python3 must be available in PATH for sync_paced timing test");

    let py_script = r#"
import sys, time
sys.stdout.write("PACED_READY\r\n")
sys.stdout.flush()
sys.stdin.readline()
# Emit 8 chunks separated by 5ms inside a DECSET 2026 sync frame
sys.stdout.write("\x1b[?2026h")
sys.stdout.flush()
for i in range(8):
    sys.stdout.write(f"CHUNK_{i};")
    sys.stdout.flush()
    time.sleep(0.005)
sys.stdout.write("SYNC_END\x1b[?2026l")
sys.stdout.flush()
time.sleep(0.05)
sys.stdout.write("PLAIN_AFTER\r\n")
sys.stdout.flush()
"#;

    let _ = driver
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": python.to_str().unwrap(),
            "args": ["-c", py_script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();

    wait_for_text(&mut driver, "PACED_READY", Duration::from_secs(5));

    let (sub_meta, _seed) = paced
        .request_bytes(&json!({
            "op": "subscribe",
            "wantSeed": false,
            "streamMode": "sync_paced",
            "paceMs": 100
        }))
        .unwrap();
    assert_eq!(sub_meta["ok"], true);
    assert_eq!(sub_meta["streamMode"], "sync_paced");

    driver.send_input(b"\n", true).unwrap();

    paced
        .stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();

    let mut sync_frames_seen = 0usize;
    let mut output_frames_before_sync_end = 0usize;
    let mut combined = String::new();
    while !combined.contains("PLAIN_AFTER") {
        let f = paced.read_frame().expect("read sync_paced frame");
        if f.kind == KIND_EVT_OUTPUT {
            let (_seq, _rev, _mono, raw) = f.decode_evt_output().unwrap();
            let s = String::from_utf8_lossy(raw);
            if !combined.contains("SYNC_END") {
                output_frames_before_sync_end += 1;
            }
            combined.push_str(&s);
        } else if f.kind == KIND_EVT_JSON {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            if v["event"] == "sync_frame" {
                sync_frames_seen += 1;
            }
        }
    }

    for i in 0..8 {
        let tok = format!("CHUNK_{i};");
        assert!(combined.contains(&tok), "missing {tok} in combined output");
    }
    assert!(combined.contains("SYNC_END"));
    assert!(combined.contains("PLAIN_AFTER"));
    assert_eq!(sync_frames_seen, 1, "expected 1 sync_frame event");
    assert_eq!(
        output_frames_before_sync_end, 1,
        "all 8 chunks inside ?2026h..2026l should coalesce into 1 EVT_OUTPUT frame on ?2026l close, got {output_frames_before_sync_end}"
    );

    let _ = driver.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_snapshot_export_and_offline_restore() {
    let tmp = TempMuxDir::new("snapshot");
    let src_host = SpawnedHost::start(&tmp.path, "snap-src", 30_000);
    let mut src = MuxClient::connect(&src_host.sock).unwrap();

    // Verify hello capabilities include snapshot & recording
    let hello = src.request_json(&json!({ "op": "hello" })).unwrap();
    let caps: Vec<&str> = hello["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    for required in ["snapshot", "recording"] {
        assert!(
            caps.contains(&required),
            "hello.capabilities missing {required}: {caps:?}"
        );
    }

    let script = r#"
printf '\033]2;SnapTitle\007'
printf '\033]7;file://localhost/tmp/snap-cwd\007'
i=0
while [ $i -lt 30 ]; do
    if [ $i -eq 4 ]; then
        printf 'HIST_%02d SNAP_NEEDLE\r\n' "$i"
    else
        printf 'HIST_%02d filler\r\n' "$i"
    fi
    i=$((i + 1))
done
printf 'VIEWPORT_SNAP_NEEDLE\r\n'
printf 'SNAP_READY\r\n'
sleep 30
"#;

    let _ = src
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 12,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    wait_for_text(&mut src, "SNAP_READY", Duration::from_secs(5));

    // 1. Export snapshot as binary RES_BYTES
    let (bin_meta, bin_bytes) = src
        .request_bytes(&json!({ "op": "export_snapshot" }))
        .unwrap();
    assert_eq!(bin_meta["ok"], true);
    assert_eq!(bin_meta["bytes"].as_u64().unwrap() as usize, bin_bytes.len());
    assert_eq!(bin_meta["cols"], 80);
    assert_eq!(bin_meta["rows"], 12);
    assert!(bin_meta["scrollbackRows"].as_u64().unwrap() >= 15);
    assert_eq!(bin_meta["alternateScreen"], false);
    assert!(!bin_bytes.is_empty());

    // 2. Export snapshot to file path atomically with 0600 perms
    let snap_file = tmp.path.join("exports").join("state.snap");
    let file_res = src
        .request_json(&json!({
            "op": "export_snapshot",
            "path": snap_file.to_str().unwrap()
        }))
        .unwrap();
    assert_eq!(file_res["ok"], true);
    assert_eq!(file_res["path"], snap_file.to_str().unwrap());
    assert_eq!(file_res["cols"], 80);
    assert_eq!(file_res["rows"], 12);
    assert!(snap_file.is_file());
    let snap_mode = fs::metadata(&snap_file).unwrap().permissions().mode() & 0o777;
    assert_eq!(snap_mode, 0o600, "snapshot file must have 0600 permissions");

    // 3. Reject restore_snapshot onto a live terminal
    let live_restore = src
        .request_json(&json!({
            "op": "restore_snapshot",
            "path": snap_file.to_str().unwrap()
        }))
        .unwrap();
    assert_eq!(live_restore["ok"], false);
    assert_eq!(
        live_restore["error"],
        "cannot restore snapshot onto live terminal"
    );

    // Capture baseline reads from source host
    let src_text = src
        .request_json(&json!({ "op": "read_text", "mode": "plain_trimmed" }))
        .unwrap()["text"]
        .as_str()
        .unwrap()
        .to_string();
    let src_frame = src
        .request_json(&json!({ "op": "surface_frame" }))
        .unwrap();
    let src_search = src
        .request_json(&json!({ "op": "search", "needle": "SNAP_NEEDLE" }))
        .unwrap();
    assert_eq!(src_search["totalMatches"], 2);

    // 4. Start second empty host with short uncreated_ttl_ms (250ms) and restore from file
    let mut dst_host =
        SpawnedHost::start_with_uncreated_ttl(&tmp.path, "snap-dst", 30_000, Some(250));
    let mut dst = MuxClient::connect(&dst_host.sock).unwrap();

    let restore_res = dst
        .request_json(&json!({
            "op": "restore_snapshot",
            "path": snap_file.to_str().unwrap()
        }))
        .unwrap();
    assert_eq!(restore_res["ok"], true, "restore_res={restore_res}");
    assert_eq!(restore_res["cols"], 80);
    assert_eq!(restore_res["rows"], 12);
    assert_eq!(restore_res["restored"], true);

    // Wait beyond uncreated_ttl_ms (250ms) to ensure restored offline host is NOT killed
    std::thread::sleep(Duration::from_millis(400));
    assert!(
        dst_host.child.try_wait().unwrap().is_none(),
        "restored offline host must not be killed by uncreated_ttl_ms"
    );

    // Verify all inspection/read RPCs work on offline restored host
    let dst_status = dst.request_json(&json!({ "op": "status" })).unwrap();
    assert_eq!(dst_status["ok"], true);
    assert_eq!(dst_status["created"], false);
    assert_eq!(dst_status["alive"], false);
    assert_eq!(dst_status["restored"], true);
    assert_eq!(dst_status["cols"], 80);
    assert_eq!(dst_status["rows"], 12);
    assert_eq!(dst_status["title"], "SnapTitle");
    assert_eq!(dst_status["cwd"], "/tmp/snap-cwd");

    let dst_text = dst
        .request_json(&json!({ "op": "read_text", "mode": "plain_trimmed" }))
        .unwrap()["text"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(dst_text, src_text);

    let dst_frame = dst
        .request_json(&json!({ "op": "surface_frame" }))
        .unwrap();
    assert_eq!(dst_frame["ok"], true);
    assert_eq!(dst_frame["frame"]["cols"], src_frame["frame"]["cols"]);
    assert_eq!(dst_frame["frame"]["rows"], src_frame["frame"]["rows"]);
    let dst_rows: Vec<&str> = dst_frame["frame"]["rowsData"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["text"].as_str().unwrap_or(""))
        .collect();
    let src_rows: Vec<&str> = src_frame["frame"]["rowsData"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["text"].as_str().unwrap_or(""))
        .collect();
    assert_eq!(dst_rows, src_rows);

    let dst_search = dst
        .request_json(&json!({ "op": "search", "needle": "SNAP_NEEDLE" }))
        .unwrap();
    assert_eq!(dst_search["ok"], true);
    assert_eq!(dst_search["totalMatches"], 2);

    let (sb_meta, sb_bytes) = dst
        .request_bytes(&json!({
            "op": "read_scrollback_range",
            "screen": "primary",
            "startRow": 0,
            "rowCount": 10,
            "mode": "plain"
        }))
        .unwrap();
    assert_eq!(sb_meta["ok"], true);
    assert_eq!(sb_meta["returnedRows"], 10);
    assert!(String::from_utf8_lossy(&sb_bytes).contains("HIST_04 SNAP_NEEDLE"));

    let dst_diag = dst
        .request_json(&json!({ "op": "grid_diagnostics" }))
        .unwrap();
    assert_eq!(dst_diag["ok"], true);
    assert_eq!(dst_diag["diagnostics"]["cols"], 80);
    assert_eq!(dst_diag["diagnostics"]["rows"], 12);

    let (sub_meta, sub_seed) = dst
        .request_bytes(&json!({ "op": "subscribe", "wantSeed": true, "maxScrollbackRows": 50 }))
        .unwrap();
    assert_eq!(sub_meta["ok"], true);
    let seed_str = String::from_utf8_lossy(&sub_seed);
    assert!(seed_str.contains("VIEWPORT_SNAP_NEEDLE"));
    assert!(seed_str.contains("SNAP_READY"));

    // 5. Verify base64 restore path also works on an empty host
    let b64_host = SpawnedHost::start(&tmp.path, "snap-b64", 30_000);
    let mut b64_client = MuxClient::connect(&b64_host.sock).unwrap();
    let b64_data = riffet_mux::snapshot::base64_encode(&bin_bytes);
    let b64_res = b64_client
        .request_json(&json!({
            "op": "restore_snapshot",
            "dataBase64": b64_data
        }))
        .unwrap();
    assert_eq!(b64_res["ok"], true);
    assert_eq!(b64_res["restored"], true);
    let b64_text = b64_client
        .request_json(&json!({ "op": "read_text", "mode": "plain_trimmed" }))
        .unwrap();
    assert_eq!(b64_text["text"].as_str().unwrap(), src_text);

    let _ = b64_client.request_json(&json!({ "op": "ack_destroy" }));
    let _ = dst.request_json(&json!({ "op": "ack_destroy" }));
    let _ = src.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = src.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_asciicast_recording_and_max_bytes_truncation() {
    let tmp = TempMuxDir::new("asciicast");
    let host = SpawnedHost::start(&tmp.path, "rec-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
stty -echo
printf 'PRE_REC_SEED\r\n'
while IFS= read -r cmd; do
    case "$cmd" in
        one)
            printf 'CAST_OUT_ONE\r\n'
            ;;
        two)
            printf 'CAST_OUT_TWO\r\n'
            ;;
        flood)
            i=0
            while [ $i -lt 80 ]; do
                printf 'FLOOD_LINE_%02d_0123456789abcdef0123456789abcdef0123456789abcdef\r\n' "$i"
                i=$((i + 1))
            done
            printf 'FLOOD_DONE\r\n'
            ;;
        quit)
            break
            ;;
    esac
done
"#;

    let _ = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    wait_for_text(&mut client, "PRE_REC_SEED", Duration::from_secs(5));

    let st0 = client
        .request_json(&json!({ "op": "recording_status" }))
        .unwrap();
    assert_eq!(st0["ok"], true);
    assert_eq!(st0["active"], false);

    // 1. Start recording with initial seed + title
    let cast_path = tmp.path.join("casts").join("demo.cast");
    let start_res = client
        .request_json(&json!({
            "op": "start_recording",
            "path": cast_path.to_str().unwrap(),
            "title": "demo-session"
        }))
        .unwrap();
    assert_eq!(start_res["ok"], true, "start_res={start_res}");
    assert_eq!(start_res["truncated"], false);
    assert!(
        start_res["eventsWritten"].as_u64().unwrap() >= 1,
        "initial seed should produce 1 event"
    );

    // Second start_recording while active must fail cleanly
    let dup_res = client
        .request_json(&json!({
            "op": "start_recording",
            "path": cast_path.to_str().unwrap()
        }))
        .unwrap();
    assert_eq!(dup_res["ok"], false);

    let st1 = client
        .request_json(&json!({ "op": "recording_status" }))
        .unwrap();
    assert_eq!(st1["ok"], true);
    assert_eq!(st1["active"], true);
    assert_eq!(st1["path"], cast_path.to_str().unwrap());

    // Emit output, resize, emit more output
    client.send_input(b"one\n", true).unwrap();
    wait_for_text(&mut client, "CAST_OUT_ONE", Duration::from_secs(5));

    let resize_res = client
        .request_json(&json!({ "op": "resize", "cols": 100, "rows": 30 }))
        .unwrap();
    assert_eq!(resize_res["ok"], true);

    client.send_input(b"two\n", true).unwrap();
    wait_for_text(&mut client, "CAST_OUT_TWO", Duration::from_secs(5));

    let stop_res = client
        .request_json(&json!({ "op": "stop_recording" }))
        .unwrap();
    assert_eq!(stop_res["ok"], true, "stop_res={stop_res}");
    assert_eq!(stop_res["truncated"], false);
    assert!(stop_res["bytesWritten"].as_u64().unwrap() > 0);
    assert!(stop_res["eventsWritten"].as_u64().unwrap() >= 3);

    let cast_mode = fs::metadata(&cast_path).unwrap().permissions().mode() & 0o777;
    assert_eq!(cast_mode, 0o600, "recording file must have 0600 permissions");

    let content = fs::read_to_string(&cast_path).unwrap();
    let lines: Vec<&str> = content.lines().collect();
    assert!(lines.len() >= 4, "expected header + >=3 events, got:\n{content}");

    let header: serde_json::Value = serde_json::from_str(lines[0]).expect("valid header JSON");
    assert_eq!(header["version"], 2);
    assert_eq!(header["width"], 80);
    assert_eq!(header["height"], 24);
    assert_eq!(header["title"], "demo-session");
    assert!(header["timestamp"].as_u64().is_some());

    let mut saw_seed = false;
    let mut saw_out_one = false;
    let mut saw_out_two = false;
    let mut saw_resize = false;
    let mut prev_t = 0.0f64;

    for line in &lines[1..] {
        let arr: serde_json::Value = serde_json::from_str(line).expect("valid event JSON");
        let elems = arr.as_array().expect("event must be JSON array");
        assert_eq!(elems.len(), 3);
        let t = elems[0].as_f64().expect("numeric timestamp");
        assert!(t >= prev_t, "event timestamps must be monotonic: {t} < {prev_t}");
        prev_t = t;
        let kind = elems[1].as_str().expect("event kind");
        let data = elems[2].as_str().expect("event data");
        if kind == "o" {
            if t == 0.0 && data.contains("PRE_REC_SEED") {
                saw_seed = true;
            }
            if data.contains("CAST_OUT_ONE") {
                saw_out_one = true;
            }
            if data.contains("CAST_OUT_TWO") {
                saw_out_two = true;
            }
        } else if kind == "r" && data == "100x30" {
            saw_resize = true;
        }
    }
    assert!(saw_seed, "missing t=0.0 initial seed event in cast:\n{content}");
    assert!(saw_out_one, "missing CAST_OUT_ONE output event in cast:\n{content}");
    assert!(saw_out_two, "missing CAST_OUT_TWO output event in cast:\n{content}");
    assert!(saw_resize, "missing 100x30 resize event in cast:\n{content}");

    // 2. Verify maxBytes truncation protection without crashing or producing invalid JSONL
    let trunc_path = tmp.path.join("casts").join("truncated.cast");
    let start_trunc = client
        .request_json(&json!({
            "op": "start_recording",
            "path": trunc_path.to_str().unwrap(),
            "maxBytes": 1024,
            "includeInitialSeed": false
        }))
        .unwrap();
    assert_eq!(start_trunc["ok"], true);

    client.send_input(b"flood\n", true).unwrap();
    wait_for_text(&mut client, "FLOOD_DONE", Duration::from_secs(5));

    let stop_trunc = client
        .request_json(&json!({ "op": "stop_recording" }))
        .unwrap();
    assert_eq!(stop_trunc["ok"], true);
    assert_eq!(stop_trunc["truncated"], true, "expected truncated=true: {stop_trunc}");
    assert!(
        stop_trunc["bytesWritten"].as_u64().unwrap() <= 1024,
        "bytesWritten must not exceed maxBytes=1024: {stop_trunc}"
    );
    let trunc_bytes = fs::read(&trunc_path).unwrap();
    assert!(
        trunc_bytes.len() <= 1024,
        "actual file size {} exceeded maxBytes=1024",
        trunc_bytes.len()
    );
    let trunc_text = String::from_utf8(trunc_bytes).unwrap();
    for (idx, line) in trunc_text.lines().enumerate() {
        let parsed: serde_json::Value = serde_json::from_str(line)
            .unwrap_or_else(|e| panic!("truncated line {idx} is invalid JSON ({e}): {line:?}"));
        if idx == 0 {
            assert_eq!(parsed["version"], 2);
        } else {
            assert_eq!(parsed.as_array().unwrap().len(), 3);
        }
    }

    let _ = client.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_cli_inspect_search_snapshot_and_record() {
    let tmp = TempMuxDir::new("cli-cmds");
    let host = SpawnedHost::start(&tmp.path, "cli-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
stty -echo
printf '\033]133;A\007$ \033]133;B\007demo\033]133;C\007CLI_NEEDLE_FIRST\r\n\033]133;D;0\007'
printf 'CLI_NEEDLE_SECOND\r\n'
printf 'CLI_READY\r\n'
while IFS= read -r line; do
    printf 'REC_ECHO_%s\r\n' "$line"
done
"#;

    let _ = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    wait_for_text(&mut client, "CLI_READY", Duration::from_secs(5));

    let sock_str = host.sock.to_str().unwrap();

    // 1. CLI `inspect --json` and human-readable `inspect`
    let inspect_json_out = Command::new(bin_path())
        .args(["inspect", "--socket", sock_str, "--json"])
        .output()
        .expect("run inspect --json");
    assert!(
        inspect_json_out.status.success(),
        "inspect --json failed: stderr={}",
        String::from_utf8_lossy(&inspect_json_out.stderr)
    );
    let inspected: serde_json::Value =
        serde_json::from_slice(&inspect_json_out.stdout).expect("valid inspect JSON");
    assert_eq!(inspected["status"]["ok"], true);
    assert_eq!(inspected["status"]["terminalId"], "cli-term");
    assert_eq!(inspected["metrics"]["ok"], true);
    assert_eq!(inspected["gridDiagnostics"]["ok"], true);
    assert_eq!(inspected["gridDiagnostics"]["diagnostics"]["cols"], 80);
    assert_eq!(inspected["commandBlocks"]["ok"], true);
    assert_eq!(inspected["recording"]["active"], false);

    let inspect_text_out = Command::new(bin_path())
        .args(["inspect", "--socket", sock_str])
        .output()
        .expect("run inspect");
    assert!(inspect_text_out.status.success());
    let inspect_text = String::from_utf8_lossy(&inspect_text_out.stdout);
    assert!(inspect_text.contains("cli-term"), "inspect text:\n{inspect_text}");

    // 2. CLI `search --json` and human-readable `search`
    let search_json_out = Command::new(bin_path())
        .args(["search", "--socket", sock_str, "CLI_NEEDLE", "--max", "10", "--json"])
        .output()
        .expect("run search --json");
    assert!(
        search_json_out.status.success(),
        "search --json failed: stderr={}",
        String::from_utf8_lossy(&search_json_out.stderr)
    );
    let searched: serde_json::Value =
        serde_json::from_slice(&search_json_out.stdout).expect("valid search JSON");
    assert_eq!(searched["ok"], true);
    assert_eq!(searched["totalMatches"], 2, "searched={searched}");
    assert_eq!(searched["matches"].as_array().unwrap().len(), 2);

    let search_text_out = Command::new(bin_path())
        .args(["search", "--socket", sock_str, "CLI_NEEDLE"])
        .output()
        .expect("run search");
    assert!(search_text_out.status.success());
    let search_text = String::from_utf8_lossy(&search_text_out.stdout);
    assert!(search_text.contains("2 matches"), "search text:\n{search_text}");

    // 3. CLI `snapshot --out <file>`
    let snap_out_file = tmp.path.join("cli-out.snap");
    let snap_cmd = Command::new(bin_path())
        .args([
            "snapshot",
            "--socket",
            sock_str,
            "--out",
            snap_out_file.to_str().unwrap(),
        ])
        .output()
        .expect("run snapshot");
    assert!(
        snap_cmd.status.success(),
        "snapshot failed: stderr={}",
        String::from_utf8_lossy(&snap_cmd.stderr)
    );
    assert!(snap_out_file.is_file());
    let snap_mode = fs::metadata(&snap_out_file).unwrap().permissions().mode() & 0o777;
    assert_eq!(snap_mode, 0o600, "CLI snapshot file must have 0600 permissions");
    let snap_stdout = String::from_utf8_lossy(&snap_cmd.stdout);
    assert!(snap_stdout.contains("80x24"), "snapshot stdout:\n{snap_stdout}");
    assert!(snap_stdout.contains("bytes"), "snapshot stdout:\n{snap_stdout}");
    let raw_snap = fs::read(&snap_out_file).unwrap();
    let decoded = riffet_mux::snapshot::decode_snapshot(
        &raw_snap,
        1024 * 1024,
        1000,
        riffet_mux::vt::AppearanceConfig::default(),
        riffet_mux::vt::CapabilityProfile::Standard,
    )
    .expect("CLI snapshot must decode cleanly");
    assert!(decoded
        .read_text("plain_trimmed", None)
        .unwrap()
        .contains("CLI_NEEDLE_SECOND"));

    // 4. CLI `record --out <file> --no-seed` + SIGINT clean stop
    let rec_out_file = tmp.path.join("cli-rec.cast");
    let rec_child = Command::new(bin_path())
        .args([
            "record",
            "--socket",
            sock_str,
            "--out",
            rec_out_file.to_str().unwrap(),
            "--no-seed",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn riffet-mux record");

    // Wait until server reports active recording
    let rec_deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let st = client
            .request_json(&json!({ "op": "recording_status" }))
            .unwrap();
        if st["active"] == true {
            break;
        }
        assert!(Instant::now() < rec_deadline, "timed out waiting for CLI record to start");
        std::thread::sleep(Duration::from_millis(20));
    }

    client.send_input(b"LIVE_CAST\n", true).unwrap();
    wait_for_text(&mut client, "REC_ECHO_LIVE_CAST", Duration::from_secs(5));

    // Send SIGINT to `riffet-mux record` so it calls stop_recording and exits cleanly
    unsafe {
        libc::kill(rec_child.id() as libc::pid_t, libc::SIGINT);
    }
    let rec_output = rec_child.wait_with_output().expect("wait record child");
    assert!(
        rec_output.status.success(),
        "record CLI failed: stderr={}",
        String::from_utf8_lossy(&rec_output.stderr)
    );
    let rec_stdout = String::from_utf8_lossy(&rec_output.stdout);
    assert!(
        rec_stdout.contains("recording saved to"),
        "record stdout:\n{rec_stdout}"
    );
    let rec_content = fs::read_to_string(&rec_out_file).unwrap();
    assert!(
        rec_content.contains("REC_ECHO_LIVE_CAST"),
        "CLI recorded cast missing live output:\n{rec_content}"
    );

    let _ = client.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_fifo_tail_output_precedes_exit_event() {
    let tmp = TempMuxDir::new("fifo-exit");
    let host = SpawnedHost::start(&tmp.path, "fifo-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    let (sub_meta, _seed) = client
        .request_bytes(&json!({ "op": "subscribe", "wantSeed": false }))
        .unwrap();
    assert_eq!(sub_meta["ok"], true);

    // Emit a short burst + distinctive tail line and exit immediately in the same tick.
    // Single FIFO write_queue guarantees EVT_OUTPUT arrives strictly before EVT_JSON("exit").
    let script = r#"
i=0
while [ $i -lt 20 ]; do
    printf 'BURST_LINE_%02d_0123456789abcdef\r\n' "$i"
    i=$((i + 1))
done
printf 'FINAL_TAIL_MARKER_FIFO_OK\r\n'
exit 7
"#;
    let create_res = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    assert_eq!(create_res["ok"], true);

    client
        .stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();

    let mut output_before_exit = String::new();
    let exit_evt = loop {
        let frame = client.read_frame().expect("read frame before exit");
        if frame.kind == KIND_EVT_OUTPUT {
            let (_seq, _rev, _mono, raw) = frame.decode_evt_output().unwrap();
            output_before_exit.push_str(&String::from_utf8_lossy(raw));
        } else if frame.kind == KIND_EVT_JSON {
            let v: serde_json::Value = serde_json::from_slice(&frame.payload).unwrap();
            if v["event"] == "exit" {
                break v;
            }
        }
    };

    assert_eq!(exit_evt["exitCode"], 7);
    assert!(
        output_before_exit.contains("BURST_LINE_00_0123456789abcdef"),
        "head output missing before exit event:\n{output_before_exit}"
    );
    assert!(
        output_before_exit.contains("FINAL_TAIL_MARKER_FIFO_OK"),
        "tail EVT_OUTPUT must arrive strictly before EVT_JSON(exit), got:\n{output_before_exit}"
    );

    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_ack_destroy_exits_promptly_with_blocked_client() {
    let tmp = TempMuxDir::new("exit-blocked");
    let mut host = SpawnedHost::start(&tmp.path, "blocked-term", 30_000);

    let mut ctrl = MuxClient::connect(&host.sock).unwrap();
    let mut blocked = MuxClient::connect(&host.sock).unwrap();

    let _ = ctrl
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", "yes 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();

    // Blocked client subscribes and never reads from its socket again so its send buffer fills.
    let (sub_meta, _seed) = blocked
        .request_bytes(&json!({ "op": "subscribe", "wantSeed": true }))
        .unwrap();
    assert_eq!(sub_meta["ok"], true);

    let drop_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let st = ctrl.request_json(&json!({ "op": "status" })).unwrap();
        if st["outputDrops"].as_u64().unwrap_or(0) >= 1 {
            break;
        }
        if Instant::now() >= drop_deadline {
            panic!("timed out waiting for blocked client output buffer to fill; status={st}");
        }
        std::thread::sleep(Duration::from_millis(25));
    }

    // Kill child first so the only thing pending is the blocked client's stalled write queue.
    let _ = ctrl
        .request_json(&json!({ "op": "kill", "graceMs": 500 }))
        .unwrap();

    let destroy_started = Instant::now();
    let ack = ctrl
        .request_json(&json!({ "op": "ack_destroy" }))
        .unwrap();
    assert_eq!(ack["ok"], true);
    drop(ctrl);

    // Keep `blocked` open and unread; daemon must still exit within ~1s via exit_deadline.
    let exit_deadline = Instant::now() + Duration::from_millis(1500);
    let status = loop {
        if let Some(st) = host.child.try_wait().expect("try_wait daemon") {
            break st;
        }
        if Instant::now() >= exit_deadline {
            panic!(
                "daemon hung past {:?} on ack_destroy with a blocked client",
                destroy_started.elapsed()
            );
        }
        std::thread::sleep(Duration::from_millis(20));
    };

    assert!(
        status.success(),
        "daemon should exit cleanly after exit_deadline, got {:?}",
        status
    );
    assert!(
        !host.sock.exists(),
        "socket must be cleaned up when daemon exits via exit_deadline"
    );
    drop(blocked);
}

#[test]
fn integration_pty_password_input_detection_and_progress_status() {
    let tmp = TempMuxDir::new("pw-progress");
    let host = SpawnedHost::start(&tmp.path, "pw-term", 30_000);
    let mut listener = MuxClient::connect(&host.sock).unwrap();
    let mut ctrl = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
stty echo icanon
printf 'PW_INIT\r\n'
read _step1
stty -echo icanon
printf '\033]9;4;1;42\007PW_ON\r\n'
read _step2
stty echo icanon
printf '\033]9;4;0\007PW_OFF\r\n'
read _step3
"#;

    let create_res = ctrl
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    assert_eq!(create_res["ok"], true);

    wait_for_text(&mut ctrl, "PW_INIT", Duration::from_secs(5));

    let (sub_init, _seed) = listener
        .request_bytes(&json!({ "op": "subscribe", "wantSeed": false }))
        .unwrap();
    assert_eq!(sub_init["ok"], true);
    assert_eq!(sub_init["passwordInput"], false);
    assert!(sub_init["progress"].is_null());

    let st0 = ctrl.request_json(&json!({ "op": "status" })).unwrap();
    assert_eq!(st0["passwordInput"], false);
    assert!(st0["progress"].is_null());

    let sf0 = ctrl.request_json(&json!({ "op": "surface_frame" })).unwrap();
    assert_eq!(sf0["frame"]["passwordInput"], false);

    listener
        .stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();

    // 1. Transition into ICANON && !ECHO + set OSC 9;4 progress 42%
    ctrl.send_input(b"\n", true).unwrap();

    let meta_on = loop {
        let f = listener.read_frame().expect("read meta passwordInput=true");
        if f.kind == KIND_EVT_JSON {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            if v["event"] == "meta" && v["passwordInput"] == true {
                break v;
            }
        }
    };
    assert_eq!(meta_on["passwordInput"], true);

    wait_for_text(&mut ctrl, "PW_ON", Duration::from_secs(5));

    let st_on = ctrl.request_json(&json!({ "op": "status" })).unwrap();
    assert_eq!(st_on["passwordInput"], true);
    assert_eq!(st_on["progress"]["state"], "set");
    assert_eq!(st_on["progress"]["progress"], 42);

    let sf_on = ctrl.request_json(&json!({ "op": "surface_frame" })).unwrap();
    assert_eq!(sf_on["frame"]["passwordInput"], true);

    // Fresh subscriber should also observe live passwordInput & progress in subscribe meta
    let mut sub2 = MuxClient::connect(&host.sock).unwrap();
    let (sub2_meta, _seed2) = sub2
        .request_bytes(&json!({ "op": "subscribe", "wantSeed": false }))
        .unwrap();
    assert_eq!(sub2_meta["passwordInput"], true);
    assert_eq!(sub2_meta["progress"]["state"], "set");
    assert_eq!(sub2_meta["progress"]["progress"], 42);
    drop(sub2);

    // 2. Transition back to echo + remove OSC 9;4 progress
    ctrl.send_input(b"\n", true).unwrap();

    let meta_off = loop {
        let f = listener.read_frame().expect("read meta passwordInput=false");
        if f.kind == KIND_EVT_JSON {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            if v["event"] == "meta" && v["passwordInput"] == false {
                break v;
            }
        }
    };
    assert_eq!(meta_off["passwordInput"], false);

    wait_for_text(&mut ctrl, "PW_OFF", Duration::from_secs(5));

    let st_off = ctrl.request_json(&json!({ "op": "status" })).unwrap();
    assert_eq!(st_off["passwordInput"], false);
    assert!(
        st_off["progress"].is_null(),
        "expected progress to clear after remove, got: {}",
        st_off["progress"]
    );

    let sf_off = ctrl.request_json(&json!({ "op": "surface_frame" })).unwrap();
    assert_eq!(sf_off["frame"]["passwordInput"], false);

    let _ = ctrl.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = ctrl.request_json(&json!({ "op": "ack_destroy" }));
}

/// Regression test for two real allocator leaks:
/// 1. `wuffs` weak `calloc`/`free` stubs hijacking glibc `free()` on Linux.
/// 2. Zig 0.17.1 `SmpAllocator` phase-locked slab pump on multi-core hosts under repeated
///    `read_text` / `subscribe(wantSeed)` / `read_scrollback_range` / `export_snapshot` calls.
///
/// Measures real OS `processRssBytes` and `vtHeapBytes` (not only Ghostty's `memoryUsageBytes`)
/// across a sustained steady-state workload and asserts zero unbounded growth.
#[test]
fn integration_steady_state_rss_and_vt_heap_stay_bounded() {
    let ver_out = Command::new(bin_path())
        .args(["version", "--json"])
        .output()
        .expect("run riffet-mux version --json");
    assert!(ver_out.status.success());
    let ver_json: serde_json::Value =
        serde_json::from_slice(&ver_out.stdout).expect("valid version --json");
    let expected_hash = ver_json["buildHash"].as_str().expect("buildHash string");
    assert_eq!(expected_hash.len(), 64, "buildHash must be 64-char sha256 hex");
    assert!(expected_hash.chars().all(|c| c.is_ascii_hexdigit()));

    let tmp = TempMuxDir::new("steady-rss");
    let host = SpawnedHost::start(&tmp.path, "rss-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    let hello = client.request_json(&json!({ "op": "hello" })).unwrap();
    assert_eq!(hello["ok"], true);
    assert_eq!(hello["buildHash"], expected_hash);

    // Emit 1500 styled lines so formatted output exceeds Zig SmpAllocator's 32 KiB slab threshold.
    let script = r#"
i=0
while [ $i -lt 1500 ]; do
    printf '\033[38;2;120;200;80mLINE_%05d abcdefghijklmnopqrstuvwxyz 0123456789\033[0m\r\n' "$i"
    i=$((i + 1))
done
printf 'STEADY_RSS_READY\r\n'
sleep 60
"#;
    let create_res = client
        .request_json(&json!({
            "op": "create",
            "cols": 100,
            "rows": 40,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" },
            "scrollbackMaxBytes": 8 * 1024 * 1024,
            "scrollbackMaxLines": 10_000
        }))
        .unwrap();
    assert_eq!(create_res["ok"], true);
    wait_for_text(&mut client, "STEADY_RSS_READY", Duration::from_secs(10));

    // Warm up allocator arenas and caches before sampling steady-state baseline.
    for _ in 0..40 {
        let r = client
            .request_json(&json!({ "op": "read_text", "mode": "styled", "scrollbackRows": 1200 }))
            .unwrap();
        assert_eq!(r["ok"], true);
        let r_tail = client
            .request_json(&json!({ "op": "read_text", "mode": "tail", "scrollbackRows": 200 }))
            .unwrap();
        assert_eq!(r_tail["ok"], true);
        let (sub_meta, _seed) = client
            .request_bytes(&json!({ "op": "subscribe", "wantSeed": true, "maxScrollbackRows": 1200 }))
            .unwrap();
        assert_eq!(sub_meta["ok"], true);
        let sf = client
            .request_json(&json!({ "op": "surface_frame", "deltaOnly": true }))
            .unwrap();
        assert_eq!(sf["ok"], true);
    }

    let m0 = client.request_json(&json!({ "op": "metrics" })).unwrap();
    assert_eq!(m0["ok"], true);
    assert_eq!(m0["buildHash"], expected_hash);
    let rss0 = m0["processRssBytes"].as_u64().expect("processRssBytes");
    let heap0 = m0["vtHeapBytes"].as_u64().expect("vtHeapBytes");
    assert!(rss0 > 0, "processRssBytes must be positive");
    assert!(heap0 > 0, "vtHeapBytes must track active VtEngine allocations");

    let st0 = client.request_json(&json!({ "op": "status" })).unwrap();
    assert_eq!(st0["buildHash"], expected_hash);
    assert!(st0["processRssBytes"].as_u64().unwrap_or(0) > 0);

    // Sustained high-frequency formatting, seed, scrollback paging, and snapshot cycles.
    // Under SmpAllocator on 64-core Linux, 500 cycles alone leaked > 20 MiB linearly.
    for i in 0..500 {
        let r = client
            .request_json(&json!({ "op": "read_text", "mode": "styled", "scrollbackRows": 1200 }))
            .unwrap();
        assert_eq!(r["ok"], true);
        let r_tail = client
            .request_json(&json!({ "op": "read_text", "mode": "tail", "scrollbackRows": 200 }))
            .unwrap();
        assert_eq!(r_tail["ok"], true);
        let sf = client
            .request_json(&json!({ "op": "surface_frame", "deltaOnly": true }))
            .unwrap();
        assert_eq!(sf["ok"], true);
        if i % 5 == 0 {
            let (sub_meta, _seed) = client
                .request_bytes(&json!({ "op": "subscribe", "wantSeed": true, "maxScrollbackRows": 1200 }))
                .unwrap();
            assert_eq!(sub_meta["ok"], true);
            let (sb_meta, _sb) = client
                .request_bytes(&json!({ "op": "read_scrollback_range", "startRow": 0, "rowCount": 400, "mode": "vt" }))
                .unwrap();
            assert_eq!(sb_meta["ok"], true);
        }
        if i % 25 == 0 {
            let (snap_meta, _snap) = client
                .request_bytes(&json!({ "op": "export_snapshot" }))
                .unwrap();
            assert_eq!(snap_meta["ok"], true);
        }
    }

    let m1 = client.request_json(&json!({ "op": "metrics" })).unwrap();
    let rss1 = m1["processRssBytes"].as_u64().expect("processRssBytes after");
    let heap1 = m1["vtHeapBytes"].as_u64().expect("vtHeapBytes after");
    let rss_growth = rss1.saturating_sub(rss0);
    let heap_growth = heap1.saturating_sub(heap0);

    assert!(
        rss_growth < 8 * 1024 * 1024,
        "steady-state processRssBytes grew unexpectedly: before={rss0} after={rss1} (+{rss_growth}B)"
    );
    assert!(
        heap_growth < 256 * 1024,
        "steady-state vtHeapBytes grew unexpectedly: before={heap0} after={heap1} (+{heap_growth}B)"
    );

    let _ = client.request_json(&json!({ "op": "kill", "signal": "SIGKILL", "graceMs": 0 }));
    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_instance_identity_and_explicit_cgroup_root_validation() {
    let tmp = TempMuxDir::new("inst-id");
    let host = SpawnedHost::start(&tmp.path, "id-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    // 1. `hello` reports `instance_identity` capability (and `cgroup_scope` on Linux) + v1: daemonStart
    let hello = client.request_json(&json!({ "op": "hello" })).unwrap();
    assert_eq!(hello["ok"], true);
    let caps: Vec<&str> = hello["capabilities"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(
        caps.contains(&"instance_identity"),
        "hello.capabilities missing instance_identity: {caps:?}"
    );
    #[cfg(target_os = "linux")]
    assert!(
        caps.contains(&"cgroup_scope"),
        "hello.capabilities missing cgroup_scope on Linux: {caps:?}"
    );

    let daemon_start = hello["daemonStart"]
        .as_str()
        .expect("hello must include daemonStart")
        .to_string();
    assert!(
        daemon_start.starts_with("v1:"),
        "daemonStart must be v1: format, got {daemon_start:?}"
    );
    let expected_daemon_start =
        riffet_proc_core::start_id(host.pid as i32).expect("host start_id");
    assert_eq!(daemon_start, expected_daemon_start);

    // 2. `create` returns v1: childStart and matching daemonStart
    let create1 = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", "echo ID_READY; sleep 30"],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    assert_eq!(create1["ok"], true, "create1={create1}");
    assert_eq!(create1["alreadyCreated"], false);
    assert_eq!(create1["daemonStart"].as_str(), Some(daemon_start.as_str()));
    let child_pid = create1["pid"].as_i64().expect("child pid") as i32;
    let child_start = create1["childStart"]
        .as_str()
        .expect("create must include childStart")
        .to_string();
    assert!(
        child_start.starts_with("v1:"),
        "childStart must be v1: format, got {child_start:?}"
    );

    wait_for_text(&mut client, "ID_READY", Duration::from_secs(5));

    let expected_child_start =
        riffet_proc_core::start_id(child_pid).expect("child start_id from riffet_proc_core");
    assert_eq!(child_start, expected_child_start);

    // Idempotent second `create` also returns matching daemonStart and childStart
    let create2 = client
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
    assert_eq!(create2["daemonStart"].as_str(), Some(daemon_start.as_str()));
    assert_eq!(create2["childStart"].as_str(), Some(child_start.as_str()));

    // 3. `status` returns matching daemonStart and childStart
    let st = client.request_json(&json!({ "op": "status" })).unwrap();
    assert_eq!(st["ok"], true);
    assert_eq!(st["daemonStart"].as_str(), Some(daemon_start.as_str()));
    assert_eq!(st["childStart"].as_str(), Some(child_start.as_str()));
    assert_eq!(st["childPid"].as_i64(), Some(child_pid as i64));

    let _ = client.request_json(&json!({ "op": "kill", "signal": "SIGKILL", "graceMs": 0 }));
    let _ = client.request_json(&json!({ "op": "ack_destroy" }));

    // 4. Explicit --cgroup-root pointing to an invalid/non-delegated directory must fail `create`
    let bad_cg_dir = tmp.path.join("not-a-cgroup");
    fs::create_dir_all(&bad_cg_dir).unwrap();
    let cg_host =
        SpawnedHost::start_with_opts(&tmp.path, "cg-bad", 30_000, None, Some(&bad_cg_dir));
    let mut cg_client = MuxClient::connect(&cg_host.sock).unwrap();
    let bad_create = cg_client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", "echo SHOULD_FAIL"],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    assert_eq!(
        bad_create["ok"], false,
        "explicit invalid --cgroup-root must reject create: {bad_create}"
    );
    assert!(
        bad_create["error"]
            .as_str()
            .unwrap_or("")
            .contains("cgroup scope"),
        "expected cgroup scope error message, got: {bad_create}"
    );
    let _ = cg_client.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_surface_frame_modes_and_surface_epoch() {
    let tmp = TempMuxDir::new("surf-modes");
    let host = SpawnedHost::start(&tmp.path, "modes-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
stty -echo
printf 'MODES_INIT\r\n'
while IFS= read -r cmd; do
    case "$cmd" in
        on)
            printf '\033[?2004h\033[?1h\033[?1004h\033[>5uMODES_ON\r\n'
            ;;
        off)
            printf '\033[?2004l\033[?1l\033[?1004l\033[<uMODES_OFF\r\n'
            ;;
        quit)
            break
            ;;
    esac
done
"#;

    let create_res = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    assert_eq!(create_res["ok"], true);
    wait_for_text(&mut client, "MODES_INIT", Duration::from_secs(5));

    let f0 = client.request_json(&json!({ "op": "surface_frame" })).unwrap();
    assert_eq!(f0["ok"], true);
    let epoch0 = f0["frame"]["surfaceEpoch"]
        .as_u64()
        .expect("surfaceEpoch must be u64");
    assert_eq!(f0["frame"]["modes"]["bracketedPaste"], false);
    assert_eq!(f0["frame"]["modes"]["applicationCursor"], false);
    assert_eq!(f0["frame"]["modes"]["focusReporting"], false);
    assert_eq!(f0["frame"]["modes"]["kittyKeyboardFlags"], 0);

    // Enable ?2004, ?1, ?1004, and Kitty keyboard flags=5
    client.send_input(b"on\n", true).unwrap();
    wait_for_text(&mut client, "MODES_ON", Duration::from_secs(5));
    let f1 = client.request_json(&json!({ "op": "surface_frame" })).unwrap();
    assert_eq!(f1["ok"], true);
    assert_eq!(f1["frame"]["surfaceEpoch"], epoch0);
    assert_eq!(f1["frame"]["modes"]["bracketedPaste"], true);
    assert_eq!(f1["frame"]["modes"]["applicationCursor"], true);
    assert_eq!(f1["frame"]["modes"]["focusReporting"], true);
    assert_eq!(f1["frame"]["modes"]["kittyKeyboardFlags"], 5);

    // Disable all four modes
    client.send_input(b"off\n", true).unwrap();
    wait_for_text(&mut client, "MODES_OFF", Duration::from_secs(5));
    let f2 = client.request_json(&json!({ "op": "surface_frame" })).unwrap();
    assert_eq!(f2["ok"], true);
    assert_eq!(f2["frame"]["modes"]["bracketedPaste"], false);
    assert_eq!(f2["frame"]["modes"]["applicationCursor"], false);
    assert_eq!(f2["frame"]["modes"]["focusReporting"], false);
    assert_eq!(f2["frame"]["modes"]["kittyKeyboardFlags"], 0);

    // Resize bumps surfaceEpoch
    let resize = client
        .request_json(&json!({ "op": "resize", "cols": 90, "rows": 28 }))
        .unwrap();
    assert_eq!(resize["ok"], true);
    let f3 = client.request_json(&json!({ "op": "surface_frame" })).unwrap();
    assert_eq!(f3["ok"], true);
    assert_eq!(f3["frame"]["surfaceEpoch"].as_u64(), Some(epoch0 + 1));

    let _ = client.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

fn start_lease_client(dir: &TempMuxDir, host: &SpawnedHost, script: &str) -> MuxClient {
    let mut c = MuxClient::connect(&host.sock).unwrap();
    c.stream
        .set_read_timeout(Some(Duration::from_secs(8)))
        .unwrap();
    let create = c
        .request_json(&json!({
            "op":"create", "cols":80, "rows":24, "cwd":dir.path,
            "command":"/bin/sh", "args":["-c", script],
            "env":{"PATH":"/usr/bin:/bin", "TERM":"xterm-256color"}
        }))
        .unwrap();
    assert_eq!(create["ok"], true, "{create}");
    wait_for_text(&mut c, "LEASE_READY", Duration::from_secs(5));
    c
}

#[test]
fn integration_input_lease_separates_viewers_and_writers() {
    let tmp = TempMuxDir::new("lease");
    let host = SpawnedHost::start(&tmp.path, "term", 30_000);
    let mut viewer = MuxClient::connect(&host.sock).unwrap();
    let mut owner = start_lease_client(&tmp, &host, "stty -echo; echo LEASE_READY; exec cat");
    let acquire = json!({"op":"acquire_input","timeoutMs":5000});
    let id = owner.request_json(&acquire).unwrap()["leaseId"]
        .as_u64()
        .unwrap();
    let surface = viewer.request_json(&json!({"op":"surface_frame"})).unwrap();
    let revision = surface["frame"]["outputRevision"].as_u64().unwrap();
    let epoch = surface["frame"]["surfaceEpoch"].as_u64().unwrap();
    let paste = json!({"op":"paste","text":"hello", "leaseId":id, "expectOutputRevision":revision,"expectSurfaceEpoch":epoch});
    let receipt = owner.request_json(&paste).unwrap();
    assert_eq!(receipt["writeComplete"], true, "{receipt}");
    assert_eq!(receipt["bytesWritten"], 5);
    let release = json!({"op":"release_input","leaseId":id});
    for op in [&paste, &release] {
        assert_eq!(
            viewer.request_json(op).unwrap()["code"],
            "TERMINAL_INTERACTION_STALE"
        );
    }
    for op in [
        acquire.clone(),
        json!({"op":"send_keys","keys":["Enter"]}),
        json!({"op":"paste","text":"bad"}),
        json!({"op":"send_mouse","action":"press","x":1,"y":1}),
    ] {
        assert_eq!(
            viewer.request_json(&op).unwrap()["code"],
            "TERMINAL_INTERACTION_BUSY"
        );
    }
    assert!(owner.send_input(b"bad", true).is_err());
    viewer.send_input(b"bad", false).unwrap();
    let event = viewer.read_frame().unwrap();
    assert_eq!(event.kind, KIND_EVT_JSON);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&event.payload).unwrap()["event"],
        "input_rejected"
    );
    let mut enter =
        json!({"op":"send_keys","keys":["Enter"],"leaseId":id,"expectOutputRevision":revision+1});
    assert_eq!(
        owner.request_json(&enter).unwrap()["code"],
        "SURFACE_EPOCH_MISMATCH"
    );
    enter["expectOutputRevision"] = json!(revision);
    assert_eq!(owner.request_json(&enter).unwrap()["writeComplete"], true);
    let text = wait_for_text(&mut viewer, "hello", Duration::from_secs(3));
    assert!(!text.contains("bad"));
    assert_eq!(owner.request_json(&release).unwrap()["ok"], true);
    let next = owner.request_json(&acquire).unwrap();
    assert_ne!(next["leaseId"], id);
    assert_eq!(
        owner.request_json(&paste).unwrap()["code"],
        "TERMINAL_INTERACTION_STALE"
    );
    drop(owner);
    let deadline = Instant::now() + Duration::from_secs(2);
    let short = loop {
        let res = viewer
            .request_json(&json!({"op":"acquire_input","timeoutMs":30}))
            .unwrap();
        if res["ok"] == true {
            break res;
        }
        assert!(Instant::now() < deadline, "{res}");
        std::thread::yield_now();
    };
    std::thread::sleep(Duration::from_millis(60));
    enter["leaseId"] = short["leaseId"].clone();
    assert_eq!(
        viewer.request_json(&enter).unwrap()["code"],
        "TERMINAL_INTERACTION_STALE"
    );
    viewer.send_input(b"restored\n", true).unwrap();
    wait_for_text(&mut viewer, "restored", Duration::from_secs(3));
}

#[test]
fn integration_input_lease_delays_ack_and_quarantines_partial_writes() {
    let tmp = TempMuxDir::new("pressure");
    let host = SpawnedHost::start(&tmp.path, "term", 30_000);
    let mut owner = start_lease_client(
        &tmp,
        &host,
        r#"
        stty raw -echo
        echo LEASE_READY
        while [ ! -f go ]; do sleep 0.02; done
        head -c 524288 > /dev/null
        echo DRAINED
        exec sleep 20
    "#,
    );
    let id = owner
        .request_json(&json!({"op":"acquire_input","timeoutMs":6000}))
        .unwrap()["leaseId"]
        .clone();
    let paste = json!({"op":"paste","text":"x".repeat(524288),"leaseId":id});
    for req_id in [100, 200] {
        owner.send_frame(&Frame::req_json(req_id, &paste)).unwrap();
        owner
            .send_frame(&Frame::req_json(req_id + 1, &json!({"op":"status"})))
            .unwrap();
        let status = owner.read_frame().unwrap();
        assert_eq!(
            status.req_id,
            req_id + 1,
            "must not acknowledge queued bytes"
        );
        let queued = serde_json::from_slice::<serde_json::Value>(&status.payload).unwrap()
            ["ptyWriteQueueBytes"]
            .as_u64()
            .unwrap();
        assert!(queued > 0 && queued < 524288, "queued={queued}");
        if req_id == 100 {
            fs::write(tmp.path.join("go"), "").unwrap();
        } else {
            owner
                .send_frame(&Frame::req_json(
                    req_id + 2,
                    &json!({"op":"release_input","leaseId":id}),
                ))
                .unwrap();
        }
        let ack = loop {
            let frame = owner.read_frame().unwrap();
            if frame.req_id != 0 {
                break frame;
            }
        };
        assert_eq!(ack.req_id, req_id);
        let receipt = serde_json::from_slice::<serde_json::Value>(&ack.payload).unwrap();
        if req_id == 100 {
            assert_eq!(receipt["writeComplete"], true);
            assert_eq!(receipt["bytesWritten"], 524288);
            wait_for_text(&mut owner, "DRAINED", Duration::from_secs(2));
        } else {
            assert_eq!(receipt["code"], "TERMINAL_WRITE_INCOMPLETE");
            let written = receipt["bytesWritten"].as_u64().unwrap();
            assert!((524288 - queued..524288).contains(&written));
            let _release = loop {
                let frame = owner.read_frame().unwrap();
                if frame.req_id != 0 {
                    break frame;
                }
            };
            let status = owner.request_json(&json!({"op":"status"})).unwrap();
            assert_eq!(status["ptyWriteQueueBytes"], 0);
            assert_eq!(status["inputIncomplete"], true);
            let mut other = MuxClient::connect(&host.sock).unwrap();
            assert!(other.send_input(b"\n", true).is_err());
        }
    }
}

#[test]
fn integration_paste_require_bracketed_paste_guard() {
    let tmp = TempMuxDir::new("paste-bp");
    let host = SpawnedHost::start(&tmp.path, "bp-guard-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
stty -echo
printf 'BP_GUARD_INIT\r\n'
while IFS= read -r line; do
    case "$line" in
        enable_bp)
            printf '\033[?2004hBP_ENABLED\r\n'
            ;;
        *)
            printf 'RECV:%s\r\n' "$line"
            ;;
    esac
done
"#;

    let _ = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    wait_for_text(&mut client, "BP_GUARD_INIT", Duration::from_secs(5));

    // With ?2004 off, requireBracketedPaste must reject without writing to PTY
    let rejected = client
        .request_json(&json!({
            "op": "paste",
            "text": "BLOCKED_UNSAFE_PASTE\n",
            "requireBracketedPaste": true
        }))
        .unwrap();
    assert_eq!(rejected["ok"], false);
    assert_eq!(rejected["code"], "PASTE_MODE_INACTIVE");

    // Enable ?2004h in the child and verify blocked text never reached PTY
    client.send_input(b"enable_bp\n", true).unwrap();
    let text_after_enable = wait_for_text(&mut client, "BP_ENABLED", Duration::from_secs(5));
    assert!(
        !text_after_enable.contains("BLOCKED_UNSAFE_PASTE"),
        "rejected paste must not reach PTY:\n{text_after_enable}"
    );

    let sf = client.request_json(&json!({ "op": "surface_frame" })).unwrap();
    assert_eq!(sf["frame"]["modes"]["bracketedPaste"], true);
    let rev_before = sf["frame"]["outputRevision"].as_u64().unwrap();
    let epoch_before = sf["frame"]["surfaceEpoch"].as_u64().unwrap();

    // Now requireBracketedPaste succeeds and returns outputRevision + surfaceEpoch
    let pasted = client
        .request_json(&json!({
            "op": "paste",
            "text": "ALLOWED_BRACKETED_TEXT",
            "requireBracketedPaste": true,
            "expectSurfaceEpoch": epoch_before
        }))
        .unwrap();
    assert_eq!(pasted["ok"], true, "pasted={pasted}");
    assert!(pasted["bytesWritten"].as_u64().unwrap() > "ALLOWED_BRACKETED_TEXT".len() as u64);
    assert!(pasted["outputRevision"].as_u64().unwrap() >= rev_before);
    assert_eq!(pasted["surfaceEpoch"].as_u64(), Some(epoch_before));

    let keys_res = client
        .request_json(&json!({
            "op": "send_keys",
            "keys": ["Enter"],
            "expectSurfaceEpoch": epoch_before
        }))
        .unwrap();
    assert_eq!(keys_res["ok"], true);
    assert_eq!(keys_res["surfaceEpoch"].as_u64(), Some(epoch_before));
    assert!(keys_res["outputRevision"].as_u64().is_some());

    let final_text = wait_for_text(&mut client, "ALLOWED_BRACKETED_TEXT", Duration::from_secs(5));
    assert!(final_text.contains("RECV:"));
    assert!(!final_text.contains("BLOCKED_UNSAFE_PASTE"));

    let _ = client.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_paste_and_send_keys_expect_surface_epoch_mismatch() {
    let tmp = TempMuxDir::new("epoch-guard");
    let host = SpawnedHost::start(&tmp.path, "epoch-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
stty -echo
printf 'EPOCH_INIT\r\n'
while IFS= read -r line; do
    printf 'GOT_LINE:%s\r\n' "$line"
done
"#;

    let _ = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    wait_for_text(&mut client, "EPOCH_INIT", Duration::from_secs(5));

    let sf0 = client.request_json(&json!({ "op": "surface_frame" })).unwrap();
    let epoch0 = sf0["frame"]["surfaceEpoch"].as_u64().unwrap();

    // Bump surface_epoch via resize
    let resize = client
        .request_json(&json!({ "op": "resize", "cols": 92, "rows": 24 }))
        .unwrap();
    assert_eq!(resize["ok"], true);
    let epoch1 = epoch0 + 1;

    // Stale expectSurfaceEpoch on paste -> rejected without writing to PTY
    let bad_paste = client
        .request_json(&json!({
            "op": "paste",
            "text": "STALE_PASTE_PAYLOAD\n",
            "expectSurfaceEpoch": epoch0
        }))
        .unwrap();
    assert_eq!(bad_paste["ok"], false);
    assert_eq!(bad_paste["code"], "SURFACE_EPOCH_MISMATCH");
    assert_eq!(bad_paste["surfaceEpoch"].as_u64(), Some(epoch1));

    // Stale expectSurfaceEpoch on send_keys -> rejected without writing to PTY
    let bad_keys = client
        .request_json(&json!({
            "op": "send_keys",
            "keys": ["STALE_KEYS_PAYLOAD", "Enter"],
            "expectSurfaceEpoch": epoch0
        }))
        .unwrap();
    assert_eq!(bad_keys["ok"], false);
    assert_eq!(bad_keys["code"], "SURFACE_EPOCH_MISMATCH");
    assert_eq!(bad_keys["surfaceEpoch"].as_u64(), Some(epoch1));

    // Matching expectSurfaceEpoch succeeds
    let good_keys = client
        .request_json(&json!({
            "op": "send_keys",
            "keys": ["FRESH_EPOCH_OK", "Enter"],
            "expectSurfaceEpoch": epoch1
        }))
        .unwrap();
    assert_eq!(good_keys["ok"], true);
    assert_eq!(good_keys["surfaceEpoch"].as_u64(), Some(epoch1));
    assert!(good_keys["outputRevision"].as_u64().is_some());

    let text = wait_for_text(&mut client, "GOT_LINE:FRESH_EPOCH_OK", Duration::from_secs(5));
    assert!(
        !text.contains("STALE_PASTE_PAYLOAD"),
        "stale paste leaked into PTY:\n{text}"
    );
    assert!(
        !text.contains("STALE_KEYS_PAYLOAD"),
        "stale send_keys leaked into PTY:\n{text}"
    );

    let _ = client.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_watch_surface_rows_from_bottom_roi_filter() {
    let tmp = TempMuxDir::new("watch-roi");
    let host = SpawnedHost::start(&tmp.path, "roi-term", 30_000);
    let mut watcher = MuxClient::connect(&host.sock).unwrap();
    let mut driver = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
stty -icanon -echo
printf '\033[2J\033[22;1HROI_BASE_READY\033[1;1H'
while IFS= read -r cmd; do
    case "$cmd" in
        init)
            printf '\033[20;1HINIT_BASELINE\033[1;1H'
            ;;
        noise1)
            printf '\033[1;1HTOP_NOISE_ALPHA\033[1;1H'
            ;;
        noise2)
            printf '\033[5;1HTOP_NOISE_BETA\033[1;1H'
            ;;
        bottom)
            printf '\033[21;1HBOTTOM_ROI_EVENT\033[1;1H'
            ;;
        bottom2)
            printf '\033[23;1HBOTTOM_ROI_DELTA\033[1;1H'
            ;;
        mode)
            printf '\033[?2004h'
            ;;
        cursor_style)
            printf '\033[6 q'
            ;;
        noise3)
            printf '\033[2;1HTOP_NOISE_GAMMA\033[1;1H'
            ;;
        pw_on)
            stty icanon -echo
            printf '\033[3;1HTOP_PW_PROMPT\033[1;1H'
            ;;
        noise4)
            printf '\033[4;1HTOP_NOISE_DELTA\033[1;1H'
            ;;
        quit)
            break
            ;;
    esac
done
"#;

    let _ = driver
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    wait_for_text(&mut driver, "ROI_BASE_READY", Duration::from_secs(5));

    // Clean the server render state via another client before watching so we prove
    // a new watch_surface subscription STILL starts with baseline_stale=true and
    // delivers a full viewport frame on its very first push (never an orphaned delta).
    let base = driver
        .request_json(&json!({ "op": "surface_frame" }))
        .unwrap();
    assert_eq!(base["ok"], true);
    assert_eq!(base["frame"]["rows"], 24);
    assert_eq!(base["frame"]["passwordInput"], false);

    // Watch only the bottom 6 rows (viewportY 18..=23)
    let watch_res = watcher
        .request_json(&json!({
            "op": "watch_surface",
            "mode": "quiet_only",
            "quietMs": 30,
            "maxIntervalMs": 120,
            "deltaOnly": true,
            "watchRowsFromBottom": 6
        }))
        .unwrap();
    assert_eq!(watch_res["ok"], true);

    let read_next_surface_frame = |client: &mut MuxClient, label: &str| -> serde_json::Value {
        loop {
            let f = client.read_frame().expect(label);
            if f.kind == KIND_EVT_JSON {
                let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
                if v["event"] == "surface_frame" {
                    return v;
                }
            }
        }
    };

    // 1. Very first pushed frame after watch_surface MUST be a full viewport frame (`delta == false`)
    watcher
        .stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    driver.send_input(b"init\n", true).unwrap();
    let first_evt = read_next_surface_frame(&mut watcher, "read initial full surface_frame");
    assert_eq!(
        first_evt["frame"]["delta"], false,
        "first pushed frame must be a full viewport frame: {first_evt}"
    );
    assert_eq!(first_evt["frame"]["rowsData"].as_array().unwrap().len(), 24);

    // 2. Emit two noise updates strictly above row 18 (rows 0 and 4) while keeping cursor & meta unchanged
    //    Wait for quietMs after each so both are independently evaluated and skipped.
    driver.send_input(b"noise1\n", true).unwrap();
    wait_for_text(&mut driver, "TOP_NOISE_ALPHA", Duration::from_secs(5));
    std::thread::sleep(Duration::from_millis(80));
    driver.send_input(b"noise2\n", true).unwrap();
    wait_for_text(&mut driver, "TOP_NOISE_BETA", Duration::from_secs(5));

    watcher
        .stream
        .set_read_timeout(Some(Duration::from_millis(220)))
        .unwrap();
    while let Ok(f) = watcher.read_frame() {
        if f.kind == KIND_EVT_JSON {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            assert_ne!(
                v["event"], "surface_frame",
                "noise strictly above bottom ROI should be skipped, got: {v}"
            );
        }
    }

    // 3. Update row 20 (1-based row 21), inside bottom 6 rows (18..=23) -> MUST push a FULL frame
    //    (`delta == false`) because earlier upper-row deltas were skipped, eliminating stale upper rows!
    watcher
        .stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    driver.send_input(b"bottom\n", true).unwrap();
    let roi_evt = read_next_surface_frame(&mut watcher, "read bottom ROI full surface_frame");
    assert_eq!(
        roi_evt["frame"]["delta"], false,
        "bottom ROI push after skipped upper-row delta must be a FULL frame: {roi_evt}"
    );
    let roi_rows = roi_evt["frame"]["rowsData"].as_array().unwrap();
    assert_eq!(roi_rows.len(), 24);
    let roi_text: String = roi_rows
        .iter()
        .filter_map(|r| r["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        roi_text.contains("TOP_NOISE_ALPHA") && roi_text.contains("TOP_NOISE_BETA"),
        "full frame after skipped upper noise must include updated upper rows:\n{roi_text}"
    );
    assert!(
        roi_text.contains("BOTTOM_ROI_EVENT"),
        "full frame must include updated bottom ROI row:\n{roi_text}"
    );

    // 4. Subsequent bottom-ROI update with a clean baseline pushes an incremental delta (`delta == true`)
    driver.send_input(b"bottom2\n", true).unwrap();
    let delta_evt = read_next_surface_frame(&mut watcher, "read bottom ROI delta surface_frame");
    assert_eq!(delta_evt["frame"]["delta"], true, "delta_evt={delta_evt}");
    let delta_rows = delta_evt["frame"]["rowsData"].as_array().unwrap();
    assert!(
        delta_rows
            .iter()
            .any(|r| r["text"].as_str().unwrap_or("").contains("BOTTOM_ROI_DELTA")),
        "expected BOTTOM_ROI_DELTA in pushed delta rows: {delta_rows:?}"
    );

    // 5. Mode and cursorVisualStyle changes with unchanged grid rows must NEVER be skipped
    driver.send_input(b"mode\n", true).unwrap();
    let mode_evt = read_next_surface_frame(&mut watcher, "read mode change surface_frame");
    assert_eq!(mode_evt["frame"]["modes"]["bracketedPaste"], true);

    driver.send_input(b"cursor_style\n", true).unwrap();
    let style_evt = read_next_surface_frame(&mut watcher, "read cursor style surface_frame");
    assert_eq!(style_evt["frame"]["cursorVisualStyle"], "bar");

    // 6. Skip an upper-row update, then flip password_input=true (with only an upper-row write)
    //    -> NEVER skipped by watchRowsFromBottom, and pushes a FULL frame with passwordInput=true!
    driver.send_input(b"noise3\n", true).unwrap();
    wait_for_text(&mut driver, "TOP_NOISE_GAMMA", Duration::from_secs(5));
    watcher
        .stream
        .set_read_timeout(Some(Duration::from_millis(180)))
        .unwrap();
    while let Ok(f) = watcher.read_frame() {
        if f.kind == KIND_EVT_JSON {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            assert_ne!(
                v["event"], "surface_frame",
                "noise3 above bottom ROI should be skipped, got: {v}"
            );
        }
    }

    watcher
        .stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    driver.send_input(b"pw_on\n", true).unwrap();
    let pw_evt = read_next_surface_frame(&mut watcher, "read passwordInput surface_frame");
    assert_eq!(pw_evt["frame"]["passwordInput"], true, "pw_evt={pw_evt}");
    assert_eq!(pw_evt["frame"]["delta"], false, "pw_evt={pw_evt}");

    // 7. Skip another upper-row update, then exit the child process -> paneDead=true must NEVER be skipped!
    driver.send_input(b"noise4\n", true).unwrap();
    wait_for_text(&mut driver, "TOP_NOISE_DELTA", Duration::from_secs(5));
    watcher
        .stream
        .set_read_timeout(Some(Duration::from_millis(180)))
        .unwrap();
    while let Ok(f) = watcher.read_frame() {
        if f.kind == KIND_EVT_JSON {
            let v: serde_json::Value = serde_json::from_slice(&f.payload).unwrap();
            assert_ne!(
                v["event"], "surface_frame",
                "noise4 above bottom ROI should be skipped, got: {v}"
            );
        }
    }

    watcher
        .stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    driver.send_input(b"quit\n", true).unwrap();
    let dead_evt = loop {
        let ev = read_next_surface_frame(&mut watcher, "read paneDead surface_frame");
        if ev["frame"]["paneDead"] == true {
            break ev;
        }
    };
    assert_eq!(dead_evt["frame"]["paneDead"], true, "dead_evt={dead_evt}");
    assert_eq!(dead_evt["frame"]["delta"], false, "dead_evt={dead_evt}");

    let _ = driver.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_recording_and_headless_replay_at_actions_deterministic() {
    let tmp = TempMuxDir::new("rec-replay");
    let host = SpawnedHost::start(&tmp.path, "replay-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
stty -icanon -echo
printf '\033[?2004hREPLAY_READY\r\n'
while IFS= read -r _line; do
    printf 'ACTION_ACK\r\n'
done
"#;

    let _ = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    wait_for_text(&mut client, "REPLAY_READY", Duration::from_secs(5));

    let trace_path = tmp.path.join("session.cast");
    let start_res = client
        .request_json(&json!({
            "op": "start_recording",
            "path": trace_path.to_str().unwrap(),
            "includeInitialSeed": true
        }))
        .unwrap();
    assert_eq!(start_res["ok"], true);

    let secret_paste = "SUPER_SECRET_TOKEN_9911\nSECOND_SECRET_LINE";
    let paste_res = client
        .request_json(&json!({
            "op": "paste",
            "text": secret_paste,
            "requireBracketedPaste": true
        }))
        .unwrap();
    assert_eq!(paste_res["ok"], true);

    let k1 = client
        .request_json(&json!({ "op": "send_keys", "keys": ["Enter"] }))
        .unwrap();
    assert_eq!(k1["ok"], true);
    wait_for_text(&mut client, "ACTION_ACK", Duration::from_secs(5));

    let resize_res = client
        .request_json(&json!({ "op": "resize", "cols": 96, "rows": 28 }))
        .unwrap();
    assert_eq!(resize_res["ok"], true);

    let k2 = client
        .request_json(&json!({ "op": "send_keys", "keys": ["Up", "Enter"] }))
        .unwrap();
    assert_eq!(k2["ok"], true);

    let stop_res = client
        .request_json(&json!({ "op": "stop_recording" }))
        .unwrap();
    assert_eq!(stop_res["ok"], true);

    // Raw trace must redact pasted text and record structured "p", "k", "r", "o" events
    let raw_trace = fs::read_to_string(&trace_path).unwrap();
    assert!(
        !raw_trace.contains("SUPER_SECRET_TOKEN_9911"),
        "recorded trace leaked pasted secret:\n{raw_trace}"
    );
    assert!(
        !raw_trace.contains("SECOND_SECRET_LINE"),
        "recorded trace leaked pasted second line:\n{raw_trace}"
    );

    // Run `riffet-mux replay --trace <path> --at-actions` twice to verify determinism
    let run1 = Command::new(bin_path())
        .args(["replay", "--trace", trace_path.to_str().unwrap(), "--at-actions"])
        .output()
        .expect("run riffet-mux replay #1");
    assert!(
        run1.status.success(),
        "replay #1 failed: stderr={}",
        String::from_utf8_lossy(&run1.stderr)
    );
    let run2 = Command::new(bin_path())
        .args(["replay", "--trace", trace_path.to_str().unwrap(), "--at-actions"])
        .output()
        .expect("run riffet-mux replay #2");
    assert!(
        run2.status.success(),
        "replay #2 failed: stderr={}",
        String::from_utf8_lossy(&run2.stderr)
    );
    assert_eq!(
        run1.stdout, run2.stdout,
        "headless replay output must be byte-for-byte deterministic across runs"
    );

    let out_str = String::from_utf8(run1.stdout).unwrap();
    assert!(!out_str.contains("SUPER_SECRET_TOKEN_9911"));
    let records: Vec<serde_json::Value> = out_str
        .lines()
        .map(|line| serde_json::from_str(line).expect("valid replay JSONL line"))
        .collect();
    let event_kinds: Vec<&str> = records
        .iter()
        .map(|r| r["event"].as_str().unwrap())
        .collect();
    assert_eq!(event_kinds, vec!["p", "k", "k", "end"]);

    // Verify "p" event metadata and frame at action time
    let p_rec = &records[0];
    let p_meta: serde_json::Value = serde_json::from_str(p_rec["data"].as_str().unwrap()).unwrap();
    assert_eq!(p_meta["bytes"], secret_paste.len());
    assert_eq!(p_meta["lines"], 2);
    assert_eq!(p_meta["bracketed"], true);
    assert_eq!(p_rec["frame"]["cols"], 80);
    assert_eq!(p_rec["frame"]["rows"], 24);
    assert_eq!(p_rec["frame"]["surfaceEpoch"], 0);
    assert_eq!(p_rec["frame"]["modes"]["bracketedPaste"], true);

    // Verify first "k" event (before resize) and second "k" event (after resize)
    let k1_data: Vec<String> = serde_json::from_str(records[1]["data"].as_str().unwrap()).unwrap();
    assert_eq!(k1_data, vec!["Enter"]);
    assert_eq!(records[1]["frame"]["cols"], 80);
    assert_eq!(records[1]["frame"]["surfaceEpoch"], 0);

    let k2_data: Vec<String> = serde_json::from_str(records[2]["data"].as_str().unwrap()).unwrap();
    assert_eq!(k2_data, vec!["Up", "Enter"]);
    assert_eq!(records[2]["frame"]["cols"], 96);
    assert_eq!(records[2]["frame"]["rows"], 28);
    assert_eq!(records[2]["frame"]["surfaceEpoch"], 1);

    // Verify "end" event frame content
    let end_rec = &records[3];
    assert_eq!(end_rec["frame"]["cols"], 96);
    assert_eq!(end_rec["frame"]["rows"], 28);
    assert_eq!(end_rec["frame"]["surfaceEpoch"], 1);
    assert!(end_rec["frame"]["outputRevision"].as_u64().unwrap() > 0);
    let end_text: String = end_rec["frame"]["rowsData"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(end_text.contains("REPLAY_READY"), "end frame missing REPLAY_READY:\n{end_text}");
    assert!(end_text.contains("ACTION_ACK"), "end frame missing ACTION_ACK:\n{end_text}");

    // Without --at-actions, replay emits only the final "end" line
    let end_only = Command::new(bin_path())
        .args(["replay", "--trace", trace_path.to_str().unwrap()])
        .output()
        .expect("run replay without --at-actions");
    assert!(end_only.status.success());
    let end_only_lines: Vec<&str> = std::str::from_utf8(&end_only.stdout)
        .unwrap()
        .lines()
        .collect();
    assert_eq!(end_only_lines.len(), 1);
    let end_only_json: serde_json::Value = serde_json::from_str(end_only_lines[0]).unwrap();
    assert_eq!(end_only_json["event"], "end");

    // Verify --cols / --rows CLI override and "m" marker event
    let synthetic_path = tmp.path.join("synthetic.cast");
    fs::write(
        &synthetic_path,
        concat!(
            "{\"version\":2,\"width\":80,\"height\":24}\n",
            "[0.1,\"o\",\"\\u001b[?1hHELLO_SYNTH\\r\\n\"]\n",
            "[0.35,\"m\",\"checkpoint-1\"]\n"
        ),
    )
    .unwrap();
    let synth_out = Command::new(bin_path())
        .args([
            "replay",
            "--trace",
            synthetic_path.to_str().unwrap(),
            "--cols",
            "60",
            "--rows",
            "15",
            "--at-actions",
        ])
        .output()
        .expect("run synthetic replay");
    assert!(
        synth_out.status.success(),
        "synthetic replay failed: stderr={}",
        String::from_utf8_lossy(&synth_out.stderr)
    );
    let synth_recs: Vec<serde_json::Value> = std::str::from_utf8(&synth_out.stdout)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(synth_recs.len(), 2);
    assert_eq!(synth_recs[0]["event"], "m");
    assert_eq!(synth_recs[0]["data"], "checkpoint-1");
    assert_eq!(synth_recs[0]["frame"]["cols"], 60);
    assert_eq!(synth_recs[0]["frame"]["rows"], 15);
    assert_eq!(synth_recs[0]["frame"]["modes"]["applicationCursor"], true);
    assert_eq!(synth_recs[0]["frame"]["capturedAtMs"], 350);
    assert_eq!(synth_recs[0]["frame"]["lastOutputAtMs"], 100);
    assert_eq!(synth_recs[0]["frame"]["quietMs"], 250);
    assert_eq!(synth_recs[1]["event"], "end");

    let _ = client.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

#[test]
fn integration_record_keys_redacts_password_input_and_plaintext_literals() {
    let tmp = TempMuxDir::new("rec-keys-redact");
    let host = SpawnedHost::start(&tmp.path, "redact-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    let script = r#"
stty -icanon -echo -isig
printf 'REDACT_READY\r\n'
while IFS= read -r line; do
    case "$line" in
        *pw_mode*)
            stty icanon -echo
            printf 'PW_MODE_ACTIVE\r\n'
            ;;
        *)
            printf 'GOT_LINE\r\n'
            ;;
    esac
done
"#;

    let _ = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    wait_for_text(&mut client, "REDACT_READY", Duration::from_secs(5));

    let cast_path = tmp.path.join("redacted-keys.cast");
    let start_res = client
        .request_json(&json!({
            "op": "start_recording",
            "path": cast_path.to_str().unwrap(),
            "includeInitialSeed": false
        }))
        .unwrap();
    assert_eq!(start_res["ok"], true);

    // 1. Normal mode (passwordInput == false): named keys, modifier chords, and single chars are preserved
    let st_normal = client.request_json(&json!({ "op": "status" })).unwrap();
    assert_eq!(st_normal["passwordInput"], false);

    let k_named = client
        .request_json(&json!({
            "op": "send_keys",
            "keys": ["Up", "C-c", "S-Tab", "k", "Enter"]
        }))
        .unwrap();
    assert_eq!(k_named["ok"], true);

    // 2. Normal mode multi-char plaintext literals (including fake modifier prefixes) MUST be redacted as <text:N>
    let k_plain = client
        .request_json(&json!({
            "op": "send_keys",
            "keys": ["super-secret-token", "C-also-secret", "密码123", "Enter"]
        }))
        .unwrap();
    assert_eq!(k_plain["ok"], true);

    // 3. Switch to password input mode (ICANON && !ECHO) and confirm host tracks passwordInput=true
    client.send_input(b"pw_mode\n", true).unwrap();
    wait_for_text(&mut client, "PW_MODE_ACTIVE", Duration::from_secs(5));
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let st = client.request_json(&json!({ "op": "status" })).unwrap();
        if st["passwordInput"] == true {
            break;
        }
        assert!(Instant::now() < deadline, "timed out waiting for passwordInput=true");
        std::thread::sleep(Duration::from_millis(20));
    }

    // 4. In password input mode, ALL keystrokes (single chars, named keys, and strings) MUST redact to ["<redacted>"]
    let k_pw1 = client
        .request_json(&json!({
            "op": "send_keys",
            "keys": ["s", "3", "c", "r", "e", "t", "Enter"]
        }))
        .unwrap();
    assert_eq!(k_pw1["ok"], true);

    let k_pw2 = client
        .request_json(&json!({
            "op": "send_keys",
            "keys": ["another-password-secret", "Enter"]
        }))
        .unwrap();
    assert_eq!(k_pw2["ok"], true);

    let stop_res = client
        .request_json(&json!({ "op": "stop_recording" }))
        .unwrap();
    assert_eq!(stop_res["ok"], true);

    let raw_cast = fs::read_to_string(&cast_path).unwrap();
    for forbidden in [
        "super-secret-token",
        "C-also-secret",
        "密码123",
        "another-password-secret",
        "\"s\"",
        "\"3\"",
    ] {
        assert!(
            !raw_cast.contains(forbidden),
            "recorded cast leaked sensitive key material {forbidden:?}:\n{raw_cast}"
        );
    }

    let key_events: Vec<Vec<String>> = raw_cast
        .lines()
        .skip(1)
        .filter_map(|line| {
            let v: serde_json::Value = serde_json::from_str(line).ok()?;
            if v[1].as_str() == Some("k") {
                serde_json::from_str(v[2].as_str()?).ok()
            } else {
                None
            }
        })
        .collect();

    assert_eq!(
        key_events,
        vec![
            vec!["Up", "C-c", "S-Tab", "k", "Enter"],
            vec!["<text:18>", "<text:13>", "<text:5>", "Enter"],
            vec!["<redacted>"],
            vec!["<redacted>"],
        ],
        "unexpected recorded key events:\n{raw_cast}"
    );

    let _ = client.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}

/// Poll a pipe fd until `needle` appears or `timeout` elapses, returning all accumulated text.
fn wait_pipe_text(fd: std::os::fd::RawFd, needle: &str, timeout: Duration) -> String {
    let deadline = Instant::now() + timeout;
    let mut acc = String::new();
    let mut buf = [0u8; 4096];
    while Instant::now() < deadline {
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let rc = unsafe { libc::poll(&mut pfd, 1, 200) };
        if rc > 0 && (pfd.revents & libc::POLLIN) != 0 {
            let n = unsafe {
                libc::read(fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len())
            };
            if n > 0 {
                acc.push_str(&String::from_utf8_lossy(&buf[..n as usize]));
            } else if n == 0 {
                break;
            }
        }
        if acc.contains(needle) {
            return acc;
        }
    }
    panic!("timed out waiting for {needle:?}; accumulated output:\n{acc}");
}

#[test]
fn integration_pty_stdio_relays_data_binary_resize_and_clean_control_exit() {
    use std::io::Write;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::process::CommandExt;

    // Control channel is fd 3 in the child. Create a pipe with CLOEXEC on both ends (using
    // portable pipe + fcntl so macOS builds too), then dup the read end onto fd 3 in the child
    // and clear CLOEXEC so it survives exec of `riffet-mux` (pty_stdio re-arms CLOEXEC itself
    // before spawning the shell).
    let mut pipefds = [-1 as libc::c_int; 2];
    assert_eq!(
        unsafe { libc::pipe(pipefds.as_mut_ptr()) },
        0,
        "pipe failed"
    );
    for fd in pipefds {
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFD);
            assert!(flags >= 0, "F_GETFD failed");
            assert_eq!(libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC), 0, "F_SETFD failed");
        }
    }
    let ctrl_r = pipefds[0];
    let ctrl_w = pipefds[1];

    let mut cmd = Command::new(bin_path());
    cmd.args(["pty-stdio", "/bin/sh", "80", "24"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let ctrl_r_child = ctrl_r;
    unsafe {
        cmd.pre_exec(move || {
            if libc::dup2(ctrl_r_child, 3) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            let flags = libc::fcntl(3, libc::F_GETFD);
            if flags >= 0 {
                let _ = libc::fcntl(3, libc::F_SETFD, flags & !libc::FD_CLOEXEC);
            }
            Ok(())
        });
    }

    let mut child = cmd.spawn().expect("spawn riffet-mux pty-stdio");
    // The parent must close its copy of the read end, otherwise dropping the write end below
    // would not deliver EOF to the child's fd 3.
    unsafe {
        libc::close(ctrl_r);
    }
    let mut ctrl_writer = unsafe { std::fs::File::from_raw_fd(ctrl_w) };
    let mut stdin = child.stdin.take().expect("stdin pipe");
    let stdout = child.stdout.take().expect("stdout pipe");
    let mut stderr = child.stderr.take().expect("stderr pipe");

    // Send data through fd 0 and receive it echoed/executed on fd 1.
    stdin
        .write_all(b"echo PTY_STDIO_HELLO_7\n")
        .expect("write stdin");
    stdin.flush().expect("flush stdin");
    let hello = wait_pipe_text(stdout.as_raw_fd(), "PTY_STDIO_HELLO_7", Duration::from_secs(15));
    assert!(hello.contains("PTY_STDIO_HELLO_7"));

    // Binary resize frame over fd 3: two little-endian u16 dimensions (cols=100, rows=30).
    ctrl_writer
        .write_all(&[100u8, 0, 30, 0])
        .expect("write resize frame");
    ctrl_writer.flush().expect("flush control");

    // `stty size` prints "<rows> <cols>"; the frame is handled before pending stdin each loop.
    stdin.write_all(b"stty size\n").expect("write stty size");
    stdin.flush().expect("flush stdin");
    let size_out = wait_pipe_text(stdout.as_raw_fd(), "30 100", Duration::from_secs(10));
    assert!(
        size_out.contains("30 100"),
        "resize frame did not change winsize; output:\n{size_out}"
    );

    // Closing the control write end gives fd 3 EOF; pty-stdio exits 128+SIGHUP = 129 cleanly.
    drop(ctrl_writer);
    let status = child.wait().expect("wait pty-stdio");
    let mut err = String::new();
    let _ = std::io::Read::read_to_string(&mut stderr, &mut err);
    assert_eq!(
        status.code(),
        Some(129),
        "expected clean 129 exit, got {status}; stderr:\n{err}"
    );
}

#[test]
fn integration_send_mouse_is_recorded_and_replay_at_actions_stops_at_m() {
    let tmp = TempMuxDir::new("mouse-rec");
    let host = SpawnedHost::start(&tmp.path, "mouse-rec-term", 30_000);
    let mut client = MuxClient::connect(&host.sock).unwrap();

    // Enable X10 + SGR 1006 mouse tracking so send_mouse encodes real bytes, then keep the
    // shell alive with `cat`.
    let script = r#"
stty raw -echo
printf '\033[?1000h\033[?1006hMOUSE_REC_READY\r\n'
cat
"#;
    let _ = client
        .request_json(&json!({
            "op": "create",
            "cols": 80,
            "rows": 24,
            "cellWidthPx": 10,
            "cellHeightPx": 20,
            "cwd": "/tmp",
            "command": "/bin/sh",
            "args": ["-c", script],
            "env": { "PATH": "/usr/bin:/bin", "TERM": "xterm-256color" }
        }))
        .unwrap();
    wait_for_text(&mut client, "MOUSE_REC_READY", Duration::from_secs(10));

    let trace_path = tmp.path.join("mouse.cast");
    let start = client
        .request_json(&json!({
            "op": "start_recording",
            "path": trace_path.to_str().unwrap(),
            "includeInitialSeed": false
        }))
        .unwrap();
    assert_eq!(start["ok"], true);

    // x=25 -> floor(25/10)=col 2; y=65 -> floor(65/20)=row 3 (zero-based grid cells).
    let mouse = client
        .request_json(&json!({
            "op": "send_mouse",
            "action": "press",
            "button": "left",
            "x": 25.0,
            "y": 65.0
        }))
        .unwrap();
    assert_eq!(mouse["ok"], true);
    assert_eq!(mouse["bytesWritten"], 9);

    let stop = client
        .request_json(&json!({ "op": "stop_recording" }))
        .unwrap();
    assert_eq!(stop["ok"], true);

    // The raw trace must contain a structured "m" event with redacted metadata.
    let raw_trace = fs::read_to_string(&trace_path).unwrap();
    let mut recorded_m: Option<serde_json::Value> = None;
    for line in raw_trace.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let Some(arr) = v.as_array() else { continue };
        if arr.get(1).and_then(|k| k.as_str()) == Some("m") {
            let data = serde_json::from_str::<serde_json::Value>(
                arr[2].as_str().expect("m data must be a string"),
            )
            .expect("m data must be a JSON object string");
            recorded_m = Some(data);
        }
    }
    let recorded_m = recorded_m.expect("trace missing recorded m event");
    assert_eq!(recorded_m["action"], "press");
    assert_eq!(recorded_m["button"], "left");
    assert_eq!(recorded_m["col"], 2);
    assert_eq!(recorded_m["row"], 3);
    assert_eq!(recorded_m["mods"], json!([]));

    // `replay --at-actions` must emit the m checkpoint followed only by the final end record.
    let replay = Command::new(bin_path())
        .args([
            "replay",
            "--trace",
            trace_path.to_str().unwrap(),
            "--at-actions",
        ])
        .output()
        .expect("run replay --at-actions");
    assert!(
        replay.status.success(),
        "replay failed: stderr={}",
        String::from_utf8_lossy(&replay.stderr)
    );
    let records: Vec<serde_json::Value> = String::from_utf8(replay.stdout)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).expect("valid replay JSONL"))
        .collect();
    assert_eq!(records.len(), 2, "expected m + end records: {records:?}");
    assert_eq!(records[0]["event"], "m");
    let replay_m: serde_json::Value =
        serde_json::from_str(records[0]["data"].as_str().unwrap()).unwrap();
    assert_eq!(replay_m["action"], "press");
    assert_eq!(replay_m["button"], "left");
    assert_eq!(replay_m["col"], 2);
    assert_eq!(replay_m["row"], 3);
    assert_eq!(records[1]["event"], "end");

    let _ = client.request_json(&json!({ "op": "kill", "graceMs": 500 }));
    let _ = client.request_json(&json!({ "op": "ack_destroy" }));
}
