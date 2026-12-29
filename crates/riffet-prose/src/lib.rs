//! `riffet-prose` — Cross-platform incremental Markdown & rich-content IR,
//! 14-role syntax highlighter, word-level diff, and offline vector math layout engine.

pub mod diff;
pub mod directives;
pub mod excerpt;
pub mod file_access;
pub mod highlight;
pub mod ir;
pub mod jni;
pub mod math_layout;
pub mod parser;
pub mod preprocess;
#[cfg(feature = "node-preview")]
mod preview;
pub mod stream;
pub mod wire;

use std::cell::Cell;
use std::ffi::c_char;
use std::panic::catch_unwind;
use std::ptr;
use std::slice;

pub const BUILD_HASH: &str = env!("RIFFET_PROSE_BUILD_HASH");

const BUILD_HASH_CSTR: &str = concat!(env!("RIFFET_PROSE_BUILD_HASH"), "\0");

/// Owned heap byte buffer returned across C-ABI (Node-API, Swift XCFramework).
/// Always release with `riffet_prose_free_buf(buf.ptr, buf.len, buf.cap)`.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct RiffetProseBuf {
    pub ptr: *mut u8,
    pub len: usize,
    pub cap: usize,
}

impl RiffetProseBuf {
    fn empty() -> Self {
        Self {
            ptr: ptr::null_mut(),
            len: 0,
            cap: 0,
        }
    }

    fn from_vec(mut v: Vec<u8>) -> Self {
        let len = v.len();
        let cap = v.capacity();
        let ptr = v.as_mut_ptr();
        std::mem::forget(v);
        Self { ptr, len, cap }
    }
}

thread_local! {
    static LAST_WASM_BUF: Cell<(usize, usize, usize)> = const { Cell::new((0, 0, 0)) };
}

fn clear_wasm_buf() {
    let prev = LAST_WASM_BUF.replace((0, 0, 0));
    if prev.0 != 0 && prev.2 > 0 {
        unsafe {
            let _ = Vec::from_raw_parts(prev.0 as *mut u8, prev.1, prev.2);
        }
    }
}

fn store_wasm_buf(v: Vec<u8>) -> usize {
    clear_wasm_buf();
    let buf = RiffetProseBuf::from_vec(v);
    LAST_WASM_BUF.set((buf.ptr as usize, buf.len, buf.cap));
    buf.len
}

unsafe fn slice_str<'a>(ptr: *const u8, len: usize) -> std::borrow::Cow<'a, str> {
    if ptr.is_null() || len == 0 {
        return std::borrow::Cow::Borrowed("");
    }
    let bytes = slice::from_raw_parts(ptr, len);
    String::from_utf8_lossy(bytes)
}

#[no_mangle]
pub extern "C" fn riffet_prose_build_hash() -> *const c_char {
    BUILD_HASH_CSTR.as_ptr().cast()
}

#[no_mangle]
pub extern "C" fn riffet_prose_build_hash_len() -> usize {
    BUILD_HASH.len()
}

#[no_mangle]
pub extern "C" fn riffet_prose_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        let _ = Vec::from_raw_parts(ptr, 0, len.max(1));
    }
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_free_buf(ptr: *mut u8, len: usize, cap: usize) {
    if !ptr.is_null() && cap > 0 {
        let _ = Vec::from_raw_parts(ptr, len, cap);
    }
}

// ── Native C-ABI (Node-API / Swift XCFramework) ───────────────────────────────

