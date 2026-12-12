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

use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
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

pub struct Listeners(std::collections::HashMap<u64, u16>);
impl Listeners {
    pub fn new(port: u16, limit: usize) -> io::Result<Self> {
        use std::io::{BufRead, BufReader};
        let mut sockets = std::collections::HashMap::new();
        let lines = BufReader::new(fs::File::open("/proc/self/net/tcp")?).lines();
        for (index, line) in lines.skip(1).enumerate() {
            if index >= limit {
                return Err(invalid());
            }
            let line = line?;
            let mut fields = line.split_ascii_whitespace();
            let local = fields.nth(1).ok_or_else(invalid)?;
            if fields.nth(1) != Some("0A") {
                continue;
            }
            // Only the literal address used by the RPC transport; wildcard and IPv6 do not qualify.
            let Some(hex) = local.strip_prefix("0100007F:") else {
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
            if uid != unsafe { libc::geteuid() } {
                continue;
            }
            let inode = fields
                .nth(1)
                .and_then(|s| s.parse().ok())
                .ok_or_else(invalid)?;
            sockets.insert(inode, found);
        }
        Ok(Self(sockets))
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
}
