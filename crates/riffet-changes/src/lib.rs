//! Durable workspace revisions and bounded comparisons for the Changes host.

mod capture;
pub mod command;
mod diff;
mod recovery;
mod scope;
mod store;
mod test_runs;
#[cfg(test)]
mod tests;
mod trees;

use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::path::Path;
use std::sync::OnceLock;
use std::time::Instant;
use store::{hash, id, timestamp, FilePair, Gap, Objects, Publication, Revision, Store};

pub const FORMAT_VERSION: u32 = 2;
const MAX_RETENTION_DAYS: u64 = 3650;
const MAX_STORAGE_BYTES: u64 = 1 << 40;

fn bg_priority_enabled_from_env(val: Option<&str>) -> bool {
    match val {
        Some(v) => !matches!(
            v.trim().to_ascii_lowercase().as_str(),
            "normal" | "off" | "0"
        ),
        None => true,
    }
}

fn bg_priority_enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| {
        let val = std::env::var("RIFFET_BG_PRIORITY").ok();
        bg_priority_enabled_from_env(val.as_deref())
    })
}

/// Lower the calling background thread's OS CPU and I/O scheduling priority so
/// object fsyncing, watching, and garbage collection yield to interactive
/// foreground workloads. Opt out by setting `RIFFET_BG_PRIORITY` to `"normal"`,
/// `"off"`, or `"0"`. Safe and idempotent to call on any background thread;
/// never call on the main Unix-socket accept loop.
pub fn lower_background_thread_priority() {
    if !bg_priority_enabled() {
        return;
    }

    #[cfg(target_os = "linux")]
    unsafe {
        // On Linux, PRIO_PROCESS with who = 0 targets only the calling thread's
        // TID, leaving foreground accept/RPC threads at normal priority.
        let _ = libc::setpriority(libc::PRIO_PROCESS, 0, 10);
        // Best-effort idle I/O scheduling class (IOPRIO_WHO_PROCESS = 1,
        // IOPRIO_CLASS_IDLE = 3 << 13). Ignore EPERM/ENOSYS in containers.
        let _ = libc::syscall(libc::SYS_ioprio_set, 1i32, 0i32, 3i32 << 13);
    }

    #[cfg(target_os = "macos")]
    unsafe {
        // QOS_CLASS_UTILITY = 0x15 (<sys/qos.h>).
        const QOS_CLASS_UTILITY: libc::c_uint = 0x15;
        extern "C" {
            fn pthread_set_qos_class_self_np(
                qos_class: libc::c_uint,
                relative_priority: libc::c_int,
            ) -> libc::c_int;
        }
        let _ = pthread_set_qos_class_self_np(QOS_CLASS_UTILITY, 0);
    }
}

#[derive(Debug)]
pub struct Error {
    pub code: &'static str,
    pub message: String,
}

impl Error {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::new("IO_ERROR", error.to_string())
    }
}
impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Self::new("STORE_ERROR", error.to_string())
    }
}
impl From<serde_json::Error> for Error {
    fn from(error: serde_json::Error) -> Self {
        Self::new("INVALID_REQUEST", error.to_string())
    }
}

type Result<T> = std::result::Result<T, Error>;

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Budget {
    max_files: usize,
    file_bytes: usize,
    capture_bytes: usize,
    diff_text_bytes: usize,
    page_size: usize,
    max_page_size: usize,
    retention_days: u64,
    storage_bytes: u64,
    object_sync_workers: usize,
    backup_hold_ms: u64,
}

impl Default for Budget {
    fn default() -> Self {
        Self {
            max_files: 1_000_000,
            file_bytes: 16 << 20,
            capture_bytes: 256 << 20,
            diff_text_bytes: 1 << 20,
            page_size: 100,
            max_page_size: 256,
            retention_days: 30,
            storage_bytes: 1 << 30,
            object_sync_workers: 4,
            backup_hold_ms: 300_000,
        }
    }
}

pub struct Engine {
    store: Store,
    budget: Budget,
    state_dir: std::path::PathBuf,
    gc_holds: BTreeMap<String, (String, Instant)>,
}

