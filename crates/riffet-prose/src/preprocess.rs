//! Pure-Rust, zero-regex, linear-time Markdown preprocessing pipeline and
//! fast visible-text extractor shared across `parser`, `stream`, and `lib`.

/// Strips up to 12 rounds of CommonMark blockquote (`>`) and list markers
/// (`-`, `+`, `*`, or `1..9`-digit ordered markers) plus 0-3 leading spaces.
pub fn remove_container_prefix(line: &str) -> &str {
    let mut rest = line;
    for _ in 0..12 {
        let b = rest.as_bytes();
        let mut i = 0;
        while i < b.len() && i < 3 && b[i] == b' ' {
            i += 1;
        }
        rest = &rest[i..];
        let b = rest.as_bytes();
        if b.first() == Some(&b'>') {
            rest = if b.get(1) == Some(&b' ') { &rest[2..] } else { &rest[1..] };
            continue;
        }
        if let Some(m) = list_marker_len(rest) {
            rest = &rest[m..];
            continue;
        }
        return rest;
    }
    rest
}

/// Detects a fenced code opener (```` ``` ```` or `~~~`) after stripping container prefixes.
/// Backtick fence info strings may not contain another backtick.
pub fn fence_run(line: &str) -> Option<(char, usize, &str)> {
    let rest = remove_container_prefix(line);
    let b = rest.as_bytes();
    let ch = *b.first()?;
    if ch != b'`' && ch != b'~' {
        return None;
    }
    let len = byte_run(b, 0, ch);
    if len < 3 {
        return None;
    }
    let tail = &rest[len..];
    if ch == b'`' && tail.contains('`') {
        return None;
    }
    Some((ch as char, len, tail))
}

/// Returns `true` when `line` closes a fenced code block of `(ch, size)`.
pub fn closes_fence(line: &str, ch: char, size: usize) -> bool {
    let rest = remove_container_prefix(line);
    let b = rest.as_bytes();
    let target = ch as u8;
    let len = byte_run(b, 0, target);
    len >= size && b[len..].iter().all(|&c| c == b' ' || c == b'\t' || c == b'\r')
}

/// Converts `_`/`__`/`___` emphasis spans containing CJK characters into `*` runs
/// while preserving code fences, inline code, math spans, link targets, ref link definitions
/// (excluding `[^` footnotes), and bare URLs/paths.
pub fn relax_underscore_emphasis(md: &str) -> String {
    if !md.contains('_') {
        return md.to_string();
    }
    let mut display_math: Option<DisplayMathDelimiter> = None;
    transform_lines_stateful(md, |line, code_mask| {
        if update_display_math_fence_state(line, &mut display_math) {
            return line.to_string();
        }
        if display_math.is_some()
            || !line.contains('_')
            || is_non_footnote_ref_def(line)
            || !line.chars().any(is_cjk)
        {
            return line.to_string();
        }
        let mut prot = code_mask.to_vec();
        mark_link_targets(line, code_mask, &mut prot);
        mark_inline_math_spans(line, &prot.clone(), &mut prot);
        mark_bare_url_or_path_tokens(line, &mut prot);

        // Collect candidate unescaped `_` runs of length 1..=3 outside protected spans.
        let bytes = line.as_bytes();
        let mut runs: Vec<(usize, usize, bool, bool)> = Vec::new();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'_' && !prot[i] && !is_escaped(bytes, i) {
                let len = byte_run(bytes, i, b'_');
                if len <= 3 && !prot[i..i + len].iter().any(|&p| p) {
                    let prev = line[..i].chars().next_back();
                    let next = line[i + len..].chars().next();
                    let can_open = !prev.is_some_and(is_ascii_word_or_underscore)
                        && next.is_some_and(|c| !c.is_whitespace());
                    let can_close = prev.is_some_and(|c| !c.is_whitespace())
                        && !next.is_some_and(is_ascii_word_or_underscore);
                    if can_open || can_close {
                        runs.push((i, len, can_open, can_close));
                    }
                }
                i += len;
            } else {
                i += 1;
            }
        }
        if runs.len() < 2 {
            return line.to_string();
        }

        // Precompute CJK byte offsets for O(log n) range queries.
        let cjk_pos: Vec<usize> = line
            .char_indices()
            .filter_map(|(idx, c)| is_cjk(c).then_some(idx))
            .collect();

        let mut out = bytes.to_vec();
        let mut stacks: [Vec<usize>; 4] = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
        for (ri, &(start, len, can_open, can_close)) in runs.iter().enumerate() {
            if can_close && !stacks[len].is_empty() {
                let open_ri = stacks[len].pop().unwrap();
                let (o_start, o_len, _, _) = runs[open_ri];
                let inner_start = o_start + o_len;
                let lo = cjk_pos.partition_point(|&p| p < inner_start);
                if lo < cjk_pos.len() && cjk_pos[lo] < start {
                    for b in &mut out[o_start..o_start + o_len] {
                        *b = b'*';
                    }
                    for b in &mut out[start..start + len] {
                        *b = b'*';
                    }
                }
            } else if can_open {
                stacks[len].push(ri);
            }
        }
        // Safe: only replaced ASCII `_` with ASCII `*`.
        String::from_utf8(out).unwrap_or_else(|_| line.to_string())
    })
}

