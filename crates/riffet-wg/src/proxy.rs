//! Single-threaded non-blocking local HTTP/CONNECT proxy backed by
//! [`crate::stack::UserspaceStack`] (`smoltcp`) and [`crate::wg::WgEngine`]
//! (`boringtun`).

use std::collections::{HashMap, VecDeque};
use std::io;
use std::net::{IpAddr, SocketAddr, TcpListener};
use std::os::unix::io::{IntoRawFd, RawFd};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use smoltcp::iface::SocketHandle;
use smoltcp::socket::dns;
use smoltcp::socket::tcp;

use crate::config::{ParsedConfig, Protocol};
use crate::error::{Result, WgError};
use crate::frame::{encode_frame, FrameDecoder};
use crate::http_proxy::{try_parse_request, ProxyRequest};
use crate::net::{
    close_fd, connect_start, create_socket, errno_tag, is_retryable, resolve_addr,
    set_nonblocking, wait_connect, write_all_fd,
};
use crate::stack::UserspaceStack;
use crate::wg::{self, HandshakeState, WgEngine};

const MAX_POLL_TIMEOUT_MS: i32 = 200;

/// How often the tunnel reports what it carried, so that a tunnel that passes nothing can be
/// told from one that is never asked for anything.
const STATS_INTERVAL: Duration = Duration::from_secs(5);

/// What one running tunnel did, counted at each stage a request passes through.
///
/// The stages are counted separately because the numbers together say where a request stopped:
/// asked for by the app but not taken up, taken up but not sent into the tunnel, sent but never
/// answered, answered but not handed back.
#[derive(Default)]
pub struct Stats {
    /// Connections the app opened to the local proxy.
    pub accepted: u64,
    /// Requests the app sent that could not be read or understood.
    pub rejected: u64,
    /// Connections to a destination the tunnel could not start.
    pub connect_failed: u64,
    /// Connections that ended without the destination ever answering.
    pub connect_timed_out: u64,
    /// Bytes the app sent, taken into the tunnel on their way to the destination.
    pub app_bytes: u64,
    /// Encrypted tunnel packets sent to the node: data, handshakes and keep-alives alike.
    pub wg_sent: u64,
    /// Tunnel packets received from the node.
    pub wg_received: u64,
    /// Of those, packets that carried data for the app. The others are handshake replies,
    /// keep-alives and acknowledgements: needed by the tunnel, never shown to the app.
    pub with_data: u64,
    /// Bytes the destination sent back, taken out of the tunnel for the app.
    pub to_app_bytes: u64,
}

impl Stats {
    /// The numbers as one line, in the order a request passes through the stages.
    fn line(&self, open: usize) -> String {
        format!(
            "open={} | connections: accepted={} refused={} connect_failed={} unanswered={} | bytes: app->tunnel={} tunnel->app={} | tunnel packets: sent={} received={} with_data={}",
            open,
            self.accepted,
            self.rejected,
            self.connect_failed,
            self.connect_timed_out,
            self.app_bytes,
            self.to_app_bytes,
            self.wg_sent,
            self.wg_received,
            self.with_data,
        )
    }
}
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const CLIENT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DNS_TIMEOUT: Duration = Duration::from_secs(8);
const WG_TIMER_INTERVAL: Duration = Duration::from_millis(250);
const HANDSHAKE_CHECK_INTERVAL: Duration = Duration::from_millis(500);
const BUF_SIZE: usize = 65535;
/// Pending bytes per direction between the app socket and the TCP stack. Large enough to drain
/// one full kernel receive buffer without stalling the stack's window.
const CLIENT_BUF_LIMIT: usize = 256 * 1024;
const MAX_CLIENTS: usize = 128;

/// Time without a completed handshake after which the tunnel is reported down. WireGuard retries
/// the handshake every 5s, so two missed retries mean the peer is unreachable.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);

const HTTP_200_ESTABLISHED: &[u8] = b"HTTP/1.1 200 Connection Established\r\n\r\n";
const HTTP_502_BAD_GATEWAY: &[u8] =
    b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
const HTTP_400_BAD_REQUEST: &[u8] =
    b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

pub struct Session {
    port: u16,
    stop: Arc<AtomicBool>,
    manual_stop: Arc<AtomicBool>,
    wake_write: RawFd,
}

impl Session {
    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn stop(&self) {
        self.manual_stop.store(true, Ordering::Release);
        self.stop.store(true, Ordering::Release);
        let one = 1u8;
        let _ = unsafe {
            libc::write(
                self.wake_write,
                &one as *const u8 as *const libc::c_void,
                1,
            )
        };
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        close_fd(self.wake_write);
    }
}

pub struct HandleTable {
    next: AtomicI64,
    sessions: Mutex<HashMap<i64, Arc<Session>>>,
}

impl Default for HandleTable {
    fn default() -> Self {
        Self {
            next: AtomicI64::new(0),
            sessions: Mutex::new(HashMap::new()),
        }
    }
}

