//! Unix-socket daemon: workspace LRU, RPC dispatch and connection handling.

use crate::change_log::WatchChanges;
use crate::paths::{scan_workspace_paths, CodeModule, PathTable};
use crate::protocol::{self, Frame};
use crate::scope::{is_regular_file_within, normalize_rel};
use crate::search::{self, CancelToken, SearchError, SearchRequest};
use crate::symbols::{self, SymbolIndex};
use crate::trigram::{self, TrigramIndex};
use crate::watcher::{self, WatchMsg, WatcherHandle};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write as _};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, sync_channel, Sender, SyncSender, TrySendError};
use std::sync::{Arc, Condvar, Mutex, RwLock, Weak};
use std::time::{Duration, Instant};

const LOCK_NB: libc::c_int = libc::LOCK_EX | libc::LOCK_NB;
/// Maximum concurrent worker threads executing requests per client connection.
/// `cancel` frames bypass this cap so cancellation is never starved.
const MAX_CONN_WORKERS: usize = 16;

pub struct Workspace {
    pub root: PathBuf,
    pub state_dir: PathBuf,
    pub table: RwLock<Arc<PathTable>>,
    pub index: TrigramIndex,
    pub symbols: SymbolIndex,
    watcher: Mutex<Option<Arc<RootWatch>>>,
    last_used: Mutex<Instant>,
    last_degraded_sync: Mutex<Option<Instant>>,
    /// Elapsed ms of the last degraded reconciliation, used to adapt the TTL
    /// and avoid blocking interactive queries on huge monorepos.
    last_degraded_sync_ms: AtomicU64,
    /// Serializes degraded reconciliation so concurrent queries share one scan.
    degraded_sync_lock: Mutex<()>,
    /// Guards the single-flight background refresh thread for huge workspaces.
    bg_refresh_in_flight: AtomicBool,
}

impl Workspace {
    pub fn touch(&self) {
        if let Ok(mut t) = self.last_used.lock() {
            *t = Instant::now();
        }
    }

    pub fn idle_for(&self) -> Duration {
        self.last_used
            .lock()
            .map(|t| t.elapsed())
            .unwrap_or(Duration::ZERO)
    }

    fn degraded_sync_ttl(&self, file_count: usize) -> Duration {
        if file_count <= 5_000 {
            return Duration::from_millis(250);
        }
        let last_ms = self.last_degraded_sync_ms.load(Ordering::Relaxed);
        let adaptive = last_ms.saturating_mul(4).clamp(1_000, 30_000);
        if file_count > 50_000 {
            Duration::from_millis(adaptive.max(15_000))
        } else {
            Duration::from_millis(adaptive)
        }
    }

    /// Reconcile degraded watchers for interactive symbol queries (`symbol_search`,
    /// `declarations`, `resources`). Small/medium workspaces reconcile synchronously
    /// (single-flight) for immediate consistency; huge monorepos (`> 50k` files or
    /// slow `git status >= 500ms`) use stale-while-revalidate in a background thread
    /// so interactive queries never time out waiting on `git status`.
    pub fn ensure_fresh_for_symbols(self: &Arc<Self>) {
        let degraded = self
            .watcher
            .lock()
            .unwrap()
            .as_ref()
            .map(|w| w.is_degraded())
            .unwrap_or(true);
        if !degraded {
            return;
        }
        let file_count = self.table_snapshot().file_count();
        let ttl = self.degraded_sync_ttl(file_count);
        if let Some(last) = *self.last_degraded_sync.lock().unwrap() {
            if last.elapsed() < ttl {
                return;
            }
        }
        let last_ms = self.last_degraded_sync_ms.load(Ordering::Relaxed);
        if file_count > 50_000 || last_ms >= 500 {
            if self
                .bg_refresh_in_flight
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                let ws = Arc::clone(self);
                if std::thread::Builder::new()
                    .name("riffet-index-refresh".into())
                    .spawn(move || {
                        crate::lower_background_thread_priority();
                        struct Reset<'a>(&'a AtomicBool);
                        impl Drop for Reset<'_> {
                            fn drop(&mut self) {
                                self.0.store(false, Ordering::SeqCst);
                            }
                        }
                        let _reset = Reset(&ws.bg_refresh_in_flight);
                        let _ = ws.ensure_fresh_for_index();
                    })
                    .is_err()
                {
                    self.bg_refresh_in_flight.store(false, Ordering::SeqCst);
                }
            }
            return;
        }
        let _ = self.ensure_fresh_for_index();
    }

    /// Acquire a cheap `Arc` snapshot of the current `PathTable` without
    /// holding the `RwLock` across long searches or index builds.
    pub fn table_snapshot(&self) -> Arc<PathTable> {
        Arc::clone(&self.table.read().unwrap())
    }

    /// Apply file additions/removals to `table`, using copy-on-write when a
    /// long reader holds a snapshot `Arc` and short-circuiting unchanged sets.
    pub fn update_table_changes(&self, upserts: &[String], removes: &[String]) {
        if upserts.is_empty() && removes.is_empty() {
            return;
        }
        if !self.table.read().unwrap().would_change(upserts, removes) {
            return;
        }
        let mut guard = self.table.write().unwrap();
        if !guard.would_change(upserts, removes) {
            return;
        }
        Arc::make_mut(&mut *guard).apply_changes(upserts, removes);
    }

    /// When the OS file watcher is degraded (e.g. Linux `EMFILE`/`ENOSPC`,
    /// watch-cap reached, or macOS git-mtime fallback), reconcile external
    /// edits before trusting persisted indexes so queries never return stale
    /// false negatives. Returns `true` when freshness is verified and `false`
    /// when callers must fall back to a parallel scan.
    pub fn ensure_fresh_for_index(&self) -> bool {
        let degraded = self
            .watcher
            .lock()
            .unwrap()
            .as_ref()
            .map(|w| w.is_degraded())
            .unwrap_or(true);
        if !degraded {
            return true;
        }
        let file_count = self.table_snapshot().file_count();
        let ttl = self.degraded_sync_ttl(file_count);
        if let Some(last) = *self.last_degraded_sync.lock().unwrap() {
            if last.elapsed() < ttl {
                return true;
            }
        }
        let _sync_guard = self.degraded_sync_lock.lock().unwrap();
        let file_count = self.table_snapshot().file_count();
        let ttl = self.degraded_sync_ttl(file_count);
        if let Some(last) = *self.last_degraded_sync.lock().unwrap() {
            if last.elapsed() < ttl {
                return true;
            }
        }
        let started = Instant::now();
        let prev_git = self.index.git_info();
        if prev_git.git_dir.is_some() {
            let cur_git = trigram::detect_git_info(&self.root);
            let head_changed = cur_git.head_oid != prev_git.head_oid;
            let dirty_opt = if head_changed {
                let base_oid = self
                    .index
                    .base_head_oid()
                    .or_else(|| self.symbols.base_head_oid());
                let mut base_dirty = self.index.base_dirty_paths();
                base_dirty.extend(self.symbols.base_dirty_paths());
                base_dirty.sort_unstable();
                base_dirty.dedup();
                trigram::compute_shared_diff(&self.root, base_oid.as_deref(), &base_dirty)
            } else {
                trigram::git_status_paths(&self.root)
            };
            match dirty_opt {
                Some(cur_dirty) if cur_dirty.len() <= trigram::SHARED_MOUNT_LIMIT => {
                    // Reconcile `cur_dirty ∪ index.delta_paths ∪ symbols.overlay_paths`
                    // so files that were previously dirty and later reverted or
                    // deleted are also refreshed/cleared.
                    let mut reconcile: BTreeSet<String> = BTreeSet::new();
                    for raw in cur_dirty {
                        let cleaned = raw.replace('\\', "/");
                        if let Some(norm) = normalize_rel(&cleaned) {
                            reconcile.insert(norm.to_string());
                        }
                    }
                    for p in self.index.delta_paths() {
                        if let Some(norm) = normalize_rel(&p) {
                            reconcile.insert(norm.to_string());
                        }
                    }
                    if self.symbols.is_ready() {
                        for p in self.symbols.overlay_paths() {
                            if let Some(norm) = normalize_rel(&p) {
                                reconcile.insert(norm.to_string());
                            }
                        }
                    }
                    if !reconcile.is_empty() {
                        let all: Vec<String> = reconcile.into_iter().collect();
                        let mut upserts = Vec::new();
                        let mut removes = Vec::new();
                        for rel in &all {
                            if is_regular_file_within(&self.root, rel) {
                                upserts.push(rel.clone());
                            } else {
                                removes.push(rel.clone());
                            }
                        }
                        self.update_table_changes(&upserts, &removes);
                        if self.index.is_ready() {
                            self.index.apply_dirty_files(&self.root, &all);
                        }
                        if self.symbols.is_ready() {
                            self.symbols.apply_dirty_files(&self.root, &all);
                        }
                    }
                    if head_changed {
                        self.index.set_git_info(cur_git);
                    }
                    self.last_degraded_sync_ms
                        .store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
                    *self.last_degraded_sync.lock().unwrap() = Some(Instant::now());
                    return true;
                }
                _ => {
                    self.last_degraded_sync_ms
                        .store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
                    return false;
                }
            }
        }
        if file_count <= 5_000 {
            // Re-scan to detect additions and deletions as well as stat-based
            // modifications (comparing against `delta`/`overlay` mtime when
            // present, else `base`).
            let fresh_table = match scan_workspace_paths(&self.root, Some(&self.state_dir)) {
                Ok(t) => Arc::new(t),
                Err(_) => return false,
            };
            *self.table.write().unwrap() = Arc::clone(&fresh_table);
            if self.index.is_ready() {
                self.index.reconcile_small_stat_with_table(&fresh_table);
            }
            if self.symbols.is_ready() {
                self.symbols.reconcile_small_stat_with_table(&fresh_table);
            }
            self.last_degraded_sync_ms
                .store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
            *self.last_degraded_sync.lock().unwrap() = Some(Instant::now());
            return true;
        }
        false
    }
}

struct WorkspaceRegistry {
    map: HashMap<PathBuf, Arc<Workspace>>,
    lru: VecDeque<PathBuf>,
    /// Per-root cold initialization lock so concurrent first-touch requests for
    /// the same root scan and spawn the watcher exactly once.
    initializing: HashMap<PathBuf, Arc<Mutex<()>>>,
}

impl WorkspaceRegistry {
    fn new() -> Self {
        Self {
            map: HashMap::new(),
            lru: VecDeque::new(),
            initializing: HashMap::new(),
        }
    }

    fn touch_lru(&mut self, root: &Path) {
        self.lru.retain(|p| p != root);
        self.lru.push_back(root.to_path_buf());
    }

    /// Remove workspaces exceeding `max_workspaces` and return the evicted
    /// `Arc<Workspace>` values so the caller drops them AFTER unlocking
    /// (preventing `WatcherHandle::drop` thread-join under the registry lock).
    fn evict_excess(&mut self, max_workspaces: usize, keep_root: &Path) -> Vec<Arc<Workspace>> {
        let mut evicted = Vec::new();
        while self.map.len() > max_workspaces {
            let candidate_pos = self.lru.iter().position(|p| p != keep_root);
            let Some(pos) = candidate_pos else {
                break;
            };
            if let Some(oldest) = self.lru.remove(pos) {
                if let Some(ws) = self.map.remove(&oldest) {
                    evicted.push(ws);
                }
            }
        }
        evicted
    }
}

