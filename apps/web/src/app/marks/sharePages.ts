import { preparePrint } from '../../share/print';
import type { Dimensions } from './shareLayout';

interface Band { top: number; bottom: number }
interface Table extends Band { header: number; index: number }
interface Page extends Band { table?: Table }
interface Flow {
  lines: Band[];
  together: Band[];
  tables: Table[];
  breaks: number[];
  height: number;
}

/** Break between painted lines, preferring intact blocks. A block taller than a page can still flow. */
export function paginate({ lines, together, tables, breaks, height }: Flow, capacity: number): Page[] {
  if (capacity <= 0) throw new RangeError();
  const pages: Page[] = [];
  let top = 0;
  let next = 0;
  while (top < height) {
    while (next < breaks.length && breaks[next] <= top) next++;
    const table = tables.find(t => top >= t.top + t.header && top < t.bottom && t.header < capacity / 2);
    const available = capacity - (table?.header ?? 0);
    const limit = Math.min(height, breaks[next] ?? height);
    const edge = top + available;
    let bottom = Math.min(limit, edge);
    if (edge < limit) {
      for (const band of together) {
        if (band.top > top && band.top < bottom && band.bottom > bottom && band.bottom - band.top <= available) bottom = band.top;
      }
      // Overlapping inline runs (bold, math, links) belong to the same line.
      for (const line of lines) {
        if (line.top >= bottom) break;
        if (line.bottom > bottom) { bottom = line.top; break; }
      }
      if (bottom <= top || !lines.some(line => line.top < bottom && line.bottom > top)) {
        // A single oversize row or a full page of whitespace must still make progress.
        bottom = edge;
        for (const line of lines) {
          if (line.top >= edge) break;
          if (line.top > top && line.bottom > edge) bottom = line.top;
        }
      }
    }
    pages.push({ top, bottom, table });
    top = bottom;
  }
  return pages;
}

function measure(body: HTMLElement): Flow {
  const box = body.getBoundingClientRect();
  const scale = box.width / Number.parseFloat(getComputedStyle(body).width);
  const offset = (y: number) => (y - box.top) / scale;
  const band = (rect: DOMRect) => ({ top: offset(rect.top), bottom: offset(rect.bottom) });
  const bounds = (element: Element) => band(element.getBoundingClientRect());
  const painted: Band[] = [];
  const range = document.createRange();
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.textContent?.trim()) continue;
    range.selectNodeContents(node);
    for (const rect of range.getClientRects()) if (rect.width && rect.height) painted.push(band(rect));
  }
  for (const el of body.querySelectorAll('img, svg, canvas, .katex-display, hr')) painted.push(bounds(el));
  const lines: Band[] = [];
  for (const item of painted.sort((a, b) => a.top - b.top)) {
    const last = lines.at(-1);
    if (last && last.bottom > item.top) last.bottom = Math.max(item.bottom, last.bottom);
    else lines.push(item);
  }
  const together = [...body.querySelectorAll('.md-code, .md-list-row, tr, li, .share-note, blockquote')].map(bounds);
  for (const element of body.querySelectorAll('h1,h2,h3,h4,h5,h6,thead,.share-label,.share-qmark')) {
    const heading = bounds(element);
    const after = lines.find(line => line.top >= heading.bottom);
    together.push({ top: heading.top, bottom: after?.bottom ?? heading.bottom });
  }
  for (const p of body.querySelectorAll('p')) {
    const para = bounds(p);
    const leading = parseFloat(getComputedStyle(p).lineHeight);
    if (!leading) continue;
    const pair = Math.min(leading * 1.95, para.bottom - para.top);
    together.push({ top: para.top, bottom: para.top + pair }, { top: para.bottom - pair, bottom: para.bottom });
  }
  const tables = [...body.querySelectorAll('table')].flatMap((el, index) => el.tHead
    ? [{ ...bounds(el), index, header: bounds(el.tHead).bottom - bounds(el).top }] : []);
  return { lines, together: together.sort((a, b) => b.top - a.top), tables,
    breaks: [...body.querySelectorAll('[data-page-break]')].map(el => bounds(el).top), height: box.height / scale };
}

/** Find logical line starts after highlighting and wrapping. Numbers go into the frozen
 * copy only, so React retains ownership of the original code and syntax spans. */
