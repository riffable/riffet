/*
 * Model Markdown to Feishu card elements. The text is parsed into an mdast tree (remark) and mapped
 * block by block, never patched with regexes: a fenced block gets its own element with the fence
 * closed, a table becomes a native table, a list holding code is cut around the code.
 */
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly';
import type { Code, List, Root, RootContent, Table } from 'mdast';

export type CardElement = Record<string, unknown>;
/** `native`: real table elements; `code`: tables as code blocks (after a table-limit error). */
export type TableMode = 'native' | 'code';
/** An uploaded image: its `image_key` and pixel size, when known. */
export interface AnswerImage { key: string; width?: number; height?: number }
/** Local files of the answer the platform holds now: image targets by Markdown target, and links to files sent after the card. */
export interface AnswerMedia { images: ReadonlyMap<string, AnswerImage>; files: ReadonlySet<string> }
export interface RenderOptions { tables?: TableMode; single?: boolean; media?: AnswerMedia }

const MAX_TABLE_COLUMNS = 10;
const MAX_TABLE_PAGE = 100;

const parser = unified().use(remarkParse).use(remarkGfm);
const parse = (source: string): Root => parser.parse(source);
/** Bold as a Chinese reader means it: CommonMark leaves `**负担。**后面` unclosed, the Web does not. */
const readingParser = unified().use(remarkParse).use(remarkGfm).use(remarkCjkFriendly);

interface Positioned { position?: { start: { offset?: number }; end: { offset?: number } }; children?: unknown[] }
const startOf = (node: Positioned): number | undefined => node.position?.start.offset;
const endOf = (node: Positioned): number | undefined => node.position?.end.offset;

/** A URL that survives being written inside `[](...)`. */
const safeUrl = (url: string): string => url.replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');

interface Edit { start: number; end: number; text: string }

/** Link text without what would end it early. */
const label = (value: string): string => value.replace(/[[\]\n]/g, ' ').trim();

