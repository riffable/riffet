import { spawn } from 'node:child_process';
import type { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { runProcess } from '@riffet/plugin-api/kit';
import { LINK_BUDGET, WORKSPACE_INDEX_BUDGET, type RemoteSyncManifestEntry, type RemoteSyncPlanResult } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { indexExecutable, preferredIndexBackend } from '../process/index-bin.js';

interface Operations {
  scan: { args: { exclude: readonly string[]; useGitignore: boolean }; result: { entries: RemoteSyncManifestEntry[]; skippedSymlinks: string[] } };
  hash: { args: { paths: string[] }; result: Record<string, string> };
  plan: { args: { entries: RemoteSyncManifestEntry[]; exclude: readonly string[]; delete: boolean }; result: RemoteSyncPlanResult };
}

function command(op: string, root: string, args: object) {
  if (preferredIndexBackend() !== 'native') return;
  const bin = indexExecutable();
  if (!bin) return;
  const input = Buffer.from(JSON.stringify({
    op, root, ...args, threads: LINK_BUDGET.syncHashConcurrency,
    maxFiles: LINK_BUDGET.syncMaxFiles, maxBytes: LINK_BUDGET.syncMaxTransferBytes,
  }));
  if (input.length > WORKSPACE_INDEX_BUDGET.maxFrameBytes) return;
  return { bin, input };
}

function unsupported(code: number | null, stderr: string): boolean {
  return code === 2 && stderr.startsWith("riffet-index: unknown command 'sync'");
}

function failure(stderr: string): AppError {
  try {
    const { code, error } = JSON.parse(stderr);
    if (typeof code === 'string' && typeof error === 'string') {
      const status = code === 'SYNC_TOO_MANY_FILES' || code === 'SYNC_TOO_LARGE' ? 413 : 400;
      return code === 'IO_ERROR' ? new AppError('SYNC_FAILED', error, 500) : new AppError(code, error, status);
    }
  } catch { /* process exited before sending a result */ }
  return new AppError('SYNC_FAILED', 'Directory sync failed', 500);
}

/** A one-shot command, with no index database, directory subscription or remote state. */
export async function nativeSync<O extends keyof Operations>(
  op: O, root: string, args: Operations[O]['args'], signal?: AbortSignal,
): Promise<Operations[O]['result'] | undefined> {
  const request = command(op, root, args);
  if (!request) return;
  const result = await runProcess(request.bin, ['sync'], {
    cwd: process.cwd(), input: request.input, signal,
    maxOutputBytes: WORKSPACE_INDEX_BUDGET.maxFrameBytes,
    timeoutMs: LINK_BUDGET.execJobTimeoutDefaultMs,
  });
  if (result.aborted) throw new AppError('ABORTED', 'Sync scan cancelled', 499);
  if (unsupported(result.code, result.stderr) || result.spawnErrorCode === 'ENOENT') return;
  if (result.code !== 0 || result.truncated) throw failure(result.stderr);
  return JSON.parse(result.stdout);
}

function archiveProcess(bin: string, args: string[]) {
  const child = spawn(bin, args, { timeout: LINK_BUDGET.execJobTimeoutDefaultMs });
  const cancel = () => {
    child.stdout.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  let status = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    if (status.length + text.length > LINK_BUDGET.controlBytes) cancel();
    else status += text;
  });
  const closed = new Promise<{ code: number | null; status: string }>(done => {
    child.once('error', () => done({ code: null, status: '' }));
    child.once('close', code => done({ code, status }));
  });
  child.stdin.on('error', () => { /* an older binary exits without reading stdin */ });
  return { child, closed, cancel };
}

/** stdout is uncompressed PAX+USTAR. A single terminal JSON record is returned separately on stderr. */
export async function nativePack(root: string, paths: string[], tar: PassThrough, signal?: AbortSignal):
Promise<{ filesPacked: number; rawBytes: number } | undefined> {
  const request = command('pack', root, { paths });
  if (!request) return;
  if (signal?.aborted || tar.destroyed) throw new AppError('ABORTED', 'Sync pack cancelled', 499);
  const { child, closed, cancel } = archiveProcess(request.bin, ['sync']);
  tar.once('close', cancel);
  let streamed = false;
  child.stdout.once('data', () => { streamed = true; });
  child.stdin.end(request.input);
  try {
    const [{ code, status }] = await Promise.all([closed, pipeline(child.stdout, tar, { end: false })]);
    if (signal?.aborted) throw new AppError('ABORTED', 'Sync pack cancelled', 499);
    // Never replay a partial archive.
    if (!streamed && unsupported(code, status)) return;
    if (code !== 0 || !status) throw failure(status);
    return JSON.parse(status);
  } catch (error) {
    if (signal?.aborted) throw new AppError('ABORTED', 'Sync pack cancelled', 499);
    throw error;
  } finally {
    tar.off('close', cancel);
    cancel();
  }
}

/** Before the handshake only, an older binary can hand the untouched tar back to Node. */
export async function nativeUnpack(source: Readable, signal?: AbortSignal): Promise<AsyncIterable<Buffer> | undefined> {
  const bin = preferredIndexBackend() === 'native' && indexExecutable();
  if (!bin) return;
  const { child, closed, cancel } = archiveProcess(bin, [
    'sync-unpack', String(LINK_BUDGET.syncMaxFiles), String(LINK_BUDGET.syncMaxTransferBytes),
  ]);
  const output = child.stdout[Symbol.asyncIterator]();
  const first = await output.next().catch(error => { cancel(); throw error; });
  if (first.done) {
    const { code, status } = await closed;
    if (code === 2 && status.startsWith("riffet-index: unknown command 'sync-unpack'")) return;
    throw failure(status);
  }
  if (first.value.length !== 1 || first.value[0] !== 1) {
    cancel();
    throw failure('');
  }
  const feeding = pipeline(source, child.stdin, { signal }).catch((error: unknown) => error);
  return (async function* () {
    try {
      for (;;) {
        const next = await output.next();
        if (next.done) break;
        yield next.value as Buffer;
      }
      const { code, status } = await closed;
      if (code !== 0) throw failure(status);
      const error = await feeding;
      if (error) throw error;
    } finally {
      cancel();
    }
  })();
}