type Writer = SyncSender<(u8, u32, Vec<u8>)>;
type WatchState = Arc<Mutex<WatchChanges>>;
type WatchWake = (PathBuf, WatchState);

struct RootWatch {
    root_identity: (u64, u64),
    changes: WatchState,
    handle: Option<WatcherHandle>,
}

fn workspace_identity(root: &Path) -> Option<(u64, u64)> {
    fs::metadata(root)
        .ok()
        .filter(|info| info.is_dir())
        .map(|info| (info.dev(), info.ino()))
}

impl RootWatch {
    fn is_degraded(&self) -> bool {
        self.handle.as_ref().is_none_or(WatcherHandle::is_degraded)
    }

    fn reason(&self) -> Option<String> {
        self.handle.as_ref().map_or_else(
            || Some("filesystem watcher unavailable".into()),
            WatcherHandle::reason,
        )
    }

    fn describe(&self, root: &Path, value: &mut Value) {
        if workspace_identity(root) != Some(self.root_identity) {
            value["watchDegraded"] = json!(true);
            value["watchReason"] = json!("workspace directory generation changed");
            return;
        }
        value["watchDegraded"] = json!(self.is_degraded());
        if let Some(reason) = self.reason() {
            value["watchReason"] = json!(reason);
        }
    }
}

#[derive(Default)]
struct WatchRegistry {
    active: HashMap<PathBuf, Weak<RootWatch>>,
    initializing: HashMap<PathBuf, Arc<Mutex<()>>>,
}

struct RootSubscribers {
    watch: Arc<RootWatch>,
    writers: HashMap<u64, Writer>,
}

pub struct ManagerInner {
    pub state_dir: PathBuf,
    pub max_workspaces: usize,
    pub max_watches: usize,
    pub idle_exit_ms: u64,
    pub workspace_idle_ms: u64,
    pub threads: usize,
    /// Single mutex owning both the workspace map and its LRU order (prevents
    /// AB-BA deadlocks and ensures evicted workspaces are dropped outside lock).
    registry: Mutex<WorkspaceRegistry>,
    /// Cancellation tokens keyed by `(connection id, frame req id)`. Frame ids
    /// restart at 1 per connection, so the connection component prevents
    /// cross-connection collisions.
    cancel: Mutex<HashMap<(u64, u32), Arc<CancelToken>>>,
    /// Tokens keyed by `(connection id, client-supplied cancelId)`.
    client_cancel: Mutex<HashMap<(u64, u64), Arc<CancelToken>>>,
    next_conn: AtomicU64,
    watch_tx: Sender<WatchWake>,
    watch_roots: Mutex<WatchRegistry>,
    max_watch_roots: usize,
    /// Change-event subscribers keyed by canonical workspace root, then
    /// `conn_id`. Each value is the bounded writer sender of that connection;
    /// events are `try_send`-ed so a stalled subscriber drops excess events
    /// instead of blocking the reconciler or an RPC handler.
    change_subs: Mutex<HashMap<PathBuf, RootSubscribers>>,
    socket_path: Mutex<Option<PathBuf>>,
    pub active_requests: AtomicUsize,
    pending_replies: AtomicUsize,
    pub connections: AtomicUsize,
    last_activity: Mutex<Instant>,
    started: Instant,
    pub shutdown: AtomicBool,
}

pub type Manager = Arc<ManagerInner>;

impl ManagerInner {
    pub fn new(
        state_dir: PathBuf,
        max_workspaces: usize,
        max_watches: usize,
        idle_exit_ms: u64,
    ) -> Manager {
        Self::with_options(state_dir, max_workspaces, max_watches, idle_exit_ms, 0, 0)
    }

    pub fn with_options(
        state_dir: PathBuf,
        max_workspaces: usize,
        max_watches: usize,
        idle_exit_ms: u64,
        workspace_idle_ms: u64,
        threads: usize,
    ) -> Manager {
        let (tx, rx) = channel::<WatchWake>();
        let now = Instant::now();
        let effective_threads = if threads > 0 { threads.clamp(1, 64) } else { 0 };
        let mgr = Arc::new(Self {
            state_dir,
            max_workspaces: max_workspaces.max(1),
            max_watches,
            idle_exit_ms,
            workspace_idle_ms,
            threads: effective_threads,
            registry: Mutex::new(WorkspaceRegistry::new()),
            cancel: Mutex::new(HashMap::new()),
            client_cancel: Mutex::new(HashMap::new()),
            next_conn: AtomicU64::new(1),
            watch_tx: tx,
            watch_roots: Mutex::new(WatchRegistry::default()),
            max_watch_roots: max_workspaces.max(1)
                + std::env::var("RIFFET_INDEX_WATCH_ROOTS")
                    .ok()
                    .and_then(|value| value.parse::<usize>().ok())
                    .unwrap_or(16)
                    .clamp(1, 64),
            change_subs: Mutex::new(HashMap::new()),
            socket_path: Mutex::new(None),
            active_requests: AtomicUsize::new(0),
            pending_replies: AtomicUsize::new(0),
            connections: AtomicUsize::new(0),
            last_activity: Mutex::new(now),
            started: now,
            shutdown: AtomicBool::new(false),
        });
        let reconciler = Arc::downgrade(&mgr);
        std::thread::Builder::new()
            .name("riffet-index-reconcile".into())
            .spawn(move || reconcile_loop(reconciler, rx))
            .ok();
        mgr
    }

    pub fn conn_worker_limit(&self) -> usize {
        if self.threads > 0 {
            self.threads.saturating_mul(2).clamp(2, MAX_CONN_WORKERS)
        } else {
            MAX_CONN_WORKERS
        }
    }

    pub fn touch_activity(&self) {
        if let Ok(mut t) = self.last_activity.lock() {
            *t = Instant::now();
        }
    }

    fn set_socket_path(&self, path: PathBuf) {
        *self.socket_path.lock().unwrap() = Some(path);
    }

    fn unlink_socket_if_set(&self) {
        if let Some(p) = self.socket_path.lock().unwrap().as_ref() {
            let _ = fs::remove_file(p);
        }
    }

    pub fn has_change_subscribers(&self) -> bool {
        !self.change_subs.lock().unwrap().is_empty()
    }

    /// Get or create a workspace, scanning its paths and starting its watcher.
    /// Concurrent cold calls for the same `root` serialize on a per-root lock
    /// so scanning/watching happens once without duplicate LRU entries.
    pub fn workspace(&self, root_input: &str) -> Result<Arc<Workspace>, crate::AppError> {
        let root = crate::paths::absolute_normalize(Path::new(root_input));
        if !root.is_dir() {
            return Err(crate::AppError::not_found(format!(
                "workspace root is not a directory: {}",
                root.display()
            )));
        }

        // Fast path: already warm.
        let init_lock = {
            let mut reg = self.registry.lock().unwrap();
            if let Some(ws) = reg.map.get(&root).cloned() {
                reg.touch_lru(&root);
                drop(reg);
                ws.touch();
                return Ok(ws);
            }
            Arc::clone(
                reg.initializing
                    .entry(root.clone())
                    .or_insert_with(|| Arc::new(Mutex::new(()))),
            )
        };

        // Serialize cold init for this root only (other roots proceed in parallel).
        let _init_guard = init_lock.lock().unwrap();

        // Double-check after acquiring per-root init lock.
        {
            let mut reg = self.registry.lock().unwrap();
            if let Some(ws) = reg.map.get(&root).cloned() {
                reg.touch_lru(&root);
                drop(reg);
                ws.touch();
                return Ok(ws);
            }
        }

        let watch = self.root_watch(&root).ok();
        let before_scan = watch
            .as_ref()
            .map(|watch| watch.changes.lock().unwrap().log.sequence());
        let scan_res = scan_workspace_paths(&root, Some(&self.state_dir));
        let table = match scan_res {
            Ok(t) => t,
            Err(e) => {
                let mut reg = self.registry.lock().unwrap();
                if reg
                    .initializing
                    .get(&root)
                    .is_some_and(|l| Arc::ptr_eq(l, &init_lock))
                {
                    reg.initializing.remove(&root);
                }
                return Err(crate::AppError::io(e));
            }
        };
        let index = TrigramIndex::new(&root, &self.state_dir);
        let symbols = SymbolIndex::new(&root, &self.state_dir);
        let ws = Arc::new(Workspace {
            root: root.clone(),
            state_dir: self.state_dir.clone(),
            table: RwLock::new(Arc::new(table)),
            index,
            symbols,
            watcher: Mutex::new(watch.clone()),
            last_used: Mutex::new(Instant::now()),
            last_degraded_sync: Mutex::new(None),
            last_degraded_sync_ms: AtomicU64::new(0),
            degraded_sync_lock: Mutex::new(()),
            bg_refresh_in_flight: AtomicBool::new(false),
        });

        let evicted = {
            let mut reg = self.registry.lock().unwrap();
            reg.map.insert(root.clone(), Arc::clone(&ws));
            reg.touch_lru(&root);
            if reg
                .initializing
                .get(&root)
                .is_some_and(|l| Arc::ptr_eq(l, &init_lock))
            {
                reg.initializing.remove(&root);
            }
            reg.evict_excess(self.max_workspaces, &root)
        };
        drop(_init_guard);
        if let Some(watch) = watch {
            let mut changes = watch.changes.lock().unwrap();
            if before_scan != Some(changes.log.sequence()) && changes.enqueue(WatchMsg::Rescan) {
                let _ = self.watch_tx.send((root, Arc::clone(&watch.changes)));
            }
        }
        // Drop evicted workspaces (joining their watcher threads) OUTSIDE all locks.
        drop(evicted);
        Ok(ws)
    }

    pub fn evict(&self, root: &Path) -> bool {
        let root = crate::paths::absolute_normalize(root);
        let removed = {
            let mut reg = self.registry.lock().unwrap();
            reg.lru.retain(|p| p != &root);
            reg.map.remove(&root)
        };
        let existed = removed.is_some();
        drop(removed);
        existed
    }

    /// Allocate a fresh connection id.
    pub fn next_conn_id(&self) -> u64 {
        self.next_conn.fetch_add(1, Ordering::Relaxed)
    }

    fn existing_watch(&self, root: &Path) -> Option<Arc<RootWatch>> {
        self.watch_roots
            .lock()
            .unwrap()
            .active
            .get(root)
            .and_then(Weak::upgrade)
    }

