use crate::capture::Root;
use crate::diff::{merge_file, FileMerge};
use crate::store::{
    hash, id, now, private_dir, save_request, timestamp, DiffBaseline, FilePair, Objects,
    Publication, Revision, Updates,
};
use crate::{optional_string, string, Engine, Error, Result};
use rusqlite::{params, MAIN_DB};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::{CStr, CString};
use std::fs::{self, File};
use std::io::Write;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Component, Path};
use std::time::{Duration, Instant};

struct GcRevision {
    serial: u64,
    workspace: String,
    sequence: u64,
    in_history: bool,
    expired: bool,
    root: String,
    base: Option<String>,
}

impl Engine {
    pub(crate) fn fork(&mut self, workspace: &str, req: &Value) -> Result<Value> {
        let key = string(req, "requestId")?;
        let fingerprint = hash(&serde_json::to_vec(req)?);
        if let Some(response) = self.store.request(workspace, key, Some(&fingerprint))? {
            return Ok(response);
        }
        let revision = self.store.revision(workspace, string(req, "revisionId")?)?;
        let name = optional_string(req, "name")?;
        let branch_id = id();
        let tx = self.store.conn.transaction()?;
        tx.execute(
            "INSERT INTO forks(id, workspace, revision, name, base_revision) VALUES (?, ?, ?, ?, ?3)",
            params![branch_id, workspace, revision.id, name],
        )?;
        let response = json!({"ok":true,"branch":{"id":branch_id,"revisionId":revision.id,"name":name,"rootHash":revision.root_hash}});
        save_request(
            &tx,
            workspace,
            key,
            &fingerprint,
            &response,
            Some(&revision.id),
        )?;
        tx.commit()?;
        Ok(response)
    }

    pub(crate) fn compose(&mut self, workspace: &str, req: &Value) -> Result<Value> {
        let key = string(req, "requestId")?;
        let fingerprint = hash(&serde_json::to_vec(req)?);
        if let Some(response) = self.store.request(workspace, key, Some(&fingerprint))? {
            return Ok(response);
        }
        let base = self.store.revision(workspace, string(req, "baseId")?)?;
        let left = self.store.revision(workspace, string(req, "leftId")?)?;
        let right = self.store.revision(workspace, string(req, "rightId")?)?;
        let name = optional_string(req, "name")?;
        if [&base, &left, &right].iter().any(|revision| {
            !revision.complete
                || revision.base_root_hash.is_some()
                || !revision.exclude_paths.is_empty()
        }) {
            return Err(Error::new(
                "INCOMPLETE_REVISION",
                "Composition requires complete workspace snapshots",
            ));
        }
        if !self.store.descends_from(workspace, &left.id, &base.id)?
            || !self.store.descends_from(workspace, &right.id, &base.id)?
        {
            return Err(Error::new(
                "NO_COMMON_BASE",
                "Both snapshots must descend from the selected starting version",
            ));
        }
        let objects = &self.store.objects;
        let left_changes = objects.changes(Some(&base.root_hash), Some(&left.root_hash))?;
        let right_changes = objects.changes(Some(&base.root_hash), Some(&right.root_hash))?;
        if left_changes.len().saturating_add(right_changes.len()) > self.budget.max_files {
            return Err(Error::new(
                "CAPTURE_BUDGET",
                "Too many changed files to compose",
            ));
        }
        let mut updates = Updates::new();
        let mut conflicts = Vec::new();
        let mut total = 0;
        let mut bytes = 0usize;
        for (path, (before, their)) in &left_changes {
            let ours = right_changes
                .get(path)
                .map(|(_, after)| after)
                .unwrap_or(before);
            if their == ours {
                continue;
            }
            let merged = if related_change(path, &left_changes, &right_changes) {
                FileMerge::Conflict("PATH_TYPE_CONFLICT")
            } else {
                merge_file(
                    objects,
                    before.as_ref(),
                    their.as_ref(),
                    ours.as_ref(),
                    self.budget.diff_text_bytes,
                    false,
                )?
            };
            match merged {
                FileMerge::Unchanged => {}
                FileMerge::TakeLeft => {
                    updates.insert(path.clone(), their.clone());
                }
                FileMerge::Text { body, mode } => {
                    bytes = bytes.saturating_add(body.len());
                    if body.len() > self.budget.file_bytes || bytes > self.budget.capture_bytes {
                        return Err(Error::new(
                            "CAPTURE_BUDGET",
                            "Merged content exceeds the composition budget",
                        ));
                    }
                    updates.insert(
                        path.clone(),
                        Some(objects.file(body.as_bytes(), &mode, true)?),
                    );
                }
                FileMerge::Conflict(reason) => {
                    total += 1;
                    if conflicts.len() < self.budget.max_page_size {
                        conflicts.push(json!({"path":path,"reason":reason}));
                    }
                }
            }
        }
        if total > 0 {
            let response = json!({"ok":true,"branch":null,"conflicts":conflicts,"total":total});
            let tx = self.store.conn.transaction()?;
            save_request(&tx, workspace, key, &fingerprint, &response, None)?;
            tx.commit()?;
            return Ok(response);
        }
        let root = objects.update_tree(Some(&right.root_hash), &updates, true)?;
        let branch = id();
        let revision = Revision {
            id: id(),
            workspace_id: workspace.into(),
            created_at: timestamp(),
            root_hash: root,
            base_root_hash: None,
            parent_baseline: Some(DiffBaseline::from(&right)),
            initial_path_count: None,
            parent_id: Some(right.id.clone()),
            sequence: 0,
            kind: "compose".into(),
            complete: true,
            gaps: Vec::new(),
            exclude_paths: Default::default(),
            meta: json!({"branchId":branch,"baseId":base.id,"leftId":left.id,"rightId":right.id}),
        };
        self.store.publish(
            revision,
            updates.into_keys(),
            key,
            &fingerprint,
            Publication::Compose {
                branch: &branch,
                base: &base.id,
                name,
            },
        )
    }