impl HandleTable {
    pub fn alloc_id(&self) -> i64 {
        self.next.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub fn insert(&self, id: i64, session: Arc<Session>) {
        let mut map = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        map.insert(id, session);
    }

    pub fn port(&self, id: i64) -> Option<u16> {
        let map = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        map.get(&id).map(|s| s.port())
    }

    pub fn stop(&self, id: i64) -> Result<()> {
        let removed = {
            let mut map = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            map.remove(&id)
        };
        match removed {
            Some(session) => {
                session.stop();
                Ok(())
            }
            None => Err(WgError::NoSuchHandle(id)),
        }
    }
}

static HANDLES: OnceLock<HandleTable> = OnceLock::new();

pub fn handles() -> &'static HandleTable {
    HANDLES.get_or_init(HandleTable::default)
}

enum Transport {
    Connecting { fd: RawFd, addr: SocketAddr },
    Udp(RawFd),
    Tcp { fd: RawFd, decoder: FrameDecoder },
}

impl Transport {
    fn fd(&self) -> RawFd {
        match self {
            Transport::Connecting { fd, .. } => *fd,
            Transport::Udp(fd) => *fd,
            Transport::Tcp { fd, .. } => *fd,
        }
    }
}

enum ClientState {
    ReadingRequest {
        buf: Vec<u8>,
    },
    ResolvingDns {
        query: dns::QueryHandle,
        port: u16,
        is_connect: bool,
        pending_to_remote: VecDeque<u8>,
        deadline: Instant,
    },
    Connecting {
        tcp: SocketHandle,
        is_connect: bool,
        pending_to_remote: VecDeque<u8>,
        deadline: Instant,
    },
    Tunneling {
        tcp: SocketHandle,
        pending_to_remote: VecDeque<u8>,
        pending_to_client: VecDeque<u8>,
        client_eof: bool,
        client_shut_wr: bool,
    },
    DrainingError {
        pending_to_client: VecDeque<u8>,
    },
}

struct ProxyClient {
    fd: RawFd,
    state: ClientState,
}

enum Exit {
    Stopped,
    Down(String),
}

/// Reports a tunnel whose transport socket is still open but whose peer is no longer reachable.
///
/// A UDP socket that outlives its network never returns an error: the OS silently drops the
/// packets, so socket-level failure detection cannot see a dead tunnel. The handshake clock can.
/// Engines that cannot observe handshakes report `None` and are never flagged here.
#[derive(Debug)]
struct HandshakeMonitor {
    /// Time without a handshake after which the tunnel is reported down. WireGuard retries the
    /// handshake every 5s, so this allows two missed retries.
    timeout: Duration,
    /// When the current wait for a handshake began.
    waiting: Option<Instant>,
    /// A handshake has completed at least once, so a later gap means the session was lost.
    established_once: bool,
    reported: bool,
}

/// Outcome of one handshake check.
#[derive(Debug, PartialEq, Eq)]
enum HandshakeEvent {
    /// Nothing changed.
    None,
    /// The first handshake completed: the tunnel can now carry traffic.
    Established,
    /// The peer is unreachable; the tunnel must be rebuilt.
    Down(&'static str),
}

impl HandshakeMonitor {
    fn new(timeout: Duration) -> Self {
        Self {
            timeout,
            waiting: None,
            established_once: false,
            reported: false,
        }
    }

    /// Feed the current handshake state. Reports the first handshake once and a dead peer at
    /// most once.
    fn observe(&mut self, now: Instant, state: Option<HandshakeState>) -> HandshakeEvent {
        if self.reported {
            return HandshakeEvent::None;
        }
        let Some(state) = state else {
            return HandshakeEvent::None;
        };
        match state {
            HandshakeState::Never => {
                let since = *self.waiting.get_or_insert(now);
                if now.duration_since(since) < self.timeout {
                    return HandshakeEvent::None;
                }
                self.reported = true;
                HandshakeEvent::Down(if self.established_once {
                    "handshake_expired"
                } else {
                    "handshake_timeout"
                })
            }
            // The engine clears its sessions when it gives up on the peer, so a live tunnel going
            // stale shows up as `Never` on a later check. Keep the wait window open until then.
            HandshakeState::Established { .. } => {
                self.waiting = None;
                if self.established_once {
                    HandshakeEvent::None
                } else {
                    self.established_once = true;
                    HandshakeEvent::Established
                }
            }
        }
    }

    /// The engine itself has given up on the peer.
    fn expired(&mut self) -> HandshakeEvent {
        if self.reported {
            HandshakeEvent::None
        } else {
            self.reported = true;
            HandshakeEvent::Down("handshake_expired")
        }
    }
}

#[cfg(test)]
mod handshake_monitor_tests {
    use super::{Duration, HandshakeEvent, HandshakeMonitor, HandshakeState, Instant};

    const T: Duration = Duration::from_secs(10);
    const NEVER: Option<HandshakeState> = Some(HandshakeState::Never);
    const UP: Option<HandshakeState> = Some(HandshakeState::Established { secs: 0 });

