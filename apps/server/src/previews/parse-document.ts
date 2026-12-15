import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkCjkFriendlyGfmStrikethrough from 'remark-cjk-friendly-gfm-strikethrough';
import remarkRehype from 'remark-rehype';
import rehypeKatex from 'rehype-katex';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import { toHtml } from 'hast-util-to-html';
import { randomUUID } from 'node:crypto';
import { DOMParser, type Node as XmlNode, type Element as XmlElement } from '@xmldom/xmldom';
import { parse as parseYaml } from 'yaml';
import { escapeHtml } from './document.js';
import { decodePreviewText } from './formats.js';
import { structuredTree } from './parse-structured.js';
import type { PreviewFragment, PreviewParseInput } from './parse.js';

const mathOptions = { trust: false, strict: 'ignore' as const, throwOnError: false, maxExpand: 1000, maxSize: 20 };
const imageUrl = (value: string): boolean => /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml);base64,[A-Za-z0-9+/=\s]+$/i.test(value);
const attachmentImageUrl = (value: string): boolean => /^attachment:[a-f0-9-]{36}$/i.test(value);
const localImageUrl = (value: string): boolean => value.length > 0 && !/^[a-z][a-z0-9+.-]*:/i.test(value)
  && !/^[\\/]{2}/.test(value) && !/^[#?]/.test(value);
const markdownImageUrl = (value: string): boolean => imageUrl(value) || attachmentImageUrl(value) || localImageUrl(value);
const imageToken = (value: string): boolean => /^riffet-preview-image-[a-f0-9]{32}$/.test(value);
type Root = Parameters<ReturnType<typeof rehypeRaw>>[0];
type Element = Extract<Root['children'][number], { type: 'element' }>;
type Child = Root['children'][number];
type ImageReference = NonNullable<PreviewFragment['images']>[number];

// Start with GitHub's schema. Source HTML cannot supply styles, scripts or executable attributes;
// KaTeX runs only after the untrusted tree has been cleaned.
const markdownSchema: typeof defaultSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    '*': ['align', 'alt', 'height', 'width', 'media', 'id', 'title', 'open', 'colSpan', 'rowSpan', 'start', 'lang'],
    code: [...(defaultSchema.attributes?.code ?? []), ['className', 'math-inline', 'math-display']],
    img: [...(defaultSchema.attributes?.img ?? []), 'srcSet'],
  },
  protocols: { ...defaultSchema.protocols, src: [...(defaultSchema.protocols?.src ?? []), 'data', 'attachment'] },
  strip: [...(defaultSchema.strip ?? []), 'style', 'iframe', 'object', 'embed', 'form', 'textarea', 'button', 'select', 'template', 'meta', 'link', 'base'],
};

/** srcset URLs end at whitespace, including when a data URL contains commas. */
function imageCandidates(value: unknown): { url: string; descriptor: string }[] {
  if (typeof value !== 'string') return [];
  const candidates: { url: string; descriptor: string }[] = [];
  let index = 0;
  while (index < value.length && candidates.length < 16) {
    while (index < value.length && /[\s,]/.test(value[index]!)) index++;
    if (index >= value.length) break;
    let end = index;
    while (end < value.length && !/\s/.test(value[end]!)) end++;
    const word = value.slice(index, end);
    let url = word.replace(/,+$/, '');
    let descriptor = '';
    if (word === url) {
      const comma = value.indexOf(',', end);
      descriptor = value.slice(end, comma < 0 ? value.length : comma).trim();
      index = comma < 0 ? value.length : comma + 1;
    } else index = end;
    if (url && /^(?:[1-9]\d*w|(?:\d+(?:\.\d+)?|\.\d+)x)?$/.test(descriptor) && markdownImageUrl(url)) candidates.push({ url, descriptor });
  }
  return candidates;
}

