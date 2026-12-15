//! Whole-block share-image excerpting matching `apps/web/src/app/marks/shareExcerpt.ts`
//! and `docs/MARKS.md §6.1`.

use crate::ir::ExcerptResult;

pub const DEFAULT_MAX_VISIBLE_CHARS: u32 = 12_000;
pub const DEFAULT_MAX_RAW_CHARS: u32 = 48_000;
pub const NARROW_CODE_CHARS: usize = 60;

#[derive(Clone, Copy)]
struct FenceMarker {
    ch: char,
    size: usize,
}

#[derive(Clone)]
struct OpenFence {
    ch: char,
    size: usize,
    continuation: String,
    in_container: bool,
    in_quote: bool,
    atomic: bool,
    has_content: bool,
}

#[derive(Clone)]
struct OpenMath {
    is_bracket: bool, // true => `\[`, false => `$$`
    continuation: String,
    in_container: bool,
    has_content: bool,
}

#[derive(Clone)]
struct CutPoint {
    offset: usize,
    visible: u32,
    fence: Option<OpenFence>,
    math: Option<OpenMath>,
}

fn remove_container_prefix(line: &str) -> &str {
    let mut s = line;
    for _ in 0..12 {
        let mut lead = 0;
        for b in s.bytes().take(3) {
            if b == b' ' {
                lead += 1;
            } else {
                break;
            }
        }
        let after_spaces = &s[lead..];
        if let Some(rest) = after_spaces.strip_prefix('>') {
            s = rest.strip_prefix(' ').unwrap_or(rest);
            continue;
        }
        if let Some(rest) = strip_list_marker_prefix(after_spaces) {
            s = rest;
            continue;
        }
        break;
    }
    s
}

fn strip_list_marker_prefix(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    let after_marker = if matches!(bytes[0], b'-' | b'+' | b'*') {
        1
    } else if bytes[0].is_ascii_digit() {
        let mut i = 0;
        while i < bytes.len() && i < 9 && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i < bytes.len() && matches!(bytes[i], b'.' | b')') {
            i + 1
        } else {
            return None;
        }
    } else {
        return None;
    };
    let mut j = after_marker;
    while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
        j += 1;
    }
    if j > after_marker {
        Some(&s[j..])
    } else {
        None
    }
}

fn fence_run(line: &str) -> Option<(FenceMarker, &str)> {
    let rest = remove_container_prefix(line);
    let first = rest.chars().next()?;
    if first != '`' && first != '~' {
        return None;
    }
    let size = rest.bytes().take_while(|&b| b == first as u8).count();
    if size < 3 {
        return None;
    }
    let info = &rest[size..];
    if first == '`' && info.contains('`') {
        return None;
    }
    Some((FenceMarker { ch: first, size }, info))
}

fn closes_fence(line: &str, ch: char, size: usize) -> bool {
    let rest = remove_container_prefix(line);
    let run = rest.bytes().take_while(|&b| b == ch as u8).count();
    run >= size && rest[run..].bytes().all(|b| b == b' ' || b == b'\t')
}

fn is_wide_table_delimiter(s: &str) -> bool {
    let trimmed = s.trim();
    if !trimmed.contains('|') {
        return false;
    }
    let inner = trimmed.strip_prefix('|').unwrap_or(trimmed);
    let inner = inner.strip_suffix('|').unwrap_or(inner);
    let parts: Vec<&str> = inner.split('|').collect();
    if parts.len() < 2 {
        return false;
    }
    parts.iter().all(|cell| is_dash_cell(cell.trim(), 3))
}

fn is_table_delimiter(s: &str) -> bool {
    let trimmed = s.trim();
    if !trimmed.contains('|') {
        return false;
    }
    let has_both = trimmed.starts_with('|') && trimmed.ends_with('|');
    let inner = trimmed.strip_prefix('|').unwrap_or(trimmed);
    let inner = inner.strip_suffix('|').unwrap_or(inner);
    let parts: Vec<&str> = inner.split('|').collect();
    if parts.len() == 1 && !has_both {
        return false;
    }
    !parts.is_empty() && parts.iter().all(|cell| is_dash_cell(cell.trim(), 1))
}

fn is_dash_cell(cell: &str, min_dashes: usize) -> bool {
    if cell.is_empty() {
        return false;
    }
    let s = cell.strip_prefix(':').unwrap_or(cell);
    let s = s.strip_suffix(':').unwrap_or(s);
    s.len() >= min_dashes && s.bytes().all(|b| b == b'-')
}

