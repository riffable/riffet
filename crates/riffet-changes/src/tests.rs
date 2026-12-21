use super::*;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::PathBuf;

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("riffet-changes-test-{}", id()));
        fs::create_dir(&root).unwrap();
        let root = fs::canonicalize(&root).unwrap();
        fs::create_dir(root.join("source")).unwrap();
        Self(root)
    }

    fn open(&self) -> Engine {
        Engine::open(&self.0.join("state")).unwrap()
    }

    fn source(&self) -> PathBuf {
        self.0.join("source")
    }

    fn write(&self, path: &str, value: &str) {
        let target = self.source().join(path);
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(target, value).unwrap();
    }

    fn capture(&self, engine: &mut Engine, key: &str, paths: Option<&[&str]>) -> Value {
        let mut request =
            json!({"op":"capture", "workspaceId":"work", "root":self.source(), "requestId":key});
        if let Some(paths) = paths {
            request["paths"] = json!(paths);
        }
        send(engine, request)["revision"].clone()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn send(engine: &mut Engine, request: Value) -> Value {
    let response = engine.handle(request);
    assert_eq!(response["ok"], true, "{response}");
    response
}

#[test]
fn observation_scope_changes_rebuild_the_baseline_without_indexing_excluded_edits() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    let workspace = "history:parent";
    let root = fixture.source();
    let observe = |seq, paths: Value, exclude_paths: Value| {
        let mut request = json!({"op":"observe_index","workspaceId":workspace,"root":root,
            "excludePaths":exclude_paths,"indexCursor":{"generation":"index","seq":seq}});
        if !paths.is_null() {
            request["paths"] = paths;
        }
        request
    };
    let open = |exclude_paths: Value| json!({"op":"open_workspace","workspaceId":workspace,"root":root,"excludePaths":exclude_paths});
    let diff = |rev: &Value| json!({"op":"diff","workspaceId":workspace,"revisionId":rev["id"]});
    fixture.write("visible.txt", "old parent file");
    fixture.write("child/file.txt", "old child file");
    send(&mut engine, observe(1, Value::Null, json!([])));
    let excludes = json!(["child"]);
    assert_eq!(
        send(&mut engine, open(excludes.clone()))["cursor"],
        Value::Null
    );
    fixture.write("visible.txt", "new parent file");
    fixture.write("child/file.txt", "excluded child file");
    let narrowed = send(
        &mut engine,
        observe(2, json!(["child/file.txt"]), excludes.clone()),
    );
    assert_eq!(
        send(&mut engine, diff(&narrowed["revision"]))["files"][0]["path"],
        "visible.txt"
    );
    assert_eq!(send(&mut engine, diff(&narrowed["revision"]))["total"], 1);
    assert!(engine
        .store
        .objects
        .read(&hash(b"excluded child file"))
        .is_err());
    let skipped = send(&mut engine, observe(3, json!(["child"]), excludes.clone()));
    assert_eq!(skipped["reused"], true);
    drop(engine);

    let mut engine = fixture.open();
    assert_eq!(send(&mut engine, open(excludes))["cursor"]["seq"], 3);
    assert_eq!(send(&mut engine, open(json!([])))["cursor"], Value::Null);
    let widened = send(&mut engine, observe(4, json!([]), json!([])));
    assert_eq!(send(&mut engine, diff(&widened["revision"]))["total"], 0);
    let mut child_diff = diff(&widened["revision"]);
    child_diff["path"] = json!("child/file.txt");
    assert_eq!(engine.handle(child_diff)["code"], "CONTENT_UNAVAILABLE");

    fixture.write("child/file.txt", "covered child edit");
    let edit = send(
        &mut engine,
        observe(5, json!(["child/file.txt"]), json!([])),
    );
    let mut child_diff = diff(&edit["revision"]);
    child_diff["path"] = json!("child/file.txt");
    let answer = send(&mut engine, child_diff);
    assert_eq!(answer["complete"], true);
    assert_eq!(answer["before"], "excluded child file");
    assert_eq!(answer["after"], "covered child edit");
}

#[test]
fn history_limits_survive_reopen_and_backup() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    fixture.write("file.txt", "old");
    let old = fixture.capture(&mut engine, "old", None);
    fixture.write("file.txt", "current");
    fixture.capture(&mut engine, "current", None);
    engine
        .store
        .conn
        .execute(
            "UPDATE revisions SET created = ? WHERE id = ?",
            params![
                store::now() - 45 * 24 * 60 * 60 * 1000,
                old["id"].as_str().unwrap()
            ],
        )
        .unwrap();

    let configure = json!({"op":"configure_history","workspaceId":"settings","retentionDays":90,"storageBytes":512 << 20});
    let answer = send(&mut engine, configure.clone());
    assert_eq!(
        answer,
        json!({"ok":true,"retentionDays":90,"storageBytes":512 << 20})
    );
    let mut invalid = configure;
    invalid["retentionDays"] = json!(0);
    assert_eq!(engine.handle(invalid)["code"], "INVALID_REQUEST");
    drop(engine);

    let mut engine = fixture.open();
    let sweep = json!({"op":"gc","workspaceId":"maintenance"});
    assert_eq!(send(&mut engine, sweep.clone())["revisions"], 0);
    let hold = send(&mut engine, json!({"op":"hold_gc","workspaceId":"system"}));
    let destination = fixture.0.join("backup");
    send(
        &mut engine,
        json!({"op":"backup","workspaceId":"system","destination":destination,"holdToken":hold["token"]}),
    );
    let mut restored = Engine::open(&destination).unwrap();
    assert_eq!(restored.budget.storage_bytes, 512 << 20);
    assert_eq!(send(&mut restored, sweep.clone())["revisions"], 0);
    send(
        &mut restored,
        json!({"op":"configure_history","workspaceId":"settings","retentionDays":30,"storageBytes":1 << 30}),
    );
    assert_eq!(send(&mut restored, sweep)["revisions"], 1);
}

