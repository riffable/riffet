use crate::allocator::ghostty_allocator;
use crate::ffi::*;
use crate::vt::{
    AppearanceConfig, CapabilityProfile, VtEngine, DEFAULT_CONTINUATION_MAX_BYTES,
    DEFAULT_RICH_KITTY_IMAGE_LIMIT_BYTES,
};
use std::ffi::c_void;
use std::ptr;

struct SnapshotDecoderGuard(GhosttySnapshotDecoder);

impl Drop for SnapshotDecoderGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                ghostty_snapshot_decoder_free(self.0);
            }
        }
    }
}

/// Encode the complete terminal state (primary & alternate screens, scrollback,
/// modes, styles, cursor, and non-ground continuation bytes) to a binary snapshot.
pub fn encode_snapshot(vt: &VtEngine) -> Result<Vec<u8>, String> {
    let alloc = ghostty_allocator();
    let mut out_ptr: *mut u8 = ptr::null_mut();
    let mut out_len: usize = 0;
    let rc = unsafe {
        ghostty_snapshot_encode_alloc(vt.terminal, alloc, &mut out_ptr, &mut out_len)
    };
    if rc != GHOSTTY_SUCCESS {
        return Err(format!("ghostty_snapshot_encode_alloc failed: {}", rc));
    }
    if out_ptr.is_null() {
        return Err("ghostty_snapshot_encode_alloc returned null buffer".into());
    }
    let bytes = unsafe {
        let vec = if out_len > 0 {
            std::slice::from_raw_parts(out_ptr, out_len).to_vec()
        } else {
            Vec::new()
        };
        ghostty_free(alloc, out_ptr, out_len);
        vec
    };
    if bytes.is_empty() {
        return Err("ghostty_snapshot_encode_alloc produced empty snapshot".into());
    }
    Ok(bytes)
}

/// Decode a binary terminal snapshot into a fully configured `VtEngine`.
///
/// Restores the terminal dimensions, primary/alternate grids, scrollback, modes,
/// and unfinished parser continuation state without resetting or resizing the grid.
pub fn decode_snapshot(
    bytes: &[u8],
    scrollback_max_bytes: usize,
    scrollback_max_lines: usize,
    appearance: AppearanceConfig,
    profile: CapabilityProfile,
) -> Result<VtEngine, String> {
    if bytes.is_empty() {
        return Err("snapshot data is empty".into());
    }

    let mut raw_decoder: GhosttySnapshotDecoder = ptr::null_mut();
    let rc = unsafe {
        ghostty_snapshot_decoder_new_buf(
            ghostty_allocator(),
            &mut raw_decoder,
            bytes.as_ptr(),
            bytes.len(),
        )
    };
    if rc != GHOSTTY_SUCCESS || raw_decoder.is_null() {
        return Err(format!("ghostty_snapshot_decoder_new_buf failed: {}", rc));
    }
    let decoder = SnapshotDecoderGuard(raw_decoder);

    let max_cont = DEFAULT_CONTINUATION_MAX_BYTES;
    let rc = unsafe {
        ghostty_snapshot_decoder_set(
            decoder.0,
            GHOSTTY_SNAPSHOT_DECODER_OPT_MAX_CONTINUATION_BYTES,
            &max_cont as *const usize as *const c_void,
        )
    };
    if rc != GHOSTTY_SUCCESS {
        return Err(format!(
            "ghostty_snapshot_decoder_set(MAX_CONTINUATION_BYTES) failed: {}",
            rc
        ));
    }

    let retain_cont = true;
    let rc = unsafe {
        ghostty_snapshot_decoder_set(
            decoder.0,
            GHOSTTY_SNAPSHOT_DECODER_OPT_RETAIN_CONTINUATION,
            &retain_cont as *const bool as *const c_void,
        )
    };
    if rc != GHOSTTY_SUCCESS {
        return Err(format!(
            "ghostty_snapshot_decoder_set(RETAIN_CONTINUATION) failed: {}",
            rc
        ));
    }

    let kitty_limit: u64 = match profile {
        CapabilityProfile::Standard => 0,
        CapabilityProfile::Rich => DEFAULT_RICH_KITTY_IMAGE_LIMIT_BYTES,
    };
    let rc = unsafe {
        ghostty_snapshot_decoder_set(
            decoder.0,
            GHOSTTY_SNAPSHOT_DECODER_OPT_KITTY_IMAGE_STORAGE_LIMIT,
            &kitty_limit as *const u64 as *const c_void,
        )
    };
    if rc != GHOSTTY_SUCCESS && rc != GHOSTTY_UNSUPPORTED {
        return Err(format!(
            "ghostty_snapshot_decoder_set(KITTY_IMAGE_STORAGE_LIMIT) failed: {}",
            rc
        ));
    }

    let mut terminal: GhosttyTerminal = ptr::null_mut();
    let rc = unsafe { ghostty_snapshot_decoder_decode(decoder.0, &mut terminal) };
    drop(decoder);
    if rc != GHOSTTY_SUCCESS || terminal.is_null() {
        if !terminal.is_null() {
            unsafe {
                ghostty_terminal_free(terminal);
            }
        }
        return Err(format!("ghostty_snapshot_decoder_decode failed: {}", rc));
    }

    VtEngine::from_raw_terminal(
        terminal,
        scrollback_max_bytes,
        scrollback_max_lines,
        appearance,
        profile,
        None,
    )
}