    #[test]
    fn a_peer_that_never_answers_times_out_after_the_grace_period() {
        let t0 = Instant::now();
        let mut m = HandshakeMonitor::new(T);
        assert_eq!(m.observe(t0, NEVER), HandshakeEvent::None);
        assert_eq!(m.observe(t0 + Duration::from_secs(9), NEVER), HandshakeEvent::None);
        assert_eq!(m.observe(t0 + T, NEVER), HandshakeEvent::Down("handshake_timeout"));
        // Reported once per session.
        assert_eq!(m.observe(t0 + T + T, NEVER), HandshakeEvent::None);
    }

    #[test]
    fn the_first_handshake_is_reported_exactly_once() {
        let t0 = Instant::now();
        let mut m = HandshakeMonitor::new(T);
        assert_eq!(m.observe(t0, UP), HandshakeEvent::Established);
        assert_eq!(m.observe(t0 + Duration::from_secs(1), UP), HandshakeEvent::None);
        assert_eq!(
            m.observe(t0 + Duration::from_secs(3600), Some(HandshakeState::Established { secs: 3599 })),
            HandshakeEvent::None
        );
    }

    #[test]
    fn a_session_that_drops_and_stays_down_is_reported_as_expired() {
        let t0 = Instant::now();
        let mut m = HandshakeMonitor::new(T);
        assert_eq!(m.observe(t0, UP), HandshakeEvent::Established);
        let dropped_at = t0 + Duration::from_secs(60);
        assert_eq!(m.observe(dropped_at, NEVER), HandshakeEvent::None);
        assert_eq!(m.observe(dropped_at + Duration::from_secs(9), NEVER), HandshakeEvent::None);
        assert_eq!(m.observe(dropped_at + T, NEVER), HandshakeEvent::Down("handshake_expired"));
    }

    #[test]
    fn an_engine_expiry_is_surfaced_once() {
        let mut m = HandshakeMonitor::new(T);
        assert_eq!(m.expired(), HandshakeEvent::Down("handshake_expired"));
        assert_eq!(m.expired(), HandshakeEvent::None);
        let t0 = Instant::now();
        assert_eq!(m.observe(t0, NEVER), HandshakeEvent::None);
    }

