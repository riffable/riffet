//! `Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s` protocol engine.
//!
//! Implements Noise Protocol Framework revision 34 `IKpsk2`:
//! - Pre-message: `<- s`
//! - Message 1 (`-> e, es, s, ss`): carries an encrypted 12-byte TAI64N monotonic timestamp
//!   (plus optional caller metadata) so both static identities are hidden from passive observers
//!   and replayed handshakes are deterministically rejected.
//! - Message 2 (`<- e, ee, se, psk`): mixes the 32-byte post-quantum-resistant PSK derived
//!   from the Riffet pairing secret and carries an encrypted ack payload.
//! - Transport: split bidirectional ChaCha20-Poly1305 ciphers with nonce counters and a
//!   128-packet sliding replay window for datagram transports.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use blake2::{Blake2s256, Digest};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use hmac::{Mac, SimpleHmac};
use subtle::ConstantTimeEq;
use thiserror::Error;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

type HmacBlake2s = SimpleHmac<Blake2s256>;

pub const PROTOCOL_NAME: &[u8] = b"Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s";
pub const PROLOGUE: &[u8] = b"riffet-gate-v1";
pub const PSK_DOMAIN: &[u8] = b"riffet-gate-psk-v1\0";

pub const KEY_LEN: usize = 32;
pub const TAG_LEN: usize = 16;
pub const TAI64N_LEN: usize = 12;
/// Minimum length of Noise IKpsk2 message 1: e(32) + enc_s(32+16) + enc_ts(12+16) = 108 bytes.
pub const MSG1_MIN_LEN: usize = KEY_LEN + (KEY_LEN + TAG_LEN) + (TAI64N_LEN + TAG_LEN);
/// Minimum length of Noise IKpsk2 message 2: e(32) + enc_ack(0+16) = 48 bytes.
pub const MSG2_MIN_LEN: usize = KEY_LEN + TAG_LEN;

/// Offset between Unix epoch (1970-01-01) and TAI64 epoch (2^62).
const TAI64_EPOCH_OFFSET: u64 = 0x4000_0000_0000_0000;

static LAST_TAI: Mutex<(u64, u32)> = Mutex::new((0, 0));

#[derive(Debug, Error, PartialEq, Eq)]
pub enum NoiseError {
    #[error("random number generation failed")]
    RngFailed,
    #[error("invalid key encoding or length")]
    InvalidKey,
    #[error("invalid handshake message length")]
    InvalidLength,
    #[error("weak or all-zero Diffie-Hellman output")]
    WeakDh,
    #[error("authentication failed")]
    AuthFailed,
    #[error("peer static public key is not in allowlist")]
    UnknownPeer,
    #[error("handshake timestamp replay detected")]
    ReplayDetected,
    #[error("transport nonce exhausted")]
    NonceExhausted,
    #[error("cipher has no key initialized")]
    MissingKey,
}

/// Static or ephemeral X25519 keypair with zeroize-on-drop secret material.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct Keypair {
    secret: [u8; KEY_LEN],
    #[zeroize(skip)]
    public: [u8; KEY_LEN],
}

impl Keypair {
    pub fn generate() -> Result<Self, NoiseError> {
        let mut raw = Zeroizing::new([0u8; KEY_LEN]);
        getrandom::getrandom(&mut *raw).map_err(|_| NoiseError::RngFailed)?;
        Ok(Self::from_secret_bytes(*raw))
    }

    pub fn from_secret_bytes(raw: [u8; KEY_LEN]) -> Self {
        let secret = StaticSecret::from(raw);
        let public = PublicKey::from(&secret);
        Self {
            secret: secret.to_bytes(),
            public: public.to_bytes(),
        }
    }

    pub fn secret_bytes(&self) -> &[u8; KEY_LEN] {
        &self.secret
    }

    pub fn public_bytes(&self) -> &[u8; KEY_LEN] {
        &self.public
    }

    pub fn public_b64(&self) -> String {
        encode_key_b64(&self.public)
    }

    pub fn secret_b64(&self) -> String {
        encode_key_b64(&self.secret)
    }
}

pub fn encode_key_b64(key: &[u8; KEY_LEN]) -> String {
    URL_SAFE_NO_PAD.encode(key)
}

pub fn decode_key_b64(encoded: &str) -> Result<[u8; KEY_LEN], NoiseError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded.trim())
        .map_err(|_| NoiseError::InvalidKey)?;
    if bytes.len() != KEY_LEN {
        return Err(NoiseError::InvalidKey);
    }
    let mut out = [0u8; KEY_LEN];
    out.copy_from_slice(&bytes);
    Ok(out)
}

