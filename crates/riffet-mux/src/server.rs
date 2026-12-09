use crate::keys;
use crate::proc_info;
use crate::protocol::{
    Frame, FrameDecoder, FRAME_HEADER_LEN, KIND_INPUT_BYTES, KIND_REQ_JSON, MAX_FRAME_PAYLOAD,
};
use crate::pty::{zeroize_string_map, PtyChild, PtySpawnSpec};
use crate::seed;
use crate::surface;
use crate::vt::{
    parse_color_value, AppearanceConfig, VtEngine, DEFAULT_SCROLLBACK_MAX_BYTES,
    DEFAULT_SCROLLBACK_MAX_LINES,
};
use crate::{MUX_VERSION, PROTOCOL_VERSION, VT_VERSION};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{self, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const OUTPUT_TAIL_CAP: usize = 512 * 1024;
const MAX_PTY_READ_PER_TICK: usize = 64 * 1024;
const MAX_PTY_DRAIN_BYTES: usize = 4 * 1024 * 1024;
const MAX_PTY_DRAIN_MS: u64 = 100;
const MAX_CLIENT_WRITE_BUF: usize = 8 * 1024 * 1024;
const MAX_CLIENT_READ_PER_TICK: usize = 256 * 1024;
const MAX_CLIENT_DECODER_BUF: usize = MAX_FRAME_PAYLOAD + FRAME_HEADER_LEN;
const MAX_CLIENTS: usize = 64;
const MAX_PTY_WRITE_QUEUE_BYTES: usize = 4 * 1024 * 1024;
const MAX_KILL_GRACE_MS: u64 = 10_000;

static SIGNAL_PIPE_WR: AtomicI32 = AtomicI32::new(-1);

extern "C" fn signal_handler(sig: libc::c_int) {
    let fd = SIGNAL_PIPE_WR.load(Ordering::Relaxed);
    if fd >= 0 {
        let byte = (sig as u8).to_ne_bytes();
        unsafe {
            let _ = libc::write(fd, byte.as_ptr() as *const libc::c_void, 1);
        }
    }
}

pub struct ServeConfig {
    pub socket_path: PathBuf,
    pub state_dir: PathBuf,
    pub terminal_id: String,
    pub dead_retention_ms: u64,
    pub detach_stdio: bool,
}

struct ClientConn {
    fd: RawFd,
    decoder: FrameDecoder,
    write_queue: VecDeque<Vec<u8>>,
    write_offset: usize,
    queued_bytes: usize,
    subscribed: bool,
    peer_eof: bool,
    closing: bool,
}

impl ClientConn {
    fn new(fd: RawFd) -> Self {
        Self {
            fd,
            decoder: FrameDecoder::new(),
            write_queue: VecDeque::new(),
            write_offset: 0,
            queued_bytes: 0,
            subscribed: false,
            peer_eof: false,
            closing: false,
        }
    }

    fn enqueue(&mut self, frame: &Frame) {
        let bytes = frame.encode();
        if self.queued_bytes + bytes.len() > MAX_CLIENT_WRITE_BUF {
            // Slow viewer backpressure protection: disconnect rather than stalling host loop
            self.closing = true;
            return;
        }
        self.queued_bytes += bytes.len();
        self.write_queue.push_back(bytes);
    }

    fn has_pending_write(&self) -> bool {
        !self.write_queue.is_empty()
    }

    fn flush_writes(&mut self) -> bool {
        while let Some(front) = self.write_queue.front() {
            let rem = &front[self.write_offset..];
            let n = unsafe {
                libc::write(self.fd, rem.as_ptr() as *const libc::c_void, rem.len())
            };
            if n > 0 {
                let n = n as usize;
                self.write_offset += n;
                self.queued_bytes = self.queued_bytes.saturating_sub(n);
                if self.write_offset >= front.len() {
                    self.write_queue.pop_front();
                    self.write_offset = 0;
                }
            } else if n == 0 {
                return false;
            } else {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::WouldBlock {
                    return true;
                }
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return false;
            }
        }
        true
    }
}

impl Drop for ClientConn {
    fn drop(&mut self) {
        if self.fd >= 0 {
            unsafe {
                libc::close(self.fd);
            }
            self.fd = -1;
        }
    }
}

struct MuxHost {
    config: ServeConfig,
    start_mono: Instant,
    started_at_ms: u64,
    pty_created_at_ms: Option<u64>,
    pty: Option<PtyChild>,
    vt: Option<VtEngine>,
    pty_write_queue: VecDeque<Vec<u8>>,
    pty_write_offset: usize,
    pty_write_queued_bytes: usize,
    output_seq: u64,
    output_revision: u64,
    last_output_mono: Option<Instant>,
    last_output_mono_ms: u64,
    last_output_wall_ms: u64,
    output_tail: VecDeque<u8>,
    meta: HashMap<String, Value>,
    tracked_title: String,
    tracked_cwd: String,
    tracked_fg_command: String,
    child_exited: bool,
    exit_code: Option<i32>,
    exit_signal: Option<i32>,
    exited_at: Option<Instant>,
    clients: Vec<ClientConn>,
    should_exit: bool,
    last_proc_probe: Instant,
}

impl MuxHost {
    fn new(config: ServeConfig) -> Self {
        let now = Instant::now();
        let started_at_ms = Self::wall_ms();
        Self {
            config,
            start_mono: now,
            started_at_ms,
            pty_created_at_ms: None,
            pty: None,
            vt: None,
            pty_write_queue: VecDeque::new(),
            pty_write_offset: 0,
            pty_write_queued_bytes: 0,
            output_seq: 0,
            output_revision: 0,
            last_output_mono: None,
            last_output_mono_ms: 0,
            last_output_wall_ms: 0,
            output_tail: VecDeque::new(),
            meta: HashMap::new(),
            tracked_title: String::new(),
            tracked_cwd: String::new(),
            tracked_fg_command: String::new(),
            child_exited: false,
            exit_code: None,
            exit_signal: None,
            exited_at: None,
            clients: Vec::new(),
            should_exit: false,
            last_proc_probe: now,
        }
    }

    fn mono_ms(&self) -> u64 {
        self.start_mono.elapsed().as_millis() as u64
    }

    fn wall_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    fn quiet_ms(&self) -> u64 {
        self.last_output_mono
            .map(|t| t.elapsed().as_millis() as u64)
            .unwrap_or(0)
    }

    fn enqueue_pty_write(&mut self, bytes: Vec<u8>) -> bool {
        if bytes.is_empty() || self.child_exited {
            return true;
        }
        if self.pty_write_queued_bytes.saturating_add(bytes.len()) > MAX_PTY_WRITE_QUEUE_BYTES {
            self.flush_pty_writes();
            if self.pty_write_queued_bytes.saturating_add(bytes.len()) > MAX_PTY_WRITE_QUEUE_BYTES {
                return false;
            }
        }
        self.pty_write_queued_bytes += bytes.len();
        self.pty_write_queue.push_back(bytes);
        true
    }

    fn drain_vt_replies(&mut self) {
        if let Some(ref mut vt) = self.vt {
            for reply in vt.take_pty_replies() {
                if !reply.is_empty() && !self.child_exited {
                    if self.pty_write_queued_bytes.saturating_add(reply.len())
                        <= MAX_PTY_WRITE_QUEUE_BYTES
                    {
                        self.pty_write_queued_bytes += reply.len();
                        self.pty_write_queue.push_back(reply);
                    }
                }
            }
        }
    }

    fn flush_pty_writes(&mut self) {
        let master_fd = match self.pty {
            Some(ref p) if !p.closed => p.master_fd,
            _ => {
                self.pty_write_queue.clear();
                self.pty_write_offset = 0;
                self.pty_write_queued_bytes = 0;
                return;
            }
        };

        while let Some(front) = self.pty_write_queue.front() {
            let rem = &front[self.pty_write_offset..];
            let n = unsafe {
                libc::write(master_fd, rem.as_ptr() as *const libc::c_void, rem.len())
            };
            if n > 0 {
                let n = n as usize;
                self.pty_write_offset += n;
                self.pty_write_queued_bytes = self.pty_write_queued_bytes.saturating_sub(n);
                if self.pty_write_offset >= front.len() {
                    self.pty_write_queue.pop_front();
                    self.pty_write_offset = 0;
                }
            } else if n < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::WouldBlock {
                    break;
                }
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                // Broken PTY write (child closed)
                self.pty_write_queue.clear();
                self.pty_write_offset = 0;
                self.pty_write_queued_bytes = 0;
                break;
            } else {
                break;
            }
        }
    }

    fn ingest_pty_bytes(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }

        if let Some(ref mut vt) = self.vt {
            vt.vt_write(chunk);
        }
        self.drain_vt_replies();

        // Append to bounded 512 KiB output ring buffer
        if chunk.len() >= OUTPUT_TAIL_CAP {
            self.output_tail.clear();
            self.output_tail
                .extend(&chunk[chunk.len() - OUTPUT_TAIL_CAP..]);
        } else {
            let overflow = (self.output_tail.len() + chunk.len()).saturating_sub(OUTPUT_TAIL_CAP);
            if overflow > 0 {
                self.output_tail.drain(..overflow);
            }
            self.output_tail.extend(chunk);
        }

        self.output_seq += 1;
        self.output_revision += 1;
        self.last_output_mono = Some(Instant::now());
        self.last_output_mono_ms = self.mono_ms();
        self.last_output_wall_ms = Self::wall_ms();

        // Broadcast EVT_OUTPUT to all subscribed clients
        let out_frame = Frame::evt_output(
            self.output_seq,
            self.output_revision,
            self.last_output_mono_ms,
            chunk,
        );
        for client in &mut self.clients {
            if client.subscribed && !client.closing && !client.peer_eof {
                client.enqueue(&out_frame);
            }
        }

        // Broadcast command marks, sync_frame, and title/pwd meta updates
        self.broadcast_vt_events();
    }

    fn broadcast_vt_events(&mut self) {
        let mut marks = Vec::new();
        let mut sync_closed = false;
        let mut meta_changed = false;

        if let Some(ref mut vt) = self.vt {
            marks = vt.take_command_marks();
            sync_closed = vt.take_sync_frame_closed();
            let title_dirty = vt.take_title_dirty();
            let pwd_dirty = vt.take_pwd_dirty();
            if title_dirty {
                let t = vt.title();
                if t != self.tracked_title {
                    self.tracked_title = t;
                    meta_changed = true;
                }
            }
            if pwd_dirty {
                let p = vt.pwd();
                if !p.is_empty() && p != self.tracked_cwd {
                    self.tracked_cwd = p;
                    meta_changed = true;
                }
            }
        }

        for mark in marks {
            let ev = Frame::evt_json(&json!({
                "event": "command_mark",
                "mark": mark,
                "outputRevision": self.output_revision,
            }));
            self.broadcast_event(&ev);
        }

        if sync_closed {
            let ev = Frame::evt_json(&json!({
                "event": "sync_frame",
                "outputRevision": self.output_revision,
                "quietMs": self.quiet_ms(),
            }));
            self.broadcast_event(&ev);
        }

        if meta_changed {
            self.broadcast_meta_event();
        }
    }

    fn broadcast_meta_event(&mut self) {
        let ev = Frame::evt_json(&json!({
            "event": "meta",
            "title": self.tracked_title,
            "cwd": self.tracked_cwd,
            "fgCommand": self.tracked_fg_command,
        }));
        self.broadcast_event(&ev);
    }

    fn broadcast_event(&mut self, frame: &Frame) {
        for client in &mut self.clients {
            if !client.closing && !client.peer_eof {
                client.enqueue(frame);
            }
        }
    }

    fn probe_foreground_process(&mut self) {
        if self.child_exited {
            return;
        }
        let Some(ref pty) = self.pty else {
            return;
        };
        let mut changed = false;
        if let Some(cmd) = pty.foreground_command() {
            if cmd != self.tracked_fg_command {
                self.tracked_fg_command = cmd;
                changed = true;
            }
        }
        // Only probe OS cwd when OSC 7 has not provided one, or to keep cwd fresh
        let has_osc7 = self
            .vt
            .as_ref()
            .map(|v| !v.pwd().is_empty())
            .unwrap_or(false);
        if !has_osc7 {
            if let Some(cwd) = pty.foreground_cwd() {
                if cwd != self.tracked_cwd {
                    self.tracked_cwd = cwd;
                    changed = true;
                }
            }
        }
        if changed {
            self.broadcast_meta_event();
        }
    }

    /// Read from PTY master fd (bounded to `MAX_PTY_READ_PER_TICK` when `drain_all == false`,
    /// or `MAX_PTY_DRAIN_BYTES` and `MAX_PTY_DRAIN_MS` when `drain_all == true`).
    /// Returns true if EOF / EIO was observed.
    fn read_pty(&mut self, drain_all: bool) -> bool {
        let master_fd = match self.pty {
            Some(ref p) if !p.closed => p.master_fd,
            _ => return false,
        };

        let mut buf = [0u8; 16384];
        let mut total = 0usize;
        let mut saw_eof = false;
        let byte_limit = if drain_all {
            MAX_PTY_DRAIN_BYTES
        } else {
            MAX_PTY_READ_PER_TICK
        };
        let deadline = if drain_all {
            Some(Instant::now() + Duration::from_millis(MAX_PTY_DRAIN_MS))
        } else {
            None
        };

        loop {
            if total >= byte_limit {
                break;
            }
            if let Some(dl) = deadline {
                if Instant::now() >= dl {
                    break;
                }
            }
            let n = unsafe {
                libc::read(master_fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len())
            };
            if n > 0 {
                let n = n as usize;
                total += n;
                self.ingest_pty_bytes(&buf[..n]);
                self.flush_pty_writes();
            } else if n == 0 {
                saw_eof = true;
                break;
            } else {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::WouldBlock {
                    break;
                }
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                // Linux returns EIO when slave PTY closes
                saw_eof = true;
                break;
            }
        }

        saw_eof
    }

    fn handle_child_exit(&mut self) {
        if self.child_exited {
            return;
        }
        let exited = match self.pty {
            Some(ref p) => p.try_wait(),
            None => return,
        };
        let Some((code, sig)) = exited else {
            return;
        };

        // Drain remaining bytes from PTY master (bounded by byte & time caps) before finalizing exit
        let _ = self.read_pty(true);

        self.finalize_exit(code, sig);
    }

    fn kill_child_group(&mut self, sig: libc::c_int, grace_ms: u64) {
        if self.child_exited {
            return;
        }
        let Some(mut pty) = self.pty.take() else {
            return;
        };
        let master_fd = pty.master_fd;
        let mut buf = [0u8; 16384];
        let mut total_ingested = 0usize;
        let (code, term_sig) = pty.kill_group(sig, grace_ms, || {
            if master_fd < 0 {
                return;
            }
            let call_deadline = Instant::now() + Duration::from_millis(10);
            let mut call_bytes = 0usize;
            while call_bytes < MAX_PTY_READ_PER_TICK && Instant::now() < call_deadline {
                let n = unsafe {
                    libc::read(master_fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len())
                };
                if n > 0 {
                    let n = n as usize;
                    call_bytes += n;
                    if total_ingested < MAX_PTY_DRAIN_BYTES {
                        let keep = n.min(MAX_PTY_DRAIN_BYTES - total_ingested);
                        total_ingested += keep;
                        self.ingest_pty_bytes(&buf[..keep]);
                    }
                } else if n < 0 {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::Interrupted {
                        continue;
                    }
                    break;
                } else {
                    break;
                }
            }
        });
        self.pty = Some(pty);
        let _ = self.read_pty(true);
        self.finalize_exit(code, term_sig);
    }

    fn finalize_exit(&mut self, code: Option<i32>, sig: Option<i32>) {
        if self.child_exited {
            return;
        }
        self.child_exited = true;
        self.exit_code = code;
        self.exit_signal = sig;
        self.exited_at = Some(Instant::now());
        if let Some(ref mut pty) = self.pty {
            pty.close_master();
        }
        self.pty_write_queue.clear();
        self.pty_write_offset = 0;
        self.pty_write_queued_bytes = 0;

        let ev = Frame::evt_json(&json!({
            "event": "exit",
            "exitCode": code,
            "signal": sig,
            "outputRevision": self.output_revision,
        }));
        self.broadcast_event(&ev);
    }

    fn handle_client_frame(&mut self, client_idx: usize, frame: Frame) {
        match frame.kind {
            KIND_INPUT_BYTES => {
                if !frame.payload.is_empty() {
                    if !self.enqueue_pty_write(frame.payload) {
                        if frame.req_id > 0 {
                            let reply = Frame::res_json(
                                frame.req_id,
                                &json!({
                                    "ok": false,
                                    "code": "E_BUSY",
                                    "message": "PTY write queue full",
                                }),
                            );
                            self.clients[client_idx].enqueue(&reply);
                        }
                        return;
                    }
                    self.flush_pty_writes();
                }
                if frame.req_id > 0 {
                    let reply = Frame::res_json(frame.req_id, &json!({ "ok": true }));
                    self.clients[client_idx].enqueue(&reply);
                }
            }
            KIND_REQ_JSON => {
                let req_id = frame.req_id;
                let parsed: Value = match serde_json::from_slice(&frame.payload) {
                    Ok(v) => v,
                    Err(e) => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": format!("invalid json: {}", e) }),
                        );
                        self.clients[client_idx].enqueue(&reply);
                        return;
                    }
                };
                self.dispatch_rpc(client_idx, req_id, &parsed);
            }
            _ => {
                let reply = Frame::res_json(
                    frame.req_id,
                    &json!({ "ok": false, "error": format!("unknown frame kind 0x{:02x}", frame.kind) }),
                );
                self.clients[client_idx].enqueue(&reply);
            }
        }
    }

    fn dispatch_rpc(&mut self, client_idx: usize, req_id: u32, req: &Value) {
        let op = req.get("op").and_then(|v| v.as_str()).unwrap_or("");
        match op {
            "hello" => {
                let reply = Frame::res_json(
                    req_id,
                    &json!({
                        "ok": true,
                        "daemonVersion": MUX_VERSION,
                        "vtVersion": VT_VERSION,
                        "protocolVersion": PROTOCOL_VERSION,
                        "capabilities": [
                            "seed",
                            "continuation",
                            "surface_frame",
                            "read_text",
                            "paste",
                            "send_keys",
                            "appearance",
                            "osc133",
                            "sync_frame",
                            "output_tail"
                        ],
                        "terminalId": self.config.terminal_id,
                        "pid": std::process::id(),
                    }),
                );
                self.clients[client_idx].enqueue(&reply);
            }

            "create" => {
                // Idempotent: if already created, return current terminal status
                if let Some(ref pty) = self.pty {
                    let cols = self.vt.as_ref().map(|v| v.cols()).unwrap_or(0);
                    let rows = self.vt.as_ref().map(|v| v.rows()).unwrap_or(0);
                    let reply = Frame::res_json(
                        req_id,
                        &json!({
                            "ok": true,
                            "created": false,
                            "alreadyCreated": true,
                            "pid": pty.pid,
                            "cols": cols,
                            "rows": rows,
                            "alive": !self.child_exited,
                        }),
                    );
                    self.clients[client_idx].enqueue(&reply);
                    return;
                }

                let command = match req.get("command").and_then(|v| v.as_str()) {
                    Some(c) if !c.is_empty() => c,
                    _ => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": "create requires non-empty 'command'" }),
                        );
                        self.clients[client_idx].enqueue(&reply);
                        return;
                    }
                };
                let args: Vec<String> = req
                    .get("args")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                let cwd = req.get("cwd").and_then(|v| v.as_str());
                let cols = req
                    .get("cols")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(100)
                    .clamp(1, 1000) as u16;
                let rows = req
                    .get("rows")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(40)
                    .clamp(1, 1000) as u16;
                let sb_bytes = req
                    .get("scrollbackMaxBytes")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize)
                    .unwrap_or(DEFAULT_SCROLLBACK_MAX_BYTES);
                let sb_lines = req
                    .get("scrollbackMaxLines")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize)
                    .unwrap_or(DEFAULT_SCROLLBACK_MAX_LINES);

                let env_map = extract_string_map(req.get("env"));
                let secret_env_map = extract_string_map(req.get("secretEnv"));

                let mut appearance = AppearanceConfig::default();
                let app_src = req.get("appearance").unwrap_or(req);
                if let Some(fg) = app_src
                    .get("fg")
                    .or_else(|| app_src.get("foreground"))
                    .and_then(parse_color_value)
                {
                    appearance.fg = fg;
                }
                if let Some(bg) = app_src
                    .get("bg")
                    .or_else(|| app_src.get("background"))
                    .and_then(parse_color_value)
                {
                    appearance.bg = bg;
                }
                if let Some(scheme) = app_src.get("scheme").and_then(|v| v.as_str()) {
                    appearance.dark = scheme != "light";
                }

                if let Some(meta_obj) = req.get("meta").and_then(|v| v.as_object()) {
                    for (k, v) in meta_obj {
                        if !v.is_null() {
                            self.meta.insert(k.clone(), v.clone());
                        }
                    }
                }

                let vt = match VtEngine::new(cols, rows, sb_bytes, sb_lines, appearance) {
                    Ok(v) => v,
                    Err(e) => {
                        let reply = Frame::res_json(req_id, &json!({ "ok": false, "error": e }));
                        self.clients[client_idx].enqueue(&reply);
                        return;
                    }
                };

                let spawn_res = PtyChild::spawn(PtySpawnSpec {
                    command,
                    args: &args,
                    cwd,
                    env: &env_map,
                    secret_env: &secret_env_map,
                    cols,
                    rows,
                });
                zeroize_string_map(secret_env_map);
                let pty = match spawn_res {
                    Ok(p) => p,
                    Err(e) => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": format!("spawn failed: {}", e) }),
                        );
                        self.clients[client_idx].enqueue(&reply);
                        return;
                    }
                };

                let child_pid = pty.pid;
                if let Some(c) = cwd {
                    self.tracked_cwd = c.to_string();
                }
                self.tracked_fg_command = Path::new(command)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or(command)
                    .to_string();
                self.vt = Some(vt);
                self.pty = Some(pty);
                self.pty_created_at_ms = Some(Self::wall_ms());

                let reply = Frame::res_json(
                    req_id,
                    &json!({
                        "ok": true,
                        "created": true,
                        "alreadyCreated": false,
                        "pid": child_pid,
                        "cols": cols,
                        "rows": rows,
                        "alive": true,
                    }),
                );
                self.clients[client_idx].enqueue(&reply);
            }

            "status" => {
                let cols = self.vt.as_ref().map(|v| v.cols()).unwrap_or(0);
                let rows = self.vt.as_ref().map(|v| v.rows()).unwrap_or(0);
                let alt = self
                    .vt
                    .as_ref()
                    .map(|v| v.is_alternate_screen())
                    .unwrap_or(false);
                let sync_active = self.vt.as_ref().map(|v| v.sync_active()).unwrap_or(false);
                let subscribers = self.clients.iter().filter(|c| c.subscribed).count();
                let created_at = self.pty_created_at_ms.unwrap_or(self.started_at_ms);
                let reply = Frame::res_json(
                    req_id,
                    &json!({
                        "ok": true,
                        "terminalId": self.config.terminal_id,
                        "daemonPid": std::process::id(),
                        "created": self.pty.is_some(),
                        "createdAt": created_at,
                        "alive": self.pty.is_some() && !self.child_exited,
                        "paneDead": self.child_exited,
                        "childPid": self.pty.as_ref().map(|p| p.pid),
                        "cols": cols,
                        "rows": rows,
                        "alternateScreen": alt,
                        "outputSeq": self.output_seq,
                        "outputRevision": self.output_revision,
                        "lastOutputAtMs": self.last_output_wall_ms,
                        "quietMs": self.quiet_ms(),
                        "syncActive": sync_active,
                        "exitCode": self.exit_code,
                        "signal": self.exit_signal,
                        "title": self.tracked_title,
                        "cwd": self.tracked_cwd,
                        "fgCommand": self.tracked_fg_command,
                        "subscribers": subscribers,
                    }),
                );
                self.clients[client_idx].enqueue(&reply);
            }

            "subscribe" => {
                let want_seed = req
                    .get("wantSeed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let max_sb = req
                    .get("maxScrollbackRows")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize)
                    .unwrap_or(DEFAULT_SCROLLBACK_MAX_LINES);

                let (seed_bytes, in_ground) = if want_seed {
                    if let Some(ref vt) = self.vt {
                        match seed::build_seed_with_meta(vt, max_sb) {
                            Ok(s) => (s.bytes, s.in_ground),
                            Err(e) => {
                                let reply = Frame::res_json(
                                    req_id,
                                    &json!({ "ok": false, "error": e }),
                                );
                                self.clients[client_idx].enqueue(&reply);
                                return;
                            }
                        }
                    } else {
                        (Vec::new(), true)
                    }
                } else {
                    let in_ground = self.vt.as_ref().map(|v| v.is_vt_ground()).unwrap_or(true);
                    (Vec::new(), in_ground)
                };

                // Mark subscribed in the exact same single-threaded event boundary as `seq`
                self.clients[client_idx].subscribed = true;
                let cols = self.vt.as_ref().map(|v| v.cols()).unwrap_or(0);
                let rows = self.vt.as_ref().map(|v| v.rows()).unwrap_or(0);
                let alt = self
                    .vt
                    .as_ref()
                    .map(|v| v.is_alternate_screen())
                    .unwrap_or(false);
                let meta = json!({
                    "ok": true,
                    "seq": self.output_seq,
                    "outputRevision": self.output_revision,
                    "cols": cols,
                    "rows": rows,
                    "alternateScreen": alt,
                    "inGround": in_ground,
                    "paneDead": self.child_exited,
                    "exitCode": self.exit_code,
                    "signal": self.exit_signal,
                    "title": self.tracked_title,
                    "cwd": self.tracked_cwd,
                    "fgCommand": self.tracked_fg_command,
                });
                let reply = Frame::res_bytes(req_id, &meta, &seed_bytes);
                self.clients[client_idx].enqueue(&reply);
            }

            "unsubscribe" => {
                self.clients[client_idx].subscribed = false;
                let reply = Frame::res_json(req_id, &json!({ "ok": true }));
                self.clients[client_idx].enqueue(&reply);
            }

            "paste" => {
                let text = req.get("text").and_then(|v| v.as_str()).unwrap_or("");
                let encoded = match self.vt {
                    Some(ref mut vt) => match vt.paste(text) {
                        Ok(b) => b,
                        Err(e) => {
                            let reply =
                                Frame::res_json(req_id, &json!({ "ok": false, "error": e }));
                            self.clients[client_idx].enqueue(&reply);
                            return;
                        }
                    },
                    None => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": "terminal not created" }),
                        );
                        self.clients[client_idx].enqueue(&reply);
                        return;
                    }
                };
                let n = encoded.len();
                if !self.enqueue_pty_write(encoded) {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({
                            "ok": false,
                            "code": "E_BUSY",
                            "message": "PTY write queue full",
                        }),
                    );
                    self.clients[client_idx].enqueue(&reply);
                    return;
                }
                self.flush_pty_writes();
                let reply = Frame::res_json(req_id, &json!({ "ok": true, "bytesWritten": n }));
                self.clients[client_idx].enqueue(&reply);
            }

            "send_keys" => {
                let keys_list: Vec<String> = req
                    .get("keys")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|x| x.as_str().map(|s| s.to_string()))
                            .collect()
                    })
                    .unwrap_or_default();
                let encoded = match self.vt {
                    Some(ref mut vt) => match keys::encode_keys(vt, &keys_list) {
                        Ok(b) => b,
                        Err(e) => {
                            let reply =
                                Frame::res_json(req_id, &json!({ "ok": false, "error": e }));
                            self.clients[client_idx].enqueue(&reply);
                            return;
                        }
                    },
                    None => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": "terminal not created" }),
                        );
                        self.clients[client_idx].enqueue(&reply);
                        return;
                    }
                };
                let n = encoded.len();
                if !self.enqueue_pty_write(encoded) {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({
                            "ok": false,
                            "code": "E_BUSY",
                            "message": "PTY write queue full",
                        }),
                    );
                    self.clients[client_idx].enqueue(&reply);
                    return;
                }
                self.flush_pty_writes();
                let reply = Frame::res_json(req_id, &json!({ "ok": true, "bytesWritten": n }));
                self.clients[client_idx].enqueue(&reply);
            }

            "resize" => {
                let cols = req
                    .get("cols")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    .clamp(1, 1000) as u16;
                let rows = req
                    .get("rows")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    .clamp(1, 1000) as u16;
                let cell_w = req
                    .get("cellWidthPx")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as u32);
                let cell_h = req
                    .get("cellHeightPx")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as u32);

                if let Some(ref mut vt) = self.vt {
                    if let Err(e) = vt.resize(cols, rows, cell_w, cell_h) {
                        let reply = Frame::res_json(req_id, &json!({ "ok": false, "error": e }));
                        self.clients[client_idx].enqueue(&reply);
                        return;
                    }
                } else {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal not created" }),
                    );
                    self.clients[client_idx].enqueue(&reply);
                    return;
                }
                self.drain_vt_replies();
                if let Some(ref pty) = self.pty {
                    let _ = pty.resize(cols, rows);
                }
                self.flush_pty_writes();

                let reply = Frame::res_json(req_id, &json!({ "ok": true, "cols": cols, "rows": rows }));
                self.clients[client_idx].enqueue(&reply);
            }

            "set_appearance" => {
                let reset = req
                    .get("reset")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let fg = req
                    .get("fg")
                    .or_else(|| req.get("foreground"))
                    .and_then(parse_color_value);
                let bg = req
                    .get("bg")
                    .or_else(|| req.get("background"))
                    .and_then(parse_color_value);
                let dark = req
                    .get("scheme")
                    .and_then(|v| v.as_str())
                    .map(|s| s != "light");
                if let Some(ref mut vt) = self.vt {
                    if reset {
                        vt.reset_appearance();
                    }
                    vt.set_appearance(fg, bg, dark);
                    let reply = Frame::res_json(req_id, &json!({ "ok": true }));
                    self.clients[client_idx].enqueue(&reply);
                } else {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal not created" }),
                    );
                    self.clients[client_idx].enqueue(&reply);
                }
            }

            "surface_frame" => {
                let captured_at_ms = Self::wall_ms();
                let quiet_ms = self.quiet_ms();
                let pane_dead = self.child_exited;
                let rev = self.output_revision;
                let last_out = self.last_output_wall_ms;
                let result = match self.vt {
                    Some(ref mut vt) => surface::capture_surface_frame(
                        vt,
                        pane_dead,
                        rev,
                        captured_at_ms,
                        last_out,
                        quiet_ms,
                    ),
                    None => Err("terminal not created".into()),
                };
                let reply = match result {
                    Ok(frame) => Frame::res_json(req_id, &json!({ "ok": true, "frame": frame })),
                    Err(e) => Frame::res_json(req_id, &json!({ "ok": false, "error": e })),
                };
                self.clients[client_idx].enqueue(&reply);
            }

            "read_text" => {
                let mode = req
                    .get("mode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("plain_trimmed");
                let sb = req
                    .get("scrollbackRows")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize);
                let reply = match self.vt {
                    Some(ref vt) => match vt.read_text(mode, sb) {
                        Ok(text) => Frame::res_json(
                            req_id,
                            &json!({ "ok": true, "mode": mode, "text": text }),
                        ),
                        Err(e) => Frame::res_json(req_id, &json!({ "ok": false, "error": e })),
                    },
                    None => Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal not created" }),
                    ),
                };
                self.clients[client_idx].enqueue(&reply);
            }

            "grid_diagnostics" => {
                let reply = match self.vt {
                    Some(ref vt) => Frame::res_json(
                        req_id,
                        &json!({ "ok": true, "diagnostics": vt.grid_diagnostics() }),
                    ),
                    None => Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal not created" }),
                    ),
                };
                self.clients[client_idx].enqueue(&reply);
            }

            "get_meta" => {
                let reply = if let Some(key) = req.get("key").and_then(|v| v.as_str()) {
                    let val = self.meta.get(key).cloned().unwrap_or(Value::Null);
                    Frame::res_json(req_id, &json!({ "ok": true, "key": key, "value": val }))
                } else {
                    Frame::res_json(
                        req_id,
                        &json!({
                            "ok": true,
                            "meta": self.meta,
                            "title": self.tracked_title,
                            "cwd": self.tracked_cwd,
                            "fgCommand": self.tracked_fg_command,
                        }),
                    )
                };
                self.clients[client_idx].enqueue(&reply);
            }

            "set_meta" => {
                if let Some(entries) = req
                    .get("entries")
                    .or_else(|| req.get("meta"))
                    .and_then(|v| v.as_object())
                {
                    for (k, v) in entries {
                        if v.is_null() {
                            self.meta.remove(k);
                        } else {
                            self.meta.insert(k.clone(), v.clone());
                        }
                    }
                }
                if let Some(key) = req.get("key").and_then(|v| v.as_str()) {
                    match req.get("value") {
                        Some(v) if !v.is_null() => {
                            self.meta.insert(key.to_string(), v.clone());
                        }
                        _ => {
                            self.meta.remove(key);
                        }
                    }
                }
                let reply = Frame::res_json(req_id, &json!({ "ok": true }));
                self.clients[client_idx].enqueue(&reply);
            }

            "read_output_tail" => {
                let max_bytes = req
                    .get("maxBytes")
                    .and_then(|v| v.as_u64())
                    .map(|n| (n as usize).min(OUTPUT_TAIL_CAP))
                    .unwrap_or(OUTPUT_TAIL_CAP);
                let total = self.output_tail.len();
                let take = total.min(max_bytes);
                let skip = total - take;
                let mut raw = Vec::with_capacity(take);
                for &b in self.output_tail.iter().skip(skip) {
                    raw.push(b);
                }
                let meta = json!({
                    "ok": true,
                    "seq": self.output_seq,
                    "totalTailBytes": total,
                });
                let reply = Frame::res_bytes(req_id, &meta, &raw);
                self.clients[client_idx].enqueue(&reply);
            }

            "kill" => {
                let sig = parse_signal(req.get("signal")).unwrap_or(libc::SIGTERM);
                let grace_ms = match req.get("graceMs") {
                    Some(v) if v.is_u64() => v.as_u64().unwrap().min(MAX_KILL_GRACE_MS),
                    Some(v) if v.is_i64() => {
                        v.as_i64().unwrap().clamp(0, MAX_KILL_GRACE_MS as i64) as u64
                    }
                    Some(v) if v.is_f64() => {
                        let f = v.as_f64().unwrap();
                        if f.is_finite() {
                            f.clamp(0.0, MAX_KILL_GRACE_MS as f64) as u64
                        } else {
                            2000
                        }
                    }
                    _ => 2000,
                };

                self.kill_child_group(sig, grace_ms);

                let reply = Frame::res_json(
                    req_id,
                    &json!({
                        "ok": true,
                        "paneDead": self.child_exited,
                        "exitCode": self.exit_code,
                        "signal": self.exit_signal,
                    }),
                );
                self.clients[client_idx].enqueue(&reply);
            }

            "ack_destroy" | "ackDestroy" => {
                self.should_exit = true;
                let reply = Frame::res_json(req_id, &json!({ "ok": true }));
                self.clients[client_idx].enqueue(&reply);
            }

            other => {
                let reply = Frame::res_json(
                    req_id,
                    &json!({ "ok": false, "error": format!("unknown op '{}'", other) }),
                );
                self.clients[client_idx].enqueue(&reply);
            }
        }
    }
}

