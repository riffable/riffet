//! End-to-end and parity tests for `riffet-index`.
//!
//! These exercise the public library API and the compiled daemon binary.

use riffet_index::paths::{scan_workspace_paths, PathTable};
use riffet_index::protocol::IndexClient;
use riffet_index::scope;
use riffet_index::search::{self, CancelToken, SearchRequest};
use riffet_index::trigram::TrigramIndex;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempSocket {
    dir: PathBuf,
    path: PathBuf,
}

impl TempSocket {
    fn new(rel: &str) -> Self {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        // macOS limits Unix domain socket paths (`sun_path`) to 104 bytes, while GitHub Actions
        // `TMPDIR` (`/var/folders/.../T/`) consumes ~50 bytes on its own. Keep socket paths short
        // under `/tmp` on Unix so daemon tests never fail with EINVAL on macOS.
        #[cfg(unix)]
        let base = PathBuf::from("/tmp");
        #[cfg(not(unix))]
        let base = std::env::temp_dir();
        let dir = base.join(format!("ri-{:x}-{n}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(rel);
        TempSocket { dir, path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempSocket {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

struct TempRoot {
    path: PathBuf,
}

impl TempRoot {
    fn new(label: &str) -> Self {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "riffet-it-{label}-{}-{n}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        TempRoot { path }
    }

    fn dir(&self, rel: &str) -> PathBuf {
        let p = self.path.join(rel);
        fs::create_dir_all(&p).unwrap();
        p
    }

    fn file(&self, rel: &str, contents: &str) -> PathBuf {
        let p = self.path.join(rel);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(&p, contents).unwrap();
        p
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn req(query: &str) -> SearchRequest {
    SearchRequest {
        query: query.to_string(),
        ..Default::default()
    }
}

fn table_files(root: &Path) -> Vec<String> {
    scan_workspace_paths(root, None)
        .unwrap()
        .file_iter()
        .map(str::to_string)
        .collect()
}

// ── Protocol ─────────────────────────────────────────────────────────────────

#[test]
fn protocol_frame_and_oversize() {
    use riffet_index::protocol::{read_frame, write_frame, Frame, KIND_REQ_JSON};
    let frame = Frame::req_json(7, &serde_json::json!({"op":"hello"}));
    let mut buf = Vec::new();
    write_frame(&mut buf, KIND_REQ_JSON, 7, &frame.payload).unwrap();
    assert_eq!(buf.len(), 9 + frame.payload.len());
    let decoded = read_frame(&mut std::io::Cursor::new(buf)).unwrap().unwrap();
    assert_eq!(decoded.req_id, 7);
    assert_eq!(decoded.payload, frame.payload);

    let mut bad = Vec::new();
    bad.extend_from_slice(&((32 * 1024 * 1024u32) + 1).to_le_bytes());
    bad.push(KIND_REQ_JSON);
    bad.extend_from_slice(&1u32.to_le_bytes());
    assert!(read_frame(&mut std::io::Cursor::new(bad)).is_err());
}

// ── Security boundaries ───────────────────────────────────────────────────────

#[test]
fn security_boundaries_excluded_from_scan() {
    let t = TempRoot::new("security");
    t.dir(".git");
    t.file(".git/config", "core\trepositoryformatversion=0\n");
    t.dir(".GIT");
    t.file(".GIT/config", "x");
    t.dir(".git.");
    t.file(".git./config", "x");
    t.file(".env", "TOKEN=secret\n");
    t.file(".env.local", "TOKEN=secret\n");
    t.file("id_rsa", "PRIVATE KEY\n");
    t.file("id_ed25519_sk", "KEY\n");
    t.file("certs/cert.pem", "CERT\n");
    t.file("certs/server.key", "KEY\n");
    t.file("src/main.rs", "fn main() {}\n");

    // Symlink pointing outside the root must not be followed.
    let outside = TempRoot::new("outside-target");
    outside.file("escape.txt", "uniquesymlinkword ZXQW\n");
    std::os::unix::fs::symlink(outside.path().join("escape.txt"), t.path().join("link.txt"))
        .unwrap();

    let files = table_files(t.path());
    let joined = files.join("\n");
    for forbidden in [
        ".git/",
        ".GIT/",
        ".git./",
        ".env",
        "id_rsa",
        "id_ed25519",
        "cert.pem",
        "server.key",
        "link.txt",
    ] {
        assert!(
            !joined.contains(forbidden),
            "forbidden path {forbidden} leaked into table: {files:?}"
        );
    }
    assert!(files.contains(&"src/main.rs".to_string()));

    // Scope predicates directly.
    assert!(scope::is_git_metadata_path(".GIT/config"));
    assert!(scope::is_git_metadata_path("a/.git./HEAD"));
    assert!(!scope::is_git_metadata_path(".github/workflows/x.yml"));
    assert!(scope::is_secret_filename(".env.production"));
    assert!(scope::is_secret_filename("x.p12"));
    assert!(!scope::is_safe_relative("../etc/passwd"));
}

#[test]
fn symlink_excluded_from_search_and_index() {
    let t = TempRoot::new("symlink");
    let outside = TempRoot::new("symlink-out");
    outside.file("secret-target.txt", "uniqueword9182 there\n");
    t.file("real.txt", "ordinary\n");
    std::os::unix::fs::symlink(
        outside.path().join("secret-target.txt"),
        t.path().join("escape-link.txt"),
    )
    .unwrap();

    let table = scan_workspace_paths(t.path(), None).unwrap();
    assert!(!table.file_iter().any(|f| f.contains("escape-link")));

    let outcome = search::search_scan(
        t.path(),
        &table,
        &req("uniqueword9182"),
        &CancelToken::new(),
    )
    .unwrap();
    assert!(outcome.hits.is_empty(), "symlink target content leaked");

    let state = TempRoot::new("symlink-state");
    let index = TrigramIndex::new(t.path(), state.path());
    index.ensure_built(&table).unwrap();
    let candidates = index.candidate_paths("uniqueword9182", false, false).unwrap();
    assert!(candidates.is_none() || candidates.unwrap().is_empty());
}

// ── .gitignore parity ───────────────────────────────────────────────────────

#[test]
fn gitignore_and_hidden_parity() {
    let t = TempRoot::new("ignore");
    t.file(".gitignore", "*.log\n!keep.log\nbuild/\nignored.txt\n");
    t.file("debug.log", "log\n");
    t.file("keep.log", "log\n");
    t.file("ignored.txt", "x\n");
    t.file("build/out.js", "x\n");
    t.file("build/deep/inner.js", "x\n");
    t.dir("sub");
    t.file("sub/.gitignore", "local.tmp\n");
    t.file("sub/local.tmp", "x\n");
    t.file("sub/visible.txt", "x\n");
    t.file(".hidden.md", "hidden dotfile\n");
    t.file("tracked.rs", "x\n");

    let files = table_files(t.path());
    let has = |name: &str| files.iter().any(|f| f == name);
    assert!(!has("debug.log"));
    assert!(
        has("keep.log"),
        "negation must re-include keep.log: {files:?}"
    );
    assert!(!has("ignored.txt"));
    assert!(
        !files.iter().any(|f| f.starts_with("build/")),
        "build dir ignored"
    );
    assert!(!has("sub/local.tmp"));
    assert!(has("sub/visible.txt"));
    assert!(
        has(".hidden.md"),
        "hidden dotfiles are included with --hidden"
    );
    assert!(has("tracked.rs"));
}

// ── Ranking parity ───────────────────────────────────────────────────────────

#[test]
fn score_and_rank_parity() {
    let table = PathTable::from_files(vec![
        "src/app/feed/FeedFragment.tsx".to_string(),
        "src/app/feed/ff.ts".to_string(),
        "src/app/feed/feed.ts".to_string(),
        "src/other/thing.rs".to_string(),
        "app/feed/ff.ts".to_string(),
    ]);

    // `ff` ranks exact-stem `ff.ts` ahead of the camel-case subsequence.
    let ranked = table.rank_paths("ff", 10, 0, "");
    assert_eq!(ranked[0].path, "app/feed/ff.ts");
    assert_eq!(ranked[1].path, "src/app/feed/ff.ts");

    // Multi-segment query `app/feed/ff` prefers the matching directory chain.
    let multi = table.rank_paths("app/feed/ff", 10, 0, "");
    assert_eq!(multi[0].path, "app/feed/ff.ts");

    // Prefix match beats a bare subsequence.
    let prefix = PathTable::from_files(vec!["foo_bar.rs".into(), "foobarbaz.rs".into()]);
    let r = prefix.rank_paths("foo", 10, 0, "");
    assert_eq!(r[0].path, "foo_bar.rs");

    // Directory penalty is large: a file with the same name beats a dir.
    let dirs = PathTable::from_files(vec!["ff".to_string(), "ff/index.ts".to_string()]);
    let r = dirs.rank_paths("ff", 10, 0, "");
    // `ff` is a directory entry (dir name) and `ff/index.ts` is a file whose
    // basename is index.ts (does not score for ff). Construct a direct tie:
    // a file named ff and a directory named ff.
    let ff_file = r.iter().find(|x| !x.directory && x.path == "ff");
    let ff_dir = r.iter().find(|x| x.directory && x.path == "ff");
    assert!(ff_file.is_some());
    assert!(ff_dir.is_some());
    assert!(ff_file.unwrap().score > ff_dir.unwrap().score);

    // Depth tie-break: same score, shallower path first.
    let depth = PathTable::from_files(vec!["a/b/c/d/ff.ts".to_string(), "ff.ts".to_string()]);
    let r = depth.rank_paths("ff.ts", 10, 0, "");
    assert_eq!(r[0].path, "ff.ts");
}

#[test]
fn rank_offset_and_limit() {
    let paths: Vec<String> = (0..12).map(|i| format!("dir{i:02}/feedff.ts")).collect();
    let table = PathTable::from_files(paths);
    let page1 = table.rank_paths("feedff", 5, 0, "");
    let page2 = table.rank_paths("feedff", 5, 5, "");
    assert_eq!(page1.len(), 5);
    assert_eq!(page2.len(), 5);
    assert_ne!(page1[0].path, page2[0].path);
    // Pages do not overlap.
    let all: Vec<String> = page1
        .iter()
        .chain(page2.iter())
        .map(|p| p.path.clone())
        .collect();
    assert_eq!(all.len(), 10);
    assert!(all.iter().all(|p| p.contains("feedff")));
}

#[test]
fn modules_marker_parity() {
    let table = PathTable::from_files(vec![
        "package.json".into(),
        "a/package.json".into(),
        "a/src/x.ts".into(),
        "b/Cargo.toml".into(),
        "b/src/lib.rs".into(),
        "dotnet/proj.csproj".into(),
        "c/Package.swift".into(),
    ]);
    let modules = table.modules_of("MyProject");
    let map: std::collections::HashMap<String, String> =
        modules.into_iter().map(|m| (m.path, m.marker)).collect();
    // First sorted marker at the root wins (`package.json` before others).
    assert_eq!(map.get("").unwrap(), "package.json");
    assert_eq!(map.get("a").unwrap(), "package.json");
    assert_eq!(map.get("b").unwrap(), "Cargo.toml");
    assert_eq!(map.get("c").unwrap(), "Package.swift");
    assert_eq!(map.get("dotnet").unwrap(), "proj.csproj");
    // Root module is named after the project when its path is empty.
    let root = table.modules_of("MyProject").remove(0);
    assert_eq!(root.path, "");
    assert_eq!(root.name, "MyProject");
}

// ── Search options parity ────────────────────────────────────────────────────

#[test]
fn search_case_word_regex() {
    let t = TempRoot::new("search-opts");
    t.file("a.txt", "Needle here\nneedle lower\n");
    t.file("words.txt", "cat\ncategory\ndog cat\n");

    let table = scan_workspace_paths(t.path(), None).unwrap();
    let cancel = CancelToken::new();

    // Default case-insensitive.
    let r = search::search_scan(t.path(), &table, &req("needle"), &cancel).unwrap();
    assert_eq!(r.hits.len(), 2);

    // Case-sensitive.
    let mut cs = req("Needle");
    cs.case_sensitive = true;
    let r = search::search_scan(t.path(), &table, &cs, &cancel).unwrap();
    assert_eq!(r.hits.len(), 1);
    assert_eq!(r.hits[0].line, 1);

    // Whole word.
    let mut word = req("cat");
    word.word = true;
    let r = search::search_scan(t.path(), &table, &word, &cancel).unwrap();
    let lines: Vec<u64> = r
        .hits
        .iter()
        .filter(|h| h.path == "words.txt")
        .map(|h| h.line)
        .collect();
    assert!(lines.contains(&1)); // `cat`
    assert!(lines.contains(&3)); // `dog cat`
    assert!(!lines.contains(&2)); // `category`

    // Regex alternation.
    let mut re = req("needle|category");
    re.regex = true;
    let r = search::search_scan(t.path(), &table, &re, &cancel).unwrap();
    let paths: std::collections::HashSet<_> = r.hits.iter().map(|h| h.path.clone()).collect();
    assert!(paths.contains("a.txt"));
    assert!(paths.contains("words.txt"));

    // Invalid regex -> INVALID_QUERY.
    let mut bad = req("([");
    bad.regex = true;
    let err = search::search_scan(t.path(), &table, &bad, &cancel).unwrap_err();
    assert!(matches!(err, search::SearchError::InvalidQuery(_)));
}

#[test]
fn search_masks_and_gitignore() {
    let t = TempRoot::new("masks");
    t.file(".gitignore", "ignored.txt\n");
    t.file("ignored.txt", "maskword\n");
    t.file("src/a.rs", "maskword\n");
    t.file("src/b.ts", "maskword\n");
    t.file("build/out.js", "maskword\n");
    t.file("bundle.min.js", "maskword\n");

    let table = scan_workspace_paths(t.path(), None).unwrap();

    // `include` must not resurrect a gitignored file.
    let mut inc = req("maskword");
    inc.include = vec!["*.txt".to_string()];
    let r = search::search_scan(t.path(), &table, &inc, &CancelToken::new()).unwrap();
    assert!(r.hits.iter().all(|h| h.path != "ignored.txt"));

    // Slashed include matches from any depth.
    let mut inc = req("maskword");
    inc.include = vec!["src/*.rs".to_string()];
    let r = search::search_scan(t.path(), &table, &inc, &CancelToken::new()).unwrap();
    assert_eq!(r.hits.len(), 1);
    assert_eq!(r.hits[0].path, "src/a.rs");

    // Exclude a directory covers everything beneath.
    let mut exc = req("maskword");
    exc.exclude = vec!["build".to_string()];
    let r = search::search_scan(t.path(), &table, &exc, &CancelToken::new()).unwrap();
    assert!(r.hits.iter().all(|h| !h.path.starts_with("build/")));

    // Exclude glob.
    let mut exc = req("maskword");
    exc.exclude = vec!["*.min.js".to_string()];
    let r = search::search_scan(t.path(), &table, &exc, &CancelToken::new()).unwrap();
    assert!(r.hits.iter().all(|h| h.path != "bundle.min.js"));

    // Too many masks -> invalid query.
    let mut many = req("x");
    many.include = (0..33).map(|i| format!("m{i}")).collect();
    assert!(search::search_scan(t.path(), &table, &many, &CancelToken::new()).is_err());
}

#[test]
fn search_binary_clip_crlf_and_pagination() {
    let t = TempRoot::new("clip");
    t.file("bin.dat", "pre\0post needle\n");
    let long = format!("needle{}", "x".repeat(2000));
    t.file("long.txt", &long);
    t.file("crlf.txt", "needle\r\n");

    let table = scan_workspace_paths(t.path(), None).unwrap();
    let cancel = CancelToken::new();

    // Binary NUL skipped.
    let r = search::search_scan(t.path(), &table, &req("needle"), &cancel).unwrap();
    assert!(r.hits.iter().all(|h| h.path != "bin.dat"));

    // 1000-char clip at a char boundary.
    let r = search::search_scan(t.path(), &table, &req("needle"), &cancel).unwrap();
    let long_hit = r.hits.iter().find(|h| h.path == "long.txt").unwrap();
    assert_eq!(long_hit.text.chars().count(), 1000);
    assert!(long_hit.text.starts_with("needle"));

    // Trailing CR stripped.
    let r = search::search_scan(t.path(), &table, &req("needle"), &cancel).unwrap();
    let crlf = r.hits.iter().find(|h| h.path == "crlf.txt").unwrap();
    assert_eq!(crlf.text, "needle");
    assert!(!crlf.text.ends_with('\r'));

    // Pagination + more.
    let p = TempRoot::new("page");
    let body: String = (1..=10).map(|i| format!("alpha line {i}\n")).collect();
    p.file("ten.txt", &body);
    let table = scan_workspace_paths(p.path(), None).unwrap();
    let first = {
        let mut q = req("alpha");
        q.limit = 3;
        q.offset = 0;
        search::search_scan(p.path(), &table, &q, &CancelToken::new()).unwrap()
    };
    assert_eq!(first.hits.len(), 3);
    assert!(first.more);
    assert_eq!(first.hits[0].line, 1);
    assert_eq!(first.hits[2].line, 3);

    let second = {
        let mut q = req("alpha");
        q.limit = 3;
        q.offset = 3;
        search::search_scan(p.path(), &table, &q, &CancelToken::new()).unwrap()
    };
    assert_eq!(second.hits.len(), 3);
    assert_eq!(second.hits[0].line, 4);
    assert_eq!(second.hits[2].line, 6);

    let last = {
        let mut q = req("alpha");
        q.limit = 5;
        q.offset = 8;
        search::search_scan(p.path(), &table, &q, &CancelToken::new()).unwrap()
    };
    assert_eq!(last.hits.len(), 2);
    assert!(!last.more);

    // A sparse first batch and a dense next one must page in path/line order.
    for path in ["a", "b", "c", "d"] {
        p.file(path, "other\n");
    }
    p.file("e", "alpha\nalpha\n");
    p.file("f", "alpha\nalpha\n");
    let table = scan_workspace_paths(p.path(), None).unwrap();
    let mut q = req("alpha");
    q.offset = 1;
    q.limit = 2;
    let page = search::search_scan(p.path(), &table, &q, &cancel).unwrap();
    assert!(page.more);
    let hits: Vec<_> = page
        .hits
        .iter()
        .map(|h| (h.path.as_str(), h.line))
        .collect();
    assert_eq!(hits, [("e", 2), ("f", 1)]);
}

// ── Suffix resolution ────────────────────────────────────────────────────────

#[test]
fn resolve_unique_suffix_parity() {
    let table = PathTable::from_files(vec![
        "src/app/readme.md".into(),
        "docs/readme.md".into(),
        "only/unique_component.rs".into(),
    ]);
    assert_eq!(
        table
            .resolve_unique_suffix("unique_component.rs")
            .as_deref(),
        Some("only/unique_component.rs")
    );
    assert_eq!(
        table.resolve_unique_suffix("app/readme.md").as_deref(),
        Some("src/app/readme.md")
    );
    // Ambiguous.
    assert!(table.resolve_unique_suffix("readme.md").is_none());
}

// ── Trigram index lifecycle ─────────────────────────────────────────────────

fn indexed_search(
    root: &Path,
    index: &TrigramIndex,
    table: &PathTable,
    query: &str,
    regex: bool,
) -> riffet_index::search::SearchOutcome {
    let mut q = req(query);
    q.regex = regex;
    let candidates = index.candidate_paths(query, regex, q.case_sensitive).unwrap();
    search::search_with_candidates(root, table, candidates, &q, &CancelToken::new()).unwrap()
}

#[test]
fn trigram_build_search_dirty_delete_reload_corrupt() {
    let t = TempRoot::new("trigram");
    t.file("a.rs", "fn alpha_uniqueword() { let x = 1; }\n");
    t.file("b.rs", "fn beta() { alpha_uniqueword again }\n");
    t.file("c.txt", "nothing special here\n");

    let state = TempRoot::new("trigram-state");
    let mut table = scan_workspace_paths(t.path(), Some(state.path())).unwrap();
    let index = TrigramIndex::new(t.path(), state.path());
    let stats = index.ensure_built(&table).unwrap();
    assert!(stats.file_count >= 3);
    assert!(stats.trigram_count > 0);
    assert!(index.is_ready());

    // Literal via index.
    let out = indexed_search(t.path(), &index, &table, "alpha_uniqueword", false);
    assert!(out.used_index);
    let paths: Vec<&str> = out.hits.iter().map(|h| h.path.as_str()).collect();
    assert!(paths.contains(&"a.rs"));
    assert!(paths.contains(&"b.rs"));

    // Regex alternation + concat via HIR.
    let out = indexed_search(t.path(), &index, &table, "alpha_uniqueword|beta", true);
    assert!(out.hits.iter().any(|h| h.path == "b.rs"));

    // Short query cannot narrow -> caller scans (used_index false).
    let cands = index.candidate_paths("ab", false, false).unwrap();
    assert!(cands.is_none());

    // Edit a.rs: remove old word, add new word.
    t.file("a.rs", "fn gamma_newphrase() { let y = 2; }\n");
    table.upsert_file("a.rs");
    index.apply_dirty_files(t.path(), &["a.rs".to_string()]);

    let out = indexed_search(t.path(), &index, &table, "gamma_newphrase", false);
    assert!(
        out.hits.iter().any(|h| h.path == "a.rs"),
        "new word must be found"
    );

    let out = indexed_search(t.path(), &index, &table, "alpha_uniqueword", false);
    assert!(
        !out.hits.iter().any(|h| h.path == "a.rs"),
        "tombstoned old content must not be returned: {:?}",
        out.hits
    );
    // b.rs still has the old word.
    assert!(out.hits.iter().any(|h| h.path == "b.rs"));

    // Delete b.rs.
    fs::remove_file(t.path().join("b.rs")).unwrap();
    table.remove_path("b.rs");
    index.apply_dirty_files(t.path(), &["b.rs".to_string()]);
    let out = indexed_search(t.path(), &index, &table, "beta", false);
    assert!(!out.hits.iter().any(|h| h.path == "b.rs"));

    // Disk reload into a fresh manager: the immutable base is mmap'd and
    // queryable. c.txt is unchanged on disk and still indexed.
    let index2 = TrigramIndex::new(t.path(), state.path());
    let stats2 = index2.ensure_built(&table).unwrap();
    assert_eq!(stats2.file_count, stats.file_count); // stale base still lists all 3
    let out_reload = indexed_search(t.path(), &index2, &table, "special", false);
    assert!(
        out_reload.hits.iter().any(|h| h.path == "c.txt"),
        "reloaded base must answer stable queries: {:?}",
        out_reload.hits
    );

    // Corrupt base.tidx -> clean rebuild, no panic.
    let base = index2.base_path().to_path_buf();
    fs::write(&base, b"this is not a valid index file at all").unwrap();
    let index3 = TrigramIndex::new(t.path(), state.path());
    let stats3 = index3
        .ensure_built(&table)
        .expect("corrupt index triggers rebuild");
    assert!(stats3.trigram_count > 0);
    assert!(index3.is_ready());
}

#[test]
fn trigram_compaction_threshold() {
    let t = TempRoot::new("compact");
    t.file("seed.rs", "seedword\n");
    let state = TempRoot::new("compact-state");
    let mut table = scan_workspace_paths(t.path(), Some(state.path())).unwrap();
    let index = TrigramIndex::new(t.path(), state.path());
    index.ensure_built(&table).unwrap();

    // Add more than 2000 brand-new files as deltas.
    let mut dirty = Vec::new();
    for i in 0..2005u32 {
        let rel = format!("new/file_{i}.txt");
        t.file(&rel, &format!("uniqcompact{i} content\n"));
        table.upsert_file(&rel);
        dirty.push(rel);
    }
    index.apply_dirty_files(t.path(), &dirty);
    assert!(index.needs_compaction());

    let stats = index.compact(&table).unwrap();
    assert!(stats.file_count >= 2006);
    assert!(!index.needs_compaction());
    assert_eq!(index.status().delta_count, 0);
    assert_eq!(index.status().tombstone_count, 0);

    // After compaction the new words are in the immutable base and survive reload.
    let out = indexed_search(t.path(), &index, &table, "uniqcompact123", false);
    assert!(out.hits.iter().any(|h| h.path == "new/file_123.txt"));

    let reloaded = TrigramIndex::new(t.path(), state.path());
    reloaded.ensure_built(&table).unwrap();
    let out = indexed_search(t.path(), &reloaded, &table, "uniqcompact123", false);
    assert!(out.hits.iter().any(|h| h.path == "new/file_123.txt"));
}

// ── Watcher (best effort) ──────────────────────────────────────────────────

#[test]
fn watcher_reports_new_file() {
    use riffet_index::watcher::{self, WatchMsg};
    let t = TempRoot::new("watch");
    t.file("existing.txt", "hi\n");
    let table = scan_workspace_paths(t.path(), None).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let cb: watcher::WatchCallback = std::sync::Arc::new(move |msg| {
        let _ = tx.send(msg);
    });
    let dirs = table.directories_vec();
    let handle = watcher::spawn(t.path(), &dirs, 65_536, cb).unwrap();
    // Wait for the watcher thread to finish initialization. On hosts where the
    // per-user inotify instance/watch limits are exhausted (EMFILE/ENOSPC) the
    // watcher deliberately degrades instead of failing; that is the designed
    // fallback and is not a correctness failure for this test.
    let init_deadline = Instant::now() + Duration::from_millis(500);
    while Instant::now() < init_deadline && !handle.is_degraded() {
        std::thread::sleep(Duration::from_millis(20));
    }
    if handle.is_degraded() {
        return;
    }
    std::thread::sleep(Duration::from_millis(150));
    t.file("watched-new.txt", "watchword\n");

    let deadline = Instant::now() + Duration::from_secs(4);
    let mut got = false;
    while Instant::now() < deadline {
        if handle.is_degraded() {
            // Degraded mid-run under resource pressure: skip the live assertion.
            return;
        }
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(WatchMsg::Dirty(paths)) => {
                if paths.iter().any(|p| p.contains("watched-new")) {
                    got = true;
                    break;
                }
            }
            Ok(WatchMsg::Rescan) => {}
            Err(_) => {}
        }
    }
    handle.stop();
    assert!(got, "watcher did not report the new file");
}

// ── Daemon end-to-end ────────────────────────────────────────────────────────

#[test]
fn daemon_unix_socket_end_to_end() {
    let t = TempRoot::new("daemon");
    t.file("src/app/ff.ts", "export const ff = 1;\n");
    t.file(
        "src/app/FeedFragment.tsx",
        "export const FeedFragment = 2;\n",
    );
    t.file("src/data.txt", "daemonneedle marker\n");
    t.file(".env", "SECRET=1\n");

    let state = TempRoot::new("daemon-state");
    let socket = TempSocket::new("idx.sock");
    let bin = env!("CARGO_BIN_EXE_riffet-index");

    let mut child = Command::new(bin)
        .args([
            "serve",
            "--socket",
            socket.path().to_str().unwrap(),
            "--state-dir",
            state.path().to_str().unwrap(),
            "--idle-exit-ms",
            "0",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn serve");

    // Read READY line.
    let stdout = child.stdout.take().unwrap();
    let mut reader = BufReader::new(stdout);
    let mut ready = String::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        ready.clear();
        let n = reader.read_line(&mut ready).unwrap_or(0);
        if n == 0 {
            if child.try_wait().ok().flatten().is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
            continue;
        }
        if ready.starts_with("READY") {
            break;
        }
    }
    if !ready.starts_with("READY") {
        let mut err = String::new();
        if let Some(mut stderr) = child.stderr.take() {
            let _ = std::io::Read::read_to_string(&mut stderr, &mut err);
        }
        panic!("daemon never printed READY: {ready:?}, stderr: {err:?}");
    }

    let mut client = IndexClient::connect(socket.path()).expect("connect");

    let hello = client.call("hello", serde_json::json!({})).unwrap();
    assert_eq!(hello["ok"], true);
    assert_eq!(hello["service"], "riffet-index");

    let find = client
        .call(
            "find_paths",
            serde_json::json!({"root": t.path(), "query": "ff", "limit": 5}),
        )
        .unwrap();
    assert_eq!(find["ok"], true);
    let paths: Vec<String> = find["paths"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["path"].as_str().unwrap().to_string())
        .collect();
    assert!(paths.iter().any(|p| p.ends_with("ff.ts")));
    assert!(!paths.iter().any(|p| p.contains(".env")));

    let modules = client
        .call(
            "modules",
            serde_json::json!({"root": t.path(), "projectName": "demo"}),
        )
        .unwrap();
    assert_eq!(modules["ok"], true);

    let suffix = client
        .call(
            "resolve_suffix",
            serde_json::json!({"root": t.path(), "mention": "data.txt"}),
        )
        .unwrap();
    assert_eq!(suffix["path"], "src/data.txt");

    // Search before index uses scan.
    let search = client
        .call(
            "search",
            serde_json::json!({"root": t.path(), "query": "daemonneedle"}),
        )
        .unwrap();
    assert_eq!(search["ok"], true);
    assert_eq!(search["hits"].as_array().unwrap().len(), 1);

    // Ensure index then search uses it.
    let ensure = client
        .call("ensure_index", serde_json::json!({"root": t.path()}))
        .unwrap();
    assert_eq!(ensure["ok"], true);
    assert!(ensure["ready"].as_bool().unwrap());

    let indexed = client
        .call(
            "search",
            serde_json::json!({"root": t.path(), "query": "daemonneedle"}),
        )
        .unwrap();
    assert_eq!(indexed["used_index"], true);
    assert_eq!(indexed["hits"][0]["path"], "src/data.txt");

    // notify_dirty: add a new word, then find it.
    t.file("src/new.txt", "freshdaemonword 9\n");
    let notify = client
        .call(
            "notify_dirty",
            serde_json::json!({"root": t.path(), "paths": ["src/new.txt"]}),
        )
        .unwrap();
    assert_eq!(notify["ok"], true);
    let after = client
        .call(
            "search",
            serde_json::json!({"root": t.path(), "query": "freshdaemonword"}),
        )
        .unwrap();
    assert!(after["hits"]
        .as_array()
        .unwrap()
        .iter()
        .any(|h| h["path"] == "src/new.txt"));

    // Invalid regex through RPC -> INVALID_QUERY.
    let bad = client
        .call(
            "search",
            serde_json::json!({"root": t.path(), "query": "([", "regex": true}),
        )
        .unwrap();
    assert_eq!(bad["ok"], false);
    assert_eq!(bad["code"], "INVALID_QUERY");

    // cancel / trim / evict ops respond.
    let cancel = client
        .call("cancel", serde_json::json!({"cancelId": 1}))
        .unwrap();
    assert_eq!(cancel["ok"], true);
    let trim = client.call("trim", serde_json::json!({})).unwrap();
    assert_eq!(trim["ok"], true);
    let status = client.call("status", serde_json::json!({})).unwrap();
    assert_eq!(status["ok"], true);

    // Socket permissions are 0600 while live.
    {
        let meta = fs::metadata(socket.path()).unwrap();
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
    }

    let shutdown = client.call("shutdown", serde_json::json!({})).unwrap();
    assert_eq!(shutdown["ok"], true);

    // Wait for the child to exit cleanly after shutdown.
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut exited = false;
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            exited = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    if !exited {
        let _ = child.kill();
        let _ = child.wait();
        panic!("daemon did not exit after shutdown");
    }

    // Shutdown unlinks the socket immediately so no stale socket lingers.
    assert!(!socket.path().exists(), "shutdown must unlink socket file");
    let _ = reader;
}

#[test]
fn trim_reasons_evict_workspaces() {
    use riffet_index::server::ManagerInner;
    let state = TempRoot::new("trim-state");
    let a = TempRoot::new("trim-a");
    a.file("a.rs", "fn a() {}\n");
    let b = TempRoot::new("trim-b");
    b.file("b.rs", "fn b() {}\n");

    let mgr = ManagerInner::new(state.path().to_path_buf(), 4, 65_536, 0);
    mgr.workspace(a.path().to_str().unwrap()).unwrap();
    mgr.workspace(b.path().to_str().unwrap()).unwrap();

    // Pressure keeps only the most-recently-used workspace (b).
    assert_eq!(mgr.evict_to_mru(), 1);
    // Idle releases everything remaining.
    assert_eq!(mgr.evict_all(), 1);
    assert_eq!(mgr.evict_all(), 0);
}

// ── Security & review-checklist regressions ─────────────────────────────────

#[test]
fn path_traversal_rejected_across_read_paths() {
    let parent = TempRoot::new("traversal-parent");
    let ws_root = parent.dir("workspace");
    let outside_kt = parent.file("outside.kt", "class OutsideTraversalSecret {}\n");
    parent.file(
        "res/values/strings.xml",
        "<resources><string name=\"outside_secret_str\">x</string></resources>\n",
    );
    fs::write(ws_root.join("inside.kt"), "class InsideOk {}\n").unwrap();
    assert!(outside_kt.is_file());

    // Direct scope helpers reject `../` and absolute paths.
    assert!(scope::open_regular_within(&ws_root, "../outside.kt", 1024 * 1024)
        .unwrap()
        .is_none());
    assert!(scope::read_regular_within(&ws_root, "../outside.kt", 1024 * 1024)
        .unwrap()
        .is_none());
    assert!(
        scope::open_regular_within(&ws_root, outside_kt.to_str().unwrap(), 1024 * 1024)
            .unwrap()
            .is_none()
    );

    // Outline and Android resources reject `../`.
    let outline = riffet_index::symbols::outline_file(&ws_root, "../outside.kt");
    assert!(outline.items.is_empty());
    let res = riffet_index::symbols::resources_for_file(&ws_root, "../res/values/strings.xml");
    assert!(res.is_empty());

    // Content search rejects `../` candidate.
    let outcome = search::search_files(
        &ws_root,
        &["../outside.kt".to_string()],
        &req("OutsideTraversalSecret"),
        &CancelToken::new(),
    )
    .unwrap();
    assert!(outcome.hits.is_empty());

    // notify_dirty ignores `../` paths without inserting them into table/index.
    let state = TempRoot::new("traversal-state");
    let mgr = riffet_index::server::ManagerInner::new(state.path().to_path_buf(), 4, 65_536, 0);
    let (tx, _rx) = std::sync::mpsc::sync_channel(8);
    let resp = riffet_index::server::handle_request(
        &mgr,
        &serde_json::json!({
            "op": "notify_dirty",
            "root": ws_root,
            "paths": ["../outside.kt", "./inside.kt"],
            "deleted": ["../outside.kt"]
        }),
        1,
        &CancelToken::new(),
        &tx,
    );
    assert_eq!(resp["ok"], true);
    assert_eq!(resp["upserts"], 1);
    assert_eq!(resp["removes"], 0);
}

#[test]
fn intermediate_symlink_dir_escape_rejected() {
    let ws = TempRoot::new("inter-sym-ws");
    let outside = TempRoot::new("inter-sym-out");
    outside.file(
        "leak.kt",
        "class LeakViaSymlinkDir { fun intersymleakword() {} }\n",
    );
    outside.file(
        "strings.xml",
        "<resources><string name=\"leaked_dir_str\">nope</string></resources>\n",
    );

    ws.file("real.kt", "class RealSafe {}\n");
    ws.dir("sub");
    std::os::unix::fs::symlink(outside.path(), ws.path().join("sub/linkdir")).unwrap();
    ws.dir("app/src/main/res");
    std::os::unix::fs::symlink(outside.path(), ws.path().join("app/src/main/res/values")).unwrap();

    // open_regular_within / read_regular_within reject intermediate symlink dirs.
    assert!(scope::open_regular_within(ws.path(), "sub/linkdir/leak.kt", 1024 * 1024)
        .unwrap()
        .is_none());
    assert!(scope::read_regular_within(ws.path(), "sub/linkdir/leak.kt", 1024 * 1024)
        .unwrap()
        .is_none());
    assert!(scope::open_regular_within(ws.path(), "real.kt", 1024 * 1024)
        .unwrap()
        .is_some());

    // search_files rejects intermediate symlink dir even if passed directly.
    let outcome = search::search_files(
        ws.path(),
        &["sub/linkdir/leak.kt".to_string()],
        &req("intersymleakword"),
        &CancelToken::new(),
    )
    .unwrap();
    assert!(outcome.hits.is_empty());

    // outline_file & resources_for_file reject intermediate symlink dirs.
    assert!(
        riffet_index::symbols::outline_file(ws.path(), "sub/linkdir/leak.kt")
            .items
            .is_empty()
    );
    assert!(riffet_index::symbols::resources_for_file(
        ws.path(),
        "app/src/main/res/values/strings.xml"
    )
    .is_empty());

    // TrigramIndex & SymbolIndex ignore dirty notifications through intermediate symlink dirs.
    let state = TempRoot::new("inter-sym-state");
    let table = scan_workspace_paths(ws.path(), Some(state.path())).unwrap();
    let tri = TrigramIndex::new(ws.path(), state.path());
    tri.ensure_built(&table).unwrap();
    assert_eq!(
        tri.apply_dirty_files(ws.path(), &["sub/linkdir/leak.kt".to_string()]),
        0
    );
    let cands = tri.candidate_paths("intersymleakword", false, false).unwrap();
    assert!(cands.is_none() || cands.unwrap().is_empty());

    let syms = riffet_index::symbols::SymbolIndex::new(ws.path(), state.path());
    syms.ensure_built(&table).unwrap();
    syms.apply_dirty_files(ws.path(), &["sub/linkdir/leak.kt".to_string()]);
    assert!(syms.search("LeakViaSymlinkDir", false, 10).is_empty());
}

#[test]
fn case_insensitive_non_ascii_trigram_search() {
    let t = TempRoot::new("nonascii-tri");
    t.file("german.txt", "ÜBER alles\nCAFÉ au lait\n中文测试\n");
    t.file("other.txt", "ordinary ascii file\n");

    let state = TempRoot::new("nonascii-tri-state");
    let table = scan_workspace_paths(t.path(), Some(state.path())).unwrap();
    let index = TrigramIndex::new(t.path(), state.path());
    index.ensure_built(&table).unwrap();

    // Case-insensitive literal `"über"` narrows on ASCII run `"ber"` and finds `"ÜBER"`.
    let out = indexed_search(t.path(), &index, &table, "über", false);
    assert!(out.used_index);
    assert!(out.hits.iter().any(|h| h.path == "german.txt"), "{out:?}");

    // Case-insensitive literal `"übe"` has only 2 ASCII bytes -> falls back cleanly, no false negative!
    let out = indexed_search(t.path(), &index, &table, "übe", false);
    assert!(out.hits.iter().any(|h| h.path == "german.txt"), "{out:?}");

    // Case-insensitive regex `"über|café"` narrows on `"ber"|"caf"` and finds `"ÜBER"` & `"CAFÉ"`.
    let out = indexed_search(t.path(), &index, &table, "über|café", true);
    assert!(out.used_index);
    assert_eq!(out.hits.len(), 2, "{out:?}");

    // Pure non-ASCII case-insensitive query `"中文测试"` falls back and still finds the line.
    let out = indexed_search(t.path(), &index, &table, "中文测试", false);
    assert!(out.hits.iter().any(|h| h.path == "german.txt"), "{out:?}");

    // Case-sensitive search for `"ÜBER"` uses exact UTF-8 trigrams and matches; `"über"` does not.
    let mut cs_upper = req("ÜBER");
    cs_upper.case_sensitive = true;
    let cands = index.candidate_paths("ÜBER", false, true).unwrap();
    let out = search::search_with_candidates(t.path(), &table, cands, &cs_upper, &CancelToken::new())
        .unwrap();
    assert!(out.used_index);
    assert_eq!(out.hits.len(), 1);

    let mut cs_lower = req("über");
    cs_lower.case_sensitive = true;
    let cands = index.candidate_paths("über", false, true).unwrap();
    let out = search::search_with_candidates(t.path(), &table, cands, &cs_lower, &CancelToken::new())
        .unwrap();
    assert!(out.hits.is_empty());
}

#[test]
fn corrupt_base_tidx_rejected_without_panic() {
    use riffet_index::trigram::{BaseSegment, INDEX_FORMAT_VERSION, MAGIC};

    let t = TempRoot::new("corrupt-tidx");
    t.file("a.rs", "fn hello() {}\n");
    let state = TempRoot::new("corrupt-tidx-state");
    let table = scan_workspace_paths(t.path(), Some(state.path())).unwrap();
    let index = TrigramIndex::new(t.path(), state.path());
    index.ensure_built(&table).unwrap();
    let valid_bytes = fs::read(index.base_path()).unwrap();

    // 1. Flipped checksum byte.
    let p = t.path().join("bad1.tidx");
    let mut flipped = valid_bytes.clone();
    let last = flipped.len() - 1;
    flipped[last] ^= 0x55;
    fs::write(&p, &flipped).unwrap();
    assert_eq!(
        BaseSegment::load(&p).err().unwrap().kind(),
        std::io::ErrorKind::InvalidData
    );

    // 2. Crafted header with huge `dirty_count = u32::MAX` (must fail before allocating).
    let mut huge_dirty = Vec::new();
    let mut tail = Vec::new();
    tail.extend_from_slice(&0u32.to_le_bytes()); // flags
    tail.extend_from_slice(&0u32.to_le_bytes()); // file_count
    tail.extend_from_slice(&0u32.to_le_bytes()); // tri_count
    tail.extend_from_slice(&0u64.to_le_bytes()); // source_bytes
    tail.extend_from_slice(&0u64.to_le_bytes()); // built_at_ms
    tail.extend_from_slice(&0u64.to_le_bytes()); // git_mtime
    tail.extend_from_slice(&0u32.to_le_bytes()); // head len
    tail.extend_from_slice(&0u32.to_le_bytes()); // common_dir len
    tail.extend_from_slice(&0u64.to_le_bytes()); // ft_off
    tail.extend_from_slice(&0u64.to_le_bytes()); // ft_len
    tail.extend_from_slice(&0u64.to_le_bytes()); // tri_off
    tail.extend_from_slice(&0u64.to_le_bytes()); // tri_len
    tail.extend_from_slice(&0u64.to_le_bytes()); // post_off
    tail.extend_from_slice(&0u64.to_le_bytes()); // post_len
    tail.extend_from_slice(&0u32.to_le_bytes()); // base_root len
    tail.extend_from_slice(&0u32.to_le_bytes()); // head_oid len
    tail.extend_from_slice(&u32::MAX.to_le_bytes()); // bogus huge dirty_count!
    let header_len = 12 + tail.len() as u32;
    huge_dirty.extend_from_slice(MAGIC);
    huge_dirty.extend_from_slice(&INDEX_FORMAT_VERSION.to_le_bytes());
    huge_dirty.extend_from_slice(&header_len.to_le_bytes());
    huge_dirty.extend_from_slice(&tail);
    huge_dirty.extend_from_slice(&[0u8; 32]); // wrong checksum
    let p2 = t.path().join("bad2.tidx");
    fs::write(&p2, &huge_dirty).unwrap();
    assert_eq!(
        BaseSegment::load(&p2).err().unwrap().kind(),
        std::io::ErrorKind::InvalidData
    );

    // 3. Crafted u64 overflow in section offsets (`ft_len = u64::MAX`).
    let mut ovf_tail = tail.clone();
    // ft_len sits at byte offset 4+4+4+8+8+8+4+4+8 = 52 in tail.
    ovf_tail[52..60].copy_from_slice(&u64::MAX.to_le_bytes());
    let mut ovf = Vec::new();
    ovf.extend_from_slice(MAGIC);
    ovf.extend_from_slice(&INDEX_FORMAT_VERSION.to_le_bytes());
    ovf.extend_from_slice(&header_len.to_le_bytes());
    ovf.extend_from_slice(&ovf_tail);
    ovf.extend_from_slice(&[0u8; 32]);
    let p3 = t.path().join("bad3.tidx");
    fs::write(&p3, &ovf).unwrap();
    assert_eq!(
        BaseSegment::load(&p3).err().unwrap().kind(),
        std::io::ErrorKind::InvalidData
    );
}

#[test]
fn relative_root_scan_works() {
    let t = TempRoot::new("relroot");
    t.file("src/needle_file.rs", "fn needle() {}\n");
    t.dir("nested");

    // Build a genuine relative path with `..` segments from the current directory
    // (without calling `set_current_dir`, keeping parallel tests race-free).
    let cwd = std::env::current_dir().unwrap();
    let depth = cwd.components().count();
    let mut rel = PathBuf::new();
    for _ in 0..depth {
        rel.push("..");
    }
    for comp in t.path().components() {
        if let std::path::Component::Normal(seg) = comp {
            rel.push(seg);
        }
    }
    rel.push("nested");
    rel.push("..");
    assert!(!rel.is_absolute());

    let table = scan_workspace_paths(&rel, None).unwrap();
    assert!(
        table.contains_file("src/needle_file.rs"),
        "relative root scan must find files: {:?}",
        table.file_iter().collect::<Vec<_>>()
    );

    // Also test CLI `find --root ./nested/..` with subprocess cwd inside `t`.
    let bin = env!("CARGO_BIN_EXE_riffet-index");
    let out = Command::new(bin)
        .current_dir(t.path())
        .args(["find", "--root", "./nested/..", "--query", "needle_file"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let val: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let paths = val["paths"].as_array().unwrap();
    assert!(paths
        .iter()
        .any(|p| p["path"].as_str() == Some("src/needle_file.rs")));
}

#[test]
fn unicode_score_name_and_within_boundary_and_cancel_incomplete() {
    // Mismatched char count between `name` ("İfoo", 4 chars) and `lower` ("i\u{0307}foo", 5 chars)
    // must never panic out of bounds.
    let s1 = riffet_index::paths::score_name("İfoo", "foo", "i\u{0307}foo");
    assert!(s1 > 0);
    let s2 = riffet_index::paths::score_name("İfoo", "if", "i\u{0307}foo");
    assert!(s2 > 0);

    // `rank_paths` `within` matches strictly on `/` boundary.
    let table = PathTable::from_files(vec![
        "src/app/index.ts".to_string(),
        "src/app2/index.ts".to_string(),
    ]);
    let ranked = table.rank_paths("index", 10, 0, "src/app");
    assert_eq!(ranked.len(), 1);
    assert_eq!(ranked[0].path, "src/app/index.ts");

    // Pre-cancelled search before exhausting candidates sets `incomplete = Some("cancelled")`.
    let t = TempRoot::new("cancel-inc");
    t.file("a.txt", "matchme\n");
    let scanned = scan_workspace_paths(t.path(), None).unwrap();
    let cancel = CancelToken::new();
    cancel.cancel();
    let out = search::search_scan(t.path(), &scanned, &req("matchme"), &cancel).unwrap();
    assert!(out.hits.is_empty());
    assert_eq!(out.incomplete.as_deref(), Some("cancelled"));
}

#[test]
fn cli_validation_and_help_flags() {
    let bin = env!("CARGO_BIN_EXE_riffet-index");

    // Missing value for `--root` exits 2.
    let missing = Command::new(bin).args(["find", "--root"]).output().unwrap();
    assert_eq!(missing.status.code(), Some(2));

    // Invalid integer for `--limit` exits 2.
    let bad_int = Command::new(bin)
        .args(["find", "--root", "/tmp", "--query", "a", "--limit", "abc"])
        .output()
        .unwrap();
    assert_eq!(bad_int.status.code(), Some(2));

    // Subcommand `--help` exits 0 and prints usage including `--within`.
    let help = Command::new(bin)
        .args(["search", "--help"])
        .output()
        .unwrap();
    assert_eq!(help.status.code(), Some(0));
    let stderr = String::from_utf8_lossy(&help.stderr);
    assert!(stderr.contains("[--within dir]"), "usage missing --within: {stderr}");
}

#[test]
fn rpc_ensure_symbols_only_post_restart_status_and_word_files_within_limit() {
    let t = TempRoot::new("rpc-m10");
    t.file("target/hit.rs", "pub fn sharedtokenxyz() {}\n");
    for i in 0..5 {
        t.file(
            &format!("other/file_{i}.rs"),
            "pub fn sharedtokenxyz() {}\n",
        );
    }

    let state = TempRoot::new("rpc-m10-state");
    let socket = TempSocket::new("n/d.sock");
    let bin = env!("CARGO_BIN_EXE_riffet-index");

    let spawn_daemon = |sock: &Path| {
        let mut child = Command::new(bin)
            .args([
                "serve",
                "--socket",
                sock.to_str().unwrap(),
                "--state-dir",
                state.path().to_str().unwrap(),
                "--idle-exit-ms",
                "0",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut reader = BufReader::new(stdout);
        let mut ready = String::new();
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            ready.clear();
            let n = reader.read_line(&mut ready).unwrap_or(0);
            if n == 0 {
                if child.try_wait().ok().flatten().is_some() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(20));
                continue;
            }
            if ready.starts_with("READY") {
                break;
            }
        }
        if !ready.starts_with("READY") {
            let mut err = String::new();
            if let Some(mut stderr) = child.stderr.take() {
                let _ = std::io::Read::read_to_string(&mut stderr, &mut err);
            }
            panic!("daemon not ready: {ready:?}, stderr: {err:?}");
        }
        // Drop pipes immediately like the Node parent does to exercise `/dev/null` redirect.
        drop(reader);
        drop(child.stderr.take());
        child
    };

    // Daemon 1: build symbols ONLY (`trigram: false, symbols: true`).
    let mut child1 = spawn_daemon(socket.path());
    let mut client1 = IndexClient::connect(socket.path()).unwrap();
    let sym_only = client1
        .call(
            "ensure_index",
            serde_json::json!({"root": t.path(), "trigram": false, "symbols": true}),
        )
        .unwrap();
    assert_eq!(sym_only["ok"], true);
    assert_eq!(sym_only["ready"], false, "trigram must not be falsely ready: {sym_only}");
    assert_eq!(sym_only["state"], "idle", "trigram state must stay idle: {sym_only}");
    assert_eq!(sym_only["symbolState"], "ready");
    assert!(sym_only["symbolCount"].as_u64().unwrap() >= 6);

    // Now build trigram too.
    let both = client1
        .call(
            "ensure_index",
            serde_json::json!({"root": t.path(), "trigram": true, "symbols": true}),
        )
        .unwrap();
    assert_eq!(both["ready"], true);

    // word_files: 6 files globally match `sharedtokenxyz`, limit=2, but only 1 file under `target`.
    let wf = client1
        .call(
            "word_files",
            serde_json::json!({
                "root": t.path(),
                "word": "sharedtokenxyz",
                "within": "target",
                "limit": 2
            }),
        )
        .unwrap();
    assert_eq!(wf["ready"], true, "within filter must run before limit check: {wf}");
    assert_eq!(wf["files"], serde_json::json!(["target/hit.rs"]));

    // Clean shutdown unlinks socket.
    let sd = client1.call("shutdown", serde_json::json!({})).unwrap();
    assert_eq!(sd["ok"], true);
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child1.try_wait() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child1.kill();
    let _ = child1.wait();
    assert!(!socket.path().exists());

    // Daemon 2 (post-restart): `index_status` immediately loads on-disk indexes.
    let mut child2 = spawn_daemon(socket.path());
    let mut client2 = IndexClient::connect(socket.path()).unwrap();
    let status = client2
        .call("index_status", serde_json::json!({"root": t.path()}))
        .unwrap();
    assert_eq!(status["ok"], true);
    assert_eq!(status["ready"], true, "post-restart status must see trigram: {status}");
    assert!(status["trigramBytes"].as_u64().unwrap() > 0);
    assert_eq!(status["symbolState"], "ready", "post-restart status must see symbols: {status}");
    assert!(status["symbolBytes"].as_u64().unwrap() > 0);

    let _ = client2.call("shutdown", serde_json::json!({}));
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child2.try_wait() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child2.kill();
    let _ = child2.wait();
}
