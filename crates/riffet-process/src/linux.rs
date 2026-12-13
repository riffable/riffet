use crate::{invalid, Row};
use std::{
    fs,
    io::{self, Read},
    os::unix::fs::MetadataExt,
    sync::OnceLock,
};

struct Clock {
    hz: f64,
    page: u64,
    boot: u64,
    scope: String,
}

fn clock() -> io::Result<&'static Clock> {
    static CLOCK: OnceLock<Clock> = OnceLock::new();
    if let Some(c) = CLOCK.get() {
        return Ok(c);
    }
    let hz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
    let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) };
    let id = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
    let ns = fs::read_link("/proc/self/ns/pid")?;
    let boot = fs::read_to_string("/proc/stat")?
        .lines()
        .find_map(|s| s.strip_prefix("btime ")?.parse().ok())
        .ok_or_else(invalid)?;
    if hz <= 0 || page <= 0 || id.trim().is_empty() {
        return Err(invalid());
    }
    Ok(CLOCK.get_or_init(|| Clock {
        hz: hz as f64,
        page: page as u64,
        boot,
        scope: format!("v1:linux:{}:{}", id.trim(), ns.display()),
    }))
}

pub fn pids(limit: usize) -> io::Result<Vec<i32>> {
    let mut result = Vec::new();
    for item in fs::read_dir("/proc")? {
        let item = item?;
        if let Ok(pid) = item.file_name().to_string_lossy().parse() {
            result.push(pid);
            if result.len() > limit {
                break;
            }
        }
    }
    Ok(result)
}

pub fn row(pid: i32) -> io::Result<Option<Row>> {
    let mut file = fs::File::open(format!("/proc/{pid}/stat"))?;
    let uid = file.metadata()?.uid();
    if uid != unsafe { libc::geteuid() } {
        return Ok(None);
    }
    let mut data = Vec::with_capacity(512);
    file.read_to_end(&mut data)?;
    parse(pid, uid, &data)
}

fn parse(pid: i32, uid: u32, data: &[u8]) -> io::Result<Option<Row>> {
    // comm may contain spaces, newlines, ')' and non-UTF8 bytes.
    let left = data.iter().position(|b| *b == b'(').ok_or_else(invalid)?;
    let right = data.iter().rposition(|b| *b == b')').ok_or_else(invalid)?;
    let name = String::from_utf8_lossy(data.get(left + 1..right).ok_or_else(invalid)?).into_owned();
    let mut fields = std::str::from_utf8(&data[right + 1..])
        .map_err(|_| invalid())?
        .split_ascii_whitespace();
    let state = fields.next().ok_or_else(invalid)?;
    if matches!(state, "Z" | "X" | "x") {
        return Err(io::Error::from_raw_os_error(libc::ESRCH));
    }
    let ppid = fields
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(invalid)?;
    let pgid = fields
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(invalid)?;
    let mut number = |skip| {
        fields
            .nth(skip)
            .and_then(|s| s.parse::<u64>().ok())
            .ok_or_else(invalid)
    };
    let ticks = number(8)?.saturating_add(number(0)?);
    let tick = number(6)?;
    let pages = number(1)?;
    let c = clock()?;
    let mut now = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    if unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut now) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let elapsed = now.tv_sec as f64 + now.tv_nsec as f64 / 1e9 - tick as f64 / c.hz;
    Ok(Some(Row {
        pid,
        uid,
        ppid,
        pgid,
        name,
        start: format!("{}:{tick}", c.scope),
        start_sec: c.boot + (tick as f64 / c.hz) as u64,
        rss_bytes: pages.saturating_mul(c.page),
        cpu_seconds: ticks as f64 / c.hz,
        elapsed_sec: elapsed.max(0.),
    }))
}

pub fn argv(pid: i32, limit: usize) -> io::Result<Vec<String>> {
    let mut bytes = Vec::new();
    fs::File::open(format!("/proc/{pid}/cmdline"))?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > limit || bytes.pop() != Some(0) {
        return Err(invalid());
    }
    bytes
        .split(|b| *b == 0)
        .map(|s| String::from_utf8(s.to_vec()).map_err(|_| invalid()))
        .collect()
}
pub fn cwd(pid: i32) -> io::Result<String> {
    fs::read_link(format!("/proc/{pid}/cwd"))?
        .into_os_string()
        .into_string()
        .map_err(|_| invalid())
}
pub fn exe(pid: i32) -> io::Result<String> {
    fs::read_link(format!("/proc/{pid}/exe"))?
        .into_os_string()
        .into_string()
        .map_err(|_| invalid())
}

