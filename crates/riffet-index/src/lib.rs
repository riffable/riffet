//! Riffet's native workspace search and incremental indexing engine.
//!
//! The crate is both a library (`riffet_index`) and a daemon/CLI binary
//! (`riffet-index`). It is intentionally self-contained: the scoring, glob,
//! scope and frame semantics here are faithful Rust ports of the TypeScript
//! implementations under `apps/server/src/workspace/`.

mod change_log;
pub mod cli;
pub mod paths;
pub mod protocol;
mod references;
pub mod scope;
pub mod search;
pub mod server;
pub mod symbols;
pub mod sync;
pub mod trigram;
pub mod watcher;

use std::fmt;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;

static CONFIGURED_THREADS: AtomicUsize = AtomicUsize::new(0);

fn bg_priority_enabled_from_env(val: Option<&str>) -> bool {
    match val {
        Some(v) => !matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "normal" | "off" | "0"
        ),
        None => true,
    }
}

fn bg_priority_enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| {
        let val = std::env::var("RIFFET_BG_PRIORITY").ok();
        bg_priority_enabled_from_env(val.as_deref())
    })
}

/// Lower the calling background thread's OS CPU and I/O scheduling priority so
/// indexing, directory walking, and reconciliation yield to interactive
/// foreground workloads. Opt out by setting `RIFFET_BG_PRIORITY` to `"normal"`,
/// `"off"`, or `"0"`. Safe and idempotent to call on any background thread;
/// never call on the main accept loop or foreground RPC reader/writer threads.
pub(crate) fn lower_background_thread_priority() {
    if !bg_priority_enabled() {
        return;
    }

    #[cfg(target_os = "linux")]
    unsafe {
        // On Linux, PRIO_PROCESS with who = 0 targets only the calling thread's
        // TID, leaving foreground accept/RPC threads at normal priority.
        let _ = libc::setpriority(libc::PRIO_PROCESS, 0, 10);
        // Best-effort idle I/O scheduling class (IOPRIO_WHO_PROCESS = 1,
        // IOPRIO_CLASS_IDLE = 3 << 13). Ignore EPERM/ENOSYS in containers.
        let _ = libc::syscall(libc::SYS_ioprio_set, 1i32, 0i32, 3i32 << 13);
    }

    #[cfg(target_os = "macos")]
    unsafe {
        // QOS_CLASS_UTILITY = 0x15 (<sys/qos.h>).
        const QOS_CLASS_UTILITY: libc::c_uint = 0x15;
        extern "C" {
            fn pthread_set_qos_class_self_np(
                qos_class: libc::c_uint,
                relative_priority: libc::c_int,
            ) -> libc::c_int;
        }
        let _ = pthread_set_qos_class_self_np(QOS_CLASS_UTILITY, 0);
    }
}

/// Configure the global worker thread count (rayon pool + parallel directory walk).
/// Passing `0` leaves default sizing untouched; non-zero values are clamped to `1..=64`.
pub fn configure_threads(n: usize) {
    if n == 0 {
        return;
    }
    let clamped = n.clamp(1, 64);
    CONFIGURED_THREADS.store(clamped, Ordering::Relaxed);
    let _ = rayon::ThreadPoolBuilder::new()
        .num_threads(clamped)
        .start_handler(|_| lower_background_thread_priority())
        .build_global();
}

/// Initialize the global rayon background pool with low OS thread priority.
/// When `threads > 0`, also configures worker thread count (`1..=64`); when `0`,
/// leaves default sizing untouched while still applying low priority to every
/// rayon worker thread.
pub fn init_background_pool(threads: usize) {
    if threads > 0 {
        configure_threads(threads);
        return;
    }
    let _ = rayon::ThreadPoolBuilder::new()
        .start_handler(|_| lower_background_thread_priority())
        .build_global();
}

pub(crate) fn worker_threads() -> usize {
    CONFIGURED_THREADS.load(Ordering::Relaxed)
}

/// Error codes returned to RPC clients. The wire shape is
/// `{ "ok": false, "code": "<CODE>", "error": "<message>" }`.
#[derive(Debug, Clone)]
pub struct AppError {
    pub code: String,
    pub message: String,
}

impl AppError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn invalid_query(message: impl Into<String>) -> Self {
        Self::new("INVALID_QUERY", message)
    }

    pub fn invalid_request(message: impl Into<String>) -> Self {
        Self::new("INVALID_REQUEST", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("NOT_FOUND", message)
    }

    pub fn io(message: impl fmt::Display) -> Self {
        Self::new("IO_ERROR", message.to_string())
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for AppError {}

impl From<std::io::Error> for AppError {
    fn from(value: std::io::Error) -> Self {
        AppError::io(value)
    }
}

impl From<serde_json::Error> for AppError {
    fn from(value: serde_json::Error) -> Self {
        AppError::invalid_request(value.to_string())
    }
}

pub type Result<T> = std::result::Result<T, AppError>;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Deterministic SHA-256 of the crate source tree, computed by `build.rs`
/// with the same framing as `scripts/build-index.mjs#computeIndexSourceHash`.
pub const BUILD_HASH: &str = env!("RIFFET_INDEX_BUILD_HASH");

#[cfg(test)]
mod priority_tests {
    use super::*;

    #[test]
    fn bg_priority_env_opt_out_values() {
        assert!(bg_priority_enabled_from_env(None));
        assert!(bg_priority_enabled_from_env(Some("")));
        assert!(bg_priority_enabled_from_env(Some("low")));
        assert!(bg_priority_enabled_from_env(Some("1")));
        assert!(!bg_priority_enabled_from_env(Some("normal")));
        assert!(!bg_priority_enabled_from_env(Some("NORMAL")));
        assert!(!bg_priority_enabled_from_env(Some(" off ")));
        assert!(!bg_priority_enabled_from_env(Some("0")));
    }

    #[cfg(target_os = "linux")]
    fn current_thread_nice() -> i32 {
        unsafe {
            *libc::__errno_location() = 0;
            let nice = libc::getpriority(libc::PRIO_PROCESS, 0);
            let errno = *libc::__errno_location();
            assert_eq!(errno, 0, "getpriority failed with errno={errno}");
            nice
        }
    }

    #[test]
    fn lower_background_thread_priority_demotes_spawned_thread_only() {
        #[cfg(target_os = "linux")]
        let parent_before = current_thread_nice();

        let worker_result = std::thread::spawn(|| {
            lower_background_thread_priority();
            // Idempotent when called more than once on the same thread.
            lower_background_thread_priority();
            #[cfg(target_os = "linux")]
            {
                current_thread_nice()
            }
            #[cfg(not(target_os = "linux"))]
            {
                0i32
            }
        })
        .join()
        .expect("background priority worker thread should not panic");

        #[cfg(target_os = "linux")]
        {
            let parent_after = current_thread_nice();
            assert_eq!(
                parent_after, parent_before,
                "parent thread nice must remain unchanged"
            );
            if bg_priority_enabled() {
                assert!(
                    worker_result >= 10,
                    "expected spawned background thread nice >= 10, got {worker_result}"
                );
            }
        }
        #[cfg(not(target_os = "linux"))]
        let _ = worker_result;
    }
}
