import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Run } from '../../../../../packages/contracts/src/index.js';
import type { CodexAppServerClient } from '../shared/codex-app-server.js';
import type { NativeBackendHost, NativeControlMessage, NativeDispatchBinding } from '../types.js';
import type { RuntimeContext } from '@riffet/plugin-api';
import { CodexBackendAdapter } from './index.js';
import { codexAccountUsage, redeemReset } from './account-usage.js';
import * as codexConfig from './config.js';
import { codexFlavor, traexFlavor } from './flavors.js';
import { fakeProbe, makeHarness, waitFor, hooksOf } from '../../../../../tests/helpers/codex-backend-harness.js';
beforeEach(() => { vi.spyOn(codexConfig, 'probeAppServer').mockResolvedValue(fakeProbe); });
afterEach(() => { vi.restoreAllMocks(); });

describe('prewarm', () => {
  it('hands the warm app-server and its thread to the next new conversation, starting neither again', async () => {
    const h = makeHarness();
    const ask = () => h.adapter.prewarm!(h.host, h.project, h.profile, { approval: 'on-request' }).then(result => result.state);
    expect(await ask()).toBe('preparing');
    await expect.poll(ask).toBe('ready');
    const warm = h.transport!;
    await h.send('cmd-warm');
    expect(h.factoryCalls).toHaveLength(1);
    expect(h.transport).toBe(warm);
    expect(warm.requestParams.filter(request => request.method === 'thread/start')).toHaveLength(1);
    expect(warm.lastParams('turn/start')).toBeDefined();
  });

  it('starts a separate native process for a member when an ordinary thread is warm in the same project', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'riffet-codex-member-warm-'));
    const systemPromptFile = join(dir, 'prompt.md');
    const memoryIndex = join(dir, 'MEMORY.md');
    const h = makeHarness({ onTransport: transport => {
      transport.setSkills([]);
      const request = transport.request.bind(transport);
      vi.spyOn(transport, 'request').mockImplementation((method, ...args) => method === 'skills/extraRoots/set'
        ? Promise.resolve(undefined) : request(method, ...args));
    } });
    try {
      await writeFile(systemPromptFile, 'Member instructions');
      await writeFile(memoryIndex, 'MEMBER_INDEX_FOR_THIS_MODEL');
      await expect.poll(() => h.adapter.prewarm!(h.host, h.project, h.profile, { approval: 'on-request' }).then(result => result.state)).toBe('ready');
      const ordinary = h.transport!;
      h.session.agentMemberId = 'member';
      h.host.standing = { launch: (_project, session) => session?.agentMemberId ? {
        systemPromptFile, memoryDir: dir, mcpConfigFiles: [], pluginDirs: [], protectedFiles: [dir],
        instructionFiles: [memoryIndex], skillsDir: join(dir, 'skills'),
      } : undefined };
      await h.send('cmd-member');
      expect(h.factoryCalls).toHaveLength(2);
      expect(h.factoryCalls[0]?.args).not.toContain('features.memories=false');
      expect(h.factoryCalls[1]?.args).toEqual(expect.arrayContaining([
        'features.memories=false', 'memories.use_memories=false', 'memories.generate_memories=false',
      ]));
      expect(ordinary.lastParams('turn/start')).toBeUndefined();
      expect(h.transport!.lastParams('thread/start')).toMatchObject({
        developerInstructions: expect.stringContaining('MEMBER_INDEX_FOR_THIS_MODEL'),
        config: {
          'features.memories': false, 'memories.use_memories': false, 'memories.generate_memories': false,
        },
      });
    } finally {
      await h.adapter.close(h.host);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('leaves the warm thread to its page for a conversation with another permission', async () => {
    const h = makeHarness();
    await expect.poll(() => h.adapter.prewarm!(h.host, h.project, h.profile, { approval: 'danger-full-access' }).then(result => result.state)).toBe('ready');
    await h.send('cmd-own');
    expect(h.factoryCalls).toHaveLength(2);
  });

  it('awaits and adopts an in-flight warm thread whose MCP signature is already known before thread/start completes', async () => {
    const h = makeHarness();
    const adopted: string[] = [];
    const signature = 'mcp-sig-1';
    h.host.riffetMcp = {
      provisional: () => ({ server: { command: 'node', args: [] }, signature, adopt: (id: string) => { adopted.push(id); }, revoke: () => undefined }),
      signature: () => signature,
    } as unknown as NativeBackendHost['riffetMcp'];
    h.registerEndpoint('unix:///fake-codex-1.sock');
    const gate = h.deferEndpointRequest('unix:///fake-codex-1.sock', 'thread/start');
    try {
      expect((await h.adapter.prewarm!(h.host, h.project, h.profile, { approval: 'on-request' })).state).toBe('preparing');
      await gate.entered;
      const sending = h.send('cmd-in-flight-warm');
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(h.factoryCalls).toHaveLength(1);
      gate.release();
      await sending;
      expect(h.factoryCalls).toHaveLength(1);
      expect(adopted).toEqual([h.session.id]);
    } finally {
      gate.release();
      await h.adapter.close(h.host);
    }
  });
});

