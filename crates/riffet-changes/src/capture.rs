use crate::scope::open_at;
use crate::store::{
    hash, id, save_request, timestamp, CaptureHead, DiffBaseline, Gap, Publication, Revision,
    Updates,
};
use crate::{
    history_exclusions, optional_string, path_in_set, string, valid_path, within, Engine, Error,
    Result,
};
use ignore::{DirEntry, WalkBuilder};
use rusqlite::params;
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::ffi::{CStr, CString};
use std::fs::{self, File, Metadata};
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

impl Engine {
    pub(crate) fn open_workspace(&self, workspace: &str, req: &Value) -> Result<Value> {
        let root = self.checked_root(string(req, "root")?)?;
        let head = self.store.capture_head(workspace)?;
        if let Some(head) = &head {
            root.verify_head(head)?;
        }
        let mut scope_changed = false;
        if let Some(paths) = req.get("excludePaths") {
            let expected = history_exclusions(Some(paths))?;
            if let Some(head) = &head {
                scope_changed = self
                    .store
                    .revision(workspace, &head.revision)?
                    .exclude_paths
                    != expected;
            }
        }
        Ok(json!({
            "ok":true,"workspaceId":workspace,"root":root.path,"generation":[root.device,root.inode],
            "revisionId":head.as_ref().map(|head| &head.revision),
            "scopeChanged":scope_changed,
            "cursor":head.as_ref().filter(|_| !scope_changed).and_then(|head| head.cursor.as_ref()).and_then(|cursor| serde_json::from_str::<Value>(cursor).ok()),
        }))
    }

    pub(crate) fn capture(&mut self, workspace: &str, req: &Value) -> Result<Value> {
        self.capture_for(workspace, req, None)
    }

    pub(crate) fn capture_fork(&mut self, workspace: &str, req: &Value) -> Result<Value> {
        let branch = string(req, "branchId")?;
        if req.get("root").is_some()
            || req.get("paths").is_some()
            || req.get("indexCursor").is_some()
            || req.get("cursor").is_some()
        {
            return Err(Error::new(
                "INVALID_REQUEST",
                "Fork capture scans its registered materialized directory",
            ));
        }
        self.capture_for(workspace, req, Some(branch))
    }

