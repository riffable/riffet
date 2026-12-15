//! Compact Little-Endian binary wire encoder matching `packages/timeline/src/prose/wire.ts`,
//! Swift `ProseWireReader.swift`, and Kotlin `ProseWireReader.kt` byte-for-byte.

use std::collections::HashMap;

use crate::ir::*;

struct StrPool<'a> {
    buf: Vec<u8>,
    index: HashMap<&'a str, (u32, u32)>,
}

impl<'a> StrPool<'a> {
    fn new() -> Self {
        Self {
            buf: Vec::with_capacity(4096),
            index: HashMap::with_capacity(256),
        }
    }

    #[inline]
    fn intern(&mut self, s: &'a str) -> (u32, u32) {
        if s.is_empty() {
            return (0, 0);
        }
        if s.len() <= 64 {
            if let Some(&pair) = self.index.get(s) {
                return pair;
            }
            let off = self.buf.len() as u32;
            let len = s.len() as u32;
            self.buf.extend_from_slice(s.as_bytes());
            self.index.insert(s, (off, len));
            (off, len)
        } else {
            let off = self.buf.len() as u32;
            let len = s.len() as u32;
            self.buf.extend_from_slice(s.as_bytes());
            (off, len)
        }
    }
}

#[inline]
fn put_u8(out: &mut Vec<u8>, v: u8) {
    out.push(v);
}

#[inline]
fn put_u16(out: &mut Vec<u8>, v: u16) {
    out.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn put_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn put_u64(out: &mut Vec<u8>, v: u64) {
    out.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn put_f32(out: &mut Vec<u8>, v: f32) {
    out.extend_from_slice(&v.to_le_bytes());
}

#[inline]
fn put_str<'a>(out: &mut Vec<u8>, pool: &mut StrPool<'a>, s: &'a str) {
    let (off, len) = pool.intern(s);
    put_u32(out, off);
    put_u32(out, len);
}

fn write_math_scene_payload<'a>(out: &mut Vec<u8>, pool: &mut StrPool<'a>, scene: &'a MathScene) {
    put_u8(out, if scene.supported { 1 } else { 0 });
    put_f32(out, scene.width);
    put_f32(out, scene.ascent);
    put_f32(out, scene.descent);

    let gcount = scene.glyphs.len().min(u16::MAX as usize);
    put_u16(out, gcount as u16);
    for g in &scene.glyphs[..gcount] {
        put_f32(out, g.x);
        put_f32(out, g.y);
        put_f32(out, g.scale);
        put_u8(out, g.style as u8);
        put_str(out, pool, &g.text);
    }

    let rcount = scene.rules.len().min(u16::MAX as usize);
    put_u16(out, rcount as u16);
    for r in &scene.rules[..rcount] {
        put_f32(out, r.x);
        put_f32(out, r.y);
        put_f32(out, r.w);
        put_f32(out, r.h);
    }

    let pcount = scene.paths.len().min(u16::MAX as usize);
    put_u16(out, pcount as u16);
    for p in &scene.paths[..pcount] {
        put_f32(out, p.stroke_width);
        let pts = p.points.len().min(u16::MAX as usize);
        put_u16(out, pts as u16);
        for &(x, y) in &p.points[..pts] {
            put_f32(out, x);
            put_f32(out, y);
        }
    }
}

