//! Declarative rich-content directive parser (`:::details`, `<details>`, `:::tabs`,
//! `:::callout`, standalone artifact protocol lines, `metrics`/`steps`/`artifact`
//! fenced blocks, leading user quote chips, and inline external citations).

use crate::file_access::{
    normalize_visualization_value, parse_visualization_ref_line, VisualizationRef,
};
use crate::ir::{utf16_len, CalloutTone, MetricItem, MetricTone, StepStatus};
use crate::preprocess::{closes_fence, fence_run};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Segment {
    Markdown {
        text: String,
        src_utf16_start: u32,
    },
    Details {
        open_default: bool,
        summary: String,
        body: String,
        src_utf16_start: u32,
        src_utf16_end: u32,
    },
    Tabs {
        tabs: Vec<(String, String)>,
        src_utf16_start: u32,
        src_utf16_end: u32,
    },
    CalloutDirective {
        tone: CalloutTone,
        title: String,
        body: String,
        src_utf16_start: u32,
        src_utf16_end: u32,
    },
    ArtifactLine {
        reference: VisualizationRef,
        src_utf16_start: u32,
        src_utf16_end: u32,
    },
}

struct LineSpan<'a> {
    raw: &'a str,
    line: &'a str,
    u16_start: u32,
    u16_end: u32,
}

/// Splits top-level rich directives and standalone visualization artifact lines out
/// of Markdown while respecting fenced code blocks and recursion `depth < 2`.
/// Unclosed streaming directives degrade safely without dropping content or panicking.
pub fn split_top_level_segments(md: &str, extract_artifacts: bool, depth: u8) -> Vec<Segment> {
    if md.is_empty() {
        return Vec::new();
    }
    if depth >= 2 {
        return vec![Segment::Markdown {
            text: md.to_string(),
            src_utf16_start: 0,
        }];
    }

    let spans = build_line_spans(md);
    let mut out: Vec<Segment> = Vec::new();
    let mut md_buf = String::new();
    let mut md_start: Option<u32> = None;
    let mut fence: Option<(char, usize)> = None;
    let mut i = 0;

    while i < spans.len() {
        let sp = &spans[i];
        if let Some((fch, fsize)) = fence {
            if closes_fence(sp.line, fch, fsize) {
                fence = None;
            }
            push_md_line(&mut md_buf, &mut md_start, sp);
            i += 1;
            continue;
        }
        if let Some((fch, fsize, _)) = fence_run(sp.line) {
            fence = Some((fch, fsize));
            push_md_line(&mut md_buf, &mut md_start, sp);
            i += 1;
            continue;
        }

        // 1. Standalone visualization artifact line (`\u{E200}visualize\u{E202}{...}\u{E201}`).
        if extract_artifacts {
            if let Some(reference) = parse_visualization_ref_line(sp.line) {
                flush_md(&mut out, &mut md_buf, &mut md_start);
                out.push(Segment::ArtifactLine {
                    reference,
                    src_utf16_start: sp.u16_start,
                    src_utf16_end: sp.u16_end,
                });
                i += 1;
                continue;
            }
        }

        let trimmed = strip_up_to_3_spaces(sp.line);

        // 2. `:::details[summary]` / `:::details summary` ... `:::`
        if let Some((open_default, summary)) = parse_details_directive_header(trimmed) {
            let (body, end_idx) = collect_colon_block(&spans, i + 1);
            flush_md(&mut out, &mut md_buf, &mut md_start);
            out.push(Segment::Details {
                open_default,
                summary,
                body,
                src_utf16_start: sp.u16_start,
                src_utf16_end: spans[end_idx].u16_end,
            });
            i = end_idx + 1;
            continue;
        }

        // 3. `<details>` / `<details open>` + `<summary>...</summary>` ... `</details>`
        if let Some((open_default, after_open)) = parse_html_details_open(trimmed) {
            if let Some((summary, body, end_idx)) = collect_html_details(&spans, i, after_open) {
                flush_md(&mut out, &mut md_buf, &mut md_start);
                out.push(Segment::Details {
                    open_default,
                    summary,
                    body,
                    src_utf16_start: sp.u16_start,
                    src_utf16_end: spans[end_idx].u16_end,
                });
                i = end_idx + 1;
                continue;
            }
        }

        // 4. `:::tabs` + inner `:::tab[label]` ... `:::`
        if is_tabs_directive_header(trimmed) {
            if let Some((tabs, end_idx)) = collect_tabs_block(&spans, i + 1) {
                flush_md(&mut out, &mut md_buf, &mut md_start);
                out.push(Segment::Tabs {
                    tabs,
                    src_utf16_start: sp.u16_start,
                    src_utf16_end: spans[end_idx].u16_end,
                });
                i = end_idx + 1;
                continue;
            }
        }

        // 5. `:::callout[tone] title` ... `:::`
        if let Some((tone, title)) = parse_callout_directive_header(trimmed) {
            let (body, end_idx) = collect_colon_block(&spans, i + 1);
            flush_md(&mut out, &mut md_buf, &mut md_start);
            out.push(Segment::CalloutDirective {
                tone,
                title,
                body,
                src_utf16_start: sp.u16_start,
                src_utf16_end: spans[end_idx].u16_end,
            });
            i = end_idx + 1;
            continue;
        }

        push_md_line(&mut md_buf, &mut md_start, sp);
        i += 1;
    }

    flush_md(&mut out, &mut md_buf, &mut md_start);
    out
}

