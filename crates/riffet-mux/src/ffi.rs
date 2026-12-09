#![allow(non_camel_case_types, dead_code)]

use std::ffi::c_void;

pub type GhosttyResult = i32;
pub const GHOSTTY_SUCCESS: GhosttyResult = 0;
pub const GHOSTTY_OUT_OF_MEMORY: GhosttyResult = -1;
pub const GHOSTTY_INVALID_VALUE: GhosttyResult = -2;
pub const GHOSTTY_OUT_OF_SPACE: GhosttyResult = -3;
pub const GHOSTTY_NO_VALUE: GhosttyResult = -4;

pub type GhosttyTerminal = *mut c_void;
pub type GhosttyRenderState = *mut c_void;
pub type GhosttyRenderStateRowIterator = *mut c_void;
pub type GhosttyRenderStateRowCells = *mut c_void;
pub type GhosttyKeyEncoder = *mut c_void;
pub type GhosttyKeyEvent = *mut c_void;
pub type GhosttyAllocator = c_void;

pub type GhosttyCell = u64;
pub type GhosttyRow = u64;
pub type GhosttyMode = u16;
pub type GhosttyMods = u16;
pub type GhosttyStyleFlags = u16;
pub type GhosttyFormatterExtras = u32;

pub const fn ghostty_mode_new(value: u16, ansi: bool) -> GhosttyMode {
    (value & 0x7FFF) | ((ansi as u16) << 15)
}

pub const GHOSTTY_MODE_CURSOR_KEYS: GhosttyMode = ghostty_mode_new(1, false);
pub const GHOSTTY_MODE_ORIGIN: GhosttyMode = ghostty_mode_new(6, false);
pub const GHOSTTY_MODE_WRAPAROUND: GhosttyMode = ghostty_mode_new(7, false);
pub const GHOSTTY_MODE_CURSOR_VISIBLE: GhosttyMode = ghostty_mode_new(25, false);
pub const GHOSTTY_MODE_FOCUS_EVENT: GhosttyMode = ghostty_mode_new(1004, false);
pub const GHOSTTY_MODE_BRACKETED_PASTE: GhosttyMode = ghostty_mode_new(2004, false);
pub const GHOSTTY_MODE_SYNCHRONIZED_OUTPUT: GhosttyMode = ghostty_mode_new(2026, false);

// Screens
pub const GHOSTTY_TERMINAL_SCREEN_PRIMARY: i32 = 0;
pub const GHOSTTY_TERMINAL_SCREEN_ALTERNATE: i32 = 1;

// Color scheme
pub const GHOSTTY_COLOR_SCHEME_LIGHT: i32 = 0;
pub const GHOSTTY_COLOR_SCHEME_DARK: i32 = 1;

// DA constants
pub const GHOSTTY_DA_CONFORMANCE_VT220: u16 = 62;
pub const GHOSTTY_DA_FEATURE_ANSI_COLOR: u16 = 22;
pub const GHOSTTY_DA_DEVICE_TYPE_VT220: u16 = 1;

// Terminal options
pub const GHOSTTY_TERMINAL_OPT_USERDATA: i32 = 1;
pub const GHOSTTY_TERMINAL_OPT_WRITE_PTY: i32 = 2;
pub const GHOSTTY_TERMINAL_OPT_XTVERSION: i32 = 5;
pub const GHOSTTY_TERMINAL_OPT_TITLE_CHANGED: i32 = 6;
pub const GHOSTTY_TERMINAL_OPT_SIZE: i32 = 7;
pub const GHOSTTY_TERMINAL_OPT_COLOR_SCHEME: i32 = 8;
pub const GHOSTTY_TERMINAL_OPT_DEVICE_ATTRIBUTES: i32 = 9;
pub const GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND: i32 = 12;
pub const GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND: i32 = 13;
pub const GHOSTTY_TERMINAL_OPT_KITTY_IMAGE_STORAGE_LIMIT: i32 = 16;
pub const GHOSTTY_TERMINAL_OPT_GLYPH_PROTOCOL: i32 = 25;
pub const GHOSTTY_TERMINAL_OPT_PWD_CHANGED: i32 = 26;
pub const GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES: i32 = 28;
pub const GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_LINES: i32 = 29;
pub const GHOSTTY_TERMINAL_OPT_CONTINUATION_MAX_BYTES: i32 = 32;
pub const GHOSTTY_TERMINAL_OPT_TERMINFO_NAME: i32 = 38;
pub const GHOSTTY_TERMINAL_OPT_RENDER_HOLD: i32 = 42;
pub const GHOSTTY_TERMINAL_OPT_SEMANTIC_PROMPT: i32 = 43;
pub const GHOSTTY_TERMINAL_OPT_RESET: i32 = 44;

