import { closesFence, fenceRun, removeContainerPrefix, type Fence } from '../../../../../packages/timeline/src/markdownSource';

/** A longer answer is cut cleanly at a structural boundary: a picture is for reading, not archiving. */
const MAX_CHARS = 12_000;
/** Pathological raw size guard (e.g. blank-line floods) so layout never stalls on huge inputs. */
const MAX_RAW_CHARS = MAX_CHARS * 4;
/** Past these limits the canvas fails or bloats in browsers (notably Safari); density scales down instead. */
const MAX_PIXELS_TALL = 16_384;
const MAX_PIXELS_AREA = 12_000_000;
/** Code lines longer than this fold awkwardly in the narrow card. */
export const NARROW_CODE_CHARS = 60;

const DIAGRAM_OR_MATH_FENCE = /^(?:mermaid|mmd|dot|graphviz|gv|plantuml|puml|uml|wsd|d2|vega|vega-lite|vegalite|vl|math|latex|tex)$/i;
const WIDE_TABLE_DELIMITER = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const TABLE_DELIMITER = /^\s*(?:\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?|\|\s*:?-{1,}:?\s*\|)\s*$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const ATX_HEADING = /^#{1,6}(?:[ \t]|$)/;
const STRUCTURAL_CONTAINER_START = /^(?:[ \t]+|[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|>)/;

/** A table, or code too wide for the narrow card, asks for the wide one. */
export function prefersWide(markdown: string): boolean {
  let fence: Fence | undefined;
  for (const rawLine of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    if (fence) {
      if (closesFence(rawLine, fence)) { fence = undefined; continue; }
      if (rawLine.length > NARROW_CODE_CHARS) return true;
      continue;
    }
    const opener = fenceRun(rawLine);
    if (opener) { fence = { char: opener.char, size: opener.size }; continue; }
    if (WIDE_TABLE_DELIMITER.test(removeContainerPrefix(rawLine))) return true;
  }
  return false;
}

/**
 * Adaptive export density starting at 2× for portrait (`960 px`) and 1.5× for wide (`1080 px`),
 * stepping down smoothly to stay within both `MAX_PIXELS_TALL` and `MAX_PIXELS_AREA`.
 */
export function shareScale(width: number, height: number, wide: boolean): number {
  const density = wide ? 1.5 : 2;
  if (width <= 0 || height <= 0) return density;
  const cap = Math.min(
    density,
    MAX_PIXELS_TALL / height,
    Math.sqrt(MAX_PIXELS_AREA / (width * height)),
  );
  let scale = Math.max(0.01, Math.floor(cap * 100) / 100);
  while (scale > 0.01 && (Math.floor(height * scale) > MAX_PIXELS_TALL || Math.floor(width * scale) * Math.floor(height * scale) > MAX_PIXELS_AREA)) {
    scale = Math.max(0.01, Math.round((scale - 0.01) * 100) / 100);
  }
  return scale;
}

function isWhitespaceCp(cp: number): boolean {
  if (cp === 0x20 || (cp >= 0x09 && cp <= 0x0d)) return true;
  if (cp < 0x80 || cp > 0xffff) return false;
  return /\s/.test(String.fromCharCode(cp));
}

function countSegmentVisible(text: string, start: number, end: number): number {
  let visible = 0;
  for (let i = start; i < end; ) {
    const cp = text.codePointAt(i)!;
    if (!isWhitespaceCp(cp)) visible += 1;
    i += cp > 0xffff ? 2 : 1;
  }
  return visible;
}

function splitContainer(line: string): { prefix: string; rest: string; continuation: string; inContainer: boolean; inQuote: boolean } {
  const rest = removeContainerPrefix(line);
  const prefix = line.slice(0, line.length - rest.length);
  const inContainer = /[>*+\-\d.]/.test(prefix);
  const continuation = inContainer
    ? prefix.replace(/(?:[-+*]|\d{1,9}[.)])(?=[ \t])/g, (marker) => ' '.repeat(marker.length))
    : '';
  return { prefix, rest, continuation, inContainer, inQuote: inContainer && prefix.includes('>') };
}

function isEscapedAt(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) slashes += 1;
  return slashes % 2 === 1;
}

function inlineCodeRunLength(text: string, start: number): number {
  let end = start;
  while (text[end] === '`') end += 1;
  return end - start;
}

/**
 * Fallback cut inside a single overflowing line: always lands on a valid UTF-16 code point
 * boundary and, in prose, prefers sentence/word boundaries outside inline code spans and links.
 */
