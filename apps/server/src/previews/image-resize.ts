import sharp from 'sharp';
import { IMAGE_DISPLAY_EDGE_PX, IMAGE_OCR_BUDGET } from '../../../../packages/contracts/src/budgets.js';

const MAX_MAX_EDGE_PX = IMAGE_DISPLAY_EDGE_PX.web * 2;
const MAX_INPUT_PIXELS = IMAGE_OCR_BUDGET.maxPixels * 2;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const RESIZABLE_FORMATS = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpeg'],
  ['image/webp', 'webp'],
  ['image/avif', 'heif'],
  ['image/gif', 'gif'],
]);

/** Parses an optional `maxEdge` query param, clamping valid positive integers and ignoring invalid input. */
export function parseImageMaxEdge(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
  return Math.min(MAX_MAX_EDGE_PX, parsed);
}

function isAnimatedPng(data: Buffer): boolean {
  if (data.length < 8 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  for (let offset = 8; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset);
    const type = data.toString('ascii', offset + 4, offset + 8);
    if (type === 'acTL') return true;
    if (type === 'IDAT' || type === 'IEND') return false;
    offset += size + 12;
  }
  return false;
}

/**
 * Downscales an oversized static raster image so its long edge fits within `maxEdge` pixels.
 * Preserves orientation, skips SVGs, animated images and already-small images, and falls back
 * to the original bytes on any decode/encode failure.
 */
export async function resizeImageForDisplay(
  data: Buffer,
  mimeType: string,
  maxEdge?: number,
): Promise<Buffer> {
  if (maxEdge === undefined) return data;
  const mime = mimeType.split(';', 1)[0]!.trim().toLowerCase();
  const format = RESIZABLE_FORMATS.get(mime);
  if (!format || (format === 'png' && isAnimatedPng(data))) return data;
  try {
    const image = sharp(data, { limitInputPixels: MAX_INPUT_PIXELS });
    const metadata = await image.metadata();
    if (metadata.format !== format || (format === 'heif' && metadata.compression !== 'av1')) return data;
    if ((metadata.pages ?? 1) > 1) return data;
    if (Math.max(metadata.width, metadata.height) <= maxEdge || metadata.width * metadata.height > MAX_INPUT_PIXELS) return data;
    const pipeline = image.autoOrient()
      .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true });
    switch (format) {
      case 'png': return await pipeline.png().toBuffer();
      case 'jpeg': return await pipeline.jpeg({ quality: 85 }).toBuffer();
      case 'webp': return await pipeline.webp({ quality: 85 }).toBuffer();
      case 'heif': return await pipeline.avif({ quality: 65 }).toBuffer();
      case 'gif': return await pipeline.gif().toBuffer();
      default: return data;
    }
  } catch {
    return data;
  }
}
