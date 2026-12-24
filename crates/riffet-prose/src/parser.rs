//! `pulldown-cmark 0.13` -> Flat `DisplayBlock[]` parser, `PlainTextMap` dual coordinate
//! builder, damped table column measurer, and cross-block `slice_selection`.

use std::collections::HashMap;
use std::ops::Range;

use pulldown_cmark::{
    Alignment, BlockQuoteKind, CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd,
};

use crate::diff::{is_diff_language, parse_diff};
use crate::directives::{
    extract_leading_user_quote, parse_artifact_fence, parse_inline_citation, parse_metrics_fence,
    parse_steps_fence, split_top_level_segments, Segment,
};
use crate::file_access::{
    code_file_mention, encode_visualization_href, local_image_path, markdown_link_target,
};
use crate::highlight::{highlight_lines, language_for_path, normalize_language};
use crate::ir::*;
use crate::math_layout::layout_math;
use crate::preprocess::{is_escaped, prepare_markdown};

const MAX_QUOTE_DEPTH: u8 = 12;
const MAX_LIST_DEPTH: u8 = 12;
const SHORT_CELL_WIDTH: usize = 16;

/// Parses a complete Markdown / rich-content document into the canonical Flat IR.
pub fn parse_document(markdown: &str, flags: u32) -> ProseDocument {
    let mut visible_text = String::with_capacity(markdown.len());
    let mut headings = Vec::new();
    let mut footnotes = Vec::new();
    let mut blocks = parse_fragment(
        markdown,
        flags,
        0,
        &mut visible_text,
        &mut headings,
        &mut footnotes,
        0,
    );

    if !footnotes.is_empty() {
        let mut items = Vec::with_capacity(footnotes.len());
        for f in &footnotes {
            let mut dummy_vis = String::new();
            let mut dummy_h = Vec::new();
            let mut dummy_f = Vec::new();
            let parsed = parse_fragment(
                &f.text,
                flags & !(FLAG_STREAMING | FLAG_USER_QUOTE_CHIP),
                0,
                &mut dummy_vis,
                &mut dummy_h,
                &mut dummy_f,
                2,
            );
            let mut runs = Vec::new();
            for pb in parsed {
                if let BlockPayload::Prose { runs: r } = pb.payload {
                    if !runs.is_empty() {
                        runs.push(InlineRun {
                            style: 0,
                            src_utf16_start: 0,
                            src_utf16_end: 0,
                            vis_utf16_start: 0,
                            vis_utf16_end: 0,
                            text: " ".into(),
                            payload: InlinePayload::Text,
                        });
                    }
                    runs.extend(r);
                }
            }
            if runs.is_empty() {
                runs.push(InlineRun {
                    style: 0,
                    src_utf16_start: 0,
                    src_utf16_end: 0,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    text: f.text.clone(),
                    payload: InlinePayload::Text,
                });
            }
            items.push(FootnoteItem {
                label: f.label.clone(),
                index: f.index,
                runs,
            });
        }
        blocks.push(DisplayBlock {
            id: 0,
            hash: 0,
            width_class: WidthClass::Wide,
            nesting: NestingMeta::default(),
            flags: 0,
            src_utf16_start: 0,
            src_utf16_end: 0,
            vis_utf16_start: 0,
            vis_utf16_end: 0,
            payload: BlockPayload::FootnoteSection { items },
        });
    }

    // Populate unified PlainTextMap (`visible_text` + `vis_utf16` on every block/run),
    // headings table, stable `id`, and content `hash`.
    visible_text.clear();
    headings.clear();
    let mut vis_u16: u32 = 0;
    let mut heading_ordinal: u32 = 0;
    let mut slug_counts: HashMap<String, u32> = HashMap::new();
    let is_streaming = (flags & FLAG_STREAMING) != 0;
    let total_top = blocks.len();

    for (idx, block) in blocks.iter_mut().enumerate() {
        let is_last_streaming = is_streaming && idx + 1 == total_top;
        finalize_block(
            block,
            0,
            idx,
            &mut visible_text,
            &mut vis_u16,
            &mut headings,
            &mut heading_ordinal,
            &mut slug_counts,
            is_last_streaming,
        );
    }

    ProseDocument {
        flags,
        settled_prefix_blocks: 0,
        visible_text,
        blocks,
        headings,
        footnotes,
    }
}

/// Parses a Markdown fragment (reused by `stream.rs` for O(tail) incremental parsing
/// and by `Details`/`Tabs`/`Callout` containers up to depth 2).
pub fn parse_fragment(
    markdown: &str,
    flags: u32,
    src_u16_base: u32,
    _vis_text: &mut String,
    _headings: &mut Vec<HeadingEntry>,
    footnotes: &mut Vec<FootnoteDef>,
    depth: u8,
) -> Vec<DisplayBlock> {
    let mut out = Vec::new();
    let mut body_slice = markdown;
    let mut body_u16_base = src_u16_base;

    if depth == 0 && (flags & FLAG_USER_QUOTE_CHIP) != 0 {
        if let Some((quote_body, rest)) = extract_leading_user_quote(markdown) {
            let preview = quote_body
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("")
                .trim()
                .to_string();
            let q_u16 = utf16_len(&quote_body);
            let mut q_vis = String::new();
            let mut q_h = Vec::new();
            let mut q_f = Vec::new();
            let parsed_q = parse_fragment(
                &quote_body,
                flags & !(FLAG_USER_QUOTE_CHIP | FLAG_STREAMING),
                src_u16_base,
                &mut q_vis,
                &mut q_h,
                &mut q_f,
                2,
            );
            let mut runs = Vec::new();
            for b in parsed_q {
                if let BlockPayload::Prose { runs: r } = b.payload {
                    runs.extend(r);
                }
            }
            if runs.is_empty() {
                runs.push(InlineRun {
                    style: 0,
                    src_utf16_start: src_u16_base,
                    src_utf16_end: src_u16_base + q_u16,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    text: quote_body.clone(),
                    payload: InlinePayload::Text,
                });
            }
            out.push(DisplayBlock {
                id: 0,
                hash: 0,
                width_class: WidthClass::Prose,
                nesting: NestingMeta::default(),
                flags: 0,
                src_utf16_start: src_u16_base,
                src_utf16_end: src_u16_base + q_u16,
                vis_utf16_start: 0,
                vis_utf16_end: 0,
                payload: BlockPayload::QuoteChip {
                    preview,
                    full_text: quote_body,
                    runs,
                },
            });
            let consumed = markdown.len().saturating_sub(rest.len());
            body_u16_base = src_u16_base + utf16_len(&markdown[..consumed]);
            body_slice = &markdown[consumed..];
        }
    }

    let extract_artifacts = (flags & FLAG_EXTRACT_ARTIFACTS) != 0;
    let segments = split_top_level_segments(body_slice, extract_artifacts, depth);
    let seg_count = segments.len();

    for (seg_idx, seg) in segments.into_iter().enumerate() {
        let seg_streaming = (flags & FLAG_STREAMING) != 0 && seg_idx + 1 == seg_count;
        match seg {
            Segment::ArtifactLine {
                reference,
                src_utf16_start,
                src_utf16_end,
            } => {
                let wide = reference.mode.as_deref() == Some("wide");
                let href = encode_visualization_href(&reference);
                let title = reference.title.unwrap_or_else(|| {
                    reference
                        .path
                        .rsplit('/')
                        .next()
                        .unwrap_or(&reference.path)
                        .to_string()
                });
                out.push(DisplayBlock {
                    id: 0,
                    hash: 0,
                    width_class: if wide {
                        WidthClass::Full
                    } else {
                        WidthClass::Wide
                    },
                    nesting: NestingMeta::default(),
                    flags: 0,
                    src_utf16_start: body_u16_base + src_utf16_start,
                    src_utf16_end: body_u16_base + src_utf16_end,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    payload: BlockPayload::Artifact {
                        path: reference.path,
                        title,
                        wide,
                        href,
                    },
                });
            }
            Segment::Details {
                open_default,
                summary,
                body,
                src_utf16_start,
                src_utf16_end,
            } => {
                let child_flags = if seg_streaming {
                    flags & !FLAG_USER_QUOTE_CHIP
                } else {
                    flags & !(FLAG_USER_QUOTE_CHIP | FLAG_STREAMING)
                };
                let mut dv = String::new();
                let mut dh = Vec::new();
                let child_blocks = parse_fragment(
                    &body,
                    child_flags,
                    body_u16_base + src_utf16_start,
                    &mut dv,
                    &mut dh,
                    footnotes,
                    (depth + 1).min(2),
                );
                let summary_runs = parse_inline_only(&summary, child_flags);
                let width_class = container_width_class(&child_blocks);
                out.push(DisplayBlock {
                    id: 0,
                    hash: 0,
                    width_class,
                    nesting: NestingMeta::default(),
                    flags: 0,
                    src_utf16_start: body_u16_base + src_utf16_start,
                    src_utf16_end: body_u16_base + src_utf16_end,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    payload: BlockPayload::Details {
                        open_default,
                        summary: summary_runs,
                        blocks: child_blocks,
                    },
                });
            }
            Segment::Tabs {
                tabs,
                src_utf16_start,
                src_utf16_end,
            } => {
                let child_flags = flags & !(FLAG_USER_QUOTE_CHIP | FLAG_STREAMING);
                let mut tab_items = Vec::with_capacity(tabs.len());
                for (label, tab_body) in tabs {
                    let mut dv = String::new();
                    let mut dh = Vec::new();
                    let child_blocks = parse_fragment(
                        &tab_body,
                        child_flags,
                        body_u16_base + src_utf16_start,
                        &mut dv,
                        &mut dh,
                        footnotes,
                        (depth + 1).min(2),
                    );
                    tab_items.push(TabItem {
                        label,
                        blocks: child_blocks,
                    });
                }
                out.push(DisplayBlock {
                    id: 0,
                    hash: 0,
                    width_class: WidthClass::Wide,
                    nesting: NestingMeta::default(),
                    flags: 0,
                    src_utf16_start: body_u16_base + src_utf16_start,
                    src_utf16_end: body_u16_base + src_utf16_end,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    payload: BlockPayload::Tabs { tabs: tab_items },
                });
            }
            Segment::CalloutDirective {
                tone,
                title,
                body,
                src_utf16_start,
                src_utf16_end,
            } => {
                let child_flags = if seg_streaming {
                    flags & !FLAG_USER_QUOTE_CHIP
                } else {
                    flags & !(FLAG_USER_QUOTE_CHIP | FLAG_STREAMING)
                };
                let mut dv = String::new();
                let mut dh = Vec::new();
                let child_blocks = parse_fragment(
                    &body,
                    child_flags,
                    body_u16_base + src_utf16_start,
                    &mut dv,
                    &mut dh,
                    footnotes,
                    (depth + 1).min(2),
                );
                let width_class = container_width_class(&child_blocks);
                out.push(DisplayBlock {
                    id: 0,
                    hash: 0,
                    width_class,
                    nesting: NestingMeta::default(),
                    flags: 0,
                    src_utf16_start: body_u16_base + src_utf16_start,
                    src_utf16_end: body_u16_base + src_utf16_end,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    payload: BlockPayload::Callout {
                        tone,
                        title,
                        blocks: child_blocks,
                    },
                });
            }
            Segment::Markdown {
                text,
                src_utf16_start,
            } => {
                let mut parsed = parse_markdown_segment(
                    &text,
                    flags,
                    seg_streaming,
                    body_u16_base + src_utf16_start,
                    footnotes,
                );
                out.append(&mut parsed);
            }
        }
    }

    out
}

fn parse_inline_only(text: &str, flags: u32) -> Vec<InlineRun> {
    let mut fn_defs = Vec::new();
    let blocks = parse_markdown_segment(text, flags & !FLAG_STREAMING, false, 0, &mut fn_defs);
    for b in blocks {
        if let BlockPayload::Prose { runs } = b.payload {
            return runs;
        }
    }
    if text.trim().is_empty() {
        Vec::new()
    } else {
        vec![InlineRun {
            style: 0,
            src_utf16_start: 0,
            src_utf16_end: utf16_len(text),
            vis_utf16_start: 0,
            vis_utf16_end: 0,
            text: text.trim().to_string(),
            payload: InlinePayload::Text,
        }]
    }
}

fn container_width_class(children: &[DisplayBlock]) -> WidthClass {
    let mut cls = WidthClass::Prose;
    for child in children {
        match child.width_class {
            WidthClass::Full => return WidthClass::Full,
            WidthClass::Wide => cls = WidthClass::Wide,
            WidthClass::Prose => {}
        }
    }
    cls
}

#[derive(Clone)]
struct ListFrame {
    ordered: bool,
    next_order: u32,
    first_block_emitted: bool,
    pending_task: Option<bool>,
}

struct LinkSegment {
    text: String,
    style: u8,
    src_start: u32,
    src_end: u32,
}

struct ActiveLink {
    href: String,
    title: String,
    start_u16: u32,
    base_style: u8,
    segments: Vec<LinkSegment>,
}

impl ActiveLink {
    fn push_segment(&mut self, text: &str, style: u8, src_start: u32, src_end: u32) {
        if text.is_empty() {
            return;
        }
        if let Some(last) = self.segments.last_mut() {
            if last.style == style {
                last.text.push_str(text);
                last.src_end = last.src_end.max(src_end);
                return;
            }
        }
        self.segments.push(LinkSegment {
            text: text.to_string(),
            style,
            src_start,
            src_end,
        });
    }

    /// Only a literal, unescaped @ immediately before the link belongs to the mention.
    /// Malformed references still render their label without any navigation target.
    fn emit_mention(&self, runs: &mut Vec<InlineRun>, source: &str, range: Range<usize>, end: u32) {
        let label = self.full_label();
        let mut run = InlineRun {
            style: self.base_style,
            src_utf16_start: self.start_u16,
            src_utf16_end: end,
            vis_utf16_start: 0,
            vis_utf16_end: 0,
            text: label,
            payload: InlinePayload::Text,
        };
        let target = &self.href["mention:".len()..];
        if let Some(previous) = runs.last_mut() {
            if matches!(previous.payload, InlinePayload::Text)
                && previous.text.ends_with('@')
                && (1..=64).contains(&target.len())
                && target.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
                && !run.text.trim().is_empty()
                && range.start > 0
                && !source[..range.start].ends_with("!@")
                && !is_escaped(source.as_bytes(), range.start - 1)
                && source.get(range.start - 1..range.end) == Some(format!("@[{}](mention:{target})", run.text).as_str())
            {
                previous.text.pop();
                previous.src_utf16_end = self.start_u16 - 1;
                if previous.text.is_empty() {
                    runs.pop();
                }
                run.src_utf16_start -= 1;
                run.text.insert(0, '@');
                run.payload = InlinePayload::Mention { mention_kind: 0, target: target.to_owned() };
            }
        }
        runs.push(run);
    }

    fn full_label(&self) -> String {
        let mut s = String::new();
        for seg in &self.segments {
            s.push_str(&seg.text);
        }
        s
    }
}

struct ActiveImage {
    src: String,
    title: String,
    start_u16: u32,
    alt: String,
}

struct ActiveCallout {
    tone: CalloutTone,
    title: String,
    start_u16: u32,
    blocks: Vec<DisplayBlock>,
}

struct BlockEmitter {
    out: Vec<DisplayBlock>,
    callout_stack: Vec<ActiveCallout>,
    /// One entry per active `Tag::BlockQuote(None)`: `true` once any block has been emitted in it.
    quote_stack: Vec<bool>,
    list_stack: Vec<ListFrame>,
    pending_quote_group_start: bool,
    pending_list_group_start: bool,
    quote_inside_list: bool,
}

impl BlockEmitter {
    fn new() -> Self {
        Self {
            out: Vec::new(),
            callout_stack: Vec::new(),
            quote_stack: Vec::new(),
            list_stack: Vec::new(),
            pending_quote_group_start: false,
            pending_list_group_start: false,
            quote_inside_list: false,
        }
    }

    fn emit(&mut self, block: DisplayBlock) {
        if let Some(co) = self.callout_stack.last_mut() {
            co.blocks.push(block);
        } else {
            self.out.push(block);
        }
    }

    fn enter_blockquote(&mut self) {
        if self.quote_stack.is_empty() {
            self.pending_quote_group_start = true;
            self.quote_inside_list = !self.list_stack.is_empty();
        }
        self.quote_stack.push(false);
    }

    fn leave_blockquote(&mut self) {
        self.quote_stack.pop();
        if self.quote_stack.is_empty() {
            self.pending_quote_group_start = false;
            self.quote_inside_list = false;
        }
    }

    fn can_trigger_alert_fallback(&self) -> bool {
        self.callout_stack.is_empty() && self.quote_stack.last() == Some(&false)
    }

    fn convert_blockquote_to_callout(
        &mut self,
        tone: CalloutTone,
        start_u16: u32,
        co_blocks: Vec<DisplayBlock>,
    ) {
        self.leave_blockquote();
        self.callout_stack.push(ActiveCallout {
            tone,
            title: default_callout_title(tone).to_string(),
            start_u16,
            blocks: co_blocks,
        });
    }