function intraLineCut(text: string, lineStart: number, limitOffset: number, inRawBlock: boolean): number {
  if (limitOffset <= lineStart) return limitOffset;
  if (inRawBlock) return limitOffset;
  const lineLen = limitOffset - lineStart;
  const minKeep = Math.max(lineStart + Math.floor(lineLen * 0.7), limitOffset - 400);
  let codeTicks: number | undefined;
  let bracketDepth = 0;
  let linkParenDepth = 0;
  let openSpanStart: number | undefined;
  let lastSentence: number | undefined;
  let lastWord: number | undefined;
  let lastSafe: number | undefined;

  for (let i = lineStart; i < limitOffset; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const next = i + step;

    if (codeTicks !== undefined) {
      if (cp === 0x60) {
        const run = inlineCodeRunLength(text, i);
        if (run === codeTicks) codeTicks = undefined;
        if (codeTicks === undefined && bracketDepth === 0 && linkParenDepth === 0) openSpanStart = undefined;
        i += run;
        continue;
      }
      i = next;
      continue;
    }

    if (cp === 0x5c /* \ */ && next < limitOffset) {
      const escapedCp = text.codePointAt(next)!;
      i = next + (escapedCp > 0xffff ? 2 : 1);
      if (openSpanStart === undefined && i >= minKeep) lastSafe = i;
      continue;
    }

    if (cp === 0x60 /* ` */) {
      const run = inlineCodeRunLength(text, i);
      codeTicks = run;
      if (openSpanStart === undefined) openSpanStart = i;
      i += run;
      continue;
    }

    if (cp === 0x5b /* [ */ && linkParenDepth === 0) {
      if (openSpanStart === undefined) openSpanStart = i;
      bracketDepth += 1;
      i = next;
      continue;
    }

    if (cp === 0x5d /* ] */ && bracketDepth > 0 && linkParenDepth === 0) {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        if (text[next] === '(') {
          linkParenDepth = 1;
          i = next + 1;
          continue;
        }
        openSpanStart = undefined;
      }
      i = next;
      if (openSpanStart === undefined && i >= minKeep) lastSafe = i;
      continue;
    }

    if (linkParenDepth > 0) {
      if (cp === 0x28 /* ( */) linkParenDepth += 1;
      else if (cp === 0x29 /* ) */) {
        linkParenDepth -= 1;
        if (linkParenDepth === 0) openSpanStart = undefined;
      }
      i = next;
      if (openSpanStart === undefined && i >= minKeep) lastSafe = i;
      continue;
    }

    if (openSpanStart === undefined && next >= minKeep) {
      lastSafe = next;
      const nextCp = next < limitOffset ? text.codePointAt(next)! : undefined;
      const prevCp = i > lineStart ? text.codePointAt(i - 1) : undefined;
      if (cp === 0x3002 /* 。 */ || cp === 0xff01 /* ！ */ || cp === 0xff1f /* ？ */ || cp === 0xff1b /* ； */) {
        lastSentence = next;
      } else if ((cp === 0x2e /* . */ || cp === 0x21 /* ! */ || cp === 0x3f /* ? */)
        && (nextCp === undefined || isWhitespaceCp(nextCp) || nextCp >= 0x2e80)
        && !(cp === 0x2e && prevCp !== undefined && prevCp >= 0x30 && prevCp <= 0x39 && nextCp !== undefined && nextCp >= 0x30 && nextCp <= 0x39)) {
        lastSentence = next;
      } else if (isWhitespaceCp(cp)) {
        lastWord = i;
      } else if (cp === 0xff0c /* ， */ || cp === 0x3001 /* 、 */ || cp === 0xff1a /* ： */
        || ((cp === 0x2c || cp === 0x3b) && (nextCp === undefined || isWhitespaceCp(nextCp) || nextCp >= 0x2e80))) {
        lastWord = next;
      }
    }
    i = next;
  }

  return lastSentence ?? lastWord ?? (openSpanStart !== undefined && openSpanStart >= minKeep ? openSpanStart : undefined) ?? lastSafe ?? limitOffset;
}

interface OpenFence {
  char: '`' | '~';
  size: number;
  continuation: string;
  inContainer: boolean;
  inQuote: boolean;
  atomic: boolean;
  hasContent: boolean;
}

interface OpenMath {
  kind: '$$' | '\\[';
  continuation: string;
  inContainer: boolean;
  hasContent: boolean;
}

