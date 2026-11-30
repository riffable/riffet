import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SERVER_BUDGET } from '../../../packages/contracts/src/index.js';
import { formatCrashSummary, latestCrash, readRecentCrashes, recordUnhandledRejection, writeCrashReport } from './crash-diagnostics.js';
import { emitSafe, guardCallback, guardWebSocket } from './safe-boundary.js';

const tempDirs: string[] = [];
function makeStateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'riffet-crash-diag-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('crash diagnostics', () => {
  it('writes crash reports, enforces retention cap, and filters by age window', () => {
    const dir = makeStateDir();
    const now = Date.parse('2026-11-30T07:00:00.000Z');
    // One stale crash outside the 24h window plus more than the cap inside it.
    writeCrashReport(dir, {
      at: new Date(now - SERVER_BUDGET.recentCrashWindowMs - 60_000).toISOString(),
      origin: 'uncaughtException', pid: 100, version: '0.11.0', uptimeMs: 1000,
      error: { name: 'Error', message: 'too old' },
      memory: { rssBytes: 1, heapUsedBytes: 1, heapTotalBytes: 1 },
    });
    for (let i = 0; i < SERVER_BUDGET.crashReportsKept + 3; i++) {
      writeCrashReport(dir, {
        at: new Date(now - (SERVER_BUDGET.crashReportsKept + 3 - i) * 1000).toISOString(),
        origin: 'uncaughtException', pid: 200 + i, version: '0.11.0', uptimeMs: 5000,
        error: { name: 'Error', code: 'ERR_HTTP2_INVALID_STREAM', message: `boom-${i}` },
        memory: { rssBytes: 1, heapUsedBytes: 1, heapTotalBytes: 1 },
      });
    }
    const files = readdirSync(join(dir, 'diagnostics')).filter(name => name.startsWith('crash-'));
    expect(files).toHaveLength(SERVER_BUDGET.crashReportsKept);
    const recent = readRecentCrashes(dir, SERVER_BUDGET.recentCrashWindowMs, now);
    expect(recent).toHaveLength(SERVER_BUDGET.crashReportsKept);
    expect(recent[0]?.error.message).toBe(`boom-${SERVER_BUDGET.crashReportsKept + 2}`);
    expect(latestCrash(dir, SERVER_BUDGET.recentCrashWindowMs, now)?.file).toBe(recent[0]?.file);
    expect(formatCrashSummary(recent[0]!)).toBe(`ERR_HTTP2_INVALID_STREAM: boom-${SERVER_BUDGET.crashReportsKept + 2}`);
  });

  it('bounds unhandled rejection records on disk and handles unserializable or secret-bearing reasons', async () => {
    const dir = makeStateDir();
    for (let i = 0; i < SERVER_BUDGET.unhandledRejectionsKept + 5; i++) {
      await recordUnhandledRejection(dir, {
        at: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        origin: 'unhandledRejection', pid: 1, version: '0.11.0', uptimeMs: 100,
        error: { name: 'Error', message: `rej-${i}` },
        memory: { rssBytes: 1, heapUsedBytes: 1, heapTotalBytes: 1 },
      });
    }
    const lines = readFileSync(join(dir, 'diagnostics', 'unhandled-rejections.jsonl'), 'utf8').trim().split('\n');
    expect(lines).toHaveLength(SERVER_BUDGET.unhandledRejectionsKept);
    expect(JSON.parse(lines.at(-1)!).error.message).toBe(`rej-${SERVER_BUDGET.unhandledRejectionsKept + 4}`);

    // Non-standard rejections (null-prototype objects, secret-bearing URLs) must not throw or leak secrets.
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { registerProcessCrashHandlers } = await import('./crash-diagnostics.js');
    const unregister = registerProcessCrashHandlers({ stateDir: dir, version: '0.11.0', instanceId: 'i1', startedAtMs: Date.now() });
    try {
      const secretError = new Error('GET https://alice:s3cr3t@example.com/api?token=topsecret123 failed');
      process.emit('unhandledRejection', secretError, Promise.resolve());
      process.emit('unhandledRejection', Object.create(null), Promise.resolve());
      await new Promise(resolve => setTimeout(resolve, 50));
    } finally {
      unregister();
    }
    const content = readFileSync(join(dir, 'diagnostics', 'unhandled-rejections.jsonl'), 'utf8');
    expect(content).not.toContain('topsecret123');
    expect(content).not.toContain('s3cr3t');
    expect(content).toContain('[redacted]');
  });
});

describe('safe boundary', () => {
  it('contains synchronous and asynchronous failures and runs cleanup', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cleanup = vi.fn();
    const syncGuarded = guardCallback('sync-test', () => { throw new Error('sync boom'); }, cleanup);
    expect(() => syncGuarded()).not.toThrow();
    expect(cleanup).toHaveBeenCalledTimes(1);

    const asyncCleanup = vi.fn();
    const asyncGuarded = guardCallback('async-test', async () => { throw new Error('async boom'); }, asyncCleanup);
    expect(() => asyncGuarded()).not.toThrow();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(asyncCleanup).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('isolates failing WebSocket handlers and closes only that socket', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const events: string[] = [];
    const socket = { on: (event: string) => { events.push(event); }, terminate: vi.fn() };
    const handler = guardWebSocket('ws-test', () => { throw new Error('bad ws'); });
    expect(() => handler(socket, {})).not.toThrow();
    expect(events).toContain('error');
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('continues notifying remaining listeners when one throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const second = vi.fn();
    emitSafe([() => { throw new Error('broken listener'); }, second], 'event-test');
    expect(second).toHaveBeenCalledTimes(1);
  });
});