fn write_inline_runs<'a>(out: &mut Vec<u8>, pool: &mut StrPool<'a>, runs: &'a [InlineRun]) {
    put_u32(out, runs.len() as u32);
    for r in runs {
        put_u8(out, r.kind_id());
        put_u8(out, r.style);
        put_u32(out, r.src_utf16_start);
        put_u32(out, r.src_utf16_end);
        put_u32(out, r.vis_utf16_start);
        put_u32(out, r.vis_utf16_end);
        put_str(out, pool, &r.text);

        match &r.payload {
            InlinePayload::Text
            | InlinePayload::Kbd
            | InlinePayload::Sup
            | InlinePayload::Sub => {}
            InlinePayload::Code {
                file_path,
                file_line,
            } => {
                if let Some(p) = file_path {
                    put_u8(out, 1);
                    put_str(out, pool, p);
                } else {
                    put_u8(out, 0);
                    put_str(out, pool, "");
                }
                put_u32(out, *file_line);
            }
            InlinePayload::Link {
                href,
                kind,
                file_path,
                file_line,
                title,
            } => {
                put_str(out, pool, href);
                put_u8(out, *kind as u8);
                if let Some(p) = file_path {
                    put_u8(out, 1);
                    put_str(out, pool, p);
                } else {
                    put_u8(out, 0);
                    put_str(out, pool, "");
                }
                put_u32(out, *file_line);
                put_str(out, pool, title);
            }
            InlinePayload::MathInline { tex, scene } => {
                put_str(out, pool, tex);
                if let Some(sc) = scene {
                    put_u8(out, 1);
                    write_math_scene_payload(out, pool, sc);
                } else {
                    put_u8(out, 0);
                }
            }
            InlinePayload::ImageInline {
                alt,
                src,
                is_local,
                local_path,
            } => {
                put_str(out, pool, alt);
                put_str(out, pool, src);
                put_u8(out, if *is_local { 1 } else { 0 });
                put_str(out, pool, local_path);
            }
            InlinePayload::Break { hard } => {
                put_u8(out, if *hard { 1 } else { 0 });
            }
            InlinePayload::FootnoteRef { label, index } => {
                put_str(out, pool, label);
                put_u32(out, *index);
            }
            InlinePayload::Citation { id, label, url } => {
                put_str(out, pool, id);
                put_str(out, pool, label);
                put_str(out, pool, url);
            }
            InlinePayload::Mention {
                mention_kind,
                target,
            } => {
                put_u8(out, *mention_kind);
                put_str(out, pool, target);
            }
        }
    }
}

