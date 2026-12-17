//! Persistent immutable mmap trigram inverted index (`BaseSegment`) plus an
//! in-memory [`DeltaOverlay`] and [`Tombstone`].
//!
//! The on-disk file `base.tidx` is never mutated in place: builds write
//! `base.tidx.<pid>.<gen>.tmp`, `sync_all`, then atomically `rename` over the
//! target. Readers keep an `Arc<BaseSegment>` owning the `Mmap` of the previous
//! inode until they drop it, so a rebuild never invalidates an in-flight read.

use crate::paths::PathTable;
use crate::scope::{metadata_mtime_ns, normalize_rel, open_regular_within, read_regular_within};
use rayon::prelude::*;
use roaring::RoaringBitmap;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock, Weak};
use std::time::UNIX_EPOCH;

pub const INDEX_FORMAT_VERSION: u32 = 2;
pub const MAGIC: &[u8; 4] = b"RFTX";
pub const FLAG_UNREAD: u32 = 0x1;
pub const MAX_INDEX_BYTES: u64 = 2 * 1024 * 1024;
pub const COMPACTION_THRESHOLD: usize = 2_000;
/// Maximum number of differing files a linked worktree may overlay onto the
/// shared base before it builds a private per-root index.
pub const SHARED_MOUNT_LIMIT: usize = 2_000;
pub const INDEX_SUBDIR: &str = "workspace-index";

static GEN: AtomicU64 = AtomicU64::new(0);

// ── Query plan ───────────────────────────────────────────────────────────────

/// Boolean trigram plan derived from a query. `Unknown` means the query cannot
/// be narrowed to trigrams (wildcards, short literals, classes).
#[derive(Debug, Clone, PartialEq)]
pub enum QueryExpr {
    All(Vec<QueryExpr>),
    Any(Vec<QueryExpr>),
    /// ASCII-folded literal bytes (length >= 3).
    Literal(Vec<u8>),
    Unknown,
}

/// Convert raw literal bytes into a trigram [`QueryExpr`].
///
/// The trigram index folds ASCII letters only (`to_ascii_lowercase`). When
/// `case_sensitive` is false, non-ASCII UTF-8 bytes can fold to different bytes
/// in matching files (e.g. `ü` vs `Ü`), so literal queries are split at
/// non-ASCII bytes and only ASCII runs of length >= 3 constrain candidates.
fn literal_bytes_to_expr(bytes: &[u8], case_sensitive: bool) -> QueryExpr {
    if case_sensitive {
        let folded = fold_ascii(bytes);
        if folded.len() >= 3 {
            QueryExpr::Literal(folded)
        } else {
            QueryExpr::Unknown
        }
    } else {
        let mut runs: Vec<QueryExpr> = Vec::new();
        for slice in bytes.split(|b| !b.is_ascii()) {
            if slice.len() >= 3 {
                runs.push(QueryExpr::Literal(fold_ascii(slice)));
            }
        }
        match runs.len() {
            0 => QueryExpr::Unknown,
            1 => runs.pop().unwrap(),
            _ => QueryExpr::All(runs),
        }
    }
}

/// If every codepoint/byte in a regex character class is ASCII and folds to the
/// exact same ASCII lowercase byte (e.g. `Class(['F', 'f'])` from `(?i)f`),
/// return that byte; otherwise `None` (which conservatively breaks the run,
/// covering non-ASCII case folds like `é`/`É` and Unicode folds like `k`/`K`).
fn class_single_ascii_byte(cls: &regex_syntax::hir::Class) -> Option<u8> {
    use regex_syntax::hir::Class;
    let mut folded: Option<u8> = None;
    match cls {
        Class::Unicode(u) => {
            for range in u.iter() {
                if !range.start().is_ascii() || !range.end().is_ascii() {
                    return None;
                }
                for b in (range.start() as u8)..=(range.end() as u8) {
                    let f = b.to_ascii_lowercase();
                    match folded {
                        None => folded = Some(f),
                        Some(prev) if prev == f => {}
                        Some(_) => return None,
                    }
                }
            }
        }
        Class::Bytes(bs) => {
            for range in bs.iter() {
                if !range.start().is_ascii() || !range.end().is_ascii() {
                    return None;
                }
                for b in range.start()..=range.end() {
                    let f = b.to_ascii_lowercase();
                    match folded {
                        None => folded = Some(f),
                        Some(prev) if prev == f => {}
                        Some(_) => return None,
                    }
                }
            }
        }
    }
    folded
}

/// Parse a query into a trigram plan. Regex queries go through
/// `regex-syntax` HIR; invalid regexes return [`SearchError::InvalidQuery`].
pub fn extract_query_plan(
    query: &str,
    regex: bool,
    case_sensitive: bool,
) -> Result<QueryExpr, crate::search::SearchError> {
    if !regex {
        Ok(literal_bytes_to_expr(query.as_bytes(), case_sensitive))
    } else {
        let hir = regex_syntax::ParserBuilder::new()
            .case_insensitive(!case_sensitive)
            .build()
            .parse(query)
            .map_err(|e| crate::search::SearchError::InvalidQuery(e.to_string()))?;
        Ok(hir_to_expr(hir.kind(), case_sensitive))
    }
}

fn flush_ascii_run(run: &mut Vec<u8>, out: &mut Vec<QueryExpr>) {
    if run.len() >= 3 {
        out.push(QueryExpr::Literal(std::mem::take(run)));
    } else {
        run.clear();
    }
}

fn hir_to_expr(kind: &regex_syntax::hir::HirKind, case_sensitive: bool) -> QueryExpr {
    use regex_syntax::hir::HirKind;
    match kind {
        HirKind::Empty => QueryExpr::Unknown,
        HirKind::Literal(lit) => literal_bytes_to_expr(&lit.0, case_sensitive),
        HirKind::Class(_) | HirKind::Look(_) => QueryExpr::Unknown,
        HirKind::Repetition(rep) => {
            // A zero-min repetition can be absent: no required trigram.
            if rep.min == 0 {
                QueryExpr::Unknown
            } else {
                hir_to_expr(rep.sub.kind(), case_sensitive)
            }
        }
        HirKind::Capture(cap) => hir_to_expr(cap.sub.kind(), case_sensitive),
        HirKind::Concat(subs) => {
            // Case-insensitive regexes lower each ASCII letter to a 2-char
            // `HirKind::Class` (`[Aa]`). Merge adjacent `Literal` bytes and
            // single-ASCII-byte `Class` nodes into contiguous runs so regexes
            // like `(?i)foo|bar` still narrow via trigrams while non-ASCII
            // case-folded classes cleanly split runs.
            let mut exprs: Vec<QueryExpr> = Vec::new();
            let mut run: Vec<u8> = Vec::new();
            for sub in subs {
                match sub.kind() {
                    HirKind::Literal(lit) => {
                        if case_sensitive {
                            run.extend(lit.0.iter().map(|b| b.to_ascii_lowercase()));
                        } else {
                            for &b in &lit.0 {
                                if b.is_ascii() {
                                    run.push(b.to_ascii_lowercase());
                                } else {
                                    flush_ascii_run(&mut run, &mut exprs);
                                }
                            }
                        }
                    }
                    HirKind::Class(cls) => {
                        if let Some(b) = class_single_ascii_byte(cls) {
                            run.push(b);
                        } else {
                            flush_ascii_run(&mut run, &mut exprs);
                        }
                    }
                    other => {
                        flush_ascii_run(&mut run, &mut exprs);
                        let child = hir_to_expr(other, case_sensitive);
                        if !matches!(child, QueryExpr::Unknown) {
                            exprs.push(child);
                        }
                    }
                }
            }
            flush_ascii_run(&mut run, &mut exprs);
            match exprs.len() {
                0 => QueryExpr::Unknown,
                1 => exprs.pop().unwrap(),
                _ => QueryExpr::All(exprs),
            }
        }
        HirKind::Alternation(subs) => {
            if subs.is_empty() {
                QueryExpr::Unknown
            } else {
                QueryExpr::Any(
                    subs.iter()
                        .map(|h| hir_to_expr(h.kind(), case_sensitive))
                        .collect(),
                )
            }
        }
    }
}

/// All 3-byte windows of an ASCII-folded literal.
pub fn literal_trigrams(bytes: &[u8]) -> Vec<[u8; 3]> {
    if bytes.len() < 3 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(bytes.len() - 2);
    for i in 0..=bytes.len() - 3 {
        out.push([bytes[i], bytes[i + 1], bytes[i + 2]]);
    }
    out
}

fn fold_ascii(bytes: &[u8]) -> Vec<u8> {
    bytes.iter().map(|b| b.to_ascii_lowercase()).collect()
}

/// Extract the sorted deduplicated trigram set of file content using packed
/// `u32` keys + `sort_unstable`/`dedup` (3-5x faster than SipHash `HashSet`).
pub fn extract_trigrams(bytes: &[u8]) -> Vec<[u8; 3]> {
    if bytes.len() < 3 {
        return Vec::new();
    }
    let count = bytes.len() - 2;
    let mut packed: Vec<u32> = Vec::with_capacity(count);
    let mut b0 = bytes[0].to_ascii_lowercase() as u32;
    let mut b1 = bytes[1].to_ascii_lowercase() as u32;
    for &raw in &bytes[2..] {
        let b2 = raw.to_ascii_lowercase() as u32;
        packed.push((b0 << 16) | (b1 << 8) | b2);
        b0 = b1;
        b1 = b2;
    }
    packed.sort_unstable();
    packed.dedup();
    packed
        .into_iter()
        .map(|v| [(v >> 16) as u8, ((v >> 8) & 0xff) as u8, (v & 0xff) as u8])
        .collect()
}

// ── Git info ─────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct GitInfo {
    /// Directory holding this checkout's `HEAD`/`index` (`.git` for a normal
    /// repo; the per-worktree admin dir for linked worktrees).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_dir: Option<String>,
    /// Canonical common git dir (main `.git`), identical for the main checkout
    /// and every linked worktree of the same repository.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub common_dir: Option<String>,
    /// Raw `HEAD` contents (a 40-char SHA or `ref: refs/...`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    /// Resolved 40-char commit SHA that `HEAD` points at.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_oid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index_path: Option<String>,
    pub index_mtime_ns: u64,
}