// Terminal data
pub const GHOSTTY_TERMINAL_DATA_COLS: i32 = 1;
pub const GHOSTTY_TERMINAL_DATA_ROWS: i32 = 2;
pub const GHOSTTY_TERMINAL_DATA_CURSOR_X: i32 = 3;
pub const GHOSTTY_TERMINAL_DATA_CURSOR_Y: i32 = 4;
pub const GHOSTTY_TERMINAL_DATA_CURSOR_PENDING_WRAP: i32 = 5;
pub const GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN: i32 = 6;
pub const GHOSTTY_TERMINAL_DATA_CURSOR_VISIBLE: i32 = 7;
pub const GHOSTTY_TERMINAL_DATA_KITTY_KEYBOARD_FLAGS: i32 = 8;
pub const GHOSTTY_TERMINAL_DATA_MOUSE_TRACKING: i32 = 11;
pub const GHOSTTY_TERMINAL_DATA_TITLE: i32 = 12;
pub const GHOSTTY_TERMINAL_DATA_PWD: i32 = 13;
pub const GHOSTTY_TERMINAL_DATA_TOTAL_ROWS: i32 = 14;
pub const GHOSTTY_TERMINAL_DATA_SCROLLBACK_ROWS: i32 = 15;
pub const GHOSTTY_TERMINAL_DATA_MODE: i32 = 37;
pub const GHOSTTY_TERMINAL_DATA_VT_GROUND: i32 = 38;

// Formatter formats & extras
pub const GHOSTTY_FORMATTER_FORMAT_PLAIN: i32 = 0;
pub const GHOSTTY_FORMATTER_FORMAT_VT: i32 = 1;

pub const GHOSTTY_FORMATTER_EXTRA_CURSOR: GhosttyFormatterExtras = 1 << 6;
pub const GHOSTTY_FORMATTER_EXTRA_STYLE: GhosttyFormatterExtras = 1 << 7;
pub const GHOSTTY_FORMATTER_EXTRA_HYPERLINK: GhosttyFormatterExtras = 1 << 8;
pub const GHOSTTY_FORMATTER_EXTRA_PROTECTION: GhosttyFormatterExtras = 1 << 9;
pub const GHOSTTY_FORMATTER_EXTRA_KITTY_KEYBOARD: GhosttyFormatterExtras = 1 << 10;
pub const GHOSTTY_FORMATTER_EXTRA_CHARSETS: GhosttyFormatterExtras = 1 << 11;
pub const GHOSTTY_FORMATTER_SCREEN_EXTRAS_ALL: GhosttyFormatterExtras =
    GHOSTTY_FORMATTER_EXTRA_CURSOR
        | GHOSTTY_FORMATTER_EXTRA_STYLE
        | GHOSTTY_FORMATTER_EXTRA_HYPERLINK
        | GHOSTTY_FORMATTER_EXTRA_PROTECTION
        | GHOSTTY_FORMATTER_EXTRA_KITTY_KEYBOARD
        | GHOSTTY_FORMATTER_EXTRA_CHARSETS;

// Render state data
pub const GHOSTTY_RENDER_STATE_DATA_COLS: i32 = 1;
pub const GHOSTTY_RENDER_STATE_DATA_ROWS: i32 = 2;
pub const GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR: i32 = 4;
pub const GHOSTTY_RENDER_STATE_DATA_CURSOR_VISIBLE: i32 = 11;
pub const GHOSTTY_RENDER_STATE_ROW_DATA_RAW: i32 = 2;
pub const GHOSTTY_RENDER_STATE_ROW_DATA_CELLS: i32 = 3;
pub const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW: i32 = 1;
pub const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE: i32 = 2;
pub const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_HAS_STYLING: i32 = 8;
pub const GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_UTF8: i32 = 9;

