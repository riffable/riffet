//! Native loopback `hook` and `statusline` subcommands.
//!
//! Replaces per-hook Node.js cold starts (`hook-cli.mjs`, `statusline-cli.mjs`)
//! with zero-dependency Rust implementations that preserve exact wire, CLI flag,
//! descriptor-validation, retry, and fail-open parity.

use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs::File;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const MAX_BODY_BYTES: usize = 1024 * 1024;
const MAX_CONFIG_BYTES: usize = 8192;
const MAX_DESCRIPTOR_BYTES: u64 = 4096;
const MAX_HEADER_BYTES: usize = 64 * 1024;
pub const DESCRIPTOR_NAME: &str = "claude-hook.json";
pub const DESCRIPTOR_MAX_AGE_MS: f64 = 30_000.0;
const DESCRIPTOR_POLL_MS: u64 = 200;
const PERMISSION_BRIDGE_WAIT_MS: u64 = 8_000;
const DEFAULT_TIMEOUT_MS: u64 = 10 * 60_000;
const STATUSLINE_TIMEOUT_MS: u64 = 10_000;
const MAX_SOCKET_TIMEOUT_SECS: u64 = 3600;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HookTarget {
    pub url: String,
    pub port: u16,
    pub hook_path: String,
    pub token: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DescriptorState {
    Live(HookTarget),
    Absent,
    Stale,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostResult {
    pub text: Option<String>,
    pub refused: bool,
}

#[derive(Debug, Default, Clone)]
struct EnvSnapshot {
    riffet_state_dir: Option<String>,
    home: Option<PathBuf>,
    hook_url: Option<String>,
    claude_hook_url: Option<String>,
    hook_token: Option<String>,
    claude_hook_token: Option<String>,
}

impl EnvSnapshot {
    fn from_process() -> Self {
        Self {
            riffet_state_dir: std::env::var("RIFFET_STATE_DIR").ok(),
            home: std::env::var_os("HOME").map(PathBuf::from),
            hook_url: std::env::var("RIFFET_HOOK_URL").ok(),
            claude_hook_url: std::env::var("RIFFET_CLAUDE_HOOK_URL").ok(),
            hook_token: std::env::var("RIFFET_HOOK_TOKEN").ok(),
            claude_hook_token: std::env::var("RIFFET_CLAUDE_HOOK_TOKEN").ok(),
        }
    }

    fn env_target(&self) -> Option<HookTarget> {
        let url = non_empty(self.hook_url.as_deref())
            .or_else(|| non_empty(self.claude_hook_url.as_deref()))?;
        let token = non_empty(self.hook_token.as_deref())
            .or_else(|| non_empty(self.claude_hook_token.as_deref()))?;
        parse_hook_target(url, token)
    }

    fn default_descriptor_path(&self) -> Option<PathBuf> {
        default_descriptor_path_with(self.riffet_state_dir.as_deref(), self.home.clone())
    }
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.filter(|s| !s.is_empty())
}

#[cfg(unix)]
fn fallback_home_dir() -> Option<PathBuf> {
    use std::ffi::CStr;
    use std::os::unix::ffi::OsStrExt;
    let uid = unsafe { libc::geteuid() };
    let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
    let mut res: *mut libc::passwd = std::ptr::null_mut();
    let mut buf = vec![0u8; 4096];
    let rc = unsafe {
        libc::getpwuid_r(
            uid,
            &mut pwd,
            buf.as_mut_ptr() as *mut libc::c_char,
            buf.len(),
            &mut res,
        )
    };
    if rc == 0 && !res.is_null() && !pwd.pw_dir.is_null() {
        let bytes = unsafe { CStr::from_ptr(pwd.pw_dir) }.to_bytes();
        if !bytes.is_empty() {
            return Some(PathBuf::from(std::ffi::OsStr::from_bytes(bytes)));
        }
    }
    None
}

#[cfg(not(unix))]
fn fallback_home_dir() -> Option<PathBuf> {
    None
}

fn default_descriptor_path_with(state_dir: Option<&str>, home: Option<PathBuf>) -> Option<PathBuf> {
    if let Some(dir) = state_dir.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(PathBuf::from(dir).join(DESCRIPTOR_NAME));
    }
    let home_dir = home
        .filter(|p| !p.as_os_str().is_empty())
        .or_else(fallback_home_dir)?;
    Some(
        home_dir
            .join(".local")
            .join("share")
            .join("riffet")
            .join(DESCRIPTOR_NAME),
    )
}

pub fn default_descriptor_path() -> Option<PathBuf> {
    EnvSnapshot::from_process().default_descriptor_path()
}

/// Validates and parses a loopback `http://127.0.0.1[:<port>][/<prefix>]` hook target
/// with no credentials and a non-empty token.
pub fn parse_hook_target(url: &str, token: &str) -> Option<HookTarget> {
    if token.is_empty() || token.bytes().any(|b| b == b'\r' || b == b'\n' || b == 0) {
        return None;
    }
    if url.len() < 7 || !url[..7].eq_ignore_ascii_case("http://") {
        return None;
    }
    if url.bytes().any(|b| b <= 0x1f || b == 0x7f) {
        return None;
    }
    let after_scheme = &url[7..];
    let authority_end = after_scheme
        .find(|c| c == '/' || c == '?' || c == '#')
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.is_empty() || authority.contains('@') {
        return None;
    }

    let (host, port) = match authority.split_once(':') {
        Some((h, p)) => {
            let port = if p.is_empty() {
                80u16
            } else {
                if !p.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                p.parse::<u16>().ok()?
            };
            (h, port)
        }
        None => (authority, 80u16),
    };
    if host != "127.0.0.1" {
        return None;
    }

    let rest = &after_scheme[authority_end..];
    let without_fragment = rest.split('#').next().unwrap_or("");
    let (raw_path, query) = match without_fragment.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (without_fragment, None),
    };
    if raw_path.bytes().any(|b| b == b' ') {
        return None;
    }
    let hook_path = match query {
        Some(q) => {
            let base = if raw_path.is_empty() { "/" } else { raw_path };
            format!("{}?{}/hook", base, q)
        }
        None => {
            let prefix = raw_path.trim_end_matches('/');
            format!("{}/hook", prefix)
        }
    };

    Some(HookTarget {
        url: url.to_string(),
        port,
        hook_path,
        token: token.to_string(),
    })
}

pub fn is_hook_target(url: &str, token: &str) -> bool {
    parse_hook_target(url, token).is_some()
}

