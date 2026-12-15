//! Canonical Flat IR data structures shared across all `riffet-prose` stages
//! and serialized into the compact `RPRS` v1 binary wire format.

use serde::{Deserialize, Serialize};

pub const WIRE_MAGIC_DOC: [u8; 4] = *b"RPRS";
pub const WIRE_MAGIC_HIGHLIGHT: [u8; 4] = *b"RPHL";
pub const WIRE_MAGIC_MATH: [u8; 4] = *b"RPMT";
pub const WIRE_VERSION: u16 = 1;

// Parse option flag bits.
pub const FLAG_STREAMING: u32 = 1 << 0;
pub const FLAG_HIGHLIGHT_CODE: u32 = 1 << 1;
pub const FLAG_MATH_LAYOUT: u32 = 1 << 2;
pub const FLAG_WORD_DIFF: u32 = 1 << 3;
pub const FLAG_USER_QUOTE_CHIP: u32 = 1 << 4;
pub const FLAG_EXTRACT_ARTIFACTS: u32 = 1 << 5;

pub const DEFAULT_PARSE_FLAGS: u32 =
    FLAG_HIGHLIGHT_CODE | FLAG_MATH_LAYOUT | FLAG_WORD_DIFF | FLAG_EXTRACT_ARTIFACTS;

/// Syntax highlight semantic role matching `packages/contracts/src/code-theme.ts`
/// (`CODE_THEME_ROLES`) plus `plain`, `punctuation`, and `link`.
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SyntaxRole {
    Plain = 0,
    Comment = 1,
    Keyword = 2,
    String = 3,
    Number = 4,
    Constant = 5,
    Declaration = 6,
    Type = 7,
    Property = 8,
    Namespace = 9,
    Tag = 10,
    Attribute = 11,
    Annotation = 12,
    Escape = 13,
    Heading = 14,
    Punctuation = 15,
    Link = 16,
}

impl SyntaxRole {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Comment,
            2 => Self::Keyword,
            3 => Self::String,
            4 => Self::Number,
            5 => Self::Constant,
            6 => Self::Declaration,
            7 => Self::Type,
            8 => Self::Property,
            9 => Self::Namespace,
            10 => Self::Tag,
            11 => Self::Attribute,
            12 => Self::Annotation,
            13 => Self::Escape,
            14 => Self::Heading,
            15 => Self::Punctuation,
            16 => Self::Link,
            _ => Self::Plain,
        }
    }

    pub fn css_name(self) -> &'static str {
        match self {
            Self::Plain => "fg",
            Self::Comment => "comment",
            Self::Keyword => "keyword",
            Self::String => "string",
            Self::Number => "number",
            Self::Constant => "constant",
            Self::Declaration => "declaration",
            Self::Type => "type",
            Self::Property => "property",
            Self::Namespace => "namespace",
            Self::Tag => "tag",
            Self::Attribute => "attribute",
            Self::Annotation => "annotation",
            Self::Escape => "escape",
            Self::Heading => "heading",
            Self::Punctuation => "punctuation",
            Self::Link => "link",
        }
    }
}

/// One highlighted token span within a single source line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HighlightToken {
    /// Byte length of this token inside its line (excluding line terminator).
    pub byte_len: u16,
    pub role: SyntaxRole,
    pub italic: bool,
}

