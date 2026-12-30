//! UDP Silent-Drop Gateway (`UdpGateServer` and `UdpGateClient`).
//!
//! **Silent-Drop Invariant**: Any malformed packet, unknown peer static key, bad AEAD MAC,
//! wrong PSK, replayed handshake timestamp, unknown session ID, or replayed datagram nonce
//! is silently dropped with **0 bytes sent back**.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::frame::{
    decode_control, decode_padded, encode_control, encode_keepalive, encode_padded, ControlOp,
    FrameError, FrameType, UDP_MAX_PAYLOAD,
};
use crate::noise::{
    respond_handshake, InitiatorHandshake, Keypair, PeerAllowlist, TransportCipher,
    TransportSession, KEY_LEN, MSG1_MIN_LEN, MSG2_MIN_LEN,
};

pub const PACKET_HANDSHAKE_INIT: u8 = 0x01;
pub const PACKET_HANDSHAKE_RESP: u8 = 0x02;
pub const PACKET_TRANSPORT: u8 = 0x03;
pub const MAX_UDP_SESSIONS: usize = 128;
pub const UDP_SESSION_IDLE_TIMEOUT: Duration = Duration::from_secs(300);

const SESSION_ID_LEN: usize = 4;
const NONCE_LEN: usize = 8;
const SEQ_HEADER_LEN: usize = 4;
const UDP_DATA_CHUNK_MAX: usize = UDP_MAX_PAYLOAD - SEQ_HEADER_LEN;
const MAX_REORDER_FRAMES: usize = 64;
const MAX_UDP_PACKET: usize = 2048;
const BACKEND_CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
const BACKEND_WRITE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, PartialEq, Eq)]
enum ReorderError {
    WindowExceeded,
}

#[derive(Default)]
struct ReorderBuffer {
    next_seq: u32,
    pending: BTreeMap<u32, Vec<u8>>,
    ready: VecDeque<Vec<u8>>,
}

impl ReorderBuffer {
    fn new() -> Self {
        Self::default()
    }

    fn push(&mut self, seq: u32, data: Vec<u8>) -> Result<(), ReorderError> {
        if seq < self.next_seq {
            return Ok(());
        }
        let gap = (seq - self.next_seq) as usize;
        if gap > MAX_REORDER_FRAMES {
            return Err(ReorderError::WindowExceeded);
        }
        if seq == self.next_seq {
            if !data.is_empty() {
                self.ready.push_back(data);
            }
            self.next_seq = self
                .next_seq
                .checked_add(1)
                .ok_or(ReorderError::WindowExceeded)?;
            while let Some(next_data) = self.pending.remove(&self.next_seq) {
                if !next_data.is_empty() {
                    self.ready.push_back(next_data);
                }
                self.next_seq = self
                    .next_seq
                    .checked_add(1)
                    .ok_or(ReorderError::WindowExceeded)?;
            }
            return Ok(());
        }
        if self.pending.contains_key(&seq) {
            return Ok(());
        }
        if self.pending.len() >= MAX_REORDER_FRAMES {
            return Err(ReorderError::WindowExceeded);
        }
        self.pending.insert(seq, data);
        Ok(())
    }

    fn pop_ready(&mut self) -> Option<Vec<u8>> {
        self.ready.pop_front()
    }
}

fn encode_ordered_data(seq: u32, data: &[u8]) -> Result<Vec<u8>, FrameError> {
    let mut payload = Vec::with_capacity(SEQ_HEADER_LEN + data.len());
    payload.extend_from_slice(&seq.to_le_bytes());
    payload.extend_from_slice(data);
    encode_padded(FrameType::Data, &payload)
}

fn decode_ordered_data(payload: &[u8]) -> Option<(u32, &[u8])> {
    if payload.len() < SEQ_HEADER_LEN {
        return None;
    }
    let seq = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]);
    Some((seq, &payload[SEQ_HEADER_LEN..]))
}

struct SendState {
    cipher: TransportCipher,
    next_seq: u32,
}

impl SendState {
    fn new(cipher: TransportCipher) -> Self {
        Self {
            cipher,
            next_seq: 0,
        }
    }
}

fn random_u32() -> io::Result<u32> {
    let mut buf = [0u8; 4];
    getrandom::getrandom(&mut buf)
        .map_err(|e| io::Error::new(io::ErrorKind::Other, e.to_string()))?;
    let v = u32::from_be_bytes(buf);
    Ok(if v == 0 { 1 } else { v })
}

struct ServerSession {
    peer_idx: u32,
    peer_addr: Arc<Mutex<SocketAddr>>,
    send_state: Arc<Mutex<SendState>>,
    recv_cipher: TransportCipher,
    reorder: ReorderBuffer,
    backend_writer: TcpStream,
    last_activity: Arc<Mutex<Instant>>,
    closed: Arc<AtomicBool>,
}

/// Running UDP silent-drop server handle. Stops cleanly on `stop()` or `Drop`.
pub struct UdpGateServerHandle {
    local_addr: SocketAddr,
    shutdown: Arc<AtomicBool>,
    dropped_packets: Arc<AtomicUsize>,
    thread: Option<JoinHandle<()>>,
}

impl UdpGateServerHandle {
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn dropped_packets(&self) -> usize {
        self.dropped_packets.load(Ordering::Relaxed)
    }

