//! TCP/443 Stealth Fallback Proxy (`StealthGateServer`, `StealthGateClient`, and shared `NoiseTcpStream`).
//!
//! Accepts public TCP connections on port 443 (or any port) in front of a normal HTTP/HTTPS
//! upstream (`fallback_addr`):
//! - Peeks initial `KNOCK_LEN` (24) bytes within `knock_timeout` (default 250ms).
//! - Validates a prefix-free, time-windowed HMAC-SHA256 knock (`8B nonce || 16B tag`) with
//!   ±1 window (30s) tolerance and replay cache.
//! - Valid knock: strips the 24-byte knock header, runs `Noise_IKpsk2`, and bridges authenticated
//!   decrypted traffic to `backend_addr`.
//! - Invalid / timeout / plain HTTP or TLS ClientHello: transparently forwards all buffered bytes
//!   plus the remaining bidirectional stream to `fallback_addr` with zero Riffet fingerprint.

use std::collections::{HashSet, VecDeque};
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use zeroize::Zeroizing;

use crate::frame::{
    decode_control, decode_padded, encode_control, encode_padded, ControlOp, FrameType,
    MAX_FRAME_PAYLOAD,
};
use crate::noise::{
    respond_handshake, InitiatorHandshake, Keypair, NoiseError, PeerAllowlist, TransportCipher,
    KEY_LEN,
};

type HmacSha256 = Hmac<Sha256>;

pub const KNOCK_DOMAIN: &[u8] = b"riffet-gate-knock-v1\0";
pub const KNOCK_WINDOW_SECS: u64 = 30;
pub const KNOCK_NONCE_LEN: usize = 8;
pub const KNOCK_TAG_LEN: usize = 16;
pub const KNOCK_LEN: usize = KNOCK_NONCE_LEN + KNOCK_TAG_LEN; // 24 bytes
pub const DEFAULT_KNOCK_TIMEOUT_MS: u64 = 250;
pub const MAX_STEALTH_CONNS: usize = 256;
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(300);
pub const MAX_HANDSHAKE_MSG1_LEN: usize = 1024;
const HANDSHAKE_DEADLINE: Duration = Duration::from_secs(5);
const MAX_REPLAY_ENTRIES: usize = 4096;

struct ConnGuard {
    counter: Arc<AtomicUsize>,
}