impl HighlightToken {
    #[inline]
    pub fn pack_role_style(self) -> u8 {
        (self.role as u8 & 0x1F) | if self.italic { 0x20 } else { 0 }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HighlightedLines {
    pub language: String,
    pub lines: Vec<Vec<HighlightToken>>,
}

/// Reading column width classification (`docs/design/cross-platform-interaction-plan.md`).
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WidthClass {
    /// Comfortable reading measure (60-75 Latin chars / 30-40 CJK chars).
    Prose = 0,
    /// Uses full outer reading column width (code, table, diff, diagram, math, media).
    Wide = 1,
    /// Full container width (e.g. wide interactive artifact).
    Full = 2,
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ListMarkerKind {
    None = 0,
    Bullet = 1,
    Ordered = 2,
    TaskUnchecked = 3,
    TaskChecked = 4,
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TableAlign {
    None = 0,
    Left = 1,
    Center = 2,
    Right = 3,
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CalloutTone {
    Note = 0,
    Tip = 1,
    Important = 2,
    Warning = 3,
    Caution = 4,
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MetricTone {
    Neutral = 0,
    Accent = 1,
    Success = 2,
    Warning = 3,
    Danger = 4,
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StepStatus {
    Done = 0,
    Active = 1,
    Pending = 2,
    Error = 3,
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkKind {
    Web = 0,
    File = 1,
    Text = 2,
    Artifact = 3,
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffLineKind {
    Context = 0,
    Add = 1,
    Delete = 2,
    Hunk = 3,
    Meta = 4,
}

#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MathGlyphStyle {
    Roman = 0,
    Italic = 1,
    Bold = 2,
    BoldItalic = 3,
    Mono = 4,
    Blackboard = 5,
    Operator = 6,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MathGlyph {
    pub x: f32,
    pub y: f32,
    pub scale: f32,
    pub style: MathGlyphStyle,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MathRule {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MathPath {
    pub stroke_width: f32,
    pub points: Vec<(f32, f32)>,
}

/// Offline vector math drawing commands in `em` units relative to top-left origin
/// with baseline at `y = ascent` (total height = `ascent + descent`).
#[derive(Debug, Clone, PartialEq)]
pub struct MathScene {
    pub supported: bool,
    pub width: f32,
    pub ascent: f32,
    pub descent: f32,
    pub glyphs: Vec<MathGlyph>,
    pub rules: Vec<MathRule>,
    pub paths: Vec<MathPath>,
}

// Inline style bitmask.
pub const STYLE_STRONG: u8 = 1 << 0;
pub const STYLE_EMPHASIS: u8 = 1 << 1;
pub const STYLE_STRIKETHROUGH: u8 = 1 << 2;
pub const STYLE_NON_COPYABLE: u8 = 1 << 3;

#[derive(Debug, Clone, PartialEq)]
pub enum InlinePayload {
    Text,
    Code {
        file_path: Option<String>,
        file_line: u32,
    },
    Link {
        href: String,
        kind: LinkKind,
        file_path: Option<String>,
        file_line: u32,
        title: String,
    },
    MathInline {
        tex: String,
        scene: Option<MathScene>,
    },
    ImageInline {
        alt: String,
        src: String,
        is_local: bool,
        local_path: String,
    },
    Kbd,
    Sup,
    Sub,
    Break {
        hard: bool,
    },
    FootnoteRef {
        label: String,
        index: u32,
    },
    Citation {
        id: String,
        label: String,
        url: String,
    },
    Mention {
        mention_kind: u8,
        target: String,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct InlineRun {
    pub style: u8,
    pub src_utf16_start: u32,
    pub src_utf16_end: u32,
    pub vis_utf16_start: u32,
    pub vis_utf16_end: u32,
    pub text: String,
    pub payload: InlinePayload,
}

impl InlineRun {
    pub fn kind_id(&self) -> u8 {
        match self.payload {
            InlinePayload::Text => 0,
            InlinePayload::Code { .. } => 1,
            InlinePayload::Link { .. } => 2,
            InlinePayload::MathInline { .. } => 3,
            InlinePayload::ImageInline { .. } => 4,
            InlinePayload::Kbd => 5,
            InlinePayload::Sup => 6,
            InlinePayload::Sub => 7,
            InlinePayload::Break { .. } => 8,
            InlinePayload::FootnoteRef { .. } => 9,
            InlinePayload::Citation { .. } => 10,
            InlinePayload::Mention { .. } => 11,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NestingMeta {
    pub quote_depth: u8,
    pub list_depth: u8,
    pub list_marker_kind: ListMarkerKind,
    pub list_order: u32,
}

impl Default for NestingMeta {
    fn default() -> Self {
        Self {
            quote_depth: 0,
            list_depth: 0,
            list_marker_kind: ListMarkerKind::None,
            list_order: 0,
        }
    }
}

// DisplayBlock flag bits.
pub const BLOCK_FLAG_FENCE_OPEN: u8 = 1 << 0;
pub const BLOCK_FLAG_FIRST_IN_LIST_ITEM: u8 = 1 << 1;
pub const BLOCK_FLAG_TIGHT_SPACING: u8 = 1 << 2;
pub const BLOCK_FLAG_SETTLED: u8 = 1 << 3;
pub const BLOCK_FLAG_TIGHT_LIST_ITEM: u8 = 1 << 4;
pub const BLOCK_FLAG_QUOTE_GROUP_START: u8 = 1 << 5;
pub const BLOCK_FLAG_LIST_GROUP_START: u8 = 1 << 6;
pub const BLOCK_FLAG_QUOTE_INSIDE_LIST: u8 = 1 << 7;

// Code block flag bits.
pub const CODE_FLAG_MARKDOWN_PREVIEWABLE: u8 = 1 << 0;
pub const CODE_FLAG_HTML_SVG_PREVIEWABLE: u8 = 1 << 1;

#[derive(Debug, Clone, PartialEq)]
pub struct TableColumnSpec {
    pub align: TableAlign,
    pub is_short: bool,
    /// Rounded tenths of `em` (e.g. `124` = `12.4em`), or `0` when unconstrained.
    pub min_em_x10: u16,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TableCell {
    pub is_short: bool,
    pub runs: Vec<InlineRun>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DiffLine {
    pub kind: DiffLineKind,
    pub old_no: u32,
    pub new_no: u32,
    pub text: String,
    /// UTF-16 character spans within `text` for word-level `--diff-*-strong` highlights.
    pub word_spans: Vec<(u16, u16)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TabItem {
    pub label: String,
    pub blocks: Vec<DisplayBlock>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MetricItem {
    pub label: String,
    pub value: String,
    pub delta: String,
    pub tone: MetricTone,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StepItem {
    pub status: StepStatus,
    pub title: String,
    pub detail: Vec<InlineRun>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FootnoteItem {
    pub label: String,
    pub index: u32,
    pub runs: Vec<InlineRun>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum BlockPayload {
    Prose {
        runs: Vec<InlineRun>,
    },
    Heading {
        level: u8,
        ordinal: u32,
        slug: String,
        runs: Vec<InlineRun>,
    },
    Code {
        lang: String,
        info: String,
        code: String,
        cite_start: u32,
        cite_end: u32,
        cite_path: Option<String>,
        code_flags: u8,
        highlight_lines: Vec<Vec<HighlightToken>>,
    },
    Diff {
        path: String,
        added: u32,
        removed: u32,
        lines: Vec<DiffLine>,
    },
    Table {
        columns: Vec<TableColumnSpec>,
        /// Row 0 is the header row; remaining rows are body rows.
        rows: Vec<Vec<TableCell>>,
    },
    MathBlock {
        tex: String,
        scene: Option<MathScene>,
    },
    Diagram {
        engine: String,
        source: String,
    },
    Image {
        alt: String,
        src: String,
        title: String,
        is_local: bool,
        local_path: String,
    },
    Callout {
        tone: CalloutTone,
        title: String,
        blocks: Vec<DisplayBlock>,
    },
    Details {
        open_default: bool,
        summary: Vec<InlineRun>,
        blocks: Vec<DisplayBlock>,
    },
    Tabs {
        tabs: Vec<TabItem>,
    },
    Metrics {
        title: String,
        items: Vec<MetricItem>,
    },
    Steps {
        items: Vec<StepItem>,
    },
    Artifact {
        path: String,
        title: String,
        wide: bool,
        href: String,
    },
    QuoteChip {
        preview: String,
        full_text: String,
        runs: Vec<InlineRun>,
    },
    Rule,
    FootnoteSection {
        items: Vec<FootnoteItem>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct DisplayBlock {
    pub id: u64,
    pub hash: u64,
    pub width_class: WidthClass,
    pub nesting: NestingMeta,
    pub flags: u8,
    pub src_utf16_start: u32,
    pub src_utf16_end: u32,
    pub vis_utf16_start: u32,
    pub vis_utf16_end: u32,
    pub payload: BlockPayload,
}

impl DisplayBlock {
    pub fn kind_id(&self) -> u8 {
        match self.payload {
            BlockPayload::Prose { .. } => 0,
            BlockPayload::Heading { .. } => 1,
            BlockPayload::Code { .. } => 2,
            BlockPayload::Diff { .. } => 3,
            BlockPayload::Table { .. } => 4,
            BlockPayload::MathBlock { .. } => 5,
            BlockPayload::Diagram { .. } => 6,
            BlockPayload::Image { .. } => 7,
            BlockPayload::Callout { .. } => 8,
            BlockPayload::Details { .. } => 9,
            BlockPayload::Tabs { .. } => 10,
            BlockPayload::Metrics { .. } => 11,
            BlockPayload::Steps { .. } => 12,
            BlockPayload::Artifact { .. } => 13,
            BlockPayload::QuoteChip { .. } => 14,
            BlockPayload::Rule => 15,
            BlockPayload::FootnoteSection { .. } => 16,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadingEntry {
    pub level: u8,
    pub ordinal: u32,
    pub block_id: u64,
    pub vis_utf16: u32,
    pub src_utf16: u32,
    pub title: String,
    pub slug: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FootnoteDef {
    pub index: u32,
    pub label: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProseDocument {
    pub flags: u32,
    pub settled_prefix_blocks: u32,
    pub visible_text: String,
    pub blocks: Vec<DisplayBlock>,
    pub headings: Vec<HeadingEntry>,
    pub footnotes: Vec<FootnoteDef>,
}

/// Share-image excerpt result matching `apps/web/src/app/marks/shareExcerpt.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExcerptResult {
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u32>,
    pub prefers_wide: bool,
}

/// Selection slice export across arbitrary blocks using `vis_utf16` offsets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectionSlice {
    pub plain: String,
    pub markdown_quote: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inside_code_lang: Option<String>,
}

/// Deterministic 64-bit FNV-1a hash for stable block IDs and content fingerprints.
#[inline]
pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

#[inline]
pub fn utf16_len(s: &str) -> u32 {
    s.encode_utf16().count() as u32
}