/** Select the Riffet theme before embedding: the system color scheme can differ on another device. */
function collectMarkdownImages(dark: boolean, images: ImageReference[]) {
  return (tree: Root): void => {
    const tokenize = (sources: string[]): string => {
      const [source] = sources;
      if (!source) return '';
      if (imageUrl(source)) return source;
      const token = `riffet-preview-image-${randomUUID().replace(/-/g, '')}`;
      images.push({ token, sources: [...new Set(sources.filter(markdownImageUrl))] });
      return token;
    };
    const walk = (parent: Root | Element): void => {
      const next: Child[] = [];
      for (const child of parent.children) {
        if (child.type !== 'element') { next.push(child); continue; }
        let element = child;
        if (element.tagName === 'picture') {
          const fallback = element.children.find((part): part is Element => part.type === 'element' && part.tagName === 'img');
          if (!fallback) continue;
          const requested = dark ? 'dark' : 'light';
          const source = element.children.find(part => part.type === 'element' && part.tagName === 'source'
            && /^\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/i.exec(String(part.properties.media ?? ''))?.[1]?.toLowerCase() === requested);
          const candidates = source?.type === 'element' ? imageCandidates(source.properties.srcSet) : [];
          element = fallback;
          if (candidates.length) element.properties.srcSet = candidates.map(item => `${item.url}${item.descriptor ? ` ${item.descriptor}` : ''}`).join(', ');
          else delete element.properties.srcSet;
        }
        if (element.tagName === 'source') continue;
        if (element.tagName === 'a' && typeof element.properties.href === 'string' && element.properties.href.startsWith('#')) {
          // The sanitizer prefixes IDs twice when GFM already supplied its own prefix.
          const target = element.properties.href.slice(1);
          element.properties.href = `#${target.startsWith('user-content-fn') ? defaultSchema.clobberPrefix : target.startsWith('user-content-') ? '' : defaultSchema.clobberPrefix}${target}`;
        }
        if (element.tagName === 'img') {
          const fallback = String(element.properties.src ?? '');
          const candidates = imageCandidates(element.properties.srcSet);
          delete element.properties.srcSet;
          const sources = [...candidates.map(item => item.url), ...(markdownImageUrl(fallback) ? [fallback] : [])];
          if (sources.length) element.properties.src = tokenize(sources);
          else delete element.properties.src;
        }
        walk(element);
        next.push(element);
      }
      parent.children = next;
    };
    walk(tree);
  };
}

function imageSize(value: unknown): string | undefined {
  const size = Number(value);
  return size > 0 && size <= 4096 ? `${size}px` : undefined;
}

function applyMarkdownHtmlPolicy(parent: Root | Element): void {
  for (const [index, element] of parent.children.entries()) {
    if (element.type !== 'element') continue;
    if (element.tagName === 'img') {
      const { src, width, height, alt = '' } = element.properties;
      if (typeof src !== 'string' || !(markdownImageUrl(src) || imageToken(src))) {
        parent.children[index] = { type: 'element', tagName: 'span', properties: {}, children: [{ type: 'text', value: String(alt) }] };
        continue;
      }
      const imageWidth = typeof width === 'string' && /^(?:100|[1-9]?\d)%$/.test(width) ? width : imageSize(width);
      const imageHeight = imageSize(height);
      const style = [imageWidth && `width:${imageWidth}`, imageHeight && `height:${imageHeight}`].filter(Boolean).join(';');
      element.properties = { src, alt, loading: 'lazy', decoding: 'async', ...(style ? { style } : {}) };
    }
    if (element.tagName === 'th' || element.tagName === 'td') {
      const { align } = element.properties;
      delete element.properties.align;
      // The preview stylesheet sets text-align, so GFM table alignment needs an inline value.
      if (typeof align === 'string' && /^[a-z-]+$/i.test(align)) element.properties.style = `text-align:${align}`;
    }
    // The sanitizer keeps href on links and cite on quotes and edits. Only fragment URLs survive.
    if (typeof element.properties.href === 'string' && !element.properties.href.startsWith('#')) element.properties.href = '';
    if (typeof element.properties.cite === 'string' && !element.properties.cite.startsWith('#')) element.properties.cite = '';
    applyMarkdownHtmlPolicy(element);
  }
}

type MetricItem = { label: string; value: string; delta: string };
type StepStatus = 'done' | 'active' | 'pending' | 'error';
type StepItem = { status: StepStatus; title: string; detail: string };

const CALLOUT_LABELS: Record<string, string> = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution',
};
const METRIC_TONES = new Set([
  'neutral', 'accent', 'info', 'primary', 'success', 'positive', 'good', 'ok',
  'warning', 'warn', 'danger', 'error', 'negative', 'bad',
]);
const STEP_STATUS_SYMBOLS: Record<StepStatus, string> = {
  done: '✓',
  active: '▸',
  pending: '○',
  error: '✕',
};

