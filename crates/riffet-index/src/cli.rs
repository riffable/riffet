//! Command-line interface: `version`, `serve`, `find`, `search`, `index-build`.

use crate::paths::scan_workspace_paths;
use crate::search::{self, CancelToken, SearchRequest};
use crate::server;
use crate::trigram::TrigramIndex;
use std::path::PathBuf;

pub fn run(args: Vec<String>) -> i32 {
    let command = args.get(1).map(String::as_str).unwrap_or("");
    let rest: Vec<String> = args.iter().skip(2).cloned().collect();
    match command {
        "version" => cmd_version(&rest),
        "serve" => cmd_serve(&rest),
        "find" => cmd_find(&rest),
        "search" => cmd_search(&rest),
        "outline" => cmd_outline(&rest),
        "index-build" => cmd_index_build(&rest),
        "" | "-h" | "--help" | "help" => {
            print_usage();
            0
        }
        other => {
            eprintln!("riffet-index: unknown command '{other}'");
            print_usage();
            2
        }
    }
}

fn print_usage() {
    eprintln!(
        "usage:\n  riffet-index version [--json]\n  riffet-index serve --socket <path> --state-dir <dir> [--idle-exit-ms <ms>] [--workspace-idle-ms <ms>] [--max-workspaces <n>] [--max-watches <n>] [--threads <n>]\n  riffet-index find --root <dir> --query <q> [--limit N] [--within dir] [--threads <n>]\n  riffet-index outline --root <dir> --path <rel>\n  riffet-index search --root <dir> --query <q> [--within dir] [--case] [--word] [--regex] [--include m] [--exclude m] [--limit N] [--offset N] [--index-dir dir] [--threads <n>]\n  riffet-index index-build --root <dir> --state-dir <dir> [--threads <n>]"
    );
}

// ── Tiny argument parser ─────────────────────────────────────────────────────

struct Args {
    values: std::collections::HashMap<String, String>,
    flags: std::collections::HashSet<String>,
    repeated: std::collections::HashMap<String, Vec<String>>,
}

fn parse_args(args: &[String]) -> Result<Args, i32> {
    let mut out = Args {
        values: Default::default(),
        flags: Default::default(),
        repeated: Default::default(),
    };
    let mut i = 0;
    while i < args.len() {
        let token = &args[i];
        if token == "-h" {
            out.flags.insert("help".to_string());
            i += 1;
            continue;
        }
        if let Some(key) = token.strip_prefix("--") {
            // Boolean flags.
            if matches!(key, "case" | "word" | "regex" | "json" | "help") {
                out.flags.insert(key.to_string());
                i += 1;
                continue;
            }
            // Repeatable value options.
            if matches!(key, "include" | "exclude") {
                if let Some(value) = args.get(i + 1) {
                    out.repeated
                        .entry(key.to_string())
                        .or_default()
                        .push(value.clone());
                    i += 2;
                    continue;
                }
                eprintln!("riffet-index: missing value for --{key}");
                return Err(2);
            }
            if let Some(value) = args.get(i + 1) {
                out.values.insert(key.to_string(), value.clone());
                i += 2;
                continue;
            }
            eprintln!("riffet-index: missing value for --{key}");
            return Err(2);
        }
        i += 1;
    }
    Ok(out)
}

impl Args {
    fn get(&self, key: &str) -> Option<&str> {
        self.values.get(key).map(String::as_str)
    }
    fn require(&self, key: &str) -> Result<&str, i32> {
        self.get(key).ok_or_else(|| {
            eprintln!("riffet-index: missing required --{key}");
            2
        })
    }
    fn flag(&self, key: &str) -> bool {
        self.flags.contains(key)
    }
    fn int(&self, key: &str, default: usize) -> Result<usize, i32> {
        match self.get(key) {
            None => Ok(default),
            Some(v) => v.parse().map_err(|_| {
                eprintln!("riffet-index: invalid integer for --{key}: {v}");
                2
            }),
        }
    }
    fn u64_opt(&self, key: &str, default: u64) -> Result<u64, i32> {
        match self.get(key) {
            None => Ok(default),
            Some(v) => v.parse().map_err(|_| {
                eprintln!("riffet-index: invalid integer for --{key}: {v}");
                2
            }),
        }
    }
}

fn cmd_version(args: &[String]) -> i32 {
    let parsed = match parse_args(args) {
        Ok(p) => p,
        Err(code) => return code,
    };
    if parsed.flag("help") {
        print_usage();
        return 0;
    }
    if parsed.flag("json") {
        println!(
            "{}",
            serde_json::json!({
                "name": "riffet-index",
                "version": crate::VERSION,
                "buildHash": crate::BUILD_HASH,
                "protocolVersion": crate::protocol::PROTOCOL_VERSION,
            })
        );
    } else {
        println!(
            "riffet-index {} build {}",
            crate::VERSION,
            crate::BUILD_HASH
        );
    }
    0
}