// Cell & Row data
pub const GHOSTTY_CELL_DATA_CODEPOINT: i32 = 1;
pub const GHOSTTY_CELL_DATA_CONTENT_TAG: i32 = 2;
pub const GHOSTTY_CELL_DATA_WIDE: i32 = 3;
pub const GHOSTTY_CELL_DATA_HAS_TEXT: i32 = 4;
pub const GHOSTTY_CELL_DATA_HAS_STYLING: i32 = 5;
pub const GHOSTTY_CELL_DATA_COLOR_PALETTE: i32 = 10;
pub const GHOSTTY_CELL_DATA_COLOR_RGB: i32 = 11;

pub const GHOSTTY_CELL_CONTENT_CODEPOINT: i32 = 0;
pub const GHOSTTY_CELL_CONTENT_CODEPOINT_GRAPHEME: i32 = 1;
pub const GHOSTTY_CELL_CONTENT_BG_COLOR_PALETTE: i32 = 2;
pub const GHOSTTY_CELL_CONTENT_BG_COLOR_RGB: i32 = 3;

pub const GHOSTTY_CELL_WIDE_NARROW: i32 = 0;
pub const GHOSTTY_CELL_WIDE_WIDE: i32 = 1;
pub const GHOSTTY_CELL_WIDE_SPACER_TAIL: i32 = 2;
pub const GHOSTTY_CELL_WIDE_SPACER_HEAD: i32 = 3;

pub const GHOSTTY_ROW_DATA_WRAP: i32 = 1;

// Style flags & color tags
pub const GHOSTTY_STYLE_COLOR_NONE: u8 = 0;
pub const GHOSTTY_STYLE_COLOR_PALETTE: u8 = 1;
pub const GHOSTTY_STYLE_COLOR_RGB: u8 = 2;

pub const GHOSTTY_STYLE_FLAG_BOLD: u16 = 1 << 0;
pub const GHOSTTY_STYLE_FLAG_FAINT: u16 = 1 << 2;
pub const GHOSTTY_STYLE_FLAG_INVERSE: u16 = 1 << 4;
pub const GHOSTTY_STYLE_UNDERLINE_SHIFT: u16 = 8;
pub const GHOSTTY_STYLE_UNDERLINE_MASK: u16 = 0x7 << 8;

// Paste constants
pub const GHOSTTY_CLIPBOARD_STANDARD: i32 = 0;
pub const GHOSTTY_PASTE_SOURCE_TEXT: i32 = 1;

// Key event constants
pub const GHOSTTY_KEY_ACTION_PRESS: i32 = 1;
pub const GHOSTTY_MODS_SHIFT: GhosttyMods = 1 << 0;
pub const GHOSTTY_MODS_CTRL: GhosttyMods = 1 << 1;
pub const GHOSTTY_MODS_ALT: GhosttyMods = 1 << 2;
pub const GHOSTTY_MODS_SUPER: GhosttyMods = 1 << 3;

pub const GHOSTTY_KEY_UNIDENTIFIED: i32 = 0;
pub const GHOSTTY_KEY_BACKQUOTE: i32 = 1;
pub const GHOSTTY_KEY_BACKSLASH: i32 = 2;
pub const GHOSTTY_KEY_BRACKET_LEFT: i32 = 3;
pub const GHOSTTY_KEY_BRACKET_RIGHT: i32 = 4;
pub const GHOSTTY_KEY_COMMA: i32 = 5;
pub const GHOSTTY_KEY_DIGIT_0: i32 = 6;
pub const GHOSTTY_KEY_EQUAL: i32 = 16;
pub const GHOSTTY_KEY_A: i32 = 20;
pub const GHOSTTY_KEY_MINUS: i32 = 46;
pub const GHOSTTY_KEY_PERIOD: i32 = 47;
pub const GHOSTTY_KEY_QUOTE: i32 = 48;
pub const GHOSTTY_KEY_SEMICOLON: i32 = 49;
pub const GHOSTTY_KEY_SLASH: i32 = 50;
pub const GHOSTTY_KEY_BACKSPACE: i32 = 53;
pub const GHOSTTY_KEY_ENTER: i32 = 58;
pub const GHOSTTY_KEY_SPACE: i32 = 63;
pub const GHOSTTY_KEY_TAB: i32 = 64;
pub const GHOSTTY_KEY_DELETE: i32 = 68;
pub const GHOSTTY_KEY_END: i32 = 69;
pub const GHOSTTY_KEY_HOME: i32 = 71;
pub const GHOSTTY_KEY_INSERT: i32 = 72;
pub const GHOSTTY_KEY_PAGE_DOWN: i32 = 73;
pub const GHOSTTY_KEY_PAGE_UP: i32 = 74;
pub const GHOSTTY_KEY_ARROW_DOWN: i32 = 75;
pub const GHOSTTY_KEY_ARROW_LEFT: i32 = 76;
pub const GHOSTTY_KEY_ARROW_RIGHT: i32 = 77;
pub const GHOSTTY_KEY_ARROW_UP: i32 = 78;
pub const GHOSTTY_KEY_ESCAPE: i32 = 120;
pub const GHOSTTY_KEY_F1: i32 = 121;

