use crate::allocator;
use crate::ffi::{
    GHOSTTY_FORMATTER_FORMAT_PLAIN, GHOSTTY_FORMATTER_FORMAT_VT, GHOSTTY_MODE_BRACKETED_PASTE,
    GHOSTTY_TERMINAL_SCREEN_ALTERNATE, GHOSTTY_TERMINAL_SCREEN_PRIMARY,
};
use crate::keys;
use crate::mouse;
use crate::proc_info;
use crate::protocol::{
    Frame, FrameDecoder, FRAME_HEADER_LEN, KIND_INPUT_BYTES, KIND_REQ_JSON, MAX_FRAME_PAYLOAD,
};
use crate::pty::{zeroize_bytes, zeroize_string_map, PtyChild, PtySpawnSpec};
use crate::seed;
use crate::snapshot;
use crate::surface;
use crate::vt::{
    parse_color_value, AppearanceConfig, CapabilityProfile, VtEngine,
    DEFAULT_SCROLLBACK_MAX_BYTES, DEFAULT_SCROLLBACK_MAX_LINES,
};
use crate::{MUX_BUILD_HASH, MUX_VERSION, PROTOCOL_VERSION, VT_VERSION};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI32, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const OUTPUT_TAIL_CAP: usize = 512 * 1024;
const MAX_PTY_READ_PER_TICK: usize = 64 * 1024;
pub(crate) const MAX_PTY_DRAIN_BYTES: usize = 4 * 1024 * 1024;
const MAX_PTY_DRAIN_MS: u64 = 100;
const MAX_CLIENT_CONTROL_BUF: usize = 16 * 1024 * 1024;
const MAX_CLIENT_OUTPUT_BUF: usize = 4 * 1024 * 1024;
const MAX_CLIENT_READ_PER_TICK: usize = 256 * 1024;
const MAX_CLIENT_DECODER_BUF: usize = MAX_FRAME_PAYLOAD + FRAME_HEADER_LEN;
const MAX_CLIENTS: usize = 64;
const MAX_PTY_WRITE_QUEUE_BYTES: usize = 4 * 1024 * 1024;
const MAX_KILL_GRACE_MS: u64 = 10_000;
const KILL_SIGKILL_DRAIN_MS: u64 = 100;
const KILL_MASTER_CLOSED_REAP_MS: u64 = 1500;
// Bounded wait for the cgroup leaf to drain after cgroup.kill so its directory can be removed.
const CGROUP_TEARDOWN_DRAIN_MS: u64 = 500;
const CGROUP_TEARDOWN_POLL_MS: u64 = 5;
const CGROUP_TEARDOWN_REKILL_MS: u64 = 25;
const PROBE_INITIAL_INTERVAL_MS: u64 = 300;
const PROBE_MAX_INTERVAL_MS: u64 = 5_000;
const PROBE_IDLE_STOP_MS: u64 = 5_000;
const PACED_FLUSH_THRESHOLD_BYTES: usize = 64 * 1024;
const DEFAULT_PACE_MS: u64 = 16;
const MIN_PACE_MS: u64 = 4;
const MAX_PACE_MS: u64 = 250;
const MIN_PACE_MAX_HOLD_MS: u64 = 100;
const MAX_PACE_MAX_HOLD_MS: u64 = 500;
const EXIT_FLUSH_DEADLINE_MS: u64 = 500;
const MAX_SNAPSHOT_BYTES: usize = 64 * 1024 * 1024;
const MAX_OVERSCAN_ROWS: u64 = 64;
const DEFAULT_WATCH_QUIET_MS: u64 = 50;
const MIN_WATCH_QUIET_MS: u64 = 10;
const MAX_WATCH_QUIET_MS: u64 = 5_000;
const DEFAULT_WATCH_MAX_INTERVAL_MS: u64 = 250;
const MIN_WATCH_MAX_INTERVAL_MS: u64 = 16;
const MAX_WATCH_MAX_INTERVAL_MS: u64 = 5_000;
const MAX_WATCH_ROWS_FROM_BOTTOM: u64 = 500;
const MAX_SCROLLBACK_RANGE_ROWS: u64 = 5_000;
const DEFAULT_SEARCH_MAX_MATCHES: u64 = 500;
const MAX_SEARCH_MATCHES: u64 = 5_000;
const DEFAULT_COMMAND_BLOCKS_LIMIT: u64 = 64;
const MAX_COMMAND_BLOCKS_LIMIT: u64 = 256;
const DEFAULT_RECORDING_MAX_BYTES: usize = 64 * 1024 * 1024;
const MIN_RECORDING_MAX_BYTES: usize = 1024;
const MAX_RECORDING_MAX_BYTES: usize = 512 * 1024 * 1024;

static SIGNAL_PIPE_WR: AtomicI32 = AtomicI32::new(-1);
static ATOMIC_TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

pub(crate) fn write_file_atomic_0600(path: &Path, data: &[u8]) -> io::Result<()> {
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => {
            fs::create_dir_all(p)?;
            p
        }
        _ => Path::new("."),
    };
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("snapshot");
    let seq = ATOMIC_TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".{}.tmp.{}.{}", file_name, std::process::id(), seq));

    let write_res = (|| -> io::Result<()> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)?;
        f.write_all(data)?;
        f.flush()?;
        f.set_permissions(fs::Permissions::from_mode(0o600))?;
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }

    if let Err(e) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    Ok(())
}

struct AsciicastRecorder {
    path: PathBuf,
    file: File,
    started_at: Instant,
    bytes_written: usize,
    max_bytes: usize,
    events_written: u64,
    truncated: bool,
    protect_password_input: bool,
}

impl AsciicastRecorder {
    fn write_raw_line(&mut self, line: &str) -> bool {
        if self.truncated {
            return false;
        }
        let len = line.len();
        if self.bytes_written.saturating_add(len) > self.max_bytes {
            self.truncated = true;
            let _ = self.file.flush();
            return false;
        }
        if self.file.write_all(line.as_bytes()).is_err() {
            self.truncated = true;
            return false;
        }
        self.bytes_written += len;
        true
    }

    fn write_event(&mut self, elapsed_secs: f64, kind: &str, data: &str) {
        if self.truncated {
            return;
        }
        let ts = if elapsed_secs.is_finite() && elapsed_secs >= 0.0 {
            (elapsed_secs * 1_000_000.0).round() / 1_000_000.0
        } else {
            0.0
        };
        if let Ok(mut line) = serde_json::to_string(&json!([ts, kind, data])) {
            line.push('\n');
            if self.write_raw_line(&line) {
                self.events_written = self.events_written.saturating_add(1);
            }
        }
    }

    fn record_output(&mut self, chunk: &[u8]) {
        if chunk.is_empty() || self.truncated {
            return;
        }
        let elapsed = self.started_at.elapsed().as_secs_f64();
        let text = String::from_utf8_lossy(chunk);
        self.write_event(elapsed, "o", &text);
    }

    fn record_resize(&mut self, cols: u16, rows: u16) {
        if self.truncated {
            return;
        }
        let elapsed = self.started_at.elapsed().as_secs_f64();
        let dim = format!("{}x{}", cols, rows);
        self.write_event(elapsed, "r", &dim);
    }

    fn record_keys(&mut self, keys: &[String], password_input: bool) {
        if self.truncated || keys.is_empty() {
            return;
        }
        let elapsed = self.started_at.elapsed().as_secs_f64();
        let data = if password_input {
            json!(["<redacted>"]).to_string()
        } else {
            let sanitized: Vec<String> = keys.iter().map(|k| sanitize_recorded_key(k)).collect();
            match serde_json::to_string(&sanitized) {
                Ok(s) => s,
                Err(_) => return,
            }
        };
        self.write_event(elapsed, "k", &data);
    }

    fn record_paste(&mut self, bytes: usize, lines: usize, bracketed: bool) {
        if self.truncated {
            return;
        }
        let elapsed = self.started_at.elapsed().as_secs_f64();
        let data = json!({
            "bytes": bytes,
            "lines": lines,
            "bracketed": bracketed,
        })
        .to_string();
        self.write_event(elapsed, "p", &data);
    }

