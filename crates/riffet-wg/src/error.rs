//! Error taxonomy for `riffet_wg`.

use thiserror::Error;

#[derive(Debug, Error)]
pub enum WgError {
    #[error("invalid tunnel config JSON: {0}")]
    Json(#[from] serde_json::Error),

    #[error("invalid config: {0}")]
    Config(String),

    #[error("invalid {field}: {detail}")]
    Key { field: &'static str, detail: String },

    #[error("endpoint must be host:port, got {0:?}")]
    Endpoint(String),

    #[error("invalid CIDR {0:?}")]
    Cidr(String),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("handle {0} is not active")]
    NoSuchHandle(i64),
}

pub type Result<T> = std::result::Result<T, WgError>;
