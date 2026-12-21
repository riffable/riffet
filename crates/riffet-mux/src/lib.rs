pub mod allocator;
pub mod cli;
pub mod ffi;
pub mod hook;
pub mod keys;
pub mod mouse;
pub mod proc_info;
pub mod protocol;
pub mod pty;
pub mod seed;
pub mod server;
pub mod snapshot;
pub mod surface;
pub mod vt;

pub const MUX_VERSION: &str = "0.1.0";
pub const VT_VERSION: &str = "1.0.2";
pub const PROTOCOL_VERSION: u32 = 1;
pub const MUX_BUILD_HASH: &str = env!("RIFFET_MUX_BUILD_HASH");
