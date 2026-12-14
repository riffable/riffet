use crate::ffi::*;
use crate::vt::VtEngine;
use std::ffi::c_void;

struct ParsedKey {
    key: i32,
    mods: GhosttyMods,
    utf8: Option<String>,
    unshifted_cp: u32,
}

fn char_to_key(ch: char) -> (i32, u32) {
    let lower = ch.to_ascii_lowercase();
    let key = match lower {
        'a'..='z' => GHOSTTY_KEY_A + ((lower as u32 - 'a' as u32) as i32),
        '0'..='9' => GHOSTTY_KEY_DIGIT_0 + ((lower as u32 - '0' as u32) as i32),
        ' ' => GHOSTTY_KEY_SPACE,
        '-' | '_' => GHOSTTY_KEY_MINUS,
        '=' | '+' => GHOSTTY_KEY_EQUAL,
        '[' | '{' => GHOSTTY_KEY_BRACKET_LEFT,
        ']' | '}' => GHOSTTY_KEY_BRACKET_RIGHT,
        '\\' | '|' => GHOSTTY_KEY_BACKSLASH,
        ';' | ':' => GHOSTTY_KEY_SEMICOLON,
        '\'' | '"' => GHOSTTY_KEY_QUOTE,
        '`' | '~' => GHOSTTY_KEY_BACKQUOTE,
        ',' | '<' => GHOSTTY_KEY_COMMA,
        '.' | '>' => GHOSTTY_KEY_PERIOD,
        '/' | '?' => GHOSTTY_KEY_SLASH,
        _ => GHOSTTY_KEY_UNIDENTIFIED,
    };
    let unshifted = match ch {
        'A'..='Z' => lower as u32,
        '_' => '-' as u32,
        '+' => '=' as u32,
        '{' => '[' as u32,
        '}' => ']' as u32,
        '|' => '\\' as u32,
        ':' => ';' as u32,
        '"' => '\'' as u32,
        '~' => '`' as u32,
        '<' => ',' as u32,
        '>' => '.' as u32,
        '?' => '/' as u32,
        _ => ch as u32,
    };
    (key, unshifted)
}