fn write_block<'a>(out: &mut Vec<u8>, pool: &mut StrPool<'a>, b: &'a DisplayBlock) {
    put_u64(out, b.id);
    put_u64(out, b.hash);
    put_u8(out, b.kind_id());
    put_u8(out, b.width_class as u8);
    put_u8(out, b.nesting.quote_depth);
    put_u8(out, b.nesting.list_depth);
    put_u8(out, b.nesting.list_marker_kind as u8);
    put_u8(out, b.flags);
    put_u16(out, 0);
    put_u32(out, b.nesting.list_order);
    put_u32(out, b.src_utf16_start);
    put_u32(out, b.src_utf16_end);
    put_u32(out, b.vis_utf16_start);
    put_u32(out, b.vis_utf16_end);

    let payload_len_pos = out.len();
    put_u32(out, 0);
    let payload_start = out.len();

    match &b.payload {
        BlockPayload::Prose { runs } => {
            write_inline_runs(out, pool, runs);
        }
        BlockPayload::Heading {
            level,
            ordinal,
            slug,
            runs,
        } => {
            put_u8(out, *level);
            put_u32(out, *ordinal);
            put_str(out, pool, slug);
            write_inline_runs(out, pool, runs);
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
            put_str(out, pool, lang);
            put_str(out, pool, info);
            put_str(out, pool, code);
            if let Some(cp) = cite_path {
                put_u8(out, 1);
                put_u32(out, *cite_start);
                put_u32(out, *cite_end);
                put_str(out, pool, cp);
            } else {
                put_u8(out, 0);
                put_u32(out, 0);
                put_u32(out, 0);
                put_str(out, pool, "");
            }
            put_u8(out, *code_flags);
            put_u32(out, highlight_lines.len() as u32);
            for line in highlight_lines {
                let count = line.len().min(u16::MAX as usize);
                put_u16(out, count as u16);
                for tok in &line[..count] {
                    put_u16(out, tok.byte_len);
                    put_u8(out, tok.pack_role_style());
                }
            }
        }
        BlockPayload::Diff {
            path,
            added,
            removed,
            lines,
        } => {
            put_str(out, pool, path);
            put_u32(out, *added);
            put_u32(out, *removed);
            put_u32(out, lines.len() as u32);
            for l in lines {
                put_u8(out, l.kind as u8);
                put_u32(out, l.old_no);
                put_u32(out, l.new_no);
                put_str(out, pool, &l.text);
                let sc = l.word_spans.len().min(u16::MAX as usize);
                put_u16(out, sc as u16);
                for &(s, e) in &l.word_spans[..sc] {
                    put_u16(out, s);
                    put_u16(out, e);
                }
            }
        }
        BlockPayload::Table { columns, rows } => {
            let col_count = columns.len().min(u16::MAX as usize);
            put_u16(out, col_count as u16);
            put_u32(out, rows.len() as u32);
            for c in &columns[..col_count] {
                put_u8(out, c.align as u8);
                put_u8(out, if c.is_short { 1 } else { 0 });
                put_u16(out, c.min_em_x10);
            }
            for row in rows {
                for ci in 0..col_count {
                    if let Some(cell) = row.get(ci) {
                        put_u8(out, if cell.is_short { 1 } else { 0 });
                        write_inline_runs(out, pool, &cell.runs);
                    } else {
                        put_u8(out, 1);
                        write_inline_runs(out, pool, &[]);
                    }
                }
            }
        }
        BlockPayload::MathBlock { tex, scene } => {
            put_str(out, pool, tex);
            if let Some(sc) = scene {
                put_u8(out, 1);
                write_math_scene_payload(out, pool, sc);
            } else {
                put_u8(out, 0);
            }
        }
        BlockPayload::Diagram { engine, source } => {
            put_str(out, pool, engine);
            put_str(out, pool, source);
        }
        BlockPayload::Image {
            alt,
            src,
            title,
            is_local,
            local_path,
        } => {
            put_str(out, pool, alt);
            put_str(out, pool, src);
            put_str(out, pool, title);
            put_u8(out, if *is_local { 1 } else { 0 });
            put_str(out, pool, local_path);
        }
        BlockPayload::Callout {
            tone,
            title,
            blocks,
        } => {
            put_u8(out, *tone as u8);
            put_str(out, pool, title);
            put_u32(out, blocks.len() as u32);
            for child in blocks {
                write_block(out, pool, child);
            }
        }
        BlockPayload::Details {
            open_default,
            summary,
            blocks,
        } => {
            put_u8(out, if *open_default { 1 } else { 0 });
            write_inline_runs(out, pool, summary);
            put_u32(out, blocks.len() as u32);
            for child in blocks {
                write_block(out, pool, child);
            }
        }
        BlockPayload::Tabs { tabs } => {
            let tc = tabs.len().min(u16::MAX as usize);
            put_u16(out, tc as u16);
            for tab in &tabs[..tc] {
                put_str(out, pool, &tab.label);
                put_u32(out, tab.blocks.len() as u32);
                for child in &tab.blocks {
                    write_block(out, pool, child);
                }
            }
        }
        BlockPayload::Metrics { title, items } => {
            put_str(out, pool, title);
            let ic = items.len().min(u16::MAX as usize);
            put_u16(out, ic as u16);
            for item in &items[..ic] {
                put_str(out, pool, &item.label);
                put_str(out, pool, &item.value);
                put_str(out, pool, &item.delta);
                put_u8(out, item.tone as u8);
            }
        }
        BlockPayload::Steps { items } => {
            let ic = items.len().min(u16::MAX as usize);
            put_u16(out, ic as u16);
            for item in &items[..ic] {
                put_u8(out, item.status as u8);
                put_str(out, pool, &item.title);
                write_inline_runs(out, pool, &item.detail);
            }
        }
        BlockPayload::Artifact {
            path,
            title,
            wide,
            href,
        } => {
            put_str(out, pool, path);
            put_str(out, pool, title);
            put_u8(out, if *wide { 1 } else { 0 });
            put_str(out, pool, href);
        }
        BlockPayload::QuoteChip {
            preview,
            full_text,
            runs,
        } => {
            put_str(out, pool, preview);
            put_str(out, pool, full_text);
            write_inline_runs(out, pool, runs);
        }
        BlockPayload::Rule => {}
        BlockPayload::FootnoteSection { items } => {
            let ic = items.len().min(u16::MAX as usize);
            put_u16(out, ic as u16);
            for item in &items[..ic] {
                put_str(out, pool, &item.label);
                put_u32(out, item.index);
                write_inline_runs(out, pool, &item.runs);
            }
        }
    }

    let payload_len = (out.len() - payload_start) as u32;
    out[payload_len_pos..payload_len_pos + 4].copy_from_slice(&payload_len.to_le_bytes());
}

