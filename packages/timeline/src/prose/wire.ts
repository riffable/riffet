// Zero-dependency Little-Endian binary wire decoders for `riffet-prose`:
//   - `RPRS` v1 (`decodeProseDocument`)
//   - `RPHL` v1 (`decodeHighlightLines`)
//   - `RPMT` v1 (`decodeMathScene`)
//
// Byte layout matches `crates/riffet-prose/src/ir.rs` & `wire.rs` verbatim.

const utf8Decoder = new TextDecoder('utf-8');

const RPRS_HEADER_BYTES = 52;
const RPHL_HEADER_BYTES = 16;
const RPMT_HEADER_BYTES = 16;
const DISPLAY_BLOCK_HEADER_BYTES = 48;
const WIRE_VERSION_V1 = 1;
const MAX_BLOCK_NESTING_DEPTH = 32;

export const PROSE_FLAGS = {
  STREAMING: 1 << 0,
  HIGHLIGHT_CODE: 1 << 1,
  MATH_LAYOUT: 1 << 2,
  WORD_DIFF: 1 << 3,
  USER_QUOTE_CHIP: 1 << 4,
  EXTRACT_ARTIFACTS: 1 << 5,
  DEFAULT: (1 << 1) | (1 << 2) | (1 << 3) | (1 << 5),
} as const;

export const INLINE_STYLE = {
  STRONG: 1 << 0,
  EMPHASIS: 1 << 1,
  STRIKETHROUGH: 1 << 2,
  NON_COPYABLE: 1 << 3,
} as const;

export const BLOCK_FLAGS = {
  FENCE_OPEN: 1 << 0,
  FIRST_IN_LIST_ITEM: 1 << 1,
  TIGHT_SPACING: 1 << 2,
  SETTLED: 1 << 3,
  TIGHT_LIST_ITEM: 1 << 4,
  QUOTE_GROUP_START: 1 << 5,
  LIST_GROUP_START: 1 << 6,
  QUOTE_INSIDE_LIST: 1 << 7,
} as const;

export const CODE_FLAGS = {
  MARKDOWN_PREVIEWABLE: 1 << 0,
  HTML_SVG_PREVIEWABLE: 1 << 1,
} as const;

/**
 * Semantic syntax role names indexed by `SyntaxRole` discriminant (`0..=16`).
 * Matches `SyntaxRole::css_name()` in `crates/riffet-prose/src/ir.rs` and
 * `CODE_THEME_ROLES` in `packages/contracts/src/code-theme.ts`.
 */
export const SYNTAX_ROLE_NAMES = [
  'fg',
  'comment',
  'keyword',
  'string',
  'number',
  'constant',
  'declaration',
  'type',
  'property',
  'namespace',
  'tag',
  'attribute',
  'annotation',
  'escape',
  'heading',
  'punctuation',
  'link',
] as const;

export type SyntaxRoleName = (typeof SYNTAX_ROLE_NAMES)[number];

export function syntaxRoleName(role: number): SyntaxRoleName {
  return SYNTAX_ROLE_NAMES[role] ?? 'fg';
}

export type WidthClass = 'prose' | 'wide' | 'full';
export type ListMarkerKind = 'none' | 'bullet' | 'ordered' | 'taskUnchecked' | 'taskChecked';
export type TableAlign = 'none' | 'left' | 'center' | 'right';
export type CalloutTone = 'note' | 'tip' | 'important' | 'warning' | 'caution';
export type MetricTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
export type StepStatus = 'done' | 'active' | 'pending' | 'error';
export type LinkKind = 'web' | 'file' | 'text' | 'artifact';
export type ProseDiffLineKind = 'context' | 'add' | 'delete' | 'hunk' | 'meta';
export type MathGlyphStyle = 'roman' | 'italic' | 'bold' | 'boldItalic' | 'mono' | 'blackboard' | 'operator';

const WIDTH_CLASSES: readonly WidthClass[] = ['prose', 'wide', 'full'];
const LIST_MARKER_KINDS: readonly ListMarkerKind[] = ['none', 'bullet', 'ordered', 'taskUnchecked', 'taskChecked'];
const TABLE_ALIGNS: readonly TableAlign[] = ['none', 'left', 'center', 'right'];
const CALLOUT_TONES: readonly CalloutTone[] = ['note', 'tip', 'important', 'warning', 'caution'];
const METRIC_TONES: readonly MetricTone[] = ['neutral', 'accent', 'success', 'warning', 'danger'];
const STEP_STATUSES: readonly StepStatus[] = ['done', 'active', 'pending', 'error'];
const LINK_KINDS: readonly LinkKind[] = ['web', 'file', 'text', 'artifact'];
const DIFF_LINE_KINDS: readonly ProseDiffLineKind[] = ['context', 'add', 'delete', 'hunk', 'meta'];
const MATH_GLYPH_STYLES: readonly MathGlyphStyle[] = ['roman', 'italic', 'bold', 'boldItalic', 'mono', 'blackboard', 'operator'];

