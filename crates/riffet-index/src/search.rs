//! Content search with exact mask/option parity to
//! `apps/server/src/workspace/search-options.ts` and the per-file semantics of
//! `file-index.ts#ripgrepSearch`.
//!
//! Two entry points share one verifier:
//! - [`search_files`] searches an explicit candidate list (trigram-narrowed).
//! - [`search_scan`] searches every file in a [`PathTable`].

use crate::paths::PathTable;
use crate::scope::is_safe_relative;
use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use rayon::prelude::*;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_LINE_CHARS: usize = 1000;
pub const DEFAULT_TIMEOUT_MS: u64 = 20_000;
pub const MAX_MASKS: usize = 32;
pub const MAX_MASK_LENGTH: usize = 200;

#[derive(Debug)]
pub enum SearchError {
    InvalidQuery(String),
    Io(String),
}

impl std::fmt::Display for SearchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SearchError::InvalidQuery(m) => write!(f, "INVALID_QUERY: {m}"),
            SearchError::Io(m) => write!(f, "IO_ERROR: {m}"),
        }
    }
}

impl std::error::Error for SearchError {}

impl From<SearchError> for crate::AppError {
    fn from(value: SearchError) -> Self {
        match value {
            SearchError::InvalidQuery(m) => crate::AppError::invalid_query(m),
            SearchError::Io(m) => crate::AppError::io(m),
        }
    }
}

/// Cooperative cancellation token shared with the RPC `cancel` op.
#[derive(Clone, Default)]
pub struct CancelToken {
    flag: Arc<AtomicBool>,
}

impl CancelToken {
    pub fn new() -> Self {
        Self::default()
    }
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
    }
    pub fn cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SearchRequest {
    #[serde(default)]
    pub within: String,
    pub query: String,
    #[serde(default = "default_limit")]
    pub limit: usize,
    #[serde(default)]
    pub offset: usize,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub word: bool,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub include: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<String>,
    #[serde(default)]
    pub timeout_ms: u64,
}

fn default_limit() -> usize {
    50
}