impl ConnGuard {
    fn try_acquire(counter: &Arc<AtomicUsize>, max: usize) -> Option<Self> {
        let mut cur = counter.load(Ordering::Acquire);
        loop {
            if cur >= max {
                return None;
            }
            match counter.compare_exchange_weak(
                cur,
                cur + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => {
                    return Some(Self {
                        counter: Arc::clone(counter),
                    })
                }
                Err(actual) => cur = actual,
            }
        }
    }
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Computes the 24-byte prefix-free HMAC knock header (`nonce(8) || HMAC-SHA256[:16]`)
/// matching `apps/server/src/links/transport-gate.ts`.
pub fn compute_knock(
    psk: &[u8; KEY_LEN],
    now_secs: u64,
    nonce: [u8; KNOCK_NONCE_LEN],
) -> [u8; KNOCK_LEN] {
    let window = now_secs / KNOCK_WINDOW_SECS;
    let mut mac = <HmacSha256 as Mac>::new_from_slice(psk).expect("HMAC accepts any key");
    mac.update(KNOCK_DOMAIN);
    mac.update(&window.to_be_bytes());
    mac.update(&nonce);
    let digest = mac.finalize().into_bytes();

    let mut out = [0u8; KNOCK_LEN];
    out[..KNOCK_NONCE_LEN].copy_from_slice(&nonce);
    out[KNOCK_NONCE_LEN..].copy_from_slice(&digest[..KNOCK_TAG_LEN]);
    out
}

/// Generates a fresh random 24-byte stealth knock header for the current 30s time window.
pub fn generate_knock(psk: &[u8; KEY_LEN]) -> Result<[u8; KNOCK_LEN], NoiseError> {
    let mut nonce = [0u8; KNOCK_NONCE_LEN];
    getrandom::getrandom(&mut nonce).map_err(|_| NoiseError::RngFailed)?;
    Ok(compute_knock(psk, now_unix_secs(), nonce))
}

/// Verifies time-windowed HMAC knocks (±1 window tolerance) with a bounded FIFO replay cache.
#[derive(Default)]
pub struct KnockVerifier {
    seen: HashSet<(u64, [u8; KNOCK_NONCE_LEN])>,
    order: VecDeque<(u64, [u8; KNOCK_NONCE_LEN])>,
}

impl KnockVerifier {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn verify(
        &mut self,
        candidate: &[u8],
        psks: &[Zeroizing<[u8; KEY_LEN]>],
        now_secs: u64,
    ) -> bool {
        if candidate.len() != KNOCK_LEN {
            return false;
        }
        let current_window = now_secs / KNOCK_WINDOW_SECS;
        let min_window = current_window.saturating_sub(1);
        let max_window = current_window.saturating_add(1);

        self.order.retain(|&(w, nonce)| {
            if w < min_window || w > max_window {
                self.seen.remove(&(w, nonce));
                false
            } else {
                true
            }
        });

        let mut nonce = [0u8; KNOCK_NONCE_LEN];
        nonce.copy_from_slice(&candidate[..KNOCK_NONCE_LEN]);
        let given_tag = &candidate[KNOCK_NONCE_LEN..];

        let windows = [min_window, current_window, max_window];
        for psk in psks {
            for w in windows {
                let expected = compute_knock(psk, w * KNOCK_WINDOW_SECS, nonce);
                if bool::from(expected[KNOCK_NONCE_LEN..].ct_eq(given_tag)) {
                    let key = (w, nonce);
                    if self.seen.contains(&key) {
                        return false;
                    }
                    if self.seen.len() >= MAX_REPLAY_ENTRIES {
                        if let Some(oldest) = self.order.pop_front() {
                            self.seen.remove(&oldest);
                        }
                    }
                    self.seen.insert(key);
                    self.order.push_back(key);
                    return true;
                }
            }
        }
        false
    }
}

/// Writes a length-prefixed (`u16 BE`) binary message over a TCP stream.
pub fn write_tcp_msg<W: Write>(w: &mut W, payload: &[u8]) -> io::Result<()> {
    if payload.len() > u16::MAX as usize {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "TCP message exceeds 65535 bytes",
        ));
    }
    w.write_all(&(payload.len() as u16).to_be_bytes())?;
    w.write_all(payload)?;
    w.flush()
}

/// Reads a length-prefixed (`u16 BE`) binary message from a TCP stream.
pub fn read_tcp_msg<R: Read>(r: &mut R) -> io::Result<Vec<u8>> {
    let mut len_buf = [0u8; 2];
    r.read_exact(&mut len_buf)?;
    let len = u16::from_be_bytes(len_buf) as usize;
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf)?;
    Ok(buf)
}

fn read_exact_with_deadline(
    stream: &mut TcpStream,
    buf: &mut [u8],
    deadline: Instant,
) -> io::Result<()> {
    let mut filled = 0usize;
    while filled < buf.len() {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "TCP handshake deadline exceeded",
            ));
        };
        if remaining.is_zero() {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "TCP handshake deadline exceeded",
            ));
        }
        stream.set_read_timeout(Some(remaining))?;
        match stream.read(&mut buf[filled..]) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "unexpected EOF during TCP handshake",
                ));
            }
            Ok(n) => filled += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

