use crate::ffi::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::ffi::c_void;
use std::pin::Pin;
use std::ptr;

pub const DEFAULT_SCROLLBACK_MAX_BYTES: usize = 16 * 1024 * 1024;
pub const DEFAULT_SCROLLBACK_MAX_LINES: usize = 10_000;
pub const DEFAULT_CONTINUATION_MAX_BYTES: usize = 4096;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandMarkEvent {
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_kind: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy)]
pub struct AppearanceConfig {
    pub fg: GhosttyColorRgb,
    pub bg: GhosttyColorRgb,
    pub dark: bool,
}

impl Default for AppearanceConfig {
    fn default() -> Self {
        Self {
            fg: GhosttyColorRgb {
                r: 0xe5,
                g: 0xe7,
                b: 0xeb,
            },
            bg: GhosttyColorRgb {
                r: 0x0b,
                g: 0x0e,
                b: 0x14,
            },
            dark: true,
        }
    }
}

pub struct VtCallbacks {
    pub cols: u16,
    pub rows: u16,
    pub cell_width_px: u32,
    pub cell_height_px: u32,
    pub dark_scheme: bool,
    pub pty_replies: Vec<Vec<u8>>,
    pub paste_capture: Option<Vec<u8>>,
    pub title_dirty: bool,
    pub pwd_dirty: bool,
    pub sync_active: bool,
    pub sync_frame_closed: bool,
    pub command_marks: Vec<CommandMarkEvent>,
}

const XTVERSION_BYTES: &[u8] = b"riffet-mux 0.1.0";

extern "C" fn on_write_pty(
    _terminal: GhosttyTerminal,
    userdata: *mut c_void,
    data: *const u8,
    len: usize,
) {
    if userdata.is_null() || data.is_null() || len == 0 {
        return;
    }
    unsafe {
        let cb = &mut *(userdata as *mut VtCallbacks);
        let slice = std::slice::from_raw_parts(data, len);
        if let Some(ref mut capture) = cb.paste_capture {
            capture.extend_from_slice(slice);
        } else {
            cb.pty_replies.push(slice.to_vec());
        }
    }
}

extern "C" fn on_xtversion(_terminal: GhosttyTerminal, _userdata: *mut c_void) -> GhosttyString {
    GhosttyString {
        ptr: XTVERSION_BYTES.as_ptr(),
        len: XTVERSION_BYTES.len(),
    }
}

extern "C" fn on_title_changed(_terminal: GhosttyTerminal, userdata: *mut c_void) {
    if userdata.is_null() {
        return;
    }
    unsafe {
        (*(userdata as *mut VtCallbacks)).title_dirty = true;
    }
}

extern "C" fn on_pwd_changed(_terminal: GhosttyTerminal, userdata: *mut c_void) {
    if userdata.is_null() {
        return;
    }
    unsafe {
        (*(userdata as *mut VtCallbacks)).pwd_dirty = true;
    }
}

extern "C" fn on_size(
    _terminal: GhosttyTerminal,
    userdata: *mut c_void,
    out_size: *mut GhosttySizeReportSize,
) -> bool {
    if userdata.is_null() || out_size.is_null() {
        return false;
    }
    unsafe {
        let cb = &*(userdata as *const VtCallbacks);
        (*out_size).rows = cb.rows;
        (*out_size).columns = cb.cols;
        (*out_size).cell_width = cb.cell_width_px;
        (*out_size).cell_height = cb.cell_height_px;
    }
    true
}

extern "C" fn on_color_scheme(
    _terminal: GhosttyTerminal,
    userdata: *mut c_void,
    out_scheme: *mut i32,
) -> bool {
    if userdata.is_null() || out_scheme.is_null() {
        return false;
    }
    unsafe {
        let cb = &*(userdata as *const VtCallbacks);
        *out_scheme = if cb.dark_scheme {
            GHOSTTY_COLOR_SCHEME_DARK
        } else {
            GHOSTTY_COLOR_SCHEME_LIGHT
        };
    }
    true
}