impl SearchRequest {
    pub fn timeout(&self) -> Duration {
        Duration::from_millis(if self.timeout_ms == 0 {
            DEFAULT_TIMEOUT_MS
        } else {
            self.timeout_ms
        })
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SearchHit {
    pub path: String,
    pub line: u64,
    pub text: String,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct SearchOutcome {
    pub hits: Vec<SearchHit>,
    pub more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub incomplete: Option<String>,
    pub used_index: bool,
    pub candidate_files: usize,
    pub elapsed_ms: u64,
}

// ── Masks ───────────────────────────────────────────────────────────────────

/// Port of `parseMasks`: comma split, trim, strip leading `./`/`/` and trailing
/// `/`, drop empties, enforce count/length limits.
pub fn parse_masks(input: &str) -> Result<Vec<String>, SearchError> {
    let mut masks = Vec::new();
    for piece in input.split(',') {
        let mut m = piece.trim().to_string();
        let bytes = m.as_bytes();
        let mut start = 0usize;
        if bytes.first() == Some(&b'.') && bytes.get(1) == Some(&b'/') {
            start = 1;
        }
        while start < m.len() && m.as_bytes()[start] == b'/' {
            start += 1;
        }
        if start > 0 {
            m = m[start..].to_string();
        }
        while m.ends_with('/') {
            m.pop();
        }
        if !m.is_empty() {
            masks.push(m);
        }
    }
    validate_masks(&masks)?;
    Ok(masks)
}

/// Parse a JSON `include`/`exclude` value: arrays are flattened (each element
/// may itself be comma-separated), strings are comma-split.
pub fn parse_mask_values(values: &[String]) -> Result<Vec<String>, SearchError> {
    let mut raw = String::new();
    for value in values {
        if !raw.is_empty() {
            raw.push(',');
        }
        raw.push_str(value);
    }
    parse_masks(&raw)
}

fn validate_masks(masks: &[String]) -> Result<(), SearchError> {
    if masks.len() > MAX_MASKS || masks.iter().any(|m| m.chars().count() > MAX_MASK_LENGTH) {
        return Err(SearchError::InvalidQuery(
            "Too many or too long file masks".to_string(),
        ));
    }
    Ok(())
}

/// Port of `globSource`: only `*`/`?` are special; everything else is escaped.
fn glob_source(glob: &str) -> String {
    let chars: Vec<char> = glob.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '*' {
            if i + 1 < chars.len() && chars[i + 1] == '*' {
                i += 1;
                if i + 1 < chars.len() && chars[i + 1] == '/' {
                    i += 1;
                    out.push_str("(?:.*/)?");
                } else {
                    out.push_str(".*");
                }
            } else {
                out.push_str("[^/]*");
            }
        } else if c == '?' {
            out.push_str("[^/]");
        } else if "\\.+^${}()|[]".contains(c) {
            out.push('\\');
            out.push(c);
        } else {
            out.push(c);
        }
        i += 1;
    }
    out
}

struct CompiledMask {
    slashed: bool,
    matcher: RegexMatcher,
}

pub struct MaskSet {
    include: Vec<CompiledMask>,
    exclude: Vec<CompiledMask>,
}

impl MaskSet {
    pub fn from_request(req: &SearchRequest) -> Result<Self, SearchError> {
        let include = parse_mask_values(&req.include)?;
        let exclude = parse_mask_values(&req.exclude)?;
        let compile = |raw: &str| -> Result<CompiledMask, SearchError> {
            let slashed = raw.contains('/');
            let source = glob_source(raw);
            let pattern = if slashed {
                format!("^(?:.*/)?{source}$")
            } else {
                format!("^{source}$")
            };
            let matcher = RegexMatcherBuilder::new()
                .case_insensitive(true)
                .build(&pattern)
                .map_err(|e| SearchError::InvalidQuery(e.to_string()))?;
            Ok(CompiledMask { slashed, matcher })
        };
        Ok(Self {
            include: include
                .iter()
                .map(|raw| compile(raw.as_str()))
                .collect::<Result<_, _>>()?,
            exclude: exclude
                .iter()
                .map(|raw| compile(raw.as_str()))
                .collect::<Result<_, _>>()?,
        })
    }

    /// `maskMatcher(include, below=false)`: unslashed masks match the basename.
    pub fn include_matches(&self, rel: &str) -> bool {
        if self.include.is_empty() {
            return true;
        }
        let base = rel.rsplit('/').next().unwrap_or(rel);
        self.include.iter().any(|mask| {
            if mask.slashed {
                mask.matcher.is_match(rel.as_bytes()).unwrap_or(false)
            } else {
                mask.matcher.is_match(base.as_bytes()).unwrap_or(false)
            }
        })
    }

    /// `maskMatcher(exclude, below=true)`: a match on any path part (or a
    /// directory prefix) covers everything beneath it.
    pub fn exclude_matches(&self, rel: &str) -> bool {
        if self.exclude.is_empty() {
            return false;
        }
        let parts: Vec<&str> = rel.split('/').collect();
        for mask in &self.exclude {
            if !mask.slashed {
                if parts
                    .iter()
                    .any(|part| mask.matcher.is_match(part.as_bytes()).unwrap_or(false))
                {
                    return true;
                }
            } else {
                for end in 1..=parts.len() {
                    let prefix = parts[..end].join("/");
                    if mask.matcher.is_match(prefix.as_bytes()).unwrap_or(false) {
                        return true;
                    }
                }
            }
        }
        false
    }

    pub fn allowed(&self, rel: &str) -> bool {
        self.include_matches(rel) && !self.exclude_matches(rel)
    }
}

// ── Matching ────────────────────────────────────────────────────────────────

fn build_content_matcher(req: &SearchRequest) -> Result<RegexMatcher, SearchError> {
    RegexMatcherBuilder::new()
        .fixed_strings(!req.regex)
        .case_insensitive(!req.case_sensitive)
        .word(req.word)
        .build(&req.query)
        .map_err(|e| SearchError::InvalidQuery(format!("Invalid regular expression: {e}")))
}

/// Trim a `within` prefix once; `None` means no directory restriction.
fn within_prefix(within: &str) -> Option<&str> {
    let w = within.trim_start_matches("./").trim_end_matches('/');
    if w.is_empty() {
        None
    } else {
        Some(w)
    }
}

/// Boundary-correct prefix test without allocating `format!("{w}/")`.
fn within_matches_fast(rel: &str, w: &str) -> bool {
    if rel == w {
        return true;
    }
    let rb = rel.as_bytes();
    let wb = w.as_bytes();
    rb.len() > wb.len() && rb[..wb.len()].eq(wb) && rb[wb.len()] == b'/'
}

struct RawHit {
    path: String,
    line: u64,
    bytes: Vec<u8>,
}

struct CollectSink<'a> {
    hits: Vec<RawHit>,
    /// Borrowed candidate path; the owned `String` for a hit is allocated only
    /// inside `matched`, so a 500k-file scan with no matches allocates nothing
    /// per file here.
    path: &'a str,
    cap: usize,
    binary: bool,
}

impl<'a> Sink for CollectSink<'a> {
    type Error = std::io::Error;

