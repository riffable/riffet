// Server-side Set-of-Mark overlay for `device_observe` screenshots (R3).
//
// The observation tree addresses nodes in a normalized 0..999 grid relative to the whole screen
// (`Node.bounds: [l, t, r, b]`, docs/DEVICES.md §3). This module turns the `@eN` boxes into an
// SVG layer and composites it onto the screenshot with sharp. Coordinate mapping matches the
// actuator (`n * (dimension - 1) / 999`) so a marked label lines up with the tap coordinate the
// agent sends back.

import { readFile } from 'node:fs/promises';
import { VIRTUAL_SCREEN_BUDGET } from '../../../../packages/contracts/src/budgets.js';

export const SOM_NORM_MAX = 999;
/** Never draw more marks than this: dense screens would hide the picture under boxes. */
export const SOM_MAX_BOXES = 80;
/** A box covering more than this share of the screen is a container, not a mark. */
export const SOM_MAX_AREA_RATIO = 0.7;
/** Long-edge cap for the raster the model receives. */
export const SOM_MAX_EDGE = 1024;
export const SOM_JPEG_QUALITY = 82;
const MAX_INPUT_PIXELS = VIRTUAL_SCREEN_BUDGET.maxInputPixels;

export interface SomBounds {
  l: number;
  t: number;
  r: number;
  b: number;
}

export interface SomBox extends SomBounds {
  ref: string;
}

export interface SomOverlayResult {
  /** Encoded bytes: JPEG with the marks when `annotated`, otherwise the untouched source bytes. */
  data: Buffer;
  mimeType: string;
  /** Whether sharp actually composited the marks. */
  annotated: boolean;
  /** Number of boxes handed to the renderer. */
  boxes: number;
}

/** Map one normalized coordinate to a pixel offset, matching the actuator mapping. */
export function somNormToPixel(value: number, span: number): number {
  return (value * (span - 1)) / SOM_NORM_MAX;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Parse and validate one `[l, t, r, b]` grid bound; zero-area or out-of-grid bounds are invalid. */
function parseBounds(value: unknown): SomBounds | undefined {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(finiteNumber)) return undefined;
  const [l, t, r, b] = value as number[];
  if (l < 0 || t < 0 || r > SOM_NORM_MAX || b > SOM_NORM_MAX) return undefined;
  if (r <= l || b <= t) return undefined;
  return { l, t, r, b };
}

const REF_RE = /^@e\d{1,6}$/;

/**
 * Extract the drawable `@eN` marks from a `screen.observe` result: the interactive nodes and the
 * nodes carrying valid bounds, across every window. Every drawn mark needs a bound, so a node
 * qualifies when it carries a valid grid rectangle (the protocol lists only text-bearing or
 * actionable nodes). Full-screen containers and zero-area nodes are dropped, repeated refs are
 * deduplicated, and the smallest boxes win when the cap is reached.
 *
 * Pure and defensive: malformed observations yield an empty list instead of throwing.
 */
export function extractSomBoxes(observation: unknown, options: { max?: number } = {}): SomBox[] {
  const max = options.max ?? SOM_MAX_BOXES;
  const root = record(observation);
  const windows = Array.isArray(root?.windows) ? root!.windows : [];
  const seen = new Map<string, SomBox>();
  for (const window of windows) {
    const windowRecord = record(window);
    const nodes = Array.isArray(windowRecord?.nodes) ? windowRecord!.nodes : [];
    for (const raw of nodes) {
      const node = record(raw);
      if (!node) continue;
      const ref = node.ref;
      if (typeof ref !== 'string' || !REF_RE.test(ref)) continue;
      const bounds = parseBounds(node.bounds);
      if (!bounds) continue;
      const areaRatio = ((bounds.r - bounds.l) * (bounds.b - bounds.t)) / (SOM_NORM_MAX ** 2);
      if (areaRatio > SOM_MAX_AREA_RATIO) continue;
      const existing = seen.get(ref);
      if (!existing || areaOf(bounds) < areaOf(existing)) seen.set(ref, { ref, ...bounds });
    }
  }
  return [...seen.values()]
    .sort((a, b) => areaOf(a) - areaOf(b) || refNumber(a.ref) - refNumber(b.ref))
    .slice(0, Math.max(0, Math.floor(max)));
}

function areaOf(box: SomBounds): number {
  return (box.r - box.l) * (box.b - box.t);
}