function parseFenceOpen(line: string): { char: '`' | '~'; size: number; rest: string } | undefined {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return undefined;
  const char = match[1]![0] as '`' | '~';
  if (char === '`' && match[2]!.includes('`')) return undefined;
  return { char, size: match[1]!.length, rest: match[2]! };
}

function isFenceClose(line: string, char: '`' | '~', size: number): boolean {
  const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
  return Boolean(match && match[1]![0] === char && match[1]!.length >= size);
}

const stripIndent3 = (line: string): string => line.replace(/^ {1,3}/, '');
const isColonCloser = (trimmed: string): boolean => /^:{3,}[ \t]*$/.test(trimmed);
const isColonOpener = (trimmed: string): boolean => /^:{3,}[A-Za-z]/.test(trimmed);

function scalarString(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function parseMetricsBlock(body: string): { title: string; items: MetricItem[] } | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(obj?.items) ? obj.items : Array.isArray(obj?.metrics) ? obj.metrics : undefined;
      if (arr) {
        const title = typeof obj?.title === 'string' ? obj.title.trim() : '';
        const items: MetricItem[] = [];
        for (const entry of arr) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { items.length = 0; break; }
          const rec = entry as Record<string, unknown>;
          const label = scalarString(rec.label ?? rec.name);
          const value = scalarString(rec.value);
          if (!label || !value) { items.length = 0; break; }
          items.push({ label, value, delta: scalarString(rec.delta) ?? '' });
        }
        if (items.length) return { title, items };
      }
    } catch { /* fall through to line syntax */ }
  }
  let title = '';
  const items: MetricItem[] = [];
  for (const raw of trimmed.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (!line.includes('|') && !title && /^title:/i.test(line)) {
      title = line.slice(6).trim();
      continue;
    }
    if (line.includes('|')) {
      const parts = line.split('|').map(part => part.trim());
      if (parts.length >= 2 && parts[0] && parts[1]) {
        const third = parts[2] ?? '';
        const delta = parts.length === 3 && METRIC_TONES.has(third.toLowerCase()) ? '' : third;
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

function parseStepStatus(raw: string): StepStatus | undefined {
  switch (raw.trim().toLowerCase()) {
    case 'done': case 'complete': case 'completed': case 'ok': case 'success': case 'x': case '✓': return 'done';
    case 'active': case 'running': case 'in_progress': case 'in-progress': case 'current': case '*': case '>': return 'active';
    case 'pending': case 'todo': case 'queued': case 'waiting': case '': return 'pending';
    case 'error': case 'fail': case 'failed': case '!': return 'error';
    default: return undefined;
  }
}

function parseStepsBlock(body: string): StepItem[] | undefined {
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(obj?.steps) ? obj.steps : Array.isArray(obj?.items) ? obj.items : undefined;
      if (arr) {
        const items: StepItem[] = [];
        for (const entry of arr) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { items.length = 0; break; }
          const rec = entry as Record<string, unknown>;
          const title = typeof (rec.title ?? rec.label) === 'string' ? String(rec.title ?? rec.label).trim() : '';
          if (!title) { items.length = 0; break; }
          const status = typeof rec.status === 'string' ? parseStepStatus(rec.status) ?? 'pending' : 'pending';
          const detail = typeof (rec.detail ?? rec.description) === 'string' ? String(rec.detail ?? rec.description).trim() : '';
          items.push({ status, title, detail });
        }
        if (items.length) return items;
      }
    } catch { /* fall through to line syntax */ }
  }
  const items: StepItem[] = [];
  for (const raw of trimmed.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    line = line.replace(/^(?:[-*+]|\d{1,9}[.)])[ \t]+/, '');
    let status: StepStatus = 'pending';
    if (line.startsWith('[')) {
      const close = line.indexOf(']');
      if (close > 0) {
        const parsed = parseStepStatus(line.slice(1, close));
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

function parseDetailsDirective(trimmed: string): { open: boolean; summary: string } | undefined {
  if (!/^:::details(?=$|[\s[{])/i.test(trimmed)) return undefined;
  let rest = trimmed.slice(':::details'.length);
  let open = false;
  if (rest.startsWith('{')) {
    const close = rest.indexOf('}');
    if (close < 0) return undefined;
    if (rest.slice(1, close).trim().toLowerCase() === 'open') open = true;
    rest = rest.slice(close + 1);
  }
  if (!rest) return { open, summary: '' };
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close < 0) return undefined;
    const summary = rest.slice(1, close).trim();
    const tail = rest.slice(close + 1).trim().toLowerCase();
    if (tail === 'open' || tail === '{open}') open = true;
    return { open, summary };
  }
  if (/^[ \t]/.test(rest)) return { open, summary: rest.trim() };
  return undefined;
}

function parseCalloutDirective(trimmed: string): { tone: string; title: string } | undefined {
  if (!/^:::callout(?=$|[\s[])/i.test(trimmed)) return undefined;
  const rest = trimmed.slice(':::callout'.length);
  if (!rest.trim()) return { tone: 'note', title: '' };
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']');
    if (close < 0) return undefined;
    const tone = rest.slice(1, close).trim().toLowerCase();
    if (!(tone in CALLOUT_LABELS)) return undefined;
    return { tone, title: rest.slice(close + 1).trim() };
  }
  if (/^[ \t]/.test(rest)) {
    const s = rest.trim();
    const space = s.search(/\s/);
    const tone = (space < 0 ? s : s.slice(0, space)).toLowerCase();
    if (!(tone in CALLOUT_LABELS)) return undefined;
    return { tone, title: space < 0 ? '' : s.slice(space).trim() };
  }
  return undefined;
}

function parseTabDirective(trimmed: string): string | undefined {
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

function collectColonBlock(lines: readonly string[], start: number): { body: string; endIndex: number } {
  if (start >= lines.length) return { body: '', endIndex: lines.length - 1 };
  const body: string[] = [];
  let fence: { char: '`' | '~'; size: number } | undefined;
  let depth = 1;
  let endIndex = lines.length - 1;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      if (isFenceClose(line, fence.char, fence.size)) fence = undefined;
      body.push(line);
      continue;
    }
    const opener = parseFenceOpen(line);
    if (opener) { fence = { char: opener.char, size: opener.size }; body.push(line); continue; }
    const trimmed = stripIndent3(line);
    if (isColonCloser(trimmed)) {
      depth -= 1;
      if (depth === 0) { endIndex = i; break; }
      body.push(line);
    } else if (isColonOpener(trimmed)) {
      depth += 1;
      body.push(line);
    } else {
      body.push(line);
    }
  }
  return { body: body.join('\n'), endIndex };
}

function collectTabsBlock(lines: readonly string[], start: number): { tabs: Array<{ label: string; body: string }>; endIndex: number } | undefined {
  const tabs: Array<{ label: string; body: string }> = [];
  let currentLabel: string | undefined;
  let currentLines: string[] = [];
  let fence: { char: '`' | '~'; size: number } | undefined;
  let innerDepth = 0;
  let endIndex = lines.length - 1;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      if (isFenceClose(line, fence.char, fence.size)) fence = undefined;
      if (currentLabel !== undefined) currentLines.push(line);
      continue;
    }
    const opener = parseFenceOpen(line);
    if (opener) {
      fence = { char: opener.char, size: opener.size };
      if (currentLabel !== undefined) currentLines.push(line);
      continue;
    }
    const trimmed = stripIndent3(line);
    if (innerDepth === 0) {
      const label = parseTabDirective(trimmed);
      if (label !== undefined) {
        if (currentLabel !== undefined) { tabs.push({ label: currentLabel, body: currentLines.join('\n') }); currentLines = []; }
        currentLabel = label;
        continue;
      }
    }
    if (isColonCloser(trimmed)) {
      if (innerDepth > 0) {
        innerDepth -= 1;
        if (currentLabel !== undefined) currentLines.push(line);
        continue;
      }
      if (currentLabel !== undefined) {
        tabs.push({ label: currentLabel, body: currentLines.join('\n') });
        currentLabel = undefined;
        currentLines = [];
        const nextNonEmpty = lines.slice(i + 1).map(stripIndent3).find(item => item.trim().length > 0);
        if (nextNonEmpty && (parseTabDirective(nextNonEmpty) !== undefined || isColonCloser(nextNonEmpty))) continue;
      }
      endIndex = i;
      break;
    }
    if (isColonOpener(trimmed) && currentLabel !== undefined) innerDepth += 1;
    if (currentLabel !== undefined) currentLines.push(line);
  }
  if (currentLabel !== undefined) tabs.push({ label: currentLabel, body: currentLines.join('\n') });
  return tabs.length ? { tabs, endIndex } : undefined;
}

