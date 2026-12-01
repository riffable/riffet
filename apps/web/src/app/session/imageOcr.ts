import { IMAGE_OCR_BUDGET, isOcrRasterMime, type ImageOcrMediaInput, type ImageOcrResult } from '@contracts';
import { api } from '@/lib/api';
import { boundedCache } from '@/lib/bounded-cache';
import { registerBounded } from '@/lib/cache-registry';
import { serverOfObject } from '@/lib/server-routing';
import { readBase64 } from './image-upload';

type OcrSource =
  | { kind: 'project'; id: string; path: string; version?: string }
  | { kind: 'session'; id: string; media: ImageOcrMediaInput }
  | { kind: 'attachment'; id: string }
  | { kind: 'draft' };
type OcrTarget = OcrSource & { serverId?: string; immutable: boolean };

export function parseOcrTarget(src: string): OcrTarget | undefined {
  if (src.startsWith('data:')) {
    const comma = src.indexOf(',');
    if (comma < 0) return;
    const header = src.slice(5, comma);
    if (!isOcrRasterMime(header.split(';', 1)[0]!)) return;
    // Percent-encoding takes at most three characters per byte. Check the decoded size again before upload.
    const maximum = /;base64$/i.test(header) ? 4 * Math.ceil(IMAGE_OCR_BUDGET.inputBytes / 3) : 3 * IMAGE_OCR_BUDGET.inputBytes;
    if (src.length - comma - 1 <= maximum) return { kind: 'draft', immutable: true };
    return;
  }
  try {
    const url = new URL(src, window.location.href);
    if (url.origin !== window.location.origin || url.username || url.password) return;
    if (url.protocol === 'blob:') return { kind: 'draft', immutable: true };
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
    const parts = /^\/api\/(?:servers\/([^/]+)\/)?(projects|sessions|attachments)\/([^/]+)(\/[^?#]*)?$/.exec(url.pathname);
    if (!parts) return;
    const [, server, resource, encodedId, suffix] = parts;
    const id = decodeURIComponent(encodedId!);
    const serverId = server ? decodeURIComponent(server) : serverOfObject(id);
    const path = url.searchParams.get('path');
    if (path && /\.svgz?$/i.test(path)) return;
    if (resource === 'projects' && suffix === '/file/image' && path) {
      const version = url.searchParams.get('version') ?? undefined;
      return { kind: 'project', serverId, id, path, ...(version ? { version } : {}), immutable: Boolean(version) };
    }
    if (resource === 'sessions' && suffix === '/media') {
      const snapshot = url.searchParams.get('snapshot');
      if (snapshot && path === null) return { kind: 'session', serverId, id, media: { snapshot }, immutable: true };
      if (path && snapshot === null) return { kind: 'session', serverId, id, media: { path }, immutable: false };
    }
    if (resource === 'attachments' && !suffix) return { kind: 'attachment', serverId, id, immutable: true };
  } catch { /* Malformed URL or encoded path segment. */ }
}

const { cacheEntries, cacheBytes } = IMAGE_OCR_BUDGET;
const results = boundedCache<string, { result: ImageOcrResult; bytes: number }>({
  limit: cacheEntries, maxWeight: cacheBytes, weigh: (src, entry) => src.length * 2 + entry.bytes,
});
registerBounded('image-ocr-results', results, cacheEntries, cacheBytes);

/** Read only the blob URL's metadata before offering OCR. An object URL can also point to an SVG. */
export async function canReadOcrBlob(src: string, signal: AbortSignal): Promise<boolean> {
  if (!src.startsWith('blob:')) return true;
  const response = await fetch(src, { signal });
  void response.body?.cancel().catch(() => {});
  return response.ok && isOcrRasterMime(response.headers.get('content-type') ?? '')
    && Number(response.headers.get('content-length')) <= IMAGE_OCR_BUDGET.inputBytes;
}

export async function recognizeImage(src: string, signal: AbortSignal): Promise<ImageOcrResult> {
  signal.throwIfAborted();
  const target = parseOcrTarget(src);
  if (!target) throw new Error('Unsupported OCR source');
  // Mutable paths are re-read. A linked image always goes through its owner's current access checks.
  const reusable = target.immutable && !target.serverId;
  const known = reusable && results.get(src);
  if (known) return known.result;
  let result: ImageOcrResult;
  switch (target.kind) {
    case 'project': result = await api.projectImageOcr(target.id, { path: target.path, ...(target.version ? { version: target.version } : {}) }, signal, target.serverId); break;
    case 'session': result = await api.sessionImageOcr(target.id, target.media, signal, target.serverId); break;
    case 'attachment': result = await api.attachmentOcr(target.id, signal, target.serverId); break;
    case 'draft': {
      const response = await fetch(src, { signal });
      const mime = response.headers.get('content-type')?.split(';', 1)[0] ?? '';
      if (!response.ok || !isOcrRasterMime(mime) || Number(response.headers.get('content-length')) > IMAGE_OCR_BUDGET.inputBytes) {
        await response.body?.cancel();
        throw new Error('Unsupported OCR image');
      }
      const blob = await response.blob();
      if (blob.size > IMAGE_OCR_BUDGET.inputBytes) throw new Error('OCR image too large');
      const dataBase64 = await readBase64(blob, blob.type);
      signal.throwIfAborted();
      result = await api.draftImageOcr({ mimeType: mime, dataBase64 }, signal);
      break;
    }
  }
  signal.throwIfAborted();
  if (reusable) results.set(src, { result, bytes: JSON.stringify(result).length * 2 });
  return result;
}