use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::time::{Duration, Instant};
pub type Handle = OwnedFd;

pub fn has_launch_marker(pid: i32, marker: &str, limit: usize) -> io::Result<bool> {
    let mut bytes = Vec::new();
    fs::File::open(format!("/proc/{pid}/environ"))?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(invalid());
    }
    let wanted = format!("RIFFET_APP_SERVER_LAUNCH={marker}");
    Ok(bytes
        .split(|b| *b == 0)
        .any(|entry| entry == wanted.as_bytes()))
}

pub fn pin(pid: i32) -> io::Result<OwnedFd> {
    let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd as i32) })
}
pub fn signal(fd: &OwnedFd, sig: i32) -> bool {
    unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            fd.as_raw_fd(),
            sig,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        ) == 0
    }
}

pub fn wait_exit(pid: i32, expected_start: &str, timeout_ms: u32) -> io::Result<bool> {
    let fd = match pin(pid) {
        Ok(fd) => fd,
        Err(e) if e.raw_os_error() == Some(libc::ESRCH) => return Ok(true),
        Err(e) => return Err(e),
    };
    let pidfd_ready = |wait_ms: i32| -> io::Result<bool> {
        let mut pfd = libc::pollfd {
            fd: fd.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let res = unsafe { libc::poll(&mut pfd, 1, wait_ms) };
        if res < 0 {
            return Err(io::Error::last_os_error());
        }
        if res > 0 {
            if pfd.revents & libc::POLLNVAL != 0 {
                return Err(invalid());
            }
            return Ok(true);
        }
        Ok(false)
    };
    let verify = |r: io::Result<Option<Row>>| -> Result<bool, io::Error> {
        match r {
            Ok(Some(row)) => Ok(row.start != expected_start),
            Ok(None) => Err(io::ErrorKind::PermissionDenied.into()),
            Err(e) if matches!(e.raw_os_error(), Some(libc::ESRCH | libc::ENOENT)) => Ok(true),
            Err(e) => Err(e),
        }
    };
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.into());
    match verify(row(pid)) {
        Ok(true) => return Ok(true),
        Ok(false) => {}
        Err(e) => {
            // During Linux do_exit(), exit_mm() drops mm (making /proc/<pid>/stat transiently
            // owned by root -> Ok(None)) shortly before exit_notify() marks the pidfd readable.
            if pidfd_ready(0).unwrap_or(false) {
                return Ok(true);
            }
            let sig0 = unsafe {
                libc::syscall(
                    libc::SYS_pidfd_send_signal,
                    fd.as_raw_fd(),
                    0,
                    std::ptr::null::<libc::siginfo_t>(),
                    0,
                )
            };
            if sig0 < 0 && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                return Ok(true);
            }
            if unsafe { libc::kill(pid, 0) } < 0
                && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
            {
                return Ok(true);
            }
            if sig0 == 0 && e.kind() == io::ErrorKind::PermissionDenied {
                let probe_ms = deadline
                    .saturating_duration_since(Instant::now())
                    .as_millis()
                    .min(200) as i32;
                if probe_ms > 0 && pidfd_ready(probe_ms).unwrap_or(false) {
                    return Ok(true);
                }
                if verify(row(pid))? {
                    return Ok(true);
                }
            } else {
                return Err(e);
            }
        }
    }
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let wait_ms = if remaining.is_zero() {
            0
        } else {
            let ms = remaining.as_millis();
            let ceil = if remaining.subsec_nanos() % 1_000_000 != 0 {
                ms.saturating_add(1)
            } else {
                ms
            };
            ceil.clamp(1, i32::MAX as u128) as i32
        };
        match pidfd_ready(wait_ms) {
            Ok(true) => return Ok(true),
            Ok(false) => {}
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        }
        if wait_ms == 0 || Instant::now() >= deadline {
            return Ok(false);
        }
    }
}

const LOOPBACK_PREFIX: &str = if cfg!(target_endian = "little") {
    "0100007F:"
} else {
    "7F000001:"
};

