import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SERVER_BUDGET } from '../../../packages/contracts/src/index.js';
import { attributePluginFromStack, evaluateCrashLoop, formatCrashSummary, latestCrash, readRecentCrashes, recordUnhandledRejection, writeCrashGuard, writeCrashReport } from './crash-diagnostics.js';
import { applyCrashLoopProtection } from './cli/launch.js';
import { nextSupervisorDecision, type SupervisorState } from './cli/supervise.js';
import { PluginStore } from './plugins/store.js';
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

  it('does not mistake the crash-loop guard record for a crash report', () => {
    const dir = makeStateDir();
    writeCrashReport(dir, {
      at: new Date().toISOString(),
      origin: 'uncaughtException', pid: 100, version: '0.11.0', uptimeMs: 1000,
      error: { name: 'Error', code: 'ABORT_ERR', message: 'boom' },
      memory: { rssBytes: 1, heapUsedBytes: 1, heapTotalBytes: 1 },
    });
    writeCrashGuard(dir, { at: new Date().toISOString(), action: 'enabled-recovery', crashCount: 3 });

    const crash = latestCrash(dir);
    expect(readRecentCrashes(dir)).toHaveLength(1);
    expect(crash?.error.code).toBe('ABORT_ERR');
    expect(formatCrashSummary(crash!)).toBe('ABORT_ERR: boom');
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

describe('crash attribution and crash-loop protection', () => {
  it('attributes crashes to installed, cached-dev, and development plugins (with spaces) without misattributing core frames', () => {
    const dir = makeStateDir();
    const devDir = join(dir, 'my dev plugin');
    mkdirSync(devDir, { recursive: true });
    writeFileSync(join(dir, 'plugins.json'), JSON.stringify({ version: 1, items: {}, development: { 'acme.dev': devDir } }));

    const installedUrl = pathToFileURL(join(dir, 'plugins', 'acme.bad', '1.0.0', 'index.js')).href;
    const cachedUrl = pathToFileURL(join(dir, 'plugin-cache', 'acme.cached', 'abc123', 'index.mjs')).href;
    expect(attributePluginFromStack(`Error: boom\n    at onTick (${installedUrl}:12:3)`, dir)).toBe('acme.bad');
    expect(attributePluginFromStack(`Error: boom\n    at onTick (${cachedUrl}:7:2)`, dir)).toBe('acme.cached');
    expect(attributePluginFromStack(`Error: boom\n    at run (${join(devDir, 'src', 'index.ts')}:5:1)`, dir)).toBe('acme.dev');
    // Top-most frame wins when a dev plugin calls into an installed plugin.
    expect(attributePluginFromStack(`Error: boom\n    at inner (${cachedUrl}:1:1)\n    at outer (${installedUrl}:2:2)`, dir)).toBe('acme.cached');
    expect(attributePluginFromStack('Error: boom\n    at Server.emit (node:events:514:28)', dir)).toBeUndefined();
  });

  it('auto-disables a repeatedly crashing plugin once, escalates to recovery if an already-disabled plugin keeps crashing, and ignores stale crashes', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dir = makeStateDir();
    const now = Date.parse('2026-11-30T08:00:00.000Z');
    for (let i = 0; i < SERVER_BUDGET.crashLoopPluginThreshold; i++) {
      writeCrashReport(dir, {
        at: new Date(now - (2 - i) * 1000).toISOString(),
        origin: 'uncaughtException', pid: 300 + i, version: '0.11.0', uptimeMs: 1000,
        error: { name: 'Error', message: `plugin boom ${i}` },
        suspectedPluginId: 'acme.flaky',
        memory: { rssBytes: 1, heapUsedBytes: 1, heapTotalBytes: 1 },
      });
    }
    const action = applyCrashLoopProtection(dir, now);
    expect(action).toMatchObject({ action: 'disabled-plugin', pluginId: 'acme.flaky', crashCount: SERVER_BUDGET.crashLoopPluginThreshold });
    expect(new PluginStore(dir).enablement('acme.flaky')).toBe('off');
    // Re-enabling manually does not immediately re-trip on the already-handled crashes.
    new PluginStore(dir).update('acme.flaky', { enablement: 'on' });
    expect(evaluateCrashLoop(dir, now + 1000)).toBeUndefined();

    // If a plugin is already disabled yet crashes attributed to it keep occurring past recovery threshold, escalate to recovery.
    new PluginStore(dir).update('acme.flaky', { enablement: 'off' });
    const later = now + 10_000;
    for (let i = 0; i < SERVER_BUDGET.crashLoopRecoveryThreshold; i++) {
      writeCrashReport(dir, {
        at: new Date(later - (3 - i) * 1000).toISOString(),
        origin: 'uncaughtException', pid: 350 + i, version: '0.11.0', uptimeMs: 1000,
        error: { name: 'Error', message: `still crashing ${i}` },
        suspectedPluginId: 'acme.flaky',
        memory: { rssBytes: 1, heapUsedBytes: 1, heapTotalBytes: 1 },
      });
    }
    expect(applyCrashLoopProtection(dir, later)).toMatchObject({ action: 'enabled-recovery', crashCount: SERVER_BUDGET.crashLoopRecoveryThreshold });
    expect(new PluginStore(dir).recovery()).toBe(true);
    // Already in recovery mode: no duplicate guard write.
    expect(applyCrashLoopProtection(dir, later + 1000)).toBeUndefined();
  });

  it('enables plugin recovery mode after repeated unattributed crashes in the crash-loop window', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dir = makeStateDir();
    const now = Date.parse('2026-11-30T08:05:00.000Z');
    for (let i = 0; i < SERVER_BUDGET.crashLoopRecoveryThreshold; i++) {
      writeCrashReport(dir, {
        at: new Date(now - (3 - i) * 1000).toISOString(),
        origin: 'uncaughtException', pid: 400 + i, version: '0.11.0', uptimeMs: 1000,
        error: { name: 'Error', message: `core boom ${i}` },
        memory: { rssBytes: 1, heapUsedBytes: 1, heapTotalBytes: 1 },
      });
    }
    const action = applyCrashLoopProtection(dir, now);
    expect(action).toMatchObject({ action: 'enabled-recovery', crashCount: SERVER_BUDGET.crashLoopRecoveryThreshold });
    expect(new PluginStore(dir).recovery()).toBe(true);
  });
});