impl Engine {
    pub fn open(state_dir: &Path) -> Result<Self> {
        let mut budget: Budget = match std::env::var("RIFFET_CHANGES_BUDGET") {
            Ok(input) => serde_json::from_str(&input)?,
            Err(_) => Budget::default(),
        };
        let store = Store::open(state_dir, budget.object_sync_workers)?;
        let state_dir = std::fs::canonicalize(state_dir)?;
        if let Some((retention_days, storage_bytes)) = store.history_limits()? {
            budget.retention_days = retention_days;
            budget.storage_bytes = storage_bytes;
        }
        store.objects.set_capacity(budget.storage_bytes);
        Ok(Self {
            store,
            budget,
            state_dir,
            gc_holds: BTreeMap::new(),
        })
    }

    pub fn handle(&mut self, request: Value) -> Value {
        self.store.objects.begin_request();
        let result = self.dispatch(&request);
        let storage_target = self.store.objects.storage_target();
        let result = match storage_target {
            Some(target)
                if result
                    .as_ref()
                    .is_err_and(|error| error.code == "STORAGE_BUDGET")
                    && !self.gc_held() =>
            {
                match self.collect(target) {
                    Ok(_) => {
                        self.store.objects.begin_request();
                        self.dispatch(&request)
                    }
                    Err(error) => Err(error),
                }
            }
            _ => result,
        };
        result.unwrap_or_else(|error| json!({"ok":false,"code":error.code,"error":error.message}))
    }

    fn dispatch(&mut self, req: &Value) -> Result<Value> {
        let op = string(req, "op")?;
        if op == "line_delta" {
            return self.line_delta(req);
        }
        let workspace = string(req, "workspaceId")?;
        match op {
            "configure_history" if workspace == "settings" => self.configure_history(req),
            "open_workspace" => self.open_workspace(workspace, req),
            "release_workspace" => Ok(json!({"ok":true})),
            "capture" | "observe_index" => self.capture(workspace, req),
            "capture_fork" => self.capture_fork(workspace, req),
            "freeze" | "record_edit" => self.freeze(workspace, req),
            "history" => self.history(workspace, req),
            "diff" => self.diff(workspace, req),
            "preview" => self.preview(workspace, req),
            "validate" => self.validate(workspace, req),
            "lookup_request" => Ok(self
                .store
                .request(workspace, string(req, "requestId")?, None)?
                .unwrap_or_else(|| json!({"ok":true,"found":false}))),
            "retain" | "release" => self.reference(workspace, req, op),
            "fork" => self.fork(workspace, req),
            "compose" => self.compose(workspace, req),
            "check_test" => self.check_test(workspace, req),
            "record_test" => self.record_test(workspace, req),
            "test_history" => self.test_history(workspace, req),
            "materialize" => self.materialize(workspace, req),
            "export_project" => self.export_project(workspace, req),
            "drop_fork" => self.drop_fork(workspace, req),
            "hold_gc" => self.hold_gc(workspace, req),
            "release_gc" => self.release_gc(workspace, req),
            "gc" => self.gc(),
            "verify" => self.verify(workspace),
            "backup" => self.backup(workspace, req),
            _ => Err(Error::new(
                "INVALID_REQUEST",
                format!("Unknown operation {op}"),
            )),
        }
    }

    fn configure_history(&mut self, req: &Value) -> Result<Value> {
        let positive_integer = |field: &str, max| {
            req.get(field)
                .and_then(Value::as_u64)
                .filter(|value| (1..=max).contains(value))
                .ok_or_else(|| {
                    Error::new(
                        "INVALID_REQUEST",
                        format!("{field} must be an integer from 1 to {max}"),
                    )
                })
        };
        let retention_days = positive_integer("retentionDays", MAX_RETENTION_DAYS)?;
        let storage_bytes = positive_integer("storageBytes", MAX_STORAGE_BYTES)?;
        self.store
            .save_history_limits(retention_days, storage_bytes)?;
        self.budget.retention_days = retention_days;
        self.budget.storage_bytes = storage_bytes;
        self.store.objects.set_capacity(storage_bytes);
        Ok(json!({"ok":true,"retentionDays":retention_days,"storageBytes":storage_bytes}))
    }