#[test]
fn storage_pressure_only_expires_revisions_that_free_needed_objects() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    let mut revisions = Vec::new();
    for key in ["pinned", "second", "third", "fourth", "latest"] {
        fixture.write("file.txt", key);
        revisions.push(fixture.capture(&mut engine, key, None));
    }
    send(
        &mut engine,
        json!({"op":"retain","workspaceId":"work","revisionId":revisions[0]["id"],"refId":"report"}),
    );
    let bytes = engine
        .store
        .objects
        .all()
        .unwrap()
        .iter()
        .map(|(_, _, bytes)| bytes)
        .sum::<u64>();
    let limits = |storage_bytes: u64| json!({"op":"configure_history","workspaceId":"settings","retentionDays":90,"storageBytes":storage_bytes});
    let sweep = json!({"op":"gc","workspaceId":"maintenance"});
    engine.store.objects.put(b"orphaned file").unwrap();
    send(&mut engine, limits(bytes));
    let collected = send(&mut engine, sweep.clone());
    assert_eq!(collected["objects"], 1);
    assert_eq!(collected["revisions"], 0);

    // The first candidate is still the next candidate's baseline. Collection
    // must make progress across a page boundary without dropping live bytes.
    send(&mut engine, limits(bytes - 1));
    engine.budget.max_page_size = 1;
    let first = send(&mut engine, sweep.clone());
    assert_eq!(first["revisions"], 1);
    assert_eq!(first["objects"], 0);
    let verified = send(&mut engine, json!({"op":"verify","workspaceId":"work"}));
    assert_eq!(verified["unavailable"], json!([]));
    let collected = send(&mut engine, sweep.clone());
    assert_eq!(collected["revisions"], 1);
    assert!(collected["bytesReleased"].as_u64().unwrap() > 0);
    engine.budget.max_page_size = Budget::default().max_page_size;
    assert_eq!(send(&mut engine, sweep)["revisions"], 0);
    let visible = send(&mut engine, json!({"op":"history","workspaceId":"work"}));
    assert_eq!(
        visible["revisions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|revision| &revision["id"])
            .collect::<Vec<_>>(),
        vec![
            &revisions[4]["id"],
            &revisions[3]["id"],
            &revisions[0]["id"]
        ]
    );
    let verified = send(&mut engine, json!({"op":"verify","workspaceId":"work"}));
    assert_eq!(verified["unavailable"], json!([]));
}

#[test]
fn fixed_deliveries_replay_and_compare_to_their_shared_git_base() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    assert_eq!(
        Engine::open(&fixture.0.join("state")).err().unwrap().code,
        "STORE_LOCKED"
    );
    let a = json!({
        "op":"freeze","workspaceId":"A","requestId":"same-key","meta":{"base":"abc"},
        "files":[
            {"path":"restored.txt","before":"base\r\n","after":"edited\r\n","mode":"100644:100755"},
            {"path":"added.txt","before":null,"after":"only in A","mode":"000000:100644"},
        ],
    });
    let first = send(&mut engine, a.clone());
    assert_eq!(first, send(&mut engine, a.clone()));
    let mut changed_request = a;
    changed_request["meta"]["base"] = json!("different");
    assert_eq!(engine.handle(changed_request)["code"], "REQUEST_CONFLICT");
    let b = send(
        &mut engine,
        json!({
            "op":"freeze","workspaceId":"B","requestId":"same-key","meta":{"base":"abc"},
            "files":[{"path":"other.txt","before":"earlier","after":null,"mode":"100644:000000"}],
        }),
    );
    drop(engine);
    let mut engine = fixture.open();
    let mut request = json!({"op":"diff","workspaceId":"B","revisionId":b["revision"]["id"],"baseWorkspaceId":"A","baseId":first["revision"]["id"]});
    let files = send(&mut engine, request.clone());
    assert_eq!(files["complete"], true);
    assert_eq!(files["files"].as_array().unwrap().len(), 3);
    assert_eq!(files["files"][0]["status"], "deleted");
    assert_eq!(files["files"][1]["status"], "deleted");
    assert_eq!(files["files"][2]["status"], "modified");
    request["path"] = json!("restored.txt");
    let file = send(&mut engine, request);
    assert_eq!(file["before"], "edited\r\n");
    assert_eq!(file["after"], "base\r\n");
    assert_eq!(file["beforeRef"]["mode"], "100755");
    assert_eq!(file["afterRef"]["mode"], "100644");
}

