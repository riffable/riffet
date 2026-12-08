// Shared SVG handling: the path parser `gen:marks` traces vendor logos with, and the conversion of a plugin's
// `icon.svg` to path data that a client without an SVG renderer can draw (docs/design/plugin-clients.md §4.3).
// Pure functions over text, so the generator script and the server read the same rules.

// MARK: - SVG path parsing (M/L/H/V/C/A/Z, absolute + relative, packed arc flags)

export type Op =
  | { k: 'M' | 'L'; x: number; y: number }
  | { k: 'C'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
  | { k: 'Z' };

const NUM = /-?\d*\.?\d+(?:e[-+]?\d+)?/y;

function arcToCubics(x1: number, y1: number, rx0: number, ry0: number, phiDeg: number, large: number, sweep: number, x2: number, y2: number): Op[] {
  if (rx0 === 0 || ry0 === 0) return [{ k: 'L', x: x2, y: y2 }];
  let rx = rx0; let ry = ry0;
  const phi = ((phiDeg % 360) * Math.PI) / 180;
  const cosf = Math.cos(phi); const sinf = Math.sin(phi);
  const dx = (x1 - x2) / 2; const dy = (y1 - y2) / 2;
  const x1p = cosf * dx + sinf * dy; const y1p = -sinf * dx + cosf * dy;
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  const co = Math.sqrt(Math.max(0, num / den)) * (large === sweep ? -1 : 1);
  const cxp = (co * rx * y1p) / ry; const cyp = (-co * ry * x1p) / rx;
  const cx = cosf * cxp - sinf * cyp + (x1 + x2) / 2;
  const cy = sinf * cxp + cosf * cyp + (y1 + y2) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => {
    const a = Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (Math.hypot(ux, uy) * Math.hypot(vx, vy)))));
    return ux * vy - uy * vx < 0 ? -a : a;
  };
  const ux = (x1p - cxp) / rx; const uy = (y1p - cyp) / ry;
  const th1 = ang(1, 0, ux, uy);
  let dth = ang(ux, uy, (-x1p - cxp) / rx, (-y1p - cyp) / ry) % (2 * Math.PI);
  if (!sweep && dth > 0) dth -= 2 * Math.PI;
  if (sweep && dth < 0) dth += 2 * Math.PI;
  const segs = Math.max(1, Math.ceil(Math.abs(dth) / (Math.PI / 2)));
  const point = (t: number): [number, number] => [
    cx + rx * Math.cos(t) * cosf - ry * Math.sin(t) * sinf,
    cy + rx * Math.cos(t) * sinf + ry * Math.sin(t) * cosf,
  ];
  const deriv = (t: number): [number, number] => [
    -rx * Math.sin(t) * cosf - ry * Math.cos(t) * sinf,
    -rx * Math.sin(t) * sinf + ry * Math.cos(t) * cosf,
  ];
  const ops: Op[] = [];
  for (let s = 0; s < segs; s += 1) {
    const t1 = th1 + (dth * s) / segs; const t2 = th1 + (dth * (s + 1)) / segs;
    const k = (4 / 3) * Math.tan((t2 - t1) / 4);
    const [ax, ay] = point(t1); const [bx, by] = point(t2);
    const [d1x, d1y] = deriv(t1); const [d2x, d2y] = deriv(t2);
    ops.push({ k: 'C', x1: ax + k * d1x, y1: ay + k * d1y, x2: bx - k * d2x, y2: by - k * d2y, x: bx, y: by });
  }
  return ops;
}