    /// Record a redacted mouse checkpoint: only the action/button/cell metadata, never the
    /// raw encoded escape bytes. `col`/`row` are zero-based grid cells derived from pixel coords.
    fn record_mouse(
        &mut self,
        action: &str,
        button: &str,
        col: u32,
        row: u32,
        mods: &[&'static str],
    ) {
        if self.truncated {
            return;
        }
        let elapsed = self.started_at.elapsed().as_secs_f64();
        let data = json!({
            "action": action,
            "button": button,
            "col": col,
            "row": row,
            "mods": mods,
        })
        .to_string();
        self.write_event(elapsed, "m", &data);
    }

    fn flush(&mut self) {
        let _ = self.file.flush();
    }
}

fn sanitize_recorded_key(spec: &str) -> String {
    if spec.is_empty() || keys::is_known_key_spec(spec) {
        spec.to_string()
    } else {
        format!("<text:{}>", spec.chars().count())
    }
}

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
    pub uncreated_ttl_ms: u64,
    pub detach_stdio: bool,
    pub cgroup_root: Option<PathBuf>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamMode {
    Raw,
    SyncPaced,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SurfaceWatchMode {
    SyncOrQuiet,
    SyncOnly,
    QuietOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SurfaceWatchMeta {
    cursor_x: u16,
    cursor_y: u16,
    cursor_visible: bool,
    alternate_screen: bool,
    modes: surface::SurfaceModes,
    password_input: bool,
    pane_dead: bool,
    cursor_visual_style: &'static str,
}

fn surface_watch_meta(frame: &surface::SurfaceFrame) -> SurfaceWatchMeta {
    SurfaceWatchMeta {
        cursor_x: frame.cursor_x,
        cursor_y: frame.cursor_y,
        cursor_visible: frame.cursor_visible,
        alternate_screen: frame.alternate_screen,
        modes: frame.modes,
        password_input: frame.password_input,
        pane_dead: frame.pane_dead,
        cursor_visual_style: frame.cursor_visual_style,
    }
}

struct SurfaceWatchConfig {
    mode: SurfaceWatchMode,
    quiet_ms: u64,
    max_interval_ms: u64,
    delta_only: bool,
    overscan_above: u16,
    overscan_below: u16,
    watch_rows_from_bottom: u16,
    last_pushed_rev: u64,
    last_pushed_epoch: u64,
    last_pushed_meta: Option<SurfaceWatchMeta>,
    baseline_stale: bool,
    last_push_at: Option<Instant>,
    dirty_since: Option<Instant>,
}

impl SurfaceWatchConfig {
    fn has_unpushed(&self, output_revision: u64, surface_epoch: u64) -> bool {
        self.last_pushed_rev != output_revision || self.last_pushed_epoch != surface_epoch
    }

    fn max_interval_anchor(&self, fallback: Instant) -> Instant {
        match (self.last_push_at, self.dirty_since) {
            (Some(lp), Some(ds)) => lp.max(ds),
            (Some(lp), None) => lp,
            (None, Some(ds)) => ds,
            (None, None) => fallback,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FrameLane {
    Control,
    Output,
}

struct QueuedFrame {
    lane: FrameLane,
    bytes: Vec<u8>,
}

struct ClientConn {
    id: u64,
    fd: RawFd,
    decoder: FrameDecoder,
    active_write: Option<(Vec<u8>, usize)>,
    write_queue: VecDeque<QueuedFrame>,
    control_queued_bytes: usize,
    output_queued_bytes: usize,
    output_drops: u64,
    subscribed: bool,
    stream_mode: StreamMode,
    pace_ms: u64,
    pace_max_hold_ms: u64,
    paced_output: Vec<u8>,
    paced_since: Option<Instant>,
    paced_last_seq: u64,
    paced_last_rev: u64,
    paced_last_mono_ms: u64,
    surface_watch: Option<SurfaceWatchConfig>,
    peer_eof: bool,
    closing: bool,
}

impl ClientConn {
    fn new(id: u64, fd: RawFd) -> Self {
        Self {
            id,
            fd,
            decoder: FrameDecoder::new(),
            active_write: None,
            write_queue: VecDeque::new(),
            control_queued_bytes: 0,
            output_queued_bytes: 0,
            output_drops: 0,
            subscribed: false,
            stream_mode: StreamMode::Raw,
            pace_ms: DEFAULT_PACE_MS,
            pace_max_hold_ms: (DEFAULT_PACE_MS * 4).clamp(MIN_PACE_MAX_HOLD_MS, MAX_PACE_MAX_HOLD_MS),
            paced_output: Vec::new(),
            paced_since: None,
            paced_last_seq: 0,
            paced_last_rev: 0,
            paced_last_mono_ms: 0,
            surface_watch: None,
            peer_eof: false,
            closing: false,
        }
    }

    fn drop_queued_output_frames(&mut self) {
        self.write_queue.retain(|f| f.lane == FrameLane::Control);
        self.output_queued_bytes = 0;
    }

    fn enqueue_control(&mut self, frame: &Frame) {
        if self.closing {
            return;
        }
        let bytes = frame.encode();
        if self.control_queued_bytes.saturating_add(bytes.len()) > MAX_CLIENT_CONTROL_BUF {
            // Only disconnect if the high-priority control lane itself is severely stalled
            self.closing = true;
            return;
        }
        self.control_queued_bytes += bytes.len();
        self.write_queue.push_back(QueuedFrame {
            lane: FrameLane::Control,
            bytes,
        });
    }

    /// Enqueue a pre-encoded `EVT_OUTPUT` frame onto the single FIFO queue with
    /// isolated output backpressure accounting. Returns `true` if output backpressure
    /// triggered (queued output frames dropped, client unsubscribed, and `output_lagged`
    /// pushed on the control lane — connection kept alive).
    fn enqueue_output(&mut self, encoded: Vec<u8>, seq: u64) -> bool {
        if self.closing {
            return false;
        }
        if self.output_queued_bytes.saturating_add(encoded.len()) > MAX_CLIENT_OUTPUT_BUF {
            let dropped_bytes = self
                .output_queued_bytes
                .saturating_add(self.paced_output.len())
                .saturating_add(encoded.len());
            self.drop_queued_output_frames();
            self.paced_output.clear();
            self.paced_since = None;
            self.subscribed = false;
            self.output_drops = self.output_drops.saturating_add(1);
            let lagged = Frame::evt_json(&json!({
                "event": "output_lagged",
                "seq": seq,
                "droppedBytes": dropped_bytes,
            }));
            self.enqueue_control(&lagged);
            return true;
        }
        self.output_queued_bytes += encoded.len();
        self.write_queue.push_back(QueuedFrame {
            lane: FrameLane::Output,
            bytes: encoded,
        });
        false
    }

    /// Buffer PTY output bytes for a `sync_paced` subscriber with the same bounded
    /// backpressure protection as `enqueue_output`. Returns `true` if lagged drop triggered.
    fn enqueue_paced_output(
        &mut self,
        chunk: &[u8],
        seq: u64,
        rev: u64,
        mono_ms: u64,
        now: Instant,
    ) -> bool {
        if self.closing {
            return false;
        }
        if self
            .output_queued_bytes
            .saturating_add(self.paced_output.len())
            .saturating_add(chunk.len())
            > MAX_CLIENT_OUTPUT_BUF
        {
            let dropped_bytes = self
                .output_queued_bytes
                .saturating_add(self.paced_output.len())
                .saturating_add(chunk.len());
            self.drop_queued_output_frames();
            self.paced_output.clear();
            self.paced_since = None;
            self.subscribed = false;
            self.output_drops = self.output_drops.saturating_add(1);
            let lagged = Frame::evt_json(&json!({
                "event": "output_lagged",
                "seq": seq,
                "droppedBytes": dropped_bytes,
            }));
            self.enqueue_control(&lagged);
            return true;
        }
        if self.paced_since.is_none() {
            self.paced_since = Some(now);
        }
        self.paced_output.extend_from_slice(chunk);
        self.paced_last_seq = seq;
        self.paced_last_rev = rev;
        self.paced_last_mono_ms = mono_ms;
        false
    }

    /// Flush buffered `sync_paced` bytes as a single `EVT_OUTPUT` frame.
    /// Returns `true` if output backpressure dropped the client.
    fn flush_paced_output(&mut self) -> bool {
        if self.paced_output.is_empty() {
            self.paced_since = None;
            return false;
        }
        let raw = std::mem::take(&mut self.paced_output);
        self.paced_since = None;
        let frame = Frame::evt_output(
            self.paced_last_seq,
            self.paced_last_rev,
            self.paced_last_mono_ms,
            &raw,
        );
        self.enqueue_output(frame.encode(), self.paced_last_seq)
    }

    fn has_pending_write(&self) -> bool {
        self.active_write.is_some() || !self.write_queue.is_empty()
    }

    fn flush_writes(&mut self) -> bool {
        loop {
            if self.active_write.is_none() {
                if let Some(frame) = self.write_queue.pop_front() {
                    match frame.lane {
                        FrameLane::Control => {
                            self.control_queued_bytes =
                                self.control_queued_bytes.saturating_sub(frame.bytes.len());
                        }
                        FrameLane::Output => {
                            self.output_queued_bytes =
                                self.output_queued_bytes.saturating_sub(frame.bytes.len());
                        }
                    }
                    self.active_write = Some((frame.bytes, 0));
                } else {
                    return true;
                }
            }

            let (buf, offset) = self.active_write.as_mut().unwrap();
            let rem = &buf[*offset..];
            let n = unsafe {
                libc::write(self.fd, rem.as_ptr() as *const libc::c_void, rem.len())
            };
            if n > 0 {
                *offset += n as usize;
                if *offset >= buf.len() {
                    self.active_write = None;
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

fn unconfirmed_exit(req_id: u32) -> Frame {
    Frame::res_json(
        req_id,
        &json!({
            "ok": false, "code": "MUX_EXIT_UNCONFIRMED",
            "error": "Terminal exit could not be confirmed",
        }),
    )
}

enum KillStage {
    Grace { deadline: Instant },
    SigkillDrain { deadline: Instant },
    MasterClosedReap { deadline: Instant },
    AwaitingExit,
}

struct KillState {
    stage: KillStage,
    reply_targets: Vec<(u64, u32)>,
    exit_after: bool,
}

impl KillState {
    fn deadline(&self) -> Option<Instant> {
        match self.stage {
            KillStage::Grace { deadline }
            | KillStage::SigkillDrain { deadline }
            | KillStage::MasterClosedReap { deadline } => Some(deadline),
            KillStage::AwaitingExit => None,
        }
    }
}

fn next_probe_backoff_ms(current_ms: u64) -> u64 {
    match current_ms {
        0..=300 => 600,
        301..=600 => 1200,
        601..=1200 => 2400,
        _ => PROBE_MAX_INTERVAL_MS,
    }
}

fn remaining_ms_ceil(now: Instant, deadline: Instant) -> libc::c_int {
    if deadline <= now {
        return 0;
    }
    let dur = deadline.duration_since(now);
    let ms = dur.as_millis();
    let ceil_ms = if dur.subsec_nanos() % 1_000_000 != 0 {
        ms.saturating_add(1)
    } else {
        ms
    };
    ceil_ms.min(i32::MAX as u128) as libc::c_int
}

fn min_poll_timeout(current: libc::c_int, candidate: libc::c_int) -> libc::c_int {
    let candidate = candidate.max(0);
    if current < 0 {
        candidate
    } else {
        current.min(candidate)
    }
}

struct MuxHost {
    config: ServeConfig,
    daemon_start: Option<String>,
    child_start: Option<String>,
    cgroup_scope: Option<proc_info::cgroup::Scope>,
    cgroup_events: Option<String>,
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
    surface_epoch: u64,
    surface_epoch_at_last_output: u64,
    last_delta_clean_rev: Option<u64>,
    last_delta_clean_epoch: u64,
    last_delta_overscan: (u16, u16),
    last_output_mono: Option<Instant>,
    last_output_mono_ms: u64,
    last_output_wall_ms: u64,
    output_tail: VecDeque<u8>,
    meta: HashMap<String, Value>,
    tracked_title: String,
    tracked_cwd: String,
    tracked_fg_command: String,
    tracked_password_input: bool,
    tracked_progress: Option<crate::vt::ProgressEvent>,
    child_exited: bool,
    exit_code: Option<i32>,
    exit_signal: Option<i32>,
    exited_at: Option<Instant>,
    pending_kill: Option<KillState>,
    next_client_id: u64,
    clients: Vec<ClientConn>,
    total_output_drops: u64,
    poll_wakeups: u64,
    should_exit: bool,
    exit_deadline: Option<Instant>,
    last_activity_at: Instant,
    probe_interval_ms: u64,
    next_probe_at: Option<Instant>,
    recorder: Option<AsciicastRecorder>,
}

impl MuxHost {
    fn new(config: ServeConfig) -> Self {
        let now = Instant::now();
        let started_at_ms = Self::wall_ms();
        let daemon_start = proc_info::self_start_id().ok();
        Self {
            config,
            daemon_start,
            child_start: None,
            cgroup_scope: None,
            cgroup_events: None,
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
            surface_epoch: 0,
            surface_epoch_at_last_output: 0,
            last_delta_clean_rev: None,
            last_delta_clean_epoch: 0,
            last_delta_overscan: (0, 0),
            last_output_mono: None,
            last_output_mono_ms: 0,
            last_output_wall_ms: 0,
            output_tail: VecDeque::new(),
            meta: HashMap::new(),
            tracked_title: String::new(),
            tracked_cwd: String::new(),
            tracked_fg_command: String::new(),
            tracked_password_input: false,
            tracked_progress: None,
            child_exited: false,
            exit_code: None,
            exit_signal: None,
            exited_at: None,
            pending_kill: None,
            next_client_id: 1,
            clients: Vec::new(),
            total_output_drops: 0,
            poll_wakeups: 0,
            should_exit: false,
            exit_deadline: None,
            last_activity_at: now,
            probe_interval_ms: PROBE_INITIAL_INTERVAL_MS,
            next_probe_at: None,
            recorder: None,
        }
    }

    fn request_exit(&mut self) {
        if !self.should_exit {
            self.should_exit = true;
            self.exit_deadline =
                Some(Instant::now() + Duration::from_millis(EXIT_FLUSH_DEADLINE_MS));
        }
    }

    fn note_activity(&mut self) {
        let now = Instant::now();
        self.last_activity_at = now;
        if self.pty.is_some() && !self.child_exited {
            self.probe_interval_ms = PROBE_INITIAL_INTERVAL_MS;
            let target = now + Duration::from_millis(PROBE_INITIAL_INTERVAL_MS);
            self.next_probe_at = match self.next_probe_at {
                Some(existing) if existing <= target => Some(existing),
                _ => Some(target),
            };
        }
    }

    fn has_pending_kill_for(&self, client_id: u64) -> bool {
        self.pending_kill
            .as_ref()
            .map(|ks| ks.reply_targets.iter().any(|(cid, _)| *cid == client_id))
            .unwrap_or(false)
    }

    fn send_kill_reply_by_id(&mut self, client_id: u64, req_id: u32) {
        let reply = if self.pty.is_some() && !self.child_exited {
            unconfirmed_exit(req_id)
        } else {
            Frame::res_json(
                req_id,
                &json!({
                    "ok": true,
                    "exitConfirmed": self.child_exited,
                    "created": self.pty.is_some(),
                    "paneDead": self.child_exited,
                    "exitCode": self.exit_code,
                    "signal": self.exit_signal,
                }),
            )
        };
        if let Some(c) = self
            .clients
            .iter_mut()
            .find(|c| c.id == client_id && !c.closing)
        {
            c.enqueue_control(&reply);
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

    fn append_output_tail(&mut self, chunk: &[u8]) {
        if chunk.is_empty() {
            return;
        }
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
    }

    fn mark_surface_watches_dirty(&mut self, now: Instant) {
        for client in &mut self.clients {
            if let Some(ref mut watch) = client.surface_watch {
                if watch.dirty_since.is_none() {
                    watch.dirty_since = Some(now);
                }
            }
        }
    }

    fn bump_surface_epoch(&mut self) {
        self.surface_epoch = self.surface_epoch.saturating_add(1);
        self.last_delta_clean_rev = None;
        self.mark_surface_watches_dirty(Instant::now());
    }

    fn capture_surface_frame_internal(
        &mut self,
        delta_only: bool,
        overscan_above: u16,
        overscan_below: u16,
    ) -> Result<surface::SurfaceFrame, String> {
        let captured_at_ms = Self::wall_ms();
        let quiet_ms = self.quiet_ms();
        let pane_dead = self.child_exited;
        let rev = self.output_revision;
        let last_out = self.last_output_wall_ms;
        let opts = surface::SurfaceCaptureOpts {
            delta_only,
            overscan_above,
            overscan_below,
        };
        let mut result = match self.vt {
            Some(ref mut vt) => surface::capture_surface_frame_with_opts(
                vt,
                opts,
                pane_dead,
                rev,
                captured_at_ms,
                last_out,
                quiet_ms,
            ),
            None => Err("terminal not created".into()),
        };
        if let Ok(ref mut frame) = result {
            frame.surface_epoch = self.surface_epoch;
            frame.password_input |= self.tracked_password_input;
            self.last_delta_clean_rev = Some(rev);
            self.last_delta_clean_epoch = self.surface_epoch;
            self.last_delta_overscan = (overscan_above, overscan_below);
        }
        result
    }

    fn push_surface_watch_batch(&mut self, targets: Vec<(usize, &'static str)>) {
        if targets.is_empty() || self.vt.is_none() {
            return;
        }
        let now = Instant::now();
        let cur_rev = self.output_revision;
        let cur_epoch = self.surface_epoch;

        let mut delta_targets: Vec<(usize, &'static str)> = Vec::new();
        let mut full_groups: BTreeMap<(u16, u16), Vec<(usize, &'static str)>> = BTreeMap::new();

        for (idx, reason) in targets {
            let Some(ref watch) = self.clients[idx].surface_watch else {
                continue;
            };
            let overscan = (watch.overscan_above, watch.overscan_below);
            let clean_base_matches = self.last_delta_clean_rev == Some(watch.last_pushed_rev)
                && self.last_delta_clean_epoch == watch.last_pushed_epoch
                && self.last_delta_clean_epoch == cur_epoch
                && self.last_delta_overscan == overscan;
            let can_delta = watch.delta_only && !watch.baseline_stale && clean_base_matches;
            let can_check_roi_skip = watch.delta_only
                && watch.watch_rows_from_bottom > 0
                && watch.last_pushed_meta.is_some()
                && clean_base_matches;
            if can_delta || can_check_roi_skip {
                delta_targets.push((idx, reason));
            } else {
                full_groups.entry(overscan).or_default().push((idx, reason));
            }
        }

        // Capture delta first before any full capture cleans or alters overscan
        if !delta_targets.is_empty() {
            let (oa, ob) = self.last_delta_overscan;
            if let Ok(frame) = self.capture_surface_frame_internal(true, oa, ob) {
                let frame_meta = surface_watch_meta(&frame);
                for (idx, reason) in delta_targets {
                    let (skip, baseline_stale, overscan) = self.clients[idx]
                        .surface_watch
                        .as_ref()
                        .map(|watch| {
                            let overscan = (watch.overscan_above, watch.overscan_below);
                            if watch.watch_rows_from_bottom == 0
                                || !(frame.delta && frame.dirty == "partial")
                                || frame.rows_data.is_empty()
                                || watch.last_pushed_meta != Some(frame_meta)
                            {
                                return (false, watch.baseline_stale, overscan);
                            }
                            let cutoff = frame.rows.saturating_sub(watch.watch_rows_from_bottom);
                            let all_above_roi = frame.rows_data.iter().all(|row| {
                                row.viewport_y
                                    .and_then(|vy| u16::try_from(vy).ok())
                                    .map(|y| y < cutoff)
                                    .unwrap_or(false)
                            });
                            (all_above_roi, watch.baseline_stale, overscan)
                        })
                        .unwrap_or((false, false, (oa, ob)));

                    if skip {
                        if let Some(ref mut watch) = self.clients[idx].surface_watch {
                            watch.baseline_stale = true;
                            watch.last_pushed_rev = cur_rev;
                            watch.last_pushed_epoch = cur_epoch;
                            watch.last_push_at = Some(now);
                            watch.dirty_since = None;
                        }
                        continue;
                    }

                    if frame.delta && baseline_stale {
                        full_groups.entry(overscan).or_default().push((idx, reason));
                        continue;
                    }

                    let ev = Frame::evt_json(&json!({
                        "event": "surface_frame",
                        "reason": reason,
                        "frame": &frame,
                    }));
                    self.clients[idx].enqueue_control(&ev);
                    if let Some(ref mut watch) = self.clients[idx].surface_watch {
                        watch.last_pushed_rev = cur_rev;
                        watch.last_pushed_epoch = cur_epoch;
                        watch.last_pushed_meta = Some(frame_meta);
                        watch.last_push_at = Some(now);
                        watch.dirty_since = None;
                        if !frame.delta {
                            watch.baseline_stale = false;
                        }
                    }
                }
            }
        }

        for ((oa, ob), group) in full_groups {
            if let Ok(frame) = self.capture_surface_frame_internal(false, oa, ob) {
                let frame_meta = surface_watch_meta(&frame);
                for (idx, reason) in group {
                    let ev = Frame::evt_json(&json!({
                        "event": "surface_frame",
                        "reason": reason,
                        "frame": &frame,
                    }));
                    self.clients[idx].enqueue_control(&ev);
                    if let Some(ref mut watch) = self.clients[idx].surface_watch {
                        watch.last_pushed_rev = cur_rev;
                        watch.last_pushed_epoch = cur_epoch;
                        watch.last_pushed_meta = Some(frame_meta);
                        watch.last_push_at = Some(now);
                        watch.dirty_since = None;
                        watch.baseline_stale = false;
                    }
                }
            }
        }
    }

    fn push_surface_watches_for_sync(&mut self) {
        if self.vt.is_none() {
            return;
        }
        let cur_rev = self.output_revision;
        let cur_epoch = self.surface_epoch;
        let mut targets = Vec::new();
        for (idx, client) in self.clients.iter().enumerate() {
            if client.closing || client.peer_eof {
                continue;
            }
            if let Some(ref watch) = client.surface_watch {
                if matches!(
                    watch.mode,
                    SurfaceWatchMode::SyncOrQuiet | SurfaceWatchMode::SyncOnly
                ) && watch.has_unpushed(cur_rev, cur_epoch)
                {
                    targets.push((idx, "sync_frame"));
                }
            }
        }
        self.push_surface_watch_batch(targets);
    }

    fn flush_surface_watches(&mut self) {
        if self.vt.is_none() {
            return;
        }
        let now = Instant::now();
        let cur_rev = self.output_revision;
        let cur_epoch = self.surface_epoch;
        let sync_active = self.vt.as_ref().map(|v| v.sync_active()).unwrap_or(false);
        let mut targets = Vec::new();

        for (idx, client) in self.clients.iter().enumerate() {
            if client.closing || client.peer_eof {
                continue;
            }
            let Some(ref watch) = client.surface_watch else {
                continue;
            };
            if watch.mode == SurfaceWatchMode::SyncOnly || !watch.has_unpushed(cur_rev, cur_epoch) {
                continue;
            }
            let quiet_anchor = match (self.last_output_mono, watch.dirty_since) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            }
            .unwrap_or(now);
            let quiet_elapsed_ms = now.saturating_duration_since(quiet_anchor).as_millis() as u64;
            let quiet_ready = (watch.mode == SurfaceWatchMode::QuietOnly || !sync_active)
                && quiet_elapsed_ms >= watch.quiet_ms;

            let max_anchor = watch.max_interval_anchor(now);
            let max_elapsed_ms = now.saturating_duration_since(max_anchor).as_millis() as u64;
            let max_ready = max_elapsed_ms >= watch.max_interval_ms;

            if quiet_ready {
                targets.push((idx, "quiet"));
            } else if max_ready {
                targets.push((idx, "max_interval"));
            }
        }

        self.push_surface_watch_batch(targets);
    }

    fn flush_paced_outputs(&mut self, force: bool) {
        let sync_active = self.vt.as_ref().map(|v| v.sync_active()).unwrap_or(false);
        let now = Instant::now();
        for client in &mut self.clients {
            if !client.subscribed
                || client.closing
                || client.peer_eof
                || client.stream_mode != StreamMode::SyncPaced
                || client.paced_output.is_empty()
            {
                continue;
            }
            let should_flush = force
                || client.paced_output.len() >= PACED_FLUSH_THRESHOLD_BYTES
                || client
                    .paced_since
                    .map(|t| {
                        let elapsed = now.saturating_duration_since(t);
                        elapsed >= Duration::from_millis(client.pace_max_hold_ms)
                            || (!sync_active && elapsed >= Duration::from_millis(client.pace_ms))
                    })
                    .unwrap_or(true);
            if should_flush && client.flush_paced_output() {
                self.total_output_drops = self.total_output_drops.saturating_add(1);
            }
        }
    }

    fn broadcast_vt_events(&mut self, extra_meta_changed: bool) {
        let mut marks = Vec::new();
        let mut block_updates = Vec::new();
        let mut progress_events = Vec::new();
        let mut notifications = Vec::new();
        let mut clipboard_writes = Vec::new();
        let mut unknown_sequences = Vec::new();
        let mut bell_count = 0u64;
        let mut sync_closed = false;
        let mut meta_changed = extra_meta_changed;

        if let Some(ref mut vt) = self.vt {
            marks = vt.take_command_marks();
            block_updates = vt.take_command_block_updates();
            progress_events = vt.take_progress_events();
            notifications = vt.take_notifications();
            clipboard_writes = vt.take_clipboard_writes();
            unknown_sequences = vt.take_unknown_sequences();
            bell_count = vt.take_bell_count();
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

        // Flush sync_paced streams immediately on ?2026l or >=64KiB threshold
        self.flush_paced_outputs(sync_closed);

        let rev = self.output_revision;

        let mut saw_prompt_transition = false;
        for mark in marks {
            if matches!(mark.kind, "B" | "C" | "D") {
                saw_prompt_transition = true;
            }
            let ev = Frame::evt_json(&json!({
                "event": "command_mark",
                "mark": mark,
                "outputRevision": rev,
            }));
            self.broadcast_event(&ev);
        }
        if saw_prompt_transition {
            self.note_activity();
        }

        for block in block_updates {
            let ev = Frame::evt_json(&json!({
                "event": "command_block",
                "block": block,
                "passwordInput": self.tracked_password_input,
                "outputRevision": rev,
            }));
            self.broadcast_event(&ev);
        }

        for prog in progress_events {
            if prog.state == "remove" {
                self.tracked_progress = None;
            } else {
                self.tracked_progress = Some(prog.clone());
            }
            let ev = Frame::evt_json(&json!({
                "event": "progress",
                "state": prog.state,
                "progress": prog.progress,
                "outputRevision": rev,
            }));
            self.broadcast_event(&ev);
        }

        for notif in notifications {
            let ev = Frame::evt_json(&json!({
                "event": "notification",
                "title": notif.title,
                "body": notif.body,
                "passwordInput": self.tracked_password_input,
                "outputRevision": rev,
            }));
            self.broadcast_event(&ev);
        }

        if bell_count > 0 {
            let ev = Frame::evt_json(&json!({
                "event": "bell",
                "count": bell_count,
                "outputRevision": rev,
            }));
            self.broadcast_event(&ev);
        }

        for clip in clipboard_writes {
            let ev = Frame::evt_json(&json!({
                "event": "clipboard_write",
                "location": clip.location,
                "mime": clip.mime,
                "text": clip.text,
                "byteLen": clip.byte_len,
                "truncated": clip.truncated,
                "outputRevision": rev,
            }));
            self.broadcast_event(&ev);
        }

        for unk in unknown_sequences {
            let ev = Frame::evt_json(&json!({
                "event": "unknown_sequence",
                "kind": unk.kind,
                "content": unk.content,
                "truncated": unk.truncated,
                "outputRevision": rev,
            }));
            self.broadcast_event(&ev);
        }

        if sync_closed {
            let ev = Frame::evt_json(&json!({
                "event": "sync_frame",
                "outputRevision": rev,
                "quietMs": self.quiet_ms(),
            }));
            self.broadcast_event(&ev);
            self.push_surface_watches_for_sync();
        }

        if meta_changed {
            self.broadcast_meta_event();
        }
    }

    fn refresh_password_input(&mut self) -> bool {
        let next = if self.child_exited {
            false
        } else {
            self.pty
                .as_ref()
                .map(|p| p.is_password_input())
                .unwrap_or(false)
        };
        if next != self.tracked_password_input {
            self.tracked_password_input = next;
            self.bump_surface_epoch();
            return true;
        }
        false
    }

    fn broadcast_meta_event(&mut self) {
        let ev = Frame::evt_json(&json!({
            "event": "meta",
            "title": self.tracked_title,
            "cwd": self.tracked_cwd,
            "fgCommand": self.tracked_fg_command,
            "passwordInput": self.tracked_password_input,
        }));
        self.broadcast_event(&ev);
    }

    fn broadcast_event(&mut self, frame: &Frame) {
        for client in &mut self.clients {
            if !client.closing && !client.peer_eof {
                client.enqueue_control(frame);
            }
        }
    }

    fn probe_foreground_process(&mut self) {
        if self.child_exited {
            return;
        }
        let mut changed = false;
        let has_osc7 = self
            .vt
            .as_ref()
            .map(|v| !v.pwd().is_empty())
            .unwrap_or(false);
        if let Some(ref pty) = self.pty {
            if let Some(cmd) = pty.foreground_command() {
                if cmd != self.tracked_fg_command {
                    self.tracked_fg_command = cmd;
                    changed = true;
                }
            }
            // Only probe OS cwd when OSC 7 has not provided one, or to keep cwd fresh
            if !has_osc7 {
                if let Some(cwd) = pty.foreground_cwd() {
                    if cwd != self.tracked_cwd {
                        self.tracked_cwd = cwd;
                        changed = true;
                    }
                }
            }
        } else {
            return;
        }
        if self.refresh_password_input() {
            changed = true;
        }
        if changed {
            self.broadcast_meta_event();
        }
    }

    /// Read from PTY master fd (bounded to `MAX_PTY_READ_PER_TICK` when `drain_all == false`,
    /// or `MAX_PTY_DRAIN_BYTES` and `MAX_PTY_DRAIN_MS` when `drain_all == true`).
    /// Feeds each chunk into `vt` + drains/flushes query replies immediately for low latency,
    /// and batches all chunks read in this tick into a single `EVT_OUTPUT` frame.
    /// Returns true if EOF / EIO was observed.
    fn read_pty(&mut self, drain_all: bool) -> bool {
        let master_fd = match self.pty {
            Some(ref p) if !p.closed => p.master_fd,
            _ => return false,
        };

        let mut buf = [0u8; 16384];
        let mut total = 0usize;
        let mut saw_eof = false;
        let mut batch: Vec<u8> = Vec::new();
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
            let to_read = buf.len().min(byte_limit - total);
            let n = unsafe {
                libc::read(master_fd, buf.as_mut_ptr() as *mut libc::c_void, to_read)
            };
            if n > 0 {
                let n = n as usize;
                let chunk = &buf[..n];
                total += n;
                if let Some(ref mut vt) = self.vt {
                    vt.vt_write(chunk);
                }
                self.drain_vt_replies();
                self.flush_pty_writes();
                self.append_output_tail(chunk);
                batch.extend_from_slice(chunk);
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

        let was_password_input = self.tracked_password_input;
        let pw_changed = self.refresh_password_input();

        if !batch.is_empty() {
            if let Some(ref mut rec) = self.recorder {
                if !rec.protect_password_input || (!was_password_input && !self.tracked_password_input) {
                    rec.record_output(&batch);
                }
            }
            let now = Instant::now();
            self.output_seq += 1;
            self.output_revision += 1;
            self.surface_epoch_at_last_output = self.surface_epoch;
            self.last_output_mono = Some(now);
            self.last_output_mono_ms = self.mono_ms();
            self.last_output_wall_ms = Self::wall_ms();
            self.note_activity();
            self.mark_surface_watches_dirty(now);

            let seq = self.output_seq;
            let rev = self.output_revision;
            let mono_ms = self.last_output_mono_ms;
            let mut raw_encoded: Option<Vec<u8>> = None;

            for client in &mut self.clients {
                if !client.subscribed || client.closing || client.peer_eof {
                    continue;
                }
                match client.stream_mode {
                    StreamMode::Raw => {
                        let encoded = raw_encoded.get_or_insert_with(|| {
                            Frame::evt_output(seq, rev, mono_ms, &batch).encode()
                        });
                        if client.enqueue_output(encoded.clone(), seq) {
                            self.total_output_drops = self.total_output_drops.saturating_add(1);
                        }
                    }
                    StreamMode::SyncPaced => {
                        if client.enqueue_paced_output(&batch, seq, rev, mono_ms, now) {
                            self.total_output_drops = self.total_output_drops.saturating_add(1);
                        }
                    }
                }
            }

            self.broadcast_vt_events(pw_changed);
        } else if pw_changed {
            self.broadcast_meta_event();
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

    /// Initiate or join a non-blocking `Killing` state machine for the child process group.
    /// Never blocks the event loop.
    fn start_or_join_kill(
        &mut self,
        sig: libc::c_int,
        grace_ms: u64,
        reply_target: Option<(u64, u32)>,
        exit_after: bool,
    ) {
        let grace_ms = grace_ms.min(MAX_KILL_GRACE_MS);

        if self.child_exited || self.pty.is_none() {
            if let Some(ref mut scope) = self.cgroup_scope {
                let _ = scope.stop();
            }
            if exit_after {
                self.request_exit();
            }
            if let Some((cid, req_id)) = reply_target {
                self.send_kill_reply_by_id(cid, req_id);
            }
            return;
        }

        // Check if child already exited before starting kill sequence
        if let Some((code, term_sig)) = self.pty.as_ref().and_then(|p| p.try_wait()) {
            let _ = self.read_pty(true);
            if exit_after {
                self.request_exit();
            }
            if let Some(target) = reply_target {
                if let Some(ref mut ks) = self.pending_kill {
                    ks.reply_targets.push(target);
                } else {
                    self.finalize_exit(code, term_sig);
                    self.send_kill_reply_by_id(target.0, target.1);
                    return;
                }
            }
            self.finalize_exit(code, term_sig);
            return;
        }

        let now = Instant::now();
        if let Some(ref mut ks) = self.pending_kill {
            if matches!(ks.stage, KillStage::AwaitingExit) {
                ks.exit_after |= exit_after;
                if let Some((cid, req_id)) = reply_target {
                    self.send_kill_reply_by_id(cid, req_id);
                }
                return;
            }
            if let Some(target) = reply_target {
                ks.reply_targets.push(target);
            }
            if exit_after {
                ks.exit_after = true;
            }
            if let KillStage::Grace { deadline } = ks.stage {
                if sig == libc::SIGKILL || grace_ms == 0 {
                    if let Some(ref pty) = self.pty {
                        pty.escalate_sigkill();
                    }
                    if let Some(ref mut scope) = self.cgroup_scope {
                        let _ = scope.stop();
                    }
                    ks.stage = KillStage::SigkillDrain {
                        deadline: now + Duration::from_millis(KILL_SIGKILL_DRAIN_MS),
                    };
                } else {
                    let shorter = now + Duration::from_millis(grace_ms);
                    if shorter < deadline {
                        ks.stage = KillStage::Grace { deadline: shorter };
                    }
                }
            }
        } else {
            let mut reply_targets = Vec::new();
            if let Some(target) = reply_target {
                reply_targets.push(target);
            }
            let stage = if sig == libc::SIGKILL || grace_ms == 0 {
                if let Some(ref pty) = self.pty {
                    pty.escalate_sigkill();
                }
                if let Some(ref mut scope) = self.cgroup_scope {
                    let _ = scope.stop();
                }
                KillStage::SigkillDrain {
                    deadline: now + Duration::from_millis(KILL_SIGKILL_DRAIN_MS),
                }
            } else {
                if let Some(ref pty) = self.pty {
                    pty.signal_group(sig);
                }
                KillStage::Grace {
                    deadline: now + Duration::from_millis(grace_ms),
                }
            };
            self.pending_kill = Some(KillState {
                stage,
                reply_targets,
                exit_after,
            });
        }

        self.advance_pending_kill();
    }

    /// Advance the non-blocking kill state machine on `SIGCHLD`, PTY EOF, or timer expiry.
    fn advance_pending_kill(&mut self) {
        if self.pending_kill.is_none() {
            return;
        }
        if self.child_exited {
            if let Some(ks) = self.pending_kill.take() {
                for (cid, req_id) in ks.reply_targets {
                    self.send_kill_reply_by_id(cid, req_id);
                }
                if ks.exit_after {
                    self.request_exit();
                }
            }
            return;
        }

        if let Some((code, sig)) = self.pty.as_ref().and_then(|p| p.try_wait()) {
            let _ = self.read_pty(true);
            self.finalize_exit(code, sig);
            return;
        }

        let now = Instant::now();
        let stage_expired = self
            .pending_kill
            .as_ref()
            .and_then(KillState::deadline)
            .map(|deadline| now >= deadline)
            .unwrap_or(false);
        if !stage_expired {
            return;
        }

        let cur_is_grace = matches!(
            self.pending_kill.as_ref().map(|ks| &ks.stage),
            Some(KillStage::Grace { .. })
        );
        let cur_is_drain = matches!(
            self.pending_kill.as_ref().map(|ks| &ks.stage),
            Some(KillStage::SigkillDrain { .. })
        );

        if cur_is_grace {
            let _ = self.read_pty(false);
            if let Some((code, sig)) = self.pty.as_ref().and_then(|p| p.try_wait()) {
                let _ = self.read_pty(true);
                self.finalize_exit(code, sig);
                return;
            }
            if let Some(ref pty) = self.pty {
                pty.escalate_sigkill();
            }
            if let Some(ref mut scope) = self.cgroup_scope {
                let _ = scope.stop();
            }
            if let Some(ref mut ks) = self.pending_kill {
                ks.stage = KillStage::SigkillDrain {
                    deadline: Instant::now() + Duration::from_millis(KILL_SIGKILL_DRAIN_MS),
                };
            }
        } else if cur_is_drain {
            let _ = self.read_pty(false);
            if let Some((code, sig)) = self.pty.as_ref().and_then(|p| p.try_wait()) {
                let _ = self.read_pty(true);
                self.finalize_exit(code, sig);
                return;
            }
            // Release master_fd so macOS XNU `ttyclose()` immediately unblocks any child in P_WEXIT
            if let Some(ref mut pty) = self.pty {
                pty.close_master();
                pty.signal_group(libc::SIGKILL);
            }
            if let Some(ref mut scope) = self.cgroup_scope {
                let _ = scope.stop();
            }
            if let Some(ref mut ks) = self.pending_kill {
                ks.stage = KillStage::MasterClosedReap {
                    deadline: Instant::now() + Duration::from_millis(KILL_MASTER_CLOSED_REAP_MS),
                };
            }
        } else {
            // Expire the RPC, not the child. SIGCHLD will wake poll when waitpid can
            // supply the real result. Keep the socket and any shutdown intent until then.
            if let Some(ks) = self.pending_kill.as_mut() {
                ks.stage = KillStage::AwaitingExit;
                for (cid, req_id) in std::mem::take(&mut ks.reply_targets) {
                    self.send_kill_reply_by_id(cid, req_id);
                }
            }
        }
    }

    fn finalize_exit(&mut self, code: Option<i32>, sig: Option<i32>) {
        if self.child_exited {
            return;
        }
        // Flush any buffered sync_paced output before broadcasting exit
        self.flush_paced_outputs(true);
        if let Some(ref mut rec) = self.recorder {
            rec.flush();
        }
        self.child_exited = true;
        self.exit_code = code;
        self.exit_signal = sig;
        self.exited_at = Some(Instant::now());
        self.next_probe_at = None;
        self.tracked_password_input = false;
        self.tracked_progress = None;
        self.bump_surface_epoch();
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

        if let Some(ks) = self.pending_kill.take() {
            if let Some(ref mut scope) = self.cgroup_scope {
                let _ = scope.stop();
            }
            for (cid, req_id) in ks.reply_targets {
                self.send_kill_reply_by_id(cid, req_id);
            }
            if ks.exit_after {
                self.request_exit();
            }
        }
    }

    /// Final cgroup teardown once the daemon has actually stopped serving.
    ///
    /// A session leader can exit naturally while detached background descendants stay in the
    /// leaf. The dead pane is retained for replay until `ack_destroy` or the retention TTL, so
    /// members are left alone until that window ends. Here, at the shared shutdown choke point,
    /// issue `cgroup.kill` for any survivors and wait for the leaf to drain before the
    /// [`proc_info::cgroup::Scope`] is dropped; dropping a still-populated leaf makes its
    /// `unlinkat(AT_REMOVEDIR)` fail with `EBUSY` and leaks the directory.
    fn teardown_cgroup_scope(&mut self) {
        let Some(mut scope) = self.cgroup_scope.take() else {
            return;
        };
        let deadline = Instant::now() + Duration::from_millis(CGROUP_TEARDOWN_DRAIN_MS);
        let mut next_kill = Instant::now();
        loop {
            match scope.populated() {
                Ok(false) => break,
                Ok(true) => {
                    // Re-issue periodically to cover descendants that fork after the first kill.
                    let now = Instant::now();
                    if now >= next_kill {
                        let _ = scope.stop();
                        next_kill = now + Duration::from_millis(CGROUP_TEARDOWN_REKILL_MS);
                    }
                }
                // `cgroup.events` unreadable (unsupported/already gone): let Drop attempt removal.
                Err(_) => break,
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(CGROUP_TEARDOWN_POLL_MS));
        }
        // `scope` drops here; with the leaf empty its `Drop` removes the directory.
    }

    fn handle_client_frame(&mut self, client_idx: usize, mut frame: Frame) {
        match frame.kind {
            KIND_INPUT_BYTES => {
                if self.pty.is_none() || self.child_exited {
                    if frame.req_id > 0 {
                        let reply = Frame::res_json(
                            frame.req_id,
                            &json!({ "ok": false, "error": "terminal has no live PTY" }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                    }
                    return;
                }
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
                            self.clients[client_idx].enqueue_control(&reply);
                        }
                        return;
                    }
                    self.flush_pty_writes();
                    self.note_activity();
                    if self.refresh_password_input() {
                        self.broadcast_meta_event();
                    }
                }
                if frame.req_id > 0 {
                    let reply = Frame::res_json(frame.req_id, &json!({ "ok": true }));
                    self.clients[client_idx].enqueue_control(&reply);
                }
            }
            KIND_REQ_JSON => {
                let req_id = frame.req_id;
                let mut parsed: Value = match serde_json::from_slice(&frame.payload) {
                    Ok(v) => v,
                    Err(e) => {
                        zeroize_bytes(&mut frame.payload);
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": format!("invalid json: {}", e) }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                let has_secret = parsed.get("op").and_then(|v| v.as_str()) == Some("create")
                    || parsed.get("secretEnv").is_some();
                self.dispatch_rpc(client_idx, req_id, &parsed);
                if has_secret {
                    zeroize_bytes(&mut frame.payload);
                    zeroize_secret_env_in_value(&mut parsed);
                }
            }
            _ => {
                let reply = Frame::res_json(
                    frame.req_id,
                    &json!({ "ok": false, "error": format!("unknown frame kind 0x{:02x}", frame.kind) }),
                );
                self.clients[client_idx].enqueue_control(&reply);
            }
        }
    }

    fn dispatch_rpc(&mut self, client_idx: usize, req_id: u32, req: &Value) {
        let op = req.get("op").and_then(|v| v.as_str()).unwrap_or("");
        match op {
            "hello" => {
                let capabilities: &[&str] = &[
                    "seed",
                    "continuation",
                    "surface_frame",
                    "read_text",
                    "paste",
                    "send_keys",
                    "appearance",
                    "osc133",
                    "sync_frame",
                    "output_tail",
                    "dual_lane_backpressure",
                    "nonblocking_kill",
                    "confirmed_exit",
                    "metrics",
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
                    "snapshot",
                    "recording",
                    "instance_identity",
                    #[cfg(target_os = "linux")]
                    "cgroup_scope",
                ];
                let mut body = json!({
                    "ok": true,
                    "daemonVersion": MUX_VERSION,
                    "buildHash": MUX_BUILD_HASH,
                    "vtVersion": VT_VERSION,
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": capabilities,
                    "terminalId": self.config.terminal_id,
                    "pid": std::process::id(),
                });
                if let Some(ref start) = self.daemon_start {
                    body["daemonStart"] = json!(start);
                }
                let reply = Frame::res_json(req_id, &body);
                self.clients[client_idx].enqueue_control(&reply);
            }

            "create" => {
                // Idempotent: if already created, return current terminal status
                if let Some(ref pty) = self.pty {
                    let cols = self.vt.as_ref().map(|v| v.cols()).unwrap_or(0);
                    let rows = self.vt.as_ref().map(|v| v.rows()).unwrap_or(0);
                    let mut body = json!({
                        "ok": true,
                        "created": false,
                        "alreadyCreated": true,
                        "pid": pty.pid,
                        "cols": cols,
                        "rows": rows,
                        "alive": !self.child_exited,
                    });
                    if let Some(ref start) = self.daemon_start {
                        body["daemonStart"] = json!(start);
                    }
                    if let Some(ref start) = self.child_start {
                        body["childStart"] = json!(start);
                    }
                    if let Some(ref ev) = self.cgroup_events {
                        body["cgroupEvents"] = json!(ev);
                    }
                    let reply = Frame::res_json(req_id, &body);
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }

                let command = match req.get("command").and_then(|v| v.as_str()) {
                    Some(c) if !c.is_empty() => c,
                    _ => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": "create requires non-empty 'command'" }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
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
                let cell_w = req
                    .get("cellWidthPx")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as u32);
                let cell_h = req
                    .get("cellHeightPx")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as u32);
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
                let secret_env_map = ZeroizeMapGuard::new(extract_string_map(req.get("secretEnv")));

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

                let profile = match req.get("capabilityProfile").and_then(|v| v.as_str()) {
                    None | Some("") | Some("standard") => CapabilityProfile::Standard,
                    Some("rich") => CapabilityProfile::Rich,
                    Some(other) => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": format!("unknown capabilityProfile '{}'", other) }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                let kitty_image_limit = req
                    .get("kittyImageStorageLimit")
                    .and_then(|v| v.as_u64());

                if let Some(meta_obj) = req.get("meta").and_then(|v| v.as_object()) {
                    for (k, v) in meta_obj {
                        if !v.is_null() {
                            self.meta.insert(k.clone(), v.clone());
                        }
                    }
                }

                let mut vt = match VtEngine::new_with_profile(
                    cols,
                    rows,
                    sb_bytes,
                    sb_lines,
                    appearance,
                    profile,
                    kitty_image_limit,
                ) {
                    Ok(v) => v,
                    Err(e) => {
                        let reply = Frame::res_json(req_id, &json!({ "ok": false, "error": e }));
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                if cell_w.is_some() || cell_h.is_some() {
                    if let Err(e) = vt.resize(cols, rows, cell_w, cell_h) {
                        let reply = Frame::res_json(req_id, &json!({ "ok": false, "error": e }));
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                }

                let mut pending_cgroup: Option<(proc_info::cgroup::Scope, String)> = None;
                let mut cgroup_join_fd: Option<RawFd> = None;
                if let Some(ref root) = self.config.cgroup_root {
                    let leaf_name =
                        sanitize_cgroup_leaf_name(&self.config.terminal_id, std::process::id());
                    let scope = match proc_info::cgroup::Scope::create(root, &leaf_name, false) {
                        Ok(s) => s,
                        Err(e) => {
                            let reply = Frame::res_json(
                                req_id,
                                &json!({
                                    "ok": false,
                                    "error": format!(
                                        "cgroup scope creation failed under {}: {}",
                                        root.display(),
                                        e
                                    ),
                                }),
                            );
                            self.clients[client_idx].enqueue_control(&reply);
                            return;
                        }
                    };
                    let (join_fd, dev, ino) = match scope.registration() {
                        Ok(r) => r,
                        Err(e) => {
                            let reply = Frame::res_json(
                                req_id,
                                &json!({
                                    "ok": false,
                                    "error": format!("cgroup scope registration failed: {}", e),
                                }),
                            );
                            self.clients[client_idx].enqueue_control(&reply);
                            return;
                        }
                    };
                    cgroup_join_fd = Some(join_fd);
                    pending_cgroup = Some((scope, format!("{}:{}", dev, ino)));
                }

                let spawn_res = PtyChild::spawn(PtySpawnSpec {
                    command,
                    args: &args,
                    cwd,
                    env: &env_map,
                    secret_env: secret_env_map.as_map(),
                    cols,
                    rows,
                    cell_width_px: vt.cell_width_px(),
                    cell_height_px: vt.cell_height_px(),
                    cgroup_join_fd,
                });
                drop(secret_env_map);
                let pty = match spawn_res {
                    Ok(p) => p,
                    Err(e) => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": format!("spawn failed: {}", e) }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };

                let child_pid = pty.pid;
                self.child_start = proc_info::start_id(child_pid).ok();
                if let Some((scope, events)) = pending_cgroup {
                    self.cgroup_scope = Some(scope);
                    self.cgroup_events = Some(events);
                }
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
                self.note_activity();

                let mut body = json!({
                    "ok": true,
                    "created": true,
                    "alreadyCreated": false,
                    "pid": child_pid,
                    "cols": cols,
                    "rows": rows,
                    "alive": true,
                });
                if let Some(ref start) = self.daemon_start {
                    body["daemonStart"] = json!(start);
                }
                if let Some(ref start) = self.child_start {
                    body["childStart"] = json!(start);
                }
                if let Some(ref ev) = self.cgroup_events {
                    body["cgroupEvents"] = json!(ev);
                }
                let reply = Frame::res_json(req_id, &body);
                self.clients[client_idx].enqueue_control(&reply);
            }

            "status" => {
                if self.refresh_password_input() {
                    self.broadcast_meta_event();
                }
                let cols = self.vt.as_ref().map(|v| v.cols()).unwrap_or(0);
                let rows = self.vt.as_ref().map(|v| v.rows()).unwrap_or(0);
                let alt = self
                    .vt
                    .as_ref()
                    .map(|v| v.is_alternate_screen())
                    .unwrap_or(false);
                let sync_active = self.vt.as_ref().map(|v| v.sync_active()).unwrap_or(false);
                let memory_usage_bytes = self.vt.as_ref().map(|v| v.memory_usage()).unwrap_or(0);
                let vt_processing_error = self
                    .vt
                    .as_ref()
                    .map(|v| v.vt_processing_error())
                    .unwrap_or(false);
                let cursor_at_prompt = self
                    .vt
                    .as_ref()
                    .map(|v| v.cursor_at_prompt())
                    .unwrap_or(false);
                let subscribers = self.clients.iter().filter(|c| c.subscribed).count();
                let created_at = self.pty_created_at_ms.unwrap_or(self.started_at_ms);
                let proc_mem = proc_info::self_memory_info();
                let vt_heap_bytes = allocator::vt_heap_bytes();
                let mut body = json!({
                    "ok": true,
                    "terminalId": self.config.terminal_id,
                    "daemonPid": std::process::id(),
                    "buildHash": MUX_BUILD_HASH,
                    "created": self.pty.is_some(),
                    "restored": self.pty.is_none() && self.vt.is_some(),
                    "createdAt": created_at,
                    "alive": self.pty.is_some() && !self.child_exited,
                    "paneDead": self.child_exited,
                    "exitConfirmed": self.child_exited,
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
                    "passwordInput": self.tracked_password_input,
                    "recording": self.recorder.is_some(),
                    "snapshotPasswordGuard": true,
                    "progress": self.tracked_progress,
                    "subscribers": subscribers,
                    "memoryUsageBytes": memory_usage_bytes,
                    "vtHeapBytes": vt_heap_bytes,
                    "vtProcessingError": vt_processing_error,
                    "cursorAtPrompt": cursor_at_prompt,
                    "ptyWriteQueueBytes": self.pty_write_queued_bytes,
                    "outputDrops": self.total_output_drops,
                    "pollWakeups": self.poll_wakeups,
                });
                if let Some(mem) = proc_mem {
                    body["processRssBytes"] = json!(mem.rss_bytes);
                    if let Some(anon) = mem.anon_rss_bytes {
                        body["processAnonRssBytes"] = json!(anon);
                    }
                }
                if let Some(ref start) = self.daemon_start {
                    body["daemonStart"] = json!(start);
                }
                if let Some(ref start) = self.child_start {
                    body["childStart"] = json!(start);
                }
                if let Some(ref ev) = self.cgroup_events {
                    body["cgroupEvents"] = json!(ev);
                }
                if let Some(pgid) = self
                    .pty
                    .as_ref()
                    .filter(|_| !self.child_exited)
                    .and_then(|pty| pty.foreground_pid())
                {
                    body["foregroundPgid"] = json!(pgid);
                }
                if let Some(ref scope) = self.cgroup_scope {
                    if let Some(stats) = scope.memory_stats() {
                        if let Some(bytes) = stats.current_bytes {
                            body["cgroupMemoryBytes"] = json!(bytes);
                        }
                        if let Some(kills) = stats.oom_kills {
                            body["cgroupOomKills"] = json!(kills);
                        }
                    }
                }
                let reply = Frame::res_json(req_id, &body);
                self.clients[client_idx].enqueue_control(&reply);
            }

            "metrics" => {
                let memory_usage_bytes = self.vt.as_ref().map(|v| v.memory_usage()).unwrap_or(0);
                let vt_processing_error = self
                    .vt
                    .as_ref()
                    .map(|v| v.vt_processing_error())
                    .unwrap_or(false);
                let cursor_at_prompt = self
                    .vt
                    .as_ref()
                    .map(|v| v.cursor_at_prompt())
                    .unwrap_or(false);
                let subscribers = self
                    .clients
                    .iter()
                    .filter(|c| c.subscribed && !c.closing)
                    .count();
                let clients = self.clients.iter().filter(|c| !c.closing).count();
                let proc_mem = proc_info::self_memory_info();
                let mut body = json!({
                    "ok": true,
                    "buildHash": MUX_BUILD_HASH,
                    "memoryUsageBytes": memory_usage_bytes,
                    "vtHeapBytes": allocator::vt_heap_bytes(),
                    "vtHeapPeakBytes": allocator::vt_heap_peak_bytes(),
                    "vtHeapAllocs": allocator::vt_heap_allocs(),
                    "vtProcessingError": vt_processing_error,
                    "cursorAtPrompt": cursor_at_prompt,
                    "ptyWriteQueueBytes": self.pty_write_queued_bytes,
                    "outputDrops": self.total_output_drops,
                    "pollWakeups": self.poll_wakeups,
                    "subscribers": subscribers,
                    "clients": clients,
                    "uptimeMs": self.mono_ms(),
                    "outputSeq": self.output_seq,
                    "outputRevision": self.output_revision,
                    "quietMs": self.quiet_ms(),
                });
                if let Some(mem) = proc_mem {
                    body["processRssBytes"] = json!(mem.rss_bytes);
                    if let Some(anon) = mem.anon_rss_bytes {
                        body["processAnonRssBytes"] = json!(anon);
                    }
                }
                if let Some(ref scope) = self.cgroup_scope {
                    if let Some(stats) = scope.memory_stats() {
                        if let Some(bytes) = stats.current_bytes {
                            body["cgroupMemoryBytes"] = json!(bytes);
                        }
                        if let Some(kills) = stats.oom_kills {
                            body["cgroupOomKills"] = json!(kills);
                        }
                    }
                }
                let reply = Frame::res_json(req_id, &body);
                self.clients[client_idx].enqueue_control(&reply);
            }

            "subscribe" => {
                if self.refresh_password_input() {
                    self.broadcast_meta_event();
                }
                let want_seed = req
                    .get("wantSeed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let max_sb = req
                    .get("maxScrollbackRows")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as usize)
                    .unwrap_or(DEFAULT_SCROLLBACK_MAX_LINES);
                let stream_mode = match req.get("streamMode").and_then(|v| v.as_str()) {
                    None | Some("") | Some("raw") => StreamMode::Raw,
                    Some("sync_paced") => StreamMode::SyncPaced,
                    Some(other) => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": format!("unknown streamMode '{}'", other) }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                let pace_ms = req
                    .get("paceMs")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(DEFAULT_PACE_MS)
                    .clamp(MIN_PACE_MS, MAX_PACE_MS);
                let pace_max_hold_ms = req
                    .get("maxHoldMs")
                    .and_then(|v| v.as_u64())
                    .map(|n| n.clamp(pace_ms.max(MIN_PACE_MAX_HOLD_MS), MAX_PACE_MAX_HOLD_MS))
                    .unwrap_or_else(|| {
                        pace_ms
                            .saturating_mul(4)
                            .clamp(MIN_PACE_MAX_HOLD_MS, MAX_PACE_MAX_HOLD_MS)
                    });

                let (seed_bytes, in_ground, continuation_overflow) = if want_seed {
                    if let Some(ref vt) = self.vt {
                        match seed::build_seed_with_meta(vt, max_sb) {
                            Ok(s) => (s.bytes, s.in_ground, s.continuation_overflow),
                            Err(e) => {
                                let reply = Frame::res_json(
                                    req_id,
                                    &json!({ "ok": false, "error": e }),
                                );
                                self.clients[client_idx].enqueue_control(&reply);
                                return;
                            }
                        }
                    } else {
                        (Vec::new(), true, false)
                    }
                } else {
                    let in_ground = self.vt.as_ref().map(|v| v.is_vt_ground()).unwrap_or(true);
                    (Vec::new(), in_ground, false)
                };

                // Mark subscribed in the exact same single-threaded event boundary as `seq`.
                // When sending a fresh seed, drop any stale queued Output frames so the
                // client sees strictly RES_BYTES(seq = N) followed by EVT_OUTPUT(seq > N).
                if want_seed {
                    self.clients[client_idx].drop_queued_output_frames();
                }
                self.clients[client_idx].subscribed = true;
                self.clients[client_idx].stream_mode = stream_mode;
                self.clients[client_idx].pace_ms = pace_ms;
                self.clients[client_idx].pace_max_hold_ms = pace_max_hold_ms;
                self.clients[client_idx].paced_output.clear();
                self.clients[client_idx].paced_since = None;
                let cols = self.vt.as_ref().map(|v| v.cols()).unwrap_or(0);
                let rows = self.vt.as_ref().map(|v| v.rows()).unwrap_or(0);
                let alt = self
                    .vt
                    .as_ref()
                    .map(|v| v.is_alternate_screen())
                    .unwrap_or(false);
                let stream_mode_str = match stream_mode {
                    StreamMode::Raw => "raw",
                    StreamMode::SyncPaced => "sync_paced",
                };
                let meta = json!({
                    "ok": true,
                    "seq": self.output_seq,
                    "outputRevision": self.output_revision,
                    "cols": cols,
                    "rows": rows,
                    "alternateScreen": alt,
                    "inGround": in_ground,
                    "continuationOverflow": continuation_overflow,
                    "streamMode": stream_mode_str,
                    "paneDead": self.child_exited,
                    "exitCode": self.exit_code,
                    "signal": self.exit_signal,
                    "title": self.tracked_title,
                    "cwd": self.tracked_cwd,
                    "fgCommand": self.tracked_fg_command,
                    "passwordInput": self.tracked_password_input,
                    "progress": self.tracked_progress,
                });
                let reply = Frame::res_bytes(req_id, &meta, &seed_bytes);
                self.clients[client_idx].enqueue_control(&reply);
            }

            "unsubscribe" => {
                self.clients[client_idx].subscribed = false;
                self.clients[client_idx].paced_output.clear();
                self.clients[client_idx].paced_since = None;
                let reply = Frame::res_json(req_id, &json!({ "ok": true }));
                self.clients[client_idx].enqueue_control(&reply);
            }

            "paste" => {
                if self.pty.is_none() || self.child_exited {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal has no live PTY" }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }
                if self.refresh_password_input() {
                    self.broadcast_meta_event();
                }
                let require_bracketed_paste = req
                    .get("requireBracketedPaste")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let expect_surface_epoch = req.get("expectSurfaceEpoch").and_then(|v| v.as_u64());
                if let Some(expected) = expect_surface_epoch {
                    if expected != self.surface_epoch {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({
                                "ok": false,
                                "code": "SURFACE_EPOCH_MISMATCH",
                                "error": "Surface epoch changed before paste",
                                "surfaceEpoch": self.surface_epoch,
                            }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                }
                let bracketed_active = self
                    .vt
                    .as_ref()
                    .map(|v| v.get_mode(GHOSTTY_MODE_BRACKETED_PASTE))
                    .unwrap_or(false);
                if require_bracketed_paste && !bracketed_active {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({
                            "ok": false,
                            "code": "PASTE_MODE_INACTIVE",
                            "error": "Terminal does not have bracketed paste mode (?2004) enabled",
                        }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }
                let text = req.get("text").and_then(|v| v.as_str()).unwrap_or("");
                let encoded = match self.vt {
                    Some(ref mut vt) => match vt.paste(text) {
                        Ok(b) => b,
                        Err(e) => {
                            let reply =
                                Frame::res_json(req_id, &json!({ "ok": false, "error": e }));
                            self.clients[client_idx].enqueue_control(&reply);
                            return;
                        }
                    },
                    None => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": "terminal not created" }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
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
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }
                self.flush_pty_writes();
                if n > 0 {
                    self.note_activity();
                }
                if let Some(ref mut rec) = self.recorder {
                    let lines = text.lines().count().max(usize::from(!text.is_empty()));
                    rec.record_paste(text.len(), lines, bracketed_active);
                }
                if self.refresh_password_input() {
                    self.broadcast_meta_event();
                }
                let reply = Frame::res_json(
                    req_id,
                    &json!({
                        "ok": true,
                        "bytesWritten": n,
                        "outputRevision": self.output_revision,
                        "surfaceEpoch": self.surface_epoch,
                    }),
                );
                self.clients[client_idx].enqueue_control(&reply);
            }

            "send_keys" => {
                if self.pty.is_none() || self.child_exited {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal has no live PTY" }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }
                if self.refresh_password_input() {
                    self.broadcast_meta_event();
                }
                let expect_surface_epoch = req.get("expectSurfaceEpoch").and_then(|v| v.as_u64());
                if let Some(expected) = expect_surface_epoch {
                    if expected != self.surface_epoch {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({
                                "ok": false,
                                "code": "SURFACE_EPOCH_MISMATCH",
                                "error": "Surface epoch changed before send_keys",
                                "surfaceEpoch": self.surface_epoch,
                            }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                }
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
                            self.clients[client_idx].enqueue_control(&reply);
                            return;
                        }
                    },
                    None => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": "terminal not created" }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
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
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }
                self.flush_pty_writes();
                if n > 0 {
                    self.note_activity();
                }
                if let Some(ref mut rec) = self.recorder {
                    rec.record_keys(&keys_list, self.tracked_password_input);
                }
                if self.refresh_password_input() {
                    self.broadcast_meta_event();
                }
                let reply = Frame::res_json(
                    req_id,
                    &json!({
                        "ok": true,
                        "bytesWritten": n,
                        "outputRevision": self.output_revision,
                        "surfaceEpoch": self.surface_epoch,
                    }),
                );
                self.clients[client_idx].enqueue_control(&reply);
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

                let (cw, ch) = if let Some(ref mut vt) = self.vt {
                    if let Err(e) = vt.resize(cols, rows, cell_w, cell_h) {
                        let reply = Frame::res_json(req_id, &json!({ "ok": false, "error": e }));
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                    (vt.cell_width_px(), vt.cell_height_px())
                } else {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal not created" }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                };
                self.drain_vt_replies();
                if let Some(ref pty) = self.pty {
                    let _ = pty.resize(cols, rows, cw, ch);
                }
                self.flush_pty_writes();
                if let Some(ref mut rec) = self.recorder {
                    rec.record_resize(cols, rows);
                }
                self.bump_surface_epoch();

                let reply = Frame::res_json(req_id, &json!({ "ok": true, "cols": cols, "rows": rows }));
                self.clients[client_idx].enqueue_control(&reply);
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
                    self.clients[client_idx].enqueue_control(&reply);
                } else {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal not created" }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                }
            }

            "surface_frame" => {
                if self.vt.is_none() {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal not created" }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }
                if self.refresh_password_input() {
                    self.broadcast_meta_event();
                }
                let since_revision = req.get("sinceRevision").and_then(|v| v.as_u64());
                let delta_only = req
                    .get("deltaOnly")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let overscan_above = req
                    .get("overscanAbove")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    .min(MAX_OVERSCAN_ROWS) as u16;
                let overscan_below = req
                    .get("overscanBelow")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    .min(MAX_OVERSCAN_ROWS) as u16;

                if since_revision == Some(self.output_revision)
                    && self.surface_epoch == self.surface_epoch_at_last_output
                {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({
                            "ok": true,
                            "unchanged": true,
                            "outputRevision": self.output_revision,
                            "surfaceEpoch": self.surface_epoch,
                            "quietMs": self.quiet_ms(),
                        }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }

                let can_delta = delta_only
                    && since_revision.is_some()
                    && since_revision == self.last_delta_clean_rev
                    && self.surface_epoch == self.last_delta_clean_epoch
                    && (overscan_above, overscan_below) == self.last_delta_overscan;

                let result = self.capture_surface_frame_internal(
                    can_delta,
                    overscan_above,
                    overscan_below,
                );
                let reply = match result {
                    Ok(frame) => Frame::res_json(req_id, &json!({ "ok": true, "frame": frame })),
                    Err(e) => Frame::res_json(req_id, &json!({ "ok": false, "error": e })),
                };
                self.clients[client_idx].enqueue_control(&reply);
            }

            "watch_surface" => {
                let mode = match req.get("mode").and_then(|v| v.as_str()) {
                    None | Some("") | Some("sync_or_quiet") => SurfaceWatchMode::SyncOrQuiet,
                    Some("sync_only") => SurfaceWatchMode::SyncOnly,
                    Some("quiet_only") => SurfaceWatchMode::QuietOnly,
                    Some(other) => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": format!("unknown watch mode '{}'", other) }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                let quiet_ms = req
                    .get("quietMs")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(DEFAULT_WATCH_QUIET_MS)
                    .clamp(MIN_WATCH_QUIET_MS, MAX_WATCH_QUIET_MS);
                let max_interval_ms = req
                    .get("maxIntervalMs")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(DEFAULT_WATCH_MAX_INTERVAL_MS)
                    .clamp(MIN_WATCH_MAX_INTERVAL_MS, MAX_WATCH_MAX_INTERVAL_MS);
                let delta_only = req
                    .get("deltaOnly")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let overscan_above = req
                    .get("overscanAbove")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    .min(MAX_OVERSCAN_ROWS) as u16;
                let overscan_below = req
                    .get("overscanBelow")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    .min(MAX_OVERSCAN_ROWS) as u16;
                let watch_rows_from_bottom = req
                    .get("watchRowsFromBottom")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    .min(MAX_WATCH_ROWS_FROM_BOTTOM) as u16;

                self.clients[client_idx].surface_watch = Some(SurfaceWatchConfig {
                    mode,
                    quiet_ms,
                    max_interval_ms,
                    delta_only,
                    overscan_above,
                    overscan_below,
                    watch_rows_from_bottom,
                    last_pushed_rev: self.output_revision,
                    last_pushed_epoch: self.surface_epoch,
                    last_pushed_meta: None,
                    baseline_stale: true,
                    last_push_at: None,
                    dirty_since: None,
                });
                let reply = Frame::res_json(
                    req_id,
                    &json!({
                        "ok": true,
                        "outputRevision": self.output_revision,
                    }),
                );
                self.clients[client_idx].enqueue_control(&reply);
            }

            "unwatch_surface" => {
                self.clients[client_idx].surface_watch = None;
                let reply = Frame::res_json(req_id, &json!({ "ok": true }));
                self.clients[client_idx].enqueue_control(&reply);
            }

            "read_scrollback_range" => {
                let (screen_str, screen_code) = match req.get("screen").and_then(|v| v.as_str()) {
                    None | Some("") | Some("primary") => ("primary", GHOSTTY_TERMINAL_SCREEN_PRIMARY),
                    Some("alternate") => ("alternate", GHOSTTY_TERMINAL_SCREEN_ALTERNATE),
                    Some(other) => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": format!("unknown screen '{}'", other) }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                let emit = match req.get("mode").and_then(|v| v.as_str()) {
                    None | Some("") | Some("vt") => GHOSTTY_FORMATTER_FORMAT_VT,
                    Some("plain") => GHOSTTY_FORMATTER_FORMAT_PLAIN,
                    Some(other) => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": format!("unknown mode '{}'", other) }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                let start_row = req
                    .get("startRow")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0) as usize;
                let row_count = req
                    .get("rowCount")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    .min(MAX_SCROLLBACK_RANGE_ROWS) as usize;
                let unwrap = req
                    .get("unwrap")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let trim = req
                    .get("trim")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                let reply = match self.vt {
                    Some(ref vt) => match vt.format_scrollback_range(
                        screen_code,
                        start_row,
                        row_count,
                        emit,
                        unwrap,
                        trim,
                    ) {
                        Ok(res) => {
                            let meta = json!({
                                "ok": true,
                                "screen": screen_str,
                                "startRow": start_row,
                                "returnedRows": res.returned_rows,
                                "totalScrollbackRows": res.total_scrollback_rows,
                            });
                            Frame::res_bytes(req_id, &meta, &res.bytes)
                        }
                        Err(e) => Frame::res_json(req_id, &json!({ "ok": false, "error": e })),
                    },
                    None => Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal not created" }),
                    ),
                };
                self.clients[client_idx].enqueue_control(&reply);
            }

            "search" => {
                let needle = req.get("needle").and_then(|v| v.as_str()).unwrap_or("");
                let max_matches = req
                    .get("maxMatches")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(DEFAULT_SEARCH_MAX_MATCHES)
                    .clamp(1, MAX_SEARCH_MATCHES) as usize;
                let reply = match self.vt {
                    Some(ref vt) => match vt.search(needle, max_matches) {
                        Ok(res) => Frame::res_json(
                            req_id,
                            &json!({
                                "ok": true,
                                "needle": res.needle,
                                "totalMatches": res.total_matches,
                                "activeScreen": res.active_screen,
                                "truncated": res.truncated,
                                "matches": res.matches,
                            }),
                        ),
                        Err(e) => Frame::res_json(req_id, &json!({ "ok": false, "error": e })),
                    },
                    None => Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal not created" }),
                    ),
                };
                self.clients[client_idx].enqueue_control(&reply);
            }

            "send_mouse" => {
                if self.pty.is_none() || self.child_exited {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal has no live PTY" }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }
                let action = match req.get("action").and_then(|v| v.as_str()) {
                    Some(a) if !a.is_empty() => a.to_string(),
                    _ => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": "send_mouse requires 'action'" }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                let x = match req.get("x").and_then(|v| v.as_f64()) {
                    Some(v) if v.is_finite() => v as f32,
                    _ => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": "send_mouse requires finite 'x'" }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                let y = match req.get("y").and_then(|v| v.as_f64()) {
                    Some(v) if v.is_finite() => v as f32,
                    _ => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": "send_mouse requires finite 'y'" }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                let input = mouse::MouseInput {
                    action,
                    button: req
                        .get("button")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string()),
                    x,
                    y,
                    shift: req.get("shift").and_then(|v| v.as_bool()).unwrap_or(false),
                    ctrl: req.get("ctrl").and_then(|v| v.as_bool()).unwrap_or(false),
                    alt: req.get("alt").and_then(|v| v.as_bool()).unwrap_or(false),
                    super_key: req
                        .get("super")
                        .or_else(|| req.get("superKey"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    any_button_pressed: req
                        .get("anyButtonPressed")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                };

                let encoded = match self.vt {
                    Some(ref mut vt) => match mouse::encode_mouse(vt, &input) {
                        Ok(b) => b,
                        Err(e) => {
                            let reply =
                                Frame::res_json(req_id, &json!({ "ok": false, "error": e }));
                            self.clients[client_idx].enqueue_control(&reply);
                            return;
                        }
                    },
                    None => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": "terminal not created" }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                let n = encoded.len();
                if n > 0 {
                    if !self.enqueue_pty_write(encoded) {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({
                                "ok": false,
                                "code": "E_BUSY",
                                "message": "PTY write queue full",
                            }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                    self.flush_pty_writes();
                    self.note_activity();
                }
                let (col, row) = self
                    .vt
                    .as_ref()
                    .map(|vt| {
                        let cell_w = vt.cell_width_px().max(1) as f32;
                        let cell_h = vt.cell_height_px().max(1) as f32;
                        let col = (input.x / cell_w).floor().clamp(0.0, u32::MAX as f32) as u32;
                        let row = (input.y / cell_h).floor().clamp(0.0, u32::MAX as f32) as u32;
                        (col, row)
                    })
                    .unwrap_or((0, 0));
                let button = input.button.as_deref().unwrap_or("none");
                let mut mods: Vec<&'static str> = Vec::new();
                if input.shift {
                    mods.push("shift");
                }
                if input.ctrl {
                    mods.push("ctrl");
                }
                if input.alt {
                    mods.push("alt");
                }
                if input.super_key {
                    mods.push("super");
                }
                if let Some(ref mut rec) = self.recorder {
                    rec.record_mouse(&input.action, button, col, row, &mods);
                }
                let reply = Frame::res_json(req_id, &json!({ "ok": true, "bytesWritten": n }));
                self.clients[client_idx].enqueue_control(&reply);
            }

            "command_blocks" => {
                let limit = req
                    .get("limit")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(DEFAULT_COMMAND_BLOCKS_LIMIT)
                    .clamp(1, MAX_COMMAND_BLOCKS_LIMIT) as usize;
                let reply = match self.vt {
                    Some(ref vt) => Frame::res_json(
                        req_id,
                        &json!({ "ok": true, "blocks": vt.command_blocks(limit) }),
                    ),
                    None => Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal not created" }),
                    ),
                };
                self.clients[client_idx].enqueue_control(&reply);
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
                self.clients[client_idx].enqueue_control(&reply);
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
                self.clients[client_idx].enqueue_control(&reply);
            }

            "export_snapshot" => {
                if req.get("protectPasswordInput").and_then(Value::as_bool) == Some(true) {
                    if self.refresh_password_input() {
                        self.broadcast_meta_event();
                    }
                    if self.tracked_password_input {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "code": "PASSWORD_INPUT_ACTIVE", "error": "password input is active" }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                }
                let path_opt = match req.get("path") {
                    None | Some(Value::Null) => None,
                    Some(v) => match v.as_str() {
                        Some(s) if !s.is_empty() => Some(s),
                        _ => {
                            let reply = Frame::res_json(
                                req_id,
                                &json!({ "ok": false, "error": "export_snapshot 'path' must be a non-empty string" }),
                            );
                            self.clients[client_idx].enqueue_control(&reply);
                            return;
                        }
                    },
                };

                let Some(ref vt) = self.vt else {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "terminal not created" }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                };

                let bytes = match snapshot::encode_snapshot(vt) {
                    Ok(b) => b,
                    Err(e) => {
                        let reply = Frame::res_json(req_id, &json!({ "ok": false, "error": e }));
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                let cols = vt.cols();
                let rows = vt.rows();
                let scrollback_rows = vt.scrollback_rows();
                let alt = vt.is_alternate_screen();

                let reply = if let Some(path_str) = path_opt {
                    match write_file_atomic_0600(Path::new(path_str), &bytes) {
                        Ok(()) => Frame::res_json(
                            req_id,
                            &json!({
                                "ok": true,
                                "path": path_str,
                                "bytes": bytes.len(),
                                "cols": cols,
                                "rows": rows,
                                "scrollbackRows": scrollback_rows,
                                "alternateScreen": alt,
                            }),
                        ),
                        Err(e) => Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": format!("write snapshot failed: {}", e) }),
                        ),
                    }
                } else {
                    let meta = json!({
                        "ok": true,
                        "bytes": bytes.len(),
                        "cols": cols,
                        "rows": rows,
                        "scrollbackRows": scrollback_rows,
                        "alternateScreen": alt,
                    });
                    let meta_len = serde_json::to_vec(&meta).map(|v| v.len()).unwrap_or(0);
                    if 4usize.saturating_add(meta_len).saturating_add(bytes.len())
                        > MAX_FRAME_PAYLOAD
                    {
                        Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": "snapshot exceeds max frame payload; pass 'path' instead" }),
                        )
                    } else {
                        Frame::res_bytes(req_id, &meta, &bytes)
                    }
                };
                self.clients[client_idx].enqueue_control(&reply);
            }

            "restore_snapshot" => {
                if self.pty.is_some() && !self.child_exited {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "cannot restore snapshot onto live terminal" }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }

                let raw_bytes = if let Some(path_str) = req
                    .get("path")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    match read_snapshot_file_bounded(path_str) {
                        Ok(b) => b,
                        Err(e) => {
                            let reply = Frame::res_json(
                                req_id,
                                &json!({ "ok": false, "error": format!("read snapshot failed: {}", e) }),
                            );
                            self.clients[client_idx].enqueue_control(&reply);
                            return;
                        }
                    }
                } else if let Some(b64) = req.get("dataBase64").and_then(|v| v.as_str()) {
                    match snapshot::base64_decode(b64) {
                        Ok(b) => b,
                        Err(e) => {
                            let reply = Frame::res_json(
                                req_id,
                                &json!({ "ok": false, "error": format!("invalid dataBase64: {}", e) }),
                            );
                            self.clients[client_idx].enqueue_control(&reply);
                            return;
                        }
                    }
                } else {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "restore_snapshot requires 'path' or 'dataBase64'" }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                };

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

                let profile = match req.get("capabilityProfile").and_then(|v| v.as_str()) {
                    None | Some("") | Some("standard") => CapabilityProfile::Standard,
                    Some("rich") => CapabilityProfile::Rich,
                    Some(other) => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": format!("unknown capabilityProfile '{}'", other) }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };

                let vt = match snapshot::decode_snapshot(
                    &raw_bytes,
                    sb_bytes,
                    sb_lines,
                    appearance,
                    profile,
                ) {
                    Ok(v) => v,
                    Err(e) => {
                        let reply = Frame::res_json(req_id, &json!({ "ok": false, "error": e }));
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };

                let cols = vt.cols();
                let rows = vt.rows();
                let scrollback_rows = vt.scrollback_rows();
                let alt = vt.is_alternate_screen();
                if self.pty.is_some() && self.child_exited {
                    self.pty = None;
                    self.child_start = None;
                    self.cgroup_scope = None;
                    self.cgroup_events = None;
                    self.child_exited = false;
                    self.exited_at = None;
                    self.exit_code = None;
                    self.exit_signal = None;
                }
                self.tracked_title = vt.title();
                self.tracked_cwd = vt.pwd();
                self.vt = Some(vt);
                self.bump_surface_epoch();
                self.broadcast_meta_event();

                let reply = Frame::res_json(
                    req_id,
                    &json!({
                        "ok": true,
                        "cols": cols,
                        "rows": rows,
                        "scrollbackRows": scrollback_rows,
                        "alternateScreen": alt,
                        "restored": self.pty.is_none() && self.vt.is_some(),
                    }),
                );
                self.clients[client_idx].enqueue_control(&reply);
            }

            "start_recording" => {
                let protect_password_input = req.get("protectPasswordInput").and_then(Value::as_bool) == Some(true);
                if protect_password_input && self.refresh_password_input() {
                    self.broadcast_meta_event();
                }
                if protect_password_input && self.tracked_password_input {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "password input is active" }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }
                if self.recorder.is_some() {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "recording already active" }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }

                let path_str = match req.get("path").and_then(|v| v.as_str()) {
                    Some(s) if !s.is_empty() => s,
                    _ => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": "start_recording requires non-empty 'path'" }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                let max_bytes = req
                    .get("maxBytes")
                    .and_then(|v| v.as_u64())
                    .map(|n| {
                        (n as usize).clamp(MIN_RECORDING_MAX_BYTES, MAX_RECORDING_MAX_BYTES)
                    })
                    .unwrap_or(DEFAULT_RECORDING_MAX_BYTES);
                let include_initial_seed = req
                    .get("includeInitialSeed")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(true);
                let title_opt = req
                    .get("title")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .or_else(|| {
                        if !self.tracked_title.is_empty() {
                            Some(self.tracked_title.clone())
                        } else {
                            None
                        }
                    });

                let path = PathBuf::from(path_str);
                if let Some(parent) = path.parent() {
                    if !parent.as_os_str().is_empty() {
                        if let Err(e) = fs::create_dir_all(parent) {
                            let reply = Frame::res_json(
                                req_id,
                                &json!({ "ok": false, "error": format!("create recording dir failed: {}", e) }),
                            );
                            self.clients[client_idx].enqueue_control(&reply);
                            return;
                        }
                    }
                }

                let mut file = match fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .mode(0o600)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&path)
                {
                    Ok(f) => f,
                    Err(e) => {
                        let reply = Frame::res_json(
                            req_id,
                            &json!({ "ok": false, "error": format!("open recording file failed: {}", e) }),
                        );
                        self.clients[client_idx].enqueue_control(&reply);
                        return;
                    }
                };
                if let Err(e) = file.set_permissions(fs::Permissions::from_mode(0o600)) {
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": format!("set recording file permissions failed: {}", e) }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }

                let cols = self.vt.as_ref().map(|v| v.cols()).unwrap_or(80).max(1);
                let rows = self.vt.as_ref().map(|v| v.rows()).unwrap_or(24).max(1);
                let timestamp = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                let mut header = json!({
                    "version": 2,
                    "width": cols,
                    "height": rows,
                    "timestamp": timestamp,
                });
                if let Some(title) = title_opt {
                    header["title"] = json!(title);
                }
                let header_line = format!("{}\n", header);
                if header_line.len() > max_bytes {
                    let _ = fs::remove_file(&path);
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "recording header exceeds maxBytes" }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }
                if let Err(e) = file.write_all(header_line.as_bytes()) {
                    let _ = fs::remove_file(&path);
                    let reply = Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": format!("write recording header failed: {}", e) }),
                    );
                    self.clients[client_idx].enqueue_control(&reply);
                    return;
                }

                let mut recorder = AsciicastRecorder {
                    path,
                    file,
                    started_at: Instant::now(),
                    bytes_written: header_line.len(),
                    max_bytes,
                    events_written: 0,
                    truncated: false,
                    protect_password_input,
                };

                if include_initial_seed {
                    if let Some(ref vt) = self.vt {
                        if let Ok(seed_bytes) = seed::build_seed(vt, 0) {
                            if !seed_bytes.is_empty() {
                                let seed_text = String::from_utf8_lossy(&seed_bytes);
                                recorder.write_event(0.0, "o", &seed_text);
                            }
                        }
                    }
                }
                recorder.flush();

                let bytes_written = recorder.bytes_written;
                let events_written = recorder.events_written;
                let truncated = recorder.truncated;
                self.recorder = Some(recorder);

                let reply = Frame::res_json(
                    req_id,
                    &json!({
                        "ok": true,
                        "path": path_str,
                        "maxBytes": max_bytes,
                        "bytesWritten": bytes_written,
                        "eventsWritten": events_written,
                        "truncated": truncated,
                    }),
                );
                self.clients[client_idx].enqueue_control(&reply);
            }

            "stop_recording" => {
                let reply = if let Some(mut rec) = self.recorder.take() {
                    rec.flush();
                    Frame::res_json(
                        req_id,
                        &json!({
                            "ok": true,
                            "path": rec.path.to_string_lossy(),
                            "bytesWritten": rec.bytes_written,
                            "eventsWritten": rec.events_written,
                            "truncated": rec.truncated,
                        }),
                    )
                } else {
                    Frame::res_json(
                        req_id,
                        &json!({ "ok": false, "error": "no active recording" }),
                    )
                };
                self.clients[client_idx].enqueue_control(&reply);
            }

            "recording_status" => {
                let reply = if let Some(ref rec) = self.recorder {
                    Frame::res_json(
                        req_id,
                        &json!({
                            "ok": true,
                            "active": true,
                            "path": rec.path.to_string_lossy(),
                            "bytesWritten": rec.bytes_written,
                            "maxBytes": rec.max_bytes,
                            "eventsWritten": rec.events_written,
                            "truncated": rec.truncated,
                            "elapsedMs": rec.started_at.elapsed().as_millis() as u64,
                        }),
                    )
                } else {
                    Frame::res_json(req_id, &json!({ "ok": true, "active": false }))
                };
                self.clients[client_idx].enqueue_control(&reply);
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
                self.clients[client_idx].enqueue_control(&reply);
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
                self.clients[client_idx].enqueue_control(&reply);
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
                self.clients[client_idx].enqueue_control(&reply);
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
                let client_id = self.clients[client_idx].id;
                self.start_or_join_kill(sig, grace_ms, Some((client_id, req_id)), false);
            }

            "ack_destroy" | "ackDestroy" => {
                if self.pty.is_some() && !self.child_exited {
                    self.clients[client_idx].enqueue_control(&unconfirmed_exit(req_id));
                    return;
                }
                self.request_exit();
                let reply = Frame::res_json(req_id, &json!({ "ok": true }));
                self.clients[client_idx].enqueue_control(&reply);
            }

            other => {
                let reply = Frame::res_json(
                    req_id,
                    &json!({ "ok": false, "error": format!("unknown op '{}'", other) }),
                );
                self.clients[client_idx].enqueue_control(&reply);
            }
        }
    }
}

impl Drop for MuxHost {
    fn drop(&mut self) {
        // Safety net for any drop that bypasses `teardown_cgroup_scope`: issue cgroup.kill so
        // detached descendants cannot outlive the daemon. The bounded drain + leaf removal wait
        // is performed explicitly on the normal shutdown path.
        if let Some(ref mut scope) = self.cgroup_scope {
            let _ = scope.stop();
        }
    }
}

fn sanitize_cgroup_leaf_name(terminal_id: &str, pid: u32) -> String {
    let mut sanitized: String = terminal_id
        .bytes()
        .filter(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_')
        .map(|b| b as char)
        .collect();
    if sanitized.is_empty() {
        sanitized = pid.to_string();
    }
    let mut leaf = format!("riffet-mux-{}", sanitized);
    if leaf.len() > 120 {
        leaf.truncate(120);
    }
    leaf
}

struct ZeroizeMapGuard(Option<BTreeMap<String, String>>);

impl ZeroizeMapGuard {
    fn new(map: BTreeMap<String, String>) -> Self {
        Self(Some(map))
    }

    fn as_map(&self) -> &BTreeMap<String, String> {
        self.0.as_ref().expect("ZeroizeMapGuard map already taken")
    }
}

impl Drop for ZeroizeMapGuard {
    fn drop(&mut self) {
        if let Some(map) = self.0.take() {
            zeroize_string_map(map);
        }
    }
}

fn zeroize_secret_env_in_value(val: &mut Value) {
    if let Some(obj) = val.as_object_mut() {
        if let Some(Value::Object(secret_map)) = obj.remove("secretEnv") {
            for (k, v) in secret_map {
                let mut kb = k.into_bytes();
                zeroize_bytes(&mut kb);
                if let Value::String(s) = v {
                    let mut vb = s.into_bytes();
                    zeroize_bytes(&mut vb);
                }
            }
        }
    }
}

fn read_snapshot_file_bounded(path: &str) -> io::Result<Vec<u8>> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "snapshot path is not a regular file",
        ));
    }
    if meta.len() > MAX_SNAPSHOT_BYTES as u64 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "snapshot file exceeds maximum size ({} bytes)",
                MAX_SNAPSHOT_BYTES
            ),
        ));
    }
    let mut buf = Vec::with_capacity((meta.len() as usize).min(1024 * 1024));
    file.take((MAX_SNAPSHOT_BYTES + 1) as u64)
        .read_to_end(&mut buf)?;
    if buf.len() > MAX_SNAPSHOT_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!(
                "snapshot file exceeds maximum size ({} bytes)",
                MAX_SNAPSHOT_BYTES
            ),
        ));
    }
    Ok(buf)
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
        return if (1..=64).contains(&n) {
            Some(n as libc::c_int)
        } else {
            None
        };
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

fn acquire_socket_lock(sock_path: &Path) -> io::Result<(File, PathBuf, u64, u64)> {
    let mut lock_os = sock_path.as_os_str().to_os_string();
    lock_os.push(".lock");
    let lock_path = PathBuf::from(lock_os);
    loop {
        let file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .mode(0o600)
            .open(&lock_path)?;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc != 0 {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                format!(
                    "socket already owned by another riffet-mux: {}",
                    sock_path.display()
                ),
            ));
        }
        let fd_meta = file.metadata()?;
        let dev = fd_meta.dev();
        let ino = fd_meta.ino();
        // Verify lock_path still refers to the locked inode (prevents unlink-while-locked race)
        match fs::metadata(&lock_path) {
            Ok(path_meta) if path_meta.dev() == dev && path_meta.ino() == ino => {
                return Ok((file, lock_path, dev, ino));
            }
            _ => continue,
        }
    }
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
    // `state_dir` is deliberately retained in the serve argv (see cmd_serve): Riffet's
    // ps-based orphan discovery recovers it from /proc/<pid>/argv.
    if !config.state_dir.as_os_str().is_empty() {
        let _ = fs::create_dir_all(&config.state_dir);
    }

    let (lock_file, lock_path, lock_dev, lock_ino) = acquire_socket_lock(&config.socket_path)?;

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
            // Flush any queued ack_destroy / kill responses before exiting,
            // bounded by a hard exit_deadline so a blocked client cannot stall exit.
            let mut any_pending = false;
            for c in &mut host.clients {
                if c.has_pending_write() && c.flush_writes() && c.has_pending_write() {
                    any_pending = true;
                }
            }
            let deadline_expired = host
                .exit_deadline
                .map(|dl| Instant::now() >= dl)
                .unwrap_or(true);
            if !any_pending || deadline_expired {
                break;
            }
        }

        // Check dead retention TTL
        if host.child_exited {
            if let Some(exited_at) = host.exited_at {
                if exited_at.elapsed().as_millis() >= host.config.dead_retention_ms as u128 {
                    break;
                }
            }
        }

        // Check uncreated orphan TTL (do not kill offline snapshot-restored hosts)
        if host.pty.is_none()
            && host.vt.is_none()
            && host.config.uncreated_ttl_ms > 0
            && host.start_mono.elapsed().as_millis() >= host.config.uncreated_ttl_ms as u128
        {
            break;
        }

        pollfds.clear();
        // Index 0: signal self-pipe
        pollfds.push(libc::pollfd {
            fd: sig_rd,
            events: libc::POLLIN,
            revents: 0,
        });
        // Optional listener socket (stop accepting new connections once exiting)
        let listen_poll_idx = if !host.should_exit {
            let idx = pollfds.len();
            pollfds.push(libc::pollfd {
                fd: listen_fd,
                events: libc::POLLIN,
                revents: 0,
            });
            Some(idx)
        } else {
            None
        };

        // Optional PTY master fd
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

        // Adaptive zero-idle-wakeup poll timeout (-1 = sleep indefinitely when no timer is active)
        let now = Instant::now();
        let mut timeout_ms: libc::c_int = -1;
        if host.should_exit {
            let rem = host
                .exit_deadline
                .map(|dl| remaining_ms_ceil(now, dl))
                .unwrap_or(0);
            timeout_ms = min_poll_timeout(timeout_ms, rem.min(50));
        }
        if let Some(deadline) = host.pending_kill.as_ref().and_then(KillState::deadline) {
            timeout_ms = min_poll_timeout(timeout_ms, remaining_ms_ceil(now, deadline));
        }
        if host.child_exited {
            if let Some(exited_at) = host.exited_at {
                if let Some(dl) =
                    exited_at.checked_add(Duration::from_millis(host.config.dead_retention_ms))
                {
                    timeout_ms = min_poll_timeout(timeout_ms, remaining_ms_ceil(now, dl));
                }
            }
        }
        if host.pty.is_none() && host.vt.is_none() && host.config.uncreated_ttl_ms > 0 {
            if let Some(dl) = host
                .start_mono
                .checked_add(Duration::from_millis(host.config.uncreated_ttl_ms))
            {
                timeout_ms = min_poll_timeout(timeout_ms, remaining_ms_ceil(now, dl));
            }
        }
        if !host.child_exited && host.pty.is_some() {
            if let Some(probe_at) = host.next_probe_at {
                timeout_ms = min_poll_timeout(timeout_ms, remaining_ms_ceil(now, probe_at));
            }
        }
        let sync_active = host.vt.as_ref().map(|v| v.sync_active()).unwrap_or(false);
        for c in &host.clients {
            if c.closing || c.peer_eof {
                continue;
            }
            if c.subscribed && c.stream_mode == StreamMode::SyncPaced {
                if let Some(since) = c.paced_since {
                    if !c.paced_output.is_empty() {
                        let hold_ms = if sync_active {
                            c.pace_max_hold_ms
                        } else {
                            c.pace_ms.min(c.pace_max_hold_ms)
                        };
                        if let Some(dl) = since.checked_add(Duration::from_millis(hold_ms)) {
                            timeout_ms = min_poll_timeout(timeout_ms, remaining_ms_ceil(now, dl));
                        }
                    }
                }
            }
            if host.vt.is_some() {
                if let Some(ref watch) = c.surface_watch {
                    if watch.mode != SurfaceWatchMode::SyncOnly
                        && watch.has_unpushed(host.output_revision, host.surface_epoch)
                    {
                        if let Some(max_dl) = watch
                            .max_interval_anchor(now)
                            .checked_add(Duration::from_millis(watch.max_interval_ms))
                        {
                            timeout_ms =
                                min_poll_timeout(timeout_ms, remaining_ms_ceil(now, max_dl));
                        }

                        if watch.mode == SurfaceWatchMode::QuietOnly || !sync_active {
                            let quiet_anchor = match (host.last_output_mono, watch.dirty_since) {
                                (Some(a), Some(b)) => Some(a.max(b)),
                                (a, b) => a.or(b),
                            }
                            .unwrap_or(now);
                            if let Some(quiet_dl) =
                                quiet_anchor.checked_add(Duration::from_millis(watch.quiet_ms))
                            {
                                timeout_ms =
                                    min_poll_timeout(timeout_ms, remaining_ms_ceil(now, quiet_dl));
                            }
                        }
                    }
                }
            }
        }

        let ready = unsafe {
            libc::poll(pollfds.as_mut_ptr(), pollfds.len() as libc::nfds_t, timeout_ms)
        };
        host.poll_wakeups = host.poll_wakeups.saturating_add(1);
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
                host.start_or_join_kill(libc::SIGTERM, 500, None, true);
            }
        }

        // 2. Accept new Unix socket connections
        if let Some(l_idx) = listen_poll_idx {
            if (pollfds[l_idx].revents & libc::POLLIN) != 0 {
                loop {
                    let client_fd = unsafe {
                        libc::accept(listen_fd, std::ptr::null_mut(), std::ptr::null_mut())
                    };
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
                    let cid = host.next_client_id;
                    host.next_client_id = host.next_client_id.wrapping_add(1).max(1);
                    host.clients.push(ClientConn::new(cid, client_fd));
                }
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
            let cid = host.clients[i].id;
            if host.clients[i].peer_eof
                && !host.clients[i].has_pending_write()
                && !host.has_pending_kill_for(cid)
            {
                host.clients[i].closing = true;
            }
        }

        // 4. PTY master POLLOUT & POLLIN (fair bounded batched read per tick)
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

        // 5. Advance non-blocking kill state machine (SIGCHLD / PTY EOF / stage deadline)
        host.advance_pending_kill();

        // 5.5 Flush timed sync_paced streams and event-driven surface watchers
        host.flush_paced_outputs(false);
        host.flush_surface_watches();

        // 6. Flush any newly enqueued events/responses to clients right away & prune closed clients
        for i in 0..host.clients.len() {
            if !host.clients[i].closing
                && host.clients[i].has_pending_write()
                && !host.clients[i].flush_writes()
            {
                host.clients[i].closing = true;
            }
            let cid = host.clients[i].id;
            if host.clients[i].peer_eof
                && !host.clients[i].has_pending_write()
                && !host.has_pending_kill_for(cid)
            {
                host.clients[i].closing = true;
            }
        }
        host.clients.retain(|c| !c.closing);

        // 7. Adaptive event-driven foreground command / cwd probe with exponential backoff
        if !host.child_exited && host.pty.is_some() {
            let now = Instant::now();
            let silent_ms = now
                .saturating_duration_since(host.last_activity_at)
                .as_millis() as u64;
            if let Some(probe_at) = host.next_probe_at {
                if now >= probe_at {
                    host.probe_foreground_process();
                    if silent_ms >= PROBE_IDLE_STOP_MS && host.clients.is_empty() {
                        host.next_probe_at = None;
                    } else {
                        host.probe_interval_ms = next_probe_backoff_ms(host.probe_interval_ms);
                        host.next_probe_at =
                            Some(now + Duration::from_millis(host.probe_interval_ms));
                    }
                } else if silent_ms >= PROBE_IDLE_STOP_MS && host.clients.is_empty() {
                    host.next_probe_at = None;
                }
            }
        }
    }

    // Flush any active recording before exiting
    if let Some(ref mut rec) = host.recorder {
        rec.flush();
    }

    // Stop and drain the cgroup leaf once teardown is final (ack_destroy / retention TTL /
    // signal / request_exit all funnel through here) so detached descendants are killed and
    // the leaf directory can be removed instead of leaking with EBUSY.
    host.teardown_cgroup_scope();

    // Cleanup signal pipe, listener, socket, and lock file (verify inode while holding flock)
    SIGNAL_PIPE_WR.store(-1, Ordering::SeqCst);
    unsafe {
        libc::close(sig_rd);
        libc::close(sig_wr);
    }
    drop(listener);
    if sock_path_cleanup.exists() {
        let _ = fs::remove_file(&sock_path_cleanup);
    }
    if let Ok(path_meta) = fs::metadata(&lock_path) {
        if path_meta.dev() == lock_dev && path_meta.ino() == lock_ino {
            let _ = fs::remove_file(&lock_path);
        }
    }
    drop(lock_file);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    #[test]
    fn sanitize_cgroup_leaf_name_enforces_charset_fallback_and_max_len() {
        assert_eq!(
            sanitize_cgroup_leaf_name("term-1_alpha", 42),
            "riffet-mux-term-1_alpha"
        );
        assert_eq!(
            sanitize_cgroup_leaf_name("../bad/name.with spaces!", 42),
            "riffet-mux-badnamewithspaces"
        );
        assert_eq!(sanitize_cgroup_leaf_name("///...", 4242), "riffet-mux-4242");
        let long = "a".repeat(200);
        let leaf = sanitize_cgroup_leaf_name(&long, 99);
        assert_eq!(leaf.len(), 120);
        assert!(proc_info::cgroup::is_valid_leaf_name(&leaf));
    }

    #[test]
    fn reap_timeout_leaves_the_child_tracked_until_the_real_exit() {
        let mut host = MuxHost::new(ServeConfig {
            socket_path: PathBuf::new(),
            state_dir: PathBuf::new(),
            terminal_id: "late-exit".into(),
            dead_retention_ms: 30_000,
            uncreated_ttl_ms: 30_000,
            detach_stdio: false,
            cgroup_root: None,
        });
        // Hold a real child at a pipe read while expiring its RPC deadline.
        let mut child = Command::new("/bin/sh")
            .args(["-c", "read line; exit 7"])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        host.pty = Some(PtyChild {
            master_fd: -1,
            pid: child.id() as i32,
            pgid: child.id() as i32,
            closed: true,
        });
        host.pending_kill = Some(KillState {
            stage: KillStage::MasterClosedReap { deadline: Instant::now() },
            reply_targets: vec![(1, 1)],
            exit_after: true,
        });
        host.advance_pending_kill();
        assert!(!host.child_exited && !host.should_exit);
        let pending = host.pending_kill.as_ref().unwrap();
        assert!(pending.reply_targets.is_empty() && pending.deadline().is_none());

        drop(child.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(3);
        while !host.child_exited {
            assert!(Instant::now() < deadline);
            host.handle_child_exit();
            std::thread::yield_now();
        }
        assert_eq!(host.exit_code, Some(7));
        assert_eq!(host.exit_signal, None);
        assert!(host.should_exit);
    }
}