fn mtime_ns(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

fn read_trimmed(path: &Path) -> Option<String> {
    fs::read_to_string(path).ok().map(|s| s.trim().to_string())
}

fn is_commit_sha(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Canonicalize a path when it exists, otherwise normalize lexically.
fn canonical_or(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| normalize_path(path))
}

/// Resolve the real commit SHA behind `HEAD`, reading loose refs and
/// `packed-refs` before falling back to `git rev-parse HEAD`.
fn resolve_head_oid(root: &Path, git_dir: &Path, common_dir: &Path, head_raw: &str) -> Option<String> {
    let head_raw = head_raw.trim();
    if let Some(refname) = head_raw.strip_prefix("ref:") {
        let refname = refname.trim();
        for base in [git_dir, common_dir] {
            if let Some(oid) = read_trimmed(&base.join(refname)) {
                if is_commit_sha(&oid) {
                    return Some(oid);
                }
            }
        }
        // Packed refs may hold the ref when it has no loose file.
        if let Ok(packed) = fs::read_to_string(common_dir.join("packed-refs")) {
            for line in packed.lines() {
                if line.is_empty() || line.starts_with('#') || line.starts_with('^') {
                    continue;
                }
                let mut parts = line.split_whitespace();
                let sha = parts.next().unwrap_or("");
                let rname = parts.next().unwrap_or("");
                if rname == refname && is_commit_sha(sha) {
                    return Some(sha.to_string());
                }
            }
        }
    } else if is_commit_sha(head_raw) {
        return Some(head_raw.to_string());
    }
    git_rev_parse_head(root)
}

/// Best-effort `git --no-optional-locks rev-parse HEAD`.
pub fn git_rev_parse_head(root: &Path) -> Option<String> {
    let out = std::process::Command::new("git")
        .args(["--no-optional-locks", "rev-parse", "HEAD"])
        .current_dir(root)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if is_commit_sha(&s) {
        Some(s)
    } else {
        None
    }
}

/// Union of files differing between a worktree and a shared base commit plus
/// the base builder's recorded dirty paths. Returns `None` on git failure, an
/// untracked-directory overflow, or when the union exceeds
/// [`SHARED_MOUNT_LIMIT`].
pub fn compute_shared_diff(
    root: &Path,
    base_oid: Option<&str>,
    base_dirty: &[String],
) -> Option<Vec<String>> {
    let mut union: std::collections::BTreeSet<String> = base_dirty
        .iter()
        .filter(|p| !p.is_empty())
        .cloned()
        .collect();

    if let Some(oid) = base_oid {
        let out = std::process::Command::new("git")
            .args([
                "--no-optional-locks",
                "-c",
                "core.quotePath=false",
                "diff",
                "--name-only",
                "-z",
                oid,
            ])
            .current_dir(root)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        for chunk in out.stdout.split(|b| *b == 0) {
            if chunk.is_empty() {
                continue;
            }
            let rel = String::from_utf8_lossy(chunk).replace('\\', "/");
            if !rel.is_empty() {
                union.insert(rel);
            }
        }
    }

    let status = git_status_paths(root)?;
    for rel in status {
        union.insert(rel);
    }

    if union.len() > SHARED_MOUNT_LIMIT {
        return None;
    }
    Some(union.into_iter().collect())
}

/// Porcelain v1 (`-z -unormal`) changed/untracked file list.
///
/// When git collapses an untracked directory to a trailing-`/` entry, expands
/// untracked files via `git ls-files -z --others --exclude-standard`. Returns
/// `None` when git fails or the combined list exceeds [`SHARED_MOUNT_LIMIT`].
pub fn git_status_paths(root: &Path) -> Option<Vec<String>> {
    let output = std::process::Command::new("git")
        .args([
            "--no-optional-locks",
            "-c",
            "core.quotePath=false",
            "status",
            "--porcelain=v1",
            "-z",
            "-unormal",
            "--no-renames",
            "--ignore-submodules",
        ])
        .current_dir(root)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let mut set = std::collections::BTreeSet::new();
    let mut has_untracked_dir = false;
    for entry in output.stdout.split(|b| *b == 0) {
        if entry.len() < 4 {
            continue;
        }
        // `XY path`: skip the 3-byte status prefix.
        let rel = String::from_utf8_lossy(&entry[3..]).replace('\\', "/");
        if rel.ends_with('/') {
            has_untracked_dir = true;
            continue;
        }
        if !rel.is_empty() {
            set.insert(rel);
            if set.len() > SHARED_MOUNT_LIMIT {
                return None;
            }
        }
    }
    if has_untracked_dir {
        let others = std::process::Command::new("git")
            .args([
                "--no-optional-locks",
                "-c",
                "core.quotePath=false",
                "ls-files",
                "-z",
                "--others",
                "--exclude-standard",
            ])
            .current_dir(root)
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .ok()?;
        if !others.status.success() {
            return None;
        }
        for chunk in others.stdout.split(|b| *b == 0) {
            if chunk.is_empty() {
                continue;
            }
            let rel = String::from_utf8_lossy(chunk).replace('\\', "/");
            if !rel.is_empty() {
                set.insert(rel);
                if set.len() > SHARED_MOUNT_LIMIT {
                    return None;
                }
            }
        }
    }
    Some(set.into_iter().collect())
}

/// Detect git metadata, including linked worktrees (`.git` file + `commondir`).
/// `common_dir` is canonicalized so the main checkout and linked worktrees hash
/// to the same shared index directory.
pub fn detect_git_info(root: &Path) -> GitInfo {
    let git_entry = root.join(".git");
    if git_entry.is_dir() {
        let index = git_entry.join("index");
        let git_dir = canonical_or(&git_entry);
        let common_dir = git_dir.clone();
        let head = read_trimmed(&git_entry.join("HEAD"));
        let head_oid = head
            .as_deref()
            .and_then(|h| resolve_head_oid(root, &git_dir, &common_dir, h));
        return GitInfo {
            git_dir: Some(git_dir.display().to_string()),
            common_dir: Some(common_dir.display().to_string()),
            head,
            head_oid,
            index_path: Some(index.display().to_string()),
            index_mtime_ns: mtime_ns(&index),
        };
    }
    if git_entry.is_file() {
        if let Some(text) = read_trimmed(&git_entry) {
            if let Some(gitdir_raw) = text.strip_prefix("gitdir:") {
                let gitdir = PathBuf::from(gitdir_raw.trim());
                let gitdir = if gitdir.is_absolute() {
                    gitdir
                } else {
                    root.join(gitdir)
                };
                let index = gitdir.join("index");
                let common_raw = read_trimmed(&gitdir.join("commondir"))
                    .map(|c| {
                        let p = PathBuf::from(c);
                        let resolved = if p.is_absolute() { p } else { gitdir.join(p) };
                        normalize_path(&resolved)
                    })
                    .unwrap_or_else(|| gitdir.clone());
                let common_dir = canonical_or(&common_raw);
                let git_dir = canonical_or(&gitdir);
                let head = read_trimmed(&gitdir.join("HEAD"));
                let head_oid = head
                    .as_deref()
                    .and_then(|h| resolve_head_oid(root, &git_dir, &common_dir, h));
                return GitInfo {
                    git_dir: Some(git_dir.display().to_string()),
                    common_dir: Some(common_dir.display().to_string()),
                    head,
                    head_oid,
                    index_path: Some(index.display().to_string()),
                    index_mtime_ns: mtime_ns(&index),
                };
            }
        }
    }
    GitInfo::default()
}

fn normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        use std::path::Component;
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

// ── On-disk structures ────────────────────────────────────────────────────────

/// Compact 24-byte file slot. Path bytes live in the mmap at
/// `[path_off, path_off + path_len)`; no per-file `String` is retained.
#[derive(Clone, Copy, Debug)]
pub struct FileSlot {
    pub path_off: u32,
    pub path_len: u32,
    pub size: u64,
    pub mtime_ns: u64,
    pub flags: u32,
}

impl FileSlot {
    /// Size of the fixed-width fields plus trailing alignment (24 bytes).
    pub const SLOT_SIZE: usize = 24;
}

/// Build-time file metadata (owns its path only while serializing).
#[derive(Debug, Clone)]
pub struct FileMeta {
    pub path: String,
    pub size: u64,
    pub mtime_ns: u64,
    pub flags: u32,
}

#[derive(Debug, Clone)]
struct TriEntry {
    key: [u8; 3],
    abs_off: u64,
    len: u64,
}

#[derive(Debug, Clone, Default)]
pub struct HeaderInfo {
    pub flags: u32,
    pub file_count: u32,
    pub trigram_count: u32,
    pub source_bytes: u64,
    pub built_at_ms: u64,
    pub git: GitInfo,
    /// Canonical root of the checkout that built this segment.
    pub base_root: String,
    /// Real commit SHA the base was built from.
    pub head_oid: String,
    /// Uncommitted files present in the builder's working tree at build time.
    pub base_dirty_paths: Vec<String>,
}

/// Immutable mmap'd base segment.
pub struct BaseSegment {
    pub path: PathBuf,
    pub header: HeaderInfo,
    /// Files in sorted `path` order; doc id is the vector index. Paths are
    /// zero-copy slices into `mmap`.
    pub files: Vec<FileSlot>,
    /// Doc ids of files that could not be trigram-indexed (too large, binary,
    /// unreadable). Precomputed at load so queries never scan every file.
    pub unread_docs: RoaringBitmap,
    tris: Vec<TriEntry>,
    mmap: memmap2::Mmap,
    _file: File,
}

impl BaseSegment {
    fn bitmap_for_tri(&self, key: &[u8; 3]) -> RoaringBitmap {
        let found = self
            .tris
            .binary_search_by(|e| e.key.cmp(key))
            .ok()
            .and_then(|i| self.tris.get(i));
        match found {
            Some(entry) => {
                let start = entry.abs_off as usize;
                let end = start + entry.len as usize;
                if end > self.mmap.len() {
                    return RoaringBitmap::new();
                }
                RoaringBitmap::deserialize_from(io::Cursor::new(&self.mmap[start..end]))
                    .unwrap_or_default()
            }
            None => RoaringBitmap::new(),
        }
    }

    /// Zero-copy relative path for doc `doc`, sliced directly from the mmap.
    /// UTF-8 was validated during [`BaseSegment::load`].
    pub fn path_str(&self, doc: u32) -> Option<&str> {
        let slot = self.files.get(doc as usize)?;
        let start = slot.path_off as usize;
        let end = start + slot.path_len as usize;
        self.mmap.get(start..end).and_then(|b| std::str::from_utf8(b).ok())
    }

    pub fn doc_for_path(&self, rel: &str) -> Option<u32> {
        // `files` is sorted by path (build order); binary search avoids a
        // per-segment `HashMap<String, u32>` that would cost tens of MB.
        self.files
            .binary_search_by(|slot| {
                let p = self
                    .path_str_by_slot(slot)
                    .unwrap_or("");
                p.cmp(rel)
            })
            .ok()
            .map(|i| i as u32)
    }

    fn path_str_by_slot(&self, slot: &FileSlot) -> Option<&str> {
        let start = slot.path_off as usize;
        let end = start + slot.path_len as usize;
        self.mmap.get(start..end).and_then(|b| std::str::from_utf8(b).ok())
    }

    pub fn trigram_count(&self) -> usize {
        self.tris.len()
    }

    pub fn file_count(&self) -> usize {
        self.files.len()
    }
}

// ── In-process shared-base cache ────────────────────────────────────────────
//
// `Weak`-keyed by the shared `base.tidx` identity `(canonical_path, dev, ino,
// len, mtime_ns)` so multiple worktrees of the same git repository in one
// daemon share a single mmap/`Arc`, and atomic rename replacement with the
// same size/mtime still busts the cache via `(dev, ino)`. The cache owns
// nothing: when every workspace drops its segment the memory is released.

type FileCacheKey = (PathBuf, u64, u64, u64, u64);

static SHARED_TRIGRAM_BASES: OnceLock<Mutex<HashMap<FileCacheKey, Weak<BaseSegment>>>> =
    OnceLock::new();

pub(crate) fn file_identity_key(path: &Path) -> Option<FileCacheKey> {
    let canonical = fs::canonicalize(path).ok()?;
    let meta = fs::metadata(path).ok()?;
    #[cfg(unix)]
    let (dev, ino) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    #[cfg(not(unix))]
    let (dev, ino) = (0u64, 0u64);
    Some((canonical, dev, ino, meta.len(), metadata_mtime_ns(&meta)))
}

/// Load a shared `base.tidx`, upgrading a live in-process `Arc` when the file
/// identity matches (zero disk read / deserialization on a cache hit).
pub(crate) fn load_shared_segment_cached(path: &Path) -> io::Result<Arc<BaseSegment>> {
    let key = file_identity_key(path)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "stat shared base segment"))?;
    let cache = SHARED_TRIGRAM_BASES.get_or_init(|| Mutex::new(HashMap::new()));
    {
        let mut map = cache.lock().unwrap();
        if let Some(weak) = map.get(&key) {
            if let Some(arc) = weak.upgrade() {
                return Ok(arc);
            }
        }
        map.retain(|_, weak| weak.upgrade().is_some());
    }
    let segment = BaseSegment::load(path)?;
    let arc = Arc::new(segment);
    cache
        .lock()
        .unwrap()
        .insert(key, Arc::downgrade(&arc));
    Ok(arc)
}