    /// Node authorizes the configured project directory. Publish only a newly allocated child.
    /// Unlike an internal fork, this directory belongs to the user even after an interrupted write.
    pub(crate) fn export_project(&self, workspace: &str, req: &Value) -> Result<Value> {
        let version = self.store.revision(workspace, string(req, "revisionId")?)?;
        if version.kind != "capture" || !version.complete || version.base_root_hash.is_some() {
            return Err(Error::new(
                "INCOMPLETE_REVISION",
                "A complete project snapshot is required",
            ));
        }
        let destination = Path::new(string(req, "destination")?);
        let invalid = || {
            Error::new(
                "PATH_DENIED",
                "Expected a new directory outside application state and the source project",
            )
        };
        let parent = destination
            .parent()
            .filter(|dir| dir.is_absolute())
            .ok_or_else(invalid)?;
        let leaf = destination
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(invalid)?;
        let source = self.store.capture_head(workspace)?.ok_or_else(invalid)?;
        if parent != fs::canonicalize(parent)?
            || !crate::scope::safe_relative(leaf)
            || destination != parent.join(leaf)
            || destination.starts_with(&self.state_dir)
            || destination.starts_with(Path::new(&source.root))
        {
            return Err(invalid());
        }
        let container = self.checked_root(parent.to_str().ok_or_else(invalid)?)?;
        let leaf_name = CString::new(leaf).map_err(|_| invalid())?;
        let allocated = make_directory(container.dir(), &leaf_name)?;
        container.verify()?;
        if fs::canonicalize(destination)? != destination {
            return Err(invalid());
        }
        let root = self.checked_root(string(req, "destination")?)?;
        use std::os::unix::fs::MetadataExt;
        let identity = allocated.metadata()?;
        if root.inode != identity.ino().to_string() || root.device != identity.dev().to_string() {
            return Err(invalid());
        }
        materialize_tree(&self.store.objects, &version.root_hash, destination, &root)?;
        container.dir().sync_all()?;
        container.verify()?;
        root.verify()?;
        Ok(
            json!({"ok":true, "root":destination, "revisionId":version.id, "rootHash":version.root_hash}),
        )
    }