/// Domain-separated BLAKE2s-256 KDF deriving a 32-byte PSK from a Riffet pairing invite secret.
pub fn derive_psk(invite_key: &[u8]) -> [u8; KEY_LEN] {
    let mut hasher = Blake2s256::new();
    hasher.update(PSK_DOMAIN);
    hasher.update(invite_key);
    let digest = hasher.finalize();
    let mut out = [0u8; KEY_LEN];
    out.copy_from_slice(&digest);
    out
}

/// Strictly monotonic 12-byte TAI64N timestamp (8-byte BE seconds + 4-byte BE nanoseconds).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Tai64n(pub [u8; TAI64N_LEN]);

impl Tai64n {
    pub fn now() -> Self {
        let dur = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        let mut secs = TAI64_EPOCH_OFFSET.saturating_add(dur.as_secs());
        let mut nanos = dur.subsec_nanos();

        // Guarantee strict monotonicity even when multiple threads handshake in the same ns.
        {
            let mut last = LAST_TAI.lock().unwrap_or_else(|e| e.into_inner());
            let (prev_secs, prev_nanos) = *last;
            if secs < prev_secs || (secs == prev_secs && nanos <= prev_nanos) {
                secs = prev_secs;
                nanos = prev_nanos.saturating_add(1);
                if nanos >= 1_000_000_000 {
                    secs = secs.saturating_add(1);
                    nanos = 0;
                }
            }
            *last = (secs, nanos);
        }

        let mut buf = [0u8; TAI64N_LEN];
        buf[..8].copy_from_slice(&secs.to_be_bytes());
        buf[8..12].copy_from_slice(&nanos.to_be_bytes());
        Self(buf)
    }

    pub fn from_bytes(bytes: [u8; TAI64N_LEN]) -> Self {
        Self(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; TAI64N_LEN] {
        &self.0
    }
}

/// Authorized peer record in responder allowlist.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct PeerEntry {
    pub psk: [u8; KEY_LEN],
    #[zeroize(skip)]
    pub last_timestamp: Option<Tai64n>,
}

/// Responder allowlist mapping peer static X25519 public keys to their PSK & replay state.
#[derive(Default)]
pub struct PeerAllowlist {
    peers: HashMap<[u8; KEY_LEN], PeerEntry>,
}

impl PeerAllowlist {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&mut self, peer_public: [u8; KEY_LEN], psk: [u8; KEY_LEN]) {
        self.peers.insert(
            peer_public,
            PeerEntry {
                psk,
                last_timestamp: None,
            },
        );
    }

    pub fn get(&self, peer_public: &[u8; KEY_LEN]) -> Option<&PeerEntry> {
        self.peers.get(peer_public)
    }

    pub fn get_mut(&mut self, peer_public: &[u8; KEY_LEN]) -> Option<&mut PeerEntry> {
        self.peers.get_mut(peer_public)
    }

    pub fn all_psks(&self) -> Vec<Zeroizing<[u8; KEY_LEN]>> {
        self.peers.values().map(|e| Zeroizing::new(e.psk)).collect()
    }

    pub fn len(&self) -> usize {
        self.peers.len()
    }

    pub fn is_empty(&self) -> bool {
        self.peers.is_empty()
    }
}

fn dh(secret: &[u8; KEY_LEN], public: &[u8; KEY_LEN]) -> Result<Zeroizing<[u8; KEY_LEN]>, NoiseError> {
    let sk = StaticSecret::from(*secret);
    let pk = PublicKey::from(*public);
    let shared = sk.diffie_hellman(&pk);
    let bytes = Zeroizing::new(shared.to_bytes());
    if bool::from(bytes.ct_eq(&[0u8; KEY_LEN])) {
        return Err(NoiseError::WeakDh);
    }
    Ok(bytes)
}

fn blake2s_hash(parts: &[&[u8]]) -> [u8; KEY_LEN] {
    let mut hasher = Blake2s256::new();
    for part in parts {
        hasher.update(part);
    }
    let digest = hasher.finalize();
    let mut out = [0u8; KEY_LEN];
    out.copy_from_slice(&digest);
    out
}

