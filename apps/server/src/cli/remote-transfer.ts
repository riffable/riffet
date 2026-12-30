import { stat } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import {
  LINK_BUDGET,
  type RemoteFileTransferResult,
  type RemoteSyncApplyResult,
  type RemoteSyncManifestEntry,
  type RemoteSyncPlanResult,
  type ServerInfo,
} from '../../../../packages/contracts/src/index.js';
import {
  openRemoteFileDownload,
  receiveRemoteFileUpload,
  supportsZstd,
  type TransferEncoding,
} from '../links/remote-files.js';
import {
  applySyncArchive,
  computeManifestHashes,
  deleteSyncPaths,
  packSyncArchive,
  planRemoteSync,
  scanSyncManifest,
} from '../links/remote-sync.js';
import { Api } from './api.js';
import { accessToken, requireActive, stateDir } from './context.js';
import { resolveLinkedServer } from './ssh.js';
import { CliError, UsageError, duration, out, printJson, success } from './ui.js';

export interface TransferCommon {
  stateDir: string;
  json?: boolean;
}

export interface ParsedEndpoint {
  server?: string;
  path: string;
}

/**
 * Parses a local or `alias:path` remote transfer endpoint.
 * Preserves local paths starting with `/`, `./`, `../`, `~/`, `~`, `\` and Windows drive letters
 * like `C:\...` or `C:/...`.
 */
export function parseEndpoint(spec: string): ParsedEndpoint {
  if (!spec || !spec.trim()) {
    throw new UsageError('Transfer endpoint must be a non-empty path or <server>:<path>');
  }
  if (
    spec === '~'
    || spec === '.'
    || spec === '..'
    || spec.startsWith('/')
    || spec.startsWith('\\')
    || spec.startsWith('./')
    || spec.startsWith('../')
    || spec.startsWith('~/')
    || /^[A-Za-z]:(?:[\\/]|$)/.test(spec)
  ) {
    return { path: spec };
  }
  const colon = spec.indexOf(':');
  if (colon <= 0) return { path: spec };
  const prefix = spec.slice(0, colon);
  if (prefix.includes('/') || prefix.includes('\\')) return { path: spec };
  const rest = spec.slice(colon + 1);
  return { server: prefix, path: rest || '~' };
}

function resolveLocalCliPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new UsageError('Local path must be non-empty without NUL bytes');
  }
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return resolve(homedir(), trimmed.slice(2));
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(process.cwd(), trimmed);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[idx]!}`;
}

function formatElapsed(ms: number): string {
  return ms < 10_000 ? `${(Math.max(0, ms) / 1000).toFixed(1)}s` : duration(ms);
}

async function loginApi(dir: string): Promise<Api> {
  const resolved = stateDir(dir);
  return Api.login(await requireActive(resolved), accessToken(resolved));
}

async function resolveTarget(client: Api, target: string): Promise<ServerInfo> {
  const { servers } = await client.call<{ servers: ServerInfo[] }>('GET', '/api/servers');
  const server = resolveLinkedServer(servers, target);
  if (!server.online) throw new CliError(`${server.name} (${server.alias ?? server.id}) is offline`, ['riffet link list']);
  if (!server.outbound) {
    throw new CliError(`${server.name} does not allow this server to operate it`, [
      `Enable inbound permission on ${server.name} in Settings -> Links`,
    ]);
  }
  return server;
}

interface StreamHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  stream: http.IncomingMessage;
}

function streamHttp(
  client: Api,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  options?: { headers?: Record<string, string>; body?: Readable | Buffer; signal?: AbortSignal },
): Promise<StreamHttpResponse> {
  const url = new URL(path, client.base);
  const mod = url.protocol === 'https:' ? https : http;
  const headers: Record<string, string> = {
    ...client.authHeaders(),
    ...(options?.headers ?? {}),
  };
  if (Buffer.isBuffer(options?.body)) {
    headers['content-length'] = String(options.body.length);
  }

  return new Promise<StreamHttpResponse>((resolveRes, rejectRes) => {
    let settled = false;
    const req = mod.request(url, { method, headers, signal: options?.signal }, res => {
      if (settled) return;
      settled = true;
      resolveRes({ status: res.statusCode ?? 0, headers: res.headers, stream: res });
    });
    req.on('error', error => {
      if (settled) return;
      settled = true;
      rejectRes(new CliError(`Transfer request failed: ${error.message}`));
    });

    if (Buffer.isBuffer(options?.body)) {
      req.end(options.body);
    } else if (options?.body) {
      const body = options.body;
      body.on('error', error => {
        req.destroy(error);
      });
      body.pipe(req);
    } else {
      req.end();
    }
  });
}

async function readResponseJson<T>(res: StreamHttpResponse): Promise<T> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of res.stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > LINK_BUDGET.controlResponseBytes) {
      res.stream.destroy();
      throw new CliError('Server response exceeded JSON limit');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let parsed: { error?: { code?: string; message?: string } } = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
    } catch {
      if (res.status < 200 || res.status >= 300) {
        throw new CliError(`The server answered HTTP ${res.status}`);
      }
      throw new CliError('The server returned invalid JSON');
    }
  }
  if (res.status < 200 || res.status >= 300) {
    throw new CliError(parsed.error?.message ?? `The server answered HTTP ${res.status}`);
  }
  return parsed as T;
}

function headerValue(headers: http.IncomingHttpHeaders, key: string): string | undefined {
  const value = headers[key];
  return Array.isArray(value) ? value[0] : value;
}

function pickEndpoints(srcSpec: string, dstSpec: string): {
  direction: 'push' | 'pull';
  serverTarget: string;
  localSpec: string;
  remotePath: string;
} {
  const src = parseEndpoint(srcSpec);
  const dst = parseEndpoint(dstSpec);
  if (src.server && dst.server) {
    throw new UsageError('Cannot transfer directly between two remote servers; one side must be local');
  }
  if (!src.server && !dst.server) {
    throw new UsageError('Specify one remote endpoint as <server>:<path>', ['riffet cp ./file mac:/tmp/file']);
  }
  if (dst.server) {
    return { direction: 'push', serverTarget: dst.server, localSpec: src.path, remotePath: dst.path };
  }
  return { direction: 'pull', serverTarget: src.server!, localSpec: dst.path, remotePath: src.path };
}

export function resolveRemotePushPath(rawRemotePath: string, localPath: string): string {
  if (rawRemotePath === '~') return `~/${basename(localPath)}`;
  if (rawRemotePath.endsWith('/')) return `${rawRemotePath}${basename(localPath)}`;
  return rawRemotePath;
}

/** Copies a single file between local disk and a linked server with zstd/gzip streaming and SHA-256 verification. */
export async function remoteCp(
  options: TransferCommon & { src: string; dst: string; overwrite?: boolean },
): Promise<RemoteFileTransferResult> {
  const { direction, serverTarget, localSpec, remotePath: rawRemotePath } = pickEndpoints(options.src, options.dst);
  const client = await loginApi(options.stateDir);
  const server = await resolveTarget(client, serverTarget);
  const serverPrefix = `/api/servers/${encodeURIComponent(server.id)}`;
  const preferredEncoding: TransferEncoding = supportsZstd() ? 'zstd' : 'gzip';
  const overwrite = options.overwrite !== false;
  const startedAt = Date.now();

  if (direction === 'push') {
    const localPath = resolveLocalCliPath(localSpec);
    const remotePath = resolveRemotePushPath(rawRemotePath, localPath);
    const dl = await openRemoteFileDownload(localPath, { encoding: preferredEncoding });
    const params = new URLSearchParams({
      path: remotePath,
      overwrite: String(overwrite),
      mode: String(dl.mode),
      encoding: dl.encoding,
      sha256: dl.sha256,
    });
    let uploaded: { path: string; bytes: number; sha256: string; durationMs: number };
    try {
      const res = await streamHttp(client, 'PUT', `${serverPrefix}/remote/files?${params.toString()}`, {
        headers: { 'content-type': 'application/octet-stream' },
        body: dl.stream,
      });
      uploaded = await readResponseJson<{ path: string; bytes: number; sha256: string; durationMs: number }>(res);
    } finally {
      dl.stream.destroy();
    }
    if (uploaded.sha256.toLowerCase() !== dl.sha256.toLowerCase()) {
      throw new CliError(`SHA-256 mismatch after upload (expected ${dl.sha256}, got ${uploaded.sha256})`);
    }
    const result: RemoteFileTransferResult = {
      direction: 'push',
      localPath: dl.path,
      remotePath: uploaded.path,
      bytes: uploaded.bytes,
      sha256: uploaded.sha256,
      durationMs: Date.now() - startedAt,
    };
    if (options.json) printJson(result);
    else {
      success(
        `${result.localPath} -> ${server.alias ?? server.name}:${result.remotePath}  ${out.dim(`${formatBytes(result.bytes)} · sha256:${result.sha256.slice(0, 12)} · ${formatElapsed(result.durationMs)}`)}`,
      );
    }
    return result;
  }

  let localPath = resolveLocalCliPath(localSpec);
  try {
    const st = await stat(localPath);
    if (st.isDirectory()) {
      const name = basename(rawRemotePath.replace(/\/+$/, ''));
      if (!name || name === '.' || name === '..') {
        throw new UsageError(`Cannot infer filename from remote path "${rawRemotePath}"`);
      }
      localPath = join(localPath, name);
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    // Destination does not exist yet; create it directly.
  }

  const params = new URLSearchParams({ path: rawRemotePath, encoding: preferredEncoding });
  const res = await streamHttp(client, 'GET', `${serverPrefix}/remote/files?${params.toString()}`);
  if (res.status < 200 || res.status >= 300) {
    await readResponseJson(res);
  }
  const encoding = (headerValue(res.headers, 'x-riffet-encoding') as TransferEncoding | undefined) ?? 'identity';
  const expectedSha256 = headerValue(res.headers, 'x-riffet-sha256');
  const rawMode = headerValue(res.headers, 'x-riffet-mode');
  const mode = rawMode && /^\d+$/.test(rawMode) ? Number(rawMode) : undefined;
  const saved = await receiveRemoteFileUpload(localPath, res.stream, {
    overwrite,
    ...(mode !== undefined ? { mode } : {}),
    ...(expectedSha256 ? { expectedSha256 } : {}),
    encoding,
  });
  const result: RemoteFileTransferResult = {
    direction: 'pull',
    localPath: saved.path,
    remotePath: rawRemotePath,
    bytes: saved.bytes,
    sha256: saved.sha256,
    durationMs: Date.now() - startedAt,
  };
  if (options.json) printJson(result);
  else {
    success(
      `${server.alias ?? server.name}:${result.remotePath} -> ${result.localPath}  ${out.dim(`${formatBytes(result.bytes)} · sha256:${result.sha256.slice(0, 12)} · ${formatElapsed(result.durationMs)}`)}`,
    );
  }
  return result;
}

export interface RemoteSyncCliResult {
  direction: 'push' | 'pull';
  dryRun: boolean;
  localDir: string;
  remoteDir: string;
  filesScanned: number;
  filesTransferred: number;
  filesDeleted: number;
  unchanged: number;
  rawBytes: number;
  wireBytes: number;
  durationMs: number;
}

/** Runs a 2-RTT incremental manifest diff + `tar+zstd` directory sync against a linked server. */
export async function remoteSync(
  options: TransferCommon & {
    src: string;
    dst: string;
    delete?: boolean;
    exclude?: string[];
    gitignore?: boolean;
    dryRun?: boolean;
  },
): Promise<RemoteSyncCliResult> {
  const { direction, serverTarget, localSpec, remotePath: remoteDir } = pickEndpoints(options.src, options.dst);
  const localDir = resolveLocalCliPath(localSpec);
  const client = await loginApi(options.stateDir);
  const server = await resolveTarget(client, serverTarget);
  const serverPrefix = `/api/servers/${encodeURIComponent(server.id)}`;
  const useGitignore = options.gitignore !== false;
  const del = Boolean(options.delete);
  const dryRun = Boolean(options.dryRun);
  const exclude = options.exclude?.length ? options.exclude : undefined;
  const preferredEncoding: TransferEncoding = supportsZstd() ? 'zstd' : 'gzip';
  const startedAt = Date.now();

  if (direction === 'push') {
    const scan = await scanSyncManifest(localDir, { exclude, useGitignore });
    const plan = await client.call<RemoteSyncPlanResult>('POST', `${serverPrefix}/remote/sync/plan`, {
      remoteDir,
      entries: scan.entries,
      ...(exclude ? { exclude } : {}),
      delete: del,
    });

    const sendPaths = [...plan.send];
    if (plan.hashCheck.length) {
      const [localHashes, remoteHashesRes] = await Promise.all([
        computeManifestHashes(scan.root, plan.hashCheck),
        client.call<{ hashes: Record<string, string> }>('POST', `${serverPrefix}/remote/sync/hashes`, {
          remoteDir,
          paths: plan.hashCheck,
        }),
      ]);
      for (const rel of plan.hashCheck) {
        if (!localHashes[rel] || localHashes[rel] !== remoteHashesRes.hashes[rel]) sendPaths.push(rel);
      }
    }

    if (dryRun) {
      const result: RemoteSyncCliResult = {
        direction: 'push',
        dryRun: true,
        localDir: scan.root,
        remoteDir,
        filesScanned: scan.entries.length,
        filesTransferred: sendPaths.length,
        filesDeleted: plan.delete.length,
        unchanged: Math.max(0, scan.entries.length - sendPaths.length),
        rawBytes: 0,
        wireBytes: 0,
        durationMs: Date.now() - startedAt,
      };
      printSyncResult(result, server, options.json);
      return result;
    }

    let applied: RemoteSyncApplyResult = { filesTransferred: 0, filesDeleted: 0, rawBytes: 0, wireBytes: 0, durationMs: 0 };
    if (sendPaths.length) {
      const packed = packSyncArchive(scan.root, sendPaths, { encoding: preferredEncoding });
      void packed.stats.catch(() => undefined);
      const params = new URLSearchParams({ remoteDir, encoding: packed.encoding });
      try {
        const res = await streamHttp(client, 'POST', `${serverPrefix}/remote/sync/apply?${params.toString()}`, {
          headers: { 'content-type': 'application/x-tar' },
          body: packed.stream,
        });
        applied = await readResponseJson<RemoteSyncApplyResult>(res);
        await packed.stats;
      } finally {
        packed.stream.destroy();
      }
    }

    let filesDeleted = applied.filesDeleted;
    if (del && plan.delete.length) {
      const delRes = await client.call<{ filesDeleted: number }>('POST', `${serverPrefix}/remote/sync/delete`, {
        remoteDir,
        paths: plan.delete,
      });
      filesDeleted += delRes.filesDeleted;
    }

    const result: RemoteSyncCliResult = {
      direction: 'push',
      dryRun: false,
      localDir: scan.root,
      remoteDir,
      filesScanned: scan.entries.length,
      filesTransferred: applied.filesTransferred,
      filesDeleted,
      unchanged: Math.max(0, scan.entries.length - sendPaths.length),
      rawBytes: applied.rawBytes,
      wireBytes: applied.wireBytes,
      durationMs: Date.now() - startedAt,
    };
    printSyncResult(result, server, options.json);
    return result;
  }

  // direction === 'pull'
  const remoteManifest = await client.call<{ entries: RemoteSyncManifestEntry[]; skippedSymlinks?: string[] }>(
    'POST',
    `${serverPrefix}/remote/sync/manifest`,
    {
      remoteDir,
      ...(exclude ? { exclude } : {}),
      useGitignore,
    },
  );

  const plan = await planRemoteSync({
    remoteDir: localDir,
    entries: remoteManifest.entries,
    ...(exclude ? { exclude } : {}),
    delete: del,
  });

  const pullPaths = [...plan.send];
  if (plan.hashCheck.length) {
    const [localHashes, remoteHashesRes] = await Promise.all([
      computeManifestHashes(localDir, plan.hashCheck),
      client.call<{ hashes: Record<string, string> }>('POST', `${serverPrefix}/remote/sync/hashes`, {
        remoteDir,
        paths: plan.hashCheck,
      }),
    ]);
    for (const rel of plan.hashCheck) {
      if (!remoteHashesRes.hashes[rel] || localHashes[rel] !== remoteHashesRes.hashes[rel]) pullPaths.push(rel);
    }
  }

  if (dryRun) {
    const result: RemoteSyncCliResult = {
      direction: 'pull',
      dryRun: true,
      localDir,
      remoteDir,
      filesScanned: remoteManifest.entries.length,
      filesTransferred: pullPaths.length,
      filesDeleted: plan.delete.length,
      unchanged: Math.max(0, remoteManifest.entries.length - pullPaths.length),
      rawBytes: 0,
      wireBytes: 0,
      durationMs: Date.now() - startedAt,
    };
    printSyncResult(result, server, options.json);
    return result;
  }

  let applied: RemoteSyncApplyResult = { filesTransferred: 0, filesDeleted: 0, rawBytes: 0, wireBytes: 0, durationMs: 0 };
  if (pullPaths.length) {
    const body = Buffer.from(JSON.stringify({ remoteDir, paths: pullPaths, encoding: preferredEncoding }), 'utf8');
    const res = await streamHttp(client, 'POST', `${serverPrefix}/remote/sync/pack`, {
      headers: { 'content-type': 'application/json' },
      body,
    });
    if (res.status < 200 || res.status >= 300) {
      await readResponseJson(res);
    }
    const encoding = (headerValue(res.headers, 'x-riffet-encoding') as TransferEncoding | undefined) ?? preferredEncoding;
    applied = await applySyncArchive(localDir, res.stream, {
      encoding,
      ...(del && plan.delete.length ? { deletePaths: plan.delete } : {}),
    });
  } else if (del && plan.delete.length) {
    const deleted = await deleteSyncPaths(localDir, plan.delete);
    applied = { ...applied, filesDeleted: deleted.filesDeleted };
  }

  const result: RemoteSyncCliResult = {
    direction: 'pull',
    dryRun: false,
    localDir,
    remoteDir,
    filesScanned: remoteManifest.entries.length,
    filesTransferred: applied.filesTransferred,
    filesDeleted: applied.filesDeleted,
    unchanged: Math.max(0, remoteManifest.entries.length - pullPaths.length),
    rawBytes: applied.rawBytes,
    wireBytes: applied.wireBytes,
    durationMs: Date.now() - startedAt,
  };
  printSyncResult(result, server, options.json);
  return result;
}

function printSyncResult(result: RemoteSyncCliResult, server: ServerInfo, json?: boolean): void {
  if (json) {
    printJson(result);
    return;
  }
  const peer = `${server.alias ?? server.name}:${result.remoteDir}`;
  const arrow = result.direction === 'push' ? `${result.localDir} -> ${peer}` : `${peer} -> ${result.localDir}`;
  const parts = [
    result.dryRun ? `${result.filesTransferred} to transfer` : `${result.filesTransferred} transferred`,
    ...(result.filesDeleted > 0 ? [`${result.filesDeleted} ${result.dryRun ? 'to delete' : 'deleted'}`] : []),
    `${result.unchanged} unchanged`,
    ...(result.rawBytes > 0 || result.wireBytes > 0
      ? [`${formatBytes(result.rawBytes)} raw / ${formatBytes(result.wireBytes)} wire`]
      : []),
    formatElapsed(result.durationMs),
  ];
  success(`${result.dryRun ? '[dry-run] ' : ''}${arrow}  ${out.dim(parts.join(' · '))}`);
}
