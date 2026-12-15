//! Unified diff parser with word-level LCS inline highlight spans
//! (`--diff-add-strong` / `--diff-del-strong` in `docs/design/system/surfaces.md §1.5`).

use crate::ir::{utf16_len, DiffLine, DiffLineKind};

const MAX_WORD_DIFF_GROUP_LINES: usize = 64;
const MAX_WORD_DIFF_TOKENS: usize = 256;

pub fn is_diff_language(lang: &str) -> bool {
    matches!(
        lang.trim().to_ascii_lowercase().as_str(),
        "diff" | "patch" | "riffet:diff" | "udiff"
    )
}

/// Parses a unified diff (or plain `+`/`-` patch) into `(path, added, removed, lines)`.
pub fn parse_diff(code: &str, compute_word_diff: bool) -> (String, u32, u32, Vec<DiffLine>) {
    let mut path = String::new();
    let mut added: u32 = 0;
    let mut removed: u32 = 0;
    let mut lines: Vec<DiffLine> = Vec::new();
    let mut old_no: u32 = 0;
    let mut new_no: u32 = 0;

    for raw in code.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);

        if let Some(rest) = line.strip_prefix("diff --git ") {
            if path.is_empty() {
                if let Some(b_part) = rest.split_whitespace().nth(1) {
                    path = b_part.strip_prefix("b/").unwrap_or(b_part).to_string();
                }
            }
            lines.push(DiffLine {
                kind: DiffLineKind::Meta,
                old_no: 0,
                new_no: 0,
                text: line.to_string(),
                word_spans: Vec::new(),
            });
            continue;
        }

        if let Some(rest) = line.strip_prefix("+++ ") {
            let trimmed = rest.split('\t').next().unwrap_or(rest).trim();
            if trimmed != "/dev/null" && !trimmed.is_empty() {
                path = trimmed.strip_prefix("b/").unwrap_or(trimmed).to_string();
            }
            lines.push(DiffLine {
                kind: DiffLineKind::Meta,
                old_no: 0,
                new_no: 0,
                text: line.to_string(),
                word_spans: Vec::new(),
            });
            continue;
        }

        if let Some(rest) = line.strip_prefix("--- ") {
            let trimmed = rest.split('\t').next().unwrap_or(rest).trim();
            if path.is_empty() && trimmed != "/dev/null" && !trimmed.is_empty() {
                path = trimmed.strip_prefix("a/").unwrap_or(trimmed).to_string();
            }
            lines.push(DiffLine {
                kind: DiffLineKind::Meta,
                old_no: 0,
                new_no: 0,
                text: line.to_string(),
                word_spans: Vec::new(),
            });
            continue;
        }

        if line.starts_with("@@ ") {
            if let Some((o, n)) = parse_hunk_header(line) {
                old_no = o;
                new_no = n;
            }
            lines.push(DiffLine {
                kind: DiffLineKind::Hunk,
                old_no: 0,
                new_no: 0,
                text: line.to_string(),
                word_spans: Vec::new(),
            });
            continue;
        }

        if line.starts_with("index ")
            || line.starts_with("new file mode")
            || line.starts_with("deleted file mode")
            || line.starts_with("rename from ")
            || line.starts_with("rename to ")
            || line.starts_with("\\ No newline at end of file")
        {
            lines.push(DiffLine {
                kind: DiffLineKind::Meta,
                old_no: 0,
                new_no: 0,
                text: line.to_string(),
                word_spans: Vec::new(),
            });
            continue;
        }

        if let Some(body) = line.strip_prefix('+') {
            added = added.saturating_add(1);
            let no = new_no;
            if new_no > 0 {
                new_no = new_no.saturating_add(1);
            }
            lines.push(DiffLine {
                kind: DiffLineKind::Add,
                old_no: 0,
                new_no: no,
                text: body.to_string(),
                word_spans: Vec::new(),
            });
        } else if let Some(body) = line.strip_prefix('-') {
            removed = removed.saturating_add(1);
            let no = old_no;
            if old_no > 0 {
                old_no = old_no.saturating_add(1);
            }
            lines.push(DiffLine {
                kind: DiffLineKind::Delete,
                old_no: no,
                new_no: 0,
                text: body.to_string(),
                word_spans: Vec::new(),
            });
        } else {
            let body = line.strip_prefix(' ').unwrap_or(line);
            let o = old_no;
            let n = new_no;
            if old_no > 0 {
                old_no = old_no.saturating_add(1);
            }
            if new_no > 0 {
                new_no = new_no.saturating_add(1);
            }
            lines.push(DiffLine {
                kind: DiffLineKind::Context,
                old_no: o,
                new_no: n,
                text: body.to_string(),
                word_spans: Vec::new(),
            });
        }
    }

    // Trim trailing synthetic empty context line from trailing '\n'.
    if code.ends_with('\n') {
        if let Some(last) = lines.last() {
            if last.kind == DiffLineKind::Context && last.text.is_empty() {
                lines.pop();
            }
        }
    }

    if compute_word_diff {
        attach_word_diffs(&mut lines);
    }

    (path, added, removed, lines)
}