fn read_tcp_msg_with_deadline(
    stream: &mut TcpStream,
    deadline: Instant,
    max_len: usize,
) -> io::Result<Vec<u8>> {
    let mut len_buf = [0u8; 2];
    read_exact_with_deadline(stream, &mut len_buf, deadline)?;
    let len = u16::from_be_bytes(len_buf) as usize;
    if len > max_len {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("TCP handshake message length {len} exceeds maximum {max_len}"),
        ));
    }
    let mut buf = vec![0u8; len];
    read_exact_with_deadline(stream, &mut buf, deadline)?;
    Ok(buf)
}

/// Authenticated sequential `Noise_IKpsk2` encrypted stream over any `TcpStream`
/// (shared by both the TCP/443 stealth proxy and the blind ciphertext relay).
pub struct NoiseTcpStream {
    reader: TcpStream,
    writer: TcpStream,
    send: TransportCipher,
    recv: TransportCipher,
}

impl NoiseTcpStream {
    /// Initiates a `Noise_IKpsk2` handshake over an already-connected `TcpStream`.
    pub fn connect_initiator(
        mut stream: TcpStream,
        local_static: Keypair,
        remote_static: [u8; KEY_LEN],
        psk: [u8; KEY_LEN],
    ) -> io::Result<Self> {
        let _ = stream.set_nodelay(true);
        let mut init = InitiatorHandshake::new(local_static, remote_static, psk);
        let msg1 = init
            .write_message1(&[])
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
        write_tcp_msg(&mut stream, &msg1)?;

        let msg2 = read_tcp_msg(&mut stream)?;
        let (_, session) = init
            .read_message2(&msg2)
            .map_err(|e| io::Error::new(io::ErrorKind::PermissionDenied, e.to_string()))?;
        let (send, recv, _) = session.split();
        let writer = stream.try_clone()?;
        Ok(Self {
            reader: stream,
            writer,
            send,
            recv,
        })
    }

