//! `riffet-gate` — Pre-authentication stealth gateway for Riffet links.
//!
//! Layers:
//! - [`noise`]: `Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s` handshake, TAI64N replay defense,
//!   allowlist verification, and ChaCha20-Poly1305 transport ciphers.
//! - [`frame`]: Padded binary framing with length bucketing and jittered keepalives.
//! - [`udp`]: UDP silent-drop gateway (0 bytes sent back on any unauthenticated datagram).
//! - [`stealth`]: TCP/443 stealth fallback proxy (time-windowed HMAC knock + transparent upstream).
//! - [`relay`]: Zero-public-port blind ciphertext relay (rendezvous token matching only).

pub mod frame;
pub mod noise;
pub mod relay;
pub mod stealth;
pub mod udp;

pub const PROTOCOL_VERSION: u32 = 1;
