//! Process facts for the local effective uid. The caller owns sessions and decides policy.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    ffi::{CStr, CString},
    io,
    os::raw::c_char,
};
#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod os;
#[cfg(target_os = "macos")]
#[path = "darwin.rs"]
mod os;

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Row {
    pid: i32,
    ppid: i32,
    pgid: i32,
    uid: u32,
    name: String,
    start: String,
    start_sec: u64,
    rss_bytes: u64,
    cpu_seconds: f64,
    elapsed_sec: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    op: String,
    #[serde(default)]
    port: u16,
    #[serde(default)]
    pid: i32,
    #[serde(default)]
    pgid: Option<i32>,
    #[serde(default)]
    keep: bool,
    #[serde(default)]
    start: String,
    #[serde(default)]
    token: String,
    #[serde(default)]
    signal: i32,
    #[serde(default)]
    limit: usize,
    #[serde(default)]
    argv: bool,
    #[serde(default)]
    cwd: bool,
}

fn one(pid: i32) -> io::Result<Row> {
    if pid <= 0 {
        return Err(invalid());
    }
    os::row(pid)?.ok_or_else(|| io::ErrorKind::PermissionDenied.into())
}
pub fn start(pid: i32) -> io::Result<String> {
    Ok(one(pid)?.start)
}

fn encode(value: impl Serialize) -> Option<String> {
    serde_json::to_string(&value).ok()
}

fn query(q: Request) -> Option<String> {
    match q.op.as_str() {
        "ports" if q.pid > 0 && !q.start.is_empty() => {
            if start(q.pid).ok()? != q.start {
                return None;
            }
            let found = os::Listeners::new(0, q.limit)
                .ok()?
                .ports(q.pid, q.limit)
                .ok()?;
            if start(q.pid).ok()? != q.start {
                return None;
            }
            encode(found)
        }
        "listeners" if q.port > 0 => {
            let sockets = os::Listeners::new(q.port, q.limit).ok()?;
            let mut found = Vec::new();
            if !sockets.empty() {
                let pids = os::pids(q.limit).ok()?;
                if pids.len() > q.limit {
                    return None;
                }
                for pid in pids {
                    let Ok(row) = one(pid) else { continue };
                    if sockets
                        .ports(pid, q.limit)
                        .is_ok_and(|v| v.contains(&q.port))
                        && start(pid).ok().as_ref() == Some(&row.start)
                    {
                        found.push(row)
                    }
                }
            }
            // A matching IPv4 listener whose owner disappeared or was not
            // readable is not evidence that the port is free.
            #[cfg(target_os = "linux")]
            if !sockets.empty() && found.is_empty() {
                return None;
            }
            encode(found)
        }
        #[cfg(target_os = "macos")]
        "memoryPressure" => encode(os::memory_pressure().ok()?),
        "snapshot" => {
            #[derive(Serialize)]
            struct Snapshot {
                rows: Vec<Row>,
                complete: bool,
            }
            let pids = os::pids(q.limit).ok()?;
            let mut complete = pids.len() <= q.limit;
            let mut rows = Vec::with_capacity(pids.len());
            for pid in pids.into_iter().take(q.limit) {
                if pid <= 0 {
                    continue;
                }
                match os::row(pid) {
                    Ok(Some(row)) => rows.push(row),
                    Ok(None) => (),
                    Err(e) if matches!(e.raw_os_error(), Some(libc::ESRCH | libc::ENOENT)) => (),
                    Err(_) => complete = false,
                }
            }
            if rows.is_empty() {
                return None;
            }
            encode(Snapshot { rows, complete })
        }
        "probe" if q.pid > 0 => match one(q.pid) {
            Ok(row) => encode(row),
            Err(e) if e.raw_os_error() == Some(libc::ESRCH) => encode("gone"),
            Err(_)
                if unsafe { libc::kill(q.pid, 0) } < 0
                    && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) =>
            {
                encode("gone")
            }
            _ => None,
        },
        "details" if q.pid > 0 && !q.start.is_empty() => {
            if start(q.pid).ok()? != q.start {
                return None;
            }
            let mut out = json!({});
            if q.argv {
                if let Ok(v) = os::argv(q.pid, q.limit) {
                    out["argv"] = json!(v)
                }
            }
            if q.cwd {
                if let Ok(v) = os::cwd(q.pid) {
                    out["cwd"] = Value::String(v)
                }
            }
            if start(q.pid).ok()? != q.start {
                return None;
            }
            encode(out)
        }
        "launchMarker" if q.pid > 0 && !q.start.is_empty() && q.token.len() == 36 => {
            if start(q.pid).ok()? != q.start {
                return None;
            }
            let matches = os::has_launch_marker(q.pid, &q.token, q.limit).ok()?;
            if start(q.pid).ok()? != q.start {
                return None;
            }
            encode(matches)
        }
        "pin" | "signal" | "release" | "supported" => encode(control(q)),
        _ => None,
    }
}

