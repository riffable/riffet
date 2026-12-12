use crate::{invalid, Row};
use std::{
    io,
    mem::{size_of, zeroed},
    sync::OnceLock,
    time::{SystemTime, UNIX_EPOCH},
};

pub fn pids(limit: usize) -> io::Result<Vec<i32>> {
    let mut pids = vec![0; limit + 1];
    // PROC_UID_ONLY. Do not enumerate other users' arguments or directories.
    let n = unsafe {
        libc::proc_listpids(
            4,
            libc::geteuid(),
            pids.as_mut_ptr().cast(),
            (pids.len() * size_of::<i32>()) as i32,
        )
    };
    if n <= 0 || n % 4 != 0 {
        return Err(invalid());
    }
    pids.truncate(n as usize / 4);
    Ok(pids)
}

fn info<T>(pid: i32, flavor: i32) -> io::Result<T> {
    let mut data = std::mem::MaybeUninit::<T>::uninit();
    let size = size_of::<T>() as i32;
    let n = unsafe { libc::proc_pidinfo(pid, flavor, 0, data.as_mut_ptr().cast(), size) };
    if n != size {
        return Err(if n <= 0 {
            io::Error::last_os_error()
        } else {
            invalid()
        });
    }
    Ok(unsafe { data.assume_init() })
}

fn scope() -> io::Result<&'static str> {
    static BOOT: OnceLock<String> = OnceLock::new();
    if let Some(boot) = BOOT.get() {
        return Ok(boot);
    }
    let mut bytes = [0u8; 64];
    let mut len = bytes.len();
    let n = unsafe {
        libc::sysctlbyname(
            c"kern.bootsessionuuid".as_ptr(),
            bytes.as_mut_ptr().cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if n != 0 || len <= 1 || len > bytes.len() {
        return Err(invalid());
    }
    let boot = std::str::from_utf8(&bytes[..len - 1]).map_err(|_| invalid())?;
    Ok(BOOT.get_or_init(|| boot.into()))
}
fn text(data: &[libc::c_char]) -> String {
    let bytes = unsafe { std::slice::from_raw_parts(data.as_ptr().cast(), data.len()) };
    String::from_utf8_lossy(bytes.split(|b| *b == 0).next().unwrap_or_default()).into_owned()
}
pub fn row(pid: i32) -> io::Result<Option<Row>> {
    let all: libc::proc_taskallinfo = info(pid, libc::PROC_PIDTASKALLINFO)?;
    let b = all.pbsd;
    if b.pbi_uid != unsafe { libc::geteuid() } {
        return Ok(None);
    }
    if b.pbi_status == libc::SZOMB {
        return Err(io::Error::from_raw_os_error(libc::ESRCH));
    }
    if b.pbi_pid != pid as u32 {
        return Err(invalid());
    }
    let t = all.ptinfo;
    let mut timebase = unsafe { zeroed::<libc::mach_timebase_info>() };
    if unsafe { libc::mach_timebase_info(&mut timebase) } != 0 || timebase.denom == 0 {
        return Err(invalid());
    }
    let seconds = (t.pti_total_user as f64 + t.pti_total_system as f64) * timebase.numer as f64
        / timebase.denom as f64
        / 1e9;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| invalid())?
        .as_secs_f64();
    let start = format!(
        "v1:darwin:{}:{}:{}",
        scope()?,
        b.pbi_start_tvsec,
        b.pbi_start_tvusec
    );
    let name = if b.pbi_name[0] != 0 {
        text(&b.pbi_name)
    } else {
        text(&b.pbi_comm)
    };
    Ok(Some(Row {
        pid,
        ppid: b.pbi_ppid as i32,
        pgid: b.pbi_pgid as i32,
        uid: b.pbi_uid,
        name,
        start,
        start_sec: b.pbi_start_tvsec,
        rss_bytes: t.pti_resident_size,
        cpu_seconds: seconds,
        elapsed_sec: (now - b.pbi_start_tvsec as f64 - b.pbi_start_tvusec as f64 / 1e6).max(0.),
    }))
}

pub fn cwd(pid: i32) -> io::Result<String> {
    let paths: libc::proc_vnodepathinfo = info(pid, libc::PROC_PIDVNODEPATHINFO)?;
    let path = text(paths.pvi_cdir.vip_path.as_flattened());
    if path.is_empty() {
        return Err(invalid());
    }
    Ok(path)
}

