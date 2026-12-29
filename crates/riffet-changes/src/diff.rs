use crate::store::{Entry, Objects};
use crate::{Error, Result};
use serde_json::{json, Value};
use similar::{capture_diff_slices_deadline, Algorithm, DiffOp};
use std::ops::Range;
use std::time::{Duration, Instant};

type Pair = (Option<Entry>, Option<Entry>);

pub(crate) fn summary(
    objects: &Objects,
    path: &str,
    pair: &Pair,
    limit: usize,
    detailed: bool,
) -> Result<Value> {
    let (before, after) = (&pair.0, &pair.1);
    let status = match (before, after) {
        (None, Some(_)) => "created",
        (Some(_), None) => "deleted",
        _ => "modified",
    };
    let binary = before.iter().chain(after).any(|entry| entry.binary);
    let limited = before.iter().chain(after).any(|entry| entry.size > limit);
    let mut value = json!({
        "path": path, "status": status, "binary": binary,
        "beforeRef": before, "afterRef": after,
        "complete": !limited || binary, "reason": if limited && !binary { Some("text_budget") } else { None },
    });
    if limited || binary {
        value["before"] = Value::Null;
        value["after"] = Value::Null;
        return Ok(value);
    }
    let before = read_text(objects, before.as_ref())?;
    let after = read_text(objects, after.as_ref())?;
    let left = lines(before.as_deref().unwrap_or_default());
    let right = lines(after.as_deref().unwrap_or_default());
    match line_diff(&left, &right) {
        Ok(ops) => {
            let mut added = 0;
            let mut removed = 0;
            let mut hunks = Vec::new();
            for op in ops
                .into_iter()
                .filter(|op| !matches!(op, DiffOp::Equal { .. }))
            {
                let old = op.old_range();
                let new = op.new_range();
                added += new.len();
                removed += old.len();
                if detailed {
                    hunks.push(json!({"beforeStart":old.start,"beforeEnd":old.end,"afterStart":new.start,"afterEnd":new.end}));
                }
            }
            value["added"] = json!(added);
            value["removed"] = json!(removed);
            if detailed {
                value["hunks"] = json!(hunks);
            }
        }
        Err(error) => {
            value["complete"] = json!(false);
            value["reason"] = json!(error.code);
        }
    }
    if detailed {
        value["before"] = json!(before);
        value["after"] = json!(after);
    }
    Ok(value)
}

fn lines(text: &str) -> Vec<&str> {
    text.split_inclusive('\n').collect()
}

pub(crate) fn logical_line_delta(before: &str, after: &str) -> Result<(usize, usize)> {
    let before = before.lines().collect::<Vec<_>>();
    let after = after.lines().collect::<Vec<_>>();
    let mut added = 0;
    let mut removed = 0;
    for op in line_diff(&before, &after)? {
        if !matches!(op, DiffOp::Equal { .. }) {
            added += op.new_range().len();
            removed += op.old_range().len();
        }
    }
    Ok((added, removed))
}

fn line_diff(before: &[&str], after: &[&str]) -> Result<Vec<DiffOp>> {
    let deadline = Instant::now() + Duration::from_millis(100);
    let ops = capture_diff_slices_deadline(Algorithm::Myers, before, after, Some(deadline));
    if Instant::now() >= deadline {
        return Err(Error::new(
            "DIFF_BUDGET",
            "Line comparison exceeded its computation budget",
        ));
    }
    Ok(ops)
}

fn read_text(objects: &Objects, entry: Option<&Entry>) -> Result<Option<String>> {
    entry
        .map(|entry| {
            String::from_utf8(objects.read(&entry.hash)?)
                .map_err(|error| Error::new("OBJECT_CORRUPT", error.to_string()))
        })
        .transpose()
}

struct Edit<'a> {
    range: Range<usize>,
    lines: &'a [&'a str],
}

fn overlaps(a: &Range<usize>, b: &Range<usize>) -> bool {
    if a.is_empty() && b.is_empty() {
        return a.start == b.start;
    }
    if a.is_empty() {
        return b.start < a.start && a.start < b.end;
    }
    if b.is_empty() {
        return a.start < b.start && b.start < a.end;
    }
    a.start < b.end && b.start < a.end
}