fn hmac_blake2s(key: &[u8], parts: &[&[u8]]) -> Zeroizing<[u8; KEY_LEN]> {
    let mut mac = <HmacBlake2s as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    for part in parts {
        mac.update(part);
    }
    let result = mac.finalize().into_bytes();
    let mut out = Zeroizing::new([0u8; KEY_LEN]);
    out.copy_from_slice(&result);
    out
}

fn hkdf2(
    chaining_key: &[u8; KEY_LEN],
    ikm: &[u8],
) -> (Zeroizing<[u8; KEY_LEN]>, Zeroizing<[u8; KEY_LEN]>) {
    let temp = hmac_blake2s(chaining_key, &[ikm]);
    let out1 = hmac_blake2s(&*temp, &[&[0x01]]);
    let out2 = hmac_blake2s(&*temp, &[&*out1, &[0x02]]);
    (out1, out2)
}

fn hkdf3(
    chaining_key: &[u8; KEY_LEN],
    ikm: &[u8],
) -> (
    Zeroizing<[u8; KEY_LEN]>,
    Zeroizing<[u8; KEY_LEN]>,
    Zeroizing<[u8; KEY_LEN]>,
) {
    let temp = hmac_blake2s(chaining_key, &[ikm]);
    let out1 = hmac_blake2s(&*temp, &[&[0x01]]);
    let out2 = hmac_blake2s(&*temp, &[&*out1, &[0x02]]);
    let out3 = hmac_blake2s(&*temp, &[&*out2, &[0x03]]);
    (out1, out2, out3)
}

fn make_noise_nonce(n: u64) -> Nonce {
    let mut buf = [0u8; 12];
    buf[4..12].copy_from_slice(&n.to_le_bytes());
    *Nonce::from_slice(&buf)
}

/// Noise CipherState (ChaCha20-Poly1305 with 64-bit little-endian counter).
#[derive(Zeroize, ZeroizeOnDrop)]
struct CipherState {
    key: Option<[u8; KEY_LEN]>,
    #[zeroize(skip)]
    nonce: u64,
}

impl CipherState {
    fn empty() -> Self {
        Self {
            key: None,
            nonce: 0,
        }
    }

    fn initialize_key(&mut self, key: [u8; KEY_LEN]) {
        self.key = Some(key);
        self.nonce = 0;
    }

    fn encrypt_with_ad(&mut self, ad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        let Some(ref key) = self.key else {
            return Ok(plaintext.to_vec());
        };
        if self.nonce == u64::MAX {
            return Err(NoiseError::NonceExhausted);
        }
        let cipher = ChaCha20Poly1305::new(key.into());
        let nonce = make_noise_nonce(self.nonce);
        let ct = cipher
            .encrypt(&nonce, Payload { msg: plaintext, aad: ad })
            .map_err(|_| NoiseError::AuthFailed)?;
        self.nonce += 1;
        Ok(ct)
    }

    fn decrypt_with_ad(&mut self, ad: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        let Some(ref key) = self.key else {
            return Ok(ciphertext.to_vec());
        };
        if self.nonce == u64::MAX {
            return Err(NoiseError::NonceExhausted);
        }
        let cipher = ChaCha20Poly1305::new(key.into());
        let nonce = make_noise_nonce(self.nonce);
        let pt = cipher
            .decrypt(&nonce, Payload { msg: ciphertext, aad: ad })
            .map_err(|_| NoiseError::AuthFailed)?;
        self.nonce += 1;
        Ok(pt)
    }
}

/// Noise SymmetricState managing chaining key `ck`, handshake hash `h`, and `CipherState`.
#[derive(Zeroize, ZeroizeOnDrop)]
struct SymmetricState {
    ck: [u8; KEY_LEN],
    #[zeroize(skip)]
    h: [u8; KEY_LEN],
    cipher: CipherState,
}

impl SymmetricState {
    fn initialize(protocol_name: &[u8]) -> Self {
        let h = if protocol_name.len() <= KEY_LEN {
            let mut buf = [0u8; KEY_LEN];
            buf[..protocol_name.len()].copy_from_slice(protocol_name);
            buf
        } else {
            blake2s_hash(&[protocol_name])
        };
        Self {
            ck: h,
            h,
            cipher: CipherState::empty(),
        }
    }

    fn mix_hash(&mut self, data: &[u8]) {
        self.h = blake2s_hash(&[&self.h, data]);
    }

    fn mix_key(&mut self, ikm: &[u8]) {
        let (ck, temp_k) = hkdf2(&self.ck, ikm);
        self.ck = *ck;
        self.cipher.initialize_key(*temp_k);
    }

