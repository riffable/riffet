import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runtimeIndexCheck } from '../doctor.js';
import { pruneOrphanWorkspaceIndexes } from '../storage/inspector.js';
import { CodeNav, findDefinitions, findReferences } from './code-nav.js';
import { FileIndex } from './file-index.js';
import { indexExecutable } from './index-bin.js';
import { INDEX_PROTOCOL_VERSION, IndexDaemonClient, normalizeCodeIndexStatus } from './index-client.js';
import { WorkspaceIndexEngine } from './index-engine.js';
import { WorkspaceService } from './index.js';
import type { SymbolLookup } from './symbols/indexes.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  // macOS caps unix socket paths at 104 chars; the per-user TMPDIR under
  // /var/folders/.../T is long enough that nested state-native/riffet-index.sock
  // trips listen EINVAL. /tmp resolves to /private/tmp and stays short.
  const root = process.platform === 'darwin' ? '/tmp' : tmpdir();
  const dir = realpathSync(mkdtempSync(path.join(root, prefix)));
  dirs.push(dir);
  return dir;
}

describe('FileIndex LRU and cache governance', () => {
  it('bounds retained project listings and releases them on trim', async () => {
    const base = tempDir('riffet-fileindex-lru-');
    const makeRepo = (name: string) => {
      const root = path.join(base, name);
      mkdirSync(root, { recursive: true });
      writeFileSync(path.join(root, 'main.ts'), `export const ${name} = 1;\n`);
      execFileSync('git', ['init', '-q'], { cwd: root });
      execFileSync('git', ['add', '-A'], { cwd: root });
      return root;
    };
    const [a, b, c] = [makeRepo('a'), makeRepo('b'), makeRepo('c')];
    const index = new FileIndex(2);
    await index.paths(a);
    await index.paths(b);
    expect(index.cacheStats().entries).toBe(2);
    expect(index.cacheStats().bytes).toBeGreaterThan(0);

    await index.paths(c);
    expect(index.cacheStats().entries).toBe(2);

    index.trim('pressure');
    expect(index.cacheStats().entries).toBe(1);

    index.trim('idle');
    expect(index.cacheStats()).toEqual({ entries: 0, bytes: 0 });
  });
});

describe('WorkspaceIndexEngine fallback seam', () => {
  it('returns undefined cleanly in legacy mode so WorkspaceService falls back', async () => {
    const base = tempDir('riffet-engine-legacy-');
    const engine = new WorkspaceIndexEngine({ stateDir: base, backend: 'legacy' });
    expect(engine.active).toBe(false);
    expect(engine.isNativeWatchingEnabled()).toBe(false);
    expect(await engine.findPaths(base, 'foo', 10, 0)).toBeUndefined();
    expect(await engine.search(base, '', 'foo', 10, 0)).toBeUndefined();
    expect(await engine.modules(base, 'proj')).toBeUndefined();
    expect(await engine.resolveSuffix(base, 'foo.ts')).toBeNull();
    await engine.close(true);
  });
});

function encodeTestFrame(kind: number, reqId: number, payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const frame = Buffer.allocUnsafe(9 + body.byteLength);
  frame.writeUInt32LE(body.byteLength, 0);
  frame.writeUInt8(kind, 4);
  frame.writeUInt32LE(reqId >>> 0, 5);
  body.copy(frame, 9);
  return frame;
}