/// RAII cleanup guard for `.tmp` files written before atomic rename.
pub(crate) struct TempFileGuard(Option<PathBuf>);

impl TempFileGuard {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }
    pub(crate) fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = fs::remove_file(p);
        }
    }
}

/// In-memory delta for changed/new files.
#[derive(Debug, Clone, Default)]
pub struct DeltaOverlay {
    files: HashMap<String, DeltaFile>,
}

#[derive(Debug, Clone)]
pub struct DeltaFile {
    pub trigrams: Vec<[u8; 3]>,
    pub size: u64,
    pub mtime_ns: u64,
}

impl DeltaOverlay {
    pub fn insert(&mut self, path: String, file: DeltaFile) {
        self.files.insert(path, file);
    }
    pub fn remove(&mut self, path: &str) -> Option<DeltaFile> {
        self.files.remove(path)
    }
    pub fn get(&self, path: &str) -> Option<&DeltaFile> {
        self.files.get(path)
    }
    pub fn len(&self) -> usize {
        self.files.len()
    }
    pub fn is_empty(&self) -> bool {
        self.files.is_empty()
    }
    pub fn iter(&self) -> impl Iterator<Item = (&String, &DeltaFile)> {
        self.files.iter()
    }
    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.files.keys()
    }
    pub fn clear(&mut self) {
        self.files.clear();
    }
}

/// Base doc ids that have been superseded by the delta or deleted.
#[derive(Debug, Clone, Default)]
pub struct Tombstone(pub RoaringBitmap);

impl Tombstone {
    pub fn new() -> Self {
        Self(RoaringBitmap::new())
    }
    pub fn insert(&mut self, doc: u32) {
        self.0.insert(doc);
    }
    pub fn contains(&self, doc: u32) -> bool {
        self.0.contains(doc)
    }
    pub fn len(&self) -> u64 {
        self.0.len()
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn clear(&mut self) {
        self.0.clear();
    }
}

// ── Index manager ─────────────────────────────────────────────────────────────

struct TrigramState {
    /// Active segment (mounted shared or per-root `base.tidx`).
    base: Option<Arc<BaseSegment>>,
    /// Path of the active segment.
    base_path: PathBuf,
    delta: DeltaOverlay,
    tombstone: Tombstone,
    /// True when the mounted segment is the shared git base overlaid with a
    /// cross-root/cross-commit delta/tombstone overlay.
    shared_base: bool,
}

type FailedLoadStamp = (
    Option<(u64, u64)>,
    Option<(u64, u64)>,
    Option<String>,
    u64,
);

fn file_stamp(path: &Path) -> Option<(u64, u64)> {
    let md = fs::metadata(path).ok()?;
    Some((md.len(), metadata_mtime_ns(&md)))
}

pub struct TrigramIndex {
    root: PathBuf,
    state_dir: PathBuf,
    /// Per-root fallback directory `wt-<hash(canonical_root)>`.
    wt_dir: PathBuf,
    wt_base_path: PathBuf,
    /// Shared git-common directory `git-<hash(canonical_common_dir)>`, if git.
    shared_dir: Option<PathBuf>,
    shared_base_path: Option<PathBuf>,
    /// Consolidated segment + overlay state so readers never observe a new
    /// `base` paired with stale `tombstone`/`delta` or an uninitialized overlay.
    state: RwLock<TrigramState>,
    git: RwLock<GitInfo>,
    /// Serializes cold `load_if_exists` attempts so concurrent RPCs never mmap
    /// and diff the same on-disk segment in parallel.
    load_lock: Mutex<()>,
    /// Remembers the `(wt_stamp, shared_stamp, head_oid, index_mtime_ns)` of a
    /// failed `load_if_exists` so repeated `index_status` polls do not keep
    /// reloading a diverged on-disk segment before a rebuild replaces it.
    last_failed_load: Mutex<Option<FailedLoadStamp>>,
    /// Set when a shared base is present but too divergent to overlay; the
    /// next build then publishes a private per-root `wt-*` segment.
    diverged: AtomicBool,
}

/// 16 lowercase hex chars (first 8 SHA-256 bytes) of `bytes`.
pub fn hash16_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

/// Legacy per-root directory (`workspace-index/<16hex(root)>`), retained for
/// reference/tooling. New writes use the `wt-`/`git-` prefixed directories.
pub fn index_dir_for(root: &Path, state_dir: &Path) -> PathBuf {
    state_dir
        .join(INDEX_SUBDIR)
        .join(hash16_hex(root.to_string_lossy().as_bytes()))
}

/// Canonical root for stable hashing (falls back to lexical normalization).
fn canonical_root(root: &Path) -> PathBuf {
    fs::canonicalize(root).unwrap_or_else(|_| crate::paths::absolute_normalize(root))
}

/// Read and index a set of dirty/differing paths outside any state lock so the
/// resulting `(DeltaOverlay, Tombstone)` can be published atomically alongside
/// `base`.
fn build_overlay_for_paths(
    root: &Path,
    segment: &BaseSegment,
    rel_paths: &[String],
) -> (DeltaOverlay, Tombstone) {
    build_overlay_for_paths_with_table(root, segment, rel_paths, None)
}

fn build_overlay_for_paths_with_table(
    root: &Path,
    segment: &BaseSegment,
    rel_paths: &[String],
    table: Option<&PathTable>,
) -> (DeltaOverlay, Tombstone) {
    let mut normalized: Vec<String> = rel_paths
        .iter()
        .filter_map(|p| {
            let cleaned = p.replace('\\', "/");
            normalize_rel(&cleaned).map(str::to_string)
        })
        .collect();
    normalized.sort_unstable();
    normalized.dedup();

    let entries: Vec<(String, Option<u32>, Option<DeltaFile>)> = normalized
        .par_iter()
        .map(|rel| {
            let doc = segment.doc_for_path(rel);
            let allowed = table.is_none_or(|t| t.contains_file(rel));
            let delta = if allowed {
                read_delta_file(root, rel)
            } else {
                None
            };
            (rel.clone(), doc, delta)
        })
        .collect();

    let mut delta = DeltaOverlay::default();
    let mut tombstone = Tombstone::new();
    for (rel, doc, df) in entries {
        if let Some(d) = doc {
            tombstone.insert(d);
        }
        if let Some(file) = df {
            delta.insert(rel, file);
        }
    }
    (delta, tombstone)
}

fn read_delta_file(root: &Path, rel: &str) -> Option<DeltaFile> {
    let (bytes, meta) = read_regular_within(root, rel, MAX_INDEX_BYTES).ok()??;
    if memchr::memchr(0, &bytes).is_some() {
        return None;
    }
    let trigrams = extract_trigrams(&bytes);
    Some(DeltaFile {
        trigrams,
        size: meta.len(),
        mtime_ns: metadata_mtime_ns(&meta),
    })
}

/// Stat every file recorded in `segment.files` (no-follow, intermediate-symlink
/// safe) and return those whose `(size, mtime_ns)` changed or that vanished.
fn stat_dirty_against_segment(root: &Path, segment: &BaseSegment) -> Vec<String> {
    (0..segment.file_count())
        .into_par_iter()
        .filter_map(|doc| {
            let rel = segment.path_str(doc as u32)?;
            let slot = &segment.files[doc];
            match open_regular_within(root, rel, u64::MAX) {
                Ok(Some((_f, md))) => {
                    if md.len() != slot.size || metadata_mtime_ns(&md) != slot.mtime_ns {
                        Some(rel.to_string())
                    } else {
                        None
                    }
                }
                _ => Some(rel.to_string()),
            }
        })
        .collect()
}

impl TrigramIndex {
    pub fn new(root: &Path, state_dir: &Path) -> Self {
        let root = root.to_path_buf();
        let canonical_root = canonical_root(&root);
        let wt_dir = state_dir
            .join(INDEX_SUBDIR)
            .join(format!(
                "wt-{}",
                hash16_hex(canonical_root.to_string_lossy().as_bytes())
            ));
        let wt_base_path = wt_dir.join("base.tidx");

        let git = detect_git_info(&root);
        let (shared_dir, shared_base_path) = match git.common_dir.as_deref() {
            Some(common) if !common.is_empty() => {
                let dir = state_dir
                    .join(INDEX_SUBDIR)
                    .join(format!("git-{}", hash16_hex(common.as_bytes())));
                let base = dir.join("base.tidx");
                (Some(dir), Some(base))
            }
            _ => (None, None),
        };

        let initial_path = if wt_base_path.exists() {
            wt_base_path.clone()
        } else if let Some(sp) = shared_base_path.as_ref().filter(|p| p.exists()) {
            sp.clone()
        } else {
            wt_base_path.clone()
        };

        Self {
            root,
            state_dir: state_dir.to_path_buf(),
            wt_dir,
            wt_base_path,
            shared_dir,
            shared_base_path,
            state: RwLock::new(TrigramState {
                base: None,
                base_path: initial_path,
                delta: DeltaOverlay::default(),
                tombstone: Tombstone::new(),
                shared_base: false,
            }),
            git: RwLock::new(git),
            load_lock: Mutex::new(()),
            last_failed_load: Mutex::new(None),
            diverged: AtomicBool::new(false),
        }
    }