fn push_edits<'a>(output: &mut Vec<Edit<'a>>, base: &[&str], side: &'a [&'a str]) -> Result<()> {
    for op in line_diff(base, side)? {
        if !matches!(op, DiffOp::Equal { .. }) {
            output.push(Edit {
                range: op.old_range(),
                lines: &side[op.new_range()],
            });
        }
    }
    Ok(())
}

pub(crate) fn merge_text(base: &str, left: &str, right: &str) -> Result<String> {
    let base = lines(base);
    let left = lines(left);
    let right = lines(right);
    let mut edits = Vec::new();
    push_edits(&mut edits, &base, &left)?;
    push_edits(&mut edits, &base, &right)?;
    edits.sort_by_key(|edit| (edit.range.start, edit.range.end));
    let mut result = String::new();
    let mut cursor = 0;
    let mut previous: Option<&Edit<'_>> = None;
    for edit in &edits {
        if let Some(prev) = previous.filter(|prev| overlaps(&prev.range, &edit.range)) {
            if prev.range == edit.range && prev.lines == edit.lines {
                continue;
            }
            return Err(Error::new(
                "OVERLAPPING_EDITS",
                "Both versions changed overlapping base lines",
            ));
        }
        for line in &base[cursor..edit.range.start] {
            result.push_str(line);
        }
        for line in edit.lines {
            result.push_str(line);
        }
        cursor = edit.range.end;
        previous = Some(edit);
    }
    for line in &base[cursor..] {
        result.push_str(line);
    }
    Ok(result)
}

