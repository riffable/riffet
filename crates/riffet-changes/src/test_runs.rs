use crate::store::{hash, id, save_request, timestamp, Publication, Revision};
use crate::{decode_cursor, encode_cursor, string, Engine, Error, Result};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

impl Engine {
    /// Save the preflight before the CLI starts the command. A preflight is only a readiness
    /// observation, never proof a process ran or that its entire lifetime was read-only.
    pub(crate) fn check_test(&mut self, workspace: &str, req: &Value) -> Result<Value> {
        let key = string(req, "requestId")?;
        if key.len() > 256 {
            return Err(Error::new("INVALID_REQUEST", "Invalid test request ID"));
        }
        let fingerprint = hash(&serde_json::to_vec(req)?);
        if let Some(response) = self.store.request(workspace, key, Some(&fingerprint))? {
            return Ok(response);
        }
        let branch = string(req, "branchId")?;
        let version = self.store.revision(workspace, string(req, "revisionId")?)?;
        let command = command_key(req)?;
        let (check, reason) = self.test_tree_state(workspace, branch, &version);
        let response = json!({
            "ok":true, "kind":"test_preflight", "branchId":branch, "revisionId":version.id,
            "commandKey":command, "versionCheck":check, "reason":reason,
            "checkedAt":timestamp(),
        });
        let tx = self.store.conn.transaction()?;
        save_request(
            &tx,
            workspace,
            key,
            &fingerprint,
            &response,
            Some(&version.id),
        )?;
        tx.commit()?;
        Ok(response)
    }

    /// Store the command outcome and the second observation, but keep the tested root itself.
    pub(crate) fn record_test(&mut self, workspace: &str, req: &Value) -> Result<Value> {
        let key = string(req, "requestId")?;
        if key.len() > 256 {
            return Err(Error::new("INVALID_REQUEST", "Invalid test request ID"));
        }
        let fingerprint = hash(&serde_json::to_vec(req)?);
        if let Some(response) = self.store.request(workspace, key, Some(&fingerprint))? {
            return Ok(response);
        }
        let branch = string(req, "branchId")?;
        let version = self.store.revision(workspace, string(req, "revisionId")?)?;
        let command = command_key(req)?;
        let check_id = string(req, "checkId")?;
        let preflight = self
            .store
            .request(workspace, check_id, None)?
            .filter(|response| {
                response["kind"] == "test_preflight"
                    && response["branchId"] == branch
                    && response["revisionId"] == version.id
                    && response["commandKey"] == command
                    && response["versionCheck"] == "same"
            })
            .ok_or_else(|| Error::new("INVALID_REQUEST", "No matching test preflight"))?;
        let exit_code = match req.get("exitCode") {
            None | Some(Value::Null) => None,
            Some(value) => Some(
                value
                    .as_u64()
                    .filter(|code| *code <= 255)
                    .ok_or_else(|| Error::new("INVALID_REQUEST", "Invalid test exit code"))?,
            ),
        };
        let signal = crate::optional_string(req, "signal")?;
        if signal.is_some_and(|value| {
            value.len() > 32
                || !value.starts_with("SIG")
                || !value.bytes().all(|byte| byte.is_ascii_alphanumeric())
        }) || (signal.is_some() && exit_code.is_some())
        {
            return Err(Error::new("INVALID_REQUEST", "Invalid test signal"));
        }
        let elapsed = req["elapsedMs"]
            .as_u64()
            .ok_or_else(|| Error::new("INVALID_REQUEST", "Invalid test duration"))?;
        let execution_error = crate::optional_string(req, "executionError")?;
        if execution_error
            .is_some_and(|value| value != "command_start_failed" && value != "background_processes")
        {
            return Err(Error::new(
                "INVALID_REQUEST",
                "Invalid test execution state",
            ));
        }
        let (check, reason) = self.test_tree_state(workspace, branch, &version);
        let status = match (check, exit_code, execution_error) {
            ("same", Some(0), None) => "passed",
            ("same", Some(_), None) => "failed",
            (_, None, _) if signal.is_some() => "interrupted",
            _ => "unverified",
        };
        let revision = Revision {
            id: id(),
            workspace_id: workspace.to_owned(),
            created_at: timestamp(),
            root_hash: version.root_hash,
            base_root_hash: None,
            parent_baseline: None,
            initial_path_count: None,
            parent_id: Some(version.id.clone()),
            sequence: 0,
            kind: "test".into(),
            complete: version.complete,
            gaps: version.gaps,
            exclude_paths: version.exclude_paths,
            meta: json!({
                "test": {
                    "revisionId":version.id, "branchId":branch, "commandKey":command,
                    "status":status, "exitCode":exit_code, "signal":signal,
                    "executionError":execution_error,
                    "versionCheck":check, "reason":reason, "elapsedMs":elapsed,
                    "checkedAt":preflight["checkedAt"],
                }
            }),
        };
        self.store.publish(
            revision,
            std::iter::empty(),
            key,
            &fingerprint,
            Publication::Test,
        )
    }

