use crate::ffi::*;
use crate::vt::VtEngine;
use serde::Deserialize;
use std::ffi::c_void;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MouseInput {
    pub action: String,
    pub button: Option<String>,
    pub x: f32,
    pub y: f32,
    #[serde(default)]
    pub shift: bool,
    #[serde(default)]
    pub ctrl: bool,
    #[serde(default)]
    pub alt: bool,
    #[serde(default)]
    pub super_key: bool,
    #[serde(default)]
    pub any_button_pressed: bool,
}

fn map_action(action: &str) -> Result<GhosttyMouseAction, String> {
    match action {
        "press" => Ok(GHOSTTY_MOUSE_ACTION_PRESS),
        "release" => Ok(GHOSTTY_MOUSE_ACTION_RELEASE),
        "motion" => Ok(GHOSTTY_MOUSE_ACTION_MOTION),
        other => Err(format!("unknown mouse action: {}", other)),
    }
}

fn map_button(button: Option<&str>) -> Result<Option<GhosttyMouseButton>, String> {
    match button {
        None | Some("") | Some("none") => Ok(None),
        Some("left") => Ok(Some(GHOSTTY_MOUSE_BUTTON_LEFT)),
        Some("right") => Ok(Some(GHOSTTY_MOUSE_BUTTON_RIGHT)),
        Some("middle") => Ok(Some(GHOSTTY_MOUSE_BUTTON_MIDDLE)),
        Some("four") => Ok(Some(GHOSTTY_MOUSE_BUTTON_FOUR)),
        Some("five") => Ok(Some(GHOSTTY_MOUSE_BUTTON_FIVE)),
        Some("six") => Ok(Some(GHOSTTY_MOUSE_BUTTON_SIX)),
        Some("seven") => Ok(Some(GHOSTTY_MOUSE_BUTTON_SEVEN)),
        Some("eight") => Ok(Some(GHOSTTY_MOUSE_BUTTON_EIGHT)),
        Some("nine") => Ok(Some(GHOSTTY_MOUSE_BUTTON_NINE)),
        Some("ten") => Ok(Some(GHOSTTY_MOUSE_BUTTON_TEN)),
        Some("eleven") => Ok(Some(GHOSTTY_MOUSE_BUTTON_ELEVEN)),
        Some(other) => Err(format!("unknown mouse button: {}", other)),
    }
}

pub fn encode_mouse(vt: &mut VtEngine, input: &MouseInput) -> Result<Vec<u8>, String> {
    if !input.x.is_finite() || !input.y.is_finite() {
        return Err("mouse coordinates must be finite".into());
    }
    let action = map_action(&input.action)?;
    let button = map_button(input.button.as_deref())?;

    let mut mods: GhosttyMods = 0;
    if input.shift {
        mods |= GHOSTTY_MODS_SHIFT;
    }
    if input.ctrl {
        mods |= GHOSTTY_MODS_CTRL;
    }
    if input.alt {
        mods |= GHOSTTY_MODS_ALT;
    }
    if input.super_key {
        mods |= GHOSTTY_MODS_SUPER;
    }

    let cell_width = vt.cell_width_px().max(1);
    let cell_height = vt.cell_height_px().max(1);
    let cols = vt.cols().max(1) as u32;
    let rows = vt.rows().max(1) as u32;
    let size = GhosttyMouseEncoderSize {
        size: std::mem::size_of::<GhosttyMouseEncoderSize>(),
        screen_width: cols.saturating_mul(cell_width),
        screen_height: rows.saturating_mul(cell_height),
        cell_width,
        cell_height,
        padding_top: 0,
        padding_bottom: 0,
        padding_right: 0,
        padding_left: 0,
    };
    let any_pressed = input.any_button_pressed;
    let track_last_cell = true;
    // Clamp finite coordinates well inside libghostty-vt's u16 cell-index and i32 pixel limits
    // (`x / cell_width <= 65535` and `|coord| <= 1_000_000`) to avoid Zig `@intFromFloat` panics.
    let max_x = (65535.0_f32 * (cell_width as f32)).min(1_000_000.0);
    let max_y = (65535.0_f32 * (cell_height as f32)).min(1_000_000.0);
    let position = GhosttyMousePosition {
        x: input.x.clamp(-65535.0, max_x),
        y: input.y.clamp(-65535.0, max_y),
    };

    unsafe {
        let rc = ghostty_mouse_encoder_set_from_terminal(vt.mouse_encoder, vt.terminal);
        if rc != GHOSTTY_SUCCESS {
            return Err(format!(
                "ghostty_mouse_encoder_set_from_terminal failed: {}",
                rc
            ));
        }
        let rc = ghostty_mouse_encoder_set(
            vt.mouse_encoder,
            GHOSTTY_MOUSE_ENCODER_OPT_SIZE,
            &size as *const GhosttyMouseEncoderSize as *const c_void,
        );
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_mouse_encoder_set(SIZE) failed: {}", rc));
        }
        let rc = ghostty_mouse_encoder_set(
            vt.mouse_encoder,
            GHOSTTY_MOUSE_ENCODER_OPT_ANY_BUTTON_PRESSED,
            &any_pressed as *const bool as *const c_void,
        );
        if rc != GHOSTTY_SUCCESS {
            return Err(format!(
                "ghostty_mouse_encoder_set(ANY_BUTTON_PRESSED) failed: {}",
                rc
            ));
        }
        let rc = ghostty_mouse_encoder_set(
            vt.mouse_encoder,
            GHOSTTY_MOUSE_ENCODER_OPT_TRACK_LAST_CELL,
            &track_last_cell as *const bool as *const c_void,
        );
        if rc != GHOSTTY_SUCCESS {
            return Err(format!(
                "ghostty_mouse_encoder_set(TRACK_LAST_CELL) failed: {}",
                rc
            ));
        }

        let rc = ghostty_mouse_event_set_action(vt.mouse_event, action);
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_mouse_event_set_action failed: {}", rc));
        }
        let rc = match button {
            Some(b) => ghostty_mouse_event_set_button(vt.mouse_event, b),
            None => ghostty_mouse_event_clear_button(vt.mouse_event),
        };
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_mouse_event button update failed: {}", rc));
        }
        let rc = ghostty_mouse_event_set_mods(vt.mouse_event, mods);
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_mouse_event_set_mods failed: {}", rc));
        }
        let rc = ghostty_mouse_event_set_position(vt.mouse_event, position);
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_mouse_event_set_position failed: {}", rc));
        }

        let mut buf = [0u8; 128];
        let mut written: usize = 0;
        let rc = ghostty_mouse_encoder_encode(
            vt.mouse_encoder,
            vt.mouse_event,
            buf.as_mut_ptr(),
            buf.len(),
            &mut written,
        );
        if rc == GHOSTTY_SUCCESS {
            return Ok(buf[..written].to_vec());
        }
        if rc == GHOSTTY_OUT_OF_SPACE && written > 0 {
            let mut dyn_buf = vec![0u8; written];
            let mut written2: usize = 0;
            let rc2 = ghostty_mouse_encoder_encode(
                vt.mouse_encoder,
                vt.mouse_event,
                dyn_buf.as_mut_ptr(),
                dyn_buf.len(),
                &mut written2,
            );
            if rc2 == GHOSTTY_SUCCESS {
                dyn_buf.truncate(written2);
                return Ok(dyn_buf);
            }
            return Err(format!("ghostty_mouse_encoder_encode retry failed: {}", rc2));
        }
        Err(format!("ghostty_mouse_encoder_encode failed: {}", rc))
    }
}
