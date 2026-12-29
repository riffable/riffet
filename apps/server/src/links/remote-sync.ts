import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, rm, symlink, unlink } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import {
  LINK_BUDGET,
  type RemoteSyncApplyResult,
  type RemoteSyncManifestEntry,
  type RemoteSyncPlanRequest,
  type RemoteSyncPlanResult,
} from '../../../../packages/contracts/src/index.js';
import { isWithinPath } from '../../../../packages/plugin-api/src/kit/paths.js';
import { AppError } from '../errors.js';
import { nativePack, nativeSync, nativeUnpack } from './remote-sync-native.js';
import { computeFileSha256, createCompressor, createDecompressor, resolveRemotePath, supportsZstd, type TransferEncoding } from './remote-files.js';

/**
 * 2-RTT incremental directory sync engine over Riffet HTTP/2 link tunnels (docs/REMOTE-EXEC.md §4 & §6.2):
 * manifest diffing (respecting `.gitignore` + excludes), streaming PAX+USTAR tar over zstd/gzip,
 * strict symlink/path containment, and atomic per-file replacement. Zero external dependencies.
 */

export const DEFAULT_SYNC_EXCLUDES = [
  '.git',
  'node_modules',
  'build',
  '.gradle',
  'DerivedData',
  'dist',
  '.DS_Store',
] as const;

const TAR_BLOCK = 512;

/** Validates and normalizes a POSIX relative path for sync manifests and tar entries. */
export function validateSyncRelPath(raw: string): string {
  if (typeof raw !== 'string' || !raw || raw.includes('\0') || /[\x00-\x1f]/.test(raw)) {
    throw new AppError('INVALID_PATH', `Invalid sync path: ${String(raw)}`, 400);
  }
  const normalized = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!normalized || raw.startsWith('/') || raw.startsWith('\\') || /^[a-zA-Z]:/.test(raw)) {
    throw new AppError('INVALID_PATH', `Sync path must be relative: ${raw}`, 400);
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new AppError('INVALID_PATH', `Sync path escapes root: ${raw}`, 400);
    }
  }
  return normalized;
}

function isInsideRoot(realRoot: string, candidate: string): boolean {
  return isWithinPath(realRoot, candidate);
}

// --------------------------------------------------------------------------- glob & .gitignore matcher

interface IgnoreRule {
  negated: boolean;
  dirOnly: boolean;
  match: (relPath: string, isDir: boolean) => boolean;
}

function globToRegExp(pattern: string): RegExp {
  let out = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') { out += '(?:.*/)?'; i += 3; }
        else { out += '.*'; i += 2; }
      } else {
        out += '[^/]*';
        i++;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i++;
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += `\\${ch}`;
      i++;
    } else {
      out += ch;
      i++;
    }
  }
  out += '$';
  return new RegExp(out);
}

function compileRule(rawLine: string, prefixDir = ''): IgnoreRule | undefined {
  let line = rawLine.trim();
  if (!line || line.startsWith('#')) return undefined;
  let negated = false;
  if (line.startsWith('!')) {
    negated = true;
    line = line.slice(1).trim();
    if (!line) return undefined;
  }
  let dirOnly = false;
  if (line.endsWith('/')) {
    dirOnly = true;
    line = line.slice(0, -1);
    if (!line) return undefined;
  }
  const anchored = line.startsWith('/') || line.includes('/');
  if (line.startsWith('/')) line = line.slice(1);
  const fullPattern = prefixDir ? `${prefixDir}/${line}` : line;

  if (!anchored && !prefixDir) {
    const segRe = globToRegExp(line);
    return {
      negated,
      dirOnly,
      match(relPath: string, isDir: boolean) {
        const parts = relPath.split('/');
        if (dirOnly) {
          // Match any ancestor directory or the path itself if it is a directory.
          const limit = isDir ? parts.length : parts.length - 1;
          for (let i = 0; i < limit; i++) if (segRe.test(parts[i]!)) return true;
          return false;
        }
        return parts.some(part => segRe.test(part));
      },
    };
  }

  const fullRe = globToRegExp(fullPattern);
  const dirPrefixRe = globToRegExp(`${fullPattern}/**`);
  return {
    negated,
    dirOnly,
    match(relPath: string, isDir: boolean) {
      if (dirOnly) {
        return (isDir && fullRe.test(relPath)) || dirPrefixRe.test(relPath);
      }
      return fullRe.test(relPath) || dirPrefixRe.test(relPath);
    },
  };
}

function isIgnored(rules: readonly IgnoreRule[], relPath: string, isDir: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.match(relPath, isDir)) ignored = !rule.negated;
  }
  return ignored;
}