fn resolve_threads(parsed: &Args) -> Result<usize, i32> {
    let env_val = std::env::var("RIFFET_INDEX_THREADS").ok();
    resolve_threads_with_env(parsed, env_val.as_deref())
}

fn resolve_threads_with_env(parsed: &Args, env_val: Option<&str>) -> Result<usize, i32> {
    let cli_threads = parsed.int("threads", 0)?;
    if cli_threads > 0 {
        return Ok(cli_threads.clamp(1, 64));
    }
    let env_threads = env_val
        .and_then(|v| v.trim().parse::<usize>().ok())
        .unwrap_or(0);
    if env_threads > 0 {
        Ok(env_threads.clamp(1, 64))
    } else {
        Ok(0)
    }
}

fn cmd_serve(args: &[String]) -> i32 {
    let parsed = match parse_args(args) {
        Ok(p) => p,
        Err(code) => return code,
    };
    if parsed.flag("help") {
        print_usage();
        return 0;
    }
    let socket = match parsed.require("socket") {
        Ok(v) => PathBuf::from(v),
        Err(code) => return code,
    };
    let state_dir = match parsed.require("state-dir") {
        Ok(v) => PathBuf::from(v),
        Err(code) => return code,
    };
    let idle_exit_ms = match parsed.u64_opt("idle-exit-ms", 0) {
        Ok(v) => v,
        Err(code) => return code,
    };
    let workspace_idle_ms = match parsed.u64_opt("workspace-idle-ms", 0) {
        Ok(v) => v,
        Err(code) => return code,
    };
    let max_workspaces = match parsed.int("max-workspaces", 4) {
        Ok(v) => v,
        Err(code) => return code,
    };
    let max_watches = match parsed.int("max-watches", 65_536) {
        Ok(v) => v,
        Err(code) => return code,
    };
    let threads = match resolve_threads(&parsed) {
        Ok(v) => v,
        Err(code) => return code,
    };
    if threads > 0 {
        crate::configure_threads(threads);
    }

    if let Err(e) = server::serve(
        &socket,
        &state_dir,
        idle_exit_ms,
        workspace_idle_ms,
        max_workspaces,
        max_watches,
        threads,
    ) {
        eprintln!("riffet-index: serve failed: {e}");
        return 1;
    }
    0
}

fn cmd_find(args: &[String]) -> i32 {
    let parsed = match parse_args(args) {
        Ok(p) => p,
        Err(code) => return code,
    };
    if parsed.flag("help") {
        print_usage();
        return 0;
    }
    let root = match parsed.require("root") {
        Ok(v) => PathBuf::from(v),
        Err(code) => return code,
    };
    let query = match parsed.require("query") {
        Ok(v) => v.to_string(),
        Err(code) => return code,
    };
    let limit = match parsed.int("limit", 50) {
        Ok(v) => v,
        Err(code) => return code,
    };
    let threads = match resolve_threads(&parsed) {
        Ok(v) => v,
        Err(code) => return code,
    };
    if threads > 0 {
        crate::configure_threads(threads);
    }
    let within = parsed.get("within").unwrap_or("");

    let table = match scan_workspace_paths(&root, None) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("riffet-index: scan failed: {e}");
            return 1;
        }
    };
    let ranked = table.rank_paths(&query, limit, 0, within);
    let paths: Vec<serde_json::Value> = ranked
        .iter()
        .map(|r| serde_json::json!({ "path": r.path, "directory": r.directory }))
        .collect();
    println!("{}", serde_json::json!({ "ok": true, "paths": paths }));
    0
}

fn cmd_outline(args: &[String]) -> i32 {
    let parsed = match parse_args(args) {
        Ok(p) => p,
        Err(code) => return code,
    };
    if parsed.flag("help") {
        print_usage();
        return 0;
    }
    let root = match parsed.require("root") {
        Ok(v) => PathBuf::from(v),
        Err(code) => return code,
    };
    let path = match parsed.require("path") {
        Ok(v) => v.to_string(),
        Err(code) => return code,
    };
    let outline = crate::symbols::outline_file(&root, &path);
    let mut value = serde_json::to_value(&outline).unwrap_or_else(|_| serde_json::json!({}));
    if let Some(obj) = value.as_object_mut() {
        obj.insert("ok".to_string(), serde_json::json!(true));
    }
    println!("{value}");
    0
}

