import type { ImageOcrBox, ImageOcrLine, ImageOcrWord } from '../../../../packages/contracts/src/index.js';

const clamp = (n: number) => Math.min(1, Math.max(0, n));

/** Clamp both corners so a region that touches the image edge still has x + w and y + h <= 1. */
export function normalizeOcrBox(box: ImageOcrBox, bottomOrigin = false): ImageOcrBox | undefined {
  const top = bottomOrigin ? 1 - box.y - box.h : box.y;
  if (![box.x, top, box.w, box.h].every(Number.isFinite)) return undefined;
  const x = clamp(box.x);
  const y = clamp(top);
  const w = clamp(box.x + box.w) - x;
  const h = clamp(top + box.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : undefined;
}

function union(a: ImageOcrBox, b: ImageOcrBox): ImageOcrBox {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

function overlapX(a: ImageOcrBox, b: ImageOcrBox): number {
  return Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
}

/** Group lines by vertical overlap before sorting by x within each band. */
export function sortOcrLines(lines: ImageOcrLine[]): ImageOcrLine[] {
  const center = (box: ImageOcrBox) => box.y + box.h / 2;
  const sorted = [...lines].sort((a, b) => center(a.box) - center(b.box));
  const rows: ImageOcrLine[][] = [];
  for (const line of sorted) {
    const row = rows.at(-1);
    const anchor = row?.[0].box;
    if (row && anchor && center(line.box) - center(anchor) <= Math.min(line.box.h, anchor.h) / 2) {
      row.push(line);
    } else {
      rows.push([line]);
    }
  }
  return rows.flatMap(row => row.sort((a, b) => a.box.x - b.box.x));
}

export function visionOcrLines(lines: ImageOcrLine[]): ImageOcrLine[] {
  return sortOcrLines(lines.flatMap(line => {
    const box = normalizeOcrBox(line.box, true);
    if (!box || !line.text.trim()) return [];
    const words: ImageOcrWord[] = [];
    let end = 0;
    for (const word of line.words ?? []) {
      const wordBox = normalizeOcrBox(word.box, true);
      const start = line.text.indexOf(word.text, end);
      if (!wordBox || start === -1) return [{ text: line.text, box }];
      const previous = words.at(-1);
      // Accurate recognition sometimes returns the same Vision word box for both parts of a split.
      if (previous && overlapX(previous.box, wordBox) > Math.min(previous.box.w, wordBox.w) / 2) {
        previous.text += line.text.slice(end, start) + word.text;
        previous.box = union(previous.box, wordBox);
      } else {
        words.push({ text: word.text, box: wordBox });
      }
      end = start + word.text.length;
    }
    return [{ text: line.text, box, ...(words.length ? { words } : {}) }];
  }));
}

function joinOcrWords(words: ImageOcrWord[]): string {
  let text = '';
  for (const word of words) {
    const joined = /[\p{Script=Han}，。、；：！？…）】》」』]$/u.test(text) && /^\p{Script=Han}/u.test(word.text)
      || /^[\p{Pe}\p{Pf}，。、；：！？…,.!?;:%]/u.test(word.text)
      || /[\p{Ps}\p{Pi}]$/u.test(text);
    text += (text && !joined ? ' ' : '') + word.text;
  }
  return text;
}

export function parseTesseractTsv(tsv: string, width: number, height: number): ImageOcrLine[] {
  const groups = new Map<string, { box?: ImageOcrBox; words: ImageOcrWord[] }>();
  for (const row of tsv.split(/\r?\n/)) {
    const [level, page, block, paragraph, line, , x, y, w, h, , ...textParts] = row.split('\t');
    if (level !== '4' && level !== '5') continue;
    const box = normalizeOcrBox({ x: Number(x) / width, y: Number(y) / height, w: Number(w) / width, h: Number(h) / height });
    if (!box) continue;
    const key = [page, block, paragraph, line].join(':');
    let group = groups.get(key);
    if (!group) { group = { words: [] }; groups.set(key, group); }
    if (level === '4') {
      group.box = box;
    } else {
      const text = textParts.join('\t').trim();
      if (text) group.words.push({ text, box });
    }
  }
  return sortOcrLines([...groups.values()].flatMap(({ box, words }) => words.length ? [{
    text: joinOcrWords(words),
    box: box ?? words.map(word => word.box).reduce(union),
    words,
  }] : []));
}
