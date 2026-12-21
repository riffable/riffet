use crate::{Error, Result, FORMAT_VERSION};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const LEGACY_FORMAT_VERSION: u32 = 1;

pub fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn timestamp() -> String {
    let millis = now();
    let seconds = (millis / 1000) as libc::time_t;
    let mut broken_down = std::mem::MaybeUninit::uninit();
    let result = unsafe { libc::gmtime_r(&seconds, broken_down.as_mut_ptr()) };
    if result.is_null() {
        return "1970-01-01T00:00:00.000Z".into();
    }
    let tm = unsafe { broken_down.assume_init() };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        tm.tm_year + 1900,
        tm.tm_mon + 1,
        tm.tm_mday,
        tm.tm_hour,
        tm.tm_min,
        tm.tm_sec,
        millis % 1000
    )
}

pub fn id() -> String {
    Uuid::new_v4().to_string()
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    pub hash: String,
    pub mode: String,
    pub size: usize,
    pub binary: bool,
}

impl Entry {
    pub fn is_dir(&self) -> bool {
        self.mode == "040000"
    }
}

pub type Tree = BTreeMap<String, Entry>;
pub type FilePair = (Option<Entry>, Option<Entry>);
pub type Updates = BTreeMap<String, Option<Entry>>;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Revision {
    pub id: String,
    pub workspace_id: String,
    pub created_at: String,
    pub root_hash: String,
    pub base_root_hash: Option<String>,
    pub parent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_baseline: Option<DiffBaseline>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_path_count: Option<usize>,
    pub sequence: u64,
    pub kind: String,
    pub complete: bool,
    pub gaps: Vec<Gap>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub exclude_paths: BTreeSet<String>,
    pub meta: Value,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DiffBaseline {
    pub root_hash: String,
    pub complete: bool,
    pub gaps: Vec<Gap>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub exclude_paths: BTreeSet<String>,
}

impl From<&Revision> for DiffBaseline {
    fn from(revision: &Revision) -> Self {
        Self {
            root_hash: revision.root_hash.clone(),
            complete: revision.complete,
            gaps: revision.gaps.clone(),
            exclude_paths: revision.exclude_paths.clone(),
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct Gap {
    pub path: Option<String>,
    pub reason: String,
}

const SCHEMA: &str = "
CREATE TABLE revisions (
    serial INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    workspace TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    created INTEGER NOT NULL,
    root TEXT NOT NULL,
    base_root TEXT,
    record TEXT NOT NULL,
    UNIQUE(workspace, sequence)
);
CREATE INDEX revisions_by_workspace ON revisions(workspace, serial DESC);
CREATE TABLE workspace_sequences (workspace TEXT PRIMARY KEY, sequence INTEGER NOT NULL);
CREATE TABLE history_paths (
    workspace TEXT NOT NULL,
    path TEXT NOT NULL,
    revision INTEGER NOT NULL REFERENCES revisions(serial) ON DELETE CASCADE,
    PRIMARY KEY(workspace, path, revision)
) WITHOUT ROWID;
CREATE INDEX history_paths_by_revision ON history_paths(revision);
CREATE TABLE capture_heads (
    workspace TEXT PRIMARY KEY,
    revision TEXT NOT NULL REFERENCES revisions(id),
    root TEXT NOT NULL,
    device TEXT NOT NULL,
    inode TEXT NOT NULL,
    cursor TEXT
);
CREATE TABLE requests (
    workspace TEXT NOT NULL,
    id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    response TEXT NOT NULL,
    revision TEXT,
    PRIMARY KEY(workspace, id)
) WITHOUT ROWID;
CREATE TABLE refs (
    workspace TEXT NOT NULL,
    revision TEXT NOT NULL REFERENCES revisions(id),
    ref TEXT NOT NULL,
    PRIMARY KEY (workspace, revision, ref)
) WITHOUT ROWID;
CREATE TABLE forks (
    id TEXT PRIMARY KEY,
    workspace TEXT NOT NULL,
    revision TEXT NOT NULL REFERENCES revisions(id),
    name TEXT,
    root TEXT,
    device TEXT,
    inode TEXT,
    base_revision TEXT REFERENCES revisions(id)
);
CREATE TABLE gc_boundaries (workspace TEXT PRIMARY KEY, through INTEGER NOT NULL);
";

pub(crate) struct Store {
    pub conn: Connection,
    pub dir: PathBuf,
    pub objects: Objects,
    format: u32,
    _lock: File,
}

impl Store {
    pub fn open(state_dir: &Path, object_sync_workers: usize) -> Result<Self> {
        let dir = state_dir.join("changes");
        private_dir(&dir)?;
        let dir = fs::canonicalize(dir)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(dir.join("write.lock"))?;
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
            return Err(Error::new(
                "STORE_LOCKED",
                io::Error::last_os_error().to_string(),
            ));
        }
        let database = dir.join("history.sqlite");
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&database)?;
        let metadata = file.metadata()?;
        if !metadata.is_file()
            || metadata.uid() != unsafe { libc::geteuid() }
            || metadata.mode() & 0o022 != 0
        {
            return Err(Error::new(
                "PATH_DENIED",
                "Version metadata must be a private regular file",
            ));
        }
        if metadata.mode() & 0o077 != 0 {
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        let conn = Connection::open_with_flags(
            &database,
            OpenFlags::default() | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        let format: u32 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if format != 0 && format != LEGACY_FORMAT_VERSION && format != FORMAT_VERSION {
            return Err(Error::new(
                "UNSUPPORTED_FORMAT",
                format!("Store format {format} cannot be opened by format {FORMAT_VERSION}"),
            ));
        }
        conn.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;",
        )?;
        if format == 0 {
            conn.execute_batch(&format!(
                "BEGIN IMMEDIATE; {SCHEMA} PRAGMA user_version = {LEGACY_FORMAT_VERSION}; COMMIT;"
            ))?;
        } else {
            let migrated = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('forks') WHERE name = 'base_revision')",
                [],
                |row| row.get::<_, bool>(0),
            )?;
            if !migrated {
                conn.execute_batch(
                    "BEGIN IMMEDIATE;
                     ALTER TABLE forks ADD COLUMN device TEXT;
                     ALTER TABLE forks ADD COLUMN inode TEXT;
                     ALTER TABLE forks ADD COLUMN base_revision TEXT REFERENCES revisions(id);
                     UPDATE forks SET base_revision = revision;
                     COMMIT;",
                )?;
            }
            // The existing base_root column is already protected by backup and GC,
            // including when an older reader opens this store. The revision record
            // keeps the full-parent baseline distinct from a sparse freeze.
            conn.execute(
                "UPDATE revisions AS child
                 SET base_root = parent.root,
                     record = json_set(child.record, '$.parentBaseline', json_object(
                       'rootHash', parent.root,
                       'complete', json(CASE WHEN json_extract(parent.record, '$.complete') THEN 'true' ELSE 'false' END),
                       'gaps', json(json_extract(parent.record, '$.gaps'))
                     ))
                 FROM revisions AS parent
                 WHERE child.base_root IS NULL AND child.workspace = parent.workspace
                   AND json_extract(child.record, '$.kind') <> 'test'
                   AND json_extract(child.record, '$.parentId') = parent.id",
                [],
            )?;
        }
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS history_limits (
                singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
                retention_days INTEGER NOT NULL CHECK(retention_days > 0),
                storage_bytes INTEGER NOT NULL CHECK(storage_bytes > 0)
            )",
        )?;
        let objects = Objects::open(dir.join("objects"), object_sync_workers)?;
        File::open(&dir)?.sync_all()?;
        Ok(Self {
            conn,
            dir,
            objects,
            format: format.max(LEGACY_FORMAT_VERSION),
            _lock: lock,
        })
    }

    pub fn format_version(&self) -> u32 {
        self.format
    }

    pub fn history_limits(&self) -> Result<Option<(u64, u64)>> {
        Ok(self
            .conn
            .query_row(
                "SELECT retention_days, storage_bytes FROM history_limits WHERE singleton = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?)
    }

    pub fn save_history_limits(&self, retention_days: u64, storage_bytes: u64) -> Result<()> {
        self.conn.execute(
            "INSERT INTO history_limits VALUES (1, ?1, ?2)
             ON CONFLICT(singleton) DO UPDATE SET retention_days = ?1, storage_bytes = ?2
             WHERE history_limits.retention_days <> ?1 OR history_limits.storage_bytes <> ?2",
            params![retention_days, storage_bytes],
        )?;
        Ok(())
    }

    pub fn revision(&self, workspace: &str, id: &str) -> Result<Revision> {
        let record: Option<String> = self
            .conn
            .query_row(
                "SELECT record FROM revisions WHERE workspace = ? AND id = ?",
                params![workspace, id],
                |row| row.get(0),
            )
            .optional()?;
        let record = record.ok_or_else(|| {
            Error::new(
                "REVISION_NOT_FOUND",
                "Revision is unavailable in this workspace",
            )
        })?;
        Ok(serde_json::from_str(&record)?)
    }

    pub fn request(
        &self,
        workspace: &str,
        key: &str,
        fingerprint: Option<&str>,
    ) -> Result<Option<Value>> {
        let row: Option<(String, String, Option<String>)> = self.conn.query_row(
            "SELECT fingerprint, response, revision FROM requests WHERE workspace = ? AND id = ?",
            params![workspace, key], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        ).optional()?;
        let Some((saved, response, revision)) = row else {
            return Ok(None);
        };
        if fingerprint.is_some_and(|expected| expected != saved) {
            return Err(Error::new(
                "REQUEST_CONFLICT",
                "Request ID was already used with different inputs",
            ));
        }
        if let Some(revision) = revision {
            self.revision(workspace, &revision).map_err(|error| {
                if error.code == "REVISION_NOT_FOUND" {
                    return Error::new(
                        "REVISION_EXPIRED",
                        "The request completed and its revision retention period expired",
                    );
                }
                error
            })?;
        }
        Ok(Some(serde_json::from_str(&response)?))
    }

    pub fn capture_head(&self, workspace: &str) -> Result<Option<CaptureHead>> {
        Ok(self.conn.query_row(
            "SELECT revision, root, device, inode, cursor FROM capture_heads WHERE workspace = ?",
            [workspace], |row| Ok(CaptureHead {
                revision: row.get(0)?, root: row.get(1)?, device: row.get(2)?, inode: row.get(3)?, cursor: row.get(4)?,
            }),
        ).optional()?)
    }

    pub fn fork_record(&self, workspace: &str, branch: &str) -> Result<ForkRecord> {
        self.conn
            .query_row(
                "SELECT revision, root, device, inode FROM forks WHERE workspace = ? AND id = ?",
                params![workspace, branch],
                |row| {
                    Ok(ForkRecord {
                        revision: row.get(0)?,
                        root: row.get(1)?,
                        device: row.get(2)?,
                        inode: row.get(3)?,
                    })
                },
            )
            .optional()?
            .ok_or_else(|| Error::new("FORK_NOT_FOUND", "Fork is unavailable in this workspace"))
    }

    pub fn descends_from(&self, workspace: &str, revision: &str, base: &str) -> Result<bool> {
        let answer = self.conn.query_row(
            "WITH RECURSIVE ancestors(id) AS (VALUES(?2)
               UNION SELECT json_extract(r.record, '$.parentId')
               FROM ancestors a JOIN revisions r ON r.id = a.id AND r.workspace = ?1
               WHERE a.id <> ?3
               UNION SELECT json_extract(r.record, '$.meta.leftId')
               FROM ancestors a JOIN revisions r ON r.id = a.id AND r.workspace = ?1
               WHERE a.id <> ?3 AND json_extract(r.record, '$.kind') = 'compose'
               UNION SELECT f.base_revision FROM ancestors a JOIN forks f ON f.revision = a.id AND f.workspace = ?1
             ) SELECT EXISTS(SELECT 1 FROM ancestors WHERE id = ?3)",
            params![workspace, revision, base],
            |row| row.get(0),
        )?;
        Ok(answer)
    }

    pub fn publish(
        &mut self,
        mut revision: Revision,
        paths: impl Iterator<Item = String>,
        key: &str,
        fingerprint: &str,
        publication: Publication<'_>,
    ) -> Result<Value> {
        self.objects.sync_dirty()?;
        let tx = self.conn.transaction()?;
        let upgrade = self.format < FORMAT_VERSION && self.objects.wrote_chunked.get();
        if upgrade {
            tx.pragma_update(None, "user_version", FORMAT_VERSION)?;
        }
        revision.sequence = tx.query_row(
            "INSERT INTO workspace_sequences VALUES (?, 1) ON CONFLICT(workspace) DO UPDATE SET sequence = sequence + 1 RETURNING sequence",
            [&revision.workspace_id], |row| row.get(0),
        )?;
        let record = serde_json::to_string(&revision)?;
        let retained_baseline = revision.base_root_hash.as_deref().or_else(|| {
            revision
                .parent_baseline
                .as_ref()
                .map(|base| base.root_hash.as_str())
        });
        tx.execute(
            "INSERT INTO revisions(id, workspace, sequence, created, root, base_root, record) VALUES (?, ?, ?, ?, ?, ?, ?)",
            params![revision.id, revision.workspace_id, revision.sequence, now(), revision.root_hash, retained_baseline, record],
        )?;
        let serial = tx.last_insert_rowid();
        {
            let mut insert = tx.prepare_cached("INSERT INTO history_paths VALUES (?, ?, ?)")?;
            for path in paths {
                insert.execute(params![revision.workspace_id, path, serial])?;
            }
        }
        let mut response = json!({"ok": true, "revision": revision});
        match publication {
            Publication::Capture(head) => {
                tx.execute(
                "INSERT INTO capture_heads VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(workspace) DO UPDATE SET revision = excluded.revision, root = excluded.root, device = excluded.device, inode = excluded.inode, cursor = excluded.cursor",
                params![revision.workspace_id, revision.id, head.root, head.device, head.inode, head.cursor],
            )?;
            }
            Publication::Freeze => {
                tx.execute(
                    "INSERT INTO refs VALUES (?, ?, ?)",
                    params![revision.workspace_id, revision.id, format!("pending:{key}")],
                )?;
            }
            Publication::Fork { branch, parent } => {
                let updated = tx.execute(
                    "UPDATE forks SET revision = ? WHERE workspace = ? AND id = ? AND revision = ?",
                    params![revision.id, revision.workspace_id, branch, parent],
                )?;
                if updated != 1 {
                    return Err(Error::new("STALE_PARENT", "The fork has a different head"));
                }
                response["branchId"] = json!(branch);
            }
            Publication::Compose { branch, base, name } => {
                tx.execute(
                    "INSERT INTO forks(id,workspace,revision,name,base_revision) VALUES (?,?,?,?,?)",
                    params![branch, revision.workspace_id, revision.id, name, base],
                )?;
                response["branch"] = json!({"id":branch,"revisionId":revision.id,"name":name,"rootHash":revision.root_hash});
            }
            Publication::Test => {}
        }
        save_request(
            &tx,
            &revision.workspace_id,
            key,
            fingerprint,
            &response,
            Some(&revision.id),
        )?;
        tx.commit()?;
        if upgrade {
            self.format = FORMAT_VERSION;
        }
        Ok(response)
    }

    pub fn history(
        &self,
        workspace: &str,
        path: Option<&str>,
        start: Option<u64>,
        limit: usize,
    ) -> Result<(Vec<(u64, Revision)>, Option<u64>)> {
        let boundary: Option<u64> = self
            .conn
            .query_row(
                "SELECT through FROM gc_boundaries WHERE workspace = ?",
                [workspace],
                |row| row.get(0),
            )
            .optional()?;
        let upper = start.unwrap_or(i64::MAX as u64);
        let sql = if path.is_some() {
            "SELECT r.serial, r.record FROM history_paths p JOIN revisions r ON r.serial = p.revision
             WHERE p.workspace = ?1 AND p.path = ?2 AND p.revision < ?3
               AND json_extract(r.record,'$.kind') <> 'test' ORDER BY p.revision DESC LIMIT ?4"
        } else {
            "SELECT serial, record FROM revisions WHERE workspace = ?1 AND serial < ?3
               AND json_extract(record,'$.kind') <> 'test' ORDER BY serial DESC LIMIT ?4"
        };
        let mut select = self.conn.prepare_cached(sql)?;
        let rows = select.query_map(params![workspace, path, upper, limit], |row| {
            Ok((row.get(0)?, row.get::<_, String>(1)?))
        })?;
        let mut revisions = Vec::new();
        for row in rows {
            let (serial, record) = row?;
            revisions.push((serial, serde_json::from_str(&record)?));
        }
        Ok((revisions, boundary))
    }

    pub fn roots(&self) -> Result<Vec<(u64, String, Option<String>)>> {
        let mut select = self
            .conn
            .prepare("SELECT serial, root, base_root FROM revisions")?;
        let rows = select.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn initial_paths(
        &self,
        workspace: &str,
        revision: &Revision,
        offset: usize,
        limit: usize,
    ) -> Result<(Vec<String>, usize)> {
        let serial: u64 = self.conn.query_row(
            "SELECT serial FROM revisions WHERE workspace = ? AND id = ?",
            params![workspace, revision.id],
            |row| row.get(0),
        )?;
        let total = self.conn.query_row(
            "SELECT count(*) FROM history_paths WHERE workspace = ? AND revision = ?",
            params![workspace, serial],
            |row| row.get(0),
        )?;
        let mut select = self.conn.prepare_cached(
            "SELECT path FROM history_paths WHERE workspace = ? AND revision = ? ORDER BY path LIMIT ? OFFSET ?",
        )?;
        let offset = offset.min(i64::MAX as usize);
        let page = select
            .query_map(params![workspace, serial, limit, offset], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok((page, total))
    }
}

pub(crate) struct CaptureHead {
    pub revision: String,
    pub root: String,
    pub device: String,
    pub inode: String,
    pub cursor: Option<String>,
}

pub(crate) struct ForkRecord {
    pub revision: String,
    pub root: Option<String>,
    pub device: Option<String>,
    pub inode: Option<String>,
}

pub(crate) enum Publication<'a> {
    Capture(&'a CaptureHead),
    Freeze,
    Test,
    Fork {
        branch: &'a str,
        parent: &'a str,
    },
    Compose {
        branch: &'a str,
        base: &'a str,
        name: Option<&'a str>,
    },
}

pub(crate) fn save_request(
    conn: &Connection,
    workspace: &str,
    key: &str,
    fingerprint: &str,
    response: &Value,
    revision: Option<&str>,
) -> Result<()> {
    if key.is_empty() {
        // Internal Index observations persist their cursor instead of a request receipt.
        return Ok(());
    }
    conn.execute(
        "INSERT INTO requests VALUES (?, ?, ?, ?, ?)",
        params![workspace, key, fingerprint, response.to_string(), revision],
    )?;
    Ok(())
}

pub(crate) fn private_dir(path: &Path) -> Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)?;
    let directory = open_directory(path)?;
    let metadata = directory.metadata()?;
    if metadata.uid() != unsafe { libc::geteuid() } || metadata.mode() & 0o022 != 0 {
        return Err(Error::new("PATH_DENIED", "Version store directory must be owned by the current user and protected against other writers"));
    }
    if metadata.mode() & 0o077 != 0 {
        directory.set_permissions(fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn open_directory(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(path)
}

pub(crate) struct Objects {
    dir: PathBuf,
    dir_handle: File,
    dirty_shards: RefCell<BTreeSet<String>>,
    new_shards: Cell<bool>,
    bytes: Cell<u64>,
    capacity: Cell<u64>,
    request_start_bytes: Cell<u64>,
    storage_target: Cell<Option<u64>>,
    sync_workers: usize,
    wrote_chunked: Cell<bool>,
}

struct StagedObject {
    pending: Option<PathBuf>,
    path: PathBuf,
    shard: String,
    file: File,
    bytes: u64,
}

impl Drop for StagedObject {
    fn drop(&mut self) {
        if let Some(path) = &self.pending {
            let _ = fs::remove_file(path);
        }
    }
}

impl Objects {
    fn open(dir: PathBuf, sync_workers: usize) -> Result<Self> {
        private_dir(&dir)?;
        let mut shards = BTreeSet::new();
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let bytes = name.as_encoded_bytes();
            if bytes.starts_with(b".tmp-") {
                fs::remove_file(entry.path())?;
            } else if bytes.len() == 2
                && bytes
                    .iter()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            {
                shards.insert(name.to_string_lossy().into_owned());
            }
        }
        let dir_handle = open_directory(&dir)?;
        let sync_workers = sync_workers.max(1).min(usize::from(u8::MAX) + 1);
        // A previous process may have renamed a synced object before syncing
        // its directory. Adopt those names before publishing deduplicated data.
        sync_shards(&dir_handle, &shards, sync_workers)?;
        dir_handle.sync_all()?;
        let objects = Self {
            dir_handle,
            dir,
            dirty_shards: RefCell::new(BTreeSet::new()),
            new_shards: Cell::new(false),
            bytes: Cell::new(0),
            capacity: Cell::new(u64::MAX),
            request_start_bytes: Cell::new(0),
            storage_target: Cell::new(None),
            sync_workers,
            wrote_chunked: Cell::new(false),
        };
        let mut used = 0u64;
        objects.visit(|_, _, _, bytes| {
            used = used.saturating_add(bytes);
        })?;
        objects.bytes.set(used);
        Ok(objects)
    }

    pub fn set_capacity(&self, capacity: u64) {
        self.capacity.set(capacity);
    }

    pub(crate) fn begin_request(&self) {
        self.wrote_chunked.set(false);
        self.request_start_bytes.set(self.bytes.get());
        self.storage_target.set(None);
    }

    pub(crate) fn storage_target(&self) -> Option<u64> {
        self.storage_target.get()
    }

    pub(crate) fn mark_chunked(&self) {
        self.wrote_chunked.set(true);
    }

    fn path(&self, hash: &str) -> Result<PathBuf> {
        if hash.len() != 64
            || !hash
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
        {
            return Err(Error::new("OBJECT_CORRUPT", "Invalid object identity"));
        }
        Ok(self.dir.join(&hash[..2]).join(&hash[2..]))
    }

    pub(crate) fn put(&self, bytes: &[u8]) -> Result<String> {
        let digest = hash(bytes);
        if let Some(staged) = self.stage(&digest, bytes, &mut self.bytes.get())? {
            staged.file.sync_all()?;
            self.install(staged)?;
        }
        Ok(digest)
    }

    fn stage(
        &self,
        digest: &str,
        bytes: &[u8],
        reserved: &mut u64,
    ) -> Result<Option<StagedObject>> {
        let path = self.path(digest)?;
        if path.try_exists()? {
            if self.read_bytes(digest)? != bytes {
                return Err(Error::new(
                    "OBJECT_CORRUPT",
                    format!("Object {digest} has conflicting content"),
                ));
            }
            return Ok(None);
        }
        let next_bytes = reserved.saturating_add(bytes.len() as u64);
        if next_bytes > self.capacity.get() {
            let pending_bytes = next_bytes.saturating_sub(self.request_start_bytes.get());
            self.storage_target
                .set(self.capacity.get().checked_sub(pending_bytes));
            return Err(Error::new(
                "STORAGE_BUDGET",
                "The version store has reached its object byte limit",
            ));
        }
        let shard = path.parent().expect("object shard");
        match fs::symlink_metadata(shard) {
            Ok(metadata) if metadata.is_dir() => {}
            Ok(_) => {
                return Err(Error::new(
                    "OBJECT_CORRUPT",
                    "Object shard is not a regular directory",
                ))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                private_dir(shard)?;
                self.new_shards.set(true);
            }
            Err(error) => return Err(error.into()),
        }
        let pending = self.dir.join(format!(".tmp-{}", id()));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&pending)?;
        let mut staged = StagedObject {
            pending: Some(pending),
            path,
            shard: digest[..2].to_owned(),
            file,
            bytes: bytes.len() as u64,
        };
        staged.file.write_all(bytes)?;
        *reserved = next_bytes;
        Ok(Some(staged))
    }

    fn install(&self, mut staged: StagedObject) -> Result<()> {
        fs::rename(
            staged.pending.as_ref().expect("object has a staging path"),
            &staged.path,
        )?;
        staged.pending = None;
        self.bytes
            .set(self.bytes.get().saturating_add(staged.bytes));
        self.dirty_shards.borrow_mut().insert(staged.shard.clone());
        Ok(())
    }

    fn shard(&self, name: &str) -> io::Result<File> {
        let name = CString::new(name).expect("validated shard name");
        crate::scope::open_at(&self.dir_handle, &name, libc::O_RDONLY | libc::O_DIRECTORY)
    }

    pub fn sync_dirty(&self) -> Result<()> {
        let mut dirty = self.dirty_shards.borrow_mut();
        sync_shards(&self.dir_handle, &dirty, self.sync_workers)?;
        if self.new_shards.get() {
            self.dir_handle.sync_all()?;
            self.new_shards.set(false);
        }
        dirty.clear();
        Ok(())
    }

    pub fn file(&self, bytes: &[u8], mode: &str, persist: bool) -> Result<Entry> {
        Ok(file_entry(
            if persist {
                self.put(bytes)?
            } else {
                hash(bytes)
            },
            bytes,
            mode,
        ))
    }

    pub fn file_batch_size(&self) -> usize {
        self.sync_workers
    }

    pub fn files<'a>(
        &self,
        files: impl Iterator<Item = (&'a [u8], &'a str)>,
    ) -> Result<Vec<Entry>> {
        let mut staged = Vec::new();
        let mut seen = BTreeMap::<String, &[u8]>::new();
        let mut entries = Vec::new();
        let mut reserved = self.bytes.get();
        for (bytes, mode) in files {
            let digest = hash(bytes);
            if let Some(previous) = seen.get(&digest) {
                if *previous != bytes {
                    return Err(Error::new(
                        "OBJECT_CORRUPT",
                        format!("Object {digest} has conflicting content"),
                    ));
                }
            } else {
                if let Some(object) = self.stage(&digest, bytes, &mut reserved)? {
                    staged.push(object);
                }
                seen.insert(digest.clone(), bytes);
            }
            entries.push(file_entry(digest, bytes, mode));
        }
        sync_objects(&staged, self.sync_workers, |object| object.file.sync_all())?;
        for object in staged {
            self.install(object)?;
        }
        Ok(entries)
    }

    fn read_bytes(&self, digest: &str) -> Result<Vec<u8>> {
        let name = CString::new(&digest[2..]).expect("validated object name");
        let read = || -> io::Result<Vec<u8>> {
            let shard = self.shard(&digest[..2])?;
            let mut file = crate::scope::open_at(&shard, &name, libc::O_RDONLY | libc::O_NONBLOCK)?;
            if !file.metadata()?.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "Object is not a regular file",
                ));
            }
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes)?;
            Ok(bytes)
        };
        read()
            .map_err(|error| Error::new("OBJECT_UNAVAILABLE", format!("Object {digest}: {error}")))
    }

    pub fn read(&self, digest: &str) -> Result<Vec<u8>> {
        self.path(digest)?;
        let bytes = self.read_bytes(digest)?;
        if hash(&bytes) != digest {
            return Err(Error::new(
                "OBJECT_CORRUPT",
                format!("Object {digest} failed its checksum"),
            ));
        }
        Ok(bytes)
    }

    pub fn remove(&self, digest: &str, path: &Path, bytes: u64) -> Result<()> {
        if self.path(digest)? != path {
            return Err(Error::new(
                "OBJECT_CORRUPT",
                "Object path and identity differ",
            ));
        }
        fs::remove_file(path)?;
        self.bytes.set(self.bytes.get().saturating_sub(bytes));
        Ok(())
    }

    pub fn all(&self) -> Result<Vec<(String, PathBuf, u64)>> {
        let mut files = Vec::new();
        self.visit(|shard, object, entry, bytes| {
            files.push((format!("{shard}{object}"), entry.path(), bytes));
        })?;
        Ok(files)
    }

    fn visit(&self, mut visit: impl FnMut(&str, &str, &fs::DirEntry, u64)) -> Result<()> {
        for shard in fs::read_dir(&self.dir)? {
            let shard = shard?;
            let shard_name = shard.file_name();
            let shard_name = shard_name.as_encoded_bytes();
            if !shard.file_type()?.is_dir() || shard_name.len() != 2 || !is_lower_hex(shard_name) {
                continue;
            }
            let shard_name = std::str::from_utf8(shard_name).expect("hex shard");
            for entry in fs::read_dir(shard.path())? {
                let entry = entry?;
                let name = entry.file_name();
                let bytes = name.as_encoded_bytes();
                if bytes.len() != 62 || !is_lower_hex(bytes) || !entry.file_type()?.is_file() {
                    continue;
                }
                let metadata = entry.metadata()?;
                visit(
                    shard_name,
                    std::str::from_utf8(bytes).expect("hex object"),
                    &entry,
                    metadata.len(),
                );
            }
        }
        Ok(())
    }

    pub fn export(&self, marked: HashSet<String>, target: &Path) -> Result<()> {
        let output = Self::open(target.to_owned(), self.sync_workers)?;
        for digest in marked {
            output.put(&self.read(&digest)?)?;
        }
        output.sync_dirty()
    }
}