    /// Active segment path (the mounted shared or per-root `base.tidx`).
    pub fn base_path(&self) -> PathBuf {
        self.state.read().unwrap().base_path.clone()
    }

    /// Size on disk of the active segment (or any existing on-disk base).
    pub fn base_bytes(&self) -> u64 {
        let active = self.state.read().unwrap().base_path.clone();
        if let Ok(m) = fs::metadata(&active) {
            return m.len();
        }
        if let Ok(m) = fs::metadata(&self.wt_base_path) {
            return m.len();
        }
        if let Some(sp) = &self.shared_base_path {
            if let Ok(m) = fs::metadata(sp) {
                return m.len();
            }
        }
        0
    }

    /// Per-root fallback base path.
    pub fn wt_base_path(&self) -> &Path {
        &self.wt_base_path
    }

    pub fn dir(&self) -> PathBuf {
        self.wt_dir.clone()
    }

    pub fn state_dir(&self) -> &Path {
        &self.state_dir
    }

    pub fn git_info(&self) -> GitInfo {
        self.git.read().unwrap().clone()
    }

    pub fn set_git_info(&self, git: GitInfo) {
        *self.git.write().unwrap() = git;
    }

    pub fn is_ready(&self) -> bool {
        self.state.read().unwrap().base.is_some()
    }

    /// Whether the active segment is a shared git base overlaid for this root.
    pub fn is_shared_base(&self) -> bool {
        self.state.read().unwrap().shared_base
    }

    /// Snapshot of relative paths currently held in the delta overlay.
    pub fn delta_paths(&self) -> Vec<String> {
        self.state
            .read()
            .unwrap()
            .delta
            .keys()
            .cloned()
            .collect()
    }

    /// Base commit OID of the mounted segment, if any.
    pub fn base_head_oid(&self) -> Option<String> {
        let st = self.state.read().unwrap();
        let base = st.base.as_ref()?;
        if !base.header.head_oid.is_empty() {
            Some(base.header.head_oid.clone())
        } else {
            base.header.git.head_oid.clone()
        }
    }

    /// Base dirty paths recorded when the mounted segment was built.
    pub fn base_dirty_paths(&self) -> Vec<String> {
        self.state
            .read()
            .unwrap()
            .base
            .as_ref()
            .map(|b| b.header.base_dirty_paths.clone())
            .unwrap_or_default()
    }

    /// Directory a build should publish to for the current git role/divergence.
    fn build_target(&self) -> (PathBuf, PathBuf, bool) {
        // An explicit divergence decision forces the private per-root segment.
        if self.diverged.load(Ordering::SeqCst) {
            return (self.wt_dir.clone(), self.wt_base_path.clone(), false);
        }
        let git = self.git.read().unwrap().clone();
        let linked = match (&git.git_dir, &git.common_dir) {
            (Some(gd), Some(cd)) => gd != cd,
            _ => false,
        };
        if let (Some(dir), Some(base)) = (&self.shared_dir, &self.shared_base_path) {
            // The main/common checkout owns the shared base; a linked worktree
            // only builds shared when none exists yet (bootstrap).
            if !linked || !base.exists() {
                return (dir.clone(), base.clone(), true);
            }
        }
        (self.wt_dir.clone(), self.wt_base_path.clone(), false)
    }

    /// Atomically install a segment and its already-built overlay.
    fn publish_state(
        &self,
        segment: Arc<BaseSegment>,
        path: PathBuf,
        delta: DeltaOverlay,
        tombstone: Tombstone,
        shared: bool,
    ) {
        let mut st = self.state.write().unwrap();
        st.base = Some(segment);
        st.base_path = path;
        st.delta = delta;
        st.tombstone = tombstone;
        st.shared_base = shared;
    }

    /// Load an existing valid base segment without building.
    ///
    /// Resolution order: per-root `wt-<root>/base.tidx` first; otherwise the
    /// shared `git-<common>/base.tidx`. In all cases, any differing files since
    /// the segment was built are reconciled into an overlay BEFORE publishing
    /// `base` so readers never observe stale or unmasked state.
    pub fn load_if_exists(&self) -> bool {
        if self.state.read().unwrap().base.is_some() {
            return true;
        }
        let _load_guard = self.load_lock.lock().unwrap();
        if self.state.read().unwrap().base.is_some() {
            return true;
        }

        let current_git = detect_git_info(&self.root);
        let load_stamp: FailedLoadStamp = (
            file_stamp(&self.wt_base_path),
            self.shared_base_path.as_deref().and_then(file_stamp),
            current_git.head_oid.clone(),
            current_git.index_mtime_ns,
        );
        if load_stamp.0.is_none() && load_stamp.1.is_none() {
            return false;
        }
        if self.last_failed_load.lock().unwrap().as_ref() == Some(&load_stamp) {
            return false;
        }

        // 1. Per-root private base wins when fresh; if stale/diverged, fall
        // through to the shared git-common base instead of stranding callers.
        let mut wt_was_stale = false;
        if self.wt_base_path.exists() {
            match BaseSegment::load(&self.wt_base_path) {
                Ok(segment) => {
                    *self.git.write().unwrap() = current_git.clone();
                    let reconciled = if current_git.git_dir.is_some() {
                        let base_oid = if segment.header.head_oid.is_empty() {
                            segment.header.git.head_oid.clone()
                        } else {
                            Some(segment.header.head_oid.clone())
                        };
                        if base_oid.is_none() && current_git.head_oid.is_some() {
                            None
                        } else {
                            self.shared_diff_paths(
                                base_oid.as_deref(),
                                &segment.header.base_dirty_paths,
                            )
                        }
                    } else {
                        Some(stat_dirty_against_segment(&self.root, &segment))
                    };

                    if let Some(diffs) = reconciled {
                        let (delta, tombstone) = if diffs.is_empty() {
                            (DeltaOverlay::default(), Tombstone::new())
                        } else {
                            build_overlay_for_paths(&self.root, &segment, &diffs)
                        };
                        let mut st = self.state.write().unwrap();
                        if st.base.is_some() {
                            return true;
                        }
                        st.base = Some(Arc::new(segment));
                        st.base_path = self.wt_base_path.clone();
                        st.delta = delta;
                        st.tombstone = tombstone;
                        st.shared_base = false;
                        *self.last_failed_load.lock().unwrap() = None;
                        return true;
                    }
                    // Private base diverged past SHARED_MOUNT_LIMIT or git failed:
                    // fall through to try the shared base before forcing a rebuild.
                    wt_was_stale = true;
                }
                Err(e) => {
                    if e.kind() == io::ErrorKind::InvalidData {
                        let _ = fs::remove_file(&self.wt_base_path);
                    }
                }
            }
        }

        // 2. Shared git-common base.
        let shared_path = match &self.shared_base_path {
            Some(p) if p.exists() => p.clone(),
            _ => {
                *self.last_failed_load.lock().unwrap() = Some(load_stamp);
                return false;
            }
        };
        let segment = match load_shared_segment_cached(&shared_path) {
            Ok(s) => s,
            Err(e) => {
                // Stale v1 / corrupt shared segment: remove and rebuild.
                if e.kind() == io::ErrorKind::InvalidData {
                    let _ = fs::remove_file(&shared_path);
                }
                *self.last_failed_load.lock().unwrap() = Some(load_stamp);
                return false;
            }
        };

        *self.git.write().unwrap() = current_git.clone();
        let base_oid = if segment.header.head_oid.is_empty() {
            segment.header.git.head_oid.clone()
        } else {
            Some(segment.header.head_oid.clone())
        };
        let current_oid = current_git.head_oid.clone();
        let base_root = PathBuf::from(&segment.header.base_root);
        let root_differs = !segment.header.base_root.is_empty()
            && canonical_root(&base_root) != canonical_root(&self.root);
        let head_differs = match (&base_oid, &current_oid) {
            (Some(b), Some(c)) => b != c,
            (None, None) => false,
            _ => true,
        };

        // An unborn-HEAD base cannot be diffed against a later real commit.
        if base_oid.is_none() && current_oid.is_some() {
            if root_differs {
                self.diverged.store(true, Ordering::SeqCst);
            }
            *self.last_failed_load.lock().unwrap() = Some(load_stamp);
            return false;
        }

        // Reconcile BOTH owner reload (edits/reverts while exited/evicted) AND
        // cross-root/cross-commit mounts BEFORE publishing `base`.
        let is_overlay_mount = root_differs || head_differs;
        match self.shared_diff_paths(base_oid.as_deref(), &segment.header.base_dirty_paths) {
            Some(diffs) if diffs.len() <= SHARED_MOUNT_LIMIT => {
                let (delta, tombstone) = if diffs.is_empty() {
                    (DeltaOverlay::default(), Tombstone::new())
                } else {
                    build_overlay_for_paths(&self.root, &segment, &diffs)
                };
                let mut st = self.state.write().unwrap();
                if st.base.is_some() {
                    return true;
                }
                st.base = Some(segment);
                st.base_path = shared_path;
                st.delta = delta;
                st.tombstone = tombstone;
                st.shared_base = is_overlay_mount;
                drop(st);
                *self.last_failed_load.lock().unwrap() = None;
                if wt_was_stale && self.wt_base_path != self.base_path() {
                    let _ = fs::remove_file(&self.wt_base_path);
                }
                true
            }
            _ => {
                // Diverged too far (or git unavailable / untracked dir overflow):
                // build a private per-root base (or owner rebuild).
                if is_overlay_mount {
                    self.diverged.store(true, Ordering::SeqCst);
                }
                *self.last_failed_load.lock().unwrap() = Some(load_stamp);
                false
            }
        }
    }