fn is_setext_underline(s: &str) -> bool {
    let lead = s.bytes().take(3).take_while(|&b| b == b' ').count();
    let rest = &s[lead..];
    let first = match rest.bytes().next() {
        Some(b'=') => b'=',
        Some(b'-') => b'-',
        _ => return false,
    };
    let run = rest.bytes().take_while(|&b| b == first).count();
    run > 0 && rest[run..].bytes().all(|b| b == b' ' || b == b'\t')
}

fn is_atx_heading(s: &str) -> bool {
    let hashes = s.bytes().take_while(|&b| b == b'#').count();
    if !(1..=6).contains(&hashes) {
        return false;
    }
    matches!(s.as_bytes().get(hashes), None | Some(b' ') | Some(b'\t'))
}

fn is_structural_container_start(line: &str) -> bool {
    let b = line.as_bytes();
    if b.is_empty() {
        return false;
    }
    if matches!(b[0], b' ' | b'\t' | b'>') {
        return true;
    }
    if matches!(b[0], b'-' | b'+' | b'*') {
        return matches!(b.get(1), None | Some(b' ') | Some(b'\t'));
    }
    if b[0].is_ascii_digit() {
        let mut i = 0;
        while i < b.len() && i < 9 && b[i].is_ascii_digit() {
            i += 1;
        }
        if i < b.len() && matches!(b[i], b'.' | b')') {
            return matches!(b.get(i + 1), None | Some(b' ') | Some(b'\t'));
        }
    }
    false
}

fn is_diagram_or_math_fence(token: &str) -> bool {
    matches!(
        token.to_ascii_lowercase().as_str(),
        "mermaid" | "mmd" | "math" | "latex" | "tex"
    )
}

fn is_blank(s: &str) -> bool {
    s.bytes().all(|b| b == b' ' || b == b'\t')
}

fn is_escaped_at(s: &str, byte_idx: usize) -> bool {
    let bytes = s.as_bytes();
    let mut slashes = 0usize;
    let mut i = byte_idx;
    while i > 0 && bytes[i - 1] == b'\\' {
        slashes += 1;
        i -= 1;
    }
    slashes % 2 == 1
}

fn has_unescaped_close_bracket_math(s: &str) -> bool {
    let bytes = s.as_bytes();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'\\' && bytes[i + 1] == b']' && !is_escaped_at(s, i) {
            return true;
        }
        i += 1;
    }
    false
}

fn split_container(line: &str) -> (&str, String, bool, bool) {
    let rest = remove_container_prefix(line);
    let prefix = &line[..line.len() - rest.len()];
    let in_container = prefix
        .bytes()
        .any(|b| matches!(b, b'>' | b'*' | b'+' | b'-' | b'.' | b'0'..=b'9'));
    let continuation = if in_container {
        replace_list_markers_with_spaces(prefix)
    } else {
        String::new()
    };
    let in_quote = in_container && prefix.contains('>');
    (rest, continuation, in_container, in_quote)
}

