/*
 * Model Markdown to Feishu card elements. The text is parsed into an mdast tree (remark) and mapped
 * block by block, never patched with regexes: a fenced block gets its own element with the fence
 * closed, a table becomes a native table, a list holding code is cut around the code.
 */
import { randomUUID } from 'node:crypto';
import type { TurnView } from '@riffet/plugin-api';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly';
import type { Code, List, Root, RootContent, Table } from 'mdast';
import { escapeMentionMarkup, isOpenId } from './mentions.js';

export type CardElement = Record<string, unknown>;
/** `native`: real table elements; `code`: tables as code blocks (after a table-limit error). */
export type TableMode = 'native' | 'code';
/** An uploaded image: its `image_key` and pixel size, when known. */
export interface AnswerImage { key: string; width?: number; height?: number }
/** Local files of the answer the platform holds now: image targets by Markdown target, and links to files sent after the card. */
export interface AnswerMedia { images: ReadonlyMap<string, AnswerImage>; files: ReadonlySet<string> }
export interface RenderOptions {
  tables?: TableMode;
  single?: boolean;
  media?: AnswerMedia;
  inlineMentions?: TurnView['inlineMentions'];
  mentioned?: Set<string>;
}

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

function inlineCode(value: string): string {
  const longest = Math.max(0, ...(value.match(/`+/g) ?? []).map(run => run.length));
  const ticks = '`'.repeat(longest + 1);
  const pad = value.startsWith('`') || value.endsWith('`') || (value.startsWith(' ') && value.endsWith(' ') && value.trim().length > 0) ? ' ' : '';
  return `${ticks}${pad}${value}${pad}${ticks}`;
}

type FeishuMetricItem = { label: string; value: string; delta: string };
type FeishuStepStatus = 'done' | 'active' | 'pending' | 'error';
type FeishuStepItem = { status: FeishuStepStatus; title: string; detail: string };

const FEISHU_CALLOUT_LABELS: Record<string, string> = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution',
};
const FEISHU_METRIC_TONES = new Set([
  'neutral', 'accent', 'info', 'primary', 'success', 'positive', 'good', 'ok',
  'warning', 'warn', 'danger', 'error', 'negative', 'bad',
]);
const FEISHU_STEP_SYMBOLS: Record<FeishuStepStatus, string> = {
  done: '✓',
  active: '▸',
  pending: '○',
  error: '✕',
};

function stripContainerPrefix(line: string): string {
  let rest = line;
  for (let round = 0; round < 12; round++) {
    const trimmed = rest.replace(/^ {0,3}/, '');
    if (trimmed.startsWith('>')) {
      rest = trimmed.startsWith('> ') ? trimmed.slice(2) : trimmed.slice(1);
      continue;
    }
    const listMatch = /^(?:[-+*]|\d{1,9}[.)])[ \t]+/.exec(trimmed);
    if (listMatch) {
      rest = trimmed.slice(listMatch[0].length);
      continue;
    }
    return trimmed;
  }
  return rest;
}

function parseFenceOpener(line: string): { char: '`' | '~'; size: number; rest: string; topLevel: boolean } | undefined {
  const stripped = stripContainerPrefix(line);
  const match = /^(`{3,}|~{3,})(.*)$/.exec(stripped);
  if (!match) return undefined;
  const char = match[1]![0] as '`' | '~';
  if (char === '`' && match[2]!.includes('`')) return undefined;
  const topLevel = /^ {0,3}(?:`{3,}|~{3,})/.test(line);
  return { char, size: match[1]!.length, rest: match[2]!, topLevel };
}

function closesFenceLine(line: string, char: '`' | '~', size: number): boolean {
  const stripped = stripContainerPrefix(line);
  const match = /^(`+|~+)[ \t]*$/.exec(stripped);
  return Boolean(match && match[1]![0] === char && match[1]!.length >= size);
}

const stripLeading3 = (line: string): string => line.replace(/^ {1,3}/, '');
const isColonClose = (trimmed: string): boolean => /^:{3,}[ \t]*$/.test(trimmed);
const isColonOpen = (trimmed: string): boolean => /^:{3,}[A-Za-z]/.test(trimmed);
const escapePipeCell = (value: string): string => value.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
const quoteBlock = (heading: string, body: string): string => {
  const lines = [`> **${heading}**`];
  if (body.trim()) {
    lines.push('>');
    for (const part of body.trim().split('\n')) lines.push(part.trim() ? `> ${part}` : '>');
  }
  return lines.join('\n');
};

function scalarText(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function parseFeishuMetrics(body: string): { title: string; items: FeishuMetricItem[] } | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(obj?.items) ? obj.items : Array.isArray(obj?.metrics) ? obj.metrics : undefined;
      if (arr) {
        const title = typeof obj?.title === 'string' ? obj.title.trim() : '';
        const items: FeishuMetricItem[] = [];
        for (const entry of arr) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { items.length = 0; break; }
          const rec = entry as Record<string, unknown>;
          const label = scalarText(rec.label ?? rec.name);
          const value = scalarText(rec.value);
          if (!label || !value) { items.length = 0; break; }
          items.push({ label, value, delta: scalarText(rec.delta) ?? '' });
        }
        if (items.length) return { title, items };
      }
    } catch { /* fall through to line syntax */ }
  }
  let title = '';
  const items: FeishuMetricItem[] = [];
  for (const raw of trimmed.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (!line.includes('|') && !title && /^title:/i.test(line)) { title = line.slice(6).trim(); continue; }
    if (line.includes('|')) {
      const parts = line.split('|').map(part => part.trim());
      if (parts.length >= 2 && parts[0] && parts[1]) {
        const third = parts[2] ?? '';
        const delta = parts.length === 3 && FEISHU_METRIC_TONES.has(third.toLowerCase()) ? '' : third;
        items.push({ label: parts[0], value: parts[1], delta });
      }
      continue;
    }
    const colon = line.search(/[:：]/);
    if (colon > 0) {
      const label = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (label && value) items.push({ label, value, delta: '' });
    }
  }
  return items.length ? { title, items } : undefined;
}

function parseFeishuStepStatus(raw: string): FeishuStepStatus | undefined {
  switch (raw.trim().toLowerCase()) {
    case 'done': case 'complete': case 'completed': case 'ok': case 'success': case 'x': case '✓': return 'done';
    case 'active': case 'running': case 'in_progress': case 'in-progress': case 'current': case '*': case '>': return 'active';
    case 'pending': case 'todo': case 'queued': case 'waiting': case '': return 'pending';
    case 'error': case 'fail': case 'failed': case '!': return 'error';
    default: return undefined;
  }
}

function parseFeishuSteps(body: string): FeishuStepItem[] | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(obj?.steps) ? obj.steps : Array.isArray(obj?.items) ? obj.items : undefined;
      if (arr) {
        const items: FeishuStepItem[] = [];
        for (const entry of arr) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { items.length = 0; break; }
          const rec = entry as Record<string, unknown>;
          const title = typeof (rec.title ?? rec.label) === 'string' ? String(rec.title ?? rec.label).trim() : '';
          if (!title) { items.length = 0; break; }
          const status = typeof rec.status === 'string' ? parseFeishuStepStatus(rec.status) ?? 'pending' : 'pending';
          const detail = typeof (rec.detail ?? rec.description) === 'string' ? String(rec.detail ?? rec.description).trim() : '';
          items.push({ status, title, detail });
        }
        if (items.length) return items;
      }
    } catch { /* fall through to line syntax */ }
  }
  const items: FeishuStepItem[] = [];
  for (const raw of trimmed.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    line = line.replace(/^(?:[-*+]|\d{1,9}[.)])[ \t]+/, '');
    let status: FeishuStepStatus = 'pending';
    if (line.startsWith('[')) {
      const close = line.indexOf(']');
      if (close > 0) {
        const parsed = parseFeishuStepStatus(line.slice(1, close));
        if (parsed) { status = parsed; line = line.slice(close + 1).trimStart(); }
      }
    }
    const splitAt = line.indexOf('::');
    const title = (splitAt >= 0 ? line.slice(0, splitAt) : line).trim();
    const detail = splitAt >= 0 ? line.slice(splitAt + 2).trim() : '';
    if (title) items.push({ status, title, detail });
  }
  return items.length ? items : undefined;
}

function parseFeishuDetailsHeader(trimmed: string): string | undefined {
  if (!/^:::details(?=$|[\s[{])/i.test(trimmed)) return undefined;
  let rest = trimmed.slice(':::details'.length);
  if (rest.startsWith('{')) {
    const close = rest.indexOf('}');
    if (close < 0) return undefined;
    rest = rest.slice(close + 1);
  }
  if (!rest) return '';
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close < 0) return undefined;
    return rest.slice(1, close).trim();
  }
  if (/^[ \t]/.test(rest)) return rest.trim();
  return undefined;
}

function parseFeishuCalloutHeader(trimmed: string): { tone: string; title: string } | undefined {
  if (!/^:::callout(?=$|[\s[])/i.test(trimmed)) return undefined;
  const rest = trimmed.slice(':::callout'.length);
  if (!rest.trim()) return { tone: 'note', title: '' };
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close < 0) return undefined;
    const tone = rest.slice(1, close).trim().toLowerCase();
    if (!(tone in FEISHU_CALLOUT_LABELS)) return undefined;
    return { tone, title: rest.slice(close + 1).trim() };
  }
  if (/^[ \t]/.test(rest)) {
    const s = rest.trim();
    const space = s.search(/\s/);
    const tone = (space < 0 ? s : s.slice(0, space)).toLowerCase();
    if (!(tone in FEISHU_CALLOUT_LABELS)) return undefined;
    return { tone, title: space < 0 ? '' : s.slice(space).trim() };
  }
  return undefined;
}

function parseFeishuTabHeader(trimmed: string): string | undefined {
  if (!/^:::tab(?=$|[\s[])/i.test(trimmed)) return undefined;
  const rest = trimmed.slice(':::tab'.length);
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close < 0) return undefined;
    const label = rest.slice(1, close).trim();
    return label || undefined;
  }
  if (/^[ \t]/.test(rest)) {
    const label = rest.trim();
    return label || undefined;
  }
  return undefined;
}

function collectFeishuColonBlock(lines: readonly string[], start: number): { body: string; endIndex: number } {
  if (start >= lines.length) return { body: '', endIndex: lines.length - 1 };
  const body: string[] = [];
  let activeFence: { char: '`' | '~'; size: number } | undefined;
  let depth = 1;
  let endIndex = lines.length - 1;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    if (activeFence) {
      if (closesFenceLine(line, activeFence.char, activeFence.size)) activeFence = undefined;
      body.push(line);
      continue;
    }
    const opener = parseFenceOpener(line);
    if (opener) { activeFence = { char: opener.char, size: opener.size }; body.push(line); continue; }
    const trimmed = stripLeading3(line);
    if (isColonClose(trimmed)) {
      depth -= 1;
      if (depth === 0) { endIndex = i; break; }
      body.push(line);
    } else if (isColonOpen(trimmed)) {
      depth += 1;
      body.push(line);
    } else {
      body.push(line);
    }
  }
  return { body: body.join('\n'), endIndex };
}

function collectFeishuTabs(lines: readonly string[], start: number): { tabs: Array<{ label: string; body: string }>; endIndex: number } | undefined {
  const tabs: Array<{ label: string; body: string }> = [];
  let currentLabel: string | undefined;
  let currentLines: string[] = [];
  let activeFence: { char: '`' | '~'; size: number } | undefined;
  let innerDepth = 0;
  let endIndex = lines.length - 1;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    if (activeFence) {
      if (closesFenceLine(line, activeFence.char, activeFence.size)) activeFence = undefined;
      if (currentLabel !== undefined) currentLines.push(line);
      continue;
    }
    const opener = parseFenceOpener(line);
    if (opener) {
      activeFence = { char: opener.char, size: opener.size };
      if (currentLabel !== undefined) currentLines.push(line);
      continue;
    }
    const trimmed = stripLeading3(line);
    if (innerDepth === 0) {
      const label = parseFeishuTabHeader(trimmed);
      if (label !== undefined) {
        if (currentLabel !== undefined) { tabs.push({ label: currentLabel, body: currentLines.join('\n') }); currentLines = []; }
        currentLabel = label;
        continue;
      }
    }
    if (isColonClose(trimmed)) {
      if (innerDepth > 0) {
        innerDepth -= 1;
        if (currentLabel !== undefined) currentLines.push(line);
        continue;
      }
      if (currentLabel !== undefined) {
        tabs.push({ label: currentLabel, body: currentLines.join('\n') });
        currentLabel = undefined;
        currentLines = [];
        const nextNonEmpty = lines.slice(i + 1).map(stripLeading3).find(item => item.trim().length > 0);
        if (nextNonEmpty && (parseFeishuTabHeader(nextNonEmpty) !== undefined || isColonClose(nextNonEmpty))) continue;
      }
      endIndex = i;
      break;
    }
    if (isColonOpen(trimmed) && currentLabel !== undefined) innerDepth += 1;
    if (currentLabel !== undefined) currentLines.push(line);
  }
  if (currentLabel !== undefined) tabs.push({ label: currentLabel, body: currentLines.join('\n') });
  return tabs.length ? { tabs, endIndex } : undefined;
}

function normalizeFeishuRichBlocks(md: string, depth = 0): string {
  if (depth >= 2 || (!md.includes(':::') && !/riffet:(?:metrics|kv|steps)/i.test(md))) return md;
  const lines = md.split('\n').map(line => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const out: string[] = [];
  let activeFence: { char: '`' | '~'; size: number } | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (activeFence) {
      if (closesFenceLine(line, activeFence.char, activeFence.size)) activeFence = undefined;
      out.push(line);
      continue;
    }
    const opener = parseFenceOpener(line);
    if (opener) {
      const token = opener.rest.trim().split(/[\s,]+/)[0]?.toLowerCase() ?? '';
      if (opener.topLevel && (token === 'riffet:metrics' || token === 'riffet:kv' || token === 'riffet:steps')) {
        const bodyLines: string[] = [];
        let endIndex = lines.length - 1;
        for (let j = i + 1; j < lines.length; j++) {
          if (closesFenceLine(lines[j]!, opener.char, opener.size)) { endIndex = j; break; }
          bodyLines.push(lines[j]!);
        }
        const body = bodyLines.join('\n');
        if (token === 'riffet:steps') {
          const steps = parseFeishuSteps(body);
          if (steps) {
            const list = steps.map((step, index) => {
              const title = step.title.replace(/\s+/g, ' ');
              const detail = step.detail.replace(/\s+/g, ' ');
              return `${index + 1}. ${FEISHU_STEP_SYMBOLS[step.status]} **${title}**${detail ? ` — ${detail}` : ''}`;
            }).join('\n');
            out.push('', list, '');
            i = endIndex;
            continue;
          }
        } else {
          const metrics = parseFeishuMetrics(body);
          if (metrics) {
            const hasDelta = metrics.items.some(item => item.delta.length > 0);
            const tableLines: string[] = [];
            if (metrics.title) tableLines.push(`**${metrics.title}**`, '');
            tableLines.push(hasDelta ? '| Metric | Value | Delta |' : '| Metric | Value |');
            tableLines.push(hasDelta ? '| --- | --- | --- |' : '| --- | --- |');
            for (const item of metrics.items) {
              const l = escapePipeCell(item.label);
              const v = escapePipeCell(item.value);
              const d = escapePipeCell(item.delta);
              tableLines.push(hasDelta ? `| ${l} | **${v}** | ${d} |` : `| ${l} | **${v}** |`);
            }
            out.push('', ...tableLines, '');
            i = endIndex;
            continue;
          }
        }
      }
      activeFence = { char: opener.char, size: opener.size };
      out.push(line);
      continue;
    }

    const trimmed = stripLeading3(line);
    const detailsSummary = parseFeishuDetailsHeader(trimmed);
    if (detailsSummary !== undefined) {
      const { body, endIndex } = collectFeishuColonBlock(lines, i + 1);
      const inner = normalizeFeishuRichBlocks(body, depth + 1);
      out.push('', quoteBlock(detailsSummary || 'Details', inner), '');
      i = endIndex;
      continue;
    }

    if (/^:::tabs[ \t]*$/i.test(trimmed)) {
      const collected = collectFeishuTabs(lines, i + 1);
      if (collected) {
        for (const tab of collected.tabs) {
          const inner = normalizeFeishuRichBlocks(tab.body, depth + 1).trim();
          out.push('', `**${tab.label}**`, ...(inner ? ['', inner] : []), '');
        }
        i = collected.endIndex;
        continue;
      }
    }

    const callout = parseFeishuCalloutHeader(trimmed);
    if (callout) {
      const { body, endIndex } = collectFeishuColonBlock(lines, i + 1);
      const inner = normalizeFeishuRichBlocks(body, depth + 1);
      const label = FEISHU_CALLOUT_LABELS[callout.tone] ?? 'Note';
      const heading = callout.title ? `${label} · ${callout.title}` : label;
      out.push('', quoteBlock(heading, inner), '');
      i = endIndex;
      continue;
    }

    out.push(line);
  }
  return out.join('\n');
}

function isEscapedAt(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) slashes += 1;
  return slashes % 2 === 1;
}

function scanInlineCodeMask(line: string, state: { backticks: number | undefined }): boolean[] {
  const mask = new Array<boolean>(line.length).fill(false);
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      let end = i;
      while (end < line.length && line[end] === '`') end += 1;
      const run = end - i;
      if (!isEscapedAt(line, i)) {
        if (state.backticks === undefined) state.backticks = run;
        else if (state.backticks === run) state.backticks = undefined;
      }
      for (let k = i; k < end; k++) mask[k] = true;
      i = end;
      continue;
    }
    if (state.backticks !== undefined) mask[i] = true;
    i += 1;
  }
  return mask;
}