    #[test]
    fn an_engine_without_handshake_visibility_never_reports() {
        let t0 = Instant::now();
        let mut m = HandshakeMonitor::new(T);
        assert_eq!(m.observe(t0, None), HandshakeEvent::None);
        assert_eq!(m.observe(t0 + Duration::from_secs(3600), None), HandshakeEvent::None);
    }
}

struct ProxyRunner {
    /// Session id quoted in callbacks so the host can tell which tunnel an event belongs to.
    handle: i64,
    cfg: ParsedConfig,
    engine: Box<dyn WgEngine>,
    stack: UserspaceStack,
    listener_fd: RawFd,
    wake_read: RawFd,
    stop: Arc<AtomicBool>,
    transport: Transport,
    clients: HashMap<RawFd, ProxyClient>,
    frame_scratch: Vec<u8>,
    /// What this tunnel has carried so far, reported every `STATS_INTERVAL`.
    stats: Stats,
}

impl Drop for ProxyRunner {
    fn drop(&mut self) {
        close_fd(self.listener_fd);
        close_fd(self.wake_read);
        close_fd(self.transport.fd());
        for &fd in self.clients.keys() {
            close_fd(fd);
        }
        self.clients.clear();
    }
}

pub fn spawn(handle: i64, cfg: ParsedConfig) -> Result<Arc<Session>> {
    crate::jni::install_sigpipe_ignore();

    let stack = UserspaceStack::new(&cfg)?;

    let listener = TcpListener::bind("127.0.0.1:0")?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let listener_fd = listener.into_raw_fd();
    set_cloexec(listener_fd);

    let pipefd = match crate::net::create_wake_pipe() {
        Ok(fds) => fds,
        Err(e) => {
            close_fd(listener_fd);
            return Err(e);
        }
    };
    let wake_read = pipefd[0];
    let wake_write = pipefd[1];

    let addr = match resolve_addr(&cfg.endpoint_host, cfg.endpoint_port) {
        Ok(addr) => addr,
        Err(e) => {
            close_fd(listener_fd);
            close_fd(wake_read);
            close_fd(wake_write);
            return Err(e);
        }
    };
    let wg_fd = match create_socket(addr, cfg.protocol) {
        Ok(fd) => fd,
        Err(e) => {
            close_fd(listener_fd);
            close_fd(wake_read);
            close_fd(wake_write);
            return Err(e);
        }
    };
    if let Err(e) = set_nonblocking(wg_fd) {
        close_fd(wg_fd);
        close_fd(listener_fd);
        close_fd(wake_read);
        close_fd(wake_write);
        return Err(e);
    }

    let stop = Arc::new(AtomicBool::new(false));
    let manual_stop = Arc::new(AtomicBool::new(false));
    let session = Arc::new(Session {
        port,
        stop: stop.clone(),
        manual_stop: manual_stop.clone(),
        wake_write,
    });

    let engine = wg::build_engine(&cfg);
    let runner = ProxyRunner {
        handle,
        cfg,
        engine,
        stack,
        listener_fd,
        wake_read,
        stop,
        transport: Transport::Connecting { fd: wg_fd, addr },
        clients: HashMap::new(),
        frame_scratch: Vec::with_capacity(4 + BUF_SIZE),
        stats: Stats::default(),
    };

    crate::log::info(&format!(
        "started handle={handle} listen=127.0.0.1:{port} endpoint={addr} proto={}",
        runner.cfg.protocol.as_str()
    ));

    thread::Builder::new()
        .name(format!("riffet-wg-{handle}"))
        .spawn(move || {
            let outcome = catch_unwind(AssertUnwindSafe(|| runner.run()));
            let reason = match outcome {
                Ok(Exit::Down(reason)) => Some(reason),
                Ok(Exit::Stopped) => None,
                Err(_) => Some("proxy_panic".to_string()),
            };
            if let Some(reason) = reason {
                if !manual_stop.load(Ordering::Acquire) {
                    crate::jni::notify_native_down(handle, &reason);
                    crate::capi::notify_c_down(handle, &reason);
                }
            }
        })
        .map_err(|e| WgError::Config(format!("failed to spawn proxy thread: {e}")))?;

    Ok(session)
}

impl ProxyRunner {
    fn run(mut self) -> Exit {
        if let Err(reason) = self.connect_transport() {
            return if self.stop.load(Ordering::Acquire) {
                Exit::Stopped
            } else {
                crate::log::error(&format!("transport connect failed: {reason}"));
                Exit::Down(reason)
            };
        }

        let init_packets = self.engine.initiate();
        for pkt in &init_packets {
            if let Err(reason) = self.send_wg_packet(pkt) {
                return Exit::Down(reason);
            }
        }

        let mut wg_buf = vec![0u8; BUF_SIZE];
        let mut last_wg_timer = Instant::now();
        let mut last_handshake_check = Instant::now();
        let mut handshake = HandshakeMonitor::new(HANDSHAKE_TIMEOUT);
        let mut last_stats = Instant::now();
        let mut pfds: Vec<libc::pollfd> = Vec::with_capacity(16);
        let mut client_fds: Vec<RawFd> = Vec::with_capacity(16);

        loop {
            if self.stop.load(Ordering::Acquire) {
                return Exit::Stopped;
            }

            let now = Instant::now();
            if now.duration_since(last_handshake_check) >= HANDSHAKE_CHECK_INTERVAL {
                last_handshake_check = now;
                let event = if self.engine.is_expired() {
                    handshake.expired()
                } else {
                    handshake.observe(now, self.engine.handshake_state())
                };
                match event {
                    HandshakeEvent::None => {}
                    HandshakeEvent::Established => {
                        crate::log::info(&format!("handshake completed handle={}", self.handle));
                        crate::jni::notify_native_up(self.handle);
                        crate::capi::notify_c_up(self.handle);
                    }
                    HandshakeEvent::Down(reason) => {
                        crate::log::warn(&format!("tunnel unreachable: {reason}"));
                        return Exit::Down(reason.to_string());
                    }
                }
            }

            let next_delay = self.stack.poll();
            if let Err(reason) = self.flush_stack_tx() {
                return Exit::Down(reason);
            }

            // What the tunnel has carried so far. Two reports close together tell whether the
            // numbers are moving; a tunnel that passes nothing shows where the count stops.
            if last_stats.elapsed() >= STATS_INTERVAL {
                last_stats = Instant::now();
                crate::log::info(&format!(
                    "tunnel stats handle={} {}",
                    self.handle,
                    self.stats.line(self.clients.len())
                ));
            }

            let made_progress = self.step_clients();
            if made_progress {
                let _ = self.stack.poll();
                if let Err(reason) = self.flush_stack_tx() {
                    return Exit::Down(reason);
                }
            }

            if last_wg_timer.elapsed() >= WG_TIMER_INTERVAL {
                last_wg_timer = Instant::now();
                let mut timer_pkts: Vec<Vec<u8>> = Vec::new();
                self.engine.update_timers_visit(&mut |pkt| {
                    timer_pkts.push(pkt.to_vec());
                });
                for pkt in &timer_pkts {
                    if let Err(reason) = self.send_wg_packet(pkt) {
                        return Exit::Down(reason);
                    }
                    self.stats.wg_sent += 1;
                }
            }

            pfds.clear();
            client_fds.clear();
            pfds.push(libc::pollfd {
                fd: self.wake_read,
                events: libc::POLLIN,
                revents: 0,
            });
            pfds.push(libc::pollfd {
                fd: self.transport.fd(),
                events: libc::POLLIN,
                revents: 0,
            });
            pfds.push(libc::pollfd {
                fd: self.listener_fd,
                events: if self.clients.len() < MAX_CLIENTS {
                    libc::POLLIN
                } else {
                    0
                },
                revents: 0,
            });

            for (&fd, client) in &self.clients {
                let events = client_poll_events(&client.state);
                if events != 0 {
                    pfds.push(libc::pollfd {
                        fd,
                        events,
                        revents: 0,
                    });
                    client_fds.push(fd);
                }
            }

            let timeout_ms = if made_progress || !self.stack.device.rx_queue.is_empty() {
                0
            } else {
                next_delay
                    .map(|d| d.as_millis().clamp(1, MAX_POLL_TIMEOUT_MS as u128) as i32)
                    .unwrap_or(MAX_POLL_TIMEOUT_MS)
            };

            let rc = unsafe { libc::poll(pfds.as_mut_ptr(), pfds.len() as _, timeout_ms) };
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Exit::Down(format!("poll_{}", errno_tag(&err)));
            }

            if pfds[0].revents != 0 || self.stop.load(Ordering::Acquire) {
                return Exit::Stopped;
            }

            if pfds[1].revents & (libc::POLLIN | libc::POLLERR | libc::POLLHUP) != 0 {
                if let Err(reason) = self.drain_transport(&mut wg_buf) {
                    return Exit::Down(reason);
                }
            }

            if pfds[2].revents & libc::POLLIN != 0 {
                self.accept_clients();
            }

            for (idx, &fd) in client_fds.iter().enumerate() {
                let revents = pfds[3 + idx].revents;
                if revents != 0 {
                    self.handle_client_io(fd, revents);
                }
            }
        }
    }

