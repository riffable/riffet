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

mod transcript;

pub const PROCESS_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const PROCESS_BUILD_HASH: &str = env!("RIFFET_PROCESS_BUILD_HASH");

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
    limit: Option<usize>,
    #[serde(default)]
    argv: bool,
    #[serde(default)]
    cwd: bool,
    #[serde(default)]
    exe: bool,
    #[serde(default)]
    ttl_ms: Option<u64>,
    #[serde(default)]
    timeout_ms: Option<u64>,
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
        "info" => encode(json!({
            "version": PROCESS_VERSION,
            "buildHash": PROCESS_BUILD_HASH,
        })),
        "ports" if q.pid > 0 && !q.start.is_empty() => {
            if start(q.pid).ok()? != q.start {
                return None;
            }
            let limit = q.limit.unwrap_or(65_536);
            let found = os::Listeners::new(0, limit)
                .ok()?
                .ports(q.pid, limit)
                .ok()?;
            if start(q.pid).ok()? != q.start {
                return None;
            }
            encode(found)
        }
        "listeners" if q.port > 0 => {
            let limit = q.limit.unwrap_or(65_536);
            let sockets = os::Listeners::new(q.port, limit).ok()?;
            let mut found = Vec::new();
            if !sockets.empty() {
                let pids = os::pids(limit).ok()?;
                if pids.len() > limit {
                    return None;
                }
                for pid in pids {
                    let Ok(row) = one(pid) else { continue };
                    if sockets.ports(pid, limit).is_ok_and(|v| v.contains(&q.port))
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
            let limit = q.limit.unwrap_or(65_536);
            let pids = os::pids(limit).ok()?;
            let mut complete = pids.len() <= limit;
            let mut rows = Vec::with_capacity(pids.len().min(limit));
            for pid in pids.into_iter().take(limit) {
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
            let limit = q.limit.unwrap_or(256 * 1024);
            let mut out = json!({});
            if q.argv {
                if let Ok(v) = os::argv(q.pid, limit) {
                    out["argv"] = json!(v)
                }
            }
            if q.cwd {
                if let Ok(v) = os::cwd(q.pid) {
                    out["cwd"] = Value::String(v)
                }
            }
            if q.exe {
                if let Ok(v) = os::exe(q.pid) {
                    out["exe"] = Value::String(v)
                }
            }
            if start(q.pid).ok()? != q.start {
                return None;
            }
            encode(out)
        }
        "waitExit" if q.pid > 0 && !q.start.is_empty() => {
            let timeout = q.timeout_ms.unwrap_or(3_000).clamp(1, 60_000) as u32;
            match os::wait_exit(q.pid, &q.start, timeout) {
                Ok(true) => encode("exited"),
                Ok(false) => encode("timeout"),
                Err(_) => None,
            }
        }
        "launchMarker" if q.pid > 0 && !q.start.is_empty() && q.token.len() == 36 => {
            if start(q.pid).ok()? != q.start {
                return None;
            }
            let limit = q.limit.unwrap_or(256 * 1024);
            let matches = os::has_launch_marker(q.pid, &q.token, limit).ok()?;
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
        time::{Duration, Instant},
    };
    #[derive(Clone)]
    struct Pin {
        pid: i32,
        start: String,
        fd: Arc<os::Handle>,
        pgid: Option<i32>,
        expires_at: Instant,
    }
    static PINS: OnceLock<Mutex<HashMap<String, Pin>>> = OnceLock::new();
    let pins = PINS.get_or_init(Default::default);
    if q.op == "supported" {
        return os::pin(std::process::id() as i32).is_ok_and(|fd| os::signal(&fd, 0));
    }
    if q.op == "release" {
        return pins.lock().is_ok_and(|mut p| {
            let now = Instant::now();
            p.retain(|_, pin| pin.expires_at > now);
            p.remove(&q.token).is_some()
        });
    }
    if q.pid <= 1 || q.pid == std::process::id() as i32 || q.start.is_empty() {
        return false;
    }
    if q.op == "signal" && !matches!(q.signal, libc::SIGINT | libc::SIGTERM | libc::SIGKILL) {
        return false;
    }
    let fd = if q.op == "signal" && !q.token.is_empty() {
        let Some(pin) = pins.lock().ok().and_then(|mut p| {
            let now = Instant::now();
            p.retain(|_, pin| pin.expires_at > now);
            let matches = p
                .get(&q.token)
                .is_some_and(|pin| pin.pid == q.pid && pin.start == q.start && pin.pgid == q.pgid);
            if !matches {
                return None;
            }
            if q.keep {
                p.get(&q.token).cloned()
            } else {
                p.remove(&q.token)
            }
        }) else {
            return false;
        };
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
        let now = Instant::now();
        pins.retain(|_, pin| pin.expires_at > now);
        let limit = q.limit.unwrap_or(512);
        if q.token.is_empty() || pins.len() >= limit || pins.contains_key(&q.token) {
            return false;
        }
        let ttl = Duration::from_millis(q.ttl_ms.unwrap_or(120_000).clamp(1_000, 300_000));
        pins.insert(
            q.token,
            Pin {
                pid: q.pid,
                start: q.start,
                pgid: q.pgid,
                fd,
                expires_at: now + ttl,
            },
        );
        return true;
    }
    matches!(q.signal, libc::SIGINT | libc::SIGTERM | libc::SIGKILL) && os::signal(&fd, q.signal)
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

#[no_mangle]
pub extern "C" fn riffet_build_hash() -> *const c_char {
    concat!(env!("RIFFET_PROCESS_BUILD_HASH"), "\0")
        .as_ptr()
        .cast()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::os::unix::process::ExitStatusExt;
    use std::process::{Child, Command, Stdio};
    use std::time::{Duration, Instant};

    struct ChildGuard(Child);
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn spawn_sleeper(env_pair: Option<(&str, &str)>) -> ChildGuard {
        let mut cmd = Command::new("/bin/sh");
        cmd.args(["-c", "echo ready; exec sleep 30"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some((k, v)) = env_pair {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        assert_eq!(line.trim(), "ready");
        ChildGuard(child)
    }

    fn ask(value: Value) -> Option<String> {
        let request: Request = serde_json::from_value(value).unwrap();
        query(request)
    }

    #[test]
    fn info_reports_version_and_build_hash() {
        let raw = ask(json!({"op": "info"})).expect("info op returns json");
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["version"].as_str(), Some(PROCESS_VERSION));
        let hash = parsed["buildHash"].as_str().expect("buildHash string");
        assert_eq!(hash, PROCESS_BUILD_HASH);
        assert_eq!(hash.len(), 64);
        assert!(hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
        let ffi_hash = unsafe { CStr::from_ptr(riffet_build_hash()) }
            .to_str()
            .unwrap();
        assert_eq!(ffi_hash, PROCESS_BUILD_HASH);
    }

    #[test]
    fn instance_checked_around_details() {
        let pid = std::process::id() as i32;
        assert!(
            ask(json!({"op":"details","pid":pid,"start":"wrong","cwd":true,"exe":true})).is_none()
        );
        let raw = ask(json!({
            "op": "details",
            "pid": pid,
            "start": start(pid).unwrap(),
            "cwd": true,
            "exe": true,
        }))
        .unwrap();
        let parsed: Value = serde_json::from_str(&raw).unwrap();
        assert!(parsed["cwd"].as_str().is_some_and(|s| !s.is_empty()));
        let exe = parsed["exe"].as_str().expect("exe present");
        assert_eq!(
            std::fs::canonicalize(exe).unwrap(),
            std::fs::canonicalize(std::env::current_exe().unwrap()).unwrap()
        );
    }

    #[test]
    fn default_limits_apply_when_omitted() {
        let pid = std::process::id() as i32;
        let snap_raw = ask(json!({"op": "snapshot"})).expect("snapshot with omitted limit");
        let snap: Value = serde_json::from_str(&snap_raw).unwrap();
        assert!(snap["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["pid"] == pid));
        assert!(ask(json!({"op": "snapshot", "limit": 0})).is_none());

        let details_raw = ask(json!({
            "op": "details",
            "pid": pid,
            "start": start(pid).unwrap(),
            "argv": true,
            "cwd": true,
            "exe": true,
        }))
        .expect("details with omitted limit");
        let details: Value = serde_json::from_str(&details_raw).unwrap();
        assert!(details["argv"].as_array().is_some_and(|a| !a.is_empty()));
        assert!(details["cwd"].as_str().is_some_and(|s| !s.is_empty()));
        assert!(details["exe"].as_str().is_some_and(|s| !s.is_empty()));
    }

    #[test]
    fn mismatched_oneshot_signal_does_not_evict_pin() {
        if ask(json!({"op": "supported"})).as_deref() != Some("true") {
            return;
        }
        let mut child = spawn_sleeper(None);
        let pid = child.0.id() as i32;
        let row = one(pid).unwrap();
        let token = format!("test-oneshot-{pid}");

        assert_eq!(
            ask(json!({
                "op": "pin",
                "pid": pid,
                "pgid": row.pgid,
                "start": row.start,
                "token": token,
                "ttlMs": 60_000,
            }))
            .as_deref(),
            Some("true")
        );
        // Mismatched pgid with keep=false must fail without evicting the pin.
        assert_eq!(
            ask(json!({
                "op": "signal",
                "pid": pid,
                "pgid": 0,
                "start": row.start,
                "token": token,
                "signal": libc::SIGTERM,
                "keep": false,
            }))
            .as_deref(),
            Some("false")
        );
        assert!(child.0.try_wait().unwrap().is_none());

        // Subsequent valid one-shot signal must still find the pin and terminate the child.
        assert_eq!(
            ask(json!({
                "op": "signal",
                "pid": pid,
                "pgid": row.pgid,
                "start": row.start,
                "token": token,
                "signal": libc::SIGTERM,
                "keep": false,
            }))
            .as_deref(),
            Some("true")
        );
        let status = child.0.wait().unwrap();
        assert_eq!(status.signal(), Some(libc::SIGTERM));
        // Pin was consumed by the valid one-shot signal.
        assert_eq!(
            ask(json!({"op": "release", "token": token})).as_deref(),
            Some("false")
        );
    }

    #[test]
    fn wait_exit_reports_timeout_then_exited() {
        let mut child = spawn_sleeper(None);
        let pid = child.0.id() as i32;
        let s = start(pid).unwrap();

        assert_eq!(
            ask(json!({
                "op": "waitExit",
                "pid": pid,
                "start": s,
                "timeoutMs": 30,
            }))
            .as_deref(),
            Some("\"timeout\"")
        );

        let killer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(40));
            unsafe {
                libc::kill(pid, libc::SIGTERM);
            }
        });
        let started = Instant::now();
        let res = ask(json!({
            "op": "waitExit",
            "pid": pid,
            "start": s,
            "timeoutMs": 5_000,
        }));
        let elapsed = started.elapsed();
        killer.join().unwrap();
        let _ = child.0.wait();

        assert_eq!(res.as_deref(), Some("\"exited\""));
        assert!(
            elapsed < Duration::from_secs(2),
            "waitExit took too long: {elapsed:?}"
        );
        // Already exited PID reports exited immediately.
        assert_eq!(
            ask(json!({
                "op": "waitExit",
                "pid": pid,
                "start": s,
                "timeoutMs": 5_000,
            }))
            .as_deref(),
            Some("\"exited\"")
        );
    }

    #[test]
    fn launch_marker_matches_child_env_only() {
        let marker = "11111111-2222-4333-8444-555555555555";
        let other = "99999999-8888-4777-8666-555555555555";
        let child = spawn_sleeper(Some(("RIFFET_APP_SERVER_LAUNCH", marker)));
        let pid = child.0.id() as i32;
        let s = start(pid).unwrap();

        // The helper synchronizes on the shell's `echo ready`, which is written just before
        // `exec sleep`; reading /proc/<pid>/environ during that exec window can briefly return
        // empty (the kernel rebuilds the environment), so poll until the marker is observable.
        let deadline = Instant::now() + Duration::from_secs(2);
        let observed = loop {
            let value = ask(json!({
                "op": "launchMarker",
                "pid": pid,
                "start": s,
                "token": marker,
            }))
            .as_deref()
            .map(str::to_owned);
            if value.as_deref() == Some("true") || Instant::now() >= deadline {
                break value;
            }
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(observed.as_deref(), Some("true"));
        assert_eq!(
            ask(json!({
                "op": "launchMarker",
                "pid": pid,
                "start": s,
                "token": other,
            }))
            .as_deref(),
            Some("false")
        );
    }
}