    fn mix_key_and_hash(&mut self, ikm: &[u8]) {
        let (ck, temp_h, temp_k) = hkdf3(&self.ck, ikm);
        self.ck = *ck;
        self.mix_hash(&*temp_h);
        self.cipher.initialize_key(*temp_k);
    }

    fn encrypt_and_hash(&mut self, plaintext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        let ct = self.cipher.encrypt_with_ad(&self.h, plaintext)?;
        self.mix_hash(&ct);
        Ok(ct)
    }

    fn decrypt_and_hash(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        let pt = self.cipher.decrypt_with_ad(&self.h, ciphertext)?;
        self.mix_hash(ciphertext);
        Ok(pt)
    }

    fn split(&self) -> (Zeroizing<[u8; KEY_LEN]>, Zeroizing<[u8; KEY_LEN]>) {
        hkdf2(&self.ck, &[])
    }
}

/// 128-packet sliding replay window (RFC 6479 style) for out-of-order UDP transport.
#[derive(Debug, Default, Clone)]
pub struct ReplayWindow {
    initialized: bool,
    max_nonce: u64,
    bitmap: u128,
}

impl ReplayWindow {
    pub fn new() -> Self {
        Self::default()
    }

    /// Checks whether `nonce` is acceptable without mutating state.
    pub fn check(&self, nonce: u64) -> bool {
        if !self.initialized {
            return true;
        }
        if nonce > self.max_nonce {
            return true;
        }
        let diff = self.max_nonce - nonce;
        if diff >= 128 {
            return false;
        }
        ((self.bitmap >> diff) & 1) == 0
    }

    /// Records `nonce` as seen after AEAD authentication succeeds.
    pub fn accept(&mut self, nonce: u64) -> bool {
        if !self.initialized {
            self.initialized = true;
            self.max_nonce = nonce;
            self.bitmap = 1;
            return true;
        }
        if nonce > self.max_nonce {
            let shift = nonce - self.max_nonce;
            self.bitmap = if shift >= 128 {
                1
            } else {
                (self.bitmap << shift) | 1
            };
            self.max_nonce = nonce;
            true
        } else {
            let diff = self.max_nonce - nonce;
            if diff >= 128 {
                return false;
            }
            let mask = 1u128 << diff;
            if (self.bitmap & mask) != 0 {
                return false;
            }
            self.bitmap |= mask;
            true
        }
    }
}

/// Unidirectional ChaCha20-Poly1305 transport key with zeroize-on-drop.
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct TransportCipher {
    key: [u8; KEY_LEN],
    #[zeroize(skip)]
    next_nonce: u64,
    #[zeroize(skip)]
    replay: ReplayWindow,
}

impl TransportCipher {
    fn new(key: [u8; KEY_LEN]) -> Self {
        Self {
            key,
            next_nonce: 0,
            replay: ReplayWindow::new(),
        }
    }

    /// Encrypts using the next sequential nonce, returning `(nonce, ciphertext)`.
    pub fn encrypt(&mut self, ad: &[u8], plaintext: &[u8]) -> Result<(u64, Vec<u8>), NoiseError> {
        if self.next_nonce == u64::MAX {
            return Err(NoiseError::NonceExhausted);
        }
        let n = self.next_nonce;
        let cipher = ChaCha20Poly1305::new(&self.key.into());
        let ct = cipher
            .encrypt(&make_noise_nonce(n), Payload { msg: plaintext, aad: ad })
            .map_err(|_| NoiseError::AuthFailed)?;
        self.next_nonce += 1;
        Ok((n, ct))
    }