describe('turn/start receipts', () => {
  it('emits a deterministic native_input_receipt on turn/start ACK before userMessage echoes, but not on turn/steer', async () => {
    const h = makeHarness();
    const emitted = vi.spyOn(h.host, 'emitEvent');
    const receipts = () => emitted.mock.calls.map(([, event]) => event).filter(event => event.type === 'native_input_receipt');
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      await h.send('cmd-first');
      expect(receipts()).toEqual([expect.objectContaining({
        sessionId: h.session.id,
        runId: 'run-cmd-first',
        nativeTurnId: 'turn-1',
        nativeId: 'native-thread:turn-1:web:cmd-first:user',
        data: expect.objectContaining({ commandId: 'cmd-first', receiptKind: 'turn_start', nativeSessionId: 'native-thread' }),
      })]);
      // Steering the active turn waits for the echoed user item rather than emitting an immediate receipt.
      await h.send('cmd-steer', 'gpt-5-codex', 'on-request', 'Follow up mid-turn');
      expect(receipts()).toHaveLength(1);
    } finally {
      await h.adapter.close(h.host);
    }
  });
});

describe('native runtime attachments', () => {
  it('pins side questions to their original direct connection or exact runtime attachment', async () => {
    const h = makeHarness({ flavor: traexFlavor });
    const original = { hook: 'test.route', id: 'first' };
    const ask = (sourceAttachment: typeof original | null) => h.adapter.streamDiscussion!(h.host, h.profile, {
      sourceSessionId: h.session.id, sourceAttachment, model: '', system: 'snapshot', messages: [{ role: 'user', content: 'question' }],
      signal: new AbortController().signal, idleTimeoutMs: 1000, maxOutputTokens: 100, onDelta: () => {},
    });
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      const binding = h.session.nativeRuntime!;
      const before = h.factoryCalls.length;
      for (const attachment of [undefined, { ...original, id: 'second' }, { ...original, hook: 'test.other' }]) {
        h.session.nativeRuntime = { ...binding, attachment };
        await expect(ask(original)).rejects.toMatchObject({ code: 'DISCUSSION_PROVIDER_UNAVAILABLE' });
      }
      expect(h.factoryCalls).toHaveLength(before);
      // A chat opened before the parent gained a route still spawns directly under its own profile.
      h.factoryErrors.push(new Error('direct process requested'));
      await expect(ask(null)).rejects.toThrow('direct process requested');
      expect(h.factoryCalls.at(-1)!.remoteAddress).toBeUndefined();
      h.session.nativeRuntime = { ...binding, attachment: original };
      h.factoryErrors.push(new Error('observer requested'));
      await expect(ask(original)).rejects.toThrow('observer requested');
      expect(h.factoryCalls.at(-1)!.remoteAddress).toBe(binding.address);
    } finally { await h.adapter.close(h.host); }
  });

  it('keeps one native writer across sidecar actions and recovers its attachment, saved under either field, after a restart', async () => {
    let onChange: (() => void) | undefined;
    let route = 'direct';
    const route_ = {
      id: 'isolated-route', launchEnv: { TRAE_API_BASE_URL: 'http://127.0.0.1:12345/private-capability' },
      control: vi.fn(({ model }: { model?: string }) => ({
        revision: route, notice: { tone: 'neutral' as const, label: { en: route } },
        actions: model === 'gpt-5.6-luna' ? [{ id: 'switch', label: { en: 'Switch' } }] : [],
      })),
      act: vi.fn(async (_input: { action: string; revision: string; model?: string }) => { route = 'relayed'; onChange?.(); }),
      bindNative: vi.fn(async () => undefined), detach: vi.fn(), stop: vi.fn(async () => undefined),
    };
    const hook = {
      backendId: 'traex' as const,
      prepare: vi.fn(async (context: RuntimeContext) => { onChange = context.onChange; return route_; }),
      recover: vi.fn(async (context: RuntimeContext) => { onChange = context.onChange; return route_; }),
    };
    const hooks = hooksOf('acme.route', hook);
    const h = makeHarness({ flavor: traexFlavor, runtimeHooks: hooks, configDir: '/tmp/riffet-runtime-hook-protocol-smoke' });
    h.session.model = 'gpt-5.6-luna';
    let restarted: CodexBackendAdapter | undefined;
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      expect(hook.prepare).toHaveBeenCalledWith(expect.objectContaining({ sessionId: h.session.id, profileConfig: h.profile.config }));
      expect(h.factoryCalls[0]!.env?.TRAE_API_BASE_URL).toBe(route_.launchEnv.TRAE_API_BASE_URL);
      expect(h.session.nativeRuntime).toMatchObject({ attachment: { hook: 'acme.route', id: route_.id } });
      expect(h.adapter.status(h.host, h.session).runtimeControl).toMatchObject({ owner: 'acme.route', revision: 'direct', actions: [{ id: 'switch' }] });
      const requestsBefore = h.transport!.requestParams.length;
      await h.adapter.runtimeAction(h.host, h.session, h.profile, { action: 'switch', revision: 'direct' });
      expect(route_.act).toHaveBeenCalledWith({ action: 'switch', revision: 'direct', model: 'gpt-5.6-luna' });
      expect(h.transport!.requestParams.slice(requestsBefore).some(item => item.method === 'turn/start' || item.method === 'turn/interrupt')).toBe(false);
      expect(h.adapter.status(h.host, h.session).runtimeControl?.revision).toBe('relayed');
      const owner = h.transport;
      const address = h.session.nativeRuntime!.address;
      await h.adapter.close(h.host);
      expect(route_.detach).toHaveBeenCalledOnce();
      expect(route_.stop).not.toHaveBeenCalled();
      expect(owner!.disposed).toBe(false);
      restarted = new CodexBackendAdapter(h.factory, traexFlavor, hooks);
      // A read-only subscription can adopt the loaded owner before any explicit open.
      const unsubscribe = restarted.subscribe(h.host, h.session, h.profile, () => undefined);
      await waitFor(() => restarted!.status(h.host, h.session).connection?.state === 'connected' ? true : undefined);
      unsubscribe();
      expect(hook.prepare).toHaveBeenCalledOnce();
      expect(hook.recover).toHaveBeenCalledWith(expect.objectContaining({ id: route_.id, address }));
      expect(h.session.nativeRuntime).toMatchObject({ attachment: { hook: 'acme.route', id: route_.id } });
      expect(restarted.status(h.host, h.session).runtimeControl?.revision).toBe('relayed');
      await restarted.dispose(h.host, h.session.id);
      expect(route_.stop).toHaveBeenCalledOnce();
    } finally { await h.adapter.close(h.host); await restarted?.close(h.host); }
  });

  it('starts TRAE CLI as launched and never reports a runtime control without a hook', async () => {
    const h = makeHarness({ flavor: traexFlavor });
    const messages: NativeControlMessage[] = [];
    const unsubscribe = h.adapter.subscribe(h.host, h.session, h.profile, message => messages.push(message));
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      expect(h.factoryCalls[0]!.env?.TRAE_API_BASE_URL).toBeUndefined();
      expect(h.session.nativeRuntime).toEqual({ address: h.transport!.remoteAddress, fingerprint: expect.any(String), scopeFingerprint: expect.any(String), profileId: h.profile.id });
      expect(h.adapter.status(h.host, h.session).runtimeControl).toBeUndefined();
      expect(messages.some(message => message.type === 'status' && message.status.runtimeControl)).toBe(false);
      await expect(h.adapter.runtimeAction(h.host, h.session, h.profile, { action: 'switch', revision: '' })).rejects.toMatchObject({ code: 'RUNTIME_CONTROL_UNAVAILABLE' });
    } finally { unsubscribe(); await h.adapter.close(h.host); }
  });

  it('does not claim or create an attachment for a previously running direct native endpoint', async () => {
    const hook = { backendId: 'traex' as const, prepare: vi.fn(), recover: vi.fn() };
    const h = makeHarness({ flavor: traexFlavor, runtimeHooks: hooksOf('acme.route', hook) });
    h.session.nativeSessionId = 'native-thread';
    const owner = h.registerEndpoint('unix:///existing-direct-native');
    owner.setThreadStatus('active');
    h.session.nativeRuntime = { address: owner.remoteAddress, fingerprint: codexConfig.runtimeFingerprintFor(h.project, h.profile, traexFlavor) };
    try {
      await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
      expect(hook.prepare).not.toHaveBeenCalled();
      expect(hook.recover).not.toHaveBeenCalled();
      expect(h.adapter.status(h.host, h.session).runtimeControl).toBeUndefined();
      await expect(h.adapter.runtimeAction(h.host, h.session, h.profile, { action: 'switch', revision: '' })).rejects.toMatchObject({ code: 'RUNTIME_CONTROL_UNAVAILABLE' });
      expect(owner.disposed).toBe(false);
    } finally { await h.adapter.close(h.host); }
  });
});

