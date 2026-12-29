//! Read a bounded snapshot of RemoteJobManager's stream.bin. The server validates the
//! JS pattern and translates only constructs with equivalent Rust matching semantics.
use memchr::memchr_iter;
use regex::Regex;
use serde::Deserialize;
use serde_json::json;
use std::collections::VecDeque;
use std::fs::File;
use std::io::{self, BufReader, Read};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Query {
    pattern: String,
    stream: u8, // 0 = merged, 1 = stdout, 2 = stderr
    strip_ansi: bool,
    context_lines: usize,
    max_matches: usize,
    byte_cap: usize,
    file_bytes: u64,
}

#[derive(Default)]
struct Results {
    output: Vec<u8>,
    matches: usize,
    truncated: bool,
    last: Option<usize>,
    before: VecDeque<(usize, Vec<u8>)>,
    after: usize,
}

impl Results {
    fn append(&mut self, index: usize, line: &[u8], cap: usize) -> bool {
        if self.last.is_some_and(|last| last >= index) {
            return true;
        }
        let separate = self.last.is_some_and(|last| last + 1 < index);
        let available = cap.saturating_sub(self.output.len() + if separate { 4 } else { 1 });
        if available == 0 {
            return false;
        }
        if separate {
            self.output.extend_from_slice(b"--\n");
        }
        self.truncated |= line.len() > available;
        self.output
            .extend_from_slice(&line[..line.len().min(available)]);
        self.output.push(b'\n');
        self.last = Some(index);
        true
    }

    // Context overlaps are deduplicated by line number. Clip raw bytes before the
    // server strips ANSI from the final result, including partial escape sequences.
    fn line(&mut self, q: &Query, index: usize, line: &[u8], matched: bool) -> bool {
        if matched && self.matches < q.max_matches {
            self.matches += 1;
            while let Some((i, old)) = self.before.pop_front() {
                if !self.append(i, &old, q.byte_cap) {
                    return false;
                }
            }
            self.after = q.context_lines;
            return self.append(index, line, q.byte_cap);
        }
        if matched {
            self.truncated = true;
            if self.after == 0 {
                return false;
            }
        }
        if self.after > 0 {
            self.after -= 1;
            return self.append(index, line, q.byte_cap);
        }
        if q.context_lines > 0 {
            if self.before.len() == q.context_lines {
                self.before.pop_front();
            }
            self.before
                .push_back((index, line[..line.len().min(q.byte_cap)].to_vec()));
        }
        true
    }
}

pub(super) fn run(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    let [path] = args else {
        return Err("expected one spool path".into());
    };
    let q: Query = serde_json::from_reader(io::stdin().lock())?;
    let pattern = Regex::new(&q.pattern)?;
    let osc = Regex::new(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")?;
    let csi = Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]")?;
    let mut results = Results::default();
    let mut index = 0;
    let mut handle = |raw: &[u8]| {
        let line = raw.strip_suffix(b"\r").unwrap_or(raw);
        let text = String::from_utf8_lossy(line);
        let matched = if q.strip_ansi && text.contains('\x1b') {
            pattern.is_match(&csi.replace_all(&osc.replace_all(&text, ""), ""))
        } else {
            pattern.is_match(&text)
        };
        let keep = results.line(&q, index, line, matched);
        results.truncated |= !keep;
        index += 1;
        keep
    };

    let file = File::open(path)?;
    let mut remaining = q.file_bytes.min(file.metadata()?.len());
    let mut reader = BufReader::new(file);
    let mut payload = Vec::new();
    let mut partial = Vec::new();
    let mut header = [0; 5];
    'frames: while remaining >= 5 {
        reader.read_exact(&mut header)?;
        let len = u32::from_le_bytes(header[1..].try_into()?) as u64;
        if len > remaining - 5 {
            break;
        }
        remaining -= 5 + len;
        if q.stream != 0 && q.stream != header[0] {
            reader.seek_relative(len as i64)?;
            continue;
        }
        payload.resize(len as usize, 0);
        reader.read_exact(&mut payload)?;
        let mut start = 0;
        for end in memchr_iter(b'\n', &payload) {
            let piece = &payload[start..end];
            let keep = if partial.is_empty() {
                handle(piece)
            } else {
                partial.extend_from_slice(piece);
                let keep = handle(&partial);
                partial.clear();
                keep
            };
            if !keep {
                break 'frames;
            }
            start = end + 1;
        }
        partial.extend_from_slice(&payload[start..]);
    }
    if !partial.is_empty() {
        handle(&partial);
    }
    serde_json::to_writer(
        io::stdout().lock(),
        &json!({
            "matches": results.matches,
            "truncated": results.truncated,
            "content": String::from_utf8_lossy(&results.output)
        }),
    )?;
    Ok(())
}
