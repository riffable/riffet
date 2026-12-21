//! Compact workspace path table, gitignore-aware scanning and the faithful
//! Rust port of `file-index.ts#scoreName` / `rankPaths`.

use crate::scope::{
    is_git_metadata_path, is_regular_file_no_follow, is_safe_relative, is_secret_filename,
};
use ignore::WalkBuilder;
use memchr::memchr;
use rayon::prelude::*;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

/// A ranked path result.
#[derive(Debug, Clone, PartialEq)]
pub struct RankedPath {
    pub path: String,
    pub directory: bool,
    pub score: i64,
}

/// A monorepo module marker location, matching `modules.ts#CodeModule`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct CodeModule {
    pub path: String,
    pub name: String,
    pub marker: String,
}

/// Compact entry referencing slices inside [`PathTable::arena`].
#[derive(Clone, Copy, Debug)]
struct Entry {
    path_off: u32,
    path_len: u32,
    lower_off: u32,
    lower_len: u32,
}

/// 64-bit FNV-1a hash of a byte slice (used only as a [`PathTable::base_index`]
/// bucket key; every hit is verified by exact slice comparison).
#[inline]
fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// Flat byte-arena path table.
///
/// Memory layout for 500k paths: one contiguous `arena` holding every path
/// followed by its lower-cased basename, one 16-byte [`Entry`] per file/dir,
/// and a basename hash bucket map. The previous design additionally kept four
/// owned `String` collections (`files`/`dirs` sets plus `file_list`/`dir_list`
/// vectors), which roughly quadrupled resident memory.
///
/// `entries[0..dir_start]` are sorted unique regular files;
/// `entries[dir_start..]` are sorted unique parent directories.
#[derive(Clone)]
pub struct PathTable {
    /// Contiguous storage of `path` bytes then lower-case basename bytes.
    arena: Vec<u8>,
    /// File entries first (sorted), then directory entries (sorted).
    entries: Vec<Entry>,
    dir_start: usize,
    /// FNV-1a of the exact-case basename -> file entry indices. Hash collisions
    /// are harmless because [`PathTable::resolve_unique_suffix`] verifies the
    /// exact basename slice before accepting a candidate.
    base_index: HashMap<u64, Vec<u32>>,
}

impl Default for PathTable {
    fn default() -> Self {
        Self::empty()
    }
}

impl PathTable {
    pub fn empty() -> Self {
        Self {
            arena: Vec::new(),
            entries: Vec::new(),
            dir_start: 0,
            base_index: HashMap::new(),
        }
    }

    /// Build a table from an already-collected list of project-relative files.
    pub fn from_files(file_paths: Vec<String>) -> Self {
        let mut files: Vec<String> = file_paths
            .into_iter()
            .map(|p| normalize_rel(&p))
            .filter(|p| !p.is_empty())
            .collect();
        files.sort();
        files.dedup();
        let mut table = Self::empty();
        table.rebuild_from_sorted(files);
        table
    }

    /// Number of regular files in the table.
    pub fn file_count(&self) -> usize {
        self.dir_start
    }

    /// Number of deduplicated parent directories in the table.
    pub fn dir_count(&self) -> usize {
        self.entries.len() - self.dir_start
    }

    pub fn dir_start(&self) -> usize {
        self.dir_start
    }

    /// Zero-copy regular-file relative path at entry index `i`.
    pub fn file_path(&self, i: usize) -> &str {
        self.path_str(i)
    }

    /// Zero-copy directory relative path at directory index `i`
    /// (`0..dir_count`).
    pub fn dir_path(&self, i: usize) -> &str {
        self.path_str(self.dir_start + i)
    }

    /// Sorted regular-file relative paths (zero-copy slices into the arena).
    pub fn file_iter(&self) -> impl Iterator<Item = &str> {
        self.entries[..self.dir_start]
            .iter()
            .map(move |e| self.entry_str(e, e.path_off, e.path_len))
    }

    /// Sorted deduplicated directory relative paths (zero-copy slices).
    pub fn dir_iter(&self) -> impl Iterator<Item = &str> {
        self.entries[self.dir_start..]
            .iter()
            .map(move |e| self.entry_str(e, e.path_off, e.path_len))
    }

    /// Owned copy of the sorted directory list (needed by the watcher API).
    pub fn directories_vec(&self) -> Vec<String> {
        self.dir_iter().map(str::to_string).collect()
    }

    /// O(log N) exact membership test over the sorted file entries.
    pub fn contains_file(&self, rel: &str) -> bool {
        let rel = normalize_rel(rel);
        self.entries[..self.dir_start]
            .binary_search_by(|e| {
                let path = self.entry_str(e, e.path_off, e.path_len);
                path.cmp(rel.as_str())
            })
            .is_ok()
    }