extern "C" fn on_device_attributes(
    _terminal: GhosttyTerminal,
    _userdata: *mut c_void,
    out_attrs: *mut GhosttyDeviceAttributes,
) -> bool {
    if out_attrs.is_null() {
        return false;
    }
    // 3-client capability intersection profile (xterm.js / SwiftTerm / Termux):
    // VT220 conformance with ANSI color only (no Kitty graphics, no Sixel).
    unsafe {
        (*out_attrs).primary.conformance_level = GHOSTTY_DA_CONFORMANCE_VT220;
        (*out_attrs).primary.features[0] = GHOSTTY_DA_FEATURE_ANSI_COLOR;
        (*out_attrs).primary.num_features = 1;
        (*out_attrs).secondary.device_type = GHOSTTY_DA_DEVICE_TYPE_VT220;
        (*out_attrs).secondary.firmware_version = 10;
        (*out_attrs).secondary.rom_cartridge = 0;
        (*out_attrs).tertiary.unit_id = 0;
    }
    true
}

extern "C" fn on_render_hold(_terminal: GhosttyTerminal, userdata: *mut c_void, held: bool) {
    if userdata.is_null() {
        return;
    }
    unsafe {
        let cb = &mut *(userdata as *mut VtCallbacks);
        let was_active = cb.sync_active;
        cb.sync_active = held;
        if was_active && !held {
            cb.sync_frame_closed = true;
        }
    }
}

extern "C" fn on_semantic_prompt(
    _terminal: GhosttyTerminal,
    userdata: *mut c_void,
    event: *const GhosttyTerminalSemanticPrompt,
) {
    if userdata.is_null() || event.is_null() {
        return;
    }
    unsafe {
        let cb = &mut *(userdata as *mut VtCallbacks);
        let ev = &*event;
        let kind = match ev.kind {
            GHOSTTY_SEMANTIC_PROMPT_PROMPT_START => "A",
            GHOSTTY_SEMANTIC_PROMPT_INPUT_START => "B",
            GHOSTTY_SEMANTIC_PROMPT_OUTPUT_START => "C",
            GHOSTTY_SEMANTIC_PROMPT_COMMAND_END => "D",
            _ => return,
        };
        let prompt_kind = if ev.kind == GHOSTTY_SEMANTIC_PROMPT_PROMPT_START {
            Some(match ev.prompt_kind {
                1 => "right",
                2 => "continuation",
                3 => "secondary",
                _ => "primary",
            })
        } else {
            None
        };
        let exit_code = if ev.has_exit_code {
            Some(ev.exit_code)
        } else {
            None
        };
        let command = if !ev.command.ptr.is_null() && ev.command.len > 0 {
            let s = std::slice::from_raw_parts(ev.command.ptr, ev.command.len);
            Some(String::from_utf8_lossy(s).into_owned())
        } else {
            None
        };
        let error = if !ev.error.ptr.is_null() && ev.error.len > 0 {
            let s = std::slice::from_raw_parts(ev.error.ptr, ev.error.len);
            Some(String::from_utf8_lossy(s).into_owned())
        } else {
            None
        };
        cb.command_marks.push(CommandMarkEvent {
            kind,
            prompt_kind,
            exit_code,
            command,
            error,
        });
    }
}

extern "C" fn on_reset(_terminal: GhosttyTerminal, userdata: *mut c_void) {
    if userdata.is_null() {
        return;
    }
    unsafe {
        let cb = &mut *(userdata as *mut VtCallbacks);
        cb.sync_active = false;
        cb.title_dirty = true;
        cb.pwd_dirty = true;
    }
}

pub struct VtEngine {
    pub terminal: GhosttyTerminal,
    pub render_state: GhosttyRenderState,
    pub row_iter: GhosttyRenderStateRowIterator,
    pub row_cells: GhosttyRenderStateRowCells,
    pub key_encoder: GhosttyKeyEncoder,
    pub key_event: GhosttyKeyEvent,
    pub callbacks: Pin<Box<VtCallbacks>>,
}