    /// Decrypts strictly sequentially (for ordered TCP streams).
    pub fn decrypt_sequential(&mut self, ad: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, NoiseError> {
        if self.next_nonce == u64::MAX {
            return Err(NoiseError::NonceExhausted);
        }
        let n = self.next_nonce;
        let cipher = ChaCha20Poly1305::new(&self.key.into());
        let pt = cipher
            .decrypt(&make_noise_nonce(n), Payload { msg: ciphertext, aad: ad })
            .map_err(|_| NoiseError::AuthFailed)?;
        self.next_nonce += 1;
        Ok(pt)
    }

    /// Decrypts with an explicit datagram nonce, enforcing sliding replay window protection.
    pub fn decrypt_with_nonce(
        &mut self,
        nonce: u64,
        ad: &[u8],
        ciphertext: &[u8],
    ) -> Result<Vec<u8>, NoiseError> {
        if !self.replay.check(nonce) {
            return Err(NoiseError::ReplayDetected);
        }
        let cipher = ChaCha20Poly1305::new(&self.key.into());
        let pt = cipher
            .decrypt(&make_noise_nonce(nonce), Payload { msg: ciphertext, aad: ad })
            .map_err(|_| NoiseError::AuthFailed)?;
        if !self.replay.accept(nonce) {
            return Err(NoiseError::ReplayDetected);
        }
        Ok(pt)
    }
}

/// Bidirectional authenticated Noise transport session after handshake completion.
pub struct TransportSession {
    pub send: TransportCipher,
    pub recv: TransportCipher,
    pub handshake_hash: [u8; KEY_LEN],
}

impl TransportSession {
    pub fn split(self) -> (TransportCipher, TransportCipher, [u8; KEY_LEN]) {
        (self.send, self.recv, self.handshake_hash)
    }
}

/// Initiator state for a `Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s` handshake.
#[derive(Zeroize, ZeroizeOnDrop)]
pub struct InitiatorHandshake {
    state: SymmetricState,
    local_static: Keypair,
    ephemeral: Option<Keypair>,
    #[zeroize(skip)]
    remote_static: [u8; KEY_LEN],
    psk: [u8; KEY_LEN],
}

impl InitiatorHandshake {
    pub fn new(
        local_static: Keypair,
        remote_static: [u8; KEY_LEN],
        psk: [u8; KEY_LEN],
    ) -> Self {
        let mut state = SymmetricState::initialize(PROTOCOL_NAME);
        state.mix_hash(PROLOGUE);
        // Pre-message: <- s
        state.mix_hash(&remote_static);
        Self {
            state,
            local_static,
            ephemeral: None,
            remote_static,
            psk,
        }
    }

    /// Generates message 1 (`-> e, es, s, ss`) with an encrypted 12-byte TAI64N timestamp
    /// followed by optional `extra_payload`.
    pub fn write_message1(&mut self, extra_payload: &[u8]) -> Result<Vec<u8>, NoiseError> {
        let ephemeral = Keypair::generate()?;
        self.write_message1_with_timestamp(ephemeral, Tai64n::now(), extra_payload)
    }

    /// Deterministic variant for testing timestamp replay behavior.
    pub fn write_message1_with_timestamp(
        &mut self,
        ephemeral: Keypair,
        timestamp: Tai64n,
        extra_payload: &[u8],
    ) -> Result<Vec<u8>, NoiseError> {
        let mut out = Vec::with_capacity(MSG1_MIN_LEN + extra_payload.len());

        // e
        out.extend_from_slice(ephemeral.public_bytes());
        self.state.mix_hash(ephemeral.public_bytes());

        // es = DH(e, rs)
        let es = dh(ephemeral.secret_bytes(), &self.remote_static)?;
        self.state.mix_key(&*es);

        // s (encrypted under es)
        let enc_s = self.state.encrypt_and_hash(self.local_static.public_bytes())?;
        out.extend_from_slice(&enc_s);

        // ss = DH(s, rs)
        let ss = dh(self.local_static.secret_bytes(), &self.remote_static)?;
        self.state.mix_key(&*ss);

        // payload = TAI64N || extra_payload
        let mut payload = Vec::with_capacity(TAI64N_LEN + extra_payload.len());
        payload.extend_from_slice(timestamp.as_bytes());
        payload.extend_from_slice(extra_payload);
        let enc_payload = self.state.encrypt_and_hash(&payload)?;
        out.extend_from_slice(&enc_payload);

        self.ephemeral = Some(ephemeral);
        Ok(out)
    }