function refNumber(ref: string): number {
  return Number(ref.slice(2));
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Stable palette per ref number so the same control keeps its color across observations. */
const SOM_PALETTE = ['#e5484d', '#f76b15', '#3e63dd', '#30a46c', '#8e4ec6', '#d6409f', '#0ea5b7', '#2f54eb'] as const;
export function somColorForRef(ref: string): string {
  const n = refNumber(ref);
  return SOM_PALETTE[(n - 1 + SOM_PALETTE.length) % SOM_PALETTE.length]!;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

interface BadgeLayout { x: number; y: number; w: number; h: number; fontSize: number; textX: number; textY: number }

/** Place the `@eN` chip at the box's top-left, flipping inside when the top edge has no room and clamping to canvas. */
function layoutBadge(box: SomBox, x0: number, y0: number, width: number, height: number, baseFont: number): BadgeLayout {
  const label = box.ref;
  // Shrink the type for a chip that would not fit the canvas width.
  let fontSize = baseFont;
  const padX = (fs: number) => Math.round(fs * 0.34);
  const textWidth = (fs: number) => label.length * fs * 0.62;
  while (fontSize > 8 && textWidth(fontSize) + padX(fontSize) * 2 > width - 4) fontSize -= 1;
  const px = padX(fontSize);
  const chipW = Math.min(width, Math.ceil(textWidth(fontSize) + px * 2));
  const chipH = Math.min(height, Math.round(fontSize * 1.32));
  const gap = Math.max(1, Math.round(fontSize / 16));

  // Prefer the chip just above the frame; fall back inside it when it would cross the top edge.
  let x = x0;
  let y = y0 - chipH - gap;
  if (y < 0) y = y0 + gap;
  // Keep the whole chip inside the canvas on every edge.
  x = Math.min(Math.max(0, x), Math.max(0, width - chipW));
  y = Math.min(Math.max(0, y), Math.max(0, height - chipH));
  return {
    x: round2(x), y: round2(y), w: round2(chipW), h: round2(chipH), fontSize: round2(fontSize),
    textX: round2(x + chipW / 2), textY: round2(y + chipH / 2 + fontSize * 0.35),
  };
}

/**
 * Build the SVG document that paints the marks over a `width`×`height` image. Pure string building:
 * no I/O, so the coordinate contract is unit-testable without sharp.
 */
export function buildSomSvg(width: number, height: number, boxes: readonly SomBox[]): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('width and height must be positive numbers');
  }
  const unit = Math.min(width, height);
  const strokeWidth = Math.max(2, Math.round(unit / 240));
  const fontSize = Math.max(15, Math.round(unit / 26));
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
  ];
  for (const box of boxes) {
    const color = somColorForRef(box.ref);
    const x0 = somNormToPixel(box.l, width);
    const y0 = somNormToPixel(box.t, height);
    const x1 = somNormToPixel(box.r, width);
    const y1 = somNormToPixel(box.b, height);
    const rectW = Math.max(1, x1 - x0);
    const rectH = Math.max(1, y1 - y0);
    parts.push(
      `<rect x="${round2(x0)}" y="${round2(y0)}" width="${round2(rectW)}" height="${round2(rectH)}" rx="${round2(Math.max(2, strokeWidth))}" `
      + `fill="${color}" fill-opacity="0.12" stroke="${color}" stroke-width="${strokeWidth}" stroke-opacity="0.92"/>`,
    );
    const badge = layoutBadge(box, x0, y0, width, height, fontSize);
    const radius = Math.round(badge.fontSize * 0.28);
    parts.push(
      `<rect x="${badge.x}" y="${badge.y}" width="${badge.w}" height="${badge.h}" rx="${radius}" fill="${color}" stroke="#0b0d12" stroke-width="${Math.max(1, strokeWidth / 2)}"/>`,
    );
    parts.push(
      `<text x="${badge.textX}" y="${badge.textY}" text-anchor="middle" `
      + `font-family="ui-sans-serif, system-ui, sans-serif" font-size="${badge.fontSize}" font-weight="800" fill="#ffffff" `
      + `stroke="rgba(0,0,0,0.45)" stroke-width="${Math.max(1, badge.fontSize / 10)}" paint-order="stroke" stroke-linejoin="round">${escapeXml(box.ref)}</text>`,
    );
  }
  parts.push('</svg>');
  return parts.join('');
}

function mimeTypeFromPath(filePath: string): string {
  const dot = filePath.lastIndexOf('.');
  const ext = dot >= 0 ? filePath.slice(dot + 1).toLowerCase() : '';
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return 'image/jpeg';
}

/**
 * Read an image file, downscale it to at most {@link SOM_MAX_EDGE} on the long edge and composite the
 * SoM layer, returning JPEG bytes. Never throws: a missing or undecodable file falls back to the
 * original bytes (and an empty buffer when the file cannot be read) so `device_observe` keeps working.
 */
export async function overlaySomOnFile(filePath: string, boxes: readonly SomBox[]): Promise<SomOverlayResult> {
  let source: Buffer;
  try {
    source = await readFile(filePath);
  } catch {
    return { data: Buffer.alloc(0), mimeType: mimeTypeFromPath(filePath), annotated: false, boxes: boxes.length };
  }
  if (boxes.length === 0) {
    return { data: source, mimeType: mimeTypeFromPath(filePath), annotated: false, boxes: 0 };
  }
  try {
    const { default: sharp } = await import('sharp');
    const base = sharp(source, { limitInputPixels: MAX_INPUT_PIXELS }).rotate();
    const meta = await base.metadata();
    let width = meta.width ?? 0;
    let height = meta.height ?? 0;
    if (!width || !height) throw new Error('could not read the screenshot dimensions');

    let pipeline = base;
    if (Math.max(width, height) > SOM_MAX_EDGE) {
      const resized = await base.resize({ width: SOM_MAX_EDGE, height: SOM_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
        .toBuffer({ resolveWithObject: true });
      width = resized.info.width;
      height = resized.info.height;
      pipeline = sharp(resized.data);
    }
    const svg = Buffer.from(buildSomSvg(width, height, boxes), 'utf8');
    const data = await pipeline.composite([{ input: svg, top: 0, left: 0 }])
      .jpeg({ quality: SOM_JPEG_QUALITY, mozjpeg: true }).toBuffer();
    return { data, mimeType: 'image/jpeg', annotated: true, boxes: boxes.length };
  } catch {
    // Decode/encode failure: hand back the untouched capture rather than failing the observation.
    return { data: source, mimeType: mimeTypeFromPath(filePath), annotated: false, boxes: boxes.length };
  }
}