#[cfg(unix)]
fn pid_alive(pid: libc::pid_t) -> bool {
    if pid <= 0 {
        return false;
    }
    if unsafe { libc::kill(pid, 0) } == 0 {
        return true;
    }
    io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(not(unix))]
fn pid_alive(_pid: i32) -> bool {
    false
}

fn now_epoch_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

pub fn read_hook_descriptor(path: &Path) -> DescriptorState {
    read_hook_descriptor_at(path, now_epoch_ms())
}

pub fn read_hook_descriptor_at(path: &Path, now_ms: f64) -> DescriptorState {
    let file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return DescriptorState::Absent,
        Err(_) => return DescriptorState::Stale,
    };
    let meta = match file.metadata() {
        Ok(m) => m,
        Err(_) => return DescriptorState::Stale,
    };
    if !meta.is_file() || meta.len() > MAX_DESCRIPTOR_BYTES {
        return DescriptorState::Stale;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let euid = unsafe { libc::geteuid() };
        if meta.uid() != euid || (meta.mode() & 0o077) != 0 {
            return DescriptorState::Stale;
        }
    }

    let Some(bytes) = read_bounded(file, MAX_DESCRIPTOR_BYTES as usize) else {
        return DescriptorState::Stale;
    };
    let Ok(data) = serde_json::from_slice::<Value>(&bytes) else {
        return DescriptorState::Stale;
    };
    let Some(obj) = data.as_object() else {
        return DescriptorState::Stale;
    };

    let Some(url) = obj.get("url").and_then(|v| v.as_str()) else {
        return DescriptorState::Stale;
    };
    let Some(token) = obj.get("token").and_then(|v| v.as_str()) else {
        return DescriptorState::Stale;
    };
    let Some(target) = parse_hook_target(url, token) else {
        return DescriptorState::Stale;
    };

    let Some(pid_i64) = obj.get("pid").and_then(|v| v.as_i64()) else {
        return DescriptorState::Stale;
    };
    if pid_i64 <= 0 || pid_i64 > i32::MAX as i64 || !pid_alive(pid_i64 as libc::pid_t) {
        return DescriptorState::Stale;
    }

    let Some(heartbeat_at) = obj.get("heartbeatAt").and_then(|v| v.as_f64()) else {
        return DescriptorState::Stale;
    };
    if !heartbeat_at.is_finite() || (now_ms - heartbeat_at).abs() > DESCRIPTOR_MAX_AGE_MS {
        return DescriptorState::Stale;
    }

    DescriptorState::Live(target)
}

fn read_bounded<R: Read>(mut reader: R, max_bytes: usize) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => return Some(buf),
            Ok(n) => {
                if buf.len().saturating_add(n) > max_bytes {
                    return None;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        }
    }
}

fn splitmix64(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

pub fn generate_uuid_v4() -> String {
    let mut bytes = [0u8; 16];
    let filled = File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .is_ok();
    if !filled {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        let pid = std::process::id() as u64;
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let stack_addr = (&bytes as *const [u8; 16]) as u64;
        let mut seed = nanos
            ^ pid.rotate_left(32)
            ^ seq.wrapping_mul(0x517c_c1b7_2722_0a95)
            ^ stack_addr;
        let lo = splitmix64(&mut seed);
        let hi = splitmix64(&mut seed);
        bytes[..8].copy_from_slice(&lo.to_le_bytes());
        bytes[8..].copy_from_slice(&hi.to_le_bytes());
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15],
    )
}

fn remaining_timeout(deadline: Instant) -> io::Result<Duration> {
    let now = Instant::now();
    if now >= deadline {
        return Err(io::Error::new(io::ErrorKind::TimedOut, "deadline exceeded"));
    }
    let rem = deadline.saturating_duration_since(now);
    Ok(rem
        .min(Duration::from_secs(MAX_SOCKET_TIMEOUT_SECS))
        .max(Duration::from_millis(1)))
}

fn read_with_deadline(
    stream: &mut TcpStream,
    buf: &mut [u8],
    deadline: Instant,
) -> io::Result<usize> {
    loop {
        let timeout = remaining_timeout(deadline)?;
        stream.set_read_timeout(Some(timeout))?;
        match stream.read(buf) {
            Ok(n) => return Ok(n),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock || e.kind() == io::ErrorKind::TimedOut =>
            {
                if Instant::now() >= deadline {
                    return Err(io::Error::new(io::ErrorKind::TimedOut, "deadline exceeded"));
                }
                continue;
            }
            Err(e) => return Err(e),
        }
    }
}