    fn line_delta(&self, req: &Value) -> Result<Value> {
        let decode = |side: &str| -> Result<String> {
            let Some(encoded) = optional_string(req, side)? else {
                return Ok(String::new());
            };
            let limit = self.budget.diff_text_bytes;
            if encoded.len() > limit.div_ceil(3).saturating_mul(4) {
                return Err(Error::new(
                    "DIFF_BUDGET",
                    "Text exceeds the line comparison budget",
                ));
            }
            let bytes = STANDARD
                .decode(encoded)
                .map_err(|error| Error::new("INVALID_REQUEST", error.to_string()))?;
            if bytes.len() > limit {
                return Err(Error::new(
                    "DIFF_BUDGET",
                    "Text exceeds the line comparison budget",
                ));
            }
            if bytes.contains(&0) {
                return Err(Error::new(
                    "UNSUPPORTED_TEXT",
                    "Line comparison requires UTF-8 text",
                ));
            }
            String::from_utf8(bytes)
                .map_err(|_| Error::new("UNSUPPORTED_TEXT", "Line comparison requires UTF-8 text"))
        };
        let before = decode("beforeBase64")?;
        let after = decode("afterBase64")?;
        let (added, removed) = diff::logical_line_delta(&before, &after)?;
        Ok(json!({"ok":true,"added":added,"removed":removed}))
    }

    fn freeze(&mut self, workspace: &str, req: &Value) -> Result<Value> {
        let key = string(req, "requestId")?;
        let fingerprint = hash(&serde_json::to_vec(req)?);
        if let Some(response) = self.store.request(workspace, key, Some(&fingerprint))? {
            return Ok(response);
        }
        let files = req
            .get("files")
            .and_then(Value::as_array)
            .ok_or_else(|| Error::new("INVALID_REQUEST", "Missing files"))?;
        if files.len() > self.budget.max_files {
            return Err(Error::new(
                "CAPTURE_BUDGET",
                "File count exceeds the capture budget",
            ));
        }
        let mut before = BTreeMap::new();
        let mut after = BTreeMap::new();
        let mut seen = std::collections::BTreeSet::new();
        let mut total = 0usize;
        let mut gaps = Vec::new();
        if let Some(uncovered) = req.get("gaps") {
            gaps = serde_json::from_value(uncovered.clone())?;
        }
        for file in files {
            let path = valid_path(string(file, "path")?)?;
            if !seen.insert(path) {
                return Err(Error::new(
                    "INVALID_REQUEST",
                    "A file path occurs more than once",
                ));
            }
            if file.get("complete").and_then(Value::as_bool) == Some(false) {
                gaps.push(Gap {
                    path: Some(path.into()),
                    reason: "content_unavailable".into(),
                });
                continue;
            }
            let mode = optional_string(file, "mode")?.unwrap_or("100644");
            let (before_mode, after_mode) = mode.split_once(':').unwrap_or((mode, mode));
            for (side, mode_field, base64_field, common_mode, updates) in [
                (
                    "before",
                    "beforeMode",
                    "beforeBase64",
                    before_mode,
                    &mut before,
                ),
                ("after", "afterMode", "afterBase64", after_mode, &mut after),
            ] {
                let mode = optional_string(file, mode_field)?.unwrap_or(common_mode);
                let Some(bytes) = supplied_bytes(file, side, base64_field)? else {
                    continue;
                };
                if !matches!(mode, "100644" | "100755" | "120000") {
                    return Err(Error::new(
                        "UNSUPPORTED_MODE",
                        format!("Unsupported stored mode {mode}"),
                    ));
                }
                total = total.saturating_add(bytes.len());
                if bytes.len() > self.budget.file_bytes || total > self.budget.capture_bytes {
                    return Err(Error::new(
                        "CAPTURE_BUDGET",
                        format!("Content at {path} exceeds the capture budget"),
                    ));
                }
                updates.insert(
                    path.to_owned(),
                    Some(self.store.objects.file(&bytes, mode, true)?),
                );
            }
        }
        for paths in [&before, &after] {
            for path in paths.keys() {
                if path
                    .match_indices('/')
                    .any(|(index, _)| paths.contains_key(&path[..index]))
                {
                    return Err(Error::new(
                        "INVALID_REQUEST",
                        "A stored file conflicts with a child path",
                    ));
                }
            }
        }
        let base = self.store.objects.update_tree(None, &before, true)?;
        let root = self.store.objects.update_tree(None, &after, true)?;
        let changes = self.store.objects.changes(Some(&base), Some(&root))?;
        let revision = Revision {
            id: id(),
            workspace_id: workspace.into(),
            created_at: timestamp(),
            root_hash: root,
            base_root_hash: Some(base),
            parent_baseline: None,
            initial_path_count: None,
            parent_id: None,
            sequence: 0,
            kind: string(req, "op")?.into(),
            complete: gaps.is_empty()
                && req
                    .get("complete")
                    .or_else(|| req.get("meta").and_then(|meta| meta.get("complete")))
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
            gaps,
            exclude_paths: BTreeSet::new(),
            meta: req.get("meta").cloned().unwrap_or_else(|| json!({})),
        };
        self.store.publish(
            revision,
            changes.into_keys(),
            key,
            &fingerprint,
            Publication::Freeze,
        )
    }