/// Escapes standalone currency `$` signs to `\$` while keeping Pandoc-valid
/// `$math$` pairs, `$$`, `\$`, fenced code, inline code, and link targets intact.
pub fn escape_currency_dollars(md: &str) -> String {
    if !md.contains('$') {
        return md.to_string();
    }
    let mut in_display_math = false;
    transform_lines_stateful(md, |line, code_mask| {
        if is_display_math_fence_line(line) {
            in_display_math = !in_display_math;
            return line.to_string();
        }
        if in_display_math || !line.contains('$') {
            return line.to_string();
        }
        let mut prot = code_mask.to_vec();
        mark_link_targets(line, code_mask, &mut prot);
        if is_ref_def_line(line) {
            return line.to_string();
        }

        let bytes = line.as_bytes();
        let mut out = String::with_capacity(line.len() + 8);
        let mut i = 0;
        let mut inline_dd = false;
        while i < bytes.len() {
            if bytes[i] != b'$' || prot[i] || is_escaped(bytes, i) {
                let ch = line[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
                continue;
            }
            let run = byte_run(bytes, i, b'$');
            if run >= 2 {
                if run == 2 {
                    inline_dd = !inline_dd;
                }
                out.push_str(&line[i..i + run]);
                i += run;
                continue;
            }
            if inline_dd {
                out.push('$');
                i += 1;
                continue;
            }
            // Single unescaped `$` outside protected regions.
            let next_c = line[i + 1..].chars().next();
            if next_c.map_or(true, char::is_whitespace) {
                out.push_str("\\$");
                i += 1;
                continue;
            }
            // Find the very next unescaped `$` outside protected spans on this line.
            if let Some(close) = find_valid_dollar_close(line, i, &prot) {
                out.push_str(&line[i..=close]);
                i = close + 1;
            } else {
                out.push_str("\\$");
                i += 1;
            }
        }
        out
    })
}

/// Converts LaTeX `\(...\)` (single-line) to `$...$` and `\[...\]` (possibly multi-line)
/// to `$$\n...\n$$` preserving container continuation prefixes, skipping fences,
/// inline code, link targets, escaped `\\(`/`\\[`, and unclosed streaming tails.
pub fn normalize_slash_math(md: &str) -> String {
    if !md.contains("\\(") && !md.contains("\\[") {
        return md.to_string();
    }
    let raw_lines: Vec<&str> = md.split('\n').collect();
    let mut out_lines: Vec<String> = Vec::with_capacity(raw_lines.len());
    let mut fence: Option<(char, usize)> = None;
    let mut backticks: Option<usize> = None;
    let mut no_close_before: usize = 0;
    let mut idx = 0;

    while idx < raw_lines.len() {
        let raw = raw_lines[idx];
        let (line, cr) = strip_cr(raw);
        if let Some((fch, fsize)) = fence {
            if closes_fence(line, fch, fsize) {
                fence = None;
            }
            out_lines.push(raw.to_string());
            idx += 1;
            continue;
        }
        if is_blank(line) {
            backticks = None;
        }
        if let Some((fch, fsize, _)) = fence_run(line) {
            fence = Some((fch, fsize));
            backticks = None;
            out_lines.push(raw.to_string());
            idx += 1;
            continue;
        }

        let code_mask = scan_code_mask(line, &mut backticks);
        let mut prot = code_mask.clone();
        mark_link_targets(line, &code_mask, &mut prot);

        // First handle `\[` display math (may span multiple lines).
        if let Some(open_pos) = find_unescaped_seq(line, b"\\[", 0, &prot) {
            if let Some((end_idx, close_pos)) = find_slash_bracket_close(
                &raw_lines,
                idx,
                open_pos + 2,
                &prot,
                &mut no_close_before,
            ) {
                let cont = continuation_prefix(line);
                let before = &line[..open_pos];
                let end_line = strip_cr(raw_lines[end_idx]).0;
                let after = &end_line[close_pos + 2..];

                let mut inner_parts: Vec<String> = Vec::new();
                if idx == end_idx {
                    let mid = line[open_pos + 2..close_pos].trim();
                    if !mid.is_empty() {
                        inner_parts.push(format!("{cont}{mid}"));
                    }
                } else {
                    let first = line[open_pos + 2..].trim();
                    if !first.is_empty() {
                        inner_parts.push(format!("{cont}{first}"));
                    }
                    for &mid_raw in &raw_lines[idx + 1..end_idx] {
                        let ml = strip_cr(mid_raw).0;
                        if !cont.is_empty() && !ml.starts_with(&cont) {
                            let stripped = strip_matching_quote_prefix(ml, &cont);
                            inner_parts.push(format!("{cont}{stripped}"));
                        } else {
                            inner_parts.push(ml.to_string());
                        }
                    }
                    let last = end_line[..close_pos].trim();
                    let last_clean = strip_matching_quote_prefix(last, &cont).trim();
                    if !last_clean.is_empty() {
                        inner_parts.push(format!("{cont}{last_clean}"));
                    }
                }

                // Rewrite inline `\(...\)` in `before` and `after` as well.
                let before_rw = rewrite_inline_slash_parens(before, &prot[..open_pos]);
                let before_has_prose = !remove_container_prefix(&before_rw).trim().is_empty();
                let mut block = String::new();
                if before_has_prose {
                    block.push_str(before_rw.trim_end_matches([' ', '\t']));
                    block.push('\n');
                    block.push_str(&cont);
                    block.push_str("$$");
                } else {
                    block.push_str(&before_rw);
                    block.push_str("$$");
                }
                for part in inner_parts {
                    block.push('\n');
                    block.push_str(&part);
                }
                block.push('\n');
                block.push_str(&cont);
                block.push_str("$$");
                if !after.trim().is_empty() {
                    let mut dummy_bt = None;
                    let after_cm = scan_code_mask(after, &mut dummy_bt);
                    let mut after_prot = after_cm.clone();
                    mark_link_targets(after, &after_cm, &mut after_prot);
                    let after_rw = rewrite_inline_slash_parens(after.trim_start_matches([' ', '\t']), &after_prot[after.len() - after.trim_start_matches([' ', '\t']).len()..]);
                    block.push('\n');
                    block.push_str(&cont);
                    block.push_str(&after_rw);
                }
                if !cr.is_empty() {
                    block.push_str(cr);
                }
                out_lines.push(block);
                backticks = None;
                idx = end_idx + 1;
                continue;
            }
        }

        // Single-line `\(...\)` rewrite.
        let rewritten = rewrite_inline_slash_parens(line, &prot);
        if cr.is_empty() {
            out_lines.push(rewritten);
        } else {
            out_lines.push(format!("{rewritten}{cr}"));
        }
        idx += 1;
    }
    out_lines.join("\n")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ListKind {
    Bullet,
    Ordered,
}

#[derive(Clone, Copy)]
struct ListEntry {
    marker_indent: usize,
    content_indent: usize,
    kind: ListKind,
    bullet: u8,
    order_number: u64,
    last_ended_with_colon: bool,
}

/// Indents flush-left or under-indented code/math fences and Cursor citation
/// fences (`^\d+:\d+:.+`) that belong inside an active list item, while protecting
/// true top-level fences, 2+ blank-line breaks, and freshly restarted `1.` lists.
pub fn align_list_fences(md: &str) -> String {
    if !md.contains("```") && !md.contains("~~~") && !md.contains("$$") {
        return md.to_string();
    }
    let raw_lines: Vec<&str> = md.split('\n').collect();
    let mut out: Vec<String> = Vec::with_capacity(raw_lines.len());
    let mut stack: Vec<ListEntry> = Vec::new();
    let mut blank_lines: usize = 0;
    let mut i = 0;

    while i < raw_lines.len() {
        let raw = raw_lines[i];
        let (line, _cr) = strip_cr(raw);
        let (indent, byte_start) = expand_leading_indent(line);
        let trimmed = &line[byte_start..];

        if trimmed.is_empty() {
            blank_lines += 1;
            out.push(raw.to_string());
            i += 1;
            continue;
        }
        if trimmed.starts_with('>') {
            stack.clear();
            blank_lines = 0;
            out.push(raw.to_string());
            i += 1;
            continue;
        }

        // Detect code fence or `$$` display math block at raw indent.
        if let Some((end_idx, is_cursor_cite)) = detect_raw_block_fence(&raw_lines, i) {
            let align_pad = if blank_lines < 2 {
                stack
                    .last()
                    .filter(|top| indent < top.content_indent)
                    .and_then(|top| {
                        let should = if is_cursor_cite {
                            true
                        } else if has_list_continuation(&raw_lines, end_idx + 1, *top) {
                            true
                        } else {
                            top.last_ended_with_colon
                                && blank_lines == 0
                                && !next_is_restarted_or_heading(&raw_lines, end_idx + 1)
                        };
                        should.then_some(top.content_indent - indent)
                    })
            } else {
                stack.clear();
                None
            };

            if let Some(pad) = align_pad {
                let prefix = " ".repeat(pad);
                for &fl in &raw_lines[i..=end_idx] {
                    if strip_cr(fl).0.trim().is_empty() {
                        out.push(fl.to_string());
                    } else {
                        out.push(format!("{prefix}{fl}"));
                    }
                }
            } else {
                if indent == 0 {
                    stack.clear();
                }
                for &fl in &raw_lines[i..=end_idx] {
                    out.push(fl.to_string());
                }
            }
            blank_lines = 0;
            i = end_idx + 1;
            continue;
        }

        // Check for list item start.
        if let Some(item) = parse_list_entry(line, indent, byte_start) {
            if blank_lines >= 2 && indent == 0 {
                stack.clear();
            }
            while let Some(top) = stack.last() {
                if indent < top.marker_indent {
                    stack.pop();
                } else if indent < top.content_indent {
                    stack.pop();
                    break;
                } else {
                    break;
                }
            }
            stack.push(item);
            blank_lines = 0;
            out.push(raw.to_string());
            i += 1;
            continue;
        }

        // Plain prose line.
        if blank_lines >= 2 {
            stack.clear();
        } else if blank_lines > 0 {
            while let Some(top) = stack.last() {
                if indent < top.content_indent {
                    stack.pop();
                } else {
                    break;
                }
            }
        }
        if let Some(top) = stack.last_mut() {
            let te = trimmed.trim_end();
            top.last_ended_with_colon = te.ends_with(':') || te.ends_with('：');
        }
        blank_lines = 0;
        out.push(raw.to_string());
        i += 1;
    }

    out.join("\n")
}

/// Wraps bare `http(s)://` URLs as `<url>` and bare `www.` URLs (3+ labels + valid TLD)
/// as `[url](http://url)`, skipping fences, inline code, `<...>` autolinks/HTML,
/// link targets, link labels `[...](...)`, single-`$` math, and non-boundary prefixes.
pub fn protect_bare_urls(md: &str) -> String {
    if !has_url_hint(md) {
        return md.to_string();
    }
    let mut in_display_math = false;
    transform_lines_stateful(md, |line, code_mask| {
        if is_display_math_fence_line(line) {
            in_display_math = !in_display_math;
            return line.to_string();
        }
        if in_display_math || !has_url_hint(line) || is_ref_def_line(line) {
            return line.to_string();
        }
        let mut prot = code_mask.to_vec();
        mark_link_targets(line, code_mask, &mut prot);
        mark_link_labels(line, code_mask, &mut prot);
        mark_angle_spans(line, code_mask, &mut prot);
        mark_inline_math_spans(line, &prot.clone(), &mut prot);

        let bytes = line.as_bytes();
        let mut out = String::with_capacity(line.len() + 16);
        let mut i = 0;
        while i < bytes.len() {
            if !prot[i] && line[i..].starts_with("[[^cite:") {
                if let Some(close) = line[i..].find("]]") {
                    let end = i + close + 2;
                    out.push_str(&line[i..end]);
                    i = end;
                    continue;
                }
            }
            if prot[i] {
                let ch = line[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
                continue;
            }
            let boundary_ok = match line[..i].chars().next_back() {
                None => true,
                Some(prev) => {
                    !prev.is_ascii_alphanumeric()
                        && !matches!(prev, '_' | '/' | '@' | '.' | '=')
                }
            };
            if boundary_ok {
                if let Some(end) = match_http_url(line, i, &prot) {
                    out.push('<');
                    out.push_str(&line[i..end]);
                    out.push('>');
                    i = end;
                    continue;
                }
                if let Some(end) = match_www_url(line, i, &prot) {
                    let url = &line[i..end];
                    out.push('[');
                    out.push_str(url);
                    out.push_str("](http://");
                    out.push_str(url);
                    out.push(')');
                    i = end;
                    continue;
                }
            }
            let ch = line[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        out
    })
}

/// Escapes strictly single unescaped `~` in prose to `\~` (preserving `~~`
/// strikethrough and `~~~` fences), skipping fences, inline code, math, and link targets.
pub fn protect_single_tilde(md: &str) -> String {
    if !md.contains('~') {
        return md.to_string();
    }
    let mut in_display_math = false;
    transform_lines_stateful(md, |line, code_mask| {
        if is_display_math_fence_line(line) {
            in_display_math = !in_display_math;
            return line.to_string();
        }
        if in_display_math || !line.contains('~') {
            return line.to_string();
        }
        let mut prot = code_mask.to_vec();
        mark_link_targets(line, code_mask, &mut prot);
        mark_inline_math_spans(line, &prot.clone(), &mut prot);

        let bytes = line.as_bytes();
        let mut out = String::with_capacity(line.len() + 8);
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'~' && !prot[i] && !is_escaped(bytes, i) {
                let run = byte_run(bytes, i, b'~');
                if run == 1 {
                    out.push_str("\\~");
                } else {
                    out.push_str(&line[i..i + run]);
                }
                i += run;
            } else {
                let ch = line[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
            }
        }
        out
    })
}

/// Inserts `\u{200B}` between a `*`/`~` delimiter run and adjacent punctuation when
/// the opposite side is an alphanumeric word character and at least one side is CJK,
/// fixing CommonMark flanking rules for cases like `**结论：**正文` and `~~旧值：~~新值`,
/// while preserving code fences, inline code, link targets, angle spans, and math spans.
pub fn cjk_friendly_emphasis(md: &str) -> String {
    if !md.contains('*') && !md.contains('~') {
        return md.to_string();
    }
    let mut display_math: Option<DisplayMathDelimiter> = None;
    transform_lines_stateful(md, |line, code_mask| {
        if update_display_math_fence_state(line, &mut display_math) {
            return line.to_string();
        }
        if display_math.is_some()
            || (!line.contains('*') && !line.contains('~'))
            || is_non_footnote_ref_def(line)
            || !line.chars().any(is_cjk)
        {
            return line.to_string();
        }
        let mut prot = code_mask.to_vec();
        mark_link_targets(line, code_mask, &mut prot);
        mark_angle_spans(line, code_mask, &mut prot);
        mark_inline_math_spans(line, &prot.clone(), &mut prot);

        let bytes = line.as_bytes();
        let mut out = String::with_capacity(line.len() + 12);
        let mut i = 0;
        while i < bytes.len() {
            let b = bytes[i];
            if (b == b'*' || b == b'~') && !prot[i] && !is_escaped(bytes, i) {
                let run = byte_run(bytes, i, b);
                if (b == b'*' || run >= 2) && !prot[i..i + run].iter().any(|&p| p) {
                    let before = line[..i].chars().next_back();
                    let after = line[i + run..].chars().next();
                    let insert_before = match (before, after) {
                        (Some(p), Some(w)) => {
                            is_emphasis_punct(p)
                                && w.is_alphanumeric()
                                && (is_cjk(p) || is_cjk(w))
                        }
                        _ => false,
                    };
                    let insert_after = match (before, after) {
                        (Some(w), Some(p)) => {
                            w.is_alphanumeric()
                                && is_emphasis_punct(p)
                                && (is_cjk(w) || is_cjk(p))
                        }
                        _ => false,
                    };
                    if insert_before {
                        out.push('\u{200B}');
                    }
                    out.push_str(&line[i..i + run]);
                    if insert_after {
                        out.push('\u{200B}');
                    }
                    i += run;
                    continue;
                }
                out.push_str(&line[i..i + run]);
                i += run;
                continue;
            }
            let ch = line[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
        out
    })
}

/// Repairs incomplete inline constructs in the final non-empty paragraph during
/// streaming without touching open fenced code blocks or open `$$` display math.
/// Returns `(repaired_markdown, has_open_fence)`.
pub fn repair_streaming_tail(md: &str) -> (String, bool) {
    let mut fence: Option<(char, usize)> = None;
    let mut in_display_math = false;
    let mut last_para_start: Option<usize> = None;
    let mut in_para = false;

    let mut offset = 0;
    for raw in md.split('\n') {
        let (line, _) = strip_cr(raw);
        let next_offset = offset + raw.len() + 1;
        if let Some((fch, fsize)) = fence {
            if closes_fence(line, fch, fsize) {
                fence = None;
            }
            in_para = false;
            offset = next_offset;
            continue;
        }
        if is_display_math_fence_line(line) {
            in_display_math = !in_display_math;
            in_para = false;
            offset = next_offset;
            continue;
        }
        if in_display_math {
            in_para = false;
            offset = next_offset;
            continue;
        }
        if let Some((fch, fsize, _)) = fence_run(line) {
            fence = Some((fch, fsize));
            in_para = false;
            offset = next_offset;
            continue;
        }
        if is_blank(line) {
            in_para = false;
        } else if !in_para {
            in_para = true;
            last_para_start = Some(offset);
        }
        offset = next_offset;
    }

    if fence.is_some() {
        return (md.to_string(), true);
    }
    if in_display_math {
        return (md.to_string(), false);
    }
    let Some(para_start) = last_para_start else {
        return (md.to_string(), false);
    };

    let tail = &md[para_start..];
    let trimmed_end = tail.trim_end_matches(['\n', '\r']);
    let trailing_nl = &tail[trimmed_end.len()..];
    let repaired_tail = repair_paragraph_tail(trimmed_end);

    if repaired_tail == trimmed_end {
        return (md.to_string(), false);
    }
    let mut result = String::with_capacity(para_start + repaired_tail.len() + trailing_nl.len());
    result.push_str(&md[..para_start]);
    result.push_str(&repaired_tail);
    result.push_str(trailing_nl);
    (result, false)
}

/// Runs the full Markdown preprocessing pipeline in canonical order.
pub fn prepare_markdown(md: &str, streaming: bool) -> (String, bool) {
    let s = relax_underscore_emphasis(md);
    let s = escape_currency_dollars(&s);
    let s = normalize_slash_math(&s);
    let s = align_list_fences(&s);
    let s = protect_bare_urls(&s);
    let s = protect_single_tilde(&s);
    let s = cjk_friendly_emphasis(&s);
    if streaming {
        repair_streaming_tail(&s)
    } else {
        (s, false)
    }
}

/// Fast plain-text extractor matching `packages/timeline/src/markdownSource.ts`
/// `visibleText(relaxUnderscoreEmphasis(md))`.
pub fn visible_text_fast(md: &str) -> String {
    let relaxed = relax_underscore_emphasis(md);
    let lines: Vec<&str> = relaxed.split('\n').map(|l| strip_cr(l).0).collect();
    let mut output: Vec<String> = Vec::with_capacity(lines.len());
    let mut fence: Option<(char, usize)> = None;
    let mut table = false;

    for (idx, &line) in lines.iter().enumerate() {
        if let Some((fch, fsize)) = fence {
            if closes_fence(line, fch, fsize) {
                fence = None;
            } else {
                output.push(line.to_string());
            }
            continue;
        }
        if let Some((fch, fsize, rest)) = fence_run(line) {
            fence = Some((fch, fsize));
            table = false;
            let trimmed = rest.trim();
            let lang_end = trimmed
                .bytes()
                .take_while(|&b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'#' | b'.' | b'-')
                })
                .count();
            let lang = if lang_end > 0 { &trimmed[..lang_end] } else { "text" };
            output.push(lang.to_string());
            continue;
        }
        let rest = remove_container_prefix(line);
        if rest.trim().is_empty() {
            table = false;
            continue;
        }
        if !table
            && rest.contains('|')
            && lines
                .get(idx + 1)
                .is_some_and(|next| is_table_rule(remove_container_prefix(next)))
        {
            table = true;
        }
        if table {
            if !is_table_rule(rest) {
                output.push(visible_table_row(rest));
            }
            continue;
        }
        if is_hr_or_setext(line, rest) {
            continue;
        }
        let mut text = rest;
        if let Some(h) = strip_atx_heading(text) {
            text = h;
        } else if is_task_list_line(line) {
            text = strip_task_box(text);
        }
        output.push(visible_inline_text(text));
    }
    output.join("\n")
}

// ---------------------------------------------------------------------------
// Shared scanning helpers
// ---------------------------------------------------------------------------

#[inline]
fn strip_cr(s: &str) -> (&str, &str) {
    match s.strip_suffix('\r') {
        Some(stripped) => (stripped, "\r"),
        None => (s, ""),
    }
}

#[inline]
fn is_blank(s: &str) -> bool {
    s.bytes().all(|b| b == b' ' || b == b'\t')
}

#[inline]
fn byte_run(b: &[u8], start: usize, target: u8) -> usize {
    let mut end = start;
    while end < b.len() && b[end] == target {
        end += 1;
    }
    end - start
}

#[inline]
pub(crate) fn is_escaped(b: &[u8], idx: usize) -> bool {
    let mut slashes = 0;
    let mut p = idx;
    while p > 0 && b[p - 1] == b'\\' {
        slashes += 1;
        p -= 1;
    }
    slashes % 2 == 1
}

#[inline]
fn is_ascii_word_or_underscore(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

#[inline]
fn is_cjk(c: char) -> bool {
    matches!(
        c,
        '\u{2E80}'..='\u{9FFF}'
            | '\u{AC00}'..='\u{D7AF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{FE30}'..='\u{FE4F}'
            | '\u{FF00}'..='\u{FFEF}'
    )
}

#[inline]
fn is_cjk_url_punct(c: char) -> bool {
    matches!(
        c,
        '\u{3000}'..='\u{303F}'
            | '\u{FE30}'..='\u{FE4F}'
            | '\u{FF01}'..='\u{FF0F}'
            | '\u{FF1A}'..='\u{FF20}'
            | '\u{FF3B}'..='\u{FF40}'
            | '\u{FF5B}'..='\u{FF65}'
            | '\u{2014}'
            | '\u{2018}'..='\u{201F}'
            | '\u{2026}'
    )
}

#[inline]
fn is_emphasis_punct(c: char) -> bool {
    if matches!(c, '*' | '~' | '`') {
        return false;
    }
    if c.is_ascii_punctuation() {
        return true;
    }
    matches!(
        c,
        '\u{00A1}'..='\u{00BF}'
            | '\u{2010}'..='\u{2027}'
            | '\u{2030}'..='\u{205E}'
            | '\u{3001}'..='\u{303F}'
            | '\u{FE10}'..='\u{FE6F}'
            | '\u{FF01}'..='\u{FF0F}'
            | '\u{FF1A}'..='\u{FF20}'
            | '\u{FF3B}'..='\u{FF40}'
            | '\u{FF5B}'..='\u{FF65}'
    )
}

fn list_marker_len(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    let &first = b.first()?;
    let after = if matches!(first, b'-' | b'+' | b'*') {
        1
    } else if first.is_ascii_digit() {
        let mut d = 0;
        while d < b.len() && d < 9 && b[d].is_ascii_digit() {
            d += 1;
        }
        if d < b.len() && matches!(b[d], b'.' | b')') {
            d + 1
        } else {
            return None;
        }
    } else {
        return None;
    };
    let mut ws = after;
    while ws < b.len() && matches!(b[ws], b' ' | b'\t') {
        ws += 1;
    }
    (ws > after).then_some(ws)
}

fn scan_code_mask(line: &str, backticks: &mut Option<usize>) -> Vec<bool> {
    let b = line.as_bytes();
    let mut mask = vec![false; b.len()];
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'`' {
            let run = byte_run(b, i, b'`');
            if !is_escaped(b, i) {
                match *backticks {
                    None => *backticks = Some(run),
                    Some(open) if open == run => *backticks = None,
                    _ => {}
                }
            }
            for m in &mut mask[i..i + run] {
                *m = true;
            }
            i += run;
            continue;
        }
        if backticks.is_some() {
            mask[i] = true;
        }
        i += 1;
    }
    mask
}

fn transform_lines_stateful(md: &str, mut f: impl FnMut(&str, &[bool]) -> String) -> String {
    let mut out = String::with_capacity(md.len());
    let mut fence: Option<(char, usize)> = None;
    let mut backticks: Option<usize> = None;

    for (idx, raw) in md.split('\n').enumerate() {
        if idx > 0 {
            out.push('\n');
        }
        let (line, cr) = strip_cr(raw);
        if let Some((fch, fsize)) = fence {
            if closes_fence(line, fch, fsize) {
                fence = None;
            }
            out.push_str(raw);
            continue;
        }
        if is_blank(line) {
            backticks = None;
        }
        if let Some((fch, fsize, _)) = fence_run(line) {
            fence = Some((fch, fsize));
            backticks = None;
            out.push_str(raw);
            continue;
        }
        let code_mask = scan_code_mask(line, &mut backticks);
        let transformed = f(line, &code_mask);
        out.push_str(&transformed);
        out.push_str(cr);
    }
    out
}

fn is_ref_def_line(line: &str) -> bool {
    let rest = remove_container_prefix(line);
    let b = rest.as_bytes();
    if b.first() != Some(&b'[') {
        return false;
    }
    let mut i = 1;
    while i < b.len() {
        if b[i] == b'\\' {
            i += 2;
            continue;
        }
        if b[i] == b']' {
            return i > 1 && b.get(i + 1) == Some(&b':');
        }
        i += 1;
    }
    false
}

fn is_non_footnote_ref_def(line: &str) -> bool {
    let rest = remove_container_prefix(line);
    !rest.starts_with("[^") && is_ref_def_line(line)
}

/// Marks `](...)` link destinations (respecting balanced parens and escapes) in `out`.
fn mark_link_targets(line: &str, code_mask: &[bool], out: &mut [bool]) {
    let b = line.as_bytes();
    let mut i = 0;
    while i + 1 < b.len() {
        if !code_mask[i] && b[i] == b']' && !is_escaped(b, i) {
            let mut j = i + 1;
            if j < b.len() && b[j] == b'(' && !code_mask[j] {
                let mut depth = 1usize;
                out[j] = true;
                j += 1;
                while j < b.len() && depth > 0 {
                    out[j] = true;
                    if !code_mask[j] {
                        if b[j] == b'\\' && j + 1 < b.len() {
                            j += 1;
                            out[j] = true;
                        } else if b[j] == b'(' {
                            depth += 1;
                        } else if b[j] == b')' {
                            depth -= 1;
                        }
                    }
                    j += 1;
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }
}

/// Marks `[label](...)` link label interiors in `out` so bare URLs inside labels are untouched.
fn mark_link_labels(line: &str, code_mask: &[bool], out: &mut [bool]) {
    let b = line.as_bytes();
    let mut open_stack: Vec<usize> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if code_mask[i] {
            i += 1;
            continue;
        }
        if b[i] == b'\\' {
            i += 2;
            continue;
        }
        if b[i] == b'[' {
            open_stack.push(i);
        } else if b[i] == b']' {
            if let Some(open) = open_stack.pop() {
                if b.get(i + 1) == Some(&b'(') && !code_mask[i + 1] {
                    for m in &mut out[open..=i] {
                        *m = true;
                    }
                }
            }
        }
        i += 1;
    }
}

/// Marks `<...>` autolinks and HTML tags (up to matching `>`).
fn mark_angle_spans(line: &str, code_mask: &[bool], out: &mut [bool]) {
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if !code_mask[i] && b[i] == b'<' && !is_escaped(b, i) {
            if let Some(next) = b.get(i + 1) {
                if next.is_ascii_alphabetic() || matches!(next, b'/' | b'!' | b'?') {
                    let mut j = i + 1;
                    while j < b.len() {
                        if !code_mask[j] && b[j] == b'>' {
                            for m in &mut out[i..=j] {
                                *m = true;
                            }
                            i = j + 1;
                            break;
                        }
                        if !code_mask[j] && b[j] == b'<' {
                            break;
                        }
                        j += 1;
                    }
                    if j < b.len() && b[j] == b'>' {
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
}

/// Marks single-`$` Pandoc math spans, single-line `$$...$$`, `\(...\)`, and `\[...\]` spans in `out`.
fn mark_inline_math_spans(line: &str, base_prot: &[bool], out: &mut [bool]) {
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && !base_prot[i] && !is_escaped(b, i) {
            if b.get(i + 1) == Some(&b'(') {
                if let Some(close) = find_unescaped_seq(line, b"\\)", i + 2, base_prot) {
                    for m in &mut out[i..close + 2] {
                        *m = true;
                    }
                    i = close + 2;
                    continue;
                }
            } else if b.get(i + 1) == Some(&b'[') {
                if let Some(close) = find_unescaped_seq(line, b"\\]", i + 2, base_prot) {
                    for m in &mut out[i..close + 2] {
                        *m = true;
                    }
                    i = close + 2;
                    continue;
                }
            }
        }
        if b[i] == b'$' && !base_prot[i] && !is_escaped(b, i) {
            let run = byte_run(b, i, b'$');
            if run == 2 {
                // Find matching `$$` on this line.
                let mut j = i + 2;
                let mut found = None;
                while j + 1 < b.len() {
                    if b[j] == b'$' && !base_prot[j] && !is_escaped(b, j) && byte_run(b, j, b'$') == 2 {
                        found = Some(j + 2);
                        break;
                    }
                    j += 1;
                }
                if let Some(end) = found {
                    for m in &mut out[i..end] {
                        *m = true;
                    }
                    i = end;
                    continue;
                }
                i += 2;
                continue;
            }
            if run == 1 {
                let next_c = line[i + 1..].chars().next();
                if next_c.is_some_and(|c| !c.is_whitespace()) {
                    if let Some(close) = find_valid_dollar_close(line, i, base_prot) {
                        for m in &mut out[i..=close] {
                            *m = true;
                        }
                        i = close + 1;
                        continue;
                    }
                }
            }
            i += run;
            continue;
        }
        i += 1;
    }
}

fn find_valid_dollar_close(line: &str, open: usize, prot: &[bool]) -> Option<usize> {
    let b = line.as_bytes();
    let mut j = open + 1;
    while j < b.len() {
        if b[j] == b'$' && !prot[j] && !is_escaped(b, j) {
            let run = byte_run(b, j, b'$');
            if run != 1 {
                return None;
            }
            let prev = line[..j].chars().next_back();
            let after = line[j + 1..].chars().next();
            if j > open + 1
                && prev.is_some_and(|c| !c.is_whitespace())
                && !after.is_some_and(|c| c.is_ascii_digit())
            {
                return Some(j);
            }
            return None;
        }
        j += 1;
    }
    None
}

fn is_display_math_fence_line(line: &str) -> bool {
    let rest = remove_container_prefix(line).trim();
    rest == "$$"
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DisplayMathDelimiter {
    Dollar,
    Bracket,
}

fn update_display_math_fence_state(
    line: &str,
    state: &mut Option<DisplayMathDelimiter>,
) -> bool {
    let rest = remove_container_prefix(line).trim();
    match *state {
        None => {
            if rest == "$$" {
                *state = Some(DisplayMathDelimiter::Dollar);
                true
            } else if rest == r"\[" {
                *state = Some(DisplayMathDelimiter::Bracket);
                true
            } else {
                false
            }
        }
        Some(DisplayMathDelimiter::Dollar) => {
            if rest == "$$" {
                *state = None;
                true
            } else {
                false
            }
        }
        Some(DisplayMathDelimiter::Bracket) => {
            if rest == r"\]" {
                *state = None;
                true
            } else {
                false
            }
        }
    }
}

/// Marks bare URL/path tokens (containing `http(s)://`, `file://`, `www.`, `/`, or `.ext`)
/// so underscores inside URLs or file paths are never converted to `*`.
fn mark_bare_url_or_path_tokens(line: &str, out: &mut [bool]) {
    let mut start = 0;
    let is_sep = |c: char| {
        c.is_whitespace()
            || matches!(c, '<' | '>' | '"' | '\'' | '(' | ')' | '[' | ']' | ',' | ';')
            || is_cjk_url_punct(c)
    };
    let mut iter = line.char_indices().peekable();
    while let Some((idx, ch)) = iter.next() {
        if is_sep(ch) {
            if idx > start {
                maybe_protect_token(line, start, idx, out);
            }
            start = idx + ch.len_utf8();
        }
    }
    if start < line.len() {
        maybe_protect_token(line, start, line.len(), out);
    }
}

fn maybe_protect_token(line: &str, start: usize, end: usize, out: &mut [bool]) {
    let tok = &line[start..end];
    if !tok.contains('_') {
        return;
    }
    if contains_ascii_ci(tok, "http://")
        || contains_ascii_ci(tok, "https://")
        || contains_ascii_ci(tok, "file://")
        || contains_ascii_ci(tok, "www.")
        || tok.contains('/')
        || has_file_extension(tok)
    {
        for m in &mut out[start..end] {
            *m = true;
        }
    }
}

fn has_file_extension(tok: &str) -> bool {
    let trimmed = tok.trim_end_matches(|c: char| matches!(c, '.' | ':' | '!' | '?' | ')'));
    let base = trimmed.split(['?', '#', ':']).next().unwrap_or(trimmed);
    let Some(dot) = base.rfind('.') else {
        return false;
    };
    if dot == 0 || dot + 1 >= base.len() {
        return false;
    }
    let ext = &base[dot + 1..];
    (1..=10).contains(&ext.len()) && ext.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn contains_ascii_ci(haystack: &str, needle_lower: &str) -> bool {
    let hb = haystack.as_bytes();
    let nb = needle_lower.as_bytes();
    if nb.is_empty() || hb.len() < nb.len() {
        return false;
    }
    hb.windows(nb.len())
        .any(|w| w.iter().zip(nb).all(|(&a, &b)| a.to_ascii_lowercase() == b))
}

// ---------------------------------------------------------------------------
// Slash math helpers
// ---------------------------------------------------------------------------

fn find_unescaped_seq(line: &str, seq: &[u8; 2], from: usize, prot: &[bool]) -> Option<usize> {
    let b = line.as_bytes();
    let mut i = from;
    while i + 1 < b.len() {
        if !prot[i] && b[i] == seq[0] && b[i + 1] == seq[1] && !is_escaped(b, i) {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn find_slash_bracket_close(
    raw_lines: &[&str],
    start_idx: usize,
    first_from: usize,
    first_prot: &[bool],
    no_close_before: &mut usize,
) -> Option<(usize, usize)> {
    if start_idx < *no_close_before {
        return None;
    }
    let first = strip_cr(raw_lines[start_idx]).0;
    if let Some(pos) = find_unescaped_seq(first, b"\\]", first_from, first_prot) {
        return Some((start_idx, pos));
    }
    for (idx, &raw) in raw_lines.iter().enumerate().skip(start_idx + 1) {
        let line = strip_cr(raw).0;
        if fence_run(line).is_some() {
            *no_close_before = (*no_close_before).max(idx);
            return None;
        }
        if let Some(pos) = find_unescaped_seq_unprotected(line, b"\\]") {
            return Some((idx, pos));
        }
    }
    *no_close_before = raw_lines.len();
    None
}

fn find_unescaped_seq_unprotected(line: &str, seq: &[u8; 2]) -> Option<usize> {
    let b = line.as_bytes();
    let mut i = 0;
    while i + 1 < b.len() {
        if b[i] == seq[0] && b[i + 1] == seq[1] && !is_escaped(b, i) {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn rewrite_inline_slash_parens(line: &str, prot: &[bool]) -> String {
    if !line.contains("\\(") {
        return line.to_string();
    }
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    while i < line.len() {
        if let Some(open) = find_unescaped_seq(line, b"\\(", i, prot) {
            out.push_str(&line[i..open]);
            if let Some(close) = find_unescaped_seq(line, b"\\)", open + 2, prot) {
                let inner = line[open + 2..close].trim();
                if inner.is_empty() {
                    out.push_str(&line[open..close + 2]);
                } else {
                    out.push('$');
                    out.push_str(inner);
                    out.push('$');
                }
                i = close + 2;
            } else {
                // Unclosed streaming `\(`: keep verbatim.
                out.push_str(&line[open..]);
                return out;
            }
        } else {
            out.push_str(&line[i..]);
            break;
        }
    }
    out
}

fn continuation_prefix(line: &str) -> String {
    let mut rest = line;
    let mut prefix = String::new();
    for _ in 0..12 {
        let b = rest.as_bytes();
        let mut spaces = 0;
        while spaces < b.len() && spaces < 3 && b[spaces] == b' ' {
            spaces += 1;
        }
        if spaces < b.len() && b[spaces] == b'>' {
            let take = if b.get(spaces + 1) == Some(&b' ') { spaces + 2 } else { spaces + 1 };
            prefix.push_str(&rest[..take]);
            rest = &rest[take..];
            continue;
        }
        if let Some(m) = list_marker_len(&rest[spaces..]) {
            let total = spaces + m;
            for _ in 0..total {
                prefix.push(' ');
            }
            rest = &rest[total..];
            continue;
        }
        break;
    }
    prefix
}

fn strip_matching_quote_prefix<'a>(line: &'a str, cont: &str) -> &'a str {
    let cont_trim = cont.trim_end();
    if cont_trim.is_empty() {
        return line;
    }
    if let Some(after) = line.strip_prefix(cont) {
        after
    } else if let Some(after) = line.strip_prefix(cont_trim) {
        after.strip_prefix(' ').unwrap_or(after)
    } else {
        line
    }
}

// ---------------------------------------------------------------------------
// List fence alignment helpers
// ---------------------------------------------------------------------------

fn expand_leading_indent(line: &str) -> (usize, usize) {
    let mut cols = 0;
    let mut idx = 0;
    for b in line.bytes() {
        match b {
            b' ' => {
                cols += 1;
                idx += 1;
            }
            b'\t' => {
                cols = (cols / 4 + 1) * 4;
                idx += 1;
            }
            _ => break,
        }
    }
    (cols, idx)
}

fn parse_list_entry(line: &str, indent: usize, byte_start: usize) -> Option<ListEntry> {
    let rest = &line[byte_start..];
    let b = rest.as_bytes();
    let &first = b.first()?;
    let (kind, bullet, order_number, marker_bytes) = if matches!(first, b'-' | b'+' | b'*') {
        // Guard against horizontal rules like `---` or `* * *`.
        if is_raw_hr(rest) {
            return None;
        }
        (ListKind::Bullet, first, 0, 1)
    } else if first.is_ascii_digit() {
        let mut d = 0;
        while d < b.len() && d < 9 && b[d].is_ascii_digit() {
            d += 1;
        }
        if d < b.len() && matches!(b[d], b'.' | b')') {
            let num = rest[..d].parse::<u64>().ok()?;
            (ListKind::Ordered, b[d], num, d + 1)
        } else {
            return None;
        }
    } else {
        return None;
    };

    if marker_bytes < b.len() && !matches!(b[marker_bytes], b' ' | b'\t') {
        return None;
    }
    let mut cols = indent + marker_bytes;
    let mut ws = marker_bytes;
    while ws < b.len() && matches!(b[ws], b' ' | b'\t') {
        if b[ws] == b' ' {
            cols += 1;
        } else {
            cols = (cols / 4 + 1) * 4;
        }
        ws += 1;
    }
    if ws == marker_bytes {
        cols = indent + marker_bytes + 1;
    }
    let te = rest.trim_end();
    Some(ListEntry {
        marker_indent: indent,
        content_indent: cols,
        kind,
        bullet,
        order_number,
        last_ended_with_colon: te.ends_with(':') || te.ends_with('：'),
    })
}

fn is_raw_hr(trimmed: &str) -> bool {
    let b = trimmed.as_bytes();
    let Some(&ch) = b.first() else { return false };
    if !matches!(ch, b'-' | b'*' | b'_') {
        return false;
    }
    let mut count = 0;
    for &c in b {
        if c == ch {
            count += 1;
        } else if !matches!(c, b' ' | b'\t') {
            return false;
        }
    }
    count >= 3
}

fn is_cursor_cite_info(info: &str) -> bool {
    let s = info.trim();
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 || b.get(i) != Some(&b':') {
        return false;
    }
    i += 1;
    let d2 = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    i > d2 && b.get(i) == Some(&b':') && i + 1 < b.len()
}

fn detect_raw_block_fence(raw_lines: &[&str], start: usize) -> Option<(usize, bool)> {
    let line = strip_cr(raw_lines[start]).0;
    let (_, byte_start) = expand_leading_indent(line);
    let trimmed = &line[byte_start..];
    let b = trimmed.as_bytes();

    // Code fence: ``` or ~~~
    if let Some(&ch) = b.first().filter(|&&c| c == b'`' || c == b'~') {
        let len = byte_run(b, 0, ch);
        if len >= 3 {
            let info = &trimmed[len..];
            if ch == b'`' && info.contains('`') {
                return None;
            }
            let cite = is_cursor_cite_info(info);
            for (j, &raw) in raw_lines.iter().enumerate().skip(start + 1) {
                let l = strip_cr(raw).0.trim();
                let lb = l.as_bytes();
                let clen = byte_run(lb, 0, ch);
                if clen >= len && clen == lb.len() {
                    return Some((j, cite));
                }
            }
            return Some((raw_lines.len() - 1, cite));
        }
    }

    // Display math fence: $$
    if trimmed.starts_with("$$") {
        let rest = &trimmed[2..];
        if rest.trim_end().ends_with("$$") && rest.trim_end().len() >= 2 {
            return Some((start, false));
        }
        for (j, &raw) in raw_lines.iter().enumerate().skip(start + 1) {
            if strip_cr(raw).0.trim().starts_with("$$") {
                return Some((j, false));
            }
        }
        return Some((raw_lines.len() - 1, false));
    }

    None
}

fn has_list_continuation(raw_lines: &[&str], from: usize, top: ListEntry) -> bool {
    let mut blanks = 0;
    for &raw in &raw_lines[from..] {
        let line = strip_cr(raw).0;
        let (indent, byte_start) = expand_leading_indent(line);
        let trimmed = &line[byte_start..];
        if trimmed.is_empty() {
            blanks += 1;
            if blanks >= 2 {
                return false;
            }
            continue;
        }
        if indent >= top.content_indent {
            return true;
        }
        if let Some(next_item) = parse_list_entry(line, indent, byte_start) {
            if next_item.kind == top.kind
                && next_item.bullet == top.bullet
                && indent <= top.marker_indent + 1
            {
                if top.kind == ListKind::Ordered {
                    return next_item.order_number > 1;
                }
                return true;
            }
        }
        return false;
    }
    false
}

fn next_is_restarted_or_heading(raw_lines: &[&str], from: usize) -> bool {
    let mut blanks = 0;
    for &raw in &raw_lines[from..] {
        let line = strip_cr(raw).0;
        let (indent, byte_start) = expand_leading_indent(line);
        let trimmed = &line[byte_start..];
        if trimmed.is_empty() {
            blanks += 1;
            if blanks >= 2 {
                return true;
            }
            continue;
        }
        if trimmed.starts_with('#') || is_raw_hr(trimmed) {
            return true;
        }
        if let Some(item) = parse_list_entry(line, indent, byte_start) {
            return item.kind == ListKind::Ordered && item.order_number == 1;
        }
        return false;
    }
    false
}

// ---------------------------------------------------------------------------
// Bare URL helpers
// ---------------------------------------------------------------------------

fn has_url_hint(s: &str) -> bool {
    s.contains("://") || contains_ascii_ci(s, "www.")
}

fn match_http_url(line: &str, start: usize, prot: &[bool]) -> Option<usize> {
    let rest_b = line.as_bytes().get(start..)?;
    let scheme_len = if rest_b
        .get(..8)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"https://"))
    {
        8
    } else if rest_b
        .get(..7)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"http://"))
    {
        7
    } else {
        return None;
    };
    let auth_start = start + scheme_len;
    let end = scan_url_body(line, auth_start, prot)?;
    validate_authority(&line[auth_start..end])?;
    Some(end)
}

fn match_www_url(line: &str, start: usize, prot: &[bool]) -> Option<usize> {
    let rest_b = line.as_bytes().get(start..)?;
    if rest_b.len() < 8
        || !rest_b
            .get(..4)
            .is_some_and(|b| b.eq_ignore_ascii_case(b"www."))
    {
        return None;
    }
    let end = scan_url_body(line, start, prot)?;
    let url = &line[start..end];
    let host_port = url.split(['/', '?', '#']).next().unwrap_or(url);
    let host = split_and_validate_port(host_port)?;
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 3 || labels.iter().any(|l| l.is_empty() || !valid_host_label(l)) {
        return None;
    }
    let tld = *labels.last()?;
    if !valid_tld(tld) {
        return None;
    }
    Some(end)
}

fn scan_url_body(line: &str, start: usize, prot: &[bool]) -> Option<usize> {
    let mut paren_depth: usize = 0;
    let mut bracket_depth: usize = 0;
    let mut end = start;
    let mut in_ipv6 = line.as_bytes().get(start) == Some(&b'[');

    for (rel, ch) in line[start..].char_indices() {
        let abs = start + rel;
        if prot[abs]
            || ch.is_whitespace()
            || (ch as u32) < 0x20
            || matches!(ch, '<' | '>' | '"' | '\'' | '`' | '{' | '}' | '|' | '\\' | '^')
            || is_cjk_url_punct(ch)
        {
            break;
        }
        match ch {
            '(' => paren_depth += 1,
            ')' => {
                if paren_depth == 0 {
                    break;
                }
                paren_depth -= 1;
            }
            '[' => bracket_depth += 1,
            ']' => {
                if in_ipv6 {
                    in_ipv6 = false;
                    if bracket_depth > 0 {
                        bracket_depth -= 1;
                    }
                } else if bracket_depth == 0 {
                    break;
                } else {
                    bracket_depth -= 1;
                }
            }
            _ => {}
        }
        end = abs + ch.len_utf8();
    }

    // Trim trailing sentence punctuation (`?!.,:;_~`).
    while end > start {
        let last = line[start..end].chars().next_back()?;
        if matches!(last, '?' | '!' | '.' | ',' | ':' | ';' | '_' | '~') {
            end -= last.len_utf8();
        } else {
            break;
        }
    }
    (end > start).then_some(end)
}

fn validate_authority(after_scheme: &str) -> Option<()> {
    let auth = after_scheme.split(['/', '?', '#']).next().unwrap_or(after_scheme);
    if auth.is_empty() {
        return None;
    }
    let host_port = match auth.rsplit_once('@') {
        Some((user, hp)) if !user.is_empty() => hp,
        Some(_) => return None,
        None => auth,
    };
    if host_port.starts_with('[') {
        let close = host_port.find(']')?;
        let ipv6 = &host_port[1..close];
        if ipv6.is_empty()
            || !ipv6.contains(':')
            || !ipv6
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || matches!(b, b':' | b'.' | b'%'))
        {
            return None;
        }
        let tail = &host_port[close + 1..];
        if let Some(p) = tail.strip_prefix(':') {
            return valid_port(p).then_some(());
        }
        return tail.is_empty().then_some(());
    }
    let host = split_and_validate_port(host_port)?;
    if host.is_empty() {
        return None;
    }
    if host.eq_ignore_ascii_case("localhost") {
        return Some(());
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.iter().any(|l| l.is_empty() || !valid_host_label(l)) {
        return None;
    }
    // Accept IPv4 or domain with at least 2 labels.
    (labels.len() >= 2).then_some(())
}

fn split_and_validate_port(host_port: &str) -> Option<&str> {
    if let Some((host, port)) = host_port.rsplit_once(':') {
        if valid_port(port) {
            return Some(host);
        }
        return None;
    }
    Some(host_port)
}

fn valid_port(port: &str) -> bool {
    if port.is_empty() || port.len() > 5 || !port.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    matches!(port.parse::<u32>(), Ok(1..=65535))
}

fn valid_host_label(label: &str) -> bool {
    !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .chars()
            .all(|c| c.is_alphanumeric() || c == '-' || c == '_')
}

fn valid_tld(tld: &str) -> bool {
    if !tld.is_ascii() {
        return false;
    }
    if tld
        .as_bytes()
        .get(..4)
        .is_some_and(|b| b.eq_ignore_ascii_case(b"xn--"))
    {
        return tld.len() >= 6
            && tld.as_bytes()[4..]
                .iter()
                .all(|&b| b.is_ascii_alphanumeric() || b == b'-');
    }
    tld.len() >= 2 && tld.bytes().all(|b| b.is_ascii_alphabetic())
}

// ---------------------------------------------------------------------------
// Streaming tail repair helpers
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum InlineDelim {
    Strong,
    Strike,
    Em,
}

fn repair_paragraph_tail(para: &str) -> String {
    // 1. Replace an unclosed trailing `[label](https://...` with silent plain `label`.
    let working = strip_unclosed_trailing_link(para);

    // 2. Scan inline backticks and emphasis/strikethrough delimiters.
    let b = working.as_bytes();
    let mut open_ticks: Option<(usize, usize)> = None; // (run_len, content_start)
    let mut delims: Vec<(InlineDelim, usize)> = Vec::new(); // (delim, content_start)
    let mut i = 0;

    while i < b.len() {
        if b[i] == b'\\' && open_ticks.is_none() {
            i += 2;
            continue;
        }
        if b[i] == b'`' {
            let run = byte_run(b, i, b'`');
            match open_ticks {
                None => open_ticks = Some((run, i + run)),
                Some((open, _)) if open == run => open_ticks = None,
                _ => {}
            }
            i += run;
            continue;
        }
        if open_ticks.is_some() {
            i += 1;
            continue;
        }
        // Skip complete link targets `](...)`.
        if b[i] == b']' && b.get(i + 1) == Some(&b'(') {
            let mut j = i + 2;
            let mut depth = 1usize;
            while j < b.len() && depth > 0 {
                if b[j] == b'\\' {
                    j += 2;
                    continue;
                }
                if b[j] == b'(' {
                    depth += 1;
                } else if b[j] == b')' {
                    depth -= 1;
                }
                j += 1;
            }
            i = j;
            continue;
        }
        if b[i] == b'*' {
            let run = byte_run(b, i, b'*');
            let prev = working[..i].chars().next_back();
            let next = working[i + run..].chars().next();
            let can_close = prev.is_some_and(|c| !c.is_whitespace());
            let can_open = next.is_some_and(|c| !c.is_whitespace());
            let mut rem = run;
            while rem > 0 {
                if rem >= 2 && can_close && delims.last().is_some_and(|d| d.0 == InlineDelim::Strong) {
                    delims.pop();
                    rem -= 2;
                } else if can_close && delims.last().is_some_and(|d| d.0 == InlineDelim::Em) {
                    delims.pop();
                    rem -= 1;
                } else if rem >= 2 && can_open {
                    delims.push((InlineDelim::Strong, i + run));
                    rem -= 2;
                } else if can_open {
                    delims.push((InlineDelim::Em, i + run));
                    rem -= 1;
                } else {
                    break;
                }
            }
            i += run;
            continue;
        }
        if b[i] == b'~' {
            let run = byte_run(b, i, b'~');
            if run == 2 {
                let prev = working[..i].chars().next_back();
                let next = working[i + 2..].chars().next();
                if prev.is_some_and(|c| !c.is_whitespace())
                    && delims.last().is_some_and(|d| d.0 == InlineDelim::Strike)
                {
                    delims.pop();
                } else if next.is_some_and(|c| !c.is_whitespace()) {
                    delims.push((InlineDelim::Strike, i + 2));
                }
            }
            i += run;
            continue;
        }
        i += 1;
    }

    if open_ticks.is_none() && delims.is_empty() {
        return working;
    }

    let mut out = working;
    // Close innermost inline code span first.
    if let Some((ticks, start)) = open_ticks {
        if start < out.len() {
            for _ in 0..ticks {
                out.push('`');
            }
        }
    }
    // Close remaining emphasis/strikethrough innermost-first, before trailing spaces.
    let trailing_ws_len = out.len() - out.trim_end_matches([' ', '\t']).len();
    let trailing_ws = out[out.len() - trailing_ws_len..].to_string();
    if trailing_ws_len > 0 && !delims.is_empty() {
        out.truncate(out.len() - trailing_ws_len);
    }
    while let Some((delim, start)) = delims.pop() {
        if start >= out.len() || out[start..].trim().is_empty() {
            continue;
        }
        match delim {
            InlineDelim::Strong => out.push_str("**"),
            InlineDelim::Strike => out.push_str("~~"),
            InlineDelim::Em => out.push('*'),
        }
    }
    if trailing_ws_len > 0 {
        out.push_str(&trailing_ws);
    }
    out
}

fn strip_unclosed_trailing_link(para: &str) -> String {
    let b = para.as_bytes();
    let mut open_ticks: Option<usize> = None;
    let mut bracket_stack: Vec<usize> = Vec::new();
    let mut unclosed: Option<(usize, usize)> = None; // (label_open_bracket, close_bracket)
    let mut i = 0;

    while i < b.len() {
        if b[i] == b'\\' && open_ticks.is_none() {
            i += 2;
            continue;
        }
        if b[i] == b'`' {
            let run = byte_run(b, i, b'`');
            match open_ticks {
                None => open_ticks = Some(run),
                Some(open) if open == run => open_ticks = None,
                _ => {}
            }
            i += run;
            continue;
        }
        if open_ticks.is_some() {
            i += 1;
            continue;
        }
        if b[i] == b'[' {
            bracket_stack.push(i);
        } else if b[i] == b']' {
            if let Some(open) = bracket_stack.pop() {
                if b.get(i + 1) == Some(&b'(') {
                    let is_image = open > 0 && b[open - 1] == b'!';
                    let mut j = i + 2;
                    let mut depth = 1usize;
                    let mut has_nl = false;
                    while j < b.len() && depth > 0 {
                        if b[j] == b'\\' {
                            j += 2;
                            continue;
                        }
                        if b[j] == b'\n' {
                            has_nl = true;
                            break;
                        }
                        if b[j] == b'(' {
                            depth += 1;
                        } else if b[j] == b')' {
                            depth -= 1;
                        }
                        j += 1;
                    }
                    if depth > 0 && !has_nl && !is_image && j == b.len() {
                        unclosed = Some((open, i));
                        break;
                    }
                    i = j;
                    continue;
                }
            }
        }
        i += 1;
    }

    if let Some((open, close)) = unclosed {
        let mut s = String::with_capacity(close);
        s.push_str(&para[..open]);
        s.push_str(&para[open + 1..close]);
        s
    } else {
        para.to_string()
    }
}

// ---------------------------------------------------------------------------
// `visible_text_fast` helpers mirroring `packages/timeline/src/markdownSource.ts`
// ---------------------------------------------------------------------------

fn is_table_rule(line: &str) -> bool {
    !line.is_empty()
        && line.contains('|')
        && line.contains('-')
        && line
            .bytes()
            .all(|b| matches!(b, b' ' | b'\t' | b'|' | b':' | b'-'))
}

fn visible_table_row(rest: &str) -> String {
    let mut inner = rest.trim_start_matches([' ', '\t']);
    if let Some(s) = inner.strip_prefix('|') {
        inner = s;
    }
    let trimmed_end = inner.trim_end_matches([' ', '\t']);
    if let Some(s) = trimmed_end.strip_suffix('|') {
        if !s.ends_with('\\') {
            inner = s;
        }
    }
    let mut out = String::new();
    let b = inner.as_bytes();
    let mut start = 0;
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'|' && (i == 0 || b[i - 1] != b'\\') {
            let cell = inner[start..i].trim().replace("\\|", "|");
            out.push_str(&visible_inline_text(&cell));
            start = i + 1;
        }
        i += 1;
    }
    let cell = inner[start..].trim().replace("\\|", "|");
    out.push_str(&visible_inline_text(&cell));
    out
}

fn is_hr_or_setext(line: &str, rest: &str) -> bool {
    let no_quote = line.trim_start_matches([' ', '\t', '>']);
    if is_raw_hr(no_quote) {
        return true;
    }
    let rb = rest.as_bytes();
    let eq = byte_run(rb, 0, b'=');
    eq >= 1 && rb[eq..].iter().all(|&c| c == b' ' || c == b'\t')
}

fn strip_atx_heading(rest: &str) -> Option<&str> {
    let b = rest.as_bytes();
    let hashes = byte_run(b, 0, b'#');
    if !(1..=6).contains(&hashes) {
        return None;
    }
    if hashes < b.len() && !matches!(b[hashes], b' ' | b'\t') {
        return None;
    }
    let mut i = hashes;
    while i < b.len() && matches!(b[i], b' ' | b'\t') {
        i += 1;
    }
    let body = &rest[i..];
    // Strip optional closing `###` preceded by start or `[ \t]+`.
    let trimmed = body.trim_end_matches([' ', '\t']);
    let without_hashes = trimmed.trim_end_matches('#');
    if without_hashes.len() < trimmed.len()
        && (without_hashes.is_empty()
            || without_hashes.ends_with(' ')
            || without_hashes.ends_with('\t'))
    {
        Some(without_hashes.trim_end_matches([' ', '\t']))
    } else {
        Some(body)
    }
}

fn is_task_list_line(line: &str) -> bool {
    let s = line.trim_start_matches([' ', '\t', '>']);
    let Some(m) = list_marker_len(s) else { return false };
    let rest = &s[m..];
    let b = rest.as_bytes();
    b.len() >= 3
        && b[0] == b'['
        && matches!(b[1], b' ' | b'x' | b'X')
        && b[2] == b']'
        && (b.len() == 3 || matches!(b[3], b' ' | b'\t'))
}

fn strip_task_box(rest: &str) -> &str {
    let b = rest.as_bytes();
    if b.len() >= 3 && b[0] == b'[' && matches!(b[1], b' ' | b'x' | b'X') && b[2] == b']' {
        rest[3..].trim_start_matches([' ', '\t'])
    } else {
        rest
    }
}

fn visible_inline_text(line: &str) -> String {
    // 1. Hold inline code spans behind `\u{E000}idx\u{E001}` placeholders.
    let mut codes: Vec<String> = Vec::new();
    let mut text = String::with_capacity(line.len());
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'`' && !is_escaped(b, i) {
            let run = byte_run(b, i, b'`');
            let mut close = None;
            let mut j = i + run;
            while j < b.len() {
                if b[j] == b'`' {
                    let crun = byte_run(b, j, b'`');
                    if crun == run {
                        close = Some(j);
                        break;
                    }
                    j += crun;
                } else {
                    j += 1;
                }
            }
            if let Some(c) = close {
                let code = &line[i + run..c];
                let clean = if code.len() >= 3
                    && code.starts_with(' ')
                    && code.ends_with(' ')
                    && code.bytes().any(|ch| ch != b' ')
                {
                    &code[1..code.len() - 1]
                } else {
                    code
                };
                let idx = codes.len();
                codes.push(clean.to_string());
                text.push('\u{E000}');
                text.push_str(&idx.to_string());
                text.push('\u{E001}');
                i = c + run;
                continue;
            }
            text.push_str(&line[i..i + run]);
            i += run;
            continue;
        }
        let ch = line[i..].chars().next().unwrap();
        text.push(ch);
        i += ch.len_utf8();
    }

    // 2. Hold backslash-escaped ASCII punctuation in private-use range `0xF000 + b`.
    let mut esc = String::with_capacity(text.len());
    let tb = text.as_bytes();
    let mut k = 0;
    while k < tb.len() {
        if tb[k] == b'\\' && k + 1 < tb.len() && tb[k + 1].is_ascii_punctuation() {
            esc.push(char::from_u32(0xF000 + tb[k + 1] as u32).unwrap());
            k += 2;
        } else {
            let ch = text[k..].chars().next().unwrap();
            esc.push(ch);
            k += ch.len_utf8();
        }
    }

    // 3. Strip images `![...](...)` and unwrap links `[label](...)` -> `label`.
    let s = strip_inline_links_and_images(&esc);
    // 4. Unwrap autolinks `<scheme:...>` and `<user@host>`.
    let s = unwrap_autolinks(&s);
    // 5. Strip emphasis & strikethrough markers in `markdownSource.ts` order.
    let s = strip_delim_pair(&s, "~~", false);
    let s = strip_delim_pair(&s, "**", false);
    let s = strip_delim_pair(&s, "__", true);
    let s = strip_delim_pair(&s, "*", false);
    let s = strip_delim_pair(&s, "_", true);
    let s = strip_delim_pair(&s, "~", false);
    let s = s.strip_suffix('\\').unwrap_or(&s);

    // 6. Restore escaped punctuation and code spans.
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        let code = c as u32;
        if (0xF021..=0xF07E).contains(&code) {
            out.push((code - 0xF000) as u8 as char);
        } else if c == '\u{E000}' {
            let mut num = String::new();
            while let Some(&d) = chars.peek() {
                chars.next();
                if d == '\u{E001}' {
                    break;
                }
                num.push(d);
            }
            if let Ok(idx) = num.parse::<usize>() {
                if let Some(snippet) = codes.get(idx) {
                    out.push_str(snippet);
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn strip_inline_links_and_images(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < b.len() {
        let is_img = b[i] == b'!' && b.get(i + 1) == Some(&b'[');
        let lb = if is_img { i + 1 } else if b[i] == b'[' { i } else {
            let ch = s[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            continue;
        };
        if let Some((rb, rp)) = match_bracket_paren(b, lb) {
            if !is_img {
                out.push_str(&s[lb + 1..rb]);
            }
            i = rp + 1;
            continue;
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn match_bracket_paren(b: &[u8], lb: usize) -> Option<(usize, usize)> {
    // Allow 1 level of nested `[...]` and `(...)` matching TS regexes.
    let mut j = lb + 1;
    let mut bdepth = 0usize;
    let mut rb = None;
    while j < b.len() {
        if b[j] == b'[' {
            if bdepth >= 1 {
                return None;
            }
            bdepth += 1;
        } else if b[j] == b']' {
            if bdepth == 0 {
                rb = Some(j);
                break;
            }
            bdepth -= 1;
        }
        j += 1;
    }
    let rb = rb?;
    if b.get(rb + 1) != Some(&b'(') {
        return None;
    }
    let mut k = rb + 2;
    let mut pdepth = 0usize;
    while k < b.len() {
        if b[k] == b'(' {
            if pdepth >= 1 {
                return None;
            }
            pdepth += 1;
        } else if b[k] == b')' {
            if pdepth == 0 {
                return Some((rb, k));
            }
            pdepth -= 1;
        }
        k += 1;
    }
    None
}

fn unwrap_autolinks(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'<' {
            if let Some(rel) = s[i + 1..].find('>') {
                let inner = &s[i + 1..i + 1 + rel];
                if is_visible_autolink(inner) {
                    out.push_str(inner);
                    i += rel + 2;
                    continue;
                }
            } else {
                out.push_str(&s[i..]);
                break;
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_visible_autolink(inner: &str) -> bool {
    if inner.is_empty() || inner.chars().any(|c| c.is_whitespace() || c == '<' || c == '>') {
        return false;
    }
    if let Some((scheme, _)) = inner.split_once(':') {
        let sb = scheme.as_bytes();
        if (2..=32).contains(&sb.len())
            && sb[0].is_ascii_alphabetic()
            && sb[1..].iter().all(|&c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'.' | b'-'))
        {
            return true;
        }
    }
    if let Some((user, host)) = inner.split_once('@') {
        return !user.is_empty() && !host.is_empty() && !host.contains('@');
    }
    false
}

fn strip_delim_pair(s: &str, delim: &str, word_bounded: bool) -> String {
    if !s.contains(delim) {
        return s.to_string();
    }
    let dlen = delim.len();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        if s[i..].starts_with(delim) {
            let open_ok = !word_bounded
                || !s[..i]
                    .chars()
                    .next_back()
                    .is_some_and(|c| c.is_alphanumeric() || c == '_');
            let next_ok = s[i + dlen..]
                .chars()
                .next()
                .is_some_and(|c| !c.is_whitespace());
            if open_ok && next_ok {
                let mut search = i + dlen;
                let mut found = None;
                while let Some(rel) = s[search..].find(delim) {
                    let close = search + rel;
                    let prev_ok = close > i + dlen
                        && s[..close]
                            .chars()
                            .next_back()
                            .is_some_and(|c| !c.is_whitespace());
                    let after_ok = !word_bounded
                        || !s[close + dlen..]
                            .chars()
                            .next()
                            .is_some_and(|c| c.is_alphanumeric() || c == '_');
                    if prev_ok && after_ok {
                        found = Some(close);
                        break;
                    }
                    search = close + 1;
                }
                if let Some(close) = found {
                    out.push_str(&s[i + dlen..close]);
                    i = close + dlen;
                    continue;
                } else {
                    out.push_str(&s[i..]);
                    break;
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn container_and_fence_helpers() {
        assert_eq!(remove_container_prefix("  > - ```rust"), "```rust");
        assert_eq!(remove_container_prefix("12.   hello"), "hello");
        assert_eq!(fence_run("> ```rust"), Some(('`', 3, "rust")));
        assert_eq!(fence_run("```a`b"), None);
        assert!(closes_fence("> ````  ", '`', 3));
        assert!(!closes_fence("``", '`', 3));
    }

    #[test]
    fn relax_underscore_cjk_and_protections() {
        assert_eq!(relax_underscore_emphasis("这是_中文_测试"), "这是*中文*测试");
        assert_eq!(relax_underscore_emphasis("__加粗中文__"), "**加粗中文**");
        assert_eq!(relax_underscore_emphasis("_ascii_only_"), "_ascii_only_");
        assert_eq!(
            relax_underscore_emphasis("路径 /tmp/中文_测试_文件.txt 与 `_中文_`"),
            "路径 /tmp/中文_测试_文件.txt 与 `_中文_`"
        );
        assert_eq!(
            relax_underscore_emphasis("[ref]: https://a.com/中文_路径\n[^1]: _中文_脚注"),
            "[ref]: https://a.com/中文_路径\n[^1]: *中文*脚注"
        );
    }

    #[test]
    fn currency_dollars_and_math() {
        assert_eq!(escape_currency_dollars("$5 到 $10"), "\\$5 到 \\$10");
        assert_eq!(escape_currency_dollars("$5-$10"), "\\$5-\\$10");
        assert_eq!(escape_currency_dollars("公式 $x + y$ 与 $$a+b$$"), "公式 $x + y$ 与 $$a+b$$");
        assert_eq!(escape_currency_dollars("$5 到 $10，公式 $x$"), "\\$5 到 \\$10，公式 $x$");
    }

    #[test]
    fn slash_math_normalization() {
        assert_eq!(normalize_slash_math(r"值 \( a + b \) 和 \\(x\)"), r"值 $a + b$ 和 \\(x\)");
        assert_eq!(
            normalize_slash_math("> \\[\n> E = mc^2\n> \\]"),
            "> $$\n> E = mc^2\n> $$"
        );
        // Unclosed streaming tail preserved verbatim.
        assert_eq!(normalize_slash_math(r"公式 \( x + y"), r"公式 \( x + y");
    }

    #[test]
    fn align_list_fences_cases() {
        let src = "1. Step one\n```rust\nlet x = 1;\n```\n2. Step two";
        assert_eq!(
            align_list_fences(src),
            "1. Step one\n   ```rust\n   let x = 1;\n   ```\n2. Step two"
        );
        let restarted = "1. A\n\n```\ncode\n```\n\n1. Fresh";
        assert_eq!(align_list_fences(restarted), restarted);
        let cite = "- Ref\n```10:20:src/lib.rs\nfn a() {}\n```";
        assert_eq!(
            align_list_fences(cite),
            "- Ref\n  ```10:20:src/lib.rs\n  fn a() {}\n  ```"
        );
    }

    #[test]
    fn bare_urls_tilde_and_cjk_emphasis() {
        assert_eq!(
            protect_bare_urls("访问 https://example.com/a(b)！和 www.example.com/docs."),
            "访问 <https://example.com/a(b)>！和 [www.example.com/docs](http://www.example.com/docs)."
        );
        assert_eq!(
            protect_bare_urls("https://example.com:99999/bad [https://a.com](https://a.com)"),
            "https://example.com:99999/bad [https://a.com](https://a.com)"
        );
        assert_eq!(
            protect_single_tilde("~1.18 GiB ~2.5 GiB ~~old~~"),
            "\\~1.18 GiB \\~2.5 GiB ~~old~~"
        );
        assert_eq!(cjk_friendly_emphasis("**结论：**正文"), "**结论：\u{200B}**正文");
        assert_eq!(cjk_friendly_emphasis("~~旧值：~~新值"), "~~旧值：\u{200B}~~新值");
    }

    #[test]
    fn streaming_tail_and_visible_text() {
        let (rep, open) = repair_streaming_tail("说明 **加粗 `code");
        assert!(!open);
        assert_eq!(rep, "说明 **加粗 `code`**");

        let (rep_link, open_link) = repair_streaming_tail("见 [文档](https://example.co");
        assert!(!open_link);
        assert_eq!(rep_link, "见 文档");

        let (fence_rep, fence_open) = repair_streaming_tail("```rs\nfn main() {");
        assert!(fence_open);
        assert_eq!(fence_rep, "```rs\nfn main() {");

        let vis = visible_text_fast("## Title ##\n- [x] **bold** [link](https://a.com) `code`\n| A | B |\n| - | - |\n| 1 | 2 |\n```rs\nlet x = 1;\n```");
        assert_eq!(vis, "Title\nbold link code\nAB\n12\nrs\nlet x = 1;");
    }

    #[test]
    fn valid_tld_handles_non_ascii_without_panic() {
        // P0-2: non-ASCII TLD (e.g. `www.example.中文`) must never slice across UTF-8 boundaries.
        assert_eq!(
            protect_bare_urls("访问 www.example.中文 和 www.example.xn--p1ai"),
            "访问 www.example.中文 和 [www.example.xn--p1ai](http://www.example.xn--p1ai)"
        );
    }

    #[test]
    fn normalize_slash_math_is_linear_on_unclosed_brackets() {
        // P1-5: 15,000 unclosed `\[` lines must finish in linear time (no O(N^2) rescan).
        let input = "\\[\n".repeat(15_000);
        let t0 = std::time::Instant::now();
        let out = normalize_slash_math(&input);
        let elapsed = t0.elapsed();
        assert_eq!(out, input);
        assert!(
            elapsed.as_millis() < 500,
            "normalize_slash_math took too long: {elapsed:?}"
        );

        // Ensure a valid `\[...\]` after a fence still normalizes when earlier `\[` were blocked by the fence.
        let mixed = format!("{}```\n\\]\n```\n\\[\nx + 1\n\\]", "\\[\n".repeat(50));
        let mixed_out = normalize_slash_math(&mixed);
        assert!(mixed_out.ends_with("$$\nx + 1\n$$"));
    }

    #[test]
    fn visible_text_fast_is_linear_on_unclosed_delimiters() {
        // P1-5: 20,000 unclosed `*a ` tokens must finish in linear time (no O(N^2) rescan).
        let input = "*a ".repeat(20_000);
        let t0 = std::time::Instant::now();
        let out = visible_text_fast(&input);
        let elapsed = t0.elapsed();
        assert_eq!(out, input);
        assert!(
            elapsed.as_millis() < 500,
            "visible_text_fast took too long: {elapsed:?}"
        );
    }

    #[test]
    fn cjk_emphasis_and_relax_underscore_protect_link_targets_and_math() {
        // Link targets with `*`/`~` and CJK on the same line must never receive `\u{200B}`.
        assert_eq!(
            cjk_friendly_emphasis("[中文链接](https://example.com/中文:*a~~b) 与 **结论：**正文"),
            "[中文链接](https://example.com/中文:*a~~b) 与 **结论：\u{200B}**正文"
        );
        assert_eq!(
            cjk_friendly_emphasis("访问 <https://example.com/中文:*a> 与 **结论：**正文"),
            "访问 <https://example.com/中文:*a> 与 **结论：\u{200B}**正文"
        );
        // Inline and display math spans must never receive `\u{200B}` or `_` -> `*` rewrites.
        assert_eq!(
            cjk_friendly_emphasis("公式 $a:*中文$ 与 $$b:*中文$$ 与 **结论：**正文"),
            "公式 $a:*中文$ 与 $$b:*中文$$ 与 **结论：\u{200B}**正文"
        );
        assert_eq!(
            cjk_friendly_emphasis("$$\na:*中文\n$$\n**结论：**正文"),
            "$$\na:*中文\n$$\n**结论：\u{200B}**正文"
        );
        assert_eq!(
            relax_underscore_emphasis("公式 $x + _中文_ + y$ 与 _正文_"),
            "公式 $x + _中文_ + y$ 与 *正文*"
        );
        assert_eq!(
            relax_underscore_emphasis(r"公式 \(x + _中文_ + y\) 与 _正文_"),
            r"公式 \(x + _中文_ + y\) 与 *正文*"
        );
        assert_eq!(
            relax_underscore_emphasis(r"\[ \text{甲}_{1} + \text{乙}_{2} \] 与 _正文_"),
            r"\[ \text{甲}_{1} + \text{乙}_{2} \] 与 *正文*"
        );
        assert_eq!(
            relax_underscore_emphasis("\\[\n\\text{甲}_{1} + \\text{乙}_{2}\n\\]\n_正文_"),
            "\\[\n\\text{甲}_{1} + \\text{乙}_{2}\n\\]\n*正文*"
        );
        assert_eq!(
            relax_underscore_emphasis("$$\n_中文_ + a\n$$\n_正文_"),
            "$$\n_中文_ + a\n$$\n*正文*"
        );
        assert_eq!(
            relax_underscore_emphasis("见 [链接](https://example.com/_中文_路径) 和 _正文_"),
            "见 [链接](https://example.com/_中文_路径) 和 *正文*"
        );
    }
}