/// # Safety
/// Both inputs must remain readable for their respective byte lengths during this call.
#[cfg(feature = "node-preview")]
#[no_mangle]
pub unsafe extern "C" fn riffet_prose_preview(
    ptr: *const u8,
    len: usize,
    request_ptr: *const u8,
    request_len: usize,
) -> RiffetProseBuf {
    catch_unwind(|| {
        let data = if len == 0 {
            &[]
        } else {
            slice::from_raw_parts(ptr, len)
        };
        let request = slice_str(request_ptr, request_len);
        preview::project(data, &request).map(RiffetProseBuf::from_vec)
    })
    .ok()
    .flatten()
    .unwrap_or_else(RiffetProseBuf::empty)
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_parse(
    ptr: *const u8,
    len: usize,
    flags: u32,
) -> RiffetProseBuf {
    catch_unwind(|| {
        let text = slice_str(ptr, len);
        let doc = parser::parse_document(&text, flags);
        RiffetProseBuf::from_vec(wire::encode_document(&doc))
    })
    .unwrap_or_else(|_| RiffetProseBuf::empty())
}

#[no_mangle]
pub extern "C" fn riffet_prose_stream_new(flags: u32) -> u64 {
    catch_unwind(|| stream::stream_new(flags)).unwrap_or(0)
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_stream_update(
    handle: u64,
    ptr: *const u8,
    len: usize,
    is_streaming: u32,
) -> RiffetProseBuf {
    catch_unwind(|| {
        let text = slice_str(ptr, len);
        let doc = stream::stream_update(handle, &text, is_streaming != 0);
        RiffetProseBuf::from_vec(wire::encode_document(&doc))
    })
    .unwrap_or_else(|_| RiffetProseBuf::empty())
}

#[no_mangle]
pub extern "C" fn riffet_prose_stream_free(handle: u64) {
    let _ = catch_unwind(|| stream::stream_free(handle));
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_highlight(
    lang_ptr: *const u8,
    lang_len: usize,
    code_ptr: *const u8,
    code_len: usize,
) -> RiffetProseBuf {
    catch_unwind(|| {
        let lang = slice_str(lang_ptr, lang_len);
        let code = slice_str(code_ptr, code_len);
        let hl = highlight::highlight_doc(&lang, &code);
        RiffetProseBuf::from_vec(wire::encode_highlight(&hl))
    })
    .unwrap_or_else(|_| RiffetProseBuf::empty())
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_math_layout(
    tex_ptr: *const u8,
    tex_len: usize,
    display_mode: u32,
) -> RiffetProseBuf {
    catch_unwind(|| {
        let tex = slice_str(tex_ptr, tex_len);
        let scene = math_layout::layout_math(&tex, display_mode != 0);
        RiffetProseBuf::from_vec(wire::encode_math_scene(&scene))
    })
    .unwrap_or_else(|_| RiffetProseBuf::empty())
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_visible_text(ptr: *const u8, len: usize) -> RiffetProseBuf {
    catch_unwind(|| {
        let text = slice_str(ptr, len);
        RiffetProseBuf::from_vec(preprocess::visible_text_fast(&text).into_bytes())
    })
    .unwrap_or_else(|_| RiffetProseBuf::empty())
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_excerpt(
    ptr: *const u8,
    len: usize,
    max_visible: u32,
    max_raw: u32,
) -> RiffetProseBuf {
    catch_unwind(|| {
        let text = slice_str(ptr, len);
        let res = excerpt::excerpt_markdown(&text, max_visible, max_raw);
        let json = serde_json::to_vec(&res).unwrap_or_default();
        RiffetProseBuf::from_vec(json)
    })
    .unwrap_or_else(|_| RiffetProseBuf::empty())
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_slice_selection(
    ptr: *const u8,
    len: usize,
    vis_start: u32,
    vis_end: u32,
) -> RiffetProseBuf {
    catch_unwind(|| {
        let text = slice_str(ptr, len);
        let res = parser::slice_selection(&text, vis_start, vis_end);
        let json = serde_json::to_vec(&res).unwrap_or_default();
        RiffetProseBuf::from_vec(json)
    })
    .unwrap_or_else(|_| RiffetProseBuf::empty())
}

// ── WASM Single-Value Return Helpers ──────────────────────────────────────────

#[no_mangle]
pub extern "C" fn riffet_prose_wasm_result_ptr() -> *const u8 {
    LAST_WASM_BUF.get().0 as *const u8
}

#[no_mangle]
pub extern "C" fn riffet_prose_wasm_result_len() -> usize {
    LAST_WASM_BUF.get().1
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_wasm_parse(ptr: *const u8, len: usize, flags: u32) -> usize {
    catch_unwind(|| {
        let text = slice_str(ptr, len);
        let doc = parser::parse_document(&text, flags);
        store_wasm_buf(wire::encode_document(&doc))
    })
    .unwrap_or_else(|_| {
        clear_wasm_buf();
        0
    })
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_wasm_stream_update(
    handle: u32,
    ptr: *const u8,
    len: usize,
    is_streaming: u32,
) -> usize {
    catch_unwind(|| {
        let text = slice_str(ptr, len);
        let doc = stream::stream_update(handle as u64, &text, is_streaming != 0);
        store_wasm_buf(wire::encode_document(&doc))
    })
    .unwrap_or_else(|_| {
        clear_wasm_buf();
        0
    })
}

/// The optional Web delta export appends three little-endian counts to an
/// ordinary RPRS suffix. The original export always returns a complete document.
#[no_mangle]
pub unsafe extern "C" fn riffet_prose_wasm_stream_delta(
    handle: u32,
    ptr: *const u8,
    len: usize,
    is_streaming: u32,
) -> usize {
    catch_unwind(|| {
        let text = slice_str(ptr, len);
        let (prefix, doc) = stream::stream_frame(handle as u64, &text, is_streaming != 0, true);
        store_wasm_delta(prefix, &doc)
    })
    .unwrap_or_else(|_| {
        clear_wasm_buf();
        0
    })
}

fn store_wasm_delta(prefix: stream::PublishedPrefix, doc: &ir::ProseDocument) -> usize {
    let mut bytes = wire::encode_document(doc);
    bytes.extend_from_slice(&(prefix.blocks as u32).to_le_bytes());
    bytes.extend_from_slice(&(prefix.headings as u32).to_le_bytes());
    bytes.extend_from_slice(&prefix.visible_u16.to_le_bytes());
    store_wasm_buf(bytes)
}

/// base_bytes == 0: full input and output. Otherwise append to that UTF-8
/// length and return a stream delta. Zero result means the base is unavailable.
#[no_mangle]
pub unsafe extern "C" fn riffet_prose_wasm_stream_patch(
    handle: u32,
    ptr: *const u8,
    len: usize,
    is_streaming: u32,
    base_bytes: usize,
) -> usize {
    catch_unwind(|| {
        let text = slice_str(ptr, len);
        let (prefix, doc) =
            stream::stream_patch(handle as u64, &text, base_bytes, is_streaming != 0)?;
        Some(if base_bytes == 0 {
            store_wasm_buf(wire::encode_document(&doc))
        } else {
            store_wasm_delta(prefix, &doc)
        })
    })
    .ok()
    .flatten()
    .unwrap_or_else(|| {
        clear_wasm_buf();
        0
    })
}

#[no_mangle]
pub extern "C" fn riffet_prose_wasm_stream_new(flags: u32) -> u32 {
    catch_unwind(|| stream::stream_new(flags) as u32).unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn riffet_prose_wasm_stream_free(handle: u32) {
    let _ = catch_unwind(|| stream::stream_free(handle as u64));
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_wasm_highlight(
    lang_ptr: *const u8,
    lang_len: usize,
    code_ptr: *const u8,
    code_len: usize,
) -> usize {
    catch_unwind(|| {
        let lang = slice_str(lang_ptr, lang_len);
        let code = slice_str(code_ptr, code_len);
        let hl = highlight::highlight_doc(&lang, &code);
        store_wasm_buf(wire::encode_highlight(&hl))
    })
    .unwrap_or_else(|_| {
        clear_wasm_buf();
        0
    })
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_wasm_math_layout(
    tex_ptr: *const u8,
    tex_len: usize,
    display_mode: u32,
) -> usize {
    catch_unwind(|| {
        let tex = slice_str(tex_ptr, tex_len);
        let scene = math_layout::layout_math(&tex, display_mode != 0);
        store_wasm_buf(wire::encode_math_scene(&scene))
    })
    .unwrap_or_else(|_| {
        clear_wasm_buf();
        0
    })
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_wasm_visible_text(ptr: *const u8, len: usize) -> usize {
    catch_unwind(|| {
        let text = slice_str(ptr, len);
        store_wasm_buf(preprocess::visible_text_fast(&text).into_bytes())
    })
    .unwrap_or_else(|_| {
        clear_wasm_buf();
        0
    })
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_wasm_excerpt(
    ptr: *const u8,
    len: usize,
    max_visible: u32,
    max_raw: u32,
) -> usize {
    catch_unwind(|| {
        let text = slice_str(ptr, len);
        let res = excerpt::excerpt_markdown(&text, max_visible, max_raw);
        store_wasm_buf(serde_json::to_vec(&res).unwrap_or_default())
    })
    .unwrap_or_else(|_| {
        clear_wasm_buf();
        0
    })
}

#[no_mangle]
pub unsafe extern "C" fn riffet_prose_wasm_slice_selection(
    ptr: *const u8,
    len: usize,
    vis_start: u32,
    vis_end: u32,
) -> usize {
    catch_unwind(|| {
        let text = slice_str(ptr, len);
        let res = parser::slice_selection(&text, vis_start, vis_end);
        store_wasm_buf(serde_json::to_vec(&res).unwrap_or_default())
    })
    .unwrap_or_else(|_| {
        clear_wasm_buf();
        0
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_wasm_buf_resets_pointer_and_length() {
        let len = store_wasm_buf(b"stale-result".to_vec());
        assert_eq!(len, 12);
        assert_eq!(riffet_prose_wasm_result_len(), 12);
        assert!(!riffet_prose_wasm_result_ptr().is_null());

        clear_wasm_buf();
        assert_eq!(riffet_prose_wasm_result_len(), 0);
        assert!(riffet_prose_wasm_result_ptr().is_null());
    }
}