describe('generic attachments', () => {
  it.each([['Codex', undefined], ['TRAE', traexFlavor]] as const)('%s receives an archive with its original filename and exact bytes', async (_name, flavor) => {
    const h = makeHarness({ flavor });
    const id = randomUUID();
    const data = Buffer.from('UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==', 'base64');
    const storage = await mkdtemp(join(tmpdir(), 'riffet-archive-'));
    const original = join(storage, `${id}.bin`);
    await writeFile(original, data);
    h.host.readAttachment = async () => ({ attachment: { id, name: '项目 资料.zip', mimeType: 'application/zip', size: data.length, path: original }, data });
    let target: string | undefined;
    try {
      await h.adapter.send(h.host, {
        session: h.session, project: h.project, profile: h.profile, commandId: 'archive', runId: 'run-archive',
        input: { text: 'Inspect the archive', attachmentIds: [id], context: [] }, config: { mode: 'code' },
        commitDispatchFence: binding => h.host.commitDispatchFence('run-archive', binding),
      });
      const parts = h.transport!.requestParams.find(entry => entry.method === 'turn/start')!.params.input as Array<{ type: string; text?: string }>;
      expect(parts.some(part => part.type === 'localImage')).toBe(false);
      target = parts.find(part => part.type === 'text')!.text!.split('\n').find(line => line.startsWith('@'))!.slice(1);
      expect(basename(target)).toBe('项目 资料.zip');
      expect(target).toBe(join(storage, 'materialized', id, '项目 资料.zip'));
      expect(await readFile(target)).toEqual(data);
      expect(await readFile(original)).toEqual(data);
    } finally {
      await h.adapter.close(h.host);
      await rm(storage, { recursive: true, force: true });
    }
  });
});