/// Parses a `metrics` code fence body from JSON (`{ title?, items: [...] }` or `[...]`)
/// or concise line syntax (`title: ...`, `label | value | delta | tone`, `label: value`).
pub fn parse_metrics_fence(body: &str) -> Option<(String, Vec<MetricItem>)> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
            if let Some(parsed) = parse_metrics_json(&val) {
                return Some(parsed);
            }
        }
    }

    let mut title = String::new();
    let mut items: Vec<MetricItem> = Vec::new();
    for raw in trimmed.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if !line.contains('|') && title.is_empty() {
            if let Some(rest) = strip_prefix_ci(line, "title:") {
                title = rest.trim().to_string();
                continue;
            }
        }
        if line.contains('|') {
            let parts: Vec<&str> = line.split('|').map(str::trim).collect();
            if parts.len() >= 2 && !parts[0].is_empty() && !parts[1].is_empty() {
                let (delta, tone) = match parts.len() {
                    2 => (String::new(), MetricTone::Neutral),
                    3 => {
                        if let Some(t) = parse_exact_metric_tone(parts[2]) {
                            (String::new(), t)
                        } else {
                            (parts[2].to_string(), MetricTone::Neutral)
                        }
                    }
                    _ => (parts[2].to_string(), parse_metric_tone(parts[3])),
                };
                items.push(MetricItem {
                    label: parts[0].to_string(),
                    value: parts[1].to_string(),
                    delta,
                    tone,
                });
            }
            continue;
        }
        let colon = line.find(':').or_else(|| line.find('：'));
        if let Some(pos) = colon {
            let sep_len = line[pos..].chars().next().map_or(1, char::len_utf8);
            let label = line[..pos].trim();
            let value = line[pos + sep_len..].trim();
            if !label.is_empty() && !value.is_empty() {
                items.push(MetricItem {
                    label: label.to_string(),
                    value: value.to_string(),
                    delta: String::new(),
                    tone: MetricTone::Neutral,
                });
            }
        }
    }

    if items.is_empty() {
        None
    } else {
        Some((title, items))
    }
}

/// Parses a `steps` code fence body from JSON (`[{ status?, title, detail? }]`)
/// or concise line syntax (`[done|active|pending|error] title :: detail` or `1. title :: detail`).
pub fn parse_steps_fence(body: &str) -> Option<Vec<(StepStatus, String, String)>> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.starts_with('[') || trimmed.starts_with('{') {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
            if let Some(parsed) = parse_steps_json(&val) {
                return Some(parsed);
            }
        }
    }

    let mut steps: Vec<(StepStatus, String, String)> = Vec::new();
    for raw in trimmed.lines() {
        let mut line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        line = strip_step_list_prefix(line);

        let mut status = StepStatus::Pending;
        if let Some(after_open) = line.strip_prefix('[') {
            if let Some(close) = after_open.find(']') {
                let tag = after_open[..close].trim();
                if let Some(st) = parse_exact_step_status(tag) {
                    status = st;
                    line = after_open[close + 1..].trim_start();
                }
            }
        }

        let (title, detail) = match line.split_once("::") {
            Some((t, d)) => (t.trim(), d.trim()),
            None => (line.trim(), ""),
        };
        if !title.is_empty() {
            steps.push((status, title.to_string(), detail.to_string()));
        }
    }

    if steps.is_empty() {
        None
    } else {
        Some(steps)
    }
}