    fn matched(&mut self, _searcher: &Searcher, mat: &SinkMatch<'_>) -> Result<bool, Self::Error> {
        let line = mat.line_number().unwrap_or(0);
        self.hits.push(RawHit {
            path: self.path.to_string(),
            line,
            bytes: mat.bytes().to_vec(),
        });
        if self.hits.len() >= self.cap {
            return Ok(false);
        }
        Ok(true)
    }

    fn binary_data(
        &mut self,
        _searcher: &Searcher,
        _binary_byte_offset: u64,
    ) -> Result<bool, Self::Error> {
        self.binary = true;
        Ok(false)
    }
}

/// Search one file. Returns `None` when the file must be skipped (symlink,
/// intermediate symlink, secret/git path, too large, binary, unreadable).
/// The `searcher` and the reusable read `buf` are carried per rayon worker via
/// `map_init` so neither is rebuilt/reallocated across hundreds of thousands of
/// files.
fn verify_file(
    root: &Path,
    rel: &str,
    matcher: &RegexMatcher,
    cap: usize,
    searcher: &mut Searcher,
    buf: &mut Vec<u8>,
) -> Option<Vec<RawHit>> {
    match crate::scope::read_regular_within_into(root, rel, MAX_FILE_BYTES, buf) {
        Ok(Some(_meta)) => verify_bytes(rel, buf, matcher, cap, searcher),
        Ok(None) | Err(_) => None,
    }
}

/// NUL/binary guard plus the grep search over an already-read byte buffer.
fn verify_bytes(
    rel: &str,
    bytes: &[u8],
    matcher: &RegexMatcher,
    cap: usize,
    searcher: &mut Searcher,
) -> Option<Vec<RawHit>> {
    // Fast NUL check in head 8 KiB; `BinaryDetection::quit(0)` checks the rest in the single search pass.
    if memchr::memchr(0, &bytes[..bytes.len().min(8192)]).is_some() {
        return None;
    }

    let mut sink = CollectSink {
        hits: Vec::new(),
        path: rel,
        cap,
        binary: false,
    };
    let result = searcher.search_slice(matcher, bytes, &mut sink);
    if result.is_err() || sink.binary {
        return None;
    }
    Some(sink.hits)
}

fn clip_line(bytes: &[u8]) -> String {
    let mut line = bytes;
    if line.ends_with(b"\n") {
        line = &line[..line.len() - 1];
    }
    if line.ends_with(b"\r") {
        line = &line[..line.len() - 1];
    }
    let text = String::from_utf8_lossy(line);
    text.chars().take(MAX_LINE_CHARS).collect()
}

/// Apply safety/within/mask filters, preserving input order with zero String cloning.
fn filter_candidate_refs<'a>(
    candidates: &'a [String],
    req: &SearchRequest,
    masks: &MaskSet,
) -> Vec<&'a str> {
    let within = within_prefix(&req.within);
    candidates
        .iter()
        .map(String::as_str)
        .filter(|rel| {
            is_safe_relative(rel)
                && within.map_or(true, |w| within_matches_fast(rel, w))
                && masks.allowed(rel)
        })
        .collect()
}