    /// Re-diff any mounted git base (primary checkout or linked worktree) against
    /// the current working tree and swap in fresh overlays without rewriting the
    /// immutable `base.tidx`. Respects `table` so newly ignored files are
    /// tombstoned instead of re-indexed. Returns `false` if not ready, not a git
    /// repo, or diverged past [`SHARED_MOUNT_LIMIT`].
    pub fn refresh_git_overlay(&self, table: &PathTable) -> bool {
        let (base_arc, is_shared) = {
            let st = self.state.read().unwrap();
            match st.base.as_ref() {
                Some(b) => (Arc::clone(b), st.shared_base),
                None => return false,
            }
        };
        let current_git = detect_git_info(&self.root);
        *self.git.write().unwrap() = current_git.clone();
        if current_git.git_dir.is_none() {
            return false;
        }
        let base_oid = if base_arc.header.head_oid.is_empty() {
            base_arc.header.git.head_oid.clone()
        } else {
            Some(base_arc.header.head_oid.clone())
        };
        if base_oid.is_none() && current_git.head_oid.is_some() {
            if is_shared {
                self.diverged.store(true, Ordering::SeqCst);
            }
            return false;
        }
        match self.shared_diff_paths(base_oid.as_deref(), &base_arc.header.base_dirty_paths) {
            Some(diffs) if diffs.len() <= SHARED_MOUNT_LIMIT => {
                let (delta, tombstone) = if diffs.is_empty() {
                    (DeltaOverlay::default(), Tombstone::new())
                } else {
                    build_overlay_for_paths_with_table(&self.root, &base_arc, &diffs, Some(table))
                };
                let mut st = self.state.write().unwrap();
                if st
                    .base
                    .as_ref()
                    .is_some_and(|cur| Arc::ptr_eq(cur, &base_arc))
                {
                    st.delta = delta;
                    st.tombstone = tombstone;
                    return true;
                }
                false
            }
            _ => {
                if is_shared {
                    self.diverged.store(true, Ordering::SeqCst);
                }
                false
            }
        }
    }

    /// Re-diff a mounted shared base against the current working tree and swap
    /// in fresh overlays without writing a private `wt-*` segment. Returns
    /// `false` if not a shared base or if diverged past [`SHARED_MOUNT_LIMIT`]
    /// (caller should fall back to rebuilding a private `wt-*` base).
    pub fn refresh_shared_overlay(&self) -> bool {
        let base_arc = {
            let st = self.state.read().unwrap();
            if !st.shared_base {
                return false;
            }
            match st.base.as_ref() {
                Some(b) => Arc::clone(b),
                None => return false,
            }
        };
        let current_git = detect_git_info(&self.root);
        *self.git.write().unwrap() = current_git.clone();
        let base_oid = if base_arc.header.head_oid.is_empty() {
            base_arc.header.git.head_oid.clone()
        } else {
            Some(base_arc.header.head_oid.clone())
        };
        if base_oid.is_none() && current_git.head_oid.is_some() {
            self.diverged.store(true, Ordering::SeqCst);
            return false;
        }
        match self.shared_diff_paths(base_oid.as_deref(), &base_arc.header.base_dirty_paths) {
            Some(diffs) if diffs.len() <= SHARED_MOUNT_LIMIT => {
                let (delta, tombstone) = if diffs.is_empty() {
                    (DeltaOverlay::default(), Tombstone::new())
                } else {
                    build_overlay_for_paths(&self.root, &base_arc, &diffs)
                };
                let mut st = self.state.write().unwrap();
                if st
                    .base
                    .as_ref()
                    .is_some_and(|cur| Arc::ptr_eq(cur, &base_arc))
                {
                    st.delta = delta;
                    st.tombstone = tombstone;
                    return true;
                }
                false
            }
            _ => {
                self.diverged.store(true, Ordering::SeqCst);
                false
            }
        }
    }

    /// Compute the union of files differing between this worktree and the
    /// shared base's commit plus the builder's recorded dirty paths.
    fn shared_diff_paths(
        &self,
        base_oid: Option<&str>,
        base_dirty: &[String],
    ) -> Option<Vec<String>> {
        compute_shared_diff(&self.root, base_oid, base_dirty)
    }

    /// Load the existing immutable base if present and valid; otherwise build.
    pub fn ensure_built(&self, table: &PathTable) -> Result<IndexStats, String> {
        if let Some(base) = self.state.read().unwrap().base.as_ref() {
            return Ok(IndexStats::from_base(base));
        }
        if self.load_if_exists() {
            // In non-git workspaces, also fold any brand-new files in `table`
            // created while the daemon was down.
            if self.git.read().unwrap().git_dir.is_none() {
                self.reconcile_small_stat_with_table(table);
            }
            if let Some(base) = self.state.read().unwrap().base.as_ref() {
                return Ok(IndexStats::from_base(base));
            }
        }
        self.build(table, false)
    }

    /// Force (re)build the base segment from the current path table.
    pub fn rebuild(&self, table: &PathTable) -> Result<IndexStats, String> {
        self.build(table, true)
    }