    pub fn stop(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for UdpGateServerHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

pub struct UdpGateServer;

impl UdpGateServer {
    /// Starts a UDP silent-drop gateway listening on `listen_addr` and forwarding
    /// authenticated decrypted streams to `backend_addr`.
    pub fn start(
        listen_addr: SocketAddr,
        backend_addr: SocketAddr,
        local_static: Keypair,
        allowlist: PeerAllowlist,
    ) -> io::Result<UdpGateServerHandle> {
        let socket = UdpSocket::bind(listen_addr)?;
        let local_addr = socket.local_addr()?;
        socket.set_read_timeout(Some(Duration::from_millis(50)))?;

        let shutdown = Arc::new(AtomicBool::new(false));
        let dropped_packets = Arc::new(AtomicUsize::new(0));

        let shutdown_bg = Arc::clone(&shutdown);
        let dropped_bg = Arc::clone(&dropped_packets);

        let thread = thread::Builder::new()
            .name("udp-server".into())
            .spawn(move || {
                run_udp_server_loop(
                    socket,
                    backend_addr,
                    local_static,
                    allowlist,
                    shutdown_bg,
                    dropped_bg,
                );
            })?;

        Ok(UdpGateServerHandle {
            local_addr,
            shutdown,
            dropped_packets,
            thread: Some(thread),
        })
    }

    /// Runs the UDP silent-drop gateway in the current thread until interrupted.
    pub fn run_forever(
        listen_addr: SocketAddr,
        backend_addr: SocketAddr,
        local_static: Keypair,
        allowlist: PeerAllowlist,
    ) -> io::Result<()> {
        let socket = UdpSocket::bind(listen_addr)?;
        socket.set_read_timeout(Some(Duration::from_millis(200)))?;
        let shutdown = Arc::new(AtomicBool::new(false));
        let dropped = Arc::new(AtomicUsize::new(0));
        run_udp_server_loop(
            socket,
            backend_addr,
            local_static,
            allowlist,
            shutdown,
            dropped,
        );
        Ok(())
    }
}

fn prune_sessions(sessions: &mut HashMap<u32, ServerSession>, now: Instant) {
    sessions.retain(|_, s| {
        if s.closed.load(Ordering::Acquire) {
            let _ = s.backend_writer.shutdown(Shutdown::Both);
            return false;
        }
        let idle = s
            .last_activity
            .lock()
            .map(|t| now.saturating_duration_since(*t) > UDP_SESSION_IDLE_TIMEOUT)
            .unwrap_or(false);
        if idle {
            s.closed.store(true, Ordering::Release);
            let _ = s.backend_writer.shutdown(Shutdown::Both);
            false
        } else {
            true
        }
    });
}

fn run_udp_server_loop(
    socket: UdpSocket,
    backend_addr: SocketAddr,
    local_static: Keypair,
    mut allowlist: PeerAllowlist,
    shutdown: Arc<AtomicBool>,
    dropped_packets: Arc<AtomicUsize>,
) {
    let mut sessions: HashMap<u32, ServerSession> = HashMap::new();
    let mut buf = [0u8; MAX_UDP_PACKET];
    let mut last_prune = Instant::now();

    while !shutdown.load(Ordering::Acquire) {
        let now = Instant::now();
        if now.saturating_duration_since(last_prune) >= Duration::from_secs(1) {
            prune_sessions(&mut sessions, now);
            last_prune = now;
        } else {
            sessions.retain(|_, s| !s.closed.load(Ordering::Acquire));
        }

        let (n, src_addr) = match socket.recv_from(&mut buf) {
            Ok(v) => v,
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock
                    || e.kind() == io::ErrorKind::TimedOut
                    || e.kind() == io::ErrorKind::Interrupted =>
            {
                continue;
            }
            Err(_) => continue,
        };

        if n == 0 {
            dropped_packets.fetch_add(1, Ordering::Relaxed);
            continue;
        }

        let pkt = &buf[..n];
        match pkt[0] {
            PACKET_HANDSHAKE_INIT => {
                if pkt.len() < 1 + MSG1_MIN_LEN + SESSION_ID_LEN {
                    dropped_packets.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                if sessions.len() >= MAX_UDP_SESSIONS {
                    prune_sessions(&mut sessions, Instant::now());
                    if sessions.len() >= MAX_UDP_SESSIONS {
                        dropped_packets.fetch_add(1, Ordering::Relaxed);
                        continue;
                    }
                }
                let responder_idx = match random_u32() {
                    Ok(v) if !sessions.contains_key(&v) => v,
                    _ => {
                        dropped_packets.fetch_add(1, Ordering::Relaxed);
                        continue;
                    }
                };
                let ack = responder_idx.to_be_bytes();
                let resp = match respond_handshake(&local_static, &mut allowlist, &pkt[1..], &ack) {
                    Ok(r) => r,
                    Err(_) => {
                        dropped_packets.fetch_add(1, Ordering::Relaxed);
                        continue;
                    }
                };
                if resp.extra_payload.len() < SESSION_ID_LEN {
                    dropped_packets.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                let peer_idx = u32::from_be_bytes([
                    resp.extra_payload[0],
                    resp.extra_payload[1],
                    resp.extra_payload[2],
                    resp.extra_payload[3],
                ]);

                let backend = match TcpStream::connect_timeout(
                    &backend_addr,
                    BACKEND_CONNECT_TIMEOUT,
                ) {
                    Ok(s) => s,
                    Err(_) => {
                        dropped_packets.fetch_add(1, Ordering::Relaxed);
                        continue;
                    }
                };
                let _ = backend.set_nodelay(true);
                let _ = backend.set_write_timeout(Some(BACKEND_WRITE_TIMEOUT));
                let backend_reader = match backend.try_clone() {
                    Ok(r) => r,
                    Err(_) => {
                        dropped_packets.fetch_add(1, Ordering::Relaxed);
                        continue;
                    }
                };
                let udp_sender = match socket.try_clone() {
                    Ok(s) => s,
                    Err(_) => {
                        dropped_packets.fetch_add(1, Ordering::Relaxed);
                        continue;
                    }
                };

                let (send_c, recv_c, _) = resp.session.split();
                let send_state = Arc::new(Mutex::new(SendState::new(send_c)));
                let peer_addr = Arc::new(Mutex::new(src_addr));
                let last_activity = Arc::new(Mutex::new(Instant::now()));
                let closed = Arc::new(AtomicBool::new(false));

                let mut reply = Vec::with_capacity(1 + SESSION_ID_LEN + resp.message2.len());
                reply.push(PACKET_HANDSHAKE_RESP);
                reply.extend_from_slice(&peer_idx.to_be_bytes());
                reply.extend_from_slice(&resp.message2);
                if socket.send_to(&reply, src_addr).is_err() {
                    let _ = backend.shutdown(Shutdown::Both);
                    continue;
                }

                let send_state_bg = Arc::clone(&send_state);
                let peer_addr_bg = Arc::clone(&peer_addr);
                let last_activity_bg = Arc::clone(&last_activity);
                let closed_bg = Arc::clone(&closed);
                let shutdown_reader = Arc::clone(&shutdown);
                if thread::Builder::new()
                    .name("udp-backend-rx".into())
                    .spawn(move || {
                        forward_backend_to_udp(
                            backend_reader,
                            udp_sender,
                            peer_idx,
                            peer_addr_bg,
                            send_state_bg,
                            last_activity_bg,
                            closed_bg,
                            shutdown_reader,
                        );
                    })
                    .is_err()
                {
                    closed.store(true, Ordering::Release);
                    let _ = backend.shutdown(Shutdown::Both);
                    dropped_packets.fetch_add(1, Ordering::Relaxed);
                    continue;
                }

                sessions.insert(
                    responder_idx,
                    ServerSession {
                        peer_idx,
                        peer_addr,
                        send_state,
                        recv_cipher: recv_c,
                        reorder: ReorderBuffer::new(),
                        backend_writer: backend,
                        last_activity,
                        closed,
                    },
                );
            }
            PACKET_TRANSPORT => {
                if pkt.len() < 1 + SESSION_ID_LEN + NONCE_LEN + 16 {
                    dropped_packets.fetch_add(1, Ordering::Relaxed);
                    continue;
                }
                let receiver_idx = u32::from_be_bytes([pkt[1], pkt[2], pkt[3], pkt[4]]);
                let nonce = u64::from_le_bytes([
                    pkt[5], pkt[6], pkt[7], pkt[8], pkt[9], pkt[10], pkt[11], pkt[12],
                ]);
                let ct = &pkt[13..];

                let Some(sess) = sessions.get_mut(&receiver_idx) else {
                    dropped_packets.fetch_add(1, Ordering::Relaxed);
                    continue;
                };

                let prefix_ad = &pkt[..5];
                let pt = match sess.recv_cipher.decrypt_with_nonce(nonce, prefix_ad, ct) {
                    Ok(p) => p,
                    Err(_) => {
                        dropped_packets.fetch_add(1, Ordering::Relaxed);
                        continue;
                    }
                };

                if let Ok(mut guard) = sess.peer_addr.lock() {
                    *guard = src_addr;
                }
                if let Ok(mut guard) = sess.last_activity.lock() {
                    *guard = Instant::now();
                }

                let frame = match decode_padded(&pt) {
                    Ok(f) => f,
                    Err(_) => {
                        dropped_packets.fetch_add(1, Ordering::Relaxed);
                        continue;
                    }
                };

                match frame.frame_type {
                    FrameType::Keepalive => {}
                    FrameType::Data => {
                        let Some((seq, data)) = decode_ordered_data(&frame.payload) else {
                            dropped_packets.fetch_add(1, Ordering::Relaxed);
                            continue;
                        };
                        if sess.reorder.push(seq, data.to_vec()).is_err() {
                            sess.closed.store(true, Ordering::Release);
                            let _ = sess.backend_writer.shutdown(Shutdown::Both);
                            let _ = send_udp_frame(
                                &socket,
                                src_addr,
                                sess.peer_idx,
                                &sess.send_state,
                                &encode_control(ControlOp::Close),
                            );
                            continue;
                        }
                        while let Some(chunk) = sess.reorder.pop_ready() {
                            if sess.backend_writer.write_all(&chunk).is_err() {
                                sess.closed.store(true, Ordering::Release);
                                let _ = sess.backend_writer.shutdown(Shutdown::Both);
                                let _ = send_udp_frame(
                                    &socket,
                                    src_addr,
                                    sess.peer_idx,
                                    &sess.send_state,
                                    &encode_control(ControlOp::Close),
                                );
                                break;
                            }
                        }
                    }
                    FrameType::Control => {
                        if decode_control(&frame.payload) == Some(ControlOp::Close) {
                            sess.closed.store(true, Ordering::Release);
                            let _ = sess.backend_writer.shutdown(Shutdown::Both);
                        }
                    }
                }
            }
            _ => {
                dropped_packets.fetch_add(1, Ordering::Relaxed);
            }
        }
    }

    for (_, sess) in sessions {
        sess.closed.store(true, Ordering::Release);
        let _ = sess.backend_writer.shutdown(Shutdown::Both);
    }
}

fn send_udp_frame(
    socket: &UdpSocket,
    dest: SocketAddr,
    receiver_idx: u32,
    send_state: &Mutex<SendState>,
    padded_frame: &[u8],
) -> io::Result<()> {
    let mut guard = send_state
        .lock()
        .map_err(|_| io::Error::new(io::ErrorKind::Other, "cipher lock poisoned"))?;
    let mut prefix = [0u8; 1 + SESSION_ID_LEN];
    prefix[0] = PACKET_TRANSPORT;
    prefix[1..5].copy_from_slice(&receiver_idx.to_be_bytes());
    let (nonce, ct) = guard
        .cipher
        .encrypt(&prefix, padded_frame)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    drop(guard);

    let mut packet = Vec::with_capacity(1 + SESSION_ID_LEN + NONCE_LEN + ct.len());
    packet.extend_from_slice(&prefix);
    packet.extend_from_slice(&nonce.to_le_bytes());
    packet.extend_from_slice(&ct);
    socket.send_to(&packet, dest)?;
    Ok(())
}

fn send_udp_data_chunk(
    socket: &UdpSocket,
    dest: SocketAddr,
    receiver_idx: u32,
    send_state: &Mutex<SendState>,
    data: &[u8],
) -> io::Result<()> {
    let mut guard = send_state
        .lock()
        .map_err(|_| io::Error::new(io::ErrorKind::Other, "cipher lock poisoned"))?;
    let seq = guard.next_seq;
    let next_seq = seq.checked_add(1).ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidData, "UDP stream sequence exhausted")
    })?;
    let padded_frame = encode_ordered_data(seq, data)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e.to_string()))?;
    let mut prefix = [0u8; 1 + SESSION_ID_LEN];
    prefix[0] = PACKET_TRANSPORT;
    prefix[1..5].copy_from_slice(&receiver_idx.to_be_bytes());
    let (nonce, ct) = guard
        .cipher
        .encrypt(&prefix, &padded_frame)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    guard.next_seq = next_seq;
    drop(guard);

    let mut packet = Vec::with_capacity(1 + SESSION_ID_LEN + NONCE_LEN + ct.len());
    packet.extend_from_slice(&prefix);
    packet.extend_from_slice(&nonce.to_le_bytes());
    packet.extend_from_slice(&ct);
    socket.send_to(&packet, dest)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn forward_backend_to_udp(
    mut backend_reader: TcpStream,
    socket: UdpSocket,
    peer_idx: u32,
    peer_addr: Arc<Mutex<SocketAddr>>,
    send_state: Arc<Mutex<SendState>>,
    last_activity: Arc<Mutex<Instant>>,
    closed: Arc<AtomicBool>,
    shutdown: Arc<AtomicBool>,
) {
    let _ = backend_reader.set_read_timeout(Some(Duration::from_millis(100)));
    let mut chunk = [0u8; UDP_DATA_CHUNK_MAX];
    while !closed.load(Ordering::Acquire) && !shutdown.load(Ordering::Acquire) {
        match backend_reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                let dest = match peer_addr.lock() {
                    Ok(g) => *g,
                    Err(_) => break,
                };
                if let Ok(mut guard) = last_activity.lock() {
                    *guard = Instant::now();
                }
                if send_udp_data_chunk(&socket, dest, peer_idx, &send_state, &chunk[..n]).is_err() {
                    break;
                }
            }
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock
                    || e.kind() == io::ErrorKind::TimedOut
                    || e.kind() == io::ErrorKind::Interrupted =>
            {
                continue;
            }
            Err(_) => break,
        }
    }
    closed.store(true, Ordering::Release);
    if let Ok(dest) = peer_addr.lock().map(|g| *g) {
        let _ = send_udp_frame(
            &socket,
            dest,
            peer_idx,
            &send_state,
            &encode_control(ControlOp::Close),
        );
    }
}