    fn root_watch(&self, root: &Path) -> Result<Arc<RootWatch>, crate::AppError> {
        let root_identity = workspace_identity(root)
            .ok_or_else(|| crate::AppError::not_found("workspace root is not a directory"))?;
        let same_generation = |watch: Arc<RootWatch>| {
            if watch.root_identity == root_identity {
                Ok(watch)
            } else {
                Err(crate::AppError::new(
                    "WORKSPACE_CHANGED",
                    "workspace directory generation changed",
                ))
            }
        };
        let initialization = {
            let mut registry = self.watch_roots.lock().unwrap();
            if let Some(watch) = registry.active.get(root).and_then(Weak::upgrade) {
                return same_generation(watch);
            }
            registry.active.retain(|_, watch| watch.strong_count() != 0);
            registry
                .initializing
                .retain(|_, gate| Arc::strong_count(gate) > 1);
            let occupied = registry.active.len()
                + registry
                    .initializing
                    .keys()
                    .filter(|root| !registry.active.contains_key(*root))
                    .count();
            if occupied >= self.max_watch_roots && !registry.initializing.contains_key(root) {
                return Err(crate::AppError::new(
                    "WATCH_ROOT_LIMIT",
                    "Index is already watching its maximum number of roots",
                ));
            }
            Arc::clone(registry.initializing.entry(root.to_owned()).or_default())
        };
        let _guard = initialization.lock().unwrap();
        if let Some(watch) = self.existing_watch(root) {
            return same_generation(watch);
        }
        let changes = Arc::new(Mutex::new(WatchChanges::new()));
        let notify = Arc::clone(&changes);
        let tx = self.watch_tx.clone();
        let watched_root = root.to_owned();
        let callback: watcher::WatchCallback = Arc::new(move |event| {
            if notify.lock().unwrap().push(event) {
                let _ = tx.send((watched_root.clone(), Arc::clone(&notify)));
            }
        });
        let handle =
            watcher::spawn_recursive(root, Some(&self.state_dir), self.max_watches, callback)
                .map_err(|error| {
                    let _ = writeln!(
                        io::stderr(),
                        "riffet-index: watcher unavailable for {}: {error}",
                        root.display()
                    );
                })
                .ok();
        if workspace_identity(root) != Some(root_identity) {
            return Err(crate::AppError::new(
                "WORKSPACE_CHANGED",
                "workspace directory generation changed during watch setup",
            ));
        }
        let watch = Arc::new(RootWatch {
            root_identity,
            changes,
            handle,
        });
        let mut registry = self.watch_roots.lock().unwrap();
        registry
            .active
            .insert(root.to_owned(), Arc::downgrade(&watch));
        drop(registry);
        // A first wakeup can have arrived before this watch was published.
        let _ = self
            .watch_tx
            .send((root.to_owned(), Arc::clone(&watch.changes)));
        Ok(watch)
    }

    fn add_change_subscription(
        &self,
        root: &Path,
        watch: Arc<RootWatch>,
        conn_id: u64,
        tx: Writer,
        conn_closed: &AtomicBool,
    ) -> bool {
        let mut subs = self.change_subs.lock().unwrap();
        if conn_closed.load(Ordering::SeqCst) {
            return false;
        }
        subs.entry(root.to_owned())
            .or_insert_with(|| RootSubscribers {
                watch,
                writers: HashMap::new(),
            })
            .writers
            .insert(conn_id, tx);
        true
    }

    pub fn remove_change_subscription(&self, root: &Path, conn_id: u64) {
        let mut subs = self.change_subs.lock().unwrap();
        let empty = subs.get_mut(root).is_some_and(|entry| {
            entry.writers.remove(&conn_id);
            entry.writers.is_empty()
        });
        let removed = empty.then(|| subs.remove(root));
        drop(subs);
        drop(removed);
    }

    /// Close subscriptions atomically with respect to in-flight subscribe calls.
    /// Stop the final root watcher outside `change_subs`.
    pub fn close_connection_subscriptions(&self, conn_id: u64, conn_closed: &AtomicBool) {
        let mut subs = self.change_subs.lock().unwrap();
        conn_closed.store(true, Ordering::SeqCst);
        let empty: Vec<_> = subs
            .iter_mut()
            .filter_map(|(root, entry)| {
                entry.writers.remove(&conn_id);
                entry.writers.is_empty().then(|| root.clone())
            })
            .collect();
        let removed: Vec<_> = empty.iter().filter_map(|root| subs.remove(root)).collect();
        drop(subs);
        drop(removed);
    }

    pub fn remove_all_change_subscriptions(&self, conn_id: u64) {
        self.close_connection_subscriptions(conn_id, &AtomicBool::new(false));
    }

    fn emit_workspace_changed(
        &self,
        root: &Path,
        watch: &RootWatch,
        kind: &str,
        paths: Option<&[String]>,
        already_recorded: bool,
    ) {
        let mut payload = json!({"event":"workspace_changed","root":root,"kind":kind});
        {
            let mut changes = watch.changes.lock().unwrap();
            if already_recorded {
                changes.log.stamp(&mut payload);
            } else {
                changes.log.append(paths, &mut payload);
            }
        }
        if let Some(paths) = paths {
            payload["paths"] = json!(paths.iter().take(256).collect::<Vec<_>>());
            payload["truncated"] = json!(paths.len() > 256);
        }
        let payload = serde_json::to_vec(&payload).unwrap_or_else(|_| b"{}".to_vec());
        if payload.len() > protocol::MAX_FRAME_PAYLOAD {
            return;
        }
        let mut subs = self.change_subs.lock().unwrap();
        let empty = subs.get_mut(root).is_some_and(|entry| {
            if !std::ptr::eq(entry.watch.as_ref(), watch) {
                return false;
            }
            entry.writers.retain(|_, writer| {
                !matches!(
                    writer.try_send((protocol::KIND_EVT_JSON, 0, payload.clone())),
                    Err(TrySendError::Disconnected(_))
                )
            });
            entry.writers.is_empty()
        });
        let removed = empty.then(|| subs.remove(root));
        drop(subs);
        drop(removed);
    }

    /// Register the token for a frame on a specific connection.
    pub fn register_conn_cancel(&self, conn_id: u64, req_id: u32, token: Arc<CancelToken>) {
        self.cancel.lock().unwrap().insert((conn_id, req_id), token);
    }

    /// Remove a connection-scoped token when its request finishes.
    pub fn remove_conn_cancel(&self, conn_id: u64, req_id: u32) {
        self.cancel.lock().unwrap().remove(&(conn_id, req_id));
    }

    /// Cancel an in-flight frame on the same connection that sent the cancel.
    pub fn cancel_conn(&self, conn_id: u64, req_id: u32) -> bool {
        if let Some(token) = self.cancel.lock().unwrap().get(&(conn_id, req_id)) {
            token.cancel();
            true
        } else {
            false
        }
    }

    pub fn register_client_cancel(&self, conn_id: u64, id: u64, token: Arc<CancelToken>) {
        self.client_cancel
            .lock()
            .unwrap()
            .insert((conn_id, id), token);
    }

    pub fn remove_client_cancel(&self, conn_id: u64, id: u64) {
        self.client_cancel.lock().unwrap().remove(&(conn_id, id));
    }

    pub fn cancel_client(&self, conn_id: u64, id: u64) -> bool {
        if let Some(token) = self.client_cancel.lock().unwrap().get(&(conn_id, id)) {
            token.cancel();
            true
        } else {
            false
        }
    }

    /// Cancel and remove every in-flight cancellation token owned by `conn_id`.
    pub fn cancel_all_for_conn(&self, conn_id: u64) {
        {
            let mut map = self.cancel.lock().unwrap();
            map.retain(|&(cid, _), token| {
                if cid == conn_id {
                    token.cancel();
                    false
                } else {
                    true
                }
            });
        }
        {
            let mut map = self.client_cancel.lock().unwrap();
            map.retain(|&(cid, _), token| {
                if cid == conn_id {
                    token.cancel();
                    false
                } else {
                    true
                }
            });
        }
    }

    /// Evict search tables and their share of each root watch. Subscribers keep their own share.
    pub fn evict_all(&self) -> usize {
        let evicted: Vec<_> = {
            let mut reg = self.registry.lock().unwrap();
            reg.lru.clear();
            reg.map.drain().map(|(_, ws)| ws).collect()
        };
        evicted.len()
    }

    fn evict_all_force(&self) {
        let subscribers = std::mem::take(&mut *self.change_subs.lock().unwrap());
        self.evict_all();
        drop(subscribers);
    }

    /// Evict workspaces that have been idle for at least `max_idle` and have no
    /// background refresh in flight. Drops evicted workspaces outside the
    /// registry lock so watcher joins cannot deadlock, then trims allocator pages.
    pub fn evict_idle(&self, max_idle: Duration) -> usize {
        let evicted: Vec<Arc<Workspace>> = {
            let mut reg = self.registry.lock().unwrap();
            let idle_roots: Vec<PathBuf> = reg
                .map
                .iter()
                .filter(|(_, ws)| {
                    ws.idle_for() >= max_idle && !ws.bg_refresh_in_flight.load(Ordering::SeqCst)
                })
                .map(|(root, _)| root.clone())
                .collect();
            if idle_roots.is_empty() {
                return 0;
            }
            let mut out = Vec::with_capacity(idle_roots.len());
            for root in &idle_roots {
                if let Some(ws) = reg.map.remove(root) {
                    out.push(ws);
                }
            }
            let reg = &mut *reg;
            reg.lru.retain(|p| reg.map.contains_key(p));
            out
        };
        let count = evicted.len();
        drop(evicted);
        if count > 0 {
            crate::trigram::release_allocator_memory();
        }
        count
    }

    /// Pressure trim: keep only the most-recently-used workspace (dropping
    /// evicted workspaces outside the registry lock).
    pub fn evict_to_mru(&self) -> usize {
        let evicted: Vec<Arc<Workspace>> = {
            let mut reg = self.registry.lock().unwrap();
            let keep = reg.lru.back().cloned();
            let mut out = Vec::new();
            match keep {
                Some(root) => {
                    let to_remove: Vec<PathBuf> =
                        reg.map.keys().filter(|k| *k != &root).cloned().collect();
                    for k in to_remove {
                        if let Some(ws) = reg.map.remove(&k) {
                            out.push(ws);
                        }
                    }
                    reg.lru.retain(|p| p == &root);
                }
                None => {
                    out.extend(reg.map.drain().map(|(_, ws)| ws));
                    reg.lru.clear();
                }
            }
            out
        };
        let n = evicted.len();
        drop(evicted);
        n
    }

    /// Compact every workspace whose delta/tombstone overlay is over threshold.
    pub fn compact_dirty(&self) -> usize {
        let workspaces: Vec<Arc<Workspace>> = {
            let reg = self.registry.lock().unwrap();
            reg.map.values().cloned().collect()
        };
        let mut compacted = 0;
        for ws in workspaces {
            let table = ws.table_snapshot();
            if ws.index.needs_compaction() && ws.index.compact(&table).is_ok() {
                compacted += 1;
            }
        }
        compacted
    }

    pub fn uptime_ms(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }

