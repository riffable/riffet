//! Verify trigram candidates using code-nav's identifier boundaries and line limits.
//! Plain text search uses Unicode word boundaries and clips lines before returning them.
use crate::scope::ScanRoot;
use crate::search::{CancelToken, MAX_FILE_BYTES};
use memchr::{memchr, memchr_iter, memmem::Finder};
use serde::Deserialize;
use serde_json::{json, Value};
use std::cmp::Reverse;
use std::path::Path;
use std::time::{Duration, Instant};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReferenceScan {
    from: String,
    extensions: Vec<String>,
    limit: usize,
    max_line_length: usize,
    timeout_ms: u64,
}

fn identifier(byte: &u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$')
}

fn directory(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(dir, _)| dir)
}

impl ReferenceScan {
    pub(crate) fn run(
        self,
        root: &Path,
        mut files: Vec<String>,
        word: &str,
        started: Instant,
        cancel: &CancelToken,
    ) -> Value {
        let Some(root) = ScanRoot::open(root).ok().flatten() else {
            return json!({"ok": true, "ready": false});
        };
        let deadline = started + Duration::from_millis(self.timeout_ms.min(30_000));
        let limit = self.limit.min(1000);
        let max_line = self.max_line_length.min(2000);
        files.retain(|path| {
            if path == &self.from {
                return false;
            }
            self.extensions.is_empty()
                || Path::new(path)
                    .extension()
                    .and_then(|s| s.to_str())
                    .is_some_and(|ext| self.extensions.iter().any(|e| ext.eq_ignore_ascii_case(e)))
        });
        // Match nearest() before stopping at the cap. JS compares UTF-16 lengths and code units.
        let from_dir = directory(&self.from);
        files.sort_by_cached_key(|path| {
            let shared = directory(path)
                .split('/')
                .zip(from_dir.split('/'))
                .take_while(|(a, b)| a == b)
                .count();
            let key: Vec<u16> = path.encode_utf16().collect();
            (Reverse(shared), key.len(), key)
        });
        files.dedup();

        let needle = Finder::new(word);
        let mut locations = Vec::new();
        let mut complete = true;
        let mut buf = Vec::new();
        'files: for path in files {
            if cancel.cancelled() || Instant::now() >= deadline || locations.len() >= limit {
                complete = false;
                break;
            }
            if !matches!(root.read_into(&path, MAX_FILE_BYTES, &mut buf), Ok(Some(_)))
                || memchr(0, &buf[..buf.len().min(8000)]).is_some()
            {
                continue;
            }
            // Only decode matching lines. Keep CR for the length check, just like split('\n').
            let mut start = 0;
            for (index, end) in memchr_iter(b'\n', &buf).chain([buf.len()]).enumerate() {
                let line = &buf[start..end];
                start = end + 1;
                if line.len() > max_line * 3 {
                    continue;
                }
                let Some(offset) = needle.find_iter(line).find(|&i| {
                    (i == 0 || !identifier(&line[i - 1]))
                        && !line.get(i + word.len()).is_some_and(identifier)
                }) else {
                    continue;
                };
                let text = String::from_utf8_lossy(line);
                if text.encode_utf16().count() > max_line {
                    continue;
                }
                let column = String::from_utf8_lossy(&line[..offset])
                    .encode_utf16()
                    .count()
                    + 1;
                locations
                    .push(json!({"path": path, "line": index + 1, "column": column, "text": text}));
                if locations.len() >= limit {
                    complete = false;
                    break 'files;
                }
            }
        }
        json!({"ok": true, "ready": true, "locations": locations, "complete": complete})
    }
}

/// Candidates already ranked by code-nav: either an indexed file's exact line numbers
/// or a file in which to look for the literal part of the declaration pattern.
#[derive(Deserialize)]
pub(crate) struct DefinitionFile {
    path: String,
    lines: Option<Vec<usize>>,
}

/// Read each file once, without opening/building a workspace index. A null result for a
/// file hands its read back to code-nav (e.g. for a symlink that resolves inside the project).
pub(crate) fn definition_lines(
    root: &Path,
    files: Vec<DefinitionFile>,
    needle: &str,
    max_line_length: usize,
    limit: usize,
    cancel: &CancelToken,
) -> Option<Value> {
    use crate::protocol::MAX_FRAME_PAYLOAD;
    let root = ScanRoot::open(root).ok().flatten()?;
    let finder = Finder::new(needle);
    let mut buf = Vec::new();
    let mut results = Vec::with_capacity(files.len());
    let mut left = limit;
    // Reserve JSON punctuation, decimal line numbers and worst-case escaping of each byte.
    let mut space = MAX_FRAME_PAYLOAD.checked_sub(files.len() * 5 + 64)?;
    for DefinitionFile { path, lines } in files {
        if cancel.cancelled() {
            return None;
        }
        if crate::scope::normalize_rel(&path).is_none() {
            results.push(Value::Array(Vec::new()));
            continue;
        }
        if !matches!(root.read_into(&path, MAX_FILE_BYTES, &mut buf), Ok(Some(_))) {
            results.push(Value::Null);
            continue;
        }
        let mut matches = Vec::new();
        if memchr(0, &buf[..buf.len().min(8000)]).is_none()
            && (lines.is_some() || finder.find(&buf).is_some())
        {
            let mut start = 0;
            for (index, end) in memchr_iter(b'\n', &buf).chain([buf.len()]).enumerate() {
                let line = &buf[start..end];
                start = end + 1;
                let number = index + 1;
                if let Some(numbers) = &lines {
                    if numbers.last().is_none_or(|last| number > *last) {
                        break;
                    }
                    if numbers.binary_search(&number).is_err() {
                        continue;
                    }
                } else if line.len() > max_line_length.saturating_mul(3)
                    || finder.find(line).is_none()
                {
                    continue;
                }
                let text = String::from_utf8_lossy(line);
                let text = if lines.is_some() {
                    // A known line only supplies a short preview. Keep at least the client clip
                    // length, never an entire megabyte-long minified line.
                    let end = text
                        .char_indices()
                        .nth(max_line_length)
                        .map_or(text.len(), |(at, _)| at);
                    &text[..end]
                } else if text.encode_utf16().count() <= max_line_length {
                    &text[..]
                } else {
                    continue;
                };
                left = left.checked_sub(1)?;
                space = space.checked_sub(32 + text.len() * 6)?;
                matches.push(json!([number, text]));
            }
        }
        results.push(Value::Array(matches));
    }
    Some(Value::Array(results))
}
