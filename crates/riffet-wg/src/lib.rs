//! `riffet_wg`: Generic userspace WireGuard + `smoltcp` TCP/IP stack +
//! in-process loopback HTTP/CONNECT proxy.
//!
//! Runs inside the host app process with zero OS `VpnService` or TUN
//! privileges: the app's HTTP/WebSocket/SSE client routes matching traffic
//! through `127.0.0.1:<port>`, which this crate bridges onto a userspace
//! `smoltcp` IP interface backed by `boringtun` (standard WireGuard by default,
//! with optional Noise handshake identifier and TCP length-framing overrides).

pub mod capi;
pub mod config;
pub mod error;
pub mod frame;
pub mod http_proxy;
pub mod jni;
pub mod log;
pub mod net;
pub mod proxy;
pub mod stack;
pub mod wg;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
