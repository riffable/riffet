use crate::allocator::ghostty_allocator;
use crate::ffi::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::ffi::c_void;
use std::ptr;
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_SCROLLBACK_MAX_BYTES: usize = 16 * 1024 * 1024;
pub const DEFAULT_SCROLLBACK_MAX_LINES: usize = 10_000;
pub const DEFAULT_CONTINUATION_MAX_BYTES: usize = 4096;
pub const DEFAULT_APC_MAX_BYTES: usize = 256 * 1024;
pub const DEFAULT_KITTY_APC_MAX_BYTES: usize = 1024 * 1024;
pub const DEFAULT_CLIPBOARD_WRITE_MAX_BYTES: usize = 1024 * 1024;
pub const DEFAULT_RICH_KITTY_IMAGE_LIMIT_BYTES: u64 = 16 * 1024 * 1024;
pub const DEFAULT_UNKNOWN_MAX_BYTES: usize = 256;
pub const MAX_UNKNOWN_SEQUENCES_PER_TICK: usize = 16;
pub const MAX_PROGRESS_EVENTS_PER_TICK: usize = 16;
pub const MAX_NOTIFICATIONS_PER_TICK: usize = 16;
pub const MAX_CLIPBOARD_WRITES_PER_TICK: usize = 8;
pub const MAX_COMMAND_MARKS_PER_TICK: usize = 128;
pub const MAX_NOTIFICATION_TITLE_BYTES: usize = 512;
pub const MAX_NOTIFICATION_BODY_BYTES: usize = 4096;
pub const MAX_CLIPBOARD_PREVIEW_BYTES: usize = 64 * 1024;
pub const MAX_COMMAND_BLOCKS: usize = 256;
pub const MAX_SEARCH_ALLOC_MATCHES: usize = 65_536;