    fn history(&self, workspace: &str, req: &Value) -> Result<Value> {
        let path = optional_string(req, "path")?.map(valid_path).transpose()?;
        let scope = hash(&serde_json::to_vec(&json!(["history", workspace, path]))?);
        let cursor = decode_cursor(req, &scope)?;
        let limit = self.limit(req);
        let (mut rows, boundary) = self.store.history(workspace, path, cursor, limit + 1)?;
        let head_id = self
            .store
            .capture_head(workspace)?
            .map(|head| head.revision);
        let next_cursor = if rows.len() > limit {
            rows.truncate(limit);
            rows.last().map(|(index, _)| encode_cursor(&scope, *index))
        } else {
            None
        };
        Ok(
            json!({"ok":true,"revisions":rows.into_iter().map(|(_, revision)| revision).collect::<Vec<_>>(),"headId":head_id,"nextCursor":next_cursor,"retentionBoundary":boundary}),
        )
    }

    fn diff(&self, workspace: &str, req: &Value) -> Result<Value> {
        let revision = self.store.revision(workspace, string(req, "revisionId")?)?;
        let base_id = optional_string(req, "baseId")?;
        let base_workspace = if base_id.is_some() {
            optional_string(req, "baseWorkspaceId")?.unwrap_or(workspace)
        } else {
            workspace
        };
        let selected_base = base_id.or_else(|| revision.parent_id.as_deref());
        let retained_parent =
            if base_workspace == workspace && selected_base == revision.parent_id.as_deref() {
                revision.parent_baseline.as_ref()
            } else {
                None
            };
        let base_revision = selected_base.filter(|_| retained_parent.is_none())
            .map(|id| self.store.revision(base_workspace, id))
            .transpose()
            .map_err(|error| {
                if base_id.is_none() && error.code == "REVISION_NOT_FOUND" {
                    Error::new("CONTENT_UNAVAILABLE", "The comparison starting version expired before its contents could be retained")
                } else {
                    error
                }
            })?;
        let from = base_revision
            .as_ref()
            .map(|base| base.root_hash.as_str())
            .or_else(|| retained_parent.map(|base| base.root_hash.as_str()))
            .or(revision.base_root_hash.as_deref());
        let to = Some(revision.root_hash.as_str());
        let objects = &self.store.objects;
        let limit = self.budget.diff_text_bytes;
        let complete = revision.complete
            && base_revision.as_ref().is_none_or(|base| base.complete)
            && retained_parent.is_none_or(|base| base.complete);
        let sparse = base_id.is_some()
            && base_revision.as_ref().is_some_and(|base| {
                base.base_root_hash.is_some() || revision.base_root_hash.is_some()
            });
        let common_baseline = sparse
            && base_revision.as_ref().is_some_and(|base| {
                complete
                    && base.base_root_hash.is_some()
                    && revision.base_root_hash.is_some()
                    && base.meta.get("base").is_some()
                    && base.meta.get("base") == revision.meta.get("base")
            });
        let unknown = |path: &str| {
            path_in_set(path, &revision.exclude_paths)
                || base_revision
                    .as_ref()
                    .is_some_and(|base| path_in_set(path, &base.exclude_paths))
                || retained_parent.is_some_and(|base| path_in_set(path, &base.exclude_paths))
                || revision
                    .gaps
                    .iter()
                    .chain(base_revision.iter().flat_map(|base| &base.gaps))
                    .chain(retained_parent.iter().flat_map(|base| &base.gaps))
                    .any(|gap| {
                        gap.path
                            .as_deref()
                            .is_none_or(|prefix| within(path, prefix))
                    })
        };
        if let Some(path) = optional_string(req, "path")? {
            let path = valid_path(path)?;
            if unknown(path) {
                return Err(Error::new(
                    "CONTENT_UNAVAILABLE",
                    "The selected version has a coverage gap at this path",
                ));
            }
            let pair = if sparse {
                compare_sparse_path(
                    objects,
                    base_revision.as_ref().expect("comparison revision"),
                    &revision,
                    path,
                    common_baseline,
                )?
                .ok_or_else(|| {
                    Error::new(
                        "CONTENT_UNAVAILABLE",
                        "The selected revision covers only part of the comparison",
                    )
                })?
            } else {
                (objects.entry(from, path)?, objects.entry(to, path)?)
            };
            if pair.0 == pair.1 {
                return Err(Error::new(
                    "NOT_FOUND",
                    "The selected versions have no change at this path",
                ));
            }
            let mut entry = diff::summary(objects, path, &pair, limit, true)?;
            entry["ok"] = json!(true);
            entry["parentId"] = json!(revision.parent_id);
            entry["gap"] = json!(revision.meta["gap"] == true);
            entry["complete"] = json!(complete && entry["complete"] == true);
            return Ok(entry);
        }
        let scope = hash(&serde_json::to_vec(&json!([
            "diff",
            workspace,
            revision.id,
            base_workspace,
            selected_base
        ]))?);
        let offset = decode_cursor(req, &scope)?
            .or_else(|| req.get("offset").and_then(Value::as_u64))
            .unwrap_or_default() as usize;
        let page = self.limit(req);
        if let Some(count) = revision
            .initial_path_count
            .filter(|_| from.is_none() && complete && revision.gaps.is_empty())
        {
            let (paths, total) = self
                .store
                .initial_paths(workspace, &revision, offset, page)?;
            if total == count {
                let values = objects.page_entries(&revision.root_hash, &paths)?;
                let files = paths
                    .iter()
                    .zip(values)
                    .map(|(path, value)| {
                        diff::summary(objects, path, &(None, Some(value)), limit, false)
                    })
                    .collect::<Result<Vec<_>>>()?;
                let next = offset.saturating_add(files.len());
                let next_cursor = (next < total).then(|| encode_cursor(&scope, next as u64));
                return Ok(
                    json!({"ok":true,"files":files,"total":total,"nextCursor":next_cursor,"complete":true,"gaps":[]}),
                );
            }
        }
        let entries = if sparse {
            sparse_changes(
                objects,
                base_revision.as_ref().expect("comparison revision"),
                &revision,
                common_baseline,
            )?
        } else {
            objects.changes(from, to)?
        };
        let entries = entries
            .into_iter()
            .filter(|(path, _)| !unknown(path))
            .collect::<Vec<_>>();
        let total = entries.len();
        let renames = exact_renames(&entries);
        let files = entries
            .iter()
            .skip(offset)
            .take(page)
            .map(|(path, pair)| {
                let mut file = diff::summary(objects, path, pair, limit, false)?;
                if let Some(previous_path) = renames.get(path.as_str()) {
                    file["renamedFrom"] = json!(previous_path);
                }
                Ok(file)
            })
            .collect::<Result<Vec<_>>>()?;
        let next = offset.saturating_add(page);
        let next_cursor = (next < total).then(|| encode_cursor(&scope, next as u64));
        Ok(
            json!({"ok":true,"files":files,"total":total,"nextCursor":next_cursor,"complete":complete && (!sparse || common_baseline),"gaps":revision.gaps}),
        )
    }