describe('supervisor state transitions', () => {
  it('exits cleanly on code 0 or explicit stop, backs off exponentially, resets after stable uptime, and trips the breaker', () => {
    const empty: SupervisorState = { consecutiveCrashes: 0, crashTimestamps: [] };
    expect(nextSupervisorDecision(empty, { code: 0, signal: null, uptimeMs: 500, stopping: false, now: 10_000 })).toMatchObject({ action: 'exit', code: 0 });
    expect(nextSupervisorDecision(empty, { code: 1, signal: 'SIGTERM', uptimeMs: 500, stopping: true, now: 10_000 })).toMatchObject({ action: 'exit', code: 0 });

    let state = empty;
    const delays: number[] = [];
    for (let i = 0; i < SERVER_BUDGET.superviseMaxRestarts - 1; i++) {
      const decision = nextSupervisorDecision(state, { code: 1, signal: null, uptimeMs: 2_000, stopping: false, now: 20_000 + i * 5_000 });
      expect(decision.action).toBe('restart');
      if (decision.action === 'restart') delays.push(decision.delayMs);
      state = decision.nextState;
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000]);

    // Hitting the max restarts inside the window trips the circuit breaker.
    const tripped = nextSupervisorDecision(state, { code: 1, signal: null, uptimeMs: 2_000, stopping: false, now: 45_000 });
    expect(tripped).toMatchObject({ action: 'exit', code: 1 });

    // A stable run resets consecutive backoff and crash window.
    const reset = nextSupervisorDecision(state, { code: 1, signal: null, uptimeMs: SERVER_BUDGET.superviseStableMs + 1000, stopping: false, now: 120_000 });
    expect(reset).toMatchObject({ action: 'restart', delayMs: SERVER_BUDGET.superviseMinBackoffMs });
    expect(reset.nextState.crashTimestamps).toHaveLength(1);
  });
});