/// Parses an `artifact` code fence JSON body via `file_access::normalize_visualization_value`.
pub fn parse_artifact_fence(body: &str) -> Option<VisualizationRef> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    let val: serde_json::Value = serde_json::from_str(trimmed).ok()?;
    normalize_visualization_value(&val)
}

/// Extracts a leading contiguous `>` blockquote from a user message for `QuoteChip` rendering.
/// Returns `Some((quote_body, rest_of_message))` when a non-empty leading quote is present.
pub fn extract_leading_user_quote(md: &str) -> Option<(String, String)> {
    let mut offset = 0;
    let mut lines = md.split('\n').peekable();

    while let Some(&raw) = lines.peek() {
        if raw.trim().is_empty() {
            offset += raw.len() + 1;
            lines.next();
        } else {
            break;
        }
    }

    let mut quote_lines: Vec<&str> = Vec::new();
    while let Some(&raw) = lines.peek() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let stripped = strip_up_to_3_spaces(line);
        if let Some(after_gt) = stripped.strip_prefix('>') {
            let content = after_gt.strip_prefix(' ').unwrap_or(after_gt);
            quote_lines.push(content);
            offset += raw.len() + 1;
            lines.next();
        } else {
            break;
        }
    }

    if quote_lines.is_empty() {
        return None;
    }
    let quote_body = quote_lines.join("\n").trim().to_string();
    if quote_body.is_empty() {
        return None;
    }

    let rest_slice = if offset >= md.len() { "" } else { &md[offset..] };
    let mut rest_offset = 0;
    for raw in rest_slice.split('\n') {
        if raw.trim().is_empty() {
            rest_offset = (rest_offset + raw.len() + 1).min(rest_slice.len());
        } else {
            break;
        }
    }
    let rest = rest_slice[rest_offset..].to_string();
    Some((quote_body, rest))
}

/// Parses an inline explicit external source citation `[[^cite:id|label|url]]`
/// starting at byte 0 of `s`. Returns `(consumed_bytes, id, label, url)`.
pub fn parse_inline_citation(s: &str) -> Option<(usize, String, String, String)> {
    const PREFIX: &str = "[[^cite:";
    let after = s.strip_prefix(PREFIX)?;
    let close_rel = after.find("]]")?;
    let inner = &after[..close_rel];
    if inner.contains('\n') || inner.contains('\r') {
        return None;
    }
    let mut parts = inner.splitn(3, '|');
    let id = parts.next()?.trim();
    if id.is_empty() {
        return None;
    }
    let raw_label = parts.next().map(str::trim).unwrap_or("");
    let label = if raw_label.is_empty() { id } else { raw_label };
    let url = parts.next().map(str::trim).unwrap_or("");
    if url.chars().any(|c| c.is_whitespace() || (c as u32) < 0x20) {
        return None;
    }
    let consumed = PREFIX.len() + close_rel + 2;
    Some((consumed, id.to_string(), label.to_string(), url.to_string()))
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

fn build_line_spans(md: &str) -> Vec<LineSpan<'_>> {
    let mut spans = Vec::new();
    let mut u16_pos: u32 = 0;
    for raw in md.split('\n') {
        let len_u16 = utf16_len(raw);
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        spans.push(LineSpan {
            raw,
            line,
            u16_start: u16_pos,
            u16_end: u16_pos + len_u16,
        });
        u16_pos += len_u16 + 1;
    }
    spans
}

fn push_md_line(buf: &mut String, start: &mut Option<u32>, sp: &LineSpan<'_>) {
    if start.is_none() {
        *start = Some(sp.u16_start);
    } else {
        buf.push('\n');
    }
    buf.push_str(sp.raw);
}