fn write_all_with_deadline(
    stream: &mut TcpStream,
    mut data: &[u8],
    deadline: Instant,
) -> io::Result<()> {
    while !data.is_empty() {
        let timeout = remaining_timeout(deadline)?;
        stream.set_write_timeout(Some(timeout))?;
        match stream.write(data) {
            Ok(0) => return Err(io::Error::new(io::ErrorKind::WriteZero, "write zero")),
            Ok(n) => data = &data[n..],
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock || e.kind() == io::ErrorKind::TimedOut =>
            {
                if Instant::now() >= deadline {
                    return Err(io::Error::new(io::ErrorKind::TimedOut, "deadline exceeded"));
                }
                continue;
            }
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

struct DeadlineReader<'a> {
    stream: &'a mut TcpStream,
    deadline: Instant,
    buf: Vec<u8>,
    pos: usize,
}

impl<'a> DeadlineReader<'a> {
    fn new(stream: &'a mut TcpStream, deadline: Instant) -> Self {
        Self {
            stream,
            deadline,
            buf: Vec::with_capacity(4096),
            pos: 0,
        }
    }

    fn fill_more(&mut self) -> io::Result<usize> {
        if self.pos > 0 {
            if self.pos == self.buf.len() {
                self.buf.clear();
                self.pos = 0;
            } else if self.pos >= 8192 {
                self.buf.drain(..self.pos);
                self.pos = 0;
            }
        }
        let mut tmp = [0u8; 8192];
        let n = read_with_deadline(self.stream, &mut tmp, self.deadline)?;
        if n > 0 {
            self.buf.extend_from_slice(&tmp[..n]);
        }
        Ok(n)
    }

    fn read_headers(&mut self, max_bytes: usize) -> io::Result<Vec<u8>> {
        loop {
            let unread = &self.buf[self.pos..];
            if let Some(idx) = find_subslice(unread, b"\r\n\r\n") {
                if idx > max_bytes {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "headers too large",
                    ));
                }
                let out = unread[..idx].to_vec();
                self.pos += idx + 4;
                return Ok(out);
            }
            if unread.len() > max_bytes {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "headers too large",
                ));
            }
            if self.fill_more()? == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "eof before end of headers",
                ));
            }
        }
    }

    fn read_line_crlf(&mut self, max_len: usize) -> io::Result<Vec<u8>> {
        loop {
            let unread = &self.buf[self.pos..];
            if let Some(idx) = find_subslice(unread, b"\r\n") {
                if idx > max_len {
                    return Err(io::Error::new(io::ErrorKind::InvalidData, "line too long"));
                }
                let out = unread[..idx].to_vec();
                self.pos += idx + 2;
                return Ok(out);
            }
            if unread.len() > max_len + 2 {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "line too long"));
            }
            if self.fill_more()? == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "eof before crlf",
                ));
            }
        }
    }

    fn read_exact_into(&mut self, out: &mut Vec<u8>, mut needed: usize) -> io::Result<()> {
        while needed > 0 {
            let avail = self.buf.len() - self.pos;
            if avail > 0 {
                let take = avail.min(needed);
                out.extend_from_slice(&self.buf[self.pos..self.pos + take]);
                self.pos += take;
                needed -= take;
                continue;
            }
            if self.fill_more()? == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "unexpected eof in body",
                ));
            }
        }
        Ok(())
    }

    fn read_to_eof_bounded(&mut self, max_bytes: usize) -> io::Result<Vec<u8>> {
        let unread = &self.buf[self.pos..];
        if unread.len() > max_bytes {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "body too large"));
        }
        let mut out = unread.to_vec();
        self.buf.clear();
        self.pos = 0;
        let mut tmp = [0u8; 8192];
        loop {
            let n = read_with_deadline(self.stream, &mut tmp, self.deadline)?;
            if n == 0 {
                return Ok(out);
            }
            if out.len().saturating_add(n) > max_bytes {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "body too large"));
            }
            out.extend_from_slice(&tmp[..n]);
        }
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn read_chunked_body(reader: &mut DeadlineReader<'_>, max_bytes: usize) -> io::Result<Vec<u8>> {
    let mut body = Vec::new();
    loop {
        let line = reader.read_line_crlf(4096)?;
        let line_str = std::str::from_utf8(&line)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid chunk header"))?;
        let size_hex = line_str.split(';').next().unwrap_or("").trim();
        if size_hex.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "empty chunk size",
            ));
        }
        let chunk_size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid chunk size"))?;
        if chunk_size == 0 {
            let mut trailer_count = 0usize;
            loop {
                let trailer = reader.read_line_crlf(4096)?;
                if trailer.is_empty() {
                    return Ok(body);
                }
                trailer_count += 1;
                if trailer_count > 128 {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "too many trailers",
                    ));
                }
            }
        }
        if body
            .len()
            .checked_add(chunk_size)
            .map_or(true, |total| total > max_bytes)
        {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "body too large"));
        }
        reader.read_exact_into(&mut body, chunk_size)?;
        let mut crlf = Vec::with_capacity(2);
        reader.read_exact_into(&mut crlf, 2)?;
        if crlf != b"\r\n" {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "missing chunk crlf",
            ));
        }
    }
}

/// Posts `body` to `target` over loopback HTTP/1.1 using `std::net::TcpStream`.
///
/// `refused: true` is returned ONLY when TCP connect fails with `ConnectionRefused`
/// before a connection is established. Once connected, all transport or protocol
/// errors return `refused: false` so delivered hooks are never retried.
pub fn post_hook(
    target: &HookTarget,
    body: &[u8],
    deadline: Instant,
    discovery_deadline: Instant,
) -> PostResult {
    let now = Instant::now();
    if now >= deadline {
        return PostResult {
            text: None,
            refused: false,
        };
    }

    let connect_deadline = if discovery_deadline > now {
        discovery_deadline
    } else {
        deadline
    };
    let connect_timeout = connect_deadline
        .saturating_duration_since(now)
        .min(Duration::from_secs(MAX_SOCKET_TIMEOUT_SECS))
        .max(Duration::from_millis(1));

    let addr = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, target.port));
    let mut stream = match TcpStream::connect_timeout(&addr, connect_timeout) {
        Ok(s) => s,
        Err(e) => {
            return PostResult {
                text: None,
                refused: e.kind() == io::ErrorKind::ConnectionRefused,
            };
        }
    };

    let _ = stream.set_nodelay(true);
    match exchange_http(&mut stream, target, body, deadline) {
        Ok(text) => PostResult {
            text,
            refused: false,
        },
        Err(_) => PostResult {
            text: None,
            refused: false,
        },
    }
}

fn exchange_http(
    stream: &mut TcpStream,
    target: &HookTarget,
    body: &[u8],
    deadline: Instant,
) -> io::Result<Option<String>> {
    let header = format!(
        "POST {} HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Authorization: Bearer {}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         \r\n",
        target.hook_path,
        target.port,
        target.token,
        body.len(),
    );

    write_all_with_deadline(stream, header.as_bytes(), deadline)?;
    write_all_with_deadline(stream, body, deadline)?;

    let mut reader = DeadlineReader::new(stream, deadline);
    let raw_headers = reader.read_headers(MAX_HEADER_BYTES)?;
    let headers_str = std::str::from_utf8(&raw_headers)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "non-utf8 headers"))?;

    let mut lines = headers_str.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing status line"))?;
    let mut parts = status_line.split_ascii_whitespace();
    let version = parts
        .next()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing http version"))?;
    if !version.starts_with("HTTP/1.") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unsupported http version",
        ));
    }
    let status_code: u16 = parts
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid status code"))?;
    if !(200..=299).contains(&status_code) {
        return Ok(None);
    }

    let mut is_chunked = false;
    let mut content_length: Option<usize> = None;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let name = name.trim();
        let value = value.trim();
        if name.eq_ignore_ascii_case("transfer-encoding") {
            if value
                .split(',')
                .any(|tok| tok.trim().eq_ignore_ascii_case("chunked"))
            {
                is_chunked = true;
            }
        } else if name.eq_ignore_ascii_case("content-length") {
            let parsed: usize = value.parse().map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidData, "invalid content-length")
            })?;
            if let Some(prev) = content_length {
                if prev != parsed {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "conflicting content-length",
                    ));
                }
            }
            content_length = Some(parsed);
        }
    }

    let body_bytes = if is_chunked {
        read_chunked_body(&mut reader, MAX_BODY_BYTES)?
    } else if let Some(len) = content_length {
        if len > MAX_BODY_BYTES {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "body too large"));
        }
        let mut out = Vec::with_capacity(len.min(64 * 1024));
        reader.read_exact_into(&mut out, len)?;
        out
    } else {
        reader.read_to_eof_bounded(MAX_BODY_BYTES)?
    };

    let text = String::from_utf8(body_bytes)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "non-utf8 response body"))?;
    Ok(Some(text))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct HookArgs {
    config_path: Option<PathBuf>,
    descriptor_path: Option<PathBuf>,
    owner: Option<String>,
    timeout_ms: u64,
}