/// Authenticated UDP client tunnel after `Noise_IKpsk2` handshake.
pub struct UdpGateClient {
    socket: UdpSocket,
    remote_addr: SocketAddr,
    responder_idx: u32,
    send_state: Arc<Mutex<SendState>>,
    recv_cipher: TransportCipher,
    reorder: ReorderBuffer,
}

impl UdpGateClient {
    /// Performs a `Noise_IKpsk2` handshake over UDP with `remote_addr`.
    pub fn connect(
        remote_addr: SocketAddr,
        local_static: Keypair,
        server_public: [u8; KEY_LEN],
        psk: [u8; KEY_LEN],
        timeout: Duration,
    ) -> io::Result<Self> {
        let bind_addr = if remote_addr.is_ipv6() {
            "[::]:0"
        } else {
            "0.0.0.0:0"
        };
        let socket = UdpSocket::bind(bind_addr)?;
        socket.set_read_timeout(Some(Duration::from_millis(100)))?;

        let deadline = Instant::now() + timeout;
        let retry_interval = Duration::from_millis(350);

        let mut buf = [0u8; MAX_UDP_PACKET];

        loop {
            let sender_idx = random_u32()?;
            let mut init = InitiatorHandshake::new(local_static.clone(), server_public, psk);
            let msg1 = init
                .write_message1(&sender_idx.to_be_bytes())
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;

            let mut pkt = Vec::with_capacity(1 + msg1.len());
            pkt.push(PACKET_HANDSHAKE_INIT);
            pkt.extend_from_slice(&msg1);
            socket.send_to(&pkt, remote_addr)?;

            let attempt_until = (Instant::now() + retry_interval).min(deadline);
            while Instant::now() < attempt_until {
                match socket.recv_from(&mut buf) {
                    Ok((n, src))
                        if src == remote_addr && n >= 1 + SESSION_ID_LEN + MSG2_MIN_LEN =>
                    {
                        if buf[0] != PACKET_HANDSHAKE_RESP {
                            continue;
                        }
                        let recv_idx = u32::from_be_bytes([buf[1], buf[2], buf[3], buf[4]]);
                        if recv_idx != sender_idx {
                            continue;
                        }
                        let (ack, session): (Vec<u8>, TransportSession) = init
                            .read_message2(&buf[5..n])
                            .map_err(|e| {
                                io::Error::new(io::ErrorKind::PermissionDenied, e.to_string())
                            })?;
                        if ack.len() < SESSION_ID_LEN {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "missing responder session index",
                            ));
                        }
                        let responder_idx =
                            u32::from_be_bytes([ack[0], ack[1], ack[2], ack[3]]);
                        let (send_c, recv_c, _) = session.split();
                        return Ok(Self {
                            socket,
                            remote_addr,
                            responder_idx,
                            send_state: Arc::new(Mutex::new(SendState::new(send_c))),
                            recv_cipher: recv_c,
                            reorder: ReorderBuffer::new(),
                        });
                    }
                    Ok(_) => continue,
                    Err(e)
                        if e.kind() == io::ErrorKind::WouldBlock
                            || e.kind() == io::ErrorKind::TimedOut
                            || e.kind() == io::ErrorKind::Interrupted =>
                    {
                        continue;
                    }
                    Err(e) => return Err(e),
                }
            }

