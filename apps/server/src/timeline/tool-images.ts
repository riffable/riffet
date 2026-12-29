import { closeSync, fstatSync, openSync, readSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NativeWorkbenchEvent } from '../../../../packages/contracts/src/index.js';
import { STORAGE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { INLINE_IMAGE_LIMIT } from '../../../../packages/plugin-api/src/kit/tool-images.js';
import type { Journal } from '../journal/journal.js';
import { canServeSessionImage, MEDIA_MAX_BYTES } from './media.js';

/**
 * Tool images kept by the conversation itself. A row that only named the file a tool read breaks once the
 * agent moves or deletes it, and an image larger than an event's inline budget used to be left out. On its way
 * into the journal, each image is stored as one of the session's blobs and the row names it as
 * `snapshot: 'blob:<sha256>'`; the media route serves it back to that session only. The path stays for the
 * label and for opening the file.
 */
export const TOOL_IMAGE_BLOB = 'blob:';

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;

/** The hash a `blob:` snapshot names, or `undefined` for any other snapshot (a driver's own reference). */
export function toolImageBlobHash(snapshot: string): string | undefined {
  if (!snapshot.startsWith(TOOL_IMAGE_BLOB)) return undefined;
  const hash = snapshot.slice(TOOL_IMAGE_BLOB.length);
  return /^[0-9a-f]{64}$/.test(hash) ? hash : undefined;
}

/** The formats the media route serves, recognised from the bytes rather than a name or a declared type. */
export function servedImageType(data: Buffer): string | undefined {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6 && /^GIF8[79]a$/.test(data.subarray(0, 6).toString('ascii'))) return 'image/gif';
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return undefined;
}

/** An absolute local path from what a tool named: a plain path, `~/…`, or a `file://` URL. */
function localPath(value: string): string | undefined {
  let path = value.trim();
  if (path.startsWith('file://')) {
    try { path = fileURLToPath(path); } catch { return undefined; }
  } else if (path === '~' || path.startsWith('~/')) path = join(homedir(), path.slice(2));
  return isAbsolute(path) ? path : undefined;
}

/** The file's bytes when it is a regular file small enough to serve; never blocks on a pipe or device. */
function readImageFile(value: string): Buffer | undefined {
  const path = localPath(value);
  if (!path) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MEDIA_MAX_BYTES) return undefined;
    const bytes = Buffer.allocUnsafe(stat.size);
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, read);
      if (n <= 0) break;
      read += n;
    }
    return read === bytes.length ? bytes : undefined;
  } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
}

type Store = (bytes: Buffer, type: string) => string | undefined;

/** Capture runs inside a journal transaction. Only inspect fixed-size headers here. */
function snapshotDimensions(image: Record<string, unknown>, data: Buffer, type: string) {
  if (typeof image.width === 'number' && image.width > 0 && typeof image.height === 'number' && image.height > 0) return {};
  let width: number, height: number;
  if (type === 'image/png' && data.length >= 24 && data.readUInt32BE(8) === 13 && data.toString('ascii', 12, 16) === 'IHDR') {
    width = data.readUInt32BE(16);
    height = data.readUInt32BE(20);
  } else if (type === 'image/gif' && data.length >= 10) {
    width = data.readUInt16LE(6);
    height = data.readUInt16LE(8);
  } else return {};
  return width > 0 && height > 0 && width <= 0x7fffffff && height <= 0x7fffffff ? { width, height } : {};
}

/** One image item with its bytes kept as a session blob, or as it was (minus oversized inline data) when that fails. */
function captured(image: Record<string, unknown>, known: () => readonly Record<string, unknown>[], store: Store): Record<string, unknown> {
  const { data, omitted: _omitted, ...rest } = image;
  const inline = text(data);
  const path = text(image.path);
  // A re-read of a row already captured keeps its snapshot: the file may be gone by now, and reading it again is waste.
  if (!inline && path) {
    const prior = known().find(item => item.path === path && text(item.snapshot));
    if (prior) return {
      ...rest, snapshot: prior.snapshot,
      ...(text(prior.mimeType) ? { mimeType: prior.mimeType } : {}),
      ...(typeof prior.bytes === 'number' ? { bytes: prior.bytes } : {}),
      ...(typeof prior.width === 'number' && typeof prior.height === 'number' ? { width: prior.width, height: prior.height } : {}),
    };
  }
  const bytes = inline ? Buffer.from(inline, 'base64') : path ? readImageFile(path) : undefined;
  const type = bytes && servedImageType(bytes);
  if (bytes && canServeSessionImage(type, bytes.length)) {
    const hash = store(bytes, type);
    // Keep key order identical to the prior-snapshot path. The journal compares serialized events.
    if (hash) return { ...rest, snapshot: TOOL_IMAGE_BLOB + hash, mimeType: type, bytes: bytes.length, ...snapshotDimensions(image, bytes, type) };
  }
  // Not kept: a small inline picture still travels as it is; a large one is left out but keeps what it knows of itself.
  if (inline && inline.length <= INLINE_IMAGE_LIMIT) return image;
  if (inline) return { ...rest, ...(path ? {} : { omitted: true }), ...(bytes?.length ? { bytes: bytes.length } : {}) };
  return image;
}

function imagesOf(event: NativeWorkbenchEvent | undefined): Record<string, unknown>[] {
  const content = record(event?.data)?.content;
  return Array.isArray(content) ? content.flatMap(item => {
    const image = record(record(item)?.content);
    return image?.type === 'image' ? [image] : [];
  }) : [];
}

/**
 * The event as the journal stores it: every tool image that names a file or carries data beyond the inline
 * budget is captured. `known` reads the entity's stored version, only when a path needs it. Small inline images
 * without a path, and ones with a `uri` or an existing snapshot, pass unchanged.
 */
export function captureToolImages(event: NativeWorkbenchEvent, known: () => NativeWorkbenchEvent | undefined, store: Store): NativeWorkbenchEvent {
  if (event.type !== 'tool_call' && event.type !== 'tool_call_update') return event;
  const content = record(event.data)?.content;
  if (!Array.isArray(content)) return event;
  let changed = false;
  let prior: Record<string, unknown>[] | undefined;
  const priorImages = () => prior ??= imagesOf(known());
  const next = content.map(item => {
    const outer = record(item);
    const image = record(outer?.content);
    if (image?.type !== 'image' || text(image.snapshot) || text(image.uri)) return item;
    const inline = text(image.data);
    // Clients load a row that names a path from that path, so even a small picture beside one is captured.
    if (!text(image.path) && (!inline || inline.length <= INLINE_IMAGE_LIMIT)) return item;
    const kept = captured(image, priorImages, store);
    if (kept === image) return item;
    changed = true;
    return { ...outer, content: kept };
  });
  return changed ? { ...event, data: { ...event.data, content: next } } as NativeWorkbenchEvent : event;
}

/** The capture a session's writer applies, storing into that session's blobs within its budget. */
export function sessionToolImages(journal: Journal, sessionId: string): (event: NativeWorkbenchEvent, known: () => NativeWorkbenchEvent | undefined) => NativeWorkbenchEvent {
  const store: Store = (bytes, type) => {
    try { return journal.putSessionImage(sessionId, bytes, type, STORAGE_BUDGET.toolImageSessionBytes); } catch { return undefined; }
  };
  return (event, known) => captureToolImages(event, known, store);
}