fn control(q: Request) -> bool {
    use std::{
        collections::HashMap,
        sync::{Arc, Mutex, OnceLock},
    };
    #[derive(Clone)]
    struct Pin {
        pid: i32,
        start: String,
        fd: Arc<os::Handle>,
        pgid: Option<i32>,
    }
    static PINS: OnceLock<Mutex<HashMap<String, Pin>>> = OnceLock::new();
    let pins = PINS.get_or_init(Default::default);
    if q.op == "supported" {
        return os::pin(std::process::id() as i32).is_ok_and(|fd| os::signal(&fd, 0));
    }
    if q.op == "release" {
        return pins.lock().is_ok_and(|mut p| p.remove(&q.token).is_some());
    }
    if q.pid <= 1 || q.pid == std::process::id() as i32 || q.start.is_empty() {
        return false;
    }
    let fd = if q.op == "signal" && !q.token.is_empty() {
        let Some(pin) = pins.lock().ok().and_then(|mut p| {
            if q.keep {
                p.get(&q.token).cloned()
            } else {
                p.remove(&q.token)
            }
        }) else {
            return false;
        };
        if pin.pid != q.pid || pin.start != q.start || pin.pgid != q.pgid {
            return false;
        }
        pin.fd
    } else {
        let Ok(fd) = os::pin(q.pid) else { return false };
        Arc::new(fd)
    };
    // Bind before checking the recorded start. An OS handle must not follow a reused PID.
    let Ok(current) = one(q.pid) else {
        return false;
    };
    if current.start != q.start
        || q.pgid.is_some_and(|pgid| pgid != current.pgid)
        || !os::signal(&fd, 0)
    {
        return false;
    }
    if q.op == "pin" {
        let Ok(mut pins) = pins.lock() else {
            return false;
        };
        if q.token.is_empty() || pins.len() >= q.limit || pins.contains_key(&q.token) {
            return false;
        }
        pins.insert(
            q.token,
            Pin {
                pid: q.pid,
                start: q.start,
                pgid: q.pgid,
                fd,
            },
        );
        return true;
    }
    matches!(q.signal, libc::SIGTERM | libc::SIGKILL) && os::signal(&fd, q.signal)
}

/// # Safety
/// The Node worker owns a NUL-terminated request until this call returns.
#[no_mangle]
pub unsafe extern "C" fn riffet_query(request: *const c_char) -> *mut c_char {
    std::panic::catch_unwind(|| {
        let data = unsafe { CStr::from_ptr(request) };
        let value = query(serde_json::from_slice(data.to_bytes()).ok()?)?;
        Some(CString::new(value).ok()?.into_raw())
    })
    .ok()
    .flatten()
    .unwrap_or(std::ptr::null_mut())
}

/// # Safety
/// Called once for a non-null result from riffet_query.
#[no_mangle]
pub unsafe extern "C" fn riffet_release(result: *mut c_char) {
    drop(unsafe { CString::from_raw(result) });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn instance_checked_around_details() {
        let pid = std::process::id() as i32;
        let mut request: Request =
            serde_json::from_value(json!({"op":"details","pid":pid,"start":"wrong","cwd":true}))
                .unwrap();
        assert!(query(request).is_none());
        request = serde_json::from_value(
            json!({"op":"details","pid":pid,"start":start(pid).unwrap(),"cwd":true}),
        )
        .unwrap();
        assert!(query(request).unwrap().contains("cwd"));
    }
}