    fn capture_for(&mut self, workspace: &str, req: &Value, branch: Option<&str>) -> Result<Value> {
        let fork = branch
            .map(|branch| self.store.fork_record(workspace, branch))
            .transpose()?;
        // Watch notifications have no external caller to retry them. The index cursor is
        // committed with the root and is the only acknowledgement needed on reconnect.
        let (key, fingerprint) = if req["op"] == "observe_index" {
            ("", String::new())
        } else {
            let key = string(req, "requestId")?;
            let fingerprint = hash(&serde_json::to_vec(req)?);
            if let Some(response) = self.store.request(workspace, key, Some(&fingerprint))? {
                return Ok(response);
            }
            (key, fingerprint)
        };
        let (root, head) = if let Some(fork) = fork {
            let root = self.checked_fork_root(
                branch.expect("fork branch"),
                fork.root.as_deref(),
                fork.device.as_deref(),
                fork.inode.as_deref(),
            )?;
            let previous = CaptureHead {
                revision: fork.revision,
                root: root.path.to_string_lossy().into_owned(),
                device: root.device.clone(),
                inode: root.inode.clone(),
                cursor: None,
            };
            (root, Some(previous))
        } else {
            (
                self.checked_root(string(req, "root")?)?,
                self.store.capture_head(workspace)?,
            )
        };
        if let Some(head) = &head {
            root.verify_head(head)?;
        }
        let parent = head
            .as_ref()
            .map(|head| self.store.revision(workspace, &head.revision))
            .transpose()?;
        let expected_parent = optional_string(req, "expectedParent")?;
        if req.get("expectedParent").is_some()
            && expected_parent != parent.as_ref().map(|revision| revision.id.as_str())
        {
            return Err(Error::new(
                "STALE_PARENT",
                "The workspace has already published a different capture parent",
            ));
        }
        let exclude_paths = if req["op"] == "observe_index" {
            history_exclusions(req.get("excludePaths"))?
        } else {
            BTreeSet::new()
        };
        let scope_changed = parent
            .as_ref()
            .is_some_and(|revision| revision.exclude_paths != exclude_paths);
        let paths = capture_paths(req, &exclude_paths)?;
        let incremental = !scope_changed
            && parent.as_ref().is_some_and(|revision| revision.complete)
            && paths.as_ref().is_some_and(|paths| {
                !paths.iter().any(|path| {
                    path.rsplit('/')
                        .next()
                        .is_some_and(|name| matches!(name, ".gitignore" | ".ignore"))
                })
            });
        let wanted = if incremental { paths } else { None };
        let mut gaps = req
            .get("gaps")
            .map(|gaps| serde_json::from_value::<Vec<Gap>>(gaps.clone()))
            .transpose()?
            .unwrap_or_default();
        let cursor = req
            .get("indexCursor")
            .or_else(|| req.get("cursor"))
            .map(Value::to_string)
            .or_else(|| {
                head.as_ref()
                    .filter(|_| !scope_changed)
                    .and_then(|head| head.cursor.clone())
            });
        let previous_root = parent.as_ref().map(|revision| revision.root_hash.as_str());
        let (updates, observed_gaps) =
            self.observe(&root, wanted.as_ref(), &exclude_paths, true)?;
        gaps.extend(observed_gaps);
        let unchanged_legacy =
            if !incremental && self.store.format_version() < crate::FORMAT_VERSION {
                if let Some(root) = previous_root {
                    (self.store.objects.measure_tree(root, &updates)? == root).then_some(root)
                } else {
                    None
                }
            } else {
                None
            };
        let candidate = match unchanged_legacy {
            Some(root) => root.to_owned(),
            None => self.store.objects.update_tree(
                if incremental { previous_root } else { None },
                &updates,
                true,
            )?,
        };
        let complete = gaps.is_empty();
        let mut meta = req.get("meta").cloned().unwrap_or_else(|| json!({}));
        if let Some(branch) = branch {
            let fields = meta.as_object_mut().ok_or_else(|| {
                Error::new("INVALID_REQUEST", "Fork capture metadata must be an object")
            })?;
            fields.insert("branchId".into(), json!(branch));
        }
        if let Some(parent) = parent.as_ref().filter(|parent| {
            !scope_changed
                && complete
                && parent.complete
                && parent.root_hash == candidate
                && (parent.meta == meta || wanted.as_ref().is_some_and(BTreeSet::is_empty))
        }) {
            let tx = self.store.conn.transaction()?;
            let mut response = json!({"ok":true,"revision":parent,"reused":true,"cursor":cursor.as_ref().and_then(|cursor| serde_json::from_str::<Value>(cursor).ok())});
            if let Some(branch) = branch {
                response["branchId"] = json!(branch);
            } else {
                tx.execute(
                    "UPDATE capture_heads SET cursor = ? WHERE workspace = ?",
                    params![cursor, workspace],
                )?;
            }
            save_request(
                &tx,
                workspace,
                key,
                &fingerprint,
                &response,
                Some(&parent.id),
            )?;
            tx.commit()?;
            return Ok(response);
        }
        let changes = self
            .store
            .objects
            .changes(previous_root, Some(&candidate))?;
        let revision_id = id();
        let next = CaptureHead {
            revision: revision_id.clone(),
            root: root.path.to_string_lossy().into_owned(),
            device: root.device,
            inode: root.inode,
            cursor,
        };
        let mut revision = Revision {
            id: revision_id,
            workspace_id: workspace.to_owned(),
            created_at: timestamp(),
            root_hash: candidate,
            base_root_hash: None,
            parent_baseline: parent.as_ref().map(DiffBaseline::from),
            initial_path_count: None,
            parent_id: parent.map(|revision| revision.id),
            sequence: 0,
            kind: if branch.is_some() {
                "capture_fork"
            } else {
                "capture"
            }
            .into(),
            complete,
            gaps,
            exclude_paths,
            meta,
        };
        // A scope change establishes coverage. It does not record edits for a path
        // that either side of the comparison could not observe.
        let indexed = changes.into_keys().filter(|path| {
            !path_in_set(path, &revision.exclude_paths)
                && !revision
                    .parent_baseline
                    .as_ref()
                    .is_some_and(|base| path_in_set(path, &base.exclude_paths))
                && !revision.gaps.iter().any(|gap| {
                    gap.path
                        .as_deref()
                        .is_none_or(|prefix| within(path, prefix))
                })
        });
        let indexed = indexed.collect::<Vec<_>>();
        if complete && branch.is_none() && revision.parent_id.is_none() {
            revision.initial_path_count = Some(indexed.len());
        }
        let publication = match (branch, &head) {
            (Some(branch), Some(head)) => Publication::Fork {
                branch,
                parent: &head.revision,
            },
            _ => Publication::Capture(&next),
        };
        self.store.publish(
            revision,
            indexed.into_iter(),
            key,
            &fingerprint,
            publication,
        )
    }