/// Encodes a `ProseDocument` into the compact `RPRS` v1 binary wire buffer.
pub fn encode_document(doc: &ProseDocument) -> Vec<u8> {
    let mut pool = StrPool::new();
    let (vis_off, vis_len) = pool.intern(&doc.visible_text);

    let mut blocks_buf = Vec::with_capacity(doc.blocks.len() * 64);
    for b in &doc.blocks {
        write_block(&mut blocks_buf, &mut pool, b);
    }

    let mut headings_buf = Vec::with_capacity(doc.headings.len() * 40);
    for h in &doc.headings {
        put_u8(&mut headings_buf, h.level);
        headings_buf.extend_from_slice(&[0u8; 3]);
        put_u32(&mut headings_buf, h.ordinal);
        put_u64(&mut headings_buf, h.block_id);
        put_u32(&mut headings_buf, h.vis_utf16);
        put_u32(&mut headings_buf, h.src_utf16);
        put_str(&mut headings_buf, &mut pool, &h.title);
        put_str(&mut headings_buf, &mut pool, &h.slug);
    }

    let mut footnotes_buf = Vec::with_capacity(doc.footnotes.len() * 20);
    for f in &doc.footnotes {
        put_u32(&mut footnotes_buf, f.index);
        put_str(&mut footnotes_buf, &mut pool, &f.label);
        put_str(&mut footnotes_buf, &mut pool, &f.text);
    }

    let header_len = 52u32;
    let blocks_off = header_len;
    let headings_off = blocks_off + blocks_buf.len() as u32;
    let footnotes_off = headings_off + headings_buf.len() as u32;
    let str_pool_off = footnotes_off + footnotes_buf.len() as u32;
    let str_pool_len = pool.buf.len() as u32;

    let mut out = Vec::with_capacity(str_pool_off as usize + pool.buf.len());
    out.extend_from_slice(&WIRE_MAGIC_DOC);
    put_u16(&mut out, WIRE_VERSION);
    put_u16(&mut out, doc.flags as u16);
    put_u32(&mut out, doc.settled_prefix_blocks);
    put_u32(&mut out, doc.blocks.len() as u32);
    put_u32(&mut out, doc.headings.len() as u32);
    put_u32(&mut out, doc.footnotes.len() as u32);
    put_u32(&mut out, vis_off);
    put_u32(&mut out, vis_len);
    put_u32(&mut out, blocks_off);
    put_u32(&mut out, headings_off);
    put_u32(&mut out, footnotes_off);
    put_u32(&mut out, str_pool_off);
    put_u32(&mut out, str_pool_len);
    debug_assert_eq!(out.len(), header_len as usize);

    out.extend_from_slice(&blocks_buf);
    out.extend_from_slice(&headings_buf);
    out.extend_from_slice(&footnotes_buf);
    out.extend_from_slice(&pool.buf);
    out
}

/// Encodes standalone highlighted lines into the `RPHL` v1 binary wire buffer.
pub fn encode_highlight(hl: &HighlightedLines) -> Vec<u8> {
    let lang_bytes = hl.language.as_bytes();
    let mut out = Vec::with_capacity(16 + lang_bytes.len() + hl.lines.len() * 16);
    out.extend_from_slice(&WIRE_MAGIC_HIGHLIGHT);
    put_u16(&mut out, WIRE_VERSION);
    put_u16(&mut out, 0);
    put_u32(&mut out, lang_bytes.len() as u32);
    put_u32(&mut out, hl.lines.len() as u32);
    out.extend_from_slice(lang_bytes);
    for line in &hl.lines {
        let count = line.len().min(u16::MAX as usize);
        put_u16(&mut out, count as u16);
        for tok in &line[..count] {
            put_u16(&mut out, tok.byte_len);
            put_u8(&mut out, tok.pack_role_style());
        }
    }
    out
}