#[test]
fn incremental_capture_and_undo_keep_unrelated_edits() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    fixture.write("nested/file.txt", "first\nsecond\nthird\n");
    fixture.write("other.txt", "leave\n");
    fixture.write(".env", "private");
    fixture.write(".gitignore", "ignored\n");
    fixture.write("ignored", "generated");
    let a = fixture.capture(&mut engine, "a", None);
    fixture.write("nested/file.txt", "FIRST\nsecond\nthird\n");
    let b = fixture.capture(&mut engine, "b", Some(&["nested/file.txt"]));
    send(
        &mut engine,
        json!({"op":"freeze","workspaceId":"work","requestId":"freeze","files":[{"path":"elsewhere","before":null,"after":"contents"}]}),
    );
    fixture.write("nested/file.txt", "FIRST\nsecond\nTHIRD\n");
    let c = fixture.capture(&mut engine, "c", Some(&["nested/file.txt"]));
    assert_eq!(c["parentId"], b["id"]);
    let diff = send(
        &mut engine,
        json!({"op":"diff","workspaceId":"work","revisionId":c["id"],"baseId":a["id"]}),
    );
    assert_eq!(diff["files"].as_array().unwrap().len(), 1);
    assert_eq!(diff["files"][0]["added"], 2);
    assert_eq!(diff["files"][0]["removed"], 2);
    assert_eq!(
        engine.handle(json!({"op":"diff","workspaceId":"work","revisionId":a["id"],"path":".env"}))
            ["code"],
        "PATH_DENIED"
    );
    let baseline = send(
        &mut engine,
        json!({"op":"diff","workspaceId":"work","revisionId":a["id"]}),
    );
    assert!(!baseline["files"]
        .as_array()
        .unwrap()
        .iter()
        .any(|file| file["path"] == "ignored"));
    let preview = send(
        &mut engine,
        json!({"op":"preview","strategy":"undo","workspaceId":"work","baseId":b["id"],"leftId":a["id"],"rightId":c["id"],"path":"nested/file.txt"}),
    );
    assert_eq!(preview["changes"][0]["after"], "first\nsecond\nTHIRD\n");
    assert_eq!(preview["conflicts"], json!([]));
    let first = send(
        &mut engine,
        json!({"op":"history","workspaceId":"work","path":"nested/file.txt","limit":1}),
    );
    fixture.write("nested/file.txt", "separate revision\n");
    let _ = fixture.capture(&mut engine, "d", Some(&["nested/file.txt"]));
    let page = send(
        &mut engine,
        json!({"op":"history","workspaceId":"work","path":"nested/file.txt","limit":1,"cursor":first["nextCursor"]}),
    );
    assert_eq!(page["revisions"][0]["id"], b["id"]);
    let other = send(
        &mut engine,
        json!({"op":"open_workspace","workspaceId":"work","root":fixture.source()}),
    );
    assert_ne!(other["revisionId"], a["id"]);
    fs::rename(fixture.source(), fixture.0.join("old")).unwrap();
    fs::create_dir(fixture.source()).unwrap();
    assert_eq!(
        engine.handle(
            json!({"op":"capture","workspaceId":"work","requestId":"e","root":fixture.source()})
        )["code"],
        "WORKSPACE_CHANGED"
    );
}

#[test]
fn retained_objects_survive_gc_backup_and_materialization() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    fixture.write("nested/file.txt", "old\n");
    symlink("nested/file.txt", fixture.source().join("link")).unwrap();
    let first = fixture.capture(&mut engine, "first", None);
    let branch = send(
        &mut engine,
        json!({"op":"fork","workspaceId":"work","requestId":"fork","revisionId":first["id"]}),
    );
    let branch_id = &branch["branch"]["id"];
    let copy = send(
        &mut engine,
        json!({"op":"materialize","workspaceId":"work","requestId":"copy","branchId":branch_id}),
    );
    let copy = Path::new(copy["root"].as_str().unwrap());
    fs::write(copy.join("nested/file.txt"), "changed only here").unwrap();
    assert_eq!(
        fs::read_to_string(fixture.source().join("nested/file.txt")).unwrap(),
        "old\n"
    );
    fixture.write("nested/file.txt", "discarded\n");
    let discarded = fixture.capture(&mut engine, "discarded", None);
    fixture.write("nested/file.txt", "latest\n");
    let _ = fixture.capture(&mut engine, "latest", None);
    engine
        .store
        .conn
        .execute("UPDATE revisions SET created = 0", [])
        .unwrap();
    let hold = send(&mut engine, json!({"op":"hold_gc","workspaceId":"system"}));
    let token = &hold["token"];
    assert_eq!(
        engine.handle(json!({"op":"gc","workspaceId":"work"}))["code"],
        "GC_HELD"
    );
    let destination = fixture.0.join("backup");
    send(
        &mut engine,
        json!({"op":"backup","workspaceId":"system","destination":destination,"holdToken":token}),
    );
    let mut copy = Engine::open(&destination).unwrap();
    let verified = send(&mut copy, json!({"op":"verify","workspaceId":"work"}));
    assert_eq!(verified["unavailable"], json!([]));
    assert_eq!(verified["checked"], 3);
    let restored = send(
        &mut copy,
        json!({"op":"materialize","workspaceId":"work","requestId":"restored","branchId":branch_id}),
    );
    let restored = Path::new(restored["root"].as_str().unwrap());
    assert!(restored.starts_with(&destination));
    assert_eq!(
        fs::read_to_string(restored.join("nested/file.txt")).unwrap(),
        "old\n"
    );
    send(
        &mut engine,
        json!({"op":"release_gc","workspaceId":"system","token":token}),
    );
    assert_eq!(engine.handle(json!({"op":"backup","workspaceId":"system","destination":destination,"holdToken":token}))["code"],"GC_HOLD_EXPIRED");
    let collected = send(&mut engine, json!({"op":"gc","workspaceId":"work"}));
    assert_eq!(collected["revisions"], 1);
    assert_eq!(
        engine.handle(json!({"op":"diff","workspaceId":"work","revisionId":discarded["id"]}))
            ["code"],
        "REVISION_NOT_FOUND"
    );
    let diff = send(
        &mut engine,
        json!({"op":"diff","workspaceId":"work","revisionId":first["id"],"path":"nested/file.txt"}),
    );
    assert_eq!(diff["after"], "old\n");
    assert_eq!(
        engine.handle(json!({"op":"drop_fork","workspaceId":"work","branchId":branch_id}))["code"],
        "DISCARD_REQUIRED"
    );
}

