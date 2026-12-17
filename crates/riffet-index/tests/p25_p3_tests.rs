//! P2.5 / P3A / P3B verification: build hash, compact PathTable, zero-copy
//! BaseSegment v2, real git worktree shared base, multi-language symbols and
//! Android resources, live symbol dirty updates, and the `word_files` RPC.

use riffet_index::paths::{scan_workspace_paths, PathTable};
use riffet_index::protocol::IndexClient;
use riffet_index::search::{self, CancelToken, SearchRequest};
use riffet_index::symbols::{outline_file, SymbolIndex};
use riffet_index::trigram::{TrigramIndex, INDEX_FORMAT_VERSION};
use std::collections::HashSet;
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
        // Keep Unix domain socket paths well below macOS's 104-byte `sun_path` limit.
        #[cfg(unix)]
        let base = PathBuf::from("/tmp");
        #[cfg(not(unix))]
        let base = std::env::temp_dir();
        let dir = base.join(format!("rp-{:x}-{n}", std::process::id()));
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

struct Tmp {
    path: PathBuf,
}

impl Tmp {
    fn new(label: &str) -> Self {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("riffet-p25p3-{label}-{}-{n}-{nanos}", std::process::id()));
        fs::create_dir_all(&path).unwrap();
        Tmp { path }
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

impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn git(root: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(args)
        .current_dir(root)
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .expect("git command");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn search_word(root: &Path, index: &TrigramIndex, table: &PathTable, word: &str) -> Vec<String> {
    let req = SearchRequest {
        query: word.to_string(),
        ..Default::default()
    };
    let candidates = index
        .candidate_set(word, false, req.case_sensitive)
        .expect("candidate set");
    let outcome =
        search::search_with_candidate_set(root, table, candidates, &req, &CancelToken::new())
            .expect("search");
    outcome.hits.into_iter().map(|h| h.path).collect()
}

// ── Part 1: build hash ───────────────────────────────────────────────────────

#[test]
fn build_hash_is_64_hex_and_in_version_json() {
    assert_eq!(riffet_index::BUILD_HASH.len(), 64);
    assert!(
        riffet_index::BUILD_HASH
            .bytes()
            .all(|b| b.is_ascii_hexdigit()),
        "build hash must be lowercase hex: {}",
        riffet_index::BUILD_HASH
    );

    let bin = env!("CARGO_BIN_EXE_riffet-index");
    let out = Command::new(bin)
        .args(["version", "--json"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let value: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(value["buildHash"], riffet_index::BUILD_HASH);
    assert_eq!(value["protocolVersion"], 1);
    assert_eq!(value["version"], "0.1.0");

    let plain = Command::new(bin).args(["version"]).output().unwrap();
    let text = String::from_utf8_lossy(&plain.stdout);
    assert!(
        text.contains(&format!("build {}", riffet_index::BUILD_HASH)),
        "plain version line: {text}"
    );
}

// ── Part 2.1: compact PathTable ────────────────────────────────────────────

#[test]
fn path_table_arena_compact_and_accessors() {
    let n = 20_000usize;
    let mut files = Vec::with_capacity(n);
    for i in 0..n {
        files.push(format!("src/module_{}/deep/file_{i}.rs", i % 512));
    }
    let mut expected = files.clone();
    expected.sort();
    let table = PathTable::from_files(files.clone());
    assert_eq!(table.file_count(), n);
    assert!(table.dir_count() > 0);

    // Zero-copy accessors return the exact sorted paths.
    for (i, want) in expected.iter().enumerate() {
        assert_eq!(table.file_path(i), want.as_str());
    }
    let dirs: Vec<String> = table.dir_iter().map(str::to_string).collect();
    assert_eq!(dirs, table.directories_vec());
    assert!(dirs.windows(2).all(|w| w[0] < w[1]));

    // O(log N) membership.
    assert!(table.contains_file("src/module_0/deep/file_0.rs"));
    assert!(!table.contains_file("src/module_0/deep/file_999999.rs"));

    // Memory compactness: arena path bytes + 16-byte entries + hash buckets.
    let per_file = table.estimated_bytes() / n;
    assert!(
        per_file < 600,
        "PathTable too heavy per file: {per_file} bytes"
    );

    // apply_changes no-op is stable; a real add/remove updates correctly.
    let before: Vec<String> = table.file_iter().map(str::to_string).collect();
    let mut table = table;
    table.apply_changes(&["src/module_0/deep/file_0.rs".to_string()], &[]);
    let after: Vec<String> = table.file_iter().map(str::to_string).collect();
    assert_eq!(before, after);

    table.apply_changes(&["brand/new/file.rs".to_string()], &[]);
    assert!(table.contains_file("brand/new/file.rs"));
    assert_eq!(table.file_count(), n + 1);

    table.apply_changes(&[], &["brand/new/file.rs".to_string()]);
    assert!(!table.contains_file("brand/new/file.rs"));
    assert_eq!(table.file_count(), n);
}

#[test]
fn path_table_suffix_hash_collision_safe() {
    let table = PathTable::from_files(vec![
        "a/readme.md".into(),
        "b/readme.md".into(),
        "only/unique.rs".into(),
    ]);
    assert_eq!(
        table.resolve_unique_suffix("unique.rs").as_deref(),
        Some("only/unique.rs")
    );
    assert!(table.resolve_unique_suffix("readme.md").is_none());
    assert!(table.resolve_unique_suffix("nope.rs").is_none());
}

// ── Part 2.2 / header: BaseSegment v2 zero-copy ─────────────────────────────

#[test]
fn base_segment_v2_zero_copy_paths() {
    let t = Tmp::new("baseseg");
    t.file("a.rs", "fn alpha_word() {}\n");
    t.file("dir/b.ts", "const beta_word = 1;\n");
    let state = Tmp::new("baseseg-state");
    let table = scan_workspace_paths(t.path(), Some(state.path())).unwrap();
    let index = TrigramIndex::new(t.path(), state.path());
    index.ensure_built(&table).unwrap();

    assert_eq!(INDEX_FORMAT_VERSION, 2);
    let base = index.status();
    assert!(base.ready);

    // Reload directly and read paths zero-copy from the mmap.
    let segment = riffet_index::trigram::BaseSegment::load(&index.base_path()).unwrap();
    assert_eq!(segment.file_count(), 2);
    for doc in 0..segment.file_count() as u32 {
        let p = segment.path_str(doc).expect("utf8 path");
        assert!(!p.is_empty());
        assert_eq!(segment.doc_for_path(p), Some(doc));
    }
    assert!(segment.path_str(u32::MAX).is_none());
    // v2 metadata present.
    assert_ne!(segment.header.built_at_ms, 0);
    assert_eq!(segment.header.base_dirty_paths.len(), 0);
}

// ── Part 3A: real git worktree shared base ──────────────────────────────────

#[test]
fn git_worktree_shares_base_and_overlays_dirty_diff() {
    let main = Tmp::new("wt-main");
    let state = Tmp::new("wt-state");

    git(main.path(), &["init"]);
    git(main.path(), &["config", "commit.gpgsign", "false"]);
    main.file("app.rs", "fn committed() { let stable = 1; }\n");
    main.file("README.md", "# demo\n");
    git(main.path(), &["add", "-A"]);
    git(main.path(), &["commit", "-m", "init"]);
    let head = git(main.path(), &["rev-parse", "HEAD"]);
    assert_eq!(head.len(), 40);

    // Uncommitted dirty edit in the MAIN checkout only.
    main.file(
        "app.rs",
        "fn committed() { let stable = 1; }\nfn main_dirty_edit() { maindirtyzzz }\n",
    );
    // Plus an untracked file that exists only in main's working tree.
    main.file("main-only.txt", "mainuntrackedzzz\n");

    let main_table = scan_workspace_paths(main.path(), Some(state.path())).unwrap();
    let main_index = TrigramIndex::new(main.path(), state.path());
    main_index.ensure_built(&main_table).unwrap();
    assert!(!main_index.is_shared_base()); // owner build is not a mounted overlay
    let main_status = main_index.status();
    assert_eq!(main_status.git.head_oid.as_deref(), Some(head.as_str()));

    // Create a linked worktree at the same commit.
    let wt_parent = std::env::temp_dir().join(format!(
        "riffet-wt-target-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    fs::create_dir_all(&wt_parent.parent().unwrap()).unwrap();
    let wt_path = wt_parent.clone();
    let wt_out = Command::new("git")
        .args(["worktree", "add", wt_path.to_str().unwrap(), "-b", "feature-x"])
        .current_dir(main.path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap();
    assert!(
        wt_out.status.success(),
        "worktree add failed: {}",
        String::from_utf8_lossy(&wt_out.stderr)
    );

    // Worktree gets its own edit (new file).
    let wt = Tmp { path: wt_path.clone() };
    wt.file("wt-only.rs", "fn worktree_only_edit() { wtonlyzzz }\n");

    let wt_table = scan_workspace_paths(wt.path(), Some(state.path())).unwrap();
    let wt_index = TrigramIndex::new(wt.path(), state.path());
    let stats = wt_index.ensure_built(&wt_table).unwrap();
    assert!(stats.file_count >= 2);
    assert!(
        wt_index.is_shared_base(),
        "linked worktree must mount the shared git base"
    );
    assert!(wt_index.status().shared_base);

    // The worktree edit is visible.
    let found_wt = search_word(wt.path(), &wt_index, &wt_table, "wtonlyzzz");
    assert!(
        found_wt.iter().any(|p| p == "wt-only.rs"),
        "worktree edit must be found: {found_wt:?}"
    );

    // The main checkout's uncommitted dirty edit must NOT leak.
    let leaked_dirty = search_word(wt.path(), &wt_index, &wt_table, "maindirtyzzz");
    assert!(
        leaked_dirty.is_empty(),
        "main repo dirty edit leaked into worktree: {leaked_dirty:?}"
    );
    let leaked_untracked = search_word(wt.path(), &wt_index, &wt_table, "mainuntrackedzzz");
    assert!(
        leaked_untracked.is_empty(),
        "main untracked file leaked into worktree: {leaked_untracked:?}"
    );

    // The committed word remains visible from the shared base.
    let stable = search_word(wt.path(), &wt_index, &wt_table, "stable");
    assert!(stable.iter().any(|p| p == "app.rs"));

    let _ = Command::new("git")
        .args(["worktree", "remove", "--force", wt_path.to_str().unwrap()])
        .current_dir(main.path())
        .status();
    let _ = fs::remove_dir_all(&wt_parent);
}

// ── Part 4: multi-language symbols + resources ──────────────────────────────

fn all_outline_names(outline: &riffet_index::symbols::CodeOutline) -> Vec<(String, String)> {
    let mut out = Vec::new();
    fn walk(items: &[riffet_index::symbols::OutlineItem], out: &mut Vec<(String, String)>) {
        for i in items {
            out.push((i.name.clone(), i.kind.as_str().to_string()));
            if let Some(c) = &i.children {
                walk(c, out);
            }
        }
    }
    walk(&outline.items, &mut out);
    out
}

#[test]
fn multi_language_outline_and_search_ranking() {
    let t = Tmp::new("symbols");
    t.file(
        "app/FeedFragment.kt",
        r#"package com.example
class FeedFragment {
    fun load() {}
}
"#,
    );
    t.file(
        "Foo.java",
        "package com.example;\npublic class Foo { void bar() {} }\n",
    );
    t.file(
        "feed.ts",
        "export class FeedFragment { render() {} }\nexport function helper() {}\n",
    );
    t.file("lib.rs", "struct FeedFragment {}\nfn rust_fn() {}\n");
    t.file("feed.py", "class FeedFragment:\n    def render(self):\n        pass\n");
    t.file("feed.go", "package feed\ntype FeedFragment struct{}\nfunc (f FeedFragment) Render() {}\n");

    // Direct on-demand outlines.
    let kt = outline_file(t.path(), "app/FeedFragment.kt");
    assert_eq!(kt.package.as_deref(), Some("com.example"));
    let kt_names = all_outline_names(&kt);
    assert!(kt_names.contains(&("FeedFragment".into(), "class".into())));
    assert!(kt_names.contains(&("load".into(), "function".into())));

    let java = outline_file(t.path(), "Foo.java");
    assert_eq!(java.package.as_deref(), Some("com.example"));
    assert!(all_outline_names(&java).contains(&("Foo".into(), "class".into())));

    for (rel, name) in [
        ("feed.ts", "FeedFragment"),
        ("lib.rs", "FeedFragment"),
        ("feed.py", "FeedFragment"),
        ("feed.go", "FeedFragment"),
    ] {
        let o = outline_file(t.path(), rel);
        let names = all_outline_names(&o);
        assert!(
            names.iter().any(|(n, _)| n == name),
            "{rel} outline missing {name}: {names:?}"
        );
    }

    // Fix 1: Go package name is extracted from package_clause.
    let go = outline_file(t.path(), "feed.go");
    assert_eq!(go.package.as_deref(), Some("feed"));

    // Persistent index + ranking.
    let state = Tmp::new("symbols-state");
    let table = scan_workspace_paths(t.path(), Some(state.path())).unwrap();
    let index = SymbolIndex::new(t.path(), state.path());
    let status = index.ensure_built(&table).unwrap();
    assert_eq!(status.state, "ready");
    assert!(status.symbols >= 10, "expected many symbols: {status:?}");
    assert!(status.languages.contains(&"kotlin".to_string()));
    assert!(status.languages.contains(&"rust".to_string()));

    // camelCase initials tier: ff -> FeedFragment.
    let ff = index.search("ff", false, 50);
    assert!(
        ff.iter().any(|i| i.name == "FeedFragment"),
        "ff initials must find FeedFragment: {ff:?}"
    );
    assert_eq!(ff[0].name, "FeedFragment");

    // Later-word tier: fragment -> FeedFragment.
    let frag = index.search("fragment", false, 50);
    assert!(
        frag.iter().any(|i| i.name == "FeedFragment"),
        "later-word fragment must find FeedFragment: {frag:?}"
    );

    // Exact + declarations (case-sensitive, constructors excluded).
    let decls = index.declarations("FeedFragment", 50);
    assert!(!decls.is_empty());
    assert!(decls.iter().all(|d| d.kind.as_str() != "constructor"));
    assert!(decls.iter().any(|d| d.path.ends_with(".kt")));

    // types-only filter.
    let types = index.search("feedfragment", true, 50);
    assert!(types.iter().all(|i| i.kind.is_type()));
}

#[test]
fn android_resources_extraction_and_query() {
    let t = Tmp::new("res");
    t.file(
        "app/src/main/res/values/strings.xml",
        r#"<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">Riffet</string>
    <string name="hello_world">Hello</string>
</resources>
"#,
    );
    t.file(
        "app/src/main/res/values/styles.xml",
        r#"<resources>
    <declare-styleable name="FeedView">
        <attr name="feedColor" format="color" />
    </declare-styleable>
</resources>
"#,
    );
    t.file(
        "app/src/main/res/layout/title.xml",
        r#"<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android">
    <TextView android:id="@+id/title" android:text="Hi" />
</LinearLayout>
"#,
    );
    t.file("app/src/main/res/drawable/icon.png", "binaryish");

    let state = Tmp::new("res-state");
    let table = scan_workspace_paths(t.path(), Some(state.path())).unwrap();
    let index = SymbolIndex::new(t.path(), state.path());
    index.ensure_built(&table).unwrap();

    let app_name = index.resources("string", "app_name", 50);
    assert_eq!(app_name.len(), 1);
    assert!(app_name[0].path.ends_with("values/strings.xml"));
    assert_eq!(app_name[0].line, 3);

    let title_id = index.resources("id", "title", 50);
    assert_eq!(title_id.len(), 1);
    assert!(title_id[0].path.ends_with("layout/title.xml"));

    // Non-values directory defines its own resource by filename stem.
    let icon = index.resources("drawable", "icon", 50);
    assert!(icon.iter().any(|r| r.path.ends_with("drawable/icon.png")));

    // declare-styleable + attr naming.
    let styleable = index.resources("styleable", "FeedView_feedColor", 50);
    assert!(!styleable.is_empty(), "styleable attr missing");
    let attr = index.resources("attr", "feedColor", 50);
    assert!(!attr.is_empty());
}

#[test]
fn resource_symlink_is_not_followed() {
    use riffet_index::symbols::resources_for_file;
    let t = Tmp::new("res-symlink");
    let outside = Tmp::new("res-symlink-out");
    outside.file("evil.xml", "<resources><string name=\"evil_name\">x</string></resources>");
    fs::create_dir_all(t.path().join("app/src/main/res/values")).unwrap();
    // Symlink an XML inside res/values to a file outside the root.
    std::os::unix::fs::symlink(
        outside.path().join("evil.xml"),
        t.path().join("app/src/main/res/values/evil.xml"),
    )
    .unwrap();

    // The symlink itself must not be read as an XML resource.
    let res = resources_for_file(t.path(), "app/src/main/res/values/evil.xml");
    assert!(
        !res.iter().any(|r| r.name == "evil_name"),
        "symlinked resource content must not be read: {res:?}"
    );
}

#[test]
fn symbol_notify_dirty_updates_search() {
    let t = Tmp::new("sym-dirty");
    t.file("a.kt", "class Alpha { fun existing() {} }\n");
    let state = Tmp::new("sym-dirty-state");
    let table = scan_workspace_paths(t.path(), Some(state.path())).unwrap();
    let index = SymbolIndex::new(t.path(), state.path());
    index.ensure_built(&table).unwrap();

    assert!(index.search("Alpha", false, 10).iter().any(|i| i.name == "Alpha"));
    assert!(index.search("BetaWidget", false, 10).is_empty());

    // Add a new file and notify the symbol index (same path the RPC uses).
    t.file("b.kt", "class BetaWidget { fun newer() {} }\n");
    let changed = index.apply_dirty_files(t.path(), &["b.kt".to_string()]);
    assert_eq!(changed, 1);

    let hits = index.search("BetaWidget", false, 10);
    assert!(hits.iter().any(|i| i.name == "BetaWidget"));

    // Delete it and notify: the overlay removes its base/overlay symbols.
    fs::remove_file(t.path().join("b.kt")).unwrap();
    index.apply_dirty_files(t.path(), &["b.kt".to_string()]);
    assert!(index.search("BetaWidget", false, 10).is_empty());
}

// ── Part 4 RPC: word_files across TS and Rust + hello hash ─────────────────

#[test]
fn word_files_rpc_and_hello_hash() {
    let t = Tmp::new("wordfiles");
    t.file("src/a.ts", "export const wordfilesunique = 1;\n");
    t.file("src/b.rs", "fn wordfilesunique() {}\n");
    t.file("src/c.txt", "wordfilesunique\n");

    let state = Tmp::new("wordfiles-state");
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
            std::thread::sleep(Duration::from_millis(50));
            continue;
        }
        if ready.starts_with("READY") {
            break;
        }
    }
    assert!(ready.starts_with("READY"), "daemon not ready: {ready:?}");

    let mut client = IndexClient::connect(socket.path()).unwrap();
    let hello = client.call("hello", serde_json::json!({})).unwrap();
    assert_eq!(hello["buildHash"], riffet_index::BUILD_HASH);
    assert_eq!(hello["protocolVersion"], 1);

    let ensure = client
        .call(
            "ensure_index",
            serde_json::json!({"root": t.path(), "trigram": true, "symbols": true}),
        )
        .unwrap();
    assert_eq!(ensure["ok"], true);
    assert_eq!(ensure["sharedBase"].as_bool(), Some(false));

    let wf = client
        .call(
            "word_files",
            serde_json::json!({"root": t.path(), "word": "wordfilesunique"}),
        )
        .unwrap();
    assert_eq!(wf["ok"], true);
    assert_eq!(wf["ready"], true, "word_files should be ready: {wf}");
    let files: Vec<String> = wf["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert!(files.iter().any(|f| f.ends_with("a.ts")), "{files:?}");
    assert!(files.iter().any(|f| f.ends_with("b.rs")), "{files:?}");

    // within filter.
    let wf_within = client
        .call(
            "word_files",
            serde_json::json!({"root": t.path(), "word": "wordfilesunique", "within": "src"}),
        )
        .unwrap();
    let within_files: Vec<String> = wf_within["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert!(within_files.iter().all(|f| f.starts_with("src/")));

    // Short word cannot narrow -> ready false.
    let short = client
        .call("word_files", serde_json::json!({"root": t.path(), "word": "ab"}))
        .unwrap();
    assert_eq!(short["ready"], false);

    // symbol_search RPC end-to-end.
    let search = client
        .call(
            "symbol_search",
            serde_json::json!({"root": t.path(), "query": "wordfilesunique"}),
        )
        .unwrap();
    assert_eq!(search["ok"], true);

    let shutdown = client.call("shutdown", serde_json::json!({})).unwrap();
    assert_eq!(shutdown["ok"], true);
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
}

// ── RPC outline ─────────────────────────────────────────────────────────────

#[test]
fn outline_rpc_returns_tree() {
    let t = Tmp::new("outline-rpc");
    t.file("Svc.kt", "package x\nclass Svc { fun go() {} }\n");
    let state = Tmp::new("outline-rpc-state");
    let socket = TempSocket::new("o.sock");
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
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline && !socket.path().exists() {
        std::thread::sleep(Duration::from_millis(50));
    }
    let mut client = IndexClient::connect(socket.path()).unwrap();
    let out = client
        .call(
            "outline",
            serde_json::json!({"root": t.path(), "path": "Svc.kt"}),
        )
        .unwrap();
    assert_eq!(out["ok"], true);
    assert_eq!(out["package"], "x");
    let names: Vec<&str> = out["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"Svc"));
    let _ = client.call("shutdown", serde_json::json!({}));
    let _ = child.kill();
}

// ── P3 scaling: compact symbols index + worktree shared base ────────────────

fn dir_total_bytes(path: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                } else if let Ok(meta) = entry.metadata() {
                    total += meta.len();
                }
            }
        }
    }
    total
}

#[test]
fn symbol_worktree_shared_base_zero_extra_bytes_and_isolation() {
    let main = Tmp::new("sym-wt-main");
    let state = Tmp::new("sym-wt-state");

    git(main.path(), &["init"]);
    git(main.path(), &["config", "commit.gpgsign", "false"]);
    for i in 0..24 {
        main.file(
            &format!("src/mod_{i}/File{i}.kt"),
            &format!("package demo.m{i}\nclass Committed{i} {{ fun keep{i}() {{}} }}\n"),
        );
    }
    main.file("README.md", "# demo\n");
    git(main.path(), &["add", "-A"]);
    git(main.path(), &["commit", "-m", "init"]);
    let head = git(main.path(), &["rev-parse", "HEAD"]);
    assert_eq!(head.len(), 40);

    // Main-only dirty state BEFORE the shared build: an edited tracked file
    // plus a brand-new untracked symbol file. These live in the shared base but
    // must be masked in every linked worktree.
    main.file(
        "src/mod_0/File0.kt",
        "package demo.m0\nclass Committed0 { fun keep0() {} }\nclass MainDirtyEdit {}\n",
    );
    main.file("src/MainDirtyNew.kt", "class MainDirtyNew {}\n");

    let main_table = scan_workspace_paths(main.path(), Some(state.path())).unwrap();
    let main_trigram = TrigramIndex::new(main.path(), state.path());
    main_trigram.ensure_built(&main_table).unwrap();
    let main_symbols = SymbolIndex::new(main.path(), state.path());
    let main_status = main_symbols.ensure_built(&main_table).unwrap();
    assert!(!main_symbols.is_shared_base(), "owner build is not an overlay mount");
    assert_eq!(main_status.files, 25, "files must count source files, not symbols");
    assert_ne!(main_status.files, main_status.symbols);
    assert!(main_symbols.search("MainDirtyEdit", false, 10).iter().any(|i| i.name == "MainDirtyEdit"));

    let index_dir = state.path().join("workspace-index");
    let disk_before = dir_total_bytes(&index_dir);
    assert!(disk_before > 0);

    // A fresh index handle on the same owner root reloads the v2 shared file.
    let reloaded = SymbolIndex::new(main.path(), state.path());
    assert!(reloaded.load_if_exists());
    assert!(reloaded.search("Committed23", false, 10).iter().any(|i| i.name == "Committed23"));

    // Linked worktree at a sibling path.
    let wt_parent = std::env::temp_dir().join(format!(
        "riffet-sym-wt-target-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    fs::create_dir_all(wt_parent.parent().unwrap()).unwrap();
    let wt_path = wt_parent.clone();
    let wt_out = Command::new("git")
        .args(["worktree", "add", "-q", "-b", "feature-sym-wt", wt_path.to_str().unwrap()])
        .current_dir(main.path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap();
    assert!(wt_out.status.success(), "worktree add: {}", String::from_utf8_lossy(&wt_out.stderr));

    let wt = Tmp { path: wt_path.clone() };
    let wt_target = wt.path().join("src/mod_1/File1.kt");
    let original = fs::read_to_string(&wt_target).unwrap();
    fs::write(
        &wt_target,
        format!("{original}\nclass WorktreeOnlySymbol {{}}\n"),
    )
    .unwrap();

    let wt_table = scan_workspace_paths(wt.path(), Some(state.path())).unwrap();
    let wt_trigram = TrigramIndex::new(wt.path(), state.path());
    wt_trigram.ensure_built(&wt_table).unwrap();
    let wt_symbols = SymbolIndex::new(wt.path(), state.path());
    let wt_status = wt_symbols.ensure_built(&wt_table).unwrap();

    // Both indexes mount the shared git-common base.
    assert!(wt_trigram.is_shared_base(), "trigram must share the git base");
    assert!(wt_trigram.status().shared_base);
    assert!(wt_symbols.is_shared_base(), "symbols must share the git base");
    assert!(wt_status.shared_base, "symbolSharedBase must be true");

    // Zero extra bytes under workspace-index: no wt-<hash>/symbols.sidx build.
    let disk_after = dir_total_bytes(&index_dir);
    assert_eq!(
        disk_after, disk_before,
        "worktree shared mount must write zero bytes: before={disk_before} after={disk_after}"
    );

    // The worktree edit is visible.
    let wt_hits = wt_symbols.search("WorktreeOnlySymbol", false, 10);
    assert!(
        wt_hits.iter().any(|i| i.name == "WorktreeOnlySymbol" && i.path.replace('\\', "/").ends_with("File1.kt")),
        "new worktree symbol must be searchable: {wt_hits:?}"
    );
    // Committed shared-base symbols remain visible.
    assert!(wt_symbols.search("Committed23", false, 10).iter().any(|i| i.name == "Committed23"));
    // Main-only dirty symbols must not leak.
    assert!(wt_symbols.search("MainDirtyEdit", false, 10).is_empty());
    assert!(wt_symbols.search("MainDirtyNew", false, 10).is_empty());

    let _ = Command::new("git")
        .args(["worktree", "remove", "--force", wt_path.to_str().unwrap()])
        .current_dir(main.path())
        .status();
    let _ = fs::remove_dir_all(&wt_parent);
}

// ── P3 scaling: 50k+ symbols, exact 4-tier parity and <5 ms search ──────────

#[derive(Clone)]
struct OracleSym {
    name: String,
    path: String,
    line: u32,
    column: u32,
}

fn oracle_initials(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let mut out = String::new();
    for (i, ch) in chars.iter().enumerate() {
        let code = *ch as u8;
        let prev = if i == 0 { None } else { Some(chars[i - 1] as u8) };
        let sep = |c: u8| matches!(c, b'/' | b'_' | b'-' | b'.' | b' ');
        let start = i == 0
            || prev.is_some_and(|p| sep(p))
            || (code.is_ascii_uppercase()
                && prev.is_some_and(|p| p.is_ascii_lowercase() || p.is_ascii_digit()))
            || (code.is_ascii_digit() && prev.is_some_and(|p| !p.is_ascii_digit()));
        if start && (ch.is_ascii_alphanumeric() || *ch == '$') {
            out.push(ch.to_ascii_lowercase());
        }
    }
    out
}

fn oracle_later_words(name: &str) -> Vec<String> {
    let chars: Vec<char> = name.chars().collect();
    let mut tails = Vec::new();
    for i in 1..chars.len() {
        let prev = chars[i - 1] as u8;
        let cur = chars[i] as u8;
        let sep = matches!(prev, b'/' | b'_' | b'-' | b'.' | b' ');
        let start = sep
            || (cur.is_ascii_uppercase() && (prev.is_ascii_lowercase() || prev.is_ascii_digit()))
            || (cur.is_ascii_digit() && !prev.is_ascii_digit());
        if start {
            tails.push(chars[i..].iter().collect::<String>().to_ascii_lowercase());
        }
    }
    tails
}

/// Independent implementation of the historical full-scan 4-tier ranking.
fn oracle_search(manifest: &[OracleSym], q: &str, limit: usize) -> Vec<OracleSym> {
    let q = q.trim();
    let ql = q.to_ascii_lowercase();
    let initials_ok = ql.len() > 1
        && ql
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'$');
    #[derive(Clone)]
    struct Ranked(u8, u8, usize, bool, String, u32, u32, String);
    let mut ranked = Vec::new();
    for s in manifest {
        let lower = s.name.to_ascii_lowercase();
        let initials = oracle_initials(&s.name);
        let later = oracle_later_words(&s.name);
        let tier = if lower == ql {
            4
        } else if lower.starts_with(&ql) {
            3
        } else if initials_ok && initials.starts_with(&ql) {
            2
        } else if ql.len() > 1 && later.iter().any(|w| w.starts_with(&ql)) {
            1
        } else {
            continue;
        };
        let exact_case = u8::from(s.name.starts_with(q));
        ranked.push(Ranked(
            tier,
            exact_case,
            s.name.len(),
            true,
            s.path.clone(),
            s.line,
            s.column,
            s.name.clone(),
        ));
    }
    ranked.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then(b.1.cmp(&a.1))
            .then(a.2.cmp(&b.2))
            .then(b.3.cmp(&a.3))
            .then(a.4.cmp(&b.4))
            .then(a.5.cmp(&b.5))
            .then(a.6.cmp(&b.6))
    });
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for r in ranked {
        let key = (r.4.clone(), r.5, r.6, r.7.clone());
        if !seen.insert(key) {
            continue;
        }
        out.push(OracleSym { name: r.7, path: r.4, line: r.5, column: r.6 });
        if out.len() >= limit {
            break;
        }
    }
    out
}

#[test]
fn symbol_search_50k_plus_exact_ranking_parity_and_under_5ms() {
    let t = Tmp::new("sym-50k");
    let state = Tmp::new("sym-50k-state");

    const FILES: usize = 2_600;
    const PER_FILE: usize = 20; // 52,000 class symbols
    let prefixes: Vec<String> = (0..120).map(|p| format!("Prefix{p:03}")).collect();
    let mut manifest: Vec<OracleSym> = Vec::with_capacity(FILES * PER_FILE + 8);
    let mut gi = 0u32;
    for f in 0..FILES {
        let rel = format!("src/mod_{f:04}.kt");
        let mut body = String::new();
        let mut line = 1u32;
        for _ in 0..PER_FILE {
            let prefix = &prefixes[(gi as usize) % prefixes.len()];
            let name = format!("{prefix}Component{gi:06}");
            body.push_str(&format!("class {name} {{}}\n"));
            // `class ` is 6 bytes, so the name starts at column 7.
            manifest.push(OracleSym { name, path: rel.clone(), line, column: 7 });
            line += 1;
            gi += 1;
        }
        t.file(&rel, &body);
    }
    let fixtures = [
        "FeedFragment",
        "FeedFollowFragment",
        "UserProfileViewModel",
        "OrderDetailFragment",
        "FeedEdge",
        "CartSummary",
        "PaymentGateway",
        "SettingsViewModel",
    ];
    let mut fixture_body = String::new();
    for (line, name) in fixtures.iter().enumerate() {
        fixture_body.push_str(&format!("class {name} {{}}\n"));
        manifest.push(OracleSym {
            name: (*name).to_string(),
            path: "src/fixtures.kt".to_string(),
            line: line as u32 + 1,
            column: 7,
        });
    }
    t.file("src/fixtures.kt", &fixture_body);

    let table = scan_workspace_paths(t.path(), Some(state.path())).unwrap();
    let index = SymbolIndex::new(t.path(), state.path());
    let status = index.ensure_built(&table).unwrap();
    assert!(status.symbols >= 50_000, "need 50k+ symbols: {}", status.symbols);
    assert_eq!(status.symbols, manifest.len(), "extracted symbol set must match the manifest");
    assert_eq!(status.files, FILES + 1);

    let queries = [
        "FeedFragment",
        "feed",
        "ff",
        "fragment",
        "userprofile",
        "upvm",
        "viewmodel",
        "orderdetail",
        "cart",
        "paymentgateway",
        "prefix000",
        "prefix001component",
        "fe",
    ];
    for q in queries {
        let limit = 100;
        let got: Vec<(String, String, u32, u32)> = index
            .search(q, false, limit)
            .into_iter()
            .map(|i| (i.name, i.path, i.line, i.column))
            .collect();
        let expected = oracle_search(&manifest, q, limit)
            .into_iter()
            .map(|s| (s.name, s.path, s.line, s.column))
            .collect::<Vec<_>>();
        assert_eq!(got, expected, "4-tier ranking parity mismatch for query {q:?}");
    }

    // Every manifest symbol is a class, so the type-only view is non-empty and
    // all returned rows are types.
    let types_only = index.search("prefix042", true, 50);
    assert!(!types_only.is_empty());
    assert!(types_only.iter().all(|i| i.kind.is_type()));

    // Latency: warm up, then measure p95 over many indexed probes.
    let probe = "prefix042component";
    for _ in 0..50 {
        let _ = index.search(probe, false, 50);
    }
    let mut samples = Vec::with_capacity(500);
    for _ in 0..500 {
        let start = Instant::now();
        let _ = index.search(probe, false, 50);
        samples.push(start.elapsed().as_secs_f64() * 1000.0);
    }
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let p50 = samples[samples.len() / 2];
    let p95 = samples[(samples.len() as f64 * 0.95) as usize];
    eprintln!("50k+ symbol search {probe}: p50={p50:.3}ms p95={p95:.3}ms");
    assert!(p95 < 5.0, "symbol search p95 {p95:.3}ms must be < 5ms");
}

// ── Daemon RPC: ensure_index on a linked worktree shares both bases ─────────

#[test]
fn rpc_ensure_index_worktree_shares_symbol_base_and_writes_zero_bytes() {
    let main = Tmp::new("rpc-wt-main");
    let state = Tmp::new("rpc-wt-state");
    git(main.path(), &["init"]);
    git(main.path(), &["config", "commit.gpgsign", "false"]);
    main.file("src/A.kt", "package d\nclass CommittedA { fun a() {} }\n");
    main.file("src/B.kt", "package d\nclass CommittedB { fun b() {} }\n");
    git(main.path(), &["add", "-A"]);
    git(main.path(), &["commit", "-m", "init"]);
    // Main-only dirty symbol present when the shared base is built.
    main.file("src/A.kt", "package d\nclass CommittedA { fun a() {} }\nclass RpcMainDirty {}\n");
    main.file("src/RpcDirtyNew.kt", "class RpcDirtyNew {}\n");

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
        .stderr(Stdio::null())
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
            std::thread::sleep(Duration::from_millis(50));
            continue;
        }
        if ready.starts_with("READY") {
            break;
        }
    }
    assert!(ready.starts_with("READY"), "daemon not ready: {ready:?}");

    let mut client = IndexClient::connect(socket.path()).unwrap();
    let main_ensure = client
        .call(
            "ensure_index",
            serde_json::json!({"root": main.path(), "trigram": true, "symbols": true}),
        )
        .unwrap();
    assert_eq!(main_ensure["ok"], true, "{main_ensure}");
    assert_eq!(main_ensure["symbolSharedBase"].as_bool(), Some(false));

    let index_dir = state.path().join("workspace-index");
    let disk_before = dir_total_bytes(&index_dir);

    let wt_parent = std::env::temp_dir().join(format!(
        "riffet-rpc-wt-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    fs::create_dir_all(wt_parent.parent().unwrap()).unwrap();
    let wt_path = wt_parent.clone();
    let out = Command::new("git")
        .args(["worktree", "add", "-q", "-b", "rpc-wt", wt_path.to_str().unwrap()])
        .current_dir(main.path())
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .unwrap();
    assert!(out.status.success(), "worktree add: {}", String::from_utf8_lossy(&out.stderr));
    fs::write(wt_path.join("src/B.kt"), "package d\nclass CommittedB { fun b() {} }\nclass RpcWtOnly {}\n").unwrap();

    let wt_ensure = client
        .call(
            "ensure_index",
            serde_json::json!({"root": wt_path, "trigram": true, "symbols": true}),
        )
        .unwrap();
    assert_eq!(wt_ensure["ok"], true, "{wt_ensure}");
    assert_eq!(wt_ensure["sharedBase"].as_bool(), Some(true), "trigram sharedBase");
    assert_eq!(
        wt_ensure["symbolSharedBase"].as_bool(),
        Some(true),
        "symbolSharedBase must be true: {wt_ensure}"
    );

    let disk_after = dir_total_bytes(&index_dir);
    assert_eq!(disk_after, disk_before, "RPC worktree mount must add zero bytes");

    let wt_search = client
        .call(
            "symbol_search",
            serde_json::json!({"root": wt_path, "query": "RpcWtOnly", "limit": 20}),
        )
        .unwrap();
    let names: Vec<&str> = wt_search["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"RpcWtOnly"), "wt symbol missing: {names:?}");

    for leaked in ["RpcMainDirty", "RpcDirtyNew"] {
        let res = client
            .call(
                "symbol_search",
                serde_json::json!({"root": wt_path, "query": leaked, "limit": 20}),
            )
            .unwrap();
        let n = res["items"].as_array().unwrap().len();
        assert_eq!(n, 0, "main dirty symbol {leaked} leaked into worktree");
    }

    let _ = client.call("shutdown", serde_json::json!({}));
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = Command::new("git")
        .args(["worktree", "remove", "--force", wt_path.to_str().unwrap()])
        .current_dir(main.path())
        .status();
    let _ = fs::remove_dir_all(&wt_parent);
}

// ── P4A: unified workspace change event stream ───────────────────────────────

#[test]
fn subscribe_changes_pushes_events_and_cleans_up() {
    use riffet_index::protocol::{self, Frame};

    let t = Tmp::new("p4a-events");
    t.file("a.ts", "export const p4a = 1;\n");
    let state = Tmp::new("p4a-events-state");
    let socket = TempSocket::new("p4a.sock");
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
        .unwrap();

    // Wait for READY, mirroring the other daemon RPC tests.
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
    assert!(ready.starts_with("READY"), "daemon not ready: {ready:?}");

    // Subscriber A and trigger B are separate connections.
    let mut sub = IndexClient::connect(socket.path()).unwrap();
    let mut trig = IndexClient::connect(socket.path()).unwrap();
    let root_str = t.path().to_str().unwrap();

    let subscribed = sub
        .call("subscribe_changes", serde_json::json!({"root": root_str}))
        .unwrap();
    assert_eq!(subscribed["ok"], true, "{subscribed}");
    assert_eq!(subscribed["subscribed"], true);
    assert_eq!(subscribed["root"].as_str(), Some(root_str));
    assert!(subscribed["watchDegraded"].is_boolean());

    // B modifies the file and explicitly notifies the daemon.
    t.file("a.ts", "export const p4a = 2;\n");
    let dirty = trig
        .call(
            "notify_dirty",
            serde_json::json!({"root": root_str, "paths": ["a.ts"]}),
        )
        .unwrap();
    assert_eq!(dirty["ok"], true, "{dirty}");

    // A's next frame is the pushed event (req_id 0, KIND_EVT_JSON).
    let event_frame = sub.read_frame().unwrap();
    assert_eq!(event_frame.kind, protocol::KIND_EVT_JSON);
    assert_eq!(event_frame.req_id, 0);
    let event: serde_json::Value = serde_json::from_slice(&event_frame.payload).unwrap();
    assert_eq!(event["event"], "workspace_changed");
    assert_eq!(event["kind"], "dirty");
    let paths = event["paths"].as_array().expect("paths array");
    assert!(
        paths.iter().any(|p| p.as_str() == Some("a.ts")),
        "event paths must contain a.ts: {event}"
    );

    // A unsubscribes. The call's frame loop consumes any duplicate event
    // frames (e.g. a concurrent watcher delivery) queued before its response.
    let unsubscribed = sub
        .call("unsubscribe_changes", serde_json::json!({"root": root_str}))
        .unwrap();
    assert_eq!(unsubscribed["ok"], true, "{unsubscribed}");
    assert_eq!(unsubscribed["unsubscribed"], true);

    // A second change must not be delivered to A.
    t.file("a.ts", "export const p4a = 3;\n");
    let dirty_again = trig
        .call(
            "notify_dirty",
            serde_json::json!({"root": root_str, "paths": ["a.ts"]}),
        )
        .unwrap();
    assert_eq!(dirty_again["ok"], true, "{dirty_again}");

    // The very next frame A receives after issuing `status` must be the
    // response — no leftover workspace_changed event.
    let status_req_id = sub.alloc_req_id();
    sub.send_frame(&Frame::req_json(
        status_req_id,
        &serde_json::json!({"op": "status", "root": root_str}),
    ))
    .unwrap();
    let next_frame = sub.read_frame().unwrap();
    assert_eq!(next_frame.kind, protocol::KIND_RES_JSON);
    assert_eq!(next_frame.req_id, status_req_id);
    let status: serde_json::Value = serde_json::from_slice(&next_frame.payload).unwrap();
    assert_eq!(status["ok"], true);

    // Cleanly shut the daemon down and reap it.
    let shutdown = trig.call("shutdown", serde_json::json!({})).unwrap();
    assert_eq!(shutdown["ok"], true);
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    let _ = child.wait();
}

// ── Review regressions: Android <item> resources & multi-lang grammar fixes ──

#[test]
fn android_xml_item_resources_extracted() {
    let t = Tmp::new("res-item");
    t.file(
        "app/src/main/res/values/ids.xml",
        r#"<?xml version="1.0" encoding="utf-8"?>
<resources>
    <item type="id" name="feed_item_id" />
    <item type="dimen" name="card_elevation">8dp</item>
    <style name="FeedCardStyle">
        <item name="android:textColor">#ffffff</item>
    </style>
</resources>
"#,
    );

    let state = Tmp::new("res-item-state");
    let table = scan_workspace_paths(t.path(), Some(state.path())).unwrap();
    let index = SymbolIndex::new(t.path(), state.path());
    index.ensure_built(&table).unwrap();

    let ids = index.resources("id", "feed_item_id", 10);
    assert_eq!(ids.len(), 1, "expected <item type=\"id\"> resource: {ids:?}");
    assert_eq!(ids[0].line, 3);

    let dimens = index.resources("dimen", "card_elevation", 10);
    assert_eq!(dimens.len(), 1, "expected <item type=\"dimen\"> resource: {dimens:?}");
    assert_eq!(dimens[0].line, 4);

    let styles = index.resources("style", "FeedCardStyle", 10);
    assert_eq!(styles.len(), 1);
    // Nested `<style><item ...>` must not leak as a top-level resource.
    assert!(index.resources("item", "android_textColor", 10).is_empty());
}

#[test]
fn grammar_fixes_rust_python_go_ts_and_unicode_word_boundaries() {
    let t = Tmp::new("grammars");
    t.file(
        "lib.rs",
        r#"pub trait Greeter {
    fn greet(&self);
    fn default_greet(&self) {}
}
pub struct Person;
impl Greeter for Person {
    fn greet(&self) {}
}
"#,
    );
    t.file(
        "models.py",
        r#"@dataclass
class DecoratedUser:
    @property
    def full_name(self):
        return ""

    @staticmethod
    def create():
        pass

@lru_cache
def cached_helper():
    pass
"#,
    );
    t.file(
        "server.go",
        r#"package srv

type UserID = int64
type Server struct{}

func (s *Server) Handle() {}

const AlphaConst, BetaConst = 1, 2
var FirstVar, SecondVar string
"#,
    );
    t.file(
        "api.ts",
        r#"export enum Color {
    Red,
    Green = 1,
    Blue,
}

export interface ApiClient {
    endpoint: string;
    fetchData(id: string): Promise<void>;
}
"#,
    );
    // U+012F ('į') has low byte 0x2F ('/'); must NOT trigger a fake separator word-start for `foo`.
    t.file("unicode.kt", "class įfoo {}\n");

    let state = Tmp::new("grammars-state");
    let table = scan_workspace_paths(t.path(), Some(state.path())).unwrap();
    let index = SymbolIndex::new(t.path(), state.path());
    index.ensure_built(&table).unwrap();

    // Rust: trait methods & `impl Trait for Person` container == `Person`.
    let rs_outline = outline_file(t.path(), "lib.rs");
    let greeter = rs_outline
        .items
        .iter()
        .find(|i| i.name == "Greeter")
        .expect("Greeter trait in outline");
    let greeter_children: Vec<&str> = greeter
        .children
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|c| c.name.as_str())
        .collect();
    assert!(greeter_children.contains(&"greet"), "{greeter_children:?}");
    assert!(greeter_children.contains(&"default_greet"), "{greeter_children:?}");

    let greet_decls = index.declarations("greet", 10);
    let containers: Vec<Option<&str>> = greet_decls
        .iter()
        .map(|d| d.container.as_deref())
        .collect();
    assert!(containers.contains(&Some("Greeter")), "{greet_decls:?}");
    assert!(
        containers.contains(&Some("Person")),
        "impl Greeter for Person must assign container Person: {greet_decls:?}"
    );

    // Python: decorated class & methods & top-level function.
    let py_class = index.declarations("DecoratedUser", 10);
    assert_eq!(py_class.len(), 1);
    assert_eq!(py_class[0].kind.as_str(), "class");
    let py_prop = index.declarations("full_name", 10);
    assert_eq!(py_prop.len(), 1);
    assert_eq!(py_prop[0].container.as_deref(), Some("DecoratedUser"));
    let py_static = index.declarations("create", 10);
    assert_eq!(py_static.len(), 1);
    assert_eq!(py_static[0].container.as_deref(), Some("DecoratedUser"));
    assert_eq!(index.declarations("cached_helper", 10).len(), 1);

    // Go: receiver method container, type_alias, multi-name const & var specs.
    let go_alias = index.declarations("UserID", 10);
    assert_eq!(go_alias.len(), 1);
    assert_eq!(go_alias[0].kind.as_str(), "typealias");
    let go_method = index.declarations("Handle", 10);
    assert_eq!(go_method.len(), 1);
    assert_eq!(
        go_method[0].container.as_deref(),
        Some("Server"),
        "Go receiver type must be extracted: {go_method:?}"
    );
    for name in ["AlphaConst", "BetaConst", "FirstVar", "SecondVar"] {
        assert_eq!(
            index.declarations(name, 10).len(),
            1,
            "missing Go multi-name spec {name}"
        );
    }

    // TypeScript: bare enum members & interface method_signature.
    for member in ["Red", "Green", "Blue"] {
        let decls = index.declarations(member, 10);
        assert_eq!(decls.len(), 1, "missing TS enum member {member}");
        assert_eq!(decls[0].container.as_deref(), Some("Color"));
    }
    let fetch = index.declarations("fetchData", 10);
    assert_eq!(fetch.len(), 1, "missing TS interface method_signature");
    assert_eq!(fetch[0].kind.as_str(), "function");
    assert_eq!(fetch[0].container.as_deref(), Some("ApiClient"));
    assert_eq!(index.declarations("endpoint", 10).len(), 1);

    // M-7: `'į'` (U+012F, low byte 0x2F = '/') must not create a fake word-start for `"foo"`.
    let bad_later = index.search("foo", false, 10);
    assert!(
        bad_later.iter().all(|s| s.name != "įfoo"),
        "non-ASCII char truncated to '/' falsely triggered later_words: {bad_later:?}"
    );
}

#[test]
fn primary_checkout_refresh_git_overlay_updates_incrementally_without_rebuild() {
    let repo = Tmp::new("primary-refresh");
    let state = Tmp::new("primary-refresh-state");
    git(repo.path(), &["init"]);
    git(repo.path(), &["config", "commit.gpgsign", "false"]);
    repo.file("src/A.kt", "package d\nfun oldFn() {}\n");
    repo.file("src/Removed.kt", "package d\nfun removedFn() {}\n");
    repo.file("src/Temp.kt", "package d\nfun ignoredLaterFn() {}\n");
    git(repo.path(), &["add", "src/A.kt", "src/Removed.kt"]);
    git(repo.path(), &["commit", "-m", "init"]);

    let table = scan_workspace_paths(repo.path(), Some(state.path())).unwrap();
    let trigram = TrigramIndex::new(repo.path(), state.path());
    let symbols = SymbolIndex::new(repo.path(), state.path());
    trigram.ensure_built(&table).unwrap();
    symbols.ensure_built(&table).unwrap();
    assert!(!trigram.is_shared_base());
    assert!(!symbols.is_shared_base());

    let tri_built_at = trigram.status().built_at_ms;
    let sym_built_at = symbols.status().built_at;

    // Fast-forward-like commit: modify A.kt, delete Removed.kt, add B.kt, ignore Temp.kt.
    repo.file("src/A.kt", "package d\nfun updatedFn() {}\n");
    fs::remove_file(repo.path().join("src/Removed.kt")).unwrap();
    repo.file(
        "src/B.kt",
        "package d\ninternal fun trackTransTapClick() {}\n",
    );
    repo.file(".gitignore", "src/Temp.kt\n");
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-m", "ff-update"]);

    let next_table = scan_workspace_paths(repo.path(), Some(state.path())).unwrap();
    assert!(
        trigram.refresh_git_overlay(&next_table),
        "primary checkout trigram must refresh incrementally without full rebuild"
    );
    assert!(
        symbols.refresh_git_overlay(&next_table),
        "primary checkout symbols must refresh incrementally without full rebuild"
    );

    // Underlying immutable bases must NOT have been rebuilt.
    assert_eq!(trigram.status().built_at_ms, tri_built_at);
    assert_eq!(symbols.status().built_at, sym_built_at);

    // New and updated symbols/trigrams are visible; deleted & newly ignored ones are gone.
    assert_eq!(symbols.declarations("trackTransTapClick", 10).len(), 1);
    assert_eq!(symbols.declarations("updatedFn", 10).len(), 1);
    assert!(symbols.declarations("oldFn", 10).is_empty());
    assert!(symbols.declarations("removedFn", 10).is_empty());
    assert!(
        symbols.declarations("ignoredLaterFn", 10).is_empty(),
        "newly gitignored file must be tombstoned in symbol overlay"
    );

    let tri_hits = trigram
        .candidate_paths("trackTransTapClick", false, false)
        .unwrap()
        .unwrap();
    assert!(tri_hits.iter().any(|p| p == "src/B.kt"), "{tri_hits:?}");
    let ignored_hits = trigram
        .candidate_paths("ignoredLaterFn", false, false)
        .unwrap()
        .unwrap();
    assert!(
        ignored_hits.is_empty(),
        "newly gitignored file must be tombstoned in trigram overlay: {ignored_hits:?}"
    );
}

#[test]
fn stale_wt_base_falls_through_to_fresh_shared_base_and_cleans_up() {
    let repo = Tmp::new("stale-wt-fallback");
    let state = Tmp::new("stale-wt-fallback-state");
    git(repo.path(), &["init"]);
    git(repo.path(), &["config", "commit.gpgsign", "false"]);
    repo.file("src/A.kt", "package d\nfun initialFn() {}\n");

    // 1. Unborn HEAD forces builds into the private `wt-*` fallback segment.
    let table0 = scan_workspace_paths(repo.path(), Some(state.path())).unwrap();
    let tri0 = TrigramIndex::new(repo.path(), state.path());
    let sym0 = SymbolIndex::new(repo.path(), state.path());
    tri0.ensure_built(&table0).unwrap();
    sym0.ensure_built(&table0).unwrap();
    let wt_tidx = tri0.wt_base_path().to_path_buf();
    let wt_sidx = sym0.active_path();
    assert!(wt_tidx.exists(), "expected unborn-HEAD fallback wt base.tidx");
    assert!(wt_sidx.exists(), "expected unborn-HEAD fallback wt symbols.sidx");

    // Save copies of the stale unborn-HEAD `wt-*` files to simulate pre-existing stale files.
    let backup = Tmp::new("stale-wt-backup");
    let saved_tidx = backup.path().join("base.tidx");
    let saved_sidx = backup.path().join("symbols.sidx");
    fs::copy(&wt_tidx, &saved_tidx).unwrap();
    fs::copy(&wt_sidx, &saved_sidx).unwrap();

    // 2. Commit and build into the shared `git-*` base; build() must clean stale `wt-*`.
    repo.file("src/B.kt", "package d\nfun trackTransTapClick() {}\n");
    git(repo.path(), &["add", "-A"]);
    git(repo.path(), &["commit", "-m", "first"]);
    let table1 = scan_workspace_paths(repo.path(), Some(state.path())).unwrap();
    let tri1 = TrigramIndex::new(repo.path(), state.path());
    let sym1 = SymbolIndex::new(repo.path(), state.path());
    tri1.rebuild(&table1).unwrap();
    sym1.rebuild(&table1).unwrap();
    assert!(
        !wt_tidx.exists(),
        "building shared base.tidx must remove stale wt base.tidx"
    );
    assert!(
        !wt_sidx.exists(),
        "building shared symbols.sidx must remove stale wt symbols.sidx"
    );

    // 3. Re-plant stale unborn-HEAD `wt-*` alongside the fresh `git-*` shared base:
    // `load_if_exists` must fall through to `git-*`, mount it, and delete stale `wt-*`.
    fs::copy(&saved_tidx, &wt_tidx).unwrap();
    fs::copy(&saved_sidx, &wt_sidx).unwrap();
    let tri2 = TrigramIndex::new(repo.path(), state.path());
    let sym2 = SymbolIndex::new(repo.path(), state.path());
    assert!(
        tri2.load_if_exists(),
        "trigram load_if_exists must fall through from stale wt-* to fresh git-*"
    );
    assert!(
        sym2.load_if_exists(),
        "symbols load_if_exists must fall through from stale wt-* to fresh git-*"
    );
    assert_eq!(sym2.declarations("trackTransTapClick", 10).len(), 1);
    assert!(!wt_tidx.exists(), "stale wt base.tidx must be removed after shared mount");
    assert!(!wt_sidx.exists(), "stale wt symbols.sidx must be removed after shared mount");
}
