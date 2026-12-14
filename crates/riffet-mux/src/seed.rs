use crate::ffi::*;
use crate::vt::{VtEngine, DEFAULT_CONTINUATION_MAX_BYTES};

pub struct SeedResult {
    pub bytes: Vec<u8>,
    pub in_ground: bool,
    pub continuation_overflow: bool,
}

/// Build a deterministic replay seed stream bringing a fresh VT emulator of the same
/// `(cols, rows)` to the exact state of `vt` without mutating or cloning `vt`.
///
/// Invariants:
/// - Never emits ED2 (`ESC[2J`), so scrollback is preserved cleanly.
/// - Single range export `[recent max_scrollback_rows .. active bottom_right]` on primary.
/// - Safe row breaks with SGR reset (`ESC[0m\r\n` emitted by PageFormatter).
/// - Never restores `?2026h` (synchronized output), `?2048h` (in-band size reports), or full default `PALETTE`.
/// - In alternate screen (`47` / `1047` / `1049`): exports hidden primary + scrollback
///   via our minimal read-only patch, parks saved cursor, switches with the exact active
///   alt mode, resets SGR/DECSCA/G0-G3/GL/GR, then exports alt content, safe modes,
///   scrolling region, cursor, pen, charsets, and keyboard flags.
/// - When `VT_GROUND == false`, appends retained continuation bytes at the very end so
///   subsequent `seq + 1` bytes finish any in-flight UTF-8 / CSI / OSC / DCS sequence,
///   and reports `in_ground: false` in `SeedResult`.
pub fn build_seed_with_meta(
    vt: &VtEngine,
    max_scrollback_rows: usize,
) -> Result<SeedResult, String> {
    let state = vt.screen_state()?;
    let active_alt = state.active_alt_mode != 0;

    let mut out = Vec::with_capacity(8192);
    // Full reset (RIS): clean grid, default modes, cursor at (0, 0), no ED2.
    out.extend_from_slice(b"\x1bc");

    if !active_alt {
        let opts = RiffetGhosttyFormatScreenOpts {
            screen: GHOSTTY_TERMINAL_SCREEN_PRIMARY,
            max_scrollback_rows,
            emit: GHOSTTY_FORMATTER_FORMAT_VT,
            unwrap: false,
            trim: false,
            extras: GHOSTTY_FORMATTER_SCREEN_EXTRAS_ALL,
            include_content: true,
            include_safe_modes: true,
            include_scrolling_region: true,
            include_keyboard: true,
            include_pwd: true,
            include_tabstops: true,
            park_saved_cursor: state.primary_has_saved_cursor,
            emit_decsc: true,
        };
        let chunk = vt.format_screen(&opts)?;
        out.extend_from_slice(&chunk);
    } else {
        let alt_mode = state.active_alt_mode;

        // 1. Read-only export of hidden primary screen + up to `max_scrollback_rows` history.
        let primary_opts = if alt_mode == 1049 && state.primary_has_saved_cursor {
            // Park cursor + style + charset at primary.saved_cursor so the immediately
            // following `ESC[?1049h` saves that exact cursor onto primary.saved_cursor.
            RiffetGhosttyFormatScreenOpts {
                screen: GHOSTTY_TERMINAL_SCREEN_PRIMARY,
                max_scrollback_rows,
                emit: GHOSTTY_FORMATTER_FORMAT_VT,
                unwrap: false,
                trim: false,
                extras: 0,
                include_content: true,
                include_safe_modes: false,
                include_scrolling_region: false,
                include_keyboard: false,
                include_pwd: false,
                include_tabstops: true,
                park_saved_cursor: true,
                emit_decsc: false,
            }
        } else if alt_mode == 1049 {
            RiffetGhosttyFormatScreenOpts {
                screen: GHOSTTY_TERMINAL_SCREEN_PRIMARY,
                max_scrollback_rows,
                emit: GHOSTTY_FORMATTER_FORMAT_VT,
                unwrap: false,
                trim: false,
                extras: GHOSTTY_FORMATTER_EXTRA_CURSOR | GHOSTTY_FORMATTER_EXTRA_STYLE,
                include_content: true,
                include_safe_modes: false,
                include_scrolling_region: false,
                include_keyboard: false,
                include_pwd: false,
                include_tabstops: true,
                park_saved_cursor: false,
                emit_decsc: false,
            }
        } else {
            // Modes 47 / 1047: preserve any explicit DECSC on primary, then park primary cursor.
            RiffetGhosttyFormatScreenOpts {
                screen: GHOSTTY_TERMINAL_SCREEN_PRIMARY,
                max_scrollback_rows,
                emit: GHOSTTY_FORMATTER_FORMAT_VT,
                unwrap: false,
                trim: false,
                extras: GHOSTTY_FORMATTER_EXTRA_CURSOR | GHOSTTY_FORMATTER_EXTRA_STYLE,
                include_content: true,
                include_safe_modes: false,
                include_scrolling_region: false,
                include_keyboard: false,
                include_pwd: false,
                include_tabstops: true,
                park_saved_cursor: state.primary_has_saved_cursor,
                emit_decsc: true,
            }
        };
        let primary_chunk = vt.format_screen(&primary_opts)?;
        out.extend_from_slice(&primary_chunk);

        // 2. Switch to alternate screen with the real active alt mode, then reset SGR,
        //    DECSCA, G0-G3, GL (SI), GR (LS2R), and home cursor so alternate screen
        //    content starts cleanly at (0, 0).
        out.extend_from_slice(
            format!("\x1b[?{}h\x1b[0m\x1b[0\"q\x1b(B\x1b)B\x1b*B\x1b+B\x0f\x1b}}\x1b[H", alt_mode)
                .as_bytes(),
        );

        // 3. Export alternate screen content, safe modes, scroll region, cursor, pen, charsets & keyboard.
        let alt_opts = RiffetGhosttyFormatScreenOpts {
            screen: GHOSTTY_TERMINAL_SCREEN_ALTERNATE,
            max_scrollback_rows: 0,
            emit: GHOSTTY_FORMATTER_FORMAT_VT,
            unwrap: false,
            trim: false,
            extras: GHOSTTY_FORMATTER_SCREEN_EXTRAS_ALL,
            include_content: true,
            include_safe_modes: true,
            include_scrolling_region: true,
            include_keyboard: true,
            include_pwd: true,
            include_tabstops: false,
            park_saved_cursor: state.alt_has_saved_cursor,
            emit_decsc: true,
        };
        let alt_chunk = vt.format_screen(&alt_opts)?;
        out.extend_from_slice(&alt_chunk);
    }

    // Restore non-default cursor shape (DECSCUSR: 2 = default steady block)
    if state.cursor_style_code != 0 && state.cursor_style_code != 2 {
        out.extend_from_slice(format!("\x1b[{} q", state.cursor_style_code).as_bytes());
    }

    // Preserve title if set (does not alter cells or cursor)
    let title = vt.title();
    if !title.is_empty() {
        out.extend_from_slice(b"\x1b]2;");
        let mut utf8_buf = [0u8; 4];
        for ch in title.chars() {
            let cp = ch as u32;
            if cp >= 0x20 && cp != 0x7f && !(0x80..=0x9f).contains(&cp) {
                out.extend_from_slice(ch.encode_utf8(&mut utf8_buf).as_bytes());
            }
        }
        out.extend_from_slice(b"\x1b\\");
    }

    // Half-sequence continuation: if VT parser is mid UTF-8 / CSI / OSC / DCS,
    // append the exact retained bytes so seq + 1 completes cleanly.
    // When continuation tracking overflows or is unavailable, do not append
    // truncated/corrupt bytes and report `continuation_overflow: true`.
    let in_ground = vt.is_vt_ground();
    let mut continuation_overflow = false;
    if !in_ground {
        match vt.try_continuation_bytes() {
            Ok(cont) if !cont.is_empty() && cont.len() <= DEFAULT_CONTINUATION_MAX_BYTES => {
                out.extend_from_slice(&cont);
            }
            _ => {
                continuation_overflow = true;
            }
        }
    }

    Ok(SeedResult {
        bytes: out,
        in_ground,
        continuation_overflow,
    })
}

pub fn build_seed(vt: &VtEngine, max_scrollback_rows: usize) -> Result<Vec<u8>, String> {
    Ok(build_seed_with_meta(vt, max_scrollback_rows)?.bytes)
}