fn extract_string_map(v: Option<&Value>) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    if let Some(obj) = v.and_then(|x| x.as_object()) {
        for (k, val) in obj {
            if let Some(s) = val.as_str() {
                map.insert(k.clone(), s.to_string());
            }
        }
    }
    map
}

fn parse_signal(v: Option<&Value>) -> Option<libc::c_int> {
    let v = v?;
    if let Some(n) = v.as_i64() {
        return Some(n as libc::c_int);
    }
    let s = v.as_str()?.trim().to_ascii_uppercase();
    let s = s.strip_prefix("SIG").unwrap_or(&s);
    match s {
        "HUP" => Some(libc::SIGHUP),
        "INT" => Some(libc::SIGINT),
        "QUIT" => Some(libc::SIGQUIT),
        "KILL" => Some(libc::SIGKILL),
        "TERM" => Some(libc::SIGTERM),
        "USR1" => Some(libc::SIGUSR1),
        "USR2" => Some(libc::SIGUSR2),
        _ => None,
    }
}

fn set_fd_flags(fd: RawFd, nonblock: bool, cloexec: bool) -> io::Result<()> {
    if cloexec {
        let f = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        if f < 0 || unsafe { libc::fcntl(fd, libc::F_SETFD, f | libc::FD_CLOEXEC) } < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    if nonblock {
        let f = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if f < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, f | libc::O_NONBLOCK) } < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn acquire_socket_lock(sock_path: &Path) -> io::Result<(File, PathBuf)> {
    let mut lock_os = sock_path.as_os_str().to_os_string();
    lock_os.push(".lock");
    let lock_path = PathBuf::from(lock_os);
    let file = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)?;
    let _ = fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o600));
    let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    if rc != 0 {
        return Err(io::Error::new(
            io::ErrorKind::AddrInUse,
            format!("socket already owned by another riffet-mux: {}", sock_path.display()),
        ));
    }
    Ok((file, lock_path))
}