impl VtEngine {
    pub fn new(
        cols: u16,
        rows: u16,
        scrollback_max_bytes: usize,
        scrollback_max_lines: usize,
        appearance: AppearanceConfig,
    ) -> Result<Self, String> {
        let cols = cols.max(1);
        let rows = rows.max(1);
        let mut terminal: GhosttyTerminal = ptr::null_mut();
        let rc = unsafe { ghostty_terminal_new(ptr::null(), &mut terminal, cols, rows) };
        if rc != GHOSTTY_SUCCESS || terminal.is_null() {
            return Err(format!("ghostty_terminal_new failed: {}", rc));
        }

        let mut render_state: GhosttyRenderState = ptr::null_mut();
        let mut row_iter: GhosttyRenderStateRowIterator = ptr::null_mut();
        let mut row_cells: GhosttyRenderStateRowCells = ptr::null_mut();
        let mut key_encoder: GhosttyKeyEncoder = ptr::null_mut();
        let mut key_event: GhosttyKeyEvent = ptr::null_mut();

        unsafe {
            let init_ok = ghostty_render_state_new(ptr::null(), &mut render_state)
                == GHOSTTY_SUCCESS
                && ghostty_render_state_row_iterator_new(ptr::null(), &mut row_iter)
                    == GHOSTTY_SUCCESS
                && ghostty_render_state_row_cells_new(ptr::null(), &mut row_cells)
                    == GHOSTTY_SUCCESS
                && ghostty_key_encoder_new(ptr::null(), &mut key_encoder) == GHOSTTY_SUCCESS
                && ghostty_key_event_new(ptr::null(), &mut key_event) == GHOSTTY_SUCCESS;
            if !init_ok {
                if !key_event.is_null() {
                    ghostty_key_event_free(key_event);
                }
                if !key_encoder.is_null() {
                    ghostty_key_encoder_free(key_encoder);
                }
                if !row_cells.is_null() {
                    ghostty_render_state_row_cells_free(row_cells);
                }
                if !row_iter.is_null() {
                    ghostty_render_state_row_iterator_free(row_iter);
                }
                if !render_state.is_null() {
                    ghostty_render_state_free(render_state);
                }
                ghostty_terminal_free(terminal);
                return Err("failed to initialize libghostty-vt helper objects".into());
            }
        }

        let callbacks = Box::pin(VtCallbacks {
            cols,
            rows,
            cell_width_px: 8,
            cell_height_px: 16,
            dark_scheme: appearance.dark,
            pty_replies: Vec::new(),
            paste_capture: None,
            title_dirty: false,
            pwd_dirty: false,
            sync_active: false,
            sync_frame_closed: false,
            command_marks: Vec::new(),
        });

        let mut engine = Self {
            terminal,
            render_state,
            row_iter,
            row_cells,
            key_encoder,
            key_event,
            callbacks,
        };

        engine.configure(scrollback_max_bytes, scrollback_max_lines, appearance)?;
        Ok(engine)
    }

    fn configure(
        &mut self,
        scrollback_max_bytes: usize,
        scrollback_max_lines: usize,
        appearance: AppearanceConfig,
    ) -> Result<(), String> {
        let cb_ptr = (&mut *self.callbacks as *mut VtCallbacks) as *const c_void;
        unsafe {
            // Stable userdata pointer + callbacks
            ghostty_terminal_set(self.terminal, GHOSTTY_TERMINAL_OPT_USERDATA, cb_ptr);
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_WRITE_PTY,
                on_write_pty as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_XTVERSION,
                on_xtversion as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_TITLE_CHANGED,
                on_title_changed as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_PWD_CHANGED,
                on_pwd_changed as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_SIZE,
                on_size as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_COLOR_SCHEME,
                on_color_scheme as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_DEVICE_ATTRIBUTES,
                on_device_attributes as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_RENDER_HOLD,
                on_render_hold as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_SEMANTIC_PROMPT,
                on_semantic_prompt as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_RESET,
                on_reset as *const c_void,
            );

            // Explicit scrollback byte & line limits (never rely on 10,000-byte default)
            let max_bytes = scrollback_max_bytes;
            let max_lines = scrollback_max_lines;
            let cont_bytes = DEFAULT_CONTINUATION_MAX_BYTES;
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES,
                &max_bytes as *const usize as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_LINES,
                &max_lines as *const usize as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_CONTINUATION_MAX_BYTES,
                &cont_bytes as *const usize as *const c_void,
            );