#[test]
fn surviving_revisions_keep_only_their_direct_diff_baseline() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    fixture.write("file.txt", "old\n");
    let old = fixture.capture(&mut engine, "old", None);
    fixture.write("file.txt", "kept\n");
    let kept = fixture.capture(&mut engine, "kept", None);
    // Simulate the pre-upgrade schema contents for a child that has not been swept yet.
    engine.store.conn.execute(
        "UPDATE revisions SET base_root = NULL, record = json_remove(record, '$.parentBaseline') WHERE id = ?",
        [kept["id"].as_str().unwrap()],
    ).unwrap();
    drop(engine);

    let mut engine = fixture.open();
    engine
        .store
        .conn
        .execute(
            "UPDATE revisions SET created = 0 WHERE id = ?",
            [old["id"].as_str().unwrap()],
        )
        .unwrap();
    let collection = send(&mut engine, json!({"op":"gc","workspaceId":"work"}));
    assert_eq!(collection["revisions"], 1);
    assert_eq!(collection["objects"], 0);
    assert_eq!(
        engine.handle(json!({"op":"diff","workspaceId":"work","revisionId":old["id"]}))["code"],
        "REVISION_NOT_FOUND"
    );
    let visible = send(
        &mut engine,
        json!({"op":"history","workspaceId":"work","path":"file.txt"}),
    );
    assert_eq!(visible["revisions"].as_array().unwrap().len(), 1);
    assert_eq!(visible["retentionBoundary"], old["sequence"]);
    let diff = json!({"op":"diff","workspaceId":"work","revisionId":kept["id"],"path":"file.txt"});
    assert_eq!(send(&mut engine, diff.clone())["before"], "old\n");
    let explicit = send(
        &mut engine,
        json!({"op":"diff","workspaceId":"work","baseId":old["id"],"revisionId":kept["id"],"path":"file.txt"}),
    );
    assert_eq!(explicit["after"], "kept\n");

    let hold = send(&mut engine, json!({"op":"hold_gc","workspaceId":"work"}));
    let destination = fixture.0.join("backup");
    send(
        &mut engine,
        json!({"op":"backup","workspaceId":"work","holdToken":hold["token"],"destination":destination}),
    );
    let mut backup = Engine::open(&destination).unwrap();
    assert_eq!(send(&mut backup, diff)["before"], "old\n");
    send(
        &mut engine,
        json!({"op":"release_gc","workspaceId":"work","token":hold["token"]}),
    );
    fixture.write("file.txt", "new\n");
    fixture.capture(&mut engine, "new", None);
    engine
        .store
        .conn
        .execute(
            "UPDATE revisions SET created = 0 WHERE id = ?",
            [kept["id"].as_str().unwrap()],
        )
        .unwrap();
    let collection = send(&mut engine, json!({"op":"gc","workspaceId":"work"}));
    assert_eq!(collection["revisions"], 1);
    assert!(collection["objects"].as_u64().unwrap() > 0);

    fixture.write("file.txt", "unverified\n");
    let incomplete = send(
        &mut engine,
        json!({"op":"capture","workspaceId":"work","root":fixture.source(),"requestId":"unverified",
            "gaps":[{"path":"file.txt","reason":"workspace_unreadable"}]
        }),
    );
    fixture.write("file.txt", "known\n");
    let current = fixture.capture(&mut engine, "known", None);
    engine
        .store
        .conn
        .execute(
            "UPDATE revisions SET created = 0 WHERE id = ?",
            [incomplete["revision"]["id"].as_str().unwrap()],
        )
        .unwrap();
    send(&mut engine, json!({"op":"gc","workspaceId":"work"}));
    assert_eq!(
        engine.handle(
            json!({"op":"diff","workspaceId":"work","revisionId":current["id"],"path":"file.txt"})
        )["code"],
        "CONTENT_UNAVAILABLE"
    );
}

