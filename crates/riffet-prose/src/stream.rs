//! Incremental streaming document session (`StreamDoc`) with global
//! link/footnote definition symbol-table invalidation and bounded LRU handle pool.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use crate::ir::*;
use crate::parser::{
    compute_block_hash, compute_block_id, compute_heading_id, derive_child_salt, parse_document,
    parse_fragment, slugify,
};
use crate::preprocess::{closes_fence, fence_run};

const MAX_STREAM_HANDLES: usize = 64;

// Web may omit only the prefix returned as settled on the previous call. Newly
// settled blocks get new flags/hashes and must cross the wire once more.
#[derive(Clone, Copy, Default)]
pub(crate) struct PublishedPrefix {
    pub blocks: usize,
    pub headings: usize,
    pub visible_u16: u32,
    visible_bytes: usize,
}

pub struct StreamDoc {
    published: PublishedPrefix,
    flags: u32,
    // Full-input callers keep the settled prefix only. Web patches also need the active tail.
    source: String,
    settled_bytes: usize,
    settled_src_u16: u32,
    settled_blocks: Vec<DisplayBlock>,
    settled_visible_text: String,
    settled_visible_u16: u32,
    settled_headings: Vec<HeadingEntry>,
    settled_heading_ordinal: u32,
    settled_slug_counts: HashMap<String, u32>,
    defs_hash: u64,
}

impl StreamDoc {
    pub fn new(flags: u32) -> Self {
        Self {
            published: PublishedPrefix::default(),
            flags,
            source: String::new(),
            settled_bytes: 0,
            settled_src_u16: 0,
            settled_blocks: Vec::new(),
            settled_visible_text: String::new(),
            settled_visible_u16: 0,
            settled_headings: Vec::new(),
            settled_heading_ordinal: 0,
            settled_slug_counts: HashMap::new(),
            defs_hash: 0,
        }
    }

    /// Parse the active tail when previous definitions and settled input permit.
    /// This entry point always materializes the full resulting document.
    pub fn update(&mut self, full_text: &str, is_streaming: bool) -> ProseDocument {
        self.update_frame(full_text, is_streaming, false).1
    }

    fn update_frame(
        &mut self,
        full_text: &str,
        is_streaming: bool,
        delta: bool,
    ) -> (PublishedPrefix, ProseDocument) {
        let matches = full_text.starts_with(&self.source[..self.settled_bytes]);
        let keep = if matches { self.settled_bytes } else { 0 };
        let frame = self.parse_frame(full_text, matches, is_streaming, delta);
        self.source.truncate(keep.min(self.settled_bytes));
        self.source
            .push_str(&full_text[self.source.len()..self.settled_bytes]);
        frame
    }

    /// A zero base replaces the source and emits a full document. Otherwise the caller
    /// verified the prefix before encoding and only the suffix crossed the WASM boundary.
    fn patch_frame(
        &mut self,
        input: &str,
        base: usize,
        is_streaming: bool,
    ) -> Option<(PublishedPrefix, ProseDocument)> {
        if base != 0 && base != self.source.len() {
            return None;
        }
        let mut source = std::mem::take(&mut self.source);
        let matches = base != 0 || input.starts_with(&source[..self.settled_bytes]);
        source.truncate(base);
        source.push_str(input);
        let frame = self.parse_frame(&source, matches, is_streaming, base != 0);
        if is_streaming {
            self.source = source;
        }
        Some(frame)
    }