fn install_signal_pipe() -> io::Result<(RawFd, RawFd)> {
    let mut fds = [-1 as RawFd; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    set_fd_flags(fds[0], true, true)?;
    set_fd_flags(fds[1], true, true)?;
    SIGNAL_PIPE_WR.store(fds[1], Ordering::SeqCst);

    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
        for &sig in &[libc::SIGCHLD, libc::SIGTERM, libc::SIGINT] {
            let mut sa: libc::sigaction = std::mem::zeroed();
            sa.sa_sigaction = signal_handler as *const () as usize;
            libc::sigemptyset(&mut sa.sa_mask);
            sa.sa_flags = libc::SA_RESTART;
            libc::sigaction(sig, &sa, std::ptr::null_mut());
        }
    }
    Ok((fds[0], fds[1]))
}

fn detach_stdio_and_session() {
    unsafe {
        let _ = libc::setsid();
        let devnull = libc::open(b"/dev/null\0".as_ptr() as *const libc::c_char, libc::O_RDWR);
        if devnull >= 0 {
            let _ = libc::dup2(devnull, 0);
            let _ = libc::dup2(devnull, 1);
            let _ = libc::dup2(devnull, 2);
            if devnull > 2 {
                libc::close(devnull);
            }
        }
    }
}

pub fn run_serve(config: ServeConfig) -> io::Result<()> {
    // Ensure parent socket directory exists with 0700 permissions
    if let Some(parent) = config.socket_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
            let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
        }
    }
    if !config.state_dir.as_os_str().is_empty() {
        let _ = fs::create_dir_all(&config.state_dir);
    }

    let (_lock_file, lock_path) = acquire_socket_lock(&config.socket_path)?;

    // Remove stale socket file now that we hold the exclusive flock
    if config.socket_path.exists() {
        if UnixStream::connect(&config.socket_path).is_ok() {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                format!("live socket already exists: {}", config.socket_path.display()),
            ));
        }
        let _ = fs::remove_file(&config.socket_path);
    }

    let listener = UnixListener::bind(&config.socket_path)?;
    fs::set_permissions(&config.socket_path, fs::Permissions::from_mode(0o600))?;
    let listen_fd = listener.as_raw_fd();
    set_fd_flags(listen_fd, true, true)?;

    let (sig_rd, sig_wr) = install_signal_pipe()?;

    // Announce readiness with PID before detaching stdio
    {
        let mut stdout = io::stdout().lock();
        writeln!(stdout, "READY {}", std::process::id())?;
        stdout.flush()?;
    }

    if config.detach_stdio {
        detach_stdio_and_session();
    }

    let sock_path_cleanup = config.socket_path.clone();
    let mut host = MuxHost::new(config);

    let mut pollfds: Vec<libc::pollfd> = Vec::with_capacity(16);
    let mut read_buf = [0u8; 16384];

    loop {
        if host.should_exit {
            // Flush any queued ack_destroy responses before exiting
            let mut any_pending = false;
            for c in &mut host.clients {
                if c.has_pending_write() && c.flush_writes() && c.has_pending_write() {
                    any_pending = true;
                }
            }
            if !any_pending {
                break;
            }
        }

        // Check dead retention TTL
        if host.child_exited {
            if let Some(exited_at) = host.exited_at {
                if exited_at.elapsed().as_millis() as u64 >= host.config.dead_retention_ms {
                    break;
                }
            }
        }

        pollfds.clear();
        // Index 0: signal self-pipe
        pollfds.push(libc::pollfd {
            fd: sig_rd,
            events: libc::POLLIN,
            revents: 0,
        });
        // Index 1: listener socket
        pollfds.push(libc::pollfd {
            fd: listen_fd,
            events: libc::POLLIN,
            revents: 0,
        });

        // Optional index 2: PTY master fd
        let pty_poll_idx = match host.pty {
            Some(ref p) if !p.closed => {
                let mut ev = libc::POLLIN;
                if !host.pty_write_queue.is_empty() {
                    ev |= libc::POLLOUT;
                }
                let idx = pollfds.len();
                pollfds.push(libc::pollfd {
                    fd: p.master_fd,
                    events: ev,
                    revents: 0,
                });
                Some(idx)
            }
            _ => None,
        };

        // Client sockets
        let client_poll_start = pollfds.len();
        for c in &host.clients {
            let mut ev = 0;
            if !c.peer_eof {
                ev |= libc::POLLIN;
            }
            if c.has_pending_write() {
                ev |= libc::POLLOUT;
            }
            pollfds.push(libc::pollfd {
                fd: c.fd,
                events: ev,
                revents: 0,
            });
        }

        // Compute poll timeout
        let mut timeout_ms: libc::c_int = if host.should_exit {
            50
        } else if host.pty.is_some() && !host.child_exited {
            250
        } else {
            1000
        };
        if host.child_exited {
            if let Some(exited_at) = host.exited_at {
                let elapsed = exited_at.elapsed().as_millis() as u64;
                let rem = host.config.dead_retention_ms.saturating_sub(elapsed);
                timeout_ms = timeout_ms.min(rem.min(i32::MAX as u64) as libc::c_int);
            }
        }

        let ready = unsafe {
            libc::poll(pollfds.as_mut_ptr(), pollfds.len() as libc::nfds_t, timeout_ms)
        };
        if ready < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }

        // 1. Signal self-pipe
        if (pollfds[0].revents & libc::POLLIN) != 0 {
            let mut sig_buf = [0u8; 64];
            let mut got_term = false;
            let mut got_chld = false;
            loop {
                let n = unsafe {
                    libc::read(
                        sig_rd,
                        sig_buf.as_mut_ptr() as *mut libc::c_void,
                        sig_buf.len(),
                    )
                };
                if n <= 0 {
                    break;
                }
                for &b in &sig_buf[..n as usize] {
                    let s = b as libc::c_int;
                    if s == libc::SIGTERM || s == libc::SIGINT {
                        got_term = true;
                    } else if s == libc::SIGCHLD {
                        got_chld = true;
                    }
                }
            }
            if got_chld {
                host.handle_child_exit();
            }
            if got_term {
                host.kill_child_group(libc::SIGTERM, 500);
                break;
            }
        }

        // 2. Accept new Unix socket connections
        if (pollfds[1].revents & libc::POLLIN) != 0 {
            loop {
                let client_fd =
                    unsafe { libc::accept(listen_fd, std::ptr::null_mut(), std::ptr::null_mut()) };
                if client_fd < 0 {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::WouldBlock
                        || err.kind() == io::ErrorKind::Interrupted
                    {
                        break;
                    }
                    break;
                }
                if host.clients.len() >= MAX_CLIENTS
                    || set_fd_flags(client_fd, true, true).is_err()
                    || proc_info::verify_peer_uid(client_fd).is_err()
                {
                    unsafe {
                        libc::close(client_fd);
                    }
                    continue;
                }
                host.clients.push(ClientConn::new(client_fd));
            }
        }

        // 3. Process client sockets (service inputs & RPCs BEFORE PTY flood reads!)
        let polled_clients = pollfds.len() - client_poll_start;
        for i in 0..polled_clients {
            let revents = pollfds[client_poll_start + i].revents;
            if revents == 0 {
                continue;
            }
            if (revents & (libc::POLLERR | libc::POLLNVAL)) != 0 {
                host.clients[i].closing = true;
                continue;
            }
            if !host.clients[i].peer_eof && (revents & (libc::POLLIN | libc::POLLHUP)) != 0 {
                let fd = host.clients[i].fd;
                let mut read_this_tick: usize = 0;
                while read_this_tick < MAX_CLIENT_READ_PER_TICK {
                    let to_read = read_buf.len().min(MAX_CLIENT_READ_PER_TICK - read_this_tick);
                    let n = unsafe {
                        libc::read(fd, read_buf.as_mut_ptr() as *mut libc::c_void, to_read)
                    };
                    if n > 0 {
                        let n = n as usize;
                        read_this_tick += n;
                        if !host.clients[i]
                            .decoder
                            .push_bounded(&read_buf[..n], MAX_CLIENT_DECODER_BUF)
                        {
                            host.clients[i].closing = true;
                            break;
                        }
                    } else if n == 0 {
                        host.clients[i].peer_eof = true;
                        break;
                    } else {
                        let err = io::Error::last_os_error();
                        if err.kind() == io::ErrorKind::WouldBlock {
                            break;
                        }
                        if err.kind() == io::ErrorKind::Interrupted {
                            continue;
                        }
                        host.clients[i].closing = true;
                        break;
                    }
                }
                while !host.clients[i].closing {
                    match host.clients[i].decoder.next_frame() {
                        Ok(Some(frame)) => host.handle_client_frame(i, frame),
                        Ok(None) => break,
                        Err(_) => {
                            host.clients[i].closing = true;
                            break;
                        }
                    }
                }
            }
            if !host.clients[i].closing
                && ((revents & (libc::POLLOUT | libc::POLLHUP)) != 0
                    || host.clients[i].has_pending_write())
            {
                if !host.clients[i].flush_writes() {
                    host.clients[i].closing = true;
                }
            }
            if host.clients[i].peer_eof && !host.clients[i].has_pending_write() {
                host.clients[i].closing = true;
            }
        }

        // 4. PTY master POLLOUT & POLLIN (fair bounded read per tick)
        if let Some(p_idx) = pty_poll_idx {
            let revents = pollfds[p_idx].revents;
            if (revents & libc::POLLOUT) != 0 {
                host.flush_pty_writes();
            }
            if (revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR)) != 0 {
                let saw_eof = host.read_pty(false);
                if saw_eof || (revents & libc::POLLHUP) != 0 {
                    host.handle_child_exit();
                }
            }
        }

        // Flush any newly enqueued events/responses to clients right away
        for c in &mut host.clients {
            if !c.closing && c.has_pending_write() && !c.flush_writes() {
                c.closing = true;
            }
            if c.peer_eof && !c.has_pending_write() {
                c.closing = true;
            }
        }

        // Prune closed clients
        host.clients.retain(|c| !c.closing);

        // Periodic foreground command / cwd probe (~300ms)
        if !host.child_exited && host.last_proc_probe.elapsed().as_millis() >= 300 {
            host.last_proc_probe = Instant::now();
            host.probe_foreground_process();
        }
    }

    // Cleanup signal pipe, socket, and lock file
    SIGNAL_PIPE_WR.store(-1, Ordering::SeqCst);
    unsafe {
        libc::close(sig_rd);
        libc::close(sig_wr);
    }
    drop(listener);
    let _ = fs::remove_file(&sock_path_cleanup);
    let _ = fs::remove_file(&lock_path);
    Ok(())
}