    fn connect_transport(&mut self) -> std::result::Result<(), String> {
        let (fd, addr) = match self.transport {
            Transport::Connecting { fd, addr } => (fd, addr),
            _ => return Ok(()),
        };
        connect_start(fd, addr).map_err(|e| format!("connect_start:{e}"))?;
        if self.cfg.protocol == Protocol::Tcp {
            wait_connect(fd, self.wake_read, &self.stop, CONNECT_TIMEOUT)
                .map_err(|e| format!("tcp_connect:{e}"))?;
            set_tcp_nodelay(fd);
            self.transport = Transport::Tcp {
                fd,
                decoder: FrameDecoder::new(),
            };
        } else {
            self.transport = Transport::Udp(fd);
        }
        Ok(())
    }

    fn flush_stack_tx(&mut self) -> std::result::Result<(), String> {
        while let Some(ip_pkt) = self.stack.device.tx_queue.pop_front() {
            let mut wg_pkts: Vec<Vec<u8>> = Vec::new();
            self.engine.encapsulate_visit(&ip_pkt, &mut |pkt| {
                wg_pkts.push(pkt.to_vec());
            });
            for pkt in &wg_pkts {
                self.send_wg_packet(pkt)?;
                self.stats.wg_sent += 1;
            }
        }
        Ok(())
    }

    fn send_wg_packet(&mut self, payload: &[u8]) -> std::result::Result<(), String> {
        match self.transport {
            Transport::Udp(fd) => {
                let n = unsafe {
                    libc::send(
                        fd,
                        payload.as_ptr() as *const libc::c_void,
                        payload.len(),
                        0,
                    )
                };
                if n < 0 {
                    let err = io::Error::last_os_error();
                    if !is_retryable(&err) {
                        return Err(format!("udp_send_{}", errno_tag(&err)));
                    }
                }
                Ok(())
            }
            Transport::Tcp { fd, .. } => {
                self.frame_scratch.clear();
                encode_frame(payload, &mut self.frame_scratch);
                write_all_fd(fd, &self.frame_scratch, self.wake_read, &self.stop)
                    .map_err(|e| format!("tcp_send:{e}"))
            }
            Transport::Connecting { .. } => Ok(()),
        }
    }

    fn drain_transport(&mut self, buf: &mut [u8]) -> std::result::Result<(), String> {
        let mut net_replies: Vec<Vec<u8>> = Vec::new();
        match &mut self.transport {
            Transport::Udp(fd) => {
                let fd = *fd;
                for _ in 0..64 {
                    let n = unsafe {
                        libc::recv(fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len(), 0)
                    };
                    if n < 0 {
                        let err = io::Error::last_os_error();
                        if is_retryable(&err) {
                            break;
                        }
                        return Err(format!("udp_recv_{}", errno_tag(&err)));
                    }
                    if n == 0 {
                        break;
                    }
                    let slice = &buf[..n as usize];
                    self.stats.wg_received += 1;
                    let stats = &mut self.stats;
                    let stack = &mut self.stack;
                    self.engine.decapsulate_visit(
                        slice,
                        &mut |ip| {
                            // A packet the node sent on, meant for the app.
                            stats.with_data += 1;
                            stack.push_inbound(ip);
                        },
                        &mut |net| net_replies.push(net.to_vec()),
                    );
                }
            }
            Transport::Tcp { fd, decoder } => {
                let fd = *fd;
                for _ in 0..64 {
                    let n = unsafe {
                        libc::recv(fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len(), 0)
                    };
                    if n < 0 {
                        let err = io::Error::last_os_error();
                        if is_retryable(&err) {
                            break;
                        }
                        return Err(format!("tcp_recv_{}", errno_tag(&err)));
                    }
                    if n == 0 {
                        return Err("tcp_peer_eof".to_string());
                    }
                    let frames = decoder
                        .push(&buf[..n as usize])
                        .map_err(|e| format!("tcp_frame:{e}"))?;
                    for frame in frames {
                        let stack = &mut self.stack;
                        self.engine.decapsulate_visit(
                            &frame,
                            &mut |ip| stack.push_inbound(ip),
                            &mut |net| net_replies.push(net.to_vec()),
                        );
                    }
                }
            }
            Transport::Connecting { .. } => {}
        }

        for reply in &net_replies {
            self.send_wg_packet(reply)?;
            self.stats.wg_sent += 1;
        }
        Ok(())
    }