    fn parse_frame(
        &mut self,
        full_text: &str,
        matches: bool,
        is_streaming: bool,
        delta: bool,
    ) -> (PublishedPrefix, ProseDocument) {
        let effective_flags = if is_streaming {
            self.flags | FLAG_STREAMING
        } else {
            self.flags & !FLAG_STREAMING
        };

        let prefix_matches = self.defs_hash == 0
            && self.settled_bytes > 0
            && !self.settled_blocks.is_empty()
            && matches;

        // Only scan the dirty tail when the settled prefix is intact; full scan otherwise.
        let tail_defs_hash = if prefix_matches {
            compute_definitions_hash(&full_text[self.settled_bytes..])
        } else {
            compute_definitions_hash(full_text)
        };

        let can_reuse = prefix_matches && tail_defs_hash == 0;

        if !can_reuse {
            self.reset_settled();
            let mut doc = parse_document(full_text, effective_flags);
            self.defs_hash = tail_defs_hash;
            if is_streaming && tail_defs_hash == 0 {
                self.try_advance_settled(full_text);
            }
            doc.settled_prefix_blocks = 0;
            return (PublishedPrefix::default(), doc);
        }

        // Parse ONLY the dirty active tail!
        let tail = &full_text[self.settled_bytes..];
        let tail_flags = effective_flags & !FLAG_USER_QUOTE_CHIP;
        let tail_doc = parse_document(tail, tail_flags);

        let mut omit = if delta {
            self.published
        } else {
            PublishedPrefix::default()
        };
        self.published = PublishedPrefix {
            blocks: self.settled_blocks.len(),
            headings: self.settled_headings.len(),
            visible_u16: self.settled_visible_u16,
            visible_bytes: self.settled_visible_text.len(),
        };
        let settled_count = self.settled_blocks.len() as u32;
        let changed = &self.settled_blocks[omit.blocks..];
        let mut combined_blocks = Vec::with_capacity(changed.len() + tail_doc.blocks.len());
        combined_blocks.extend(changed.iter().cloned());

        // TextDecoder removes the leading BOM of a byte string. Keep the text
        // whole when slicing would shift that boundary (blocks are still shared).
        let suffix = &self.settled_visible_text[omit.visible_bytes..];
        if omit.visible_bytes > 0
            && (self.settled_visible_text.starts_with('\u{feff}')
                || suffix.starts_with('\u{feff}')
                || (suffix.is_empty() && tail_doc.visible_text.starts_with('\u{feff}')))
        {
            omit.visible_bytes = 0;
            omit.visible_u16 = 0;
        }
        let mut visible_text = self.settled_visible_text[omit.visible_bytes..].to_owned();
        let mut vis_offset = self.settled_visible_u16;
        if !self.settled_visible_text.is_empty()
            && !tail_doc.visible_text.is_empty()
            && !self.settled_visible_text.ends_with('\n')
        {
            visible_text.push('\n');
            vis_offset += 1;
        }
        visible_text.push_str(&tail_doc.visible_text);

        let changed_headings = &self.settled_headings[omit.headings..];
        let mut headings = Vec::with_capacity(changed_headings.len() + tail_doc.headings.len());
        headings.extend(changed_headings.iter().cloned());

        let mut tail_heading_ordinal = self.settled_heading_ordinal;
        let mut tail_slug_counts = self.settled_slug_counts.clone();
        let block_ord_base = self.settled_blocks.len();
        let tail_len = tail_doc.blocks.len();

        for (local_idx, mut b) in tail_doc.blocks.into_iter().enumerate() {
            let global_ordinal = block_ord_base + local_idx;
            let is_last_streaming = is_streaming && local_idx + 1 == tail_len;
            rebase_block(
                &mut b,
                0,
                global_ordinal,
                self.settled_src_u16,
                vis_offset,
                &mut headings,
                &mut tail_heading_ordinal,
                &mut tail_slug_counts,
                is_last_streaming,
            );
            combined_blocks.push(b);
        }

        let doc = ProseDocument {
            flags: effective_flags,
            settled_prefix_blocks: settled_count,
            visible_text,
            blocks: combined_blocks,
            headings,
            footnotes: tail_doc.footnotes,
        };

        if is_streaming {
            self.try_advance_settled(full_text);
        } else {
            self.reset_settled();
        }
        (omit, doc)
    }

    fn reset_settled(&mut self) {
        self.published = PublishedPrefix::default();
        self.settled_bytes = 0;
        self.settled_src_u16 = 0;
        self.settled_blocks.clear();
        self.settled_visible_text.clear();
        self.settled_visible_u16 = 0;
        self.settled_headings.clear();
        self.settled_heading_ordinal = 0;
        self.settled_slug_counts.clear();
    }