#[test]
fn interrupted_object_and_metadata_publication_can_be_replayed() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    fixture.write("file.txt", "published\n");
    let start = fixture.capture(&mut engine, "start", None);
    fixture.write("file.txt", "pending\n");
    fixture.write("another.txt", "pending\n");
    let entry = engine
        .store
        .objects
        .file(b"pending\n", "100644", true)
        .unwrap();
    let orphan = engine
        .store
        .objects
        .file(b"orphan\n", "100644", true)
        .unwrap();
    let temporary = fixture
        .0
        .join("state/changes/objects/.tmp-interrupted-write");
    fs::write(&temporary, "interrupted").unwrap();
    drop(engine);

    let mut engine = fixture.open();
    assert!(!temporary.exists());
    assert_eq!(
        engine.store.objects.read(&entry.hash).unwrap(),
        b"pending\n"
    );
    engine
        .store
        .conn
        .execute_batch(
            "CREATE TRIGGER interrupt_revision BEFORE INSERT ON revisions
         BEGIN SELECT RAISE(ABORT, 'interrupt publication'); END;",
        )
        .unwrap();
    let attempt = json!({"op":"capture","workspaceId":"work","root":fixture.source(),"requestId":"retry","paths":["file.txt","another.txt"]});
    assert_eq!(engine.handle(attempt.clone())["code"], "STORE_ERROR");
    let absent = send(
        &mut engine,
        json!({"op":"lookup_request","workspaceId":"work","requestId":"retry"}),
    );
    assert_eq!(absent["found"], false);
    let main = send(
        &mut engine,
        json!({"op":"open_workspace","workspaceId":"work","root":fixture.source()}),
    );
    assert_eq!(main["revisionId"], start["id"]);
    engine
        .store
        .conn
        .execute_batch("DROP TRIGGER interrupt_revision")
        .unwrap();
    drop(engine);

    let mut engine = fixture.open();
    let finished = send(&mut engine, attempt.clone());
    assert_eq!(send(&mut engine, attempt), finished);
    let compared = send(
        &mut engine,
        json!({"op":"diff","workspaceId":"work","revisionId":finished["revision"]["id"],"path":"file.txt"}),
    );
    assert_eq!(compared["before"], "published\n");
    assert_eq!(compared["after"], "pending\n");
    send(&mut engine, json!({"op":"gc","workspaceId":"work"}));
    assert_eq!(
        engine.store.objects.read(&orphan.hash).unwrap_err().code,
        "OBJECT_UNAVAILABLE"
    );
    let verified = send(&mut engine, json!({"op":"verify","workspaceId":"work"}));
    assert_eq!(verified["unavailable"], json!([]));
}

#[test]
fn a_changed_descendant_rechecks_its_replaced_parent() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    fixture.write("folder/a", "old a\n");
    fixture.write("folder/b", "old b\n");
    fixture.capture(&mut engine, "before", None);
    fs::remove_dir_all(fixture.source().join("folder")).unwrap();
    fixture.write("folder", "now a file\n");
    let current = fixture.capture(&mut engine, "replace", Some(&["folder/a"]));
    let verified = send(
        &mut engine,
        json!({"op":"validate","workspaceId":"work","root":fixture.source(),"revisionId":current["id"]}),
    );
    assert_eq!(verified["valid"], true);
    let folder = send(
        &mut engine,
        json!({"op":"diff","workspaceId":"work","revisionId":current["id"],"path":"folder"}),
    );
    assert_eq!(folder["after"], "now a file\n");
}