    fn accept_clients(&mut self) {
        while self.clients.len() < MAX_CLIENTS {
            let fd = unsafe {
                libc::accept(self.listener_fd, std::ptr::null_mut(), std::ptr::null_mut())
            };
            if fd < 0 {
                let err = io::Error::last_os_error();
                if is_retryable(&err) {
                    break;
                }
                crate::log::warn(&format!("accept error: {err}"));
                break;
            }
            set_cloexec(fd);
            if set_nonblocking(fd).is_err() {
                close_fd(fd);
                continue;
            }
            set_tcp_nodelay(fd);
            self.stats.accepted += 1;
            self.clients.insert(
                fd,
                ProxyClient {
                    fd,
                    state: ClientState::ReadingRequest {
                        buf: Vec::with_capacity(512),
                    },
                },
            );
        }
    }

    fn handle_client_io(&mut self, fd: RawFd, revents: libc::c_short) {
        let mut remove = false;
        let mut start_connect_req: Option<(String, u16, bool, Vec<u8>)> = None;

        if let Some(client) = self.clients.get_mut(&fd) {
            if revents & libc::POLLIN != 0 {
                match &mut client.state {
                    ClientState::ReadingRequest { buf } => {
                        let mut tmp = [0u8; 4096];
                        let n = unsafe {
                            libc::read(fd, tmp.as_mut_ptr() as *mut libc::c_void, tmp.len())
                        };
                        if n == 0 {
                            remove = true;
                        } else if n < 0 {
                            let err = io::Error::last_os_error();
                            if !is_retryable(&err) {
                                remove = true;
                            }
                        } else {
                            buf.extend_from_slice(&tmp[..n as usize]);
                            match try_parse_request(buf) {
                                Ok(Some(ProxyRequest::Connect {
                                    host,
                                    port,
                                    leftover,
                                })) => {
                                    start_connect_req = Some((host, port, true, leftover));
                                }
                                Ok(Some(ProxyRequest::HttpForward {
                                    host,
                                    port,
                                    rewritten,
                                })) => {
                                    start_connect_req = Some((host, port, false, rewritten));
                                }
                                Ok(None) => {}
                                Err(_) => {
                                    self.stats.rejected += 1;
                                    client.state = ClientState::DrainingError {
                                        pending_to_client: VecDeque::from(
                                            HTTP_400_BAD_REQUEST.to_vec(),
                                        ),
                                    };
                                }
                            }
                        }
                    }
                    ClientState::Tunneling {
                        pending_to_remote,
                        client_eof,
                        ..
                    } => {
                        let mut tmp = [0u8; 16384];
                        while pending_to_remote.len() < CLIENT_BUF_LIMIT {
                            let space = (CLIENT_BUF_LIMIT - pending_to_remote.len()).min(tmp.len());
                            let n = unsafe {
                                libc::read(fd, tmp.as_mut_ptr() as *mut libc::c_void, space)
                            };
                            if n == 0 {
                                *client_eof = true;
                                break;
                            } else if n < 0 {
                                let err = io::Error::last_os_error();
                                if is_retryable(&err) {
                                    break;
                                }
                                remove = true;
                                break;
                            } else {
                                pending_to_remote.extend(&tmp[..n as usize]);
                            }
                        }
                    }
                    _ => {}
                }
            }

            if !remove && (revents & libc::POLLOUT != 0) {
                match &mut client.state {
                    ClientState::Tunneling {
                        pending_to_client, ..
                    } => {
                        if flush_to_client_fd(fd, pending_to_client).is_err() {
                            remove = true;
                        }
                    }
                    ClientState::DrainingError { pending_to_client } => {
                        if flush_to_client_fd(fd, pending_to_client).is_err()
                            || pending_to_client.is_empty()
                        {
                            remove = true;
                        }
                    }
                    _ => {}
                }
            }

            if revents & (libc::POLLERR | libc::POLLNVAL) != 0 {
                remove = true;
            }
        }

        if let Some((host, port, is_connect, initial)) = start_connect_req {
            self.begin_client_upstream(fd, host, port, is_connect, initial);
        }

        if remove {
            self.close_client(fd);
        }
    }

    fn begin_client_upstream(
        &mut self,
        fd: RawFd,
        host: String,
        port: u16,
        is_connect: bool,
        initial: Vec<u8>,
    ) {
        let pending = VecDeque::from(initial);
        if let Ok(ip) = host.parse::<IpAddr>() {
            match self.stack.connect_tcp(ip, port) {
                Ok(tcp) => {
                    if let Some(client) = self.clients.get_mut(&fd) {
                        client.state = ClientState::Connecting {
                            tcp,
                            is_connect,
                            pending_to_remote: pending,
                            deadline: Instant::now() + CLIENT_CONNECT_TIMEOUT,
                        };
                    }
                }
                Err(e) => {
                    crate::log::warn(&format!("connect {ip}:{port} failed: {e}"));
                    self.stats.connect_failed += 1;
                    self.fail_client_502(fd);
                }
            }
            return;
        }

        match self.stack.start_dns(&host) {
            Ok(query) => {
                if let Some(client) = self.clients.get_mut(&fd) {
                    client.state = ClientState::ResolvingDns {
                        query,
                        port,
                        is_connect,
                        pending_to_remote: pending,
                        deadline: Instant::now() + DNS_TIMEOUT,
                    };
                }
            }
            Err(e) => {
                crate::log::warn(&format!("DNS start for {host} failed: {e}"));
                self.stats.connect_failed += 1;
                self.fail_client_502(fd);
            }
        }
    }