    /// Accepts a `Noise_IKpsk2` handshake over an inbound `TcpStream`.
    pub fn accept_responder(
        mut stream: TcpStream,
        local_static: &Keypair,
        allowlist: &mut PeerAllowlist,
    ) -> io::Result<(Self, [u8; KEY_LEN])> {
        let _ = stream.set_nodelay(true);
        let deadline = Instant::now() + HANDSHAKE_DEADLINE;
        let msg1 = read_tcp_msg_with_deadline(&mut stream, deadline, MAX_HANDSHAKE_MSG1_LEN)?;
        let resp = respond_handshake(local_static, allowlist, &msg1, b"ok")
            .map_err(|e| io::Error::new(io::ErrorKind::PermissionDenied, e.to_string()))?;
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::TimedOut, "TCP handshake deadline exceeded")
            })?;
        let _ = stream.set_write_timeout(Some(remaining));
        write_tcp_msg(&mut stream, &resp.message2)?;
        let _ = stream.set_read_timeout(None);
        let _ = stream.set_write_timeout(None);
        let (send, recv, _) = resp.session.split();
        let writer = stream.try_clone()?;
        Ok((
            Self {
                reader: stream,
                writer,
                send,
                recv,
            },
            resp.peer_public,
        ))
    }

    /// Accepts a `Noise_IKpsk2` handshake while holding the `allowlist` mutex ONLY for the
    /// in-memory cryptographic verification (never across blocking network I/O).
    pub fn accept_responder_locked(
        mut stream: TcpStream,
        local_static: &Keypair,
        allowlist: &Mutex<PeerAllowlist>,
    ) -> io::Result<(Self, [u8; KEY_LEN])> {
        let _ = stream.set_nodelay(true);
        let deadline = Instant::now() + HANDSHAKE_DEADLINE;
        let msg1 = read_tcp_msg_with_deadline(&mut stream, deadline, MAX_HANDSHAKE_MSG1_LEN)?;
        let resp = {
            let mut al = allowlist
                .lock()
                .map_err(|_| io::Error::new(io::ErrorKind::Other, "allowlist lock poisoned"))?;
            respond_handshake(local_static, &mut al, &msg1, b"ok")
                .map_err(|e| io::Error::new(io::ErrorKind::PermissionDenied, e.to_string()))?
        };
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or_else(|| {
                io::Error::new(io::ErrorKind::TimedOut, "TCP handshake deadline exceeded")
            })?;
        let _ = stream.set_write_timeout(Some(remaining));
        write_tcp_msg(&mut stream, &resp.message2)?;
        let _ = stream.set_read_timeout(None);
        let _ = stream.set_write_timeout(None);
        let (send, recv, _) = resp.session.split();
        let writer = stream.try_clone()?;
        Ok((
            Self {
                reader: stream,
                writer,
                send,
                recv,
            },
            resp.peer_public,
        ))
    }

    /// Sends application data as bucket-padded AEAD frames.
    pub fn write_data(&mut self, data: &[u8]) -> io::Result<()> {
        for chunk in data.chunks(MAX_FRAME_PAYLOAD) {
            let padded = encode_padded(FrameType::Data, chunk)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, e.to_string()))?;
            let (_, ct) = self
                .send
                .encrypt(&[], &padded)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
            write_tcp_msg(&mut self.writer, &ct)?;
        }
        Ok(())
    }

    /// Sends a Control(Close) frame and shuts down the write half.
    pub fn close(&mut self) -> io::Result<()> {
        let (_, ct) = self
            .send
            .encrypt(&[], &encode_control(ControlOp::Close))
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
        let _ = write_tcp_msg(&mut self.writer, &ct);
        let _ = self.writer.shutdown(Shutdown::Write);
        Ok(())
    }

    /// Reads the next decrypted `Data` frame payload, or `Ok(None)` on Close/EOF.
    pub fn read_data(&mut self) -> io::Result<Option<Vec<u8>>> {
        loop {
            let ct = match read_tcp_msg(&mut self.reader) {
                Ok(b) => b,
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
                Err(e) => return Err(e),
            };
            let pt = self
                .recv
                .decrypt_sequential(&[], &ct)
                .map_err(|e| io::Error::new(io::ErrorKind::PermissionDenied, e.to_string()))?;
            let frame = decode_padded(&pt)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
            match frame.frame_type {
                FrameType::Keepalive => continue,
                FrameType::Data => return Ok(Some(frame.payload)),
                FrameType::Control => {
                    if decode_control(&frame.payload) == Some(ControlOp::Close) {
                        return Ok(None);
                    }
                }
            }
        }
    }

    /// Bidirectionally bridges decrypted stream frames to a plaintext backend `TcpStream`.
    pub fn bridge_to_tcp(self, backend: TcpStream) -> io::Result<()> {
        let _ = backend.set_nodelay(true);
        let _ = backend.set_read_timeout(Some(IDLE_TIMEOUT));
        let _ = backend.set_write_timeout(Some(IDLE_TIMEOUT));
        let _ = self.reader.set_read_timeout(Some(IDLE_TIMEOUT));
        let _ = self.writer.set_write_timeout(Some(IDLE_TIMEOUT));

        let mut backend_reader = backend.try_clone()?;
        let mut backend_writer = backend;

        let mut noise_reader = self.reader;
        let mut noise_recv = self.recv;
        let mut noise_writer = self.writer;
        let mut noise_send = self.send;

        let t_b2n = thread::Builder::new()
            .name("noise-b2n".into())
            .spawn(move || {
                let mut buf = [0u8; 16_384];
                loop {
                    match backend_reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            let Ok(padded) = encode_padded(FrameType::Data, &buf[..n]) else {
                                break;
                            };
                            let Ok((_, ct)) = noise_send.encrypt(&[], &padded) else {
                                break;
                            };
                            if write_tcp_msg(&mut noise_writer, &ct).is_err() {
                                break;
                            }
                        }
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
                if let Ok((_, ct)) = noise_send.encrypt(&[], &encode_control(ControlOp::Close)) {
                    let _ = write_tcp_msg(&mut noise_writer, &ct);
                }
                let _ = noise_writer.shutdown(Shutdown::Write);
            })?;

        loop {
            let ct = match read_tcp_msg(&mut noise_reader) {
                Ok(b) => b,
                Err(_) => break,
            };
            let Ok(pt) = noise_recv.decrypt_sequential(&[], &ct) else {
                break;
            };
            let Ok(frame) = decode_padded(&pt) else {
                break;
            };
            match frame.frame_type {
                FrameType::Keepalive => continue,
                FrameType::Data => {
                    if !frame.payload.is_empty()
                        && backend_writer.write_all(&frame.payload).is_err()
                    {
                        break;
                    }
                }
                FrameType::Control => {
                    if decode_control(&frame.payload) == Some(ControlOp::Close) {
                        break;
                    }
                }
            }
        }
        let _ = backend_writer.shutdown(Shutdown::Write);
        let _ = t_b2n.join();
        Ok(())
    }
}

