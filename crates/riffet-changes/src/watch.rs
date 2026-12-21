//! Changes holds its own Index subscription. A notification only wakes the reader:
//! the bounded changes_since range determines whether a complete rescan is required.
use crate::{protocol, server::Host};
use riffet_changes::history_exclusions;
use serde_json::{json, Value};
use std::{
    collections::{BTreeSet, HashMap},
    io,
    os::{fd::AsRawFd, unix::net::UnixStream},
    path::PathBuf,
    sync::{atomic::Ordering, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

struct Lease {
    root: PathBuf,
    token: Uuid,
    until: Instant,
    degraded: bool,
    exclude_paths: Arc<BTreeSet<String>>,
}
pub struct Watches {
    index: Option<PathBuf>,
    leases: Mutex<HashMap<String, Lease>>,
    duration: Duration,
    max: usize,
}
impl Watches {
    pub fn new(index: Option<PathBuf>, budget: &Value) -> Self {
        Self {
            index,
            leases: Mutex::new(HashMap::new()),
            duration: Duration::from_millis(budget["leaseMs"].as_u64().unwrap_or(120000)),
            max: budget["maxWatches"].as_u64().unwrap_or(16) as usize,
        }
    }
    pub fn len(&self) -> usize {
        self.leases.lock().unwrap().len()
    }
    pub fn degraded(&self, id: &str) -> bool {
        self.leases
            .lock()
            .unwrap()
            .get(id)
            .is_none_or(|lease| lease.degraded || lease.until <= Instant::now())
    }
    pub fn stop_all(&self) {
        self.leases.lock().unwrap().clear();
    }
    pub fn keep_history(&self, ids: &[Value]) {
        self.leases.lock().unwrap().retain(|id, _| {
            !id.starts_with("history:") || ids.iter().any(|keep| keep.as_str() == Some(id))
        });
    }
    pub fn request(&self, host: &Arc<Host>, req: &Value) -> Value {
        let Some(id) = req["workspaceId"].as_str().filter(|id| !id.is_empty()) else {
            return json!({"ok":false,"code":"INVALID_WORKSPACE"});
        };
        let mut leases = self.leases.lock().unwrap();
        if req["op"] == "release_workspace" {
            if leases
                .get(id)
                .is_some_and(|l| req["lease"] == l.token.to_string())
            {
                leases.remove(id);
            }
            return json!({"ok":true});
        }
        let Some(root) = req["root"]
            .as_str()
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && p.is_dir())
        else {
            return json!({"ok":false,"code":"INVALID_ROOT"});
        };
        let exclude_paths = match history_exclusions(req.get("excludePaths")) {
            Ok(paths) => Arc::new(paths),
            Err(error) => return json!({"ok":false,"code":error.code,"error":error.message}),
        };
        let until = Instant::now() + self.duration;
        if let Some(l) = leases.get_mut(id) {
            if l.root != root {
                return json!({"ok":false,"code":"WORKSPACE_CHANGED"});
            }
            if l.exclude_paths == exclude_paths {
                l.until = until;
                return json!({"ok":true,"lease":l.token.to_string(),"degraded":l.degraded});
            }
            leases.remove(id);
        }
        if leases.len() >= self.max {
            return json!({"ok":false,"code":"CHANGES_BUSY"});
        }
        let token = Uuid::new_v4();
        let path = self.index.clone();
        let (ready, result) = std::sync::mpsc::sync_channel(1);
        let owner = Arc::clone(host);
        let name = id.to_string();
        leases.insert(
            name.clone(),
            Lease {
                root: root.clone(),
                token,
                until,
                degraded: true,
                exclude_paths: Arc::clone(&exclude_paths),
            },
        );
        if thread::Builder::new()
            .spawn(move || {
                let mut worker = Worker {
                    owner,
                    token,
                    id: name,
                    root,
                    exclude_paths,
                };
                let _ = worker.run(path, &ready);
                let mut leases = worker.owner.watches.leases.lock().unwrap();
                if leases.get(&worker.id).is_some_and(|l| l.token == token) {
                    leases.remove(&worker.id);
                }
            })
            .is_err()
        {
            leases.remove(id);
            return json!({"ok":false,"code":"CHANGES_BUSY"});
        }
        drop(leases);
        match result.recv() {
            Ok(degraded) => json!({"ok":true,"lease":token.to_string(),"degraded":degraded}),
            Err(_) => {
                json!({"ok":false,"code":"CHANGES_UNAVAILABLE","error":"Could not start the Index subscription or capture its baseline"})
            }
        }
    }
}
struct Worker {
    owner: Arc<Host>,
    token: Uuid,
    id: String,
    root: PathBuf,
    exclude_paths: Arc<BTreeSet<String>>,
}
impl Worker {
    fn active(&self) -> bool {
        !self.owner.stopping.load(Ordering::Acquire)
            && self
                .owner
                .watches
                .leases
                .lock()
                .unwrap()
                .get(&self.id)
                .is_some_and(|l| l.token == self.token && Instant::now() < l.until)
    }
    fn capture(&self, stamp: &Value, gap: bool) -> io::Result<()> {
        let mut engine = self.owner.engine.lock().unwrap();
        if !self.active() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        let mut req = json!({"op":"observe_index","workspaceId":self.id,"root":self.root,"indexCursor":{"generation":stamp["generation"],"seq":stamp["seq"]},
            "meta":{"gap":gap,"watchDegraded":stamp["watchDegraded"]},"excludePaths":&*self.exclude_paths});
        if !gap && stamp["paths"].is_array() {
            req["paths"] = stamp["paths"].clone();
        }
        let answer = engine
            .as_mut()
            .ok_or(io::ErrorKind::Interrupted)?
            .handle(req);
        if answer["ok"] != true {
            return Err(io::Error::other("capture failed"));
        }
        Ok(())
    }
    fn run(
        &mut self,
        index: Option<PathBuf>,
        ready: &std::sync::mpsc::SyncSender<bool>,
    ) -> io::Result<()> {
        riffet_changes::lower_background_thread_priority();
        let socket = index.ok_or(io::ErrorKind::NotFound)?;
        let mut stream = UnixStream::connect(socket)?;
        protocol::verify_peer_uid(stream.as_raw_fd())?;
        stream.set_read_timeout(Some(Duration::from_secs(30)))?;
        stream.set_write_timeout(Some(Duration::from_secs(5)))?;
        let mut request = 0u32;
        let mut cursor = call(
            &mut stream,
            &mut request,
            json!({"op":"subscribe_changes","root":self.root}),
        )?;
        if cursor["subscribed"] != true || !cursor["seq"].is_u64() {
            return Err(io::Error::other("index does not support replay"));
        }
        let head = self
            .owner
            .engine
            .lock()
            .unwrap()
            .as_mut()
            .ok_or(io::ErrorKind::Interrupted)?
            .handle(json!({"op":"open_workspace","workspaceId":self.id,"root":self.root,"excludePaths":&*self.exclude_paths}));
        if head["ok"] != true {
            return Err(io::Error::other("workspace identity changed"));
        }
        if head["cursor"]["seq"].is_u64()
            && head["cursor"]["generation"] == cursor["generation"]
            && cursor["watchDegraded"] == false
        {
            cursor = head["cursor"].clone();
        } else {
            self.capture(
                &cursor,
                head["revisionId"].is_string() && head["scopeChanged"] != true,
            )?;
        }
        let mut first = true;
        let mut last = Instant::now();
        while self.active() {
            if !first {
                let mut pfd = libc::pollfd {
                    fd: stream.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                let ready = unsafe { libc::poll(&mut pfd, 1, 500) };
                if ready < 0 {
                    return Err(io::Error::last_os_error());
                }
                if ready == 0 && last.elapsed() < self.owner.watches.duration / 4 {
                    continue;
                }
            }
            let initialize = first;
            first = false;
            let next = call(
                &mut stream,
                &mut request,
                json!({"op":"changes_since","root":self.root,"generation":cursor["generation"],"after":cursor["seq"]}),
            )?;
            last = Instant::now();
            if !next["seq"].is_u64() {
                return Err(io::Error::other("index workspace evicted"));
            }
            let gap = next["rescan"] == true || next["generation"] != cursor["generation"];
            if (gap
                && !(initialize && next["watchDegraded"] == true && next["seq"] == cursor["seq"]))
                || next["seq"] != cursor["seq"]
            {
                self.capture(&next, gap)?;
            }
            if let Some(lease) = self
                .owner
                .watches
                .leases
                .lock()
                .unwrap()
                .get_mut(&self.id)
                .filter(|l| l.token == self.token)
            {
                lease.degraded = next["watchDegraded"] != false;
            }
            if initialize {
                let _ = ready.send(next["watchDegraded"] != false);
            }
            cursor = next;
        }
        Ok(())
    }
}

fn call(stream: &mut UnixStream, request: &mut u32, req: Value) -> io::Result<Value> {
    *request = request.wrapping_add(1).max(1);
    protocol::write_frame(
        stream,
        protocol::KIND_REQ_JSON,
        *request,
        &serde_json::to_vec(&req)?,
    )?;
    while let Some(frame) = protocol::read_frame(stream)? {
        if frame.kind == protocol::KIND_RES_JSON && frame.req_id == *request {
            let answer: Value = serde_json::from_slice(&frame.payload)?;
            if answer["ok"] == true {
                return Ok(answer);
            }
            return Err(io::Error::other("index request failed"));
        }
    }
    Err(io::ErrorKind::UnexpectedEof.into())
}