    fn preview(&self, workspace: &str, req: &Value) -> Result<Value> {
        let base = self.store.revision(workspace, string(req, "baseId")?)?;
        let left = self.store.revision(workspace, string(req, "leftId")?)?;
        let right = self.store.revision(workspace, string(req, "rightId")?)?;
        if [&base, &left, &right]
            .iter()
            .any(|revision| revision.base_root_hash.is_some())
        {
            return Err(Error::new(
                "INCOMPLETE_REVISION",
                "Three-way preview requires complete workspace snapshots",
            ));
        }
        if !base.complete || !left.complete || !right.complete {
            return Err(Error::new(
                "INCOMPLETE_REVISION",
                "All input revisions must have complete coverage",
            ));
        }
        let strategy = optional_string(req, "strategy")?.unwrap_or("merge");
        if !matches!(strategy, "merge" | "undo") {
            return Err(Error::new("INVALID_REQUEST", "Unknown preview strategy"));
        }
        let undo = strategy == "undo";
        let objects = &self.store.objects;
        let selected_path = optional_string(req, "path")?.map(valid_path).transpose()?;
        let covered = |path: &str| {
            [&base, &left, &right]
                .iter()
                .all(|revision| !path_in_set(path, &revision.exclude_paths))
        };
        if selected_path.is_some_and(|path| !covered(path)) {
            return Err(Error::new(
                "CONTENT_UNAVAILABLE",
                "The selected version has no coverage at this path",
            ));
        }
        let left_changes = objects.changes(Some(&base.root_hash), Some(&left.root_hash))?;
        let right_changes = objects.changes(Some(&base.root_hash), Some(&right.root_hash))?;
        let mut changes = Vec::new();
        let mut conflicts = Vec::new();
        let mut remaining = self.budget.diff_text_bytes.saturating_mul(4);
        let page_limit = self.limit(req);
        let scope = hash(&serde_json::to_vec(&json!([
            "preview",
            workspace,
            base.id,
            left.id,
            right.id,
            selected_path,
            strategy
        ]))?);
        let offset = decode_cursor(req, &scope)?.unwrap_or_default() as usize;
        let eligible = left_changes
            .into_iter()
            .filter(|(path, _)| {
                covered(path) && selected_path.is_none_or(|selected| selected == path)
            })
            .collect::<Vec<_>>();
        let total = eligible.len();
        let mut next = offset;
        for (path, (base_entry, left_entry)) in eligible.into_iter().skip(offset).take(page_limit) {
            let right_entry = if let Some((_, entry)) = right_changes.get(&path) {
                entry.clone()
            } else {
                base_entry.clone()
            };
            let size = [&base_entry, &left_entry, &right_entry]
                .into_iter()
                .flatten()
                .map(|entry| entry.size)
                .sum::<usize>();
            if next > offset && size > remaining {
                break;
            }
            remaining = remaining.saturating_sub(size);
            next += 1;
            if right_changes.keys().any(|other| {
                other != &path && covered(other) && (within(other, &path) || within(&path, other))
            }) {
                conflicts.push(json!({"path":path,"reason":"PATH_TYPE_CONFLICT"}));
                continue;
            }
            let (change, conflict) = diff::preview_file(
                objects,
                &path,
                base_entry,
                left_entry,
                right_entry,
                self.budget.diff_text_bytes,
                undo,
            )?;
            changes.extend(change);
            conflicts.extend(conflict);
        }
        let next_cursor = (next < total).then(|| encode_cursor(&scope, next as u64));
        Ok(
            json!({"ok":true,"baseId":base.id,"leftId":left.id,"rightId":right.id,"changes":changes,"conflicts":conflicts,"total":total,"nextCursor":next_cursor,"expectedRootHash":right.root_hash}),
        )
    }

