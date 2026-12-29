//! Stateless remote directory sync. This command has no connection to the index
//! daemon: synchronized files, names and hashes never enter the search cache.
mod archive;
mod rules;
mod unpack;

use crate::{
    paths::absolute_normalize, protocol::MAX_FRAME_PAYLOAD, scope::ScanRoot, AppError, Result,
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, BufWriter, Read, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    op: String,
    root: PathBuf,
    max_files: usize,
    max_bytes: u64,
    threads: usize,
    #[serde(default)]
    exclude: Vec<String>,
    #[serde(default)]
    use_gitignore: bool,
    #[serde(default)]
    entries: Vec<Entry>,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    delete: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    path: String,
    kind: String,
    size: u64,
    mtime_ms: i64,
    mode: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sha256: Option<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    entries: Vec<Entry>,
    skipped_symlinks: Vec<String>,
}

fn too_many(limit: usize) -> AppError {
    AppError::new("SYNC_TOO_MANY_FILES", format!("Sync exceeds {limit} files"))
}

// Unlike code search, sync obeys the transfer's excludes even for hidden files.
// Validate the normalized path separately before using the no-follow opener.
fn valid(path: &str) -> bool {
    !path.contains(['\0', '\\']) && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

fn contained_link(root: &Path, rel: &str) -> Result<Option<String>> {
    let path = root.join(rel);
    let target = fs::read_link(&path)?;
    let resolved = absolute_normalize(&path.parent().unwrap_or(root).join(&target));
    if !resolved.starts_with(root) {
        return Ok(None);
    }
    target
        .into_os_string()
        .into_string()
        .map(Some)
        .map_err(|_| AppError::new("INVALID_PATH", "Non-UTF-8 sync link"))
}

fn scan(req: &Request, root: &ScanRoot) -> Result<Manifest> {
    let mut manifest = Manifest::default();
    let mut rules = Vec::new();
    rules::extend(&mut rules, req.exclude.iter().map(String::as_str), "")?;
    // Depth-first order permits sibling directories to discard each other's local rules.
    let mut stack = vec![(String::new(), rules.len())];
    while let Some((dir, inherited)) = stack.pop() {
        rules.truncate(inherited);
        if req.use_gitignore {
            let name = if dir.is_empty() {
                ".gitignore".to_string()
            } else {
                format!("{dir}/.gitignore")
            };
            // Follow a symlinked ignore file only when its resolved target stays under this root.
            let ignore = fs::canonicalize(req.root.join(&name)).ok();
            if let Some(file) = ignore
                .as_ref()
                .and_then(|path| path.strip_prefix(&req.root).ok())
                .and_then(Path::to_str)
                .filter(|rel| valid(rel))
                .and_then(|rel| root.open_relative(rel).ok())
            {
                if file.metadata()?.is_file() {
                    let mut bytes = Vec::new();
                    file.take(MAX_FRAME_PAYLOAD as u64 + 1)
                        .read_to_end(&mut bytes)?;
                    if bytes.len() > MAX_FRAME_PAYLOAD {
                        return Err(AppError::new(
                            "SYNC_TOO_LARGE",
                            "Sync ignore file too large",
                        ));
                    }
                    rules::extend(&mut rules, String::from_utf8_lossy(&bytes).lines(), &dir)?;
                }
            }
        }
        let folder = req.root.join(&dir);
        if fs::canonicalize(&folder)? != folder {
            return Err(AppError::new(
                "PATH_ESCAPE",
                "Sync directory changed during scan",
            ));
        }
        for item in fs::read_dir(folder)? {
            let item = item?;
            let name = item
                .file_name()
                .into_string()
                .map_err(|_| AppError::new("INVALID_PATH", "Non-UTF-8 sync path"))?;
            let path = if dir.is_empty() {
                name
            } else {
                format!("{dir}/{name}")
            };
            let kind = item.file_type()?;
            if rules::ignored(&rules, &path, kind.is_dir()) {
                continue;
            }
            if kind.is_dir() {
                stack.push((path, rules.len()));
                continue;
            }
            if !(kind.is_file() || kind.is_symlink()) {
                continue;
            }
            let meta = item.metadata()?;
            let target = if meta.is_symlink() {
                let Some(link) = contained_link(&req.root, &path)? else {
                    manifest.skipped_symlinks.push(path);
                    continue;
                };
                Some(link)
            } else if meta.is_file() {
                None
            } else {
                continue;
            };
            if manifest.entries.len() >= req.max_files {
                return Err(too_many(req.max_files));
            }
            manifest.entries.push(Entry {
                path,
                kind: if target.is_some() { "symlink" } else { "file" }.into(),
                size: if target.is_some() { 0 } else { meta.len() },
                mtime_ms: (meta.mtime() as f64 * 1_000.0 + meta.mtime_nsec() as f64 / 1_000_000.0)
                    as i64,
                mode: meta.mode() & 0o777,
                target,
                sha256: None,
            });
        }
    }
    manifest
        .entries
        .sort_unstable_by(|a, b| a.path.encode_utf16().cmp(b.path.encode_utf16()));
    manifest
        .skipped_symlinks
        .sort_unstable_by(|a, b| a.split('/').cmp(b.split('/')));
    Ok(manifest)
}

fn digest(mut file: File) -> io::Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut file, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

fn hashes<'a>(root: &ScanRoot, paths: &[&'a str], threads: usize) -> HashMap<&'a str, String> {
    if paths.is_empty() {
        return HashMap::new();
    }
    crate::configure_threads(threads.min(paths.len()).max(1));
    paths
        .par_iter()
        .filter_map(|&rel| {
            let file = root.open_relative(rel).ok()?;
            if !file.metadata().ok()?.is_file() {
                return None;
            }
            Some((rel, digest(file).ok()?))
        })
        .collect()
}

