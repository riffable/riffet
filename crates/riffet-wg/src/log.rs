//! Minimal Android logcat / host stderr logger for `riffet_wg`.

#[cfg(target_os = "android")]
mod imp {
    use std::ffi::{c_char, c_int, CString};

    const ANDROID_LOG_INFO: c_int = 4;
    const ANDROID_LOG_WARN: c_int = 5;
    const ANDROID_LOG_ERROR: c_int = 6;

    extern "C" {
        fn __android_log_write(prio: c_int, tag: *const c_char, text: *const c_char) -> c_int;
    }

    fn write(prio: c_int, msg: &str) {
        let tag = b"riffet-wg\0";
        let text = CString::new(msg).unwrap_or_else(|_| CString::new("(invalid utf8)").unwrap());
        unsafe {
            __android_log_write(prio, tag.as_ptr() as *const c_char, text.as_ptr());
        }
    }

    pub fn info(msg: &str) {
        write(ANDROID_LOG_INFO, msg);
    }
    pub fn warn(msg: &str) {
        write(ANDROID_LOG_WARN, msg);
    }
    pub fn error(msg: &str) {
        write(ANDROID_LOG_ERROR, msg);
    }
}

#[cfg(not(target_os = "android"))]
mod imp {
    /// Writes one line to the host's callback when it asked for the log, otherwise to stderr.
    fn write(severity: i32, msg: &str) {
        if crate::capi::notify_c_log(severity, msg) {
            return;
        }
        let tag = match severity {
            0 => "INFO",
            1 => "WARN",
            _ => "ERROR",
        };
        eprintln!("[riffet-wg] {tag} {msg}");
    }

    pub fn info(msg: &str) {
        write(0, msg);
    }
    pub fn warn(msg: &str) {
        write(1, msg);
    }
    pub fn error(msg: &str) {
        write(2, msg);
    }
}

pub use imp::{error, info, warn};