    pub(crate) fn materialize(&mut self, workspace: &str, req: &Value) -> Result<Value> {
        let key = string(req, "requestId")?;
        let fingerprint = hash(&serde_json::to_vec(req)?);
        let branch = string(req, "branchId")?;
        let fork = self.store.fork_record(workspace, branch)?;
        let revision = self.store.revision(workspace, &fork.revision)?;
        if !revision.complete || revision.base_root_hash.is_some() {
            return Err(Error::new(
                "INCOMPLETE_REVISION",
                "Materialization requires a complete workspace snapshot",
            ));
        }
        let previous = self.store.request(workspace, key, Some(&fingerprint))?;
        let materializations = self.store.dir.join("materialized");
        private_dir(&materializations)?;
        let root = materializations.join(branch);
        if let Some(saved) = fork.root.as_ref() {
            if Path::new(saved) != root
                || !fs::symlink_metadata(&root).is_ok_and(|metadata| metadata.is_dir())
            {
                return Err(Error::new(
                    "MATERIALIZATION_UNAVAILABLE",
                    "The materialized directory is unavailable",
                ));
            }
        } else {
            // The path is only returned after the transaction commits. An
            // unregistered directory can only be left by interrupted staging.
            remove_directory(&root)?;
            let staged = materializations.join(format!(".tmp-{}", id()));
            let result = (|| -> Result<()> {
                private_dir(&staged)?;
                materialize_tree(
                    &self.store.objects,
                    &revision.root_hash,
                    &staged,
                    &Root::open(staged.clone())?,
                )?;
                fs::rename(&staged, &root)?;
                File::open(&materializations)?.sync_all()?;
                Ok(())
            })();
            if result.is_err() {
                let _ = remove_directory(&staged);
            }
            result?;
        }
        let identity = if fork.device.is_some() || fork.inode.is_some() {
            self.checked_fork_root(
                branch,
                fork.root.as_deref(),
                fork.device.as_deref(),
                fork.inode.as_deref(),
            )?
        } else {
            Root::open(root.clone())?
        };
        let tx = self.store.conn.transaction()?;
        tx.execute(
            "UPDATE forks SET root = ?, device = ?, inode = ?, base_revision = coalesce(base_revision, revision) WHERE workspace = ? AND id = ?",
            params![
                root.to_string_lossy(),
                identity.device,
                identity.inode,
                workspace,
                branch
            ],
        )?;
        if let Some(response) = previous {
            tx.commit()?;
            return Ok(response);
        }
        let response = json!({"ok":true,"root":root,"branchId":branch,"revisionId":revision.id});
        save_request(
            &tx,
            workspace,
            key,
            &fingerprint,
            &response,
            Some(&revision.id),
        )?;
        tx.commit()?;
        Ok(response)
    }

