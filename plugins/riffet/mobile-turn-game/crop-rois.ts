// Server-side ROI cropping for turn-based card boards.
//
// The phone already uploads the full-resolution frame (the grid overlay is only a downscaled
// annotation). Cropping a calibrated hand/board region on the server and sending the zoomed crop
// as an extra image block lets the VLM read small card faces without any extra phone capture or
// upload. Coordinates stay in the same normalized 0..999 space as the grid and the on-device
// profiles; `roiToPixelRect` uses the same `n * (span - 1) / 999` mapping as `normToPixel`.

import { readFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { buildGridSvg, normToPixel } from './grid-overlay.js';

export const CROP_MAX_COUNT = 8;
/** Upscale small crops so card glyphs occupy enough pixels for the VLM. */
export const CROP_DEFAULT_MIN_LONG_EDGE = 1024;
/** Cap delivered crop rasters so inline base64 blocks stay bounded. */
export const CROP_DEFAULT_MAX_LONG_EDGE = 1600;

export interface CropRoi {
  label?: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PixelRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CropRenderOptions {
  /** Overlay a local 0..999 grid on the crop (default false; the board already has a global grid). */
  grid?: boolean;
  gridStep?: number;
  minLongEdge?: number;
  maxLongEdge?: number;
  quality?: number;
}

export interface CropRenderResult {
  data: Buffer;
  width: number;
  height: number;
  /** Dimensions of the source frame the ROI was mapped onto. */
  sourceWidth: number;
  sourceHeight: number;
  rect: PixelRect;
}

export interface CropItem extends CropRenderResult {
  label: string;
  roi: CropRoi;
}

export interface CropBatchResult {
  crops: CropItem[];
  errors: Array<{ label: string; message: string }>;
}

/** Built-in geometry mirror of `GameProfiles.kt`; used only when the device result omits ROIs. */
export const BUILTIN_PROFILE_ROIS: Record<string, { handRoi?: CropRoi; boardRoi?: CropRoi; turnButtonRoi?: CropRoi }> = {
  hearthstone: {
    handRoi: { left: 150, top: 780, right: 850, bottom: 999 },
    boardRoi: { left: 120, top: 120, right: 880, bottom: 760 },
    turnButtonRoi: { left: 852, top: 388, right: 978, bottom: 612 },
  },
  doudizhu: {
    handRoi: { left: 40, top: 830, right: 960, bottom: 999 },
    boardRoi: { left: 120, top: 180, right: 880, bottom: 720 },
    turnButtonRoi: { left: 818, top: 692, right: 962, bottom: 828 },
  },
  mahjong: {
    handRoi: { left: 120, top: 820, right: 880, bottom: 999 },
    boardRoi: { left: 150, top: 150, right: 850, bottom: 700 },
    turnButtonRoi: { left: 280, top: 600, right: 720, bottom: 770 },
  },
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Parse one ROI from an object (`{left,top,right,bottom}`) or a `[l,t,r,b]` array. */
export function parseCropRoi(raw: unknown, index = 0): CropRoi {
  const at = `cropRois[${index}]`;
  let left: unknown;
  let top: unknown;
  let right: unknown;
  let bottom: unknown;
  let label: unknown;
  if (Array.isArray(raw)) {
    if (raw.length < 4) throw new Error(`${at} array form needs [left,top,right,bottom]`);
    [left, top, right, bottom] = raw;
  } else if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    left = o.left;
    top = o.top;
    right = o.right;
    bottom = o.bottom;
    label = o.label;
  } else {
    throw new Error(`${at} must be an object with left/top/right/bottom`);
  }

  if (![left, top, right, bottom].every(isFiniteNumber)) {
    throw new Error(`${at} left/top/right/bottom must be finite numbers`);
  }
  const roi: CropRoi = { left: left as number, top: top as number, right: right as number, bottom: bottom as number };
  for (const [key, value] of [['left', roi.left], ['top', roi.top], ['right', roi.right], ['bottom', roi.bottom]] as const) {
    if (value < 0 || value > 999) throw new Error(`${at}.${key} must be within 0..999`);
  }
  if (roi.left >= roi.right) throw new Error(`${at} requires left < right`);
  if (roi.top >= roi.bottom) throw new Error(`${at} requires top < bottom`);
  if (typeof label === 'string' && label.trim()) {
    roi.label = label.trim().slice(0, 48);
  }
  return roi;
}

/** Validate and normalize the `cropRois` argument. */
export function parseCropRois(input: unknown): CropRoi[] {
  if (!Array.isArray(input)) throw new Error('cropRois must be an array of {left,top,right,bottom}');
  if (input.length === 0) throw new Error('cropRois must not be empty');
  if (input.length > CROP_MAX_COUNT) throw new Error(`cropRois may contain at most ${CROP_MAX_COUNT} items`);
  return input.map((raw, i) => parseCropRoi(raw, i));
}

/**
 * Map a normalized ROI to an integer `sharp.extract` rect on a `width`×`height` source.
 * Boundaries follow `normToPixel`; the right/bottom grid lines are included in the crop.
 */
export function roiToPixelRect(roi: CropRoi, width: number, height: number): PixelRect {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('roiToPixelRect needs positive source dimensions');
  }
  const x0 = Math.max(0, Math.floor(normToPixel(roi.left, width)));
  const x1 = Math.min(width - 1, Math.ceil(normToPixel(roi.right, width)));
  const y0 = Math.max(0, Math.floor(normToPixel(roi.top, height)));
  const y1 = Math.min(height - 1, Math.ceil(normToPixel(roi.bottom, height)));
  return { left: x0, top: y0, width: Math.max(1, x1 - x0 + 1), height: Math.max(1, y1 - y0 + 1) };
}

function coerceRoi(value: unknown): CropRoi | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    return parseCropRoi(value);
  } catch {
    return undefined;
  }
}

