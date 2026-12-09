import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { UsageObservation } from '@riffet/plugin-api/kit';
import type { AgentContext, AgentRunRef, AgentSessionView, AgentStatus } from '@riffet/plugin-api/experimental/agent';
import { CursorBackend } from './backend.js';
import { CursorTranscriptSource } from './backend/transcript-source.js';
import { CursorUsageIngest } from './backend/usage.js';
import { chatStorePath } from './native/chat-store.js';
import { CursorLive, type CursorUsageCapture } from './native/live.js';
import { cursorPort } from './host-port.js';
import type { NativeService } from './native/service.js';
import type { WatchMessage } from './native/watch.js';
import { FakeHost } from './testing/fake-host.js';

const session: AgentSessionView = {
  id: 'session-1', projectId: 'project-1', title: 'Conversation', state: 'idle', model: 'gpt-5', mode: 'agent', approval: 'allowlist', terminalId: 'terminal-1',
};
const project = { id: 'project-1', name: 'Project', cwd: '/srv/home/alice/project' };
const context: AgentContext = { session, project, profile: { id: 'default', name: 'Cursor CLI', config: {} } };

/** The backend builds its runtime from the first launch profile; a test hands it one already built. */
function harness(configure: NativeService['configure'] = async (current, patch) => ({ ...current, ...patch })) {
  const nativeConfigure = vi.fn(configure);
  const host = new FakeHost({ sessions: [session], projects: [project] });
  const order: string[] = [];
  const read = host.view.session;
  host.view.session = id => { order.push(`read:${id}`); return read(id); };
  const lock = host.withSessionLock.bind(host);
  host.withSessionLock = async (sessionId, operation) => {
    order.push(`lock:${sessionId}`);
    try { return await lock(sessionId, operation); } finally { order.push('release'); }
  };
  const backend = new CursorBackend({ stateDir: '' });
  Object.assign(backend, { built: { native: { configure: nativeConfigure }, port: cursorPort(host), runtime: {}, profile: {} } });
  return { backend, host, order, nativeConfigure };
}

it('keeps the first Cursor message out of launch arguments', async () => {
  const { backend, host } = harness();
  const profile = { ...context.profile, config: { executable: '/missing/test-cursor' } };
  expect(await backend.capabilities(host, profile)).toMatchObject({ supportsInitialPromptArgs: false });
});

describe('CursorBackend.configure', () => {
  it('holds the session lock across the switch, like the other backends do', async () => {
    const { backend, host, order, nativeConfigure } = harness();
    const result = await backend.configure(host, context, { approval: 'unrestricted' });
    // The lock has to cover reading the row, the restart decision and the record write together.
    expect(order).toEqual(['lock:session-1', 'read:session-1', 'release']);
    expect(nativeConfigure).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ approval: 'unrestricted', terminalId: 'terminal-1' });
  });

  it('re-reads the session inside the lock and lets a refusal propagate', async () => {
    const refused = Object.assign(new Error('Cursor 正在处理这一轮'), { code: 'CLI_BUSY' });
    const { backend, host, order, nativeConfigure } = harness(async () => { throw refused; });
    await expect(backend.configure(host, context, { approval: 'unrestricted' })).rejects.toBe(refused);
    expect(order).toEqual(['lock:session-1', 'read:session-1', 'release']);
    // A backend that swallowed the refusal would leave the caller believing the switch happened.
    expect(nativeConfigure).toHaveBeenCalledWith(session, { approval: 'unrestricted' });
  });
});