    fn fail_client_502(&mut self, fd: RawFd) {
        if let Some(client) = self.clients.get_mut(&fd) {
            client.state = ClientState::DrainingError {
                pending_to_client: VecDeque::from(HTTP_502_BAD_GATEWAY.to_vec()),
            };
        }
    }

    fn step_clients(&mut self) -> bool {
        let now = Instant::now();
        let fds: Vec<RawFd> = self.clients.keys().copied().collect();
        let mut any_progress = false;
        let mut to_close: Vec<RawFd> = Vec::new();

        for fd in fds {
            let Some(client) = self.clients.get_mut(&fd) else {
                continue;
            };
            match &mut client.state {
                ClientState::ResolvingDns {
                    query,
                    port,
                    is_connect,
                    pending_to_remote,
                    deadline,
                } => {
                    if now >= *deadline {
                        self.stack.cancel_dns(*query);
                        client.state = ClientState::DrainingError {
                            pending_to_client: VecDeque::from(HTTP_502_BAD_GATEWAY.to_vec()),
                        };
                        any_progress = true;
                        continue;
                    }
                    if let Some(res) = self.stack.poll_dns(*query) {
                        any_progress = true;
                        match res {
                            Ok(addrs) if !addrs.is_empty() => {
                                let target_ip = addrs[0];
                                let target_port = *port;
                                let connect_mode = *is_connect;
                                let pending = std::mem::take(pending_to_remote);
                                match self.stack.connect_tcp(target_ip, target_port) {
                                    Ok(tcp) => {
                                        client.state = ClientState::Connecting {
                                            tcp,
                                            is_connect: connect_mode,
                                            pending_to_remote: pending,
                                            deadline: now + CLIENT_CONNECT_TIMEOUT,
                                        };
                                    }
                                    Err(_) => {
                                        client.state = ClientState::DrainingError {
                                            pending_to_client: VecDeque::from(
                                                HTTP_502_BAD_GATEWAY.to_vec(),
                                            ),
                                        };
                                    }
                                }
                            }
                            _ => {
                                client.state = ClientState::DrainingError {
                                    pending_to_client: VecDeque::from(
                                        HTTP_502_BAD_GATEWAY.to_vec(),
                                    ),
                                };
                            }
                        }
                    }
                }
                ClientState::Connecting {
                    tcp,
                    is_connect,
                    pending_to_remote,
                    deadline,
                } => {
                    let handle = *tcp;
                    let sock = self.stack.tcp_mut(handle);
                    let state = sock.state();
                    if sock.may_send() || state == tcp::State::Established {
                        let connect_mode = *is_connect;
                        let pending = std::mem::take(pending_to_remote);
                        let mut to_client = VecDeque::new();
                        if connect_mode {
                            to_client.extend(HTTP_200_ESTABLISHED);
                            let _ = flush_to_client_fd(fd, &mut to_client);
                        }
                        client.state = ClientState::Tunneling {
                            tcp: handle,
                            pending_to_remote: pending,
                            pending_to_client: to_client,
                            client_eof: false,
                            client_shut_wr: false,
                        };
                        any_progress = true;
                    } else if state == tcp::State::Closed || now >= *deadline {
                        self.stack.close_tcp(handle);
                        // The destination never answered through the tunnel.
                        self.stats.connect_timed_out += 1;
                        client.state = ClientState::DrainingError {
                            pending_to_client: VecDeque::from(HTTP_502_BAD_GATEWAY.to_vec()),
                        };
                        any_progress = true;
                    }
                }
                ClientState::Tunneling {
                    tcp,
                    pending_to_remote,
                    pending_to_client,
                    client_eof,
                    client_shut_wr,
                } => {
                    let handle = *tcp;
                    let sock = self.stack.tcp_mut(handle);

                    while !pending_to_remote.is_empty() && sock.can_send() {
                        let (a, _) = pending_to_remote.as_slices();
                        if a.is_empty() {
                            pending_to_remote.make_contiguous();
                            continue;
                        }
                        match sock.send_slice(a) {
                            Ok(n) if n > 0 => {
                                pending_to_remote.drain(..n);
                                self.stats.app_bytes += n as u64;
                                any_progress = true;
                            }
                            _ => break,
                        }
                    }
                    if *client_eof && pending_to_remote.is_empty() && sock.may_send() {
                        sock.close();
                        any_progress = true;
                    }

                    let mut tmp = [0u8; CLIENT_BUF_LIMIT];
                    while pending_to_client.len() < CLIENT_BUF_LIMIT && sock.can_recv() {
                        let space = CLIENT_BUF_LIMIT - pending_to_client.len();
                        match sock.recv_slice(&mut tmp[..space]) {
                            Ok(n) if n > 0 => {
                                pending_to_client.extend(&tmp[..n]);
                                self.stats.to_app_bytes += n as u64;
                                any_progress = true;
                            }
                            _ => break,
                        }
                    }

                    if !pending_to_client.is_empty()
                        && flush_to_client_fd(fd, pending_to_client).is_err()
                    {
                        to_close.push(fd);
                        continue;
                    }

                    let remote_done = !sock.may_recv();
                    if remote_done && pending_to_client.is_empty() && !*client_shut_wr {
                        unsafe { libc::shutdown(fd, libc::SHUT_WR) };
                        *client_shut_wr = true;
                    }

                    if (sock.state() == tcp::State::Closed || (*client_eof && remote_done))
                        && pending_to_client.is_empty()
                    {
                        to_close.push(fd);
                    }
                }
                ClientState::DrainingError { pending_to_client } => {
                    if flush_to_client_fd(fd, pending_to_client).is_err()
                        || pending_to_client.is_empty()
                    {
                        to_close.push(fd);
                    }
                }
                ClientState::ReadingRequest { .. } => {}
            }
        }

        for fd in to_close {
            self.close_client(fd);
        }

        any_progress
    }