    fn snapshot_status(&self) -> Value {
        // Clone workspace handles first so individual workspace locks are never
        // acquired while holding the global registry mutex.
        let workspaces: Vec<(PathBuf, Arc<Workspace>)> = {
            let reg = self.registry.lock().unwrap();
            reg.map
                .iter()
                .map(|(k, v)| (k.clone(), Arc::clone(v)))
                .collect()
        };
        let watch_count = self
            .watch_roots
            .lock()
            .unwrap()
            .active
            .values()
            .filter(|watch| watch.strong_count() != 0)
            .count();
        let details: Vec<Value> = workspaces
            .iter()
            .map(|(root, ws)| {
                let table = ws.table_snapshot();
                let watcher = ws.watcher.lock().unwrap();
                let degraded = watcher.as_ref().is_none_or(|w| w.is_degraded());
                let reason = watcher.as_ref().and_then(|w| w.reason());
                drop(watcher);
                let mut item = json!({
                    "root": root.display().to_string(),
                    "files": table.file_count(),
                    "directories": table.dir_count(),
                    "index": ws.index.status(),
                    "watchDegraded": degraded,
                });
                if let Some(reason) = reason {
                    if let Some(obj) = item.as_object_mut() {
                        obj.insert("watchReason".to_string(), json!(reason));
                    }
                }
                item
            })
            .collect();
        let rss = rss_bytes();
        json!({
            "pid": std::process::id(),
            "version": crate::VERSION,
            "uptimeMs": self.uptime_ms(),
            // The TS client reads `workspaces` as a numeric count.
            "workspaces": workspaces.len(),
            "workspaceDetails": details,
            "watchCount": watch_count,
            "rssBytes": rss,
            // Best-effort estimate; RSS already covers tables/mmap-resident pages.
            "estimatedMemoryBytes": rss,
            "threads": self.threads,
            "workspaceIdleMs": self.workspace_idle_ms,
            "maxWorkspaces": self.max_workspaces,
            "maxWatches": self.max_watches,
        })
    }
}