function collectEdits(source: string, nodes: unknown[] | undefined, edits: Edit[], media?: AnswerMedia): void {
  for (const raw of nodes ?? []) {
    const node = raw as Positioned & { type: string; url?: string; title?: string | null; alt?: string | null; children?: unknown[] };
    const start = startOf(node);
    const end = endOf(node);
    if (start === undefined || end === undefined) continue;
    const uploaded = node.type === 'image' && node.url ? media?.images.get(node.url) : undefined;
    const bold = node.type === 'strong' ? hoistPunctuation(source.slice(start, end), node) : undefined;
    if (uploaded) {
      edits.push({ start, end, text: `![${label(node.alt ?? '') || '图片'}](${uploaded.key})` });
    } else if (bold) {
      edits.push({ start, end, text: bold });
    } else if (node.type === 'link' && node.url && media?.files.has(node.url)) {
      // The file follows the card as its own message; its local path would be a dead link here.
      edits.push({ start, end, text: linkText(source, node, media).trim() || label(node.url.split('/').pop() ?? '') });
    } else if (node.type === 'image') {
      // Feishu resolves an image in card Markdown by `img_key`; a URL or a file path is an invalid key
      // that fails the whole card, so a remote image degrades to a link and a local path disappears.
      const url = node.url ?? '';
      edits.push({ start, end, text: /^https?:\/\//i.test(url) ? `[${node.alt || '图片'}](${safeUrl(url)})` : '' });
    } else if (node.type === 'link' && node.title) {
      let text = linkText(source, node, media);
      if (!text.trim()) text = node.url ?? '';
      edits.push({ start, end, text: `[${text}](${safeUrl(node.url ?? '')})` });
    } else {
      collectEdits(source, node.children, edits, media);
    }
  }
}

const OPENING_MARKS = '「『（《【“‘';
const CLOSING_MARKS = '，。！？；：、）」』》】”’…';
const MARKED_BOLD = new RegExp(`^(\\*\\*|__)([${OPENING_MARKS}]*)([\\s\\S]*?)([${CLOSING_MARKS}]*)\\1$`);
const BOLD_AT_MARK = new RegExp(`[${CLOSING_MARKS}](?:\\*\\*|__)|(?:\\*\\*|__)[${OPENING_MARKS}]`);

/**
 * `**负担。**` with Chinese punctuation just inside the marks is not bold to the card renderer (the
 * closing `**` follows punctuation and precedes a letter), so the punctuation moves outside: `**负担**。`.
 * Only for plain bold text; one holding a link or an image is left alone.
 */
function hoistPunctuation(raw: string, node: Positioned): string | undefined {
  if (descendantsOfType(node, 'link').length || descendantsOfType(node, 'image').length) return undefined;
  const match = MARKED_BOLD.exec(raw);
  if (!match || (!match[2] && !match[4]) || !match[3]!.trim()) return undefined;
  return `${match[2]}**${match[3]}**${match[4]}`;
}

/** A link's text with the same edits applied inside it (an image in the label is one too). */
function linkText(source: string, node: Positioned, media?: AnswerMedia): string {
  const children = (node.children ?? []) as Positioned[];
  const first = children[0] ? startOf(children[0]) : undefined;
  const last = children.length ? endOf(children[children.length - 1]!) : undefined;
  if (first === undefined || last === undefined) return '';
  const nested: Edit[] = [];
  collectEdits(source, node.children, nested, media);
  return applyEdits(source, first, last, nested);
}

function applyEdits(source: string, start: number, end: number, edits: Edit[]): string {
  let out = '';
  let position = start;
  for (const edit of edits.sort((a, b) => a.start - b.start)) {
    if (edit.start < position) continue;
    out += source.slice(position, edit.start) + edit.text;
    position = edit.end;
  }
  return out + source.slice(position, end);
}

/** Images dropped or turned into links, link titles removed: the part that needs the tree, done once up front. */
function cleanInline(source: string, media?: AnswerMedia): string {
  if (!/!\[|\]\([^)\n]*\s["'(]/.test(source) && !BOLD_AT_MARK.test(source) && !(media?.files.size && source.includes(']('))) return source;
  const edits: Edit[] = [];
  collectEdits(source, readingParser.parse(source).children, edits, media);
  return edits.length ? applyEdits(source, 0, source.length, edits) : source;
}

function fence(value: string, lang?: string | null): string {
  const longest = Math.max(0, ...(value.match(/`+/g) ?? []).map(run => run.length));
  const ticks = '`'.repeat(Math.max(3, longest + 1));
  const tag = lang && /^[\w+#.-]{1,30}$/.test(lang) ? lang : '';
  return `${ticks}${tag}\n${value.replace(/\n+$/, '')}\n${ticks}`;
}

/** `<font>` is an inline span: one that crosses a line break leaks its closing tag as text. */
function keepFontOnOneLine(text: string): string {
  if (!text.includes('<font')) return text;
  return text.replace(/(<font\b[^>]*>)([\s\S]*?)<\/font>/gi, (whole, open: string, inner: string) => {
    if (!inner.includes('\n')) return whole;
    return inner.split('\n').map(line => (line.trim() ? `${open}${line}</font>` : line)).join('\n');
  });
}

const markdown = (content: string): CardElement => ({ tag: 'markdown', content: keepFontOnOneLine(content) });

function descendantsOfType<T extends RootContent>(node: unknown, type: string, found: T[] = []): T[] {
  for (const child of ((node as Positioned).children ?? []) as Array<Positioned & { type: string }>) {
    if (child.type === type) found.push(child as unknown as T);
    else descendantsOfType(child, type, found);
  }
  return found;
}

/** Strips the indentation a list item put in front of text that continues after a lifted-out code block. */
function dedent(text: string): string {
  const lines = text.split('\n');
  const indents = lines.filter(line => line.trim()).map(line => /^ */.exec(line)![0].length);
  const cut = Math.min(...indents, Infinity);
  return Number.isFinite(cut) && cut > 0 ? lines.map(line => line.slice(cut)).join('\n') : text;
}

/** A cell's own content: the node itself also spans the pipe that opens it. */
function cellText(source: string, cell: Positioned): string {
  const children = (cell.children ?? []) as Positioned[];
  const start = children.length ? startOf(children[0]!) : undefined;
  const end = children.length ? endOf(children[children.length - 1]!) : undefined;
  return start === undefined || end === undefined ? '' : source.slice(start, end).trim().replace(/\\\|/g, '|');
}

function nativeTable(source: string, table: Table): CardElement | undefined {
  const rows = table.children;
  const columnCount = Math.max(...rows.map(row => row.children.length));
  if (columnCount > MAX_TABLE_COLUMNS || columnCount < 1) return undefined;
  const header = rows[0]!;
  const bodyRows = rows.slice(1);
  return {
    tag: 'table',
    page_size: Math.min(Math.max(bodyRows.length, 1), MAX_TABLE_PAGE),
    row_height: 'auto',
    header_style: { text_align: 'left', text_size: 'normal', background_style: 'grey', text_color: 'default', bold: true, lines: 2 },
    columns: Array.from({ length: columnCount }, (_, index) => ({
      name: `col_${index}`,
      display_name: cellText(source, header.children[index] ?? {}) || `列${index + 1}`,
      data_type: 'lark_md',
      horizontal_align: table.align?.[index] ?? 'left',
    })),
    rows: bodyRows.map(row => Object.fromEntries(Array.from({ length: columnCount }, (_, index) => [`col_${index}`, cellText(source, row.children[index] ?? {})]))),
  };
}

type Piece =
  | { type: 'text'; text: string; list: boolean }
  | { type: 'element'; element: CardElement }
  | { type: 'code'; text: string };

/**
 * An uploaded image as its own element, sized from its pixels. Card JSON 2.0 takes only preset
 * sizes (a custom `"Wpx Hpx"` is dropped, `stretch` refused) and an image without one spans the
 * card, so: a tall image shows its top in a `large` square (the click opens it whole), a small
 * squarish one keeps to `medium` or `large`, and the rest spans the card at its own proportions.
 */
function imageElement(image: AnswerImage, alt: string): CardElement {
  const base = { tag: 'img', img_key: image.key, alt: { tag: 'plain_text', content: alt }, preview: true };
  const { width, height } = image;
  if (!width || !height) return { ...base, scale_type: 'fit_horizontal' };
  const ratio = height / width;
  if (ratio > 1.2) return { ...base, scale_type: 'crop_top', size: 'large' };
  if (Math.max(width, height) <= 320 && ratio >= 0.8) return { ...base, scale_type: 'crop_center', size: Math.max(width, height) < 120 ? 'medium' : 'large' };
  return { ...base, scale_type: 'fit_horizontal' };
}

function pieces(source: string, tables: TableMode, images: ReadonlyMap<string, AnswerImage> = new Map()): Piece[] {
  const out: Piece[] = [];
  const slice = (node: Positioned): string => source.slice(startOf(node) ?? 0, endOf(node) ?? 0);
  const text = (value: string, list: boolean): void => { if (value.trim()) out.push({ type: 'text', text: value.trim(), list }); };
  const code = (node: Code): void => { if (node.value.trim()) out.push({ type: 'code', text: fence(node.value, node.lang) }); };

  for (const node of parse(source).children) {
    const shown = node.type === 'paragraph' ? node.children.filter(child => child.type === 'image' && images.has(child.url)) : [];
    if (shown.length) {
      // A paragraph holding uploaded images is cut around them; each image becomes an image element.
      let position = startOf(node) ?? 0;
      for (const image of shown as Array<RootContent & { url: string; alt?: string | null }>) {
        text(source.slice(position, startOf(image) ?? position), false);
        out.push({ type: 'element', element: imageElement(images.get(image.url)!, label(image.alt ?? '') || '图片') });
        position = endOf(image) ?? position;
      }
      text(source.slice(position, endOf(node) ?? position), false);
    } else if (node.type === 'code') code(node);
    else if (node.type === 'table') {
      const native = tables === 'native' ? nativeTable(source, node) : undefined;
      if (native) out.push({ type: 'element', element: native });
      else out.push({ type: 'code', text: fence(slice(node)) });
    } else if (node.type === 'list' && descendantsOfType<Code>(node, 'code').length) {
      // Fenced code nested in a list item is dropped by the card renderer, so it is lifted to the top level.
      let position = startOf(node) ?? 0;
      for (const inner of descendantsOfType<Code>(node as List, 'code')) {
        text(dedent(source.slice(position, startOf(inner) ?? position)), true);
        code(inner);
        position = endOf(inner) ?? position;
      }
      text(dedent(source.slice(position, endOf(node) ?? position)), true);
    } else text(slice(node), node.type === 'list');
  }
  return out;
}

export function renderMarkdown(source: string, options: RenderOptions = {}): CardElement[] {
  const cleaned = cleanInline(source, options.media);
  if (!cleaned.trim()) return [];
  if (options.single) {
    // One element: tables are code blocks, since a native table cannot live inside Markdown text.
    const texts = pieces(cleaned, 'code').map(piece => (piece.type === 'element' ? '' : piece.text)).filter(Boolean);
    return [markdown(texts.join('\n\n'))];
  }
  const images = new Map([...(options.media?.images.values() ?? [])].map(image => [image.key, image]));
  const list = pieces(cleaned, options.tables ?? 'native', images);

  const elements: CardElement[] = [];
  let buffer: string[] = [];
  let previous: 'paragraph' | 'list' | undefined;
  const flush = (): void => {
    if (buffer.length) elements.push(markdown(buffer.join('\n\n')));
    buffer = [];
    previous = undefined;
  };
  for (const piece of list) {
    if (piece.type === 'text') {
      // A list is cut from the text around it: after a paragraph the renderer glues its first marker
      // onto that text, and text after a list is folded into the list's last item.
      if (piece.list ? previous === 'paragraph' : previous === 'list') flush();
      buffer.push(piece.text);
      previous = piece.list ? 'list' : 'paragraph';
    } else {
      flush();
      elements.push(piece.type === 'code' ? markdown(piece.text) : piece.element);
    }
  }
  flush();
  return elements;
}

/** The part of the table-limit count a rendering uses: native tables, which the card caps at five. */
export const countTables = (elements: CardElement[]): number => elements.filter(element => element.tag === 'table').length;
