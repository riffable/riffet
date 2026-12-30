//! Zero-Public-Port Blind Ciphertext Relay (`RelayServer` & `relay_dial`).
//!
//! Both Riffet peers connect **outbound** to a blind relay and present an opaque 32-byte
//! rendezvous token derived from `BLAKE2s("riffet-relay-room" || psk || slot)`.
//! The relay matches two connections carrying the same token and splices raw ciphertext bytes
//! between them — with zero access to static keys, PSKs, or plaintext.

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use blake2::{Blake2s256, Digest};

use crate::noise::KEY_LEN;

pub const RELAY_ROOM_DOMAIN: &[u8] = b"riffet-relay-room";
pub const TOKEN_LEN: usize = 32;
pub const DEFAULT_MAX_PENDING: usize = 1024;
pub const DEFAULT_IDLE_TIMEOUT_SECS: u64 = 30;
pub const MAX_RELAY_CONNS: usize = 256;
const RELAY_SPLICE_IDLE_TIMEOUT: Duration = Duration::from_secs(300);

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

/// Derives an opaque 32-byte rendezvous token: `BLAKE2s("riffet-relay-room" || psk || slot_be)`.
pub fn derive_rendezvous_token(psk: &[u8; KEY_LEN], slot: u64) -> [u8; TOKEN_LEN] {
    let mut hasher = Blake2s256::new();
    hasher.update(RELAY_ROOM_DOMAIN);
    hasher.update(psk);
    hasher.update(slot.to_be_bytes());
    let digest = hasher.finalize();
    let mut out = [0u8; TOKEN_LEN];
    out.copy_from_slice(&digest);
    out
}

/// Dials a blind relay and registers the 32-byte opaque rendezvous token.
/// Once the peer arrives with the same token, this `TcpStream` carries raw spliced bytes.
pub fn relay_dial(relay_addr: SocketAddr, token: [u8; TOKEN_LEN]) -> io::Result<TcpStream> {
    let mut stream = TcpStream::connect_timeout(&relay_addr, Duration::from_secs(5))?;
    let _ = stream.set_nodelay(true);
    stream.write_all(&token)?;
    stream.flush()?;
    Ok(stream)
}

struct PendingPeer {
    stream: TcpStream,
    arrived_at: Instant,
}

#[derive(Clone)]
pub struct RelayConfig {
    pub max_pending: usize,
    pub idle_timeout: Duration,
}

impl Default for RelayConfig {
    fn default() -> Self {
        Self {
            max_pending: DEFAULT_MAX_PENDING,
            idle_timeout: Duration::from_secs(DEFAULT_IDLE_TIMEOUT_SECS),
        }
    }
}

/// Running blind relay handle. Stops cleanly on `stop()` or `Drop`.
pub struct RelayServerHandle {
    local_addr: SocketAddr,
    shutdown: Arc<AtomicBool>,
    paired_count: Arc<AtomicUsize>,
    relayed_bytes: Arc<AtomicU64>,
    thread: Option<JoinHandle<()>>,
}

impl RelayServerHandle {
    pub fn local_addr(&self) -> SocketAddr {
        self.local_addr
    }

    pub fn paired_count(&self) -> usize {
        self.paired_count.load(Ordering::Relaxed)
    }

    pub fn relayed_bytes(&self) -> u64 {
        self.relayed_bytes.load(Ordering::Relaxed)
    }