fn flush_md(out: &mut Vec<Segment>, buf: &mut String, start: &mut Option<u32>) {
    if let Some(u16_start) = start.take() {
        out.push(Segment::Markdown {
            text: std::mem::take(buf),
            src_utf16_start: u16_start,
        });
    }
}

fn strip_up_to_3_spaces(s: &str) -> &str {
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() && i < 3 && b[i] == b' ' {
        i += 1;
    }
    &s[i..]
}

fn strip_prefix_ci<'a>(s: &'a str, prefix_lower: &str) -> Option<&'a str> {
    let pb = prefix_lower.as_bytes();
    if s.as_bytes()
        .get(..pb.len())
        .is_some_and(|b| b.eq_ignore_ascii_case(pb))
    {
        Some(&s[pb.len()..])
    } else {
        None
    }
}

fn is_colon_closer(trimmed: &str) -> bool {
    let b = trimmed.as_bytes();
    let mut colons = 0;
    while colons < b.len() && b[colons] == b':' {
        colons += 1;
    }
    colons >= 3 && b[colons..].iter().all(|&c| c == b' ' || c == b'\t')
}

fn is_colon_opener(trimmed: &str) -> bool {
    let b = trimmed.as_bytes();
    let mut colons = 0;
    while colons < b.len() && b[colons] == b':' {
        colons += 1;
    }
    colons >= 3 && b.get(colons).is_some_and(|c| c.is_ascii_alphabetic())
}

fn parse_details_directive_header(trimmed: &str) -> Option<(bool, String)> {
    let rest = strip_prefix_ci(trimmed, ":::details")?;
    let mut open_default = false;
    let mut s = rest;

    if let Some(after_brace) = s.strip_prefix('{') {
        let close = after_brace.find('}')?;
        if after_brace[..close].trim().eq_ignore_ascii_case("open") {
            open_default = true;
        }
        s = &after_brace[close + 1..];
    }

    if s.is_empty() {
        return Some((open_default, String::new()));
    }
    if let Some(after_br) = s.strip_prefix('[') {
        let close = after_br.find(']')?;
        let summary = after_br[..close].trim().to_string();
        let tail = after_br[close + 1..].trim();
        if tail.eq_ignore_ascii_case("open") || tail.eq_ignore_ascii_case("{open}") {
            open_default = true;
        }
        return Some((open_default, summary));
    }
    if s.starts_with(' ') || s.starts_with('\t') {
        return Some((open_default, s.trim().to_string()));
    }
    None
}

fn is_tabs_directive_header(trimmed: &str) -> bool {
    strip_prefix_ci(trimmed, ":::tabs").is_some_and(|rest| rest.trim().is_empty())
}

fn parse_tab_header(trimmed: &str) -> Option<String> {
    let rest = strip_prefix_ci(trimmed, ":::tab")?;
    if let Some(after_br) = rest.strip_prefix('[') {
        let close = after_br.find(']')?;
        let label = after_br[..close].trim();
        return (!label.is_empty()).then(|| label.to_string());
    }
    if rest.starts_with(' ') || rest.starts_with('\t') {
        let label = rest.trim();
        return (!label.is_empty()).then(|| label.to_string());
    }
    None
}

fn parse_callout_directive_header(trimmed: &str) -> Option<(CalloutTone, String)> {
    let rest = strip_prefix_ci(trimmed, ":::callout")?;
    if rest.trim().is_empty() {
        return Some((CalloutTone::Note, String::new()));
    }
    if let Some(after_br) = rest.strip_prefix('[') {
        let close = after_br.find(']')?;
        let tone = parse_callout_tone(after_br[..close].trim())?;
        let title = after_br[close + 1..].trim().to_string();
        return Some((tone, title));
    }
    if rest.starts_with(' ') || rest.starts_with('\t') {
        let s = rest.trim();
        let (first, tail) = match s.find(|c: char| c.is_whitespace()) {
            Some(pos) => (&s[..pos], s[pos..].trim()),
            None => (s, ""),
        };
        let tone = parse_callout_tone(first)?;
        return Some((tone, tail.to_string()));
    }
    None
}