fn parse_tcp_listeners(
    reader: impl BufRead,
    port: u16,
    my_uid: u32,
    limit: usize,
) -> io::Result<HashMap<u64, u16>> {
    let mut sockets = HashMap::new();
    let max_lines = limit.saturating_mul(16).max(1_048_576);
    for (index, line) in reader.lines().skip(1).enumerate() {
        if index >= max_lines {
            return Err(invalid());
        }
        let line = line?;
        let mut fields = line.split_ascii_whitespace();
        let local = fields.nth(1).ok_or_else(invalid)?;
        if fields.nth(1) != Some("0A") {
            continue;
        }
        // Only the literal address used by the RPC transport; wildcard and IPv6 do not qualify.
        let Some(hex) = local.strip_prefix(LOOPBACK_PREFIX) else {
            continue;
        };
        let found = u16::from_str_radix(hex, 16).map_err(|_| invalid())?;
        if port != 0 && port != found {
            continue;
        }
        let uid: u32 = fields
            .nth(3)
            .and_then(|s| s.parse().ok())
            .ok_or_else(invalid)?;
        if uid != my_uid {
            continue;
        }
        let inode = fields
            .nth(1)
            .and_then(|s| s.parse().ok())
            .ok_or_else(invalid)?;
        if !sockets.contains_key(&inode) && sockets.len() >= limit {
            return Err(invalid());
        }
        sockets.insert(inode, found);
    }
    Ok(sockets)
}

pub struct Listeners(HashMap<u64, u16>);
impl Listeners {
    pub fn new(port: u16, limit: usize) -> io::Result<Self> {
        let reader = BufReader::new(fs::File::open("/proc/self/net/tcp")?);
        let my_uid = unsafe { libc::geteuid() };
        Ok(Self(parse_tcp_listeners(reader, port, my_uid, limit)?))
    }

    pub fn empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn ports(&self, pid: i32, limit: usize) -> io::Result<Vec<u16>> {
        let mut ports = Vec::new();
        if self.empty() {
            return Ok(ports);
        }
        for (i, entry) in fs::read_dir(format!("/proc/{pid}/fd"))?.enumerate() {
            if i >= limit {
                return Err(invalid());
            }
            let link = match fs::read_link(entry?.path()) {
                Ok(link) => link,
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            let inode = link.to_str().and_then(|s| {
                s.strip_prefix("socket:[")?
                    .strip_suffix(']')?
                    .parse::<u64>()
                    .ok()
            });
            if let Some(port) = inode.and_then(|n| self.0.get(&n)) {
                ports.push(*port)
            }
        }
        ports.sort_unstable();
        ports.dedup();
        Ok(ports)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn weird_comm_and_zombie() {
        let sample = b"100 (abc )\n)) S 20 42 0 0 0 0 0 0 0 0 5 8 0 0 0 0 1 0 23 100 3";
        let p = parse(100, 42, sample).unwrap().unwrap();
        assert_eq!((p.ppid, p.pgid, p.name.as_str()), (20, 42, "abc )\n)"));
        assert!(p.start.ends_with(":23"));
        assert_eq!(
            parse(100, 42, b"100 (a) Z").unwrap_err().raw_os_error(),
            Some(libc::ESRCH)
        );
    }

    #[test]
    fn tcp_listeners_count_only_matching_loopback_against_limit() {
        let mut table = String::from(
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n",
        );
        // Add far more TIME_WAIT (06) sockets than `limit` to verify they do not trigger failure.
        for i in 0..20u32 {
            table.push_str(&format!(
                "  {i}: {LOOPBACK_PREFIX}{:04X} 0100007F:9999 06 00000000:00000000 03:00000500 00000000  1000        0 0 3 0000000000000000\n",
                40000 + i
            ));
        }
        // Non-loopback LISTEN and different-uid LISTEN should also be skipped.
        table.push_str(
            "  20: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 50001 1 0000000000000000\n",
        );
        table.push_str(&format!(
            "  21: {LOOPBACK_PREFIX}1F91 00000000:0000 0A 00000000:00000000 00:00000000 00000000  2000        0 50002 1 0000000000000000\n"
        ));
        // Two matching loopback LISTEN sockets for uid 1000: ports 0x13AD (5037) and 0x1538 (5432).
        table.push_str(&format!(
            "  22: {LOOPBACK_PREFIX}13AD 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 34124 1 0000000000000000\n"
        ));
        table.push_str(&format!(
            "  23: {LOOPBACK_PREFIX}1538 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 70914 1 0000000000000000\n"
        ));

        let found = parse_tcp_listeners(io::Cursor::new(&table), 0, 1000, 2).unwrap();
        assert_eq!(found.len(), 2);
        assert_eq!(found.get(&34124), Some(&0x13AD));
        assert_eq!(found.get(&70914), Some(&0x1538));

        // Port filter returns only the requested port.
        let filtered = parse_tcp_listeners(io::Cursor::new(&table), 0x1538, 1000, 1).unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered.get(&70914), Some(&0x1538));

        // Exceeding `limit` of matched loopback listeners fails.
        assert!(parse_tcp_listeners(io::Cursor::new(&table), 0, 1000, 1).is_err());
    }
}
