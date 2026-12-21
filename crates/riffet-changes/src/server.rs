use crate::{protocol, watch};
use riffet_changes::Engine;
use serde_json::{json, Value};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    os::{
        fd::AsRawFd,
        unix::{
            fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
            net::{UnixListener, UnixStream},
        },
    },
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

pub struct Host {
    pub engine: Mutex<Option<Engine>>,
    shutdown_reply: Mutex<Option<(UnixStream, u32)>>,
    pub stopping: AtomicBool,
    pub watches: watch::Watches,
    clients: AtomicUsize,
    active: AtomicUsize,
    last: Mutex<Instant>,
}
impl Host {
    fn handle(self: &Arc<Self>, mut req: Value) -> Value {
        match req.get("op").and_then(Value::as_str) {
            Some("hello") => crate::version(),
            Some("open_workspace") | Some("release_workspace") => self.watches.request(self, &req),
            Some("status") => {
                json!({"ok":true,"watches":self.watches.len(),"pid":std::process::id()})
            }
            Some("cancel") => json!({"ok":true,"cancelled":false}),
            _ => match self.engine.lock().unwrap().as_mut() {
                Some(engine) => {
                    let status = (req["op"] == "history").then(|| {
                        self.watches
                            .degraded(req["workspaceId"].as_str().unwrap_or_default())
                    });
                    if req["op"] == "workspace_identity" {
                        req["op"] = json!("open_workspace");
                    }
                    let keep = (req["op"] == "configure_history")
                        .then(|| req.as_object_mut()?.remove("keepWorkspaces"))
                        .flatten();
                    let mut answer = engine.handle(req);
                    if let Some(ids) = keep
                        .as_ref()
                        .and_then(Value::as_array)
                        .filter(|ids| answer["ok"] == true && ids.iter().all(Value::is_string))
                    {
                        self.watches.keep_history(ids);
                    }
                    if let Some(degraded) = status {
                        answer["watchDegraded"] = json!(degraded);
                    }
                    answer
                }
                None => json!({"ok":false,"code":"HOST_CLOSING","error":"History host is closing"}),
            },
        }
    }
    fn connection(self: Arc<Self>, mut socket: UnixStream) -> io::Result<()> {
        let _guard = Count(&self.clients);
        socket.set_write_timeout(Some(Duration::from_secs(30)))?;
        while let Some(frame) = protocol::read_frame(&mut socket)? {
            if frame.kind != protocol::KIND_REQ_JSON {
                break;
            }
            self.active.fetch_add(1, Ordering::AcqRel);
            let _busy = Count(&self.active);
            let req: Value = serde_json::from_slice(&frame.payload)?;
            if req["op"] == "shutdown" {
                let mut reply = self.shutdown_reply.lock().unwrap();
                if !self.stopping.swap(true, Ordering::AcqRel) {
                    *reply = Some((socket, frame.req_id));
                }
                return Ok(());
            }
            if self.stopping.load(Ordering::Acquire) {
                break;
            }
            let mut response = serde_json::to_vec(&self.handle(req))?;
            if response.len() > protocol::MAX_FRAME_PAYLOAD {
                response = serde_json::to_vec(
                    &json!({"ok":false,"code":"FRAME_TOO_LARGE","error":"Request a smaller page"}),
                )?;
            }
            *self.last.lock().unwrap() = Instant::now();
            protocol::write_frame(
                &mut socket,
                protocol::KIND_RES_JSON,
                frame.req_id,
                &response,
            )?;
            if self.stopping.load(Ordering::Acquire) {
                break;
            }
        }
        Ok(())
    }
}
struct Count<'a>(&'a AtomicUsize);
impl Drop for Count<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

