//! Padded transport framing & jittered keepalive helpers.
//!
//! Small interactive payloads are padded immediately (0ms latency) to fixed size buckets
//! `[64, 128, 256, 512, 1024]` before AEAD encryption to reduce traffic-analysis leakage.

use std::time::Duration;
use thiserror::Error;

pub const FRAME_HEADER_LEN: usize = 3; // 1B type + 2B BE payload length
pub const MAX_FRAME_PAYLOAD: usize = 32_768;
pub const UDP_MAX_PAYLOAD: usize = 1_150;
pub const SMALL_BUCKETS: [usize; 5] = [64, 128, 256, 512, 1024];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameType {
    Keepalive = 0x00,
    Data = 0x01,
    Control = 0x02,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ControlOp {
    Open = 0x01,
    Close = 0x02,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Frame {
    pub frame_type: FrameType,
    pub payload: Vec<u8>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum FrameError {
    #[error("frame payload exceeds maximum size")]
    PayloadTooLarge,
    #[error("frame buffer is truncated or malformed")]
    Malformed,
    #[error("unknown frame type: 0x{0:02x}")]
    UnknownType(u8),
}

/// Computes the bucketed padded length for a raw frame length (`FRAME_HEADER_LEN + payload.len()`).
///
/// - `<= 1024`: rounds up to `[64, 128, 256, 512, 1024]` with zero delay.
/// - `> 1024`: rounds up to the next 256-byte boundary.
pub fn pad_len(raw_len: usize) -> usize {
    for &bucket in &SMALL_BUCKETS {
        if raw_len <= bucket {
            return bucket;
        }
    }
    let rem = raw_len % 256;
    if rem == 0 {
        raw_len
    } else {
        raw_len + (256 - rem)
    }
}

/// Encodes a frame into a bucket-padded byte buffer ready for AEAD encryption.
pub fn encode_padded(frame_type: FrameType, payload: &[u8]) -> Result<Vec<u8>, FrameError> {
    if payload.len() > MAX_FRAME_PAYLOAD {
        return Err(FrameError::PayloadTooLarge);
    }
    let raw_len = FRAME_HEADER_LEN + payload.len();
    let total_len = pad_len(raw_len);
    let mut buf = vec![0u8; total_len];
    buf[0] = frame_type as u8;
    buf[1..3].copy_from_slice(&(payload.len() as u16).to_be_bytes());
    buf[FRAME_HEADER_LEN..raw_len].copy_from_slice(payload);
    Ok(buf)
}

/// Decodes a decrypted padded frame, stripping padding bytes.
pub fn decode_padded(buf: &[u8]) -> Result<Frame, FrameError> {
    if buf.len() < FRAME_HEADER_LEN {
        return Err(FrameError::Malformed);
    }
    let frame_type = match buf[0] {
        0x00 => FrameType::Keepalive,
        0x01 => FrameType::Data,
        0x02 => FrameType::Control,
        other => return Err(FrameError::UnknownType(other)),
    };
    let payload_len = u16::from_be_bytes([buf[1], buf[2]]) as usize;
    if FRAME_HEADER_LEN + payload_len > buf.len() {
        return Err(FrameError::Malformed);
    }
    Ok(Frame {
        frame_type,
        payload: buf[FRAME_HEADER_LEN..FRAME_HEADER_LEN + payload_len].to_vec(),
    })
}

pub fn encode_keepalive() -> Vec<u8> {
    encode_padded(FrameType::Keepalive, &[]).expect("empty keepalive fits")
}

pub fn encode_control(op: ControlOp) -> Vec<u8> {
    encode_padded(FrameType::Control, &[op as u8]).expect("1-byte control fits")
}

pub fn decode_control(payload: &[u8]) -> Option<ControlOp> {
    match payload.first().copied() {
        Some(0x01) => Some(ControlOp::Open),
        Some(0x02) => Some(ControlOp::Close),
        _ => None,
    }
}

/// Computes a jittered keepalive interval in milliseconds around `base_ms` ± `jitter_pct`%.
/// `rng_sample` is a uniform random byte `[0, 255]`.
pub fn jittered_keepalive_ms(base_ms: u64, jitter_pct: u8, rng_sample: u8) -> u64 {
    let pct = (jitter_pct as u64).min(90);
    let delta = base_ms.saturating_mul(pct) / 100;
    if delta == 0 {
        return base_ms;
    }
    let span = delta.saturating_mul(2);
    let offset = span.saturating_mul(rng_sample as u64) / 255;
    base_ms.saturating_sub(delta).saturating_add(offset)
}

/// Returns the next randomized keepalive interval using OS CSPRNG.
pub fn next_keepalive_duration(base: Duration, jitter_pct: u8) -> Duration {
    let mut b = [128u8; 1];
    let _ = getrandom::getrandom(&mut b);
    Duration::from_millis(jittered_keepalive_ms(base.as_millis() as u64, jitter_pct, b[0]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn padding_buckets_match_spec() {
        assert_eq!(pad_len(3), 64);
        assert_eq!(pad_len(64), 64);
        assert_eq!(pad_len(65), 128);
        assert_eq!(pad_len(128), 128);
        assert_eq!(pad_len(129), 256);
        assert_eq!(pad_len(257), 512);
        assert_eq!(pad_len(513), 1024);
        assert_eq!(pad_len(1024), 1024);
        assert_eq!(pad_len(1025), 1280);
    }

    #[test]
    fn encode_decode_roundtrip_all_types() {
        let data = encode_padded(FrameType::Data, b"ping-pong").unwrap();
        assert_eq!(data.len(), 64);
        let decoded = decode_padded(&data).unwrap();
        assert_eq!(decoded.frame_type, FrameType::Data);
        assert_eq!(decoded.payload, b"ping-pong");

        let ka = encode_keepalive();
        assert_eq!(ka.len(), 64);
        assert_eq!(decode_padded(&ka).unwrap().frame_type, FrameType::Keepalive);

        let ctl = encode_control(ControlOp::Close);
        let ctl_dec = decode_padded(&ctl).unwrap();
        assert_eq!(ctl_dec.frame_type, FrameType::Control);
        assert_eq!(decode_control(&ctl_dec.payload), Some(ControlOp::Close));
    }

    #[test]
    fn jittered_keepalive_stays_within_bounds() {
        let lo = jittered_keepalive_ms(20_000, 25, 0);
        let mid = jittered_keepalive_ms(20_000, 25, 127);
        let hi = jittered_keepalive_ms(20_000, 25, 255);
        assert_eq!(lo, 15_000);
        assert_eq!(hi, 25_000);
        assert!((19_900..=20_100).contains(&mid));
    }
}