fn is_lower_hex(bytes: &[u8]) -> bool {
    bytes
        .iter()
        .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn file_entry(hash: String, bytes: &[u8], mode: &str) -> Entry {
    Entry {
        hash,
        mode: mode.to_owned(),
        size: bytes.len(),
        binary: bytes.contains(&0) || std::str::from_utf8(bytes).is_err(),
    }
}

fn sync_shards(directory: &File, dirty: &BTreeSet<String>, workers: usize) -> io::Result<()> {
    let names = dirty.iter().collect::<Vec<_>>();
    sync_objects(&names, workers, |name| {
        let name = CString::new(name.as_str()).expect("validated shard name");
        crate::scope::open_at(directory, &name, libc::O_RDONLY | libc::O_DIRECTORY)?.sync_all()
    })
}

fn sync_objects<T: Sync>(
    objects: &[T],
    workers: usize,
    sync: impl Fn(&T) -> io::Result<()> + Sync,
) -> io::Result<()> {
    let flush = |batch: &[T]| batch.iter().try_for_each(&sync);
    if objects.len() < 2 || workers < 2 {
        return flush(objects);
    }
    std::thread::scope(|scope| {
        let mut jobs = Vec::new();
        for batch in objects.chunks(objects.len().div_ceil(workers)) {
            match std::thread::Builder::new().spawn_scoped(scope, move || {
                crate::lower_background_thread_priority();
                flush(batch)
            }) {
                Ok(job) => jobs.push(job),
                Err(_) => flush(batch)?,
            }
        }
        for job in jobs {
            job.join()
                .map_err(|_| io::Error::other("Object flush failed"))??;
        }
        Ok(())
    })
}