/// Stream ordered candidate slices in chunks of 256 so common queries stop on the
/// very first chunk without cloning/allocating all 500k candidate paths.
fn search_ordered_chunks<'a, I>(
    root: &Path,
    iter: I,
    candidate_files: usize,
    req: &SearchRequest,
    matcher: &RegexMatcher,
    cancel: &CancelToken,
    used_index: bool,
) -> Result<SearchOutcome, SearchError>
where
    I: Iterator<Item = &'a str>,
{
    let started = Instant::now();
    let deadline = started + req.timeout();
    let want = req.limit.saturating_add(req.offset);
    let cap = want.saturating_add(1).max(1);

    let mut iter = iter.peekable();
    let mut raw: Vec<RawHit> = Vec::new();
    let mut timed_out = false;
    let mut cancelled = false;
    let mut chunk_index = 0usize;
    let mut chunk: Vec<&'a str> = Vec::new();

    loop {
        if iter.peek().is_none() {
            break;
        }
        if cancel.cancelled() {
            cancelled = true;
            break;
        }
        if Instant::now() >= deadline {
            timed_out = true;
            break;
        }
        // Dynamic chunk sizing: the first chunk is small (256) so common words
        // stop in ~1-2 ms; the second grows to 1024 and later chunks to 4096,
        // cutting the number of Rayon barriers on a 500k-file scan from ~2000
        // to ~125.
        let chunk_size = match chunk_index {
            0 => 256,
            1 => 1024,
            _ => 4096,
        };
        chunk_index += 1;
        chunk.clear();
        for _ in 0..chunk_size {
            match iter.next() {
                Some(rel) => chunk.push(rel),
                None => break,
            }
        }
        if chunk.is_empty() {
            break;
        }
        let chunk_cancelled = AtomicBool::new(false);
        let chunk_timed_out = AtomicBool::new(false);
        let results: Vec<Option<Vec<RawHit>>> = chunk
            .par_iter()
            .map_init(
                || {
                    (
                        SearcherBuilder::new()
                            .line_number(true)
                            .binary_detection(BinaryDetection::quit(b'\x00'))
                            .build(),
                        Vec::with_capacity(64 * 1024),
                    )
                },
                |(searcher, buf), rel| {
                    if cancel.cancelled() {
                        chunk_cancelled.store(true, Ordering::Relaxed);
                        return None;
                    }
                    if Instant::now() >= deadline {
                        chunk_timed_out.store(true, Ordering::Relaxed);
                        return None;
                    }
                    verify_file(root, rel, matcher, cap, searcher, buf)
                },
            )
            .collect();
        for result in results.into_iter().flatten() {
            raw.extend(result);
        }
        if chunk_cancelled.load(Ordering::Relaxed) {
            cancelled = true;
        }
        if chunk_timed_out.load(Ordering::Relaxed) {
            timed_out = true;
        }
        if raw.len() > want {
            break;
        }
        if cancelled || timed_out {
            break;
        }
    }

    if !timed_out && !cancelled && iter.peek().is_some() && Instant::now() >= deadline && raw.len() <= want {
        timed_out = true;
    }

    raw.sort_by(|a, b| a.path.cmp(&b.path).then(a.line.cmp(&b.line)));

    let more = raw.len() > want;
    let hits: Vec<SearchHit> = raw
        .into_iter()
        .skip(req.offset)
        .take(req.limit)
        .map(|h| SearchHit {
            path: h.path,
            line: h.line,
            text: clip_line(&h.bytes),
        })
        .collect();

    let incomplete = if !more {
        if timed_out {
            Some("time".to_string())
        } else if cancelled {
            Some("cancelled".to_string())
        } else {
            None
        }
    } else {
        None
    };

    Ok(SearchOutcome {
        hits,
        more,
        incomplete,
        used_index,
        candidate_files,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// Filter + sort/dedup arbitrary candidates, then search.
fn search_candidates(
    root: &Path,
    candidates: &[String],
    req: &SearchRequest,
    masks: &MaskSet,
    matcher: &RegexMatcher,
    cancel: &CancelToken,
    used_index: bool,
) -> Result<SearchOutcome, SearchError> {
    let mut ordered = filter_candidate_refs(candidates, req, masks);
    ordered.sort_unstable();
    ordered.dedup();
    let count = ordered.len();
    search_ordered_chunks(root, ordered.into_iter(), count, req, matcher, cancel, used_index)
}

/// Search an explicit list of candidate relative paths (typically trigram
/// candidates) in parallel.
pub fn search_files(
    root: &Path,
    candidates: &[String],
    req: &SearchRequest,
    cancel: &CancelToken,
) -> Result<SearchOutcome, SearchError> {
    let masks = MaskSet::from_request(req)?;
    let matcher = build_content_matcher(req)?;
    search_candidates(root, candidates, req, &masks, &matcher, cancel, false)
}

/// Parallel scan across every file in the path table. The table's file arena
/// is sorted and unique, so we stream slices directly by index without cloning
/// any `String` or building an intermediate `Vec`.
pub fn search_scan(
    root: &Path,
    table: &PathTable,
    req: &SearchRequest,
    cancel: &CancelToken,
) -> Result<SearchOutcome, SearchError> {
    let masks = MaskSet::from_request(req)?;
    let matcher = build_content_matcher(req)?;
    let within = within_prefix(&req.within);
    let total = table.file_count();
    let iter = (0..total).map(|i| table.file_path(i)).filter(move |rel| {
        is_safe_relative(rel)
            && within.map_or(true, |w| within_matches_fast(rel, w))
            && masks.allowed(rel)
    });
    search_ordered_chunks(root, iter, total, req, &matcher, cancel, false)
}

/// Zero-copy orchestration over [`crate::trigram::CandidateSet`]: streams
/// `BaseOnly` directly from the `RoaringBitmap` without allocating candidate
/// `String`s, so common words stop after the first 256-file chunk.
pub fn search_with_candidate_set(
    root: &Path,
    table: &PathTable,
    candidates: Option<crate::trigram::CandidateSet>,
    req: &SearchRequest,
    cancel: &CancelToken,
) -> Result<SearchOutcome, SearchError> {
    match candidates {
        Some(crate::trigram::CandidateSet::BaseOnly { base, bitmap }) => {
            let masks = MaskSet::from_request(req)?;
            let matcher = build_content_matcher(req)?;
            let within = within_prefix(&req.within);
            let total = bitmap.len() as usize;
            let iter = bitmap
                .iter()
                .filter_map(|doc| base.path_str(doc))
                .filter(|rel| {
                    is_safe_relative(rel)
                        && within.map_or(true, |w| within_matches_fast(rel, w))
                        && masks.allowed(rel)
                });
            search_ordered_chunks(root, iter, total, req, &matcher, cancel, true)
        }
        Some(crate::trigram::CandidateSet::Merged(paths)) => {
            let masks = MaskSet::from_request(req)?;
            let matcher = build_content_matcher(req)?;
            let within = within_prefix(&req.within);
            let total = paths.len();
            let iter = paths.iter().map(String::as_str).filter(|rel| {
                is_safe_relative(rel)
                    && within.map_or(true, |w| within_matches_fast(rel, w))
                    && masks.allowed(rel)
            });
            search_ordered_chunks(root, iter, total, req, &matcher, cancel, true)
        }
        None => search_scan(root, table, req, cancel),
    }
}

/// High-level orchestration: use the trigram index when it can narrow the
/// query, otherwise fall back to a full scan. `index_candidates` is produced
/// by the trigram layer; `None` means "cannot narrow / index unavailable".
pub fn search_with_candidates(
    root: &Path,
    table: &PathTable,
    index_candidates: Option<Vec<String>>,
    req: &SearchRequest,
    cancel: &CancelToken,
) -> Result<SearchOutcome, SearchError> {
    match index_candidates {
        Some(cands) => {
            let mut outcome = search_files(root, &cands, req, cancel)?;
            outcome.used_index = true;
            // If index candidates were empty but the query might still match,
            // an empty superset is authoritative only when the planner proved
            // constraints; callers pass `Some` for a real plan.
            let _ = table;
            Ok(outcome)
        }
        None => search_scan(root, table, req, cancel),
    }
}

/// Convenience for CLI/tests: search a root directly by scanning the tree.
pub fn search_root_scan(
    root: &Path,
    req: &SearchRequest,
    cancel: &CancelToken,
) -> Result<SearchOutcome, SearchError> {
    let table = crate::paths::scan_workspace_paths(root, None)
        .map_err(|e| SearchError::Io(e.to_string()))?;
    search_scan(root, &table, req, cancel)
}

/// Resolve a root argument that may be relative.
pub fn absolute_root(root: &Path) -> PathBuf {
    crate::paths::absolute_normalize(root)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mask_parsing() {
        assert_eq!(
            parse_masks("*.kt, *.java , ./src/**").unwrap(),
            vec!["*.kt", "*.java", "src/**"]
        );
        assert!(parse_masks("a").is_ok());
        let many: String = (0..33).map(|i| format!("m{i},")).collect();
        assert!(parse_masks(&many).is_err());
        assert!(parse_masks(&"x".repeat(201)).is_err());
    }

    #[test]
    fn glob_semantics() {
        let req = SearchRequest {
            include: vec!["*.rs".to_string()],
            ..Default::default()
        };
        let masks = MaskSet::from_request(&req).unwrap();
        assert!(masks.include_matches("src/main.rs"));
        assert!(masks.include_matches("main.rs"));
        assert!(!masks.include_matches("src/main.ts"));

        // A slashed `src/**` mask includes every file beneath src.
        let req = SearchRequest {
            include: vec!["src/**".to_string()],
            ..Default::default()
        };
        let masks = MaskSet::from_request(&req).unwrap();
        assert!(masks.include_matches("src/main.rs"));
        assert!(masks.include_matches("src/deep/a.ts"));
        assert!(!masks.include_matches("other/main.rs"));

        let req = SearchRequest {
            exclude: vec!["build".to_string(), "*.min.js".to_string()],
            ..Default::default()
        };
        let masks = MaskSet::from_request(&req).unwrap();
        assert!(masks.exclude_matches("build/out.js"));
        assert!(masks.exclude_matches("src/build/x"));
        assert!(masks.exclude_matches("a/bundle.min.js"));
        assert!(!masks.exclude_matches("src/app.ts"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn o_nofollow_rejects_symlink_at_open() {
        use std::os::unix::fs::OpenOptionsExt;
        let dir = std::env::temp_dir().join(format!(
            "riffet-onofollow-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("target.txt");
        std::fs::write(&target, "secretcontent\n").unwrap();
        let link = dir.join("link.txt");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        // O_NOFOLLOW on the final component fails with ELOOP.
        let result = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&link);
        let err = result.expect_err("symlink must be rejected by O_NOFOLLOW");
        assert_eq!(err.raw_os_error(), Some(libc::ELOOP));

        // A regular file opens fine.
        assert!(std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&target)
            .is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }
}

impl Default for SearchRequest {
    fn default() -> Self {
        Self {
            within: String::new(),
            query: String::new(),
            limit: default_limit(),
            offset: 0,
            case_sensitive: false,
            word: false,
            regex: false,
            include: Vec::new(),
            exclude: Vec::new(),
            timeout_ms: 0,
        }
    }
}