pub fn serve(
    state: &Path,
    socket: &Path,
    index: Option<PathBuf>,
    idle: Duration,
    budget: Value,
) -> io::Result<()> {
    unsafe {
        libc::umask(0o077);
    }
    fs::create_dir_all(state)?;
    let lock = OpenOptions::new()
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(state.join("riffet-changes.lock"))?;
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let parent = socket.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let meta = fs::symlink_metadata(parent)?;
    if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o022 != 0 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "unsafe socket directory",
        ));
    }
    let max_clients = budget["maxClients"].as_u64().unwrap_or(16) as usize;
    let engine = Engine::open(state).map_err(|e| io::Error::other(e.to_string()))?;
    let host = Arc::new(Host {
        engine: Mutex::new(Some(engine)),
        shutdown_reply: Mutex::new(None),
        stopping: false.into(),
        watches: watch::Watches::new(index, &budget),
        clients: 0.into(),
        active: 0.into(),
        last: Mutex::new(Instant::now()),
    });
    if let Ok(m) = fs::symlink_metadata(socket) {
        use std::os::unix::fs::FileTypeExt;
        if !m.file_type().is_socket() || m.uid() != unsafe { libc::geteuid() } {
            return Err(io::Error::from(io::ErrorKind::AlreadyExists));
        }
        fs::remove_file(socket)?;
    }
    let listener = UnixListener::bind(socket)?;
    fs::set_permissions(socket, fs::Permissions::from_mode(0o600))?;
    println!("READY {}", std::process::id());
    io::stdout().flush()?;
    let sweep = Duration::from_millis(budget["gcIntervalMs"].as_u64().unwrap_or(21600000));
    let mut next_gc = Instant::now() + sweep;
    let mut gc_job: Option<thread::JoinHandle<bool>> = None;
    let mut pfd = libc::pollfd {
        fd: listener.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        if let Some(job) = gc_job.take() {
            if job.is_finished() {
                if job.join().unwrap_or(false) {
                    next_gc = Instant::now() + sweep;
                }
            } else {
                gc_job = Some(job);
            }
        }
        let n = unsafe { libc::poll(&mut pfd, 1, 500) };
        if n < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(err);
        }
        if n > 0 {
            let (conn, _) = listener.accept()?;
            if protocol::verify_peer_uid(conn.as_raw_fd()).is_err()
                || host.clients.load(Ordering::Acquire) >= max_clients
            {
                continue;
            }
            let client = host.clone();
            host.clients.fetch_add(1, Ordering::AcqRel);
            if thread::Builder::new()
                .spawn(move || {
                    let _ = client.connection(conn);
                })
                .is_err()
            {
                host.clients.fetch_sub(1, Ordering::AcqRel);
            }
        }
        if n == 0
            && gc_job.is_none()
            && Instant::now() >= next_gc
            && !host.stopping.load(Ordering::Acquire)
        {
            let gc_host = Arc::clone(&host);
            if let Ok(job) = thread::Builder::new()
                .name("riffet-changes-gc".into())
                .spawn(move || {
                    riffet_changes::lower_background_thread_priority();
                    if let Ok(mut slot) = gc_host.engine.try_lock() {
                        if let Some(engine) = slot.as_mut() {
                            let answer =
                                engine.handle(json!({"op":"gc","workspaceId":"maintenance"}));
                            // Leave the engine available to foreground requests between bounded batches.
                            return answer["more"] != true && answer["code"] != "GC_HELD";
                        }
                    }
                    false
                })
            {
                gc_job = Some(job);
            }
        }
        if host.active.load(Ordering::Acquire) == 0
            && (host.stopping.load(Ordering::Acquire)
                || !socket.exists()
                || (!idle.is_zero()
                    && host.last.lock().unwrap().elapsed() >= idle
                    && host.watches.len() == 0))
        {
            break;
        }
    }
    host.stopping.store(true, Ordering::Release);
    if let Some(job) = gc_job.take() {
        let _ = job.join();
    }
    host.watches.stop_all();
    // Do not remove the socket or release the single-writer lock until an in-flight capture commits.
    drop(host.engine.lock().unwrap().take());
    drop(listener);
    let _ = fs::remove_file(socket);
    drop(lock);
    if let Some((mut stream, id)) = host.shutdown_reply.lock().unwrap().take() {
        protocol::write_frame(&mut stream, protocol::KIND_RES_JSON, id, br#"{"ok":true}"#)?;
    }
    Ok(())
}