    fn reference(&mut self, workspace: &str, req: &Value, op: &str) -> Result<Value> {
        let revision = self.store.revision(workspace, string(req, "revisionId")?)?;
        let reference = string(req, "refId")?;
        let tx = self.store.conn.transaction()?;
        if op == "retain" {
            tx.execute(
                "INSERT OR IGNORE INTO refs VALUES (?, ?, ?)",
                params![workspace, revision.id, reference],
            )?;
        } else {
            tx.execute(
                "DELETE FROM refs WHERE workspace = ? AND revision = ? AND ref = ?",
                params![workspace, revision.id, reference],
            )?;
        }
        if let Some(key) = optional_string(req, "requestId")? {
            tx.execute(
                "DELETE FROM refs WHERE workspace = ? AND revision = ? AND ref = ?",
                params![workspace, revision.id, format!("pending:{key}")],
            )?;
        }
        tx.commit()?;
        Ok(json!({"ok":true}))
    }

    fn limit(&self, req: &Value) -> usize {
        let limit = req
            .get("limit")
            .and_then(Value::as_u64)
            .map_or(self.budget.page_size, |value| value as usize);
        limit.clamp(1, self.budget.max_page_size.max(1))
    }
}

fn supplied_bytes(file: &Value, field: &str, base64_field: &str) -> Result<Option<Vec<u8>>> {
    if let Some(encoded) = optional_string(file, base64_field)? {
        if file.get(field).is_some_and(|value| !value.is_null()) {
            return Err(Error::new(
                "INVALID_REQUEST",
                format!("Specify {field} or {base64_field} only"),
            ));
        }
        return Ok(Some(STANDARD.decode(encoded).map_err(|error| {
            Error::new("INVALID_REQUEST", error.to_string())
        })?));
    }
    Ok(optional_string(file, field)?.map(|text| text.as_bytes().to_vec()))
}