    fn build(&self, table: &PathTable, _force: bool) -> Result<IndexStats, String> {
        let git = detect_git_info(&self.root);
        *self.git.write().unwrap() = git.clone();

        let (mut target_dir, mut target_base, mut target_shared) = self.build_target();

        // Record the uncommitted file set at build time so a linked worktree
        // mounting this shared base can mask the builder's private edits.
        // If `git_status_paths` fails or exceeds `SHARED_MOUNT_LIMIT` (or HEAD
        // has no commit OID yet), fall back to the private `wt-*` segment
        // instead of publishing a shared base with `base_dirty_paths = []`.
        let base_dirty_paths = if target_shared {
            match (git.head_oid.as_ref(), git_status_paths(&self.root)) {
                (Some(_), Some(paths)) if paths.len() <= SHARED_MOUNT_LIMIT => paths,
                _ => {
                    target_dir = self.wt_dir.clone();
                    target_base = self.wt_base_path.clone();
                    target_shared = false;
                    Vec::new()
                }
            }
        } else if git.common_dir.is_some() {
            git_status_paths(&self.root)
                .filter(|paths| paths.len() <= SHARED_MOUNT_LIMIT)
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        // Re-read and re-extract in parallel by table index. We deliberately do
        // not retain a per-file trigram cache in RAM: on a 500k-file workspace
        // that would hold >1 GB of `Vec<[u8;3]>` and defeat the mmap design.
        let file_count = table.file_count();
        let built: Vec<FileBuild> = (0..file_count)
            .into_par_iter()
            .map(|i| build_one(&self.root, table.file_path(i)))
            .collect::<Vec<_>>();

        // Populate the trigram->doc postings in 16 parallel shards by first byte
        // so large repositories don't bottleneck on a single HashMap thread.
        let source_bytes: u64 = built.iter().map(|f| f.meta.size).sum();
        let shards: Vec<Vec<([u8; 3], RoaringBitmap)>> = (0u8..16)
            .into_par_iter()
            .map(|shard| {
                let mut local: HashMap<u32, RoaringBitmap> = HashMap::new();
                for (doc_id, file) in built.iter().enumerate() {
                    let doc = doc_id as u32;
                    for tri in &file.trigrams {
                        if (tri[0] >> 4) == shard {
                            let packed =
                                ((tri[0] as u32) << 16) | ((tri[1] as u32) << 8) | (tri[2] as u32);
                            local.entry(packed).or_default().insert(doc);
                        }
                    }
                }
                let mut entries: Vec<([u8; 3], RoaringBitmap)> = local
                    .into_iter()
                    .map(|(v, bm)| {
                        (
                            [(v >> 16) as u8, ((v >> 8) & 0xff) as u8, (v & 0xff) as u8],
                            bm,
                        )
                    })
                    .collect();
                entries.sort_unstable_by(|a, b| a.0.cmp(&b.0));
                entries
            })
            .collect();

        // Serialize postings concatenation and the trigram directory.
        // Because shards partition `tri[0] >> 4` in order 0..16 and each shard is
        // sorted by `[u8; 3]`, concatenating shards yields globally sorted keys.
        let total_keys: usize = shards.iter().map(Vec::len).sum();
        let mut postings_blob = Vec::new();
        let mut tri_section = Vec::with_capacity(total_keys * 19);
        for shard in &shards {
            for (key, bitmap) in shard {
                let off = postings_blob.len() as u64;
                bitmap
                    .serialize_into(&mut postings_blob)
                    .map_err(|e| format!("serialize postings: {e}"))?;
                let len = postings_blob.len() as u64 - off;
                tri_section.extend_from_slice(key);
                tri_section.extend_from_slice(&off.to_le_bytes());
                tri_section.extend_from_slice(&len.to_le_bytes());
            }
        }

        // File table section.
        let mut file_section = Vec::new();
        for file in &built {
            let path = file.meta.path.as_bytes();
            file_section.extend_from_slice(&(path.len() as u32).to_le_bytes());
            file_section.extend_from_slice(&file.meta.size.to_le_bytes());
            file_section.extend_from_slice(&file.meta.mtime_ns.to_le_bytes());
            file_section.extend_from_slice(&file.meta.flags.to_le_bytes());
            file_section.extend_from_slice(path);
        }

        let ft_off = 0u64;
        let ft_len = file_section.len() as u64;
        let tri_off = ft_len;
        let tri_len = tri_section.len() as u64;
        let post_off = tri_off + tri_len;
        let post_len = postings_blob.len() as u64;

        // Header tail (offsets are relative to the body start).
        let mut tail = Vec::new();
        tail.extend_from_slice(&0u32.to_le_bytes()); // global flags
        tail.extend_from_slice(&(built.len() as u32).to_le_bytes());
        tail.extend_from_slice(&(total_keys as u32).to_le_bytes());
        tail.extend_from_slice(&source_bytes.to_le_bytes());
        tail.extend_from_slice(&crate::paths::now_ms().to_le_bytes());
        tail.extend_from_slice(&git.index_mtime_ns.to_le_bytes());
        put_string(&mut tail, git.head.as_deref().unwrap_or(""));
        put_string(&mut tail, git.common_dir.as_deref().unwrap_or(""));
        tail.extend_from_slice(&ft_off.to_le_bytes());
        tail.extend_from_slice(&ft_len.to_le_bytes());
        tail.extend_from_slice(&tri_off.to_le_bytes());
        tail.extend_from_slice(&tri_len.to_le_bytes());
        tail.extend_from_slice(&post_off.to_le_bytes());
        tail.extend_from_slice(&post_len.to_le_bytes());
        // v2 shared-base metadata (appended so the v2 reader extends naturally).
        let base_root = canonical_root(&self.root);
        put_string(&mut tail, base_root.to_string_lossy().as_ref());
        put_string(&mut tail, git.head_oid.as_deref().unwrap_or(""));
        tail.extend_from_slice(&(base_dirty_paths.len() as u32).to_le_bytes());
        for dirty in &base_dirty_paths {
            put_string(&mut tail, dirty);
        }

        let header_len = 12 + tail.len() as u32;
        let mut prefix = Vec::with_capacity(
            header_len as usize + file_section.len() + tri_section.len() + postings_blob.len(),
        );
        prefix.extend_from_slice(MAGIC);
        prefix.extend_from_slice(&INDEX_FORMAT_VERSION.to_le_bytes());
        prefix.extend_from_slice(&header_len.to_le_bytes());
        prefix.extend_from_slice(&tail);
        prefix.extend_from_slice(&file_section);
        prefix.extend_from_slice(&tri_section);
        prefix.extend_from_slice(&postings_blob);

        // Checksum only the metadata (header + file table + trigram directory).
        // Postings are large and are paged in lazily via mmap; checksuming them
        // here would fault hundreds of MB into RAM on every daemon reload.
        let metadata_len = header_len as usize + file_section.len() + tri_section.len();
        let digest = Sha256::digest(&prefix[..metadata_len]);
        let mut blob = prefix;
        blob.extend_from_slice(&digest);

        // Atomic publish: tmp -> sync -> rename. Never touch base.tidx in place;
        // unlink `.tmp` automatically if any step fails.
        fs::create_dir_all(&target_dir).map_err(|e| format!("create index dir: {e}"))?;
        let gen = GEN.fetch_add(1, Ordering::Relaxed);
        let tmp_path = target_dir.join(format!("base.tidx.{}.{gen}.tmp", std::process::id()));
        let mut tmp_guard = TempFileGuard::new(tmp_path.clone());
        {
            let mut tmp = OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .open(&tmp_path)
                .map_err(|e| format!("open tmp: {e}"))?;
            tmp.write_all(&blob)
                .map_err(|e| format!("write tmp: {e}"))?;
            tmp.sync_all().map_err(|e| format!("sync tmp: {e}"))?;
        }
        fs::rename(&tmp_path, &target_base).map_err(|e| format!("rename base: {e}"))?;
        tmp_guard.disarm();
        if let Ok(dir_file) = File::open(&target_dir) {
            let _ = dir_file.sync_all();
        }

        let segment = BaseSegment::load(&target_base).map_err(|e| format!("reload base: {e}"))?;
        let stats = IndexStats::from_base(&segment);
        let arc = Arc::new(segment);
        if target_shared {
            if let Some(key) = file_identity_key(&target_base) {
                SHARED_TRIGRAM_BASES
                    .get_or_init(|| Mutex::new(HashMap::new()))
                    .lock()
                    .unwrap()
                    .insert(key, Arc::downgrade(&arc));
            }
        }
        // Atomically install the new base with empty overlays so readers never
        // observe stale doc-id tombstones against the fresh segment.
        let remove_stale_wt = target_shared && self.wt_base_path != target_base;
        self.publish_state(
            arc,
            target_base,
            DeltaOverlay::default(),
            Tombstone::new(),
            false,
        );
        if remove_stale_wt {
            let _ = fs::remove_file(&self.wt_base_path);
        }
        *self.last_failed_load.lock().unwrap() = None;
        // A successful build clears any divergence latch.
        self.diverged.store(false, Ordering::SeqCst);
        release_allocator_memory();
        Ok(stats)
    }

    /// Reconcile modified/deleted files against `delta` (when overlaid) or
    /// `base.files` (used on small non-git workspaces when OS watching degraded).
    pub fn reconcile_small_stat(&self) -> usize {
        let (base_arc, delta_meta, tomb_snapshot) = {
            let st = self.state.read().unwrap();
            let Some(b) = st.base.as_ref() else {
                return 0;
            };
            let dm: HashMap<String, (u64, u64)> = st
                .delta
                .iter()
                .map(|(k, v)| (k.clone(), (v.size, v.mtime_ns)))
                .collect();
            (Arc::clone(b), dm, st.tombstone.0.clone())
        };
        let mut dirty: Vec<String> = (0..base_arc.file_count())
            .into_par_iter()
            .filter_map(|doc| {
                let rel = base_arc.path_str(doc as u32)?;
                let expected = if let Some(&(sz, mt)) = delta_meta.get(rel) {
                    Some((sz, mt))
                } else if tomb_snapshot.contains(doc as u32) {
                    None
                } else {
                    let slot = &base_arc.files[doc];
                    Some((slot.size, slot.mtime_ns))
                };
                match open_regular_within(&self.root, rel, u64::MAX) {
                    Ok(Some((_f, md))) => match expected {
                        Some((sz, mt)) if md.len() == sz && metadata_mtime_ns(&md) == mt => None,
                        _ => Some(rel.to_string()),
                    },
                    _ => {
                        if expected.is_some() {
                            Some(rel.to_string())
                        } else {
                            None
                        }
                    }
                }
            })
            .collect();
        // Also check delta-only files (added after base build).
        for (rel, &(sz, mt)) in &delta_meta {
            if base_arc.doc_for_path(rel).is_some() {
                continue;
            }
            match open_regular_within(&self.root, rel, u64::MAX) {
                Ok(Some((_f, md))) if md.len() == sz && metadata_mtime_ns(&md) == mt => {}
                _ => dirty.push(rel.clone()),
            }
        }
        if dirty.is_empty() {
            0
        } else {
            self.apply_dirty_files(&self.root, &dirty)
        }
    }

    /// Reconcile modified, added, AND deleted files against `table`, comparing
    /// `(size, mtime_ns)` against `delta` when overlaid and `base` otherwise.
    pub fn reconcile_small_stat_with_table(&self, table: &PathTable) -> usize {
        let (base_arc, delta_meta, tomb_snapshot) = {
            let st = self.state.read().unwrap();
            let Some(b) = st.base.as_ref() else {
                return 0;
            };
            let dm: HashMap<String, (u64, u64)> = st
                .delta
                .iter()
                .map(|(k, v)| (k.clone(), (v.size, v.mtime_ns)))
                .collect();
            (Arc::clone(b), dm, st.tombstone.0.clone())
        };

        // 1. Check every file in the current table for additions or mtime/size changes.
        let mut dirty: Vec<String> = (0..table.file_count())
            .into_par_iter()
            .filter_map(|i| {
                let rel = table.file_path(i);
                let expected = if let Some(&(sz, mt)) = delta_meta.get(rel) {
                    Some((sz, mt))
                } else if let Some(doc) = base_arc.doc_for_path(rel) {
                    if tomb_snapshot.contains(doc) {
                        None
                    } else {
                        let slot = &base_arc.files[doc as usize];
                        Some((slot.size, slot.mtime_ns))
                    }
                } else {
                    // Brand-new file not in base or delta.
                    None
                };
                match open_regular_within(&self.root, rel, u64::MAX) {
                    Ok(Some((_f, md))) => match expected {
                        Some((sz, mt)) if md.len() == sz && metadata_mtime_ns(&md) == mt => None,
                        _ => Some(rel.to_string()),
                    },
                    _ => Some(rel.to_string()),
                }
            })
            .collect();

        // 2. Detect deletions of files previously indexed in base (not tombstoned) or delta.
        for doc in 0..base_arc.file_count() {
            if tomb_snapshot.contains(doc as u32) {
                continue;
            }
            if let Some(rel) = base_arc.path_str(doc as u32) {
                if !table.contains_file(rel) {
                    dirty.push(rel.to_string());
                }
            }
        }
        for rel in delta_meta.keys() {
            if !table.contains_file(rel) {
                dirty.push(rel.clone());
            }
        }

        if dirty.is_empty() {
            0
        } else {
            dirty.sort_unstable();
            dirty.dedup();
            self.apply_dirty_files(&self.root, &dirty)
        }
    }

    /// Apply created/changed/deleted relative paths to the delta + tombstone.
    pub fn apply_dirty_files(&self, root: &Path, rel_paths: &[String]) -> usize {
        // Normalize and read files outside the write lock.
        let mut prepared: Vec<(String, Option<DeltaFile>)> = Vec::with_capacity(rel_paths.len());
        for raw in rel_paths {
            let cleaned = raw.replace('\\', "/");
            let Some(norm) = normalize_rel(&cleaned) else {
                continue;
            };
            let delta = read_delta_file(root, norm);
            prepared.push((norm.to_string(), delta));
        }
        if prepared.is_empty() {
            return 0;
        }
        let mut changed = 0usize;
        let mut st = self.state.write().unwrap();
        for (rel, delta) in prepared {
            if let Some(base) = st.base.as_ref() {
                if let Some(doc) = base.doc_for_path(&rel) {
                    st.tombstone.insert(doc);
                }
            }
            st.delta.remove(&rel);
            if let Some(df) = delta {
                st.delta.insert(rel, df);
                changed += 1;
            }
        }
        changed
    }

    pub fn needs_compaction(&self) -> bool {
        let st = self.state.read().unwrap();
        (st.tombstone.len() as usize) + st.delta.len() > COMPACTION_THRESHOLD
    }

    /// Fold delta/tombstones into a fresh base and clear the overlays.
    pub fn compact(&self, table: &PathTable) -> Result<IndexStats, String> {
        self.build(table, true)
    }

    /// Zero-copy candidate representation returned to the search verifier so
    /// common queries stop on the first chunk without materializing 500k Strings.
    pub fn candidate_set(
        &self,
        query: &str,
        regex: bool,
        case_sensitive: bool,
    ) -> Result<Option<CandidateSet>, crate::search::SearchError> {
        let expr = extract_query_plan(query, regex, case_sensitive)?;
        if matches!(expr, QueryExpr::Unknown) {
            return Ok(None);
        }
        let st = self.state.read().unwrap();
        let base_arc = match st.base.as_ref() {
            Some(b) => Arc::clone(b),
            None => return Ok(None),
        };

        let mut bitmap = match eval_expr(&expr, &base_arc) {
            Some(bm) => bm,
            None => return Ok(None),
        };
        bitmap |= &base_arc.unread_docs;
        bitmap -= &st.tombstone.0;

        let mut delta_hits: Vec<String> = Vec::new();
        for (path, df) in st.delta.iter() {
            if expr_covers_keys(&expr, &df.trigrams) {
                delta_hits.push(path.clone());
            }
        }
        drop(st);

        if delta_hits.is_empty() {
            Ok(Some(CandidateSet::BaseOnly {
                base: base_arc,
                bitmap,
            }))
        } else {
            let mut paths: Vec<String> =
                Vec::with_capacity(bitmap.len() as usize + delta_hits.len());
            for doc in bitmap.into_iter() {
                if let Some(p) = base_arc.path_str(doc) {
                    paths.push(p.to_string());
                }
            }
            paths.extend(delta_hits);
            paths.sort();
            paths.dedup();
            Ok(Some(CandidateSet::Merged(paths)))
        }
    }

    /// Produce an exact superset of candidate relative paths for `query`.
    /// Returns `Ok(None)` when the index is unavailable or the plan cannot
    /// narrow (caller should parallel-scan).
    pub fn candidate_paths(
        &self,
        query: &str,
        regex: bool,
        case_sensitive: bool,
    ) -> Result<Option<Vec<String>>, crate::search::SearchError> {
        match self.candidate_set(query, regex, case_sensitive)? {
            None => Ok(None),
            Some(CandidateSet::Merged(paths)) => Ok(Some(paths)),
            Some(CandidateSet::BaseOnly { base, bitmap }) => {
                // `base.files` is already sorted and unique, and `bitmap` iterates
                // in ascending `doc_id` order.
                let paths: Vec<String> = bitmap
                    .into_iter()
                    .filter_map(|doc| base.path_str(doc).map(str::to_string))
                    .collect();
                Ok(Some(paths))
            }
        }
    }

    pub fn status(&self) -> IndexStatus {
        let st = self.state.read().unwrap();
        let git = self.git.read().unwrap().clone();
        let tomb_count = st.tombstone.len();
        let delta_count = st.delta.len() as u64;
        let base_exists = st.base_path.exists()
            || self.wt_base_path.exists()
            || self
                .shared_base_path
                .as_ref()
                .is_some_and(|p| p.exists());
        IndexStatus {
            ready: st.base.is_some(),
            base_exists,
            file_count: st.base.as_ref().map(|b| b.file_count()).unwrap_or(0),
            trigram_count: st.base.as_ref().map(|b| b.trigram_count()).unwrap_or(0),
            source_bytes: st.base.as_ref().map(|b| b.header.source_bytes).unwrap_or(0),
            built_at_ms: st.base.as_ref().map(|b| b.header.built_at_ms).unwrap_or(0),
            tombstone_count: tomb_count,
            delta_count,
            needs_compaction: (tomb_count as usize) + (delta_count as usize) > COMPACTION_THRESHOLD,
            shared_base: st.shared_base,
            git,
            index_dir: self.dir().display().to_string(),
        }
    }
}

/// Narrowed candidate set ready for zero-copy streaming verification.
pub enum CandidateSet {
    BaseOnly {
        base: Arc<BaseSegment>,
        bitmap: RoaringBitmap,
    },
    Merged(Vec<String>),
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct IndexStats {
    pub file_count: usize,
    pub trigram_count: usize,
    pub source_bytes: u64,
    pub built_at_ms: u64,
}

impl IndexStats {
    fn from_base(base: &BaseSegment) -> Self {
        Self {
            file_count: base.file_count(),
            trigram_count: base.trigram_count(),
            source_bytes: base.header.source_bytes,
            built_at_ms: base.header.built_at_ms,
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct IndexStatus {
    pub ready: bool,
    pub base_exists: bool,
    pub file_count: usize,
    pub trigram_count: usize,
    pub source_bytes: u64,
    pub built_at_ms: u64,
    pub tombstone_count: u64,
    pub delta_count: u64,
    pub needs_compaction: bool,
    /// Mounted from the shared git-common base with a worktree overlay.
    pub shared_base: bool,
    pub git: GitInfo,
    pub index_dir: String,
}

// ── Build helpers ────────────────────────────────────────────────────────────

struct FileBuild {
    meta: FileMeta,
    trigrams: Vec<[u8; 3]>,
}

fn build_one(root: &Path, rel: &str) -> FileBuild {
    let mut meta = FileMeta {
        path: rel.to_string(),
        size: 0,
        mtime_ns: 0,
        flags: 0,
    };
    let trigrams = match read_regular_within(root, rel, MAX_INDEX_BYTES) {
        Ok(Some((bytes, md))) => {
            meta.size = md.len();
            meta.mtime_ns = metadata_mtime_ns(&md);
            if memchr::memchr(0, &bytes).is_some() {
                meta.flags |= FLAG_UNREAD;
                Vec::new()
            } else {
                extract_trigrams(&bytes)
            }
        }
        _ => {
            meta.flags |= FLAG_UNREAD;
            Vec::new()
        }
    };
    FileBuild { meta, trigrams }
}

fn eval_expr(expr: &QueryExpr, base: &BaseSegment) -> Option<RoaringBitmap> {
    match expr {
        QueryExpr::Unknown => None,
        QueryExpr::Literal(bytes) => {
            let tris = literal_trigrams(bytes);
            let mut acc: Option<RoaringBitmap> = None;
            for tri in &tris {
                let bm = base.bitmap_for_tri(tri);
                match acc {
                    None => acc = Some(bm),
                    Some(mut a) => {
                        a &= &bm;
                        // Intersection can only shrink: once empty, every
                        // remaining trigram is redundant.
                        if a.is_empty() {
                            return Some(a);
                        }
                        acc = Some(a);
                    }
                }
                if acc.as_ref().is_some_and(RoaringBitmap::is_empty) {
                    return Some(acc.unwrap_or_default());
                }
            }
            Some(acc.unwrap_or_default())
        }
        QueryExpr::All(children) => {
            let mut acc: Option<RoaringBitmap> = None;
            for child in children {
                match eval_expr(child, base) {
                    None => {}
                    Some(bm) => match acc {
                        None => acc = Some(bm),
                        Some(mut a) => {
                            a &= &bm;
                            acc = Some(a);
                        }
                    },
                }
            }
            acc
        }
        QueryExpr::Any(children) => {
            let mut acc = RoaringBitmap::new();
            for child in children {
                match eval_expr(child, base) {
                    None => return None,
                    Some(bm) => acc |= &bm,
                }
            }
            Some(acc)
        }
    }
}

fn expr_covers_keys(expr: &QueryExpr, keys: &[[u8; 3]]) -> bool {
    match expr {
        QueryExpr::Unknown => true,
        QueryExpr::Literal(bytes) => {
            if bytes.len() < 3 {
                return true;
            }
            bytes
                .windows(3)
                .all(|w| keys.binary_search(&[w[0], w[1], w[2]]).is_ok())
        }
        QueryExpr::All(children) => children.iter().all(|c| expr_covers_keys(c, keys)),
        QueryExpr::Any(children) => children.iter().any(|c| expr_covers_keys(c, keys)),
    }
}

// ── Serialization / loading ───────────────────────────────────────────────────

fn put_string(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(&(s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
}

struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }
    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }
    fn take(&mut self, n: usize) -> io::Result<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|&e| e <= self.data.len())
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "index section truncated"))?;
        let slice = &self.data[self.pos..end];
        self.pos = end;
        Ok(slice)
    }
    fn u32(&mut self) -> io::Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn u64(&mut self) -> io::Result<u64> {
        Ok(u64::from_le_bytes(self.take(8)?.try_into().unwrap()))
    }
    fn skip_string(&mut self) -> io::Result<()> {
        let len = self.u32()? as usize;
        let _ = self.take(len)?;
        Ok(())
    }
    fn string(&mut self) -> io::Result<String> {
        let len = self.u32()? as usize;
        let bytes = self.take(len)?;
        String::from_utf8(bytes.to_vec())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid utf8 in index"))
    }
}

impl BaseSegment {
    pub fn load(path: &Path) -> io::Result<Self> {
        let file = File::open(path)?;
        let file_len = file.metadata()?.len();
        if file_len < 12 + 32 {
            return Err(invalid("file too small"));
        }
        let mmap = unsafe { memmap2::Mmap::map(&file) }?;
        let data: &[u8] = &mmap;

        if data.len() < 12 + 32 {
            return Err(invalid("file too small"));
        }
        if &data[0..4] != MAGIC {
            return Err(invalid("bad magic"));
        }
        let version = u32::from_le_bytes(data[4..8].try_into().unwrap());
        if version != INDEX_FORMAT_VERSION {
            return Err(invalid("unsupported version"));
        }
        let header_len = u32::from_le_bytes(data[8..12].try_into().unwrap()) as usize;
        let body_end = data.len() - 32;
        if header_len < 12 || header_len > body_end {
            return Err(invalid("bad header length"));
        }

        // First zero-allocation pass over the header to extract and validate
        // section bounds so we verify SHA-256 BEFORE allocating any `Vec` or `String`.
        let (ft_abs, ft_end, tri_abs, tri_end, post_abs, post_end) = {
            let mut probe = Cursor::new(&data[12..header_len]);
            let _flags = probe.u32()?;
            let _file_count = probe.u32()?;
            let _trigram_count = probe.u32()?;
            let _source_bytes = probe.u64()?;
            let _built_at_ms = probe.u64()?;
            let _git_index_mtime_ns = probe.u64()?;
            probe.skip_string()?; // head
            probe.skip_string()?; // common_dir
            let ft_off = probe.u64()?;
            let ft_len = probe.u64()?;
            let tri_off = probe.u64()?;
            let tri_len = probe.u64()?;
            let post_off = probe.u64()?;
            let post_len = probe.u64()?;

            let body_start = header_len as u64;
            let ft_abs = body_start
                .checked_add(ft_off)
                .ok_or_else(|| invalid("ft_off overflow"))?;
            let ft_end = ft_abs
                .checked_add(ft_len)
                .ok_or_else(|| invalid("ft_end overflow"))?;
            let tri_abs = body_start
                .checked_add(tri_off)
                .ok_or_else(|| invalid("tri_off overflow"))?;
            let tri_end = tri_abs
                .checked_add(tri_len)
                .ok_or_else(|| invalid("tri_end overflow"))?;
            let post_abs = body_start
                .checked_add(post_off)
                .ok_or_else(|| invalid("post_off overflow"))?;
            let post_end = post_abs
                .checked_add(post_len)
                .ok_or_else(|| invalid("post_end overflow"))?;

            if ft_abs != body_start
                || tri_abs != ft_end
                || post_abs != tri_end
                || post_end != body_end as u64
            {
                return Err(invalid("invalid section layout"));
            }
            (ft_abs, ft_end, tri_abs, tri_end, post_abs, post_end)
        };

        // Verify the metadata SHA-256 checksum BEFORE any heap allocations.
        let tri_end_usize =
            usize::try_from(tri_end).map_err(|_| invalid("tri_end exceeds usize"))?;
        let expected = &data[body_end..];
        let digest = Sha256::digest(&data[..tri_end_usize]);
        if digest.as_slice() != expected {
            return Err(invalid("checksum mismatch"));
        }

        // Now safely parse header fields.
        let mut cur = Cursor::new(&data[12..header_len]);
        let flags = cur.u32()?;
        let file_count = cur.u32()?;
        let trigram_count = cur.u32()?;
        let source_bytes = cur.u64()?;
        let built_at_ms = cur.u64()?;
        let git_index_mtime_ns = cur.u64()?;
        let head = cur.string()?;
        let common_dir = cur.string()?;
        let _ft_off = cur.u64()?;
        let ft_len = cur.u64()?;
        let _tri_off = cur.u64()?;
        let tri_len = cur.u64()?;
        let _post_off = cur.u64()?;
        let _post_len = cur.u64()?;
        // v2 appended fields.
        let base_root = cur.string()?;
        let head_oid = cur.string()?;
        let dirty_count = cur.u32()? as usize;
        // Each dirty path string has at least a 4-byte length prefix.
        if dirty_count > cur.remaining() / 4 {
            return Err(invalid("dirty path count exceeds header"));
        }
        let mut base_dirty_paths = Vec::with_capacity(dirty_count);
        for _ in 0..dirty_count {
            base_dirty_paths.push(cur.string()?);
        }
        if cur.remaining() != 0 {
            return Err(invalid("trailing bytes in header"));
        }

        let header = HeaderInfo {
            flags,
            file_count,
            trigram_count,
            source_bytes,
            built_at_ms,
            base_root,
            head_oid: head_oid.clone(),
            base_dirty_paths,
            git: GitInfo {
                git_dir: None,
                common_dir: if common_dir.is_empty() {
                    None
                } else {
                    Some(common_dir)
                },
                head: if head.is_empty() { None } else { Some(head) },
                head_oid: if head_oid.is_empty() { None } else { Some(head_oid) },
                index_path: None,
                index_mtime_ns: git_index_mtime_ns,
            },
        };

        // Bound file/trigram capacities by section sizes.
        let min_ft_bytes = (file_count as u64)
            .checked_mul(24)
            .ok_or_else(|| invalid("file count overflow"))?;
        if min_ft_bytes > ft_len {
            return Err(invalid("file count exceeds file table size"));
        }
        let exact_tri_bytes = (trigram_count as u64)
            .checked_mul(19)
            .ok_or_else(|| invalid("trigram count overflow"))?;
        if exact_tri_bytes != tri_len {
            return Err(invalid("trigram directory size mismatch"));
        }

        // Parse file table into compact slots whose path offsets point directly
        // into the mmap. UTF-8 is validated once here so `path_str` is infallible.
        let ft_abs_usize = usize::try_from(ft_abs).map_err(|_| invalid("ft_abs overflow"))?;
        let ft_end_usize = usize::try_from(ft_end).map_err(|_| invalid("ft_end overflow"))?;
        let mut ft_cur = Cursor::new(&data[ft_abs_usize..ft_end_usize]);
        let mut files = Vec::with_capacity(file_count as usize);
        let mut unread_docs = RoaringBitmap::new();
        let mut prev_path: Option<&[u8]> = None;
        for doc_id in 0..file_count {
            let path_len = ft_cur.u32()? as usize;
            let size = ft_cur.u64()?;
            let mtime_ns = ft_cur.u64()?;
            let fflags = ft_cur.u32()?;
            let path_off = ft_abs_usize
                .checked_add(ft_cur.pos)
                .ok_or_else(|| invalid("path offset overflow"))?;
            let path_off_u32 =
                u32::try_from(path_off).map_err(|_| invalid("path offset exceeds u32"))?;
            let path_bytes = ft_cur.take(path_len)?;
            if std::str::from_utf8(path_bytes).is_err() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "bad path utf8",
                ));
            }
            // doc id == sorted index; enforce the invariant binary search relies on.
            if let Some(prev) = prev_path {
                if prev > path_bytes {
                    return Err(invalid("file table not sorted"));
                }
            }
            prev_path = Some(path_bytes);
            if fflags & FLAG_UNREAD != 0 {
                unread_docs.insert(doc_id);
            }
            files.push(FileSlot {
                path_off: path_off_u32,
                path_len: path_len as u32,
                size,
                mtime_ns,
                flags: fflags,
            });
        }
        if ft_cur.remaining() != 0 || files.len() != file_count as usize {
            return Err(invalid("file count mismatch"));
        }

        // Parse trigram directory.
        let tri_abs_usize = usize::try_from(tri_abs).map_err(|_| invalid("tri_abs overflow"))?;
        let mut tri_cur = Cursor::new(&data[tri_abs_usize..tri_end_usize]);
        let mut tris = Vec::with_capacity(trigram_count as usize);
        for _ in 0..trigram_count {
            let key_bytes = tri_cur.take(3)?;
            let mut key = [0u8; 3];
            key.copy_from_slice(key_bytes);
            let off = tri_cur.u64()?;
            let len = tri_cur.u64()?;
            let abs_off = post_abs
                .checked_add(off)
                .ok_or_else(|| invalid("posting offset overflow"))?;
            let abs_end = abs_off
                .checked_add(len)
                .ok_or_else(|| invalid("posting end overflow"))?;
            if abs_end > post_end {
                return Err(invalid("posting out of bounds"));
            }
            tris.push(TriEntry { key, abs_off, len });
        }
        // Directory must be sorted for binary search.
        if tris.windows(2).any(|w| w[0].key >= w[1].key) {
            return Err(invalid("trigram directory not sorted"));
        }

        Ok(Self {
            path: path.to_path_buf(),
            header,
            files,
            unread_docs,
            tris,
            mmap,
            _file: file,
        })
    }
}