    fn try_advance_settled(&mut self, full_text: &str) {
        let base = self.settled_bytes;
        let tail = &full_text[base..];
        let Some(rel_split) = find_safe_settled_boundary(tail) else {
            return;
        };
        let split_byte = base + rel_split;
        if split_byte <= base || split_byte >= full_text.len() {
            return;
        }
        let delta = &full_text[base..split_byte];
        let delta_flags = if base > 0 {
            self.flags & !(FLAG_STREAMING | FLAG_USER_QUOTE_CHIP)
        } else {
            self.flags & !FLAG_STREAMING
        };
        let mut delta_doc = parse_document(delta, delta_flags);
        let vis_offset = if !self.settled_visible_text.is_empty()
            && !delta_doc.visible_text.is_empty()
            && !self.settled_visible_text.ends_with('\n')
        {
            self.settled_visible_text.push('\n');
            self.settled_visible_u16 += 1;
            self.settled_visible_u16
        } else {
            self.settled_visible_u16
        };
        let block_ord_base = self.settled_blocks.len();
        for (local_idx, b) in delta_doc.blocks.iter_mut().enumerate() {
            b.flags |= BLOCK_FLAG_SETTLED;
            let global_ordinal = block_ord_base + local_idx;
            rebase_block(
                b,
                0,
                global_ordinal,
                self.settled_src_u16,
                vis_offset,
                &mut self.settled_headings,
                &mut self.settled_heading_ordinal,
                &mut self.settled_slug_counts,
                false,
            );
        }
        self.settled_bytes = split_byte;
        self.settled_src_u16 += utf16_len(delta);
        self.settled_visible_text.push_str(&delta_doc.visible_text);
        self.settled_visible_u16 += utf16_len(&delta_doc.visible_text);
        self.settled_blocks.extend(delta_doc.blocks);
    }
}

fn offset_runs(runs: &mut [InlineRun], src_off: u32, vis_off: u32) {
    for r in runs.iter_mut() {
        r.src_utf16_start = r.src_utf16_start.saturating_add(src_off);
        r.src_utf16_end = r.src_utf16_end.saturating_add(src_off);
        r.vis_utf16_start = r.vis_utf16_start.saturating_add(vis_off);
        r.vis_utf16_end = r.vis_utf16_end.saturating_add(vis_off);
    }
}

#[allow(clippy::too_many_arguments)]
fn rebase_block(
    b: &mut DisplayBlock,
    parent_salt: u64,
    ordinal_idx: usize,
    src_off: u32,
    vis_off: u32,
    headings: &mut Vec<HeadingEntry>,
    heading_ordinal: &mut u32,
    slug_counts: &mut HashMap<String, u32>,
    is_last_streaming: bool,
) {
    b.src_utf16_start = b.src_utf16_start.saturating_add(src_off);
    b.src_utf16_end = b.src_utf16_end.saturating_add(src_off);
    b.vis_utf16_start = b.vis_utf16_start.saturating_add(vis_off);
    b.vis_utf16_end = b.vis_utf16_end.saturating_add(vis_off);
    let kind_id = b.kind_id();

    match &mut b.payload {
        BlockPayload::Prose { runs } | BlockPayload::QuoteChip { runs, .. } => {
            offset_runs(runs, src_off, vis_off);
            b.id = compute_block_id(parent_salt, ordinal_idx, kind_id, b.src_utf16_start);
        }
        BlockPayload::Heading {
            level,
            ordinal,
            slug,
            runs,
        } => {
            offset_runs(runs, src_off, vis_off);
            let title: String = runs
                .iter()
                .filter(|r| (r.style & STYLE_NON_COPYABLE) == 0)
                .map(|r| r.text.as_str())
                .collect();
            *heading_ordinal += 1;
            *ordinal = *heading_ordinal;
            *slug = slugify(&title, slug_counts);
            b.id = compute_heading_id(parent_salt, ordinal_idx, *level, slug);
            if !is_last_streaming && !title.trim().is_empty() {
                headings.push(HeadingEntry {
                    level: *level,
                    ordinal: *ordinal,
                    block_id: b.id,
                    vis_utf16: b.vis_utf16_start,
                    src_utf16: b.src_utf16_start,
                    title,
                    slug: slug.clone(),
                });
            }
        }
        BlockPayload::Table { rows, .. } => {
            for row in rows.iter_mut() {
                for cell in row.iter_mut() {
                    offset_runs(&mut cell.runs, src_off, vis_off);
                }
            }
            b.id = compute_block_id(parent_salt, ordinal_idx, kind_id, b.src_utf16_start);
        }
        BlockPayload::Callout { blocks, .. } => {
            let child_salt =
                derive_child_salt(parent_salt, ordinal_idx, kind_id, b.src_utf16_start, 0);
            for (ci, c) in blocks.iter_mut().enumerate() {
                rebase_block(
                    c,
                    child_salt,
                    ci,
                    src_off,
                    vis_off,
                    headings,
                    heading_ordinal,
                    slug_counts,
                    false,
                );
            }
            b.id = compute_block_id(parent_salt, ordinal_idx, kind_id, b.src_utf16_start);
        }
        BlockPayload::Details {
            summary, blocks, ..
        } => {
            offset_runs(summary, src_off, vis_off);
            let child_salt =
                derive_child_salt(parent_salt, ordinal_idx, kind_id, b.src_utf16_start, 0);
            for (ci, c) in blocks.iter_mut().enumerate() {
                rebase_block(
                    c,
                    child_salt,
                    ci,
                    src_off,
                    vis_off,
                    headings,
                    heading_ordinal,
                    slug_counts,
                    false,
                );
            }
            b.id = compute_block_id(parent_salt, ordinal_idx, kind_id, b.src_utf16_start);
        }
        BlockPayload::Tabs { tabs } => {
            for (ti, t) in tabs.iter_mut().enumerate() {
                let child_salt = derive_child_salt(
                    parent_salt,
                    ordinal_idx,
                    kind_id,
                    b.src_utf16_start,
                    ti,
                );
                for (ci, c) in t.blocks.iter_mut().enumerate() {
                    rebase_block(
                        c,
                        child_salt,
                        ci,
                        src_off,
                        vis_off,
                        headings,
                        heading_ordinal,
                        slug_counts,
                        false,
                    );
                }
            }
            b.id = compute_block_id(parent_salt, ordinal_idx, kind_id, b.src_utf16_start);
        }
        BlockPayload::Steps { items } => {
            for s in items.iter_mut() {
                offset_runs(&mut s.detail, src_off, vis_off);
            }
            b.id = compute_block_id(parent_salt, ordinal_idx, kind_id, b.src_utf16_start);
        }
        BlockPayload::FootnoteSection { items } => {
            for f in items.iter_mut() {
                offset_runs(&mut f.runs, src_off, vis_off);
            }
            b.id = compute_block_id(parent_salt, ordinal_idx, kind_id, b.src_utf16_start);
        }
        _ => {
            b.id = compute_block_id(parent_salt, ordinal_idx, kind_id, b.src_utf16_start);
        }
    }
    b.hash = compute_block_hash(b);
}