    /// Rough resident footprint of the compact table (arena + entries + the
    /// basename bucket map). Used by memory reporting and compactness tests.
    pub fn estimated_bytes(&self) -> usize {
        let arena = self.arena.capacity();
        let entries = self.entries.capacity() * std::mem::size_of::<Entry>();
        // HashMap bucket array + per-bucket Vec allocations are the bulk.
        let buckets = self.base_index.capacity()
            * (std::mem::size_of::<u64>() + std::mem::size_of::<Vec<u32>>());
        let vecs: usize = self
            .base_index
            .values()
            .map(|v| v.capacity() * std::mem::size_of::<u32>())
            .sum();
        arena + entries + buckets + vecs
    }

    fn entry_str(&self, _e: &Entry, off: u32, len: u32) -> &str {
        let start = off as usize;
        let end = start + len as usize;
        std::str::from_utf8(&self.arena[start..end]).unwrap_or("")
    }

    fn path_str(&self, index: usize) -> &str {
        let e = &self.entries[index];
        self.entry_str(e, e.path_off, e.path_len)
    }

    fn lower_str(&self, index: usize) -> &str {
        let e = &self.entries[index];
        let start = e.lower_off as usize;
        let end = start + e.lower_len as usize;
        std::str::from_utf8(&self.arena[start..end]).unwrap_or("")
    }

    /// Insert or refresh one relative file path.
    pub fn upsert_file(&mut self, rel: &str) {
        self.apply_changes(&[rel.to_string()], &[]);
    }

    /// Remove a file path and any directories left without files.
    pub fn remove_path(&mut self, rel: &str) {
        self.apply_changes(&[], &[rel.to_string()]);
    }

    /// Returns true when applying `upserts`/`removes` would alter the file set.
    /// Lets `RwLock<Arc<PathTable>>` skip copy-on-write cloning on pure content
    /// edits while a long search/build holds a snapshot `Arc`.
    pub fn would_change(&self, upserts: &[String], removes: &[String]) -> bool {
        let upsert_set: std::collections::HashSet<String> = upserts
            .iter()
            .map(|p| normalize_rel(p))
            .filter(|p| !p.is_empty())
            .collect();
        for rel in removes {
            let norm = normalize_rel(rel);
            if !norm.is_empty() && !upsert_set.contains(&norm) && self.contains_file(&norm) {
                return true;
            }
        }
        for norm in &upsert_set {
            if !self.contains_file(norm) {
                return true;
            }
        }
        false
    }

    /// Batch update used by the watcher / `notify_dirty`: rebuild once.
    ///
    /// A pure content edit of an already-known file changes neither the file
    /// set nor the directory set, so this short-circuits in O(log N) without
    /// touching the arena. Otherwise the new sorted file list is merged from
    /// [`Self::file_iter`] and the diff and the arena is rebuilt exactly once.
    pub fn apply_changes(&mut self, upserts: &[String], removes: &[String]) {
        let mut norm_ups: Vec<String> = upserts
            .iter()
            .map(|p| normalize_rel(p))
            .filter(|p| !p.is_empty())
            .collect();
        norm_ups.sort();
        norm_ups.dedup();

        let mut norm_rm: Vec<String> = removes
            .iter()
            .map(|p| normalize_rel(p))
            .filter(|p| !p.is_empty())
            .collect();
        norm_rm.sort();
        norm_rm.dedup();

        // A path re-added in the same batch is not removed.
        let upsert_set: std::collections::HashSet<&str> =
            norm_ups.iter().map(String::as_str).collect();
        norm_rm.retain(|p| !upsert_set.contains(p.as_str()));
        let remove_set: std::collections::HashSet<&str> =
            norm_rm.iter().map(String::as_str).collect();

        // O(log N) short-circuit: no removal that exists and no genuinely new
        // upsert means the canonical file set is unchanged.
        let mut changed = false;
        for rel in &norm_rm {
            if self.contains_file(rel) {
                changed = true;
                break;
            }
        }
        let mut additions: Vec<&str> = Vec::new();
        if !changed {
            for rel in &norm_ups {
                if !self.contains_file(rel) {
                    changed = true;
                    additions.push(rel.as_str());
                }
            }
        } else {
            for rel in &norm_ups {
                if !self.contains_file(rel) {
                    additions.push(rel.as_str());
                }
            }
        }
        if !changed {
            return;
        }
        additions.sort_unstable();
        additions.dedup();

        // Merge the sorted current file list (minus removals) with the sorted
        // additions. Both streams are already ordered.
        let mut merged: Vec<String> = Vec::with_capacity(self.file_count() + additions.len());
        let mut cur = self
            .file_iter()
            .filter(|p| !remove_set.contains(*p))
            .peekable();
        let mut add = additions.into_iter().peekable();
        loop {
            match (cur.peek(), add.peek()) {
                (Some(&c), Some(&a)) => {
                    if c <= a {
                        merged.push(c.to_string());
                        cur.next();
                    } else {
                        merged.push(a.to_string());
                        add.next();
                    }
                }
                (Some(_), None) => {
                    merged.push(cur.next().unwrap().to_string());
                }
                (None, Some(_)) => {
                    merged.push(add.next().unwrap().to_string());
                }
                (None, None) => break,
            }
        }
        // End the immutable borrow of `self` held by `cur` before rebuilding.
        drop(cur);
        drop(add);
        merged.dedup();
        self.rebuild_from_sorted(merged);
    }