    pub fn stop(&mut self) {
        self.shutdown.store(true, Ordering::Release);
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for RelayServerHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

pub struct RelayServer;

impl RelayServer {
    pub fn start(listen_addr: SocketAddr, config: RelayConfig) -> io::Result<RelayServerHandle> {
        let listener = TcpListener::bind(listen_addr)?;
        let local_addr = listener.local_addr()?;
        listener.set_nonblocking(true)?;

        let shutdown = Arc::new(AtomicBool::new(false));
        let paired_count = Arc::new(AtomicUsize::new(0));
        let relayed_bytes = Arc::new(AtomicU64::new(0));

        let shutdown_bg = Arc::clone(&shutdown);
        let paired_bg = Arc::clone(&paired_count);
        let bytes_bg = Arc::clone(&relayed_bytes);

        let thread = thread::Builder::new()
            .name("relay-accept".into())
            .spawn(move || {
                run_relay_loop(listener, config, shutdown_bg, paired_bg, bytes_bg);
            })?;

        Ok(RelayServerHandle {
            local_addr,
            shutdown,
            paired_count,
            relayed_bytes,
            thread: Some(thread),
        })
    }

    pub fn run_forever(listen_addr: SocketAddr, config: RelayConfig) -> io::Result<()> {
        let listener = TcpListener::bind(listen_addr)?;
        listener.set_nonblocking(true)?;
        let shutdown = Arc::new(AtomicBool::new(false));
        let paired = Arc::new(AtomicUsize::new(0));
        let bytes = Arc::new(AtomicU64::new(0));
        run_relay_loop(listener, config, shutdown, paired, bytes);
        Ok(())
    }
}

fn run_relay_loop(
    listener: TcpListener,
    config: RelayConfig,
    shutdown: Arc<AtomicBool>,
    paired_count: Arc<AtomicUsize>,
    relayed_bytes: Arc<AtomicU64>,
) {
    let pending: Arc<Mutex<HashMap<[u8; TOKEN_LEN], PendingPeer>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let active_conns = Arc::new(AtomicUsize::new(0));
    let mut last_prune = Instant::now();

    while !shutdown.load(Ordering::Acquire) {
        if last_prune.elapsed() >= Duration::from_millis(50) {
            prune_expired(&pending, config.idle_timeout);
            last_prune = Instant::now();
        }

        match listener.accept() {
            Ok((stream, _)) => {
                let Some(guard) = ConnGuard::try_acquire(&active_conns, MAX_RELAY_CONNS) else {
                    drop(stream);
                    continue;
                };
                let _ = stream.set_nonblocking(false);
                let pending = Arc::clone(&pending);
                let paired_count = Arc::clone(&paired_count);
                let relayed_bytes = Arc::clone(&relayed_bytes);
                let cfg = config.clone();
                let _ = thread::Builder::new()
                    .name("relay-peer".into())
                    .spawn(move || {
                        let _guard = guard;
                        handle_relay_peer(stream, pending, cfg, paired_count, relayed_bytes);
                    });
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(15));
            }
            Err(_) => break,
        }
    }

    if let Ok(mut map) = pending.lock() {
        for (_, p) in map.drain() {
            let _ = p.stream.shutdown(Shutdown::Both);
        }
    };
}

fn prune_expired(pending: &Mutex<HashMap<[u8; TOKEN_LEN], PendingPeer>>, idle_timeout: Duration) {
    if let Ok(mut map) = pending.lock() {
        map.retain(|_, peer| {
            if peer.arrived_at.elapsed() > idle_timeout {
                let _ = peer.stream.shutdown(Shutdown::Both);
                false
            } else {
                true
            }
        });
    }
}

fn handle_relay_peer(
    mut stream: TcpStream,
    pending: Arc<Mutex<HashMap<[u8; TOKEN_LEN], PendingPeer>>>,
    config: RelayConfig,
    paired_count: Arc<AtomicUsize>,
    relayed_bytes: Arc<AtomicU64>,
) {
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut token = [0u8; TOKEN_LEN];
    if stream.read_exact(&mut token).is_err() {
        return;
    }
    let _ = stream.set_read_timeout(None);

    let matched = {
        let Ok(mut map) = pending.lock() else {
            return;
        };
        map.retain(|_, peer| {
            if peer.arrived_at.elapsed() > config.idle_timeout {
                let _ = peer.stream.shutdown(Shutdown::Both);
                false
            } else {
                true
            }
        });

        if let Some(other) = map.remove(&token) {
            Some(other.stream)
        } else {
            if map.len() >= config.max_pending {
                if let Some((oldest_key, _)) = map
                    .iter()
                    .min_by_key(|(_, p)| p.arrived_at)
                    .map(|(k, v)| (*k, v.arrived_at))
                {
                    if let Some(evicted) = map.remove(&oldest_key) {
                        let _ = evicted.stream.shutdown(Shutdown::Both);
                    }
                }
            }
            map.insert(
                token,
                PendingPeer {
                    stream,
                    arrived_at: Instant::now(),
                },
            );
            return;
        }
    };

    if let Some(other) = matched {
        paired_count.fetch_add(1, Ordering::Relaxed);
        splice_counted(stream, other, relayed_bytes);
    }
}

fn splice_counted(a: TcpStream, b: TcpStream, counter: Arc<AtomicU64>) {
    let _ = a.set_read_timeout(Some(RELAY_SPLICE_IDLE_TIMEOUT));
    let _ = a.set_write_timeout(Some(RELAY_SPLICE_IDLE_TIMEOUT));
    let _ = b.set_read_timeout(Some(RELAY_SPLICE_IDLE_TIMEOUT));
    let _ = b.set_write_timeout(Some(RELAY_SPLICE_IDLE_TIMEOUT));

    let (Ok(mut a_read), Ok(mut b_write)) = (a.try_clone(), b.try_clone()) else {
        let _ = a.shutdown(Shutdown::Both);
        let _ = b.shutdown(Shutdown::Both);
        return;
    };
    let mut b_read = b;
    let mut a_write = a;
    let c1 = Arc::clone(&counter);

    let Ok(t) = thread::Builder::new()
        .name("relay-splice".into())
        .spawn(move || {
            if let Ok(n) = io::copy(&mut a_read, &mut b_write) {
                c1.fetch_add(n, Ordering::Relaxed);
            }
            let _ = b_write.shutdown(Shutdown::Write);
        })
    else {
        let _ = a_write.shutdown(Shutdown::Both);
        let _ = b_read.shutdown(Shutdown::Both);
        return;
    };
    if let Ok(n) = io::copy(&mut b_read, &mut a_write) {
        counter.fetch_add(n, Ordering::Relaxed);
    }
    let _ = a_write.shutdown(Shutdown::Write);
    let _ = t.join();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::noise::{derive_psk, Keypair, PeerAllowlist};
    use crate::stealth::NoiseTcpStream;

    #[test]
    fn blind_relay_pairs_two_outbound_peers_and_runs_e2e_noise_ikpsk2() {
        let mut relay =
            RelayServer::start("127.0.0.1:0".parse().unwrap(), RelayConfig::default()).unwrap();
        let relay_addr = relay.local_addr();

        let server_kp = Keypair::generate().unwrap();
        let client_kp = Keypair::generate().unwrap();
        let psk = derive_psk(b"relay-pair-secret");
        let token = derive_rendezvous_token(&psk, 42);

        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*client_kp.public_bytes(), psk);

        let server_kp_bg = server_kp.clone();
        let expected_client_pub = *client_kp.public_bytes();
        let responder_thread = thread::spawn(move || {
            let raw = relay_dial(relay_addr, token).unwrap();
            let (mut noise, peer_pub) =
                NoiseTcpStream::accept_responder(raw, &server_kp_bg, &mut allowlist).unwrap();
            assert_eq!(peer_pub, expected_client_pub);
            let msg = noise.read_data().unwrap().expect("message from initiator");
            assert_eq!(msg, b"confidential-payload-over-blind-relay");
            noise.write_data(b"encrypted-ack-from-responder").unwrap();
            noise.close().unwrap();
        });

        let client_raw = relay_dial(relay_addr, token).unwrap();
        let mut initiator = NoiseTcpStream::connect_initiator(
            client_raw,
            client_kp,
            *server_kp.public_bytes(),
            psk,
        )
        .unwrap();
        initiator
            .write_data(b"confidential-payload-over-blind-relay")
            .unwrap();
        let ack = initiator.read_data().unwrap().expect("ack from responder");
        assert_eq!(ack, b"encrypted-ack-from-responder");
        initiator.close().unwrap();

        responder_thread.join().unwrap();
        assert_eq!(relay.paired_count(), 1);
        assert!(relay.relayed_bytes() > 0);
        relay.stop();
    }