            if Instant::now() >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "UDP Noise_IKpsk2 handshake timed out",
                ));
            }
        }
    }

    pub fn send_data(&self, data: &[u8]) -> io::Result<()> {
        for chunk in data.chunks(UDP_DATA_CHUNK_MAX) {
            send_udp_data_chunk(
                &self.socket,
                self.remote_addr,
                self.responder_idx,
                &self.send_state,
                chunk,
            )?;
        }
        Ok(())
    }

    pub fn send_keepalive(&self) -> io::Result<()> {
        send_udp_frame(
            &self.socket,
            self.remote_addr,
            self.responder_idx,
            &self.send_state,
            &encode_keepalive(),
        )
    }

    pub fn send_close(&self) -> io::Result<()> {
        send_udp_frame(
            &self.socket,
            self.remote_addr,
            self.responder_idx,
            &self.send_state,
            &encode_control(ControlOp::Close),
        )
    }

    /// Receives the next authenticated in-order `Data` frame payload, skipping keepalives and
    /// silently ignoring any unauthenticated datagrams. Returns `Ok(None)` on peer Close or
    /// unrecoverable reorder window overflow (sending Close to tear down cleanly).
    pub fn recv_data(&mut self, timeout: Duration) -> io::Result<Option<Vec<u8>>> {
        if let Some(chunk) = self.reorder.pop_ready() {
            return Ok(Some(chunk));
        }

        let deadline = Instant::now() + timeout;
        let mut buf = [0u8; MAX_UDP_PACKET];

        loop {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "UDP recv timed out",
                ));
            };
            if remaining.is_zero() {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "UDP recv timed out",
                ));
            }
            let _ = self
                .socket
                .set_read_timeout(Some(remaining.min(Duration::from_millis(50))));

            match self.socket.recv_from(&mut buf) {
                Ok((n, src)) if src == self.remote_addr => {
                    if n < 1 + SESSION_ID_LEN + NONCE_LEN + 16 || buf[0] != PACKET_TRANSPORT {
                        continue;
                    }
                    let nonce = u64::from_le_bytes([
                        buf[5], buf[6], buf[7], buf[8], buf[9], buf[10], buf[11], buf[12],
                    ]);
                    let Ok(pt) = self
                        .recv_cipher
                        .decrypt_with_nonce(nonce, &buf[..5], &buf[13..n])
                    else {
                        continue;
                    };
                    let Ok(frame) = decode_padded(&pt) else {
                        continue;
                    };
                    match frame.frame_type {
                        FrameType::Keepalive => continue,
                        FrameType::Data => {
                            let Some((seq, data)) = decode_ordered_data(&frame.payload) else {
                                continue;
                            };
                            if self.reorder.push(seq, data.to_vec()).is_err() {
                                let _ = self.send_close();
                                return Ok(None);
                            }
                            if let Some(chunk) = self.reorder.pop_ready() {
                                return Ok(Some(chunk));
                            }
                        }
                        FrameType::Control => {
                            if decode_control(&frame.payload) == Some(ControlOp::Close) {
                                return Ok(None);
                            }
                        }
                    }
                }
                Ok(_) => continue,
                Err(e)
                    if e.kind() == io::ErrorKind::WouldBlock
                        || e.kind() == io::ErrorKind::TimedOut
                        || e.kind() == io::ErrorKind::Interrupted =>
                {
                    if Instant::now() >= deadline {
                        return Err(io::Error::new(
                            io::ErrorKind::TimedOut,
                            "UDP recv timed out",
                        ));
                    }
                }
                Err(e) => return Err(e),
            }
        }
    }

    /// Bridges `stdin` -> UDP tunnel -> `stdout` for `LinkService` stdio transport integration.
    pub fn bridge_stdio(self) -> io::Result<()> {
        self.bridge_rw(io::stdin(), io::stdout())
    }

    /// Bridges any `Read` + `Write` pair over the authenticated UDP tunnel.
    pub fn bridge_rw<R, W>(mut self, mut reader: R, mut writer: W) -> io::Result<()>
    where
        R: Read + Send + 'static,
        W: Write,
    {
        let done = Arc::new(AtomicBool::new(false));
        let send_socket = self.socket.try_clone()?;
        let send_state = Arc::clone(&self.send_state);
        let remote_addr = self.remote_addr;
        let responder_idx = self.responder_idx;
        let done_tx = Arc::clone(&done);

        let tx_handle = thread::Builder::new()
            .name("udp-client-tx".into())
            .spawn(move || {
                let mut buf = [0u8; UDP_DATA_CHUNK_MAX];
                while !done_tx.load(Ordering::Acquire) {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            if send_udp_data_chunk(
                                &send_socket,
                                remote_addr,
                                responder_idx,
                                &send_state,
                                &buf[..n],
                            )
                            .is_err()
                            {
                                break;
                            }
                        }
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                done_tx.store(true, Ordering::Release);
                let _ = send_udp_frame(
                    &send_socket,
                    remote_addr,
                    responder_idx,
                    &send_state,
                    &encode_control(ControlOp::Close),
                );
            })?;

        let mut next_keepalive =
            Instant::now() + crate::frame::next_keepalive_duration(Duration::from_secs(20), 25);
        let _ = self.socket.set_read_timeout(Some(Duration::from_millis(50)));
        let mut buf = [0u8; MAX_UDP_PACKET];

        'rx: while !done.load(Ordering::Acquire) {
            if Instant::now() >= next_keepalive {
                let _ = self.send_keepalive();
                next_keepalive = Instant::now()
                    + crate::frame::next_keepalive_duration(Duration::from_secs(20), 25);
            }
            match self.socket.recv_from(&mut buf) {
                Ok((n, src)) if src == self.remote_addr => {
                    if n < 1 + SESSION_ID_LEN + NONCE_LEN + 16 || buf[0] != PACKET_TRANSPORT {
                        continue;
                    }
                    let nonce = u64::from_le_bytes([
                        buf[5], buf[6], buf[7], buf[8], buf[9], buf[10], buf[11], buf[12],
                    ]);
                    let Ok(pt) = self
                        .recv_cipher
                        .decrypt_with_nonce(nonce, &buf[..5], &buf[13..n])
                    else {
                        continue;
                    };
                    let Ok(frame) = decode_padded(&pt) else {
                        continue;
                    };
                    match frame.frame_type {
                        FrameType::Keepalive => {}
                        FrameType::Data => {
                            let Some((seq, data)) = decode_ordered_data(&frame.payload) else {
                                continue;
                            };
                            if self.reorder.push(seq, data.to_vec()).is_err() {
                                let _ = self.send_close();
                                break 'rx;
                            }
                            while let Some(chunk) = self.reorder.pop_ready() {
                                if writer.write_all(&chunk).is_err() || writer.flush().is_err() {
                                    let _ = self.send_close();
                                    break 'rx;
                                }
                            }
                        }
                        FrameType::Control => {
                            if decode_control(&frame.payload) == Some(ControlOp::Close) {
                                break 'rx;
                            }
                        }
                    }
                }
                Ok(_) => continue,
                Err(e)
                    if e.kind() == io::ErrorKind::WouldBlock
                        || e.kind() == io::ErrorKind::TimedOut
                        || e.kind() == io::ErrorKind::Interrupted =>
                {
                    continue;
                }
                Err(_) => break 'rx,
            }
        }

        let _ = writer.flush();
        drop(writer);
        done.store(true, Ordering::Release);
        if tx_handle.is_finished() {
            let _ = tx_handle.join();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::noise::derive_psk;
    use std::net::TcpListener;

    fn start_tcp_echo_server() -> (SocketAddr, Arc<AtomicBool>, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let stop_bg = Arc::clone(&stop);

        let handle = thread::spawn(move || {
            while !stop_bg.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
                        thread::spawn(move || {
                            let mut buf = [0u8; 4096];
                            loop {
                                match stream.read(&mut buf) {
                                    Ok(0) => break,
                                    Ok(n) => {
                                        if stream.write_all(&buf[..n]).is_err() {
                                            break;
                                        }
                                    }
                                    Err(e)
                                        if e.kind() == io::ErrorKind::WouldBlock
                                            || e.kind() == io::ErrorKind::TimedOut =>
                                    {
                                        continue;
                                    }
                                    Err(_) => break,
                                }
                            }
                        });
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });
        (addr, stop, handle)
    }

    #[test]
    fn udp_silent_drop_sends_zero_bytes_for_garbage_unknown_key_and_replay() {
        let (echo_addr, echo_stop, echo_handle) = start_tcp_echo_server();
        let server_kp = Keypair::generate().unwrap();
        let allowed_kp = Keypair::generate().unwrap();
        let rogue_kp = Keypair::generate().unwrap();
        let psk = derive_psk(b"udp-silent-secret");

        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*allowed_kp.public_bytes(), psk);

        let mut server = UdpGateServer::start(
            "127.0.0.1:0".parse().unwrap(),
            echo_addr,
            server_kp.clone(),
            allowlist,
        )
        .unwrap();
        let server_addr = server.local_addr();

        let probe = UdpSocket::bind("127.0.0.1:0").unwrap();
        probe
            .set_read_timeout(Some(Duration::from_millis(150)))
            .unwrap();
        let mut rx = [0u8; 512];

        // 1. Random garbage -> 0 bytes returned
        probe
            .send_to(b"GET / HTTP/1.1\r\n\r\n", server_addr)
            .unwrap();
        assert!(probe.recv_from(&mut rx).is_err());

        // 2. Malformed handshake init -> 0 bytes returned
        let mut bad_init = vec![PACKET_HANDSHAKE_INIT];
        bad_init.extend_from_slice(&[0xAB; 120]);
        probe.send_to(&bad_init, server_addr).unwrap();
        assert!(probe.recv_from(&mut rx).is_err());

        // 3. Valid Noise msg1 from unknown static key -> 0 bytes returned
        let mut rogue_init = InitiatorHandshake::new(rogue_kp, *server_kp.public_bytes(), psk);
        let rogue_msg1 = rogue_init.write_message1(&1u32.to_be_bytes()).unwrap();
        let mut rogue_pkt = vec![PACKET_HANDSHAKE_INIT];
        rogue_pkt.extend_from_slice(&rogue_msg1);
        probe.send_to(&rogue_pkt, server_addr).unwrap();
        assert!(probe.recv_from(&mut rx).is_err());

        // 4. Valid msg1 succeeds once, then EXACT REPLAY -> 0 bytes returned
        let mut good_init =
            InitiatorHandshake::new(allowed_kp.clone(), *server_kp.public_bytes(), psk);
        let good_msg1 = good_init.write_message1(&42u32.to_be_bytes()).unwrap();
        let mut good_pkt = vec![PACKET_HANDSHAKE_INIT];
        good_pkt.extend_from_slice(&good_msg1);
        probe.send_to(&good_pkt, server_addr).unwrap();
        let (n, _) = probe.recv_from(&mut rx).unwrap();
        assert!(n >= 1 + SESSION_ID_LEN + MSG2_MIN_LEN);

        // Replay the exact same msg1 -> SILENT DROP (timeout, 0 bytes!)
        probe.send_to(&good_pkt, server_addr).unwrap();
        assert!(probe.recv_from(&mut rx).is_err());
        assert!(server.dropped_packets() >= 4);

        server.stop();
        echo_stop.store(true, Ordering::Release);
        let _ = echo_handle.join();
    }

    #[test]
    fn udp_end_to_end_echo_and_throughput() {
        let (echo_addr, echo_stop, echo_handle) = start_tcp_echo_server();
        let server_kp = Keypair::generate().unwrap();
        let client_kp = Keypair::generate().unwrap();
        let psk = derive_psk(b"udp-e2e-secret");

        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*client_kp.public_bytes(), psk);

        let mut server = UdpGateServer::start(
            "127.0.0.1:0".parse().unwrap(),
            echo_addr,
            server_kp.clone(),
            allowlist,
        )
        .unwrap();

        let mut client = UdpGateClient::connect(
            server.local_addr(),
            client_kp,
            *server_kp.public_bytes(),
            psk,
            Duration::from_secs(2),
        )
        .unwrap();

        client.send_keepalive().unwrap();
        let payload: Vec<u8> = (0..10_000).map(|i| (i % 251) as u8).collect();
        client.send_data(&payload).unwrap();

        let mut received = Vec::with_capacity(payload.len());
        let deadline = Instant::now() + Duration::from_secs(3);
        while received.len() < payload.len() && Instant::now() < deadline {
            if let Some(chunk) = client.recv_data(Duration::from_secs(1)).unwrap() {
                received.extend_from_slice(&chunk);
            } else {
                break;
            }
        }
        assert_eq!(received, payload);

        client.send_close().unwrap();
        server.stop();
        echo_stop.store(true, Ordering::Release);
        let _ = echo_handle.join();
    }

    #[test]
    fn reorder_buffer_reorders_out_of_order_and_rejects_excessive_gap() {
        let mut rb = ReorderBuffer::new();
        // Arrive 2, 1, duplicate 2, then 0 -> emits 0, 1, 2 in exact order
        assert_eq!(rb.push(2, b"CCC".to_vec()), Ok(()));
        assert_eq!(rb.pop_ready(), None);
        assert_eq!(rb.push(1, b"BBB".to_vec()), Ok(()));
        assert_eq!(rb.push(2, b"DUP".to_vec()), Ok(()));
        assert_eq!(rb.pop_ready(), None);
        assert_eq!(rb.push(0, b"AAA".to_vec()), Ok(()));

        let mut out = Vec::new();
        while let Some(chunk) = rb.pop_ready() {
            out.extend_from_slice(&chunk);
        }
        assert_eq!(out, b"AAABBBCCC");

        // Duplicate below next_seq is silently dropped
        assert_eq!(rb.push(0, b"OLD".to_vec()), Ok(()));
        assert_eq!(rb.pop_ready(), None);

        // Gap exceeding MAX_REORDER_FRAMES triggers clean teardown error
        assert_eq!(
            rb.push(3 + (MAX_REORDER_FRAMES as u32) + 1, b"FAR".to_vec()),
            Err(ReorderError::WindowExceeded)
        );
    }

    #[test]
    fn udp_out_of_order_datagrams_deliver_exact_byte_order_end_to_end() {
        let (echo_addr, echo_stop, echo_handle) = start_tcp_echo_server();
        let server_kp = Keypair::generate().unwrap();
        let client_kp = Keypair::generate().unwrap();
        let psk = derive_psk(b"udp-reorder-e2e");

        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*client_kp.public_bytes(), psk);

        let mut server = UdpGateServer::start(
            "127.0.0.1:0".parse().unwrap(),
            echo_addr,
            server_kp.clone(),
            allowlist,
        )
        .unwrap();

        let mut client = UdpGateClient::connect(
            server.local_addr(),
            client_kp,
            *server_kp.public_bytes(),
            psk,
            Duration::from_secs(2),
        )
        .unwrap();

        // Construct 4 ordered data packets and send them deliberately out-of-order: [2, 0, 3, 1]
        let chunks: [&[u8]; 4] = [b"chunk-0|", b"chunk-1|", b"chunk-2|", b"chunk-3!"];
        let mut raw_packets = Vec::new();
        {
            let mut guard = client.send_state.lock().unwrap();
            let mut prefix = [0u8; 1 + SESSION_ID_LEN];
            prefix[0] = PACKET_TRANSPORT;
            prefix[1..5].copy_from_slice(&client.responder_idx.to_be_bytes());
            for (seq, data) in chunks.iter().enumerate() {
                let padded = encode_ordered_data(seq as u32, data).unwrap();
                let (nonce, ct) = guard.cipher.encrypt(&prefix, &padded).unwrap();
                let mut pkt = Vec::with_capacity(1 + SESSION_ID_LEN + NONCE_LEN + ct.len());
                pkt.extend_from_slice(&prefix);
                pkt.extend_from_slice(&nonce.to_le_bytes());
                pkt.extend_from_slice(&ct);
                raw_packets.push(pkt);
            }
            guard.next_seq = chunks.len() as u32;
        }

        for idx in [2usize, 0, 3, 1] {
            client
                .socket
                .send_to(&raw_packets[idx], client.remote_addr)
                .unwrap();
        }

        let expected = b"chunk-0|chunk-1|chunk-2|chunk-3!";
        let mut received = Vec::new();
        let deadline = Instant::now() + Duration::from_secs(2);
        while received.len() < expected.len() && Instant::now() < deadline {
            if let Some(chunk) = client.recv_data(Duration::from_millis(500)).unwrap() {
                received.extend_from_slice(&chunk);
            } else {
                break;
            }
        }
        assert_eq!(received, expected);

        client.send_close().unwrap();
        server.stop();
        echo_stop.store(true, Ordering::Release);
        let _ = echo_handle.join();
    }

    #[test]
    fn udp_bridge_rw_does_not_deadlock_when_reader_blocks() {
        // Backend closes immediately after sending a greeting so server sends ControlOp::Close.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let backend_addr = listener.local_addr().unwrap();
        let be = thread::spawn(move || {
            if let Ok((mut s, _)) = listener.accept() {
                let _ = s.write_all(b"hi-and-bye");
                let _ = s.shutdown(Shutdown::Both);
            }
        });

        let server_kp = Keypair::generate().unwrap();
        let client_kp = Keypair::generate().unwrap();
        let psk = derive_psk(b"udp-bridge-deadlock");
        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*client_kp.public_bytes(), psk);

        let mut server = UdpGateServer::start(
            "127.0.0.1:0".parse().unwrap(),
            backend_addr,
            server_kp.clone(),
            allowlist,
        )
        .unwrap();

        let client = UdpGateClient::connect(
            server.local_addr(),
            client_kp,
            *server_kp.public_bytes(),
            psk,
            Duration::from_secs(2),
        )
        .unwrap();

        // Reader that blocks for 10 seconds simulating a stuck stdin.
        struct BlockingReader;
        impl Read for BlockingReader {
            fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
                thread::sleep(Duration::from_secs(10));
                Ok(0)
            }
        }

        let start = Instant::now();
        let mut out = Vec::new();
        client.bridge_rw(BlockingReader, &mut out).unwrap();
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "bridge_rw blocked waiting on stuck TX reader"
        );
        assert_eq!(out, b"hi-and-bye");

        server.stop();
        let _ = be.join();
    }

    #[test]
    fn udp_recv_data_enforces_deadline_under_flood() {
        let (echo_addr, echo_stop, echo_handle) = start_tcp_echo_server();
        let server_kp = Keypair::generate().unwrap();
        let client_kp = Keypair::generate().unwrap();
        let psk = derive_psk(b"udp-flood-deadline");
        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*client_kp.public_bytes(), psk);

        let mut server = UdpGateServer::start(
            "127.0.0.1:0".parse().unwrap(),
            echo_addr,
            server_kp.clone(),
            allowlist,
        )
        .unwrap();

        let mut client = UdpGateClient::connect(
            server.local_addr(),
            client_kp,
            *server_kp.public_bytes(),
            psk,
            Duration::from_secs(2),
        )
        .unwrap();
        let client_addr = client.socket.local_addr().unwrap();

        let flood_stop = Arc::new(AtomicBool::new(false));
        let flood_stop_bg = Arc::clone(&flood_stop);
        let flooder = thread::spawn(move || {
            let sock = UdpSocket::bind("127.0.0.1:0").unwrap();
            while !flood_stop_bg.load(Ordering::Acquire) {
                let _ = sock.send_to(b"garbage-flood-packet", client_addr);
                thread::sleep(Duration::from_millis(1));
            }
        });

        let start = Instant::now();
        let err = client.recv_data(Duration::from_millis(120)).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
        assert!(start.elapsed() < Duration::from_secs(1));

        flood_stop.store(true, Ordering::Release);
        let _ = flooder.join();
        client.send_close().unwrap();
        server.stop();
        echo_stop.store(true, Ordering::Release);
        let _ = echo_handle.join();
    }
}