describe('Codex thread goals', () => {
  it('keeps the session goal equal to the thread goal the app-server reports', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const goal = { threadId: 'native-thread', objective: 'Make the parser tests pass', status: 'budgetLimited', tokensUsed: 120_000, timeUsedSeconds: 900, tokenBudget: 100_000, createdAt: 1_793_000_000, updatedAt: 1_793_000_900 };
    h.transport!.emitNativeNotification('thread/goal/updated', { threadId: 'native-thread', turnId: null, goal });
    expect(h.session.goal).toEqual({ objective: 'Make the parser tests pass', status: 'budget_limited', tokensUsed: 120_000, tokenBudget: 100_000, seconds: 900, updatedAt: new Date(1_793_000_900_000).toISOString() });
    h.transport!.emitNativeNotification('thread/goal/updated', { threadId: 'native-thread', goal: { ...goal, status: 'complete' } });
    expect(h.session.goal?.status).toBe('complete');
    // A finished goal steps aside at the next message the user sends.
    h.transport!.emitNativeNotification('item/started', { threadId: 'native-thread', turnId: 'turn-next', item: { type: 'userMessage', id: 'user-next', content: [] } });
    expect(h.session.goal).toBeUndefined();
    h.transport!.emitNativeNotification('thread/goal/updated', { threadId: 'native-thread', goal: { ...goal, status: 'active' } });
    h.transport!.emitNativeNotification('thread/goal/cleared', { threadId: 'native-thread' });
    expect(h.session.goal).toBeUndefined();
    await h.adapter.dispose(h.host, h.session.id);
  });
});

