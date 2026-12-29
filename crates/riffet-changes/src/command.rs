//! Short-lived command snapshots. Git supplies the tracked set and immutable
//! object IDs. Read dirty/untracked files from the pinned root, never the index
//! of a later command. No project history or background watch is started.
use crate::{capture::Root, diff, scope, store::hash};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, OpenOptions},
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::{Child, ChildStdout, Command, Stdio},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    root: PathBuf,
    index: Option<PathBuf>,
    state: Option<PathBuf>,
    folder: PathBuf,
    file_bytes: usize,
    total_bytes: usize,
    max_files: usize,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    before: String,
    #[serde(default)]
    after: String,
    #[serde(default)]
    max_changes: usize,
    #[serde(default)]
    patch_bytes: usize,
    #[serde(default)]
    file_patch_bytes: usize,
    #[serde(default)]
    blob_bytes: usize,
}

fn invalid() -> io::Error {
    io::Error::other("Incomplete command snapshot")
}
type Tree = BTreeMap<String, String>;
enum Checkout {
    Plain,
    Crlf,
}

// The caller serializes access to a private scratch folder. Limit the sum of
// all overlapping windows, including the frozen index and retained objects.
struct Space {
    left: usize,
    files: usize,
}
impl Space {
    fn open(req: &Request) -> io::Result<Self> {
        let mut space = Self {
            left: req.total_bytes,
            files: req.max_files,
        };
        for file in fs::read_dir(&req.folder)? {
            let size = fs::symlink_metadata(file?.path())?.len();
            space.left = space.left.saturating_sub(size as usize);
            space.files = space.files.saturating_sub(1);
        }
        Ok(space)
    }
    fn write(&mut self, dir: &Path, id: &str, bytes: &[u8]) -> io::Result<()> {
        let dest = dir.join(id);
        if self.files == 0 || bytes.len() > self.left {
            return if fs::symlink_metadata(dest)
                .is_ok_and(|m| m.is_file() && m.len() == bytes.len() as u64)
            {
                Ok(())
            } else {
                Err(invalid())
            };
        }
        match OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&dest)
        {
            Ok(mut f) => {
                self.left -= bytes.len();
                self.files -= 1;
                f.write_all(bytes)
            }
            Err(e)
                if e.kind() == io::ErrorKind::AlreadyExists
                    && fs::symlink_metadata(dest)?.is_file() =>
            {
                Ok(())
            }
            Err(e) => Err(e),
        }
    }
}

fn git(root: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.current_dir(root)
        .args([
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
        ])
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    cmd
}

fn oid(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())
}

