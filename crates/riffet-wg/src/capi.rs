//! Platform-neutral C ABI for non-JVM hosts (iOS/macOS via Kotlin/Native cinterop or Swift).
//!
//! The JNI bridge in [`crate::jni`] owns the Android surface; this module exports the same
//! start/port/stop/version lifecycle as plain `extern "C"` symbols so the crate can be linked as
//! a static library into an XCFramework. A single process-wide down callback is sufficient:
//! Riffet runs at most one active network channel per process.

#![allow(clippy::missing_safety_doc)]

use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use std::sync::atomic::{AtomicPtr, Ordering};

use crate::config::TunnelConfig;
use crate::error::WgError;
use crate::proxy::{self, handles};

/// `void (*)(uint64_t handle, const char* reason, void* userdata)`; `reason` is valid only for
/// the duration of the call.
pub type DownCallback = extern "C" fn(handle: u64, reason: *const c_char, userdata: *mut c_void);

static DOWN_FN: AtomicPtr<()> = AtomicPtr::new(ptr::null_mut());
static DOWN_CTX: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());

/// `void (*)(uint64_t handle, void* userdata)`: the session completed its first handshake.
pub type UpCallback = extern "C" fn(handle: u64, userdata: *mut c_void);

static UP_FN: AtomicPtr<()> = AtomicPtr::new(ptr::null_mut());
static UP_CTX: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());

/// `void (*)(int severity, const char* text, void* userdata)`: one line of the engine's log.
pub type LogCallback = extern "C" fn(severity: c_int, text: *const c_char, userdata: *mut c_void);

static LOG_FN: AtomicPtr<()> = AtomicPtr::new(ptr::null_mut());
static LOG_CTX: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());

/// Registers the process-wide log callback. Pass `None` to clear.
///
/// The engine's log otherwise goes to stderr, which a device has no way of showing. A host that
/// keeps a record it can read back takes the log through this callback.
#[no_mangle]
pub unsafe extern "C" fn riffet_wg_set_log_callback(callback: Option<LogCallback>, userdata: *mut c_void) {
    let fn_ptr = callback
        .map(|cb| cb as *const () as *mut ())
        .unwrap_or(ptr::null_mut());
    LOG_FN.store(fn_ptr, Ordering::Release);
    LOG_CTX.store(userdata, Ordering::Release);
}

/// Hands one line of the engine's log to the callback registered through
/// [`riffet_wg_set_log_callback`]. Says whether a callback took it.
pub fn notify_c_log(severity: c_int, text: &str) -> bool {
    let fn_ptr = LOG_FN.load(Ordering::Acquire);
    if fn_ptr.is_null() {
        return false;
    }
    let callback: LogCallback = unsafe { std::mem::transmute::<*const (), LogCallback>(fn_ptr as *const ()) };
    let ctx = LOG_CTX.load(Ordering::Acquire);
    let text_c = CString::new(text).unwrap_or_else(|_| CString::new("(invalid utf8)").unwrap());
    // `LogCallback` is a plain `extern "C" fn` pointer, so invoking it is safe.
    callback(severity, text_c.as_ptr(), ctx);
    true
}

/// Registers the process-wide first-handshake callback. Pass `None` to clear.
///
/// The local proxy accepts connections as soon as the session starts, before the peer has
/// answered, so "started" does not mean the tunnel works. This callback is that signal.
#[no_mangle]
pub unsafe extern "C" fn riffet_wg_set_up_callback(callback: Option<UpCallback>, userdata: *mut c_void) {
    let fn_ptr = callback
        .map(|cb| cb as *const () as *mut ())
        .unwrap_or(ptr::null_mut());
    UP_FN.store(fn_ptr, Ordering::Release);
    UP_CTX.store(userdata, Ordering::Release);
}

/// Tells the host that the tunnel completed its first handshake. No-op when no callback is set.
pub fn notify_c_up(handle: i64) {
    let fn_ptr = UP_FN.load(Ordering::Acquire);
    if fn_ptr.is_null() {
        return;
    }
    let callback: UpCallback = unsafe { std::mem::transmute::<*const (), UpCallback>(fn_ptr as *const ()) };
    let ctx = UP_CTX.load(Ordering::Acquire);
    callback(handle as u64, ctx);
}