fn invalid(msg: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg.to_string())
}

/// Return freed heap pages from temporary rayon build arenas back to the OS.
pub(crate) fn release_allocator_memory() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        extern "C" {
            fn malloc_trim(pad: usize) -> libc::c_int;
        }
        let _ = malloc_trim(0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_literal_and_regex() {
        assert!(matches!(
            extract_query_plan("abc", false, false),
            Ok(QueryExpr::Literal(_))
        ));
        assert!(matches!(
            extract_query_plan("ab", false, false),
            Ok(QueryExpr::Unknown)
        ));
        let plan = extract_query_plan("foo|bar", true, false).unwrap();
        assert!(matches!(plan, QueryExpr::Any(_)));
        let plan = extract_query_plan("foo.bar", true, false).unwrap();
        // Concat of literals/classes is an All.
        assert!(matches!(plan, QueryExpr::All(_) | QueryExpr::Literal(_)));
        assert!(extract_query_plan("([", true, false).is_err());

        // Case-insensitive non-ASCII literal splits at non-ASCII bytes.
        assert_eq!(
            extract_query_plan("über", false, false).unwrap(),
            QueryExpr::Literal(b"ber".to_vec())
        );
        assert_eq!(
            extract_query_plan("übe", false, false).unwrap(),
            QueryExpr::Unknown
        );
        // Case-sensitive non-ASCII literal keeps exact UTF-8 bytes.
        assert!(matches!(
            extract_query_plan("übe", false, true),
            Ok(QueryExpr::Literal(_))
        ));
    }

    #[test]
    fn trigrams_basic() {
        let t = extract_trigrams(b"Hello World");
        assert!(t.contains(&[b'h', b'e', b'l']));
        assert!(t.windows(2).all(|w| w[0] < w[1]));
    }
}
