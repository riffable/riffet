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
pub mod scope;
pub mod search;
pub mod server;
pub mod symbols;
pub mod trigram;
pub mod watcher;

use std::fmt;
use std::sync::atomic::{AtomicUsize, Ordering};

static CONFIGURED_THREADS: AtomicUsize = AtomicUsize::new(0);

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