/// Encodes a standalone `MathScene` into the `RPMT` v1 binary wire buffer.
pub fn encode_math_scene(scene: &MathScene) -> Vec<u8> {
    let mut pool = StrPool::new();
    let mut body = Vec::with_capacity(128);
    write_math_scene_payload(&mut body, &mut pool, scene);

    let str_pool_off = 16u32 + body.len() as u32;
    let str_pool_len = pool.buf.len() as u32;

    let mut out = Vec::with_capacity(str_pool_off as usize + pool.buf.len());
    out.extend_from_slice(&WIRE_MAGIC_MATH);
    put_u16(&mut out, WIRE_VERSION);
    put_u16(&mut out, 0);
    put_u32(&mut out, str_pool_off);
    put_u32(&mut out, str_pool_len);
    out.extend_from_slice(&body);
    out.extend_from_slice(&pool.buf);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_rprs_header_offsets_cleanly() {
        let doc = ProseDocument {
            flags: DEFAULT_PARSE_FLAGS,
            settled_prefix_blocks: 1,
            visible_text: "Hello".into(),
            blocks: vec![DisplayBlock {
                id: 1,
                hash: 2,
                width_class: WidthClass::Prose,
                nesting: NestingMeta::default(),
                flags: BLOCK_FLAG_SETTLED,
                src_utf16_start: 0,
                src_utf16_end: 5,
                vis_utf16_start: 0,
                vis_utf16_end: 5,
                payload: BlockPayload::Prose {
                    runs: vec![InlineRun {
                        style: STYLE_STRONG,
                        src_utf16_start: 0,
                        src_utf16_end: 5,
                        vis_utf16_start: 0,
                        vis_utf16_end: 5,
                        text: "Hello".into(),
                        payload: InlinePayload::Text,
                    }],
                },
            }],
            headings: vec![HeadingEntry {
                level: 2,
                ordinal: 1,
                block_id: 1,
                vis_utf16: 0,
                src_utf16: 0,
                title: "Hello".into(),
                slug: "hello".into(),
            }],
            footnotes: vec![],
        };
        let bytes = encode_document(&doc);
        assert_eq!(&bytes[0..4], b"RPRS");
        assert_eq!(u16::from_le_bytes([bytes[4], bytes[5]]), 1);
        assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(bytes[12..16].try_into().unwrap()), 1);
        assert_eq!(u32::from_le_bytes(bytes[16..20].try_into().unwrap()), 1);
        let str_pool_off = u32::from_le_bytes(bytes[44..48].try_into().unwrap()) as usize;
        let str_pool_len = u32::from_le_bytes(bytes[48..52].try_into().unwrap()) as usize;
        assert_eq!(str_pool_off + str_pool_len, bytes.len());
    }

    #[test]
    fn encodes_phase2_block_flags_byte_in_rprs_v1() {
        let doc = crate::parser::parse_document("- > quoted in list", DEFAULT_PARSE_FLAGS);
        let bytes = encode_document(&doc);
        assert_eq!(&bytes[0..4], b"RPRS");
        let blocks_off = u32::from_le_bytes(bytes[32..36].try_into().unwrap()) as usize;
        // Block header layout: id(8) + hash(8) + kind(1) + width(1) + qdepth(1) + ldepth(1) + marker(1) + flags(1)
        let wire_flags = bytes[blocks_off + 21];
        assert_eq!(wire_flags, doc.blocks[0].flags);
        assert_ne!(wire_flags & BLOCK_FLAG_QUOTE_GROUP_START, 0);
        assert_ne!(wire_flags & BLOCK_FLAG_LIST_GROUP_START, 0);
        assert_ne!(wire_flags & BLOCK_FLAG_QUOTE_INSIDE_LIST, 0);
    }
}