/** Safely lowers declarative rich directives (`riffet:metrics`, `riffet:steps`, `:::details`, `:::callout`, `:::tabs`) before `remark` parses them. */
function normalizeRichDirectives(source: string, depth = 0): string {
  if (depth >= 2 || (!source.includes(':::') && !/riffet:(?:metrics|kv|steps)/i.test(source))) return source;
  const lines = source.split('\n').map(line => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const out: string[] = [];
  let fence: { char: '`' | '~'; size: number } | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      if (isFenceClose(line, fence.char, fence.size)) fence = undefined;
      out.push(line);
      continue;
    }
    const opener = parseFenceOpen(line);
    if (opener) {
      const token = opener.rest.trim().split(/[\s,]+/)[0]?.toLowerCase() ?? '';
      if (token === 'riffet:metrics' || token === 'riffet:kv' || token === 'riffet:steps') {
        const bodyLines: string[] = [];
        let endIndex = lines.length - 1;
        for (let j = i + 1; j < lines.length; j++) {
          if (isFenceClose(lines[j]!, opener.char, opener.size)) { endIndex = j; break; }
          bodyLines.push(lines[j]!);
        }
        const body = bodyLines.join('\n');
        if (token === 'riffet:steps') {
          const steps = parseStepsBlock(body);
          if (steps) {
            const list = steps.map((step, index) => {
              const title = step.title.replace(/\s+/g, ' ');
              const detail = step.detail.replace(/\s+/g, ' ');
              return `${index + 1}. ${STEP_STATUS_SYMBOLS[step.status]} **${title}**${detail ? ` — ${detail}` : ''}`;
            }).join('\n');
            out.push('', list, '');
            i = endIndex;
            continue;
          }
        } else {
          const metrics = parseMetricsBlock(body);
          if (metrics) {
            const hasDelta = metrics.items.some(item => item.delta.length > 0);
            const heading = metrics.title ? `<h4>${escapeHtml(metrics.title)}</h4>` : '';
            const header = `<thead><tr><th>Metric</th><th>Value</th>${hasDelta ? '<th>Delta</th>' : ''}</tr></thead>`;
            const rows = metrics.items.map(item =>
              `<tr><td>${escapeHtml(item.label)}</td><td><strong>${escapeHtml(item.value)}</strong></td>${hasDelta ? `<td>${escapeHtml(item.delta)}</td>` : ''}</tr>`,
            ).join('');
            out.push('', `<section>${heading}<table>${header}<tbody>${rows}</tbody></table></section>`, '');
            i = endIndex;
            continue;
          }
        }
      }
      fence = { char: opener.char, size: opener.size };
      out.push(line);
      continue;
    }

    const trimmed = stripIndent3(line);
    const details = parseDetailsDirective(trimmed);
    if (details) {
      const { body, endIndex } = collectColonBlock(lines, i + 1);
      const inner = normalizeRichDirectives(body, depth + 1).trim();
      out.push('', `<details${details.open ? ' open' : ''}>`, `<summary>${escapeHtml(details.summary || 'Details')}</summary>`, '', inner, '', '</details>', '');
      i = endIndex;
      continue;
    }

    if (/^:::tabs[ \t]*$/i.test(trimmed)) {
      const collected = collectTabsBlock(lines, i + 1);
      if (collected) {
        for (const [index, tab] of collected.tabs.entries()) {
          const inner = normalizeRichDirectives(tab.body, depth + 1).trim();
          out.push('', `<details${index === 0 ? ' open' : ''}>`, `<summary>${escapeHtml(tab.label)}</summary>`, '', inner, '', '</details>', '');
        }
        i = collected.endIndex;
        continue;
      }
    }

    const callout = parseCalloutDirective(trimmed);
    if (callout) {
      const { body, endIndex } = collectColonBlock(lines, i + 1);
      const inner = normalizeRichDirectives(body, depth + 1).trim();
      const label = CALLOUT_LABELS[callout.tone] ?? 'Note';
      const heading = callout.title ? `${label}: ${callout.title}` : label;
      out.push('', '<blockquote>', `<p><strong>${escapeHtml(heading)}</strong></p>`, '', inner, '', '</blockquote>', '');
      i = endIndex;
      continue;
    }

    out.push(line);
  }
  return out.join('\n');
}

