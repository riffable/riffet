import type { Nodes } from 'mdast';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import type { Segment } from './types.js';

const markdown = unified().use(remarkParse);
const mask = (value: string) => value.replace(/[^\r\n]/g, '\0');
const address = /(?:https?:\/\/|ftp:\/\/|www\.)[^\s<>。，！？；、]*/gi;

/** Keep UTF-16 offsets stable. Only prose and inline identifiers are audible, including link labels. */
export function speechText(source: string, breaks?: { offset: number; pause: string }[]) {
  let visible = '';
  const inline: [number, number][] = [];
  function visit(node: Nodes): void {
    if ('children' in node) {
      node.children.forEach((child, index) => {
        if (breaks && index && (node.type === 'root' || node.type === 'blockquote'
          || node.type === 'list' || node.type === 'listItem')) {
          const start = child.position!.start;
          const adjacentItem = (node.type === 'list'
            || (node.type === 'listItem' && child.type === 'list'))
            && start.line === node.children[index - 1].position!.end.line + 1;
          breaks.push({ offset: start.offset!, pause: adjacentItem ? '\n' : '\n\n' });
        }
        visit(child);
      });
      // Hide an address used as a label before its closing delimiter is
      // masked. Otherwise the URL can swallow the Chinese text that follows.
      if (node.type === 'link' || node.type === 'linkReference') {
        const start = node.position!.start.offset!;
        visible = visible.slice(0, start) + visible.slice(start).replace(address, mask);
      }
      return;
    }
    if (node.type === 'break') breaks?.push({ offset: node.position!.end.offset!, pause: '\n' });
    if (node.type !== 'text' && node.type !== 'inlineCode') return;
    const start = node.position!.start.offset!;
    const end = node.position!.end.offset!;
    visible += mask(source.slice(visible.length, start));
    const raw = source.slice(start, end);
    if (node.type === 'inlineCode') inline.push([start, end]);
    // Parsed text omits quote prefixes on wrapped lines. Pad to retain source boundaries.
    const value = breaks ? node.value.padEnd(raw.length, '\0') : node.type === 'inlineCode' ? raw.replace(/`/g, '\0') : raw;
    visible += node.type === 'inlineCode' ? value.replace(address, mask) : value;
  }
  // Parse the whole revision: the cursor may be inside a list, quote or unfinished fenced block.
  visit(markdown.parse(source));
  // CommonMark leaves bare links in prose. Hide their query punctuation before finding sentences.
  visible = visible.replace(address, mask);
  // Keep identifiers audible, but never break on punctuation inside them.
  let prose = '';
  for (const [start, end] of inline) {
    prose += visible.slice(prose.length, start) + mask(visible.slice(start, end));
  }
  return { visible, prose: prose + visible.slice(prose.length) };
}

/** Masking can hide punctuation but never adds it. Check the raw tail before parsing Markdown. */
const abbreviation = /(?:\b(?:dr|ms|mr|mrs|prof|vs|etc|fig|no|approx)|[a-z]\.[a-z])\.$/i;
export function nextSentenceEnd(text: string, offset: number): number | undefined {
  const stop = /(?:[。！？．｡!?]+|\.(?=\s))[”’」』）】〕》〉"')]*/g;
  stop.lastIndex = offset;
  for (let match; (match = stop.exec(text));) {
    // A trailing dot can still become a decimal or identifier. An ellipsis is a pause.
    if (text[match.index] === '.' && (text[match.index - 1] === '.'
      || abbreviation.test(text.slice(Math.max(offset, stop.lastIndex - 10), stop.lastIndex)))) continue;
    return stop.lastIndex;
  }
}

// ASCII commas also separate thousands. Wait for the space before trusting one.
const pause = /[，；]|[,;](?=\s)/g;

export function hasPause(text: string, offset: number): boolean {
  pause.lastIndex = offset;
  return pause.test(text);
}

export function nextClauseEnd(prose: string, offset: number, minChars = 0): number | undefined {
  // Skip short preambles in a single pass even on punctuation-heavy input.
  const letter = /[\p{L}\p{N}]/gu;
  letter.lastIndex = offset;
  for (let i = 0; i < 6; i++) if (!letter.test(prose)) return;
  pause.lastIndex = Math.max(letter.lastIndex, offset + minChars - 1);
  const match = pause.exec(prose);
  if (!match) return;
  const clause = prose.slice(offset, match.index).replaceAll('\0', '').trim();
  // Hold negations, conditions and phrases whose conclusion can still change.
  if (/[不没未（(“「]|并非|如果|只要|除非|虽然|尽管|但是|然而|而是/.test(clause)
    || /\b(?:if|unless|although|though|while|but|however|because|when|never|no|not|without|cannot)\b|n['’]t\b/i.test(clause)
    || /(?:可以|可能|应该|需要|因为|所以|而|但|却|的|是|…|\.)$/.test(clause)) return;
  if (match[0] === '，' && /\d$/.test(clause) && !/\D/.test(prose[match.index + 1] ?? '')) return;
  return pause.lastIndex;
}

// Only unambiguous, case-sensitive units in Chinese prose. Retain the literal value and precision.
// Paths, versions and inline code must keep their spelling even in mixed-language answers.
const units: Record<string, string> = {
  ms: '毫秒', s: '秒', KB: '千字节', MB: '兆字节', GB: '吉字节', TB: '太字节',
  Hz: '赫兹', kHz: '千赫兹', MHz: '兆赫兹', GHz: '吉赫兹',
};
const measurement = /(^|[^A-Za-z0-9_.,/\\])(\d[\d,]*(?:\.\d+)?)[ \t]*([KMGT]B(?:\/s)?|ms|s|Hz|kHz|MHz|GHz)(?![A-Za-z0-9_/\\]|\.[A-Za-z])/g;

function expandMeasurements(text: string, prose: string) {
  function expand(plain: string) {
    return plain.replaceAll('\0', '').replace(measurement, (literal, prefix: string, value: string, unit: string) => {
      if (value.includes(',') && !/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(value)) return literal;
      const number = value.replaceAll(',', '');
      if (!unit.endsWith('/s')) return prefix + number + units[unit];
      if (/[-+−–—~～]/.test(prefix)) return literal;
      return prefix + '每秒' + number + units[unit.slice(0, -2)];
    });
  }
  // Formatting may separate the number from its unit. Only the inline code
  // masked in prose but still visible in text needs to stay literal.
  let result = '', from = 0;
  for (const match of prose.matchAll(/\0+/g)) {
    const end = match.index + match[0].length;
    const code = text.slice(match.index, end);
    if (code === match[0]) continue;
    result += expand(text.slice(from, match.index)) + code;
    from = end;
  }
  return result + expand(text.slice(from));
}

export function nextSentence(
  { visible, prose }: ReturnType<typeof speechText>, offset: number, done: boolean, allowClause: boolean, expandUnits = false,
): Omit<Segment, 'key'> | undefined {
  // CommonMark treats an unfinished inline code span as literal prose.
  if (!done) {
    const open = prose.indexOf('`', offset);
    if (open >= 0) prose = prose.slice(0, open);
  }
  while (offset < visible.length) {
    let end = nextSentenceEnd(prose, offset);
    if (end === undefined && allowClause) end = nextClauseEnd(prose, offset);
    if (end === undefined) {
      if (!done) return;
      end = visible.length;
    }
    let start = offset;
    offset = end;
    while (start < end && /[\s\0]/.test(visible[start])) start++;
    while (end > start && /[\s\0]/.test(visible[end - 1])) end--;
    let text = visible.slice(start, end);
    if (expandUnits) {
      const sentence = prose.slice(start, end);
      if (/\p{Script=Han}/u.test(sentence)) text = expandMeasurements(text, sentence);
    }
    text = text.replaceAll('\0', '').replace(/\s+/g, ' ').replace(/ +([。！？；，、])/g, '$1');
    if (/[\p{L}\p{N}]/u.test(text)) return { start, end, text };
  }
}