// --------------------------------------------------------------------------- manifest scan & plan

export interface ScanManifestOptions {
  exclude?: readonly string[];
  useGitignore?: boolean;
  includeDefaultExcludes?: boolean;
  signal?: AbortSignal;
}

export async function scanSyncManifest(
  rawRoot: string,
  options: ScanManifestOptions = {},
): Promise<{ root: string; entries: RemoteSyncManifestEntry[]; skippedSymlinks: string[] }> {
  const realRoot = await scanRoot(rawRoot);
  const exclude = [...(options.includeDefaultExcludes === false ? [] : DEFAULT_SYNC_EXCLUDES), ...(options.exclude ?? [])];
  const manifest = await nativeSync('scan', realRoot, { exclude, useGitignore: options.useGitignore === true }, options.signal);
  if (manifest) return { root: realRoot, ...manifest };
  return scanFiles(realRoot, exclude, options);
}

async function scanRoot(rawRoot: string): Promise<string> {
  const root = resolveRemotePath(rawRoot);
  try {
    const st = await lstat(root);
    if (!st.isDirectory()) throw new AppError('INVALID_PATH', `Not a directory: ${root}`, 400);
    return await realpath(root);
  } catch (error) {
    if (error instanceof AppError) throw error;
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new AppError('FILE_NOT_FOUND', `Directory not found: ${root}`, 404);
    }
    throw new AppError('INVALID_PATH', `Cannot inspect directory: ${root}`, 400);
  }
}

async function scanFiles(realRoot: string, exclude: readonly string[], options: ScanManifestOptions) {
  const baseRules: IgnoreRule[] = [];
  for (const pat of exclude) {
    const rule = compileRule(pat);
    if (rule) baseRules.push(rule);
  }

  const entries: RemoteSyncManifestEntry[] = [];
  const skippedSymlinks: string[] = [];

  const walk = async (absDir: string, relDir: string, inheritedRules: readonly IgnoreRule[]): Promise<void> => {
    if (options.signal?.aborted) throw new AppError('ABORTED', 'Sync scan cancelled', 499);
    let rules = inheritedRules;
    if (options.useGitignore) {
      try {
        const ignoreFile = await realpath(join(absDir, '.gitignore'));
        const text = isInsideRoot(realRoot, ignoreFile) ? await readFile(ignoreFile, 'utf8') : '';
        const local: IgnoreRule[] = [];
        for (const line of text.split(/\r?\n/)) {
          const compiled = compileRule(line, relDir);
          if (compiled) local.push(compiled);
        }
        if (local.length) rules = [...inheritedRules, ...local];
      } catch {
        /* no .gitignore here */
      }
    }

    const dirEntries = await readdir(absDir, { withFileTypes: true });
    for (const item of dirEntries) {
      if (options.signal?.aborted) throw new AppError('ABORTED', 'Sync scan cancelled', 499);
      const relPath = relDir ? `${relDir}/${item.name}` : item.name;
      const absPath = join(absDir, item.name);

      if (item.isDirectory()) {
        if (isIgnored(rules, relPath, true)) continue;
        await walk(absPath, relPath, rules);
        continue;
      }

      if (isIgnored(rules, relPath, false)) continue;

      if (item.isSymbolicLink()) {
        const target = await readlink(absPath);
        const resolvedTarget = resolve(dirname(absPath), target);
        if (!isInsideRoot(realRoot, resolvedTarget)) {
          skippedSymlinks.push(relPath);
          continue;
        }
        if (entries.length >= LINK_BUDGET.syncMaxFiles) {
          throw new AppError('SYNC_TOO_MANY_FILES', `Sync exceeds ${LINK_BUDGET.syncMaxFiles} files`, 413);
        }
        const st = await lstat(absPath);
        entries.push({
          path: relPath,
          kind: 'symlink',
          size: 0,
          mtimeMs: Math.trunc(st.mtimeMs),
          mode: st.mode & 0o777,
          target,
        });
        continue;
      }

      if (item.isFile()) {
        if (entries.length >= LINK_BUDGET.syncMaxFiles) {
          throw new AppError('SYNC_TOO_MANY_FILES', `Sync exceeds ${LINK_BUDGET.syncMaxFiles} files`, 413);
        }
        const st = await lstat(absPath);
        entries.push({
          path: relPath,
          kind: 'file',
          size: st.size,
          mtimeMs: Math.trunc(st.mtimeMs),
          mode: st.mode & 0o777,
        });
      }
    }
  };

  await walk(realRoot, '', baseRules);
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { root: realRoot, entries, skippedSymlinks };
}