    pub(crate) fn test_history(&self, workspace: &str, req: &Value) -> Result<Value> {
        let command = command_key(req)?;
        let passed_only = req["passedOnly"].as_bool().unwrap_or(false);
        let result_id = crate::optional_string(req, "resultId")?;
        let scope = hash(&serde_json::to_vec(&json!([
            "test_history",
            workspace,
            command,
            passed_only,
            result_id
        ]))?);
        let offset = decode_cursor(req, &scope)?.unwrap_or(i64::MAX as u64);
        let limit = self.limit(req);
        let mut query = self.store.conn.prepare(
            "SELECT serial,record FROM revisions WHERE workspace=? AND serial<?
             AND json_extract(record,'$.kind')='test'
             AND json_extract(record,'$.meta.test.commandKey')=?
             AND (NOT ? OR json_extract(record,'$.meta.test.status')='passed')
             AND (?5 IS NULL OR id=?5)
             ORDER BY serial DESC LIMIT ?",
        )?;
        let rows = query.query_map(
            params![
                workspace,
                offset,
                command,
                passed_only,
                result_id,
                limit + 1
            ],
            |row| Ok((row.get::<_, u64>(0)?, row.get::<_, String>(1)?)),
        )?;
        let mut receipts = Vec::new();
        let mut next_cursor = None;
        let mut last = 0;
        for row in rows {
            let (serial, record) = row?;
            if receipts.len() == limit {
                next_cursor = Some(encode_cursor(&scope, last));
                break;
            }
            let revision: Revision = serde_json::from_str(&record)?;
            receipts.push(json!({"id":revision.id, "recordedAt":revision.created_at, "test":revision.meta["test"]}));
            last = serial;
        }
        let boundary: Option<u64> = self
            .store
            .conn
            .query_row(
                "SELECT through FROM gc_boundaries WHERE workspace=?",
                [workspace],
                |row| row.get(0),
            )
            .optional()?;
        Ok(
            json!({"ok":true,"results":receipts,"nextCursor":next_cursor,"retentionBoundary":boundary}),
        )
    }

    fn test_tree_state(
        &self,
        workspace: &str,
        branch: &str,
        version: &Revision,
    ) -> (&'static str, Option<&'static str>) {
        if !version.complete || version.base_root_hash.is_some() {
            return ("unknown", Some("incomplete_revision"));
        }
        let Ok(fork) = self.store.fork_record(workspace, branch) else {
            return ("unknown", Some("branch_unavailable"));
        };
        if fork.revision != version.id {
            return ("unknown", Some("branch_head_changed"));
        }
        let Ok(root) = self.checked_fork_root(
            branch,
            fork.root.as_deref(),
            fork.device.as_deref(),
            fork.inode.as_deref(),
        ) else {
            return ("unknown", Some("materialization_unavailable"));
        };
        let Ok((updates, gaps)) = self.observe(&root, None, &version.exclude_paths, false) else {
            return ("unknown", Some("workspace_unreadable"));
        };
        if !gaps.is_empty() {
            return ("unknown", Some("incomplete_observation"));
        }
        match self
            .store
            .objects
            .measure_tree(&version.root_hash, &updates)
        {
            Ok(candidate) if candidate == version.root_hash => ("same", None),
            Ok(_) => ("modified", None),
            Err(_) => ("unknown", Some("workspace_unreadable")),
        }
    }
}

fn command_key(req: &Value) -> Result<&str> {
    let key = string(req, "commandKey")?;
    if key.len() != 64
        || !key
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(Error::new("INVALID_REQUEST", "Invalid test command digest"));
    }
    Ok(key)
}