    /// Rebuild arena/entries/base-index from a sorted, unique file list.
    fn rebuild_from_sorted(&mut self, files: Vec<String>) {
        // Derive sorted unique parent directories from the sorted file list.
        let mut dirs: Vec<String> = Vec::new();
        for file in &files {
            let mut start = 0;
            while let Some(slash) = file[start..].find('/') {
                let at = start + slash;
                let dir = &file[..at];
                if dirs.last().map(String::as_str) != Some(dir) {
                    dirs.push(dir.to_string());
                }
                start = at + 1;
            }
        }
        // The prefix chain of sorted files is already lexicographically sorted,
        // but guard against any ordering surprise with an explicit sort/dedup.
        dirs.sort();
        dirs.dedup();

        self.arena.clear();
        self.entries.clear();
        self.base_index.clear();
        self.arena.reserve(files.len() * 40);
        self.entries.reserve(files.len() + dirs.len());

        let push = |arena: &mut Vec<u8>, path: &str, lower: &str| -> Entry {
            let path_off = arena.len() as u32;
            arena.extend_from_slice(path.as_bytes());
            let path_len = path.len() as u32;
            let lower_off = arena.len() as u32;
            arena.extend_from_slice(lower.as_bytes());
            let lower_len = lower.len() as u32;
            Entry {
                path_off,
                path_len,
                lower_off,
                lower_len,
            }
        };

        for (index, path) in files.iter().enumerate() {
            let base = basename(path);
            let lower = base.to_ascii_lowercase();
            let entry = push(&mut self.arena, path, &lower);
            self.entries.push(entry);
            let hash = fnv1a64(base.as_bytes());
            self.base_index
                .entry(hash)
                .or_insert_with(Vec::new)
                .push(index as u32);
        }
        self.dir_start = self.entries.len();

        for dir in &dirs {
            let base = basename(dir);
            let lower = base.to_ascii_lowercase();
            let entry = push(&mut self.arena, dir, &lower);
            self.entries.push(entry);
        }
    }

    // ── Ranking ──────────────────────────────────────────────────────────────

    /// Faithful port of `rankPaths`. `limit`/`offset` paginate the top matches;
    /// `within` is an optional project-relative path prefix.
    pub fn rank_paths(
        &self,
        query: &str,
        limit: usize,
        offset: usize,
        within: &str,
    ) -> Vec<RankedPath> {
        let want = limit.saturating_add(offset);
        if want == 0 {
            return Vec::new();
        }
        let trimmed = query.trim().to_ascii_lowercase();
        let mut parts: Vec<&str> = trimmed.split('/').filter(|p| !p.is_empty()).collect();
        let name = match parts.pop() {
            Some(n) if !n.is_empty() => n.to_string(),
            _ => return Vec::new(),
        };
        let first = name.as_bytes()[0];
        let within_trimmed = within.trim_start_matches("./");
        let within_ends_slash = within_trimmed.ends_with('/');
        let within_clean = within_trimmed.trim_end_matches('/');

        // Parallel scoring with a bounded per-worker top-K reduction. Each
        // worker retains at most `want` candidates, so a 500k-path repository
        // never materialises all scored matches at once.
        let top = self
            .entries
            .par_iter()
            .enumerate()
            .fold(
                || Vec::new(),
                |mut top: Vec<TopEntry>, (index, _entry)| {
                    let lower = self.lower_str(index);
                    // Most names lack the first query letter: skip before scoring.
                    if memchr(first, lower.as_bytes()).is_none() {
                        return top;
                    }
                    let item = self.path_str(index);
                    if !within_clean.is_empty()
                        && !within_matches_boundary(item, within_clean, within_ends_slash)
                    {
                        return top;
                    }
                    let base = basename(item);
                    let mut score = score_name(base, &name, lower);
                    if score == 0 {
                        return top;
                    }
                    if !parts.is_empty() {
                        let lower_len_chars = lower.chars().count();
                        let item_len_chars = item.chars().count();
                        let cut = item_len_chars
                            .saturating_sub(lower_len_chars)
                            .saturating_sub(1);
                        let dir_prefix: String = item.chars().take(cut).collect();
                        let dir = format!("/{}/", dir_prefix.to_ascii_lowercase());
                        let mut from = 0usize;
                        for part in &parts {
                            let whole = find_str_from(&dir, &format!("/{part}/"), from);
                            let start = if whole.is_some() {
                                whole
                            } else {
                                find_str_from(&dir, &format!("/{part}"), from)
                            };
                            let found = match start {
                                Some(at) => Some(at + 1),
                                None => find_str_from(&dir, part, from),
                            };
                            let found = match found {
                                Some(at) => at,
                                None => {
                                    score = 0;
                                    break;
                                }
                            };
                            if whole.is_some() {
                                score += 400;
                            } else if start.is_some() {
                                score += 200;
                            }
                            from = found + part.chars().count();
                        }
                        if score == 0 {
                            return top;
                        }
                    }
                    if index >= self.dir_start {
                        score -= 3_500;
                    }
                    let depth = item.chars().filter(|c| *c == '/').count().min(63);
                    score = score * 64 - depth as i64;
                    let path_len = utf16_len(item);
                    insert_top(&mut top, (index, score, path_len), want);
                    top
                },
            )
            .reduce(
                || Vec::new(),
                |mut a, b| {
                    a.extend(b);
                    a.sort_by(|x, y| rank_order(x, y));
                    a.truncate(want);
                    a
                },
            );

        top.into_iter()
            .skip(offset)
            .take(limit)
            .map(|(index, score, _len)| RankedPath {
                path: self.path_str(index).to_string(),
                directory: index >= self.dir_start,
                score,
            })
            .collect()
    }