fn procargs(pid: i32, limit: usize) -> io::Result<Vec<u8>> {
    if limit <= 4 {
        return Err(invalid());
    }
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut data = vec![0u8; limit];
    let mut len = data.len();
    if unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            3,
            data.as_mut_ptr().cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    // XNU can return the last bytes of the stack when the buffer is too
    // small. Never interpret a full buffer as a complete argument record.
    if len >= limit || len < 5 {
        return Err(invalid());
    }
    data.truncate(len);
    Ok(data)
}

// KERN_PROCARGS2 contains argc, the padded executable path, exactly argc
// NUL-terminated argument strings, and (when permitted) the environment.
fn split_procargs(data: &[u8]) -> io::Result<(&[u8], &[u8])> {
    let (header, exe) = data.split_at_checked(4).ok_or_else(invalid)?;
    let count = i32::from_ne_bytes(header.try_into().map_err(|_| invalid())?);
    if count <= 0 || count as usize > exe.len() {
        return Err(invalid());
    }
    let tail = &exe[exe.iter().position(|b| *b == 0).ok_or_else(invalid)?..];
    let args = &tail[tail.iter().position(|b| *b != 0).ok_or_else(invalid)?..];
    let last = args
        .iter()
        .enumerate()
        .filter(|(_, b)| **b == 0)
        .nth(count as usize - 1)
        .ok_or_else(invalid)?
        .0;
    Ok((&args[..last], &args[last + 1..]))
}

pub fn argv(pid: i32, limit: usize) -> io::Result<Vec<String>> {
    let data = procargs(pid, limit)?;
    let (args, _) = split_procargs(&data)?;
    args.split(|b| *b == 0)
        .map(|arg| {
            std::str::from_utf8(arg)
                .map(str::to_owned)
                .map_err(|_| invalid())
        })
        .collect()
}

pub fn has_launch_marker(pid: i32, marker: &str, limit: usize) -> io::Result<bool> {
    launch_marker_matches(&procargs(pid, limit)?, marker)
}

fn launch_marker_matches(data: &[u8], marker: &str) -> io::Result<bool> {
    let (_, env) = split_procargs(data)?;
    // A restricted process can return argv without the environment.
    if env.is_empty() || env[0] == 0 || !env.ends_with(&[0]) || marker.len() != 36 {
        return Err(invalid());
    }
    let mut entries = env
        .split(|b| *b == 0)
        .take_while(|entry| !entry.is_empty())
        .filter_map(|entry| entry.strip_prefix(b"RIFFET_APP_SERVER_LAUNCH="));
    let matches = entries.next() == Some(marker.as_bytes());
    if entries.next().is_some() {
        return Err(invalid());
    }
    Ok(matches)
}

pub struct Handle {
    pid: i32,
    token: [u8; 32],
}

extern "C" {
    fn riffet_pin(pid: i32, token: *mut u8) -> i32;
    fn riffet_signal(token: *const u8, sig: i32) -> i32;
}