fn parse_hook_args(args: &[String]) -> HookArgs {
    let mut flagged = HashSet::new();
    let mut flag_value = |flag: &str| -> Option<String> {
        let idx = args.iter().position(|a| a == flag)?;
        flagged.insert(idx);
        flagged.insert(idx + 1);
        args.get(idx + 1).cloned()
    };

    let config_path = flag_value("--config").map(PathBuf::from);
    let descriptor_path = flag_value("--descriptor").map(PathBuf::from);
    let owner = flag_value("--owner").filter(|s| !s.is_empty());

    let timeout_arg = args
        .iter()
        .enumerate()
        .find(|(idx, arg)| {
            !flagged.contains(idx) && !arg.is_empty() && arg.bytes().all(|b| b.is_ascii_digit())
        })
        .and_then(|(_, arg)| arg.parse::<u64>().ok());

    let timeout_ms = match timeout_arg {
        Some(v) if v > 0 && v <= i32::MAX as u64 => v,
        _ => DEFAULT_TIMEOUT_MS,
    };

    HookArgs {
        config_path,
        descriptor_path,
        owner,
        timeout_ms,
    }
}

fn read_config_target(path: &Path) -> Option<HookTarget> {
    let file = File::open(path).ok()?;
    let bytes = read_bounded(file, MAX_CONFIG_BYTES)?;
    let config: Value = serde_json::from_slice(&bytes).ok()?;
    let url = config.get("url").and_then(|v| v.as_str())?;
    let token = config.get("token").and_then(|v| v.as_str())?;
    parse_hook_target(url, token)
}

fn run_hook_io<R: Read, W: Write>(args: &[String], stdin: R, mut stdout: W, env: &EnvSnapshot) {
    let parsed_args = parse_hook_args(args);

    let target = if let Some(ref config_path) = parsed_args.config_path {
        match read_config_target(config_path) {
            Some(t) => Some(t),
            None => return,
        }
    } else if parsed_args.descriptor_path.is_none() {
        env.env_target()
    } else {
        None
    };

    let Some(raw_stdin) = read_bounded(stdin, MAX_BODY_BYTES) else {
        return;
    };
    let Ok(mut payload) = serde_json::from_slice::<Value>(&raw_stdin) else {
        return;
    };

    let is_permission_request = payload
        .get("hook_event_name")
        .and_then(|v| v.as_str())
        == Some("PermissionRequest");

    if let Some(ref owner) = parsed_args.owner {
        if let Value::Object(ref mut map) = payload {
            map.insert("riffet_owner".to_string(), Value::String(owner.clone()));
        }
    }

    let Ok(body) = serde_json::to_vec(&json!({
        "deliveryId": generate_uuid_v4(),
        "payload": payload,
    })) else {
        return;
    };

    let started_at = Instant::now();
    let deadline = started_at + Duration::from_millis(parsed_args.timeout_ms);
    let wait_ms = if parsed_args.config_path.is_none() && is_permission_request {
        PERMISSION_BRIDGE_WAIT_MS
    } else {
        0
    };
    let discovery_deadline = deadline.min(started_at + Duration::from_millis(wait_ms));
    let descriptor = parsed_args
        .descriptor_path
        .clone()
        .or_else(|| env.default_descriptor_path());

    let mut result = target
        .as_ref()
        .map(|t| post_hook(t, &body, deadline, discovery_deadline));

    if parsed_args.config_path.is_none() && result.as_ref().map_or(true, |r| r.refused) {
        if let Some(ref descriptor_path) = descriptor {
            loop {
                if let DescriptorState::Live(found) = read_hook_descriptor(descriptor_path) {
                    let attempt = post_hook(&found, &body, deadline, discovery_deadline);
                    let refused = attempt.refused;
                    result = Some(attempt);
                    if !refused {
                        break;
                    }
                }
                let now = Instant::now();
                if now >= discovery_deadline {
                    break;
                }
                let remaining = discovery_deadline.saturating_duration_since(now);
                thread::sleep(remaining.min(Duration::from_millis(DESCRIPTOR_POLL_MS)));
                if Instant::now() >= discovery_deadline {
                    break;
                }
            }
        }
    }

    let Some(text) = result.and_then(|r| r.text) else {
        return;
    };
    let Ok(parsed_out) = serde_json::from_str::<Value>(&text) else {
        return;
    };
    let Ok(compact) = serde_json::to_string(&parsed_out) else {
        return;
    };
    let _ = stdout.write_all(compact.as_bytes());
    let _ = stdout.write_all(b"\n");
    let _ = stdout.flush();
}