fn parse_hunk_header(line: &str) -> Option<(u32, u32)> {
    // Format: @@ -oldStart[,oldCount] +newStart[,newCount] @@ ...
    let rest = line.strip_prefix("@@ ")?;
    let mut parts = rest.split_whitespace();
    let old_part = parts.next()?.strip_prefix('-')?;
    let new_part = parts.next()?.strip_prefix('+')?;
    let old_start = old_part.split(',').next()?.parse::<u32>().ok()?;
    let new_start = new_part.split(',').next()?.parse::<u32>().ok()?;
    Some((old_start, new_start))
}

fn attach_word_diffs(lines: &mut [DiffLine]) {
    let mut i = 0;
    while i < lines.len() {
        if lines[i].kind != DiffLineKind::Delete {
            i += 1;
            continue;
        }
        let del_start = i;
        while i < lines.len() && lines[i].kind == DiffLineKind::Delete {
            i += 1;
        }
        let del_end = i;
        let add_start = i;
        while i < lines.len() && lines[i].kind == DiffLineKind::Add {
            i += 1;
        }
        let add_end = i;

        let del_count = del_end - del_start;
        let add_count = add_end - add_start;
        if add_count == 0
            || del_count > MAX_WORD_DIFF_GROUP_LINES
            || add_count > MAX_WORD_DIFF_GROUP_LINES
        {
            continue;
        }

        let pairs = del_count.min(add_count);
        for p in 0..pairs {
            let (del_spans, add_spans) =
                compute_line_word_diff(&lines[del_start + p].text, &lines[add_start + p].text);
            lines[del_start + p].word_spans = del_spans;
            lines[add_start + p].word_spans = add_spans;
        }
    }
}

#[derive(Clone, Copy)]
struct WordTok<'a> {
    text: &'a str,
    u16_start: u16,
    u16_end: u16,
}

fn tokenize_words(s: &str) -> Vec<WordTok<'_>> {
    let mut out = Vec::new();
    let mut iter = s.char_indices().peekable();
    let mut u16_pos: u32 = 0;

    while let Some(&(start_byte, ch)) = iter.peek() {
        let start_u16 = u16_pos;
        let cls = char_class(ch);
        let mut end_byte = start_byte;
        while let Some(&(b, c)) = iter.peek() {
            let c_cls = char_class(c);
            // Keep CJK characters and single punctuation tokens granular so diffs highlight cleanly.
            if b > start_byte && (c_cls != cls || cls == 2 || cls == 3) {
                break;
            }
            iter.next();
            end_byte = b + c.len_utf8();
            u16_pos += c.len_utf16() as u32;
        }
        if start_u16 <= u16::MAX as u32 && u16_pos <= u16::MAX as u32 {
            out.push(WordTok {
                text: &s[start_byte..end_byte],
                u16_start: start_u16 as u16,
                u16_end: u16_pos as u16,
            });
        }
    }
    out
}

#[inline]
fn char_class(c: char) -> u8 {
    if c.is_whitespace() {
        0
    } else if c.is_ascii_alphanumeric() || c == '_' {
        1
    } else if (c as u32) >= 0x2E80 {
        2 // CJK / wide symbol: per-character granularity
    } else {
        3 // ASCII punctuation
    }
}