// Key encoder options
pub const GHOSTTY_KEY_ENCODER_OPT_MACOS_OPTION_AS_ALT: i32 = 7;
pub const GHOSTTY_OPTION_AS_ALT_TRUE: i32 = 1;

// Semantic prompt kinds
pub const GHOSTTY_SEMANTIC_PROMPT_PROMPT_START: i32 = 1;
pub const GHOSTTY_SEMANTIC_PROMPT_INPUT_START: i32 = 2;
pub const GHOSTTY_SEMANTIC_PROMPT_OUTPUT_START: i32 = 3;
pub const GHOSTTY_SEMANTIC_PROMPT_COMMAND_END: i32 = 4;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct GhosttyString {
    pub ptr: *const u8,
    pub len: usize,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct GhosttyBuffer {
    pub ptr: *mut u8,
    pub cap: usize,
    pub len: usize,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct GhosttyColorRgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct GhosttyStyleColor {
    pub tag: u8,
    pub value: [u8; 3],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct GhosttyStyle {
    pub fg_color: GhosttyStyleColor,
    pub bg_color: GhosttyStyleColor,
    pub underline_color: GhosttyStyleColor,
    pub flags: GhosttyStyleFlags,
    pub reserved: u16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct GhosttyTerminalModeConfig {
    pub mode: GhosttyMode,
    pub value: bool,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct GhosttySizeReportSize {
    pub rows: u16,
    pub columns: u16,
    pub cell_width: u32,
    pub cell_height: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct GhosttyDeviceAttributesPrimary {
    pub conformance_level: u16,
    pub features: [u16; 64],
    pub num_features: usize,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct GhosttyDeviceAttributesSecondary {
    pub device_type: u16,
    pub firmware_version: u16,
    pub rom_cartridge: u16,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct GhosttyDeviceAttributesTertiary {
    pub unit_id: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct GhosttyDeviceAttributes {
    pub primary: GhosttyDeviceAttributesPrimary,
    pub secondary: GhosttyDeviceAttributesSecondary,
    pub tertiary: GhosttyDeviceAttributesTertiary,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct GhosttyTerminalSemanticPrompt {
    pub kind: i32,
    pub prompt_kind: i32,
    pub has_exit_code: bool,
    pub exit_code: i32,
    pub command: GhosttyString,
    pub error: GhosttyString,
}

pub type GhosttyWriterFn =
    extern "C" fn(userdata: *mut c_void, data: *const u8, len: usize) -> bool;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct GhosttyWriter {
    pub write: GhosttyWriterFn,
    pub userdata: *mut c_void,
}

pub type GhosttyMimeReaderFn = extern "C" fn(
    userdata: *mut c_void,
    mime: GhosttyString,
    writer: GhosttyWriter,
) -> bool;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct GhosttyMimeReader {
    pub read: GhosttyMimeReaderFn,
    pub userdata: *mut c_void,
}

#[repr(C)]
pub struct GhosttyPaste {
    pub size: usize,
    pub location: i32,
    pub source: i32,
    pub mimes: *const GhosttyString,
    pub mimes_len: usize,
    pub reader: GhosttyMimeReader,
    pub allow_unsafe: bool,
}

#[repr(C)]
#[derive(Clone, Copy, Debug)]
pub struct RiffetGhosttyFormatScreenOpts {
    pub screen: i32,
    pub max_scrollback_rows: usize,
    pub emit: i32,
    pub unwrap: bool,
    pub trim: bool,
    pub extras: GhosttyFormatterExtras,
    pub include_content: bool,
    pub include_safe_modes: bool,
    pub include_scrolling_region: bool,
    pub include_keyboard: bool,
    pub include_pwd: bool,
    pub include_tabstops: bool,
    pub park_saved_cursor: bool,
    pub emit_decsc: bool,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default)]
pub struct RiffetGhosttyScreenState {
    pub active_alt_mode: u16,
    pub primary_total_rows: usize,
    pub primary_scrollback_rows: usize,
    pub primary_cursor_x: u16,
    pub primary_cursor_y: u16,
    pub primary_cursor_pending_wrap: bool,
    pub primary_has_saved_cursor: bool,
    pub primary_saved_x: u16,
    pub primary_saved_y: u16,
    pub primary_saved_pending_wrap: bool,
    pub primary_saved_origin: bool,
    pub alt_has_saved_cursor: bool,
    pub alt_saved_x: u16,
    pub alt_saved_y: u16,
    pub alt_saved_pending_wrap: bool,
    pub alt_saved_origin: bool,
    pub cursor_style_code: u8,
}

pub type GhosttyTerminalWritePtyFn = extern "C" fn(
    terminal: GhosttyTerminal,
    userdata: *mut c_void,
    data: *const u8,
    len: usize,
);
pub type GhosttyTerminalXtversionFn =
    extern "C" fn(terminal: GhosttyTerminal, userdata: *mut c_void) -> GhosttyString;
pub type GhosttyTerminalTitleChangedFn =
    extern "C" fn(terminal: GhosttyTerminal, userdata: *mut c_void);
pub type GhosttyTerminalPwdChangedFn =
    extern "C" fn(terminal: GhosttyTerminal, userdata: *mut c_void);
pub type GhosttyTerminalSizeFn = extern "C" fn(
    terminal: GhosttyTerminal,
    userdata: *mut c_void,
    out_size: *mut GhosttySizeReportSize,
) -> bool;
pub type GhosttyTerminalColorSchemeFn = extern "C" fn(
    terminal: GhosttyTerminal,
    userdata: *mut c_void,
    out_scheme: *mut i32,
) -> bool;
pub type GhosttyTerminalDeviceAttributesFn = extern "C" fn(
    terminal: GhosttyTerminal,
    userdata: *mut c_void,
    out_attrs: *mut GhosttyDeviceAttributes,
) -> bool;
pub type GhosttyTerminalRenderHoldFn =
    extern "C" fn(terminal: GhosttyTerminal, userdata: *mut c_void, held: bool);
pub type GhosttyTerminalSemanticPromptFn = extern "C" fn(
    terminal: GhosttyTerminal,
    userdata: *mut c_void,
    event: *const GhosttyTerminalSemanticPrompt,
);
pub type GhosttyTerminalResetFn =
    extern "C" fn(terminal: GhosttyTerminal, userdata: *mut c_void);

extern "C" {
    pub fn ghostty_free(allocator: *const GhosttyAllocator, ptr: *mut u8, len: usize);

    pub fn ghostty_terminal_new(
        allocator: *const GhosttyAllocator,
        terminal: *mut GhosttyTerminal,
        cols: u16,
        rows: u16,
    ) -> GhosttyResult;
    pub fn ghostty_terminal_free(terminal: GhosttyTerminal);
    pub fn ghostty_terminal_reset(terminal: GhosttyTerminal);
    pub fn ghostty_terminal_resize(
        terminal: GhosttyTerminal,
        cols: u16,
        rows: u16,
        cell_width_px: u32,
        cell_height_px: u32,
    ) -> GhosttyResult;
    pub fn ghostty_terminal_set(
        terminal: GhosttyTerminal,
        option: i32,
        value: *const c_void,
    ) -> GhosttyResult;
    pub fn ghostty_terminal_get(
        terminal: GhosttyTerminal,
        data: i32,
        out: *mut c_void,
    ) -> GhosttyResult;
    pub fn ghostty_terminal_vt_write(terminal: GhosttyTerminal, data: *const u8, len: usize);
    pub fn ghostty_terminal_continuation_buf(
        terminal: GhosttyTerminal,
        buf: *mut u8,
        buf_len: usize,
        out_written: *mut usize,
    ) -> GhosttyResult;
    pub fn ghostty_terminal_paste(
        terminal: GhosttyTerminal,
        paste: *const GhosttyPaste,
        out_pasted: *mut bool,
    ) -> GhosttyResult;

    pub fn ghostty_render_state_new(
        allocator: *const GhosttyAllocator,
        state: *mut GhosttyRenderState,
    ) -> GhosttyResult;
    pub fn ghostty_render_state_free(state: GhosttyRenderState);
    pub fn ghostty_render_state_update(
        state: GhosttyRenderState,
        terminal: GhosttyTerminal,
    ) -> GhosttyResult;
    pub fn ghostty_render_state_get(
        state: GhosttyRenderState,
        data: i32,
        out: *mut c_void,
    ) -> GhosttyResult;

    pub fn ghostty_render_state_row_iterator_new(
        allocator: *const GhosttyAllocator,
        out_iterator: *mut GhosttyRenderStateRowIterator,
    ) -> GhosttyResult;
    pub fn ghostty_render_state_row_iterator_free(iterator: GhosttyRenderStateRowIterator);
    pub fn ghostty_render_state_row_iterator_next(
        iterator: GhosttyRenderStateRowIterator,
    ) -> bool;
    pub fn ghostty_render_state_row_get(
        iterator: GhosttyRenderStateRowIterator,
        data: i32,
        out: *mut c_void,
    ) -> GhosttyResult;

    pub fn ghostty_render_state_row_cells_new(
        allocator: *const GhosttyAllocator,
        out_cells: *mut GhosttyRenderStateRowCells,
    ) -> GhosttyResult;
    pub fn ghostty_render_state_row_cells_free(cells: GhosttyRenderStateRowCells);
    pub fn ghostty_render_state_row_cells_next(cells: GhosttyRenderStateRowCells) -> bool;
    pub fn ghostty_render_state_row_cells_get(
        cells: GhosttyRenderStateRowCells,
        data: i32,
        out: *mut c_void,
    ) -> GhosttyResult;

    pub fn ghostty_cell_get(cell: GhosttyCell, data: i32, out: *mut c_void) -> GhosttyResult;
    pub fn ghostty_row_get(row: GhosttyRow, data: i32, out: *mut c_void) -> GhosttyResult;

    pub fn ghostty_key_encoder_new(
        allocator: *const GhosttyAllocator,
        encoder: *mut GhosttyKeyEncoder,
    ) -> GhosttyResult;
    pub fn ghostty_key_encoder_free(encoder: GhosttyKeyEncoder);
    pub fn ghostty_key_encoder_set_from_terminal(
        encoder: GhosttyKeyEncoder,
        terminal: GhosttyTerminal,
    ) -> GhosttyResult;
    pub fn ghostty_key_encoder_set(
        encoder: GhosttyKeyEncoder,
        option: i32,
        value: *const c_void,
    ) -> GhosttyResult;
    pub fn ghostty_key_encoder_encode(
        encoder: GhosttyKeyEncoder,
        event: GhosttyKeyEvent,
        buf: *mut u8,
        buf_len: usize,
        out_written: *mut usize,
    ) -> GhosttyResult;

    pub fn ghostty_key_event_new(
        allocator: *const GhosttyAllocator,
        event: *mut GhosttyKeyEvent,
    ) -> GhosttyResult;
    pub fn ghostty_key_event_free(event: GhosttyKeyEvent);
    pub fn ghostty_key_event_set_action(event: GhosttyKeyEvent, action: i32) -> GhosttyResult;
    pub fn ghostty_key_event_set_key(event: GhosttyKeyEvent, key: i32) -> GhosttyResult;
    pub fn ghostty_key_event_set_mods(event: GhosttyKeyEvent, mods: GhosttyMods) -> GhosttyResult;
    pub fn ghostty_key_event_set_consumed_mods(
        event: GhosttyKeyEvent,
        consumed_mods: GhosttyMods,
    ) -> GhosttyResult;
    pub fn ghostty_key_event_set_utf8(
        event: GhosttyKeyEvent,
        utf8: GhosttyString,
    ) -> GhosttyResult;
    pub fn ghostty_key_event_set_unshifted_codepoint(
        event: GhosttyKeyEvent,
        codepoint: u32,
    ) -> GhosttyResult;

    // Minimal riffet-mux patch symbols (read-only screen formatter & screen state)
    pub fn riffet_ghostty_format_screen(
        terminal: GhosttyTerminal,
        opts: *const RiffetGhosttyFormatScreenOpts,
        allocator: *const GhosttyAllocator,
        out_ptr: *mut *mut u8,
        out_len: *mut usize,
    ) -> GhosttyResult;
    pub fn riffet_ghostty_get_screen_state(
        terminal: GhosttyTerminal,
        out: *mut RiffetGhosttyScreenState,
    ) -> GhosttyResult;
}