/** Computes SHA-256 digests for a subset of relative paths under `rootDir` (for hashCheck resolution). */
export async function computeManifestHashes(rootDir: string, paths: readonly string[]): Promise<Record<string, string>> {
  if (paths.length > LINK_BUDGET.syncMaxFiles) {
    throw new AppError('SYNC_TOO_MANY_FILES', `Sync exceeds ${LINK_BUDGET.syncMaxFiles} files`, 413);
  }
  const realRoot = await realpath(resolveRemotePath(rootDir));
  const files = paths.map(validateSyncRelPath);
  const out: Record<string, string> = Object.create(null);
  const hashes = await nativeSync('hash', realRoot, { paths: files });
  if (hashes) return Object.assign(out, hashes);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(files.length, LINK_BUDGET.syncHashConcurrency) }, async () => {
    while (next < files.length) {
      const rel = files[next++]!;
      const full = resolve(realRoot, rel);
      if (!isInsideRoot(realRoot, full)) continue;
      try {
        const st = await lstat(full);
        if (st.isFile() && await realpath(full) === full) out[rel] = await computeFileSha256(full);
      } catch { /* missing */ }
    }
  }));
  return out;
}

/** RTT 1: compares source manifest against `remoteDir` and returns the minimal delta plan. */
export async function planRemoteSync(req: RemoteSyncPlanRequest): Promise<RemoteSyncPlanResult> {
  if (!Array.isArray(req.entries)) throw new AppError('INVALID_INPUT', 'entries must be an array', 400);
  if (req.entries.length > LINK_BUDGET.syncMaxFiles) {
    throw new AppError('SYNC_TOO_MANY_FILES', `Sync exceeds ${LINK_BUDGET.syncMaxFiles} files`, 413);
  }
  const sourceMap = new Map<string, RemoteSyncManifestEntry>();
  for (const entry of req.entries) {
    const rel = validateSyncRelPath(entry.path);
    sourceMap.set(rel, { ...entry, path: rel });
  }

  let targetRoot: string;
  try {
    targetRoot = await scanRoot(req.remoteDir);
  } catch (error) {
    if (error instanceof AppError && error.code === 'FILE_NOT_FOUND') {
      return {
        send: [...sourceMap.keys()],
        hashCheck: [],
        delete: [],
        unchanged: 0,
      };
    }
    throw error;
  }

  const exclude = [...DEFAULT_SYNC_EXCLUDES, ...(req.exclude ?? [])];
  const plan = await nativeSync('plan', targetRoot, { entries: [...sourceMap.values()], exclude, delete: req.delete === true });
  if (plan) return plan;
  const targetScan = await scanFiles(targetRoot, exclude, {});
  const targetMap = new Map<string, RemoteSyncManifestEntry>();
  for (const entry of targetScan.entries) targetMap.set(entry.path, entry);

  const candidates: string[] = [];
  const compare: string[] = [];
  const hashCheck: string[] = [];
  let unchanged = 0;

  for (const [rel, src] of sourceMap) {
    const dst = targetMap.get(rel);
    if (!dst || dst.kind !== src.kind) {
      candidates.push(rel);
      continue;
    }
    if (src.kind === 'symlink') {
      if (src.target !== dst.target) candidates.push(rel);
      else unchanged++;
      continue;
    }
    if (src.size !== dst.size || (src.mode & 0o777) !== (dst.mode & 0o777)) {
      candidates.push(rel);
      continue;
    }
    if (Math.abs(src.mtimeMs - dst.mtimeMs) <= 1_000) {
      unchanged++;
      continue;
    }
    if (src.sha256) {
      candidates.push(rel);
      compare.push(rel);
    } else {
      hashCheck.push(rel);
    }
  }

  // Preserve manifest order regardless of the order the file streams finish in.
  const hashes = compare.length ? await computeManifestHashes(targetScan.root, compare) : undefined;
  const send = hashes ? candidates.filter(rel => !hashes[rel] || hashes[rel] !== sourceMap.get(rel)!.sha256?.toLowerCase()) : candidates;
  unchanged += candidates.length - send.length;

  const toDelete: string[] = [];
  if (req.delete === true) {
    for (const rel of targetMap.keys()) {
      if (!sourceMap.has(rel)) toDelete.push(rel);
    }
  }

  return {
    send,
    hashCheck,
    delete: toDelete,
    unchanged,
    ...(targetScan.skippedSymlinks.length ? { skippedSymlinks: targetScan.skippedSymlinks } : {}),
  };
}