            // 3-client capability intersection profile: disable Kitty graphics & glyph APC
            let zero_u64: u64 = 0;
            let false_bool = false;
            let _ = ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_KITTY_IMAGE_STORAGE_LIMIT,
                &zero_u64 as *const u64 as *const c_void,
            );
            let _ = ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_GLYPH_PROTOCOL,
                &false_bool as *const bool as *const c_void,
            );

            // Terminfo name for XTGETTCAP TN
            let tn = b"xterm-256color";
            let tn_str = GhosttyString {
                ptr: tn.as_ptr(),
                len: tn.len(),
            };
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_TERMINFO_NAME,
                &tn_str as *const GhosttyString as *const c_void,
            );

            // Initial cell pixel size
            let _ = ghostty_terminal_resize(
                self.terminal,
                self.callbacks.cols,
                self.callbacks.rows,
                self.callbacks.cell_width_px,
                self.callbacks.cell_height_px,
            );
        }

        self.set_appearance(Some(appearance.fg), Some(appearance.bg), Some(appearance.dark));
        Ok(())
    }

    pub fn set_appearance(
        &mut self,
        fg: Option<GhosttyColorRgb>,
        bg: Option<GhosttyColorRgb>,
        dark: Option<bool>,
    ) {
        unsafe {
            if let Some(c) = fg {
                ghostty_terminal_set(
                    self.terminal,
                    GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND,
                    &c as *const GhosttyColorRgb as *const c_void,
                );
            }
            if let Some(c) = bg {
                ghostty_terminal_set(
                    self.terminal,
                    GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND,
                    &c as *const GhosttyColorRgb as *const c_void,
                );
            }
        }
        if let Some(d) = dark {
            self.callbacks.dark_scheme = d;
        }
    }

    pub fn reset_appearance(&mut self) {
        let def = AppearanceConfig::default();
        self.set_appearance(Some(def.fg), Some(def.bg), Some(def.dark));
    }

    pub fn vt_write(&mut self, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        unsafe {
            ghostty_terminal_vt_write(self.terminal, data.as_ptr(), data.len());
        }
    }

    pub fn resize(
        &mut self,
        cols: u16,
        rows: u16,
        cell_width_px: Option<u32>,
        cell_height_px: Option<u32>,
    ) -> Result<(), String> {
        let cols = cols.max(1);
        let rows = rows.max(1);
        let cw = cell_width_px.unwrap_or(self.callbacks.cell_width_px).max(1);
        let ch = cell_height_px.unwrap_or(self.callbacks.cell_height_px).max(1);
        self.callbacks.cols = cols;
        self.callbacks.rows = rows;
        self.callbacks.cell_width_px = cw;
        self.callbacks.cell_height_px = ch;
        let rc = unsafe { ghostty_terminal_resize(self.terminal, cols, rows, cw, ch) };
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_terminal_resize failed: {}", rc));
        }
        Ok(())
    }

    pub fn take_pty_replies(&mut self) -> Vec<Vec<u8>> {
        std::mem::take(&mut self.callbacks.pty_replies)
    }

    pub fn take_command_marks(&mut self) -> Vec<CommandMarkEvent> {
        std::mem::take(&mut self.callbacks.command_marks)
    }

    pub fn take_sync_frame_closed(&mut self) -> bool {
        let v = self.callbacks.sync_frame_closed;
        self.callbacks.sync_frame_closed = false;
        v
    }

    pub fn take_title_dirty(&mut self) -> bool {
        let v = self.callbacks.title_dirty;
        self.callbacks.title_dirty = false;
        v
    }

    pub fn take_pwd_dirty(&mut self) -> bool {
        let v = self.callbacks.pwd_dirty;
        self.callbacks.pwd_dirty = false;
        v
    }

    pub fn sync_active(&self) -> bool {
        self.callbacks.sync_active
    }

    pub fn cols(&self) -> u16 {
        let mut v: u16 = 0;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_COLS,
                &mut v as *mut u16 as *mut c_void,
            );
        }
        v
    }

    pub fn rows(&self) -> u16 {
        let mut v: u16 = 0;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_ROWS,
                &mut v as *mut u16 as *mut c_void,
            );
        }
        v
    }

    pub fn cursor_x(&self) -> u16 {
        let mut v: u16 = 0;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_CURSOR_X,
                &mut v as *mut u16 as *mut c_void,
            );
        }
        v
    }

    pub fn cursor_y(&self) -> u16 {
        let mut v: u16 = 0;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_CURSOR_Y,
                &mut v as *mut u16 as *mut c_void,
            );
        }
        v
    }

    pub fn cursor_pending_wrap(&self) -> bool {
        let mut v = false;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_CURSOR_PENDING_WRAP,
                &mut v as *mut bool as *mut c_void,
            );
        }
        v
    }

    pub fn cursor_visible(&self) -> bool {
        let mut v = true;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_CURSOR_VISIBLE,
                &mut v as *mut bool as *mut c_void,
            );
        }
        v
    }

    pub fn kitty_keyboard_flags(&self) -> u8 {
        let mut flags: u8 = 0;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_KITTY_KEYBOARD_FLAGS,
                &mut flags as *mut u8 as *mut c_void,
            );
        }
        flags
    }

    pub fn active_screen(&self) -> i32 {
        let mut v: i32 = GHOSTTY_TERMINAL_SCREEN_PRIMARY;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN,
                &mut v as *mut i32 as *mut c_void,
            );
        }
        v
    }

    pub fn is_alternate_screen(&self) -> bool {
        self.active_screen() == GHOSTTY_TERMINAL_SCREEN_ALTERNATE
    }

    pub fn is_vt_ground(&self) -> bool {
        let mut v = true;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_VT_GROUND,
                &mut v as *mut bool as *mut c_void,
            );
        }
        v
    }

    pub fn get_mode(&self, mode: GhosttyMode) -> bool {
        let mut cfg = GhosttyTerminalModeConfig { mode, value: false };
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_MODE,
                &mut cfg as *mut GhosttyTerminalModeConfig as *mut c_void,
            );
        }
        cfg.value
    }

    pub fn title(&self) -> String {
        let mut s = GhosttyString::default();
        let rc = unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_TITLE,
                &mut s as *mut GhosttyString as *mut c_void,
            )
        };
        if rc != GHOSTTY_SUCCESS || s.ptr.is_null() || s.len == 0 {
            return String::new();
        }
        unsafe {
            String::from_utf8_lossy(std::slice::from_raw_parts(s.ptr, s.len)).into_owned()
        }
    }

    pub fn pwd(&self) -> String {
        let mut s = GhosttyString::default();
        let rc = unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_PWD,
                &mut s as *mut GhosttyString as *mut c_void,
            )
        };
        if rc != GHOSTTY_SUCCESS || s.ptr.is_null() || s.len == 0 {
            return String::new();
        }
        let raw =
            unsafe { String::from_utf8_lossy(std::slice::from_raw_parts(s.ptr, s.len)).into_owned() };
        decode_osc7_pwd(&raw)
    }

    pub fn total_rows(&self) -> usize {
        let mut v: usize = 0;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_TOTAL_ROWS,
                &mut v as *mut usize as *mut c_void,
            );
        }
        v
    }

    pub fn scrollback_rows(&self) -> usize {
        let mut v: usize = 0;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_SCROLLBACK_ROWS,
                &mut v as *mut usize as *mut c_void,
            );
        }
        v
    }

    pub fn continuation_bytes(&self) -> Vec<u8> {
        let mut needed: usize = 0;
        let rc = unsafe {
            ghostty_terminal_continuation_buf(self.terminal, ptr::null_mut(), 0, &mut needed)
        };
        if (rc != GHOSTTY_SUCCESS && rc != GHOSTTY_OUT_OF_SPACE) || needed == 0 {
            return Vec::new();
        }
        let mut buf = vec![0u8; needed];
        let mut written: usize = 0;
        let rc2 = unsafe {
            ghostty_terminal_continuation_buf(
                self.terminal,
                buf.as_mut_ptr(),
                buf.len(),
                &mut written,
            )
        };
        if rc2 != GHOSTTY_SUCCESS {
            return Vec::new();
        }
        buf.truncate(written);
        buf
    }

    pub fn screen_state(&self) -> Result<RiffetGhosttyScreenState, String> {
        let mut state = RiffetGhosttyScreenState::default();
        let rc = unsafe { riffet_ghostty_get_screen_state(self.terminal, &mut state) };
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("riffet_ghostty_get_screen_state failed: {}", rc));
        }
        Ok(state)
    }

    pub fn format_screen(&self, opts: &RiffetGhosttyFormatScreenOpts) -> Result<Vec<u8>, String> {
        let mut out_ptr: *mut u8 = ptr::null_mut();
        let mut out_len: usize = 0;
        let rc = unsafe {
            riffet_ghostty_format_screen(
                self.terminal,
                opts as *const RiffetGhosttyFormatScreenOpts,
                ptr::null(),
                &mut out_ptr,
                &mut out_len,
            )
        };
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("riffet_ghostty_format_screen failed: {}", rc));
        }
        if out_ptr.is_null() || out_len == 0 {
            return Ok(Vec::new());
        }
        let bytes = unsafe {
            let slice = std::slice::from_raw_parts(out_ptr, out_len);
            let vec = slice.to_vec();
            ghostty_free(ptr::null(), out_ptr, out_len);
            vec
        };
        Ok(bytes)
    }

    /// Encode paste via `ghostty_terminal_paste` (respects mode 2004, strips body ESC, LF->CR).
    pub fn paste(&mut self, text: &str) -> Result<Vec<u8>, String> {
        if text.is_empty() {
            return Ok(Vec::new());
        }
        // Normalize CRLF -> LF before handing to ghostty_terminal_paste so unbracketed
        // LF->CR does not emit double CR, and strip ESC bytes from body text.
        let mut sanitized = Vec::with_capacity(text.len());
        let bytes = text.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let b = bytes[i];
            if b == 0x1b {
                i += 1;
                continue;
            }
            if b == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                sanitized.push(b'\n');
                i += 2;
                continue;
            }
            sanitized.push(b);
            i += 1;
        }
        if sanitized.is_empty() {
            return Ok(Vec::new());
        }

        // In bracketed paste mode ghostty_terminal_paste leaves LF untouched; normalize LF->CR
        // before framing if desired? Keep consistent LF->CR per spec ("剥除正文 ESC，LF→CR"):
        // For unbracketed, ghostty_terminal_paste itself converts LF->CR; for bracketed, convert LF->CR
        // so both modes satisfy LF->CR uniformly while still delegating framing/safety to ghostty_terminal_paste.
        for b in &mut sanitized {
            if *b == b'\n' {
                *b = b'\r';
            }
        }

        extern "C" fn paste_reader(
            userdata: *mut c_void,
            _mime: GhosttyString,
            writer: GhosttyWriter,
        ) -> bool {
            if userdata.is_null() {
                return false;
            }
            unsafe {
                let slice = &*(userdata as *const &[u8]);
                if slice.is_empty() {
                    return true;
                }
                (writer.write)(writer.userdata, slice.as_ptr(), slice.len())
            }
        }

        let mime_bytes = b"text/plain";
        let mimes = [GhosttyString {
            ptr: mime_bytes.as_ptr(),
            len: mime_bytes.len(),
        }];
        let slice_ref: &[u8] = &sanitized;
        let req = GhosttyPaste {
            size: std::mem::size_of::<GhosttyPaste>(),
            location: GHOSTTY_CLIPBOARD_STANDARD,
            source: GHOSTTY_PASTE_SOURCE_TEXT,
            mimes: mimes.as_ptr(),
            mimes_len: mimes.len(),
            reader: GhosttyMimeReader {
                read: paste_reader,
                userdata: (&slice_ref as *const &[u8]) as *mut c_void,
            },
            allow_unsafe: true,
        };

        self.callbacks.paste_capture = Some(Vec::with_capacity(sanitized.len() + 16));
        let mut pasted = false;
        let rc = unsafe { ghostty_terminal_paste(self.terminal, &req, &mut pasted) };
        let captured = self.callbacks.paste_capture.take().unwrap_or_default();
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_terminal_paste failed: {}", rc));
        }
        Ok(captured)
    }

    pub fn read_text(&self, mode: &str, scrollback_rows: Option<usize>) -> Result<String, String> {
        let (emit, unwrap, trim, max_sb) = match mode {
            "plain_trimmed" | "" => (
                GHOSTTY_FORMATTER_FORMAT_PLAIN,
                false,
                true,
                scrollback_rows.unwrap_or(0),
            ),
            "styled" => (
                GHOSTTY_FORMATTER_FORMAT_VT,
                false,
                true,
                scrollback_rows.unwrap_or(0),
            ),
            "tail" => (
                GHOSTTY_FORMATTER_FORMAT_PLAIN,
                false,
                true,
                scrollback_rows.unwrap_or(500),
            ),
            "joined" => (
                GHOSTTY_FORMATTER_FORMAT_PLAIN,
                true,
                true,
                scrollback_rows.unwrap_or(0),
            ),
            other => return Err(format!("unknown read_text mode: {}", other)),
        };

        let opts = RiffetGhosttyFormatScreenOpts {
            screen: self.active_screen(),
            max_scrollback_rows: max_sb,
            emit,
            unwrap,
            trim,
            extras: 0,
            include_content: true,
            include_safe_modes: false,
            include_scrolling_region: false,
            include_keyboard: false,
            include_pwd: false,
            include_tabstops: false,
            park_saved_cursor: false,
            emit_decsc: false,
        };

        let bytes = self.format_screen(&opts)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    pub fn grid_diagnostics(&self) -> Value {
        let state = self.screen_state().unwrap_or_default();
        let mut kitty_flags: u8 = 0;
        let mut mouse_tracking = false;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_KITTY_KEYBOARD_FLAGS,
                &mut kitty_flags as *mut u8 as *mut c_void,
            );
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_MOUSE_TRACKING,
                &mut mouse_tracking as *mut bool as *mut c_void,
            );
        }
        json!({
            "cols": self.cols(),
            "rows": self.rows(),
            "activeScreen": if self.is_alternate_screen() { "alternate" } else { "primary" },
            "activeAltMode": state.active_alt_mode,
            "cursorX": self.cursor_x(),
            "cursorY": self.cursor_y(),
            "cursorPendingWrap": self.cursor_pending_wrap(),
            "cursorVisible": self.cursor_visible(),
            "totalRows": self.total_rows(),
            "scrollbackRows": self.scrollback_rows(),
            "primaryTotalRows": state.primary_total_rows,
            "primaryScrollbackRows": state.primary_scrollback_rows,
            "vtGround": self.is_vt_ground(),
            "syncActive": self.sync_active(),
            "kittyKeyboardFlags": kitty_flags,
            "mouseTracking": mouse_tracking,
            "bracketedPaste": self.get_mode(GHOSTTY_MODE_BRACKETED_PASTE),
            "focusEvent": self.get_mode(GHOSTTY_MODE_FOCUS_EVENT),
            "cursorKeysApp": self.get_mode(GHOSTTY_MODE_CURSOR_KEYS),
            "originMode": self.get_mode(GHOSTTY_MODE_ORIGIN),
            "wraparound": self.get_mode(GHOSTTY_MODE_WRAPAROUND),
        })
    }
}