// GhosttySearchData enum value from <ghostty/vt/search.h>
const GHOSTTY_SEARCH_DATA_VIEWPORT_MATCHES: i32 = 7;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CapabilityProfile {
    Standard,
    Rich,
}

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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEvent {
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<i8>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationEvent {
    pub title: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardWriteEvent {
    pub location: &'static str,
    pub mime: String,
    pub text: String,
    pub byte_len: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnknownSequenceEvent {
    pub kind: &'static str,
    pub content: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandBlock {
    pub id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub cwd: String,
    pub status: &'static str,
    pub started_at_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}

#[derive(Debug, Clone)]
pub struct ScrollbackRangeResult {
    pub bytes: Vec<u8>,
    pub total_scrollback_rows: usize,
    pub returned_rows: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub start_row: u32,
    pub start_col: u16,
    pub end_row: u32,
    pub end_col: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub viewport_start_row: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub viewport_end_row: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub needle: String,
    pub total_matches: usize,
    pub active_screen: &'static str,
    pub matches: Vec<SearchMatch>,
    pub truncated: bool,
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

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn lossy_truncated_utf8(bytes: &[u8], max_bytes: usize) -> (String, bool) {
    let truncated = bytes.len() > max_bytes;
    let slice = if truncated {
        &bytes[..max_bytes]
    } else {
        bytes
    };
    let mut s = String::from_utf8_lossy(slice).into_owned();
    if s.len() > max_bytes {
        let mut cut = max_bytes;
        while cut > 0 && !s.is_char_boundary(cut) {
            cut -= 1;
        }
        s.truncate(cut);
    }
    (s, truncated)
}

unsafe fn read_terminal_pwd(terminal: GhosttyTerminal) -> String {
    if terminal.is_null() {
        return String::new();
    }
    let mut s = GhosttyString::default();
    let rc = ghostty_terminal_get(
        terminal,
        GHOSTTY_TERMINAL_DATA_PWD,
        &mut s as *mut GhosttyString as *mut c_void,
    );
    if rc != GHOSTTY_SUCCESS || s.ptr.is_null() || s.len == 0 {
        return String::new();
    }
    let raw = String::from_utf8_lossy(std::slice::from_raw_parts(s.ptr, s.len)).into_owned();
    decode_osc7_pwd(&raw)
}

pub struct VtCallbacks {
    pub cols: u16,
    pub rows: u16,
    pub cell_width_px: u32,
    pub cell_height_px: u32,
    pub dark_scheme: bool,
    pub profile: CapabilityProfile,
    pub kitty_image_limit: u64,
    pub pty_replies: Vec<Vec<u8>>,
    pub paste_capture: Option<Vec<u8>>,
    pub title_dirty: bool,
    pub pwd_dirty: bool,
    pub sync_active: bool,
    pub sync_frame_closed: bool,
    pub command_marks: Vec<CommandMarkEvent>,
    pub command_blocks: VecDeque<CommandBlock>,
    pub command_block_updates: Vec<CommandBlock>,
    pub next_command_block_id: u64,
    pub progress_events: Vec<ProgressEvent>,
    pub notifications: Vec<NotificationEvent>,
    pub clipboard_writes: Vec<ClipboardWriteEvent>,
    pub unknown_sequences: Vec<UnknownSequenceEvent>,
    pub bell_count: u64,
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
    userdata: *mut c_void,
    out_attrs: *mut GhosttyDeviceAttributes,
) -> bool {
    if out_attrs.is_null() {
        return false;
    }
    let profile = if userdata.is_null() {
        CapabilityProfile::Standard
    } else {
        unsafe { (*(userdata as *const VtCallbacks)).profile }
    };
    unsafe {
        match profile {
            CapabilityProfile::Standard => {
                // 3-client capability intersection profile (xterm.js / SwiftTerm / Termux):
                // VT220 conformance with ANSI color only (no Kitty graphics, no Sixel).
                (*out_attrs).primary.conformance_level = GHOSTTY_DA_CONFORMANCE_VT220;
                (*out_attrs).primary.features[0] = GHOSTTY_DA_FEATURE_ANSI_COLOR;
                (*out_attrs).primary.num_features = 1;
                (*out_attrs).secondary.device_type = GHOSTTY_DA_DEVICE_TYPE_VT220;
                (*out_attrs).secondary.firmware_version = 10;
                (*out_attrs).secondary.rom_cartridge = 0;
                (*out_attrs).tertiary.unit_id = 0;
            }
            CapabilityProfile::Rich => {
                // Rich profile: VT420 conformance + broader DA1 features + bounded Kitty graphics.
                let rich_features = [
                    GHOSTTY_DA_FEATURE_SELECTIVE_ERASE,
                    GHOSTTY_DA_FEATURE_TECHNICAL_CHARACTERS,
                    GHOSTTY_DA_FEATURE_WINDOWING,
                    GHOSTTY_DA_FEATURE_HORIZONTAL_SCROLLING,
                    GHOSTTY_DA_FEATURE_ANSI_COLOR,
                    GHOSTTY_DA_FEATURE_RECTANGULAR_EDITING,
                    GHOSTTY_DA_FEATURE_CLIPBOARD,
                ];
                (*out_attrs).primary.conformance_level = GHOSTTY_DA_CONFORMANCE_VT420;
                for (i, feat) in rich_features.iter().enumerate() {
                    (*out_attrs).primary.features[i] = *feat;
                }
                (*out_attrs).primary.num_features = rich_features.len();
                (*out_attrs).secondary.device_type = GHOSTTY_DA_DEVICE_TYPE_VT420;
                (*out_attrs).secondary.firmware_version = 10;
                (*out_attrs).secondary.rom_cartridge = 0;
                (*out_attrs).tertiary.unit_id = 0;
            }
        }
    }
    true
}

extern "C" fn on_bell(_terminal: GhosttyTerminal, userdata: *mut c_void) {
    if userdata.is_null() {
        return;
    }
    unsafe {
        let cb = &mut *(userdata as *mut VtCallbacks);
        cb.bell_count = cb.bell_count.saturating_add(1);
    }
}

fn push_bounded_latest<T>(vec: &mut Vec<T>, item: T, max: usize) {
    if vec.len() < max {
        vec.push(item);
    } else if let Some(last) = vec.last_mut() {
        *last = item;
    }
}

extern "C" fn on_progress_report(
    _terminal: GhosttyTerminal,
    userdata: *mut c_void,
    report: *const GhosttyTerminalProgressReport,
) {
    if userdata.is_null() || report.is_null() {
        return;
    }
    unsafe {
        let cb = &mut *(userdata as *mut VtCallbacks);
        let r = &*report;
        let state = match r.state {
            GHOSTTY_TERMINAL_PROGRESS_STATE_REMOVE => "remove",
            GHOSTTY_TERMINAL_PROGRESS_STATE_SET => "set",
            GHOSTTY_TERMINAL_PROGRESS_STATE_ERROR => "error",
            GHOSTTY_TERMINAL_PROGRESS_STATE_INDETERMINATE => "indeterminate",
            GHOSTTY_TERMINAL_PROGRESS_STATE_PAUSE => "pause",
            _ => return,
        };
        let progress = if r.progress >= 0 {
            Some(r.progress)
        } else {
            None
        };
        push_bounded_latest(
            &mut cb.progress_events,
            ProgressEvent { state, progress },
            MAX_PROGRESS_EVENTS_PER_TICK,
        );
    }
}

extern "C" fn on_desktop_notification(
    _terminal: GhosttyTerminal,
    userdata: *mut c_void,
    notification: *const GhosttyTerminalDesktopNotification,
) {
    if userdata.is_null() || notification.is_null() {
        return;
    }
    unsafe {
        let cb = &mut *(userdata as *mut VtCallbacks);
        if cb.notifications.len() >= MAX_NOTIFICATIONS_PER_TICK {
            return;
        }
        let n = &*notification;
        let title_bytes = if !n.title.ptr.is_null() && n.title.len > 0 {
            std::slice::from_raw_parts(n.title.ptr, n.title.len)
        } else {
            &[]
        };
        let body_bytes = if !n.body.ptr.is_null() && n.body.len > 0 {
            std::slice::from_raw_parts(n.body.ptr, n.body.len)
        } else {
            &[]
        };
        let (title, _) = lossy_truncated_utf8(title_bytes, MAX_NOTIFICATION_TITLE_BYTES);
        let (body, _) = lossy_truncated_utf8(body_bytes, MAX_NOTIFICATION_BODY_BYTES);
        cb.notifications.push(NotificationEvent { title, body });
    }
}

extern "C" fn on_clipboard_write(
    _terminal: GhosttyTerminal,
    userdata: *mut c_void,
    write: *const GhosttyClipboardWrite,
) {
    if write.is_null() {
        return;
    }
    unsafe {
        let w = &*write;
        // Synchronous acknowledgement is required by libghostty-vt within this callback,
        // even when per-tick event queueing is rate-limited.
        let reply = GhosttyClipboardWriteReply {
            size: std::mem::size_of::<GhosttyClipboardWriteReply>(),
            result: GHOSTTY_CLIPBOARD_WRITE_RESULT_SUCCESS,
            remember: false,
        };
        if let Some(reply_fn) = w.reply {
            reply_fn(write, &reply);
        }

        if userdata.is_null() {
            return;
        }
        let cb = &mut *(userdata as *mut VtCallbacks);
        if cb.clipboard_writes.len() >= MAX_CLIPBOARD_WRITES_PER_TICK {
            return;
        }
        let location = match w.location {
            GHOSTTY_CLIPBOARD_LOCATION_SELECTION => "selection",
            GHOSTTY_CLIPBOARD_LOCATION_PRIMARY => "primary",
            _ => "standard",
        };

        if w.contents.is_null() || w.contents_len == 0 {
            cb.clipboard_writes.push(ClipboardWriteEvent {
                location,
                mime: String::new(),
                text: String::new(),
                byte_len: 0,
                truncated: false,
            });
            return;
        }

        let entries = std::slice::from_raw_parts(w.contents, w.contents_len);
        let selected = entries
            .iter()
            .find(|entry| {
                if entry.mime.ptr.is_null() || entry.mime.len == 0 {
                    return false;
                }
                let mime = std::slice::from_raw_parts(entry.mime.ptr, entry.mime.len);
                mime == b"text/plain" || mime.starts_with(b"text/plain;")
            })
            .unwrap_or(&entries[0]);

        let mime = if !selected.mime.ptr.is_null() && selected.mime.len > 0 {
            String::from_utf8_lossy(std::slice::from_raw_parts(
                selected.mime.ptr,
                selected.mime.len,
            ))
            .into_owned()
        } else {
            String::new()
        };
        let data_bytes = if !selected.data.ptr.is_null() && selected.data.len > 0 {
            std::slice::from_raw_parts(selected.data.ptr, selected.data.len)
        } else {
            &[]
        };
        let byte_len = data_bytes.len();
        let (text, truncated) = lossy_truncated_utf8(data_bytes, MAX_CLIPBOARD_PREVIEW_BYTES);
        cb.clipboard_writes.push(ClipboardWriteEvent {
            location,
            mime,
            text,
            byte_len,
            truncated,
        });
    }
}

extern "C" fn on_unknown_sequence(
    _terminal: GhosttyTerminal,
    userdata: *mut c_void,
    sequence: *const GhosttyTerminalUnknownSequence,
) {
    if userdata.is_null() || sequence.is_null() {
        return;
    }
    unsafe {
        let cb = &mut *(userdata as *mut VtCallbacks);
        if cb.unknown_sequences.len() >= MAX_UNKNOWN_SEQUENCES_PER_TICK {
            return;
        }
        let seq = &*sequence;
        let (kind, raw_str, truncated) = match seq.tag {
            GHOSTTY_TERMINAL_UNKNOWN_SEQUENCE_APC => {
                let apc = seq.value.apc;
                ("apc", apc.content, apc.truncated)
            }
            GHOSTTY_TERMINAL_UNKNOWN_SEQUENCE_OSC => {
                let osc = seq.value.osc;
                ("osc", osc.content, osc.truncated)
            }
            _ => return,
        };
        let content = if !raw_str.ptr.is_null() && raw_str.len > 0 {
            let slice = std::slice::from_raw_parts(raw_str.ptr, raw_str.len);
            String::from_utf8_lossy(slice).into_owned()
        } else {
            String::new()
        };
        cb.unknown_sequences.push(UnknownSequenceEvent {
            kind,
            content,
            truncated,
        });
    }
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

fn push_command_block(blocks: &mut VecDeque<CommandBlock>, block: CommandBlock) {
    if blocks.len() >= MAX_COMMAND_BLOCKS {
        blocks.pop_front();
    }
    blocks.push_back(block);
}

extern "C" fn on_semantic_prompt(
    terminal: GhosttyTerminal,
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

        let ts = now_ms();
        let cwd = read_terminal_pwd(terminal);
        match ev.kind {
            GHOSTTY_SEMANTIC_PROMPT_PROMPT_START => {
                let id = cb.next_command_block_id;
                cb.next_command_block_id = cb.next_command_block_id.saturating_add(1);
                push_command_block(
                    &mut cb.command_blocks,
                    CommandBlock {
                        id,
                        command: None,
                        cwd,
                        status: "prompt",
                        started_at_ms: ts,
                        finished_at_ms: None,
                        duration_ms: None,
                        exit_code: None,
                    },
                );
            }
            GHOSTTY_SEMANTIC_PROMPT_INPUT_START => {
                if let Some(last) = cb.command_blocks.back_mut() {
                    if last.status == "prompt" {
                        last.status = "input";
                        if last.cwd.is_empty() && !cwd.is_empty() {
                            last.cwd = cwd;
                        }
                    } else {
                        let id = cb.next_command_block_id;
                        cb.next_command_block_id = cb.next_command_block_id.saturating_add(1);
                        push_command_block(
                            &mut cb.command_blocks,
                            CommandBlock {
                                id,
                                command: None,
                                cwd,
                                status: "input",
                                started_at_ms: ts,
                                finished_at_ms: None,
                                duration_ms: None,
                                exit_code: None,
                            },
                        );
                    }
                } else {
                    let id = cb.next_command_block_id;
                    cb.next_command_block_id = cb.next_command_block_id.saturating_add(1);
                    push_command_block(
                        &mut cb.command_blocks,
                        CommandBlock {
                            id,
                            command: None,
                            cwd,
                            status: "input",
                            started_at_ms: ts,
                            finished_at_ms: None,
                            duration_ms: None,
                            exit_code: None,
                        },
                    );
                }
            }
            GHOSTTY_SEMANTIC_PROMPT_OUTPUT_START => {
                let updated = if let Some(last) = cb.command_blocks.back_mut() {
                    if last.status == "prompt" || last.status == "input" {
                        last.status = "running";
                        last.started_at_ms = ts;
                        if command.is_some() {
                            last.command = command.clone();
                        }
                        if !cwd.is_empty() {
                            last.cwd = cwd.clone();
                        }
                        Some(last.clone())
                    } else {
                        None
                    }
                } else {
                    None
                };
                let block = match updated {
                    Some(b) => b,
                    None => {
                        let id = cb.next_command_block_id;
                        cb.next_command_block_id = cb.next_command_block_id.saturating_add(1);
                        let b = CommandBlock {
                            id,
                            command: command.clone(),
                            cwd,
                            status: "running",
                            started_at_ms: ts,
                            finished_at_ms: None,
                            duration_ms: None,
                            exit_code: None,
                        };
                        push_command_block(&mut cb.command_blocks, b.clone());
                        b
                    }
                };
                push_bounded_latest(
                    &mut cb.command_block_updates,
                    block,
                    MAX_COMMAND_MARKS_PER_TICK,
                );
            }
            GHOSTTY_SEMANTIC_PROMPT_COMMAND_END => {
                let end_status = if exit_code.unwrap_or(0) == 0 {
                    "completed"
                } else {
                    "failed"
                };
                let updated = if let Some(last) = cb.command_blocks.back_mut() {
                    if last.status != "completed" && last.status != "failed" {
                        last.status = end_status;
                        last.exit_code = exit_code;
                        last.finished_at_ms = Some(ts);
                        last.duration_ms = Some(ts.saturating_sub(last.started_at_ms));
                        if last.command.is_none() && command.is_some() {
                            last.command = command.clone();
                        }
                        if last.cwd.is_empty() && !cwd.is_empty() {
                            last.cwd = cwd.clone();
                        }
                        Some(last.clone())
                    } else {
                        None
                    }
                } else {
                    None
                };
                let block = match updated {
                    Some(b) => b,
                    None => {
                        let id = cb.next_command_block_id;
                        cb.next_command_block_id = cb.next_command_block_id.saturating_add(1);
                        let b = CommandBlock {
                            id,
                            command: command.clone(),
                            cwd,
                            status: end_status,
                            started_at_ms: ts,
                            finished_at_ms: Some(ts),
                            duration_ms: Some(0),
                            exit_code,
                        };
                        push_command_block(&mut cb.command_blocks, b.clone());
                        b
                    }
                };
                push_bounded_latest(
                    &mut cb.command_block_updates,
                    block,
                    MAX_COMMAND_MARKS_PER_TICK,
                );
            }
            _ => {}
        }

        if cb.command_marks.len() < MAX_COMMAND_MARKS_PER_TICK {
            cb.command_marks.push(CommandMarkEvent {
                kind,
                prompt_kind,
                exit_code,
                command,
                error,
            });
        }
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
    pub mouse_encoder: GhosttyMouseEncoder,
    pub mouse_event: GhosttyMouseEvent,
    /// Raw heap pointer shared with C `userdata` to avoid `Box`'s `noalias`
    /// provenance invalidation while libghostty-vt holds the pointer across FFI calls.
    callbacks: *mut VtCallbacks,
}

impl VtEngine {
    #[inline]
    fn cb(&self) -> &VtCallbacks {
        // SAFETY: `self.callbacks` is allocated via `Box::into_raw` during construction and
        // freed in `Drop` strictly after `ghostty_terminal_free`. No C callback executes
        // while this short-lived shared borrow is held.
        unsafe { &*self.callbacks }
    }

    #[inline]
    fn cb_mut(&mut self) -> &mut VtCallbacks {
        // SAFETY: `self.callbacks` is exclusively owned by `self` and freed in `Drop`
        // strictly after `ghostty_terminal_free`. Callers must drop this short-lived
        // mutable borrow before invoking any FFI function that can invoke callbacks.
        unsafe { &mut *self.callbacks }
    }
    pub fn new(
        cols: u16,
        rows: u16,
        scrollback_max_bytes: usize,
        scrollback_max_lines: usize,
        appearance: AppearanceConfig,
    ) -> Result<Self, String> {
        Self::new_with_profile(
            cols,
            rows,
            scrollback_max_bytes,
            scrollback_max_lines,
            appearance,
            CapabilityProfile::Standard,
            None,
        )
    }

    pub fn new_with_profile(
        cols: u16,
        rows: u16,
        scrollback_max_bytes: usize,
        scrollback_max_lines: usize,
        appearance: AppearanceConfig,
        profile: CapabilityProfile,
        kitty_image_limit_override: Option<u64>,
    ) -> Result<Self, String> {
        let cols = cols.max(1);
        let rows = rows.max(1);
        let mut terminal: GhosttyTerminal = ptr::null_mut();
        let rc = unsafe { ghostty_terminal_new(ghostty_allocator(), &mut terminal, cols, rows) };
        if rc != GHOSTTY_SUCCESS || terminal.is_null() {
            return Err(format!("ghostty_terminal_new failed: {}", rc));
        }
        Self::init_from_terminal(
            terminal,
            scrollback_max_bytes,
            scrollback_max_lines,
            appearance,
            profile,
            kitty_image_limit_override,
            true,
        )
    }

    /// Wrap an existing `GhosttyTerminal` handle (e.g. decoded from a binary snapshot)
    /// into a fully configured `VtEngine`.
    ///
    /// Takes ownership of `terminal` (freeing it on error). Preserves the terminal's
    /// existing dimensions, grid, scrollback, and parser state without resizing or resetting.
    pub fn from_raw_terminal(
        terminal: GhosttyTerminal,
        scrollback_max_bytes: usize,
        scrollback_max_lines: usize,
        appearance: AppearanceConfig,
        profile: CapabilityProfile,
        kitty_image_limit_override: Option<u64>,
    ) -> Result<Self, String> {
        if terminal.is_null() {
            return Err("terminal handle must not be null".into());
        }
        Self::init_from_terminal(
            terminal,
            scrollback_max_bytes,
            scrollback_max_lines,
            appearance,
            profile,
            kitty_image_limit_override,
            false,
        )
    }

    fn init_from_terminal(
        terminal: GhosttyTerminal,
        scrollback_max_bytes: usize,
        scrollback_max_lines: usize,
        appearance: AppearanceConfig,
        profile: CapabilityProfile,
        kitty_image_limit_override: Option<u64>,
        apply_initial_resize: bool,
    ) -> Result<Self, String> {
        let mut render_state: GhosttyRenderState = ptr::null_mut();
        let mut row_iter: GhosttyRenderStateRowIterator = ptr::null_mut();
        let mut row_cells: GhosttyRenderStateRowCells = ptr::null_mut();
        let mut key_encoder: GhosttyKeyEncoder = ptr::null_mut();
        let mut key_event: GhosttyKeyEvent = ptr::null_mut();
        let mut mouse_encoder: GhosttyMouseEncoder = ptr::null_mut();
        let mut mouse_event: GhosttyMouseEvent = ptr::null_mut();

        unsafe {
            let alloc = ghostty_allocator();
            let init_ok = ghostty_render_state_new(alloc, &mut render_state)
                == GHOSTTY_SUCCESS
                && ghostty_render_state_row_iterator_new(alloc, &mut row_iter)
                    == GHOSTTY_SUCCESS
                && ghostty_render_state_row_cells_new(alloc, &mut row_cells)
                    == GHOSTTY_SUCCESS
                && ghostty_key_encoder_new(alloc, &mut key_encoder) == GHOSTTY_SUCCESS
                && ghostty_key_event_new(alloc, &mut key_event) == GHOSTTY_SUCCESS
                && ghostty_mouse_encoder_new(alloc, &mut mouse_encoder) == GHOSTTY_SUCCESS
                && ghostty_mouse_event_new(alloc, &mut mouse_event) == GHOSTTY_SUCCESS;
            if !init_ok {
                if !mouse_event.is_null() {
                    ghostty_mouse_event_free(mouse_event);
                }
                if !mouse_encoder.is_null() {
                    ghostty_mouse_encoder_free(mouse_encoder);
                }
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

        let mut cols: u16 = 0;
        let mut rows: u16 = 0;
        let mut width_px: u32 = 0;
        let mut height_px: u32 = 0;
        let mut sync_mode = GhosttyTerminalModeConfig {
            mode: GHOSTTY_MODE_SYNCHRONIZED_OUTPUT,
            value: false,
        };
        unsafe {
            ghostty_terminal_get(
                terminal,
                GHOSTTY_TERMINAL_DATA_COLS,
                &mut cols as *mut u16 as *mut c_void,
            );
            ghostty_terminal_get(
                terminal,
                GHOSTTY_TERMINAL_DATA_ROWS,
                &mut rows as *mut u16 as *mut c_void,
            );
            ghostty_terminal_get(
                terminal,
                GHOSTTY_TERMINAL_DATA_WIDTH_PX,
                &mut width_px as *mut u32 as *mut c_void,
            );
            ghostty_terminal_get(
                terminal,
                GHOSTTY_TERMINAL_DATA_HEIGHT_PX,
                &mut height_px as *mut u32 as *mut c_void,
            );
            ghostty_terminal_get(
                terminal,
                GHOSTTY_TERMINAL_DATA_MODE,
                &mut sync_mode as *mut GhosttyTerminalModeConfig as *mut c_void,
            );
        }
        let cols = cols.max(1);
        let rows = rows.max(1);
        let cell_width_px = if width_px > 0 {
            (width_px / cols as u32).max(1)
        } else {
            8
        };
        let cell_height_px = if height_px > 0 {
            (height_px / rows as u32).max(1)
        } else {
            16
        };

        let default_kitty_limit = match profile {
            CapabilityProfile::Standard => 0,
            CapabilityProfile::Rich => DEFAULT_RICH_KITTY_IMAGE_LIMIT_BYTES,
        };
        let kitty_image_limit = kitty_image_limit_override.unwrap_or(default_kitty_limit);

        let callbacks = Box::into_raw(Box::new(VtCallbacks {
            cols,
            rows,
            cell_width_px,
            cell_height_px,
            dark_scheme: appearance.dark,
            profile,
            kitty_image_limit,
            pty_replies: Vec::new(),
            paste_capture: None,
            title_dirty: false,
            pwd_dirty: false,
            sync_active: sync_mode.value,
            sync_frame_closed: false,
            command_marks: Vec::new(),
            command_blocks: VecDeque::new(),
            command_block_updates: Vec::new(),
            next_command_block_id: 1,
            progress_events: Vec::new(),
            notifications: Vec::new(),
            clipboard_writes: Vec::new(),
            unknown_sequences: Vec::new(),
            bell_count: 0,
        }));

        let mut engine = Self {
            terminal,
            render_state,
            row_iter,
            row_cells,
            key_encoder,
            key_event,
            mouse_encoder,
            mouse_event,
            callbacks,
        };

        engine.configure(
            scrollback_max_bytes,
            scrollback_max_lines,
            appearance,
            apply_initial_resize,
        )?;
        Ok(engine)
    }

    fn configure(
        &mut self,
        scrollback_max_bytes: usize,
        scrollback_max_lines: usize,
        appearance: AppearanceConfig,
        apply_initial_resize: bool,
    ) -> Result<(), String> {
        let cb_ptr = self.callbacks as *const c_void;
        let (kitty_limit, cols, rows, cell_width_px, cell_height_px) = {
            let cb = self.cb();
            (
                cb.kitty_image_limit,
                cb.cols,
                cb.rows,
                cb.cell_width_px,
                cb.cell_height_px,
            )
        };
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
                GHOSTTY_TERMINAL_OPT_BELL,
                on_bell as *const c_void,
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
                GHOSTTY_TERMINAL_OPT_CLIPBOARD_WRITE,
                on_clipboard_write as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_DESKTOP_NOTIFICATION,
                on_desktop_notification as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_PROGRESS_REPORT,
                on_progress_report as *const c_void,
            );
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_UNKNOWN_SEQUENCE,
                on_unknown_sequence as *const c_void,
            );
            let unknown_max_bytes = DEFAULT_UNKNOWN_MAX_BYTES;
            ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_UNKNOWN_MAX_BYTES,
                &unknown_max_bytes as *const usize as *const c_void,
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

            // Capability profile: Kitty graphics limit & glyph protocol
            let false_bool = false;
            let _ = ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_KITTY_IMAGE_STORAGE_LIMIT,
                &kitty_limit as *const u64 as *const c_void,
            );
            let _ = ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_GLYPH_PROTOCOL,
                &false_bool as *const bool as *const c_void,
            );

            // Hard memory caps for APC & OSC 5522 clipboard write buffers
            let apc_max_bytes = DEFAULT_APC_MAX_BYTES;
            let apc_max_bytes_kitty: usize = if kitty_limit > 0 {
                DEFAULT_KITTY_APC_MAX_BYTES
            } else {
                0
            };
            let clipboard_write_max_bytes = DEFAULT_CLIPBOARD_WRITE_MAX_BYTES;
            let _ = ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_APC_MAX_BYTES,
                &apc_max_bytes as *const usize as *const c_void,
            );
            let _ = ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_APC_MAX_BYTES_KITTY,
                &apc_max_bytes_kitty as *const usize as *const c_void,
            );
            let _ = ghostty_terminal_set(
                self.terminal,
                GHOSTTY_TERMINAL_OPT_CLIPBOARD_WRITE_MAX_BYTES,
                &clipboard_write_max_bytes as *const usize as *const c_void,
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

            // Initial cell pixel size (only for freshly created terminals; never resize a restored snapshot)
            if apply_initial_resize {
                let _ = ghostty_terminal_resize(
                    self.terminal,
                    cols,
                    rows,
                    cell_width_px,
                    cell_height_px,
                );
            }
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
            self.cb_mut().dark_scheme = d;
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
        let (cw, ch) = {
            let cb = self.cb_mut();
            let cw = cell_width_px.unwrap_or(cb.cell_width_px).max(1);
            let ch = cell_height_px.unwrap_or(cb.cell_height_px).max(1);
            cb.cols = cols;
            cb.rows = rows;
            cb.cell_width_px = cw;
            cb.cell_height_px = ch;
            (cw, ch)
        };
        let rc = unsafe { ghostty_terminal_resize(self.terminal, cols, rows, cw, ch) };
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_terminal_resize failed: {}", rc));
        }
        Ok(())
    }

    pub fn take_pty_replies(&mut self) -> Vec<Vec<u8>> {
        std::mem::take(&mut self.cb_mut().pty_replies)
    }

    pub fn take_command_marks(&mut self) -> Vec<CommandMarkEvent> {
        std::mem::take(&mut self.cb_mut().command_marks)
    }

    pub fn take_command_block_updates(&mut self) -> Vec<CommandBlock> {
        std::mem::take(&mut self.cb_mut().command_block_updates)
    }

    pub fn command_blocks(&self, limit: usize) -> Vec<CommandBlock> {
        let blocks = &self.cb().command_blocks;
        if limit == 0 || blocks.is_empty() {
            return Vec::new();
        }
        let len = blocks.len();
        let skip = len.saturating_sub(limit);
        blocks.iter().skip(skip).cloned().collect()
    }

    pub fn take_progress_events(&mut self) -> Vec<ProgressEvent> {
        std::mem::take(&mut self.cb_mut().progress_events)
    }

    pub fn take_notifications(&mut self) -> Vec<NotificationEvent> {
        std::mem::take(&mut self.cb_mut().notifications)
    }

    pub fn take_clipboard_writes(&mut self) -> Vec<ClipboardWriteEvent> {
        std::mem::take(&mut self.cb_mut().clipboard_writes)
    }

    pub fn take_unknown_sequences(&mut self) -> Vec<UnknownSequenceEvent> {
        std::mem::take(&mut self.cb_mut().unknown_sequences)
    }

    pub fn bell_count(&self) -> u64 {
        self.cb().bell_count
    }

    pub fn take_bell_count(&mut self) -> u64 {
        let cb = self.cb_mut();
        let count = cb.bell_count;
        cb.bell_count = 0;
        count
    }

    pub fn profile(&self) -> CapabilityProfile {
        self.cb().profile
    }

    pub fn kitty_image_limit(&self) -> u64 {
        self.cb().kitty_image_limit
    }

    pub fn take_sync_frame_closed(&mut self) -> bool {
        let cb = self.cb_mut();
        let v = cb.sync_frame_closed;
        cb.sync_frame_closed = false;
        v
    }

    pub fn take_title_dirty(&mut self) -> bool {
        let cb = self.cb_mut();
        let v = cb.title_dirty;
        cb.title_dirty = false;
        v
    }

    pub fn take_pwd_dirty(&mut self) -> bool {
        let cb = self.cb_mut();
        let v = cb.pwd_dirty;
        cb.pwd_dirty = false;
        v
    }

    pub fn sync_active(&self) -> bool {
        self.cb().sync_active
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

    pub fn memory_usage(&self) -> usize {
        let mut usage = GhosttyTerminalMemoryUsage {
            size: std::mem::size_of::<GhosttyTerminalMemoryUsage>(),
            ..Default::default()
        };
        let rc = unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_MEMORY_USAGE,
                &mut usage as *mut GhosttyTerminalMemoryUsage as *mut c_void,
            )
        };
        if rc != GHOSTTY_SUCCESS {
            return 0;
        }
        let total = usage
            .primary_resident_bytes
            .saturating_add(usage.primary_image_bytes)
            .saturating_add(usage.alternate_resident_bytes)
            .saturating_add(usage.alternate_image_bytes);
        usize::try_from(total).unwrap_or(usize::MAX)
    }

    pub fn vt_processing_error(&self) -> bool {
        let mut v = false;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_VT_PROCESSING_ERROR,
                &mut v as *mut bool as *mut c_void,
            );
        }
        v
    }

    pub fn cursor_at_prompt(&self) -> bool {
        let mut v = false;
        unsafe {
            ghostty_terminal_get(
                self.terminal,
                GHOSTTY_TERMINAL_DATA_CURSOR_AT_PROMPT,
                &mut v as *mut bool as *mut c_void,
            );
        }
        v
    }

    pub fn cell_width_px(&self) -> u32 {
        self.cb().cell_width_px
    }

    pub fn cell_height_px(&self) -> u32 {
        self.cb().cell_height_px
    }

    pub fn try_continuation_bytes(&self) -> Result<Vec<u8>, GhosttyResult> {
        let mut needed: usize = 0;
        let rc = unsafe {
            ghostty_terminal_continuation_buf(self.terminal, ptr::null_mut(), 0, &mut needed)
        };
        if rc == GHOSTTY_SUCCESS && needed == 0 {
            return Ok(Vec::new());
        }
        if rc != GHOSTTY_OUT_OF_SPACE || needed == 0 {
            return Err(rc);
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
            return Err(rc2);
        }
        buf.truncate(written);
        Ok(buf)
    }

    pub fn continuation_bytes(&self) -> Vec<u8> {
        self.try_continuation_bytes().unwrap_or_default()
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
        let alloc = ghostty_allocator();
        let rc = unsafe {
            riffet_ghostty_format_screen(
                self.terminal,
                opts as *const RiffetGhosttyFormatScreenOpts,
                alloc,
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
            ghostty_free(alloc, out_ptr, out_len);
            vec
        };
        Ok(bytes)
    }

    pub fn format_scrollback_range(
        &self,
        screen: i32,
        start_row: usize,
        row_count: usize,
        emit: i32,
        unwrap: bool,
        trim: bool,
    ) -> Result<ScrollbackRangeResult, String> {
        let opts = RiffetGhosttyScrollbackRangeOpts {
            screen,
            start_row,
            row_count,
            emit,
            unwrap,
            trim,
        };
        let mut out_ptr: *mut u8 = ptr::null_mut();
        let mut out_len: usize = 0;
        let mut total_scrollback_rows: usize = 0;
        let mut returned_rows: usize = 0;
        let alloc = ghostty_allocator();
        let rc = unsafe {
            riffet_ghostty_format_scrollback_range(
                self.terminal,
                &opts as *const RiffetGhosttyScrollbackRangeOpts,
                alloc,
                &mut out_ptr,
                &mut out_len,
                &mut total_scrollback_rows,
                &mut returned_rows,
            )
        };
        if rc != GHOSTTY_SUCCESS {
            return Err(format!(
                "riffet_ghostty_format_scrollback_range failed: {}",
                rc
            ));
        }
        let bytes = if !out_ptr.is_null() && out_len > 0 {
            unsafe {
                let slice = std::slice::from_raw_parts(out_ptr, out_len);
                let vec = slice.to_vec();
                ghostty_free(alloc, out_ptr, out_len);
                vec
            }
        } else {
            Vec::new()
        };
        Ok(ScrollbackRangeResult {
            bytes,
            total_scrollback_rows,
            returned_rows,
        })
    }

    fn selections_to_search_matches(&self, selections: &[GhosttySelection]) -> Vec<SearchMatch> {
        let mut matches = Vec::with_capacity(selections.len());
        for sel in selections {
            let mut start_screen = GhosttyPointCoordinate::default();
            let mut end_screen = GhosttyPointCoordinate::default();
            let start_rc = unsafe {
                ghostty_terminal_point_from_grid_ref(
                    self.terminal,
                    &sel.start,
                    GHOSTTY_POINT_TAG_SCREEN,
                    &mut start_screen,
                )
            };
            let end_rc = unsafe {
                ghostty_terminal_point_from_grid_ref(
                    self.terminal,
                    &sel.end,
                    GHOSTTY_POINT_TAG_SCREEN,
                    &mut end_screen,
                )
            };
            if start_rc != GHOSTTY_SUCCESS || end_rc != GHOSTTY_SUCCESS {
                continue;
            }

            let mut start_vp = GhosttyPointCoordinate::default();
            let viewport_start_row = unsafe {
                if ghostty_terminal_point_from_grid_ref(
                    self.terminal,
                    &sel.start,
                    GHOSTTY_POINT_TAG_VIEWPORT,
                    &mut start_vp,
                ) == GHOSTTY_SUCCESS
                {
                    Some(start_vp.y)
                } else {
                    None
                }
            };

            let mut end_vp = GhosttyPointCoordinate::default();
            let viewport_end_row = unsafe {
                if ghostty_terminal_point_from_grid_ref(
                    self.terminal,
                    &sel.end,
                    GHOSTTY_POINT_TAG_VIEWPORT,
                    &mut end_vp,
                ) == GHOSTTY_SUCCESS
                {
                    Some(end_vp.y)
                } else {
                    None
                }
            };

            matches.push(SearchMatch {
                start_row: start_screen.y,
                start_col: start_screen.x,
                end_row: end_screen.y,
                end_col: end_screen.x,
                viewport_start_row,
                viewport_end_row,
            });
        }
        matches
    }

    pub fn search(&self, needle: &str, max_matches: usize) -> Result<SearchResult, String> {
        let active_screen = if self.is_alternate_screen() {
            "alternate"
        } else {
            "primary"
        };
        if needle.is_empty() {
            return Ok(SearchResult {
                needle: String::new(),
                total_matches: 0,
                active_screen,
                matches: Vec::new(),
                truncated: false,
            });
        }

        struct SearchGuard(GhosttySearch);
        impl Drop for SearchGuard {
            fn drop(&mut self) {
                if !self.0.is_null() {
                    unsafe {
                        ghostty_search_free(self.0);
                    }
                }
            }
        }

        let mut raw_search: GhosttySearch = ptr::null_mut();
        let rc = unsafe { ghostty_search_new(ghostty_allocator(), &mut raw_search, self.terminal) };
        if rc != GHOSTTY_SUCCESS || raw_search.is_null() {
            return Err(format!("ghostty_search_new failed: {}", rc));
        }
        let search = SearchGuard(raw_search);

        let scroll_policy = GHOSTTY_SEARCH_SCROLL_NONE;
        let rc = unsafe {
            ghostty_search_set(
                search.0,
                GHOSTTY_SEARCH_OPT_SELECT_SCROLL,
                &scroll_policy as *const i32 as *const c_void,
            )
        };
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_search_set(SELECT_SCROLL) failed: {}", rc));
        }

        let needle_str = GhosttyString {
            ptr: needle.as_ptr(),
            len: needle.len(),
        };
        let rc = unsafe {
            ghostty_search_set(
                search.0,
                GHOSTTY_SEARCH_OPT_NEEDLE,
                &needle_str as *const GhosttyString as *const c_void,
            )
        };
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_search_set(NEEDLE) failed: {}", rc));
        }

        let rc = unsafe { ghostty_search_run(search.0) };
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_search_run failed: {}", rc));
        }

        let mut total_matches: usize = 0;
        let rc = unsafe {
            ghostty_search_get(
                search.0,
                GHOSTTY_SEARCH_DATA_TOTAL_MATCHES,
                &mut total_matches as *mut usize as *mut c_void,
            )
        };
        if rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_search_get(TOTAL_MATCHES) failed: {}", rc));
        }

        if total_matches == 0 || max_matches == 0 {
            return Ok(SearchResult {
                needle: needle.to_string(),
                total_matches,
                active_screen,
                matches: Vec::new(),
                truncated: total_matches > 0,
            });
        }

        let mut size_probe = GhosttySelectionBuffer {
            ptr: ptr::null_mut(),
            cap: 0,
            len: 0,
        };
        let probe_rc = unsafe {
            ghostty_search_get(
                search.0,
                GHOSTTY_SEARCH_DATA_MATCHES,
                &mut size_probe as *mut GhosttySelectionBuffer as *mut c_void,
            )
        };
        if probe_rc != GHOSTTY_SUCCESS && probe_rc != GHOSTTY_OUT_OF_SPACE {
            return Err(format!(
                "ghostty_search_get(MATCHES probe) failed: {}",
                probe_rc
            ));
        }
        if size_probe.len == 0 {
            return Ok(SearchResult {
                needle: needle.to_string(),
                total_matches,
                active_screen,
                matches: Vec::new(),
                truncated: total_matches > 0,
            });
        }

        if size_probe.len > MAX_SEARCH_ALLOC_MATCHES {
            // Avoid multi-million-entry allocations when single-char needles hit huge scrollbacks.
            // Fall back to bounded viewport matches when within the allocation cap.
            let mut vp_probe = GhosttySelectionBuffer {
                ptr: ptr::null_mut(),
                cap: 0,
                len: 0,
            };
            let vp_probe_rc = unsafe {
                ghostty_search_get(
                    search.0,
                    GHOSTTY_SEARCH_DATA_VIEWPORT_MATCHES,
                    &mut vp_probe as *mut GhosttySelectionBuffer as *mut c_void,
                )
            };
            let matches = if (vp_probe_rc == GHOSTTY_SUCCESS
                || vp_probe_rc == GHOSTTY_OUT_OF_SPACE)
                && vp_probe.len > 0
                && vp_probe.len <= MAX_SEARCH_ALLOC_MATCHES
            {
                let mut vp_selections = vec![GhosttySelection::default(); vp_probe.len];
                let mut vp_buf = GhosttySelectionBuffer {
                    ptr: vp_selections.as_mut_ptr(),
                    cap: vp_selections.len(),
                    len: 0,
                };
                let vp_fill_rc = unsafe {
                    ghostty_search_get(
                        search.0,
                        GHOSTTY_SEARCH_DATA_VIEWPORT_MATCHES,
                        &mut vp_buf as *mut GhosttySelectionBuffer as *mut c_void,
                    )
                };
                if vp_fill_rc == GHOSTTY_SUCCESS {
                    let count = vp_buf.len.min(vp_selections.len()).min(max_matches);
                    self.selections_to_search_matches(&vp_selections[..count])
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            };

            return Ok(SearchResult {
                needle: needle.to_string(),
                total_matches,
                active_screen,
                matches,
                truncated: true,
            });
        }

        let mut selections = vec![GhosttySelection::default(); size_probe.len];
        let mut buf = GhosttySelectionBuffer {
            ptr: selections.as_mut_ptr(),
            cap: selections.len(),
            len: 0,
        };
        let fill_rc = unsafe {
            ghostty_search_get(
                search.0,
                GHOSTTY_SEARCH_DATA_MATCHES,
                &mut buf as *mut GhosttySelectionBuffer as *mut c_void,
            )
        };
        if fill_rc != GHOSTTY_SUCCESS {
            return Err(format!("ghostty_search_get(MATCHES) failed: {}", fill_rc));
        }

        let count = buf.len.min(selections.len()).min(max_matches);
        let matches = self.selections_to_search_matches(&selections[..count]);
        let truncated = buf.len > count || total_matches > matches.len();

        Ok(SearchResult {
            needle: needle.to_string(),
            total_matches,
            active_screen,
            matches,
            truncated,
        })
    }

    /// Encode paste via `ghostty_terminal_paste` (respects mode 2004, strips body ESC/C1/NUL, CRLF/LF->CR).
    pub fn paste(&mut self, text: &str) -> Result<Vec<u8>, String> {
        if text.is_empty() {
            return Ok(Vec::new());
        }
        // Strip NUL, 7-bit ESC, and Unicode C1 control chars (U+0080..=U+009F) while preserving
        // all valid non-ASCII Unicode (CJK, Japanese, Emoji, combining marks), and normalize
        // CRLF / LF -> CR uniformly across bracketed and unbracketed paste modes.
        let mut sanitized = String::with_capacity(text.len());
        let mut chars = text.chars().peekable();
        while let Some(ch) = chars.next() {
            if ch == '\0' || ch == '\x1b' || ('\u{0080}'..='\u{009F}').contains(&ch) {
                continue;
            }
            if ch == '\r' {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                sanitized.push('\r');
                continue;
            }
            if ch == '\n' {
                sanitized.push('\r');
                continue;
            }
            sanitized.push(ch);
        }
        let sanitized = sanitized.into_bytes();
        if sanitized.is_empty() {
            return Ok(Vec::new());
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

        self.cb_mut().paste_capture = Some(Vec::with_capacity(sanitized.len() + 16));
        let mut pasted = false;
        let rc = unsafe { ghostty_terminal_paste(self.terminal, &req, &mut pasted) };
        let captured = self.cb_mut().paste_capture.take().unwrap_or_default();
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
        let last_content_row = self
            .read_text("plain_trimmed", Some(0))
            .ok()
            .and_then(|text| {
                text.split('\n')
                    .enumerate()
                    .filter(|(_, line)| !line.trim().is_empty())
                    .last()
                    .map(|(row, _)| row + 1)
            });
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
            "lastContentRow": last_content_row,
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
            "memoryUsageBytes": self.memory_usage(),
            "vtProcessingError": self.vt_processing_error(),
            "cursorAtPrompt": self.cursor_at_prompt(),
        })
    }
}

impl Drop for VtEngine {
    fn drop(&mut self) {
        unsafe {
            if !self.mouse_event.is_null() {
                ghostty_mouse_event_free(self.mouse_event);
            }
            if !self.mouse_encoder.is_null() {
                ghostty_mouse_encoder_free(self.mouse_encoder);
            }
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
                self.terminal = ptr::null_mut();
            }
            // Free callbacks strictly after `ghostty_terminal_free` so C can never
            // dereference `userdata` during teardown.
            if !self.callbacks.is_null() {
                drop(Box::from_raw(self.callbacks));
                self.callbacks = ptr::null_mut();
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