#[test]
fn wide_directories_upgrade_only_when_the_new_version_commits_and_restore_both_formats() {
    use crate::capture::Root;
    use crate::store::{CaptureHead, Publication, Tree};

    let fixture = Fixture::new();
    let mut engine = fixture.open();
    for index in 0..520 {
        fixture.write(&format!("file-{index:04}.txt"), "old\n");
    }
    symlink("file-0000.txt", fixture.source().join("link")).unwrap();
    let root = Root::open(fixture.source()).unwrap();
    let (entries, gaps) = engine.observe(&root, None, &BTreeSet::new(), true).unwrap();
    assert!(gaps.is_empty());
    let legacy = entries
        .into_iter()
        .map(|(path, entry)| (path, entry.unwrap()))
        .collect::<Tree>();
    let hash = engine
        .store
        .objects
        .put(&serde_json::to_vec(&legacy).unwrap())
        .unwrap();
    let old_id = id();
    let old = Revision {
        id: old_id.clone(),
        workspace_id: "work".into(),
        created_at: timestamp(),
        root_hash: hash.clone(),
        base_root_hash: None,
        parent_id: None,
        parent_baseline: None,
        initial_path_count: None,
        sequence: 0,
        kind: "capture".into(),
        complete: true,
        gaps: Vec::new(),
        exclude_paths: BTreeSet::new(),
        meta: json!({}),
    };
    let head = CaptureHead {
        revision: old_id.clone(),
        root: fixture.source().to_str().unwrap().into(),
        device: root.device,
        inode: root.inode,
        cursor: None,
    };
    engine
        .store
        .publish(
            old,
            legacy.keys().cloned(),
            "legacy",
            "legacy",
            Publication::Capture(&head),
        )
        .unwrap();
    assert_eq!(engine.store.format_version(), 1);
    let unchanged = fixture.capture(&mut engine, "unchanged", None);
    assert_eq!(unchanged["id"], old_id);
    assert_eq!(engine.store.format_version(), 1);
    let hold = send(&mut engine, json!({"op":"hold_gc","workspaceId":"work"}));
    let legacy_backup = fixture.0.join("legacy-backup");
    assert_eq!(
        send(
            &mut engine,
            json!({
                "op":"backup","workspaceId":"work","destination":legacy_backup,"holdToken":hold["token"]
            })
        )["formatVersion"],
        1
    );
    send(
        &mut engine,
        json!({"op":"release_gc","workspaceId":"work","token":hold["token"]}),
    );
    let mut restored = Engine::open(&legacy_backup).unwrap();
    assert_eq!(restored.store.format_version(), 1);
    let old_page = send(
        &mut restored,
        json!({"op":"diff","workspaceId":"work","revisionId":old_id,"offset":519}),
    );
    assert_eq!(old_page["total"], 521);
    drop(restored);

    fixture.write("file-0000.txt", "changed\n");
    fs::set_permissions(
        fixture.source().join("file-0000.txt"),
        fs::Permissions::from_mode(0o700),
    )
    .unwrap();
    engine.store.conn.execute_batch(
        "CREATE TRIGGER interrupt_wide_revision BEFORE INSERT ON revisions BEGIN SELECT RAISE(ABORT, 'interrupt'); END;",
    ).unwrap();
    let request = json!({"op":"capture","workspaceId":"work","root":fixture.source(),"requestId":"chunked","paths":["file-0000.txt"]});
    assert_eq!(engine.handle(request.clone())["code"], "STORE_ERROR");
    assert_eq!(engine.store.format_version(), 1);
    let disk_format = engine
        .store
        .conn
        .pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))
        .unwrap();
    assert_eq!(disk_format, 1);
    engine
        .store
        .conn
        .execute_batch("DROP TRIGGER interrupt_wide_revision")
        .unwrap();
    let current = send(&mut engine, request)["revision"].clone();
    assert_eq!(engine.store.format_version(), FORMAT_VERSION);
    assert_eq!(
        engine
            .store
            .objects
            .read(current["rootHash"].as_str().unwrap())
            .unwrap()[0],
        b'['
    );
    let verified = send(
        &mut engine,
        json!({
            "op":"validate","workspaceId":"work","root":fixture.source(),"revisionId":current["id"]
        }),
    );
    assert_eq!(verified["valid"], true);
    let changed = send(
        &mut engine,
        json!({
            "op":"diff","workspaceId":"work","revisionId":current["id"],"path":"file-0000.txt"
        }),
    );
    assert_eq!(changed["before"], "old\n");
    assert_eq!(changed["afterRef"]["mode"], "100755");
    assert_eq!(
        engine
            .store
            .objects
            .entry(Some(current["rootHash"].as_str().unwrap()), "link")
            .unwrap()
            .unwrap()
            .mode,
        "120000"
    );
    let hold = send(&mut engine, json!({"op":"hold_gc","workspaceId":"work"}));
    let output = fixture.0.join("chunked-backup");
    assert_eq!(
        send(
            &mut engine,
            json!({
                "op":"backup","workspaceId":"work","destination":output,"holdToken":hold["token"]
            })
        )["formatVersion"],
        2
    );
    let mut restored = Engine::open(&output).unwrap();
    assert_eq!(restored.store.format_version(), FORMAT_VERSION);
    assert_eq!(
        send(&mut restored, json!({"op":"verify","workspaceId":"work"}))["unavailable"],
        json!([])
    );
    assert_eq!(
        send(
            &mut restored,
            json!({
                "op":"diff","workspaceId":"work","revisionId":current["id"]
            })
        )["total"],
        1
    );
    drop(restored);

    send(
        &mut engine,
        json!({"op":"release_gc","workspaceId":"work","token":hold["token"]}),
    );
    engine
        .store
        .conn
        .execute("UPDATE revisions SET created = 0 WHERE id = ?", [&old_id])
        .unwrap();
    send(&mut engine, json!({"op":"gc","workspaceId":"work"}));
    assert_eq!(
        send(
            &mut engine,
            json!({"op":"diff","workspaceId":"work","revisionId":current["id"]})
        )["total"],
        1
    );
    let removed = (1..=9)
        .map(|index| format!("file-{index:04}.txt"))
        .collect::<Vec<_>>();
    for name in &removed {
        fs::remove_file(fixture.source().join(name)).unwrap();
    }
    let paths = removed.iter().map(String::as_str).collect::<Vec<_>>();
    let shrunk = fixture.capture(&mut engine, "shrunk", Some(&paths));
    assert_eq!(engine.store.format_version(), FORMAT_VERSION);
    assert_eq!(
        engine
            .store
            .objects
            .read(shrunk["rootHash"].as_str().unwrap())
            .unwrap()[0],
        b'{'
    );
    assert_eq!(
        send(
            &mut engine,
            json!({
                "op":"validate","workspaceId":"work","root":fixture.source(),"revisionId":shrunk["id"]
            })
        )["valid"],
        true
    );
}