    /// Verifies message 2 (`<- e, ee, se, psk`) and returns `(ack_payload, TransportSession)`.
    pub fn read_message2(mut self, msg2: &[u8]) -> Result<(Vec<u8>, TransportSession), NoiseError> {
        if msg2.len() < MSG2_MIN_LEN {
            return Err(NoiseError::InvalidLength);
        }
        let ephemeral = self.ephemeral.as_ref().ok_or(NoiseError::InvalidLength)?;

        // re
        let mut re = [0u8; KEY_LEN];
        re.copy_from_slice(&msg2[..KEY_LEN]);
        self.state.mix_hash(&re);

        // ee = DH(e, re)
        let ee = dh(ephemeral.secret_bytes(), &re)?;
        self.state.mix_key(&*ee);

        // se = DH(s, re)
        let se = dh(self.local_static.secret_bytes(), &re)?;
        self.state.mix_key(&*se);

        // psk
        self.state.mix_key_and_hash(&self.psk);

        // decrypt ack payload
        let ack_payload = self.state.decrypt_and_hash(&msg2[KEY_LEN..])?;

        let (k_i2r, k_r2i) = self.state.split();
        let session = TransportSession {
            send: TransportCipher::new(*k_i2r),
            recv: TransportCipher::new(*k_r2i),
            handshake_hash: self.state.h,
        };
        Ok((ack_payload, session))
    }
}

/// Output of a responder processing message 1 and producing message 2.
pub struct ResponderResult {
    pub message2: Vec<u8>,
    pub peer_public: [u8; KEY_LEN],
    pub extra_payload: Vec<u8>,
    pub session: TransportSession,
}

/// Responder processes message 1 against `allowlist`, enforces strict TAI64N monotonicity,
/// and emits message 2 + split `TransportSession`.
///
/// On ANY error (malformed length, bad AEAD tag, unknown peer static key, timestamp replay),
/// returns `Err(...)` and the caller MUST silently drop with 0 bytes sent back.
pub fn respond_handshake(
    local_static: &Keypair,
    allowlist: &mut PeerAllowlist,
    msg1: &[u8],
    ack_payload: &[u8],
) -> Result<ResponderResult, NoiseError> {
    if msg1.len() < MSG1_MIN_LEN {
        return Err(NoiseError::InvalidLength);
    }

    let mut state = SymmetricState::initialize(PROTOCOL_NAME);
    state.mix_hash(PROLOGUE);
    // Pre-message: <- s (responder's own static public key)
    state.mix_hash(local_static.public_bytes());

    // re
    let mut re = [0u8; KEY_LEN];
    re.copy_from_slice(&msg1[..KEY_LEN]);
    state.mix_hash(&re);

    // es = DH(s, re)
    let es = dh(local_static.secret_bytes(), &re)?;
    state.mix_key(&*es);

    // decrypt initiator static key rs (32 + 16 = 48 bytes)
    let enc_s = &msg1[KEY_LEN..KEY_LEN + KEY_LEN + TAG_LEN];
    let rs_vec = state.decrypt_and_hash(enc_s)?;
    if rs_vec.len() != KEY_LEN {
        return Err(NoiseError::InvalidLength);
    }
    let mut rs = [0u8; KEY_LEN];
    rs.copy_from_slice(&rs_vec);

    // Allowlist check BEFORE completing handshake or updating any state
    let psk = {
        let entry = allowlist.get(&rs).ok_or(NoiseError::UnknownPeer)?;
        Zeroizing::new(entry.psk)
    };

    // ss = DH(s, rs)
    let ss = dh(local_static.secret_bytes(), &rs)?;
    state.mix_key(&*ss);

    // decrypt timestamp + optional extra payload
    let enc_payload = &msg1[KEY_LEN + KEY_LEN + TAG_LEN..];
    let payload = state.decrypt_and_hash(enc_payload)?;
    if payload.len() < TAI64N_LEN {
        return Err(NoiseError::InvalidLength);
    }
    let mut ts_bytes = [0u8; TAI64N_LEN];
    ts_bytes.copy_from_slice(&payload[..TAI64N_LEN]);
    let ts = Tai64n::from_bytes(ts_bytes);
    let extra_payload = payload[TAI64N_LEN..].to_vec();

    // Enforce strictly monotonic TAI64N timestamp per peer to block replay attacks
    let entry = allowlist.get_mut(&rs).ok_or(NoiseError::UnknownPeer)?;
    if let Some(prev) = entry.last_timestamp {
        if ts <= prev {
            return Err(NoiseError::ReplayDetected);
        }
    }
    entry.last_timestamp = Some(ts);

    // Build Message 2: <- e, ee, se, psk
    let ephemeral = Keypair::generate()?;
    let mut msg2 = Vec::with_capacity(MSG2_MIN_LEN + ack_payload.len());

    // e
    msg2.extend_from_slice(ephemeral.public_bytes());
    state.mix_hash(ephemeral.public_bytes());

    // ee = DH(e, re)
    let ee = dh(ephemeral.secret_bytes(), &re)?;
    state.mix_key(&*ee);

    // se = DH(e, rs)
    let se = dh(ephemeral.secret_bytes(), &rs)?;
    state.mix_key(&*se);

    // psk
    state.mix_key_and_hash(&*psk);

    // encrypt ack payload
    let enc_ack = state.encrypt_and_hash(ack_payload)?;
    msg2.extend_from_slice(&enc_ack);

    let (k_i2r, k_r2i) = state.split();
    let session = TransportSession {
        send: TransportCipher::new(*k_r2i),
        recv: TransportCipher::new(*k_i2r),
        handshake_hash: state.h,
    };

    Ok(ResponderResult {
        message2: msg2,
        peer_public: rs,
        extra_payload,
        session,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keypair_b64_roundtrip_and_psk_derivation() {
        let kp = Keypair::generate().unwrap();
        let pub_b64 = kp.public_b64();
        let sec_b64 = kp.secret_b64();
        assert_eq!(decode_key_b64(&pub_b64).unwrap(), *kp.public_bytes());
        assert_eq!(decode_key_b64(&sec_b64).unwrap(), *kp.secret_bytes());
        assert!(decode_key_b64("not-a-valid-key").is_err());

        let psk1 = derive_psk(b"invite-secret-abc");
        let psk2 = derive_psk(b"invite-secret-abc");
        let psk3 = derive_psk(b"invite-secret-xyz");
        assert_eq!(psk1, psk2);
        assert_ne!(psk1, psk3);
    }

    #[test]
    fn ikpsk2_happy_path_and_bidirectional_transport() {
        let server_kp = Keypair::generate().unwrap();
        let client_kp = Keypair::generate().unwrap();
        let psk = derive_psk(b"pair-secret-01");

        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*client_kp.public_bytes(), psk);

        let mut init = InitiatorHandshake::new(client_kp.clone(), *server_kp.public_bytes(), psk);
        let msg1 = init.write_message1(b"meta").unwrap();
        assert_eq!(msg1.len(), MSG1_MIN_LEN + 4);

        let resp = respond_handshake(&server_kp, &mut allowlist, &msg1, b"ack1").unwrap();
        assert_eq!(resp.peer_public, *client_kp.public_bytes());
        assert_eq!(resp.extra_payload, b"meta");

        let (ack, mut client_sess) = init.read_message2(&resp.message2).unwrap();
        assert_eq!(ack, b"ack1");
        let mut server_sess = resp.session;
        assert_eq!(client_sess.handshake_hash, server_sess.handshake_hash);

        // Client -> Server
        let (n1, ct1) = client_sess.send.encrypt(b"ad", b"hello server").unwrap();
        let pt1 = server_sess.recv.decrypt_with_nonce(n1, b"ad", &ct1).unwrap();
        assert_eq!(pt1, b"hello server");

        // Replaying the same datagram nonce is rejected
        assert_eq!(
            server_sess.recv.decrypt_with_nonce(n1, b"ad", &ct1),
            Err(NoiseError::ReplayDetected)
        );

        // Server -> Client
        let (n2, ct2) = server_sess.send.encrypt(b"", b"hello client").unwrap();
        let pt2 = client_sess.recv.decrypt_with_nonce(n2, b"", &ct2).unwrap();
        assert_eq!(pt2, b"hello client");
    }

    #[test]
    fn rejects_wrong_psk() {
        let server_kp = Keypair::generate().unwrap();
        let client_kp = Keypair::generate().unwrap();
        let server_psk = derive_psk(b"real-secret");
        let wrong_psk = derive_psk(b"wrong-secret");

        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*client_kp.public_bytes(), server_psk);

        let mut init =
            InitiatorHandshake::new(client_kp.clone(), *server_kp.public_bytes(), wrong_psk);
        let msg1 = init.write_message1(&[]).unwrap();
        let resp = respond_handshake(&server_kp, &mut allowlist, &msg1, b"ack").unwrap();

        // Initiator MUST reject message 2 because PSK differs
        let res = init.read_message2(&resp.message2);
        assert!(matches!(res, Err(NoiseError::AuthFailed)));
    }

    #[test]
    fn rejects_unknown_static_key() {
        let server_kp = Keypair::generate().unwrap();
        let allowed_kp = Keypair::generate().unwrap();
        let rogue_kp = Keypair::generate().unwrap();
        let psk = derive_psk(b"shared");

        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*allowed_kp.public_bytes(), psk);

        let mut init = InitiatorHandshake::new(rogue_kp, *server_kp.public_bytes(), psk);
        let msg1 = init.write_message1(&[]).unwrap();
        let res = respond_handshake(&server_kp, &mut allowlist, &msg1, &[]);
        assert!(matches!(res, Err(NoiseError::UnknownPeer)));
    }