/// Computes a fingerprint of any link-reference (`[id]: url`) or footnote (`[^id]: ...`)
/// definitions in the document. Returns `0` when none exist.
fn compute_definitions_hash(text: &str) -> u64 {
    let mut found = false;
    let mut acc = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    for line in text.split('\n') {
        let l = line.strip_suffix('\r').unwrap_or(line);
        if let Some((ch, sz)) = fence {
            if closes_fence(l, ch, sz) {
                fence = None;
            }
            continue;
        }
        if let Some((ch, sz, _)) = fence_run(l) {
            fence = Some((ch, sz));
            continue;
        }
        let trimmed = l.trim_start();
        if trimmed.starts_with('[') {
            if let Some(close) = trimmed.find("]:") {
                if close > 1 {
                    found = true;
                    acc.extend_from_slice(trimmed.as_bytes());
                    acc.push(b'\n');
                }
            }
        }
    }
    if found {
        fnv1a64(&acc).max(1)
    } else {
        0
    }
}

/// Finds the latest safe top-level split byte boundary before the final active block
/// (blank line outside fences/directives/math followed by a column-0 non-list line).
fn find_safe_settled_boundary(text: &str) -> Option<usize> {
    if text.contains('\r') {
        return None;
    }
    let mut fence: Option<(char, usize)> = None;
    let mut in_math = false;
    let mut directive_depth: usize = 0;
    let mut saw_blank = false;
    let mut last_safe: Option<usize> = None;

    let mut pos = 0usize;
    for raw in text.split_inclusive('\n') {
        let line = raw.strip_suffix('\n').unwrap_or(raw);
        if let Some((ch, sz)) = fence {
            if closes_fence(line, ch, sz) {
                fence = None;
            }
            pos += raw.len();
            continue;
        }
        if in_math {
            if line.trim() == "$$" || line.trim() == "\\]" {
                in_math = false;
            }
            pos += raw.len();
            continue;
        }
        let trimmed = line.trim();
        if trimmed.starts_with(":::") {
            if trimmed == ":::" {
                directive_depth = directive_depth.saturating_sub(1);
            } else {
                directive_depth += 1;
            }
            saw_blank = false;
            pos += raw.len();
            continue;
        }
        if trimmed.starts_with("<details") {
            directive_depth += 1;
            saw_blank = false;
            pos += raw.len();
            continue;
        }
        if trimmed.starts_with("</details>") {
            directive_depth = directive_depth.saturating_sub(1);
            saw_blank = false;
            pos += raw.len();
            continue;
        }
        if directive_depth == 0 {
            if trimmed.is_empty() {
                saw_blank = true;
                pos += raw.len();
                continue;
            }
            if saw_blank
                && !line.starts_with(' ')
                && !line.starts_with('\t')
                && !is_list_start(line)
                && !line.starts_with('>')
            {
                last_safe = Some(pos);
            }
            saw_blank = false;
            if let Some((ch, sz, _)) = fence_run(line) {
                fence = Some((ch, sz));
            } else if trimmed == "$$" || trimmed == "\\[" {
                in_math = true;
            }
        }
        pos += raw.len();
    }

    // Keep at least the trailing block in the live tail region.
    last_safe.filter(|&b| b > 0 && b < text.len())
}