describe('Codex thread names', () => {
  it('upgrades the first-message title to the thread name once, then keeps it', async () => {
    const h = makeHarness();
    Object.assign(h.session, { title: '这个仓库最近在做什么', titleSource: 'prompt' });
    h.host.firstUserMessage = () => '这个仓库最近在做什么';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.emitNativeNotification('thread/name/updated', { threadId: 'native-thread', name: '查看仓库近期动态' });
    expect(h.session).toMatchObject({ title: '查看仓库近期动态', titleSource: 'agent' });
    h.transport!.emitNativeNotification('thread/name/updated', { threadId: 'native-thread', name: '仓库动态' });
    expect(h.session.title).toBe('查看仓库近期动态');
    expect(h.transport!.lastParams('thread/name/set')).toEqual({ threadId: 'native-thread', name: '查看仓库近期动态' });
  });

  it.each([codexFlavor, traexFlavor])('$label waits for a summary after a first-message fallback without echoing it back', async flavor => {
    const h = makeHarness({ flavor });
    const prompt = '话说，riffet 对 cursor 的支持是不是存在比较大的问题，比如这个subagent没能识别出来';
    h.host.firstUserMessage = () => prompt;
    Object.assign(h.session, { title: `${prompt.slice(0, 48)}…`, titleSource: 'prompt' });
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);

    h.transport!.emitNativeNotification('thread/name/updated', { threadId: 'native-thread', name: prompt.slice(0, 36) });
    expect(h.session.titleSource).toBe('prompt');
    expect(h.transport!.lastParams('thread/name/set')).toBeUndefined();

    h.transport!.emitNativeNotification('thread/name/updated', { threadId: 'native-thread', name: '排查 riffet Cursor subagent 识别问题' });
    expect(h.session).toMatchObject({ title: '排查 riffet Cursor subagent 识别问题', titleSource: 'agent' });
    expect(h.transport!.lastParams('thread/name/set')).toBeUndefined();
    await h.adapter.dispose(h.host, h.session.id);
  });

  it.each([
    { prompt: '排查客户端会话标题异常'.repeat(7), prefix: false },
    { prompt: `# ${'排查客户端会话标题异常'.repeat(7)}`, prefix: true },
  ])('does not finalize or echo a raw CLI fallback before normalizing and truncating it ($prefix)', async ({ prompt, prefix }) => {
    const h = makeHarness({ flavor: traexFlavor });
    h.host.firstUserMessage = () => prompt;
    Object.assign(h.session, { title: `${prompt.slice(0, 48)}…`, titleSource: 'prompt' });
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);

    h.transport!.emitNativeNotification('thread/name/updated', { threadId: 'native-thread', name: prefix ? prompt.slice(0, 36) : prompt });
    expect(h.session.titleSource).toBe('prompt');
    expect(h.transport!.lastParams('thread/name/set')).toBeUndefined();
    await h.adapter.dispose(h.host, h.session.id);
  });

  it.each([
    {
      prompt: '话说，riffet 对 cursor 的支持是不是存在比较大的问题，比如这个subagent没能识别出来',
      title: '话说，riffet 对 cursor 的支持是不是存在比较大的问题，比如',
    },
    { prompt: `${'文'.repeat(35)}，继续排查`, title: '文'.repeat(35) },
  ])('does not push a stale generated fallback while a resumed TRAE thread awaits its first-message evidence ($title)', async ({ prompt, title }) => {
    const h = makeHarness({ flavor: traexFlavor });
    Object.assign(h.session, { title, titleSource: 'generated', nativeSessionId: 'native-thread' });
    let firstMessage: string | undefined;
    h.host.firstUserMessage = () => firstMessage;
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    expect(h.transport!.lastParams('thread/name/set')).toBeUndefined();

    firstMessage = prompt;
    h.transport!.emitNativeNotification('thread/name/updated', { threadId: 'native-thread', name: '排查 riffet Cursor subagent 识别问题' });
    expect(h.session).toMatchObject({ title: '排查 riffet Cursor subagent 识别问题', titleSource: 'agent' });
    expect(h.transport!.lastParams('thread/name/set')).toBeUndefined();
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('checks a provider title against the complete first prompt after the title stand-in is clipped', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const prompt = `${'A'.repeat(48)} 请总结这个中文项目`;
    h.transport!.emitNativeNotification('item/started', {
      threadId: 'native-thread', turnId: 'turn-title', startedAtMs: 1,
      item: { type: 'userMessage', id: 'user-title', clientId: 'cmd-title', content: [{ type: 'text', text: prompt }] },
    });
    expect(h.session.title).toBe(`${'A'.repeat(48)}…`);
    expect(h.session.titleSource).toBe('prompt');

    h.transport!.emitNativeNotification('thread/name/updated', { threadId: 'native-thread', name: 'Summarize Chinese project' });

    expect(h.session.title).toBe(`${'A'.repeat(48)}…`);
    expect(h.session.titleSource).toBe('prompt');
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('hands a rename to the running thread, and only when the thread does not have it', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    expect(h.transport!.lastParams('thread/name/set')).toBeUndefined();
    Object.assign(h.session, { title: '我的会话', titleSource: 'user' });
    await h.adapter.rename(h.host, h.session);
    expect(h.transport!.lastParams('thread/name/set')).toEqual({ threadId: 'native-thread', name: '我的会话' });
    const sets = () => h.transport!.requestParams.filter(entry => entry.method === 'thread/name/set').length;
    h.transport!.emitNativeNotification('thread/name/updated', { threadId: 'native-thread', name: '我的会话' });
    await h.adapter.rename(h.host, h.session);
    expect(sets()).toBe(1);
  });
});