#[no_mangle]
pub unsafe extern "C" fn riffet_wg_set_down_callback(
    callback: Option<DownCallback>,
    userdata: *mut c_void,
) {
    let fn_ptr = callback
        .map(|cb| cb as *const () as *mut ())
        .unwrap_or(ptr::null_mut());
    DOWN_FN.store(fn_ptr, Ordering::Release);
    DOWN_CTX.store(userdata, Ordering::Release);
}

/// Fan out an abnormal transport termination to the C callback registered via
/// [`riffet_wg_set_down_callback`]. Called from the proxy runner; no-op when none is set.
pub fn notify_c_down(handle: i64, reason: &str) {
    let fn_ptr = DOWN_FN.load(Ordering::Acquire);
    if fn_ptr.is_null() {
        return;
    }
    let callback: DownCallback = unsafe { std::mem::transmute::<*const (), DownCallback>(fn_ptr as *const ()) };
    let ctx = DOWN_CTX.load(Ordering::Acquire);
    let reason_c = CString::new(reason).unwrap_or_else(|_| CString::new("unknown").unwrap());
    // `DownCallback` is a plain `extern "C" fn` pointer, so invoking it is safe.
    callback(handle as u64, reason_c.as_ptr(), ctx);
}

fn start_inner(config_json: &str) -> Result<i64, WgError> {
    let parsed = TunnelConfig::parse(config_json).and_then(TunnelConfig::into_parsed)?;
    let handle = handles().alloc_id();
    let session = proxy::spawn(handle, parsed)?;
    handles().insert(handle, session);
    Ok(handle)
}

fn panic_message(payload: &Box<dyn std::any::Any + Send>) -> String {
    if let Some(s) = payload.downcast_ref::<&'static str>() {
        s.to_string()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic".to_string()
    }
}

/// Starts a proxy session from a JSON config. Returns a non-zero handle, or 0 on failure.
///
/// # Safety
/// `config_json` must be a valid NUL-terminated UTF-8 string or null.
#[no_mangle]
pub unsafe extern "C" fn riffet_wg_start(config_json: *const c_char) -> u64 {
    if config_json.is_null() {
        crate::log::error("riffet_wg_start: configJson was null");
        return 0;
    }
    let json = match CStr::from_ptr(config_json).to_str() {
        Ok(text) => text,
        Err(_) => {
            crate::log::error("riffet_wg_start: configJson is not valid UTF-8");
            return 0;
        }
    };
    let outcome = catch_unwind(AssertUnwindSafe(|| start_inner(json)));
    match outcome {
        Ok(Ok(handle)) => handle as u64,
        Ok(Err(err)) => {
            crate::log::error(&format!("riffet_wg_start failed: {err}"));
            0
        }
        Err(payload) => {
            let msg = panic_message(&payload);
            crate::log::error(&format!("riffet_wg_start panic: {msg}"));
            0
        }
    }
}

/// Loopback proxy port for a handle, or 0 when the handle is unknown.
#[no_mangle]
pub extern "C" fn riffet_wg_port(handle: u64) -> u32 {
    handles().port(handle as i64).map(u32::from).unwrap_or(0)
}

/// Stops a session. Safe to call with 0 or an unknown handle.
#[no_mangle]
pub extern "C" fn riffet_wg_stop(handle: u64) {
    if handle == 0 {
        return;
    }
    let outcome = catch_unwind(AssertUnwindSafe(|| {
        let _ = handles().stop(handle as i64);
    }));
    if let Err(payload) = outcome {
        let msg = panic_message(&payload);
        crate::log::error(&format!("riffet_wg_stop panic: {msg}"));
    }
}

/// Static NUL-terminated version string, e.g. `0.1.0-boringtun-smoltcp`.
#[no_mangle]
pub extern "C" fn riffet_wg_version() -> *const c_char {
    const VERSION_BORING: &[u8] = concat!(env!("CARGO_PKG_VERSION"), "-boringtun-smoltcp\0").as_bytes();
    const VERSION_SKELETON: &[u8] = concat!(env!("CARGO_PKG_VERSION"), "-skeleton-smoltcp\0").as_bytes();
    let bytes: &'static [u8] = if cfg!(feature = "boringtun") {
        VERSION_BORING
    } else {
        VERSION_SKELETON
    };
    bytes.as_ptr() as *const c_char
}