    pub(crate) fn checked_fork_root(
        &self,
        branch: &str,
        path: Option<&str>,
        device: Option<&str>,
        inode: Option<&str>,
    ) -> Result<Root> {
        let expected = self.store.dir.join("materialized").join(branch);
        if path.map(Path::new) != Some(expected.as_path()) {
            return Err(Error::new(
                "MATERIALIZATION_UNAVAILABLE",
                "The fork has no registered materialized directory",
            ));
        }
        let root = Root::open(expected).map_err(|_| {
            Error::new(
                "MATERIALIZATION_UNAVAILABLE",
                "The registered fork directory is unavailable",
            )
        })?;
        if device != Some(root.device.as_str()) || inode != Some(root.inode.as_str()) {
            return Err(Error::new(
                "WORKSPACE_CHANGED",
                "The materialized fork directory changed generation",
            ));
        }
        Ok(root)
    }

    pub(crate) fn validate(&self, workspace: &str, req: &Value) -> Result<Value> {
        let revision = self.store.revision(workspace, string(req, "revisionId")?)?;
        let expected = optional_string(req, "expectedRootHash")?.unwrap_or(&revision.root_hash);
        let actual = if let Some(path) = optional_string(req, "root")? {
            let root = self.checked_root(path)?;
            if let Some(head) = self.store.capture_head(workspace)? {
                root.verify_head(&head)?;
            }
            let (updates, gaps) = self.observe(&root, None, &revision.exclude_paths, false)?;
            let root_hash = self
                .store
                .objects
                .measure_tree(&revision.root_hash, &updates)?;
            if !gaps.is_empty() {
                return Ok(json!({"ok":true,"valid":false,"rootHash":root_hash,"gaps":gaps}));
            }
            root_hash
        } else {
            revision.root_hash.clone()
        };
        Ok(json!({"ok":true,"valid":revision.complete && expected == actual,"rootHash":actual}))
    }

    pub(crate) fn checked_root(&self, path: &str) -> Result<Root> {
        let path = Path::new(path);
        if !path.is_absolute() || path.file_name().is_some_and(|name| name.to_str().is_none()) {
            return Err(Error::new(
                "PATH_DENIED",
                "Workspace root must be an absolute UTF-8 path",
            ));
        }
        let canonical = fs::canonicalize(path)?;
        if canonical.to_str().is_none() || !canonical.is_dir() {
            return Err(Error::new(
                "PATH_DENIED",
                "Workspace root must be a UTF-8 directory",
            ));
        }
        let scope = if let Ok(relative) = canonical.strip_prefix(&self.state_dir) {
            let worktree = relative.strip_prefix("worktrees").ok().filter(|rest| {
                let mut parts = rest.components();
                parts
                    .next()
                    .and_then(|repo| repo.as_os_str().to_str())
                    .is_some_and(|repo| {
                        repo.len() == 24 && repo.bytes().all(|byte| byte.is_ascii_hexdigit())
                    })
                    && parts.next().is_some()
            });
            worktree.ok_or_else(|| {
                Error::new(
                    "PATH_DENIED",
                    "Workspace root is inside the Riffet state directory",
                )
            })?
        } else {
            canonical
                .strip_prefix("/")
                .expect("canonical absolute workspace path")
        };
        if !scope.as_os_str().is_empty() && !scope.to_str().is_some_and(crate::scope::safe_relative)
        {
            return Err(Error::new(
                "PATH_DENIED",
                "Workspace root is inside a protected directory",
            ));
        }
        Root::open(canonical)
    }