describe('backend usage', () => {
  it('reads per-model load, the weekly quota and the daily quota TRAE CLI attaches to its catalog', async () => {
    // TRAE usage spawns its own read-only CLI, so the catalog is on every fresh endpoint.
    const h = makeHarness({ flavor: traexFlavor, models: [
      { id: 'openrouter-4o', model: 'Orange-O55', configName: 'openrouter-4o', displayName: 'Orange-O55', businessMetadata: {
        load: { load_percent: 246 }, is_internal_usage_limit: true,
        internal_usage: { usage_percent: 10, quota_remaining: 270, quota_limit: 300, is_depleted: false, reset_time: 1792339199 },
        internal_daily_quota_key: 'orange',
        internal_daily_usage: { quotaKey: 'orange', quotaLimit: '58', quotaUsed: '32.83379', quotaRemaining: '25.16621', usagePercent: 56.6, isDepleted: false, periodStart: '0', resetTime: '1792339199' },
      } },
      { id: 'Doubao-Seed-2.1-Turbo', model: 'Seed-2.1-Turbo', configName: 'Doubao-Seed-2.1-Turbo', businessMetadata: { load: { load_percent: 35 }, is_internal_usage_limit: false, internal_usage: null } },
      { id: 'gpt-5.2', model: 'GPT-5.2', businessMetadata: { load: null, internal_usage: null } },
    ] });
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    const usage = await h.adapter.usage(h.host, h.project, h.profile, h.session);
    expect(usage.account).toBeUndefined();
    const orange = {
      loadPercent: 246,
      quota: { usedPercent: 10, windowMinutes: 10080, resetsAt: new Date(1792339199 * 1000).toISOString(), remaining: 270, limit: 300 },
      quotaLimited: true,
      dailyQuotaKey: 'orange',
      dailyQuota: { usedPercent: 57, windowMinutes: 1440, resetsAt: new Date(1792339199 * 1000).toISOString(), remaining: 25.16621, limit: 58 },
    };
    expect(usage.models).toEqual({
      'Orange-O55': orange,
      // Older cached catalogs and saved sessions still spell this model by its gateway id.
      'openrouter-4o': orange,
      'Seed-2.1-Turbo': { loadPercent: 35, quotaLimited: false },
      'Doubao-Seed-2.1-Turbo': { loadPercent: 35, quotaLimited: false },
    });
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('binds daily counters by key and keeps canonical TRAE selectors from being rewritten by aliases', async () => {
    const h = makeHarness({ flavor: traexFlavor, models: [
      // The metadata counter names a different binding, so only the keyed RPC read may fill it.
      { id: 'gpt-6.1-sol', model: 'GPT-6.1-Sol', businessMetadata: {
        is_internal_usage_limit: false, internal_daily_quota_key: 'gpt_6_1',
        // A global/stale weekly counter must not meter a model that explicitly opts out.
        internal_usage: { usage_percent: 100, quota_remaining: 0, quota_limit: 300, is_depleted: true },
        internal_daily_usage: { quotaKey: 'other', quotaLimit: '10', quotaRemaining: '4', usagePercent: 60 },
      } },
      // This entry's alias happens to equal another entry's current selector.
      { id: 'alias-owner', model: 'shared', configName: 'canonical-other', businessMetadata: { load: { load_percent: 10 } } },
      { id: 'canonical-other', model: 'canonical-other', businessMetadata: null },
      // Without a declared key, metadata must not bind a daily counter.
      { id: 'no-key', model: 'no-key', businessMetadata: { internal_daily_usage: { quotaKey: 'gpt_6_1', quotaLimit: '10', quotaRemaining: '4', usagePercent: 60 } } },
      { id: 'weekly', model: 'weekly', businessMetadata: { is_internal_usage_limit: true, internal_usage: {} } },
    ], internalUsage: {
      dailyUsage: [{ quotaKey: 'gpt_6_1', quotaLimit: '58', quotaRemaining: '25.16621', usagePercent: 56.6, isDepleted: false, periodStart: '0', resetTime: '1792339199' }],
      usage: { usage_percent: 56.6, quota_remaining: 25.16621, quota_limit: 58.8 },
    } });
    h.session.model = 'alias-owner[context=max,effort=high]';
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    expect(h.transport!.lastParams('thread/start')?.model).toBe('shared');
    expect(h.transport!.lastParams('thread/start')?.config).toMatchObject({ model_backend_variant: 'max', model_reasoning_effort: 'high' });
    const requested = { model: h.session.model, mode: 'code', approval: 'on-request' };
    let fence: NativeDispatchBinding | undefined;
    await h.adapter.send(h.host, {
      session: h.session, project: h.project, profile: h.profile,
      commandId: 'alias-turn', runId: 'run-alias-turn', config: requested,
      input: { text: 'Inspect this project', attachmentIds: [], context: [] },
      commitDispatchFence: binding => { fence = binding; return {} as Run; },
    });
    expect(h.transport!.lastParams('turn/start')?.model).toBe('shared');
    expect(h.transport!.lastParams('turn/start')?.modelBackendVariant).toBe('max');
    expect(fence?.resolvedConfig?.model).toBe('shared[context=max,effort=high]');
    expect(requested.model).toBe('alias-owner[context=max,effort=high]');
    // This fixture has no installed executable; version gating has its own protocol cases.
    const capabilities = await h.adapter.capabilities(h.host, h.profile);
    vi.spyOn(h.adapter, 'capabilities').mockResolvedValueOnce({ ...capabilities, supportsSteer: true });
    let steerFence: NativeDispatchBinding | undefined;
    await h.adapter.steer(h.host, {
      session: h.session, project: h.project, profile: h.profile,
      commandId: 'alias-steer', runId: 'run-alias-steer', config: requested,
      input: { text: 'Keep the same model', attachmentIds: [], context: [] },
      target: { nativeSessionId: 'native-thread', turnId: 'turn-1' },
      commitDispatchFence: binding => { steerFence = binding; return {} as Run; },
    });
    expect(steerFence?.resolvedConfig?.model).toBe('shared[context=max,effort=high]');
    h.transport!.finishTurn('turn-1', 'completed');
    await h.send('canonical-turn', 'canonical-other');
    expect(h.transport!.lastParams('turn/start')?.model).toBe('canonical-other');

    const usage = await h.adapter.usage(h.host, h.project, h.profile, h.session);
    expect(usage.models['GPT-6.1-Sol']).toEqual({
      quotaLimited: false, dailyQuotaKey: 'gpt_6_1',
      dailyQuota: { usedPercent: 57, windowMinutes: 1440, resetsAt: new Date(1792339199 * 1000).toISOString(), remaining: 25.16621, limit: 58 },
    });
    expect(usage.models).toEqual({
      'GPT-6.1-Sol': usage.models['GPT-6.1-Sol'],
      'gpt-6.1-sol': usage.models['GPT-6.1-Sol'],
      shared: { loadPercent: 10 },
      'alias-owner': { loadPercent: 10 },
      weekly: { quotaLimited: true, quota: { usedPercent: 57, windowMinutes: 10080, remaining: 25, limit: 58 } },
    });
    await h.adapter.dispose(h.host, h.session.id);
  });

  it('rechecks a reset against the same login and exact card and never retries an uncertain write', async () => {
    const card = { id: 'test-card', status: 'available', resetType: 'codexRateLimits', expiresAt: null };
    const first = { ...card, id: 'earlier', expiresAt: 4_000_000_000 };
    const limits = { accountId: 'test-account', rateLimitResetCredits: { availableCount: 2, credits: [card, first] } };
    const action = codexAccountUsage(limits).accountAction!;
    expect(action.ref).toBeTruthy();
    expect(codexAccountUsage({ ...limits, accountId: undefined }).accountAction).toBeUndefined();
    expect(codexAccountUsage({ ...limits, rateLimitResetCredits: { availableCount: 2, credits: [first] } }).accountAction).toBeUndefined();
    const request = vi.fn().mockResolvedValueOnce({ ...limits, accountId: 'other' })
      .mockResolvedValueOnce({ ...limits, rateLimitResetCredits: { availableCount: 1, credits: [card] } })
      .mockResolvedValueOnce(limits).mockResolvedValueOnce(limits).mockRejectedValueOnce(new Error('reply lost'));
    const fake = { request } as unknown as CodexAppServerClient;
    for (const current of [true, true, false]) expect(await redeemReset(fake, action, () => current)).toBe('changed');
    expect(request.mock.calls.every(([method]) => method === 'account/rateLimits/read')).toBe(true);
    expect(await redeemReset(fake, action, () => true)).toBe('unknown');
    expect(request).toHaveBeenCalledTimes(5);
    expect(request).toHaveBeenLastCalledWith('account/rateLimitResetCredit/consume', {
      creditId: first.id, idempotencyKey: expect.any(String),
    });
    const retry = codexAccountUsage(limits).accountAction!;
    expect(retry.ref).not.toBe(action.ref);
    request.mockResolvedValueOnce(limits).mockResolvedValueOnce({ outcome: 'alreadyRedeemed' });
    expect(await redeemReset(fake, retry, () => true)).toBe('applied');
    expect(request.mock.calls[6]).toEqual(request.mock.calls[4]);
  });

  it('reads the Codex account plan, windows and credits', async () => {
    const h = makeHarness();
    await h.adapter.openOrResume(h.host, h.session, h.project, h.profile);
    h.transport!.setRateLimits({ rateLimits: {
      planType: 'pro', primary: { usedPercent: 2, windowDurationMins: 10080, resetsAt: 1792297071 }, secondary: null,
      credits: { hasCredits: true, unlimited: false, balance: '62497.7488560000' }, rateLimitReachedType: null, spendControlReached: false,
    }, accountId: 'private-id', rateLimitsByLimitId: {
      codex: { primary: { usedPercent: 2 } },
      other: { limitName: 'Shared', secondary: { usedPercent: 17, windowDurationMins: 300 } },
    }, rateLimitResetCredits: {
      availableCount: 3, credits: [{ id: 'private-key', title: 'Reset', status: 'available', grantedAt: 1792297071, expiresAt: null }],
    } });
    const usage = await h.adapter.usage(h.host, h.project, h.profile, h.session);
    expect(usage.account).toEqual({ plan: 'pro', windows: [{ usedPercent: 2, windowMinutes: 10080, resetsAt: new Date(1792297071 * 1000).toISOString() }], credits: { balance: 62497.748856 } });
    expect(usage.models).toEqual({});
    expect(usage.accountDetails).toMatchObject({
      groups: [{ id: 'other', name: 'Shared', windows: [{ usedPercent: 17, windowMinutes: 300 }] }],
      resetCredits: { availableCount: 3, credits: [{ status: 'available', expiresAt: null, title: 'Reset' }] },
    });
    expect(JSON.stringify(usage)).not.toContain('private-');
    h.transport!.setRateLimits({ rateLimits: { credits: { balance: null } }, rateLimitResetCredits: { availableCount: 2, credits: null } });
    const countOnly = await h.adapter.usage(h.host, h.project, h.profile, h.session);
    expect(countOnly.accountDetails?.resetCredits).toEqual({ availableCount: 2 });
    expect(countOnly.account?.credits?.balance).toBeUndefined();
    h.transport!.setRateLimits(undefined);
    await expect(h.adapter.usage(h.host, h.project, h.profile, h.session)).rejects.toMatchObject({ code: 'MODEL_USAGE_UNAVAILABLE' });
    const keyed = { ...h.profile, config: { ...h.profile.config, apiKey: 'test' } };
    expect((await h.adapter.usage(h.host, h.project, keyed, h.session)).accountDetails).toBeUndefined();
    await h.adapter.dispose(h.host, h.session.id);
  });
});