fn parse_key_spec(spec: &str) -> Option<ParsedKey> {
    if spec.is_empty() {
        return None;
    }

    // Handle tmux-style modifier prefixes: C-, M-, S- (can be combined, e.g. C-M-x, S-Tab)
    let mut rest = spec;
    let mut mods: GhosttyMods = 0;
    loop {
        if let Some(after) = rest.strip_prefix("C-").or_else(|| rest.strip_prefix("Ctrl-")) {
            if !after.is_empty() {
                mods |= GHOSTTY_MODS_CTRL;
                rest = after;
                continue;
            }
        }
        if let Some(after) = rest
            .strip_prefix("M-")
            .or_else(|| rest.strip_prefix("Alt-"))
        {
            if !after.is_empty() {
                mods |= GHOSTTY_MODS_ALT;
                rest = after;
                continue;
            }
        }
        if let Some(after) = rest
            .strip_prefix("S-")
            .or_else(|| rest.strip_prefix("Shift-"))
        {
            if !after.is_empty() {
                mods |= GHOSTTY_MODS_SHIFT;
                rest = after;
                continue;
            }
        }
        break;
    }

    match rest {
        "Enter" | "Return" | "CR" => Some(ParsedKey {
            key: GHOSTTY_KEY_ENTER,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "Escape" | "Esc" => Some(ParsedKey {
            key: GHOSTTY_KEY_ESCAPE,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "Up" => Some(ParsedKey {
            key: GHOSTTY_KEY_ARROW_UP,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "Down" => Some(ParsedKey {
            key: GHOSTTY_KEY_ARROW_DOWN,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "Left" => Some(ParsedKey {
            key: GHOSTTY_KEY_ARROW_LEFT,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "Right" => Some(ParsedKey {
            key: GHOSTTY_KEY_ARROW_RIGHT,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "Tab" => Some(ParsedKey {
            key: GHOSTTY_KEY_TAB,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "BTab" => Some(ParsedKey {
            key: GHOSTTY_KEY_TAB,
            mods: mods | GHOSTTY_MODS_SHIFT,
            utf8: None,
            unshifted_cp: 0,
        }),
        "Space" => Some(ParsedKey {
            key: GHOSTTY_KEY_SPACE,
            mods,
            utf8: if mods == 0 {
                Some(" ".into())
            } else {
                None
            },
            unshifted_cp: ' ' as u32,
        }),
        "Home" => Some(ParsedKey {
            key: GHOSTTY_KEY_HOME,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "End" => Some(ParsedKey {
            key: GHOSTTY_KEY_END,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "PgUp" | "PageUp" | "PPage" => Some(ParsedKey {
            key: GHOSTTY_KEY_PAGE_UP,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "PgDn" | "PageDown" | "NPage" => Some(ParsedKey {
            key: GHOSTTY_KEY_PAGE_DOWN,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "BSpace" | "Backspace" => Some(ParsedKey {
            key: GHOSTTY_KEY_BACKSPACE,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "DC" | "Delete" | "Del" => Some(ParsedKey {
            key: GHOSTTY_KEY_DELETE,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "IC" | "Insert" | "Ins" => Some(ParsedKey {
            key: GHOSTTY_KEY_INSERT,
            mods,
            utf8: None,
            unshifted_cp: 0,
        }),
        "F1" => Some(ParsedKey { key: GHOSTTY_KEY_F1, mods, utf8: None, unshifted_cp: 0 }),
        "F2" => Some(ParsedKey { key: GHOSTTY_KEY_F1 + 1, mods, utf8: None, unshifted_cp: 0 }),
        "F3" => Some(ParsedKey { key: GHOSTTY_KEY_F1 + 2, mods, utf8: None, unshifted_cp: 0 }),
        "F4" => Some(ParsedKey { key: GHOSTTY_KEY_F1 + 3, mods, utf8: None, unshifted_cp: 0 }),
        "F5" => Some(ParsedKey { key: GHOSTTY_KEY_F1 + 4, mods, utf8: None, unshifted_cp: 0 }),
        "F6" => Some(ParsedKey { key: GHOSTTY_KEY_F1 + 5, mods, utf8: None, unshifted_cp: 0 }),
        "F7" => Some(ParsedKey { key: GHOSTTY_KEY_F1 + 6, mods, utf8: None, unshifted_cp: 0 }),
        "F8" => Some(ParsedKey { key: GHOSTTY_KEY_F1 + 7, mods, utf8: None, unshifted_cp: 0 }),
        "F9" => Some(ParsedKey { key: GHOSTTY_KEY_F1 + 8, mods, utf8: None, unshifted_cp: 0 }),
        "F10" => Some(ParsedKey { key: GHOSTTY_KEY_F1 + 9, mods, utf8: None, unshifted_cp: 0 }),
        "F11" => Some(ParsedKey { key: GHOSTTY_KEY_F1 + 10, mods, utf8: None, unshifted_cp: 0 }),
        "F12" => Some(ParsedKey { key: GHOSTTY_KEY_F1 + 11, mods, utf8: None, unshifted_cp: 0 }),
        _ => {
            let mut chars = rest.chars();
            let first = chars.next()?;
            if chars.next().is_none() {
                let (key, unshifted_cp) = char_to_key(first);
                let mut eff_mods = mods;
                if first.is_ascii_uppercase() && (mods & GHOSTTY_MODS_CTRL) == 0 {
                    eff_mods |= GHOSTTY_MODS_SHIFT;
                }
                let utf8 = if (mods & (GHOSTTY_MODS_CTRL | GHOSTTY_MODS_ALT)) == 0 {
                    Some(rest.to_string())
                } else {
                    Some(first.to_ascii_lowercase().to_string())
                };
                Some(ParsedKey {
                    key,
                    mods: eff_mods,
                    utf8,
                    unshifted_cp,
                })
            } else {
                None
            }
        }
    }
}

/// Returns `true` if `spec` is a recognized named terminal key, valid modifier chord
/// (e.g. `C-c`, `S-Tab`, `M-x`), or single character — and `false` for empty strings or
/// arbitrary multi-character plaintext literals that `encode_key` forwards as raw UTF-8 bytes.
pub fn is_known_key_spec(spec: &str) -> bool {
    parse_key_spec(spec).is_some()
}

/// Encode a single tmux/riffet key name (or literal text) using `ghostty_key_encoder`
/// synchronized with the terminal's live DECCKM / Kitty / modifyOtherKeys modes.
pub fn encode_key(vt: &mut VtEngine, spec: &str) -> Result<Vec<u8>, String> {
    if spec.is_empty() {
        return Ok(Vec::new());
    }

    let Some(parsed) = parse_key_spec(spec) else {
        // Multi-character literal string: send raw UTF-8 bytes directly
        return Ok(spec.as_bytes().to_vec());
    };

    // Special C0 control characters not mapped to a physical ASCII letter key (C-@, C-^, C-_)
    if parsed.key == GHOSTTY_KEY_UNIDENTIFIED && (parsed.mods & GHOSTTY_MODS_CTRL) != 0 {
        if let Some(ch) = spec.chars().last() {
            let ctrl_byte = match ch {
                '@' | '2' => Some(0x00u8),
                '^' | '6' => Some(0x1eu8),
                '_' => Some(0x1fu8),
                _ => None,
            };
            if let Some(b) = ctrl_byte {
                let mut out = Vec::with_capacity(2);
                if (parsed.mods & GHOSTTY_MODS_ALT) != 0 {
                    out.push(0x1b);
                }
                out.push(b);
                return Ok(out);
            }
        }
    }

    // Legacy C0 compatibility for C-i (TAB), C-m (CR), and C-[ (ESC) when Kitty keyboard
    // disambiguation is disabled: libghostty-vt emits fixterms CSI u for these three, whereas
    // traditional shells & tmux callers expect C0 bytes unless the app opts into Kitty protocol.
    if vt.kitty_keyboard_flags() == 0
        && (parsed.mods & GHOSTTY_MODS_CTRL) != 0
        && (parsed.mods & GHOSTTY_MODS_SHIFT) == 0
    {
        let legacy_c0 = match parsed.key {
            k if k == GHOSTTY_KEY_A + ('i' as i32 - 'a' as i32) => Some(0x09u8),
            k if k == GHOSTTY_KEY_A + ('m' as i32 - 'a' as i32) => Some(0x0du8),
            k if k == GHOSTTY_KEY_BRACKET_LEFT => Some(0x1bu8),
            _ => None,
        };
        if let Some(b) = legacy_c0 {
            let mut out = Vec::with_capacity(2);
            if (parsed.mods & GHOSTTY_MODS_ALT) != 0 {
                out.push(0x1b);
            }
            out.push(b);
            return Ok(out);
        }
    }

    // If it's a pure unmodified printable literal and key is unidentified (e.g. non-ASCII UTF-8 char)
    if parsed.key == GHOSTTY_KEY_UNIDENTIFIED && parsed.mods == 0 {
        return Ok(spec.as_bytes().to_vec());
    }

    unsafe {
        let rc = ghostty_key_encoder_set_from_terminal(vt.key_encoder, vt.terminal);
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_key_encoder_set_from_terminal failed: {}", rc));
        }
        // `set_from_terminal` resets `macos_option_as_alt` to FALSE; re-enable so M-* emits ESC-prefix on macOS.
        let opt_alt: i32 = GHOSTTY_OPTION_AS_ALT_TRUE;
        let _ = ghostty_key_encoder_set(
            vt.key_encoder,
            GHOSTTY_KEY_ENCODER_OPT_MACOS_OPTION_AS_ALT,
            &opt_alt as *const i32 as *const c_void,
        );

        ghostty_key_event_set_action(vt.key_event, GHOSTTY_KEY_ACTION_PRESS);
        ghostty_key_event_set_key(vt.key_event, parsed.key);
        ghostty_key_event_set_mods(vt.key_event, parsed.mods);
        // For unmodified shifted printable characters (e.g. "A", "!"), Shift was consumed
        // to produce the UTF-8 character; for functional keys (e.g. S-Tab, S-Up) do not consume Shift.
        let consumed = if parsed.utf8.is_some()
            && (parsed.mods & (GHOSTTY_MODS_CTRL | GHOSTTY_MODS_ALT)) == 0
        {
            parsed.mods & GHOSTTY_MODS_SHIFT
        } else {
            0
        };
        ghostty_key_event_set_consumed_mods(vt.key_event, consumed);
        ghostty_key_event_set_unshifted_codepoint(vt.key_event, parsed.unshifted_cp);

        let utf8_bytes = parsed.utf8.as_deref().unwrap_or("").as_bytes();
        let gstr = GhosttyString {
            ptr: if utf8_bytes.is_empty() {
                std::ptr::null()
            } else {
                utf8_bytes.as_ptr()
            },
            len: utf8_bytes.len(),
        };
        ghostty_key_event_set_utf8(vt.key_event, gstr);

        let mut buf = [0u8; 64];
        let mut written: usize = 0;
        let enc_rc = ghostty_key_encoder_encode(
            vt.key_encoder,
            vt.key_event,
            buf.as_mut_ptr(),
            buf.len(),
            &mut written,
        );
        if enc_rc == GHOSTTY_SUCCESS && written > 0 {
            return Ok(buf[..written].to_vec());
        }
        if enc_rc == GHOSTTY_OUT_OF_SPACE && written > 0 {
            let mut dyn_buf = vec![0u8; written];
            let mut w2: usize = 0;
            let rc2 = ghostty_key_encoder_encode(
                vt.key_encoder,
                vt.key_event,
                dyn_buf.as_mut_ptr(),
                dyn_buf.len(),
                &mut w2,
            );
            if rc2 == GHOSTTY_SUCCESS {
                dyn_buf.truncate(w2);
                return Ok(dyn_buf);
            }
        }
    }

    // Fallback for plain literal characters if encoder returned 0 bytes
    if parsed.mods == 0 {
        return Ok(spec.as_bytes().to_vec());
    }
    if (parsed.mods & GHOSTTY_MODS_ALT) != 0 && (parsed.mods & GHOSTTY_MODS_CTRL) == 0 {
        if let Some(ref s) = parsed.utf8 {
            let mut out = Vec::with_capacity(1 + s.len());
            out.push(0x1b);
            out.extend_from_slice(s.as_bytes());
            return Ok(out);
        }
    }
    Ok(Vec::new())
}

pub fn encode_keys(vt: &mut VtEngine, keys: &[String]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    for k in keys {
        let encoded = encode_key(vt, k)?;
        out.extend_from_slice(&encoded);
    }
    Ok(out)
}