fn compute_line_word_diff(old_line: &str, new_line: &str) -> (Vec<(u16, u16)>, Vec<(u16, u16)>) {
    if old_line == new_line {
        return (Vec::new(), Vec::new());
    }
    let old_toks = tokenize_words(old_line);
    let new_toks = tokenize_words(new_line);

    if old_toks.is_empty() || new_toks.is_empty() {
        return (Vec::new(), Vec::new());
    }
    if old_toks.len() > MAX_WORD_DIFF_TOKENS || new_toks.len() > MAX_WORD_DIFF_TOKENS {
        // Fallback: highlight differing middle span in O(n) via common prefix/suffix.
        return prefix_suffix_diff(old_line, new_line);
    }

    let n = old_toks.len();
    let m = new_toks.len();
    let mut dp = vec![0u16; (n + 1) * (m + 1)];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[i * (m + 1) + j] = if old_toks[i].text == new_toks[j].text {
                dp[(i + 1) * (m + 1) + (j + 1)] + 1
            } else {
                dp[(i + 1) * (m + 1) + j].max(dp[i * (m + 1) + (j + 1)])
            };
        }
    }

    let lcs_len = dp[0] as usize;
    // If lines are almost completely unrelated (<25% shared tokens), skip noisy inline highlights.
    if lcs_len * 4 < n.min(m) {
        return (Vec::new(), Vec::new());
    }

    let mut old_matched = vec![false; n];
    let mut new_matched = vec![false; m];
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if old_toks[i].text == new_toks[j].text {
            old_matched[i] = true;
            new_matched[j] = true;
            i += 1;
            j += 1;
        } else if dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + (j + 1)] {
            i += 1;
        } else {
            j += 1;
        }
    }

    (
        merge_unmatched_spans(&old_toks, &old_matched),
        merge_unmatched_spans(&new_toks, &new_matched),
    )
}

fn merge_unmatched_spans(toks: &[WordTok<'_>], matched: &[bool]) -> Vec<(u16, u16)> {
    let mut spans: Vec<(u16, u16)> = Vec::new();
    for (idx, tok) in toks.iter().enumerate() {
        if matched[idx] {
            continue;
        }
        if let Some(last) = spans.last_mut() {
            if last.1 == tok.u16_start {
                last.1 = tok.u16_end;
                continue;
            }
        }
        spans.push((tok.u16_start, tok.u16_end));
    }
    spans
}

fn prefix_suffix_diff(old_line: &str, new_line: &str) -> (Vec<(u16, u16)>, Vec<(u16, u16)>) {
    let old_chars: Vec<char> = old_line.chars().collect();
    let new_chars: Vec<char> = new_line.chars().collect();
    let mut pref = 0;
    while pref < old_chars.len() && pref < new_chars.len() && old_chars[pref] == new_chars[pref] {
        pref += 1;
    }
    let mut suff = 0;
    while suff + pref < old_chars.len()
        && suff + pref < new_chars.len()
        && old_chars[old_chars.len() - 1 - suff] == new_chars[new_chars.len() - 1 - suff]
    {
        suff += 1;
    }
    let old_u16_total = utf16_len(old_line);
    let new_u16_total = utf16_len(new_line);
    let pref_u16: u32 = old_chars[..pref].iter().map(|c| c.len_utf16() as u32).sum();
    let suff_u16: u32 = old_chars[old_chars.len() - suff..]
        .iter()
        .map(|c| c.len_utf16() as u32)
        .sum();
    let old_end = old_u16_total.saturating_sub(suff_u16);
    let new_end = new_u16_total.saturating_sub(suff_u16);
    let mut del = Vec::new();
    let mut add = Vec::new();
    if pref_u16 < old_end && old_end <= u16::MAX as u32 {
        del.push((pref_u16 as u16, old_end as u16));
    }
    if pref_u16 < new_end && new_end <= u16::MAX as u32 {
        add.push((pref_u16 as u16, new_end as u16));
    }
    (del, add)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_unified_diff_and_word_spans() {
        let raw = "\
diff --git a/src/app.ts b/src/app.ts
--- a/src/app.ts
+++ b/src/app.ts
@@ -10,3 +10,3 @@
 const a = 1;
-const title = \"旧标题版本\";
+const title = \"新标题版本\";
 return a;
";
        let (path, added, removed, lines) = parse_diff(raw, true);
        assert_eq!(path, "src/app.ts");
        assert_eq!(added, 1);
        assert_eq!(removed, 1);
        let del = lines.iter().find(|l| l.kind == DiffLineKind::Delete).unwrap();
        let add = lines.iter().find(|l| l.kind == DiffLineKind::Add).unwrap();
        assert_eq!(del.old_no, 11);
        assert_eq!(add.new_no, 11);
        assert_eq!(del.word_spans, vec![(15, 16)]); // "旧" at UTF-16 index 15
        assert_eq!(add.word_spans, vec![(15, 16)]); // "新" at UTF-16 index 15
    }

    #[test]
    fn saturates_u32_max_line_numbers_without_overflow() {
        let raw = "@@ -4294967295,2 +4294967295,2 @@\n ctx1\n-old\n+new\n ctx2\n";
        let (_path, added, removed, lines) = parse_diff(raw, false);
        assert_eq!(added, 1);
        assert_eq!(removed, 1);
        let last = lines.last().unwrap();
        assert_eq!(last.old_no, u32::MAX);
        assert_eq!(last.new_no, u32::MAX);
    }
}