function findUnescapedPair(line: string, pair: string, from: number, mask: readonly boolean[]): number {
  for (let i = from; i <= line.length - 2; i++) {
    if (mask[i] || mask[i + 1]) continue;
    if (line[i] === pair[0] && line[i + 1] === pair[1] && !isEscapedAt(line, i)) return i;
  }
  return -1;
}

function rewriteInlineSlashParens(line: string, mask: readonly boolean[]): string {
  if (!line.includes('\\(')) return line;
  let out = '';
  let pos = 0;
  while (pos < line.length) {
    const open = findUnescapedPair(line, '\\(', pos, mask);
    if (open < 0) { out += line.slice(pos); break; }
    const close = findUnescapedPair(line, '\\)', open + 2, mask);
    if (close < 0) { out += line.slice(pos); break; }
    const inner = line.slice(open + 2, close).trim();
    if (!inner) { out += line.slice(pos, close + 2); pos = close + 2; continue; }
    out += line.slice(pos, open) + inlineCode(inner);
    pos = close + 2;
  }
  return out;
}

function normalizeFeishuSlashMath(md: string): string {
  if (!md.includes('\\(') && !md.includes('\\[')) return md;
  const lines = md.split('\n').map(line => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const out: string[] = [];
  let activeFence: { char: '`' | '~'; size: number } | undefined;
  const codeState: { backticks: number | undefined } = { backticks: undefined };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (activeFence) {
      if (closesFenceLine(line, activeFence.char, activeFence.size)) activeFence = undefined;
      out.push(line);
      continue;
    }
    if (!line.trim()) codeState.backticks = undefined;
    const opener = parseFenceOpener(line);
    if (opener) {
      activeFence = { char: opener.char, size: opener.size };
      codeState.backticks = undefined;
      out.push(line);
      continue;
    }

    const mask = scanInlineCodeMask(line, codeState);
    const open = findUnescapedPair(line, '\\[', 0, mask);
    if (open >= 0) {
      let endIdx = -1;
      let closePos = -1;
      const sameLineClose = findUnescapedPair(line, '\\]', open + 2, mask);
      if (sameLineClose >= 0) {
        endIdx = i;
        closePos = sameLineClose;
      } else {
        for (let j = i + 1; j < lines.length; j++) {
          const nextLine = lines[j]!;
          if (parseFenceOpener(nextLine)) break;
          const nextMask = scanInlineCodeMask(nextLine, { backticks: undefined });
          const found = findUnescapedPair(nextLine, '\\]', 0, nextMask);
          if (found >= 0) { endIdx = j; closePos = found; break; }
        }
      }
      if (endIdx >= 0 && closePos >= 0) {
        const quotePrefix = /^(?:[ \t]*>[ \t]?)+/.exec(line)?.[0] ?? '';
        const stripQuote = (value: string) => (quotePrefix ? value.replace(/^(?:[ \t]*>[ \t]?)+/, '') : value);
        const before = rewriteInlineSlashParens(line.slice(0, open), mask.slice(0, open));
        const endLine = lines[endIdx]!;
        const afterRaw = endLine.slice(closePos + 2);
        const afterMask = scanInlineCodeMask(afterRaw, { backticks: undefined });
        const after = rewriteInlineSlashParens(afterRaw, afterMask).trim();

        const mathLines: string[] = [];
        if (endIdx === i) {
          const mid = line.slice(open + 2, closePos).trim();
          if (mid) mathLines.push(mid);
        } else {
          const first = line.slice(open + 2).trim();
          if (first) mathLines.push(first);
          for (let j = i + 1; j < endIdx; j++) mathLines.push(stripQuote(lines[j]!));
          const last = stripQuote(endLine.slice(0, closePos)).trim();
          if (last) mathLines.push(last);
        }

        const inner = mathLines.join('\n').trim();
        if (inner) {
          const beforeText = stripQuote(before).trim();
          if (beforeText) out.push(before.trimEnd());
          if (quotePrefix) {
            for (const part of inner.split('\n')) out.push(`${quotePrefix}${part.trim() ? inlineCode(part.trim()) : ''}`);
          } else {
            out.push('', fence(inner), '');
          }
          if (after) out.push(`${quotePrefix}${after}`);
          codeState.backticks = undefined;
          i = endIdx;
          continue;
        }
      }
    }

    out.push(rewriteInlineSlashParens(line, mask));
  }
  return out.join('\n');
}