impl Request {
    fn snapshot(&self, root: &Root) -> io::Result<Value> {
        // All windows in this group share one immutable index, even across
        // git add, reset or a commit. Keep the mtime for Git's racy-clean test.
        let fixed = self.folder.join("index");
        if let Some(index) = &self.index {
            match OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(index)
            {
                Ok(mut source) => {
                    let meta = source.metadata()?;
                    if !meta.is_file() || meta.len() > self.total_bytes as u64 {
                        return Err(invalid());
                    }
                    let mut target = OpenOptions::new()
                        .create_new(true)
                        .write(true)
                        .mode(0o600)
                        .open(&fixed)?;
                    if io::copy(&mut source, &mut target)? != meta.len() {
                        return Err(invalid());
                    }
                    target.set_modified(meta.modified()?)?;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
            let identity = format!("{}:{}", root.device, root.inode);
            Space::open(self)?.write(&self.folder, "root", identity.as_bytes())?;
        }
        if fs::read_to_string(self.folder.join("root"))?
            != format!("{}:{}", root.device, root.inode)
        {
            return Err(invalid());
        }
        let mut space = Space::open(self)?;
        // diff-files uses Git's parallel index preload. The independent untracked
        // scan uses the very same frozen index, even if HEAD changes meanwhile.
        let list = |args: &[&str]| -> io::Result<Vec<u8>> {
            let mut child = git(&self.root)
                .env("GIT_INDEX_FILE", &fixed)
                .args(args)
                .spawn()?;
            let mut rows = Vec::new();
            let result = child
                .stdout
                .take()
                .unwrap()
                .take((self.total_bytes / 2) as u64 + 1)
                .read_to_end(&mut rows);
            if result.is_err() || rows.len() > self.total_bytes / 2 {
                let _ = child.kill();
            }
            if !child.wait()?.success() || result.is_err() || rows.len() > self.total_bytes / 2 {
                return Err(invalid());
            }
            Ok(rows)
        };
        let (modified, others) = std::thread::scope(|scope| -> io::Result<_> {
            let others = std::thread::Builder::new().spawn_scoped(scope, || {
                list(&["ls-files", "-o", "-z", "--exclude-standard"])
            })?;
            let tracked = list(&[
                "diff-files",
                "--name-only",
                "--no-renames",
                "--ignore-submodules=all",
                "--no-ext-diff",
                "--no-textconv",
                "-z",
            ])?;
            Ok((tracked, others.join().map_err(|_| invalid())??))
        })?;
        let mut tree = Tree::new();
        let mut left = self.total_bytes - modified.len() - others.len();
        for (tracked, rows) in [(true, modified), (false, others)] {
            for raw in rows.split(|b| *b == 0).filter(|b| !b.is_empty()) {
                let Ok(path) = std::str::from_utf8(raw) else {
                    continue;
                };
                if !scope::safe_relative(path)
                    || self.state.as_ref().is_some_and(|dir| {
                        !self.root.starts_with(dir) && self.root.join(path).starts_with(dir)
                    })
                    || self.root.join(path).starts_with(&self.folder)
                {
                    continue;
                }
                if tree.len() >= self.max_files {
                    return Err(invalid());
                }
                match root.read(path, self.file_bytes.min(left)) {
                    Ok((content, _)) => {
                        left -= content.len();
                        let id = hash(&content);
                        space.write(&self.folder, &id, &content)?;
                        tree.insert(path.to_owned(), if tracked { format!("@{id}") } else { id });
                    }
                    Err(_) if root.file_missing(path) => {
                        if tracked {
                            tree.insert(path.to_owned(), "@0".into());
                        }
                    }
                    // A socket, unreadable file or oversized body is a gap.
                    Err(_) => {
                        tree.insert(path.to_owned(), if tracked { "@!" } else { "!" }.into());
                    }
                }
            }
        }
        // A changed ignore rule can hide a previously untracked file from
        // ls-files. Carry the gap through overlapping windows until it is gone.
        if !self.before.is_empty() {
            let previous: Tree = serde_json::from_slice(&self.saved(&self.before, true)?)?;
            for (path, id) in previous {
                if !id.starts_with('@') && !tree.contains_key(&path) && !root.file_missing(&path) {
                    tree.insert(path, "!".into());
                }
            }
        }
        root.verify().map_err(io::Error::other)?;
        if tree.len() > self.max_files {
            return Err(invalid());
        }
        let bytes = serde_json::to_vec(&tree)?;
        let id = hash(&bytes);
        space.write(&self.folder, &format!("tree-{id}"), &bytes)?;
        Ok(json!({"tree":id}))
    }

    fn saved(&self, id: &str, tree: bool) -> io::Result<Vec<u8>> {
        if !oid(id) || id.len() != 64 {
            return Err(invalid());
        }
        let name = if tree {
            format!("tree-{id}")
        } else {
            id.to_owned()
        };
        let mut data = Vec::new();
        OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(self.folder.join(name))?
            .take(self.total_bytes as u64 + 1)
            .read_to_end(&mut data)?;
        if data.len() > self.total_bytes || hash(&data) != id {
            return Err(invalid());
        }
        Ok(data)
    }

    // A clean blob can use LF even though checkout uses CRLF. Query the
    // pinned attributes, without running any external checkout filters.
    fn checkout(&self, candidates: &[&String]) -> BTreeMap<String, Checkout> {
        let mut paths = BTreeMap::new();
        if candidates.is_empty() {
            return paths;
        }
        let mut auto = false;
        let mut input = false;
        let mut crlf = false;
        if let Ok(config) = git(&self.root)
            .args(["config", "--get-regexp", r"^core\.(autocrlf|eol)$"])
            .output()
        {
            for line in String::from_utf8_lossy(&config.stdout).lines() {
                let (key, value) = line.split_once(' ').unwrap_or((line, "true"));
                match key {
                    "core.autocrlf" => {
                        auto = matches!(
                            value.to_ascii_lowercase().as_str(),
                            "true" | "yes" | "on" | "1"
                        );
                        input = value.eq_ignore_ascii_case("input");
                    }
                    "core.eol" => crlf = value.eq_ignore_ascii_case("crlf"),
                    _ => {}
                }
            }
        }
        for batch in candidates.chunks(32) {
            let Ok(output) = git(&self.root)
                .env("GIT_INDEX_FILE", self.folder.join("index"))
                .args([
                    "check-attr",
                    "--cached",
                    "-z",
                    "eol",
                    "text",
                    "filter",
                    "working-tree-encoding",
                    "ident",
                    "--",
                ])
                .args(batch)
                .output()
            else {
                continue;
            };
            if !output.status.success() {
                continue;
            }
            let fields = output.stdout.split(|byte| *byte == 0).collect::<Vec<_>>();
            for row in fields.chunks_exact(15) {
                // The index contains a clean blob, not the original checkout.
                // Preserve only status when reconstructing it needs a filter.
                if [row[8], row[11], row[14]]
                    .iter()
                    .any(|v| !matches!(*v, b"unset" | b"unspecified"))
                {
                    continue;
                }
                let default_crlf = auto || (!input && crlf && matches!(row[5], b"set" | b"auto"));
                let expand = row[5] != b"unset"
                    && (row[2] == b"crlf" || default_crlf && row[2] == b"unspecified");
                if let Ok(path) = std::str::from_utf8(row[0]) {
                    paths.insert(
                        path.to_owned(),
                        if expand {
                            Checkout::Crlf
                        } else {
                            Checkout::Plain
                        },
                    );
                }
            }
        }
        paths
    }

    fn compare(&self) -> io::Result<Value> {
        let a: Tree = serde_json::from_slice(&self.saved(&self.before, true)?)?;
        let b: Tree = serde_json::from_slice(&self.saved(&self.after, true)?)?;
        let mut space = Space::open(self)?;
        let paths = a.keys().chain(b.keys()).collect::<BTreeSet<_>>();
        let clean: Vec<_> = paths
            .iter()
            .copied()
            .filter(|path| match (a.get(*path), b.get(*path)) {
                (Some(id), None) | (None, Some(id)) => id.starts_with('@') && id != "@!",
                _ => false,
            })
            .take(self.max_changes)
            .collect();
        let checkout = self.checkout(&clean);
        let mut git_blobs = None;
        let mut changes = vec![];
        let mut patch = self.patch_bytes;
        let mut left = self.total_bytes;
        for path in paths {
            if a.get(path) == b.get(path)
                || [a.get(path), b.get(path)]
                    .into_iter()
                    .flatten()
                    .any(|id| id.ends_with('!'))
            {
                continue;
            }
            if changes.len() >= self.max_changes {
                break;
            }
            if !scope::safe_relative(path) {
                return Err(invalid());
            }
            // Missing from the delta means the frozen index for a tracked
            // path, and absent for an untracked one. @0 is a tracked deletion.
            let tracked = a
                .get(path)
                .or(b.get(path))
                .is_some_and(|v| v.starts_with('@'));
            let absent = |tree: &Tree| tree.get(path).map_or(!tracked, |id| id == "@0");
            let status = if absent(&a) {
                "created"
            } else if absent(&b) {
                "deleted"
            } else {
                "modified"
            };
            if tracked
                && (!a.contains_key(path) || !b.contains_key(path))
                && !checkout.contains_key(path)
            {
                changes.push(json!({"path":path,"status":status,"binary":false,"added":0,"removed":0,"hunks":[]}));
                continue;
            }
            let mut resolve = |id: Option<&String>| -> io::Result<(String, Vec<u8>)> {
                let bytes = match id.map(String::as_str) {
                    Some("@0") => return Ok(("0".into(), vec![])),
                    Some(id) => self.saved(id.strip_prefix('@').unwrap_or(id), false)?,
                    None if !tracked => return Ok(("0".into(), vec![])),
                    None => {
                        if git_blobs.is_none() {
                            git_blobs = Some(Blobs::open(&self.root, &self.folder.join("index"))?)
                        }
                        let bytes = git_blobs
                            .as_mut()
                            .unwrap()
                            .read(path, self.file_bytes.min(left))?;
                        if matches!(checkout.get(path), Some(Checkout::Crlf))
                            && !bytes.contains(&0)
                            && !bytes.windows(2).any(|w| w == b"\r\n")
                        {
                            let mut expanded = Vec::with_capacity(bytes.len());
                            for byte in bytes {
                                if byte == b'\n' {
                                    expanded.push(b'\r');
                                }
                                expanded.push(byte);
                            }
                            expanded
                        } else {
                            bytes
                        }
                    }
                };
                left = left.checked_sub(bytes.len()).ok_or_else(invalid)?;
                let digest = hash(&bytes);
                if bytes.len() <= self.blob_bytes {
                    space.write(&self.folder, &digest, &bytes)?;
                }
                Ok((digest, bytes))
            };
            let Ok((pre, before)) = resolve(a.get(path)) else {
                git_blobs = None;
                continue;
            };
            let Ok((post, after)) = resolve(b.get(path)) else {
                git_blobs = None;
                continue;
            };
            if pre == post {
                continue;
            }
            let binary = [&before, &after]
                .iter()
                .any(|s| s[..s.len().min(8192)].contains(&0));
            let (added, removed, hunks) = if binary {
                (0, 0, vec![])
            } else {
                let mut budget = patch.min(self.file_patch_bytes);
                let initial = budget;
                let result = diff::command_hunks(&before, &after, &mut budget);
                patch -= initial - budget;
                result
            };
            changes.push(json!({"path":path,"status":status,"binary":binary,"oidA":pre,"oidB":post,"added":added,"removed":removed,"hunks":hunks}));
        }
        Ok(json!({"changes":changes}))
    }
}

// Resolve paths only at stage zero of the frozen index. A single
// cat-file process serves both sides of every changed path in this comparison.
struct Blobs(Child, BufReader<ChildStdout>);
impl Blobs {
    fn open(root: &Path, index: &Path) -> io::Result<Self> {
        let mut child = git(root)
            .env("GIT_INDEX_FILE", index)
            .args(["cat-file", "--batch", "-z"])
            .stdin(Stdio::piped())
            .spawn()?;
        let reader = BufReader::new(child.stdout.take().unwrap());
        Ok(Self(child, reader))
    }
    fn read(&mut self, path: &str, limit: usize) -> io::Result<Vec<u8>> {
        write!(self.0.stdin.as_mut().unwrap(), ":0:{path}\0")?;
        let mut row = String::new();
        self.1.read_line(&mut row)?;
        let mut fields = row.split_ascii_whitespace();
        if !fields.next().is_some_and(oid) || fields.next() != Some("blob") {
            return Err(invalid());
        }
        let size: usize = fields
            .next()
            .and_then(|s| s.parse().ok())
            .ok_or_else(invalid)?;
        if size > limit {
            return Err(invalid());
        }
        let mut data = vec![0; size];
        self.1.read_exact(&mut data)?;
        let mut end = [0];
        self.1.read_exact(&mut end)?;
        if end != [10] {
            return Err(invalid());
        }
        Ok(data)
    }
}
impl Drop for Blobs {
    fn drop(&mut self) {
        self.0.stdin.take();
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub fn run(op: &str) -> io::Result<()> {
    let req: Request = serde_json::from_reader(io::stdin().lock())?;
    let meta = fs::symlink_metadata(&req.folder)?;
    if !meta.is_dir()
        || meta.uid() != unsafe { libc::geteuid() }
        || meta.mode() & 0o077 != 0
        || !req.root.is_absolute()
        || fs::canonicalize(&req.root)? != req.root
    {
        return Err(invalid());
    }
    let root = Root::open(req.root.clone()).map_err(io::Error::other)?;
    let result = match op {
        "command-snapshot" => req.snapshot(&root)?,
        "command-diff" => req.compare()?,
        "checkpoint-files" => req.checkpoint(&root)?,
        _ => return Err(invalid()),
    };
    serde_json::to_writer(io::stdout().lock(), &result)?;
    Ok(())
}

impl Request {
    // The caller owns the private checkpoint folder and publishes the manifest.
    // Unsupported paths (including links) are left to the existing per-file policy.
    fn checkpoint(&self, root: &Root) -> io::Result<Value> {
        if self.paths.len() > self.max_files {
            return Err(invalid());
        }
        let objects = self.folder.parent().ok_or_else(invalid)?.join(".objects");
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&objects)?;
        let meta = fs::symlink_metadata(&objects)?;
        if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 {
            return Err(invalid());
        }
        let mut entries = vec![];
        let mut left = self.total_bytes;
        for path in &self.paths {
            let Ok((bytes, mode, permissions)) = root.read_image(path, left.min(self.file_bytes))
            else {
                continue;
            };
            if mode == "120000" {
                continue;
            }
            left -= bytes.len();
            let digest = hash(&bytes);
            let blob = format!("blob-{digest}");
            let dest = self.folder.join(&blob);
            let shared = objects.join(&blob);
            if !shared.try_exists()? {
                let tmp = objects.join(format!(".{blob}.{}.tmp", uuid::Uuid::new_v4()));
                let publish = (|| -> io::Result<()> {
                    let mut file = OpenOptions::new()
                        .mode(0o600)
                        .create_new(true)
                        .write(true)
                        .open(&tmp)?;
                    file.write_all(&bytes)?;
                    link_once(&tmp, &shared)
                })();
                let _ = fs::remove_file(&tmp);
                publish?;
            }
            if !fs::symlink_metadata(&shared)?.is_file() {
                return Err(invalid());
            }
            link_once(&shared, &dest)?;
            entries.push(json!([path,{"exists":true,"kind":"file","size":bytes.len(),"mode":permissions,"hash":digest,"blob":blob}]));
        }
        root.verify().map_err(io::Error::other)?;
        Ok(json!({"entries":entries}))
    }
}

fn link_once(src: &Path, dest: &Path) -> io::Result<()> {
    match fs::hard_link(src, dest) {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        result => result,
    }
}