async function startMockIndexServer(
  socketPath: string,
  handler: (req: Record<string, unknown>, reqId: number, socket: Socket, connIndex: number) => void | Promise<void>,
): Promise<{ server: Server; close: () => Promise<void> }> {
  let connCounter = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    const connIndex = ++connCounter;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buf: Buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (buf.length >= 9) {
        const len = buf.readUInt32LE(0);
        if (buf.length < 9 + len) break;
        const reqId = buf.readUInt32LE(5);
        const raw = buf.subarray(9, 9 + len).toString('utf8');
        buf = buf.length === 9 + len ? Buffer.alloc(0) : Buffer.from(buf.subarray(9 + len));
        const decoded = JSON.parse(raw) as Record<string, unknown>;
        void handler(decoded, reqId, socket, connIndex);
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  return {
    server,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe('IndexDaemonClient socket lifecycle, close races, subscriptions and normalization', () => {
  it('isolates stale socket teardown from a newly connected replacement socket', async () => {
    const base = tempDir('riffet-mock-race-');
    const socketPath = path.join(base, 'riffet-index.sock');
    let firstSocket: Socket | undefined;
    const mock = await startMockIndexServer(socketPath, (req, reqId, socket, connIndex) => {
      if (req.op === 'hello') {
        if (connIndex === 1) firstSocket = socket;
        socket.write(encodeTestFrame(0x02, reqId, { ok: true, protocolVersion: INDEX_PROTOCOL_VERSION }));
        return;
      }
      if (req.op === 'find_paths') {
        if (connIndex === 1) {
          // Drop connection 1 mid-request to force retry onto connection 2.
          socket.destroy();
          return;
        }
        // Delay response on connection 2 while connection 1 emits late events.
        setTimeout(() => {
          if (!socket.destroyed) {
            socket.write(encodeTestFrame(0x02, reqId, { ok: true, items: [{ path: 'src/ok.ts', directory: false }] }));
          }
        }, 30);
      }
    });
    const client = new IndexDaemonClient({ bin: '/nonexistent', stateDir: base, socketPath });
    try {
      const items = await client.findPaths(base, 'ok', 10, 0);
      expect(items).toEqual([{ path: 'src/ok.ts', directory: false }]);
      expect(client.connected).toBe(true);
      expect(firstSocket?.destroyed).toBe(true);
    } finally {
      await client.close(false);
      await mock.close();
    }
  });

  it('handles close(stopDaemon=true) racing with in-flight ensureConnected without leaking socket or daemon', async () => {
    const base = tempDir('riffet-mock-close-race-');
    const socketPath = path.join(base, 'riffet-index.sock');
    let shutdownReceived = false;
    let releaseHello: (() => void) | undefined;
    const mock = await startMockIndexServer(socketPath, (req, reqId, socket) => {
      if (req.op === 'hello') {
        releaseHello = () => {
          if (!socket.destroyed) socket.write(encodeTestFrame(0x02, reqId, { ok: true, protocolVersion: INDEX_PROTOCOL_VERSION }));
        };
        return;
      }
      if (req.op === 'shutdown') {
        shutdownReceived = true;
        socket.write(encodeTestFrame(0x02, reqId, { ok: true, shutdown: true }));
      }
    });
    const client = new IndexDaemonClient({ bin: '/nonexistent', stateDir: base, socketPath });
    try {
      const pendingRpc = client.findPaths(base, 'x', 10, 0);
      for (let i = 0; i < 40 && !releaseHello; i++) await new Promise(r => setTimeout(r, 10));
      expect(releaseHello).toBeDefined();
      const closing = client.close(true);
      releaseHello!();
      await expect(pendingRpc).rejects.toThrow(/closed/i);
      await closing;
      expect(shutdownReceived).toBe(true);
      expect(client.connected).toBe(false);
    } finally {
      await mock.close();
    }
  });

  it('prevents early unsubscribe leaks, avoids endsWith event misrouting, and normalizes symbolSearch status', async () => {
    const base = tempDir('riffet-mock-sub-');
    const socketPath = path.join(base, 'riffet-index.sock');
    const receivedOps: string[] = [];
    let releaseHello: (() => void) | undefined;
    let activeSocket: Socket | undefined;
    const mock = await startMockIndexServer(socketPath, (req, reqId, socket) => {
      activeSocket = socket;
      const op = String(req.op);
      receivedOps.push(op);
      if (op === 'hello') {
        if (!releaseHello) {
          releaseHello = () => {
            if (!socket.destroyed) socket.write(encodeTestFrame(0x02, reqId, { ok: true, protocolVersion: INDEX_PROTOCOL_VERSION }));
          };
          return;
        }
        socket.write(encodeTestFrame(0x02, reqId, { ok: true, protocolVersion: INDEX_PROTOCOL_VERSION }));
        return;
      }
      if (op === 'subscribe_changes') {
        socket.write(encodeTestFrame(0x02, reqId, { ok: true, subscribed: true, root: req.root }));
        return;
      }
      if (op === 'unsubscribe_changes') {
        socket.write(encodeTestFrame(0x02, reqId, { ok: true, unsubscribed: true }));
        return;
      }
      if (op === 'symbol_search') {
        socket.write(encodeTestFrame(0x02, reqId, {
          ok: true,
          items: [],
          index: { state: 'ready', files: 12, done: 12, symbols: 45, resources: 3, builtAt: 1700000000000, sharedBase: true, languages: ['ts'] },
        }));
      }
    });
    const client = new IndexDaemonClient({ bin: '/nonexistent', stateDir: base, socketPath });
    try {
      // Early unsubscribe before hello finishes must NOT send subscribe_changes.
      const unsubEarly = client.subscribeChanges(path.join(base, 'early'), () => undefined);
      for (let i = 0; i < 40 && !releaseHello; i++) await new Promise(r => setTimeout(r, 10));
      unsubEarly();
      releaseHello!();
      await new Promise(r => setTimeout(r, 50));
      expect(receivedOps).not.toContain('subscribe_changes');

      // Exact normalized matching only (never endsWith).
      const realRepo = path.join(base, 'prefix', 'repo');
      mkdirSync(realRepo, { recursive: true });
      const shortEvents: string[] = [];
      const fullEvents: string[] = [];
      const unsubShort = client.subscribeChanges('/repo', e => shortEvents.push(e.root));
      const unsubFull = client.subscribeChanges(`${realRepo}/`, e => fullEvents.push(e.root));
      await new Promise(r => setTimeout(r, 50));
      activeSocket!.write(encodeTestFrame(0x06, 0, { event: 'workspace_changed', root: realRepo, kind: 'dirty', paths: ['a.ts'] }));
      await new Promise(r => setTimeout(r, 50));
      expect(fullEvents).toEqual([realRepo]);
      expect(shortEvents).toEqual([]);
      unsubShort();
      unsubFull();

      // symbolSearch normalizes numeric builtAt to ISO-8601 and drops extra Rust keys.
      const res = await client.symbolSearch(realRepo, 'Foo', { types: false, limit: 10 });
      expect(res.index).toEqual({
        state: 'ready',
        files: 12,
        done: 12,
        symbols: 45,
        builtAt: new Date(1700000000000).toISOString(),
      });
      expect(Object.keys(res.index).sort()).toEqual(['builtAt', 'done', 'files', 'state', 'symbols']);
      expect(normalizeCodeIndexStatus(null)).toEqual({ state: 'idle', files: 0, done: 0, symbols: 0 });
    } finally {
      await client.close(false);
      await mock.close();
    }
  });

  it('skips non-READY stdout lines in spawnDaemon until READY arrives', async () => {
    const base = tempDir('riffet-spawn-stdout-');
    const socketPath = path.join(base, 'riffet-index.sock');
    const fakeBin = path.join(base, 'fake-index.mjs');
    // Fake daemon script prints two non-READY log lines before READY <pid> and answers hello + status.
    writeFileSync(fakeBin, `#!/usr/bin/env node
import { createServer } from 'node:net';
const args = process.argv.slice(2);
const sock = args[args.indexOf('--socket') + 1];
const server = createServer((s) => {
  let buf = Buffer.alloc(0);
  s.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 9) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 9 + len) break;
      const reqId = buf.readUInt32LE(5);
      const req = JSON.parse(buf.subarray(9, 9 + len).toString('utf8'));
      buf = buf.subarray(9 + len);
      const body = Buffer.from(JSON.stringify(req.op === 'hello'
        ? { ok: true, protocolVersion: ${INDEX_PROTOCOL_VERSION} }
        : req.op === 'shutdown'
          ? { ok: true, shutdown: true }
          : { ok: true, pid: process.pid, uptimeMs: 1, workspaces: 2, rssBytes: 4096 }), 'utf8');
      const frame = Buffer.allocUnsafe(9 + body.length);
      frame.writeUInt32LE(body.length, 0);
      frame.writeUInt8(0x02, 4);
      frame.writeUInt32LE(reqId, 5);
      body.copy(frame, 9);
      s.write(frame);
      if (req.op === 'shutdown') setTimeout(() => process.exit(0), 20);
    }
  });
});
server.listen(sock, () => {
  process.stdout.write('warning: pre-ready diagnostic line\\n');
  process.stdout.write('info: initializing\\n');
  process.stdout.write('READY ' + process.pid + '\\n');
});
`);
    chmodSync(fakeBin, 0o755);
    const client = new IndexDaemonClient({ bin: fakeBin, stateDir: base, socketPath });
    try {
      const st = await client.status();
      expect(st.workspaces).toBe(2);
      expect(st.rssBytes).toBe(4096);
      expect(client.cachedStats()).toEqual({ entries: 2, bytes: 4096 });
    } finally {
      await client.close(true);
    }
  });
});

describe('WorkspaceIndexEngine abort, failure state, and non-JVM CodeNav fallback', () => {
  it('resolves { hits: [], more: false } on aborted search, tracks failed builds, and skips indexStatus on watch=false', async () => {
    const base = tempDir('riffet-engine-behavior-');
    const socketPath = path.join(base, 'riffet-index.sock');
    const ops: string[] = [];
    let failEnsure = true;
    const mock = await startMockIndexServer(socketPath, (req, reqId, socket) => {
      const op = String(req.op);
      ops.push(op);
      if (op === 'hello') {
        socket.write(encodeTestFrame(0x02, reqId, { ok: true, protocolVersion: INDEX_PROTOCOL_VERSION }));
        return;
      }
      if (op === 'search') {
        // Hold search open so caller abort cancels it mid-flight.
        return;
      }
      if (op === 'index_status') {
        socket.write(encodeTestFrame(0x02, reqId, {
          ok: true, state: 'idle', symbolState: 'idle', files: 10, indexedFiles: 0, trigramBytes: 0, deltaFiles: 0,
        }));
        return;
      }
      if (op === 'ensure_index') {
        if (failEnsure) {
          socket.write(encodeTestFrame(0x02, reqId, { ok: false, code: 'INDEX_ERROR', error: 'disk full' }));
        } else {
          socket.write(encodeTestFrame(0x02, reqId, { ok: true, state: 'ready', symbolState: 'ready', files: 10, indexedFiles: 10, trigramBytes: 100, deltaFiles: 0 }));
        }
        return;
      }
      if (op === 'rebuild_index') {
        socket.write(encodeTestFrame(0x02, reqId, { ok: true, state: 'ready', symbolState: 'ready', files: 10, indexedFiles: 10, trigramBytes: 100, deltaFiles: 0 }));
        return;
      }
      if (op === 'symbol_search') {
        socket.write(encodeTestFrame(0x02, reqId, { ok: true, items: [], index: { state: 'idle', files: 10, done: 0, symbols: 0 } }));
      }
    });

    const engine = new WorkspaceIndexEngine({ stateDir: base, backend: 'native', bin: '/nonexistent' });
    try {
      // watching=false before any connect must NOT spawn/connect or call index_status.
      const unwatchStatus = await engine.watchCodeIndex(base, false);
      expect(unwatchStatus).toEqual({ state: 'idle', files: 0, done: 0, symbols: 0 });
      expect(ops).toEqual([]);

      // Pre-aborted search resolves empty without error.
      const preAborted = new AbortController();
      preAborted.abort();
      expect(await engine.search(base, '', 'needle', 10, 0, preAborted.signal)).toEqual({ hits: [], more: false });

      // Mid-flight aborted search also resolves { hits: [], more: false }.
      const midAbort = new AbortController();
      const searchPromise = engine.search(base, '', 'needle', 10, 0, midAbort.signal);
      setTimeout(() => midAbort.abort(), 30);
      expect(await searchPromise).toEqual({ hits: [], more: false });

      // symbolSearch when native symbols are idle returns { items: [], index } (never undefined!).
      const symRes = await engine.symbolSearch(base, 'Foo', { types: false, limit: 10 });
      expect(symRes).toEqual({ items: [], index: { state: 'idle', files: 10, done: 0, symbols: 0 } });

      // Failed ensureIndex records state: 'failed' and stops 5s retry storms.
      await engine.watchCodeIndex(base, true);
      await new Promise(r => setTimeout(r, 50));
      const failedStatus = await engine.codeIndexStatus(base);
      expect(failedStatus).toMatchObject({ state: 'failed', error: 'disk full' });
      const ensureCountBefore = ops.filter(o => o === 'ensure_index').length;
      const retryStatus = await engine.watchCodeIndex(base, true);
      expect(retryStatus).toMatchObject({ state: 'failed', error: 'disk full' });
      expect(ops.filter(o => o === 'ensure_index').length).toBe(ensureCountBefore);

      // rebuildCodeIndex clears failure state and reports state: 'building', phase: 'parsing', done: 0.
      failEnsure = false;
      const rebuildStatus = await engine.rebuildCodeIndex(base);
      expect(rebuildStatus).toMatchObject({ state: 'building', phase: 'parsing', done: 0, files: 10 });
    } finally {
      await engine.close(false);
      await mock.close();
    }
  });

  it('serves ready daemon symbol results even while buildingRoots is active and surfaces symbolSearch timeouts as failed instead of cooling down', async () => {
    const base = tempDir('riffet-sym-ready-timeout-');
    const socketPath = path.join(base, 'riffet-index.sock');
    let mode: 'ready' | 'timeout' = 'ready';
    const mock = await startMockIndexServer(socketPath, (req, reqId, socket) => {
      if (req.op === 'hello') {
        socket.write(encodeTestFrame(0x02, reqId, { ok: true, protocolVersion: INDEX_PROTOCOL_VERSION }));
        return;
      }
      if (req.op === 'index_status') {
        socket.write(encodeTestFrame(0x02, reqId, {
          ok: true, state: 'idle', symbolState: 'ready', files: 10, indexedFiles: 0, trigramBytes: 0, deltaFiles: 0, symbolCount: 42,
        }));
        return;
      }
      if (req.op === 'ensure_index') {
        // Hold ensure_index open so buildingRoots stays populated (e.g. trigram building while symbols are already ready).
        return;
      }
      if (req.op === 'symbol_search') {
        if (mode === 'ready') {
          socket.write(encodeTestFrame(0x02, reqId, {
            ok: true,
            items: [{ name: 'trackTransTapClick', kind: 'function', path: 'src/Tracker.kt', line: 302, column: 14 }],
            index: { state: 'ready', files: 10, done: 10, symbols: 42 },
          }));
        } else {
          socket.write(encodeTestFrame(0x02, reqId, {
            ok: false,
            code: 'INDEX_ERROR',
            error: 'riffet-index RPC symbol_search timed out after 10000ms',
          }));
        }
      }
    });

    const engine = new WorkspaceIndexEngine({ stateDir: base, backend: 'native', bin: '/nonexistent' });
    try {
      await engine.watchCodeIndex(base, true);
      // 1. Daemon reports ready symbol index while ensure_index is in flight -> items must NOT be discarded.
      const res = await engine.symbolSearch(base, 'trackTransTapClick', { types: false, limit: 10 });
      expect(res?.index.state).toBe('ready');
      expect(res?.items.map(item => item.name)).toEqual(['trackTransTapClick']);

      // 2. Timeout error surfaces as state: 'failed' without disabling the native engine for subsequent calls.
      mode = 'timeout';
      const timedOut = await engine.symbolSearch(base, 'trackTransTapClick', { types: false, limit: 10 });
      expect(timedOut?.items).toEqual([]);
      expect(timedOut?.index.state).toBe('failed');
      expect(timedOut?.index.error).toMatch(/timed out/i);
      expect(engine.active).toBe(true);
    } finally {
      await engine.close(false);
      await mock.close();
    }
  });

  it('never returns false-empty for non-JVM definitions or references when legacy JVM SQLite is ready, and scopes JVM changed files by within', async () => {
    const base = tempDir('riffet-nonjvm-nav-');
    const root = path.join(base, 'repo');
    mkdirSync(path.join(root, 'web/src'), { recursive: true });
    mkdirSync(path.join(root, 'web/other'), { recursive: true });
    writeFileSync(path.join(root, 'web/src/Service.ts'), 'export function uniqueTsTargetFn() { return 1; }\n');
    writeFileSync(path.join(root, 'web/other/Consumer.ts'), 'const x = uniqueTsTargetFn();\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '-A'], { cwd: root });

    // A ready JVM-only fallback that reports empty arrays for non-JVM symbols/words, plus out-of-module changed paths.
    const jvmFallback: SymbolLookup = {
      declarations: () => [],
      wordFiles: (_r, _w, within) => (within === 'modA' ? ['modA/A.kt'] : ['modA/A.kt', 'modB/B.kt']),
      changedSince: async () => ['modA/DirtyA.kt', 'modB/DirtyB.kt'],
      resources: () => [],
    };

    const files = new FileIndex();
    // 1. Legacy engine mode: allLanguageWordFiles must be false and non-JVM lookups must scan via ripgrep/listing.
    const legacyEngine = new WorkspaceIndexEngine({ stateDir: path.join(base, 'state-legacy'), backend: 'legacy' });
    const legacyLookup = legacyEngine.createSymbolLookup(jvmFallback);
    expect(legacyLookup.allLanguageWordFiles).toBe(false);
    const legacyNav = new CodeNav(root, () => files.paths(root), undefined, legacyLookup);
    const legDefs = await findDefinitions(legacyNav, { path: 'web/other/Consumer.ts', line: 1, word: 'uniqueTsTargetFn' });
    expect(legDefs.locations.map(l => `${l.path}:${l.line}`)).toEqual(['web/src/Service.ts:1']);
    const legRefs = await findReferences(legacyNav, { path: 'web/src/Service.ts', word: 'uniqueTsTargetFn', scope: 'project' });
    expect(legRefs.locations.map(l => `${l.path}:${l.line}`).sort()).toEqual(['web/other/Consumer.ts:1', 'web/src/Service.ts:1']);

    // 2. Native engine mode with idle native index: must still NOT fall back to JVM-only fallback for TS!
    const socketPath = path.join(base, 'state-native', 'riffet-index.sock');
    mkdirSync(path.dirname(socketPath), { recursive: true });
    const mock = await startMockIndexServer(socketPath, (req, reqId, socket) => {
      if (req.op === 'hello') {
        socket.write(encodeTestFrame(0x02, reqId, { ok: true, protocolVersion: INDEX_PROTOCOL_VERSION }));
      } else if (req.op === 'index_status') {
        socket.write(encodeTestFrame(0x02, reqId, { ok: true, state: 'idle', symbolState: 'idle', files: 2, indexedFiles: 0, trigramBytes: 0, deltaFiles: 0 }));
      } else if (req.op === 'word_files' || req.op === 'declarations') {
        socket.write(encodeTestFrame(0x02, reqId, { ok: true, ready: false, items: [] }));
      }
    });
    const nativeEngine = new WorkspaceIndexEngine({ stateDir: path.dirname(socketPath), backend: 'native', bin: '/nonexistent' });
    try {
      const nativeLookup = nativeEngine.createSymbolLookup(jvmFallback);
      expect(nativeLookup.allLanguageWordFiles).toBe(true);
      const nativeNav = new CodeNav(root, () => files.paths(root), undefined, nativeLookup);
      const natDefs = await findDefinitions(nativeNav, { path: 'web/other/Consumer.ts', line: 1, word: 'uniqueTsTargetFn' });
      expect(natDefs.locations.map(l => `${l.path}:${l.line}`)).toEqual(['web/src/Service.ts:1']);
      const natRefs = await findReferences(nativeNav, { path: 'web/src/Service.ts', word: 'uniqueTsTargetFn', scope: 'project' });
      expect(natRefs.locations.map(l => `${l.path}:${l.line}`).sort()).toEqual(['web/other/Consumer.ts:1', 'web/src/Service.ts:1']);

      // JVM fallback wordFiles must filter `changed` paths by `within`!
      const jvmWithin = await nativeLookup.wordFiles(root, 'Foo', 'modA', 'jvm');
      expect(Array.isArray(jvmWithin) && jvmWithin.sort()).toEqual(['modA/A.kt', 'modA/DirtyA.kt']);
      // Non-JVM wordFiles returns undefined rather than JVM postings.
      expect(await nativeLookup.wordFiles(root, 'Foo', 'modA', 'ts')).toBeUndefined();
    } finally {
      await nativeEngine.close(false);
      await legacyEngine.close(false);
      await mock.close();
    }
  });
});

describe('pruneOrphanWorkspaceIndexes, code_find/code_grep validation, and doctor runtimeIndexCheck', () => {
  it('preserves symlinked live roots, active git-* shared bases and recent WAL triads while pruning old orphans', () => {
    const base = tempDir('riffet-orphan-prune-');
    const stateDir = path.join(base, 'state');
    const realRepo = path.join(base, 'real-repo');
    const linkRepo = path.join(base, 'link-repo');
    const wtRepo = path.join(base, 'wt-repo');
    mkdirSync(realRepo, { recursive: true });
    writeFileSync(path.join(realRepo, 'a.txt'), 'a\n');
    execFileSync('git', ['init', '-q'], { cwd: realRepo });
    execFileSync('git', ['add', '-A'], { cwd: realRepo });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: realRepo });
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-branch', wtRepo], { cwd: realRepo });
    symlinkSync(realRepo, linkRepo);

    const h16 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
    const codeDir = path.join(stateDir, 'code-index');
    const wsDir = path.join(stateDir, 'workspace-index');
    mkdirSync(codeDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    const now = Date.now();
    const oldDate = new Date(now - 48 * 60 * 60_000);
    const recentDate = new Date(now - 10 * 60_000);
    const setOld = (p: string) => utimesSync(p, oldDate, oldDate);

    // 1. Live symlinked root in code-index & workspace-index (even though old, must stay!)
    const liveRealHash = h16(realpathSync(realRepo));
    const liveDb = path.join(codeDir, `${liveRealHash}.db`);
    writeFileSync(liveDb, 'x');
    setOld(liveDb);

    const liveWtDir = path.join(wsDir, `wt-${liveRealHash}`);
    mkdirSync(liveWtDir, { recursive: true });
    writeFileSync(path.join(liveWtDir, 'base.tidx'), 'x');
    setOld(path.join(liveWtDir, 'base.tidx'));
    setOld(liveWtDir);

    // 2. Active shared git-* base (referenced only via linked worktree `wtRepo`!)
    const commonGitHash = h16(realpathSync(path.join(realRepo, '.git')));
    const liveGitDir = path.join(wsDir, `git-${commonGitHash}`);
    mkdirSync(liveGitDir, { recursive: true });
    writeFileSync(path.join(liveGitDir, 'base.tidx'), 'x');
    setOld(path.join(liveGitDir, 'base.tidx'));
    setOld(liveGitDir);

    // 3. Old orphaned wt-* and git-* (must be pruned!)
    const orphanWtDir = path.join(wsDir, 'wt-aaaaaaaaaaaaaaaa');
    mkdirSync(orphanWtDir, { recursive: true });
    writeFileSync(path.join(orphanWtDir, 'base.tidx'), 'x');
    setOld(path.join(orphanWtDir, 'base.tidx'));
    setOld(orphanWtDir);

    const orphanGitDir = path.join(wsDir, 'git-bbbbbbbbbbbbbbbb');
    mkdirSync(orphanGitDir, { recursive: true });
    writeFileSync(path.join(orphanGitDir, 'base.tidx'), 'x');
    setOld(path.join(orphanGitDir, 'base.tidx'));
    setOld(orphanGitDir);

    // 4. Orphaned wt-* whose directory mtime is old, but child file is recent (must stay!)
    const recentChildWt = path.join(wsDir, 'wt-cccccccccccccccc');
    mkdirSync(recentChildWt, { recursive: true });
    const recentChildFile = path.join(recentChildWt, 'symbols.sidx');
    writeFileSync(recentChildFile, 'x');
    setOld(recentChildWt);
    utimesSync(recentChildFile, recentDate, recentDate);

    // 5. Orphaned code-index WAL triad where all 3 are old (all 3 pruned)
    const oldOrphanStem = 'dddddddddddddddd';
    for (const suffix of ['.db', '.db-wal', '.db-shm']) {
      const f = path.join(codeDir, `${oldOrphanStem}${suffix}`);
      writeFileSync(f, 'x');
      setOld(f);
    }

    // 6. Orphaned code-index WAL triad where .db is old but .db-wal is recent (ALL 3 must stay!)
    const activeWalStem = 'eeeeeeeeeeeeeeee';
    for (const suffix of ['.db', '.db-wal', '.db-shm']) {
      const f = path.join(codeDir, `${activeWalStem}${suffix}`);
      writeFileSync(f, 'x');
      utimesSync(f, suffix === '.db-wal' ? recentDate : oldDate, suffix === '.db-wal' ? recentDate : oldDate);
    }

    // Pass symlink path `linkRepo` and linked worktree `wtRepo` as live projects.
    pruneOrphanWorkspaceIndexes(stateDir, [linkRepo, wtRepo], now);

    expect(existsSync(liveDb)).toBe(true);
    expect(existsSync(liveWtDir)).toBe(true);
    expect(existsSync(liveGitDir)).toBe(true);
    expect(existsSync(recentChildWt)).toBe(true);
    expect(existsSync(orphanWtDir)).toBe(false);
    expect(existsSync(orphanGitDir)).toBe(false);
    expect(existsSync(path.join(codeDir, `${oldOrphanStem}.db`))).toBe(false);
    expect(existsSync(path.join(codeDir, `${oldOrphanStem}.db-wal`))).toBe(false);
    expect(existsSync(path.join(codeDir, `${oldOrphanStem}.db-shm`))).toBe(false);
    expect(existsSync(path.join(codeDir, `${activeWalStem}.db`))).toBe(true);
    expect(existsSync(path.join(codeDir, `${activeWalStem}.db-wal`))).toBe(true);
    expect(existsSync(path.join(codeDir, `${activeWalStem}.db-shm`))).toBe(true);
  });

  it('surfaces doctor index exec errors instead of hiding them as not installed', () => {
    const execFailed = runtimeIndexCheck({
      info: { status: 'missing', path: '/opt/riffet-index', reason: 'EACCES: permission denied' },
      sourceCheckout: true,
    });
    expect(execFailed.status).toBe('warn');
    expect(execFailed.detail).toContain('EACCES: permission denied');
    expect(execFailed.detail).not.toContain('not installed');

    const absent = runtimeIndexCheck({
      info: { status: 'missing', reason: 'riffet-index binary not found' },
      sourceCheckout: true,
    });
    expect(absent.detail).toBe('not installed (legacy fallback active)');
  });
});

const nativeBin = indexExecutable();
const describeNative = nativeBin ? describe : describe.skip;

describeNative('riffet-index native daemon parity, security and trigram index', () => {
  it('enforces .gitignore, symlink non-escape, secret filtering, fuzzy ranking, search parity and live trigram updates', async () => {
    const base = tempDir('riffet-native-idx-');
    const root = path.join(base, 'repo');
    const outside = path.join(base, 'outside.txt');
    const stateDir = path.join(base, 'state');
    mkdirSync(path.join(root, 'app/feed'), { recursive: true });
    mkdirSync(path.join(root, 'build'), { recursive: true });
    mkdirSync(path.join(root, 'nested'), { recursive: true });
    writeFileSync(outside, 'SECRET_OUTSIDE_TOKEN\n');
    writeFileSync(path.join(root, '.gitignore'), 'build/\n*.log\n!keep.log\n');
    writeFileSync(path.join(root, '.env'), 'API_KEY=SECRET_ENV_TOKEN\n');
    writeFileSync(path.join(root, 'cert.pem'), 'SECRET_PEM_TOKEN\n');
    writeFileSync(path.join(root, '.eslintrc'), '{"root": true}\n');
    writeFileSync(path.join(root, 'keep.log'), 'kept log line with UniqueNeedleToken\n');
    writeFileSync(path.join(root, 'drop.log'), 'ignored log with UniqueNeedleToken\n');
    writeFileSync(path.join(root, 'build/Ignored.kt'), 'class Ignored { val UniqueNeedleToken = 1 }\n');
    writeFileSync(path.join(root, 'app/build.gradle.kts'), 'plugins {}\n');
    writeFileSync(path.join(root, 'app/feed/FeedFragment.kt'), 'package a.feed\nclass FeedFragment {\n  val UniqueNeedleToken = 1\n  val uniqueNeedleTokens = 2\n}\n');
    writeFileSync(path.join(root, 'app/feed/Base.java'), 'package a.base;\npublic class Base { String s = "RegexAnchor42"; }\n');
    writeFileSync(path.join(root, 'app/feed/bin.dat'), Buffer.from([0x00, 0x01, 0x55, 0x6e, 0x69, 0x71, 0x75, 0x65]));
    symlinkSync(outside, path.join(root, 'app/feed/escape.txt'));

    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '-A'], { cwd: root });

    const nativeWs = new WorkspaceService({ stateDir, indexBackend: 'native', indexBin: nativeBin, ephemeral: true, projects: () => [{ id: 'p1', name: 'repo', cwd: root, createdAt: '', updatedAt: '' }] });
    const legacyWs = new WorkspaceService({ stateDir: path.join(base, 'state-legacy'), indexBackend: 'legacy', ephemeral: true });
    try {
      // 1. Fuzzy find parity & security filtering
      const found = await nativeWs.find(root, { q: 'ff' });
      expect(found[0]?.path).toBe('app/feed/FeedFragment.kt');
      expect((await nativeWs.find(root, { q: '.env' })).some(e => e.path === '.env')).toBe(false);
      expect((await nativeWs.find(root, { q: 'cert.pem' })).some(e => e.path === 'cert.pem')).toBe(false);
      expect((await nativeWs.find(root, { q: 'escape.txt' })).some(e => e.path.includes('escape.txt'))).toBe(false);
      expect((await nativeWs.find(root, { q: 'Ignored.kt' })).some(e => e.path.includes('Ignored.kt'))).toBe(false);
      expect((await nativeWs.find(root, { q: '.eslintrc' })).some(e => e.path === '.eslintrc')).toBe(true);
      expect((await nativeWs.find(root, { q: 'keep.log' })).some(e => e.path === 'keep.log')).toBe(true);
      expect((await nativeWs.find(root, { q: 'drop.log' })).some(e => e.path === 'drop.log')).toBe(false);

      // 2. Modules detection
      const mods = await nativeWs.codeModules(root);
      expect(mods.modules).toEqual([{ path: 'app', name: 'app', marker: 'build.gradle.kts' }]);

      // 3. Search parity (before and after trigram index build)
      const client = new IndexDaemonClient({ bin: nativeBin!, stateDir });
      try {
        const checkSearch = async (opts: Record<string, unknown>) => {
          const [nat, leg] = await Promise.all([
            nativeWs.search(root, { q: 'UniqueNeedleToken', ...opts }),
            legacyWs.search(root, { q: 'UniqueNeedleToken', ...opts }),
          ]);
          expect(nat.hits.map(h => `${h.path}:${h.line}`)).toEqual(leg.hits.map(h => `${h.path}:${h.line}`));
          expect(nat.more).toBe(leg.more);
        };

        // Pre-index parallel scan parity
        await checkSearch({});
        await checkSearch({ word: true, caseSensitive: true });
        await checkSearch({ include: '*.kt' });
        await checkSearch({ exclude: '*.log' });
        await expect(nativeWs.search(root, { q: 'foo(', regex: true })).rejects.toMatchObject({ code: 'INVALID_QUERY' });

        // Security: secrets and outside symlink never appear in search
        expect((await nativeWs.search(root, { q: 'SECRET_OUTSIDE_TOKEN' })).hits).toEqual([]);
        expect((await nativeWs.search(root, { q: 'SECRET_ENV_TOKEN' })).hits).toEqual([]);
        expect((await nativeWs.search(root, { q: 'SECRET_PEM_TOKEN' })).hits).toEqual([]);

        // Direct candidate reads are scoped and do not require an index. Keep numeric line
        // positions when a file mixes exact indexed lines with unindexed neighbours.
        expect(await client.definitionLines(root, {
          files: [
            { path: 'app/feed/FeedFragment.kt', lines: [1, 3] },
            { path: 'app/feed/Base.java' },
            { path: 'app/feed/escape.txt' },
            { path: '.env', lines: [1] },
          ],
          needle: 'RegexAnchor42', maxLineLength: 2000,
        })).toEqual([
          [[1, 'package a.feed'], [3, '  val UniqueNeedleToken = 1']],
          [[2, 'public class Base { String s = "RegexAnchor42"; }']],
          null, [],
        ]);

        // Build persistent mmap trigram index
        const built = await client.ensureIndex(root, { trigram: true, watch: true });
        expect(built.state).toBe('ready');
        expect(built.indexedFiles).toBeGreaterThanOrEqual(3);

        // Post-index literal + regex search uses trigram index
        const rareRes = await client.search(root, '', 'UniqueNeedleToken', 20, 0, undefined, { word: true, caseSensitive: true });
        expect(rareRes.usedIndex).toBe(true);
        expect(rareRes.hits.map(h => `${h.path}:${h.line}`).sort()).toEqual(['app/feed/FeedFragment.kt:3', 'keep.log:1']);

        const regexRes = await client.search(root, '', 'Regex(?:Anchor|Other)[0-9]{2}', 20, 0, undefined, { regex: true });
        expect(regexRes.usedIndex).toBe(true);
        expect(regexRes.hits.map(h => `${h.path}:${h.line}`)).toEqual(['app/feed/Base.java:2']);

        // Live edit + tombstone verification via notifyDirty
        writeFileSync(path.join(root, 'app/feed/Base.java'), 'package a.base;\npublic class Base { String s = "BrandNewEditedToken77"; }\n');
        await client.notifyDirty(root, ['app/feed/Base.java']);
        const afterEditNew = await client.search(root, '', 'BrandNewEditedToken77', 20, 0);
        expect(afterEditNew.hits.map(h => h.path)).toEqual(['app/feed/Base.java']);
        const afterEditOld = await client.search(root, '', 'RegexAnchor42', 20, 0);
        expect(afterEditOld.hits).toEqual([]);
      } finally {
        await client.close(false);
      }
    } finally {
      await Promise.all([nativeWs.close(), legacyWs.close()]);
    }
  }, 30_000);

  it('supports native multi-language outlines, symbols, Android resources, all-language references and Git worktree shared base', async () => {
    const base = tempDir('riffet-native-p3-');
    const root = path.join(base, 'main-repo');
    const wtRoot = path.join(base, 'wt-feature');
    const stateDir = path.join(base, 'state');

    mkdirSync(path.join(root, 'app/feed'), { recursive: true });
    mkdirSync(path.join(root, 'app/res/layout'), { recursive: true });
    mkdirSync(path.join(root, 'app/res/values'), { recursive: true });
    mkdirSync(path.join(root, 'web/src'), { recursive: true });
    mkdirSync(path.join(root, 'crates/core/src'), { recursive: true });
    mkdirSync(path.join(root, 'tools'), { recursive: true });

    writeFileSync(path.join(root, 'app/feed/FeedFragment.kt'), 'package a.feed\nclass FeedFragment {\n  fun renderFeed() = R.string.app_name\n  companion object { const val TAG = "feed" }\n}\n');
    writeFileSync(path.join(root, 'app/feed/Base.java'), 'package a.base;\npublic class Base {\n  public void onCreate() {}\n}\n');
    writeFileSync(path.join(root, 'app/res/layout/feed.xml'), '<LinearLayout><TextView android:id="@+id/feed_title" /></LinearLayout>\n');
    writeFileSync(path.join(root, 'app/res/values/strings.xml'), '<resources><string name="app_name">Riffet</string></resources>\n');
    writeFileSync(path.join(root, 'web/src/SessionPanel.ts'), 'export interface SessionState { id: string }\nexport class SessionPanel {\n  renderSession(s: SessionState) { return s.id; }\n}\nexport function formatSession(id: string) { return id; }\n');
    writeFileSync(path.join(root, 'web/src/Caller.ts'), 'import { SessionPanel, formatSession } from "./SessionPanel";\nconst p = new SessionPanel();\nformatSession("a");\n');
    writeFileSync(path.join(root, 'web/src/Use.tsx'), [
      'foo$bar $bar2 $$bar $bar$',
      '📍中$bar + $bar',
      ' '.repeat(1996) + '$bar',
      ' '.repeat(1997) + '$bar',
      'formatSession("near");',
    ].join('\n'));
    writeFileSync(path.join(root, 'web/Remote.ts'), 'formatSession("indexed");\n');
    writeFileSync(path.join(root, 'tools/foreign.py'), '# $bar\n');
    writeFileSync(path.join(root, 'crates/core/src/engine.rs'), 'pub struct IndexEngine { pub count: usize }\nimpl IndexEngine {\n  pub fn query_symbols(&self) -> usize { self.count }\n}\npub fn boot_engine() {}\n');
    writeFileSync(path.join(root, 'tools/helper.py'), 'class RepoScanner:\n    def scan_all(self):\n        return []\n');
    writeFileSync(path.join(root, 'tools/server.go'), 'package tools\ntype HubServer struct{}\nfunc (h *HubServer) ServeHTTP() {}\n');

    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: root });

    // Create a linked git worktree on a new branch before main-repo gets dirty edits.
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat-wt', wtRoot], { cwd: root });
    writeFileSync(path.join(wtRoot, 'web/src/Caller.ts'), 'import { SessionPanel } from "./SessionPanel";\nexport const WorktreeExclusiveSymbol = 42;\n');
    // Uncommitted dirty edit in main-repo must NEVER leak into the linked worktree.
    writeFileSync(path.join(root, 'app/feed/Base.java'), 'package a.base;\npublic class Base {\n  public void MainDirtyOnlyToken() {}\n}\n');

    const ws = new WorkspaceService({ stateDir, indexBackend: 'native', indexBin: nativeBin, ephemeral: true });
    const client = new IndexDaemonClient({ bin: nativeBin!, stateDir, idleExitMs: 15_000 });
    try {
      // 1. Multi-language on-demand outlines (zero index needed!)
      const ktOutline = await ws.outline(root, 'app/feed/FeedFragment.kt');
      expect(ktOutline.package).toBe('a.feed');
      expect(ktOutline.items[0]).toMatchObject({ name: 'FeedFragment', kind: 'class' });

      const tsOutline = await ws.outline(root, 'web/src/SessionPanel.ts');
      expect(tsOutline.items.map(i => `${i.kind}:${i.name}`)).toEqual(
        expect.arrayContaining(['interface:SessionState', 'class:SessionPanel', 'function:formatSession']),
      );

      const rsOutline = await ws.outline(root, 'crates/core/src/engine.rs');
      expect(rsOutline.items.map(i => `${i.kind}:${i.name}`)).toEqual(
        expect.arrayContaining(['class:IndexEngine', 'function:boot_engine']),
      );

      const pyOutline = await ws.outline(root, 'tools/helper.py');
      expect(pyOutline.items[0]).toMatchObject({ name: 'RepoScanner', kind: 'class' });

      const goOutline = await ws.outline(root, 'tools/server.go');
      expect(goOutline.package).toBe('tools');
      expect(goOutline.items.map(i => i.name)).toEqual(expect.arrayContaining(['HubServer', 'ServeHTTP']));

      // 2. Build native trigram + multi-language symbol index on main-repo
      const mainBuilt = await client.ensureIndex(root, { trigram: true, symbols: true, watch: true });
      expect(mainBuilt.state).toBe('ready');
      expect(mainBuilt.symbolState).toBe('ready');
      expect((mainBuilt.symbolCount ?? 0)).toBeGreaterThanOrEqual(8);

      // Symbol search across Kotlin, TS, Rust, Python, Go (exact, camelCase, later-word)
      expect((await ws.symbolSearch(root, 'ff', { types: true, limit: 10 })).items[0]?.name).toBe('FeedFragment');
      expect((await ws.symbolSearch(root, 'fragment', { types: true, limit: 10 })).items[0]?.name).toBe('FeedFragment');
      expect((await ws.symbolSearch(root, 'SessionPanel', { types: true, limit: 10 })).items[0]?.path).toBe('web/src/SessionPanel.ts');
      expect((await ws.symbolSearch(root, 'query_symbols', { types: false, limit: 10 })).items[0]?.path).toBe('crates/core/src/engine.rs');

      const near = { path: 'web/src/Use.tsx', line: 5, word: 'formatSession' };
      const indexed = { path: 'web/Remote.ts', line: 1, word: 'formatSession' };
      for (const query of [near, indexed]) {
        const defs = await ws.definition(root, query);
        expect(defs.locations).toMatchObject([{ path: 'web/src/SessionPanel.ts', line: 5, text: 'export function formatSession(id: string) { return id; }' }]);
      }

      // Android resources & multi-language references via native word_files
      const resLookup = await client.resources(root, 'string', 'app_name');
      expect(resLookup.ready).toBe(true);
      expect(resLookup.items[0]?.path).toBe('app/res/values/strings.xml');

      const tsRefs = await ws.references(root, { path: 'web/src/SessionPanel.ts', word: 'formatSession', scope: 'project' });
      expect(tsRefs.complete).toBe(true);
      expect(tsRefs.locations.map(l => `${l.path}:${l.line}`).sort()).toEqual(['web/Remote.ts:1', 'web/src/Caller.ts:1', 'web/src/Caller.ts:3', 'web/src/SessionPanel.ts:5', 'web/src/Use.tsx:5']);

      // The native scan checks the whole line before clipping the snippet. JS positions count UTF-16 units.
      const query = { path: 'web/src/SessionPanel.ts', word: '$bar', scope: 'project' } as const;
      const refs = await ws.references(root, query);
      expect(refs).toEqual({ complete: true, locations: [
        { path: 'web/src/Use.tsx', line: 2, column: 4, text: '📍中$bar + $bar' },
        { path: 'web/src/Use.tsx', line: 3, column: 1997, text: ' '.repeat(500) },
      ] });
      expect(await ws.references(root, query, AbortSignal.abort())).toEqual({ complete: false, locations: [] });

      // 3. Linked Git worktree mounts shared base with worktree-isolated overlay
      const wtBuilt = await client.ensureIndex(wtRoot, { trigram: true, symbols: true, watch: true });
      expect(wtBuilt.state).toBe('ready');
      expect(wtBuilt.sharedBase).toBe(true);

      const wtExclusive = await client.search(wtRoot, '', 'WorktreeExclusiveSymbol', 10, 0);
      expect(wtExclusive.hits.map(h => h.path)).toEqual(['web/src/Caller.ts']);
      const wtNoMainLeak = await client.search(wtRoot, '', 'MainDirtyOnlyToken', 10, 0);
      expect(wtNoMainLeak.hits).toEqual([]);
      const mainHasDirty = await client.search(root, '', 'MainDirtyOnlyToken', 10, 0);
      expect(mainHasDirty.hits.map(h => h.path)).toEqual(['app/feed/Base.java']);
    } finally {
      await client.close(false);
      await ws.close();
      try { execFileSync('git', ['worktree', 'remove', '--force', wtRoot], { cwd: root }); } catch { /* ignore */ }
    }
  }, 30_000);

  it('pushes real-time workspace_changed events, serves native codeIndexStatus without WASM workers, and powers code_find / code_grep', async () => {
    const base = tempDir('riffet-native-p4-');
    const root = path.join(base, 'repo');
    const stateDir = path.join(base, 'state');
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'src/AlphaService.ts'), 'export class AlphaService { ping() { return "P4LiveAnchor"; } }\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init'], { cwd: root });

    const ws = new WorkspaceService({ stateDir, indexBackend: 'native', indexBin: nativeBin, ephemeral: true, projects: () => [{ id: 'p1', name: 'repo', cwd: root, createdAt: '', updatedAt: '' }] });
    try {
      // 1. Native-primary watchCodeIndex & codeIndexStatus (no WASM SQLite file created under code-index/)
      await ws.watchCodeIndex(root, 'studio', true);
      let status = await ws.codeIndexStatus(root);
      for (let i = 0; i < 60 && status.state !== 'ready'; i++) {
        await new Promise(resolve => setTimeout(resolve, 50));
        status = await ws.codeIndexStatus(root);
      }
      expect(status.state).toBe('ready');
      expect(status.symbols).toBeGreaterThanOrEqual(2);

      // 2. Real-time workspace_changed event stream via subscribeChanges + FileWrites.save
      const events: Array<{ kind: string; paths?: string[] }> = [];
      const unsubscribe = ws.subscribeChanges(root, event => events.push(event));
      await new Promise(resolve => setTimeout(resolve, 150));
      const preview = await ws.preview(root, 'src/AlphaService.ts');
      await ws.writes.save(root, { path: 'src/AlphaService.ts', content: 'export class AlphaService { ping() { return "P4UpdatedAnchor"; } }\n', expectedHash: preview.hash });
      for (let i = 0; i < 40 && events.length === 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      unsubscribe();
      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(events.some(e => e.kind === 'dirty' && e.paths?.includes('src/AlphaService.ts'))).toBe(true);

      // 3. Updated file is immediately searchable via native workspace.search & workspace.find
      const grepRes = await ws.search(root, { q: 'P4UpdatedAnchor' });
      expect(grepRes.hits.map(h => h.path)).toEqual(['src/AlphaService.ts']);
      const findRes = await ws.find(root, { q: 'as' });
      expect(findRes[0]?.path).toBe('src/AlphaService.ts');
    } finally {
      await ws.close();
    }
  }, 30_000);
});