/** Parse only sanitized HTML; the parent process resolves selected local image tokens. */
function markdownHtml(source: string, dark: boolean, images: ImageReference[]): string {
  const prepared = normalizeRichDirectives(source);
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm, { singleTilde: false })
    .use(remarkCjkFriendly)
    .use(remarkCjkFriendlyGfmStrikethrough, { singleTilde: false })
    .use(remarkMath)
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeRaw)
    .use(rehypeSanitize, markdownSchema)
    .use(() => collectMarkdownImages(dark, images))
    .use(rehypeKatex, mathOptions);
  const tree = processor.runSync(processor.parse(prepared), prepared);
  applyMarkdownHtmlPolicy(tree);
  return toHtml(tree);
}

function formatFrontmatterValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value) && value.every(item => item === null || ['string', 'number', 'boolean'].includes(typeof item))) {
    return value.map(item => String(item ?? '')).join(', ');
  }
  return JSON.stringify(value);
}

function splitMarkdownFrontmatter(source: string): { metadata?: [string, string][]; body: string } {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
  if (!match) {
    const empty = /^\uFEFF?---\r?\n---(?:\r?\n|$)/.exec(source);
    return empty ? { body: source.slice(empty[0].length) } : { body: source };
  }
  try {
    const parsed = parseYaml(match[1]!);
    if (parsed === null && !match[1]!.trim()) return { body: source.slice(match[0].length) };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { body: source };
    const metadata = Object.entries(parsed as Record<string, unknown>).map(([key, value]): [string, string] => [key, formatFrontmatterValue(value)]);
    return { ...(metadata.length ? { metadata } : {}), body: source.slice(match[0].length) };
  } catch {
    return { body: source };
  }
}