function numberCodeLines(card: HTMLElement, snapshot: SVGElement) {
  const copies = snapshot.querySelectorAll<HTMLElement>('.md-code pre > code');
  card.querySelectorAll<HTMLElement>('.md-code pre > code').forEach((code, index) => {
    const pre = code.parentElement!;
    const rect = pre.getBoundingClientRect();
    const scale = rect.width / parseFloat(getComputedStyle(pre).width);
    const target = copies[index]?.parentElement;
    if (!target || !scale) return;
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let start = true;
    let line = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? '';
      for (let i = 0; i < text.length; i++) {
        if (start) {
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const top = (range.getBoundingClientRect().top - rect.top) / scale;
          const number = document.createElement('span');
          number.textContent = String(++line);
          number.style.cssText = 'position:absolute;text-align:right;left:0;width:3em;opacity:0.55;line-height:1.15;top:' + top + 'px';
          target.append(number);
        }
        start = text[i] === '\n';
      }
    }
  });
}

export interface ShareBook {
  count: number;
  render: (index: number) => Promise<HTMLCanvasElement>;
}

export async function prepareBook(card: HTMLElement, dims: Dimensions, signal: AbortSignal): Promise<ShareBook> {
  const { width, scale, pixels, height, fixed } = dims;
  const { domToForeignObjectSvg, domToCanvas } = await import('modern-screenshot');
  await preparePrint(card, signal, document.fonts.ready);
  const body = card.querySelector<HTMLElement>('.share-flow')!;
  const measureHeight = (el: HTMLElement) => parseFloat(getComputedStyle(el).height);
  const frame = measureHeight(card) - measureHeight(body);
  const capacity = Math.floor(height / scale - frame);
  if (height > dims.max || capacity < 64) throw new RangeError();
  body.style.setProperty('--share-media-height', (capacity - 8) + 'px');
  const pages = paginate(measure(body), capacity);
  const pageNumbers = card.hasAttribute('data-page-numbers') && pages.length > 1;
  const pageInk = getComputedStyle(card).getPropertyValue('--fg-3');
  const pageInset = parseFloat(getComputedStyle(card).paddingBottom)
    + parseFloat(getComputedStyle(body.parentElement!).paddingBottom) / 2;
  if (!pages.length) throw new RangeError();
  // Freeze fonts, images and geometry once. Late changes cannot move a redaction in a different page.
  // The resolved properties already contain the theme values. Copying every inherited
  // Tailwind variable into every span makes a long transcript much larger than the text.
  const includeStyleProperties = Array.from(getComputedStyle(card)).filter(name => !name.startsWith('--'));
  const snapshot = await domToForeignObjectSvg(card, { width, height: measureHeight(card), includeStyleProperties });
  signal.throwIfAborted();
  if (card.classList.contains('share-numbers')) numberCodeLines(card, snapshot);
  for (const link of snapshot.querySelectorAll('a[href]')) link.removeAttribute('href');
  return {
    count: pages.length,
    async render(index) {
      const { top, bottom, table } = pages[index];
      const header = table?.header ?? 0;
      const output = fixed ? height : Math.min(height, Math.ceil((frame + bottom - top + header) * scale));
      const h = output / scale;
      const svg = snapshot.cloneNode(true) as SVGElement;
      svg.setAttribute('height', String(output));
      svg.setAttribute('width', String(pixels));
      svg.setAttribute('viewBox', '0 0 ' + width + ' ' + h);
      const root = svg.querySelector<HTMLElement>('.share-card')!;
      root.style.setProperty('height', h + 'px', 'important');
      const sheet = root.querySelector<HTMLElement>('.share-sheet')!;
      sheet.style.setProperty('height', '100%', 'important');
      const flow = sheet.querySelector<HTMLElement>('.share-flow')!;
      const clip = document.createElement('div');
      clip.style.cssText = 'overflow:hidden;flex:none;height:' + (bottom - top) + 'px';
      flow.replaceWith(clip);
      clip.append(flow);
      flow.style.transform = 'translateY(' + -top + 'px)';
      if (table) {
        const copy = flow.querySelectorAll('table')[table.index].cloneNode(true) as HTMLTableElement;
        for (const rows of [...copy.tBodies]) rows.remove();
        copy.style.cssText += ';height:auto!important;margin:0!important;flex:none';
        clip.before(copy);
      }
      if (pages.length === 1 && fixed) clip.style.marginTop = Math.max(0, (h - frame - bottom) / 2) + 'px';
      // The SVG viewBox keeps the CSS layout stable at any integer output width.
      const canvas = await domToCanvas(svg, { width: pixels, height: output });
      if (pageNumbers) {
        const ctx = canvas.getContext('2d')!;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = 11 * scale + 'px system-ui, sans-serif';
        ctx.fillStyle = pageInk;
        ctx.fillText((index + 1) + ' / ' + pages.length, pixels / 2, output - pageInset * scale);
      }
      return canvas;
    },
  };
}