fn cmd_search(args: &[String]) -> i32 {
    let parsed = match parse_args(args) {
        Ok(p) => p,
        Err(code) => return code,
    };
    if parsed.flag("help") {
        print_usage();
        return 0;
    }
    let root = match parsed.require("root") {
        Ok(v) => PathBuf::from(v),
        Err(code) => return code,
    };
    let query = match parsed.require("query") {
        Ok(v) => v.to_string(),
        Err(code) => return code,
    };
    let limit = match parsed.int("limit", 50) {
        Ok(v) => v,
        Err(code) => return code,
    };
    let offset = match parsed.int("offset", 0) {
        Ok(v) => v,
        Err(code) => return code,
    };
    let threads = match resolve_threads(&parsed) {
        Ok(v) => v,
        Err(code) => return code,
    };
    if threads > 0 {
        crate::configure_threads(threads);
    }
    let req = SearchRequest {
        within: parsed.get("within").unwrap_or("").to_string(),
        query,
        limit,
        offset,
        case_sensitive: parsed.flag("case"),
        word: parsed.flag("word"),
        regex: parsed.flag("regex"),
        include: parsed.repeated.get("include").cloned().unwrap_or_default(),
        exclude: parsed.repeated.get("exclude").cloned().unwrap_or_default(),
        timeout_ms: 0,
    };
    let cancel = CancelToken::new();

    let outcome = if let Some(index_dir) = parsed.get("index-dir") {
        let state = PathBuf::from(index_dir);
        let table = match scan_workspace_paths(&root, Some(&state)) {
            Ok(t) => t,
            Err(e) => {
                eprintln!("riffet-index: scan failed: {e}");
                return 1;
            }
        };
        let index = TrigramIndex::new(&root, &state);
        if let Err(e) = index.ensure_built(&table) {
            eprintln!("riffet-index: index build failed: {e}");
            return 1;
        }
        match index.candidate_paths(&req.query, req.regex, req.case_sensitive) {
            Ok(cands) => search::search_with_candidates(&root, &table, cands, &req, &cancel),
            Err(e) => {
                println!(
                    "{}",
                    serde_json::json!({ "ok": false, "code": "INVALID_QUERY", "error": e.to_string() })
                );
                return 2;
            }
        }
    } else {
        search::search_root_scan(&root, &req, &cancel)
    };

    match outcome {
        Ok(o) => {
            let mut value = serde_json::to_value(&o).unwrap_or_else(|_| serde_json::json!({}));
            if let Some(obj) = value.as_object_mut() {
                obj.insert("ok".to_string(), serde_json::json!(true));
            }
            println!("{value}");
            0
        }
        Err(search::SearchError::InvalidQuery(m)) => {
            println!(
                "{}",
                serde_json::json!({ "ok": false, "code": "INVALID_QUERY", "error": m })
            );
            2
        }
        Err(e) => {
            eprintln!("riffet-index: search failed: {e}");
            1
        }
    }
}

fn cmd_index_build(args: &[String]) -> i32 {
    let parsed = match parse_args(args) {
        Ok(p) => p,
        Err(code) => return code,
    };
    if parsed.flag("help") {
        print_usage();
        return 0;
    }
    let root = match parsed.require("root") {
        Ok(v) => PathBuf::from(v),
        Err(code) => return code,
    };
    let state_dir = match parsed.require("state-dir") {
        Ok(v) => PathBuf::from(v),
        Err(code) => return code,
    };
    let threads = match resolve_threads(&parsed) {
        Ok(v) => v,
        Err(code) => return code,
    };
    if threads > 0 {
        crate::configure_threads(threads);
    }
    match server::build_index_for_cli(&root, &state_dir) {
        Ok(()) => {
            println!("{}", serde_json::json!({ "ok": true }));
            0
        }
        Err(e) => {
            eprintln!("riffet-index: index-build failed: {e}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn to_args(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn resolves_threads_from_cli_or_env_with_clamping() {
        let none = parse_args(&to_args(&[])).unwrap();
        assert_eq!(resolve_threads_with_env(&none, None).unwrap(), 0);
        assert_eq!(resolve_threads_with_env(&none, Some("0")).unwrap(), 0);
        assert_eq!(resolve_threads_with_env(&none, Some("bad")).unwrap(), 0);
        assert_eq!(resolve_threads_with_env(&none, Some("3")).unwrap(), 3);
        assert_eq!(resolve_threads_with_env(&none, Some("128")).unwrap(), 64);

        // Explicit --threads overrides RIFFET_INDEX_THREADS.
        let cli = parse_args(&to_args(&["--threads", "2"])).unwrap();
        assert_eq!(resolve_threads_with_env(&cli, Some("8")).unwrap(), 2);

        // Explicit --threads 0 falls back to RIFFET_INDEX_THREADS.
        let cli_zero = parse_args(&to_args(&["--threads", "0"])).unwrap();
        assert_eq!(resolve_threads_with_env(&cli_zero, Some("4")).unwrap(), 4);

        // Invalid --threads returns exit code 2.
        let cli_bad = parse_args(&to_args(&["--threads", "abc"])).unwrap();
        assert_eq!(resolve_threads_with_env(&cli_bad, Some("4")), Err(2));

        // --workspace-idle-ms parses u64 with 0 default.
        let ws_idle = parse_args(&to_args(&["--workspace-idle-ms", "45000"])).unwrap();
        assert_eq!(ws_idle.u64_opt("workspace-idle-ms", 0).unwrap(), 45_000);
        assert_eq!(none.u64_opt("workspace-idle-ms", 0).unwrap(), 0);
    }
}