    pub(crate) fn drop_fork(&mut self, workspace: &str, req: &Value) -> Result<Value> {
        let branch = string(req, "branchId")?;
        let record = match self.store.fork_record(workspace, branch) {
            Err(error) if error.code == "FORK_NOT_FOUND" => return Ok(json!({"ok":true})),
            record => record?,
        };
        if let Some(root) = record.root.as_deref() {
            if req.get("discard").and_then(Value::as_bool) != Some(true) {
                return Err(Error::new(
                    "DISCARD_REQUIRED",
                    "The isolated directory may contain changes from its executor",
                ));
            }
            let expected = self.store.dir.join("materialized").join(branch);
            if Path::new(root) != expected {
                return Err(Error::new(
                    "PATH_DENIED",
                    "The isolated directory does not belong to the version store",
                ));
            }
            match fs::symlink_metadata(&expected) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                info => {
                    info?;
                    self.checked_fork_root(
                        branch,
                        Some(root),
                        record.device.as_deref(),
                        record.inode.as_deref(),
                    )?;
                    remove_directory(&expected)?;
                }
            }
        }
        self.store.conn.execute(
            "DELETE FROM forks WHERE workspace = ? AND id = ?",
            params![workspace, branch],
        )?;
        Ok(json!({"ok":true}))
    }

    pub(crate) fn verify(&self, workspace: &str) -> Result<Value> {
        let mut stmt = self
            .store
            .conn
            .prepare("SELECT id, root, base_root FROM revisions WHERE workspace = ?")?;
        let records = stmt.query_map([workspace], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })?;
        let mut unavailable = Vec::new();
        let mut checked = 0;
        let mut marked = HashSet::new();
        let mut trees = HashSet::new();
        for record in records {
            let (id, root, base) = record?;
            let result = self
                .store
                .objects
                .mark_tree(&root, &mut marked, &mut trees, true)
                .and_then(|_| match base {
                    Some(base) => {
                        self.store
                            .objects
                            .mark_tree(&base, &mut marked, &mut trees, true)
                    }
                    None => Ok(()),
                });
            if let Err(error) = result {
                unavailable.push(json!({"revisionId":id,"code":error.code,"error":error.message}));
            }
            checked += 1;
        }
        Ok(json!({"ok":true,"checked":checked,"unavailable":unavailable}))
    }

    pub(crate) fn backup(&self, workspace: &str, req: &Value) -> Result<Value> {
        let token = string(req, "holdToken")?;
        if !self
            .gc_holds
            .get(token)
            .is_some_and(|(owner, expiry)| owner == workspace && Instant::now() < *expiry)
        {
            return Err(Error::new(
                "GC_HOLD_EXPIRED",
                "Acquire a current Changes backup hold before exporting",
            ));
        }
        let target = Path::new(string(req, "destination")?);
        if !target.is_absolute()
            || !matches!(target.components().next_back(), Some(Component::Normal(_)))
        {
            return Err(Error::new(
                "PATH_DENIED",
                "Backup destination must be an absolute directory path",
            ));
        }
        let parent = fs::canonicalize(target.parent().expect("parent of absolute destination"))?;
        if parent.starts_with(&self.store.dir) {
            return Err(Error::new(
                "PATH_DENIED",
                "Backup destination is inside the live Changes store",
            ));
        }
        let output = parent.join(target.file_name().expect("validated destination name"));
        let marked = self.mark_all()?;
        fs::DirBuilder::new().mode(0o700).create(&output)?;
        let stage = output.join(format!(".tmp-{}", id()));
        let published = output.join("changes");
        let objects = marked.len();
        let result = (|| -> Result<()> {
            private_dir(&stage)?;
            self.store
                .conn
                .backup(MAIN_DB, stage.join("history.sqlite"), None)?;
            // Backups contain the saved branch version, never an uncommitted execution directory.
            // Re-materialize under the restored state directory, without trusting the old root or inode.
            let exported = rusqlite::Connection::open(stage.join("history.sqlite"))?;
            exported.execute(
                "UPDATE forks SET root = NULL, device = NULL, inode = NULL WHERE root IS NOT NULL",
                [],
            )?;
            exported.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
            drop(exported);
            let database = File::open(stage.join("history.sqlite"))?;
            database.set_permissions(fs::Permissions::from_mode(0o600))?;
            database.sync_all()?;
            self.store.objects.export(marked, &stage.join("objects"))?;
            File::open(&stage)?.sync_all()?;
            fs::rename(&stage, &published)?;
            File::open(&output)?.sync_all()?;
            File::open(parent)?.sync_all()?;
            Ok(())
        })();
        if result.is_err() {
            let _ = remove_directory(&stage);
            let _ = remove_directory(&published);
            let _ = fs::remove_dir(&output);
        }
        result?;
        Ok(
            json!({"ok":true,"destination":output,"objects":objects,"formatVersion":self.store.format_version()}),
        )
    }

    pub(crate) fn hold_gc(&mut self, workspace: &str, req: &Value) -> Result<Value> {
        self.gc_held();
        let limit = self.budget.backup_hold_ms.clamp(1, 300_000);
        let duration = req
            .get("ttlMs")
            .and_then(Value::as_u64)
            .unwrap_or(limit)
            .clamp(1, limit);
        let token = id();
        let expires = Instant::now() + Duration::from_millis(duration);
        self.gc_holds
            .insert(token.clone(), (workspace.into(), expires));
        Ok(json!({"ok":true,"token":token,"expiresInMs":duration}))
    }

    pub(crate) fn release_gc(&mut self, workspace: &str, req: &Value) -> Result<Value> {
        let token = string(req, "token")?;
        if self
            .gc_holds
            .get(token)
            .is_some_and(|(owner, _)| owner == workspace)
        {
            self.gc_holds.remove(token);
        }
        self.gc_held();
        Ok(json!({"ok":true}))
    }

    pub(crate) fn gc_held(&mut self) -> bool {
        let now = Instant::now();
        self.gc_holds.retain(|_, (_, expiry)| now < *expiry);
        !self.gc_holds.is_empty()
    }

    pub(crate) fn gc(&mut self) -> Result<Value> {
        if self.gc_held() {
            return Err(Error::new(
                "GC_HELD",
                "Changes backup is holding garbage collection",
            ));
        }
        self.collect(self.budget.storage_bytes)
    }

    pub(crate) fn collect(&mut self, storage_target: u64) -> Result<Value> {
        let cutoff = now().saturating_sub(
            self.budget
                .retention_days
                .saturating_mul(24 * 60 * 60 * 1000),
        );
        let candidates = self.store.objects.all()?;
        let physical = candidates.iter().map(|(_, _, bytes)| *bytes).sum::<u64>();
        let over_budget = physical > storage_target;
        let batch = self.budget.max_page_size.max(1);
        let mut revisions = Vec::new();
        let mut later = HashSet::new();
        {
            let mut select = self.store.conn.prepare(
                "SELECT r.serial, r.workspace, r.sequence, json_extract(r.record, '$.kind') <> 'test',
                        r.created < ?1, r.root, r.base_root FROM revisions r
                 WHERE (r.created < ?1 OR ?2)
                   AND NOT EXISTS (SELECT 1 FROM refs WHERE workspace = r.workspace AND revision = r.id)
                   AND NOT EXISTS (SELECT 1 FROM capture_heads WHERE workspace = r.workspace AND revision = r.id)
                   AND NOT EXISTS (SELECT 1 FROM forks WHERE workspace = r.workspace AND (revision = r.id OR base_revision = r.id))
                   AND r.serial IS NOT (SELECT serial FROM revisions WHERE workspace = r.workspace
                                       AND json_extract(record, '$.kind') <> 'test' ORDER BY serial DESC LIMIT 1)
                 ORDER BY r.serial LIMIT CASE WHEN ?2 THEN -1 ELSE ?3 END",
            )?;
            let mut rows = select.query(params![cutoff, over_budget, batch])?;
            while let Some(row) = rows.next()? {
                let serial = row.get(0)?;
                if revisions.len() == batch {
                    later.insert(serial);
                    continue;
                }
                revisions.push(GcRevision {
                    serial,
                    workspace: row.get(1)?,
                    sequence: row.get(2)?,
                    in_history: row.get(3)?,
                    expired: row.get(4)?,
                    root: row.get(5)?,
                    base: row.get(6)?,
                });
            }
        }
        let mut considered: HashSet<_> = revisions.iter().map(|revision| revision.serial).collect();
        considered.extend(&later);
        let roots = self.store.roots()?;
        let mut marked = HashSet::new();
        let mut trees = HashSet::new();
        for (serial, root, base) in &roots {
            if !considered.contains(serial) {
                self.mark_roots(root, base.as_deref(), &mut marked, &mut trees)?;
            }
        }
        // Later pages can own the only reclaimable bytes (including this
        // page's trees used as baselines). Keep them live during this batch.
        let protected = marked.len();
        if !later.is_empty() {
            for (serial, root, base) in &roots {
                if later.contains(serial) {
                    self.mark_roots(root, base.as_deref(), &mut marked, &mut trees)?;
                }
            }
        }
        let reclaimable_later = marked.len() > protected;
        let mut owners = HashMap::new();
        let mut through = 0;
        if over_budget {
            // Assign each shared object to its newest candidate. Removing earlier
            // metadata can only free the object once that owner also expires.
            let mut found = HashSet::new();
            for (index, revision) in revisions
                .iter()
                .enumerate()
                .rev()
                .filter(|(_, r)| !r.expired)
            {
                self.mark_roots(
                    &revision.root,
                    revision.base.as_deref(),
                    &mut found,
                    &mut trees,
                )?;
                for digest in found.drain().filter(|digest| !marked.contains(digest)) {
                    owners.entry(digest).or_insert(index);
                }
            }
            let mut retained = 0u64;
            let mut releasable = vec![0; revisions.len()];
            for (digest, _, bytes) in &candidates {
                if let Some(&owner) = owners.get(digest) {
                    releasable[owner] += bytes;
                    retained += bytes;
                } else if marked.contains(digest) {
                    retained += bytes;
                }
            }
            // Orphans and expired revisions already count towards the available
            // space. Keep history when deleting it would release no more bytes.
            for (index, bytes) in releasable.into_iter().enumerate() {
                if retained <= storage_target {
                    break;
                }
                if bytes != 0 {
                    retained -= bytes;
                    through = index + 1;
                }
            }
            if retained > storage_target && reclaimable_later {
                through = revisions.len();
            }
        }
        let tx = self.store.conn.transaction()?;
        let mut removed = 0;
        for (index, revision) in revisions.iter().enumerate() {
            if !revision.expired && index >= through {
                continue;
            }
            tx.execute("DELETE FROM revisions WHERE serial = ?", [revision.serial])?;
            if revision.in_history {
                tx.execute(
                    "INSERT INTO gc_boundaries VALUES (?, ?) ON CONFLICT(workspace) DO UPDATE SET through = max(through, excluded.through)",
                    params![revision.workspace, revision.sequence],
                )?;
            }
            removed += 1;
        }
        tx.commit()?;
        let mut objects = 0;
        let mut released = 0;
        for (digest, path, bytes) in candidates
            .into_iter()
            .filter(|(digest, _, _)| {
                !marked.contains(digest) && owners.get(digest).is_none_or(|owner| *owner < through)
            })
            .take(batch)
        {
            self.store.objects.remove(&digest, &path, bytes)?;
            objects += 1;
            released += bytes;
        }
        Ok(
            json!({"ok":true,"revisions":removed,"objects":objects,"bytesReleased":released,"more":removed == batch || objects == batch}),
        )
    }

    fn mark_all(&self) -> Result<HashSet<String>> {
        let mut marked = HashSet::new();
        let mut trees = HashSet::new();
        for (_, root, base) in self.store.roots()? {
            self.mark_roots(&root, base.as_deref(), &mut marked, &mut trees)?;
        }
        Ok(marked)
    }

    fn mark_roots(
        &self,
        root: &str,
        base: Option<&str>,
        marked: &mut HashSet<String>,
        trees: &mut HashSet<String>,
    ) -> Result<()> {
        self.store.objects.mark_tree(root, marked, trees, false)?;
        if let Some(base) = base {
            self.store.objects.mark_tree(base, marked, trees, false)?;
        }
        Ok(())
    }
}