/**
 * Resolve the automatic hand/board crops for `includeHandCrop`. Device-reported geometry wins
 * (it reflects owner calibration); the built-in table covers older phones / missing fields.
 */
export function resolveAutoCrops(
  profileId: string | undefined,
  result: Record<string, unknown> | undefined,
): CropRoi[] {
  const table = (profileId ? BUILTIN_PROFILE_ROIS[profileId] : undefined) ?? {};
  const resultId = typeof result?.profileId === 'string' ? result.profileId : profileId;
  const resultTable = resultId ? BUILTIN_PROFILE_ROIS[resultId] : undefined;
  const hand = coerceRoi(result?.handRoi) ?? table.handRoi ?? resultTable?.handRoi;
  const board = coerceRoi(result?.boardRoi) ?? table.boardRoi ?? resultTable?.boardRoi;
  const crops: CropRoi[] = [];
  if (hand) crops.push({ label: 'hand', ...hand });
  if (board) crops.push({ label: 'board', ...board });
  return crops;
}

/** Merge explicit crops with profile auto-crops, enforcing the total cap. */
export function resolveCropPlan(
  explicit: CropRoi[] | undefined,
  includeHandCrop: boolean,
  profileId: string | undefined,
  result: Record<string, unknown> | undefined,
): CropRoi[] {
  const plan: CropRoi[] = [];
  for (const roi of explicit ?? []) plan.push(roi);
  if (includeHandCrop) plan.push(...resolveAutoCrops(profileId, result));
  if (plan.length > CROP_MAX_COUNT) {
    throw new Error(`cropRois plus includeHandCrop may produce at most ${CROP_MAX_COUNT} crops`);
  }
  return plan;
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * Crop one ROI from image bytes, upscale small regions for legibility and optionally paint a
 * local 0..999 grid. Uses sharp only when actually cropping.
 */
export async function cropRoiBuffer(
  input: Buffer | Uint8Array,
  roi: CropRoi,
  options: CropRenderOptions = {},
): Promise<CropRenderResult> {
  const { default: sharp } = await import('sharp');
  const minLongEdge = clampInt(options.minLongEdge ?? CROP_DEFAULT_MIN_LONG_EDGE, 0, 8192, CROP_DEFAULT_MIN_LONG_EDGE);
  const maxLongEdge = clampInt(options.maxLongEdge ?? CROP_DEFAULT_MAX_LONG_EDGE, 64, 8192, CROP_DEFAULT_MAX_LONG_EDGE);
  const quality = clampInt(options.quality ?? 90, 1, 100, 90);

  // Apply EXIF orientation first so the ROI mapping matches the displayed frame dimensions.
  const oriented = await sharp(input, { limitInputPixels: 64 * 1024 * 1024 })
    .rotate()
    .toBuffer({ resolveWithObject: true });
  const sourceWidth = oriented.info.width;
  const sourceHeight = oriented.info.height;
  const rect = roiToPixelRect(roi, sourceWidth, sourceHeight);

  const cropped = await sharp(oriented.data, { limitInputPixels: 64 * 1024 * 1024 })
    .extract(rect)
    .toBuffer({ resolveWithObject: true });

  let width = cropped.info.width;
  let height = cropped.info.height;
  const longEdge = Math.max(width, height);
  let targetWidth = width;
  let targetHeight = height;
  if (minLongEdge > 0 && longEdge < minLongEdge) {
    const scale = minLongEdge / longEdge;
    targetWidth = Math.max(1, Math.round(width * scale));
    targetHeight = Math.max(1, Math.round(height * scale));
  }
  if (Math.max(targetWidth, targetHeight) > maxLongEdge) {
    const scale = maxLongEdge / Math.max(targetWidth, targetHeight);
    targetWidth = Math.max(1, Math.round(targetWidth * scale));
    targetHeight = Math.max(1, Math.round(targetHeight * scale));
  }

  let pipeline = sharp(cropped.data, { limitInputPixels: 64 * 1024 * 1024 });
  if (targetWidth !== width || targetHeight !== height) {
    pipeline = pipeline.resize(targetWidth, targetHeight, { kernel: 'lanczos3' });
    width = targetWidth;
    height = targetHeight;
  }
  if (options.grid) {
    const step = options.gridStep === undefined ? 100 : clampInt(options.gridStep, 1, 999, 100);
    const svg = Buffer.from(buildGridSvg(width, height, { step }), 'utf8');
    pipeline = pipeline.composite([{ input: svg, top: 0, left: 0 }]);
  }
  const data = await pipeline.jpeg({ quality, mozjpeg: true }).toBuffer();
  return { data, width, height, sourceWidth, sourceHeight, rect };
}

/** Read the source frame once and render every crop; one bad ROI never drops the others. */
export async function cropRoisFromFile(
  path: string,
  rois: CropRoi[],
  options: CropRenderOptions = {},
): Promise<CropBatchResult> {
  const input = await readFile(path);
  const crops: CropItem[] = [];
  const errors: Array<{ label: string; message: string }> = [];
  for (const [index, roi] of rois.entries()) {
    const label = roi.label ?? `crop-${index + 1}`;
    try {
      const rendered = await cropRoiBuffer(input, roi, options);
      crops.push({ label, roi, ...rendered });
    } catch (error) {
      errors.push({ label, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { crops, errors };
}