// --------------------------------------------------------------------------- streaming PAX + USTAR tar

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const digits = Math.max(0, Math.trunc(value)).toString(8);
  const field = digits.padStart(length - 1, '0').slice(-(length - 1));
  buf.write(field, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function parseOctal(buf: Buffer, offset: number, length: number): number {
  const text = buf.subarray(offset, offset + length).toString('latin1').split('\0', 1)[0]!.trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new AppError('INVALID_INPUT', 'Invalid sync header', 400);
  return Number.parseInt(text, 8);
}

function tarChecksum(header: Buffer): number {
  // The eight checksum bytes count as spaces regardless of the stored value.
  let sum = 8 * 0x20;
  for (let i = 0; i < header.length; i++) if (i < 148 || i >= 156) sum += header[i]!;
  return sum;
}

function buildPaxRecords(records: Record<string, string>): Buffer {
  const chunks: Buffer[] = [];
  for (const [key, value] of Object.entries(records)) {
    const body = ` ${key}=${value}\n`;
    const bodyBytes = Buffer.byteLength(body, 'utf8');
    // Iterate to converge on total byte length including decimal prefix.
    let len = bodyBytes + 1;
    for (;;) {
      const total = Buffer.byteLength(String(len), 'ascii') + bodyBytes;
      if (total === len) break;
      len = total;
    }
    chunks.push(Buffer.from(`${len}${body}`, 'utf8'));
  }
  return Buffer.concat(chunks);
}

function parsePaxRecords(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  let pos = 0;
  while (pos < buf.length) {
    const space = buf.indexOf(0x20, pos);
    const prefix = space < 0 ? '' : buf.subarray(pos, space).toString('latin1');
    const len = Number(prefix);
    if (!/^\d+$/.test(prefix) || pos + len <= space + 1 || pos + len > buf.length || buf[pos + len - 1] !== 10) {
      throw new AppError('INVALID_INPUT', 'Invalid PAX length', 400);
    }
    const rec = buf.subarray(space + 1, pos + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq <= 0) throw new AppError('INVALID_INPUT', 'Invalid PAX record', 400);
    out[rec.slice(0, eq)] = rec.slice(eq + 1);
    pos += len;
  }
  if (out.size !== undefined && !/^\d+$/.test(out.size)) throw new AppError('INVALID_INPUT', 'Invalid PAX size', 400);
  return out;
}

function needsPax(text: string): boolean {
  return Buffer.byteLength(text, 'utf8') > 99 || /[^\x20-\x7e]/.test(text);
}

function buildTarHeader(fields: { name: string; mode: number; size: number; mtimeSec: number; typeflag: string; linkname?: string }): Buffer {
  const header = Buffer.alloc(TAR_BLOCK, 0);
  header.write(fields.name.slice(0, 99), 0, 99, 'utf8');
  writeOctal(header, 100, 8, fields.mode & 0o777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, fields.size);
  writeOctal(header, 136, 12, fields.mtimeSec);
  header.write(fields.typeflag, 156, 1, 'ascii');
  if (fields.linkname) header.write(fields.linkname.slice(0, 99), 157, 99, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');

  const chk = tarChecksum(header).toString(8).padStart(6, '0').slice(-6);
  header.write(chk, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

async function writeChunk(stream: PassThrough, chunk: Buffer): Promise<void> {
  if (stream.destroyed) throw new AppError('ABORTED', 'Archive stream closed', 499);
  if (!stream.write(chunk)) {
    await new Promise<void>((resolveDrain, reject) => {
      const onDrain = () => { cleanup(); resolveDrain(); };
      const onError = (err: Error) => { cleanup(); reject(err); };
      const onClose = () => { cleanup(); reject(new AppError('ABORTED', 'Archive stream closed', 499)); };
      const cleanup = () => {
        stream.off('drain', onDrain);
        stream.off('error', onError);
        stream.off('close', onClose);
      };
      stream.once('drain', onDrain);
      stream.once('error', onError);
      stream.once('close', onClose);
    });
  }
}

export interface PackSyncResult {
  stream: Readable;
  encoding: TransferEncoding;
  stats: Promise<{ filesPacked: number; rawBytes: number; wireBytes: number }>;
}

/**
 * Streams requested relative paths from `rootDir` as a PAX+USTAR tar archive wrapped in zstd/gzip.
 * Constant memory regardless of file sizes.
 */
export function packSyncArchive(
  rawRoot: string,
  paths: readonly string[],
  options?: { encoding?: TransferEncoding; signal?: AbortSignal },
): PackSyncResult {
  const preferred: TransferEncoding = options?.encoding ?? (supportsZstd() ? 'zstd' : 'gzip');
  const encoding: TransferEncoding = preferred === 'zstd' && !supportsZstd() ? 'gzip' : preferred;
  const tarStream = new PassThrough();
  const comp = createCompressor(encoding);
  const out = new PassThrough();
  out.once('close', () => {
    if (!out.writableFinished) tarStream.destroy(new AppError('ABORTED', 'Sync pack cancelled', 499));
  });
  let wireBytes = 0;

  if (comp) {
    tarStream.pipe(comp);
    comp.on('data', (chunk: Buffer) => { wireBytes += chunk.length; });
    comp.pipe(out);
    tarStream.on('error', err => comp.destroy(err));
    comp.on('error', err => out.destroy(err));
  } else {
    tarStream.on('data', (chunk: Buffer) => { wireBytes += chunk.length; });
    tarStream.pipe(out);
    tarStream.on('error', err => out.destroy(err));
  }

  const onAbort = () => {
    const error = new AppError('ABORTED', 'Sync pack cancelled', 499);
    tarStream.destroy(error);
    out.destroy(error);
  };
  options?.signal?.addEventListener('abort', onAbort, { once: true });
  const stats = (async () => {
    const realRoot = await realpath(resolveRemotePath(rawRoot));
    let filesPacked = 0;
    let rawBytes = 0;

    if (paths.length > LINK_BUDGET.syncMaxFiles) {
      throw new AppError('SYNC_TOO_MANY_FILES', `Sync exceeds ${LINK_BUDGET.syncMaxFiles} files`, 413);
    }

    const files = paths.map(validateSyncRelPath);
    const native = await nativePack(realRoot, files, tarStream, options?.signal);
    for (const rel of native ? [] : files) {
      if (options?.signal?.aborted) throw new AppError('ABORTED', 'Sync pack cancelled', 499);
      const abs = resolve(realRoot, rel);
      if (!isInsideRoot(realRoot, abs)) throw new AppError('PATH_ESCAPE', `Path escapes sync root: ${rel}`, 400);

      let st;
      try { st = await lstat(abs); } catch { continue; }
      if (await realpath(dirname(abs)) !== dirname(abs)) throw new AppError('PATH_ESCAPE', 'Invalid sync parent directory', 400);

      if (st.isSymbolicLink()) {
        const target = await readlink(abs);
        if (!isInsideRoot(realRoot, resolve(dirname(abs), target))) continue;
        const pax: Record<string, string> = {};
        if (needsPax(rel)) pax.path = rel;
        if (needsPax(target)) pax.linkpath = target;
        if (Object.keys(pax).length) {
          const paxBuf = buildPaxRecords(pax);
          await writeChunk(tarStream, buildTarHeader({ name: 'PaxHeader', mode: 0o644, size: paxBuf.length, mtimeSec: 0, typeflag: 'x' }));
          await writeChunk(tarStream, paxBuf);
          const pad = (TAR_BLOCK - (paxBuf.length % TAR_BLOCK)) % TAR_BLOCK;
          if (pad) await writeChunk(tarStream, Buffer.alloc(pad, 0));
        }
        await writeChunk(tarStream, buildTarHeader({
          name: rel,
          mode: st.mode & 0o777,
          size: 0,
          mtimeSec: Math.floor(st.mtimeMs / 1000),
          typeflag: '2',
          linkname: target,
        }));
        filesPacked++;
        continue;
      }

      if (!st.isFile()) continue;
      rawBytes += st.size;
      if (rawBytes > LINK_BUDGET.syncMaxTransferBytes) {
        throw new AppError('SYNC_TOO_LARGE', `Sync archive exceeds ${LINK_BUDGET.syncMaxTransferBytes} bytes`, 413);
      }

      const pax: Record<string, string> = {};
      if (needsPax(rel)) pax.path = rel;
      if (st.size > 0o77777777777) pax.size = String(st.size);
      if (Object.keys(pax).length) {
        const paxBuf = buildPaxRecords(pax);
        await writeChunk(tarStream, buildTarHeader({ name: 'PaxHeader', mode: 0o644, size: paxBuf.length, mtimeSec: 0, typeflag: 'x' }));
        await writeChunk(tarStream, paxBuf);
        const pad = (TAR_BLOCK - (paxBuf.length % TAR_BLOCK)) % TAR_BLOCK;
        if (pad) await writeChunk(tarStream, Buffer.alloc(pad, 0));
      }

      await writeChunk(tarStream, buildTarHeader({
        name: rel,
        mode: st.mode & 0o777,
        size: st.size,
        mtimeSec: Math.floor(st.mtimeMs / 1000),
        typeflag: '0',
      }));

      let written = 0;
      const rs = createReadStream(abs);
      try {
        for await (const chunk of rs) {
          if (options?.signal?.aborted) throw new AppError('ABORTED', 'Sync pack cancelled', 499);
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          // Clamp to statted size if file grew concurrently so the tar framing stays valid.
          const remaining = st.size - written;
          if (remaining <= 0) break;
          const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
          await writeChunk(tarStream, slice);
          written += slice.length;
        }
      } finally {
        rs.destroy();
      }
      if (written < st.size) throw new AppError('SYNC_FAILED', 'Sync source file shrank during transfer', 500);
      const pad = (TAR_BLOCK - (st.size % TAR_BLOCK)) % TAR_BLOCK;
      if (pad) await writeChunk(tarStream, Buffer.alloc(pad, 0));
      filesPacked++;
    }

    // Two 512-byte zero blocks mark end-of-archive.
    if (!native) await writeChunk(tarStream, Buffer.alloc(TAR_BLOCK * 2, 0));
    tarStream.end();
    await finished(out, { readable: false, cleanup: true });
    return { ...(native ?? { filesPacked, rawBytes }), wireBytes };
  })().finally(() => options?.signal?.removeEventListener('abort', onAbort));

  stats.catch(err => {
    tarStream.destroy(err);
    out.destroy(err);
  });

  return { stream: out, encoding, stats };
}

/** Verifies that no existing parent directory component between `realRoot` and `targetPath` is a symlink. */
async function ensureContainedParents(realRoot: string, relPath: string): Promise<string> {
  const parts = relPath.split('/');
  let current = realRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    current = join(current, parts[i]!);
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink()) {
        throw new AppError('PATH_ESCAPE', `Parent path is a symlink: ${relPath}`, 400);
      }
      if (!st.isDirectory()) {
        throw new AppError('INVALID_PATH', `Parent path is not a directory: ${relPath}`, 400);
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        await mkdir(current, { mode: 0o755 });
      } else {
        throw error;
      }
    }
  }
  const finalPath = join(current, parts[parts.length - 1]!);
  if (!isInsideRoot(realRoot, finalPath)) {
    throw new AppError('PATH_ESCAPE', `Target path escapes sync root: ${relPath}`, 400);
  }
  return finalPath;
}

/**
 * RTT 2: extracts a streaming PAX+USTAR tar archive into `remoteDir` in constant memory,
 * enforcing path & symlink containment, byte/file caps, atomic replacement, and safe deletion.
 */
export async function applySyncArchive(
  rawRemoteDir: string,
  archiveStream: Readable,
  options?: { deletePaths?: readonly string[]; encoding?: TransferEncoding; signal?: AbortSignal },
): Promise<RemoteSyncApplyResult> {
  const startedAt = Date.now();
  const root = resolveRemotePath(rawRemoteDir);
  await mkdir(root, { recursive: true });
  const realRoot = await realpath(root);

  let wireBytes = 0;
  let rawBytes = 0;
  let filesTransferred = 0;
  const skippedSymlinks: string[] = [];

  const decomp = createDecompressor(options?.encoding ?? (supportsZstd() ? 'zstd' : 'gzip'));
  const input = decomp ?? new PassThrough();
  archiveStream.on('data', (chunk: Buffer) => { wireBytes += chunk.length; });
  // Keep decoder errors until both stages finish. No deletion is allowed on partial input.
  const decoded = pipeline(archiveStream, input, { signal: options?.signal }).catch((error: unknown) => error);

  let pending = Buffer.alloc(0);
  let state: 'header' | 'pax' | 'file' | 'skip' | 'pad' = 'header';
  let remaining = 0;
  let padAfter = 0;
  let paxChunks: Buffer[] = [];
  let nextPax: Record<string, string> | undefined;
  let currentFile: {
    tmpPath: string;
    destPath: string;
    mode: number;
    mtimeSec: number;
    out: Awaited<ReturnType<typeof open>>;
  } | undefined;

  const abortCurrentFile = async () => {
    if (!currentFile) return;
    const f = currentFile;
    currentFile = undefined;
    await f.out.close().catch(() => undefined);
    await unlink(f.tmpPath).catch(() => undefined);
  };

  const finishCurrentFile = async () => {
    if (!currentFile) return;
    const f = currentFile;
    await f.out.chmod(f.mode & 0o777);
    if (f.mtimeSec > 0) {
      const mtime = new Date(f.mtimeSec * 1000);
      await f.out.utimes(mtime, mtime).catch(() => undefined);
    }
    await f.out.close();
    if (options?.signal?.aborted) throw new AppError('ABORTED', 'Sync apply cancelled', 499);
    await rename(f.tmpPath, f.destPath);
    currentFile = undefined;
    filesTransferred++;
  };

  try {
    const native = await nativeUnpack(input, options?.signal);
    const source = native ?? input;
    let doneArchive = false;
    for await (const rawChunk of source) {
      if (options?.signal?.aborted) throw new AppError('ABORTED', 'Sync apply cancelled', 499);
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (doneArchive) {
        if (buf.some(byte => byte !== 0)) throw new AppError('INVALID_INPUT', 'Trailing sync data', 400);
        continue;
      }
      pending = pending.length ? Buffer.concat([pending, buf]) : buf;

      while (!doneArchive) {
        if (state === 'header') {
          let typeflag: string, entryPath: string, linkTarget: string;
          let entrySize: number, entryPad: number, mode: number, mtimeSec: number;
          if (native) {
            // One little-endian JSON length and the metadata, then exactly entrySize bytes.
            if (pending.length < 4) break;
            const length = pending.readUInt32LE(0);
            if (!length) { doneArchive = true; break; }
            if (length > LINK_BUDGET.controlResponseBytes) throw new AppError('INVALID_INPUT', 'Invalid sync header', 400);
            if (pending.length < 4 + length) break;
            ({ typeflag, entryPath, linkTarget, entrySize, mode, mtimeSec } = JSON.parse(pending.toString('utf8', 4, 4 + length)));
            pending = pending.subarray(4 + length);
            entryPad = 0;
          } else {
            if (pending.length < TAR_BLOCK) break;
            const header = pending.subarray(0, TAR_BLOCK);
            if (header.every(byte => byte === 0)) {
              if (pending.length < TAR_BLOCK * 2) break;
              if (nextPax || pending.subarray(TAR_BLOCK).some(byte => byte !== 0)) {
                throw new AppError('INVALID_INPUT', 'Invalid sync archive ending', 400);
              }
              doneArchive = true;
              break;
            }
            if (tarChecksum(header) !== parseOctal(header, 148, 8)) throw new AppError('INVALID_INPUT', 'Invalid sync header checksum', 400);
            pending = pending.subarray(TAR_BLOCK);

            typeflag = String.fromCharCode(header[156] || 0x30);
            const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
            const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
            const ustarName = prefix ? `${prefix}/${rawName}` : rawName;
            const rawLink = header.subarray(157, 257).toString('utf8').replace(/\0.*$/, '');
            const size = parseOctal(header, 124, 12);
            mode = parseOctal(header, 100, 8);
            mtimeSec = parseOctal(header, 136, 12);
            const pad = (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK;

            if (typeflag === 'x') {
              if (nextPax || size === 0 || size > 64 * 1024) throw new AppError('INVALID_INPUT', 'Invalid PAX header', 400);
              paxChunks = [];
              remaining = size;
              padAfter = pad;
              state = 'pax';
              continue;
            }

            const pax = nextPax;
            nextPax = undefined;
            entryPath = pax?.path ?? ustarName;
            linkTarget = pax?.linkpath ?? rawLink;
            entrySize = pax?.size ? Number(pax.size) : size;
            entryPad = (TAR_BLOCK - (entrySize % TAR_BLOCK)) % TAR_BLOCK;
          }
          if (!Number.isSafeInteger(entrySize) || entrySize < 0) throw new AppError('INVALID_INPUT', 'Invalid sync entry size', 400);

          if (typeflag === '5') {
            // Directory entry — ignore body (size 0).
            if (entrySize > 0) { remaining = entrySize; padAfter = entryPad; state = 'skip'; }
            continue;
          }

          if (filesTransferred >= LINK_BUDGET.syncMaxFiles) {
            throw new AppError('SYNC_TOO_MANY_FILES', `Sync exceeds ${LINK_BUDGET.syncMaxFiles} files`, 413);
          }

          const rel = validateSyncRelPath(entryPath);
          const destPath = await ensureContainedParents(realRoot, rel);

          if (typeflag === '2') {
            const resolvedLink = resolve(dirname(destPath), linkTarget);
            if (!isInsideRoot(realRoot, resolvedLink)) {
              skippedSymlinks.push(rel);
            } else {
              const tmpLink = join(dirname(destPath), `.riffet-sync-tmp-${randomUUID()}`);
              await symlink(linkTarget, tmpLink);
              await rename(tmpLink, destPath).catch(async err => {
                await unlink(tmpLink).catch(() => undefined);
                throw err;
              });
              filesTransferred++;
            }
            if (entrySize > 0) { remaining = entrySize; padAfter = entryPad; state = 'skip'; }
            continue;
          }

          if (typeflag === '0' || typeflag === '\0') {
            rawBytes += entrySize;
            if (rawBytes > LINK_BUDGET.syncMaxTransferBytes) {
              throw new AppError('SYNC_TOO_LARGE', `Sync archive exceeds ${LINK_BUDGET.syncMaxTransferBytes} bytes`, 413);
            }
            const tmpPath = join(dirname(destPath), `.riffet-sync-tmp-${randomUUID()}`);
            const out = await open(tmpPath, 'wx', 0o600);
            currentFile = { tmpPath, destPath, mode, mtimeSec, out };
            if (entrySize === 0) {
              await finishCurrentFile();
              state = 'header';
            } else {
              remaining = entrySize;
              padAfter = entryPad;
              state = 'file';
            }
            continue;
          }

          // Unknown tar typeflag: safely skip its payload.
          if (entrySize > 0) { remaining = entrySize; padAfter = entryPad; state = 'skip'; }
          continue;
        }

        if (state === 'pax') {
          if (!pending.length) break;
          const take = Math.min(remaining, pending.length);
          paxChunks.push(pending.subarray(0, take));
          pending = pending.subarray(take);
          remaining -= take;
          if (remaining === 0) {
            nextPax = parsePaxRecords(Buffer.concat(paxChunks));
            paxChunks = [];
            if (padAfter > 0) { remaining = padAfter; state = 'pad'; }
            else state = 'header';
          }
          continue;
        }

        if (state === 'file') {
          if (!pending.length) break;
          const take = Math.min(remaining, pending.length);
          const slice = pending.subarray(0, take);
          pending = pending.subarray(take);
          remaining -= take;
          await currentFile!.out.writeFile(slice);
          if (remaining === 0) {
            await finishCurrentFile();
            if (padAfter > 0) { remaining = padAfter; state = 'pad'; }
            else state = 'header';
          }
          continue;
        }

        if (state === 'skip') {
          if (!pending.length) break;
          const take = Math.min(remaining, pending.length);
          pending = pending.subarray(take);
          remaining -= take;
          if (remaining === 0) {
            if (padAfter > 0) { remaining = padAfter; state = 'pad'; }
            else state = 'header';
          }
          continue;
        }

        if (state === 'pad') {
          if (!pending.length) break;
          const take = Math.min(remaining, pending.length);
          pending = pending.subarray(take);
          remaining -= take;
          if (remaining === 0) state = 'header';
        }
      }
    }

    const decodeError = await decoded;
    if (decodeError) throw decodeError;
    if (options?.signal?.aborted) throw new AppError('ABORTED', 'Sync apply cancelled', 499);
    if (!doneArchive || currentFile) throw new AppError('INVALID_INPUT', 'Truncated sync archive', 400);

    const filesDeleted = options?.deletePaths?.length
      ? await deleteContainedPaths(realRoot, options.deletePaths)
      : 0;

    return {
      filesTransferred,
      filesDeleted,
      rawBytes,
      wireBytes,
      durationMs: Date.now() - startedAt,
      ...(skippedSymlinks.length ? { skippedSymlinks } : {}),
    };
  } catch (error) {
    input.destroy();
    await abortCurrentFile();
    if (options?.signal?.aborted) throw new AppError('ABORTED', 'Sync apply cancelled', 499);
    if (error instanceof AppError) throw error;
    throw new AppError('SYNC_FAILED', error instanceof Error ? error.message : String(error), 500);
  }
}

async function deleteContainedPaths(realRoot: string, deletePaths: readonly string[]): Promise<number> {
  let filesDeleted = 0;
  for (const rawDel of deletePaths) {
    const rel = validateSyncRelPath(rawDel);
    const target = resolve(realRoot, rel);
    if (!isInsideRoot(realRoot, target) || target === realRoot) continue;
    // Verify parent resolves inside root (never follow an external symlink to delete outside).
    const parentReal = await realpath(dirname(target)).catch(() => '');
    if (!parentReal || !isInsideRoot(realRoot, parentReal)) continue;
    try {
      const st = await lstat(target);
      if (st.isFile() || st.isSymbolicLink()) {
        await rm(target, { force: true });
        filesDeleted++;
      }
    } catch { /* already gone */ }
  }
  return filesDeleted;
}

/** Deletes validated relative paths strictly within `rawRemoteDir`. */
export async function deleteSyncPaths(rawRemoteDir: string, paths: readonly string[]): Promise<{ filesDeleted: number }> {
  if (!Array.isArray(paths)) throw new AppError('INVALID_INPUT', 'paths must be an array', 400);
  if (paths.length > LINK_BUDGET.syncMaxFiles) {
    throw new AppError('SYNC_TOO_MANY_FILES', `Delete list exceeds ${LINK_BUDGET.syncMaxFiles} files`, 413);
  }
  const root = resolveRemotePath(rawRemoteDir);
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { filesDeleted: 0 };
    throw new AppError('INVALID_PATH', `Cannot inspect directory: ${root}`, 400);
  }
  const filesDeleted = await deleteContainedPaths(realRoot, paths);
  return { filesDeleted };
}

export { sep };