describe('CursorBackend.transcriptSource', () => {
  it('wakes the journal reader when the CLI rewrites the step it has not committed yet', () => {
    let listen: ((message: WatchMessage) => void) | undefined;
    const host = new FakeHost({ sessions: [session], projects: [project] });
    const backend = new CursorBackend({ stateDir: '' });
    const native = { subscribe: (_sessionId: string, listener: (message: WatchMessage) => void) => { listen = listener; return () => {}; } };
    Object.assign(backend, { built: { native, port: cursorPort(host), runtime: {}, profile: { configDir: '/tmp/cursor' } } });
    const wake = vi.fn();
    const stop = backend.transcriptSource(host, context).watch!({} as never, wake);
    // The in-flight step lives only in the store until it commits; without this wake the
    // conversation stays empty for as long as the CLI holds it (a long tool call, say).
    listen!({ type: 'draft' });
    expect(wake).toHaveBeenCalledTimes(1);
    // Control news reaches the client on its own; it must not read the transcript again.
    listen!({ type: 'status', status: { phase: 'busy' } });
    expect(wake).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe('CursorBackend.start', () => {
  it('builds the runtime once, as soon as it is registered, and builds no other after it was closed', async () => {
    const host = new FakeHost({ sessions: [session], projects: [project] });
    const backend = new CursorBackend({ stateDir: '' });
    const built = () => (backend as unknown as { built?: unknown }).built;
    expect(built()).toBeUndefined();
    backend.start(host, context.profile);
    const runtime = built();
    expect(runtime).toBeDefined();
    backend.start(host, context.profile);
    expect(built()).toBe(runtime);
    // A call that outlives the activation must not leave a second sweep and hook server behind.
    const closed = new CursorBackend({ stateDir: '' });
    await closed.close();
    expect(() => closed.start(host, context.profile)).toThrow(expect.objectContaining({ code: 'AGENT_BACKEND_CLOSED' }));
    await backend.close();
  });
});

describe('CursorBackend profiles', () => {
  it('runs a gateway profile in a directory of its own and keeps the login profile in the login directory', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'riffet-cursor-profiles-'));
    const loginDir = join(stateDir, 'login');
    mkdirSync(loginDir);
    // Account state stays behind; preferences come along; the gateway's transport is its own.
    writeFileSync(join(loginDir, 'cli-config.json'), JSON.stringify({ permissions: { allow: ['Read'] }, authInfo: { email: 'user@example.com' }, network: { useHttp1ForAgent: false }, selectedModel: 'gpt-5' }));
    vi.stubEnv('RIFFET_CONFIG_DIR', loginDir);
    vi.stubEnv('CURSOR_API_KEY', undefined);
    const host = new FakeHost({ sessions: [session], projects: [project] });
    const backend = new CursorBackend({ stateDir });
    const login = { id: 'default', name: 'Cursor CLI', config: {} };
    const gateway = { id: 'gateway', name: 'Gateway', config: { apiEndpoint: 'https://gateway.example.com', apiKey: 'gateway-key' } };
    try {
      backend.start(host, login);
      const loginSpec = await backend.loginLaunch(host, project, login);
      const gatewaySpec = await backend.loginLaunch(host, project, gateway);
      const gatewayDir = join(stateDir, 'cursor-profiles', 'gateway');
      expect(loginSpec.env?.CURSOR_CONFIG_DIR).toBe(loginDir);
      expect(loginSpec.secretEnv?.CURSOR_API_KEY).toBeUndefined();
      expect(gatewaySpec.env?.CURSOR_CONFIG_DIR).toBe(gatewayDir);
      expect(gatewaySpec.env?.AGENT_CLI_CREDENTIAL_STORE).toBe('memory');
      expect(gatewaySpec.args).toEqual(expect.arrayContaining(['--endpoint', 'https://gateway.example.com', '--agent-endpoint', 'https://gateway.example.com']));
      expect(JSON.parse(readFileSync(join(gatewayDir, 'cli-config.json'), 'utf8'))).toEqual({ permissions: { allow: ['Read'] }, network: { useHttp1ForAgent: true } });
    } finally {
      await backend.close();
      vi.unstubAllEnvs();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe('Cursor durable usage ingestion', () => {
  it('retries storage and late child ownership without transcript subscribers, and never guesses across workspaces', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-cursor-usage-'));
    const configDir = join(dir, 'config');
    const nativeSessionId = 'root-chat';
    const host = new FakeHost({ sessions: [{ ...session, nativeSessionId }], projects: [project] });
    const saved: UsageObservation[] = [];
    let writable = false;
    host.stats.recordObservation = (_sessionId, _runId, value) => {
      if (!writable) return false;
      saved.push(value);
      return true;
    };
    const live = new CursorLive(join(dir, 'cursor-live'));
    live.launchEnv();
    const put = (chat: string, turn: string) => {
      const capture: CursorUsageCapture = {
        v: 1, nativeSessionId: chat, nativeTurnId: turn, requestId: turn,
        startedAt: 1000, endedAt: 2000, requestedModel: 'requested-model',
        rawUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 10 },
      };
      const bytes = JSON.stringify(capture);
      writeFileSync(join(live.usageDir, `${createHash('sha256').update(bytes).digest('hex')}.json`), bytes);
    };
    put(nativeSessionId, 'turn-1');
    put('child-chat', 'turn-2');
    put('foreign-chat', 'turn-3');
    const ingest = new CursorUsageIngest(host, live, configDir);
    try {
      await ingest.drain();
      expect(live.readUsage()).toHaveLength(3);
      writable = true;
      await ingest.drain();
      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({ agentKind: 'main', usage: { inputTokens: 30, outputTokens: 20 }, requestedModel: 'requested-model' });
      expect(saved[0]!.model).toBeUndefined();
      expect(saved[0]!.usage.reasoningTokens).toBeUndefined();
      expect(live.readUsage()).toHaveLength(2);

      const meta = (cwd: string, child: string) => {
        const path = chatStorePath(configDir, cwd, child);
        mkdirSync(dirname(path), { recursive: true });
        const db = new DatabaseSync(path);
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)');
        db.prepare('INSERT INTO meta VALUES (?, ?)').run('0', JSON.stringify({ agentId: child, subagentInfo: { parentAgentId: nativeSessionId, typeName: 'explore' } }));
        db.close();
      };
      meta(project.cwd, 'child-chat');
      meta('/another-workspace', 'foreign-chat');
      await ingest.drain();
      expect(saved).toHaveLength(2);
      expect(saved[1]).toMatchObject({ agentKind: 'subagent', parentNativeSessionId: nativeSessionId, subagentType: 'explore' });
      expect(live.readUsage().map(item => item.observation.nativeSessionId)).toEqual(['foreign-chat']);
    } finally {
      await ingest.close();
      live.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Cursor usageService.subscribeLive', () => {
  it('streams estimated step output tokens with requested or session model and cleans up on unsubscribe', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-cursor-live-usage-'));
    const host = new FakeHost({ sessions: [{ ...session, nativeSessionId: 'chat-live', model: 'fallback-model' }], projects: [project] });
    const backend = new CursorBackend({ stateDir: dir });
    // Drive the watch notification explicitly, after the same atomic rename the CLI tap uses.
    const watchers = new Set<(chatId: string) => void>();
    const watch = vi.spyOn(CursorLive.prototype, 'watch').mockImplementation(listener => {
      watchers.add(listener);
      return () => { watchers.delete(listener); };
    });
    try {
      backend.start(host, context.profile);
      const initialWatchers = watchers.size;
      const events: Array<{ nativeSessionId: string; nativeTurnId: string; stepId: string; model?: string; outputTokens: number; sealed: boolean }> = [];
      const unsubscribe = backend.usageService.subscribeLive(event => events.push(event));
      const liveDir = join(dir, 'cursor-live');
      mkdirSync(liveDir, { recursive: true });
      const writeStep = (text: string, sealed: boolean, requestedModel?: string, run?: string) => {
        const staged = join(liveDir, '.chat-live.tmp');
        writeFileSync(staged, JSON.stringify({
          v: 1, pid: process.pid, turn: 'turn-1', at: new Date().toISOString(),
          ...(run ? { run } : {}),
          ...(requestedModel ? { requestedModel } : {}),
          step: 'req-1:1', sealed, parts: [{ type: 'text', text }],
        }));
        renameSync(staged, join(liveDir, 'chat-live.json'));
        for (const notify of watchers) notify('chat-live');
      };
      writeStep('a'.repeat(40), false, 'gemini-4-hydrogen', 'run-1');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ nativeSessionId: 'chat-live', nativeTurnId: 'run-1', stepId: 'req-1:1', model: 'gemini-4-hydrogen', sealed: false });
      expect(events[0]!.outputTokens).toBeGreaterThan(0);

      writeStep('a'.repeat(40), true);
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({ nativeTurnId: 'turn-1', model: 'fallback-model', sealed: true, outputTokens: events[0]!.outputTokens });

      unsubscribe();
      expect(watchers.size).toBe(initialWatchers);
      writeStep('a'.repeat(120), true, 'gemini-4-hydrogen');
      expect(events).toHaveLength(2);
    } finally {
      watch.mockRestore();
      await backend.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CursorBackend.canReleaseInput', () => {
  const IDLE_SCREEN = [
    'Previous reply finished.',
    '→ Add a follow-up',
    '  Gemini 4 Neon High · 12%       Run Everything',
    '  /srv/home/alice/project · main',
  ].join('\n');

  const runRef: AgentRunRef = {
    id: 'run-1', sessionId: 'session-1', commandId: 'cmd-1', state: 'interrupted',
    delivery: 'uncertain', stage: 'confirmation', nativeSessionId: 'chat-1',
  };

  function setupRelease(options: {
    screen?: string;
    status?: AgentStatus;
    cursor?: string | null;
    liveSealed?: boolean;
    epochDrift?: boolean;
    dialog?: boolean;
    activeSteerTurn?: boolean;
    terminalKind?: 'cursor' | 'shell';
    drainError?: boolean;
  } = {}) {
    const sess: AgentSessionView = { ...session, nativeSessionId: 'chat-1', terminalId: 'terminal-1' };
    const ctx: AgentContext = { ...context, session: sess };
    const host = new FakeHost({ sessions: [sess], projects: [project] });
    let epoch = 1;
    const termView = {
      id: 'terminal-1', projectId: project.id, sessionId: sess.id, title: 'cursor',
      kind: options.terminalKind ?? 'cursor', state: 'running' as const, epoch: 1,
      persistent: true, cols: 100, rows: 30, createdAt: '2026-11-24T00:00:00.000Z',
    };
    host.view.terminal = (id) => id === 'terminal-1' ? { ...termView, epoch } : undefined;
    host.terminals.get = async () => ({
      id: 'terminal-1', state: 'running', epoch: options.epochDrift ? epoch++ : epoch,
    });
    host.terminals.screen = async () => options.screen ?? IDLE_SCREEN;
    if (options.dialog) host.dialogs.current = async () => ({ id: 'dlg-1', kind: 'approval', revision: 1, title: 'Approve', options: [], actions: [], transport: 'terminal' } as never);
    const source = new CursorTranscriptSource({ sessionId: sess.id, chatsDir: () => '/nonexistent', chatId: () => 'chat-1' });
    const closedCursor = JSON.stringify({ v: 1, mapping: 3, from: 0, n: 2, len: 2, digest: '', mapper: {}, turn: { id: 't1', at: '2026-11-24T00:00:00.000Z', ended: true }, recent: ['t1'], placed: {}, children: [] });
    const writer = { cursor: options.cursor === undefined ? closedCursor : options.cursor } as never;
    host.transcript.drain = vi.fn(async () => { if (options.drainError) throw new Error('store busy'); });
    host.transcript.withSource = async (_sid, task) => await task(source, writer);
    const backend = new CursorBackend({ stateDir: '' });
    const status = options.status ?? { phase: 'idle' };
    const liveStep = options.liveSealed === undefined ? undefined : { turn: 't2', at: '2026-11-24T00:00:01.000Z', step: 's1', sealed: options.liveSealed, parts: [] };
    Object.assign(backend, {
      built: {
        native: { status: () => status, refreshStatus: vi.fn(async () => undefined) },
        steering: { activeTurn: () => options.activeSteerTurn ? { nativeSessionId: 'chat-1', turnId: 't2' } : undefined },
        live: { read: () => liveStep },
        port: cursorPort(host),
        runtime: {},
        profile: {},
      },
    });
    return { backend, host, ctx };
  }

  it('allows releasing an uncertain run when Cursor is idle with an empty prompt bar and no open turn', async () => {
    const { backend, host, ctx } = setupRelease();
    expect(await backend.canReleaseInput(host, ctx, runRef)).toBe(true);
  });

  it('refuses release when the prompt bar still holds unsent draft text', async () => {
    const { backend, host, ctx } = setupRelease({
      screen: [
        '→ unsent prompt still sitting in composer',
        '  Gemini 4 Neon High · 12%       Run Everything',
        '  /srv/home/alice/project · main',
      ].join('\n'),
    });
    expect(await backend.canReleaseInput(host, ctx, runRef)).toBe(false);
  });

  it('refuses release when Cursor displays a follow-up queue, busy hint, or subagent subview', async () => {
    const withFollowUps = setupRelease({
      screen: [
        '┌─ follow-ups ──────────────────────────────────────┐',
        '│○ queued message waiting in CLI                    │',
        '│ enter interrupt and send · ↑ select/edit          │',
        '└───────────────────────────────────────────────────┘',
        '→ Add a follow-up',
        '  Gemini 4 Neon High · 12%       Run Everything',
        '  /srv/home/alice/project · main',
      ].join('\n'),
    });
    expect(await withFollowUps.backend.canReleaseInput(withFollowUps.host, withFollowUps.ctx, runRef)).toBe(false);

    const busy = setupRelease({
      screen: [
        '→ Add a follow-up                      ctrl+c to stop',
        '  Gemini 4 Neon High · 12%       Run Everything',
        '  /srv/home/alice/project · main',
      ].join('\n'),
    });
    expect(await busy.backend.canReleaseInput(busy.host, busy.ctx, runRef)).toBe(false);
  });

  it('refuses release when transcript has an open turn, live step is unsealed, dialog is open, terminal drifts, or drain fails', async () => {
    const openCursor = JSON.stringify({ v: 1, mapping: 3, from: 0, n: 1, len: 1, digest: '', mapper: {}, turn: { id: 't2', at: '2026-11-24T00:00:01.000Z' }, recent: ['t2'], placed: {}, children: [] });
    for (const opts of [{ cursor: openCursor }, { cursor: '{"v":999}' }, { liveSealed: false }, { dialog: true }, { epochDrift: true }, { activeSteerTurn: true }, { terminalKind: 'shell' as const }, { drainError: true }]) {
      const { backend, host, ctx } = setupRelease(opts);
      expect(await backend.canReleaseInput(host, ctx, runRef)).toBe(false);
    }
  });

  it('proves canReleaseAfterLaterTurn only for a later distinct completed turn when no browser controls the terminal', async () => {
    const sentAt = Date.parse('2026-11-24T00:00:00.000Z');
    const uncertainRun: AgentRunRef = {
      ...runRef, renderedText: 'original prompt', inputText: 'original prompt', dispatchAt: sentAt,
    };
    const build = (overrides: {
      liveStep?: { turn: string; at: string; step: string; sealed: boolean; prompt?: string };
      turnEndStatus?: string;
      ownerId?: string;
      storeRoot?: string;
    } = {}) => {
      const { backend, host, ctx } = setupRelease();
      const step = overrides.liveStep ?? {
        turn: 'later-turn', at: '2026-11-24T00:05:00.000Z', step: 'step-later', sealed: true, prompt: 'a later prompt', parts: [],
      };
      const built = (backend as unknown as { built: Record<string, unknown> }).built;
      built.live = { read: () => step };
      if (overrides.ownerId) {
        host.terminals.get = async () => ({ id: 'terminal-1', state: 'running', epoch: 1, ownerId: overrides.ownerId });
      }
      const root = 'root-1';
      const closedCursor = JSON.stringify({ v: 1, mapping: 3, from: 0, root, n: 4, len: 4, digest: '', mapper: {}, turn: { id: 'later-turn', at: '2026-11-24T00:05:00.000Z', ended: true }, recent: ['later-turn'], placed: {}, children: [] });
      const writer = { cursor: closedCursor, turnEndStatus: (id: string) => id === 'later-turn' ? (overrides.turnEndStatus ?? 'completed') : undefined } as never;
      const source = new CursorTranscriptSource({ sessionId: ctx.session.id, chatsDir: () => '/nonexistent', chatId: () => 'chat-1' });
      vi.spyOn(source as unknown as { open(): unknown }, 'open').mockImplementation(() => ({
        chatId: 'chat-1',
        meta: () => ({ latestRootBlobId: overrides.storeRoot ?? root }),
        close: () => undefined,
      }));
      host.transcript.withSource = async (_sid, task) => await task(source, writer);
      return { backend, host, ctx };
    };

    const ok = build();
    expect(await ok.backend.canReleaseAfterLaterTurn(ok.host, ok.ctx, uncertainRun)).toBe(true);

    // Multi-step / T7 resent turns omit `prompt` on later live-tap steps, and restarts drop the
    // live-tap file altogether; both still prove a distinct later completed turn from store.db.
    const buildWithStorePrompt = (storePrompt: string, liveStep?: { turn: string; at: string; step: string; sealed: boolean; prompt?: string } | null) => {
      const { backend, host, ctx } = setupRelease();
      const built = (backend as unknown as { built: Record<string, unknown> }).built;
      built.live = { read: () => liveStep === null ? undefined : liveStep };
      const root = 'root-1';
      const closedCursor = JSON.stringify({
        v: 1, mapping: 4, from: 0, root, n: 4, len: 4, digest: '', mapper: {},
        turn: { id: 'later-turn', at: '2026-11-24T00:05:00.000Z', ended: true },
        recent: ['later-turn'], placed: {}, chains: [['later-turn', 'resent-step']], children: [],
      });
      const writer = { cursor: closedCursor, turnEndStatus: (id: string) => id === 'later-turn' ? 'completed' : undefined } as never;
      const source = new CursorTranscriptSource({ sessionId: ctx.session.id, chatsDir: () => '/nonexistent', chatId: () => 'chat-1' });
      vi.spyOn(source as unknown as { open(): unknown }, 'open').mockImplementation(() => ({
        chatId: 'chat-1',
        meta: () => ({ latestRootBlobId: root }),
        snapshot: () => ({ messageIds: ['blob-user'] }),
        reader: {
          readMessage: () => ({
            status: 'ok',
            message: { role: 'user', content: [{ type: 'text', text: `<user_query>\n${storePrompt}\n</user_query>` }], providerOptions: { cursor: { requestId: 'later-turn' } } },
          }),
        },
        close: () => undefined,
      }));
      host.transcript.withSource = async (_sid, task) => await task(source, writer);
      return { backend, host, ctx };
    };
    const resent = buildWithStorePrompt('a later prompt', { turn: 'later-turn', at: '2026-11-24T00:05:00.000Z', step: 'resent-step:3', sealed: true });
    expect(await resent.backend.canReleaseAfterLaterTurn(resent.host, resent.ctx, uncertainRun)).toBe(true);
    const afterRestart = buildWithStorePrompt('a later prompt', null);
    expect(await afterRestart.backend.canReleaseAfterLaterTurn(afterRestart.host, afterRestart.ctx, uncertainRun)).toBe(true);
    const sameInStore = buildWithStorePrompt('original prompt', { turn: 'later-turn', at: '2026-11-24T00:05:00.000Z', step: 'resent-step:3', sealed: true });
    expect(await sameInStore.backend.canReleaseAfterLaterTurn(sameInStore.host, sameInStore.ctx, uncertainRun)).toBe(false);

    // Same prompt text, non-completed later turn, browser-owned terminal, or stale store root must refuse.
    for (const bad of [
      { liveStep: { turn: 'later-turn', at: '2026-11-24T00:05:00.000Z', step: 'step-later', sealed: true, prompt: 'original prompt' } },
      { liveStep: { turn: 'later-turn', at: '2026-11-23T23:59:00.000Z', step: 'step-later', sealed: true, prompt: 'a later prompt' } },
      { turnEndStatus: 'interrupted' },
      { ownerId: 'browser-1' },
      { storeRoot: 'root-2' },
    ]) {
      const h = build(bad);
      expect(await h.backend.canReleaseAfterLaterTurn(h.host, h.ctx, uncertainRun)).toBe(false);
    }

    // While a later distinct turn is actively running with an empty composer and absent follow-up tray,
    // release immediately without waiting for the running turn to finish.
    const BUSY_EMPTY_SCREEN = [
      '  ⠘⠆ Working',
      '  → Add a follow-up                                             ctrl+c to stop',
      '  Gemini 4 Neon High · 12%       Run Everything',
      '  /srv/home/alice/project · main',
    ].join('\n');
    const buildBusy = (opts: {
      screen?: string;
      liveStep?: { turn: string; at: string; step: string; sealed: boolean; prompt?: string };
      storePrompt?: string;
      ownerId?: string;
    } = {}) => {
      const { backend, host, ctx } = setupRelease({
        screen: opts.screen ?? BUSY_EMPTY_SCREEN,
        status: { phase: 'busy', activeTurnId: 'later-turn' },
        activeSteerTurn: false,
      });
      const step = opts.liveStep ?? {
        turn: 'later-turn', at: '2026-11-24T00:05:00.000Z', step: 'later-turn:0', sealed: false, prompt: 'a later prompt', parts: [],
      };
      const built = (backend as unknown as { built: Record<string, unknown> }).built;
      built.live = { read: () => step };
      built.steering = { activeTurn: () => ({ nativeSessionId: 'chat-1', turnId: 'later-turn' }) };
      if (opts.ownerId) {
        host.terminals.get = async () => ({ id: 'terminal-1', state: 'running', epoch: 1, ownerId: opts.ownerId });
      }
      const openCursor = JSON.stringify({
        v: 1, mapping: 4, from: 0, root: 'root-1', n: 4, len: 4, digest: '', mapper: {},
        turn: { id: 'later-turn', at: '2026-11-24T00:05:00.000Z' },
        recent: ['later-turn'], placed: {}, chains: [['later-turn', 'resent-step']], children: [],
      });
      const writer = { cursor: openCursor, turnEndStatus: () => undefined } as never;
      const source = new CursorTranscriptSource({ sessionId: ctx.session.id, chatsDir: () => '/nonexistent', chatId: () => 'chat-1' });
      vi.spyOn(source as unknown as { open(): unknown }, 'open').mockImplementation(() => ({
        chatId: 'chat-1',
        meta: () => ({ latestRootBlobId: 'root-2' }),
        snapshot: () => ({ messageIds: ['blob-user'] }),
        reader: {
          readMessage: () => ({
            status: 'ok',
            message: { role: 'user', content: [{ type: 'text', text: `<user_query>\n${opts.storePrompt ?? 'a later prompt'}\n</user_query>` }], providerOptions: { cursor: { requestId: 'later-turn' } } },
          }),
        },
        close: () => undefined,
      }));
      host.transcript.withSource = async (_sid, task) => await task(source, writer);
      return { backend, host, ctx };
    };
    const busyLive = buildBusy();
    expect(await busyLive.backend.canReleaseAfterLaterTurn(busyLive.host, busyLive.ctx, uncertainRun)).toBe(true);
    const busyResent = buildBusy({ liveStep: { turn: 'later-turn', at: '2026-11-24T00:05:00.000Z', step: 'resent-step:2', sealed: false } });
    expect(await busyResent.backend.canReleaseAfterLaterTurn(busyResent.host, busyResent.ctx, uncertainRun)).toBe(true);
    for (const badBusy of [
      { screen: ['  ⠘⠆ Working', '  → leftover draft', '  Gemini 4 Neon High · 12%       Run Everything', '  /srv/home/alice/project · main'].join('\n') },
      { screen: [' ┌─ follow-ups ───────────────────────────────┐', ' │○ queued item │', ' │ enter steer · ↑ select/edit · esc cancel │', ' └────────────────────────────────────────────┘', '  ⠘⠆ Working', '  → Add a follow-up                                             ctrl+c to stop', '  Gemini 4 Neon High · 12%       Run Everything', '  /srv/home/alice/project · main'].join('\n') },
      { screen: ['  │ clipped table or tray │', '  └───────────────────────┘', '  ⠘⠆ Working', '  → Add a follow-up                                             ctrl+c to stop', '  Gemini 4 Neon High · 12%       Run Everything', '  /srv/home/alice/project · main'].join('\n') },
      { liveStep: { turn: 'later-turn', at: '2026-11-24T00:05:00.000Z', step: 'later-turn:0', sealed: false, prompt: 'original prompt' } },
      { ownerId: 'browser-1' },
    ]) {
      const h = buildBusy(badBusy);
      expect(await h.backend.canReleaseAfterLaterTurn(h.host, h.ctx, uncertainRun)).toBe(false);
    }
  });
});

describe('CursorBackend.stop', () => {
  it('disposes the native watch alongside steering and activity state', () => {
    const host = new FakeHost({ sessions: [session], projects: [project] });
    const backend = new CursorBackend({ stateDir: '' });
    const nativeDispose = vi.fn();
    const steeringDispose = vi.fn();
    Object.assign(backend, { built: { native: { dispose: nativeDispose }, steering: { dispose: steeringDispose } } });
    backend.stop(host, session.id);
    expect(steeringDispose).toHaveBeenCalledWith(session.id);
    expect(nativeDispose).toHaveBeenCalledWith(session.id);
  });
});