fn plan(req: &Request, root: &ScanRoot, manifest: &Manifest) -> serde_json::Value {
    let targets: HashMap<_, _> = manifest.entries.iter().map(|e| (&e.path, e)).collect();
    let mut send = Vec::new();
    let mut compare = Vec::new();
    let mut hash_check = Vec::new();
    for src in &req.entries {
        if let Some(dst) = targets.get(&src.path).filter(|dst| dst.kind == src.kind) {
            if src.kind == "symlink" {
                if src.target == dst.target {
                    continue;
                }
            } else if src.size == dst.size && src.mode & 0o777 == dst.mode {
                if src.mtime_ms.abs_diff(dst.mtime_ms) <= 1000 {
                    continue;
                }
                if src.sha256.as_deref().unwrap_or_default().is_empty() {
                    hash_check.push(&src.path);
                    continue;
                }
                compare.push(src.path.as_str());
            }
        }
        send.push(src);
    }
    let sums = hashes(root, &compare, req.threads);
    let send: Vec<_> = send
        .into_iter()
        .filter(|entry| {
            !sums.get(entry.path.as_str()).is_some_and(|hash| {
                entry
                    .sha256
                    .as_ref()
                    .is_some_and(|s| s.eq_ignore_ascii_case(hash))
            })
        })
        .map(|e| &e.path)
        .collect();
    let mut delete = Vec::new();
    if req.delete {
        let names: HashSet<_> = req.entries.iter().map(|e| &e.path).collect();
        delete.extend(
            manifest
                .entries
                .iter()
                .map(|e| &e.path)
                .filter(|p| !names.contains(p)),
        );
    }
    let unchanged = req.entries.len() - send.len() - hash_check.len();
    let mut result =
        json!({"send":send,"hashCheck":hash_check,"unchanged":unchanged,"delete":delete});
    if !manifest.skipped_symlinks.is_empty() {
        result["skippedSymlinks"] = json!(manifest.skipped_symlinks);
    }
    result
}

fn execute() -> Result<()> {
    let mut data = Vec::new();
    io::stdin()
        .take(MAX_FRAME_PAYLOAD as u64 + 1)
        .read_to_end(&mut data)?;
    if data.len() > MAX_FRAME_PAYLOAD {
        return Err(AppError::new("SYNC_TOO_LARGE", "Sync request too large"));
    }
    let req: Request = serde_json::from_slice(&data)?;
    if req.entries.len().max(req.paths.len()) > req.max_files {
        return Err(too_many(req.max_files));
    }
    if !req.root.is_absolute()
        || !req
            .paths
            .iter()
            .chain(req.entries.iter().map(|e| &e.path))
            .all(|p| valid(p))
    {
        return Err(AppError::new("INVALID_PATH", "Invalid sync path"));
    }
    let root = ScanRoot::open(&req.root)?
        .ok_or_else(|| AppError::new("INVALID_PATH", "Cannot open sync root"))?;
    let mut out = BufWriter::new(io::stdout().lock());
    match req.op.as_str() {
        "scan" => serde_json::to_writer(&mut out, &scan(&req, &root)?)?,
        "plan" => serde_json::to_writer(&mut out, &plan(&req, &root, &scan(&req, &root)?))?,
        "hash" => serde_json::to_writer(
            &mut out,
            &hashes(
                &root,
                &req.paths.iter().map(String::as_str).collect::<Vec<_>>(),
                req.threads,
            ),
        )?,
        "pack" => {
            let stats = archive::pack(&req, &root, &mut out)?;
            out.flush()?;
            eprintln!("{stats}");
        }
        _ => return Err(AppError::new("INVALID_INPUT", "Unknown sync command")),
    }
    out.flush()?;
    Ok(())
}

pub fn unpack(args: &[String]) -> i32 {
    let Some(files) = args.first().and_then(|s| s.parse().ok()) else {
        return 2;
    };
    let Some(bytes) = args.get(1).and_then(|s| s.parse().ok()) else {
        return 2;
    };
    finish(unpack::decode(files, bytes))
}

pub fn run() -> i32 {
    finish(execute())
}

fn finish(result: Result<()>) -> i32 {
    match result {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("{}", json!({"code":err.code,"error":err.message}));
            1
        }
    }
}