export function markdownPreview({ data, theme }: PreviewParseInput): PreviewFragment {
  const text = decodePreviewText(data);
  if (text === undefined) throw new Error('无法读取 Markdown 文本编码');
  const { metadata, body } = splitMarkdownFrontmatter(text);
  const frontmatter = metadata?.length
    ? `<table class="frontmatter"><tbody>${metadata.map(([key, value]) => `<tr><td><code>${escapeHtml(key)}</code></td><td>${escapeHtml(value)}</td></tr>`).join('')}</tbody></table>`
    : '';
  const images: ImageReference[] = [];
  return { body: `<main class="document">${frontmatter}${markdownHtml(body, theme.dark, images)}</main>`, images };
}

/** Keep rich notebook output inert rather than trusting the notebook's saved HTML or JavaScript. */
function notebookHtml(source: string): string {
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(source)) return `<pre>${escapeHtml(source)}</pre>`;
  let document;
  try { document = new DOMParser({ locator: false, onError() {} }).parseFromString(`<html><body>${source}</body></html>`, 'text/html'); }
  catch { return `<pre>${escapeHtml(source)}</pre>`; }
  const allowed = new Set('p div span br hr b strong em i u s sub sup h1 h2 h3 h4 h5 h6 pre code blockquote ul ol li table thead tbody tfoot tr th td caption details summary img a'.split(' '));
  const dropped = new Set('script style iframe object embed template form input textarea button meta link base'.split(' '));
  let nodes = 20_000, characters = 1_000_000;
  function visit(node: XmlNode, depth: number): string {
    if (nodes-- <= 0 || characters <= 0 || depth > 64) return '';
    if (node.nodeType === 3 || node.nodeType === 4) {
      const text = (node.nodeValue ?? '').slice(0, Math.min(characters, 32_768));
      characters -= text.length;
      return escapeHtml(text);
    }
    if (node.nodeType !== 1 && node.nodeType !== 9) return '';
    const element = node as XmlElement;
    const tag = (element.tagName ?? '').toLowerCase();
    if (dropped.has(tag)) return '';
    if (tag === 'img') {
      const src = element.getAttribute('src') ?? '';
      const alt = element.getAttribute('alt') ?? '';
      return imageUrl(src) && src.length < 8_000_000 ? `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt.slice(0, 4096))}">` : escapeHtml(alt);
    }
    const children: string[] = [];
    for (let child = node.firstChild; child && nodes > 0 && characters > 0; child = child.nextSibling) children.push(visit(child, depth + 1));
    if (!allowed.has(tag)) return children.join('');
    const attrs = ['td', 'th'].includes(tag) ? ['colspan', 'rowspan'].map(name => {
      const value = Number(element.getAttribute(name));
      return Number.isInteger(value) && value > 0 && value <= 1000 ? ` ${name}="${value}"` : '';
    }).join('') : '';
    return `<${tag}${attrs}>${children.join('')}</${tag}>`;
  }
  return visit(document, 0);
}