export function parsePath(d: string, group: [number, number]): Op[] {
  const ops: Op[] = [];
  let i = 0; let cmd: string | null = null;
  let cur: [number, number] = [...group]; let start: [number, number] = [...group];
  const skip = () => { while (i < d.length && /[\s,]/.test(d[i]!)) i += 1; };
  const num = () => { skip(); NUM.lastIndex = i; const m = NUM.exec(d); if (!m) throw new Error(`number expected at ${i} in ${d.slice(0, 40)}`); i = NUM.lastIndex; return parseFloat(m[0]); };
  const flag = () => { skip(); const v = d[i] === '1' ? 1 : 0; i += 1; return v; };
  for (;;) {
    skip();
    if (i >= d.length) break;
    if (/[A-Za-z]/.test(d[i]!)) {
      cmd = d[i]!; i += 1;
      if (cmd === 'Z' || cmd === 'z') { ops.push({ k: 'Z' }); cur = [...start]; continue; }
    }
    const c: string = cmd!;
    if (c === 'M' || c === 'm') {
      let x = num(); let y = num();
      if (c === 'm') { x += cur[0]; y += cur[1]; }
      cur = [x, y]; start = [x, y]; ops.push({ k: 'M', x, y });
      cmd = c === 'M' ? 'L' : 'l';
    } else if (c === 'L' || c === 'l') {
      let x = num(); let y = num();
      if (c === 'l') { x += cur[0]; y += cur[1]; }
      cur = [x, y]; ops.push({ k: 'L', x, y });
    } else if (c === 'H' || c === 'h') {
      let x = num();
      if (c === 'h') x += cur[0];
      cur = [x, cur[1]]; ops.push({ k: 'L', x, y: cur[1] });
    } else if (c === 'V' || c === 'v') {
      let y = num();
      if (c === 'v') y += cur[1];
      cur = [cur[0], y]; ops.push({ k: 'L', x: cur[0], y });
    } else if (c === 'C' || c === 'c') {
      let x1 = num(); let y1 = num(); let x2 = num(); let y2 = num(); let x = num(); let y = num();
      if (c === 'c') { x1 += cur[0]; y1 += cur[1]; x2 += cur[0]; y2 += cur[1]; x += cur[0]; y += cur[1]; }
      ops.push({ k: 'C', x1, y1, x2, y2, x, y }); cur = [x, y];
    } else if (c === 'A' || c === 'a') {
      const rx = num(); const ry = num(); const rot = num(); const large = flag(); const sweep = flag();
      let x = num(); let y = num();
      if (c === 'a') { x += cur[0]; y += cur[1]; }
      ops.push(...arcToCubics(cur[0], cur[1], rx, ry, rot, large, sweep, x, y));
      cur = [x, y];
    } else {
      throw new Error(`unsupported path command ${c}`);
    }
  }
  return ops;
}


// MARK: - Shapes to path data (shared by `gen:icons` and the plugin icon route)

type Attrs = Record<string, string | number>;
type Node = [tag: string, attrs: Attrs];

/** At most three decimals, no trailing zeros, no "-0". */
export function num(value: number): string {
  const text = String(Math.round(value * 1000) / 1000);
  return text === '-0' ? '0' : text;
}

function attr(attrs: Attrs, name: string, fallback?: number): number {
  const raw = attrs[name];
  if (raw === undefined) {
    if (fallback === undefined) throw new Error(`Missing attribute "${name}"`);
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`Attribute "${name}" is not a number: ${raw}`);
  return value;
}

function ellipse(cx: number, cy: number, rx: number, ry: number): string {
  return `M${num(cx - rx)} ${num(cy)}A${num(rx)} ${num(ry)} 0 1 0 ${num(cx + rx)} ${num(cy)}A${num(rx)} ${num(ry)} 0 1 0 ${num(cx - rx)} ${num(cy)}Z`;
}

function rect(attrs: Attrs): string {
  const x = attr(attrs, 'x', 0);
  const y = attr(attrs, 'y', 0);
  const w = attr(attrs, 'width');
  const h = attr(attrs, 'height');
  // SVG: a lone rx or ry applies to both, and each is clamped to half the side.
  const hasRx = attrs.rx !== undefined;
  const hasRy = attrs.ry !== undefined;
  const rx = Math.min(hasRx ? attr(attrs, 'rx') : hasRy ? attr(attrs, 'ry') : 0, w / 2);
  const ry = Math.min(hasRy ? attr(attrs, 'ry') : hasRx ? attr(attrs, 'rx') : 0, h / 2);
  if (rx === 0 || ry === 0) return `M${num(x)} ${num(y)}H${num(x + w)}V${num(y + h)}H${num(x)}Z`;
  const arc = (ex: number, ey: number) => `A${num(rx)} ${num(ry)} 0 0 1 ${num(ex)} ${num(ey)}`;
  return `M${num(x + rx)} ${num(y)}H${num(x + w - rx)}${arc(x + w, y + ry)}V${num(y + h - ry)}${arc(x + w - rx, y + h)}`
    + `H${num(x + rx)}${arc(x, y + h - ry)}V${num(y + ry)}${arc(x + rx, y)}Z`;
}

function points(raw: string | number | undefined, close: boolean): string {
  const values = String(raw ?? '').trim().split(/[\s,]+/).filter(Boolean).map(Number);
  if (values.length < 4 || values.length % 2 !== 0 || values.some((value) => !Number.isFinite(value))) throw new Error(`Bad points: ${raw}`);
  let d = '';
  for (let i = 0; i < values.length; i += 2) d += `${i === 0 ? 'M' : 'L'}${num(values[i]!)} ${num(values[i + 1]!)}`;
  return close ? `${d}Z` : d;
}

