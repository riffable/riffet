// Coordinate reference grid for turn-based board screenshots.
//
// The phone addresses points in a normalized 0..999 space (`PointNorm`); the actuator maps a value to
// pixels as `n * (dimension - 1) / 999` (see AndroidHostSubstrate). The grid is drawn in that same space
// so a label the model reads maps back to the exact tap coordinate it sends to `game_play`.

import { readFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';

export const NORM_MAX = 999;
export const DEFAULT_STEP = 100;
/** Cap the raster the model receives so a 4096 px capture cannot become a multi-megabyte inline block. */
export const DEFAULT_MAX_EDGE = 1600;

export interface GridOverlayOptions {
  /** Normalized interval between lines and labels. Default 100. */
  step?: number;
  /** Draw the numeric labels. Default true. */
  labels?: boolean;
  /** Line opacity, 0..1. Default 0.55. */
  opacity?: number;
  /** Long-edge cap for the rasterized result; the grid is computed after this resize. Default 1600. */
  maxEdge?: number;
  /** Output JPEG quality. Default 90. */
  quality?: number;
}

/** Map one normalized coordinate to a pixel offset on an axis of `span` pixels, matching the actuator. */
export function normToPixel(value: number, span: number): number {
  return (value * (span - 1)) / NORM_MAX;
}

function clampStep(step: number | undefined): number {
  if (step === undefined) return DEFAULT_STEP;
  if (!Number.isFinite(step) || step < 1 || step > NORM_MAX) throw new Error('step must be a number from 1 to 999');
  return Math.floor(step);
}

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Build the SVG document that paints the grid over a `width`×`height` image. Pure string building: no
 * I/O, so the coordinate contract is unit-testable without sharp.
 */
export function buildGridSvg(width: number, height: number, options: GridOverlayOptions = {}): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('width and height must be positive numbers');
  }
  const step = clampStep(options.step);
  const labels = options.labels !== false;
  const opacity = options.opacity === undefined ? 0.55 : Math.min(1, Math.max(0, options.opacity));
  // Scale stroke and type with the image so the grid stays legible from 640 px to 4096 px captures.
  const unit = Math.min(width, height);
  const strokeWidth = Math.max(1, Math.round(unit / 480));
  const fontSize = Math.max(14, Math.round(unit / 30));
  const labelPad = Math.max(2, Math.round(fontSize / 6));
  const halo = Math.max(2, Math.round(fontSize / 8));

  const values: number[] = [];
  for (let n = 0; n <= NORM_MAX; n += step) values.push(n);

  const verticalLines = values.map(n => {
    const x = normToPixel(n, width);
    return `<line x1="${x.toFixed(2)}" y1="0" x2="${x.toFixed(2)}" y2="${height}" stroke="#ffd23f" stroke-width="${strokeWidth}" opacity="${opacity}"/>`;
  });
  const horizontalLines = values.map(n => {
    const y = normToPixel(n, height);
    return `<line x1="0" y1="${y.toFixed(2)}" x2="${width}" y2="${y.toFixed(2)}" stroke="#ffd23f" stroke-width="${strokeWidth}" opacity="${opacity}"/>`;
  });

  const labelStyle = `font-family="ui-sans-serif, system-ui, sans-serif" font-size="${fontSize}" font-weight="700" fill="#fff7d6" stroke="#1a1400" stroke-width="${halo}" paint-order="stroke" stroke-linejoin="round"`;
  const labelsXml: string[] = [];
  if (labels) {
    for (const n of values) {
      const x = normToPixel(n, width);
      const y = normToPixel(n, height);
      // Top row of x labels, shifted in at the left edge so "0" is not clipped.
      const xLabelX = Math.min(Math.max(x + labelPad, labelPad), width - fontSize);
      labelsXml.push(`<text x="${xLabelX.toFixed(2)}" y="${(fontSize + labelPad * 2).toFixed(2)}" ${labelStyle}>${escapeXml(String(n))}</text>`);
      // Left column of y labels; baseline sits on the line.
      labelsXml.push(`<text x="${(labelPad * 2).toFixed(2)}" y="${Math.min(y + fontSize * 0.35, height - labelPad).toFixed(2)}" ${labelStyle}>${escapeXml(String(n))}</text>`);
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
    + `<rect x="0" y="0" width="${width}" height="${height}" fill="none" stroke="#ffd23f" stroke-width="${strokeWidth}" opacity="${opacity}"/>`
    + `${verticalLines.join('')}${horizontalLines.join('')}${labelsXml.join('')}</svg>`;
}

export interface OverlayResult {
  data: Buffer;
  width: number;
  height: number;
}

/** Read an image file, optionally downscale, composite the grid, and return JPEG bytes. */
export async function overlayGridFile(path: string, options: GridOverlayOptions = {}): Promise<OverlayResult> {
  const input = await readFile(path);
  return overlayGridBuffer(input, options);
}

/** Composite the coordinate grid onto image bytes; uses sharp (loaded only when a grid is drawn). */
export async function overlayGridBuffer(input: Buffer | Uint8Array, options: GridOverlayOptions = {}): Promise<OverlayResult> {
  const { default: sharp } = await import('sharp');
  const maxEdge = options.maxEdge === undefined ? DEFAULT_MAX_EDGE : options.maxEdge;
  const quality = options.quality === undefined ? 90 : Math.min(100, Math.max(1, Math.round(options.quality)));
  const base = sharp(input, { limitInputPixels: 64 * 1024 * 1024 }).rotate();
  const meta = await base.metadata();
  let width = meta.width ?? 0;
  let height = meta.height ?? 0;
  if (!width || !height) throw new Error('could not read the board image dimensions');

  let pipeline = base;
  const longEdge = Math.max(width, height);
  if (maxEdge > 0 && longEdge > maxEdge) {
    pipeline = base.resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true });
    const resized = await pipeline.toBuffer({ resolveWithObject: true });
    width = resized.info.width;
    height = resized.info.height;
    pipeline = sharp(resized.data);
  }

  const svg = Buffer.from(buildGridSvg(width, height, options), 'utf8');
  const data = await pipeline.composite([{ input: svg, top: 0, left: 0 }]).jpeg({ quality, mozjpeg: true }).toBuffer();
  return { data, width, height };
}