/// Best-effort resident set size in bytes (Linux `/proc/self/status`, macOS
/// `proc_pidinfo(PROC_PIDTASKINFO)`).
fn rss_bytes() -> u64 {
    #[cfg(target_os = "linux")]
    {
        if let Ok(content) = fs::read_to_string("/proc/self/status") {
            for line in content.lines() {
                if let Some(rest) = line.strip_prefix("VmRSS:") {
                    let kb: u64 = rest
                        .split_whitespace()
                        .next()
                        .and_then(|v| v.parse().ok())
                        .unwrap_or(0);
                    return kb * 1024;
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let mut info: libc::proc_taskinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
        let ret = unsafe {
            libc::proc_pidinfo(
                std::process::id() as libc::c_int,
                libc::PROC_PIDTASKINFO,
                0,
                &mut info as *mut libc::proc_taskinfo as *mut libc::c_void,
                size,
            )
        };
        if ret == size {
            return info.pti_resident_size;
        }
    }
    0
}

/// Build the `NativeIndexStatus`-shaped object consumed by `index-client.ts`.
fn native_index_status(ws: &Workspace) -> Value {
    let table = ws.table_snapshot();
    let status = ws.index.status();
    let (watch_degraded, watch_reason) = {
        let watcher = ws.watcher.lock().unwrap();
        (
            watcher.as_ref().is_none_or(|w| w.is_degraded()),
            watcher.as_ref().and_then(|w| w.reason()),
        )
    };
    let trigram_bytes = ws.index.base_bytes();
    let symbol_status = ws.symbols.status();
    let symbol_bytes = ws.symbols.symbol_bytes();
    let state = if status.ready { "ready" } else { "idle" };
    let mut value = json!({
        "ok": true,
        "state": state,
        "ready": status.ready,
        "files": table.file_count(),
        "indexedFiles": status.file_count,
        "trigramBytes": trigram_bytes,
        "deltaFiles": status.delta_count,
        "tombstoneFiles": status.tombstone_count,
        "needsCompaction": status.needs_compaction,
        "watchDegraded": watch_degraded,
        "gitCommonDir": status.git.common_dir,
        "sharedBase": status.shared_base,
        // Symbol index (P3B).
        "symbolState": symbol_status.state,
        "symbolCount": symbol_status.symbols,
        "resourceCount": symbol_status.resources,
        "symbolBytes": symbol_bytes,
        "symbolSharedBase": symbol_status.shared_base,
        "symbolLanguages": symbol_status.languages,
        // Back-compat richer fields.
        "fileCount": table.file_count(),
        "trigramCount": status.trigram_count,
        "sourceBytes": status.source_bytes,
        "builtAtMs": status.built_at_ms,
        "status": status,
        "symbols": symbol_status,
    });
    if let Some(reason) = watch_reason {
        if let Some(obj) = value.as_object_mut() {
            obj.insert("watchReason".to_string(), json!(reason));
        }
    }
    value
}

fn reconcile_loop(manager: Weak<ManagerInner>, rx: std::sync::mpsc::Receiver<WatchWake>) {
    crate::lower_background_thread_priority();
    while let Ok((root, changes)) = rx.recv() {
        let Some(mgr) = manager.upgrade() else { break };
        if mgr.shutdown.load(Ordering::SeqCst) {
            break;
        }
        let Some(watch) = mgr
            .existing_watch(&root)
            .filter(|watch| Arc::ptr_eq(&watch.changes, &changes))
        else {
            // A watcher can enqueue initial events before registration publishes its handle.
            continue;
        };
        let Some(event) = changes.lock().unwrap().take() else {
            continue;
        };
        let ws = mgr.registry.lock().unwrap().map.get(&root).cloned();
        match event {
            WatchMsg::Dirty(paths) => {
                if let Some(ws) = ws {
                    let mut upserts = Vec::new();
                    let mut removes = Vec::new();
                    for path in &paths {
                        if is_regular_file_within(&root, path) {
                            upserts.push(path.clone());
                        } else {
                            removes.push(path.clone());
                        }
                    }
                    ws.update_table_changes(&upserts, &removes);
                    if ws.index.is_ready() {
                        ws.index.apply_dirty_files(&root, &paths);
                    }
                    if ws.symbols.is_ready() {
                        ws.symbols.apply_dirty_files(&root, &paths);
                    }
                }
                mgr.emit_workspace_changed(&root, &watch, "dirty", Some(&paths), true);
            }
            WatchMsg::Rescan => {
                if workspace_identity(&root) != Some(watch.root_identity) {
                    mgr.evict(&root);
                } else if let Some(ws) = ws {
                    if let Ok(scanned) = scan_workspace_paths(&root, Some(&mgr.state_dir)) {
                        let table = Arc::new(scanned);
                        *ws.table.write().unwrap() = Arc::clone(&table);
                        if ws.index.is_ready() && !ws.index.refresh_git_overlay(&table) {
                            let _ = ws.index.rebuild(&table);
                        }
                        if ws.symbols.is_ready() && !ws.symbols.refresh_git_overlay(&table) {
                            let _ = ws.symbols.rebuild_for_rescan(&table);
                        }
                        *ws.last_degraded_sync.lock().unwrap() = Some(Instant::now());
                    }
                }
                mgr.emit_workspace_changed(&root, &watch, "rescan", None, true);
            }
        }
    }
}

// ── JSON helpers ─────────────────────────────────────────────────────────────

fn err(code: &str, message: impl Into<String>) -> Value {
    json!({ "ok": false, "code": code, "error": message.into() })
}

fn s<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a str> {
    for key in keys {
        if let Some(s) = v.get(*key).and_then(Value::as_str) {
            return Some(s);
        }
    }
    None
}

fn num(v: &Value, keys: &[&str], default: usize) -> usize {
    for key in keys {
        if let Some(n) = v.get(*key).and_then(Value::as_u64) {
            return n as usize;
        }
    }
    default
}

fn boolean(v: &Value, keys: &[&str], default: bool) -> bool {
    for key in keys {
        if let Some(b) = v.get(*key).and_then(Value::as_bool) {
            return b;
        }
    }
    default
}

fn string_list(v: &Value, keys: &[&str]) -> Vec<String> {
    for key in keys {
        if let Some(val) = v.get(*key) {
            if let Some(s) = val.as_str() {
                return s
                    .split(',')
                    .map(|x| x.trim().to_string())
                    .filter(|x| !x.is_empty())
                    .collect();
            }
            if let Some(arr) = val.as_array() {
                return arr
                    .iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect();
            }
        }
    }
    Vec::new()
}

fn build_search_request(req: &Value) -> Result<SearchRequest, crate::AppError> {
    let query = s(req, &["query", "q"])
        .ok_or_else(|| crate::AppError::invalid_request("missing query"))?
        .to_string();
    Ok(SearchRequest {
        within: s(req, &["within", "base"]).unwrap_or("").to_string(),
        query,
        limit: num(req, &["limit"], 50).max(1),
        offset: num(req, &["offset"], 0),
        case_sensitive: boolean(req, &["caseSensitive", "case_sensitive", "case"], false),
        word: boolean(req, &["word"], false),
        regex: boolean(req, &["regex"], false),
        include: string_list(req, &["include"]),
        exclude: string_list(req, &["exclude"]),
        timeout_ms: num(req, &["timeoutMs", "timeout_ms"], 20_000) as u64,
    })
}

// ── Dispatch ─────────────────────────────────────────────────────────────────

struct ClientCancelGuard<'a> {
    mgr: &'a ManagerInner,
    conn_id: u64,
    id: u64,
}

impl Drop for ClientCancelGuard<'_> {
    fn drop(&mut self) {
        self.mgr.remove_client_cancel(self.conn_id, self.id);
    }
}

pub fn handle_request(
    mgr: &Manager,
    req: &Value,
    conn_id: u64,
    cancel_token: &CancelToken,
    writer: &SyncSender<(u8, u32, Vec<u8>)>,
) -> Value {
    let open = AtomicBool::new(false);
    dispatch_request(mgr, req, conn_id, cancel_token, writer, &open)
}

fn dispatch_request(
    mgr: &Manager,
    req: &Value,
    conn_id: u64,
    cancel_token: &CancelToken,
    writer: &SyncSender<(u8, u32, Vec<u8>)>,
    conn_closed: &AtomicBool,
) -> Value {
    let op = s(req, &["op", "method"]).unwrap_or("");
    match op {
        "hello" => json!({
            "ok": true,
            "service": "riffet-index",
            "version": crate::VERSION,
            "buildHash": crate::BUILD_HASH,
            "protocolVersion": crate::protocol::PROTOCOL_VERSION,
            "pid": std::process::id(),
            "uid": unsafe { libc::geteuid() },
            "protocol": protocol::FRAME_HEADER_LEN,
        }),

        "status" => {
            let mut out = mgr.snapshot_status();
            if let Some(root) = s(req, &["root"]) {
                match mgr.workspace(root) {
                    Ok(ws) => {
                        let table = ws.table_snapshot();
                        out = json!({
                            "ok": true,
                            "root": root,
                            "files": table.file_count(),
                            "directories": table.dir_count(),
                            "workspaces": 1,
                            "uptimeMs": mgr.uptime_ms(),
                            "index": ws.index.status(),
                            "threads": mgr.threads,
                            "workspaceIdleMs": mgr.workspace_idle_ms,
                            "maxWorkspaces": mgr.max_workspaces,
                            "maxWatches": mgr.max_watches,
                        });
                    }
                    Err(e) => return err(&e.code, e.message),
                }
            } else {
                out["ok"] = json!(true);
            }
            out
        }

        "find_paths" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let query = s(req, &["query", "q"]).unwrap_or("");
            let limit = num(req, &["limit"], 50);
            let offset = num(req, &["offset"], 0);
            let within = s(req, &["within"]).unwrap_or("");
            let ws = match mgr.workspace(root) {
                Ok(ws) => ws,
                Err(e) => return err(&e.code, e.message),
            };
            let table = ws.table_snapshot();
            let ranked = table.rank_paths(query, limit, offset, within);
            let items: Vec<Value> = ranked
                .iter()
                .map(|r| json!({ "path": r.path, "directory": r.directory }))
                .collect();
            // `items` is the TypeScript client's key; `paths` is retained for
            // the native CLI/tests and older callers.
            json!({ "ok": true, "items": items, "paths": items, "count": items.len() })
        }

        "modules" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let project_name = s(req, &["projectName", "project_name"])
                .map(str::to_string)
                .unwrap_or_else(|| {
                    Path::new(root)
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("project")
                        .to_string()
                });
            let ws = match mgr.workspace(root) {
                Ok(ws) => ws,
                Err(e) => return err(&e.code, e.message),
            };
            let table = ws.table_snapshot();
            let modules: Vec<CodeModule> = table.modules_of(&project_name);
            json!({ "ok": true, "modules": modules })
        }

        "resolve_suffix" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let mention = match s(req, &["suffix", "mention", "path", "file"]) {
                Some(m) => m,
                None => return err("INVALID_REQUEST", "missing suffix"),
            };
            let ws = match mgr.workspace(root) {
                Ok(ws) => ws,
                Err(e) => return err(&e.code, e.message),
            };
            let table = ws.table_snapshot();
            let resolved = table.resolve_unique_suffix(mention);
            json!({ "ok": true, "path": resolved })
        }

        "search" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let sr = match build_search_request(req) {
                Ok(sr) => sr,
                Err(e) => return err(&e.code, e.message),
            };
            // Validate masks up front so invalid masks map to INVALID_QUERY.
            if let Err(e) = search::MaskSet::from_request(&sr) {
                return err("INVALID_QUERY", e.to_string());
            }
            let ws = match mgr.workspace(root) {
                Ok(ws) => ws,
                Err(e) => return err(&e.code, e.message),
            };

            // The frame token was pre-registered by the connection reader under
            // `(conn_id, req_id)`, so `cancel { targetReqId }` cannot race setup.
            let token = cancel_token;
            let _client_cancel_guard = req.get("cancelId").and_then(Value::as_u64).map(|id| {
                mgr.register_client_cancel(conn_id, id, Arc::new(token.clone()));
                ClientCancelGuard {
                    mgr: mgr.as_ref(),
                    conn_id,
                    id,
                }
            });

            let use_index = boolean(req, &["useIndex", "use_index"], true);
            let mut index_fresh = false;
            if use_index && ws.index.load_if_exists() {
                index_fresh = ws.ensure_fresh_for_index();
            }
            let candidates = if use_index && index_fresh {
                match ws
                    .index
                    .candidate_set(&sr.query, sr.regex, sr.case_sensitive)
                {
                    Ok(c) => c,
                    Err(SearchError::InvalidQuery(m)) => return err("INVALID_QUERY", m),
                    Err(SearchError::Io(m)) => return err("IO_ERROR", m),
                }
            } else {
                None
            };

            let table = ws.table_snapshot();
            let result =
                search::search_with_candidate_set(&ws.root, &table, candidates, &sr, token);
            let outcome = match result {
                Ok(o) => o,
                Err(SearchError::InvalidQuery(m)) => return err("INVALID_QUERY", m),
                Err(SearchError::Io(m)) => return err("IO_ERROR", m),
            };
            let mut value = serde_json::to_value(&outcome).unwrap_or_else(|_| json!({}));
            if let Some(obj) = value.as_object_mut() {
                obj.insert("ok".to_string(), json!(true));
                // camelCase aliases consumed by index-client.ts.
                obj.insert("usedIndex".to_string(), json!(outcome.used_index));
                obj.insert("candidateFiles".to_string(), json!(outcome.candidate_files));
                obj.insert("elapsedMs".to_string(), json!(outcome.elapsed_ms));
            }
            value
        }

        "ensure_index" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let ws = match mgr.workspace(root) {
                Ok(ws) => ws,
                Err(e) => return err(&e.code, e.message),
            };
            let want_trigram = boolean(req, &["trigram"], true);
            let want_symbols = boolean(req, &["symbols"], false);
            let table = ws.table_snapshot();
            let trigram_result = if want_trigram {
                Some(ws.index.ensure_built(&table))
            } else {
                None
            };
            let symbol_result = if want_symbols {
                Some(ws.symbols.ensure_built(&table))
            } else {
                None
            };
            drop(table);

            let trigram_err = trigram_result
                .as_ref()
                .and_then(|r| r.as_ref().err().cloned());
            let symbol_err = symbol_result
                .as_ref()
                .and_then(|r| r.as_ref().err().cloned());
            if let Some(e) = trigram_err.clone().or_else(|| symbol_err.clone()) {
                let mut value = native_index_status(&ws);
                if let Some(obj) = value.as_object_mut() {
                    if trigram_err.is_some() {
                        obj.insert("state".to_string(), json!("failed"));
                    }
                    if symbol_err.is_some() {
                        obj.insert("symbolState".to_string(), json!("failed"));
                    }
                    obj.insert("ok".to_string(), json!(false));
                    obj.insert("code".to_string(), json!("INDEX_ERROR"));
                    obj.insert("error".to_string(), json!(e));
                }
                value
            } else {
                // `native_index_status` accurately reflects both trigram and
                // symbol readiness without falsely marking trigram ready when
                // `trigram == false && symbols == true`.
                native_index_status(&ws)
            }
        }

        "index_status" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let ws = match mgr.workspace(root) {
                Ok(ws) => ws,
                Err(e) => return err(&e.code, e.message),
            };
            // Mount any persisted on-disk bases so post-restart status sees
            // them immediately instead of reporting idle/0 bytes.
            ws.index.load_if_exists();
            ws.symbols.load_if_exists();
            native_index_status(&ws)
        }

        "rebuild_index" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let ws = match mgr.workspace(root) {
                Ok(ws) => ws,
                Err(e) => return err(&e.code, e.message),
            };
            let want_trigram = boolean(req, &["trigram"], true);
            let want_symbols = boolean(req, &["symbols"], false);
            let table = ws.table_snapshot();
            let mut first_err: Option<String> = None;
            if want_trigram {
                if let Err(e) = ws.index.rebuild(&table) {
                    first_err = Some(e);
                }
            }
            if want_symbols && first_err.is_none() {
                if let Err(e) = ws.symbols.rebuild(&table) {
                    first_err = Some(e);
                }
            }
            drop(table);
            match first_err {
                Some(e) => err("INDEX_ERROR", e),
                None => {
                    *ws.last_degraded_sync.lock().unwrap() = Some(Instant::now());
                    native_index_status(&ws)
                }
            }
        }

        "notify_dirty" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let paths = string_list(req, &["paths", "path", "changed"]);
            let deleted = string_list(req, &["deleted", "removed"]);
            let ws = match mgr.workspace(root) {
                Ok(ws) => ws,
                Err(e) => return err(&e.code, e.message),
            };

            let mut upserts = Vec::new();
            let mut removes = Vec::new();
            let mut all_safe = Vec::new();
            for raw in &paths {
                let cleaned = raw.replace('\\', "/");
                let Some(norm) = normalize_rel(&cleaned) else {
                    continue;
                };
                let rel = norm.to_string();
                if is_regular_file_within(&ws.root, &rel) {
                    upserts.push(rel.clone());
                } else {
                    removes.push(rel.clone());
                }
                all_safe.push(rel);
            }
            for raw in &deleted {
                let cleaned = raw.replace('\\', "/");
                let Some(norm) = normalize_rel(&cleaned) else {
                    continue;
                };
                let rel = norm.to_string();
                removes.push(rel.clone());
                all_safe.push(rel);
            }
            all_safe.sort_unstable();
            all_safe.dedup();

            ws.update_table_changes(&upserts, &removes);

            let updated = if ws.index.is_ready() {
                ws.index.apply_dirty_files(&ws.root, &all_safe)
            } else {
                0
            };
            if ws.symbols.is_ready() {
                ws.symbols.apply_dirty_files(&ws.root, &all_safe);
            }
            if !all_safe.is_empty() {
                if let Some(watch) = mgr.existing_watch(&ws.root) {
                    mgr.emit_workspace_changed(&ws.root, &watch, "dirty", Some(&all_safe), false);
                }
            }
            let status = ws.index.status();
            json!({
                "ok": true,
                "updated": updated,
                "upserts": upserts.len(),
                "removes": removes.len(),
                "needsCompaction": status.needs_compaction,
                "symbolCount": ws.symbols.status().symbols,
            })
        }

        "changes_since" => {
            let Some(root) = s(req, &["root"]) else {
                return err("INVALID_REQUEST", "missing root");
            };
            let canonical = crate::paths::absolute_normalize(Path::new(root));
            let Some(watch) = mgr.existing_watch(&canonical) else {
                return json!({"ok":true,"rescan":true,"watchDegraded":true,"watchReason":"workspace watcher is not active"});
            };
            let mut response = watch.changes.lock().unwrap().log.since(req);
            watch.describe(&canonical, &mut response);
            if response["watchDegraded"] == true {
                response["rescan"] = json!(true);
                response
                    .as_object_mut()
                    .expect("object response")
                    .remove("paths");
            }
            response
        }

        "subscribe_changes" => {
            let Some(root) = s(req, &["root"]) else {
                return err("INVALID_REQUEST", "missing root");
            };
            let root = crate::paths::absolute_normalize(Path::new(root));
            if !root.is_dir() {
                return err("NOT_FOUND", "workspace root is not a directory");
            }
            let watch = match mgr.root_watch(&root) {
                Ok(watch) => watch,
                Err(e) => return err(&e.code, e.message),
            };
            let subscribed = mgr.add_change_subscription(
                &root,
                Arc::clone(&watch),
                conn_id,
                writer.clone(),
                conn_closed,
            );
            let mut response = json!({"ok":true,"subscribed":subscribed,"root":root});
            watch.changes.lock().unwrap().log.stamp(&mut response);
            watch.describe(&root, &mut response);
            response
        }

        "unsubscribe_changes" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let canonical = crate::paths::absolute_normalize(Path::new(root));
            mgr.remove_change_subscription(&canonical, conn_id);
            json!({ "ok": true, "unsubscribed": true })
        }

        "outline" | "outline_text" => {
            let Some(path) = s(req, &["path", "file"]) else {
                return err("INVALID_REQUEST", "missing path");
            };
            let outline = if op == "outline_text" {
                let Some(text) = s(req, &["text"]) else {
                    return err("INVALID_REQUEST", "missing text");
                };
                symbols::outline_text(path, text)
            } else {
                let Some(root) = s(req, &["root"]) else {
                    return err("INVALID_REQUEST", "missing root");
                };
                mgr.workspace(root)
                    .map(|workspace| symbols::outline_file(&workspace.root, path))
            };
            match outline {
                Ok(outline) => {
                    let mut response = serde_json::to_value(outline).unwrap_or_else(|_| json!({}));
                    response["ok"] = json!(true);
                    response
                }
                Err(error) => err(&error.code, error.message),
            }
        }

        "symbol_search" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let query = s(req, &["query", "q"]).unwrap_or("").to_string();
            let types_only = boolean(req, &["types", "typeOnly"], false);
            let limit = num(req, &["limit"], 100);
            let ws = match mgr.workspace(root) {
                Ok(ws) => ws,
                Err(e) => return err(&e.code, e.message),
            };
            if ws.symbols.load_if_exists() {
                ws.ensure_fresh_for_symbols();
            }
            let items = ws.symbols.search(&query, types_only, limit);
            let index = ws.symbols.status();
            json!({
                "ok": true,
                "items": items,
                "index": index,
            })
        }

        "declarations" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let name = match s(req, &["name", "query"]) {
                Some(n) => n.to_string(),
                None => return err("INVALID_REQUEST", "missing name"),
            };
            let limit = num(req, &["limit"], 50);
            let ws = match mgr.workspace(root) {
                Ok(ws) => ws,
                Err(e) => return err(&e.code, e.message),
            };
            if ws.symbols.load_if_exists() {
                ws.ensure_fresh_for_symbols();
            }
            let ready = ws.symbols.is_ready();
            let items = ws.symbols.declarations(&name, limit);
            json!({ "ok": true, "ready": ready, "items": items })
        }

        "resources" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let rtype = match s(req, &["type", "resType"]) {
                Some(t) => t.to_string(),
                None => return err("INVALID_REQUEST", "missing type"),
            };
            let name = match s(req, &["name"]) {
                Some(n) => n.to_string(),
                None => return err("INVALID_REQUEST", "missing name"),
            };
            let limit = num(req, &["limit"], 50);
            let ws = match mgr.workspace(root) {
                Ok(ws) => ws,
                Err(e) => return err(&e.code, e.message),
            };
            if ws.symbols.load_if_exists() {
                ws.ensure_fresh_for_symbols();
            }
            let ready = ws.symbols.is_ready();
            let rows = ws.symbols.resources(&rtype, &name, limit);
            let items: Vec<Value> = rows
                .iter()
                .map(|r| json!({ "path": r.path, "line": r.line }))
                .collect();
            json!({ "ok": true, "ready": ready, "items": items })
        }

        "definition_lines" => {
            let Some(root) = s(req, &["root"]) else {
                return err("INVALID_REQUEST", "missing root");
            };
            let Ok(files) = serde_json::from_value(req["files"].clone()) else {
                return err("INVALID_REQUEST", "invalid definition files");
            };
            let lines = crate::references::definition_lines(
                Path::new(root),
                files,
                s(req, &["needle"]).unwrap_or(""),
                num(req, &["maxLineLength"], 2000),
                num(req, &["limit"], 0),
                cancel_token,
            );
            json!({"ok": true, "lines": lines})
        }

        "word_files" => {
            let started = Instant::now();
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let word = s(req, &["word", "query"]).unwrap_or("").to_string();
            let within = s(req, &["within"]).unwrap_or("").to_string();
            let limit = num(req, &["limit"], 20_000);
            let ws = match mgr.workspace(root) {
                Ok(ws) => ws,
                Err(e) => return err(&e.code, e.message),
            };
            if word.len() < 3 || !ws.index.load_if_exists() || !ws.ensure_fresh_for_index() {
                return json!({ "ok": true, "ready": false });
            }
            let candidates = match ws.index.candidate_paths(&word, false, false) {
                Ok(Some(paths)) => paths,
                _ => return json!({ "ok": true, "ready": false }),
            };
            let w_clean = within.replace('\\', "/");
            let w = w_clean.trim_start_matches("./").trim_end_matches('/');
            // Filter by `is_safe_relative` and `within` BEFORE enforcing `limit`.
            let mut files: Vec<String> = Vec::new();
            for raw in candidates {
                let cleaned = raw.replace('\\', "/");
                let Some(norm) = normalize_rel(&cleaned) else {
                    continue;
                };
                let in_within = w.is_empty()
                    || norm == w
                    || (norm.len() > w.len()
                        && norm.starts_with(w)
                        && norm.as_bytes()[w.len()] == b'/');
                if !in_within {
                    continue;
                }
                if files.len() >= limit {
                    return json!({ "ok": true, "ready": false });
                }
                files.push(norm.to_string());
            }
            if let Some(options) = req.get("references") {
                let scan: crate::references::ReferenceScan =
                    match serde_json::from_value(options.clone()) {
                        Ok(scan) => scan,
                        Err(_) => return err("INVALID_REQUEST", "invalid reference scan"),
                    };
                return scan.run(&ws.root, files, &word, started, cancel_token);
            }
            json!({ "ok": true, "ready": true, "files": files })
        }

        "cancel" => {
            // The TS client multiplexes on one connection and cancels via the
            // in-flight frame's `targetReqId`; both frame and client cancel ids
            // are scoped to this connection so ids cannot collide across clients.
            let cancelled = if let Some(target) = req.get("targetReqId").and_then(Value::as_u64) {
                mgr.cancel_conn(conn_id, target as u32)
            } else if let Some(id) = req.get("cancelId").and_then(Value::as_u64) {
                mgr.cancel_client(conn_id, id)
            } else {
                false
            };
            json!({ "ok": true, "cancelled": cancelled })
        }

        "trim" => {
            let reason = s(req, &["reason"]).unwrap_or("");
            match reason {
                // Idle: release search tables and unshared root watchers.
                "idle" => {
                    let evicted = mgr.evict_all();
                    crate::trigram::release_allocator_memory();
                    json!({ "ok": true, "evicted": evicted, "compacted": 0 })
                }
                // Memory pressure: keep only the most-recently-used workspace.
                "pressure" => {
                    let evicted = mgr.evict_to_mru();
                    crate::trigram::release_allocator_memory();
                    json!({ "ok": true, "evicted": evicted, "compacted": 0 })
                }
                // Default: fold oversized deltas without dropping warm state.
                _ => {
                    let compacted = if let Some(root) = s(req, &["root"]) {
                        if let Ok(ws) = mgr.workspace(root) {
                            let table = ws.table_snapshot();
                            if ws.index.needs_compaction() && ws.index.compact(&table).is_ok() {
                                1
                            } else {
                                0
                            }
                        } else {
                            0
                        }
                    } else {
                        mgr.compact_dirty()
                    };
                    json!({ "ok": true, "compacted": compacted })
                }
            }
        }

        "evict" => {
            let root = match s(req, &["root"]) {
                Some(r) => r,
                None => return err("INVALID_REQUEST", "missing root"),
            };
            let evicted = mgr.evict(Path::new(root));
            json!({ "ok": true, "evicted": evicted })
        }

        "shutdown" => {
            mgr.shutdown.store(true, Ordering::SeqCst);
            mgr.unlink_socket_if_set();
            json!({ "ok": true, "shutdown": true })
        }

        other => err("UNKNOWN_OP", format!("unknown op: {other}")),
    }
}