/** Which parameters of each absolute command are y coordinates (relative commands and H carry none). */
const Y_PARAMS: Record<string, { size: number; ys: number[] }> = {
  M: { size: 2, ys: [1] }, L: { size: 2, ys: [1] }, T: { size: 2, ys: [1] }, V: { size: 1, ys: [0] },
  C: { size: 6, ys: [1, 3, 5] }, S: { size: 4, ys: [1, 3] }, Q: { size: 4, ys: [1, 3] }, A: { size: 7, ys: [6] },
};

/** Moves path data down by [dy] without wrapping it in a group, so the result stays one flat path. */
export function translateY(d: string, dy: number): string {
  let out = '';
  let i = 0;
  let command = '';
  let index = 0;
  const number = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;
  while (i < d.length) {
    const char = d[i]!;
    if (/[\s,]/.test(char)) { i++; continue; }
    if (/[a-zA-Z]/.test(char)) {
      command = char;
      index = 0;
      out += char;
      i++;
      continue;
    }
    const upper = command.toUpperCase();
    const spec = Y_PARAMS[upper];
    const size = spec?.size ?? 1;
    const slot = index % size;
    // An arc's two flags are single digits and may be written without separators ("a1 1 0 011 1").
    const flag = upper === 'A' && (slot === 3 || slot === 4);
    const match = flag ? /^[01]/.exec(d.slice(i)) : number.exec(d.slice(i));
    if (!match) throw new Error(`Bad path data at ${i}: ${d}`);
    const value = Number(match[0]);
    const shifted = command === upper && spec?.ys.includes(slot) ? value + dy : value;
    out += `${out && !/[a-zA-Z]$/.test(out) ? ' ' : ''}${flag ? match[0] : num(shifted)}`;
    i += match[0].length;
    index++;
  }
  return out;
}

export function toPath([tag, attrs]: Node): string {
  switch (tag) {
    // A leading relative move would resolve from the previous element's end once the elements are
    // joined into one path; anchoring it at the origin keeps it where Lucide drew it.
    case 'path': { const d = String(attrs.d); return /^\s*m/.test(d) ? `M0 0${d}` : d; }
    case 'circle': return ellipse(attr(attrs, 'cx', 0), attr(attrs, 'cy', 0), attr(attrs, 'r'), attr(attrs, 'r'));
    case 'ellipse': return ellipse(attr(attrs, 'cx', 0), attr(attrs, 'cy', 0), attr(attrs, 'rx'), attr(attrs, 'ry'));
    case 'rect': return rect(attrs);
    case 'line': return `M${num(attr(attrs, 'x1'))} ${num(attr(attrs, 'y1'))}L${num(attr(attrs, 'x2'))} ${num(attr(attrs, 'y2'))}`;
    case 'polyline': return points(attrs.points, false);
    case 'polygon': return points(attrs.points, true);
    default: throw new Error(`Unsupported SVG element <${tag}>`);
  }
}

// MARK: - Plugin icons as path data

/** Moves when the conversion's output for the same file can change; the icon route mixes it into the digest so a cached answer is not reused across a converter change. */
export const SVG_ICON_CONVERTER_VERSION = 1;

export interface IconPath { d: string; paint: 'stroke' | 'fill' }
export interface IconPaths { viewBox: string; paths: IconPath[] }