impl Drop for VtEngine {
    fn drop(&mut self) {
        unsafe {
            if !self.key_event.is_null() {
                ghostty_key_event_free(self.key_event);
            }
            if !self.key_encoder.is_null() {
                ghostty_key_encoder_free(self.key_encoder);
            }
            if !self.row_cells.is_null() {
                ghostty_render_state_row_cells_free(self.row_cells);
            }
            if !self.row_iter.is_null() {
                ghostty_render_state_row_iterator_free(self.row_iter);
            }
            if !self.render_state.is_null() {
                ghostty_render_state_free(self.render_state);
            }
            if !self.terminal.is_null() {
                ghostty_terminal_free(self.terminal);
            }
        }
    }
}

/// Parse `#RRGGBB` or `[r, g, b]` JSON value into GhosttyColorRgb.
pub fn parse_color_value(v: &Value) -> Option<GhosttyColorRgb> {
    if let Some(s) = v.as_str() {
        let hex = s.trim().strip_prefix('#').unwrap_or(s.trim());
        if hex.len() == 6 {
            let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
            let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
            let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
            return Some(GhosttyColorRgb { r, g, b });
        }
    } else if let Some(arr) = v.as_array() {
        if arr.len() == 3 {
            let r = arr[0].as_u64()?.min(255) as u8;
            let g = arr[1].as_u64()?.min(255) as u8;
            let b = arr[2].as_u64()?.min(255) as u8;
            return Some(GhosttyColorRgb { r, g, b });
        }
    } else if let Some(obj) = v.as_object() {
        let r = obj.get("r")?.as_u64()?.min(255) as u8;
        let g = obj.get("g")?.as_u64()?.min(255) as u8;
        let b = obj.get("b")?.as_u64()?.min(255) as u8;
        return Some(GhosttyColorRgb { r, g, b });
    }
    None
}

/// Decode `file://host/path%20here` OSC 7 URI to plain filesystem path.
pub fn decode_osc7_pwd(raw: &str) -> String {
    let path_part = if let Some(rest) = raw.strip_prefix("file://") {
        if let Some(idx) = rest.find('/') {
            &rest[idx..]
        } else {
            return String::new();
        }
    } else {
        raw
    };
    percent_decode(path_part)
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