    // ── Modules ──────────────────────────────────────────────────────────────

    /// Port of `modulesOf`: the first marker per directory wins, modules are
    /// sorted by path.
    pub fn modules_of(&self, project_name: &str) -> Vec<CodeModule> {
        const MARKERS: &[&str] = &[
            "build.gradle",
            "build.gradle.kts",
            "package.json",
            "Cargo.toml",
            "go.mod",
            "pyproject.toml",
            "setup.py",
            "Package.swift",
            "pubspec.yaml",
            "Podfile",
        ];
        let is_marker = |name: &str| MARKERS.contains(&name) || name.ends_with(".csproj");

        let mut first_marker: BTreeMap<String, String> = BTreeMap::new();
        for path in self.file_iter() {
            let name = basename(path);
            if !is_marker(name) {
                continue;
            }
            let dir = match path.rfind('/') {
                Some(at) => &path[..at],
                None => "",
            };
            // Files are sorted, so the first marker per directory wins.
            first_marker
                .entry(dir.to_string())
                .or_insert_with(|| name.to_string());
        }
        let mut modules: Vec<CodeModule> = first_marker
            .into_iter()
            .map(|(dir, marker)| CodeModule {
                name: if dir.is_empty() {
                    project_name.to_string()
                } else {
                    basename(&dir).to_string()
                },
                path: dir,
                marker,
            })
            .collect();
        modules.sort_by(|a, b| a.path.cmp(&b.path));
        modules
    }

    // ── Suffix resolution ────────────────────────────────────────────────────

    /// Unique suffix match for `mention`, mirroring
    /// `WorkspaceService.readablePath`: exactly one regular file whose path is
    /// `mention` or ends with `/{mention}`. Returns `None` for zero or many.
    pub fn resolve_unique_suffix(&self, mention: &str) -> Option<String> {
        let mention = mention.strip_prefix("./").unwrap_or(mention);
        if mention.is_empty()
            || mention.starts_with('/')
            || mention.starts_with('~')
            || mention.split('/').any(|seg| seg == "..")
        {
            return None;
        }
        let last = mention.rsplit('/').next().unwrap_or(mention);
        let candidates = self.base_index.get(&fnv1a64(last.as_bytes()))?;
        let mut named: Option<&str> = None;
        for &index in candidates {
            let index = index as usize;
            let file = self.path_str(index);
            // Exact basename slice check defeats FNV hash collisions.
            if basename(file) != last {
                continue;
            }
            if file == mention || file.ends_with(&format!("/{mention}")) {
                if named.is_some() {
                    return None;
                }
                named = Some(file);
            }
        }
        named.map(str::to_string)
    }
}

fn within_matches_boundary(item: &str, within: &str, require_slash: bool) -> bool {
    if !require_slash && item == within {
        return true;
    }
    let ib = item.as_bytes();
    let wb = within.as_bytes();
    ib.len() > wb.len() && &ib[..wb.len()] == wb && ib[wb.len()] == b'/'
}