fn parse_callout_tone(s: &str) -> Option<CalloutTone> {
    if s.eq_ignore_ascii_case("note") {
        Some(CalloutTone::Note)
    } else if s.eq_ignore_ascii_case("tip") {
        Some(CalloutTone::Tip)
    } else if s.eq_ignore_ascii_case("important") {
        Some(CalloutTone::Important)
    } else if s.eq_ignore_ascii_case("warning") {
        Some(CalloutTone::Warning)
    } else if s.eq_ignore_ascii_case("caution") {
        Some(CalloutTone::Caution)
    } else {
        None
    }
}

/// Collects body lines of a `:::` directive until the matching closing `:::` (or EOF
/// for permissive streaming closure), respecting nested code fences and nested `:::` blocks.
fn collect_colon_block(spans: &[LineSpan<'_>], start: usize) -> (String, usize) {
    if start >= spans.len() {
        return (String::new(), spans.len().saturating_sub(1));
    }
    let mut body_lines: Vec<&str> = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    let mut colon_depth: usize = 1;
    let mut end_idx = spans.len() - 1;

    for (idx, sp) in spans.iter().enumerate().skip(start) {
        if let Some((fch, fsize)) = fence {
            if closes_fence(sp.line, fch, fsize) {
                fence = None;
            }
            body_lines.push(sp.line);
            continue;
        }
        if let Some((fch, fsize, _)) = fence_run(sp.line) {
            fence = Some((fch, fsize));
            body_lines.push(sp.line);
            continue;
        }
        let trimmed = strip_up_to_3_spaces(sp.line);
        if is_colon_closer(trimmed) {
            colon_depth -= 1;
            if colon_depth == 0 {
                end_idx = idx;
                break;
            }
            body_lines.push(sp.line);
        } else if is_colon_opener(trimmed) {
            colon_depth += 1;
            body_lines.push(sp.line);
        } else {
            body_lines.push(sp.line);
        }
    }

    (body_lines.join("\n"), end_idx)
}

/// Collects `:::tabs` supporting both flat `:::tab[...]` items (closed by one trailing `:::`)
/// and individually-closed `:::tab[...] ... :::` items inside an outer `:::`.
fn collect_tabs_block(
    spans: &[LineSpan<'_>],
    start: usize,
) -> Option<(Vec<(String, String)>, usize)> {
    let mut tabs: Vec<(String, String)> = Vec::new();
    let mut cur_label: Option<String> = None;
    let mut cur_lines: Vec<&str> = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    let mut inner_depth: usize = 0;
    let mut end_idx = spans.len().saturating_sub(1);

    for (idx, sp) in spans.iter().enumerate().skip(start) {
        if let Some((fch, fsize)) = fence {
            if closes_fence(sp.line, fch, fsize) {
                fence = None;
            }
            if cur_label.is_some() {
                cur_lines.push(sp.line);
            }
            continue;
        }
        if let Some((fch, fsize, _)) = fence_run(sp.line) {
            fence = Some((fch, fsize));
            if cur_label.is_some() {
                cur_lines.push(sp.line);
            }
            continue;
        }

        let trimmed = strip_up_to_3_spaces(sp.line);
        if inner_depth == 0 {
            if let Some(label) = parse_tab_header(trimmed) {
                if let Some(prev_label) = cur_label.take() {
                    tabs.push((prev_label, cur_lines.join("\n")));
                    cur_lines.clear();
                }
                cur_label = Some(label);
                continue;
            }
        }

        if is_colon_closer(trimmed) {
            if inner_depth > 0 {
                inner_depth -= 1;
                if cur_label.is_some() {
                    cur_lines.push(sp.line);
                }
                continue;
            }
            if let Some(prev_label) = cur_label.take() {
                tabs.push((prev_label, cur_lines.join("\n")));
                cur_lines.clear();
                let next_trimmed = spans[idx + 1..]
                    .iter()
                    .map(|s| strip_up_to_3_spaces(s.line))
                    .find(|l| !l.trim().is_empty());
                if next_trimmed
                    .is_some_and(|nt| parse_tab_header(nt).is_some() || is_colon_closer(nt))
                {
                    continue;
                }
            }
            end_idx = idx;
            break;
        }

        if is_colon_opener(trimmed) && cur_label.is_some() {
            inner_depth += 1;
        }
        if cur_label.is_some() {
            cur_lines.push(sp.line);
        }
    }

    if let Some(last_label) = cur_label.take() {
        tabs.push((last_label, cur_lines.join("\n")));
    }
    if tabs.is_empty() {
        None
    } else {
        Some((tabs, end_idx))
    }
}

fn parse_html_details_open(trimmed: &str) -> Option<(bool, &str)> {
    let rest = strip_prefix_ci(trimmed, "<details")?;
    let next = rest.as_bytes().first().copied()?;
    if next != b'>' && !next.is_ascii_whitespace() {
        return None;
    }
    let gt = rest.find('>')?;
    let attrs = &rest[..gt];
    let open_default = has_html_open_attr(attrs);
    Some((open_default, &rest[gt + 1..]))
}

fn has_html_open_attr(attrs: &str) -> bool {
    for tok in attrs.split_whitespace() {
        let name = tok.split('=').next().unwrap_or(tok);
        if name.eq_ignore_ascii_case("open") {
            return true;
        }
    }
    false
}

fn find_ci(haystack: &str, needle_lower: &str) -> Option<usize> {
    let hb = haystack.as_bytes();
    let nb = needle_lower.as_bytes();
    if nb.is_empty() || hb.len() < nb.len() {
        return None;
    }
    hb.windows(nb.len())
        .position(|w| w.iter().zip(nb).all(|(&a, &b)| a.to_ascii_lowercase() == b))
}

fn collect_html_details(
    spans: &[LineSpan<'_>],
    open_idx: usize,
    after_open: &str,
) -> Option<(String, String, usize)> {
    if let Some(close_pos) = find_ci(after_open, "</details>") {
        let inner = &after_open[..close_pos];
        let (summary, body) = split_html_summary(inner)?;
        return Some((summary, body, open_idx));
    }

    let mut content_lines: Vec<&str> = Vec::new();
    if !after_open.trim().is_empty() {
        content_lines.push(after_open);
    }
    let mut fence: Option<(char, usize)> = None;
    let mut depth: usize = 1;
    let mut end_idx = spans.len() - 1;

    for (idx, sp) in spans.iter().enumerate().skip(open_idx + 1) {
        if let Some((fch, fsize)) = fence {
            if closes_fence(sp.line, fch, fsize) {
                fence = None;
            }
            content_lines.push(sp.line);
            continue;
        }
        if let Some((fch, fsize, _)) = fence_run(sp.line) {
            fence = Some((fch, fsize));
            content_lines.push(sp.line);
            continue;
        }

        let trimmed = strip_up_to_3_spaces(sp.line);
        if parse_html_details_open(trimmed).is_some() && find_ci(trimmed, "</details>").is_none() {
            depth += 1;
            content_lines.push(sp.line);
            continue;
        }
        if let Some(close_pos) = find_ci(sp.line, "</details>") {
            depth -= 1;
            if depth == 0 {
                let before = sp.line[..close_pos].trim_end();
                if !before.is_empty() {
                    content_lines.push(before);
                }
                end_idx = idx;
                break;
            }
        }
        content_lines.push(sp.line);
    }

    let joined = content_lines.join("\n");
    let (summary, body) = split_html_summary(&joined)?;
    Some((summary, body, end_idx))
}

fn split_html_summary(inner: &str) -> Option<(String, String)> {
    let trimmed = inner.trim_start_matches(['\n', '\r', ' ', '\t']);
    if let Some(after_tag) = strip_prefix_ci(trimmed, "<summary") {
        let next = after_tag.as_bytes().first().copied();
        if matches!(next, Some(b'>') | Some(b' ') | Some(b'\t')) {
            let gt = after_tag.find('>')?;
            let after_gt = &after_tag[gt + 1..];
            let close = find_ci(after_gt, "</summary>")?;
            let summary = after_gt[..close].trim().to_string();
            let rest = &after_gt[close + "</summary>".len()..];
            let body = rest.trim_matches(['\n', '\r']).to_string();
            return Some((summary, body));
        }
    }
    Some((String::new(), inner.trim_matches(['\n', '\r']).to_string()))
}

// ---------------------------------------------------------------------------
// Metrics / Steps JSON & enum helpers
// ---------------------------------------------------------------------------

fn json_scalar_to_string(v: &serde_json::Value) -> Option<String> {
    match v {
        serde_json::Value::String(s) => Some(s.trim().to_string()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        serde_json::Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn parse_metrics_json(val: &serde_json::Value) -> Option<(String, Vec<MetricItem>)> {
    let (title, arr) = match val {
        serde_json::Value::Array(a) => (String::new(), a),
        serde_json::Value::Object(obj) => {
            let title = obj
                .get("title")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .unwrap_or_default();
            let arr = obj
                .get("items")
                .or_else(|| obj.get("metrics"))
                .and_then(|v| v.as_array())?;
            (title, arr)
        }
        _ => return None,
    };

    let mut items = Vec::with_capacity(arr.len());
    for entry in arr {
        let obj = entry.as_object()?;
        let label = obj
            .get("label")
            .or_else(|| obj.get("name"))
            .and_then(json_scalar_to_string)
            .filter(|s| !s.is_empty())?;
        let value = obj
            .get("value")
            .and_then(json_scalar_to_string)
            .filter(|s| !s.is_empty())?;
        let delta = obj
            .get("delta")
            .and_then(json_scalar_to_string)
            .unwrap_or_default();
        let tone = obj
            .get("tone")
            .and_then(|v| v.as_str())
            .map(parse_metric_tone)
            .unwrap_or(MetricTone::Neutral);
        items.push(MetricItem {
            label,
            value,
            delta,
            tone,
        });
    }
    (!items.is_empty()).then_some((title, items))
}

fn parse_exact_metric_tone(s: &str) -> Option<MetricTone> {
    match s.trim().to_ascii_lowercase().as_str() {
        "neutral" => Some(MetricTone::Neutral),
        "accent" | "info" | "primary" => Some(MetricTone::Accent),
        "success" | "positive" | "good" | "ok" => Some(MetricTone::Success),
        "warning" | "warn" => Some(MetricTone::Warning),
        "danger" | "error" | "negative" | "bad" => Some(MetricTone::Danger),
        _ => None,
    }
}

fn parse_metric_tone(s: &str) -> MetricTone {
    parse_exact_metric_tone(s).unwrap_or(MetricTone::Neutral)
}

fn parse_steps_json(val: &serde_json::Value) -> Option<Vec<(StepStatus, String, String)>> {
    let arr = match val {
        serde_json::Value::Array(a) => a,
        serde_json::Value::Object(obj) => obj
            .get("steps")
            .or_else(|| obj.get("items"))
            .and_then(|v| v.as_array())?,
        _ => return None,
    };
    let mut steps = Vec::with_capacity(arr.len());
    for entry in arr {
        let obj = entry.as_object()?;
        let title = obj
            .get("title")
            .or_else(|| obj.get("label"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())?
            .to_string();
        let status = obj
            .get("status")
            .and_then(|v| v.as_str())
            .and_then(parse_exact_step_status)
            .unwrap_or(StepStatus::Pending);
        let detail = obj
            .get("detail")
            .or_else(|| obj.get("description"))
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        steps.push((status, title, detail));
    }
    (!steps.is_empty()).then_some(steps)
}

fn parse_exact_step_status(s: &str) -> Option<StepStatus> {
    match s.trim().to_ascii_lowercase().as_str() {
        "done" | "complete" | "completed" | "ok" | "success" | "x" | "✓" => Some(StepStatus::Done),
        "active" | "running" | "in_progress" | "in-progress" | "current" | "*" | ">" => {
            Some(StepStatus::Active)
        }
        "pending" | "todo" | "queued" | "waiting" | "" => Some(StepStatus::Pending),
        "error" | "fail" | "failed" | "!" => Some(StepStatus::Error),
        _ => None,
    }
}

fn strip_step_list_prefix(line: &str) -> &str {
    let b = line.as_bytes();
    if matches!(b.first(), Some(b'-' | b'*' | b'+'))
        && b.get(1).is_some_and(|c| *c == b' ' || *c == b'\t')
    {
        return line[2..].trim_start();
    }
    let mut d = 0;
    while d < b.len() && d < 9 && b[d].is_ascii_digit() {
        d += 1;
    }
    if d > 0
        && b.get(d).is_some_and(|&c| c == b'.' || c == b')')
        && b.get(d + 1).is_some_and(|&c| c == b' ' || c == b'\t')
    {
        return line[d + 2..].trim_start();
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_directives_and_respects_code_fences() {
        let md = "intro\n```md\n:::details[inside fence]\nignored\n:::\n```\n:::details[展开]\n内容\n:::\n:::callout[warning] 注意\n风险提示\n:::";
        let segs = split_top_level_segments(md, true, 0);
        assert_eq!(segs.len(), 3);
        assert!(matches!(segs[0], Segment::Markdown { src_utf16_start: 0, .. }));
        assert!(matches!(
            &segs[1],
            Segment::Details { open_default: false, summary, body, .. }
            if summary == "展开" && body == "内容"
        ));
        assert!(matches!(
            &segs[2],
            Segment::CalloutDirective { tone: CalloutTone::Warning, title, body, .. }
            if title == "注意" && body == "风险提示"
        ));
    }

    #[test]
    fn html_details_tabs_and_artifact_line() {
        let md = "<details open>\n<summary>详情</summary>\n正文\n</details>\n:::tabs\n:::tab[Rust]\nfn main() {}\n:::tab[TS]\nconst x = 1;\n:::\n\u{E200}visualize\u{E202}{\"path\":\"charts/out.html\",\"title\":\"Chart\",\"mode\":\"wide\"}\u{E201}";
        let segs = split_top_level_segments(md, true, 0);
        assert_eq!(segs.len(), 3);
        assert!(matches!(
            &segs[0],
            Segment::Details { open_default: true, summary, body, .. }
            if summary == "详情" && body == "正文"
        ));
        assert!(matches!(
            &segs[1],
            Segment::Tabs { tabs, .. }
            if tabs.len() == 2 && tabs[0].0 == "Rust" && tabs[1].0 == "TS"
        ));
        assert!(matches!(
            &segs[2],
            Segment::ArtifactLine { reference, .. }
            if reference.path == "charts/out.html" && reference.mode.as_deref() == Some("wide")
        ));
    }

    #[test]
    fn metrics_steps_artifact_fences() {
        let (title, items) = parse_metrics_fence(
            "title: Latency\nP50 | 12ms | -8% | success\nErrors: 0",
        )
        .unwrap();
        assert_eq!(title, "Latency");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].tone, MetricTone::Success);
        assert_eq!(items[1].value, "0");

        let json_metrics =
            parse_metrics_fence(r#"{"title":"KPI","items":[{"label":"TPS","value":120,"tone":"accent"}]}"#)
                .unwrap();
        assert_eq!(json_metrics.0, "KPI");
        assert_eq!(json_metrics.1[0].tone, MetricTone::Accent);

        let steps = parse_steps_fence("[done] Build :: cargo check\n2. Deploy :: rollout").unwrap();
        assert_eq!(steps.len(), 2);
        assert_eq!(steps[0], (StepStatus::Done, "Build".into(), "cargo check".into()));
        assert_eq!(steps[1], (StepStatus::Pending, "Deploy".into(), "rollout".into()));

        let art = parse_artifact_fence(r#"{"path":"report.html","title":"Report"}"#).unwrap();
        assert_eq!(art.path, "report.html");
        assert_eq!(art.title.as_deref(), Some("Report"));
    }

    #[test]
    fn quote_chip_and_inline_citation() {
        let (q, rest) = extract_leading_user_quote("> line 1\n> line 2\n\nreply text").unwrap();
        assert_eq!(q, "line 1\nline 2");
        assert_eq!(rest, "reply text");
        assert!(extract_leading_user_quote("plain message").is_none());

        let (n, id, label, url) =
            parse_inline_citation("[[^cite:s1|RFC 9110|https://example.com]] tail").unwrap();
        assert_eq!(n, "[[^cite:s1|RFC 9110|https://example.com]]".len());
        assert_eq!(
            (id.as_str(), label.as_str(), url.as_str()),
            ("s1", "RFC 9110", "https://example.com")
        );
    }
}