export class ProseWireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProseWireError';
  }
}

export interface HighlightToken {
  readonly byteLen: number;
  readonly role: number;
  readonly italic: boolean;
}

export interface HighlightedLines {
  readonly language: string;
  readonly lines: HighlightToken[][];
}

export interface MathGlyph {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly style: MathGlyphStyle;
  readonly text: string;
}

export interface MathRule {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface MathPath {
  readonly strokeWidth: number;
  readonly points: Array<readonly [number, number]>;
}

export interface MathScene {
  readonly supported: boolean;
  readonly width: number;
  readonly ascent: number;
  readonly descent: number;
  readonly glyphs: MathGlyph[];
  readonly rules: MathRule[];
  readonly paths: MathPath[];
}

export interface InlineRunBase {
  readonly style: number;
  readonly srcUtf16Start: number;
  readonly srcUtf16End: number;
  readonly visUtf16Start: number;
  readonly visUtf16End: number;
  readonly text: string;
}

export type InlineRun = InlineRunBase & (
  | { readonly kind: 'text' }
  | { readonly kind: 'code'; readonly filePath?: string; readonly fileLine: number }
  | { readonly kind: 'link'; readonly href: string; readonly linkKind: LinkKind; readonly filePath?: string; readonly fileLine: number; readonly title: string }
  | { readonly kind: 'mathInline'; readonly tex: string; readonly scene?: MathScene }
  | { readonly kind: 'imageInline'; readonly alt: string; readonly src: string; readonly isLocal: boolean; readonly localPath: string }
  | { readonly kind: 'kbd' }
  | { readonly kind: 'sup' }
  | { readonly kind: 'sub' }
  | { readonly kind: 'break'; readonly hard: boolean }
  | { readonly kind: 'footnoteRef'; readonly label: string; readonly index: number }
  | { readonly kind: 'citation'; readonly id: string; readonly label: string; readonly url: string }
  | { readonly kind: 'mention'; readonly mentionKind: number; readonly target: string }
);

export interface TableColumnSpec {
  readonly align: TableAlign;
  readonly isShort: boolean;
  readonly minEmX10: number;
}

export interface TableCell {
  readonly isShort: boolean;
  readonly runs: InlineRun[];
}

export interface ProseDiffLine {
  readonly kind: ProseDiffLineKind;
  readonly oldNo: number;
  readonly newNo: number;
  readonly text: string;
  readonly wordSpans: Array<readonly [number, number]>;
}

export interface TabItem {
  readonly label: string;
  readonly blocks: DisplayBlock[];
}

export interface MetricItem {
  readonly label: string;
  readonly value: string;
  readonly delta: string;
  readonly tone: MetricTone;
}

export interface StepItem {
  readonly status: StepStatus;
  readonly title: string;
  readonly detail: InlineRun[];
}

export interface FootnoteItem {
  readonly label: string;
  readonly index: number;
  readonly runs: InlineRun[];
}

export interface DisplayBlockBase {
  readonly id: bigint;
  readonly hash: bigint;
  readonly widthClass: WidthClass;
  readonly quoteDepth: number;
  readonly listDepth: number;
  readonly listMarkerKind: ListMarkerKind;
  readonly listOrder: number;
  readonly flags: number;
  readonly srcUtf16Start: number;
  readonly srcUtf16End: number;
  readonly visUtf16Start: number;
  readonly visUtf16End: number;
}

export type DisplayBlock = DisplayBlockBase & (
  | { readonly kind: 'prose'; readonly runs: InlineRun[] }
  | { readonly kind: 'heading'; readonly level: number; readonly ordinal: number; readonly slug: string; readonly runs: InlineRun[] }
  | {
      readonly kind: 'code';
      readonly lang: string;
      readonly info: string;
      readonly code: string;
      readonly citePath?: string;
      readonly citeStart: number;
      readonly citeEnd: number;
      readonly codeFlags: number;
      readonly highlightLines: HighlightToken[][];
    }
  | { readonly kind: 'diff'; readonly path: string; readonly added: number; readonly removed: number; readonly lines: ProseDiffLine[] }
  | { readonly kind: 'table'; readonly columns: TableColumnSpec[]; readonly rows: TableCell[][] }
  | { readonly kind: 'mathBlock'; readonly tex: string; readonly scene?: MathScene }
  | { readonly kind: 'diagram'; readonly engine: string; readonly source: string }
  | { readonly kind: 'image'; readonly alt: string; readonly src: string; readonly title: string; readonly isLocal: boolean; readonly localPath: string }
  | { readonly kind: 'callout'; readonly tone: CalloutTone; readonly title: string; readonly blocks: DisplayBlock[] }
  | { readonly kind: 'details'; readonly openDefault: boolean; readonly summary: InlineRun[]; readonly blocks: DisplayBlock[] }
  | { readonly kind: 'tabs'; readonly tabs: TabItem[] }
  | { readonly kind: 'metrics'; readonly title: string; readonly items: MetricItem[] }
  | { readonly kind: 'steps'; readonly items: StepItem[] }
  | { readonly kind: 'artifact'; readonly path: string; readonly title: string; readonly wide: boolean; readonly href: string }
  | { readonly kind: 'quoteChip'; readonly preview: string; readonly fullText: string; readonly runs: InlineRun[] }
  | { readonly kind: 'rule' }
  | { readonly kind: 'footnoteSection'; readonly items: FootnoteItem[] }
);

export interface HeadingEntry {
  readonly level: number;
  readonly ordinal: number;
  readonly blockId: bigint;
  readonly visUtf16: number;
  readonly srcUtf16: number;
  readonly title: string;
  readonly slug: string;
}

export interface FootnoteDef {
  readonly index: number;
  readonly label: string;
  readonly text: string;
}

export interface ProseDocument {
  readonly version: number;
  readonly flags: number;
  readonly settledPrefixBlocks: number;
  readonly visibleText: string;
  readonly blocks: DisplayBlock[];
  readonly headings: HeadingEntry[];
  readonly footnotes: FootnoteDef[];
}

export interface ExcerptResult {
  readonly source: string;
  readonly total?: number;
  readonly prefersWide: boolean;
}

export interface SelectionSlice {
  readonly plain: string;
  readonly markdownQuote: string;
  readonly insideCodeLang?: string;
}

class Cursor {
  readonly view: DataView;
  pos: number;
  readonly limit: number;
  readonly strPool: Uint8Array;