fn normalize_rel(rel: &str) -> String {
    rel.trim_start_matches("./").replace('\\', "/")
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// One candidate in the bounded top-K reduction: `(entry index, final score,
/// UTF-16 path length)`.
type TopEntry = (usize, i64, usize);

/// Total ordering matching `rankPaths`'s comparator: score descending, then
/// shorter path first, then entry index ascending (stable tie-break that
/// mirrors the JS loop's index order).
fn rank_order(a: &TopEntry, b: &TopEntry) -> std::cmp::Ordering {
    b.1.cmp(&a.1).then(a.2.cmp(&b.2)).then(a.0.cmp(&b.0))
}

/// Insert `cand` into a best-first sorted vector capped at `cap`, dropping the
/// worst entry when full.
fn insert_top(top: &mut Vec<TopEntry>, cand: TopEntry, cap: usize) {
    if cap == 0 {
        return;
    }
    if top.len() >= cap && rank_order(&cand, top.last().unwrap()) == std::cmp::Ordering::Greater {
        return;
    }
    let pos = top.partition_point(|x| rank_order(x, &cand) == std::cmp::Ordering::Less);
    top.insert(pos, cand);
    if top.len() > cap {
        top.pop();
    }
}

/// Char-indexed substring search, returning the char index of `needle` at or
/// after `from_char`. Short names/queries make the linear scan cheap and keeps
/// indices aligned with [`word_starts`].
fn find_str_from(haystack: &str, needle: &str, from_char: usize) -> Option<usize> {
    let h: Vec<char> = haystack.chars().collect();
    let n: Vec<char> = needle.chars().collect();
    if n.is_empty() {
        return Some(from_char.min(h.len()));
    }
    if from_char >= h.len() || n.len() > h.len() {
        return None;
    }
    let last = h.len() - n.len();
    'outer: for i in from_char..=last {
        for (j, nc) in n.iter().enumerate() {
            if h[i + j] != *nc {
                continue 'outer;
            }
        }
        return Some(i);
    }
    None
}

// ── Scoring port ─────────────────────────────────────────────────────────────

fn is_upper(code: u32) -> bool {
    (b'A' as u32..=b'Z' as u32).contains(&code)
}
fn is_lower(code: u32) -> bool {
    (b'a' as u32..=b'z' as u32).contains(&code)
}
fn is_digit(code: u32) -> bool {
    (b'0' as u32..=b'9' as u32).contains(&code)
}
fn is_separator(code: u32) -> bool {
    code == b'/' as u32
        || code == b'_' as u32
        || code == b'-' as u32
        || code == b'.' as u32
        || code == b' ' as u32
}

/// Word-start flags for the original-case name, port of `wordStarts`.
fn word_starts(name: &str) -> Vec<bool> {
    let chars: Vec<char> = name.chars().collect();
    let mut starts = vec![false; chars.len()];
    for (index, ch) in chars.iter().enumerate() {
        let code = *ch as u32;
        if index == 0 {
            starts[index] = true;
            continue;
        }
        let prev = chars[index - 1] as u32;
        starts[index] = is_separator(prev)
            || (is_upper(code) && (is_lower(prev) || is_digit(prev)))
            || (is_digit(code) && !is_digit(prev));
    }
    starts
}

struct LetterPlacement {
    score: i64,
    initials: bool,
}

/// Port of the inner `letters(...)` helper.
fn letters(
    lower: &[char],
    starts: &[bool],
    query: &str,
    prefer_starts: bool,
) -> Option<LetterPlacement> {
    let query_chars: Vec<char> = query.chars().collect();
    let mut score = 0i64;
    let mut position = 0usize;
    let mut run = 0i64;
    let mut initials = true;

    for ch in query_chars {
        let mut found: isize = -1;
        let mut index = position;
        while index < lower.len() {
            if lower[index] == ch {
                if found < 0 {
                    found = index as isize;
                }
                if !prefer_starts || starts.get(index).copied().unwrap_or(false) {
                    found = index as isize;
                    break;
                }
            }
            index += 1;
        }
        if found < 0 {
            return None;
        }
        let found = found as usize;
        let is_start = starts.get(found).copied().unwrap_or(false);
        if !is_start {
            initials = false;
        }
        if found == position && position > 0 {
            run += 1;
        } else {
            run = 0;
        }
        let gap = (found - position) as i64;
        score += (if is_start { 12 } else { 1 }) + run * 6 - gap.min(8);
        position = found + 1;
    }
    Some(LetterPlacement { score, initials })
}

/// Whether byte index `i` is a word start in an ASCII name, matching
/// `wordStarts`. Computing this on demand avoids allocating a `Vec<bool>` for
/// every scored path.
#[inline]
fn word_start_at(name: &[u8], i: usize) -> bool {
    if i == 0 {
        return true;
    }
    let code = name[i] as u32;
    let prev = name[i - 1] as u32;
    is_separator(prev)
        || (is_upper(code) && (is_lower(prev) || is_digit(prev)))
        || (is_digit(code) && !is_digit(prev))
}