fn is_list_start(line: &str) -> bool {
    let b = line.as_bytes();
    if b.is_empty() {
        return false;
    }
    if matches!(b[0], b'-' | b'+' | b'*') && matches!(b.get(1), Some(b' ') | Some(b'\t')) {
        return true;
    }
    if b[0].is_ascii_digit() {
        let mut i = 0;
        while i < b.len() && i < 9 && b[i].is_ascii_digit() {
            i += 1;
        }
        if i < b.len()
            && matches!(b[i], b'.' | b')')
            && matches!(b.get(i + 1), Some(b' ') | Some(b'\t'))
        {
            return true;
        }
    }
    false
}

// ── Global Bounded Stream Handle Pool ─────────────────────────────────────────

struct HandlePool {
    next_id: u64,
    entries: HashMap<u64, (u64 /*touch_seq*/, StreamDoc)>,
    touch_seq: u64,
}

impl HandlePool {
    fn new() -> Self {
        Self {
            next_id: 1,
            entries: HashMap::new(),
            touch_seq: 0,
        }
    }
}

fn pool() -> &'static Mutex<HandlePool> {
    static POOL: OnceLock<Mutex<HandlePool>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(HandlePool::new()))
}

pub fn stream_new(flags: u32) -> u64 {
    let Ok(mut guard) = pool().lock() else {
        return 0;
    };
    if guard.entries.len() >= MAX_STREAM_HANDLES {
        if let Some((&oldest_id, _)) = guard.entries.iter().min_by_key(|(_, (seq, _))| *seq) {
            guard.entries.remove(&oldest_id);
        }
    }
    let id = guard.next_id;
    guard.next_id = guard.next_id.wrapping_add(1).max(1);
    guard.touch_seq += 1;
    let seq = guard.touch_seq;
    guard.entries.insert(id, (seq, StreamDoc::new(flags)));
    id
}

pub fn stream_update(handle: u64, full_text: &str, is_streaming: bool) -> ProseDocument {
    stream_frame(handle, full_text, is_streaming, false).1
}

pub(crate) fn stream_frame(
    handle: u64,
    full_text: &str,
    is_streaming: bool,
    delta: bool,
) -> (PublishedPrefix, ProseDocument) {
    if let Some(frame) = with_stream(handle, |doc| {
        doc.update_frame(full_text, is_streaming, delta)
    }) {
        return frame;
    }
    let flags = if is_streaming {
        DEFAULT_PARSE_FLAGS | FLAG_STREAMING
    } else {
        DEFAULT_PARSE_FLAGS
    };
    (PublishedPrefix::default(), parse_document(full_text, flags))
}

pub(crate) fn stream_patch(
    handle: u64,
    input: &str,
    base: usize,
    is_streaming: bool,
) -> Option<(PublishedPrefix, ProseDocument)> {
    // An evicted handle cannot interpret the suffix as a standalone document.
    with_stream(handle, |doc| doc.patch_frame(input, base, is_streaming))?
}