    pub(crate) fn observe(
        &self,
        root: &Root,
        wanted: Option<&BTreeSet<String>>,
        exclude_paths: &BTreeSet<String>,
        persist: bool,
    ) -> Result<(Updates, Vec<Gap>)> {
        let state_dir = self.state_dir.clone();
        let filter_root = root.path.clone();
        let target = wanted.cloned();
        let excluded = exclude_paths.clone();
        let mut walker = WalkBuilder::new(&root.path);
        walker.hidden(false).require_git(false).follow_links(false);
        walker.filter_entry(move |entry| {
            include(entry, &filter_root, &state_dir, target.as_ref(), &excluded)
        });
        let mut updates = Updates::new();
        if let Some(wanted) = wanted {
            for path in wanted {
                updates.insert(path.clone(), None);
            }
        }
        let mut bytes = 0usize;
        let mut gaps = Vec::new();
        let mut files = 0;
        let batch_size = if persist {
            self.store.objects.file_batch_size()
        } else {
            1
        };
        type FileBody = (String, Vec<u8>, &'static str);
        let mut batch = Vec::<FileBody>::new();
        let flush = |batch: &mut Vec<FileBody>, updates: &mut Updates| -> Result<()> {
            let entries = self.store.objects.files(
                batch
                    .iter()
                    .map(|(_, contents, mode)| (contents.as_slice(), *mode)),
            )?;
            for ((path, _, _), entry) in batch.drain(..).zip(entries) {
                updates.insert(path, Some(entry));
            }
            Ok(())
        };
        for entry in walker.build() {
            if gaps.len() >= self.budget.max_page_size.max(1) {
                gaps.push(Gap {
                    path: None,
                    reason: "coverage_budget".into(),
                });
                break;
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => {
                    gaps.push(Gap {
                        path: None,
                        reason: "workspace_unreadable".into(),
                    });
                    continue;
                }
            };
            if entry.depth() == 0 || entry.file_type().is_none_or(|kind| kind.is_dir()) {
                continue;
            }
            let Ok(relative) = entry.path().strip_prefix(&root.path) else {
                continue;
            };
            let Some(path) = relative.to_str() else {
                gaps.push(Gap {
                    path: None,
                    reason: "non_utf8_path".into(),
                });
                continue;
            };
            files += 1;
            if files > self.budget.max_files {
                gaps.push(Gap {
                    path: None,
                    reason: "file_count_budget".into(),
                });
                break;
            }
            match root.read(
                path,
                self.budget
                    .file_bytes
                    .min(self.budget.capture_bytes.saturating_sub(bytes)),
            ) {
                Ok((contents, mode)) => {
                    bytes += contents.len();
                    if batch_size == 1 {
                        let file = self.store.objects.file(&contents, mode, persist)?;
                        updates.insert(path.to_owned(), Some(file));
                    } else {
                        batch.push((path.to_owned(), contents, mode));
                        if batch.len() == batch_size {
                            flush(&mut batch, &mut updates)?;
                        }
                    }
                }
                Err(error) => {
                    gaps.push(Gap {
                        path: Some(path.into()),
                        reason: error.code.into(),
                    });
                }
            }
        }
        if !batch.is_empty() {
            flush(&mut batch, &mut updates)?;
        }
        root.verify()?;
        Ok((updates, gaps))
    }
}

fn include(
    entry: &DirEntry,
    root: &Path,
    state_dir: &Path,
    wanted: Option<&BTreeSet<String>>,
    excluded: &BTreeSet<String>,
) -> bool {
    if entry.depth() == 0 {
        return true;
    }
    if !root.starts_with(state_dir) && entry.path().starts_with(state_dir) {
        return false;
    }
    let Ok(relative) = entry.path().strip_prefix(root) else {
        return false;
    };
    let Some(relative) = relative.to_str() else {
        return true;
    };
    if !crate::scope::path_syntax(relative) {
        return true;
    }
    if path_in_set(relative, excluded) {
        return false;
    }
    let directory = entry.file_type().is_some_and(|kind| kind.is_dir());
    if let Some(paths) = wanted {
        let selected = paths.contains(relative)
            || relative
                .match_indices('/')
                .any(|(index, _)| paths.contains(&relative[..index]));
        if !selected {
            let prefix = format!("{relative}/");
            if !paths
                .range(prefix.clone()..)
                .next()
                .is_some_and(|path| path.starts_with(&prefix))
            {
                return false;
            }
        }
    }
    if directory
        && relative.rsplit('/').next().is_some_and(|name| {
            matches!(
                name,
                "node_modules" | ".next" | "dist" | "build" | "coverage"
            )
        })
    {
        return false;
    }
    crate::scope::safe_relative(relative)
}

fn capture_paths(req: &Value, excluded: &BTreeSet<String>) -> Result<Option<BTreeSet<String>>> {
    let Some(paths) = req.get("paths") else {
        return Ok(None);
    };
    let paths = paths.as_array().ok_or_else(|| {
        Error::new(
            "INVALID_REQUEST",
            "paths must be a list of workspace-relative files",
        )
    })?;
    let mut wanted = BTreeSet::new();
    for path in paths {
        let path = path
            .as_str()
            .ok_or_else(|| Error::new("INVALID_REQUEST", "paths must contain strings"))?;
        if !crate::scope::path_syntax(path) {
            return Err(Error::new(
                "PATH_DENIED",
                "An observed path is not inside the workspace",
            ));
        }
        if !path_in_set(path, excluded) && crate::scope::safe_relative(path) {
            wanted.insert(path.to_owned());
        }
    }
    Ok(Some(wanted))
}

pub(crate) struct Root {
    path: PathBuf,
    file: File,
    pub device: String,
    pub inode: String,
}

impl Root {
    pub(crate) fn open(path: PathBuf) -> Result<Self> {
        let mut file = File::open("/")?;
        for component in path.components() {
            if let std::path::Component::Normal(segment) = component {
                let name = CString::new(segment.as_bytes())
                    .map_err(|_| Error::new("PATH_DENIED", "Invalid root directory"))?;
                file = open_at(&file, &name, libc::O_RDONLY | libc::O_DIRECTORY)?;
            }
        }
        let meta = file.metadata()?;
        Ok(Self {
            path,
            file,
            device: meta.dev().to_string(),
            inode: meta.ino().to_string(),
        })
    }