    fn take_nesting(&mut self) -> (NestingMeta, u8) {
        let mut block_flags = 0u8;
        let q_depth = self.quote_stack.len().min(MAX_QUOTE_DEPTH as usize) as u8;
        if q_depth > 0 {
            self.quote_stack.fill(true);
            if self.pending_quote_group_start {
                self.pending_quote_group_start = false;
                block_flags |= BLOCK_FLAG_QUOTE_GROUP_START;
            }
        }
        let depth = self.list_stack.len().min(MAX_LIST_DEPTH as usize) as u8;
        let (list_depth, marker_kind, list_order) = if let Some(top) = self.list_stack.last_mut() {
            if self.pending_list_group_start {
                self.pending_list_group_start = false;
                block_flags |= BLOCK_FLAG_LIST_GROUP_START;
            }
            if !top.first_block_emitted {
                top.first_block_emitted = true;
                block_flags |= BLOCK_FLAG_FIRST_IN_LIST_ITEM;
                let mk = if let Some(checked) = top.pending_task.take() {
                    if checked {
                        ListMarkerKind::TaskChecked
                    } else {
                        ListMarkerKind::TaskUnchecked
                    }
                } else if top.ordered {
                    ListMarkerKind::Ordered
                } else {
                    ListMarkerKind::Bullet
                };
                let ord = if top.ordered { top.next_order } else { 0 };
                (depth, mk, ord)
            } else {
                (depth, ListMarkerKind::None, 0)
            }
        } else {
            (0, ListMarkerKind::None, 0)
        };
        if q_depth > 0 && list_depth > 0 && self.quote_inside_list {
            block_flags |= BLOCK_FLAG_QUOTE_INSIDE_LIST;
        }
        (
            NestingMeta {
                quote_depth: q_depth,
                list_depth,
                list_marker_kind: marker_kind,
                list_order,
            },
            block_flags,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn flush_pending_runs(
        &mut self,
        safe_tag: &mut Option<(SafeInlineTag, String, u32)>,
        cur_runs: &mut Vec<InlineRun>,
        cur_block_start_u16: &mut Option<u32>,
        cur_standalone_image_title: &mut Option<String>,
        style: u8,
        end_u16: u32,
        in_paragraph: bool,
        allow_in_paragraph: bool,
        in_table: bool,
    ) {
        flush_safe_tag(safe_tag, cur_runs, style, end_u16);
        if !cur_runs.is_empty() && (!in_paragraph || allow_in_paragraph) && !in_table {
            let runs = extract_citations_from_runs(std::mem::take(cur_runs));
            let start_u16 = cur_block_start_u16.take().unwrap_or(end_u16);
            *cur_standalone_image_title = None;
            let is_tight_list = !in_paragraph && !self.list_stack.is_empty();
            let (nesting, mut bflags) = self.take_nesting();
            if is_tight_list {
                bflags |= BLOCK_FLAG_TIGHT_LIST_ITEM;
            }
            self.emit(DisplayBlock {
                id: 0,
                hash: 0,
                width_class: WidthClass::Prose,
                nesting,
                flags: bflags,
                src_utf16_start: start_u16,
                src_utf16_end: end_u16,
                vis_utf16_start: 0,
                vis_utf16_end: 0,
                payload: BlockPayload::Prose { runs },
            });
        }
    }

    fn emit_empty_outer_list_marker_if_needed(&mut self, s_u16: u32) {
        if self
            .list_stack
            .last()
            .is_some_and(|top| !top.first_block_emitted)
        {
            let (nesting, mut bflags) = self.take_nesting();
            bflags |= BLOCK_FLAG_TIGHT_LIST_ITEM;
            self.emit(DisplayBlock {
                id: 0,
                hash: 0,
                width_class: WidthClass::Prose,
                nesting,
                flags: bflags,
                src_utf16_start: s_u16,
                src_utf16_end: s_u16,
                vis_utf16_start: 0,
                vis_utf16_end: 0,
                payload: BlockPayload::Prose { runs: Vec::new() },
            });
        }
    }

    fn mark_prev_prose_tight_spacing(&mut self) {
        let cur_list_depth = self.list_stack.len().min(MAX_LIST_DEPTH as usize) as u8;
        let target_vec = if let Some(co) = self.callout_stack.last_mut() {
            &mut co.blocks
        } else {
            &mut self.out
        };
        if let Some(prev) = target_vec.last_mut() {
            if matches!(prev.payload, BlockPayload::Prose { .. })
                && prev.nesting.list_depth == cur_list_depth
            {
                prev.flags |= BLOCK_FLAG_TIGHT_SPACING;
            }
        }
    }
}

#[inline]
fn record_inline_start(cur_block_start_u16: &mut Option<u32>, in_table: bool, s_u16: u32) {
    if !in_table && cur_block_start_u16.is_none() {
        *cur_block_start_u16 = Some(s_u16);
    }
}

struct ActiveTable {
    alignments: Vec<TableAlign>,
    rows: Vec<Vec<TableCell>>,
    current_row: Vec<TableCell>,
    in_cell: bool,
    start_u16: u32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SafeInlineTag {
    Kbd,
    Sup,
    Sub,
}

fn build_utf16_table(s: &str) -> Vec<u32> {
    let mut map = vec![0u32; s.len() + 1];
    let mut u16_pos: u32 = 0;
    for (byte_idx, ch) in s.char_indices() {
        let len = ch.len_utf8();
        for slot in &mut map[byte_idx..byte_idx + len] {
            *slot = u16_pos;
        }
        u16_pos += ch.len_utf16() as u32;
    }
    map[s.len()] = u16_pos;
    map
}

fn map_range(u16_map: &[u32], base: u32, range: &Range<usize>) -> (u32, u32) {
    let s = u16_map
        .get(range.start)
        .copied()
        .unwrap_or_else(|| *u16_map.last().unwrap_or(&0));
    let e = u16_map
        .get(range.end)
        .copied()
        .unwrap_or_else(|| *u16_map.last().unwrap_or(&0));
    (base + s, base + e)
}

fn parse_markdown_segment(
    raw: &str,
    flags: u32,
    streaming: bool,
    src_u16_base: u32,
    footnotes: &mut Vec<FootnoteDef>,
) -> Vec<DisplayBlock> {
    if raw.trim().is_empty() {
        return Vec::new();
    }
    let (prepared, has_open_fence) = prepare_markdown(raw, streaming);
    let u16_map = build_utf16_table(&prepared);

    let opts = Options::ENABLE_TABLES
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_MATH
        | Options::ENABLE_GFM;

    let mut emitter = BlockEmitter::new();
    let mut table: Option<ActiveTable> = None;

    // Inline accumulation state
    let mut cur_runs: Vec<InlineRun> = Vec::new();
    let mut cur_block_start_u16: Option<u32> = None;
    let mut cur_standalone_image_title: Option<String> = None;
    let mut in_paragraph = false;
    let mut active_heading: Option<u8> = None;
    let mut active_code: Option<(String, u32, String)> = None; // (info, start_u16, buf)
    let mut active_html_block: Option<(u32, String)> = None; // (start_u16, buf)
    let mut active_footnote: Option<(String, String)> = None; // (label, raw_text)
    let mut footnote_order: HashMap<String, u32> = HashMap::new();
    let mut footnote_defs_raw: HashMap<String, String> = HashMap::new();
    let mut footnote_def_order: Vec<String> = Vec::new();

    let mut style_strong: u8 = 0;
    let mut style_em: u8 = 0;
    let mut style_del: u8 = 0;
    let mut active_link: Option<ActiveLink> = None;
    let mut active_image: Option<ActiveImage> = None;
    let mut safe_tag: Option<(SafeInlineTag, String, u32)> = None;

    let current_style = |st: u8, em: u8, del: u8| -> u8 {
        (if st > 0 { STYLE_STRONG } else { 0 })
            | (if em > 0 { STYLE_EMPHASIS } else { 0 })
            | (if del > 0 { STYLE_STRIKETHROUGH } else { 0 })
    };

    for (event, range) in Parser::new_ext(&prepared, opts).into_offset_iter() {
        let (s_u16, e_u16) = map_range(&u16_map, src_u16_base, &range);

        // Inside footnote definition: accumulate clean text
        if let Some((ref label, ref mut buf)) = active_footnote {
            match event {
                Event::End(TagEnd::FootnoteDefinition) => {
                    let lbl = label.clone();
                    let text = buf.trim().to_string();
                    if !footnote_defs_raw.contains_key(&lbl) {
                        footnote_def_order.push(lbl.clone());
                    }
                    footnote_defs_raw.insert(lbl, text);
                    active_footnote = None;
                }
                Event::Text(t) | Event::Code(t) => {
                    buf.push_str(&t.replace('\u{200B}', ""));
                }
                Event::SoftBreak | Event::HardBreak => buf.push(' '),
                _ => {}
            }
            continue;
        }

        // Inside fenced/indented code block
        if let Some((ref info, start_u16, ref mut buf)) = active_code {
            match event {
                Event::Text(t) => buf.push_str(&t),
                Event::End(TagEnd::CodeBlock) => {
                    let info_owned = info.clone();
                    let code_owned = std::mem::take(buf);
                    let st_u16 = start_u16;
                    active_code = None;

                    let (nesting, bflags) = emitter.take_nesting();
                    if let Some(block) = build_code_or_rich_block(
                        &info_owned,
                        code_owned,
                        flags,
                        nesting,
                        bflags,
                        st_u16,
                        e_u16,
                    ) {
                        emitter.emit(block);
                    }
                }
                _ => {}
            }
            continue;
        }

        // Inside HTML block: emit safely as escaped plain-text Prose block without leaking.
        if let Some((start_u16, ref mut buf)) = active_html_block {
            match event {
                Event::Html(h) | Event::Text(h) => buf.push_str(&h),
                Event::End(TagEnd::HtmlBlock) => {
                    let raw_html = std::mem::take(buf).replace('\u{200B}', "");
                    let st_u16 = start_u16;
                    active_html_block = None;
                    let trimmed = raw_html.trim_end_matches(['\r', '\n']);
                    if !trimmed.is_empty() {
                        let (nesting, bflags) = emitter.take_nesting();
                        emitter.emit(DisplayBlock {
                            id: 0,
                            hash: 0,
                            width_class: WidthClass::Prose,
                            nesting,
                            flags: bflags,
                            src_utf16_start: st_u16,
                            src_utf16_end: e_u16,
                            vis_utf16_start: 0,
                            vis_utf16_end: 0,
                            payload: BlockPayload::Prose {
                                runs: vec![InlineRun {
                                    style: 0,
                                    src_utf16_start: st_u16,
                                    src_utf16_end: e_u16,
                                    vis_utf16_start: 0,
                                    vis_utf16_end: 0,
                                    text: trimmed.to_string(),
                                    payload: InlinePayload::Text,
                                }],
                            },
                        });
                    }
                }
                _ => {}
            }
            continue;
        }

        match event {
            Event::Start(tag) => match tag {
                Tag::Paragraph => {
                    emitter.flush_pending_runs(
                        &mut safe_tag,
                        &mut cur_runs,
                        &mut cur_block_start_u16,
                        &mut cur_standalone_image_title,
                        current_style(style_strong, style_em, style_del),
                        s_u16,
                        in_paragraph,
                        false,
                        table.is_some(),
                    );
                    in_paragraph = true;
                    cur_runs.clear();
                    cur_block_start_u16 = Some(s_u16);
                    cur_standalone_image_title = None;
                }
                Tag::Heading { level, .. } => {
                    emitter.flush_pending_runs(
                        &mut safe_tag,
                        &mut cur_runs,
                        &mut cur_block_start_u16,
                        &mut cur_standalone_image_title,
                        current_style(style_strong, style_em, style_del),
                        s_u16,
                        in_paragraph,
                        false,
                        table.is_some(),
                    );
                    let lv = match level {
                        HeadingLevel::H1 => 1,
                        HeadingLevel::H2 => 2,
                        HeadingLevel::H3 => 3,
                        HeadingLevel::H4 => 4,
                        HeadingLevel::H5 => 5,
                        HeadingLevel::H6 => 6,
                    };
                    active_heading = Some(lv);
                    cur_runs.clear();
                    cur_block_start_u16 = Some(s_u16);
                    cur_standalone_image_title = None;
                }
                Tag::BlockQuote(kind_opt) => {
                    emitter.flush_pending_runs(
                        &mut safe_tag,
                        &mut cur_runs,
                        &mut cur_block_start_u16,
                        &mut cur_standalone_image_title,
                        current_style(style_strong, style_em, style_del),
                        s_u16,
                        in_paragraph,
                        false,
                        table.is_some(),
                    );
                    if let Some(bq_kind) = kind_opt {
                        let tone = match bq_kind {
                            BlockQuoteKind::Note => CalloutTone::Note,
                            BlockQuoteKind::Tip => CalloutTone::Tip,
                            BlockQuoteKind::Important => CalloutTone::Important,
                            BlockQuoteKind::Warning => CalloutTone::Warning,
                            BlockQuoteKind::Caution => CalloutTone::Caution,
                        };
                        emitter.callout_stack.push(ActiveCallout {
                            tone,
                            title: default_callout_title(tone).to_string(),
                            start_u16: s_u16,
                            blocks: Vec::new(),
                        });
                    } else {
                        emitter.enter_blockquote();
                    }
                }
                Tag::List(start_opt) => {
                    emitter.flush_pending_runs(
                        &mut safe_tag,
                        &mut cur_runs,
                        &mut cur_block_start_u16,
                        &mut cur_standalone_image_title,
                        current_style(style_strong, style_em, style_del),
                        s_u16,
                        in_paragraph,
                        false,
                        table.is_some(),
                    );
                    // Preserve outer list marker when an item opens directly with a nested list (`- \n  - nested`).
                    emitter.emit_empty_outer_list_marker_if_needed(s_u16);
                    // Mark immediately preceding prose paragraph as tight lead-in if applicable.
                    emitter.mark_prev_prose_tight_spacing();
                    if emitter.list_stack.is_empty() {
                        emitter.pending_list_group_start = true;
                    }
                    emitter.list_stack.push(ListFrame {
                        ordered: start_opt.is_some(),
                        next_order: start_opt.unwrap_or(1) as u32,
                        first_block_emitted: false,
                        pending_task: None,
                    });
                }
                Tag::Item => {
                    cur_block_start_u16 = None;
                    cur_standalone_image_title = None;
                    if let Some(top) = emitter.list_stack.last_mut() {
                        top.first_block_emitted = false;
                        top.pending_task = None;
                    }
                }
                Tag::CodeBlock(kind) => {
                    emitter.flush_pending_runs(
                        &mut safe_tag,
                        &mut cur_runs,
                        &mut cur_block_start_u16,
                        &mut cur_standalone_image_title,
                        current_style(style_strong, style_em, style_del),
                        s_u16,
                        in_paragraph,
                        false,
                        table.is_some(),
                    );
                    let info = match kind {
                        CodeBlockKind::Fenced(f) => f.to_string(),
                        CodeBlockKind::Indented => String::new(),
                    };
                    active_code = Some((info, s_u16, String::new()));
                }
                Tag::HtmlBlock => {
                    emitter.flush_pending_runs(
                        &mut safe_tag,
                        &mut cur_runs,
                        &mut cur_block_start_u16,
                        &mut cur_standalone_image_title,
                        current_style(style_strong, style_em, style_del),
                        s_u16,
                        in_paragraph,
                        false,
                        table.is_some(),
                    );
                    active_html_block = Some((s_u16, String::new()));
                }
                Tag::Table(aligns) => {
                    emitter.flush_pending_runs(
                        &mut safe_tag,
                        &mut cur_runs,
                        &mut cur_block_start_u16,
                        &mut cur_standalone_image_title,
                        current_style(style_strong, style_em, style_del),
                        s_u16,
                        in_paragraph,
                        false,
                        table.is_some(),
                    );
                    let alignments = aligns
                        .into_iter()
                        .map(|a| match a {
                            Alignment::Left => TableAlign::Left,
                            Alignment::Center => TableAlign::Center,
                            Alignment::Right => TableAlign::Right,
                            Alignment::None => TableAlign::None,
                        })
                        .collect();
                    table = Some(ActiveTable {
                        alignments,
                        rows: Vec::new(),
                        current_row: Vec::new(),
                        in_cell: false,
                        start_u16: s_u16,
                    });
                }
                Tag::TableHead | Tag::TableRow => {
                    if let Some(ref mut t) = table {
                        t.current_row.clear();
                    }
                }
                Tag::TableCell => {
                    if let Some(ref mut t) = table {
                        t.in_cell = true;
                    }
                    cur_runs.clear();
                    cur_standalone_image_title = None;
                }
                Tag::Strong => {
                    record_inline_start(&mut cur_block_start_u16, table.is_some(), s_u16);
                    style_strong = style_strong.saturating_add(1);
                }
                Tag::Emphasis => {
                    record_inline_start(&mut cur_block_start_u16, table.is_some(), s_u16);
                    style_em = style_em.saturating_add(1);
                }
                Tag::Strikethrough => {
                    record_inline_start(&mut cur_block_start_u16, table.is_some(), s_u16);
                    style_del = style_del.saturating_add(1);
                }
                Tag::Link {
                    dest_url, title, ..
                } => {
                    record_inline_start(&mut cur_block_start_u16, table.is_some(), s_u16);
                    active_link = Some(ActiveLink {
                        href: dest_url.to_string(),
                        title: title.to_string(),
                        start_u16: s_u16,
                        base_style: current_style(style_strong, style_em, style_del),
                        segments: Vec::new(),
                    });
                }
                Tag::Image {
                    dest_url, title, ..
                } => {
                    record_inline_start(&mut cur_block_start_u16, table.is_some(), s_u16);
                    active_image = Some(ActiveImage {
                        src: dest_url.to_string(),
                        title: title.to_string(),
                        start_u16: s_u16,
                        alt: String::new(),
                    });
                }
                Tag::FootnoteDefinition(label) => {
                    active_footnote = Some((label.to_string(), String::new()));
                }
                _ => {}
            },

            Event::End(tag_end) => match tag_end {
                TagEnd::Paragraph => {
                    in_paragraph = false;
                    flush_safe_tag(
                        &mut safe_tag,
                        &mut cur_runs,
                        current_style(style_strong, style_em, style_del),
                        e_u16,
                    );
                    let runs = extract_citations_from_runs(std::mem::take(&mut cur_runs));
                    let start_u16 = cur_block_start_u16.take().unwrap_or(e_u16);
                    let standalone_img_title = cur_standalone_image_title.take();
                    if runs.is_empty() {
                        continue;
                    }
                    // Promote standalone image paragraph to `BlockPayload::Image`.
                    if runs.len() == 1 && matches!(runs[0].payload, InlinePayload::ImageInline { .. })
                    {
                        if let InlinePayload::ImageInline {
                            alt,
                            src,
                            is_local,
                            local_path,
                        } = runs[0].payload.clone()
                        {
                            let (nesting, bflags) = emitter.take_nesting();
                            emitter.emit(DisplayBlock {
                                id: 0,
                                hash: 0,
                                width_class: WidthClass::Wide,
                                nesting,
                                flags: bflags,
                                src_utf16_start: start_u16,
                                src_utf16_end: e_u16,
                                vis_utf16_start: 0,
                                vis_utf16_end: 0,
                                payload: BlockPayload::Image {
                                    alt,
                                    src,
                                    title: standalone_img_title.unwrap_or_default(),
                                    is_local,
                                    local_path,
                                },
                            });
                            continue;
                        }
                    }

                    // Fallback GFM Alert detection only on the FIRST paragraph of a BlockQuote(None).
                    if emitter.can_trigger_alert_fallback() {
                        if let Some((tone, cleaned_runs)) = try_strip_alert_marker(runs.clone()) {
                            let mut co_blocks = Vec::new();
                            if !cleaned_runs.is_empty() {
                                co_blocks.push(DisplayBlock {
                                    id: 0,
                                    hash: 0,
                                    width_class: WidthClass::Prose,
                                    nesting: NestingMeta::default(),
                                    flags: 0,
                                    src_utf16_start: start_u16,
                                    src_utf16_end: e_u16,
                                    vis_utf16_start: 0,
                                    vis_utf16_end: 0,
                                    payload: BlockPayload::Prose { runs: cleaned_runs },
                                });
                            }
                            emitter.convert_blockquote_to_callout(tone, start_u16, co_blocks);
                            continue;
                        }
                    }

                    let (nesting, bflags) = emitter.take_nesting();
                    emitter.emit(DisplayBlock {
                        id: 0,
                        hash: 0,
                        width_class: WidthClass::Prose,
                        nesting,
                        flags: bflags,
                        src_utf16_start: start_u16,
                        src_utf16_end: e_u16,
                        vis_utf16_start: 0,
                        vis_utf16_end: 0,
                        payload: BlockPayload::Prose { runs },
                    });
                }
                TagEnd::Heading(_) => {
                    let level = active_heading.take().unwrap_or(1);
                    flush_safe_tag(
                        &mut safe_tag,
                        &mut cur_runs,
                        current_style(style_strong, style_em, style_del),
                        e_u16,
                    );
                    let runs = extract_citations_from_runs(std::mem::take(&mut cur_runs));
                    let start_u16 = cur_block_start_u16.take().unwrap_or(e_u16);
                    cur_standalone_image_title = None;
                    let (nesting, bflags) = emitter.take_nesting();
                    emitter.emit(DisplayBlock {
                        id: 0,
                        hash: 0,
                        width_class: WidthClass::Prose,
                        nesting,
                        flags: bflags,
                        src_utf16_start: start_u16,
                        src_utf16_end: e_u16,
                        vis_utf16_start: 0,
                        vis_utf16_end: 0,
                        payload: BlockPayload::Heading {
                            level,
                            ordinal: 0,
                            slug: String::new(),
                            runs,
                        },
                    });
                }
                TagEnd::BlockQuote(_) => {
                    if let Some(co) = emitter.callout_stack.pop() {
                        let (nesting, bflags) = emitter.take_nesting();
                        let width_class = container_width_class(&co.blocks);
                        emitter.emit(DisplayBlock {
                            id: 0,
                            hash: 0,
                            width_class,
                            nesting,
                            flags: bflags,
                            src_utf16_start: co.start_u16,
                            src_utf16_end: e_u16,
                            vis_utf16_start: 0,
                            vis_utf16_end: 0,
                            payload: BlockPayload::Callout {
                                tone: co.tone,
                                title: co.title,
                                blocks: co.blocks,
                            },
                        });
                    } else {
                        emitter.leave_blockquote();
                    }
                }
                TagEnd::Item => {
                    // Tight list items emit text without a wrapping Paragraph tag.
                    emitter.flush_pending_runs(
                        &mut safe_tag,
                        &mut cur_runs,
                        &mut cur_block_start_u16,
                        &mut cur_standalone_image_title,
                        current_style(style_strong, style_em, style_del),
                        e_u16,
                        in_paragraph,
                        false,
                        table.is_some(),
                    );
                    if let Some(top) = emitter.list_stack.last_mut() {
                        if top.ordered {
                            top.next_order = top.next_order.saturating_add(1);
                        }
                    }
                }
                TagEnd::List(_) => {
                    emitter.list_stack.pop();
                    if emitter.list_stack.is_empty() {
                        emitter.pending_list_group_start = false;
                    }
                }
                TagEnd::TableCell => {
                    flush_safe_tag(
                        &mut safe_tag,
                        &mut cur_runs,
                        current_style(style_strong, style_em, style_del),
                        e_u16,
                    );
                    let runs = extract_citations_from_runs(std::mem::take(&mut cur_runs));
                    cur_standalone_image_title = None;
                    let cell = measure_cell(runs);
                    if let Some(ref mut t) = table {
                        t.in_cell = false;
                        t.current_row.push(cell);
                    }
                }
                TagEnd::TableHead | TagEnd::TableRow => {
                    if let Some(ref mut t) = table {
                        if !t.current_row.is_empty() {
                            t.rows.push(std::mem::take(&mut t.current_row));
                        }
                    }
                }
                TagEnd::Table => {
                    if let Some(t) = table.take() {
                        let columns = compute_table_columns(&t.rows, &t.alignments);
                        let (nesting, bflags) = emitter.take_nesting();
                        emitter.emit(DisplayBlock {
                            id: 0,
                            hash: 0,
                            width_class: WidthClass::Wide,
                            nesting,
                            flags: bflags,
                            src_utf16_start: t.start_u16,
                            src_utf16_end: e_u16,
                            vis_utf16_start: 0,
                            vis_utf16_end: 0,
                            payload: BlockPayload::Table {
                                columns,
                                rows: t.rows,
                            },
                        });
                    }
                }
                TagEnd::Strong => style_strong = style_strong.saturating_sub(1),
                TagEnd::Emphasis => style_em = style_em.saturating_sub(1),
                TagEnd::Strikethrough => style_del = style_del.saturating_sub(1),
                TagEnd::Link => {
                    if let Some(link) = active_link.take() {
                        if link.href.get(..8).is_some_and(|s| s.eq_ignore_ascii_case("mention:")) {
                            link.emit_mention(&mut cur_runs, &prepared, range, e_u16);
                        } else if link.segments.is_empty() {
                            let label = link.href.clone();
                            let (kind, file_path, file_line) =
                                markdown_link_target(&link.href, Some(&label));
                            cur_runs.push(InlineRun {
                                style: link.base_style,
                                src_utf16_start: link.start_u16,
                                src_utf16_end: e_u16,
                                vis_utf16_start: 0,
                                vis_utf16_end: 0,
                                text: label,
                                payload: InlinePayload::Link {
                                    href: link.href,
                                    kind,
                                    file_path,
                                    file_line,
                                    title: link.title,
                                },
                            });
                        } else {
                            let full_label = link.full_label();
                            let (kind, file_path, file_line) =
                                markdown_link_target(&link.href, Some(&full_label));
                            let seg_count = link.segments.len();
                            for (idx, seg) in link.segments.into_iter().enumerate() {
                                let seg_start = if idx == 0 {
                                    link.start_u16
                                } else {
                                    seg.src_start
                                };
                                let seg_end = if idx + 1 == seg_count {
                                    e_u16
                                } else {
                                    seg.src_end
                                };
                                cur_runs.push(InlineRun {
                                    style: seg.style,
                                    src_utf16_start: seg_start,
                                    src_utf16_end: seg_end,
                                    vis_utf16_start: 0,
                                    vis_utf16_end: 0,
                                    text: seg.text,
                                    payload: InlinePayload::Link {
                                        href: link.href.clone(),
                                        kind,
                                        file_path: file_path.clone(),
                                        file_line,
                                        title: link.title.clone(),
                                    },
                                });
                            }
                        }
                    }
                }
                TagEnd::Image => {
                    if let Some(img) = active_image.take() {
                        let local = local_image_path(&img.src);
                        let is_local = local.is_some();
                        let local_path = local.unwrap_or_default();
                        if cur_runs.is_empty() {
                            cur_standalone_image_title = Some(img.title);
                        } else {
                            cur_standalone_image_title = None;
                        }
                        cur_runs.push(InlineRun {
                            style: 0,
                            src_utf16_start: img.start_u16,
                            src_utf16_end: e_u16,
                            vis_utf16_start: 0,
                            vis_utf16_end: 0,
                            text: img.alt.clone(),
                            payload: InlinePayload::ImageInline {
                                alt: img.alt,
                                src: img.src,
                                is_local,
                                local_path,
                            },
                        });
                    }
                }
                _ => {}
            },

            Event::Text(t) => {
                let clean = t.replace('\u{200B}', "");
                if clean.is_empty() {
                    continue;
                }
                let cur_style = current_style(style_strong, style_em, style_del);
                if let Some(ref mut img) = active_image {
                    img.alt.push_str(&clean);
                } else if let Some(ref mut link) = active_link {
                    link.push_segment(&clean, cur_style, s_u16, e_u16);
                } else if let Some((_, ref mut buf, _)) = safe_tag {
                    buf.push_str(&clean);
                } else {
                    record_inline_start(&mut cur_block_start_u16, table.is_some(), s_u16);
                    push_text_runs(&mut cur_runs, &clean, cur_style, s_u16, e_u16);
                }
            }

            Event::Code(c) => {
                let text = c.to_string();
                let cur_style = current_style(style_strong, style_em, style_del);
                if let Some(ref mut img) = active_image {
                    img.alt.push_str(&text);
                } else if let Some(ref mut link) = active_link {
                    link.push_segment(&text, cur_style, s_u16, e_u16);
                } else if let Some((_, ref mut buf, _)) = safe_tag {
                    buf.push_str(&text);
                } else {
                    record_inline_start(&mut cur_block_start_u16, table.is_some(), s_u16);
                    let (file_path, file_line) = match code_file_mention(&text) {
                        Some((p, l)) => (Some(p), l),
                        None => (None, 0),
                    };
                    cur_runs.push(InlineRun {
                        style: cur_style,
                        src_utf16_start: s_u16,
                        src_utf16_end: e_u16,
                        vis_utf16_start: 0,
                        vis_utf16_end: 0,
                        text,
                        payload: InlinePayload::Code {
                            file_path,
                            file_line,
                        },
                    });
                }
            }

            Event::InlineMath(tex) => {
                let tex_s = tex.to_string();
                let cur_style = current_style(style_strong, style_em, style_del);
                if let Some(ref mut img) = active_image {
                    img.alt.push_str(&tex_s);
                } else if let Some(ref mut link) = active_link {
                    link.push_segment(&tex_s, cur_style, s_u16, e_u16);
                } else if let Some((_, ref mut buf, _)) = safe_tag {
                    buf.push_str(&tex_s);
                } else {
                    record_inline_start(&mut cur_block_start_u16, table.is_some(), s_u16);
                    let scene = if (flags & FLAG_MATH_LAYOUT) != 0 {
                        Some(layout_math(&tex_s, false))
                    } else {
                        None
                    };
                    cur_runs.push(InlineRun {
                        style: cur_style,
                        src_utf16_start: s_u16,
                        src_utf16_end: e_u16,
                        vis_utf16_start: 0,
                        vis_utf16_end: 0,
                        text: tex_s.clone(),
                        payload: InlinePayload::MathInline { tex: tex_s, scene },
                    });
                }
            }

            Event::DisplayMath(tex) => {
                emitter.flush_pending_runs(
                    &mut safe_tag,
                    &mut cur_runs,
                    &mut cur_block_start_u16,
                    &mut cur_standalone_image_title,
                    current_style(style_strong, style_em, style_del),
                    s_u16,
                    in_paragraph,
                    true,
                    table.is_some(),
                );
                let tex_s = tex.trim().to_string();
                let scene = if (flags & FLAG_MATH_LAYOUT) != 0 {
                    Some(layout_math(&tex_s, true))
                } else {
                    None
                };
                let (nesting, bflags) = emitter.take_nesting();
                emitter.emit(DisplayBlock {
                    id: 0,
                    hash: 0,
                    width_class: WidthClass::Wide,
                    nesting,
                    flags: bflags,
                    src_utf16_start: s_u16,
                    src_utf16_end: e_u16,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    payload: BlockPayload::MathBlock { tex: tex_s, scene },
                });
            }

            Event::InlineHtml(html) | Event::Html(html) => {
                let cur_style = current_style(style_strong, style_em, style_del);
                if let Some(ref mut img) = active_image {
                    let lower = html.trim().to_ascii_lowercase();
                    img.alt.push_str(if is_only_br_tags(&lower) { " " } else { &html });
                } else if let Some(ref mut link) = active_link {
                    let lower = html.trim().to_ascii_lowercase();
                    let piece = if is_only_br_tags(&lower) { " " } else { &html };
                    link.push_segment(piece, cur_style, s_u16, e_u16);
                } else {
                    record_inline_start(&mut cur_block_start_u16, table.is_some(), s_u16);
                    handle_safe_html(
                        &html,
                        cur_style,
                        s_u16,
                        e_u16,
                        &mut safe_tag,
                        &mut cur_runs,
                    );
                }
            }

            Event::SoftBreak => {
                let cur_style = current_style(style_strong, style_em, style_del);
                if let Some(ref mut img) = active_image {
                    img.alt.push(' ');
                } else if let Some(ref mut link) = active_link {
                    link.push_segment(" ", cur_style, s_u16, e_u16);
                } else if let Some((_, ref mut buf, _)) = safe_tag {
                    buf.push(' ');
                } else {
                    record_inline_start(&mut cur_block_start_u16, table.is_some(), s_u16);
                    cur_runs.push(InlineRun {
                        style: 0,
                        src_utf16_start: s_u16,
                        src_utf16_end: e_u16,
                        vis_utf16_start: 0,
                        vis_utf16_end: 0,
                        text: "\n".into(),
                        payload: InlinePayload::Break { hard: false },
                    });
                }
            }

            Event::HardBreak => {
                let cur_style = current_style(style_strong, style_em, style_del);
                if let Some(ref mut img) = active_image {
                    img.alt.push(' ');
                } else if let Some(ref mut link) = active_link {
                    link.push_segment(" ", cur_style, s_u16, e_u16);
                } else if let Some((_, ref mut buf, _)) = safe_tag {
                    buf.push(' ');
                } else {
                    record_inline_start(&mut cur_block_start_u16, table.is_some(), s_u16);
                    cur_runs.push(InlineRun {
                        style: 0,
                        src_utf16_start: s_u16,
                        src_utf16_end: e_u16,
                        vis_utf16_start: 0,
                        vis_utf16_end: 0,
                        text: "\n".into(),
                        payload: InlinePayload::Break { hard: true },
                    });
                }
            }

            Event::Rule => {
                emitter.flush_pending_runs(
                    &mut safe_tag,
                    &mut cur_runs,
                    &mut cur_block_start_u16,
                    &mut cur_standalone_image_title,
                    current_style(style_strong, style_em, style_del),
                    s_u16,
                    in_paragraph,
                    false,
                    table.is_some(),
                );
                let (nesting, bflags) = emitter.take_nesting();
                emitter.emit(DisplayBlock {
                    id: 0,
                    hash: 0,
                    width_class: WidthClass::Wide,
                    nesting,
                    flags: bflags,
                    src_utf16_start: s_u16,
                    src_utf16_end: e_u16,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    payload: BlockPayload::Rule,
                });
            }

            Event::TaskListMarker(checked) => {
                if let Some(top) = emitter.list_stack.last_mut() {
                    top.pending_task = Some(checked);
                }
            }

            Event::FootnoteReference(label) => {
                record_inline_start(&mut cur_block_start_u16, table.is_some(), s_u16);
                let lbl = label.to_string();
                let next_idx = (footnote_order.len() as u32) + 1;
                let idx = *footnote_order.entry(lbl.clone()).or_insert(next_idx);
                cur_runs.push(InlineRun {
                    style: 0,
                    src_utf16_start: s_u16,
                    src_utf16_end: e_u16,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    text: format!("[{idx}]"),
                    payload: InlinePayload::FootnoteRef {
                        label: lbl,
                        index: idx,
                    },
                });
            }
        }
    }

    let mut out = emitter.out;

    // Mark trailing open code fence when streaming.
    if has_open_fence {
        if let Some(last) = out.last_mut() {
            if matches!(last.payload, BlockPayload::Code { .. }) {
                last.flags |= BLOCK_FLAG_FENCE_OPEN;
                if let BlockPayload::Code {
                    ref mut highlight_lines,
                    ..
                } = last.payload
                {
                    highlight_lines.clear();
                }
            }
        }
    }

    // Append ordered footnotes discovered in this segment.
    let mut ordered_labels: Vec<(u32, String)> = footnote_order
        .into_iter()
        .map(|(lbl, idx)| (idx, lbl))
        .collect();
    ordered_labels.sort_by_key(|(idx, _)| *idx);
    for (idx, lbl) in ordered_labels {
        if let Some(text) = footnote_defs_raw.remove(&lbl) {
            footnotes.push(FootnoteDef {
                index: idx,
                label: lbl,
                text,
            });
        }
    }
    for lbl in footnote_def_order {
        if let Some(text) = footnote_defs_raw.remove(&lbl) {
            let idx = (footnotes.len() as u32) + 1;
            footnotes.push(FootnoteDef {
                index: idx,
                label: lbl,
                text,
            });
        }
    }

    out
}

fn extract_citations_from_runs(runs: Vec<InlineRun>) -> Vec<InlineRun> {
    // First coalesce adjacent plain Text runs with identical style (pulldown-cmark emits `[` separately).
    let mut merged: Vec<InlineRun> = Vec::with_capacity(runs.len());
    for r in runs {
        if matches!(r.payload, InlinePayload::Text) {
            if let Some(prev) = merged.last_mut() {
                if matches!(prev.payload, InlinePayload::Text) && prev.style == r.style {
                    prev.text.push_str(&r.text);
                    prev.src_utf16_end = r.src_utf16_end.max(prev.src_utf16_end);
                    continue;
                }
            }
        }
        merged.push(r);
    }

    let mut out = Vec::with_capacity(merged.len());
    for r in merged {
        if matches!(r.payload, InlinePayload::Text) && r.text.contains("[[^cite:") {
            push_text_runs(
                &mut out,
                &r.text,
                r.style,
                r.src_utf16_start,
                r.src_utf16_end,
            );
        } else {
            out.push(r);
        }
    }
    out
}

fn push_text_runs(
    out: &mut Vec<InlineRun>,
    text: &str,
    style: u8,
    src_start: u32,
    src_end: u32,
) {
    if !text.contains("[[^cite:") {
        out.push(InlineRun {
            style,
            src_utf16_start: src_start,
            src_utf16_end: src_end,
            vis_utf16_start: 0,
            vis_utf16_end: 0,
            text: text.to_string(),
            payload: InlinePayload::Text,
        });
        return;
    }

    let mut pos = 0usize;
    let mut u16_cursor = src_start;
    while pos < text.len() {
        if let Some(rel) = text[pos..].find("[[^cite:") {
            if rel > 0 {
                let seg = &text[pos..pos + rel];
                let seg_u16 = utf16_len(seg);
                out.push(InlineRun {
                    style,
                    src_utf16_start: u16_cursor,
                    src_utf16_end: u16_cursor + seg_u16,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    text: seg.to_string(),
                    payload: InlinePayload::Text,
                });
                u16_cursor += seg_u16;
                pos += rel;
            }
            if let Some((consumed, id, label, url)) = parse_inline_citation(&text[pos..]) {
                let clean_url = url
                    .strip_prefix('<')
                    .and_then(|s| s.strip_suffix('>'))
                    .unwrap_or(&url)
                    .to_string();
                let c_u16 = utf16_len(&text[pos..pos + consumed]);
                out.push(InlineRun {
                    style: STYLE_NON_COPYABLE,
                    src_utf16_start: u16_cursor,
                    src_utf16_end: u16_cursor + c_u16,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    text: label.clone(),
                    payload: InlinePayload::Citation {
                        id,
                        label,
                        url: clean_url,
                    },
                });
                u16_cursor += c_u16;
                pos += consumed;
                continue;
            }
            out.push(InlineRun {
                style,
                src_utf16_start: u16_cursor,
                src_utf16_end: u16_cursor + 1,
                vis_utf16_start: 0,
                vis_utf16_end: 0,
                text: "[".into(),
                payload: InlinePayload::Text,
            });
            u16_cursor += 1;
            pos += 1;
        } else {
            let seg = &text[pos..];
            let seg_u16 = utf16_len(seg);
            out.push(InlineRun {
                style,
                src_utf16_start: u16_cursor,
                src_utf16_end: u16_cursor + seg_u16,
                vis_utf16_start: 0,
                vis_utf16_end: 0,
                text: seg.to_string(),
                payload: InlinePayload::Text,
            });
            break;
        }
    }
}

fn safe_tag_name(t: SafeInlineTag) -> &'static str {
    match t {
        SafeInlineTag::Kbd => "kbd",
        SafeInlineTag::Sup => "sup",
        SafeInlineTag::Sub => "sub",
    }
}

fn flush_safe_tag(
    safe_tag: &mut Option<(SafeInlineTag, String, u32)>,
    cur_runs: &mut Vec<InlineRun>,
    style: u8,
    end_u16: u32,
) {
    if let Some((tag, content, tstart)) = safe_tag.take() {
        let raw_tag = format!("<{}>{}", safe_tag_name(tag), content);
        push_text_runs(cur_runs, &raw_tag, style, tstart, end_u16);
    }
}

fn handle_safe_html(
    html: &str,
    style: u8,
    s_u16: u32,
    e_u16: u32,
    safe_tag: &mut Option<(SafeInlineTag, String, u32)>,
    out: &mut Vec<InlineRun>,
) {
    let trimmed = html.trim();
    let lower = trimmed.to_ascii_lowercase();

    // 1. One or more `<br>` / `<br/>` / `<br />`
    if is_only_br_tags(&lower) {
        let count = count_br_tags(&lower).max(1);
        for _ in 0..count {
            out.push(InlineRun {
                style: 0,
                src_utf16_start: s_u16,
                src_utf16_end: e_u16,
                vis_utf16_start: 0,
                vis_utf16_end: 0,
                text: "\n".into(),
                payload: InlinePayload::Break { hard: true },
            });
        }
        return;
    }

    // 2. Single-node paired `<kbd>...</kbd>`, `<sup>...</sup>`, `<sub>...</sub>`
    for (tag_enum, name) in [
        (SafeInlineTag::Kbd, "kbd"),
        (SafeInlineTag::Sup, "sup"),
        (SafeInlineTag::Sub, "sub"),
    ] {
        let open = format!("<{name}>");
        let close = format!("</{name}>");
        if lower.starts_with(&open) && lower.ends_with(&close) && trimmed.len() >= open.len() + close.len() {
            let inner = &trimmed[open.len()..trimmed.len() - close.len()];
            if !inner.contains('<') && !inner.contains('>') {
                out.push(InlineRun {
                    style,
                    src_utf16_start: s_u16,
                    src_utf16_end: e_u16,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    text: inner.to_string(),
                    payload: match tag_enum {
                        SafeInlineTag::Kbd => InlinePayload::Kbd,
                        SafeInlineTag::Sup => InlinePayload::Sup,
                        SafeInlineTag::Sub => InlinePayload::Sub,
                    },
                });
                return;
            }
        }
        if lower == open && safe_tag.is_none() {
            *safe_tag = Some((tag_enum, String::new(), s_u16));
            return;
        }
        if lower == close {
            if let Some((active, content, tstart)) = safe_tag.as_ref() {
                if *active == tag_enum {
                    let payload = match tag_enum {
                        SafeInlineTag::Kbd => InlinePayload::Kbd,
                        SafeInlineTag::Sup => InlinePayload::Sup,
                        SafeInlineTag::Sub => InlinePayload::Sub,
                    };
                    out.push(InlineRun {
                        style,
                        src_utf16_start: *tstart,
                        src_utf16_end: e_u16,
                        vis_utf16_start: 0,
                        vis_utf16_end: 0,
                        text: content.clone(),
                        payload,
                    });
                    *safe_tag = None;
                    return;
                }
            }
        }
    }

    // 3. Everything else (e.g. `<T>`, `<script>`, attributed tags) renders strictly as escaped text!
    if let Some((_, ref mut buf, _)) = safe_tag {
        buf.push_str(html);
    } else {
        out.push(InlineRun {
            style,
            src_utf16_start: s_u16,
            src_utf16_end: e_u16,
            vis_utf16_start: 0,
            vis_utf16_end: 0,
            text: html.to_string(),
            payload: InlinePayload::Text,
        });
    }
}

fn is_only_br_tags(lower: &str) -> bool {
    let mut s = lower;
    let mut found = false;
    while !s.is_empty() {
        s = s.trim_start();
        if s.is_empty() {
            break;
        }
        if let Some(rest) = s.strip_prefix("<br") {
            let rest = rest.trim_start();
            let rest = rest.strip_prefix('/').unwrap_or(rest).trim_start();
            if let Some(after) = rest.strip_prefix('>') {
                found = true;
                s = after;
                continue;
            }
        }
        return false;
    }
    found
}

fn count_br_tags(lower: &str) -> usize {
    lower.matches("<br").count()
}

fn parse_cursor_citation(info: &str) -> Option<(u32, u32, String)> {
    let t = info.trim();
    let (start_s, rest) = t.split_once(':')?;
    let (end_s, path) = rest.split_once(':')?;
    if path.is_empty() {
        return None;
    }
    let start = start_s.parse::<u32>().ok()?;
    let end = end_s.parse::<u32>().ok()?;
    Some((start, end, path.to_string()))
}

fn build_code_or_rich_block(
    info: &str,
    mut code: String,
    flags: u32,
    nesting: NestingMeta,
    block_flags: u8,
    s_u16: u32,
    e_u16: u32,
) -> Option<DisplayBlock> {
    if code.ends_with('\n') {
        code.pop();
    }
    let is_streaming = (flags & FLAG_STREAMING) != 0;
    if !is_streaming && code.trim().is_empty() {
        return None;
    }

    let trimmed_info = info.trim();
    if let Some((cs, ce, cpath)) = parse_cursor_citation(trimmed_info) {
        let lang = language_for_path(&cpath);
        let hl = if (flags & FLAG_HIGHLIGHT_CODE) != 0 {
            highlight_lines(&lang, &code)
        } else {
            Vec::new()
        };
        return Some(DisplayBlock {
            id: 0,
            hash: 0,
            width_class: WidthClass::Wide,
            nesting,
            flags: block_flags,
            src_utf16_start: s_u16,
            src_utf16_end: e_u16,
            vis_utf16_start: 0,
            vis_utf16_end: 0,
            payload: BlockPayload::Code {
                lang,
                info: trimmed_info.to_string(),
                code,
                cite_start: cs,
                cite_end: ce,
                cite_path: Some(cpath),
                code_flags: 0,
                highlight_lines: hl,
            },
        });
    }

    let first_tok = trimmed_info
        .split(|c: char| c.is_whitespace() || c == ',')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();

    // Typed rich fences
    if (flags & FLAG_EXTRACT_ARTIFACTS) != 0 {
        if first_tok == "riffet:metrics" || first_tok == "riffet:kv" {
            if let Some((title, items)) = parse_metrics_fence(&code) {
                return Some(DisplayBlock {
                    id: 0,
                    hash: 0,
                    width_class: WidthClass::Wide,
                    nesting,
                    flags: block_flags,
                    src_utf16_start: s_u16,
                    src_utf16_end: e_u16,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    payload: BlockPayload::Metrics { title, items },
                });
            }
        }
        if first_tok == "riffet:steps" {
            if let Some(raw_steps) = parse_steps_fence(&code) {
                let items = raw_steps
                    .into_iter()
                    .map(|(status, title, detail_str)| StepItem {
                        status,
                        title,
                        detail: parse_inline_only(&detail_str, flags),
                    })
                    .collect();
                return Some(DisplayBlock {
                    id: 0,
                    hash: 0,
                    width_class: WidthClass::Prose,
                    nesting,
                    flags: block_flags,
                    src_utf16_start: s_u16,
                    src_utf16_end: e_u16,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    payload: BlockPayload::Steps { items },
                });
            }
        }
        if first_tok == "riffet:artifact" {
            if let Some(reference) = parse_artifact_fence(&code) {
                let wide = reference.mode.as_deref() == Some("wide");
                let href = encode_visualization_href(&reference);
                let title = reference.title.unwrap_or_else(|| {
                    reference
                        .path
                        .rsplit('/')
                        .next()
                        .unwrap_or(&reference.path)
                        .to_string()
                });
                return Some(DisplayBlock {
                    id: 0,
                    hash: 0,
                    width_class: if wide { WidthClass::Full } else { WidthClass::Wide },
                    nesting,
                    flags: block_flags,
                    src_utf16_start: s_u16,
                    src_utf16_end: e_u16,
                    vis_utf16_start: 0,
                    vis_utf16_end: 0,
                    payload: BlockPayload::Artifact {
                        path: reference.path,
                        title,
                        wide,
                        href,
                    },
                });
            }
        }
    }

    // Diff block with word-level spans
    if is_diff_language(&first_tok) {
        let (path, added, removed, lines) = parse_diff(&code, (flags & FLAG_WORD_DIFF) != 0);
        return Some(DisplayBlock {
            id: 0,
            hash: 0,
            width_class: WidthClass::Wide,
            nesting,
            flags: block_flags,
            src_utf16_start: s_u16,
            src_utf16_end: e_u16,
            vis_utf16_start: 0,
            vis_utf16_end: 0,
            payload: BlockPayload::Diff {
                path,
                added,
                removed,
                lines,
            },
        });
    }

    // Math fence
    if matches!(first_tok.as_str(), "math" | "latex" | "tex") {
        let tex = code.trim().to_string();
        let scene = if (flags & FLAG_MATH_LAYOUT) != 0 {
            Some(layout_math(&tex, true))
        } else {
            None
        };
        return Some(DisplayBlock {
            id: 0,
            hash: 0,
            width_class: WidthClass::Wide,
            nesting,
            flags: block_flags,
            src_utf16_start: s_u16,
            src_utf16_end: e_u16,
            vis_utf16_start: 0,
            vis_utf16_end: 0,
            payload: BlockPayload::MathBlock { tex, scene },
        });
    }

    // Diagram fence (`mermaid`, `mmd`, `diagram:<engine>`)
    if first_tok == "mermaid" || first_tok == "mmd" {
        return Some(DisplayBlock {
            id: 0,
            hash: 0,
            width_class: WidthClass::Wide,
            nesting,
            flags: block_flags,
            src_utf16_start: s_u16,
            src_utf16_end: e_u16,
            vis_utf16_start: 0,
            vis_utf16_end: 0,
            payload: BlockPayload::Diagram {
                engine: "mermaid".into(),
                source: code,
            },
        });
    }
    if let Some(engine) = first_tok.strip_prefix("diagram:") {
        if !engine.is_empty() {
            return Some(DisplayBlock {
                id: 0,
                hash: 0,
                width_class: WidthClass::Wide,
                nesting,
                flags: block_flags,
                src_utf16_start: s_u16,
                src_utf16_end: e_u16,
                vis_utf16_start: 0,
                vis_utf16_end: 0,
                payload: BlockPayload::Diagram {
                    engine: engine.to_string(),
                    source: code,
                },
            });
        }
    }

    let lang = normalize_language(trimmed_info);
    let mut code_flags = 0u8;
    if matches!(first_tok.as_str(), "md" | "markdown" | "mdown" | "mkd" | "mdx") {
        code_flags |= CODE_FLAG_MARKDOWN_PREVIEWABLE;
    }
    if matches!(first_tok.as_str(), "html" | "htm" | "svg") {
        code_flags |= CODE_FLAG_HTML_SVG_PREVIEWABLE;
    }
    let hl = if (flags & FLAG_HIGHLIGHT_CODE) != 0 {
        highlight_lines(&lang, &code)
    } else {
        Vec::new()
    };

    Some(DisplayBlock {
        id: 0,
        hash: 0,
        width_class: WidthClass::Wide,
        nesting,
        flags: block_flags,
        src_utf16_start: s_u16,
        src_utf16_end: e_u16,
        vis_utf16_start: 0,
        vis_utf16_end: 0,
        payload: BlockPayload::Code {
            lang,
            info: trimmed_info.to_string(),
            code,
            cite_start: 0,
            cite_end: 0,
            cite_path: None,
            code_flags,
            highlight_lines: hl,
        },
    })
}

fn default_callout_title(tone: CalloutTone) -> &'static str {
    match tone {
        CalloutTone::Note => "Note",
        CalloutTone::Tip => "Tip",
        CalloutTone::Important => "Important",
        CalloutTone::Warning => "Warning",
        CalloutTone::Caution => "Caution",
    }
}

fn try_strip_alert_marker(mut runs: Vec<InlineRun>) -> Option<(CalloutTone, Vec<InlineRun>)> {
    let first = runs.first_mut()?;
    if !matches!(first.payload, InlinePayload::Text) {
        return None;
    }
    let trimmed = first.text.trim_start();
    let (tone, prefix_len) = [
        ("[!NOTE]", CalloutTone::Note),
        ("[!TIP]", CalloutTone::Tip),
        ("[!IMPORTANT]", CalloutTone::Important),
        ("[!WARNING]", CalloutTone::Warning),
        ("[!CAUTION]", CalloutTone::Caution),
    ]
    .into_iter()
    .find_map(|(tag, tone)| {
        if trimmed
            .as_bytes()
            .get(..tag.len())
            .is_some_and(|b| b.eq_ignore_ascii_case(tag.as_bytes()))
        {
            let after = &trimmed[tag.len()..];
            if after.is_empty() || after.starts_with('\n') || after.starts_with("\r\n") {
                return Some((tone, tag.len()));
            }
        }
        None
    })?;

    let lead = first.text.len() - trimmed.len();
    let rest = first.text[lead + prefix_len..].trim_start_matches(['\r', '\n']);
    if rest.is_empty() {
        runs.remove(0);
        if let Some(next) = runs.first() {
            if matches!(next.payload, InlinePayload::Break { .. }) {
                runs.remove(0);
            }
        }
    } else {
        first.text = rest.to_string();
    }
    Some((tone, runs))
}

#[inline]
fn char_units(c: char) -> usize {
    if (c as u32) > 0x2E7F {
        2
    } else {
        1
    }
}

fn measure_cell(runs: Vec<InlineRun>) -> TableCell {
    let mut max_line: usize = 0;
    let mut cur_line: usize = 0;
    let mut has_break = false;
    let mut has_image = false;

    for r in &runs {
        match &r.payload {
            InlinePayload::Break { hard } => {
                if *hard {
                    has_break = true;
                    max_line = max_line.max(cur_line);
                    cur_line = 0;
                } else {
                    cur_line += 1;
                }
            }
            InlinePayload::ImageInline { .. } => {
                has_image = true;
                cur_line += 8;
            }
            InlinePayload::Citation { .. } => {}
            _ => {
                for ch in r.text.chars() {
                    if ch == '\n' {
                        has_break = true;
                        max_line = max_line.max(cur_line);
                        cur_line = 0;
                    } else {
                        cur_line += char_units(ch);
                    }
                }
            }
        }
    }
    max_line = max_line.max(cur_line);
    let is_short = !has_break && !has_image && max_line <= SHORT_CELL_WIDTH;
    TableCell { is_short, runs }
}

fn cell_max_line_units(cell: &TableCell) -> usize {
    let mut max_line = 0usize;
    let mut cur_line = 0usize;
    for r in &cell.runs {
        match &r.payload {
            InlinePayload::Break { hard: true } => {
                max_line = max_line.max(cur_line);
                cur_line = 0;
            }
            InlinePayload::ImageInline { .. } => cur_line += 8,
            InlinePayload::Citation { .. } => {}
            _ => {
                for ch in r.text.chars() {
                    if ch == '\n' {
                        max_line = max_line.max(cur_line);
                        cur_line = 0;
                    } else {
                        cur_line += char_units(ch);
                    }
                }
            }
        }
    }
    max_line.max(cur_line)
}

/// Exact port of `apps/web/src/app/session/MarkdownTable.tsx#tableColumnMinWidths`.
pub fn compute_table_columns(
    rows: &[Vec<TableCell>],
    alignments: &[TableAlign],
) -> Vec<TableColumnSpec> {
    let col_count = rows
        .iter()
        .map(|r| r.len())
        .max()
        .unwrap_or(0)
        .max(alignments.len());
    let mut out = Vec::with_capacity(col_count);

    for ci in 0..col_count {
        let align = alignments.get(ci).copied().unwrap_or(TableAlign::None);
        let mut max_units = 0usize;
        let mut all_short = true;
        for row in rows {
            if let Some(cell) = row.get(ci) {
                if !cell.is_short {
                    all_short = false;
                }
                max_units = max_units.max(cell_max_line_units(cell));
            }
        }
        let min_em_x10 = if all_short || max_units == 0 {
            0
        } else {
            let m = max_units as f64;
            let text_em = if max_units <= SHORT_CELL_WIDTH {
                (0.52 * m).max(4.0)
            } else {
                (3.0 + 1.1 * m.sqrt()).clamp(7.0, 18.0)
            };
            let pad_em = if col_count == 1 {
                0.0
            } else if ci == 0 || ci + 1 == col_count {
                1.0
            } else {
                2.0
            };
            ((text_em + pad_em) * 10.0).round() as u16
        };
        out.push(TableColumnSpec {
            align,
            is_short: all_short,
            min_em_x10,
        });
    }
    out
}

fn append_vis(vis_text: &mut String, vis_u16: &mut u32, s: &str) -> (u32, u32) {
    let start = *vis_u16;
    if !s.is_empty() {
        vis_text.push_str(s);
        *vis_u16 += utf16_len(s);
    }
    (start, *vis_u16)
}

fn finalize_runs(runs: &mut [InlineRun], vis_text: &mut String, vis_u16: &mut u32) {
    for r in runs.iter_mut() {
        if (r.style & STYLE_NON_COPYABLE) != 0 {
            r.vis_utf16_start = *vis_u16;
            r.vis_utf16_end = *vis_u16;
            continue;
        }
        let piece: &str = match &r.payload {
            InlinePayload::Break { .. } => "\n",
            InlinePayload::ImageInline { .. } => "",
            _ => &r.text,
        };
        let (s, e) = append_vis(vis_text, vis_u16, piece);
        r.vis_utf16_start = s;
        r.vis_utf16_end = e;
    }
}

pub(crate) fn slugify(title: &str, counts: &mut HashMap<String, u32>) -> String {
    let mut base = String::new();
    let mut prev_dash = false;
    for ch in title.trim().chars() {
        if ch.is_alphanumeric() || (ch as u32) >= 0x2E80 {
            for lc in ch.to_lowercase() {
                base.push(lc);
            }
            prev_dash = false;
        } else if !prev_dash && !base.is_empty() {
            base.push('-');
            prev_dash = true;
        }
    }
    let trimmed = base.trim_end_matches('-');
    let key = if trimmed.is_empty() {
        "section".to_string()
    } else {
        trimmed.to_string()
    };
    let n = counts.entry(key.clone()).or_insert(0);
    *n += 1;
    if *n == 1 {
        key
    } else {
        format!("{key}-{}", *n)
    }
}

pub(crate) fn compute_block_id(
    parent_salt: u64,
    ordinal_idx: usize,
    kind_id: u8,
    src_utf16_start: u32,
) -> u64 {
    let mut id_bytes = Vec::with_capacity(24);
    if parent_salt != 0 {
        id_bytes.extend_from_slice(&parent_salt.to_le_bytes());
    }
    id_bytes.extend_from_slice(&(ordinal_idx as u64).to_le_bytes());
    id_bytes.push(kind_id);
    id_bytes.extend_from_slice(&src_utf16_start.to_le_bytes());
    fnv1a64(&id_bytes)
}

pub(crate) fn compute_heading_id(
    parent_salt: u64,
    ordinal_idx: usize,
    level: u8,
    slug: &str,
) -> u64 {
    if parent_salt != 0 {
        fnv1a64(&format!("h:{parent_salt:x}:{ordinal_idx}:{level}:{slug}").into_bytes())
    } else {
        fnv1a64(&format!("h:{ordinal_idx}:{level}:{slug}").into_bytes())
    }
}

pub(crate) fn derive_child_salt(
    parent_salt: u64,
    ordinal_idx: usize,
    kind_id: u8,
    src_utf16_start: u32,
    sub_idx: usize,
) -> u64 {
    let mut salt_bytes = Vec::with_capacity(32);
    salt_bytes.extend_from_slice(&parent_salt.to_le_bytes());
    salt_bytes.extend_from_slice(&(ordinal_idx as u64).to_le_bytes());
    salt_bytes.push(kind_id);
    salt_bytes.extend_from_slice(&src_utf16_start.to_le_bytes());
    salt_bytes.extend_from_slice(&(sub_idx as u64).to_le_bytes());
    fnv1a64(&salt_bytes).max(1)
}

#[inline]
fn hash_str(out: &mut Vec<u8>, s: &str) {
    out.extend_from_slice(&(s.len() as u32).to_le_bytes());
    out.extend_from_slice(s.as_bytes());
}

#[inline]
fn hash_opt_str(out: &mut Vec<u8>, opt: &Option<String>) {
    match opt {
        Some(s) => {
            out.push(1);
            hash_str(out, s);
        }
        None => out.push(0),
    }
}

fn hash_inline_runs(runs: &[InlineRun], out: &mut Vec<u8>) {
    out.extend_from_slice(&(runs.len() as u32).to_le_bytes());
    for r in runs {
        out.push(r.kind_id());
        out.push(r.style);
        hash_str(out, &r.text);
        match &r.payload {
            InlinePayload::Text | InlinePayload::Kbd | InlinePayload::Sup | InlinePayload::Sub => {}
            InlinePayload::Code {
                file_path,
                file_line,
            } => {
                hash_opt_str(out, file_path);
                out.extend_from_slice(&file_line.to_le_bytes());
            }
            InlinePayload::Link {
                href,
                kind,
                file_path,
                file_line,
                title,
            } => {
                out.push(*kind as u8);
                hash_str(out, href);
                hash_str(out, title);
                hash_opt_str(out, file_path);
                out.extend_from_slice(&file_line.to_le_bytes());
            }
            InlinePayload::MathInline { tex, scene } => {
                hash_str(out, tex);
                out.push(scene.as_ref().map_or(0, |s| if s.supported { 2 } else { 1 }));
            }
            InlinePayload::ImageInline {
                alt,
                src,
                is_local,
                local_path,
            } => {
                hash_str(out, alt);
                hash_str(out, src);
                out.push(if *is_local { 1 } else { 0 });
                hash_str(out, local_path);
            }
            InlinePayload::Break { hard } => {
                out.push(if *hard { 1 } else { 0 });
            }
            InlinePayload::FootnoteRef { label, index } => {
                hash_str(out, label);
                out.extend_from_slice(&index.to_le_bytes());
            }
            InlinePayload::Citation { id, label, url } => {
                hash_str(out, id);
                hash_str(out, label);
                hash_str(out, url);
            }
            InlinePayload::Mention {
                mention_kind,
                target,
            } => {
                out.push(*mention_kind);
                hash_str(out, target);
            }
        }
    }
}

pub(crate) fn compute_block_hash(block: &DisplayBlock) -> u64 {
    let mut hash_input = Vec::<u8>::with_capacity(96);
    hash_input.push(block.kind_id());
    hash_input.push(block.width_class as u8);
    hash_input.push(block.nesting.quote_depth);
    hash_input.push(block.nesting.list_depth);
    hash_input.push(block.nesting.list_marker_kind as u8);
    hash_input.push(block.flags);
    hash_input.extend_from_slice(&block.nesting.list_order.to_le_bytes());

    match &block.payload {
        BlockPayload::Prose { runs } => {
            hash_inline_runs(runs, &mut hash_input);
        }
        BlockPayload::Heading {
            level,
            ordinal,
            slug,
            runs,
        } => {
            hash_input.push(*level);
            hash_input.extend_from_slice(&ordinal.to_le_bytes());
            hash_str(&mut hash_input, slug);
            hash_inline_runs(runs, &mut hash_input);
        }
        BlockPayload::Code {
            lang,
            info,
            code,
            cite_start,
            cite_end,
            cite_path,
            code_flags,
            highlight_lines,
        } => {
            hash_str(&mut hash_input, lang);
            hash_str(&mut hash_input, info);
            hash_input.extend_from_slice(&cite_start.to_le_bytes());
            hash_input.extend_from_slice(&cite_end.to_le_bytes());
            hash_opt_str(&mut hash_input, cite_path);
            hash_input.push(*code_flags);
            hash_str(&mut hash_input, code);
            let mut hl_digest: u64 = 0xcbf29ce484222325;
            hl_digest ^= highlight_lines.len() as u64;
            hl_digest = hl_digest.wrapping_mul(0x100000001b3);
            for line in highlight_lines {
                hl_digest ^= line.len() as u64;
                hl_digest = hl_digest.wrapping_mul(0x100000001b3);
                for tok in line {
                    let packed = ((tok.byte_len as u64) << 8) | (tok.pack_role_style() as u64);
                    hl_digest ^= packed;
                    hl_digest = hl_digest.wrapping_mul(0x100000001b3);
                }
            }
            hash_input.extend_from_slice(&hl_digest.to_le_bytes());
        }
        BlockPayload::Diff {
            path,
            added,
            removed,
            lines,
        } => {
            hash_str(&mut hash_input, path);
            hash_input.extend_from_slice(&added.to_le_bytes());
            hash_input.extend_from_slice(&removed.to_le_bytes());
            hash_input.extend_from_slice(&(lines.len() as u32).to_le_bytes());
            for l in lines {
                hash_input.push(l.kind as u8);
                hash_input.extend_from_slice(&l.old_no.to_le_bytes());
                hash_input.extend_from_slice(&l.new_no.to_le_bytes());
                hash_str(&mut hash_input, &l.text);
                hash_input.extend_from_slice(&(l.word_spans.len() as u32).to_le_bytes());
                for &(s, e) in &l.word_spans {
                    hash_input.extend_from_slice(&s.to_le_bytes());
                    hash_input.extend_from_slice(&e.to_le_bytes());
                }
            }
        }
        BlockPayload::Table { columns, rows } => {
            hash_input.extend_from_slice(&(columns.len() as u32).to_le_bytes());
            for col in columns {
                hash_input.push(col.align as u8);
                hash_input.push(if col.is_short { 1 } else { 0 });
                hash_input.extend_from_slice(&col.min_em_x10.to_le_bytes());
            }
            hash_input.extend_from_slice(&(rows.len() as u32).to_le_bytes());
            for row in rows {
                hash_input.extend_from_slice(&(row.len() as u32).to_le_bytes());
                for cell in row {
                    hash_input.push(if cell.is_short { 1 } else { 0 });
                    hash_inline_runs(&cell.runs, &mut hash_input);
                }
            }
        }
        BlockPayload::MathBlock { tex, scene } => {
            hash_str(&mut hash_input, tex);
            hash_input.push(scene.as_ref().map_or(0, |s| if s.supported { 2 } else { 1 }));
        }
        BlockPayload::Diagram { engine, source } => {
            hash_str(&mut hash_input, engine);
            hash_str(&mut hash_input, source);
        }
        BlockPayload::Image {
            alt,
            src,
            title,
            is_local,
            local_path,
        } => {
            hash_str(&mut hash_input, alt);
            hash_str(&mut hash_input, src);
            hash_str(&mut hash_input, title);
            hash_input.push(if *is_local { 1 } else { 0 });
            hash_str(&mut hash_input, local_path);
        }
        BlockPayload::Callout {
            tone,
            title,
            blocks,
        } => {
            hash_input.push(*tone as u8);
            hash_str(&mut hash_input, title);
            hash_input.extend_from_slice(&(blocks.len() as u32).to_le_bytes());
            for child in blocks {
                hash_input.extend_from_slice(&child.hash.to_le_bytes());
            }
        }
        BlockPayload::Details {
            open_default,
            summary,
            blocks,
        } => {
            hash_input.push(if *open_default { 1 } else { 0 });
            hash_inline_runs(summary, &mut hash_input);
            hash_input.extend_from_slice(&(blocks.len() as u32).to_le_bytes());
            for child in blocks {
                hash_input.extend_from_slice(&child.hash.to_le_bytes());
            }
        }
        BlockPayload::Tabs { tabs } => {
            hash_input.extend_from_slice(&(tabs.len() as u32).to_le_bytes());
            for tab in tabs {
                hash_str(&mut hash_input, &tab.label);
                hash_input.extend_from_slice(&(tab.blocks.len() as u32).to_le_bytes());
                for child in &tab.blocks {
                    hash_input.extend_from_slice(&child.hash.to_le_bytes());
                }
            }
        }
        BlockPayload::Metrics { title, items } => {
            hash_str(&mut hash_input, title);
            hash_input.extend_from_slice(&(items.len() as u32).to_le_bytes());
            for item in items {
                hash_str(&mut hash_input, &item.label);
                hash_str(&mut hash_input, &item.value);
                hash_str(&mut hash_input, &item.delta);
                hash_input.push(item.tone as u8);
            }
        }
        BlockPayload::Steps { items } => {
            hash_input.extend_from_slice(&(items.len() as u32).to_le_bytes());
            for item in items {
                hash_input.push(item.status as u8);
                hash_str(&mut hash_input, &item.title);
                hash_inline_runs(&item.detail, &mut hash_input);
            }
        }
        BlockPayload::Artifact {
            path,
            title,
            wide,
            href,
        } => {
            hash_str(&mut hash_input, path);
            hash_str(&mut hash_input, title);
            hash_input.push(if *wide { 1 } else { 0 });
            hash_str(&mut hash_input, href);
        }
        BlockPayload::QuoteChip {
            preview,
            full_text,
            runs,
        } => {
            hash_str(&mut hash_input, preview);
            hash_str(&mut hash_input, full_text);
            hash_inline_runs(runs, &mut hash_input);
        }
        BlockPayload::Rule => {}
        BlockPayload::FootnoteSection { items } => {
            hash_input.extend_from_slice(&(items.len() as u32).to_le_bytes());
            for item in items {
                hash_str(&mut hash_input, &item.label);
                hash_input.extend_from_slice(&item.index.to_le_bytes());
                hash_inline_runs(&item.runs, &mut hash_input);
            }
        }
    }

    fnv1a64(&hash_input)
}

#[allow(clippy::too_many_arguments)]
fn finalize_block(
    block: &mut DisplayBlock,
    parent_salt: u64,
    ordinal_idx: usize,
    vis_text: &mut String,
    vis_u16: &mut u32,
    headings: &mut Vec<HeadingEntry>,
    heading_ordinal: &mut u32,
    slug_counts: &mut HashMap<String, u32>,
    is_last_streaming: bool,
) {
    if !vis_text.is_empty() && !vis_text.ends_with('\n') {
        append_vis(vis_text, vis_u16, "\n");
    }
    let block_vis_start = *vis_u16;
    let kind_id = block.kind_id();

    match &mut block.payload {
        BlockPayload::Prose { runs } => {
            finalize_runs(runs, vis_text, vis_u16);
        }
        BlockPayload::Heading {
            level,
            ordinal,
            slug,
            runs,
        } => {
            let h_start = *vis_u16;
            finalize_runs(runs, vis_text, vis_u16);
            let title: String = runs
                .iter()
                .filter(|r| (r.style & STYLE_NON_COPYABLE) == 0)
                .map(|r| r.text.as_str())
                .collect();
            *heading_ordinal += 1;
            *ordinal = *heading_ordinal;
            *slug = slugify(&title, slug_counts);

            block.id = compute_heading_id(parent_salt, ordinal_idx, *level, slug);
            if !is_last_streaming && !title.trim().is_empty() {
                headings.push(HeadingEntry {
                    level: *level,
                    ordinal: *ordinal,
                    block_id: block.id,
                    vis_utf16: h_start,
                    src_utf16: block.src_utf16_start,
                    title,
                    slug: slug.clone(),
                });
            }
        }
        BlockPayload::Code { code, .. } => {
            append_vis(vis_text, vis_u16, code);
        }
        BlockPayload::Diff { lines, .. } => {
            for (li, l) in lines.iter().enumerate() {
                if li > 0 {
                    append_vis(vis_text, vis_u16, "\n");
                }
                append_vis(vis_text, vis_u16, &l.text);
            }
        }
        BlockPayload::Table { rows, .. } => {
            for (ri, row) in rows.iter_mut().enumerate() {
                if ri > 0 {
                    append_vis(vis_text, vis_u16, "\n");
                }
                let mut row_has_vis = false;
                for cell in row.iter_mut() {
                    let cell_has_vis = cell.runs.iter().any(|r| {
                        (r.style & STYLE_NON_COPYABLE) == 0
                            && match &r.payload {
                                InlinePayload::Break { .. } => true,
                                InlinePayload::ImageInline { .. } => false,
                                _ => !r.text.is_empty(),
                            }
                    });
                    if cell_has_vis && row_has_vis {
                        append_vis(vis_text, vis_u16, " ");
                    }
                    let before = *vis_u16;
                    finalize_runs(&mut cell.runs, vis_text, vis_u16);
                    if *vis_u16 > before {
                        row_has_vis = true;
                    }
                }
            }
        }
        BlockPayload::MathBlock { tex, .. } => {
            append_vis(vis_text, vis_u16, tex);
        }
        BlockPayload::Diagram { source, .. } => {
            append_vis(vis_text, vis_u16, source);
        }
        BlockPayload::Image { alt, .. } => {
            if !alt.is_empty() {
                append_vis(vis_text, vis_u16, alt);
            }
        }
        BlockPayload::Callout { blocks, .. } => {
            let child_salt =
                derive_child_salt(parent_salt, ordinal_idx, kind_id, block.src_utf16_start, 0);
            for (ci, child) in blocks.iter_mut().enumerate() {
                finalize_block(
                    child,
                    child_salt,
                    ci,
                    vis_text,
                    vis_u16,
                    headings,
                    heading_ordinal,
                    slug_counts,
                    false,
                );
            }
        }
        BlockPayload::Details {
            summary, blocks, ..
        } => {
            finalize_runs(summary, vis_text, vis_u16);
            let child_salt =
                derive_child_salt(parent_salt, ordinal_idx, kind_id, block.src_utf16_start, 0);
            for (ci, child) in blocks.iter_mut().enumerate() {
                finalize_block(
                    child,
                    child_salt,
                    ci,
                    vis_text,
                    vis_u16,
                    headings,
                    heading_ordinal,
                    slug_counts,
                    false,
                );
            }
        }
        BlockPayload::Tabs { tabs } => {
            for (ti, tab) in tabs.iter_mut().enumerate() {
                let child_salt = derive_child_salt(
                    parent_salt,
                    ordinal_idx,
                    kind_id,
                    block.src_utf16_start,
                    ti,
                );
                for (ci, child) in tab.blocks.iter_mut().enumerate() {
                    finalize_block(
                        child,
                        child_salt,
                        ci,
                        vis_text,
                        vis_u16,
                        headings,
                        heading_ordinal,
                        slug_counts,
                        false,
                    );
                }
            }
        }
        BlockPayload::Metrics { title, items } => {
            if !title.is_empty() {
                append_vis(vis_text, vis_u16, title);
            }
            for item in items.iter() {
                if !vis_text.is_empty() && !vis_text.ends_with('\n') {
                    append_vis(vis_text, vis_u16, "\n");
                }
                append_vis(vis_text, vis_u16, &item.label);
                append_vis(vis_text, vis_u16, ": ");
                append_vis(vis_text, vis_u16, &item.value);
            }
        }
        BlockPayload::Steps { items } => {
            for (si, item) in items.iter_mut().enumerate() {
                if si > 0 {
                    append_vis(vis_text, vis_u16, "\n");
                }
                append_vis(vis_text, vis_u16, &item.title);
                if !item.detail.is_empty() {
                    append_vis(vis_text, vis_u16, " ");
                    finalize_runs(&mut item.detail, vis_text, vis_u16);
                }
            }
        }
        BlockPayload::Artifact { title, .. } => {
            append_vis(vis_text, vis_u16, title);
        }
        BlockPayload::QuoteChip { runs, .. } => {
            finalize_runs(runs, vis_text, vis_u16);
        }
        BlockPayload::Rule => {}
        BlockPayload::FootnoteSection { items } => {
            for (fi, item) in items.iter_mut().enumerate() {
                if fi > 0 {
                    append_vis(vis_text, vis_u16, "\n");
                }
                finalize_runs(&mut item.runs, vis_text, vis_u16);
            }
        }
    }

    block.vis_utf16_start = block_vis_start;
    block.vis_utf16_end = *vis_u16;
    block.hash = compute_block_hash(block);
    if block.id == 0 {
        block.id = compute_block_id(parent_salt, ordinal_idx, kind_id, block.src_utf16_start);
    }
}

fn slice_utf16(s: &str, start_u16: u32, end_u16: u32) -> String {
    if start_u16 >= end_u16 {
        return String::new();
    }
    let mut out = String::new();
    let mut pos = 0u32;
    for ch in s.chars() {
        let len = ch.len_utf16() as u32;
        if pos >= start_u16 && pos < end_u16 {
            out.push(ch);
        }
        pos += len;
        if pos >= end_u16 {
            break;
        }
    }
    out
}

/// Extracts exact plain text and Markdown quote representation for a cross-block
/// selection specified in global `vis_utf16` coordinates.
pub fn slice_selection(markdown: &str, vis_start: u32, vis_end: u32) -> SelectionSlice {
    if vis_start >= vis_end {
        return SelectionSlice {
            plain: String::new(),
            markdown_quote: String::new(),
            inside_code_lang: None,
        };
    }

    let doc = parse_document(markdown, FLAG_EXTRACT_ARTIFACTS);
    let plain = slice_utf16(&doc.visible_text, vis_start, vis_end);

    // Check if the entire selection lies strictly inside a single Code block.
    for b in &doc.blocks {
        if vis_start >= b.vis_utf16_start && vis_end <= b.vis_utf16_end {
            if let BlockPayload::Code { lang, .. } = &b.payload {
                let quote = format!("```{lang}\n{plain}\n```");
                return SelectionSlice {
                    plain,
                    markdown_quote: quote,
                    inside_code_lang: Some(lang.clone()),
                };
            }
        }
    }

    // Reconstruct high-fidelity Markdown quote restoring `$tex$` for math runs and
    // stripping `STYLE_NON_COPYABLE` citations.
    let mut md_parts = Vec::new();
    collect_selection_markdown(&doc.blocks, vis_start, vis_end, &mut md_parts);
    let markdown_quote = if md_parts.is_empty() {
        plain.clone()
    } else {
        md_parts.join("\n\n")
    };

    SelectionSlice {
        plain,
        markdown_quote,
        inside_code_lang: None,
    }
}

fn collect_selection_markdown(
    blocks: &[DisplayBlock],
    vis_start: u32,
    vis_end: u32,
    out: &mut Vec<String>,
) {
    for b in blocks {
        if b.vis_utf16_end <= vis_start || b.vis_utf16_start >= vis_end {
            continue;
        }
        match &b.payload {
            BlockPayload::Prose { runs }
            | BlockPayload::Heading { runs, .. }
            | BlockPayload::QuoteChip { runs, .. } => {
                let s = slice_runs_markdown(runs, vis_start, vis_end);
                if !s.is_empty() {
                    out.push(s);
                }
            }
            BlockPayload::Code { lang, code, .. } => {
                let rel_s = vis_start.saturating_sub(b.vis_utf16_start);
                let rel_e = vis_end.min(b.vis_utf16_end).saturating_sub(b.vis_utf16_start);
                let chunk = slice_utf16(code, rel_s, rel_e);
                if !chunk.is_empty() {
                    out.push(format!("```{lang}\n{chunk}\n```"));
                }
            }
            BlockPayload::Diff { lines, .. } => {
                let mut cursor = b.vis_utf16_start;
                let mut diff_lines = Vec::new();
                for (li, l) in lines.iter().enumerate() {
                    if li > 0 {
                        cursor += 1;
                    }
                    let line_len = utf16_len(&l.text);
                    let ls = cursor;
                    let le = cursor + line_len;
                    cursor = le;
                    if le > vis_start && ls < vis_end {
                        let rel_s = vis_start.saturating_sub(ls);
                        let rel_e = vis_end.min(le).saturating_sub(ls);
                        let chunk = slice_utf16(&l.text, rel_s, rel_e);
                        let prefix = match l.kind {
                            DiffLineKind::Add => "+",
                            DiffLineKind::Delete => "-",
                            DiffLineKind::Context => " ",
                            DiffLineKind::Hunk | DiffLineKind::Meta => "",
                        };
                        diff_lines.push(format!("{prefix}{chunk}"));
                    }
                }
                if !diff_lines.is_empty() {
                    out.push(format!("```diff\n{}\n```", diff_lines.join("\n")));
                }
            }
            BlockPayload::Table { rows, .. } => {
                let mut row_slices: Vec<(usize, Vec<String>)> = Vec::new();
                for (ri, row) in rows.iter().enumerate() {
                    let mut cells = Vec::new();
                    let mut any_overlap = false;
                    for cell in row {
                        let overlaps = cell.runs.iter().any(|r| {
                            (r.style & STYLE_NON_COPYABLE) == 0
                                && r.vis_utf16_end > vis_start
                                && r.vis_utf16_start < vis_end
                        });
                        if overlaps {
                            any_overlap = true;
                            cells.push(slice_runs_markdown(&cell.runs, vis_start, vis_end));
                        }
                    }
                    if any_overlap {
                        row_slices.push((ri, cells));
                    }
                }
                if row_slices.len() == 1 && row_slices[0].1.len() == 1 {
                    let s = row_slices[0].1[0].trim();
                    if !s.is_empty() {
                        out.push(s.to_string());
                    }
                } else if !row_slices.is_empty() {
                    let mut lines = Vec::new();
                    let has_header_and_body = row_slices.len() > 1 && row_slices[0].0 == 0;
                    for (idx, (_, cells)) in row_slices.iter().enumerate() {
                        lines.push(format!("| {} |", cells.join(" | ")));
                        if idx == 0 && has_header_and_body {
                            let sep = vec!["---"; cells.len()].join(" | ");
                            lines.push(format!("| {sep} |"));
                        }
                    }
                    out.push(lines.join("\n"));
                }
            }
            BlockPayload::Metrics { title, items } => {
                let mut cursor = b.vis_utf16_start;
                let mut wrote_any = false;
                let mut ended_with_nl = false;
                let mut metric_lines = Vec::new();
                if !title.is_empty() {
                    let len = utf16_len(title);
                    let ts = cursor;
                    let te = cursor + len;
                    cursor = te;
                    if te > vis_start && ts < vis_end {
                        let piece = slice_utf16(
                            title,
                            vis_start.saturating_sub(ts),
                            vis_end.min(te).saturating_sub(ts),
                        );
                        if !piece.is_empty() {
                            metric_lines.push(piece);
                        }
                    }
                    wrote_any = true;
                    ended_with_nl = title.ends_with('\n');
                }
                for item in items {
                    if wrote_any && !ended_with_nl {
                        cursor += 1;
                    }
                    let row_text = format!("{}: {}", item.label, item.value);
                    let len = utf16_len(&row_text);
                    let rs = cursor;
                    let re = cursor + len;
                    cursor = re;
                    if re > vis_start && rs < vis_end {
                        let piece = slice_utf16(
                            &row_text,
                            vis_start.saturating_sub(rs),
                            vis_end.min(re).saturating_sub(rs),
                        );
                        if !piece.is_empty() {
                            metric_lines.push(piece);
                        }
                    }
                    wrote_any = true;
                    ended_with_nl = row_text.ends_with('\n');
                }
                if !metric_lines.is_empty() {
                    out.push(metric_lines.join("\n"));
                }
            }
            BlockPayload::Steps { items } => {
                let mut cursor = b.vis_utf16_start;
                let mut step_lines = Vec::new();
                for (si, item) in items.iter().enumerate() {
                    if si > 0 {
                        cursor += 1;
                    }
                    let title_len = utf16_len(&item.title);
                    let ts = cursor;
                    let te = cursor + title_len;
                    cursor = te;
                    let title_piece = if te > vis_start && ts < vis_end {
                        slice_utf16(
                            &item.title,
                            vis_start.saturating_sub(ts),
                            vis_end.min(te).saturating_sub(ts),
                        )
                    } else {
                        String::new()
                    };
                    let detail_piece = if !item.detail.is_empty() {
                        cursor += 1;
                        let dp = slice_runs_markdown(&item.detail, vis_start, vis_end);
                        if let Some(last) = item.detail.last() {
                            cursor = last.vis_utf16_end;
                        }
                        dp
                    } else {
                        String::new()
                    };
                    match (title_piece.is_empty(), detail_piece.is_empty()) {
                        (false, false) => step_lines.push(format!("{title_piece} {detail_piece}")),
                        (false, true) => step_lines.push(title_piece),
                        (true, false) => step_lines.push(detail_piece),
                        (true, true) => {}
                    }
                }
                if !step_lines.is_empty() {
                    out.push(step_lines.join("\n"));
                }
            }
            BlockPayload::FootnoteSection { items } => {
                let mut fn_lines = Vec::new();
                for item in items {
                    let s = slice_runs_markdown(&item.runs, vis_start, vis_end);
                    if !s.is_empty() {
                        fn_lines.push(format!("[^{}]: {s}", item.label));
                    }
                }
                if !fn_lines.is_empty() {
                    out.push(fn_lines.join("\n"));
                }
            }
            BlockPayload::MathBlock { tex, .. } => {
                out.push(format!("$$\n{tex}\n$$"));
            }
            BlockPayload::Callout { blocks: ch, .. } => {
                collect_selection_markdown(ch, vis_start, vis_end, out);
            }
            BlockPayload::Details {
                summary,
                blocks: ch,
                ..
            } => {
                let s = slice_runs_markdown(summary, vis_start, vis_end);
                if !s.is_empty() {
                    out.push(s);
                }
                collect_selection_markdown(ch, vis_start, vis_end, out);
            }
            BlockPayload::Tabs { tabs } => {
                for t in tabs {
                    collect_selection_markdown(&t.blocks, vis_start, vis_end, out);
                }
            }
            _ => {}
        }
    }
}

fn slice_runs_markdown(runs: &[InlineRun], vis_start: u32, vis_end: u32) -> String {
    let mut out = String::new();
    for r in runs {
        if (r.style & STYLE_NON_COPYABLE) != 0 {
            continue;
        }
        if r.vis_utf16_end <= vis_start || r.vis_utf16_start >= vis_end {
            continue;
        }
        let rel_s = vis_start.saturating_sub(r.vis_utf16_start);
        let rel_e = vis_end.min(r.vis_utf16_end).saturating_sub(r.vis_utf16_start);
        let piece = slice_utf16(&r.text, rel_s, rel_e);
        match &r.payload {
            InlinePayload::MathInline { tex, .. } => {
                out.push('$');
                out.push_str(tex);
                out.push('$');
            }
            InlinePayload::Code { .. } => {
                out.push('`');
                out.push_str(&piece);
                out.push('`');
            }
            InlinePayload::Break { .. } => out.push('\n'),
            _ => out.push_str(&piece),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cjk_emphasis_single_tilde_currency_math_and_file_refs() {
        let md = "# 标题一\n\n**结论：**约 ~1.18 GiB，花费 $5 到 $10，公式 \\(x^2 + y^2\\)，见 `src/app.ts:42`。[[^cite:1|Doc|https://example.com]]";
        let doc = parse_document(md, DEFAULT_PARSE_FLAGS);
        assert_eq!(doc.headings.len(), 1);
        assert_eq!(doc.headings[0].title, "标题一");
        assert!(!doc.visible_text.contains("[[^cite:"));
        assert!(doc.visible_text.contains("结论："));
        assert!(doc.visible_text.contains("~1.18 GiB"));
        assert!(doc.visible_text.contains("$5"));

        // Verify decorative citation has zero visible width.
        if let BlockPayload::Prose { runs } = &doc.blocks[1].payload {
            let cite = runs
                .iter()
                .find(|r| matches!(r.payload, InlinePayload::Citation { .. }))
                .expect("citation run");
            assert_eq!(cite.vis_utf16_start, cite.vis_utf16_end);
            let file_code = runs
                .iter()
                .find(|r| matches!(r.payload, InlinePayload::Code { file_path: Some(_), .. }))
                .expect("file ref code run");
            if let InlinePayload::Code {
                file_path,
                file_line,
            } = &file_code.payload
            {
                assert_eq!(file_path.as_deref(), Some("src/app.ts"));
                assert_eq!(*file_line, 42);
            }
        } else {
            panic!("expected prose block");
        }
    }

    #[test]
    fn computes_damped_table_widths_matching_web_formula() {
        let md = "| ID | Description |\n| --- | --- |\n| A1 | This is a much longer description column for damping test |";
        let doc = parse_document(md, DEFAULT_PARSE_FLAGS);
        let BlockPayload::Table { columns, rows } = &doc.blocks[0].payload else {
            panic!("expected table");
        };
        assert_eq!(rows.len(), 2);
        assert!(columns[0].is_short);
        assert_eq!(columns[0].min_em_x10, 0);
        assert!(!columns[1].is_short);
        assert!(columns[1].min_em_x10 >= 100);
    }

    #[test]
    fn slices_selection_restoring_math_and_wrapping_code() {
        let md = "Formula $a+b$ here.\n\n```rust\nlet x = 1;\n```";
        let doc = parse_document(md, DEFAULT_PARSE_FLAGS);
        let code_block = &doc.blocks[1];
        let sel = slice_selection(md, code_block.vis_utf16_start, code_block.vis_utf16_end);
        assert_eq!(sel.inside_code_lang.as_deref(), Some("rust"));
        assert!(sel.markdown_quote.starts_with("```rust\n"));
    }

    #[test]
    fn blockquote_with_cjk_never_panics_in_alert_marker_check() {
        // P0-1: `> 中文测试` has 12 UTF-8 bytes so `[..7]` used to panic inside `'测'`.
        let doc = parse_document("> 中文测试", DEFAULT_PARSE_FLAGS);
        assert_eq!(doc.blocks.len(), 1);
        assert_eq!(doc.blocks[0].nesting.quote_depth, 1);
        assert!(doc.visible_text.contains("中文测试"));

        // Valid case-insensitive alert marker still works.
        let alert = parse_document("> [!note]\n> 中文提示", DEFAULT_PARSE_FLAGS);
        assert!(matches!(
            alert.blocks[0].payload,
            BlockPayload::Callout {
                tone: CalloutTone::Note,
                ..
            }
        ));
    }

    #[test]
    fn tabs_child_blocks_get_distinct_block_ids() {
        // P1-1: sibling tabs share the outer Tabs `src_utf16_start` and must not collide on `block.id`.
        let md = ":::tabs\n:::tab[Rust]\n```rust\nfn main() {}\n```\n:::tab[TS]\n```ts\nconst x = 1;\n```\n:::";
        let doc = parse_document(md, DEFAULT_PARSE_FLAGS);
        let BlockPayload::Tabs { tabs } = &doc.blocks[0].payload else {
            panic!("expected tabs block");
        };
        assert_eq!(tabs.len(), 2);
        assert_ne!(tabs[0].blocks[0].id, tabs[1].blocks[0].id);
        assert_ne!(tabs[0].blocks[0].id, doc.blocks[0].id);
    }

    #[test]
    fn unclosed_safe_inline_tags_flush_on_all_block_boundaries() {
        // P1-4: unclosed `<kbd>` / `<sup>` / `<sub>` must never swallow following prose, cells, items, math, or code.
        let heading_case = "# Title <kbd>Ctrl\n\nFollowing paragraph.";
        let doc_h = parse_document(heading_case, DEFAULT_PARSE_FLAGS);
        assert_eq!(doc_h.blocks.len(), 2);
        assert!(doc_h.visible_text.contains("<kbd>Ctrl"));
        assert!(doc_h.visible_text.contains("Following paragraph."));

        let table_case = "| A | B |\n| - | - |\n| <sup>unclosed | Next cell |\n\nAfter table.";
        let doc_t = parse_document(table_case, DEFAULT_PARSE_FLAGS);
        assert!(doc_t.visible_text.contains("<sup>unclosed"));
        assert!(doc_t.visible_text.contains("Next cell"));
        assert!(doc_t.visible_text.contains("After table."));

        let item_case = "- First <sub>unclosed\n- Second item";
        let doc_i = parse_document(item_case, DEFAULT_PARSE_FLAGS);
        assert_eq!(doc_i.blocks.len(), 2);
        assert!(doc_i.visible_text.contains("<sub>unclosed"));
        assert!(doc_i.visible_text.contains("Second item"));

        let math_case = "Before <kbd>Esc\n$$\nx^2\n$$\nAfter math.";
        let doc_m = parse_document(math_case, DEFAULT_PARSE_FLAGS);
        assert!(doc_m.visible_text.contains("<kbd>Esc"));
        assert!(doc_m.visible_text.contains("x^2"));
        assert!(doc_m.visible_text.contains("After math."));

        let code_case = "- Item <kbd>Tab\n  ```rust\n  let v = 1;\n  ```\n- After code";
        let doc_c = parse_document(code_case, DEFAULT_PARSE_FLAGS);
        assert!(doc_c.visible_text.contains("<kbd>Tab"));
        assert!(doc_c.visible_text.contains("let v = 1;"));
        assert!(doc_c.visible_text.contains("After code"));
    }

    #[test]
    fn block_hash_reflects_all_render_relevant_fields() {
        // P1-4b: changing href, citation url, metric tone, table alignment, step detail, footnote body, or heading ordinal must change block.hash.
        let link1 = parse_document("[Docs](https://a.example \"T1\")", DEFAULT_PARSE_FLAGS);
        let link2 = parse_document("[Docs](https://b.example \"T1\")", DEFAULT_PARSE_FLAGS);
        let link3 = parse_document("[Docs](https://a.example \"T2\")", DEFAULT_PARSE_FLAGS);
        assert_ne!(link1.blocks[0].hash, link2.blocks[0].hash);
        assert_ne!(link1.blocks[0].hash, link3.blocks[0].hash);

        let cite1 = parse_document("Ref[[^cite:1|RFC|https://a.example]]", DEFAULT_PARSE_FLAGS);
        let cite2 = parse_document("Ref[[^cite:1|RFC|https://b.example]]", DEFAULT_PARSE_FLAGS);
        assert_ne!(cite1.blocks[0].hash, cite2.blocks[0].hash);

        let met1 = parse_document("```riffet:metrics\nP50 | 12ms | -1% | success\n```", DEFAULT_PARSE_FLAGS);
        let met2 = parse_document("```riffet:metrics\nP50 | 12ms | -1% | danger\n```", DEFAULT_PARSE_FLAGS);
        assert_ne!(met1.blocks[0].hash, met2.blocks[0].hash);

        let tbl1 = parse_document("| A | B |\n| :--- | :--- |\n| 1 | 2 |", DEFAULT_PARSE_FLAGS);
        let tbl2 = parse_document("| A | B |\n| ---: | :--- |\n| 1 | 2 |", DEFAULT_PARSE_FLAGS);
        assert_ne!(tbl1.blocks[0].hash, tbl2.blocks[0].hash);

        let st1 = parse_document("```riffet:steps\n[done] Build :: cargo check\n```", DEFAULT_PARSE_FLAGS);
        let st2 = parse_document("```riffet:steps\n[done] Build :: cargo test\n```", DEFAULT_PARSE_FLAGS);
        assert_ne!(st1.blocks[0].hash, st2.blocks[0].hash);

        let fn1 = parse_document("Body[^1]\n\n[^1]: Note A", DEFAULT_PARSE_FLAGS);
        let fn2 = parse_document("Body[^1]\n\n[^1]: Note B", DEFAULT_PARSE_FLAGS);
        assert_ne!(fn1.blocks.last().unwrap().hash, fn2.blocks.last().unwrap().hash);

        let h_pair = parse_document("# Same\n\n# Same", DEFAULT_PARSE_FLAGS);
        assert_ne!(h_pair.blocks[0].hash, h_pair.blocks[1].hash);

        let code_hl = parse_document("```rust\nlet x = 1;\n```", DEFAULT_PARSE_FLAGS);
        let code_no_hl = parse_document(
            "```rust\nlet x = 1;\n```",
            DEFAULT_PARSE_FLAGS & !FLAG_HIGHLIGHT_CODE,
        );
        assert_ne!(code_hl.blocks[0].hash, code_no_hl.blocks[0].hash);
    }

    #[test]
    fn html_blocks_emit_escaped_prose_without_dropping_or_leaking() {
        // P2-1: HTML blocks emit safely as plain-text Prose and never leak into subsequent list items.
        let md = "<div>hello</div>\n\n- list item\n\n<script>alert(1)</script>";
        let doc = parse_document(md, DEFAULT_PARSE_FLAGS);
        assert_eq!(doc.blocks.len(), 3);
        let BlockPayload::Prose { runs: r0 } = &doc.blocks[0].payload else {
            panic!("expected prose block for html");
        };
        assert_eq!(r0[0].text, "<div>hello</div>");
        assert!(matches!(r0[0].payload, InlinePayload::Text));
        assert_eq!(doc.blocks[0].nesting.list_depth, 0);

        let BlockPayload::Prose { runs: r1 } = &doc.blocks[1].payload else {
            panic!("expected prose block for list item");
        };
        assert_eq!(r1[0].text, "list item");
        assert_eq!(doc.blocks[1].nesting.list_depth, 1);

        let BlockPayload::Prose { runs: r2 } = &doc.blocks[2].payload else {
            panic!("expected prose block for script html");
        };
        assert_eq!(r2[0].text, "<script>alert(1)</script>");
    }

    #[test]
    fn cross_block_selection_preserves_table_diff_metrics_steps_quote_chip_and_footnotes() {
        // P2-5: cross-block selection must not drop Table, Diff, Metrics, Steps, QuoteChip, or FootnoteSection.
        let md = [
            "Intro[^1]",
            "",
            "| ColA | ColB |",
            "| --- | --- |",
            "| v1 | $x+1$ |",
            "",
            "```diff",
            "@@ -1,2 +1,2 @@",
            "-old_val",
            "+new_val",
            "```",
            "",
            "```riffet:metrics",
            "title: Perf",
            "P99 | 15ms",
            "```",
            "",
            "```riffet:steps",
            "[done] StepOne :: run `cargo test`",
            "```",
            "",
            "[^1]: Footnote body text.",
        ]
        .join("\n");
        let doc = parse_document(&md, DEFAULT_PARSE_FLAGS);
        let total_u16 = utf16_len(&doc.visible_text);
        let sel = slice_selection(&md, 0, total_u16);
        assert!(sel.markdown_quote.contains("| ColA | ColB |"));
        assert!(sel.markdown_quote.contains("$x+1$"));
        assert!(sel.markdown_quote.contains("-old_val"));
        assert!(sel.markdown_quote.contains("+new_val"));
        assert!(sel.markdown_quote.contains("Perf"));
        assert!(sel.markdown_quote.contains("P99: 15ms"));
        assert!(sel.markdown_quote.contains("StepOne"));
        assert!(sel.markdown_quote.contains("`cargo test`"));
        assert!(sel.markdown_quote.contains("[^1]: Footnote body text."));

        // QuoteChip branch via collect_selection_markdown
        let qdoc = parse_document("> Quoted prompt\n\nAnswer", DEFAULT_PARSE_FLAGS | FLAG_USER_QUOTE_CHIP);
        let mut parts = Vec::new();
        collect_selection_markdown(&qdoc.blocks, 0, utf16_len(&qdoc.visible_text), &mut parts);
        let joined = parts.join("\n\n");
        assert!(joined.contains("Quoted prompt"));
        assert!(joined.contains("Answer"));
    }

    fn assert_vis_invariants(doc: &ProseDocument) {
        let total = utf16_len(&doc.visible_text);
        fn check_runs(vis: &str, runs: &[InlineRun], total: u32) {
            for r in runs {
                assert!(r.vis_utf16_start <= r.vis_utf16_end);
                assert!(r.vis_utf16_end <= total);
                if (r.style & STYLE_NON_COPYABLE) != 0 {
                    assert_eq!(r.vis_utf16_start, r.vis_utf16_end);
                } else {
                    let expected = match &r.payload {
                        InlinePayload::Break { .. } => "\n",
                        InlinePayload::ImageInline { .. } => "",
                        _ => r.text.as_str(),
                    };
                    assert_eq!(
                        slice_utf16(vis, r.vis_utf16_start, r.vis_utf16_end),
                        expected
                    );
                }
            }
        }
        fn check_blocks(vis: &str, blocks: &[DisplayBlock], total: u32) {
            for b in blocks {
                assert!(b.vis_utf16_start <= b.vis_utf16_end);
                assert!(b.vis_utf16_end <= total);
                match &b.payload {
                    BlockPayload::Prose { runs }
                    | BlockPayload::Heading { runs, .. }
                    | BlockPayload::QuoteChip { runs, .. } => check_runs(vis, runs, total),
                    BlockPayload::Table { rows, .. } => {
                        for row in rows {
                            for cell in row {
                                check_runs(vis, &cell.runs, total);
                            }
                        }
                    }
                    BlockPayload::Callout { blocks: ch, .. } => check_blocks(vis, ch, total),
                    BlockPayload::Details {
                        summary,
                        blocks: ch,
                        ..
                    } => {
                        check_runs(vis, summary, total);
                        check_blocks(vis, ch, total);
                    }
                    BlockPayload::Tabs { tabs } => {
                        for t in tabs {
                            check_blocks(vis, &t.blocks, total);
                        }
                    }
                    BlockPayload::Steps { items } => {
                        for it in items {
                            check_runs(vis, &it.detail, total);
                        }
                    }
                    BlockPayload::FootnoteSection { items } => {
                        for it in items {
                            check_runs(vis, &it.runs, total);
                        }
                    }
                    _ => {}
                }
            }
        }
        check_blocks(&doc.visible_text, &doc.blocks, total);
    }

    #[test]
    fn width_class_for_rule_footnotes_details_and_callouts() {
        let md_rule = "Para\n\n---\n\nFoot[^1]\n\n[^1]: Note text";
        let doc = parse_document(md_rule, DEFAULT_PARSE_FLAGS);
        let rule = doc
            .blocks
            .iter()
            .find(|b| matches!(b.payload, BlockPayload::Rule))
            .expect("rule block");
        assert_eq!(rule.width_class, WidthClass::Wide);
        let fn_sec = doc
            .blocks
            .iter()
            .find(|b| matches!(b.payload, BlockPayload::FootnoteSection { .. }))
            .expect("footnote section");
        assert_eq!(fn_sec.width_class, WidthClass::Wide);

        // Details: Prose vs Wide vs Full
        let det_prose = parse_document(
            "<details><summary>S</summary>\n\nPlain prose.\n\n</details>",
            DEFAULT_PARSE_FLAGS,
        );
        assert_eq!(det_prose.blocks[0].width_class, WidthClass::Prose);

        let det_wide = parse_document(
            "<details><summary>S</summary>\n\n```rust\nlet x = 1;\n```\n\n</details>",
            DEFAULT_PARSE_FLAGS,
        );
        assert_eq!(det_wide.blocks[0].width_class, WidthClass::Wide);

        let det_full = parse_document(
            "<details><summary>S</summary>\n\n```riffet:artifact\n{\"path\":\"chart.html\",\"mode\":\"wide\"}\n```\n\n</details>",
            DEFAULT_PARSE_FLAGS,
        );
        assert_eq!(det_full.blocks[0].width_class, WidthClass::Full);

        // Callout directive: Prose vs Wide vs Full
        let co_prose = parse_document(":::callout[note]\nOnly prose.\n:::", DEFAULT_PARSE_FLAGS);
        assert_eq!(co_prose.blocks[0].width_class, WidthClass::Prose);

        let co_wide = parse_document(
            ":::callout[tip]\n| A | B |\n| - | - |\n| 1 | 2 |\n:::",
            DEFAULT_PARSE_FLAGS,
        );
        assert_eq!(co_wide.blocks[0].width_class, WidthClass::Wide);

        let co_full = parse_document(
            ":::callout[warning]\n```riffet:artifact\n{\"path\":\"dash.html\",\"mode\":\"wide\"}\n```\n:::",
            DEFAULT_PARSE_FLAGS,
        );
        assert_eq!(co_full.blocks[0].width_class, WidthClass::Full);

        // GFM Alert Callout: Prose vs Wide
        let alert_prose = parse_document("> [!NOTE]\n> Plain note.", DEFAULT_PARSE_FLAGS);
        assert_eq!(alert_prose.blocks[0].width_class, WidthClass::Prose);

        let alert_wide = parse_document(
            "> [!TIP]\n> ```rust\n> let a = 1;\n> ```",
            DEFAULT_PARSE_FLAGS,
        );
        assert_eq!(alert_wide.blocks[0].width_class, WidthClass::Wide);
    }

    #[test]
    fn tight_list_items_flush_before_heading_table_quote_and_rule_without_dropping_or_reordering() {
        let md = [
            "- Before heading",
            "  ## Nested Heading",
            "- Before table",
            "  | A | B |",
            "  | - | - |",
            "  | 1 | 2 |",
            "- Before quote",
            "  > Quoted line",
            "- Before rule",
            "  ***",
            "- Final item",
        ]
        .join("\n");
        let doc = parse_document(&md, DEFAULT_PARSE_FLAGS);
        assert_vis_invariants(&doc);

        // Verify all blocks exist in exact source order with zero drops or reorders.
        assert_eq!(doc.blocks.len(), 9);
        assert!(matches!(&doc.blocks[0].payload, BlockPayload::Prose { runs } if runs[0].text == "Before heading"));
        assert!(matches!(&doc.blocks[1].payload, BlockPayload::Heading { level: 2, .. }));
        assert!(matches!(&doc.blocks[2].payload, BlockPayload::Prose { runs } if runs[0].text == "Before table"));
        assert!(matches!(&doc.blocks[3].payload, BlockPayload::Table { .. }));
        assert!(matches!(&doc.blocks[4].payload, BlockPayload::Prose { runs } if runs[0].text == "Before quote"));
        assert!(matches!(&doc.blocks[5].payload, BlockPayload::Prose { runs } if runs[0].text == "Quoted line"));
        assert!(matches!(&doc.blocks[6].payload, BlockPayload::Prose { runs } if runs[0].text == "Before rule"));
        assert!(matches!(&doc.blocks[7].payload, BlockPayload::Rule));
        assert!(matches!(&doc.blocks[8].payload, BlockPayload::Prose { runs } if runs[0].text == "Final item"));

        // Tight list prose blocks carry BLOCK_FLAG_TIGHT_LIST_ITEM.
        for idx in [0, 2, 4, 6, 8] {
            assert_ne!(doc.blocks[idx].flags & BLOCK_FLAG_TIGHT_LIST_ITEM, 0);
            assert_ne!(doc.blocks[idx].flags & BLOCK_FLAG_FIRST_IN_LIST_ITEM, 0);
        }
        // Quote inside list carries BLOCK_FLAG_QUOTE_INSIDE_LIST & BLOCK_FLAG_QUOTE_GROUP_START.
        assert_eq!(doc.blocks[5].nesting.quote_depth, 1);
        assert_eq!(doc.blocks[5].nesting.list_depth, 1);
        assert_ne!(doc.blocks[5].flags & BLOCK_FLAG_QUOTE_INSIDE_LIST, 0);
        assert_ne!(doc.blocks[5].flags & BLOCK_FLAG_QUOTE_GROUP_START, 0);
    }

    #[test]
    fn tight_list_src_utf16_start_recorded_on_any_first_inline_event() {
        let md = [
            "- `code_first`",
            "- [link_first](https://example.com)",
            "- $x^2$ math",
            "- [^1] ref",
            "- <kbd>Esc</kbd> key",
            "- ![img](https://example.com/a.png) tail",
            "",
            "[^1]: Footnote",
        ]
        .join("\n");
        let doc = parse_document(&md, DEFAULT_PARSE_FLAGS);
        assert_vis_invariants(&doc);

        // Each of the 6 list items must have strictly increasing, non-stale src_utf16_start.
        assert!(doc.blocks.len() >= 6);
        for i in 1..6 {
            assert!(
                doc.blocks[i].src_utf16_start > doc.blocks[i - 1].src_utf16_start,
                "block {i} src_utf16_start={} should exceed prev={}",
                doc.blocks[i].src_utf16_start,
                doc.blocks[i - 1].src_utf16_start
            );
            assert!(doc.blocks[i].src_utf16_start <= doc.blocks[i].src_utf16_end);
        }
    }

    #[test]
    fn block_flags_for_tight_loose_lists_quote_groups_and_quote_inside_list() {
        // Lead-in paragraph + tight list + separate loose list.
        let md = "Lead-in:\n- a\n- b\n\n1. Loose one\n\n2. Loose two";
        let doc = parse_document(md, DEFAULT_PARSE_FLAGS);
        assert_eq!(doc.blocks.len(), 5);
        // Lead-in gets BLOCK_FLAG_TIGHT_SPACING.
        assert_ne!(doc.blocks[0].flags & BLOCK_FLAG_TIGHT_SPACING, 0);
        // First tight item gets LIST_GROUP_START and TIGHT_LIST_ITEM.
        assert_ne!(doc.blocks[1].flags & BLOCK_FLAG_LIST_GROUP_START, 0);
        assert_ne!(doc.blocks[1].flags & BLOCK_FLAG_TIGHT_LIST_ITEM, 0);
        // Second tight item gets TIGHT_LIST_ITEM, NOT LIST_GROUP_START.
        assert_eq!(doc.blocks[2].flags & BLOCK_FLAG_LIST_GROUP_START, 0);
        assert_ne!(doc.blocks[2].flags & BLOCK_FLAG_TIGHT_LIST_ITEM, 0);
        // Loose list starts a new top-level list group and does NOT have TIGHT_LIST_ITEM.
        assert_ne!(doc.blocks[3].flags & BLOCK_FLAG_LIST_GROUP_START, 0);
        assert_eq!(doc.blocks[3].flags & BLOCK_FLAG_TIGHT_LIST_ITEM, 0);
        assert_eq!(doc.blocks[4].flags & BLOCK_FLAG_LIST_GROUP_START, 0);
        assert_eq!(doc.blocks[4].flags & BLOCK_FLAG_TIGHT_LIST_ITEM, 0);

        // Two separate top-level blockquotes vs multi-paragraph single blockquote.
        let q_md = "> Q1 para 1\n>\n> Q1 para 2\n\nPara\n\n> Q2 para 1";
        let q_doc = parse_document(q_md, DEFAULT_PARSE_FLAGS);
        assert_eq!(q_doc.blocks.len(), 4);
        assert_ne!(q_doc.blocks[0].flags & BLOCK_FLAG_QUOTE_GROUP_START, 0);
        assert_eq!(q_doc.blocks[1].flags & BLOCK_FLAG_QUOTE_GROUP_START, 0);
        assert_eq!(q_doc.blocks[2].flags & BLOCK_FLAG_QUOTE_GROUP_START, 0);
        assert_ne!(q_doc.blocks[3].flags & BLOCK_FLAG_QUOTE_GROUP_START, 0);

        // List inside quote must NOT set BLOCK_FLAG_QUOTE_INSIDE_LIST.
        let list_in_quote = parse_document("> - item 1\n> - item 2", DEFAULT_PARSE_FLAGS);
        assert_eq!(list_in_quote.blocks.len(), 2);
        assert_eq!(list_in_quote.blocks[0].nesting.quote_depth, 1);
        assert_eq!(list_in_quote.blocks[0].nesting.list_depth, 1);
        assert_ne!(list_in_quote.blocks[0].flags & BLOCK_FLAG_QUOTE_GROUP_START, 0);
        assert_ne!(list_in_quote.blocks[0].flags & BLOCK_FLAG_LIST_GROUP_START, 0);
        assert_eq!(list_in_quote.blocks[0].flags & BLOCK_FLAG_QUOTE_INSIDE_LIST, 0);
        assert_eq!(list_in_quote.blocks[1].flags & BLOCK_FLAG_QUOTE_INSIDE_LIST, 0);

        // Quote inside list MUST set BLOCK_FLAG_QUOTE_INSIDE_LIST.
        let quote_in_list = parse_document("- > quoted in list\n- next", DEFAULT_PARSE_FLAGS);
        assert_eq!(quote_in_list.blocks.len(), 2);
        assert_eq!(quote_in_list.blocks[0].nesting.quote_depth, 1);
        assert_eq!(quote_in_list.blocks[0].nesting.list_depth, 1);
        assert_ne!(quote_in_list.blocks[0].flags & BLOCK_FLAG_QUOTE_INSIDE_LIST, 0);
        assert_ne!(quote_in_list.blocks[0].flags & BLOCK_FLAG_QUOTE_GROUP_START, 0);
        assert_ne!(quote_in_list.blocks[0].flags & BLOCK_FLAG_LIST_GROUP_START, 0);
        assert_eq!(quote_in_list.blocks[1].flags & BLOCK_FLAG_QUOTE_INSIDE_LIST, 0);
    }

    #[test]
    fn outer_list_marker_preserved_when_item_opens_with_nested_list() {
        let md = "-\n  - nested 1\n  - nested 2\n\n  trailing outer para";
        let doc = parse_document(md, DEFAULT_PARSE_FLAGS);
        assert_vis_invariants(&doc);
        assert_eq!(doc.blocks.len(), 4);

        // Block 0: outer depth-1 bullet placeholder preserves the outer marker and list group start.
        assert_eq!(doc.blocks[0].nesting.list_depth, 1);
        assert_eq!(doc.blocks[0].nesting.list_marker_kind, ListMarkerKind::Bullet);
        assert_ne!(doc.blocks[0].flags & BLOCK_FLAG_FIRST_IN_LIST_ITEM, 0);
        assert_ne!(doc.blocks[0].flags & BLOCK_FLAG_LIST_GROUP_START, 0);

        // Blocks 1 & 2: nested depth-2 bullets.
        assert_eq!(doc.blocks[1].nesting.list_depth, 2);
        assert_eq!(doc.blocks[1].nesting.list_marker_kind, ListMarkerKind::Bullet);
        assert_eq!(doc.blocks[2].nesting.list_depth, 2);
        assert_eq!(doc.blocks[2].nesting.list_marker_kind, ListMarkerKind::Bullet);

        // Block 3: trailing paragraph continues outer item at depth 1 WITHOUT stealing the marker.
        assert_eq!(doc.blocks[3].nesting.list_depth, 1);
        assert_eq!(doc.blocks[3].nesting.list_marker_kind, ListMarkerKind::None);
        assert_eq!(doc.blocks[3].flags & BLOCK_FLAG_FIRST_IN_LIST_ITEM, 0);
    }

    #[test]
    fn gfm_alert_fallback_only_triggers_on_first_paragraph_of_blockquote() {
        let md = "> First normal paragraph.\n>\n> [!note]\n> Second paragraph must stay quoted.";
        let doc = parse_document(md, DEFAULT_PARSE_FLAGS);
        assert_eq!(doc.blocks.len(), 2);
        assert!(matches!(doc.blocks[0].payload, BlockPayload::Prose { .. }));
        assert!(matches!(doc.blocks[1].payload, BlockPayload::Prose { .. }));
        assert_eq!(doc.blocks[0].nesting.quote_depth, 1);
        assert_eq!(doc.blocks[1].nesting.quote_depth, 1);
        assert!(doc.visible_text.contains("[!note]"));

        // First paragraph alert still converts cleanly without leaking QUOTE_GROUP_START.
        let alert_doc = parse_document("> [!note]\n> Alert body", DEFAULT_PARSE_FLAGS);
        assert_eq!(alert_doc.blocks.len(), 1);
        assert!(matches!(
            alert_doc.blocks[0].payload,
            BlockPayload::Callout {
                tone: CalloutTone::Note,
                ..
            }
        ));
        assert_eq!(alert_doc.blocks[0].nesting.quote_depth, 0);
        assert_eq!(alert_doc.blocks[0].flags & BLOCK_FLAG_QUOTE_GROUP_START, 0);
    }

    #[test]
    fn standalone_image_preserves_title_and_inline_math_in_alt_and_links() {
        let img_md = "![plot of $y=x^2$](https://example.com/plot.png \"Quadratic Plot\")";
        let img_doc = parse_document(img_md, DEFAULT_PARSE_FLAGS);
        assert_vis_invariants(&img_doc);
        assert_eq!(img_doc.blocks.len(), 1);
        let BlockPayload::Image {
            alt, src, title, ..
        } = &img_doc.blocks[0].payload
        else {
            panic!("expected standalone Image block");
        };
        assert_eq!(alt, "plot of y=x^2");
        assert_eq!(src, "https://example.com/plot.png");
        assert_eq!(title, "Quadratic Plot");

        // InlineMath inside link and safe tag must stay in reading order.
        let link_math_md = "See [formula $x^2$ here](https://example.com) and <kbd>$a+b$</kbd>.";
        let lm_doc = parse_document(link_math_md, DEFAULT_PARSE_FLAGS);
        assert_vis_invariants(&lm_doc);
        assert_eq!(lm_doc.visible_text, "See formula x^2 here and a+b.");

        // Mixed inline styles inside link preserve per-segment styles and single-run compatibility for uniform links.
        let simple_link = parse_document("[Docs](https://example.com)", DEFAULT_PARSE_FLAGS);
        let BlockPayload::Prose { runs: s_runs } = &simple_link.blocks[0].payload else {
            panic!("expected prose");
        };
        assert_eq!(s_runs.len(), 1);
        assert!(matches!(s_runs[0].payload, InlinePayload::Link { .. }));

        let styled_link = parse_document(
            "[a **bold** *italic* ~~strike~~ `code`](https://example.com \"T\")",
            DEFAULT_PARSE_FLAGS,
        );
        assert_vis_invariants(&styled_link);
        assert_eq!(styled_link.visible_text, "a bold italic strike code");
        let BlockPayload::Prose { runs: m_runs } = &styled_link.blocks[0].payload else {
            panic!("expected prose");
        };
        assert!(m_runs.len() >= 4);
        assert!(m_runs.iter().all(|r| matches!(
            &r.payload,
            InlinePayload::Link { href, title, .. }
            if href == "https://example.com" && title == "T"
        )));
        assert!(m_runs
            .iter()
            .any(|r| r.text == "bold" && (r.style & STYLE_STRONG) != 0));
        assert!(m_runs
            .iter()
            .any(|r| r.text == "italic" && (r.style & STYLE_EMPHASIS) != 0));
        assert!(m_runs
            .iter()
            .any(|r| r.text == "strike" && (r.style & STYLE_STRIKETHROUGH) != 0));
    }

    #[test]
    fn member_mentions_keep_text_offsets_and_never_become_links() {
        let md = r"🦀请@[小王](mention:u_1-A) @[数字](mention:123) @[错](mention:bad!) [无](mention:peer) \@[转义](mention:peer) `@[示例](mention:user)` [文档](https://example.com)";
        let doc = parse_document(md, DEFAULT_PARSE_FLAGS);
        assert_vis_invariants(&doc);
        assert_eq!(doc.visible_text, "🦀请@小王 @数字 @错 无 @转义 @[示例](mention:user) 文档");
        let BlockPayload::Prose { runs } = &doc.blocks[0].payload else { panic!("expected prose") };
        let mentions = runs.iter().filter(|r| matches!(r.payload, InlinePayload::Mention { .. })).collect::<Vec<_>>();
        assert_eq!(mentions.len(), 2);
        assert_eq!(mentions[0].src_utf16_start, 3);
        assert_eq!(mentions[0].text, "@小王");
        assert!(matches!(&mentions[0].payload, InlinePayload::Mention { target, .. } if target == "u_1-A"));
        assert_eq!(runs.iter().filter(|r| matches!(r.payload, InlinePayload::Link { .. })).count(), 1);
    }

    #[test]
    fn table_visible_text_separates_non_empty_cells_and_keeps_vis_offsets_consistent() {
        let md = "| ColA | ColB | ColC |\n| --- | --- | --- |\n| v1 |  | v3 |\n|  | mid |  |";
        let doc = parse_document(md, DEFAULT_PARSE_FLAGS);
        assert_vis_invariants(&doc);
        assert_eq!(doc.visible_text, "ColA ColB ColC\nv1 v3\nmid");

        // Verify selection slicing across table produces spaced plain text and valid markdown quote.
        let total = utf16_len(&doc.visible_text);
        let sel = slice_selection(md, 0, total);
        assert_eq!(sel.plain, "ColA ColB ColC\nv1 v3\nmid");
        assert!(sel.markdown_quote.contains("| ColA | ColB | ColC |"));
    }
}