pub fn cmd_hook(args: &[String]) -> i32 {
    let env = EnvSnapshot::from_process();
    run_hook_io(args, io::stdin().lock(), io::stdout().lock(), &env);
    0
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StatuslineArgs {
    descriptor_path: Option<PathBuf>,
    forward: Option<String>,
}

fn parse_statusline_args(args: &[String]) -> StatuslineArgs {
    let forward = args
        .iter()
        .position(|a| a == "--forward")
        .and_then(|i| args.get(i + 1))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let descriptor_path = args
        .iter()
        .position(|a| a == "--descriptor")
        .and_then(|i| args.get(i + 1))
        .map(PathBuf::from);
    StatuslineArgs {
        descriptor_path,
        forward,
    }
}

fn run_forward_command(cmd: &str, raw: &[u8]) {
    let Ok(mut child) = Command::new("/bin/sh")
        .arg("-c")
        .arg(cmd)
        .stdin(Stdio::piped())
        .stdout(Stdio::inherit())
        .stderr(Stdio::null())
        .spawn()
    else {
        return;
    };
    if let Some(mut child_stdin) = child.stdin.take() {
        let _ = child_stdin.write_all(raw);
    }
    let _ = child.wait();
}

fn run_statusline_io<R: Read>(args: &[String], stdin: R, env: &EnvSnapshot) {
    let parsed_args = parse_statusline_args(args);

    let descriptor = parsed_args
        .descriptor_path
        .clone()
        .or_else(|| env.default_descriptor_path());

    let described = descriptor
        .as_deref()
        .map(read_hook_descriptor)
        .unwrap_or(DescriptorState::Absent);

    let target = match described {
        DescriptorState::Live(t) => Some(t),
        DescriptorState::Absent if parsed_args.descriptor_path.is_none() => env.env_target(),
        _ => None,
    };

    let Some(raw) = read_bounded(stdin, MAX_BODY_BYTES) else {
        return;
    };

    let forward_handle = parsed_args.forward.map(|cmd| {
        let forward_bytes = raw.clone();
        thread::spawn(move || run_forward_command(&cmd, &forward_bytes))
    });

    if let Some(ref target) = target {
        if let Ok(payload) = serde_json::from_slice::<Value>(&raw) {
            if let Ok(body) = serde_json::to_vec(&json!({
                "deliveryId": generate_uuid_v4(),
                "payload": payload,
            })) {
                let deadline = Instant::now() + Duration::from_millis(STATUSLINE_TIMEOUT_MS);
                let _ = post_hook(target, &body, deadline, deadline);
            }
        }
    }

    if let Some(handle) = forward_handle {
        let _ = handle.join();
    }
}

pub fn cmd_statusline(args: &[String]) -> i32 {
    let env = EnvSnapshot::from_process();
    run_statusline_io(args, io::stdin().lock(), &env);
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::net::TcpListener;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::{Arc, Mutex};

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(prefix: &str) -> Self {
            let unique = format!(
                "riffet-mux-hook-test-{}-{}-{}",
                prefix,
                std::process::id(),
                generate_uuid_v4()
            );
            let path = std::env::temp_dir().join(unique);
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }

        fn join(&self, name: &str) -> PathBuf {
            self.path.join(name)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn write_mode(path: &Path, content: &[u8], mode: u32) {
        fs::write(path, content).expect("write file");
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod");
    }

    fn read_http_request(stream: &mut TcpStream) -> (String, Vec<(String, String)>, Vec<u8>) {
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("set timeout");
        let mut raw = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            let n = stream.read(&mut tmp).expect("read request");
            assert!(n > 0, "unexpected EOF reading request");
            raw.extend_from_slice(&tmp[..n]);
            if let Some(idx) = find_subslice(&raw, b"\r\n\r\n") {
                break idx;
            }
        };
        let header_text = String::from_utf8(raw[..header_end].to_vec()).expect("utf8 headers");
        let mut lines = header_text.split("\r\n");
        let request_line = lines.next().expect("request line").to_string();
        let mut headers = Vec::new();
        let mut content_length = 0usize;
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                let key = k.trim().to_ascii_lowercase();
                let val = v.trim().to_string();
                if key == "content-length" {
                    content_length = val.parse().expect("content-length");
                }
                headers.push((key, val));
            }
        }
        let mut body = raw[header_end + 4..].to_vec();
        while body.len() < content_length {
            let n = stream.read(&mut tmp).expect("read body");
            assert!(n > 0, "unexpected EOF reading body");
            body.extend_from_slice(&tmp[..n]);
        }
        body.truncate(content_length);
        (request_line, headers, body)
    }

    #[test]
    fn target_validation_matches_loopback_contract() {
        assert!(is_hook_target("http://127.0.0.1:4321", "tok"));
        assert!(is_hook_target("http://127.0.0.1", "tok"));
        let parsed = parse_hook_target("http://127.0.0.1:8080/api/v1", "secret").unwrap();
        assert_eq!(parsed.port, 8080);
        assert_eq!(parsed.hook_path, "/api/v1/hook");
        let trailing = parse_hook_target("http://127.0.0.1:8080/", "secret").unwrap();
        assert_eq!(trailing.hook_path, "/hook");

        assert!(!is_hook_target("https://127.0.0.1:4321", "tok"));
        assert!(!is_hook_target("http://localhost:4321", "tok"));
        assert!(!is_hook_target("http://example.com:80", "tok"));
        assert!(!is_hook_target("http://user@127.0.0.1:4321", "tok"));
        assert!(!is_hook_target("http://:pass@127.0.0.1:4321", "tok"));
        assert!(!is_hook_target("http://127.0.0.1:99999", "tok"));
        assert!(!is_hook_target("http://127.0.0.1:4321", ""));
        assert!(!is_hook_target("http://127.0.0.1:4321", "bad\r\ntok"));
    }

    #[test]
    fn uuid_v4_has_valid_format_and_version_bits() {
        let a = generate_uuid_v4();
        let b = generate_uuid_v4();
        assert_ne!(a, b);
        assert_eq!(a.len(), 36);
        assert_eq!(&a[8..9], "-");
        assert_eq!(&a[13..14], "-");
        assert_eq!(&a[14..15], "4");
        assert_eq!(&a[18..19], "-");
        assert!(matches!(&a[19..20], "8" | "9" | "a" | "b"));
        assert_eq!(&a[23..24], "-");
    }

    #[test]
    fn descriptor_validation_checks_mode_heartbeat_pid_and_presence() {
        let dir = TempDir::new("desc");
        let path = dir.join(DESCRIPTOR_NAME);
        let now = now_epoch_ms();
        let pid = std::process::id();

        assert_eq!(read_hook_descriptor_at(&path, now), DescriptorState::Absent);

        let valid = json!({
            "version": 1,
            "url": "http://127.0.0.1:43210",
            "token": "abc-token",
            "pid": pid,
            "heartbeatAt": now,
        });
        write_mode(&path, valid.to_string().as_bytes(), 0o600);
        match read_hook_descriptor_at(&path, now) {
            DescriptorState::Live(t) => {
                assert_eq!(t.port, 43210);
                assert_eq!(t.token, "abc-token");
            }
            other => panic!("expected Live, got {:?}", other),
        }

        // 0644 is group/other readable -> stale
        write_mode(&path, valid.to_string().as_bytes(), 0o644);
        assert_eq!(read_hook_descriptor_at(&path, now), DescriptorState::Stale);

        // Expired heartbeat -> stale
        let expired = json!({
            "url": "http://127.0.0.1:43210",
            "token": "abc-token",
            "pid": pid,
            "heartbeatAt": now - 120_000.0,
        });
        write_mode(&path, expired.to_string().as_bytes(), 0o600);
        assert_eq!(read_hook_descriptor_at(&path, now), DescriptorState::Stale);

        // Dead PID -> stale
        let mut child = Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .expect("spawn /bin/sh");
        let dead_pid = child.id();
        let _ = child.wait();
        let dead = json!({
            "url": "http://127.0.0.1:43210",
            "token": "abc-token",
            "pid": dead_pid,
            "heartbeatAt": now,
        });
        write_mode(&path, dead.to_string().as_bytes(), 0o600);
        assert_eq!(read_hook_descriptor_at(&path, now), DescriptorState::Stale);

        // Non-loopback URL -> stale
        let non_loopback = json!({
            "url": "http://example.com:80",
            "token": "abc-token",
            "pid": pid,
            "heartbeatAt": now,
        });
        write_mode(&path, non_loopback.to_string().as_bytes(), 0o600);
        assert_eq!(read_hook_descriptor_at(&path, now), DescriptorState::Stale);
    }

    #[test]
    fn http_client_handles_content_length_chunked_and_non_2xx() {
        // 1. Content-Length 200 OK
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let srv = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let (req_line, headers, body) = read_http_request(&mut stream);
            assert_eq!(req_line, "POST /hook HTTP/1.1");
            assert!(headers
                .iter()
                .any(|(k, v)| k == "authorization" && v == "Bearer tok-1"));
            assert_eq!(body, b"{\"hello\":1}");
            let resp_body = r#"{ "ok": true, "n": 42 }"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            stream.write_all(resp.as_bytes()).expect("write resp");
        });

        let target = parse_hook_target(&format!("http://127.0.0.1:{}", port), "tok-1").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let res = post_hook(&target, b"{\"hello\":1}", deadline, deadline);
        srv.join().unwrap();
        assert!(!res.refused);
        assert_eq!(res.text.as_deref(), Some(r#"{ "ok": true, "n": 42 }"#));

        // 2. Chunked Transfer-Encoding 200 OK
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let srv = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let _ = read_http_request(&mut stream);
            let resp = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Transfer-Encoding: chunked\r\n",
                "\r\n",
                "10;ext=1\r\n",
                "{\"chunked\":true,\r\n",
                "8\r\n",
                "\"v\":123}\r\n",
                "0\r\n",
                "\r\n"
            );
            stream.write_all(resp.as_bytes()).expect("write chunked");
        });

        let target = parse_hook_target(&format!("http://127.0.0.1:{}", port), "tok-2").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let res = post_hook(&target, b"{}", deadline, deadline);
        srv.join().unwrap();
        assert!(!res.refused);
        assert_eq!(res.text.as_deref(), Some(r#"{"chunked":true,"v":123}"#));

        // 3. Non-2xx returns None silently
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let srv = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let _ = read_http_request(&mut stream);
            let resp = "HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\n{}";
            stream.write_all(resp.as_bytes()).expect("write 404");
        });

        let target = parse_hook_target(&format!("http://127.0.0.1:{}", port), "tok-3").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let res = post_hook(&target, b"{}", deadline, deadline);
        srv.join().unwrap();
        assert!(!res.refused);
        assert_eq!(res.text, None);
    }

    #[test]
    fn hook_config_owner_injection_and_compact_json_output() {
        let dir = TempDir::new("cfg");
        let config_path = dir.join("bridge.json");

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let captured = Arc::new(Mutex::new(None::<Value>));
        let captured_srv = Arc::clone(&captured);
        let srv = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let (_req_line, headers, body) = read_http_request(&mut stream);
            assert!(headers
                .iter()
                .any(|(k, v)| k == "authorization" && v == "Bearer cfg-secret"));
            let parsed: Value = serde_json::from_slice(&body).expect("json body");
            *captured_srv.lock().unwrap() = Some(parsed);
            let resp_body = "{ \"decision\" : \"allow\" }";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            stream.write_all(resp.as_bytes()).expect("write resp");
        });

        let cfg = json!({
            "url": format!("http://127.0.0.1:{}", port),
            "token": "cfg-secret",
        });
        write_mode(&config_path, cfg.to_string().as_bytes(), 0o600);

        let args = vec![
            "8000".to_string(),
            "--config".to_string(),
            config_path.to_string_lossy().to_string(),
            "--owner".to_string(),
            "conv-42".to_string(),
        ];
        let stdin_bytes = br#"{"hook_event_name":"PreToolUse","session_id":"s1"}"#;
        let mut stdout = Vec::new();
        run_hook_io(&args, &stdin_bytes[..], &mut stdout, &EnvSnapshot::default());
        srv.join().unwrap();

        assert_eq!(String::from_utf8(stdout).unwrap(), "{\"decision\":\"allow\"}\n");
        let body = captured.lock().unwrap().clone().expect("captured body");
        assert!(body.get("deliveryId").and_then(|v| v.as_str()).is_some());
        assert_eq!(body["payload"]["riffet_owner"], "conv-42");
        assert_eq!(body["payload"]["session_id"], "s1");
    }

    #[test]
    fn permission_request_retries_after_econnrefused_and_never_retries_after_disconnect() {
        let dir = TempDir::new("retry");
        let desc_path = dir.join(DESCRIPTOR_NAME);

        // Grab a free port then drop listener so initial connect gets ECONNREFUSED.
        let closed_listener = TcpListener::bind("127.0.0.1:0").expect("bind closed");
        let closed_port = closed_listener.local_addr().unwrap().port();
        drop(closed_listener);

        let write_desc = |port: u16, token: &str| {
            let desc = json!({
                "url": format!("http://127.0.0.1:{}", port),
                "token": token,
                "pid": std::process::id(),
                "heartbeatAt": now_epoch_ms(),
            });
            write_mode(&desc_path, desc.to_string().as_bytes(), 0o600);
        };
        write_desc(closed_port, "old-tok");

        // Start the replacement server after 250ms and update descriptor.
        let desc_for_thread = desc_path.clone();
        let successor = TcpListener::bind("127.0.0.1:0").expect("bind successor");
        let succ_port = successor.local_addr().unwrap().port();
        let srv = thread::spawn(move || {
            thread::sleep(Duration::from_millis(250));
            let desc = json!({
                "url": format!("http://127.0.0.1:{}", succ_port),
                "token": "new-tok",
                "pid": std::process::id(),
                "heartbeatAt": now_epoch_ms(),
            });
            write_mode(&desc_for_thread, desc.to_string().as_bytes(), 0o600);

            let (mut stream, _) = successor.accept().expect("accept successor");
            let _ = read_http_request(&mut stream);
            let resp_body = r#"{"decision":"served"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            stream.write_all(resp.as_bytes()).expect("write resp");
        });

        let args = vec![
            "4000".to_string(),
            "--descriptor".to_string(),
            desc_path.to_string_lossy().to_string(),
        ];
        let payload = br#"{"hook_event_name":"PermissionRequest","session_id":"s1"}"#;
        let mut stdout = Vec::new();
        run_hook_io(&args, &payload[..], &mut stdout, &EnvSnapshot::default());
        srv.join().unwrap();
        assert_eq!(
            String::from_utf8(stdout).unwrap(),
            "{\"decision\":\"served\"}\n"
        );

        // Now verify a server that accepts and drops does NOT cause a retry to a successor.
        let dropper = TcpListener::bind("127.0.0.1:0").expect("bind dropper");
        let dropper_port = dropper.local_addr().unwrap().port();
        let successor2 = TcpListener::bind("127.0.0.1:0").expect("bind successor2");
        let succ2_port = successor2.local_addr().unwrap().port();
        successor2
            .set_nonblocking(true)
            .expect("nonblocking successor2");
        write_desc(dropper_port, "drop-tok");

        let desc_for_dropper = desc_path.clone();
        let drop_srv = thread::spawn(move || {
            let (mut stream, _) = dropper.accept().expect("accept dropper");
            let _ = read_http_request(&mut stream);
            let desc = json!({
                "url": format!("http://127.0.0.1:{}", succ2_port),
                "token": "succ2-tok",
                "pid": std::process::id(),
                "heartbeatAt": now_epoch_ms(),
            });
            write_mode(&desc_for_dropper, desc.to_string().as_bytes(), 0o600);
            drop(stream);
        });

        let mut stdout2 = Vec::new();
        run_hook_io(&args, &payload[..], &mut stdout2, &EnvSnapshot::default());
        drop_srv.join().unwrap();
        assert!(stdout2.is_empty());
        assert!(
            matches!(successor2.accept(), Err(e) if e.kind() == io::ErrorKind::WouldBlock),
            "disconnected hook must never be retried"
        );
    }

    #[test]
    fn non_2xx_hook_response_exits_silently() {
        let dir = TempDir::new("non2xx");
        let desc_path = dir.join(DESCRIPTOR_NAME);
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let srv = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let _ = read_http_request(&mut stream);
            let resp = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 13\r\n\r\n{\"err\":\"bad\"}";
            stream.write_all(resp.as_bytes()).expect("write 500");
        });

        let desc = json!({
            "url": format!("http://127.0.0.1:{}", port),
            "token": "tok",
            "pid": std::process::id(),
            "heartbeatAt": now_epoch_ms(),
        });
        write_mode(&desc_path, desc.to_string().as_bytes(), 0o600);

        let args = vec![
            "--descriptor".to_string(),
            desc_path.to_string_lossy().to_string(),
        ];
        let payload = br#"{"hook_event_name":"Stop"}"#;
        let mut stdout = Vec::new();
        run_hook_io(&args, &payload[..], &mut stdout, &EnvSnapshot::default());
        srv.join().unwrap();
        assert!(stdout.is_empty());
    }

    #[test]
    fn statusline_runs_forward_concurrently_with_post() {
        let dir = TempDir::new("statusline");
        let desc_path = dir.join(DESCRIPTOR_NAME);
        let out_file = dir.join("forwarded.txt");
        let marker_file = dir.join("forward-started");

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let received = Arc::new(Mutex::new(None::<Value>));
        let received_srv = Arc::clone(&received);
        let marker_srv = marker_file.clone();

        // Server delays response briefly while verifying the forward command already ran concurrently.
        let srv = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let (_req_line, _headers, body) = read_http_request(&mut stream);
            let parsed: Value = serde_json::from_slice(&body).expect("json body");
            *received_srv.lock().unwrap() = Some(parsed);

            // Wait up to 2s to observe forward command running while POST is still in flight.
            let wait_until = Instant::now() + Duration::from_secs(2);
            let mut saw_concurrent = false;
            while Instant::now() < wait_until {
                if marker_srv.exists() {
                    saw_concurrent = true;
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
            assert!(
                saw_concurrent,
                "--forward command did not start concurrently while POST was in flight"
            );

            let resp = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}";
            stream.write_all(resp.as_bytes()).expect("write resp");
        });

        let desc = json!({
            "url": format!("http://127.0.0.1:{}", port),
            "token": "sl-tok",
            "pid": std::process::id(),
            "heartbeatAt": now_epoch_ms(),
        });
        write_mode(&desc_path, desc.to_string().as_bytes(), 0o600);

        let forward_cmd = format!(
            "touch '{}' && cat > '{}'",
            marker_file.display(),
            out_file.display()
        );
        let args = vec![
            "--descriptor".to_string(),
            desc_path.to_string_lossy().to_string(),
            "--forward".to_string(),
            forward_cmd,
        ];
        let raw_input = br#"{"context_window":{"used_percentage":42}}"#;
        run_statusline_io(&args, &raw_input[..], &EnvSnapshot::default());
        srv.join().unwrap();

        let forwarded = fs::read(&out_file).expect("read forwarded output");
        assert_eq!(forwarded, raw_input);

        let posted = received.lock().unwrap().clone().expect("posted body");
        assert!(posted.get("deliveryId").and_then(|v| v.as_str()).is_some());
        assert_eq!(posted["payload"]["context_window"]["used_percentage"], 42);
    }

    #[test]
    fn statusline_falls_back_to_env_only_when_descriptor_absent() {
        let dir = TempDir::new("sl-env");
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(0usize));
        let seen_srv = Arc::clone(&seen);
        let srv = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let _ = read_http_request(&mut stream);
            *seen_srv.lock().unwrap() += 1;
            let resp = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}";
            stream.write_all(resp.as_bytes()).expect("write resp");
        });

        let env = EnvSnapshot {
            riffet_state_dir: Some(dir.path.to_string_lossy().to_string()),
            home: None,
            hook_url: Some(format!("http://127.0.0.1:{}", port)),
            claude_hook_url: None,
            hook_token: Some("env-tok".to_string()),
            claude_hook_token: None,
        };
        let raw_input = br#"{"ok":1}"#;
        run_statusline_io(&[], &raw_input[..], &env);
        srv.join().unwrap();
        assert_eq!(*seen.lock().unwrap(), 1);

        // Stale descriptor must NOT fall back to env.
        let stale_desc = dir.join(DESCRIPTOR_NAME);
        write_mode(&stale_desc, b"not-json", 0o600);
        let listener2 = TcpListener::bind("127.0.0.1:0").expect("bind 2");
        listener2.set_nonblocking(true).unwrap();
        let env2 = EnvSnapshot {
            hook_url: Some(format!(
                "http://127.0.0.1:{}",
                listener2.local_addr().unwrap().port()
            )),
            ..env
        };
        run_statusline_io(&[], &raw_input[..], &env2);
        assert!(matches!(
            listener2.accept(),
            Err(e) if e.kind() == io::ErrorKind::WouldBlock
        ));
    }

    #[test]
    fn hook_arg_parsing_handles_positions_and_timeout_bounds() {
        let a = parse_hook_args(&[
            "5000".into(),
            "--config".into(),
            "/tmp/c.json".into(),
            "--owner".into(),
            "o1".into(),
        ]);
        assert_eq!(a.timeout_ms, 5000);
        assert_eq!(a.config_path, Some(PathBuf::from("/tmp/c.json")));
        assert_eq!(a.owner.as_deref(), Some("o1"));

        let b = parse_hook_args(&[
            "--descriptor".into(),
            "/tmp/d.json".into(),
            "8000".into(),
            "--owner".into(),
            "".into(),
        ]);
        assert_eq!(b.timeout_ms, 8000);
        assert_eq!(b.descriptor_path, Some(PathBuf::from("/tmp/d.json")));
        assert_eq!(b.owner, None);

        // Zero and > i32::MAX fall back to DEFAULT_TIMEOUT_MS
        assert_eq!(parse_hook_args(&["0".into()]).timeout_ms, DEFAULT_TIMEOUT_MS);
        assert_eq!(
            parse_hook_args(&["2147483648".into()]).timeout_ms,
            DEFAULT_TIMEOUT_MS
        );
        assert_eq!(
            parse_hook_args(&["2147483647".into()]).timeout_ms,
            i32::MAX as u64
        );
    }

    #[test]
    fn http_read_to_eof_and_body_size_limits_fail_open() {
        // 1. Read-to-EOF response without Content-Length or Transfer-Encoding
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let srv = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let _ = read_http_request(&mut stream);
            stream
                .write_all(b"HTTP/1.0 200 OK\r\nContent-Type: application/json\r\n\r\n{\"eof\":true}")
                .expect("write eof resp");
        });
        let target = parse_hook_target(&format!("http://127.0.0.1:{}", port), "tok").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let res = post_hook(&target, b"{}", deadline, deadline);
        srv.join().unwrap();
        assert!(!res.refused);
        assert_eq!(res.text.as_deref(), Some("{\"eof\":true}"));

        // 2. Oversized response (> 1 MiB Content-Length) returns None silently
        let listener2 = TcpListener::bind("127.0.0.1:0").expect("bind 2");
        let port2 = listener2.local_addr().unwrap().port();
        let srv2 = thread::spawn(move || {
            let (mut stream, _) = listener2.accept().expect("accept 2");
            let _ = read_http_request(&mut stream);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
                MAX_BODY_BYTES + 1
            );
            let _ = stream.write_all(resp.as_bytes());
        });
        let target2 = parse_hook_target(&format!("http://127.0.0.1:{}", port2), "tok").unwrap();
        let deadline2 = Instant::now() + Duration::from_secs(5);
        let res2 = post_hook(&target2, b"{}", deadline2, deadline2);
        srv2.join().unwrap();
        assert!(!res2.refused);
        assert_eq!(res2.text, None);

        // 3. Oversized stdin (> 1 MiB) exits silently without connecting
        let listener3 = TcpListener::bind("127.0.0.1:0").expect("bind 3");
        let port3 = listener3.local_addr().unwrap().port();
        listener3.set_nonblocking(true).unwrap();
        let env = EnvSnapshot {
            hook_url: Some(format!("http://127.0.0.1:{}", port3)),
            hook_token: Some("tok".into()),
            ..EnvSnapshot::default()
        };
        let huge = vec![b' '; MAX_BODY_BYTES + 1];
        let mut stdout = Vec::new();
        run_hook_io(&[], &huge[..], &mut stdout, &env);
        assert!(stdout.is_empty());
        assert!(matches!(
            listener3.accept(),
            Err(e) if e.kind() == io::ErrorKind::WouldBlock
        ));
    }

    #[test]
    fn hook_env_fallback_and_refused_falls_through_to_descriptor() {
        let dir = TempDir::new("env-fallthrough");
        let desc_path = dir.join(DESCRIPTOR_NAME);

        // Dead env port
        let dead_listener = TcpListener::bind("127.0.0.1:0").expect("bind dead");
        let dead_port = dead_listener.local_addr().unwrap().port();
        drop(dead_listener);

        // Live descriptor server
        let live_listener = TcpListener::bind("127.0.0.1:0").expect("bind live");
        let live_port = live_listener.local_addr().unwrap().port();
        let srv = thread::spawn(move || {
            let (mut stream, _) = live_listener.accept().expect("accept live");
            let (_line, headers, _body) = read_http_request(&mut stream);
            assert!(headers
                .iter()
                .any(|(k, v)| k == "authorization" && v == "Bearer desc-tok"));
            let resp_body = r#"{"via":"descriptor"}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                resp_body.len(),
                resp_body
            );
            stream.write_all(resp.as_bytes()).expect("write resp");
        });

        let desc = json!({
            "url": format!("http://127.0.0.1:{}", live_port),
            "token": "desc-tok",
            "pid": std::process::id(),
            "heartbeatAt": now_epoch_ms(),
        });
        write_mode(&desc_path, desc.to_string().as_bytes(), 0o600);

        let env = EnvSnapshot {
            riffet_state_dir: Some(dir.path.to_string_lossy().to_string()),
            home: None,
            hook_url: Some("".into()),
            claude_hook_url: Some(format!("http://127.0.0.1:{}", dead_port)),
            hook_token: Some("".into()),
            claude_hook_token: Some("env-tok".into()),
        };

        let mut stdout = Vec::new();
        run_hook_io(&[], &br#"{"hook_event_name":"PreToolUse"}"#[..], &mut stdout, &env);
        srv.join().unwrap();
        assert_eq!(
            String::from_utf8(stdout).unwrap(),
            "{\"via\":\"descriptor\"}\n"
        );
    }
}