#[test]
fn initial_diff_pages_are_ordered_and_path_history_keeps_the_workspace_head() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    for index in 0..520 {
        fixture.write(&format!("file-{index:04}"), "original\n");
    }
    let initial = fixture.capture(&mut engine, "start", None);
    let mut cursor = Value::Null;
    let mut names = Vec::new();
    loop {
        let mut request =
            json!({"op":"diff","workspaceId":"work","revisionId":initial["id"],"limit":131});
        if !cursor.is_null() {
            request["cursor"] = cursor;
        }
        let page = send(&mut engine, request);
        assert_eq!(page["total"], 520);
        names.extend(
            page["files"]
                .as_array()
                .unwrap()
                .iter()
                .map(|item| item["path"].as_str().unwrap().to_owned()),
        );
        cursor = page["nextCursor"].clone();
        if cursor.is_null() {
            break;
        }
    }
    assert_eq!(
        names,
        (0..520)
            .map(|index| format!("file-{index:04}"))
            .collect::<Vec<_>>()
    );
    fixture.write("file-0000", "second\n");
    let second = fixture.capture(&mut engine, "second", Some(&["file-0000"]));
    fixture.write("file-0001", "latest\n");
    let latest = fixture.capture(&mut engine, "latest", Some(&["file-0001"]));
    let page = send(
        &mut engine,
        json!({"op":"history","workspaceId":"work","path":"file-0000","limit":1}),
    );
    assert_eq!(page["headId"], latest["id"]);
    assert_eq!(page["revisions"][0]["id"], second["id"]);
    let page = send(
        &mut engine,
        json!({"op":"history","workspaceId":"work","path":"file-0000","limit":1,"cursor":page["nextCursor"]}),
    );
    assert_eq!(page["headId"], latest["id"]);
    assert_eq!(page["revisions"][0]["id"], initial["id"]);
    assert_eq!(page["nextCursor"], Value::Null);
}

#[test]
fn materialized_forks_capture_and_compose_without_advancing_mainline() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    fixture.write("file.txt", "first\nkeep\nlast\n");
    let base = fixture.capture(&mut engine, "base", None);
    let left_branch = send(
        &mut engine,
        json!({"op":"fork","workspaceId":"work","requestId":"left","revisionId":base["id"]}),
    )["branch"]["id"]
        .clone();
    let right_branch = send(
        &mut engine,
        json!({"op":"fork","workspaceId":"work","requestId":"right","revisionId":base["id"]}),
    )["branch"]["id"]
        .clone();
    let left = send(
        &mut engine,
        json!({"op":"materialize","workspaceId":"work","requestId":"left-path","branchId":left_branch}),
    );
    let right = send(
        &mut engine,
        json!({"op":"materialize","workspaceId":"work","requestId":"right-path","branchId":right_branch}),
    );
    let left_root = Path::new(left["root"].as_str().unwrap());
    let right_root = Path::new(right["root"].as_str().unwrap());
    fs::write(left_root.join("file.txt"), "L\nkeep\nlast\n").unwrap();
    fs::write(right_root.join("file.txt"), "first\nkeep\nR\n").unwrap();
    assert_eq!(
        engine.handle(
            json!({"op":"capture","workspaceId":"work","requestId":"ordinary","root":left_root})
        )["code"],
        "PATH_DENIED"
    );
    assert_eq!(
        engine.handle(json!({"op":"capture_fork","workspaceId":"unrelated","requestId":"forbidden","branchId":left_branch}))["code"],
        "FORK_NOT_FOUND"
    );
    let left_save = json!({"op":"capture_fork","workspaceId":"work","requestId":"capture-left","branchId":left_branch,"expectedParent":base["id"]});
    let left_version = send(&mut engine, left_save.clone())["revision"].clone();
    let right_version = send(
        &mut engine,
        json!({"op":"capture_fork","workspaceId":"work","requestId":"capture-right","branchId":right_branch,"expectedParent":base["id"]}),
    )["revision"].clone();
    assert_eq!(
        send(&mut engine, left_save.clone())["revision"],
        left_version
    );
    let mainline = send(
        &mut engine,
        json!({"op":"open_workspace","workspaceId":"work","root":fixture.source()}),
    );
    assert_eq!(mainline["revisionId"], base["id"]);
    let file = send(
        &mut engine,
        json!({"op":"diff","workspaceId":"work","revisionId":left_version["id"],"path":"file.txt"}),
    );
    assert_eq!(file["parentId"], base["id"]);
    assert_eq!(file["after"], "L\nkeep\nlast\n");
    assert_eq!(file["complete"], true);
    let request = json!({"op":"compose","workspaceId":"work","requestId":"compose","baseId":base["id"],"leftId":left_version["id"],"rightId":right_version["id"],"name":"Joined"});
    let result = send(&mut engine, request.clone());
    assert_eq!(result["branch"]["name"], "Joined");
    drop(engine);

    let mut engine = fixture.open();
    assert_eq!(send(&mut engine, request), result);
    assert_eq!(send(&mut engine, left_save)["revision"], left_version);
    let merged = send(
        &mut engine,
        json!({"op":"materialize","workspaceId":"work","requestId":"joined-path","branchId":result["branch"]["id"]}),
    );
    let joined = Path::new(merged["root"].as_str().unwrap()).join("file.txt");
    assert_eq!(fs::read_to_string(joined).unwrap(), "L\nkeep\nR\n");
    assert_eq!(
        fs::read_to_string(left_root.join("file.txt")).unwrap(),
        "L\nkeep\nlast\n"
    );
    assert_eq!(
        fs::read_to_string(right_root.join("file.txt")).unwrap(),
        "first\nkeep\nR\n"
    );
    assert_eq!(
        fs::read_to_string(fixture.source().join("file.txt")).unwrap(),
        "first\nkeep\nlast\n"
    );
    assert_eq!(
        engine.handle(json!({"op":"capture_fork","workspaceId":"work","requestId":"stale","branchId":right_branch,"expectedParent":base["id"]}))["code"],
        "STALE_PARENT"
    );
    fs::write(right_root.join("file.txt"), "also R at first\nkeep\nR\n").unwrap();
    let competing = send(
        &mut engine,
        json!({"op":"capture_fork","workspaceId":"work","requestId":"competing","branchId":right_branch,"expectedParent":right_version["id"]}),
    );
    let conflict = send(
        &mut engine,
        json!({"op":"compose","workspaceId":"work","requestId":"conflict","baseId":base["id"],"leftId":left_version["id"],"rightId":competing["revision"]["id"]}),
    );
    assert_eq!(conflict["branch"], Value::Null);
    assert_eq!(conflict["conflicts"][0]["reason"], "OVERLAPPING_EDITS");
    fs::rename(left_root, left_root.with_extension("previous")).unwrap();
    fs::create_dir(left_root).unwrap();
    assert_eq!(
        engine.handle(json!({"op":"capture_fork","workspaceId":"work","requestId":"replaced","branchId":left_branch}))["code"],
        "WORKSPACE_CHANGED"
    );
}