fn with_stream<T>(handle: u64, update: impl FnOnce(&mut StreamDoc) -> T) -> Option<T> {
    let mut guard = pool().lock().ok()?;
    guard.touch_seq += 1;
    let seq = guard.touch_seq;
    let (tseq, doc) = guard.entries.get_mut(&handle)?;
    *tseq = seq;
    Some(update(doc))
}

pub fn stream_free(handle: u64) {
    if let Ok(mut guard) = pool().lock() {
        guard.entries.remove(&handle);
    }
}

// Keep unused import lint clean while exposing parse_fragment for future delta hooks.
#[allow(dead_code)]
fn _touch_parse_fragment() {
    let _ = parse_fragment;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incremental_stream_reuses_settled_prefix_blocks() {
        let mut s = StreamDoc::new(DEFAULT_PARSE_FLAGS);
        let d1 = s.update("# Heading\n\nFirst settled paragraph.\n\nSecond **typing", true);
        assert_eq!(d1.blocks.len(), 3);
        assert_eq!(d1.settled_prefix_blocks, 0);

        let d2 = s.update(
            "# Heading\n\nFirst settled paragraph.\n\nSecond **typing more**",
            true,
        );
        assert!(d2.settled_prefix_blocks >= 2, "expected settled prefix reuse");
        assert_eq!(d2.blocks.len(), 3);
        assert!(d2.visible_text.contains("First settled paragraph."));
        assert!(d2.visible_text.contains("Second typing more"));
    }

    #[test]
    fn stream_recomputes_unique_block_ids_and_heading_slugs_across_settled_and_tail() {
        // P1-1: repeated headings and blocks across settled prefix and tail must never collide
        // on `block.id` or `Heading.slug`, and must match `HeadingEntry.block_id`/`slug`.
        use std::collections::HashSet;

        let mut s = StreamDoc::new(DEFAULT_PARSE_FLAGS);
        let t1 = "# Intro\n\nPara A.\n\n# Intro\n\nTyping";
        let d1 = s.update(t1, true);
        assert_eq!(d1.blocks.len(), 4);

        let t2 = "# Intro\n\nPara A.\n\n# Intro\n\nPara B.\n\n# Intro\n\nPara C.";
        let d2 = s.update(t2, true);
        assert!(d2.settled_prefix_blocks >= 2, "expected settled reuse on t2");

        let t3 = "# Intro\n\nPara A.\n\n# Intro\n\nPara B.\n\n# Intro\n\nPara C.\n\nTail";
        let d3 = s.update(t3, true);
        assert!(d3.settled_prefix_blocks >= 4, "expected settled advance on t3");
        assert_eq!(d3.blocks.len(), 7);

        let ids: HashSet<u64> = d3.blocks.iter().map(|b| b.id).collect();
        assert_eq!(ids.len(), d3.blocks.len(), "duplicate block.id in StreamDoc");

        let slugs: Vec<&str> = d3.headings.iter().map(|h| h.slug.as_str()).collect();
        assert_eq!(slugs, vec!["intro", "intro-2", "intro-3"]);
        let ordinals: Vec<u32> = d3.headings.iter().map(|h| h.ordinal).collect();
        assert_eq!(ordinals, vec![1, 2, 3]);

        // Every HeadingEntry must match its corresponding DisplayBlock's id, ordinal, and slug.
        let heading_blocks: Vec<&DisplayBlock> = d3
            .blocks
            .iter()
            .filter(|b| matches!(b.payload, BlockPayload::Heading { .. }))
            .collect();
        assert_eq!(heading_blocks.len(), d3.headings.len());
        for (hb, he) in heading_blocks.iter().zip(d3.headings.iter()) {
            assert_eq!(hb.id, he.block_id);
            if let BlockPayload::Heading { ordinal, slug, .. } = &hb.payload {
                assert_eq!(*ordinal, he.ordinal);
                assert_eq!(slug, &he.slug);
            }
        }

        // Compare final block IDs and slugs against a clean full `parse_document`.
        let full = parse_document(t3, DEFAULT_PARSE_FLAGS | FLAG_STREAMING);
        assert_eq!(
            d3.blocks.iter().map(|b| b.id).collect::<Vec<_>>(),
            full.blocks.iter().map(|b| b.id).collect::<Vec<_>>()
        );
        assert_eq!(d3.headings, full.headings);
    }
}