// ── Daemon ──────────────────────────────────────────────────────────────────

fn lock_socket(socket: &Path) -> io::Result<File> {
    let lock_path = format!("{}.lock", socket.display());
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(&lock_path)?;
    let rc = unsafe { libc::flock(file.as_raw_fd(), LOCK_NB) };
    if rc != 0 {
        let e = io::Error::last_os_error();
        if e.raw_os_error() == Some(libc::EWOULDBLOCK) {
            return Err(io::Error::new(
                io::ErrorKind::AddrInUse,
                format!("another riffet-index holds {}", lock_path),
            ));
        }
        return Err(e);
    }
    Ok(file)
}

/// Redirect stdout (fd 1) and stderr (fd 2) to `/dev/null` after signaling
/// `READY <pid>\n` so a parent closing its spawn pipes can never trigger
/// `SIGPIPE` or `EPIPE` panics in the detached daemon.
fn redirect_stdio_to_devnull() {
    #[cfg(unix)]
    unsafe {
        let c_null = std::ffi::CString::new("/dev/null").unwrap();
        let fd = libc::open(c_null.as_ptr(), libc::O_RDWR | libc::O_CLOEXEC);
        if fd >= 0 {
            let _ = libc::dup2(fd, libc::STDOUT_FILENO);
            let _ = libc::dup2(fd, libc::STDERR_FILENO);
            if fd > libc::STDERR_FILENO {
                libc::close(fd);
            }
        }
    }
}