  constructor(buf: Uint8Array, start: number, limit: number, strPool: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.pos = start;
    this.limit = limit;
    this.strPool = strPool;
  }

  private ensure(bytes: number): void {
    if (bytes < 0 || this.pos + bytes > this.limit) {
      throw new ProseWireError(`Unexpected end of buffer at offset ${this.pos} (need ${bytes}, limit ${this.limit})`);
    }
  }

  remaining(): number {
    return Math.max(0, this.limit - this.pos);
  }

  allocList<T>(count: number, minItemBytes: number, label: string): T[] {
    if (count === 0) return [];
    const remaining = this.remaining();
    const maxItems = minItemBytes > 0 ? Math.floor(remaining / minItemBytes) : 0;
    if (count > maxItems) {
      throw new ProseWireError(
        `${label} count (${count}) exceeds remaining buffer (${remaining} bytes, min ${minItemBytes} bytes/item)`,
      );
    }
    return new Array<T>(Math.min(count, maxItems));
  }

  skip(bytes: number): void {
    this.ensure(bytes);
    this.pos += bytes;
  }

  u8(): number {
    this.ensure(1);
    const v = this.view.getUint8(this.pos);
    this.pos += 1;
    return v;
  }

  u16(): number {
    this.ensure(2);
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  u32(): number {
    this.ensure(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  u64(): bigint {
    this.ensure(8);
    const v = this.view.getBigUint64(this.pos, true);
    this.pos += 8;
    return v;
  }

  f32(): number {
    this.ensure(4);
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  strRef(): string {
    const off = this.u32();
    const len = this.u32();
    if (len === 0) return '';
    if (off + len > this.strPool.byteLength) {
      throw new ProseWireError(`StrRef out of bounds: off=${off}, len=${len}, pool=${this.strPool.byteLength}`);
    }
    return utf8Decoder.decode(this.strPool.subarray(off, off + len));
  }
}

function checkMagic(buf: Uint8Array, m0: number, m1: number, m2: number, m3: number, label: string): void {
  if (buf[0] !== m0 || buf[1] !== m1 || buf[2] !== m2 || buf[3] !== m3) {
    throw new ProseWireError(`Invalid ${label} magic header`);
  }
}

function readHighlightLines(c: Cursor, lineCount: number): HighlightToken[][] {
  const lines = c.allocList<HighlightToken[]>(lineCount, 2, 'HighlightLine');
  for (let i = 0; i < lineCount; i++) {
    const tokCount = c.u16();
    const tokens = c.allocList<HighlightToken>(tokCount, 3, 'HighlightToken');
    for (let j = 0; j < tokCount; j++) {
      const byteLen = c.u16();
      const roleStyle = c.u8();
      tokens[j] = {
        byteLen,
        role: roleStyle & 0x1f,
        italic: (roleStyle & 0x20) !== 0,
      };
    }
    lines[i] = tokens;
  }
  return lines;
}

function readMathScenePayload(c: Cursor): MathScene {
  const supported = c.u8() !== 0;
  const width = c.f32();
  const ascent = c.f32();
  const descent = c.f32();

  const glyphCount = c.u16();
  const glyphs = c.allocList<MathGlyph>(glyphCount, 21, 'MathGlyph');
  for (let i = 0; i < glyphCount; i++) {
    const x = c.f32();
    const y = c.f32();
    const scale = c.f32();
    const styleId = c.u8();
    const text = c.strRef();
    glyphs[i] = { x, y, scale, style: MATH_GLYPH_STYLES[styleId] ?? 'roman', text };
  }

  const ruleCount = c.u16();
  const rules = c.allocList<MathRule>(ruleCount, 16, 'MathRule');
  for (let i = 0; i < ruleCount; i++) {
    rules[i] = { x: c.f32(), y: c.f32(), w: c.f32(), h: c.f32() };
  }

  const pathCount = c.u16();
  const paths = c.allocList<MathPath>(pathCount, 6, 'MathPath');
  for (let i = 0; i < pathCount; i++) {
    const strokeWidth = c.f32();
    const ptCount = c.u16();
    const points = c.allocList<readonly [number, number]>(ptCount, 8, 'MathPathPoint');
    for (let j = 0; j < ptCount; j++) {
      points[j] = [c.f32(), c.f32()];
    }
    paths[i] = { strokeWidth, points };
  }

  return { supported, width, ascent, descent, glyphs, rules, paths };
}

function readInlineRuns(c: Cursor): InlineRun[] {
  const count = c.u32();
  const runs = c.allocList<InlineRun>(count, 26, 'InlineRun');
  for (let i = 0; i < count; i++) {
    const kind = c.u8();
    const style = c.u8();
    const srcUtf16Start = c.u32();
    const srcUtf16End = c.u32();
    const visUtf16Start = c.u32();
    const visUtf16End = c.u32();
    const text = c.strRef();
    const base: InlineRunBase = { style, srcUtf16Start, srcUtf16End, visUtf16Start, visUtf16End, text };

    switch (kind) {
      case 0:
        runs[i] = { ...base, kind: 'text' };
        break;
      case 1: {
        const hasFile = c.u8() !== 0;
        const filePath = c.strRef();
        const fileLine = c.u32();
        runs[i] = { ...base, kind: 'code', ...(hasFile ? { filePath } : {}), fileLine };
        break;
      }
      case 2: {
        const href = c.strRef();
        const linkKindId = c.u8();
        const hasFile = c.u8() !== 0;
        const filePath = c.strRef();
        const fileLine = c.u32();
        const title = c.strRef();
        runs[i] = {
          ...base,
          kind: 'link',
          href,
          linkKind: LINK_KINDS[linkKindId] ?? 'web',
          ...(hasFile ? { filePath } : {}),
          fileLine,
          title,
        };
        break;
      }
      case 3: {
        const tex = c.strRef();
        const hasScene = c.u8() !== 0;
        const scene = hasScene ? readMathScenePayload(c) : undefined;
        runs[i] = { ...base, kind: 'mathInline', tex, ...(scene ? { scene } : {}) };
        break;
      }
      case 4: {
        const alt = c.strRef();
        const src = c.strRef();
        const isLocal = c.u8() !== 0;
        const localPath = c.strRef();
        runs[i] = { ...base, kind: 'imageInline', alt, src, isLocal, localPath };
        break;
      }
      case 5:
        runs[i] = { ...base, kind: 'kbd' };
        break;
      case 6:
        runs[i] = { ...base, kind: 'sup' };
        break;
      case 7:
        runs[i] = { ...base, kind: 'sub' };
        break;
      case 8: {
        const hard = c.u8() !== 0;
        runs[i] = { ...base, kind: 'break', hard };
        break;
      }
      case 9: {
        const label = c.strRef();
        const index = c.u32();
        runs[i] = { ...base, kind: 'footnoteRef', label, index };
        break;
      }
      case 10: {
        const id = c.strRef();
        const label = c.strRef();
        const url = c.strRef();
        runs[i] = { ...base, kind: 'citation', id, label, url };
        break;
      }
      case 11: {
        const mentionKind = c.u8();
        const target = c.strRef();
        runs[i] = { ...base, kind: 'mention', mentionKind, target };
        break;
      }
      default:
        throw new ProseWireError(`Unknown InlineRun kind: ${kind}`);
    }
  }
  return runs;
}

const DISPLAY_BLOCK_KINDS: readonly DisplayBlock['kind'][] = [
  'prose', 'heading', 'code', 'diff', 'table', 'mathBlock', 'diagram', 'image',
  'callout', 'details', 'tabs', 'metrics', 'steps', 'artifact', 'quoteChip', 'rule', 'footnoteSection',
];

function readDisplayBlocks(
  buf: Uint8Array,
  c: Cursor,
  count: number,
  depth: number,
  prevBlocks?: readonly DisplayBlock[],
  settledPrefix = 0,
): DisplayBlock[] {
  if (depth > MAX_BLOCK_NESTING_DEPTH) {
    throw new ProseWireError(`DisplayBlock nesting exceeded maximum depth (${MAX_BLOCK_NESTING_DEPTH})`);
  }
  const maxBlocks = Math.floor(c.remaining() / DISPLAY_BLOCK_HEADER_BYTES);
  if (count > maxBlocks) {
    throw new ProseWireError(
      `DisplayBlock count (${count}) exceeds remaining buffer (${c.remaining()} bytes, min ${DISPLAY_BLOCK_HEADER_BYTES} bytes/item)`,
    );
  }
  const blocks: DisplayBlock[] = [];
  for (let i = 0; i < count; i++) {
    if (c.pos + DISPLAY_BLOCK_HEADER_BYTES > c.limit) {
      throw new ProseWireError(`Truncated DisplayBlock header at offset ${c.pos}`);
    }
    const id = c.u64();
    const hash = c.u64();
    const kind = c.u8();
    const widthClassId = c.u8();
    const quoteDepth = c.u8();
    const listDepth = c.u8();
    const listMarkerKindId = c.u8();
    const flags = c.u8();
    c.skip(2); // reserved: u16
    const listOrder = c.u32();
    const srcUtf16Start = c.u32();
    const srcUtf16End = c.u32();
    const visUtf16Start = c.u32();
    const visUtf16End = c.u32();
    const payloadLen = c.u32();

    const payloadStart = c.pos;
    const payloadEnd = payloadStart + payloadLen;
    if (payloadEnd > c.limit) {
      throw new ProseWireError(`DisplayBlock payload out of bounds at offset ${payloadStart} (len=${payloadLen}, limit=${c.limit})`);
    }

    const widthClass = WIDTH_CLASSES[widthClassId] ?? 'prose';
    const listMarkerKind = LIST_MARKER_KINDS[listMarkerKindId] ?? 'none';
    const kindName = DISPLAY_BLOCK_KINDS[kind];
    const prev = i < settledPrefix && prevBlocks && blocks.length === i ? prevBlocks[i] : undefined;
    if (
      prev
      && kindName !== undefined
      && prev.id === id
      && prev.hash === hash
      && prev.kind === kindName
      && prev.widthClass === widthClass
      && prev.quoteDepth === quoteDepth
      && prev.listDepth === listDepth
      && prev.listMarkerKind === listMarkerKind
      && prev.flags === flags
      && prev.listOrder === listOrder
      && prev.srcUtf16Start === srcUtf16Start
      && prev.srcUtf16End === srcUtf16End
      && prev.visUtf16Start === visUtf16Start
      && prev.visUtf16End === visUtf16End
    ) {
      c.pos = payloadEnd;
      blocks.push(prev);
      continue;
    }

    const base: DisplayBlockBase = {
      id,
      hash,
      widthClass,
      quoteDepth,
      listDepth,
      listMarkerKind,
      listOrder,
      flags,
      srcUtf16Start,
      srcUtf16End,
      visUtf16Start,
      visUtf16End,
    };

    const p = new Cursor(buf, payloadStart, payloadEnd, c.strPool);
    let block: DisplayBlock | undefined;

    switch (kind) {
      case 0:
        block = { ...base, kind: 'prose', runs: readInlineRuns(p) };
        break;
      case 1: {
        const level = p.u8();
        const ordinal = p.u32();
        const slug = p.strRef();
        const runs = readInlineRuns(p);
        block = { ...base, kind: 'heading', level, ordinal, slug, runs };
        break;
      }
      case 2: {
        const lang = p.strRef();
        const info = p.strRef();
        const code = p.strRef();
        const hasCite = p.u8() !== 0;
        const citeStart = p.u32();
        const citeEnd = p.u32();
        const citePath = p.strRef();
        const codeFlags = p.u8();
        const hlLineCount = p.u32();
        const highlightLines = readHighlightLines(p, hlLineCount);
        block = {
          ...base,
          kind: 'code',
          lang,
          info,
          code,
          ...(hasCite ? { citePath } : {}),
          citeStart,
          citeEnd,
          codeFlags,
          highlightLines,
        };
        break;
      }
      case 3: {
        const path = p.strRef();
        const added = p.u32();
        const removed = p.u32();
        const lineCount = p.u32();
        const lines = p.allocList<ProseDiffLine>(lineCount, 19, 'DiffLine');
        for (let l = 0; l < lineCount; l++) {
          const lineKindId = p.u8();
          const oldNo = p.u32();
          const newNo = p.u32();
          const text = p.strRef();
          const spanCount = p.u16();
          const wordSpans = p.allocList<readonly [number, number]>(spanCount, 4, 'DiffWordSpan');
          for (let s = 0; s < spanCount; s++) {
            wordSpans[s] = [p.u16(), p.u16()];
          }
          lines[l] = { kind: DIFF_LINE_KINDS[lineKindId] ?? 'context', oldNo, newNo, text, wordSpans };
        }
        block = { ...base, kind: 'diff', path, added, removed, lines };
        break;
      }
      case 4: {
        const colCount = p.u16();
        const rowCount = p.u32();
        const columns = p.allocList<TableColumnSpec>(colCount, 4, 'TableColumn');
        for (let col = 0; col < colCount; col++) {
          const alignId = p.u8();
          const isShort = p.u8() !== 0;
          const minEmX10 = p.u16();
          columns[col] = { align: TABLE_ALIGNS[alignId] ?? 'none', isShort, minEmX10 };
        }
        const rows = p.allocList<TableCell[]>(rowCount, colCount * 5, 'TableRow');
        for (let r = 0; r < rowCount; r++) {
          const cells = p.allocList<TableCell>(colCount, 5, 'TableCell');
          for (let col = 0; col < colCount; col++) {
            const isShort = p.u8() !== 0;
            const runs = readInlineRuns(p);
            cells[col] = { isShort, runs };
          }
          rows[r] = cells;
        }
        block = { ...base, kind: 'table', columns, rows };
        break;
      }
      case 5: {
        const tex = p.strRef();
        const hasScene = p.u8() !== 0;
        const scene = hasScene ? readMathScenePayload(p) : undefined;
        block = { ...base, kind: 'mathBlock', tex, ...(scene ? { scene } : {}) };
        break;
      }
      case 6: {
        const engine = p.strRef();
        const source = p.strRef();
        block = { ...base, kind: 'diagram', engine, source };
        break;
      }
      case 7: {
        const alt = p.strRef();
        const src = p.strRef();
        const title = p.strRef();
        const isLocal = p.u8() !== 0;
        const localPath = p.strRef();
        block = { ...base, kind: 'image', alt, src, title, isLocal, localPath };
        break;
      }
      case 8: {
        const toneId = p.u8();
        const title = p.strRef();
        const childCount = p.u32();
        const children = readDisplayBlocks(buf, p, childCount, depth + 1);
        block = { ...base, kind: 'callout', tone: CALLOUT_TONES[toneId] ?? 'note', title, blocks: children };
        break;
      }
      case 9: {
        const openDefault = p.u8() !== 0;
        const summary = readInlineRuns(p);
        const childCount = p.u32();
        const children = readDisplayBlocks(buf, p, childCount, depth + 1);
        block = { ...base, kind: 'details', openDefault, summary, blocks: children };
        break;
      }
      case 10: {
        const tabCount = p.u16();
        const tabs = p.allocList<TabItem>(tabCount, 12, 'TabItem');
        for (let t = 0; t < tabCount; t++) {
          const label = p.strRef();
          const childCount = p.u32();
          const children = readDisplayBlocks(buf, p, childCount, depth + 1);
          tabs[t] = { label, blocks: children };
        }
        block = { ...base, kind: 'tabs', tabs };
        break;
      }
      case 11: {
        const title = p.strRef();
        const itemCount = p.u16();
        const items = p.allocList<MetricItem>(itemCount, 25, 'MetricItem');
        for (let m = 0; m < itemCount; m++) {
          const label = p.strRef();
          const value = p.strRef();
          const delta = p.strRef();
          const toneId = p.u8();
          items[m] = { label, value, delta, tone: METRIC_TONES[toneId] ?? 'neutral' };
        }
        block = { ...base, kind: 'metrics', title, items };
        break;
      }
      case 12: {
        const itemCount = p.u16();
        const items = p.allocList<StepItem>(itemCount, 13, 'StepItem');
        for (let s = 0; s < itemCount; s++) {
          const statusId = p.u8();
          const title = p.strRef();
          const detail = readInlineRuns(p);
          items[s] = { status: STEP_STATUSES[statusId] ?? 'pending', title, detail };
        }
        block = { ...base, kind: 'steps', items };
        break;
      }
      case 13: {
        const path = p.strRef();
        const title = p.strRef();
        const wide = p.u8() !== 0;
        const href = p.strRef();
        block = { ...base, kind: 'artifact', path, title, wide, href };
        break;
      }
      case 14: {
        const preview = p.strRef();
        const fullText = p.strRef();
        const runs = readInlineRuns(p);
        block = { ...base, kind: 'quoteChip', preview, fullText, runs };
        break;
      }
      case 15:
        block = { ...base, kind: 'rule' };
        break;
      case 16: {
        const itemCount = p.u16();
        const items = p.allocList<FootnoteItem>(itemCount, 16, 'FootnoteItem');
        for (let f = 0; f < itemCount; f++) {
          const label = p.strRef();
          const index = p.u32();
          const runs = readInlineRuns(p);
          items[f] = { label, index, runs };
        }
        block = { ...base, kind: 'footnoteSection', items };
        break;
      }
      default:
        // Forward-compatible skip: advance past unknown block payload via payloadLen.
        break;
    }

    c.pos = payloadEnd;
    if (block) blocks.push(block);
  }
  return blocks;
}

/** Decodes an `RPRS` v1 binary buffer into a typed `ProseDocument`, optionally reusing matching settled prefix blocks from `previous`. */
export function decodeProseDocument(buf: Uint8Array, previous?: ProseDocument | null): ProseDocument {
  if (buf.byteLength < RPRS_HEADER_BYTES) {
    throw new ProseWireError(`RPRS buffer too short (${buf.byteLength} < ${RPRS_HEADER_BYTES})`);
  }
  checkMagic(buf, 0x52, 0x50, 0x52, 0x53, 'RPRS');

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = view.getUint16(4, true);
  if (version !== WIRE_VERSION_V1) {
    throw new ProseWireError(`Unsupported RPRS version: ${version}`);
  }
  const flags = view.getUint16(6, true);
  const settledPrefixBlocks = view.getUint32(8, true);
  const blockCount = view.getUint32(12, true);
  const headingCount = view.getUint32(16, true);
  const footnoteCount = view.getUint32(20, true);
  const visibleTextOff = view.getUint32(24, true);
  const visibleTextLen = view.getUint32(28, true);
  const blocksOff = view.getUint32(32, true);
  const headingsOff = view.getUint32(36, true);
  const footnotesOff = view.getUint32(40, true);
  const strPoolOff = view.getUint32(44, true);
  const strPoolLen = view.getUint32(48, true);

  if (strPoolOff > buf.byteLength || strPoolOff + strPoolLen > buf.byteLength) {
    throw new ProseWireError(`RPRS strPool out of bounds: off=${strPoolOff}, len=${strPoolLen}, size=${buf.byteLength}`);
  }
  if (blocksOff > buf.byteLength || headingsOff > buf.byteLength || footnotesOff > buf.byteLength) {
    throw new ProseWireError('RPRS section offset out of bounds');
  }

  const strPool = buf.subarray(strPoolOff, strPoolOff + strPoolLen);

  let visibleText = '';
  if (visibleTextLen > 0) {
    if (visibleTextOff >= RPRS_HEADER_BYTES && visibleTextOff + visibleTextLen <= blocksOff) {
      visibleText = utf8Decoder.decode(buf.subarray(visibleTextOff, visibleTextOff + visibleTextLen));
    } else if (visibleTextOff + visibleTextLen <= strPoolLen) {
      visibleText = utf8Decoder.decode(strPool.subarray(visibleTextOff, visibleTextOff + visibleTextLen));
    } else if (visibleTextOff >= RPRS_HEADER_BYTES && visibleTextOff + visibleTextLen <= buf.byteLength) {
      visibleText = utf8Decoder.decode(buf.subarray(visibleTextOff, visibleTextOff + visibleTextLen));
    } else {
      throw new ProseWireError(`RPRS visibleText out of bounds: off=${visibleTextOff}, len=${visibleTextLen}`);
    }
  }

  const blocksLimit = headingsOff >= blocksOff ? headingsOff : buf.byteLength;
  const blocksCursor = new Cursor(buf, blocksOff, blocksLimit, strPool);
  const blocks = readDisplayBlocks(
    buf,
    blocksCursor,
    blockCount,
    0,
    previous && settledPrefixBlocks > 0 ? previous.blocks : undefined,
    previous ? settledPrefixBlocks : 0,
  );

  const headingsLimit = footnotesOff >= headingsOff ? footnotesOff : buf.byteLength;
  const headingsCursor = new Cursor(buf, headingsOff, headingsLimit, strPool);
  const headings = headingsCursor.allocList<HeadingEntry>(headingCount, 40, 'HeadingEntry');
  for (let i = 0; i < headingCount; i++) {
    const level = headingsCursor.u8();
    headingsCursor.skip(3); // pad[3]
    const ordinal = headingsCursor.u32();
    const blockId = headingsCursor.u64();
    const visUtf16 = headingsCursor.u32();
    const srcUtf16 = headingsCursor.u32();
    const title = headingsCursor.strRef();
    const slug = headingsCursor.strRef();
    headings[i] = { level, ordinal, blockId, visUtf16, srcUtf16, title, slug };
  }

  const footnotesLimit = strPoolOff >= footnotesOff ? strPoolOff : buf.byteLength;
  const footnotesCursor = new Cursor(buf, footnotesOff, footnotesLimit, strPool);
  const footnotes = footnotesCursor.allocList<FootnoteDef>(footnoteCount, 20, 'FootnoteDef');
  for (let i = 0; i < footnoteCount; i++) {
    const index = footnotesCursor.u32();
    const label = footnotesCursor.strRef();
    const text = footnotesCursor.strRef();
    footnotes[i] = { index, label, text };
  }

  return { version, flags, settledPrefixBlocks, visibleText, blocks, headings, footnotes };
}

/** Only the Web delta export includes this trailer. All offsets in the suffix are already global. */
export function decodeProseStreamDelta(buf: Uint8Array, previous: ProseDocument): ProseDocument {
  const end = buf.byteLength - 12;
  if (end < RPRS_HEADER_BYTES) throw new ProseWireError('Truncated stream delta');
  const trailer = new DataView(buf.buffer, buf.byteOffset + end, 12);
  const blocks = trailer.getUint32(0, true);
  const headings = trailer.getUint32(4, true);
  const visible = trailer.getUint32(8, true);
  const suffix = decodeProseDocument(buf.subarray(0, end));
  if (!blocks && !headings && !visible) return suffix;
  if (blocks !== previous.settledPrefixBlocks || blocks > previous.blocks.length ||
      headings > previous.headings.length || visible > previous.visibleText.length ||
      blocks > suffix.settledPrefixBlocks) {
    throw new ProseWireError('Stream prefix does not match previous document');
  }
  return {
    ...suffix,
    visibleText: previous.visibleText.slice(0, visible) + suffix.visibleText,
    blocks: previous.blocks.slice(0, blocks).concat(suffix.blocks),
    headings: previous.headings.slice(0, headings).concat(suffix.headings),
  };
}

/** Decodes an `RPHL` v1 binary buffer into syntax-highlighted lines. */
export function decodeHighlightLines(buf: Uint8Array): HighlightedLines {
  if (buf.byteLength < RPHL_HEADER_BYTES) {
    throw new ProseWireError(`RPHL buffer too short (${buf.byteLength} < ${RPHL_HEADER_BYTES})`);
  }
  checkMagic(buf, 0x52, 0x50, 0x48, 0x4c, 'RPHL');

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = view.getUint16(4, true);
  if (version !== WIRE_VERSION_V1) {
    throw new ProseWireError(`Unsupported RPHL version: ${version}`);
  }
  const langLen = view.getUint32(8, true);
  const lineCount = view.getUint32(12, true);
  const langEnd = RPHL_HEADER_BYTES + langLen;
  if (langEnd > buf.byteLength) {
    throw new ProseWireError(`RPHL language out of bounds: len=${langLen}, size=${buf.byteLength}`);
  }

  const language = langLen > 0 ? utf8Decoder.decode(buf.subarray(RPHL_HEADER_BYTES, langEnd)) : '';
  const cursor = new Cursor(buf, langEnd, buf.byteLength, buf.subarray(0, 0));
  const lines = readHighlightLines(cursor, lineCount);
  return { language, lines };
}

/** Decodes an `RPMT` v1 binary buffer into an offline vector `MathScene`. */
export function decodeMathScene(buf: Uint8Array): MathScene {
  if (buf.byteLength < RPMT_HEADER_BYTES) {
    throw new ProseWireError(`RPMT buffer too short (${buf.byteLength} < ${RPMT_HEADER_BYTES})`);
  }
  checkMagic(buf, 0x52, 0x50, 0x4d, 0x54, 'RPMT');

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = view.getUint16(4, true);
  if (version !== WIRE_VERSION_V1) {
    throw new ProseWireError(`Unsupported RPMT version: ${version}`);
  }
  const strPoolOff = view.getUint32(8, true);
  const strPoolLen = view.getUint32(12, true);
  if (strPoolOff < RPMT_HEADER_BYTES || strPoolOff > buf.byteLength || strPoolOff + strPoolLen > buf.byteLength) {
    throw new ProseWireError(`RPMT strPool out of bounds: off=${strPoolOff}, len=${strPoolLen}, size=${buf.byteLength}`);
  }

  const strPool = buf.subarray(strPoolOff, strPoolOff + strPoolLen);
  const cursor = new Cursor(buf, RPMT_HEADER_BYTES, strPoolOff, strPool);
  return readMathScenePayload(cursor);
}