pub(crate) enum FileMerge {
    Unchanged,
    TakeLeft,
    Text { body: String, mode: String },
    Conflict(&'static str),
}

pub(crate) fn merge_file(
    objects: &Objects,
    base: Option<&Entry>,
    left: Option<&Entry>,
    right: Option<&Entry>,
    limit: usize,
    undo: bool,
) -> Result<FileMerge> {
    if left == base || left == right {
        return Ok(FileMerge::Unchanged);
    }
    let all = [base, left, right];
    let regular = all
        .into_iter()
        .flatten()
        .all(|entry| matches!(entry.mode.as_str(), "100644" | "100755"));
    let text = all
        .into_iter()
        .flatten()
        .all(|entry| !entry.binary && entry.size <= limit);
    if undo && (!regular || !text || all.into_iter().any(|entry| entry.is_none())) {
        return Ok(FileMerge::Conflict("UNSUPPORTED_UNDO"));
    }
    if right == base {
        return Ok(FileMerge::TakeLeft);
    }
    let Some((base_entry, left_entry, right_entry)) =
        base.zip(left).zip(right).map(|((a, b), c)| (a, b, c))
    else {
        return Ok(FileMerge::Conflict(if base.is_none() {
            "ADD_ADD"
        } else {
            "DELETE_EDIT"
        }));
    };
    if !regular || !text {
        return Ok(FileMerge::Conflict("UNSUPPORTED_MERGE"));
    }
    let mode = if left_entry.mode == base_entry.mode {
        &right_entry.mode
    } else if right_entry.mode == base_entry.mode || left_entry.mode == right_entry.mode {
        &left_entry.mode
    } else {
        return Ok(FileMerge::Conflict("MODE_CONFLICT"));
    };
    if undo && mode != &right_entry.mode {
        return Ok(FileMerge::Conflict("MODE_CONFLICT"));
    }
    let [Some(before), Some(left_text), Some(right_text)] = [
        read_text(objects, base)?,
        read_text(objects, left)?,
        read_text(objects, right)?,
    ] else {
        unreachable!("three bounded text entries")
    };
    match merge_text(&before, &left_text, &right_text) {
        Ok(body) => Ok(FileMerge::Text {
            body,
            mode: mode.clone(),
        }),
        Err(error) => Ok(FileMerge::Conflict(error.code)),
    }
}

pub(crate) fn preview_file(
    objects: &Objects,
    path: &str,
    base: Option<Entry>,
    left: Option<Entry>,
    right: Option<Entry>,
    limit: usize,
    undo: bool,
) -> Result<(Option<Value>, Option<Value>)> {
    match merge_file(
        objects,
        base.as_ref(),
        left.as_ref(),
        right.as_ref(),
        limit,
        undo,
    )? {
        FileMerge::Unchanged => Ok((None, None)),
        FileMerge::TakeLeft => Ok((
            Some(summary(objects, path, &(right, left), limit, true)?),
            None,
        )),
        FileMerge::Text { body, mode } => Ok((
            Some(json!({
                "path": path, "status": "modified", "before": read_text(objects, right.as_ref())?, "after": body,
                "beforeRef": right, "afterRef": {"hash":crate::store::hash(body.as_bytes()),"mode":mode,"size":body.len(),"binary":false},
            })),
            None,
        )),
        FileMerge::Conflict(reason) => {
            let entries = [base.as_ref(), left.as_ref(), right.as_ref()];
            let [base_text, left_text, right_text] = if entries
                .into_iter()
                .flatten()
                .all(|entry| !entry.binary && entry.size <= limit)
            {
                [
                    read_text(objects, entries[0])?,
                    read_text(objects, entries[1])?,
                    read_text(objects, entries[2])?,
                ]
            } else {
                [None, None, None]
            };
            Ok((
                None,
                Some(json!({
                    "path":path,"reason":reason,"base":base_text,"left":left_text,"right":right_text,
                    "baseRef":base,"leftRef":left,"rightRef":right,
                })),
            ))
        }
    }
}

/// Match the three context lines and zero-based offsets of the command log.
pub(crate) fn command_hunks(
    before: &[u8],
    after: &[u8],
    budget: &mut usize,
) -> (usize, usize, Vec<Value>) {
    let before = String::from_utf8_lossy(before);
    let after = String::from_utf8_lossy(after);
    let left = lines(&before);
    let right = lines(&after);
    // Keep the file and both snapshots even when a large replacement hits
    // the diff deadline. Count the changed middle as in textLineDelta.
    let Ok(ops) = line_diff(&left, &right) else {
        let prefix = left.iter().zip(&right).take_while(|(a, b)| a == b).count();
        let suffix = left[prefix..]
            .iter()
            .rev()
            .zip(right[prefix..].iter().rev())
            .take_while(|(a, b)| a == b)
            .count();
        return (
            right.len() - prefix - suffix,
            left.len() - prefix - suffix,
            vec![],
        );
    };
    let mut added = 0;
    let mut removed = 0;
    for op in &ops {
        if !matches!(op, DiffOp::Equal { .. }) {
            added += op.new_range().len();
            removed += op.old_range().len();
        }
    }
    // Reserve both sides together. A partial replacement would look like a
    // deletion. Fall back to the file's counts and leave space for later files.
    let mut left_bytes = *budget;
    let mut hunks = vec![];
    for group in similar::group_diff_ops(ops, 3) {
        let (Some(start), Some(last)) = (group.first(), group.last()) else {
            continue;
        };
        let old = start.old_range().start;
        let new = start.new_range().start;
        let mut take = |lines: &[&str]| -> Option<String> {
            let mut text = String::new();
            for line in lines {
                left_bytes = left_bytes.checked_sub(line.len())?;
                let line = line.strip_suffix('\n').unwrap_or(line);
                text.push_str(line.strip_suffix('\r').unwrap_or(line));
                text.push('\n');
            }
            text.pop();
            Some(text)
        };
        let Some(old_text) = take(&left[old..last.old_range().end]) else {
            return (added, removed, vec![]);
        };
        let Some(new_text) = take(&right[new..last.new_range().end]) else {
            return (added, removed, vec![]);
        };
        if !old_text.is_empty() || !new_text.is_empty() {
            let mut h = json!({"oldText":old_text,"newText":new_text});
            if old > 0 {
                h["lineOffset"] = json!(old)
            }
            if old != new {
                h["newLineOffset"] = json!(new)
            }
            hunks.push(h);
        }
    }
    *budget = left_bytes;
    (added, removed, hunks)
}