    #[test]
    fn relay_evicts_expired_pending_slots() {
        let mut relay = RelayServer::start(
            "127.0.0.1:0".parse().unwrap(),
            RelayConfig {
                max_pending: 2,
                idle_timeout: Duration::from_millis(80),
            },
        )
        .unwrap();
        let addr = relay.local_addr();
        let token = derive_rendezvous_token(&[7u8; 32], 1);
        let mut orphan = relay_dial(addr, token).unwrap();
        let _ = orphan.set_read_timeout(Some(Duration::from_secs(2)));
        let mut buf = [0u8; 8];
        let n = orphan.read(&mut buf).unwrap_or(0);
        assert_eq!(n, 0);
        assert_eq!(relay.paired_count(), 0);
        relay.stop();
    }

    #[test]
    fn blind_relay_wire_bytes_contain_no_plaintext() {
        let mut relay =
            RelayServer::start("127.0.0.1:0".parse().unwrap(), RelayConfig::default()).unwrap();
        let relay_addr = relay.local_addr();

        // Intercepting proxy in front of relay verifies only opaque ciphertext crosses the wire.
        let tap_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let tap_addr = tap_listener.local_addr().unwrap();
        let captured = Arc::new(Mutex::new(Vec::<u8>::new()));
        let captured_bg = Arc::clone(&captured);
        let tap_thread = thread::spawn(move || {
            if let Ok((mut client_side, _)) = tap_listener.accept() {
                if let Ok(mut relay_side) = TcpStream::connect(relay_addr) {
                    let mut c_r = client_side.try_clone().unwrap();
                    let mut r_w = relay_side.try_clone().unwrap();
                    let cap_c2r = Arc::clone(&captured_bg);
                    let t = thread::spawn(move || {
                        let mut buf = [0u8; 2048];
                        while let Ok(n) = c_r.read(&mut buf) {
                            if n == 0 {
                                break;
                            }
                            cap_c2r.lock().unwrap().extend_from_slice(&buf[..n]);
                            if r_w.write_all(&buf[..n]).is_err() {
                                break;
                            }
                        }
                        let _ = r_w.shutdown(Shutdown::Write);
                    });
                    let mut buf = [0u8; 2048];
                    while let Ok(n) = relay_side.read(&mut buf) {
                        if n == 0 {
                            break;
                        }
                        captured_bg.lock().unwrap().extend_from_slice(&buf[..n]);
                        if client_side.write_all(&buf[..n]).is_err() {
                            break;
                        }
                    }
                    let _ = client_side.shutdown(Shutdown::Write);
                    let _ = t.join();
                }
            }
        });

        let server_kp = Keypair::generate().unwrap();
        let client_kp = Keypair::generate().unwrap();
        let psk = derive_psk(b"wiretap-test-psk");
        let token = derive_rendezvous_token(&psk, 99);
        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*client_kp.public_bytes(), psk);

