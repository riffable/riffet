import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionLock } from '../agent-host/session-lock.js';
import { runtimeFingerprintFor } from '../backends/codex/config.js';
import { codexFlavor } from '../backends/codex/flavors.js';
import { CodexBackendAdapter } from '../backends/codex/index.js';
import { NativeBackendRegistry } from '../backends/registry.js';
import { NativeBackendService } from '../backends/service.js';
import { CodexAppServer } from '../backends/shared/codex-app-server.js';
import { TranscriptIngest } from '../sync/ingest.js';
import { TERMINAL_BUDGET, type NativeStatus, type Session } from '../../../../packages/contracts/src/index.js';
import { Store } from '../store.js';
import { seedNativeRun } from '../store/testing.js';
import type { ProcessRow, ProcessSnapshot } from '../process/index.js';
import { agentMemory, agentMemoryBreakdown, type AgentProcessRoots } from './agent-processes.js';
import { AgentReclaimer, type AgentReclaimDeps } from './reclaim.js';

const processMock = vi.hoisted(() => ({ snapshot: undefined as ProcessSnapshot | undefined }));

vi.mock('../process/index.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../process/index.js')>();
  return {
    ...actual,
    snapshot: async (deadline?: number) => processMock.snapshot ?? actual.snapshot(deadline),
  };
});

vi.mock('../backends/shared/app-server-daemons.js', async importOriginal => ({
  ...await importOriginal<typeof import('../backends/shared/app-server-daemons.js')>(),
  sweepWorkbenchAppServers: async () => ({ stopped: [], live: [], removedArtifacts: 0 }),
}));