pub fn serve(
    socket: &Path,
    state_dir: &Path,
    idle_exit_ms: u64,
    workspace_idle_ms: u64,
    max_workspaces: usize,
    max_watches: usize,
    threads: usize,
) -> io::Result<()> {
    #[cfg(unix)]
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }

    fs::create_dir_all(state_dir)?;
    if let Some(parent) = socket.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let _lock = lock_socket(socket)?;

    // Stale socket may be removed only after the lock is acquired.
    let _ = fs::remove_file(socket);

    let listener = UnixListener::bind(socket)?;
    fs::set_permissions(socket, fs::Permissions::from_mode(0o600))?;
    listener.set_nonblocking(true)?;

    let mgr = ManagerInner::with_options(
        state_dir.to_path_buf(),
        max_workspaces,
        max_watches,
        idle_exit_ms,
        workspace_idle_ms,
        threads,
    );
    mgr.set_socket_path(socket.to_path_buf());

    let _ = writeln!(io::stdout(), "READY {}", std::process::id());
    let _ = io::stdout().flush();
    redirect_stdio_to_devnull();

    // Idle workspace eviction & daemon auto-exit monitor. The TypeScript client
    // keeps a multiplexed connection open, so idleness is measured by request
    // activity rather than connection count; the client transparently respawns
    // on the next call. Heavy workspace caches are evicted on idle even while
    // lightweight change subscribers are active, whereas daemon exit stays
    // guarded by `!has_change_subscribers()`.
    let monitor_mgr = Arc::clone(&mgr);
    let monitor_socket = socket.to_path_buf();
    std::thread::spawn(move || {
        let mut last_ws_evict_check = Instant::now();
        let ws_evict_interval = if monitor_mgr.workspace_idle_ms > 0 {
            Duration::from_millis((monitor_mgr.workspace_idle_ms / 2).clamp(250, 5_000))
        } else {
            Duration::from_secs(5)
        };
        while !monitor_mgr.shutdown.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(500));
            if monitor_mgr.shutdown.load(Ordering::SeqCst) {
                break;
            }
            // If our Unix socket was unlinked (e.g. ephemeral stateDir removed),
            // no client can reach us anymore — exit cleanly instead of idling.
            if !monitor_socket.exists() {
                monitor_mgr.shutdown.store(true, Ordering::SeqCst);
                break;
            }
            if monitor_mgr.active_requests.load(Ordering::SeqCst) != 0 {
                continue;
            }
            if monitor_mgr.workspace_idle_ms > 0
                && last_ws_evict_check.elapsed() >= ws_evict_interval
            {
                last_ws_evict_check = Instant::now();
                monitor_mgr.evict_idle(Duration::from_millis(monitor_mgr.workspace_idle_ms));
            }
            if monitor_mgr.idle_exit_ms == 0 {
                continue;
            }
            if monitor_mgr.has_change_subscribers() {
                continue;
            }
            let idle_for = monitor_mgr
                .last_activity
                .lock()
                .map(|t| t.elapsed())
                .unwrap_or(Duration::ZERO);
            if idle_for >= Duration::from_millis(monitor_mgr.idle_exit_ms) {
                monitor_mgr.shutdown.store(true, Ordering::SeqCst);
                monitor_mgr.unlink_socket_if_set();
                break;
            }
        }
    });

    while !mgr.shutdown.load(Ordering::SeqCst) {
        let mut pfd = libc::pollfd {
            fd: listener.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        let pr = unsafe { libc::poll(&mut pfd, 1, 100) };
        if pr < 0 {
            let e = io::Error::last_os_error();
            if e.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            if mgr.shutdown.load(Ordering::SeqCst) {
                break;
            }
            let _ = writeln!(io::stderr(), "riffet-index: accept poll error: {e}");
            continue;
        }
        if pr == 0 || (pfd.revents & libc::POLLIN) == 0 {
            continue;
        }
        if mgr.shutdown.load(Ordering::SeqCst) {
            break;
        }
        let stream = match listener.accept() {
            Ok((s, _)) => s,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
            Err(e) => {
                if mgr.shutdown.load(Ordering::SeqCst) {
                    break;
                }
                let _ = writeln!(io::stderr(), "riffet-index: accept error: {e}");
                continue;
            }
        };
        let _ = stream.set_nonblocking(false);
        // Peer UID auth: only the same user may talk to the daemon.
        if protocol::verify_peer_uid(stream.as_raw_fd()).is_err() {
            continue;
        }
        mgr.connections.fetch_add(1, Ordering::SeqCst);
        let conn_id = mgr.next_conn_id();
        let mgr_conn = Arc::clone(&mgr);
        std::thread::spawn(move || {
            handle_connection(mgr_conn, conn_id, stream);
        });
    }

    // Clean shutdown: ensure the socket is unlinked, wait briefly for the
    // shutdown reply (and any in-flight replies) to flush, then stop watchers.
    mgr.unlink_socket_if_set();
    let drain_deadline = Instant::now() + Duration::from_secs(1);
    while Instant::now() < drain_deadline
        && (mgr.active_requests.load(Ordering::SeqCst) > 0
            || mgr.pending_replies.load(Ordering::SeqCst) > 0)
    {
        std::thread::sleep(Duration::from_millis(5));
    }
    mgr.evict_all_force();
    Ok(())
}

/// Bounded per-connection worker semaphore so a burst of requests cannot spawn
/// unbounded OS threads.
struct ConnSemaphore {
    active: Mutex<usize>,
    cvar: Condvar,
    max: usize,
}

impl ConnSemaphore {
    fn new(max: usize) -> Self {
        Self {
            active: Mutex::new(0),
            cvar: Condvar::new(),
            max: max.max(1),
        }
    }

    fn acquire(self: &Arc<Self>) -> ConnPermit {
        let mut active = self.active.lock().unwrap();
        while *active >= self.max {
            active = self.cvar.wait(active).unwrap();
        }
        *active += 1;
        ConnPermit {
            sem: Arc::clone(self),
        }
    }
}

struct ConnPermit {
    sem: Arc<ConnSemaphore>,
}

impl Drop for ConnPermit {
    fn drop(&mut self) {
        let mut active = self.sem.active.lock().unwrap();
        *active = active.saturating_sub(1);
        self.sem.cvar.notify_one();
    }
}

struct RequestFinishGuard {
    mgr: Manager,
    conn_id: u64,
    req_id: u32,
}

impl Drop for RequestFinishGuard {
    fn drop(&mut self) {
        self.mgr.active_requests.fetch_sub(1, Ordering::SeqCst);
        self.mgr.remove_conn_cancel(self.conn_id, self.req_id);
    }
}

fn oversized_response_payload(actual_len: usize) -> Vec<u8> {
    let fallback = err(
        "FRAME_TOO_LARGE",
        format!(
            "response payload {actual_len} exceeds max frame size {}",
            protocol::MAX_FRAME_PAYLOAD
        ),
    );
    serde_json::to_vec(&fallback)
        .unwrap_or_else(|_| b"{\"ok\":false,\"code\":\"FRAME_TOO_LARGE\"}".to_vec())
}

fn encode_response_payload(response: &Value) -> Vec<u8> {
    let payload = serde_json::to_vec(response).unwrap_or_else(|_| b"{}".to_vec());
    if payload.len() > protocol::MAX_FRAME_PAYLOAD {
        oversized_response_payload(payload.len())
    } else {
        payload
    }
}