    pub(crate) fn dir(&self) -> &File {
        &self.file
    }

    pub(crate) fn verify(&self) -> Result<()> {
        let current = Self::open(self.path.clone())?;
        if current.device != self.device || current.inode != self.inode {
            return Err(Error::new(
                "WORKSPACE_CHANGED",
                "Workspace directory changed during capture",
            ));
        }
        Ok(())
    }

    fn verify_head(&self, head: &CaptureHead) -> Result<()> {
        if self.path != Path::new(&head.root)
            || self.device != head.device
            || self.inode != head.inode
        {
            return Err(Error::new(
                "WORKSPACE_CHANGED",
                "Capture requires the current workspace generation",
            ));
        }
        Ok(())
    }

    fn validated_parent(&self, path: &str) -> io::Result<(File, CString)> {
        let mut parts = path.split('/').peekable();
        let mut current = self.file.try_clone()?;
        while let Some(part) = parts.next() {
            let name = CString::new(part).expect("validated path component");
            if parts.peek().is_none() {
                return Ok((current, name));
            }
            current = open_at(&current, &name, libc::O_RDONLY | libc::O_DIRECTORY)?;
        }
        Err(io::ErrorKind::InvalidInput.into())
    }

    // Distinguish absent files from ignored or unreadable files without opening
    // their contents or following a symlink in a replaced parent directory.
    pub(crate) fn file_missing(&self, path: &str) -> bool {
        let Ok(path) = valid_path(path) else {
            return false;
        };
        match self
            .validated_parent(path)
            .and_then(|(parent, name)| stat_at(&parent, &name))
        {
            Ok(stat) => stat.st_mode & libc::S_IFMT == libc::S_IFDIR,
            Err(e) => matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ),
        }
    }

    pub(crate) fn read(&self, path: &str, limit: usize) -> Result<(Vec<u8>, &'static str)> {
        self.read_image(path, limit)
            .map(|(bytes, mode, _)| (bytes, mode))
    }