#[test]
fn capture_accepts_managed_worktrees_and_excludes_adjacent_protected_roots() {
    let fixture = Fixture::new();
    let state = fixture.0.join(".riffet");
    let mut engine = Engine::open(&state).unwrap();
    let managed = state.join("worktrees/ab0102030405060708090a0b/checkout");
    fs::create_dir_all(&managed).unwrap();
    fs::write(managed.join("file.txt"), "tracked source\n").unwrap();
    let response = send(
        &mut engine,
        json!({"op":"capture","root":managed,"workspaceId":"work","requestId":"managed"}),
    );
    assert_eq!(response["revision"]["complete"], true);
    let denied = fixture.source().join(".git");
    fs::create_dir(&denied).unwrap();
    assert_eq!(
        engine.handle(
            json!({"op":"capture","root":denied,"workspaceId":"other","requestId":"denied"})
        )["code"],
        "PATH_DENIED"
    );
    assert_eq!(
        engine
            .handle(json!({"op":"capture","root":state,"workspaceId":"other","requestId":"state"}))
            ["code"],
        "PATH_DENIED"
    );
}

#[test]
fn line_delta_preserves_the_timeline_line_count_contract() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    let delta = send(
        &mut engine,
        json!({"op":"line_delta","beforeBase64":STANDARD.encode("original\r\n"),"afterBase64":STANDARD.encode("original\nadded\n")}),
    );
    assert_eq!(delta, json!({"ok":true,"added":1,"removed":0}));
    let delta = send(
        &mut engine,
        json!({"op":"line_delta","beforeBase64":null,"afterBase64":STANDARD.encode("\n")}),
    );
    assert_eq!(delta, json!({"ok":true,"added":1,"removed":0}));
}

#[test]
fn project_export_uses_the_selected_version_and_never_replaces_a_directory() {
    let fixture = Fixture::new();
    let mut engine = fixture.open();
    fixture.write("src/f", "original");
    let original = fixture.capture(&mut engine, "before", None);
    fixture.write("src/f", "current");
    let dest = fs::canonicalize(&fixture.0).unwrap().join("project");
    fs::write(fixture.0.join(".ignore"), "/project/src/\n").unwrap();
    let mut request = json!({"op":"export_project","workspaceId":"work","revisionId":original["id"],"destination":dest});
    send(&mut engine, request.clone());
    assert_eq!(fs::read_to_string(dest.join("src/f")).unwrap(), "original");
    fs::write(dest.join("src/f"), "user edit").unwrap();
    assert_eq!(engine.handle(request.clone())["ok"], false);
    assert_eq!(fs::read_to_string(dest.join("src/f")).unwrap(), "user edit");
    request["destination"] = json!(fs::canonicalize(fixture.source()).unwrap().join("copy"));
    assert_eq!(engine.handle(request)["code"], "PATH_DENIED");
}
