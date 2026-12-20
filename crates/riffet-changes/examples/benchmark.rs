//! Run with `cargo run --release --example benchmark -- [files] [rounds] [changed] [body_bytes] [files_per_directory]`.

use riffet_changes::Engine;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use uuid::Uuid;

struct Fixture(PathBuf);

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn invoke(engine: &mut Engine, request: Value) -> Result<(Value, Duration), Box<dyn Error>> {
    let begin = Instant::now();
    let response = engine.handle(request);
    let elapsed = begin.elapsed();
    if response["ok"] != true {
        return Err(response.to_string().into());
    }
    Ok((response, elapsed))
}

fn percentile(values: &mut [Duration], percentile: f64) -> f64 {
    values.sort_unstable();
    let rank = (percentile * values.len() as f64).ceil() as usize;
    values[rank.saturating_sub(1)].as_secs_f64() * 1000.0
}

fn disk(path: &Path) -> std::io::Result<(usize, u64)> {
    let mut files = 0;
    let mut bytes = 0;
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            let (child_files, child_bytes) = disk(&entry.path())?;
            files += child_files;
            bytes += child_bytes;
        } else {
            files += 1;
            bytes += entry.metadata()?.len();
        }
    }
    Ok((files, bytes))
}

fn main() -> Result<(), Box<dyn Error>> {
    let args = std::env::args()
        .skip(1)
        .map(|arg| arg.parse::<usize>())
        .collect::<Result<Vec<_>, _>>()?;
    let files = args.first().copied().unwrap_or(2000);
    let rounds = args.get(1).copied().unwrap_or(20);
    let changed = args.get(2).copied().unwrap_or(10);
    let body_bytes = args.get(3).copied().unwrap_or(512);
    let files_per_directory = args.get(4).copied().unwrap_or(100);
    if files == 0 || rounds == 0 || changed == 0 || changed > files || files_per_directory == 0 {
        return Err(
            "Use positive file, round, change and group counts, with changed at most files".into(),
        );
    }
    let fixture =
        Fixture(std::env::temp_dir().join(format!("riffet-changes-bench-{}", Uuid::new_v4())));
    let root = fixture.0.join("source");
    let state = fixture.0.join("state");
    fs::create_dir_all(&root)?;
    let body = "static example line\n".repeat(body_bytes.div_ceil("static example line\n".len()));
    let paths = (0..files)
        .map(|index| format!("group-{}/file-{index}.txt", index / files_per_directory))
        .collect::<Vec<_>>();
    for (index, path) in paths.iter().enumerate() {
        let output = root.join(path);
        if index % files_per_directory == 0 {
            fs::create_dir(output.parent().expect("sample directory"))?;
        }
        fs::write(output, format!("file {index}\n{body}"))?;
    }
    let mut engine = Engine::open(&state)?;
    let (start, baseline) = invoke(
        &mut engine,
        json!({"op":"capture","workspaceId":"sample","root":root,"requestId":"initial"}),
    )?;
    if start["revision"]["complete"] != true {
        return Err(start.to_string().into());
    }
    let base_id = &start["revision"]["id"];
    let (initial_page, initial_first) = invoke(
        &mut engine,
        json!({"op":"diff","workspaceId":"sample","revisionId":base_id}),
    )?;
    if initial_page["total"] != files {
        return Err("Initial difference missed file paths".into());
    }
    let initial_next = if initial_page["nextCursor"].is_string() {
        Some(invoke(
            &mut engine,
            json!({"op":"diff","workspaceId":"sample","revisionId":base_id,"cursor":initial_page["nextCursor"]}),
        )?.1.as_secs_f64() * 1000.0)
    } else {
        None
    };
    let mut samples = BTreeMap::<&str, Vec<Duration>>::new();
    for round in 0..rounds {
        let updated: Vec<_> = (0..changed).map(|index| index * files / changed).collect();
        let updated_paths = updated
            .iter()
            .map(|index| &paths[*index])
            .collect::<Vec<_>>();
        for (index, path) in updated.iter().zip(&updated_paths) {
            fs::write(
                root.join(path),
                format!("file {index}\n{body}round {round}\n"),
            )?;
        }
        let (revision, incremental) = invoke(
            &mut engine,
            json!({"op":"capture","workspaceId":"sample","root":root,"requestId":format!("capture-{round}"),"paths":updated_paths}),
        )?;
        let current_id = &revision["revision"]["id"];
        samples
            .entry("capture_incremental")
            .or_default()
            .push(incremental);
        let (verified, full) = invoke(
            &mut engine,
            json!({"op":"validate","workspaceId":"sample","root":root,"revisionId":current_id}),
        )?;
        if verified["valid"] != true {
            return Err(format!("Full and incremental tree hashes differ: {verified}").into());
        }
        samples.entry("compare_full_scan").or_default().push(full);
        let (delta, diff) = invoke(
            &mut engine,
            json!({"op":"diff","workspaceId":"sample","baseId":base_id,"revisionId":current_id}),
        )?;
        if delta["total"] != changed {
            return Err(format!("Expected {changed} changed paths: {delta}").into());
        }
        samples.entry("diff_summary").or_default().push(diff);
        let (_, history) = invoke(
            &mut engine,
            json!({"op":"history","workspaceId":"sample","path":paths[0],"limit":25}),
        )?;
        samples.entry("history_by_path").or_default().push(history);
        let (_, fork) = invoke(
            &mut engine,
            json!({"op":"fork","workspaceId":"sample","revisionId":current_id,"requestId":format!("fork-{round}")}),
        )?;
        samples.entry("fork_logical").or_default().push(fork);
    }
    let (object_count, object_bytes) = disk(&state.join("changes/objects"))?;
    let (_, store_bytes) = disk(&state.join("changes"))?;
    drop(engine);
    let reopen = Instant::now();
    let engine = Engine::open(&state)?;
    let reopen_ms = reopen.elapsed().as_secs_f64() * 1000.0;
    drop(engine);
    let mut results = BTreeMap::new();
    for (label, mut samples) in samples {
        results.insert(label, json!({"p50":percentile(&mut samples, 0.5),"p95":percentile(&mut samples, 0.95),"p99":percentile(&mut samples,0.99)}));
    }
    println!(
        "{}",
        serde_json::to_string_pretty(&json!({
            "files":files,"rounds":rounds,"filesPerRound":changed,"filesPerDirectory":files_per_directory,"bodyBytes":body.len(),
            "baselineMs":baseline.as_secs_f64()*1000.0,"reopenMs":reopen_ms,
            "initialDiffFirstPageMs":initial_first.as_secs_f64()*1000.0,"initialDiffNextPageMs":initial_next,"latencyMs":results,
            "objectCount":object_count,"objectBytes":object_bytes,"storeBytes":store_bytes,
        }))?
    );
    Ok(())
}