/// Zero-allocation ASCII port of `letters(...)`.
fn letters_ascii(
    lower: &[u8],
    name: &[u8],
    query: &[u8],
    prefer_starts: bool,
) -> Option<LetterPlacement> {
    let mut score = 0i64;
    let mut position = 0usize;
    let mut run = 0i64;
    let mut initials = true;

    for &ch in query {
        let mut found: Option<usize> = None;
        let mut index = position;
        while index < lower.len() {
            if lower[index] == ch {
                if found.is_none() {
                    found = Some(index);
                }
                if !prefer_starts || word_start_at(name, index) {
                    found = Some(index);
                    break;
                }
            }
            index += 1;
        }
        let found = found?;
        if !word_start_at(name, found) {
            initials = false;
        }
        if found == position && position > 0 {
            run += 1;
        } else {
            run = 0;
        }
        let gap = (found - position) as i64;
        score += (if word_start_at(name, found) { 12 } else { 1 }) + run * 6 - gap.min(8);
        position = found + 1;
    }
    Some(LetterPlacement { score, initials })
}

/// Allocation-free ASCII scoring path. Byte indices coincide with the UTF-16
/// code-unit indices the JavaScript implementation uses for ASCII input.
fn score_name_ascii(name: &[u8], query: &[u8], lower: &[u8]) -> i64 {
    let stem = match lower.iter().rposition(|&b| b == b'.') {
        Some(at) => &lower[..at],
        None => lower,
    };
    let short = (64i64 - name.len() as i64).max(0);
    if lower == query {
        return 10_000 + short;
    }
    if stem == query {
        return 9_000 + short;
    }
    if lower.starts_with(query) {
        return 8_000 + short;
    }

    if let Some(at) = memchr::memmem::find(lower, query) {
        // Replicate the JS `for (next = at; ...; next = indexOf(query, next+1))`.
        let mut first = at;
        let mut next = at;
        loop {
            if word_start_at(name, next) {
                first = next;
                break;
            }
            match memchr::memmem::find(&lower[next + 1..], query) {
                Some(rel) => next = next + 1 + rel,
                None => break,
            }
        }
        return (if word_start_at(name, first) {
            7_000
        } else {
            6_000
        }) + short
            - first as i64;
    }

    if let Some(placed) =
        letters_ascii(lower, name, query, true).or_else(|| letters_ascii(lower, name, query, false))
    {
        return (if placed.initials { 5_000 } else { 3_000 }) + placed.score.max(0) * 4 + short;
    }
    0
}

/// Port of `scoreName(name, query, lower)`. `name` is the original-case
/// basename, `query` the lower-cased last query segment, `lower` the
/// lower-cased basename.
pub fn score_name(name: &str, query: &str, lower: &str) -> i64 {
    if name.is_ascii() && query.is_ascii() && lower.is_ascii() {
        return score_name_ascii(name.as_bytes(), query.as_bytes(), lower.as_bytes());
    }
    score_name_unicode(name, query, lower)
}

/// Unicode-correct fallback (char indices) for non-ASCII names/queries.
fn score_name_unicode(name: &str, query: &str, lower: &str) -> i64 {
    let stem = match lower.rfind('.') {
        Some(at) => &lower[..at],
        None => lower,
    };
    let short = (64i64 - name.chars().count() as i64).max(0);
    if lower == query {
        return 10_000 + short;
    }
    if stem == query {
        return 9_000 + short;
    }
    if lower.starts_with(query) {
        return 8_000 + short;
    }

    let starts = word_starts(name);
    let lower_chars: Vec<char> = lower.chars().collect();

    if let Some(at) = find_str_from(lower, query, 0) {
        // Replicate the JS `for (next = at; ...; next = indexOf(query, next+1))`.
        let mut first = at;
        let mut next = at;
        loop {
            if starts.get(next).copied().unwrap_or(false) {
                first = next;
                break;
            }
            match find_str_from(lower, query, next + 1) {
                Some(n) => next = n,
                None => break,
            }
        }
        let first_is_start = starts.get(first).copied().unwrap_or(false);
        return (if first_is_start { 7_000 } else { 6_000 }) + short - first as i64;
    }

    if let Some(placed) = letters(&lower_chars, &starts, query, true)
        .or_else(|| letters(&lower_chars, &starts, query, false))
    {
        return (if placed.initials { 5_000 } else { 3_000 }) + placed.score.max(0) * 4 + short;
    }
    0
}

// ── Scanning ─────────────────────────────────────────────────────────────────