fn string<'a>(req: &'a Value, field: &str) -> Result<&'a str> {
    optional_string(req, field)?
        .filter(|value| !value.is_empty())
        .ok_or_else(|| Error::new("INVALID_REQUEST", format!("Missing {field}")))
}

fn optional_string<'a>(req: &'a Value, field: &str) -> Result<Option<&'a str>> {
    match req.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        _ => Err(Error::new(
            "INVALID_REQUEST",
            format!("{field} must be a string"),
        )),
    }
}

fn valid_path(path: &str) -> Result<&str> {
    if !scope::safe_relative(path) {
        return Err(Error::new(
            "PATH_DENIED",
            "A path falls outside the allowed workspace scope",
        ));
    }
    Ok(path)
}

fn within(path: &str, prefix: &str) -> bool {
    path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

fn path_in_set(path: &str, paths: &BTreeSet<String>) -> bool {
    !paths.is_empty()
        && (paths.contains(path)
            || path
                .match_indices('/')
                .any(|(index, _)| paths.contains(&path[..index])))
}

pub fn history_exclusions(value: Option<&Value>) -> Result<BTreeSet<String>> {
    let Some(value) = value else {
        return Ok(BTreeSet::new());
    };
    let paths = value.as_array().ok_or_else(|| {
        Error::new(
            "INVALID_REQUEST",
            "excludePaths must be a list of relative directories",
        )
    })?;
    paths
        .iter()
        .map(|path| {
            path.as_str()
                .filter(|path| scope::path_syntax(path))
                .map(str::to_owned)
                .ok_or_else(|| {
                    Error::new(
                        "INVALID_REQUEST",
                        "An excluded directory must be relative to the workspace",
                    )
                })
        })
        .collect()
}

fn encode_cursor(scope: &str, next: u64) -> String {
    URL_SAFE_NO_PAD.encode(format!("{scope}:{next}"))
}

fn decode_cursor(req: &Value, scope: &str) -> Result<Option<u64>> {
    let Some(cursor) = optional_string(req, "cursor")? else {
        return Ok(None);
    };
    let parsed = URL_SAFE_NO_PAD
        .decode(cursor)
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok());
    parsed
        .as_deref()
        .and_then(|decoded| decoded.strip_prefix(scope))
        .and_then(|suffix| suffix.strip_prefix(':'))
        .and_then(|value| value.parse().ok())
        .map(Some)
        .ok_or_else(|| Error::new("INVALID_CURSOR", "Cursor is invalid for this query"))
}

fn compare_sparse_path(
    objects: &Objects,
    base: &Revision,
    current: &Revision,
    path: &str,
    common_baseline: bool,
) -> Result<Option<FilePair>> {
    let mut left = objects.entry(Some(&base.root_hash), path)?;
    let mut right = objects.entry(Some(&current.root_hash), path)?;
    let left_original = objects.entry(base.base_root_hash.as_deref(), path)?;
    let right_original = objects.entry(current.base_root_hash.as_deref(), path)?;
    if base.base_root_hash.is_some() && left.is_none() && left_original.is_none() {
        if !common_baseline {
            return Ok(None);
        }
        left = right_original.clone();
    }
    if current.base_root_hash.is_some() && right.is_none() && right_original.is_none() {
        if !common_baseline {
            return Ok(None);
        }
        right = left_original;
    }
    Ok(Some((left, right)))
}