fn related_change(
    path: &str,
    left: &BTreeMap<String, FilePair>,
    right: &BTreeMap<String, FilePair>,
) -> bool {
    let different = |other: &str| {
        right
            .get(other)
            .is_some_and(|right_pair| left.get(other) != Some(right_pair))
    };
    let parents = path
        .match_indices('/')
        .any(|(index, _)| different(&path[..index]));
    let prefix = format!("{path}/");
    parents
        || right
            .range(prefix.clone()..)
            .take_while(|(other, _)| other.starts_with(&prefix))
            .any(|(other, _)| different(other))
}

fn remove_directory(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(info) if info.is_dir() => Ok(fs::remove_dir_all(path)?),
        Ok(_) => Err(Error::new("PATH_DENIED", "Expected a regular directory")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn make_directory(parent: &File, name: &CStr) -> Result<File> {
    if unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o700) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(crate::scope::open_at(
        parent,
        name,
        libc::O_RDONLY | libc::O_DIRECTORY,
    )?)
}

// Keep all writes relative to verified directory descriptors, even if the configured
// parent is moved or replaced during a large export. Never follow a destination link.
fn write_directory(
    objects: &Objects,
    tree: &str,
    dir: &File,
    prefix: &str,
    files: &BTreeMap<String, FilePair>,
) -> Result<()> {
    for (name, entry) in objects.read_tree(tree)? {
        let relative = format!("{prefix}{name}");
        crate::valid_path(&relative)?;
        let name =
            CString::new(name).map_err(|_| Error::new("PATH_DENIED", "Invalid file name"))?;
        if entry.is_dir() {
            let child = make_directory(dir, &name)?;
            write_directory(objects, &entry.hash, &child, &format!("{relative}/"), files)?;
            continue;
        }
        let bytes = objects.read(&entry.hash)?;
        match entry.mode.as_str() {
            "100644" | "100755" => {
                let mode: libc::c_uint = if entry.mode == "100755" { 0o700 } else { 0o600 };
                let fd = unsafe {
                    libc::openat(
                        dir.as_raw_fd(),
                        name.as_ptr(),
                        libc::O_WRONLY
                            | libc::O_CREAT
                            | libc::O_EXCL
                            | libc::O_NOFOLLOW
                            | libc::O_CLOEXEC,
                        mode,
                    )
                };
                if fd < 0 {
                    return Err(std::io::Error::last_os_error().into());
                }
                let mut file = unsafe { File::from_raw_fd(fd) };
                file.write_all(&bytes)?;
                file.sync_all()?;
            }
            "120000" => {
                let value = std::str::from_utf8(&bytes).map_err(|_| {
                    Error::new("UNSUPPORTED_LINK", "Symbolic link target is not UTF-8")
                })?;
                validate_link(&relative, value, files)?;
                let target = CString::new(value)
                    .map_err(|_| Error::new("UNSUPPORTED_LINK", "Invalid target"))?;
                if unsafe { libc::symlinkat(target.as_ptr(), dir.as_raw_fd(), name.as_ptr()) } != 0
                {
                    return Err(std::io::Error::last_os_error().into());
                }
            }
            _ => {
                return Err(Error::new(
                    "UNSUPPORTED_MODE",
                    "Snapshot contains an unsupported file mode",
                ))
            }
        }
    }
    dir.sync_all()?;
    Ok(())
}

fn materialize_tree(
    objects: &Objects,
    root: &str,
    destination: &Path,
    allocated: &Root,
) -> Result<()> {
    let files = objects.changes(None, Some(root))?;
    write_directory(objects, root, allocated.dir(), "", &files)?;
    allocated.verify()?;
    let mut verified = 0;
    verify_materialized_paths(destination, destination, &files, &mut verified)?;
    if verified != files.len() {
        return Err(Error::new(
            "PATH_COLLISION",
            "The destination filesystem does not preserve all stored path names",
        ));
    }
    // Verify exactly the saved entries. Ignore rules inherited from a different parent
    // must neither hide a changed export nor reject an intact copy.
    for (path, (_, entry)) in files {
        let Some(entry) = entry else { continue };
        let (bytes, mode) = allocated.read(&path, entry.size)?;
        if mode != entry.mode || hash(&bytes) != entry.hash {
            return Err(Error::new(
                "FILE_CHANGED",
                "The copy differs from the selected revision",
            ));
        }
    }
    allocated.verify()
}

fn verify_materialized_paths(
    root: &Path,
    directory: &Path,
    files: &std::collections::BTreeMap<String, crate::store::FilePair>,
    verified: &mut usize,
) -> Result<()> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            verify_materialized_paths(root, &path, files, verified)?;
        } else {
            let relative = path.strip_prefix(root).ok().and_then(Path::to_str);
            if relative.is_none_or(|relative| !files.contains_key(relative)) {
                return Err(Error::new(
                    "PATH_COLLISION",
                    "The destination filesystem changed a stored path name",
                ));
            }
            *verified += 1;
        }
    }
    Ok(())
}

fn validate_link(
    path: &str,
    value: &str,
    files: &std::collections::BTreeMap<
        String,
        (Option<crate::store::Entry>, Option<crate::store::Entry>),
    >,
) -> Result<()> {
    let denied = || {
        Error::new("UNSUPPORTED_LINK", "Symbolic link target is outside the materialized tree or follows another symbolic link")
    };
    let mut target = Path::new(path)
        .parent()
        .unwrap_or_else(|| Path::new(""))
        .to_owned();
    let mut saw_normal = false;
    for component in Path::new(value).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir if !saw_normal && target.pop() => {}
            Component::Normal(name) => {
                saw_normal = true;
                target.push(name);
                let candidate = target.to_str().ok_or_else(denied)?;
                if !crate::scope::safe_relative(candidate)
                    || files
                        .get(candidate)
                        .and_then(|(_, entry)| entry.as_ref())
                        .is_some_and(|entry| entry.mode == "120000")
                {
                    return Err(denied());
                }
            }
            _ => return Err(denied()),
        }
    }
    if value.is_empty() {
        return Err(denied());
    }
    Ok(())
}