pub(crate) fn absolute_normalize(path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let mut out = PathBuf::new();
    for comp in joined.components() {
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

/// Canonicalize `path` if it exists; otherwise canonicalize its deepest
/// existing ancestor and re-append the remaining components.
pub(crate) fn canonicalize_best_effort(path: &Path) -> PathBuf {
    let abs = absolute_normalize(path);
    if let Ok(canon) = std::fs::canonicalize(&abs) {
        return canon;
    }
    let mut cur = abs.as_path();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while let Some(parent) = cur.parent() {
        if let Some(name) = cur.file_name() {
            tail.push(name.to_os_string());
        }
        if let Ok(mut base) = std::fs::canonicalize(parent) {
            for seg in tail.into_iter().rev() {
                base.push(seg);
            }
            return base;
        }
        cur = parent;
    }
    abs
}

fn rel_from_root(root: &Path, path: &Path) -> Option<String> {
    path.strip_prefix(root)
        .ok()
        .map(|rel| rel.to_string_lossy().replace('\\', "/"))
}

/// Walk `root` with the same ignore settings as ripgrep `--hidden`, collecting
/// sorted regular files and deduplicated parent directories.
///
/// `state_dir` (when given) is excluded unless `root` itself lives inside it
/// (managed worktrees/member roots nested under the state directory).
pub fn scan_workspace_paths(root: &Path, state_dir: Option<&Path>) -> std::io::Result<PathTable> {
    if !root.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("workspace root is not a directory: {}", root.display()),
        ));
    }
    let root_abs = absolute_normalize(root);
    let root_canon = canonicalize_best_effort(&root_abs);
    let state_abs = state_dir.map(absolute_normalize);
    let state_canon = state_dir.map(canonicalize_best_effort);
    let root_inside_state = match &state_canon {
        Some(state) => root_canon.starts_with(state),
        None => false,
    };
    let state_rel: Option<String> = if !root_inside_state {
        state_canon
            .as_ref()
            .and_then(|state| rel_from_root(&root_canon, state))
            .filter(|r| !r.is_empty())
    } else {
        None
    };
    let filter_root = root_abs.clone();
    let filter_state = state_abs.clone();
    let filter_state_rel = state_rel.clone();

    let files: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));

    let mut builder = WalkBuilder::new(&root_abs);
    builder
        .hidden(false)
        .follow_links(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .require_git(false)
        .parents(true)
        .filter_entry(move |entry| {
            let path = entry.path();
            if !root_inside_state {
                if let Some(state) = &filter_state {
                    if path.starts_with(state) {
                        return false;
                    }
                }
            }
            if let Some(rel) = rel_from_root(&filter_root, path) {
                if rel.is_empty() {
                    return true;
                }
                if let Some(sr) = &filter_state_rel {
                    if within_matches_boundary(&rel, sr, false) {
                        return false;
                    }
                }
                if is_git_metadata_path(&rel) {
                    return false;
                }
                if let Some(name) = path.file_name() {
                    if is_secret_filename(&name.to_string_lossy()) {
                        return false;
                    }
                }
            }
            // Never descend through symlinks.
            if entry.file_type().map(|ft| ft.is_symlink()).unwrap_or(false) {
                return false;
            }
            true
        });

    let t = crate::worker_threads();
    if t > 0 {
        builder.threads(t);
    }

    let visitor_files = Arc::clone(&files);
    let visitor_root = root_abs.clone();
    builder.build_parallel().run(move || {
        let files = Arc::clone(&visitor_files);
        let root = visitor_root.clone();
        // `ignore::WalkParallel::visit` invokes the outer factory on the caller
        // thread before spawning workers; lower priority lazily inside the
        // per-worker visitor closure so only walker threads are demoted.
        let mut lowered = false;
        Box::new(move |result: Result<ignore::DirEntry, ignore::Error>| {
            if !lowered {
                lowered = true;
                crate::lower_background_thread_priority();
            }
            if let Ok(entry) = result {
                let path = entry.path();
                // Authoritative no-follow regular-file check (symlinks excluded).
                if is_regular_file_no_follow(path) {
                    if let Some(rel) = rel_from_root(&root, path) {
                        if is_safe_relative(&rel) {
                            if let Ok(mut guard) = files.lock() {
                                guard.push(rel);
                            }
                        }
                    }
                }
            }
            ignore::WalkState::Continue
        })
    });

    let collected = match Arc::try_unwrap(files) {
        Ok(mutex) => mutex.into_inner().unwrap_or_default(),
        Err(arc) => arc.lock().map(|g| g.clone()).unwrap_or_default(),
    };

    let mut unique: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    for rel in collected {
        if is_safe_relative(&rel) {
            unique.insert(rel);
        }
    }
    Ok(PathTable::from_files(unique.into_iter().collect()))
}