fn sparse_changes(
    objects: &Objects,
    base: &Revision,
    current: &Revision,
    common_baseline: bool,
) -> Result<BTreeMap<String, FilePair>> {
    let from = objects.changes(base.base_root_hash.as_deref(), Some(&base.root_hash))?;
    let to = objects.changes(current.base_root_hash.as_deref(), Some(&current.root_hash))?;
    let mut compared = BTreeMap::new();
    for (path, (before, after)) in &from {
        if let Some((_, next)) = to.get(path) {
            if after != next {
                compared.insert(path.clone(), (after.clone(), next.clone()));
            }
        } else if common_baseline && before != after {
            compared.insert(path.clone(), (after.clone(), before.clone()));
        } else if current.base_root_hash.is_none() && after.is_some() {
            // A full current snapshot without this path proves deletion.
            compared.insert(path.clone(), (after.clone(), None));
        }
    }
    for (path, (before, after)) in to {
        if !from.contains_key(&path) {
            if common_baseline && before != after {
                compared.insert(path, (before, after));
            } else if base.base_root_hash.is_none() && after.is_some() {
                compared.insert(path, (None, after));
            }
        }
    }
    Ok(compared)
}

fn exact_renames(entries: &[(String, FilePair)]) -> BTreeMap<&str, &str> {
    let mut matches = BTreeMap::<&str, (Vec<&str>, Vec<&str>)>::new();
    for (path, (before, after)) in entries {
        if let (Some(before), None) = (before, after) {
            matches.entry(&before.hash).or_default().0.push(path);
        } else if let (None, Some(after)) = (before, after) {
            matches.entry(&after.hash).or_default().1.push(path);
        }
    }
    matches
        .into_values()
        .filter_map(|(from, to)| match (from.as_slice(), to.as_slice()) {
            ([previous], [new]) => Some((*new, *previous)),
            _ => None,
        })
        .collect()
}

#[cfg(test)]
mod priority_tests {
    use super::*;

    #[test]
    fn bg_priority_env_opt_out_values() {
        assert!(bg_priority_enabled_from_env(None));
        assert!(bg_priority_enabled_from_env(Some("")));
        assert!(bg_priority_enabled_from_env(Some("low")));
        assert!(bg_priority_enabled_from_env(Some("1")));
        assert!(!bg_priority_enabled_from_env(Some("normal")));
        assert!(!bg_priority_enabled_from_env(Some("NORMAL")));
        assert!(!bg_priority_enabled_from_env(Some(" off ")));
        assert!(!bg_priority_enabled_from_env(Some("0")));
    }

    #[cfg(target_os = "linux")]
    fn current_thread_nice() -> i32 {
        unsafe {
            *libc::__errno_location() = 0;
            let nice = libc::getpriority(libc::PRIO_PROCESS, 0);
            let errno = *libc::__errno_location();
            assert_eq!(errno, 0, "getpriority failed with errno={errno}");
            nice
        }
    }

    #[test]
    fn lower_background_thread_priority_demotes_spawned_thread_only() {
        #[cfg(target_os = "linux")]
        let parent_before = current_thread_nice();

        let worker_result = std::thread::spawn(|| {
            lower_background_thread_priority();
            // Idempotent when called more than once on the same thread.
            lower_background_thread_priority();
            #[cfg(target_os = "linux")]
            {
                current_thread_nice()
            }
            #[cfg(not(target_os = "linux"))]
            {
                0i32
            }
        })
        .join()
        .expect("background priority worker thread should not panic");

        #[cfg(target_os = "linux")]
        {
            let parent_after = current_thread_nice();
            assert_eq!(
                parent_after, parent_before,
                "parent thread nice must remain unchanged"
            );
            if bg_priority_enabled() {
                assert!(
                    worker_result >= 10,
                    "expected spawned background thread nice >= 10, got {worker_result}"
                );
            }
        }
        #[cfg(not(target_os = "linux"))]
        let _ = worker_result;
    }
}
