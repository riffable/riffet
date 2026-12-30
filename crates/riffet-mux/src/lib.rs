#[cfg(unix)]
pub mod allocator;
#[cfg(unix)]
pub mod cli;
#[cfg(unix)]
pub mod ffi;
#[cfg(unix)]
pub mod hook;
#[cfg(unix)]
pub mod keys;
#[cfg(unix)]
pub mod mouse;
#[cfg(unix)]
pub mod proc_info;
#[cfg(unix)]
pub mod protocol;
#[cfg(unix)]
pub mod pty;
#[cfg(unix)]
pub mod seed;
#[cfg(unix)]
pub mod server;
#[cfg(unix)]
pub mod snapshot;
#[cfg(unix)]
pub mod surface;
#[cfg(unix)]
pub mod vt;

#[cfg(windows)]
#[path = "cli_win.rs"]
pub mod cli;
#[cfg(windows)]
pub mod conpty;

pub const MUX_VERSION: &str = "0.1.0";
pub const VT_VERSION: &str = "1.0.2";
pub const PROTOCOL_VERSION: u32 = 1;
pub const MUX_BUILD_HASH: &str = env!("RIFFET_MUX_BUILD_HASH");