const MINUTE = 60_000, HOUR = 60 * MINUTE, GIB = 1024 ** 3;
const NOW = Date.parse('2026-10-20T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const PROMPT = '❯ \n  ⏵⏵ auto mode on';

function setup(settings: { idleReclaimMinutes?: number; maxAgentMemoryMb?: number } = {}, store = new Store(':memory:'), usageFile?: string) {
  const project = store.listProjects()[0] ?? store.createProject(`/tmp/reclaim-${randomUUID()}`, 'Reclaim test');
  const viewers = new Set<string>(), statuses = new Map<string, NativeStatus>(), drawn = new Map<string, number>(), screens = new Map<string, string>();
  const rss = new Map<string, number>();
  const disposed: string[] = [], stopped: string[] = [];
  /** Runs as a reclaim waits for the conversation's lock. */
  const hooks: { beforeLock?: () => void } = {};
  /** A CLI resting at its prompt; tmux last saw it draw an hour before `NOW`. */
  const agent = (patch: Partial<Session> & { idleFor: number }) => {
    const { idleFor, state, ...rest } = patch;
    const session = store.createSession({ projectId: project.id, kind: 'native', mode: 'agent', backendId: 'claude', nativeSessionId: randomUUID(), ...rest });
    const terminalId = `terminal-${session.id}`;
    store.saveTerminal({ id: terminalId, projectId: project.id, sessionId: session.id, title: 'claude', kind: 'native', state: 'running', persistent: true, epoch: 1, cols: 80, rows: 24, createdAt: ago(2 * 24 * HOUR) });
    drawn.set(terminalId, NOW - HOUR); screens.set(terminalId, PROMPT);
    return store.updateSession(session.id, { terminalId, lastActivityAt: ago(idleFor), ...(state ? { state } : {}) });
  };
  const deps: AgentReclaimDeps = {
    store,
    terminal: {
      hasViewer: (id: string) => viewers.has(id),
      paneActivity: async () => drawn,
      paneProcesses: async () => ({ panes: [] }),
      paneText: async (id: string) => screens.get(id),
      reapStraySessions: async () => [],
      stop: async (id: string) => { stopped.push(id); store.updateTerminal(id, { state: 'exited' }); },
    } as unknown as AgentReclaimDeps['terminal'],
    nativeBackends: {
      catalog: { traits: (id: string) => ({ resumesByNativeId: id === 'claude', resumeNeedsActivity: id === 'claude' }) },
      hasListeners: () => false,
      appServerRuntime: () => undefined,
      status: (id: string) => statuses.get(id) ?? { phase: 'offline' },
      dispose: async (id: string) => { disposed.push(id); },
    } as unknown as AgentReclaimDeps['nativeBackends'],
    runtime: { withDetachedSession: (_id: string, fn: () => Promise<unknown>) => { hooks.beforeLock?.(); return fn(); } } as unknown as AgentReclaimDeps['runtime'],
    settings: () => settings,
    log: () => undefined,
    memory: async (roots) => new Map([...roots.keys()].map(id => [id, rss.get(id) ?? 0])),
    pressure: async () => 'normal',
    ...(usageFile ? { usageFile } : {}),
  };
  return { store, agent, viewers, statuses, drawn, screens, rss, disposed, stopped, hooks, reclaimer: new AgentReclaimer(deps) };
}

describe('AgentReclaimer', () => {
  it.skipIf(process.platform === 'win32')('reclaims a historical Codex reader after both of its subscriptions close', async () => {
    // Pin an empty, complete process table: this case drives a real Codex app-server and must
    // never scan the host's whole process table (which can come back unverified under load).
    processMock.snapshot = makeSnapshot([]);
    const directory = mkdtempSync(join(tmpdir(), 'riffet-codex-reader-'));
    const executable = join(directory, 'codex');
    const ws = createRequire(import.meta.url).resolve('ws');
    const threadId = randomUUID();
    const turns = [{ id: 'saved-turn', status: 'completed', startedAt: 1, completedAt: 2,
      items: [{ type: 'agentMessage', id: 'saved-answer', text: 'Saved answer', phase: 'final_answer' }] }];
    const thread = { id: threadId, cwd: directory, status: { type: 'notLoaded' }, turns };
    const fixture = `#!${process.execPath}
const args = process.argv.slice(2);
const listen = args[args.indexOf('--listen') + 1];
if (!listen?.startsWith('unix://')) process.exit(0);
const server = require('node:http').createServer();
const ws = new (require(${JSON.stringify(ws)}).WebSocketServer)({ server });
ws.on('connection', socket => socket.on('message', message => {
  const { id, method } = JSON.parse(String(message));
  if (id == null) return;
  const result = method === 'initialize' ? { userAgent: 'codex-cli/0.172.0' }
    : method === 'thread/read' ? { thread: ${JSON.stringify(thread)} }
    : method === 'thread/turns/list' ? { data: ${JSON.stringify(turns)}, nextCursor: null }
    : { data: [], nextCursor: null };
  socket.send(JSON.stringify({ id, result }));
}));
server.listen(listen.slice('unix://'.length));
`;
    await writeFile(executable, fixture, { mode: 0o700 });
    const store = new Store(':memory:');
    const project = store.createProject(directory, 'Codex history');
    const runtime = new SessionLock();
    const profile = { id: 'local', backendId: 'codex' as const, name: 'Fixture', isDefault: true, config: { executable, configDir: directory } };
    const clients: CodexAppServer[] = [];
    const driver = new CodexBackendAdapter(async options => {
      const client = await CodexAppServer.start({ ...options, listen: 'unix' });
      clients.push(client);
      return client;
    });
    vi.spyOn(driver, 'profiles').mockReturnValue([profile]);
    const terminal = {
      hasViewer: () => false,
      paneActivity: async () => new Map(),
      paneProcesses: async () => ({ panes: [] }),
      reapStraySessions: async () => [],
    } as unknown as AgentReclaimDeps['terminal'];
    const nativeBackends = new NativeBackendService({
      store, terminal, workspace: {} as never, runtime, registry: new NativeBackendRegistry().register(driver), watchIdleMs: 20,
    });
    const ingest = new TranscriptIngest({ journal: store.journal, source: id => nativeBackends.transcriptSource(id), lingerMs: 20 });
    nativeBackends.attachIngest(ingest);
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', nativeSessionId: threadId });
    const address = `unix://${join(directory, 'stopped', 's')}`;
    store.updateSession(session.id, { nativeRuntime: { address, fingerprint: runtimeFingerprintFor(project, profile, codexFlavor), profileId: profile.id } });
    const reclaimer = new AgentReclaimer({
      store, terminal, nativeBackends, runtime, settings: () => ({ idleReclaimMinutes: 360, maxAgentMemoryMb: 0 }),
      log: () => undefined, memory: async () => new Map(), pressure: async () => 'normal',
    });
    const watch = nativeBackends.watchControl(session.id, () => undefined);
    const unfollow = ingest.follow(session.id);
    const live = () => nativeBackends.appServerRuntime(store.getSession(session.id));
    try {
      await ingest.read(session.id);
      await vi.waitFor(() => expect(live()).toMatchObject({ process: { pgid: expect.any(Number) }, subscribed: true, starting: false }), { timeout: 15_000, interval: 25 });
      expect(store.journal.head(session.id).lastSeq).toBeGreaterThan(0);
      const processId = live()!.process!.pgid;
      expect(store.getSession(session.id).nativeRuntime?.address).toBe(address);
      const later = Date.now() + 7 * HOUR;
      expect((await reclaimer.tick(later)).reclaimed).toEqual([]);
      expect(reclaimer.report()?.agents).toContainEqual(expect.objectContaining({ sessionId: session.id, retainedBy: ['subscribed'] }));
      watch.close();
      unfollow();
      await vi.waitFor(() => expect(live()?.subscribed).toBe(false), { timeout: 15_000, interval: 25 });
      expect(ingest.read(session.id)).toBeUndefined();
      expect((await reclaimer.tick(later + 7 * HOUR)).reclaimed).toEqual([session.id]);
      expect(live()).toBeUndefined();
      expect(() => process.kill(processId, 0)).toThrow();
      expect(store.getSession(session.id).nativeSessionId).toBe(threadId);
    } finally {
      processMock.snapshot = undefined;
      watch.close();
      unfollow();
      ingest.close();
      await reclaimer.stop();
      await nativeBackends.closeAll();
      await Promise.allSettled(clients.map(client => client.dispose()));
      store.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('stops only idle CLIs nothing retains, once each, and only after comparing their pane', async () => {
    const { agent, viewers, statuses, drawn, screens, disposed, stopped, reclaimer } = setup({ idleReclaimMinutes: 360, maxAgentMemoryMb: 0 });
    const idle = agent({ idleFor: 7 * HOUR });
    const running = agent({ idleFor: 7 * HOUR, state: 'running' });
    const viewed = agent({ idleFor: 7 * HOUR });
    viewers.add(viewed.terminalId!);
    const background = agent({ idleFor: 7 * HOUR });
    statuses.set(background.id, { phase: 'idle', activity: { compacting: false, background: 1 } });
    const unresumable = agent({ idleFor: 7 * HOUR, nativeSessionId: undefined });
    const recent = agent({ idleFor: HOUR });
    // A turn the CLI took up on its own: nothing in the conversation, no loaded runtime, but its screen moves on.
    const working = agent({ idleFor: 7 * HOUR });

    // Nothing to compare a pane with yet.
    expect((await reclaimer.tick(NOW)).reclaimed).toEqual([]);
    expect(reclaimer.report()?.agents.find(entry => entry.sessionId === idle.id)?.retainedBy).toEqual(['unobserved']);

    drawn.set(working.terminalId!, NOW + MINUTE); screens.set(working.terminalId!, `${PROMPT}\n⏺ Reading 3 files…`);
    expect((await reclaimer.tick(NOW + 5 * MINUTE)).reclaimed).toEqual([idle.id]);
    expect(disposed).toEqual([idle.id]);
    expect(stopped).toEqual([idle.terminalId]);
    // Its terminal has exited, so the next pass has nothing left to stop.
    expect((await reclaimer.tick(NOW + HOUR)).reclaimed).toEqual([]);
    expect(stopped).toHaveLength(1);
    for (const kept of [running, viewed, background, unresumable, recent, working]) expect(disposed).not.toContain(kept.id);
    const report = reclaimer.report()!;
    expect(report.agents.find(entry => entry.sessionId === viewed.id)?.retainedBy).toEqual(['subscribed']);
    expect(report.agents.find(entry => entry.sessionId === recent.id)?.reclaimAt).toBe(new Date(NOW - HOUR + 6 * HOUR).toISOString());
  });

  it('takes a CLI whose screen only animates, and keeps one whose screen moves on', async () => {
    const { agent, drawn, screens, stopped, reclaimer } = setup({ idleReclaimMinutes: 360, maxAgentMemoryMb: 0 });
    const hung = agent({ idleFor: 7 * 24 * HOUR });
    const working = agent({ idleFor: 7 * 24 * HOUR });
    const frame = (spinner: string, elapsed: string, tokens = '8.72K') => `${spinner} Waiting for response… (${elapsed} • ↓ ${tokens} tokens • esc to interrupt)`;
    drawn.set(hung.terminalId!, NOW); screens.set(hung.terminalId!, frame('✦', '124h 21m 00s'));
    drawn.set(working.terminalId!, NOW); screens.set(working.terminalId!, frame('✦', '3m 10s', '1.2K'));
    expect((await reclaimer.tick(NOW)).reclaimed).toEqual([]);

    for (let hour = 1; hour <= 7; hour++) {
      const at = NOW + hour * HOUR;
      drawn.set(hung.terminalId!, at); screens.set(hung.terminalId!, frame(hour % 2 ? '◆' : '✦', `${124 + hour}h 21m 0${hour}s`));
      drawn.set(working.terminalId!, at); screens.set(working.terminalId!, frame('◆', `${hour}h 3m`, `${hour + 1}.2K`));
      await reclaimer.tick(at);
    }
    expect(stopped).toEqual([hung.terminalId]);
  });

  it('keeps a CLI whose lease or screen changes, or cannot be read, while the pass waits for its lock', async () => {
    const { agent, screens, stopped, hooks, reclaimer, store } = setup({ idleReclaimMinutes: 360, maxAgentMemoryMb: 0 });
    const busy = agent({ idleFor: 7 * HOUR });
    await reclaimer.tick(NOW);

    hooks.beforeLock = () => { store.updateTerminal(busy.terminalId!, { epoch: 2 }); };
    expect((await reclaimer.tick(NOW + MINUTE)).reclaimed).toEqual([]);
    hooks.beforeLock = () => { screens.set(busy.terminalId!, `${PROMPT}\n⏺ Running tests…`); };
    expect((await reclaimer.tick(NOW + 5 * MINUTE)).reclaimed).toEqual([]);
    hooks.beforeLock = () => { screens.delete(busy.terminalId!); };
    expect((await reclaimer.tick(NOW + 7 * HOUR)).reclaimed).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('keeps when a CLI was last used across a restart, though tmux marks every pane drawn', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'riffet-reclaim-'));
    try {
      const usageFile = join(directory, 'agent-usage.json');
      const store = new Store(':memory:');
      const before = setup({ idleReclaimMinutes: 360, maxAgentMemoryMb: 0 }, store, usageFile);
      const idle = before.agent({ idleFor: 5 * HOUR });
      await before.reclaimer.tick(NOW);
      await before.reclaimer.stop();

      // The new service's first look: tmux says every window drew just now, the text is what it was.
      const after = setup({ idleReclaimMinutes: 360, maxAgentMemoryMb: 0 }, store, usageFile);
      after.drawn.set(idle.terminalId!, NOW + 2 * HOUR - MINUTE); after.screens.set(idle.terminalId!, PROMPT);
      expect((await after.reclaimer.tick(NOW + 2 * HOUR)).reclaimed).toEqual([idle.id]);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it('stops the CLI of a conversation archived without stopping it', async () => {
    const { agent, store, stopped, disposed, reclaimer } = setup();
    const discarded = agent({ idleFor: 0 });
    store.updateSession(discarded.id, { archivedAt: ago(0), state: 'archived' });

    await reclaimer.tick(NOW);
    expect(disposed).toEqual([discarded.id]);
    expect(stopped).toEqual([discarded.terminalId]);
  });

  it('keeps CLIs within the memory budget by stopping the least recently used ones nothing retains', async () => {
    const { agent, rss, stopped, reclaimer } = setup({ idleReclaimMinutes: 0, maxAgentMemoryMb: 2 * 1024 });
    const oldest = agent({ idleFor: 3 * HOUR });
    const older = agent({ idleFor: 2 * HOUR });
    const newer = agent({ idleFor: HOUR });
    // Used minutes ago: the budget never takes it even when it is over the limit.
    const fresh = agent({ idleFor: 5 * MINUTE });
    for (const session of [oldest, older, newer, fresh]) rss.set(session.id, GIB);
    await reclaimer.tick(NOW);

    expect((await reclaimer.tick(NOW + MINUTE)).reclaimed).toEqual([oldest.id, older.id]);
    expect(stopped).toEqual([oldest.terminalId, older.terminalId]);
    expect(reclaimer.report()).toMatchObject({ memoryBytes: 2 * GIB, memoryLimitBytes: 2 * GIB, idleMinutes: 0 });
  });

  it('reclaims a detached terminal whose tmux pane is already gone instead of sticking as unobserved', async () => {
    const store = new Store(':memory:');
    const project = store.createProject('/tmp/reclaim-missing-pane', 'Reclaim missing pane');
    const session = store.createSession({ projectId: project.id, kind: 'native', mode: 'agent', backendId: 'claude', nativeSessionId: randomUUID() });
    const terminalId = `terminal-${session.id}`;
    store.saveTerminal({ id: terminalId, projectId: project.id, sessionId: session.id, title: 'claude', kind: 'native', state: 'detached', persistent: true, epoch: 1, cols: 80, rows: 24, createdAt: ago(48 * HOUR) });
    store.updateSession(session.id, { terminalId, lastActivityAt: ago(7 * HOUR) });

    const stopped: string[] = [];
    const disposed: string[] = [];
    const reclaimer = new AgentReclaimer({
      store,
      terminal: {
        hasViewer: () => false,
        paneActivity: async () => new Map(),
        paneProcesses: async () => ({ panes: [], muxMissingIds: [terminalId] }),
        paneText: async () => undefined,
        reapStraySessions: async () => [],
        stop: async (id: string) => { stopped.push(id); store.updateTerminal(id, { state: 'exited' }); },
      } as unknown as AgentReclaimDeps['terminal'],
      nativeBackends: {
        catalog: { traits: () => ({ resumesByNativeId: true, resumeNeedsActivity: true }) },
        hasListeners: () => false,
        appServerRuntime: () => undefined,
        status: () => ({ phase: 'offline' }),
        dispose: async (id: string) => { disposed.push(id); },
      } as unknown as AgentReclaimDeps['nativeBackends'],
      runtime: { withDetachedSession: (_id: string, fn: () => Promise<unknown>) => fn() } as unknown as AgentReclaimDeps['runtime'],
      settings: () => ({ idleReclaimMinutes: 360, maxAgentMemoryMb: 0 }),
      log: () => undefined,
      memory: async () => new Map(),
      pressure: async () => 'normal',
    });

    expect((await reclaimer.tick(NOW)).reclaimed).toEqual([session.id]);
    expect(stopped).toEqual([terminalId]);
    expect(disposed).toEqual([session.id]);
  });

  it('passes daemonPid into memory roots, reclaims runaway riffet-mux on resumable idle/subscribed sessions without interrupting active turns, and tracks stale/anomalous daemons', async () => {
    const MIB = 1024 * 1024;
    const expectedHash = 'a'.repeat(64);
    const oldHash = 'b'.repeat(64);
    const store = new Store(':memory:');
    const project = store.createProject('/tmp/reclaim-mux-watchdog', 'Mux watchdog');
    const makeSession = (state?: Session['state']) => {
      const session = store.createSession({ projectId: project.id, kind: 'native', mode: 'agent', backendId: 'claude', nativeSessionId: randomUUID() });
      const terminalId = `terminal-${session.id}`;
      store.saveTerminal({ id: terminalId, projectId: project.id, sessionId: session.id, title: 'claude', kind: 'native', host: 'mux', state: 'running', persistent: true, epoch: 1, cols: 80, rows: 24, createdAt: ago(HOUR) });
      return store.updateSession(session.id, { terminalId, lastActivityAt: ago(5 * MINUTE), ...(state ? { state } : {}) });
    };

    const subscribedRunaway = makeSession();
    const busyRunaway = makeSession('running');
    const staleWarn = makeSession();
    const healthy = makeSession();

    const viewers = new Set<string>([subscribedRunaway.terminalId!]);
    const stopped: string[] = [];
    const disposed: string[] = [];
    const logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
    const seenRoots: Array<ReadonlyMap<string, AgentProcessRoots>> = [];

    let staleWarnRss = TERMINAL_BUDGET.muxRssWarnBytes + 32 * MIB;
    const buildPanes = () => [
      { terminalId: subscribedRunaway.terminalId!, pid: 6102, daemonPid: 6101, buildHash: expectedHash, vtMemoryUsageBytes: 8 * MIB },
      { terminalId: busyRunaway.terminalId!, pid: 6202, daemonPid: 6201, buildHash: expectedHash, vtMemoryUsageBytes: 12 * MIB },
      { terminalId: staleWarn.terminalId!, pid: 6302, daemonPid: 6301, buildHash: oldHash, vtMemoryUsageBytes: 6 * MIB },
      { terminalId: healthy.terminalId!, pid: 6402, daemonPid: 6401, buildHash: expectedHash, vtMemoryUsageBytes: 4 * MIB },
    ].filter(pane => !stopped.includes(pane.terminalId));

    const updateSnapshot = () => {
      processMock.snapshot = makeSnapshot([
        { pid: 6101, ppid: 1, rssBytes: TERMINAL_BUDGET.muxRssCriticalBytes + 64 * MIB },
        { pid: 6102, ppid: 6101, rssBytes: 20 * MIB },
        { pid: 6201, ppid: 1, rssBytes: TERMINAL_BUDGET.muxRssCriticalBytes + 128 * MIB },
        { pid: 6202, ppid: 6201, rssBytes: 30 * MIB },
        { pid: 6301, ppid: 1, rssBytes: staleWarnRss },
        { pid: 6302, ppid: 6301, rssBytes: 25 * MIB },
        { pid: 6401, ppid: 1, rssBytes: 16 * MIB },
        { pid: 6402, ppid: 6401, rssBytes: 20 * MIB },
      ]);
    };

    const reclaimer = new AgentReclaimer({
      store,
      terminal: {
        hasViewer: (id: string) => viewers.has(id),
        paneActivity: async () => new Map(),
        paneProcesses: async () => ({ panes: buildPanes() }),
        paneText: async () => PROMPT,
        reapStraySessions: async () => [],
        stop: async (id: string) => { stopped.push(id); store.updateTerminal(id, { state: 'exited' }); },
      } as unknown as AgentReclaimDeps['terminal'],
      nativeBackends: {
        catalog: { traits: () => ({ resumesByNativeId: true, resumeNeedsActivity: true }) },
        hasListeners: () => false,
        appServerRuntime: () => undefined,
        status: () => ({ phase: 'offline' }),
        dispose: async (id: string) => { disposed.push(id); },
      } as unknown as AgentReclaimDeps['nativeBackends'],
      runtime: { withDetachedSession: (_id: string, fn: () => Promise<unknown>) => fn() } as unknown as AgentReclaimDeps['runtime'],
      settings: () => ({ idleReclaimMinutes: 360, maxAgentMemoryMb: 0 }),
      log: (message, fields) => { logs.push({ message, fields }); },
      memory: async roots => {
        seenRoots.push(new Map(roots));
        return agentMemory(roots, processMock.snapshot);
      },
      pressure: async () => 'normal',
      muxBuildHash: async () => expectedHash,
    });

    try {
      updateSnapshot();
      // Pass 1: subscribedRunaway is reclaimed despite viewer + recent activity + unobserved screen;
      // busyRunaway has active work so it is NOT reclaimed and stays in anomalous; staleWarn is flagged stale + warning.
      const first = await reclaimer.tick(NOW);
      expect(first.reclaimed).toEqual([subscribedRunaway.id]);
      expect(stopped).toEqual([subscribedRunaway.terminalId]);
      expect(disposed).toEqual([subscribedRunaway.id]);

      // Verify daemonPid was threaded into memory roots for every mux terminal.
      expect(seenRoots[0]?.get(subscribedRunaway.id)).toEqual({ panePid: 6102, daemonPid: 6101 });
      expect(seenRoots[0]?.get(busyRunaway.id)).toEqual({ panePid: 6202, daemonPid: 6201 });
      expect(seenRoots[0]?.get(staleWarn.id)).toEqual({ panePid: 6302, daemonPid: 6301 });
      expect(seenRoots[0]?.get(healthy.id)).toEqual({ panePid: 6402, daemonPid: 6401 });

      const report = reclaimer.report()!;
      expect(report.muxDaemons).toEqual({
        count: 3,
        totalRssBytes: (TERMINAL_BUDGET.muxRssCriticalBytes + 128 * MIB) + staleWarnRss + 16 * MIB,
        staleCount: 1,
        anomalous: [
          {
            pid: 6201,
            terminalId: busyRunaway.terminalId!,
            sessionId: busyRunaway.id,
            rssBytes: TERMINAL_BUDGET.muxRssCriticalBytes + 128 * MIB,
            vtMemoryUsageBytes: 12 * MIB,
            stale: false,
            severity: 'critical',
          },
          {
            pid: 6301,
            terminalId: staleWarn.terminalId!,
            sessionId: staleWarn.id,
            rssBytes: staleWarnRss,
            vtMemoryUsageBytes: 6 * MIB,
            stale: true,
            severity: 'warning',
          },
        ],
      });
      expect(logs).toContainEqual(expect.objectContaining({
        message: 'reclaimed runaway riffet-mux daemon',
        fields: expect.objectContaining({ sessionId: subscribedRunaway.id, terminalId: subscribedRunaway.terminalId, pid: 6101 }),
      }));
      expect(logs.filter(entry => entry.message === 'stale riffet-mux daemons running')).toHaveLength(1);
      expect(logs.filter(entry => entry.message === 'riffet-mux memory anomaly')).toHaveLength(3);

      // Pass 2: unchanged RSS & stale PID set should NOT emit duplicate anomaly or stale logs.
      const logsBeforePass2 = logs.length;
      await reclaimer.tick(NOW + 5 * MINUTE);
      expect(logs.slice(logsBeforePass2).filter(entry => entry.message === 'stale riffet-mux daemons running')).toHaveLength(0);
      expect(logs.slice(logsBeforePass2).filter(entry => entry.message === 'riffet-mux memory anomaly')).toHaveLength(0);

      // Pass 3: growing staleWarn by muxRssLogStepBytes re-logs that daemon's anomaly.
      staleWarnRss += TERMINAL_BUDGET.muxRssLogStepBytes;
      updateSnapshot();
      const logsBeforePass3 = logs.length;
      await reclaimer.tick(NOW + 10 * MINUTE);
      expect(logs.slice(logsBeforePass3).filter(entry => entry.message === 'riffet-mux memory anomaly')).toEqual([
        expect.objectContaining({ fields: expect.objectContaining({ pid: 6301, severity: 'warning', rssBytes: staleWarnRss }) }),
      ]);
    } finally {
      processMock.snapshot = undefined;
      store.close();
    }
  });
});

function makeSnapshot(specs: Array<{ pid: number; ppid: number; pgid?: number; rssBytes: number }>, complete = true): ProcessSnapshot {
  const rows = new Map<number, ProcessRow>();
  const children = new Map<number, number[]>();
  const groups = new Map<number, number[]>();
  for (const spec of specs) {
    const pgid = spec.pgid ?? spec.pid;
    rows.set(spec.pid, {
      pid: spec.pid,
      ppid: spec.ppid,
      pgid,
      uid: 1000,
      start: `v1:test:boot:${spec.pid}`,
      startSec: 1,
      name: `proc-${spec.pid}`,
      rssBytes: spec.rssBytes,
      cpuSeconds: 0,
      elapsedSec: 10,
    });
    if (spec.ppid > 0 && spec.ppid !== spec.pid) {
      const list = children.get(spec.ppid);
      if (list) list.push(spec.pid);
      else children.set(spec.ppid, [spec.pid]);
    }
    const members = groups.get(pgid);
    if (members) members.push(spec.pid);
    else groups.set(pgid, [spec.pid]);
  }
  return { rows, children, groups, complete, sampledAt: NOW };
}

describe('agentMemoryBreakdown & agentMemory', () => {
  it('sums exclusive process trees across panes, children, and app-server process groups', () => {
    const table = makeSnapshot([
      { pid: 100, ppid: 1, pgid: 100, rssBytes: 10 * 1024 },
      { pid: 101, ppid: 100, pgid: 100, rssBytes: 20 * 1024 },
      { pid: 102, ppid: 101, pgid: 100, rssBytes: 30 * 1024 },
      { pid: 200, ppid: 1, pgid: 200, rssBytes: 40 * 1024 },
      { pid: 201, ppid: 200, pgid: 200, rssBytes: 50 * 1024 },
    ]);
    const roots = new Map<string, AgentProcessRoots>([
      ['s1', { panePid: 100 }],
      ['s2', { appServerPgid: 200 }],
    ]);
    const breakdown = agentMemoryBreakdown(roots, table);
    expect(breakdown.exclusive.get('s1')).toBe(60 * 1024);
    expect(breakdown.exclusive.get('s2')).toBe(90 * 1024);
    expect(breakdown.sharedBytes).toBe(0);
    expect(breakdown.sharedPids.size).toBe(0);
    expect(breakdown.totalBytes).toBe(150 * 1024);
    expect(agentMemory(roots, table)).toEqual(breakdown.exclusive);
  });

  it('attributes shared app-server groups and shared children once, independent of Map insertion order', () => {
    const table = makeSnapshot([
      { pid: 100, ppid: 1, pgid: 100, rssBytes: 100 },
      { pid: 101, ppid: 100, pgid: 100, rssBytes: 50 },
      { pid: 300, ppid: 1, pgid: 300, rssBytes: 80 },
      // Shared app-server group + child
      { pid: 200, ppid: 1, pgid: 200, rssBytes: 400 },
      { pid: 201, ppid: 200, pgid: 200, rssBytes: 120 },
    ]);
    const orderAB = new Map<string, AgentProcessRoots>([
      ['A', { panePid: 100, appServerPgid: 200 }],
      ['B', { panePid: 300, appServerPgid: 200 }],
    ]);
    const orderBA = new Map<string, AgentProcessRoots>([
      ['B', { panePid: 300, appServerPgid: 200 }],
      ['A', { panePid: 100, appServerPgid: 200 }],
    ]);

    const ab = agentMemoryBreakdown(orderAB, table);
    const ba = agentMemoryBreakdown(orderBA, table);

    expect(ab.exclusive.get('A')).toBe(150);
    expect(ab.exclusive.get('B')).toBe(80);
    expect(ab.sharedBytes).toBe(520);
    expect(ab.totalBytes).toBe(750);
    expect(new Set(ab.sharedPids.get(200))).toEqual(new Set(['A', 'B']));
    expect(new Set(ab.sharedPids.get(201))).toEqual(new Set(['A', 'B']));

    // Reversed Map insertion order yields identical exclusive, sharedBytes, and totalBytes.
    expect(ba.exclusive.get('A')).toBe(150);
    expect(ba.exclusive.get('B')).toBe(80);
    expect(ba.sharedBytes).toBe(520);
    expect(ba.totalBytes).toBe(750);
    expect(agentMemory(orderAB, table).get('A')).toBe(agentMemory(orderBA, table).get('A'));
    expect(agentMemory(orderAB, table).get('B')).toBe(agentMemory(orderBA, table).get('B'));

    // Also test a shared child PID without a shared appServerPgid (one pane nested under another).
    const nested = new Map<string, AgentProcessRoots>([
      ['parent', { panePid: 100 }],
      ['child', { panePid: 101 }],
    ]);
    const nestedBreakdown = agentMemoryBreakdown(nested, table);
    expect(nestedBreakdown.exclusive.get('parent')).toBe(100);
    expect(nestedBreakdown.exclusive.get('child')).toBe(0);
    expect(nestedBreakdown.sharedBytes).toBe(50);
    expect(nestedBreakdown.totalBytes).toBe(150);
    expect(new Set(nestedBreakdown.sharedPids.get(101))).toEqual(new Set(['parent', 'child']));
  });

  it('includes daemonPid RSS without walking daemon siblings and deduplicates overlapping PIDs', () => {
    const table = makeSnapshot([
      { pid: 500, ppid: 1, pgid: 500, rssBytes: 256 * 1024 },
      { pid: 501, ppid: 500, pgid: 501, rssBytes: 100 * 1024 },
      { pid: 502, ppid: 501, pgid: 501, rssBytes: 50 * 1024 },
      // Unrelated sibling under daemonPid must not be pulled in by daemonPid alone.
      { pid: 599, ppid: 500, pgid: 599, rssBytes: 999 * 1024 },
    ]);
    const roots = new Map<string, AgentProcessRoots>([
      ['s1', { panePid: 501, daemonPid: 500 }],
    ]);
    const breakdown = agentMemoryBreakdown(roots, table);
    expect(breakdown.exclusive.get('s1')).toBe((256 + 100 + 50) * 1024);
    expect(breakdown.sharedBytes).toBe(0);
    expect(breakdown.totalBytes).toBe((256 + 100 + 50) * 1024);
    expect(agentMemory(roots, table).get('s1')).toBe((256 + 100 + 50) * 1024);

    // Degenerate overlap where daemonPid === panePid does not double-count or skip pane descendants.
    const overlap = new Map<string, AgentProcessRoots>([
      ['s1', { panePid: 501, daemonPid: 501 }],
    ]);
    expect(agentMemory(overlap, table).get('s1')).toBe((100 + 50) * 1024);
  });

  it('returns empty maps and zero totals when snapshot is undefined or incomplete', () => {
    const roots = new Map<string, AgentProcessRoots>([['s1', { panePid: 100 }]]);
    const partial = makeSnapshot([{ pid: 100, ppid: 1, rssBytes: 1024 }], false);

    for (const table of [undefined, partial]) {
      const breakdown = agentMemoryBreakdown(roots, table);
      expect(breakdown.exclusive.size).toBe(0);
      expect(breakdown.sharedBytes).toBe(0);
      expect(breakdown.sharedPids.size).toBe(0);
      expect(breakdown.totalBytes).toBe(0);
      expect(agentMemory(roots, table).size).toBe(0);
    }
  });

  it.each(['idle', 'turn end'] as const)('restartWhenRested waits for both idle and turn end on headless runtimes (%s first)', async first => {
    const store = new Store(':memory:');
    const project = store.createProject('/tmp/reclaim-headless-restart', 'Headless restart');
    const disposed: string[] = [];
    const liveHeadless = new Set<string>();
    const appServers = new Map<string, { process?: { address: string; pgid: number; lastUsedAt?: number }; starting: boolean; subscribed: boolean }>();

    const idleAppServer = store.createSession({ projectId: project.id, kind: 'native', backendId: 'traex', nativeSessionId: 'thread-idle' });
    appServers.set(idleAppServer.id, { process: { address: 'unix:///tmp/idle.sock', pgid: 4001 }, starting: false, subscribed: true });

    const persistedAppServer = store.createSession({
      projectId: project.id, kind: 'native', backendId: 'codex', nativeSessionId: 'thread-persisted',
      nativeRuntime: { address: 'unix:///tmp/persisted.sock', fingerprint: 'fp-1' },
    });

    const busyAppServer = store.updateSession(
      store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', nativeSessionId: 'thread-busy' }).id,
      { state: 'running' },
    );
    appServers.set(busyAppServer.id, { process: { address: 'unix:///tmp/busy.sock', pgid: 4002 }, starting: false, subscribed: true });
    const run = store.acceptNativeRun(busyAppServer.id, 'send', { text: 'work', attachmentIds: [], context: [] }, { mode: 'agent' });
    seedNativeRun(store, run.id, ['queued'], { delivery: 'observed', nativeTurnId: 'turn', nativeMessageId: 'input' }, { state: 'running' });

    const droidSession = store.createSession({ projectId: project.id, kind: 'native', backendId: 'droid', nativeSessionId: 'droid-session-1' });
    liveHeadless.add(droidSession.id);

    const reclaimer = new AgentReclaimer({
      store,
      terminal: {
        hasViewer: () => false,
        paneActivity: async () => new Map(),
        paneProcesses: async () => ({ panes: [] }),
        reapStraySessions: async () => [],
      } as unknown as AgentReclaimDeps['terminal'],
      nativeBackends: {
        catalog: { traits: () => ({ resumesByNativeId: true }) },
        hasListeners: () => false,
        appServerRuntime: (session: Session) => appServers.get(session.id),
        hasLiveRuntime: (session: Session) => Boolean(appServers.get(session.id)?.process || session.nativeRuntime?.address || liveHeadless.has(session.id)),
        status: () => ({ phase: 'idle' }),
        dispose: async (id: string) => {
          disposed.push(id);
          appServers.delete(id);
          liveHeadless.delete(id);
        },
      } as unknown as AgentReclaimDeps['nativeBackends'],
      runtime: { withDetachedSession: (_id: string, fn: () => Promise<unknown>) => fn() } as unknown as AgentReclaimDeps['runtime'],
      settings: () => ({ idleReclaimMinutes: 360, maxAgentMemoryMb: 0 }),
      log: () => undefined,
    });

    try {
      reclaimer.restartWhenRested(idleAppServer.id);
      reclaimer.restartWhenRested(persistedAppServer.id);
      reclaimer.restartWhenRested(busyAppServer.id);
      reclaimer.restartWhenRested(droidSession.id);

      await vi.waitFor(() => {
        expect(disposed).toContain(idleAppServer.id);
        expect(disposed).toContain(persistedAppServer.id);
        expect(disposed).toContain(droidSession.id);
      });
      expect(disposed).not.toContain(busyAppServer.id);

      // Codex can report idle before the dispatcher records the end of the turn.
      const idle = () => store.updateSession(busyAppServer.id, { state: 'idle' });
      const end = () => store.applyRunEvent(run.id, { type: 'ended', outcome: 'completed', at: Date.now() }, {}, { state: 'completed' });
      if (first === 'idle') idle(); else end();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(disposed).not.toContain(busyAppServer.id);
      if (first === 'idle') end(); else idle();
      await vi.waitFor(() => expect(disposed.filter(id => id === busyAppServer.id)).toHaveLength(1));
    } finally {
      await reclaimer.stop();
      store.close();
    }
  });
});