/**
 * Safely degrades declarative rich blocks (`:::callout`, `:::details`, `:::tabs`,
 * `riffet:metrics`/`riffet:kv`, `riffet:steps`) and LaTeX slash math (`\(...\)`, `\[...\]`)
 * into native Feishu card Markdown structures (quotes, bold headings, lists, tables, code).
 */
export function normalizeRichBlocksForFeishu(md: string): string {
  if (!md.includes(':::') && !/riffet:(?:metrics|kv|steps)/i.test(md) && !md.includes('\\(') && !md.includes('\\[')) {
    return md;
  }
  return normalizeFeishuSlashMath(normalizeFeishuRichBlocks(md));
}

/** Case-insensitive index of an ASCII tag literal, without lowercasing the whole text (which can change length for some Unicode). */
function indexOfAsciiCi(text: string, needle: string, from: number): number {
  for (let i = from; i + needle.length <= text.length; i += 1) {
    let match = true;
    for (let j = 0; j < needle.length; j += 1) {
      const code = text.charCodeAt(i + j)!;
      const folded = code >= 65 && code <= 90 ? code + 32 : code;
      if (folded !== needle.charCodeAt(j)) { match = false; break; }
    }
    if (match) return i;
  }
  return -1;
}

/**
 * `<font>` is an inline span Feishu keeps on one line: a span that crosses a line break leaks its
 * closing tag as literal text. Split every multi-line span into one single-line span per non-blank
 * line before the card element is serialized.
 *
 * This is a deterministic line scan rather than a post-render regex patch: the opening tag is reused
 * on each line, blank lines are left untouched, and angle brackets that are ordinary text are never
 * touched. It mirrors the former regex patch's output exactly.
 */