    pub(crate) fn read_image(
        &self,
        path: &str,
        limit: usize,
    ) -> Result<(Vec<u8>, &'static str, u32)> {
        let path = valid_path(path)?;
        let (parent, name) = self.validated_parent(path)?;
        let initial = stat_at(&parent, &name)?;
        let mode = initial.st_mode & libc::S_IFMT;
        let (bytes, file_mode) = if mode == libc::S_IFLNK {
            let link = read_link(&parent, &name, limit)?;
            if read_link(&parent, &name, limit)? != link {
                return Err(Error::new(
                    "FILE_UNSTABLE",
                    "Symbolic link changed during capture",
                ));
            }
            (link, "120000")
        } else if mode == libc::S_IFREG {
            let file = open_at(&parent, &name, libc::O_RDONLY | libc::O_NONBLOCK)?;
            let before = file.metadata()?;
            if !before.is_file()
                || before.ino() != initial.st_ino
                || before.dev() != initial.st_dev as u64
            {
                return Err(Error::new("FILE_UNSTABLE", "File changed during capture"));
            }
            if before.len() > limit as u64 {
                return Err(Error::new("FILE_BUDGET", "File exceeds the capture budget"));
            }
            let mut bytes = Vec::with_capacity(before.len() as usize);
            (&file)
                .take(limit.saturating_add(1) as u64)
                .read_to_end(&mut bytes)?;
            if bytes.len() > limit {
                return Err(Error::new("FILE_BUDGET", "File exceeds the capture budget"));
            }
            if !same_file(&before, &file.metadata()?) || before.len() != bytes.len() as u64 {
                return Err(Error::new("FILE_UNSTABLE", "File changed during capture"));
            }
            (
                bytes,
                if before.mode() & 0o111 != 0 {
                    "100755"
                } else {
                    "100644"
                },
            )
        } else {
            return Err(Error::new(
                "UNSUPPORTED_FILE",
                "Only regular files and symbolic links are captured",
            ));
        };
        let (resolved_parent, resolved_name) = self.validated_parent(path)?;
        let current = stat_at(&resolved_parent, &resolved_name)?;
        if !same_stat(&initial, &current) {
            return Err(Error::new(
                "FILE_UNSTABLE",
                "File path changed during capture",
            ));
        }
        Ok((bytes, file_mode, initial.st_mode as u32 & 0o777))
    }
}

fn stat_at(parent: &File, name: &CStr) -> io::Result<libc::stat> {
    let mut stat = std::mem::MaybeUninit::uninit();
    if unsafe {
        libc::fstatat(
            parent.as_raw_fd(),
            name.as_ptr(),
            stat.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { stat.assume_init() })
}

fn read_link(parent: &File, name: &CStr, limit: usize) -> Result<Vec<u8>> {
    let capacity = limit.min(4096).saturating_add(1);
    let mut bytes = vec![0u8; capacity];
    let len = unsafe {
        libc::readlinkat(
            parent.as_raw_fd(),
            name.as_ptr(),
            bytes.as_mut_ptr().cast(),
            capacity,
        )
    };
    if len < 0 {
        return Err(io::Error::last_os_error().into());
    }
    let len = len as usize;
    if len == capacity {
        return Err(Error::new(
            "FILE_BUDGET",
            "Symbolic link exceeds the capture budget",
        ));
    }
    bytes.truncate(len);
    Ok(bytes)
}

fn same_file(left: &Metadata, right: &Metadata) -> bool {
    left.dev() == right.dev()
        && left.ino() == right.ino()
        && left.mode() == right.mode()
        && left.len() == right.len()
        && left.ctime() == right.ctime()
        && left.ctime_nsec() == right.ctime_nsec()
        && left.mtime() == right.mtime()
        && left.mtime_nsec() == right.mtime_nsec()
}

fn same_stat(left: &libc::stat, right: &libc::stat) -> bool {
    left.st_dev == right.st_dev
        && left.st_ino == right.st_ino
        && left.st_mode == right.st_mode
        && left.st_size == right.st_size
        && left.st_ctime == right.st_ctime
        && left.st_ctime_nsec == right.st_ctime_nsec
        && left.st_mtime == right.st_mtime
        && left.st_mtime_nsec == right.st_mtime_nsec
}