const B64_ENCODE_TABLE: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Standard RFC 4648 Base64 encoder (with `=` padding, zero external dependencies).
pub fn base64_encode(data: &[u8]) -> String {
    if data.is_empty() {
        return String::new();
    }
    let out_len = data.len().div_ceil(3) * 4;
    let mut out = Vec::with_capacity(out_len);
    let mut chunks = data.chunks_exact(3);
    for chunk in &mut chunks {
        let n = ((chunk[0] as u32) << 16) | ((chunk[1] as u32) << 8) | (chunk[2] as u32);
        out.push(B64_ENCODE_TABLE[((n >> 18) & 0x3f) as usize]);
        out.push(B64_ENCODE_TABLE[((n >> 12) & 0x3f) as usize]);
        out.push(B64_ENCODE_TABLE[((n >> 6) & 0x3f) as usize]);
        out.push(B64_ENCODE_TABLE[(n & 0x3f) as usize]);
    }
    let rem = chunks.remainder();
    match rem.len() {
        1 => {
            let n = (rem[0] as u32) << 16;
            out.push(B64_ENCODE_TABLE[((n >> 18) & 0x3f) as usize]);
            out.push(B64_ENCODE_TABLE[((n >> 12) & 0x3f) as usize]);
            out.push(b'=');
            out.push(b'=');
        }
        2 => {
            let n = ((rem[0] as u32) << 16) | ((rem[1] as u32) << 8);
            out.push(B64_ENCODE_TABLE[((n >> 18) & 0x3f) as usize]);
            out.push(B64_ENCODE_TABLE[((n >> 12) & 0x3f) as usize]);
            out.push(B64_ENCODE_TABLE[((n >> 6) & 0x3f) as usize]);
            out.push(b'=');
        }
        _ => {}
    }
    // SAFETY: B64_ENCODE_TABLE and '=' are strictly ASCII.
    unsafe { String::from_utf8_unchecked(out) }
}

#[inline]
fn decode_b64_char(b: u8) -> Result<u8, String> {
    match b {
        b'A'..=b'Z' => Ok(b - b'A'),
        b'a'..=b'z' => Ok(b - b'a' + 26),
        b'0'..=b'9' => Ok(b - b'0' + 52),
        b'+' => Ok(62),
        b'/' => Ok(63),
        _ => Err(format!("invalid base64 byte: 0x{:02x}", b)),
    }
}

/// Strict standard RFC 4648 Base64 decoder (rejects whitespace, invalid chars,
/// mispositioned padding, wrong lengths, and non-canonical trailing padding bits).
pub fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    let bytes = input.as_bytes();
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if bytes.len() % 4 != 0 {
        return Err(format!(
            "invalid base64 length {}: must be a multiple of 4",
            bytes.len()
        ));
    }

    let num_quads = bytes.len() / 4;
    let mut out = Vec::with_capacity(num_quads * 3);

    for (idx, quad) in bytes.chunks_exact(4).enumerate() {
        let is_last = idx + 1 == num_quads;
        let a = quad[0];
        let b = quad[1];
        let c = quad[2];
        let d = quad[3];

        if a == b'=' || b == b'=' {
            return Err("invalid base64 padding position".into());
        }
        let v0 = decode_b64_char(a)?;
        let v1 = decode_b64_char(b)?;

        if c == b'=' {
            if !is_last || d != b'=' {
                return Err("invalid base64 padding".into());
            }
            if (v1 & 0x0f) != 0 {
                return Err("non-canonical base64 trailing bits".into());
            }
            out.push((v0 << 2) | (v1 >> 4));
        } else if d == b'=' {
            if !is_last {
                return Err("invalid base64 padding before end of input".into());
            }
            let v2 = decode_b64_char(c)?;
            if (v2 & 0x03) != 0 {
                return Err("non-canonical base64 trailing bits".into());
            }
            out.push((v0 << 2) | (v1 >> 4));
            out.push((v1 << 4) | (v2 >> 2));
        } else {
            let v2 = decode_b64_char(c)?;
            let v3 = decode_b64_char(d)?;
            out.push((v0 << 2) | (v1 >> 4));
            out.push((v1 << 4) | (v2 >> 2));
            out.push((v2 << 6) | v3);
        }
    }

    Ok(out)
}