        let secret_needle = b"TOP-SECRET-RIFFET-PLAINTEXT-MARKER";
        let server_kp_bg = server_kp.clone();
        let responder = thread::spawn(move || {
            let raw = relay_dial(relay_addr, token).unwrap();
            let (mut noise, _) =
                NoiseTcpStream::accept_responder(raw, &server_kp_bg, &mut allowlist).unwrap();
            let msg = noise.read_data().unwrap().unwrap();
            assert_eq!(msg, secret_needle);
            noise.write_data(b"SECRET-REPLY-MARKER").unwrap();
            noise.close().unwrap();
        });

        // Initiator connects through wiretap -> relay
        let raw = relay_dial(tap_addr, token).unwrap();
        let mut init =
            NoiseTcpStream::connect_initiator(raw, client_kp, *server_kp.public_bytes(), psk)
                .unwrap();
        init.write_data(secret_needle).unwrap();
        assert_eq!(init.read_data().unwrap().unwrap(), b"SECRET-REPLY-MARKER");
        init.close().unwrap();

        responder.join().unwrap();
        tap_thread.join().unwrap();
        relay.stop();

        let wire = captured.lock().unwrap();
        assert!(wire.len() > secret_needle.len());
        assert!(
            !wire.windows(secret_needle.len()).any(|w| w == secret_needle),
            "plaintext leaked onto blind relay wire!"
        );
        assert!(
            !wire.windows(19).any(|w| w == b"SECRET-REPLY-MARKER"),
            "reply plaintext leaked onto blind relay wire!"
        );
    }
}