export function splitFontSpansToLines(text: string): string {
  if (indexOfAsciiCi(text, '<font', 0) < 0) return text;
  let out = '';
  let cursor = 0;
  let searchFrom = 0;
  for (;;) {
    const openAt = indexOfAsciiCi(text, '<font', searchFrom);
    if (openAt < 0) {
      out += text.slice(cursor);
      break;
    }
    const nameEnd = openAt + '<font'.length;
    // The regex's `\b` after `font`: a word character means a different tag name (`<fontx>`).
    const nextCode = text.charCodeAt(nameEnd) ?? 0;
    const isWord = (nextCode >= 48 && nextCode <= 57) || (nextCode >= 65 && nextCode <= 90) || (nextCode >= 97 && nextCode <= 122) || nextCode === 95;
    if (isWord) {
      searchFrom = nameEnd;
      continue;
    }
    const openEnd = text.indexOf('>', nameEnd);
    if (openEnd < 0) {
      out += text.slice(cursor);
      break;
    }
    const openTagEnd = openEnd + 1;
    const closeAt = indexOfAsciiCi(text, '</font>', openTagEnd);
    if (closeAt < 0) {
      out += text.slice(cursor);
      break;
    }
    const closeEnd = closeAt + '</font>'.length;
    out += text.slice(cursor, openAt);
    const open = text.slice(openAt, openTagEnd);
    const inner = text.slice(openTagEnd, closeAt);
    if (!inner.includes('\n')) {
      out += text.slice(openAt, closeEnd);
    } else {
      out += inner.split('\n').map(line => (line.trim() ? `${open}${line}</font>` : line)).join('\n');
    }
    cursor = closeEnd;
    searchFrom = closeEnd;
  }
  return out;
}