interface CutPoint {
  offset: number;
  visible: number;
  fence?: OpenFence;
  math?: OpenMath;
}

/**
 * The answer cut cleanly within [MAX_CHARS] visible characters at block boundaries, closing any
 * code fence or math block left open and avoiding splits inside tables, diagrams, math, or UTF-16
 * surrogate pairs. `total` (rounded to the nearest hundred visible characters) is set only when
 * something was cut.
 */
export function shareExcerpt(text: string): { source: string; total?: number } {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return { source: '' };

  let totalVisible = 0;
  let limitOffset = normalized.length;
  let budgetVisible = 0;
  let exceeded = false;
  for (let i = 0; i < normalized.length; ) {
    const cp = normalized.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const nextVisible = isWhitespaceCp(cp) ? totalVisible : totalVisible + 1;
    if (!exceeded && (nextVisible > MAX_CHARS || i + step > MAX_RAW_CHARS)) {
      limitOffset = i;
      budgetVisible = totalVisible;
      exceeded = true;
    }
    totalVisible = nextVisible;
    i += step;
  }
  if (!exceeded) return { source: normalized };

  let tier4: CutPoint | undefined;
  let tier3: CutPoint | undefined;
  let tier2: CutPoint | undefined;
  let tier1: CutPoint | undefined;
  let fence: OpenFence | undefined;
  let math: OpenMath | undefined;
  let tableState: 'none' | 'header' | 'delimiter' | 'body' = 'none';
  let lastCompletableEnd: { offset: number; visible: number; inContainer: boolean } | undefined;
  let prevWasNonBlank = false;
  let visibleSoFar = 0;
  let overflowLineStart: number | undefined;
  let overflowCut: { fence?: OpenFence; math?: OpenMath; inRaw: boolean } = { inRaw: false };

  let offset = 0;
  while (offset < limitOffset) {
    const newline = normalized.indexOf('\n', offset);
    const lineEnd = newline < 0 ? normalized.length : newline;
    if (lineEnd > limitOffset) {
      overflowLineStart = offset;
      overflowCut = {
        ...(fence ? { fence: { ...fence } } : {}),
        ...(math ? { math: { ...math } } : {}),
        inRaw: Boolean(fence || math),
      };
      break;
    }

    const rawLine = normalized.slice(offset, lineEnd);
    visibleSoFar += countSegmentVisible(normalized, offset, lineEnd);

    if (fence) {
      if (fence.inContainer) {
        if ((fence.inQuote && /^[ \t]*$/.test(rawLine)) || closesFence(rawLine, fence)) {
          const wasAtomic = fence.atomic;
          fence = undefined;
          if (!wasAtomic || rawLine.trim()) {
            tier2 = { offset: lineEnd, visible: visibleSoFar };
            lastCompletableEnd = { offset: lineEnd, visible: visibleSoFar, inContainer: false };
          }
          prevWasNonBlank = rawLine.trim().length > 0;
          offset = lineEnd + 1;
          continue;
        }
      } else {
        const closeMatch = /^ {0,3}(`+|~+)[ \t]*$/.exec(rawLine);
        if (closeMatch && closeMatch[1]![0] === fence.char && closeMatch[1]!.length >= fence.size) {
          fence = undefined;
          tier2 = { offset: lineEnd, visible: visibleSoFar };
          lastCompletableEnd = { offset: lineEnd, visible: visibleSoFar, inContainer: false };
          prevWasNonBlank = true;
          offset = lineEnd + 1;
          continue;
        }
      }
      if (rawLine.trim()) {
        fence.hasContent = true;
        const point: CutPoint = { offset: lineEnd, visible: visibleSoFar, fence: { ...fence } };
        if (fence.atomic) tier1 = point;
        else tier2 = point;
      }
      lastCompletableEnd = undefined;
      prevWasNonBlank = rawLine.trim().length > 0;
      offset = lineEnd + 1;
      continue;
    }

    if (math) {
      const target = math.inContainer ? removeContainerPrefix(rawLine) : rawLine;
      const trimmedTarget = target.trimEnd();
      const closed = math.kind === '$$'
        ? /^\s*\$\$[ \t]*$/.test(target) || (trimmedTarget.endsWith('$$') && !isEscapedAt(trimmedTarget, trimmedTarget.length - 2))
        : /(?:^|[^\\])(?:\\\\)*\\\]/.test(target);
      if (closed) {
        math = undefined;
        tier2 = { offset: lineEnd, visible: visibleSoFar };
        lastCompletableEnd = { offset: lineEnd, visible: visibleSoFar, inContainer: false };
      } else {
        if (target.trim()) {
          math.hasContent = true;
          tier1 = { offset: lineEnd, visible: visibleSoFar, math: { ...math } };
        }
        lastCompletableEnd = undefined;
      }
      prevWasNonBlank = rawLine.trim().length > 0;
      offset = lineEnd + 1;
      continue;
    }

    if (/^[ \t]*$/.test(rawLine)) {
      tableState = 'none';
      prevWasNonBlank = false;
      if (lastCompletableEnd) {
        // Peek past consecutive blank lines to know if the next block is top-level or inside the same container.
        let peekOffset = lineEnd + 1;
        while (peekOffset < normalized.length) {
          const peekEndRaw = normalized.indexOf('\n', peekOffset);
          const peekEnd = peekEndRaw < 0 ? normalized.length : peekEndRaw;
          const peekLine = normalized.slice(peekOffset, peekEnd);
          if (/^[ \t]*$/.test(peekLine)) { peekOffset = peekEnd + 1; continue; }
          if (!lastCompletableEnd.inContainer && !STRUCTURAL_CONTAINER_START.test(peekLine)) {
            tier4 = { offset: lastCompletableEnd.offset, visible: lastCompletableEnd.visible };
          } else {
            tier3 = { offset: lastCompletableEnd.offset, visible: lastCompletableEnd.visible };
          }
          break;
        }
        lastCompletableEnd = undefined;
      }
      offset = lineEnd + 1;
      continue;
    }

    const nextStart = lineEnd + 1;
    const nextEndRaw = nextStart <= normalized.length ? normalized.indexOf('\n', nextStart) : -1;
    const nextRaw = nextStart <= normalized.length
      ? normalized.slice(nextStart, nextEndRaw < 0 ? normalized.length : nextEndRaw)
      : undefined;

    if (tableState === 'header') {
      const nextContinues = nextRaw !== undefined && removeContainerPrefix(nextRaw).includes('|') && nextRaw.trim().length > 0;
      if (nextContinues) {
        tableState = 'delimiter';
        lastCompletableEnd = undefined;
      } else {
        tableState = 'body';
        tier2 = { offset: lineEnd, visible: visibleSoFar };
        lastCompletableEnd = { offset: lineEnd, visible: visibleSoFar, inContainer: false };
      }
      prevWasNonBlank = true;
      offset = lineEnd + 1;
      continue;
    }

    const { rest, continuation, inContainer, inQuote } = splitContainer(rawLine);

    if (inQuote && /^[ \t]*$/.test(rest)) {
      tableState = 'none';
      prevWasNonBlank = false;
      if (lastCompletableEnd) {
        tier3 = { offset: lastCompletableEnd.offset, visible: lastCompletableEnd.visible };
        lastCompletableEnd = undefined;
      }
      offset = lineEnd + 1;
      continue;
    }

    if (tableState === 'delimiter' || tableState === 'body') {
      const openerCheck = fenceRun(rawLine);
      if (!openerCheck && !ATX_HEADING.test(rest) && !inQuote && rest.includes('|')) {
        tableState = 'body';
        tier2 = { offset: lineEnd, visible: visibleSoFar };
        lastCompletableEnd = { offset: lineEnd, visible: visibleSoFar, inContainer };
        prevWasNonBlank = true;
        offset = lineEnd + 1;
        continue;
      }
      tableState = 'none';
    }

    const opener = fenceRun(rawLine);
    if (opener) {
      const token = opener.rest.trim().toLowerCase().split(/[\s:,]/, 1)[0] ?? '';
      fence = {
        char: opener.char,
        size: opener.size,
        continuation,
        inContainer,
        inQuote,
        atomic: DIAGRAM_OR_MATH_FENCE.test(token),
        hasContent: false,
      };
      lastCompletableEnd = undefined;
      prevWasNonBlank = true;
      offset = lineEnd + 1;
      continue;
    }

    if (rest.startsWith('$$')) {
      const tail = rest.slice(2);
      const inlineClose = tail.indexOf('$$');
      if (inlineClose < 0 || isEscapedAt(tail, inlineClose)) {
        math = { kind: '$$', continuation, inContainer, hasContent: tail.trim().length > 0 };
        lastCompletableEnd = undefined;
      } else {
        tier2 = { offset: lineEnd, visible: visibleSoFar };
        lastCompletableEnd = { offset: lineEnd, visible: visibleSoFar, inContainer };
      }
      prevWasNonBlank = true;
      offset = lineEnd + 1;
      continue;
    }

    if (rest.startsWith('\\[')) {
      const tail = rest.slice(2);
      if (!/(?:^|[^\\])(?:\\\\)*\\\]/.test(tail)) {
        math = { kind: '\\[', continuation, inContainer, hasContent: tail.trim().length > 0 };
        lastCompletableEnd = undefined;
      } else {
        tier2 = { offset: lineEnd, visible: visibleSoFar };
        lastCompletableEnd = { offset: lineEnd, visible: visibleSoFar, inContainer };
      }
      prevWasNonBlank = true;
      offset = lineEnd + 1;
      continue;
    }

    if (nextRaw !== undefined && rest.includes('|') && TABLE_DELIMITER.test(removeContainerPrefix(nextRaw))) {
      tableState = 'header';
      lastCompletableEnd = undefined;
      prevWasNonBlank = true;
      offset = lineEnd + 1;
      continue;
    }

    const nextRest = nextRaw !== undefined ? removeContainerPrefix(nextRaw) : undefined;
    const isSetextBase = nextRaw !== undefined && SETEXT_UNDERLINE.test(nextRest!) && !inContainer && !ATX_HEADING.test(rest) && !inQuote;
    const isHeading = ATX_HEADING.test(rest) || isSetextBase || (prevWasNonBlank && !inContainer && SETEXT_UNDERLINE.test(rest));

    if (!isHeading) {
      tier2 = { offset: lineEnd, visible: visibleSoFar };
      lastCompletableEnd = { offset: lineEnd, visible: visibleSoFar, inContainer };
    } else {
      lastCompletableEnd = undefined;
    }

    prevWasNonBlank = true;
    offset = lineEnd + 1;
  }

  const blockCut = tier3 && (!tier4 || tier3.visible > tier4.visible) && tier3.visible >= budgetVisible * 0.65 ? tier3 : tier4;
  const overflowAtomic = Boolean(overflowCut.fence?.atomic || overflowCut.math);

  let chosen: CutPoint | undefined;
  if (tier4 && tier4.visible >= budgetVisible * 0.75) {
    chosen = tier4;
  } else if (tier3 && tier3.visible >= budgetVisible * 0.65 && (!tier4 || tier3.visible > tier4.visible)) {
    chosen = tier3;
  } else if (tier2 && tier2.visible >= budgetVisible * 0.4 && (!blockCut || tier2.visible > blockCut.visible)) {
    chosen = tier2;
  } else if (!overflowAtomic && (!tier2 || tier2.visible < budgetVisible * 0.4) && overflowLineStart !== undefined && limitOffset > overflowLineStart) {
    const cutOffset = intraLineCut(normalized, overflowLineStart, limitOffset, overflowCut.inRaw);
    if (cutOffset > overflowLineStart) {
      chosen = {
        offset: cutOffset,
        visible: budgetVisible,
        ...(overflowCut.fence ? { fence: overflowCut.fence } : {}),
      };
    }
  }

  if (!chosen) {
    if (blockCut && blockCut.visible >= budgetVisible * 0.15) chosen = blockCut;
    else if (tier2 && tier2.visible >= budgetVisible * 0.15) chosen = tier2;
    else if (tier1 && tier1.visible >= budgetVisible * 0.15) chosen = tier1;
    else if (overflowLineStart !== undefined && limitOffset > overflowLineStart) {
      const cutOffset = intraLineCut(normalized, overflowLineStart, limitOffset, overflowCut.inRaw);
      chosen = {
        offset: cutOffset,
        visible: budgetVisible,
        ...(overflowCut.fence ? { fence: overflowCut.fence } : {}),
        ...(overflowCut.math ? { math: overflowCut.math } : {}),
      };
    } else {
      chosen = blockCut ?? tier2 ?? tier1 ?? { offset: limitOffset, visible: budgetVisible };
    }
  }

  let source = normalized.slice(0, chosen.offset).trimEnd();
  if (chosen.fence) {
    source += `\n${chosen.fence.continuation}${chosen.fence.char.repeat(chosen.fence.size)}`;
  } else if (chosen.math) {
    source += `\n${chosen.math.continuation}${chosen.math.kind === '\\[' ? '\\]' : '$$'}`;
  }

  return { source, total: Math.max(100, Math.round(totalVisible / 100) * 100) };
}