/// Client helper dialing a `StealthGateServer` with a fresh time-windowed HMAC knock.
pub struct StealthGateClient;

impl StealthGateClient {
    pub fn connect(
        remote_addr: SocketAddr,
        local_static: Keypair,
        server_public: [u8; KEY_LEN],
        psk: [u8; KEY_LEN],
    ) -> io::Result<NoiseTcpStream> {
        let mut stream = TcpStream::connect_timeout(&remote_addr, Duration::from_secs(5))?;
        let _ = stream.set_nodelay(true);
        let knock = generate_knock(&psk)
            .map_err(|e| io::Error::new(io::ErrorKind::Other, e.to_string()))?;
        stream.write_all(&knock)?;
        stream.flush()?;
        NoiseTcpStream::connect_initiator(stream, local_static, server_public, psk)
    }
}

/// Running TCP/443 stealth fallback proxy handle. Stops cleanly on `stop()` or `Drop`.
pub struct StealthGateServerHandle {
    local_addr: SocketAddr,
    shutdown: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl StealthGateServerHandle {
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn stop(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for StealthGateServerHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

pub struct StealthGateServer;

impl StealthGateServer {
    pub fn start(
        listen_addr: SocketAddr,
        fallback_addr: SocketAddr,
        backend_addr: SocketAddr,
        local_static: Keypair,
        allowlist: PeerAllowlist,
        knock_timeout: Duration,
    ) -> io::Result<StealthGateServerHandle> {
        let listener = TcpListener::bind(listen_addr)?;
        let local_addr = listener.local_addr()?;
        listener.set_nonblocking(true)?;

        let shutdown = Arc::new(AtomicBool::new(false));
        let shutdown_bg = Arc::clone(&shutdown);

        let thread = thread::Builder::new()
            .name("stealth-accept".into())
            .spawn(move || {
                run_stealth_accept_loop(
                    listener,
                    fallback_addr,
                    backend_addr,
                    Arc::new(local_static),
                    Arc::new(Mutex::new(allowlist)),
                    Arc::new(Mutex::new(KnockVerifier::new())),
                    knock_timeout,
                    shutdown_bg,
                );
            })?;

        Ok(StealthGateServerHandle {
            local_addr,
            shutdown,
            thread: Some(thread),
        })
    }

    pub fn run_forever(
        listen_addr: SocketAddr,
        fallback_addr: SocketAddr,
        backend_addr: SocketAddr,
        local_static: Keypair,
        allowlist: PeerAllowlist,
        knock_timeout: Duration,
    ) -> io::Result<()> {
        let listener = TcpListener::bind(listen_addr)?;
        listener.set_nonblocking(true)?;
        let shutdown = Arc::new(AtomicBool::new(false));
        run_stealth_accept_loop(
            listener,
            fallback_addr,
            backend_addr,
            Arc::new(local_static),
            Arc::new(Mutex::new(allowlist)),
            Arc::new(Mutex::new(KnockVerifier::new())),
            knock_timeout,
            shutdown,
        );
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
fn run_stealth_accept_loop(
    listener: TcpListener,
    fallback_addr: SocketAddr,
    backend_addr: SocketAddr,
    local_static: Arc<Keypair>,
    allowlist: Arc<Mutex<PeerAllowlist>>,
    verifier: Arc<Mutex<KnockVerifier>>,
    knock_timeout: Duration,
    shutdown: Arc<AtomicBool>,
) {
    let active_conns = Arc::new(AtomicUsize::new(0));
    while !shutdown.load(Ordering::Acquire) {
        match listener.accept() {
            Ok((stream, _)) => {
                let Some(guard) = ConnGuard::try_acquire(&active_conns, MAX_STEALTH_CONNS) else {
                    drop(stream);
                    continue;
                };
                let _ = stream.set_nonblocking(false);
                let local_static = Arc::clone(&local_static);
                let allowlist = Arc::clone(&allowlist);
                let verifier = Arc::clone(&verifier);
                let _ = thread::Builder::new()
                    .name("stealth-conn".into())
                    .spawn(move || {
                        let _guard = guard;
                        handle_stealth_conn(
                            stream,
                            fallback_addr,
                            backend_addr,
                            &local_static,
                            &allowlist,
                            &verifier,
                            knock_timeout,
                        );
                    });
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(15));
            }
            Err(_) => break,
        }
    }
}

fn handle_stealth_conn(
    mut client: TcpStream,
    fallback_addr: SocketAddr,
    backend_addr: SocketAddr,
    local_static: &Keypair,
    allowlist: &Mutex<PeerAllowlist>,
    verifier: &Mutex<KnockVerifier>,
    knock_timeout: Duration,
) {
    let _ = client.set_nodelay(true);
    let mut peek_buf = [0u8; KNOCK_LEN];
    let mut filled = 0usize;
    let deadline = Instant::now() + knock_timeout;

    while filled < KNOCK_LEN {
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        if remaining.is_zero() {
            break;
        }
        let _ = client.set_read_timeout(Some(remaining));
        match client.read(&mut peek_buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock || e.kind() == io::ErrorKind::TimedOut =>
            {
                break;
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return,
        }
    }
    let _ = client.set_read_timeout(None);

    let psks = match allowlist.lock() {
        Ok(g) => g.all_psks(),
        Err(_) => return,
    };

    let valid_knock = filled == KNOCK_LEN
        && verifier
            .lock()
            .map(|mut v| v.verify(&peek_buf, &psks, now_unix_secs()))
            .unwrap_or(false);

    if valid_knock {
        let Ok((noise_stream, _peer_pub)) =
            NoiseTcpStream::accept_responder_locked(client, local_static, allowlist)
        else {
            return;
        };
        let Ok(backend) = TcpStream::connect_timeout(&backend_addr, Duration::from_secs(5)) else {
            return;
        };
        let _ = noise_stream.bridge_to_tcp(backend);
    } else {
        let Ok(mut upstream) = TcpStream::connect_timeout(&fallback_addr, Duration::from_secs(5))
        else {
            return;
        };
        let _ = upstream.set_nodelay(true);
        let _ = upstream.set_write_timeout(Some(IDLE_TIMEOUT));
        if filled > 0 && upstream.write_all(&peek_buf[..filled]).is_err() {
            return;
        }
        splice_tcp(client, upstream);
    }
}

/// Bidirectionally splices two raw `TcpStream`s until both halves reach EOF or idle timeout.
pub fn splice_tcp(a: TcpStream, b: TcpStream) {
    let _ = a.set_read_timeout(Some(IDLE_TIMEOUT));
    let _ = a.set_write_timeout(Some(IDLE_TIMEOUT));
    let _ = b.set_read_timeout(Some(IDLE_TIMEOUT));
    let _ = b.set_write_timeout(Some(IDLE_TIMEOUT));

    let (Ok(mut a_read), Ok(mut b_write)) = (a.try_clone(), b.try_clone()) else {
        let _ = a.shutdown(Shutdown::Both);
        let _ = b.shutdown(Shutdown::Both);
        return;
    };
    let mut b_read = b;
    let mut a_write = a;

    let Ok(t) = thread::Builder::new()
        .name("stealth-splice".into())
        .spawn(move || {
            let _ = io::copy(&mut a_read, &mut b_write);
            let _ = b_write.shutdown(Shutdown::Write);
        })
    else {
        let _ = a_write.shutdown(Shutdown::Both);
        let _ = b_read.shutdown(Shutdown::Both);
        return;
    };
    let _ = io::copy(&mut b_read, &mut a_write);
    let _ = a_write.shutdown(Shutdown::Write);
    let _ = t.join();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::noise::derive_psk;

    #[test]
    fn knock_verifier_accepts_window_and_blocks_replay_and_wrong_psk() {
        let psk = Zeroizing::new(derive_psk(b"knock-secret"));
        let wrong_psk = Zeroizing::new(derive_psk(b"wrong-secret"));
        let nonce = [1, 2, 3, 4, 5, 6, 7, 8];

        let mut verifier = KnockVerifier::new();
        let now = 1_700_000_100;
        let k = compute_knock(&psk, now, nonce);

        assert!(!verifier.verify(&k, &[wrong_psk], now));
        assert!(verifier.verify(&k, &[psk.clone()], now));
        assert!(!verifier.verify(&k, &[psk.clone()], now));

        let nonce2 = [9, 8, 7, 6, 5, 4, 3, 2];
        let prev_k = compute_knock(&psk, now - KNOCK_WINDOW_SECS, nonce2);
        assert!(verifier.verify(&prev_k, &[psk.clone()], now));

        let nonce3 = [5; 8];
        let stale_k = compute_knock(&psk, now - 3 * KNOCK_WINDOW_SECS, nonce3);
        assert!(!verifier.verify(&stale_k, &[psk], now));
    }

    #[test]
    fn knock_verifier_fifo_evicts_only_oldest_at_capacity() {
        let psk = Zeroizing::new(derive_psk(b"fifo-replay-secret"));
        let psks = [psk.clone()];
        let mut verifier = KnockVerifier::new();
        let now = 1_700_000_100;

        let mut knocks = Vec::with_capacity(MAX_REPLAY_ENTRIES + 1);
        for i in 0..=MAX_REPLAY_ENTRIES {
            let nonce = (i as u64).to_le_bytes();
            let k = compute_knock(&psk, now, nonce);
            assert!(verifier.verify(&k, &psks, now));
            knocks.push(k);
        }

        // All entries except the single oldest (#0) must still be rejected as replays.
        assert!(!verifier.verify(&knocks[1], &psks, now));
        assert!(!verifier.verify(&knocks[MAX_REPLAY_ENTRIES / 2], &psks, now));
        assert!(!verifier.verify(&knocks[MAX_REPLAY_ENTRIES], &psks, now));
        // Only the evicted oldest entry (#0) is no longer in the cache.
        assert!(verifier.verify(&knocks[0], &psks, now));
    }

    #[test]
    fn accept_responder_rejects_oversized_msg1_before_locking_allowlist() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let sender = thread::spawn(move || {
            let mut s = TcpStream::connect(addr).unwrap();
            let oversized_len = (MAX_HANDSHAKE_MSG1_LEN as u16) + 1;
            let _ = s.write_all(&oversized_len.to_be_bytes());
            let _ = s.flush();
        });

        let (server_stream, _) = listener.accept().unwrap();
        let server_kp = Keypair::generate().unwrap();
        let allowlist = Mutex::new(PeerAllowlist::new());
        let res = NoiseTcpStream::accept_responder_locked(server_stream, &server_kp, &allowlist);
        assert!(matches!(res, Err(e) if e.kind() == io::ErrorKind::InvalidData));
        let _ = sender.join();
    }

    #[test]
    fn stealth_fallback_serves_ordinary_http_while_knocked_noise_reaches_backend() {
        let fallback_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let fallback_addr = fallback_listener.local_addr().unwrap();
        let fb_thread = thread::spawn(move || {
            if let Ok((mut s, _)) = fallback_listener.accept() {
                let mut req = [0u8; 512];
                let _ = s.read(&mut req);
                let resp = b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 13\r\nConnection: close\r\n\r\nordinary-site";
                let _ = s.write_all(resp);
            }
        });

        let backend_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let backend_addr = backend_listener.local_addr().unwrap();
        let be_thread = thread::spawn(move || {
            if let Ok((mut s, _)) = backend_listener.accept() {
                let mut buf = [0u8; 256];
                if let Ok(n) = s.read(&mut buf) {
                    let mut reply = b"BACKEND:".to_vec();
                    reply.extend_from_slice(&buf[..n]);
                    let _ = s.write_all(&reply);
                }
            }
        });

        let server_kp = Keypair::generate().unwrap();
        let client_kp = Keypair::generate().unwrap();
        let psk = derive_psk(b"stealth-pair-secret");
        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*client_kp.public_bytes(), psk);

        let mut server = StealthGateServer::start(
            "127.0.0.1:0".parse().unwrap(),
            fallback_addr,
            backend_addr,
            server_kp.clone(),
            allowlist,
            Duration::from_millis(250),
        )
        .unwrap();

        let mut http_probe = TcpStream::connect(server.local_addr()).unwrap();
        http_probe
            .write_all(b"GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n")
            .unwrap();
        let mut http_resp = String::new();
        http_probe.read_to_string(&mut http_resp).unwrap();
        assert!(http_resp.starts_with("HTTP/1.1 200 OK"));
        assert!(http_resp.ends_with("ordinary-site"));

        let mut tunnel = StealthGateClient::connect(
            server.local_addr(),
            client_kp,
            *server_kp.public_bytes(),
            psk,
        )
        .unwrap();
        tunnel.write_data(b"secret-rpc").unwrap();
        let reply = tunnel.read_data().unwrap().expect("backend reply");
        assert_eq!(reply, b"BACKEND:secret-rpc");
        tunnel.close().unwrap();

        server.stop();
        let _ = fb_thread.join();
        let _ = be_thread.join();
    }

    #[test]
    fn stealth_fallback_handles_short_probe_after_timeout() {
        let fallback_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let fallback_addr = fallback_listener.local_addr().unwrap();
        let fb_thread = thread::spawn(move || {
            if let Ok((mut s, _)) = fallback_listener.accept() {
                let mut req = [0u8; 64];
                let n = s.read(&mut req).unwrap_or(0);
                assert_eq!(&req[..n], b"SHORT-PROBE");
                let _ = s.write_all(b"FALLBACK-OK");
            }
        });

        let backend_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let backend_addr = backend_listener.local_addr().unwrap();

        let server_kp = Keypair::generate().unwrap();
        let allowlist = PeerAllowlist::new();
        let mut server = StealthGateServer::start(
            "127.0.0.1:0".parse().unwrap(),
            fallback_addr,
            backend_addr,
            server_kp,
            allowlist,
            Duration::from_millis(80),
        )
        .unwrap();

        let mut probe = TcpStream::connect(server.local_addr()).unwrap();
        probe.write_all(b"SHORT-PROBE").unwrap();
        let mut out = Vec::new();
        probe.read_to_end(&mut out).unwrap();
        assert_eq!(out, b"FALLBACK-OK");

        server.stop();
        let _ = fb_thread.join();
    }
}