const ICON_ELEMENTS = new Set(['svg', 'g', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon']);
/** Path data a client can pass to its own parser: the commands and numbers of SVG, nothing else. */
const PATH_DATA = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s+-]+$/;
const MAX_ICON_SHAPES = 64;


const ATTRIBUTE = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;

/** The attributes of one tag, read left to right in a single pass: a failed attempt moves one character on. */
function attributes(source: string): Map<string, string> {
  const found = new Map<string, string>();
  for (let at = 0; at < source.length;) {
    ATTRIBUTE.lastIndex = at;
    const match = ATTRIBUTE.exec(source);
    if (match) { found.set(match[1]!, match[2] ?? match[3] ?? ''); at = ATTRIBUTE.lastIndex; } else at += 1;
  }
  return found;
}

/** The outline of one shape as path data; `undefined` for what the shared conversion refuses (a unit, a bad number, a command it does not know). */
function shapeData(name: string, a: Map<string, string>): string | undefined {
  if (name === 'path' && !PATH_DATA.test(a.get('d') ?? '')) return undefined;
  try { return toPath([name, Object.fromEntries(a)]); } catch { return undefined; }
}

type Ink = 'none' | 'currentColor';
/** A paint a plugin may use: nothing, or the colour of the text. A fixed colour, a gradient or a reference is not portable. */
function ink(value: string | undefined, inherited: Ink): Ink | undefined {
  if (value === undefined || value.trim() === 'inherit') return inherited;
  const text = value.trim().toLowerCase();
  return text === 'none' ? 'none' : text === 'currentcolor' ? 'currentColor' : undefined;
}

/**
 * An icon's shapes as `{ viewBox, paths }`, each path drawn with the stroke or the fill the file gives it. `undefined` when the
 * file holds anything else than `path`, `circle`, `rect`, `line`, `polyline`, `polygon` and `g`, a transform, a style, or a colour
 * other than `currentColor`: such an icon cannot be drawn in the colour of the text by a client that only has paths.
 */
export function svgIconPaths(svg: string): IconPaths | undefined {
  const stack: { stroke: Ink; fill: Ink; name: string }[] = [];
  const paths: IconPath[] = [];
  let viewBox: string | undefined;
  let sawRoot = false;
  // One left-to-right scan with `indexOf`: a comment, declaration or tag that is never closed ends the file as invalid, so no
  // input makes the scan revisit text (a file is at most 64 KiB, but a regex per `<` would still be quadratic on `<a<a<a…`).
  for (let at = svg.indexOf('<'); at !== -1; at = svg.indexOf('<', at)) {
    if (svg.startsWith('<!--', at)) { const end = svg.indexOf('-->', at + 4); if (end === -1) return undefined; at = end + 3; continue; }
    if (svg.startsWith('<?', at)) { const end = svg.indexOf('?>', at + 2); if (end === -1) return undefined; at = end + 2; continue; }
    if (svg.startsWith('<!', at)) { const end = svg.indexOf('>', at + 2); if (end === -1 || !/^<!DOCTYPE/i.test(svg.slice(at, at + 9))) return undefined; at = end + 1; continue; }
    const end = svg.indexOf('>', at + 1);
    if (end === -1) return undefined;
    const inner = svg.slice(at + 1, end);
    at = end + 1;
    const closing = inner.startsWith('/') ? '/' : '';
    const selfClosing = !closing && inner.endsWith('/') ? '/' : '';
    const head = /^[A-Za-z][\w:-]*/.exec(inner.slice(closing.length));
    if (!head) return undefined;
    const name = head[0];
    const rest = inner.slice(closing.length + name.length, selfClosing ? -1 : undefined);
    if (closing) { if (stack.pop()?.name !== name) return undefined; continue; }
    if (!ICON_ELEMENTS.has(name)) return undefined;
    const a = attributes(rest);
    if (a.has('transform') || a.has('style') || a.has('class') || a.has('mask') || a.has('clip-path') || a.has('filter') || a.has('href') || a.has('xlink:href')) return undefined;
    const parent = stack.at(-1) ?? { stroke: 'none' as Ink, fill: 'currentColor' as Ink };
    const stroke = ink(a.get('stroke'), parent.stroke); const fill = ink(a.get('fill'), parent.fill);
    if (stroke === undefined || fill === undefined) return undefined;
    if (name === 'svg') {
      if (sawRoot) return undefined;
      sawRoot = true;
      const box = a.get('viewBox')?.trim();
      viewBox = box ? box : (() => { const w = Number(a.get('width')); const h = Number(a.get('height')); return w && h ? `0 0 ${w} ${h}` : '0 0 24 24'; })();
      if (!/^[\d.eE+-]+(?:[\s,]+[\d.eE+-]+){3}$/.test(viewBox)) return undefined;
    } else if (!sawRoot) return undefined;
    if (name !== 'svg' && name !== 'g') {
      const d = shapeData(name, a);
      if (d === undefined) return undefined;
      if (a.get('display') === 'none' || a.get('opacity') === '0') continue;
      const open = name === 'line' || name === 'polyline';
      if (fill === 'currentColor' && !open) paths.push({ d, paint: 'fill' });
      if (stroke === 'currentColor') paths.push({ d, paint: 'stroke' });
      if (paths.length > MAX_ICON_SHAPES) return undefined;
    }
    if (!selfClosing) stack.push({ stroke, fill, name });
  }
  return sawRoot && stack.length === 0 && paths.length ? { viewBox: viewBox!, paths } : undefined;
}