pub fn pin(pid: i32) -> io::Result<Handle> {
    if pid <= 1 {
        return Err(invalid());
    }
    let mut token = [0; 32];
    let error = unsafe { riffet_pin(pid, token.as_mut_ptr()) };
    if error != 0 {
        return Err(io::Error::from_raw_os_error(error));
    }
    let info: libc::proc_bsdinfo = info(pid, libc::PROC_PIDTBSDINFO)?;
    if info.pbi_pid != pid as u32
        || info.pbi_uid != unsafe { libc::geteuid() }
        || info.pbi_status == libc::SZOMB
    {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(Handle { pid, token })
}

pub fn signal(handle: &Handle, sig: i32) -> bool {
    // XNU rejects signal zero. Re-read the task's opaque identity for this
    // non-mutating check. Only the original token can ever deliver a signal.
    if sig == 0 {
        return pin(handle.pid).is_ok_and(|current| current.token == handle.token);
    }
    matches!(sig, libc::SIGTERM | libc::SIGKILL)
        && unsafe { riffet_signal(handle.token.as_ptr(), sig) == 0 }
}

pub struct Listeners(u16);
impl Listeners {
    pub fn new(port: u16, _limit: usize) -> io::Result<Self> {
        Ok(Self(port))
    }
    pub fn empty(&self) -> bool {
        false
    }

    pub fn ports(&self, pid: i32, limit: usize) -> io::Result<Vec<u16>> {
        extern "C" {
            fn riffet_port(pid: i32, fd: i32) -> i32;
        }
        let mut fds: Vec<libc::proc_fdinfo> = Vec::new();
        let n =
            unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDLISTFDS, 0, std::ptr::null_mut(), 0) };
        if n <= 0 {
            return Err(invalid());
        }
        let count = n as usize / size_of::<libc::proc_fdinfo>() + 1;
        if count > limit {
            return Err(invalid());
        }
        fds.reserve(count);
        let bytes = (count * size_of::<libc::proc_fdinfo>()) as i32;
        let n = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDLISTFDS,
                0,
                fds.as_mut_ptr().cast(),
                bytes,
            )
        };
        if n <= 0 || n >= bytes {
            return Err(invalid());
        }
        unsafe { fds.set_len(n as usize / size_of::<libc::proc_fdinfo>()) };
        let mut ports = Vec::new();
        for fd in fds {
            if fd.proc_fdtype as i32 != libc::PROX_FDTYPE_SOCKET {
                continue;
            }
            let port = unsafe { riffet_port(pid, fd.proc_fd) };
            if port > 0 && (self.0 == 0 || self.0 == port as u16) {
                ports.push(port as u16)
            }
        }
        ports.sort_unstable();
        ports.dedup();
        Ok(ports)
    }
}

pub fn memory_pressure() -> io::Result<i32> {
    let mut level = 0i32;
    let mut len = size_of::<i32>();
    let n = unsafe {
        libc::sysctlbyname(
            c"kern.memorystatus_vm_pressure_level".as_ptr(),
            std::ptr::addr_of_mut!(level).cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if n != 0 || len != size_of::<i32>() {
        return Err(invalid());
    }
    Ok(level)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::process::ExitStatusExt;
    use std::process::{Command, Stdio};

    #[test]
    fn marker_requires_a_complete_environment_entry_not_an_argument() {
        let marker = "f3e488c5-dace-4fcb-9885-283cab4c496c";
        let entry = format!("RIFFET_APP_SERVER_LAUNCH={marker}");
        let mut data = 3_i32.to_ne_bytes().to_vec();
        data.extend_from_slice(b"/bin/test\0\0test\0\0");
        data.extend_from_slice(entry.as_bytes());
        data.push(0);
        assert!(launch_marker_matches(&data, marker).is_err());
        data.extend_from_slice(b"OTHER=1\0");
        assert!(!launch_marker_matches(&data, marker).unwrap());
        data.extend_from_slice(entry.as_bytes());
        assert!(launch_marker_matches(&data, marker).is_err());
        data.push(0);
        assert!(launch_marker_matches(&data, marker).unwrap());
    }

    #[test]
    fn old_audit_token_cannot_signal_a_replacement_image_or_a_reaped_child() {
        let own = pin(std::process::id() as i32);
        if matches!(&own, Err(error) if error.raw_os_error() == Some(libc::ENOTSUP)) {
            eprintln!("audit-token signalling is unavailable on this macOS release");
            return;
        }
        assert!(signal(&own.unwrap(), 0));
        // Two independent readiness messages straddle exec, with no PID change.
        let mut child = Command::new("/bin/sh")
            .args([
                "-c",
                "echo first; read line && exec /bin/sh -c 'echo second; read line'",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id() as i32;
        let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
        assert_eq!(output.next().unwrap().unwrap(), "first");
        let original = pin(pid).unwrap();
        assert!(signal(&original, 0));
        child.stdin.as_mut().unwrap().write_all(b"go\n").unwrap();
        assert_eq!(output.next().unwrap().unwrap(), "second");
        assert!(!signal(&original, 0));
        assert!(!signal(&original, libc::SIGTERM));
        assert!(child.try_wait().unwrap().is_none());
        let replacement = pin(pid).unwrap();
        assert!(signal(&replacement, 0));
        assert!(signal(&replacement, libc::SIGKILL));
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
        assert!(!signal(&replacement, 0));
        assert!(!signal(&replacement, libc::SIGKILL));
    }
}
