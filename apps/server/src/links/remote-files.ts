import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, rename, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import { LINK_BUDGET } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';

/**
 * Target-side & shared streaming file transfer primitives for `/api/remote/files`
 * (docs/REMOTE-EXEC.md §4 & §6.2). Raw bytes stream directly over HTTP/2 CONNECT tunnels;
 * nothing is buffered in RAM or serialized into JSON.
 */

export type TransferEncoding = 'zstd' | 'gzip' | 'identity';

export function supportsZstd(): boolean {
  return typeof zlib.createZstdCompress === 'function' && typeof zlib.createZstdDecompress === 'function';
}

export function createCompressor(encoding: TransferEncoding): Transform | undefined {
  if (encoding === 'zstd' && supportsZstd()) return zlib.createZstdCompress();
  if (encoding === 'gzip') return zlib.createGzip({ level: 3 });
  return undefined;
}

export function createDecompressor(encoding: TransferEncoding): Transform | undefined {
  if (encoding === 'zstd') {
    if (!supportsZstd()) throw new AppError('INVALID_INPUT', 'zstd decompression is not supported on this Node runtime', 400);
    return zlib.createZstdDecompress();
  }
  if (encoding === 'gzip') return zlib.createGunzip();
  return undefined;
}

/** Expands `~` / `~/` against home; relative paths are home-relative (matching remote-exec). */
export function resolveRemotePath(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed.includes('\0')) {
    throw new AppError('INVALID_PATH', 'Path must be a non-empty string without NUL bytes', 400);
  }
  const home = homedir();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/')) return resolve(home, trimmed.slice(2));
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(home, trimmed);
}

/** Streaming SHA-256 hex digest of a file on disk without buffering it in memory. */
export async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolveDone, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.once('end', () => resolveDone());
    stream.once('error', reject);
  });
  return hash.digest('hex');
}

export interface RemoteFileDownload {
  path: string;
  stream: Readable;
  size: number;
  mode: number;
  sha256: string;
  encoding: TransferEncoding;
}

/** Opens a regular file for streaming download, enforcing `LINK_BUDGET.fileTransferMaxBytes`. */
export async function openRemoteFileDownload(
  rawPath: string,
  options?: { encoding?: TransferEncoding },
): Promise<RemoteFileDownload> {
  const target = resolveRemotePath(rawPath);
  let info;
  try {
    info = await stat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new AppError('FILE_NOT_FOUND', `File not found: ${target}`, 404);
    }
    throw new AppError('INVALID_PATH', `Cannot read file: ${target}`, 400);
  }
  if (!info.isFile()) {
    throw new AppError('INVALID_PATH', `Not a regular file: ${target}`, 400);
  }
  if (info.size > LINK_BUDGET.fileTransferMaxBytes) {
    throw new AppError('FILE_TOO_LARGE', `File exceeds ${LINK_BUDGET.fileTransferMaxBytes} bytes`, 413);
  }
  const sha256 = await computeFileSha256(target);
  const preferred: TransferEncoding = options?.encoding ?? (supportsZstd() ? 'zstd' : 'gzip');
  const encoding: TransferEncoding = preferred === 'zstd' && !supportsZstd() ? 'gzip' : preferred;
  const raw = createReadStream(target);
  const comp = createCompressor(encoding);
  const stream: Readable = comp ? raw.pipe(comp) : raw;
  if (comp) {
    raw.on('error', err => comp.destroy(err));
  }
  return { path: target, stream, size: info.size, mode: info.mode & 0o777, sha256, encoding };
}

export interface RemoteFileUploadOptions {
  overwrite?: boolean;
  mode?: number;
  expectedSha256?: string;
  encoding?: TransferEncoding;
  signal?: AbortSignal;
}

export interface RemoteFileUploadOutcome {
  path: string;
  bytes: number;
  sha256: string;
  durationMs: number;
}

/**
 * Receives a streaming upload to a sibling temp file, checks size limit + SHA-256, and atomically
 * renames into place. Any error or abort unlinks the temp file so half-written files never appear.
 */
export async function receiveRemoteFileUpload(
  rawPath: string,
  body: Readable,
  options: RemoteFileUploadOptions = {},
): Promise<RemoteFileUploadOutcome> {
  const startedAt = Date.now();
  const target = resolveRemotePath(rawPath);

  let existing;
  try {
    existing = await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new AppError('INVALID_PATH', `Cannot inspect target path: ${target}`, 400);
    }
  }
  if (existing) {
    if (existing.isDirectory()) throw new AppError('INVALID_PATH', `Target path is a directory: ${target}`, 400);
    if (options.overwrite === false) throw new AppError('FILE_EXISTS', `Target file already exists: ${target}`, 409);
  }

  await mkdir(dirname(target), { recursive: true });
  const tmpPath = `${target}.riffet-tmp-${randomUUID()}`;
  const hash = createHash('sha256');
  let bytes = 0;

  const meter = new Transform({
    transform(chunk: Buffer, _enc, callback) {
      bytes += chunk.length;
      if (bytes > LINK_BUDGET.fileTransferMaxBytes) {
        callback(new AppError('FILE_TOO_LARGE', `Upload exceeds ${LINK_BUDGET.fileTransferMaxBytes} bytes`, 413));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  const decompressor = createDecompressor(options.encoding ?? 'identity');
  const out = createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });

  try {
    if (decompressor) {
      await pipeline(body, decompressor, meter, out, options.signal ? { signal: options.signal } : undefined);
    } else {
      await pipeline(body, meter, out, options.signal ? { signal: options.signal } : undefined);
    }
    const sha256 = hash.digest('hex');
    if (options.expectedSha256 && sha256 !== options.expectedSha256.trim().toLowerCase()) {
      throw new AppError('CHECKSUM_MISMATCH', `SHA-256 mismatch (expected ${options.expectedSha256}, got ${sha256})`, 400);
    }
    if (typeof options.mode === 'number' && Number.isFinite(options.mode)) {
      await chmod(tmpPath, options.mode & 0o777);
    }
    await rename(tmpPath, target);
    return { path: target, bytes, sha256, durationMs: Date.now() - startedAt };
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    if (error instanceof AppError) throw error;
    if ((error as { name?: string })?.name === 'AbortError') {
      throw new AppError('ABORTED', 'File upload cancelled', 499);
    }
    throw new AppError('FILE_TRANSFER_FAILED', error instanceof Error ? error.message : String(error), 500);
  }
}