/// Stable millisecond timestamp for cache/metadata use.
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn score_parity_fragment() {
        // FeedFragment vs ff: prefix-ish word match.
        let name = "FeedFragment";
        let lower = name.to_ascii_lowercase();
        let score = score_name(name, "ff", &lower);
        assert!(score > 0);
        // `ff` is a word-start subsequence (Feed -> F, Fragment -> F).
        assert!(score >= 5_000);
    }

    #[test]
    fn score_whole_and_stem() {
        assert_eq!(score_name("foo.ts", "foo.ts", "foo.ts"), 10_000 + 64 - 6);
        assert_eq!(score_name("foo.ts", "foo", "foo.ts"), 9_000 + 64 - 6);
        assert!(score_name("foobar", "foo", "foobar") >= 8_000);
    }

    #[test]
    fn ascii_fast_path_matches_unicode_port() {
        let names = [
            "FeedFragment.kt",
            "ff.ts",
            "LongPressPanel",
            "foo_bar-baz.qux",
            "ABC123Def",
            "a",
            "unsubscribeAll",
            "HTTPServer",
            "x.y.z",
        ];
        let queries = [
            "ff", "f", "fp", "lp", "foo", "bar", "abc", "123", "sa", "xyz", "unsub",
        ];
        for name in names {
            let lower = name.to_ascii_lowercase();
            for q in queries {
                let via_dispatch = score_name(name, q, &lower);
                let via_unicode = score_name_unicode(name, q, &lower);
                assert_eq!(
                    via_dispatch, via_unicode,
                    "mismatch for name={name:?} query={q:?}"
                );
                // The zero-alloc byte path must agree directly too.
                let via_ascii = score_name_ascii(name.as_bytes(), q.as_bytes(), lower.as_bytes());
                assert_eq!(via_dispatch, via_ascii);
            }
        }
    }

    #[test]
    fn apply_changes_short_circuits_unchanged() {
        let mut table = PathTable::from_files(vec!["a.rs".to_string(), "b.rs".to_string()]);
        let before: Vec<String> = table.file_iter().map(str::to_string).collect();
        // Editing an existing file with no removals must keep the same set.
        table.apply_changes(&["a.rs".to_string(), "b.rs".to_string()], &[]);
        let after: Vec<String> = table.file_iter().map(str::to_string).collect();
        assert_eq!(after, before);
        // A genuinely new path is added.
        table.apply_changes(&["c.rs".to_string()], &[]);
        assert!(table.contains_file("c.rs"));
        // A removal rebuilds.
        table.apply_changes(&[], &["a.rs".to_string()]);
        assert!(!table.contains_file("a.rs"));
        assert!(table.contains_file("c.rs"));
    }

    #[test]
    fn rank_basic_order() {
        let table = PathTable::from_files(vec![
            "src/app/feed/FeedFragment.tsx".to_string(),
            "src/app/feed/ff.ts".to_string(),
            "src/other/thing.ts".to_string(),
        ]);
        let ranked = table.rank_paths("ff", 10, 0, "");
        assert!(!ranked.is_empty());
        // ff.ts is an exact stem match and shallower; it should lead.
        assert_eq!(ranked[0].path, "src/app/feed/ff.ts");
    }

    #[test]
    fn rank_multi_segment() {
        let table = PathTable::from_files(vec![
            "app/feed/ff.ts".to_string(),
            "app/other/ff.ts".to_string(),
        ]);
        let ranked = table.rank_paths("app/feed/ff", 10, 0, "");
        assert_eq!(ranked[0].path, "app/feed/ff.ts");
    }

    #[test]
    fn suffix_unique_and_ambiguous() {
        let table = PathTable::from_files(vec![
            "a/b/readme.md".to_string(),
            "c/readme.md".to_string(),
            "only/unique.rs".to_string(),
        ]);
        assert_eq!(
            table.resolve_unique_suffix("unique.rs").as_deref(),
            Some("only/unique.rs")
        );
        assert_eq!(
            table.resolve_unique_suffix("b/readme.md").as_deref(),
            Some("a/b/readme.md")
        );
        assert!(table.resolve_unique_suffix("readme.md").is_none());
        assert!(table.resolve_unique_suffix("missing.rs").is_none());
    }

    #[test]
    fn modules_match_markers() {
        let table = PathTable::from_files(vec![
            "a/package.json".to_string(),
            "a/src/index.ts".to_string(),
            "b/Cargo.toml".to_string(),
            "b/src/lib.rs".to_string(),
            "root.csproj".to_string(),
        ]);
        let modules = table.modules_of("project");
        let markers: Vec<(String, String)> = modules
            .iter()
            .map(|m| (m.path.clone(), m.marker.clone()))
            .collect();
        assert!(markers.contains(&("".to_string(), "root.csproj".to_string())));
        assert!(markers.contains(&("a".to_string(), "package.json".to_string())));
        assert!(markers.contains(&("b".to_string(), "Cargo.toml".to_string())));
    }
}