fn queue_response(
    mgr: &ManagerInner,
    tx: &SyncSender<(u8, u32, Vec<u8>)>,
    req_id: u32,
    response: &Value,
) {
    let payload = encode_response_payload(response);
    mgr.pending_replies.fetch_add(1, Ordering::SeqCst);
    if tx.send((protocol::KIND_RES_JSON, req_id, payload)).is_err() {
        mgr.pending_replies.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Handle one multiplexed connection. Frames are dispatched to bounded worker
/// threads so a `cancel` frame on the same socket is read while long searches
/// run (`cancel` executes inline without waiting for a worker slot); responses
/// are serialized through a single writer thread and correlated by `req_id`.
fn handle_connection(mgr: Manager, conn_id: u64, stream: std::os::unix::net::UnixStream) {
    // A cloned fd backs the single writer thread; the original stream is the
    // exclusive reader for this connection.
    let writer_stream = match stream.try_clone() {
        Ok(s) => s,
        Err(_) => {
            mgr.connections.fetch_sub(1, Ordering::SeqCst);
            return;
        }
    };
    let (tx, rx) = sync_channel::<(u8, u32, Vec<u8>)>(512);
    let conn_closed = Arc::new(AtomicBool::new(false));
    let sem = Arc::new(ConnSemaphore::new(mgr.conn_worker_limit()));

    // Single writer for this connection.
    let writer_mgr = Arc::clone(&mgr);
    std::thread::spawn(move || {
        let mut writer = writer_stream;
        while let Ok((kind, req_id, mut payload)) = rx.recv() {
            let is_res = kind == protocol::KIND_RES_JSON;
            if payload.len() > protocol::MAX_FRAME_PAYLOAD {
                if is_res {
                    payload = oversized_response_payload(payload.len());
                } else {
                    // Drop oversized event frame without breaking the stream.
                    continue;
                }
            }
            let write_res = protocol::write_frame(&mut writer, kind, req_id, &payload);
            if is_res {
                writer_mgr.pending_replies.fetch_sub(1, Ordering::SeqCst);
            }
            if write_res.is_err() {
                break;
            }
        }
        // Drain any responses already queued if the peer closed mid-stream so
        // `pending_replies` stays accurate.
        while let Ok((kind, _, _)) = rx.try_recv() {
            if kind == protocol::KIND_RES_JSON {
                writer_mgr.pending_replies.fetch_sub(1, Ordering::SeqCst);
            }
        }
        let _ = writer.flush();
    });

    let mut reader = stream;
    loop {
        let frame: Frame = match protocol::read_frame(&mut reader) {
            Ok(Some(f)) => f,
            Ok(None) | Err(_) => break,
        };
        mgr.touch_activity();

        // Fast-path `cancel` inline so it never blocks behind busy worker slots.
        let parsed_req = if frame.kind == protocol::KIND_REQ_JSON {
            Some(serde_json::from_slice::<Value>(&frame.payload))
        } else {
            None
        };
        if let Some(Ok(ref req_val)) = parsed_req {
            if s(req_val, &["op", "method"]) == Some("cancel") {
                let noop_token = CancelToken::new();
                let response =
                    dispatch_request(&mgr, req_val, conn_id, &noop_token, &tx, &conn_closed);
                queue_response(&mgr, &tx, frame.req_id, &response);
                continue;
            }
        }

        // Acquire a bounded worker slot before spawning so a hostile client
        // cannot spawn unbounded OS threads.
        let permit = sem.acquire();

        mgr.active_requests.fetch_add(1, Ordering::SeqCst);
        // Register the cancellation token before dispatching so a cancel frame
        // for this req id can never miss the registration window.
        let cancel_token = Arc::new(CancelToken::new());
        mgr.register_conn_cancel(conn_id, frame.req_id, cancel_token.clone());

        let mgr_frame = Arc::clone(&mgr);
        let tx_frame = tx.clone();
        let closed_frame = Arc::clone(&conn_closed);
        std::thread::spawn(move || {
            let _permit = permit;
            let _finish = RequestFinishGuard {
                mgr: Arc::clone(&mgr_frame),
                conn_id,
                req_id: frame.req_id,
            };
            let response = match parsed_req {
                Some(Ok(req)) => dispatch_request(
                    &mgr_frame,
                    &req,
                    conn_id,
                    &cancel_token,
                    &tx_frame,
                    &closed_frame,
                ),
                Some(Err(e)) => err("INVALID_REQUEST", e.to_string()),
                None => err("INVALID_REQUEST", "expected a JSON request frame"),
            };
            // Drop `_finish` AFTER queuing the response? Actually queue the
            // response BEFORE `_finish` drops `active_requests` so shutdown
            // draining always observes `pending_replies > 0` before
            // `active_requests` drops to 0!
            queue_response(&mgr_frame, &tx_frame, frame.req_id, &response);
        });
    }

    // The reader loop has exited: cancel every in-flight request owned by this
    // connection and atomically close + remove all of its change subscriptions.
    mgr.cancel_all_for_conn(conn_id);
    mgr.close_connection_subscriptions(conn_id, &conn_closed);
    // Dropping the original `tx` lets the writer exit once in-flight replies
    // have been queued.
    drop(tx);
    mgr.connections.fetch_sub(1, Ordering::SeqCst);
}

/// Re-exported for CLI `index-build`.
pub fn build_index_for_cli(root: &Path, state_dir: &Path) -> crate::Result<()> {
    let table = scan_workspace_paths(root, Some(state_dir)).map_err(crate::AppError::io)?;
    let index = TrigramIndex::new(root, state_dir);
    index
        .ensure_built(&table)
        .map_err(crate::AppError::invalid_request)?;
    Ok(())
}

// Silence unused import warning for CodeModule in some build configs.
#[allow(dead_code)]
fn _use_module_type(_m: CodeModule) {}

#[cfg(all(test, target_os = "linux"))]
mod watch_tests {
    use super::*;

    struct WatchFixture(PathBuf);

    impl Drop for WatchFixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn recursive_watch_resumes_after_ignore_changes_and_directory_moves() {
        let fixture = WatchFixture(std::env::temp_dir().join(format!(
            "riffet-index-watch-rebuild-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
        )));
        let root = &fixture.0;
        fs::create_dir_all(root.join("nested")).unwrap();
        fs::write(root.join(".ignore"), "nested/\n").unwrap();
        let (send, events) = std::sync::mpsc::channel();
        let watch = watcher::spawn_recursive(
            root,
            None,
            1024,
            Arc::new(move |event| {
                let _ = send.send(event);
            }),
        )
        .unwrap();
        assert!(!watch.is_degraded(), "{:?}", watch.reason());
        let next = || events.recv_timeout(Duration::from_secs(5)).unwrap();

        fs::remove_file(root.join(".ignore")).unwrap();
        assert!(matches!(next(), WatchMsg::Rescan));
        assert!(!watch.is_degraded(), "{:?}", watch.reason());
        fs::write(root.join("nested/f.txt"), "first").unwrap();
        assert!(matches!(next(), WatchMsg::Dirty(paths) if paths == ["nested/f.txt"]));

        fs::rename(root.join("nested"), root.join("renamed")).unwrap();
        assert!(matches!(next(), WatchMsg::Rescan));
        assert!(!watch.is_degraded(), "{:?}", watch.reason());
        fs::write(root.join("renamed/f.txt"), "second").unwrap();
        assert!(matches!(next(), WatchMsg::Dirty(paths) if paths == ["renamed/f.txt"]));
    }

    #[test]
    fn subscribed_roots_survive_search_cache_pressure_and_release_after_disconnect() {
        let fixture = WatchFixture(std::env::temp_dir().join(format!(
            "riffet-index-watch-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
        )));
        fs::create_dir(&fixture.0).unwrap();
        let state_dir = fixture.0.join("state");
        fs::create_dir(&state_dir).unwrap();
        let mgr = ManagerInner::new(state_dir, 4, 1024, 0);
        let (writer, events) = sync_channel(1);
        let closed = AtomicBool::new(false);
        let roots: Vec<_> = (0..5)
            .map(|id| fixture.0.join(format!("root-{id}")))
            .collect();
        let mut start = HashMap::new();
        for root in &roots {
            fs::create_dir_all(root.join("nested")).unwrap();
            let watch = mgr.root_watch(root).unwrap();
            assert!(!watch.is_degraded(), "{:?}", watch.reason());
            assert!(mgr.add_change_subscription(
                root,
                Arc::clone(&watch),
                1,
                writer.clone(),
                &closed
            ));
            let mut stamp = json!({});
            watch.changes.lock().unwrap().log.stamp(&mut stamp);
            start.insert(root.clone(), stamp);
            let warm = mgr.workspace(root.to_str().unwrap()).unwrap();
            let search_watch = warm.watcher.lock().unwrap();
            assert!(Arc::ptr_eq(&watch, search_watch.as_ref().unwrap()));
        }
        assert!(mgr.registry.lock().unwrap().map.len() <= 4);
        assert_eq!(mgr.snapshot_status()["watchCount"], 5);
        assert_eq!(mgr.evict_all(), 4);
        assert_eq!(mgr.snapshot_status()["watchCount"], 5);
        for root in &roots {
            let count = if root == &roots[0] { 257 } else { 1 };
            for index in 0..count {
                fs::write(root.join(format!("nested/blob-{index}.bin")), [0, 1, 2]).unwrap();
            }
        }
        // Keep the event queue full to exercise replay independently of notification delivery.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let counts: Vec<_> = roots
                .iter()
                .map(|root| {
                    let watch = mgr.existing_watch(root).unwrap();
                    let cursor = &start[root];
                    let response =
                        watch.changes.lock().unwrap().log.since(
                            &json!({"generation":cursor["generation"],"after":cursor["seq"]}),
                        );
                    assert_eq!(response["rescan"], false);
                    response["paths"].as_array().unwrap().len()
                })
                .collect();
            if counts == [257, 1, 1, 1, 1] {
                break;
            }
            assert!(Instant::now() < deadline, "replay counts: {counts:?}");
            std::thread::sleep(Duration::from_millis(25));
        }
        assert!(events.recv_timeout(Duration::from_secs(1)).is_ok());
        let moved = fixture.0.join("replaced-root");
        fs::rename(&roots[0], moved).unwrap();
        fs::create_dir(&roots[0]).unwrap();
        let mut status = json!({});
        let watch = mgr.existing_watch(&roots[0]).unwrap();
        watch.describe(&roots[0], &mut status);
        assert_eq!(status["watchDegraded"], true);
        assert_eq!(
            mgr.root_watch(&roots[0]).err().unwrap().code,
            "WORKSPACE_CHANGED"
        );
        drop(watch);
        mgr.close_connection_subscriptions(1, &closed);
        assert!(closed.load(Ordering::SeqCst));
        assert!(!mgr.has_change_subscribers());
        let deadline = Instant::now() + Duration::from_secs(5);
        while mgr.snapshot_status()["watchCount"] != 0 {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}

#[cfg(test)]
mod outline_text_tests {
    use super::*;

    #[test]
    fn outlines_historical_text_without_a_workspace() {
        let manager = ManagerInner::new(PathBuf::from("/unused"), 4, 1024, 0);
        let (writer, _events) = sync_channel(1);
        let call = |path: &str, text: &str| {
            handle_request(
                &manager,
                &json!({"op":"outline_text","path":path,"text":text}),
                1,
                &CancelToken::new(),
                &writer,
            )
        };
        let outline = call(
            "missing/history.ts",
            "export function historical() {\n  return 1;\n}\nconst value = 2;\n",
        );
        assert_eq!(outline["ok"], true, "{outline}");
        assert_eq!(outline["path"], "missing/history.ts");
        assert_eq!(outline["items"][0]["name"], "historical");
        assert_eq!(outline["items"][0]["line"], 1);
        assert_eq!(outline["items"][0]["endLine"], 3);
        assert_eq!(outline["items"][1]["line"], 4);
        assert!(outline["items"][1].get("endLine").is_none());
        assert_eq!(call("../history.ts", "const x = 1;")["code"], "PATH_DENIED");
        assert_eq!(
            call(
                "history.ts",
                &"a".repeat(symbols::MAX_SYMBOL_FILE_BYTES as usize + 1)
            )["code"],
            "OUTLINE_LIMIT"
        );
        assert_eq!(manager.snapshot_status()["workspaces"], 0);
        assert_eq!(manager.snapshot_status()["watchCount"], 0);
    }
}

#[cfg(test)]
mod resource_governance_tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "riffet-index-gov-{tag}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn conn_worker_limit_scales_with_threads_and_status_reports_limits() {
        let cases = [
            (0usize, 16usize),
            (1, 2),
            (2, 4),
            (4, 8),
            (8, 16),
            (32, 16),
            (100, 16),
        ];
        for (threads, expected_limit) in cases {
            let mgr = ManagerInner::with_options(
                PathBuf::from("/unused"),
                3,
                4096,
                120_000,
                30_000,
                threads,
            );
            assert_eq!(
                mgr.conn_worker_limit(),
                expected_limit,
                "threads={threads}"
            );
            let status = mgr.snapshot_status();
            assert_eq!(status["threads"], if threads > 0 { threads.clamp(1, 64) } else { 0 });
            assert_eq!(status["workspaceIdleMs"], 30_000);
            assert_eq!(status["maxWorkspaces"], 3);
            assert_eq!(status["maxWatches"], 4096);
        }
    }

    #[test]
    fn evict_idle_reclaims_idle_workspaces_but_keeps_recent_inflight_and_subscribed_watchers() {
        let tmp = TempDir::new("evict-idle");
        let state_dir = tmp.0.join("state");
        fs::create_dir_all(&state_dir).unwrap();
        let idle_root = tmp.0.join("ws-idle");
        let active_root = tmp.0.join("ws-active");
        let inflight_root = tmp.0.join("ws-inflight");
        for root in [&idle_root, &active_root, &inflight_root] {
            fs::create_dir_all(root).unwrap();
            fs::write(root.join("hello.txt"), "hello\n").unwrap();
        }

        let mgr = ManagerInner::with_options(state_dir, 4, 1024, 0, 30_000, 2);

        // Subscribe to change events on `idle_root` before warming workspaces.
        let (writer, _events) = sync_channel(4);
        let closed = AtomicBool::new(false);
        let sub_watch = mgr.root_watch(&idle_root).unwrap();
        assert!(mgr.add_change_subscription(
            &idle_root,
            Arc::clone(&sub_watch),
            1,
            writer,
            &closed
        ));

        let ws_idle = mgr.workspace(idle_root.to_str().unwrap()).unwrap();
        let ws_active = mgr.workspace(active_root.to_str().unwrap()).unwrap();
        let ws_inflight = mgr.workspace(inflight_root.to_str().unwrap()).unwrap();

        // Backdate `ws_idle` and `ws_inflight` past the 30s threshold; keep `ws_active` fresh.
        let old = Instant::now()
            .checked_sub(Duration::from_secs(60))
            .expect("monotonic clock supports subtracting 60s");
        *ws_idle.last_used.lock().unwrap() = old;
        *ws_inflight.last_used.lock().unwrap() = old;
        ws_inflight
            .bg_refresh_in_flight
            .store(true, Ordering::SeqCst);
        ws_active.touch();

        // Drop local strong references so eviction actually drops the Workspace.
        drop(ws_idle);
        drop(ws_active);

        let evicted = mgr.evict_idle(Duration::from_secs(30));
        assert_eq!(evicted, 1);

        {
            let reg = mgr.registry.lock().unwrap();
            assert!(!reg.map.contains_key(&idle_root));
            assert!(!reg.lru.contains(&idle_root));
            assert!(reg.map.contains_key(&active_root));
            assert!(reg.lru.contains(&active_root));
            assert!(reg.map.contains_key(&inflight_root));
            assert!(reg.lru.contains(&inflight_root));
        }

        // The subscribed watcher on `idle_root` must still be alive via `change_subs`.
        assert!(mgr.has_change_subscribers());
        let still_watched = mgr
            .existing_watch(&idle_root)
            .expect("subscribed watcher must survive workspace idle eviction");
        assert!(Arc::ptr_eq(&sub_watch, &still_watched));
        drop(still_watched);

        // Once background refresh finishes, `ws_inflight` becomes eligible for idle eviction.
        ws_inflight
            .bg_refresh_in_flight
            .store(false, Ordering::SeqCst);
        drop(ws_inflight);
        assert_eq!(mgr.evict_idle(Duration::from_secs(30)), 1);
        {
            let reg = mgr.registry.lock().unwrap();
            assert!(!reg.map.contains_key(&inflight_root));
            assert!(reg.map.contains_key(&active_root));
            assert_eq!(reg.map.len(), 1);
        }

        // Cleanup subscription so watcher thread exits cleanly.
        drop(sub_watch);
        mgr.close_connection_subscriptions(1, &closed);
        assert!(!mgr.has_change_subscribers());
    }
}