    #[test]
    fn rejects_timestamp_replay() {
        let server_kp = Keypair::generate().unwrap();
        let client_kp = Keypair::generate().unwrap();
        let psk = derive_psk(b"replay-secret");

        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*client_kp.public_bytes(), psk);

        let mut init = InitiatorHandshake::new(client_kp.clone(), *server_kp.public_bytes(), psk);
        let msg1 = init.write_message1(&[]).unwrap();

        // First delivery succeeds
        assert!(respond_handshake(&server_kp, &mut allowlist, &msg1, &[]).is_ok());

        // Exact replay of msg1 MUST be rejected
        let replay = respond_handshake(&server_kp, &mut allowlist, &msg1, &[]);
        assert!(matches!(replay, Err(NoiseError::ReplayDetected)));

        // A handshake with an older timestamp MUST also be rejected
        let mut init_old =
            InitiatorHandshake::new(client_kp.clone(), *server_kp.public_bytes(), psk);
        let older_ts = Tai64n::from_bytes([0u8; TAI64N_LEN]);
        let old_msg1 = init_old
            .write_message1_with_timestamp(Keypair::generate().unwrap(), older_ts, &[])
            .unwrap();
        let old_res = respond_handshake(&server_kp, &mut allowlist, &old_msg1, &[]);
        assert!(matches!(old_res, Err(NoiseError::ReplayDetected)));
    }

    #[test]
    fn rejects_tampered_ciphertext() {
        let server_kp = Keypair::generate().unwrap();
        let client_kp = Keypair::generate().unwrap();
        let psk = derive_psk(b"tamper-secret");

        let mut allowlist = PeerAllowlist::new();
        allowlist.insert(*client_kp.public_bytes(), psk);

        let mut init = InitiatorHandshake::new(client_kp.clone(), *server_kp.public_bytes(), psk);
        let mut msg1 = init.write_message1(&[]).unwrap();
        // Flip a bit in msg1
        msg1[50] ^= 0x01;
        assert!(matches!(
            respond_handshake(&server_kp, &mut allowlist, &msg1, &[]),
            Err(NoiseError::AuthFailed)
        ));

        // Now complete valid handshake and tamper with transport ciphertext
        let mut init2 = InitiatorHandshake::new(client_kp, *server_kp.public_bytes(), psk);
        let good_msg1 = init2.write_message1(&[]).unwrap();
        let resp = respond_handshake(&server_kp, &mut allowlist, &good_msg1, &[]).unwrap();
        let (_, mut client_sess) = init2.read_message2(&resp.message2).unwrap();
        let mut server_sess = resp.session;

        let (n, mut ct) = client_sess.send.encrypt(b"", b"secret payload").unwrap();
        ct[0] ^= 0x80;
        assert_eq!(
            server_sess.recv.decrypt_with_nonce(n, b"", &ct),
            Err(NoiseError::AuthFailed)
        );
    }

    #[test]
    fn replay_window_handles_out_of_order_and_blocks_duplicates() {
        let mut w = ReplayWindow::new();
        assert!(w.accept(5));
        assert!(w.accept(3));
        assert!(w.accept(4));
        assert!(!w.accept(5));
        assert!(!w.accept(3));
        assert!(w.accept(200));
        // 5 is now > 128 packets behind 200
        assert!(!w.check(5));
        assert!(!w.accept(5));
        // 199 is within window
        assert!(w.accept(199));
        assert!(!w.accept(199));
    }

    #[test]
    fn tai64n_now_is_strictly_monotonic_across_threads() {
        use std::collections::HashSet;
        use std::thread;

        let threads: Vec<_> = (0..8)
            .map(|_| {
                thread::spawn(|| {
                    let mut local = Vec::with_capacity(250);
                    for _ in 0..250 {
                        local.push(Tai64n::now());
                    }
                    for pair in local.windows(2) {
                        assert!(pair[0] < pair[1], "per-thread timestamps must strictly increase");
                    }
                    local
                })
            })
            .collect();

        let mut all = HashSet::with_capacity(8 * 250);
        for handle in threads {
            for ts in handle.join().unwrap() {
                assert!(all.insert(ts.0), "duplicate TAI64N timestamp across threads");
            }
        }
        assert_eq!(all.len(), 8 * 250);
    }
}