const textOf = (value: unknown): string => Array.isArray(value) ? value.filter(part => typeof part === 'string').join('') : typeof value === 'string' ? value : '';
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export async function notebookPreview({ data, theme }: PreviewParseInput): Promise<PreviewFragment> {
  const text = decodePreviewText(data);
  if (text === undefined) throw new Error('无法读取 Notebook 文本编码');
  const notebook = record(JSON.parse(text));
  if (!Array.isArray(notebook.cells)) throw new Error('Notebook 缺少单元格');
  let characters = 2_000_000, imageBytes = 16_000_000;
  let clipped = notebook.cells.length > 500;
  const cells: string[] = [];
  const images: ImageReference[] = [];
  for (const raw of notebook.cells.slice(0, 500)) {
    if (characters <= 0) { clipped = true; break; }
    const cell = record(raw);
    let source = textOf(cell.source);
    if (source.length > Math.min(200_000, characters)) { source = source.slice(0, Math.min(200_000, characters)); clipped = true; }
    characters -= source.length;
    let body = cell.cell_type === 'markdown' ? markdownHtml(source, theme.dark, images) : `<pre><code>${escapeHtml(source)}</code></pre>`;
    if (Array.isArray(cell.outputs)) for (const rawOutput of cell.outputs.slice(0, 100)) {
      const output = record(rawOutput);
      const mime = record(output.data);
      let rendered = '';
      for (const type of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml']) {
        const original = textOf(mime[type]);
        if (!original) continue;
        const image = type === 'image/svg+xml' ? Buffer.from(original).toString('base64') : original.replace(/\s/g, '');
        if (image.length > imageBytes || !/^[A-Za-z0-9+/=]+$/.test(image)) { clipped = true; continue; }
        imageBytes -= image.length;
        rendered = `<img src="data:${type};base64,${image}" alt="">`;
        break;
      }
      if (!rendered && characters > 0) {
        const html = textOf(mime['text/html']);
        const value = html || textOf(mime['text/markdown']) || textOf(mime['text/plain']) || textOf(output.text)
          || (Array.isArray(output.traceback) ? textOf(output.traceback.map(line => String(line) + '\n')) : '');
        const limited = value.slice(0, Math.min(200_000, characters));
        characters -= limited.length;
        if (value.length > limited.length) clipped = true;
        if (limited) rendered = html ? notebookHtml(limited) : mime['text/markdown'] ? markdownHtml(limited, theme.dark, images) : `<pre>${escapeHtml(limited)}</pre>`;
        else if (mime['application/json']) {
          const size = JSON.stringify(mime['application/json']).length;
          const budget = Math.min(200_000, characters);
          rendered = structuredTree(mime['application/json'], budget);
          characters -= Math.min(size, budget);
          if (size > budget) clipped = true;
        }
      }
      if (rendered) body += `<div class="output">${rendered}</div>`;
    }
    const execution = typeof cell.execution_count === 'number' && Number.isFinite(cell.execution_count) ? `<small>[${cell.execution_count}]</small>` : '';
    cells.push(`<section class="cell">${execution}${body}</section>`);
  }
  return { body: `<main class="document">${cells.join('')}${clipped ? '<p class="muted">内容较多，仅显示前一部分</p>' : ''}</main>`, images };
}