const markdown = (content: string): CardElement => ({ tag: 'markdown', content: splitFontSpansToLines(content) });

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

/**
 * Resolve only literal links from the original tree. Rich blocks may turn code into prose later.
 * Private markers survive Markdown cleanup and are replaced only after raw Feishu tags are escaped.
 */
export function rewriteMentionLinks(source: string, options: RenderOptions = {}, markers = new Map<string, string>()): string {
  if (!/mention:/i.test(source)) return source;
  const edits: Edit[] = [];
  const selected = new Set<string>();
  const containers: string[] = [];
  const visit = (nodes: RootContent[], active: boolean): void => {
    let brackets = 0;
    for (const node of nodes) {
      // CommonMark turns an outer link into text when its label contains another link.
      if (node.type === 'text') {
        const raw = source.slice(startOf(node), endOf(node));
        for (const [mark] of raw.matchAll(/\\.|[\[\]]/gs)) {
          if (mark === '[') brackets++;
          else if (mark === ']') brackets = Math.max(0, brackets - 1);
        }
      } else if (node.type === 'html') {
        // A comment can contain apparent closing tags. Only a matching end tag exits a container.
        for (const [tag, close, kind] of node.value.matchAll(/<!--[\s\S]*?-->|<(\/?)(code|pre|kbd|samp|del|strike|s|a|blockquote|q)\b[^>]*>/gi)) {
          if (!kind || tag.endsWith('/>')) continue;
          if (!close) containers.push(kind.toLowerCase());
          else if (containers.at(-1) === kind.toLowerCase()) containers.pop();
        }
      } else if (node.type === 'link' && /^mention:/i.test(node.url)) {
        const start = startOf(node), end = endOf(node);
        if (start === undefined || end === undefined) continue;
        const ref = node.url.slice('mention:'.length);
        const name = node.children.length === 1 && node.children[0]?.type === 'text' ? node.children[0].value : undefined;
        const candidate = active && !brackets && !containers.length && name && ref !== 'all' && /^[A-Za-z0-9_-]{1,64}$/.test(ref)
          ? options.inlineMentions?.find(person => person.ref === ref && person.name === name) : undefined;
        let before = start - 2;
        while (source[before] === '\\') before--;
        if (candidate && isOpenId(candidate.id) && !selected.has(candidate.id) && selected.size < 5 &&
          (start - 2 - before) % 2 === 0 && source[start - 2] !== '!' &&
          source.slice(start - 1, end) === `@[${name}](mention:${ref})`) {
          // Retried parts keep the original five-person limit even if some recipients were notified.
          selected.add(candidate.id);
          if (!options.mentioned?.has(candidate.id)) {
            const token = randomUUID();
            markers.set(token, candidate.id);
            edits.push({ start: start - 1, end, text: token });
            continue;
          }
        }
        edits.push({ start, end, text: linkText(source, node) });
      } else if (node.type === 'table') {
        // Header cells are plain text and repeated on every split. Code tables cannot notify.
        const native = active && !options.single && options.tables !== 'code' && node.children.every(row => row.children.length <= MAX_TABLE_COLUMNS);
        node.children.forEach((row, i) => visit(row.children, native && i > 0));
      } else if ('children' in node) {
        visit(node.children, active && !brackets && node.type !== 'blockquote' && node.type !== 'delete' && node.type !== 'footnoteDefinition' && node.type !== 'link' && node.type !== 'linkReference');
      }
    }
  };
  visit(readingParser.parse(source).children, Boolean(options.inlineMentions?.length));
  return applyEdits(source, 0, source.length, edits);
}

export function renderMarkdown(source: string, options: RenderOptions = {}): CardElement[] {
  const markers = new Map<string, string>();
  const normalized = normalizeRichBlocksForFeishu(rewriteMentionLinks(source, options, markers));
  let cleaned = escapeMentionMarkup(cleanInline(normalized, options.media));
  for (const [token, id] of markers) {
    if (!cleaned.includes(token)) continue;
    cleaned = cleaned.replace(token, `<at id=${id}></at>`);
    options.mentioned?.add(id);
  }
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