    fn close_client(&mut self, fd: RawFd) {
        if let Some(client) = self.clients.remove(&fd) {
            match client.state {
                ClientState::ResolvingDns { query, .. } => self.stack.cancel_dns(query),
                ClientState::Connecting { tcp, .. } | ClientState::Tunneling { tcp, .. } => {
                    self.stack.close_tcp(tcp);
                }
                _ => {}
            }
            close_fd(client.fd);
        }
    }
}

fn client_poll_events(state: &ClientState) -> libc::c_short {
    let mut events: libc::c_short = 0;
    match state {
        ClientState::ReadingRequest { .. } => events |= libc::POLLIN,
        ClientState::Tunneling {
            pending_to_remote,
            pending_to_client,
            client_eof,
            ..
        } => {
            if !*client_eof && pending_to_remote.len() < CLIENT_BUF_LIMIT {
                events |= libc::POLLIN;
            }
            if !pending_to_client.is_empty() {
                events |= libc::POLLOUT;
            }
        }
        ClientState::DrainingError { pending_to_client } => {
            if !pending_to_client.is_empty() {
                events |= libc::POLLOUT;
            }
        }
        ClientState::ResolvingDns { .. } | ClientState::Connecting { .. } => {}
    }
    events
}

fn flush_to_client_fd(fd: RawFd, queue: &mut VecDeque<u8>) -> std::result::Result<(), ()> {
    while !queue.is_empty() {
        let (slice, _) = queue.as_slices();
        if slice.is_empty() {
            queue.make_contiguous();
            continue;
        }
        let n = unsafe { libc::write(fd, slice.as_ptr() as *const libc::c_void, slice.len()) };
        if n > 0 {
            queue.drain(..n as usize);
        } else if n < 0 {
            let err = io::Error::last_os_error();
            if is_retryable(&err) {
                return Ok(());
            }
            return Err(());
        } else {
            return Err(());
        }
    }
    Ok(())
}

fn set_cloexec(fd: RawFd) {
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD, 0);
        if flags >= 0 {
            libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC);
        }
    }
}

fn set_tcp_nodelay(fd: RawFd) {
    let one: libc::c_int = 1;
    unsafe {
        libc::setsockopt(
            fd,
            libc::IPPROTO_TCP,
            libc::TCP_NODELAY,
            &one as *const _ as *const libc::c_void,
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::TunnelConfig;
    use std::io::{Read, Write};
    use std::net::{TcpStream, UdpSocket};

    #[test]
    fn binds_loopback_proxy_and_stops_cleanly() {
        let sink = UdpSocket::bind("127.0.0.1:0").unwrap();
        let port = sink.local_addr().unwrap().port();
        let json = format!(
            r#"{{
                "privateKey": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "peerPublicKey": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                "endpointHost": "127.0.0.1",
                "endpointPort": {port},
                "protocol": "udp",
                "mtu": 1280,
                "addresses": ["10.0.0.2/32"],
                "dns": ["1.1.1.1"]
            }}"#
        );
        let cfg = TunnelConfig::parse(&json).unwrap().into_parsed().unwrap();
        let id = handles().alloc_id();
        let session = spawn(id, cfg).unwrap();
        let proxy_port = session.port();
        assert!(proxy_port > 0);
        handles().insert(id, session);

        let mut conn = TcpStream::connect(("127.0.0.1", proxy_port)).unwrap();
        conn.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        conn.write_all(b"GET /no-scheme HTTP/1.1\r\nHost: x\r\n\r\n")
            .unwrap();
        let mut resp = String::new();
        let _ = conn.read_to_string(&mut resp);
        assert!(resp.starts_with("HTTP/1.1 400"), "got: {resp:?}");

        handles().stop(id).unwrap();
        assert_eq!(handles().port(id), None);
    }
}