fn replace_list_markers_with_spaces(prefix: &str) -> String {
    let bytes = prefix.as_bytes();
    let mut out = String::with_capacity(prefix.len());
    let mut i = 0;
    while i < bytes.len() {
        if matches!(bytes[i], b'-' | b'+' | b'*')
            && matches!(bytes.get(i + 1), Some(b' ') | Some(b'\t'))
        {
            out.push(' ');
            i += 1;
            continue;
        }
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && i - start < 9 && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i < bytes.len()
                && matches!(bytes[i], b'.' | b')')
                && matches!(bytes.get(i + 1), Some(b' ') | Some(b'\t'))
            {
                i += 1;
                for _ in start..i {
                    out.push(' ');
                }
                continue;
            }
            out.push_str(&prefix[start..i]);
            continue;
        }
        let ch = prefix[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn count_visible(s: &str) -> u32 {
    s.chars().filter(|c| !c.is_whitespace()).count() as u32
}

/// Returns true when the answer contains a GFM table or a code line wider than 60 characters.
pub fn prefers_wide(markdown: &str) -> bool {
    let normalized = markdown.replace("\r\n", "\n").replace('\r', "\n");
    let mut fence: Option<FenceMarker> = None;
    for raw_line in normalized.split('\n') {
        if let Some(f) = fence {
            if closes_fence(raw_line, f.ch, f.size) {
                fence = None;
                continue;
            }
            if raw_line.encode_utf16().count() > NARROW_CODE_CHARS {
                return true;
            }
            continue;
        }
        if let Some((m, _)) = fence_run(raw_line) {
            fence = Some(m);
            continue;
        }
        if is_wide_table_delimiter(remove_container_prefix(raw_line)) {
            return true;
        }
    }
    false
}

fn intra_line_cut(text: &str, line_start: usize, limit_offset: usize, in_raw_block: bool) -> usize {
    if limit_offset <= line_start || in_raw_block {
        return limit_offset;
    }
    let slice = &text[line_start..limit_offset];
    let u16_len: usize = slice.chars().map(|c| c.len_utf16()).sum();
    let min_keep_u16 = (u16_len * 7 / 10).max(u16_len.saturating_sub(400));

    let mut code_ticks: Option<usize> = None;
    let mut bracket_depth: usize = 0;
    let mut link_paren_depth: usize = 0;
    let mut open_span_start: Option<(usize, usize)> = None; // (byte_offset, u16_rel)
    let mut last_sentence: Option<usize> = None;
    let mut last_word: Option<usize> = None;
    let mut last_safe: Option<usize> = None;

    let bytes = text.as_bytes();
    let mut i = line_start;
    let mut u16_rel = 0usize;
    let mut prev_ch: Option<char> = None;

    while i < limit_offset {
        let ch = text[i..limit_offset].chars().next().unwrap();
        let next = i + ch.len_utf8();
        let next_u16 = u16_rel + ch.len_utf16();

        if let Some(ticks) = code_ticks {
            if ch == '`' {
                let run = bytes[i..limit_offset]
                    .iter()
                    .take_while(|&&b| b == b'`')
                    .count();
                if run == ticks {
                    code_ticks = None;
                    if bracket_depth == 0 && link_paren_depth == 0 {
                        open_span_start = None;
                    }
                }
                i += run;
                u16_rel += run;
                prev_ch = Some('`');
                continue;
            }
            i = next;
            u16_rel = next_u16;
            prev_ch = Some(ch);
            continue;
        }

        if ch == '\\' && next < limit_offset {
            let esc = text[next..limit_offset].chars().next().unwrap();
            i = next + esc.len_utf8();
            u16_rel = next_u16 + esc.len_utf16();
            if open_span_start.is_none() && u16_rel >= min_keep_u16 {
                last_safe = Some(i);
            }
            prev_ch = Some(esc);
            continue;
        }

        if ch == '`' {
            let run = bytes[i..limit_offset]
                .iter()
                .take_while(|&&b| b == b'`')
                .count();
            code_ticks = Some(run);
            if open_span_start.is_none() {
                open_span_start = Some((i, u16_rel));
            }
            i += run;
            u16_rel += run;
            prev_ch = Some('`');
            continue;
        }

        if ch == '[' && link_paren_depth == 0 {
            if open_span_start.is_none() {
                open_span_start = Some((i, u16_rel));
            }
            bracket_depth += 1;
            i = next;
            u16_rel = next_u16;
            prev_ch = Some(ch);
            continue;
        }

        if ch == ']' && bracket_depth > 0 && link_paren_depth == 0 {
            bracket_depth -= 1;
            if bracket_depth == 0 {
                if bytes.get(next) == Some(&b'(') && next < limit_offset {
                    link_paren_depth = 1;
                    i = next + 1;
                    u16_rel = next_u16 + 1;
                    prev_ch = Some('(');
                    continue;
                }
                open_span_start = None;
            }
            i = next;
            u16_rel = next_u16;
            if open_span_start.is_none() && u16_rel >= min_keep_u16 {
                last_safe = Some(i);
            }
            prev_ch = Some(ch);
            continue;
        }

        if link_paren_depth > 0 {
            if ch == '(' {
                link_paren_depth += 1;
            } else if ch == ')' {
                link_paren_depth -= 1;
                if link_paren_depth == 0 {
                    open_span_start = None;
                }
            }
            i = next;
            u16_rel = next_u16;
            if open_span_start.is_none() && u16_rel >= min_keep_u16 {
                last_safe = Some(i);
            }
            prev_ch = Some(ch);
            continue;
        }

        if open_span_start.is_none() && next_u16 >= min_keep_u16 {
            last_safe = Some(next);
            let next_ch = if next < limit_offset {
                text[next..limit_offset].chars().next()
            } else {
                None
            };
            if matches!(ch, '。' | '！' | '？' | '；') {
                last_sentence = Some(next);
            } else if matches!(ch, '.' | '!' | '?')
                && next_ch.map_or(true, |nc| nc.is_whitespace() || (nc as u32) >= 0x2E80)
                && !(ch == '.'
                    && prev_ch.map_or(false, |p| p.is_ascii_digit())
                    && next_ch.map_or(false, |n| n.is_ascii_digit()))
            {
                last_sentence = Some(next);
            } else if ch.is_whitespace() {
                last_word = Some(i);
            } else if matches!(ch, '，' | '、' | '：')
                || (matches!(ch, ',' | ';')
                    && next_ch.map_or(true, |nc| nc.is_whitespace() || (nc as u32) >= 0x2E80))
            {
                last_word = Some(next);
            }
        }

        prev_ch = Some(ch);
        i = next;
        u16_rel = next_u16;
    }

    last_sentence
        .or(last_word)
        .or_else(|| {
            open_span_start
                .filter(|&(_, rel)| rel >= min_keep_u16)
                .map(|(byte_off, _)| byte_off)
        })
        .or(last_safe)
        .unwrap_or(limit_offset)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TableState {
    None,
    Header,
    Delimiter,
    Body,
}

/// Cuts Markdown cleanly at structural block boundaries within `max_visible` non-whitespace
/// Unicode code points and `max_raw` UTF-16 code units, auto-closing any open fence or math block.
pub fn excerpt_markdown(text: &str, max_visible: u32, max_raw: u32) -> ExcerptResult {
    let max_vis = if max_visible == 0 {
        DEFAULT_MAX_VISIBLE_CHARS
    } else {
        max_visible
    };
    let max_r = if max_raw == 0 {
        DEFAULT_MAX_RAW_CHARS
    } else {
        max_raw
    };
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let normalized = normalized.trim();
    if normalized.is_empty() {
        return ExcerptResult {
            source: String::new(),
            total: None,
            prefers_wide: false,
        };
    }

    let wide = prefers_wide(normalized);

    let mut total_visible: u32 = 0;
    let mut raw_u16: u32 = 0;
    let mut limit_offset = normalized.len();
    let mut budget_visible: u32 = 0;
    let mut exceeded = false;

    for (byte_idx, ch) in normalized.char_indices() {
        let next_visible = if ch.is_whitespace() {
            total_visible
        } else {
            total_visible + 1
        };
        let next_u16 = raw_u16 + ch.len_utf16() as u32;
        if !exceeded && (next_visible > max_vis || next_u16 > max_r) {
            limit_offset = byte_idx;
            budget_visible = total_visible;
            exceeded = true;
        }
        total_visible = next_visible;
        raw_u16 = next_u16;
    }

    if !exceeded {
        return ExcerptResult {
            source: normalized.to_string(),
            total: None,
            prefers_wide: wide,
        };
    }

    let mut tier4: Option<CutPoint> = None;
    let mut tier3: Option<CutPoint> = None;
    let mut tier2: Option<CutPoint> = None;
    let mut tier1: Option<CutPoint> = None;
    let mut fence: Option<OpenFence> = None;
    let mut math: Option<OpenMath> = None;
    let mut table_state = TableState::None;
    let mut last_completable: Option<(usize, u32, bool)> = None;
    let mut prev_was_non_blank = false;
    let mut visible_so_far: u32 = 0;
    let mut overflow_line_start: Option<usize> = None;
    let mut overflow_fence: Option<OpenFence> = None;
    let mut overflow_math: Option<OpenMath> = None;
    let mut overflow_in_raw = false;

    let mut offset = 0usize;
    while offset < limit_offset {
        let newline = normalized[offset..].find('\n').map(|n| offset + n);
        let line_end = newline.unwrap_or(normalized.len());
        if line_end > limit_offset {
            overflow_line_start = Some(offset);
            overflow_fence = fence.clone();
            overflow_math = math.clone();
            overflow_in_raw = fence.is_some() || math.is_some();
            break;
        }

        let raw_line = &normalized[offset..line_end];
        visible_so_far += count_visible(raw_line);

        if let Some(mut open_f) = fence.take() {
            let closed = if open_f.in_container {
                (open_f.in_quote && is_blank(raw_line))
                    || closes_fence(raw_line, open_f.ch, open_f.size)
            } else {
                let lead = raw_line.bytes().take(3).take_while(|&b| b == b' ').count();
                let r = &raw_line[lead..];
                let run = r.bytes().take_while(|&b| b == open_f.ch as u8).count();
                run >= open_f.size && r[run..].bytes().all(|b| b == b' ' || b == b'\t')
            };
            if closed {
                if !open_f.atomic || !raw_line.trim().is_empty() {
                    tier2 = Some(CutPoint {
                        offset: line_end,
                        visible: visible_so_far,
                        fence: None,
                        math: None,
                    });
                    last_completable = Some((line_end, visible_so_far, false));
                }
                prev_was_non_blank = !raw_line.trim().is_empty();
                offset = line_end.saturating_add(1);
                continue;
            }
            if !raw_line.trim().is_empty() {
                open_f.has_content = true;
                let pt = CutPoint {
                    offset: line_end,
                    visible: visible_so_far,
                    fence: Some(open_f.clone()),
                    math: None,
                };
                if open_f.atomic {
                    tier1 = Some(pt);
                } else {
                    tier2 = Some(pt);
                }
            }
            fence = Some(open_f);
            last_completable = None;
            prev_was_non_blank = !raw_line.trim().is_empty();
            offset = line_end.saturating_add(1);
            continue;
        }

        if let Some(mut open_m) = math.take() {
            let target = if open_m.in_container {
                remove_container_prefix(raw_line)
            } else {
                raw_line
            };
            let trimmed_end = target.trim_end();
            let closed = if !open_m.is_bracket {
                target.trim() == "$$"
                    || (trimmed_end.ends_with("$$")
                        && !is_escaped_at(trimmed_end, trimmed_end.len() - 2))
            } else {
                has_unescaped_close_bracket_math(target)
            };
            if closed {
                tier2 = Some(CutPoint {
                    offset: line_end,
                    visible: visible_so_far,
                    fence: None,
                    math: None,
                });
                last_completable = Some((line_end, visible_so_far, false));
            } else {
                if !target.trim().is_empty() {
                    open_m.has_content = true;
                    tier1 = Some(CutPoint {
                        offset: line_end,
                        visible: visible_so_far,
                        fence: None,
                        math: Some(open_m.clone()),
                    });
                }
                math = Some(open_m);
                last_completable = None;
            }
            prev_was_non_blank = !raw_line.trim().is_empty();
            offset = line_end.saturating_add(1);
            continue;
        }

        if is_blank(raw_line) {
            table_state = TableState::None;
            prev_was_non_blank = false;
            if let Some((lc_off, lc_vis, lc_cont)) = last_completable.take() {
                let mut peek_off = line_end.saturating_add(1);
                while peek_off < normalized.len() {
                    let peek_end = normalized[peek_off..]
                        .find('\n')
                        .map(|n| peek_off + n)
                        .unwrap_or(normalized.len());
                    let peek_line = &normalized[peek_off..peek_end];
                    if is_blank(peek_line) {
                        peek_off = peek_end.saturating_add(1);
                        continue;
                    }
                    let cp = CutPoint {
                        offset: lc_off,
                        visible: lc_vis,
                        fence: None,
                        math: None,
                    };
                    if !lc_cont && !is_structural_container_start(peek_line) {
                        tier4 = Some(cp);
                    } else {
                        tier3 = Some(cp);
                    }
                    break;
                }
            }
            offset = line_end.saturating_add(1);
            continue;
        }

        let next_start = line_end.saturating_add(1);
        let next_raw = if next_start <= normalized.len() {
            let next_end = normalized[next_start..]
                .find('\n')
                .map(|n| next_start + n)
                .unwrap_or(normalized.len());
            Some(&normalized[next_start..next_end])
        } else {
            None
        };

        if table_state == TableState::Header {
            let next_continues = next_raw.map_or(false, |nr| {
                remove_container_prefix(nr).contains('|') && !nr.trim().is_empty()
            });
            if next_continues {
                table_state = TableState::Delimiter;
                last_completable = None;
            } else {
                table_state = TableState::Body;
                tier2 = Some(CutPoint {
                    offset: line_end,
                    visible: visible_so_far,
                    fence: None,
                    math: None,
                });
                last_completable = Some((line_end, visible_so_far, false));
            }
            prev_was_non_blank = true;
            offset = line_end.saturating_add(1);
            continue;
        }

        let (rest, continuation, in_container, in_quote) = split_container(raw_line);

        if in_quote && is_blank(rest) {
            table_state = TableState::None;
            prev_was_non_blank = false;
            if let Some((lc_off, lc_vis, _)) = last_completable.take() {
                tier3 = Some(CutPoint {
                    offset: lc_off,
                    visible: lc_vis,
                    fence: None,
                    math: None,
                });
            }
            offset = line_end.saturating_add(1);
            continue;
        }

        if matches!(table_state, TableState::Delimiter | TableState::Body) {
            if fence_run(raw_line).is_none()
                && !is_atx_heading(rest)
                && !in_quote
                && rest.contains('|')
            {
                table_state = TableState::Body;
                tier2 = Some(CutPoint {
                    offset: line_end,
                    visible: visible_so_far,
                    fence: None,
                    math: None,
                });
                last_completable = Some((line_end, visible_so_far, in_container));
                prev_was_non_blank = true;
                offset = line_end.saturating_add(1);
                continue;
            }
            table_state = TableState::None;
        }

        if let Some((m, info)) = fence_run(raw_line) {
            let token = info
                .trim()
                .split(|c: char| c.is_whitespace() || c == ':' || c == ',')
                .next()
                .unwrap_or("");
            fence = Some(OpenFence {
                ch: m.ch,
                size: m.size,
                continuation,
                in_container,
                in_quote,
                atomic: is_diagram_or_math_fence(token),
                has_content: false,
            });
            last_completable = None;
            prev_was_non_blank = true;
            offset = line_end.saturating_add(1);
            continue;
        }

        if let Some(tail) = rest.strip_prefix("$$") {
            let inline_close = tail.find("$$");
            if inline_close.map_or(true, |idx| is_escaped_at(tail, idx)) {
                math = Some(OpenMath {
                    is_bracket: false,
                    continuation,
                    in_container,
                    has_content: !tail.trim().is_empty(),
                });
                last_completable = None;
            } else {
                tier2 = Some(CutPoint {
                    offset: line_end,
                    visible: visible_so_far,
                    fence: None,
                    math: None,
                });
                last_completable = Some((line_end, visible_so_far, in_container));
            }
            prev_was_non_blank = true;
            offset = line_end.saturating_add(1);
            continue;
        }

        if let Some(tail) = rest.strip_prefix("\\[") {
            if !has_unescaped_close_bracket_math(tail) {
                math = Some(OpenMath {
                    is_bracket: true,
                    continuation,
                    in_container,
                    has_content: !tail.trim().is_empty(),
                });
                last_completable = None;
            } else {
                tier2 = Some(CutPoint {
                    offset: line_end,
                    visible: visible_so_far,
                    fence: None,
                    math: None,
                });
                last_completable = Some((line_end, visible_so_far, in_container));
            }
            prev_was_non_blank = true;
            offset = line_end.saturating_add(1);
            continue;
        }

        if next_raw.map_or(false, |nr| {
            rest.contains('|') && is_table_delimiter(remove_container_prefix(nr))
        }) {
            table_state = TableState::Header;
            last_completable = None;
            prev_was_non_blank = true;
            offset = line_end.saturating_add(1);
            continue;
        }

        let is_setext_base = next_raw.map_or(false, |nr| {
            is_setext_underline(remove_container_prefix(nr))
                && !in_container
                && !is_atx_heading(rest)
                && !in_quote
        });
        let is_heading = is_atx_heading(rest)
            || is_setext_base
            || (prev_was_non_blank && !in_container && is_setext_underline(rest));

        if !is_heading {
            tier2 = Some(CutPoint {
                offset: line_end,
                visible: visible_so_far,
                fence: None,
                math: None,
            });
            last_completable = Some((line_end, visible_so_far, in_container));
        } else {
            last_completable = None;
        }

        prev_was_non_blank = true;
        offset = line_end.saturating_add(1);
    }

    let bv = budget_visible as f64;
    let block_cut = match (&tier3, &tier4) {
        (Some(t3), t4)
            if t4.as_ref().map_or(true, |x| t3.visible > x.visible)
                && (t3.visible as f64) >= bv * 0.65 =>
        {
            Some(t3.clone())
        }
        _ => tier4.clone(),
    };
    let overflow_atomic =
        overflow_fence.as_ref().map_or(false, |f| f.atomic) || overflow_math.is_some();

    let mut chosen: Option<CutPoint> = None;
    if let Some(t4) = &tier4 {
        if (t4.visible as f64) >= bv * 0.75 {
            chosen = Some(t4.clone());
        }
    }
    if chosen.is_none() {
        if let Some(t3) = &tier3 {
            if (t3.visible as f64) >= bv * 0.65
                && tier4.as_ref().map_or(true, |x| t3.visible > x.visible)
            {
                chosen = Some(t3.clone());
            }
        }
    }
    if chosen.is_none() {
        if let Some(t2) = &tier2 {
            if (t2.visible as f64) >= bv * 0.40
                && block_cut.as_ref().map_or(true, |bc| t2.visible > bc.visible)
            {
                chosen = Some(t2.clone());
            }
        }
    }
    if chosen.is_none()
        && !overflow_atomic
        && tier2.as_ref().map_or(true, |t2| (t2.visible as f64) < bv * 0.40)
    {
        if let Some(ol_start) = overflow_line_start {
            if limit_offset > ol_start {
                let cut_off = intra_line_cut(normalized, ol_start, limit_offset, overflow_in_raw);
                if cut_off > ol_start {
                    chosen = Some(CutPoint {
                        offset: cut_off,
                        visible: budget_visible,
                        fence: overflow_fence.clone(),
                        math: None,
                    });
                }
            }
        }
    }

    let chosen = chosen.unwrap_or_else(|| {
        if let Some(bc) = &block_cut {
            if (bc.visible as f64) >= bv * 0.15 {
                return bc.clone();
            }
        }
        if let Some(t2) = &tier2 {
            if (t2.visible as f64) >= bv * 0.15 {
                return t2.clone();
            }
        }
        if let Some(t1) = &tier1 {
            if (t1.visible as f64) >= bv * 0.15 {
                return t1.clone();
            }
        }
        if let Some(ol_start) = overflow_line_start {
            if limit_offset > ol_start {
                let cut_off = intra_line_cut(normalized, ol_start, limit_offset, overflow_in_raw);
                return CutPoint {
                    offset: cut_off,
                    visible: budget_visible,
                    fence: overflow_fence.clone(),
                    math: overflow_math.clone(),
                };
            }
        }
        block_cut
            .or(tier2)
            .or(tier1)
            .unwrap_or(CutPoint {
                offset: limit_offset,
                visible: budget_visible,
                fence: None,
                math: None,
            })
    });

    let mut source = normalized[..chosen.offset].trim_end().to_string();
    if let Some(f) = chosen.fence {
        source.push('\n');
        source.push_str(&f.continuation);
        for _ in 0..f.size {
            source.push(f.ch);
        }
    } else if let Some(m) = chosen.math {
        source.push('\n');
        source.push_str(&m.continuation);
        source.push_str(if m.is_bracket { "\\]" } else { "$$" });
    }

    let rounded = (((total_visible as f64) / 100.0).round() as u32) * 100;
    ExcerptResult {
        source,
        total: Some(rounded.max(100)),
        prefers_wide: wide,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_short_document_untouched() {
        let res = excerpt_markdown("Hello world\n\nSecond paragraph.", 12_000, 48_000);
        assert_eq!(res.total, None);
        assert_eq!(res.source, "Hello world\n\nSecond paragraph.");
        assert!(!res.prefers_wide);
    }

    #[test]
    fn closes_open_fence_and_preserves_quote_prefix() {
        let mut s = String::from("> ```ts\n");
        for i in 0..80 {
            s.push_str(&format!("> const line{i} = \"abcdefghijklmnopqrstuvwxyz\";\n"));
        }
        s.push_str("> ```\n");
        let res = excerpt_markdown(&s, 200, 10_000);
        assert!(res.total.is_some());
        assert!(res.source.ends_with("\n> ```"), "got: {}", res.source);
    }

    #[test]
    fn prefers_wide_for_tables_and_long_code() {
        assert!(prefers_wide("| A | B |\n| --- | --- |\n| 1 | 2 |"));
        let long_code = format!("```ts\n{}\n```", "x".repeat(65));
        assert!(prefers_wide(&long_code));
    }
}
