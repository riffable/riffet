import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ModelInfo, NativeInteraction, NativeRunConfig, NativeSlashItem, Run, Session } from '../../../../packages/contracts/src/index.js';
import type { Store } from '../store.js';
import type { NativeBackendDriver, NativeBackendProfileConfig as ProfileConfig } from './types.js';
import { BackendCatalog } from './catalog.js';
import { NativeBackendService, type NativeBackendServiceOptions } from './service.js';
import { auxiliaryEndpoint, listAuxiliaryModels } from '../auxiliary/models.js';
import { provideModelSources } from './shared/model-source.js';

afterEach(() => provideModelSources(() => []));

/**
 * One rule, pinned here: a queued message is delivered under the settings in effect when it starts,
 * not under the snapshot it was accepted with.
 *
 * DSH's own agent layer resolves a message's model when its step is assembled (`followup()` queues
 * the prompt, `installModelSelection` reads the live selection), so a switch made while a message
 * waited governs it. The run keeps what was accepted as `config`; what it was really delivered with
 * is what the fence records as `resolvedConfig`.
 */

const project = { id: 'project-a', cwd: '/srv/home/me/project', name: 'project' };

function session(patch: Partial<Session> = {}): Session {
  return {
    id: 'session-a', projectId: 'project-a', kind: 'native', backendId: 'dsh',
    state: 'idle', title: 'conversation', tags: [], mode: 'agent', model: 'old-model', approval: 'allowlist',
    ...patch,
  } as Session;
}

function run(config: NativeRunConfig): Run {
  return {
    id: 'run-a', sessionId: 'session-a', commandId: 'command-a', prompt: 'queued while the settings changed',
    state: 'queued', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    native: {
      input: { text: 'queued while the settings changed', attachmentIds: [], context: [] },
      config, fingerprint: 'fingerprint-a', delivery: 'queued', attempt: 0,
    },
  } as unknown as Run;
}

const services: NativeBackendService[] = [];
afterEach(async () => { for (const service of services.splice(0)) await service.closeAll().catch(() => undefined); });

function harness(profiles?: NativeBackendServiceOptions['profiles']) {
  let current = session();
  let currentRun = run({ model: 'old-model', mode: 'agent', approval: 'allowlist' });
  const delivered: NativeRunConfig[] = [];
  const publishedSessions: Session[] = [];
  const driver = {
    id: 'dsh',
    label: 'Test backend',
    profiles: () => [{ id: 'local', backendId: 'dsh', name: 'Local', isDefault: true, config: {} }] as ProfileConfig[],
    capabilities: () => ({
      backendId: 'dsh', label: 'Test backend', modes: [], permissions: [], interactionTransport: 'protocol',
      supportsResume: true, supportsInterrupt: true, supportsHistory: true,
      supportsModelSelection: true, supportsModeSelection: false, supportsPermissionSelection: false,
    }),
    status: () => ({ phase: 'idle' as const }),
    subscribe: () => () => undefined,
    snapshot: async () => ({ events: [], status: { phase: 'idle' as const } }),
    send: async (_host: unknown, request: { config: NativeRunConfig }) => { delivered.push(request.config); },
  } as unknown as NativeBackendDriver;
  const store = {
    getSession: () => current,
    updateSession: (_id: string, patch: Partial<Session>) => (current = { ...current, ...patch }),
    bumpConfig: (_id: string, patch: Partial<Session>) => (current = { ...current, ...patch, configRevision: (current.configRevision ?? 0) + 1 }),
    appendEvent: (_id: string, type: string, data: { session?: Session }) => { if (type === 'session' && data.session) publishedSessions.push(data.session); },
    listTerminals: () => [],
    getProject: () => project,
    getRun: () => currentRun,
    onRunChanged: () => () => undefined, isDeliveringNativeRun: () => false,
    annotateNativeRun: (_id: string, patch: Partial<Run['native']>) =>
      (currentRun = { ...currentRun, native: { ...currentRun.native!, ...patch } }),
    transaction: <T>(operation: () => T): T => operation(),
    applyRunEvent: (_id: string, _event: unknown, nativePatch: Record<string, unknown>, runPatch: Partial<Run> = {}) => {
      currentRun = { ...currentRun, ...runPatch, native: { ...currentRun.native!, ...nativePatch } } as Run;
      return currentRun;
    },
  } as unknown as Store;
  const service = new NativeBackendService({
    store,
    profiles,
    workspace: {} as never,
    terminal: {} as never,
    runtime: { withSession: async <T>(_id: string, operation: () => Promise<T> | T) => await operation() } as never,
    registry: { require: () => driver, list: () => [driver] } as never,
  });
  services.push(service);
  return { service, driver, delivered, publishedSessions, accepted: () => currentRun, setRun: (value: Run) => { currentRun = value; }, switchTo: (patch: Partial<Session>) => { current = { ...current, ...patch }; } };
}

it('shares the picker installation scan without evicting the default availability probe', async () => {
  const { service, driver } = harness();
  const profiles: ProfileConfig[] = Array.from({ length: 40 }, (_, index) => ({
    id: String(index), backendId: 'dsh', name: String(index), isDefault: index === 0, config: {},
  }));
  driver.profiles = () => profiles;
  const probe = vi.fn(async () => ({ available: false, cliMissing: true }));
  driver.available = probe;

  await service.catalog.listBackends();
  expect(probe).toHaveBeenCalledTimes(1);
  const readPicker = () => service.catalog.listBackends({ installation: 'cached' });
  const [entries] = await Promise.all([readPicker(), readPicker()]);
  expect(entries[0]?.cliMissing).toBe(true);
  await readPicker();
  await service.catalog.listBackends();
  expect(probe).toHaveBeenCalledTimes(profiles.length);
});

it('bounds a hanging driver availability probe instead of stalling listBackends', async () => {
  vi.useFakeTimers();
  try {
    const { service, driver } = harness();
    driver.available = () => new Promise(() => undefined);
    const pending = service.catalog.listBackends({ installation: 'cached', staleOk: true });
    await vi.advanceTimersByTimeAsync(8_000);
    const entries = await pending;
    expect(entries).toHaveLength(1);
    expect(entries[0]?.available).toBe(false);
    expect(entries[0]?.reason).toContain('timed out');
  } finally {
    vi.useRealTimers();
  }
});

describe('NativeBackendService.models', () => {
  it('uses saved model settings for a bound session without replacing its launch credentials', async () => {
    const apiEndpoint = 'https://gateway.example/v1';
    let saved = { apiEndpoint, apiKey: 'launch-key', enabledModels: ['old-model'], modelContextWindows: {} };
    const h = harness({ get: () => ({ profiles: [] }), getConfig: () => saved });
    const current = h.service.host.getSession('session-a');
    h.driver.available = async () => ({ available: true });
    h.driver.configure = async (_host, _session, profile, patch) => {
      if (patch.model === 'manual') expect(profile.config).toMatchObject({ apiKey: 'launch-key', modelContextWindows: { manual: 1048576 } });
      return { ...patch, nativeSessionId: 'native' };
    };
    await h.service.configure(current, { model: 'old-model' });
    saved = { apiEndpoint, apiKey: 'replacement-key', enabledModels: ['manual'], modelContextWindows: { manual: 1048576 } };
    h.service.refreshProfile('dsh', 'local');
    h.driver.listModels = async () => [];
    const entry = await h.service.catalog.entry('dsh', project as never, undefined, current);
    expect(entry.reason).toBeUndefined();
    expect(entry.models.map(item => item.value)).toEqual(['manual', 'old-model']);
    expect(await h.service.models(current)).toEqual(entry.models);
    const updated = await h.service.configure(current, { model: 'manual' });

    // Reusing a profile id for another endpoint must not advertise its models on the old connection.
    saved = { ...saved, apiEndpoint: 'https://other.example/v1', enabledModels: ['other-only'] };
    h.service.refreshProfile('dsh', 'local');
    const pinned = await h.service.catalog.entry('dsh', project as never, undefined, updated);
    expect(pinned.models.map(item => item.value)).toEqual(['manual']);
    expect(await h.service.models(updated)).toEqual(pinned.models);
  });

  it('preserves provider capabilities for a parameterized current model without adding a duplicate', async () => {
    const h = harness();
    const model = 'opensource/deepseek_v4_1_flash';
    const selected = `${model}[effort=xhigh,context=1m]`;
    const declared: ModelInfo = {
      value: model, name: 'DeepSeek V4.1 Flash', contextWindow: 1048576,
      configOptions: [{ id: 'context', name: 'Context', type: 'select', currentValue: '1m', options: [{ value: 'default', name: 'Default' }, { value: '1m', name: '1M' }] }],
    };
    h.driver.profiles = () => [{ id: 'local', backendId: 'dsh', name: 'Local', isDefault: true, config: { enabledModels: [model, 'manual-model'] } }];
    h.driver.listModels = async () => [declared];
    const current = session({ model: selected });
    h.switchTo({ model: selected });
    expect(await h.service.models(current)).toEqual([declared, { value: 'manual-model', name: 'manual-model', configOptions: [] }]);
    expect(current.model).toBe(selected);
  });

  it('resolves provider aliases for enabled and current models without rewriting the session selection', async () => {
    const h = harness();
    const declared: ModelInfo = { value: 'Orange-O55', name: 'Orange-O55', aliases: ['openrouter-4o'], configOptions: [] };
    h.driver.profiles = () => [{ id: 'local', backendId: 'dsh', name: 'Local', isDefault: true, config: { enabledModels: ['openrouter-4o[effort=high]', 'manual-model'] } }];
    h.driver.listModels = async () => [declared];
    const current = session({ model: 'openrouter-4o[context=max]' });
    h.switchTo({ model: current.model });
    expect(await h.service.models(current)).toEqual([declared, { value: 'manual-model', name: 'manual-model', configOptions: [] }]);
    expect(current.model).toBe('openrouter-4o[context=max]');
  });
});

describe('NativeBackendService.configure', () => {
  it('does not advance the submission revision for repeated intent, while still applying pending runtime settings', async () => {
    const h = harness();
    h.switchTo({ model: 'selected-model', configRevision: 7 });
    let applied = 'old-model';
    const applications: string[] = [];
    h.driver.configure = async (_host, _session, _profile, patch) => {
      if (patch.model && patch.model !== applied) { applied = patch.model; applications.push(applied); }
      return patch;
    };
    for (const model of ['selected-model', 'selected-model']) {
      expect((await h.service.configure(h.service.host.getSession('session-a'), { model })).configRevision).toBe(7);
    }
    expect(applications).toEqual(['selected-model']);
    expect((await h.service.configure(h.service.host.getSession('session-a'), { model: 'new-model' })).configRevision).toBe(8);
    expect((await h.service.configure(h.service.host.getSession('session-a'), { model: 'new-model' })).configRevision).toBe(8);
    expect(applications).toEqual(['selected-model', 'new-model']);
    const stale = h.service.host.getSession('session-a');
    h.switchTo({ model: 'interleaved-model', configRevision: 9 });
    expect((await h.service.configure(stale, { model: 'new-model' })).configRevision).toBe(10);
  });

  // Moving to another provider keeps the native session only where both keep it in the same place.
  it('moves a conversation to a provider sharing its store, and refuses one that does not', async () => {
    const h = harness();
    h.switchTo({ backendProfileId: 'a', configRevision: 3, model: 'claude-opus-5-5[effort=high]' });
    h.driver.profiles = () => [
      { id: 'a', backendId: 'dsh', name: 'A', isDefault: true, config: { store: 'shared' } },
      { id: 'b', backendId: 'dsh', name: 'B', config: { store: 'shared' } },
      { id: 'c', backendId: 'dsh', name: 'C', config: { store: 'elsewhere' } },
    ] as ProfileConfig[];
    h.driver.continuationKey = profile => String(profile.config.store);
    const launchedOn: string[] = [];
    h.driver.configure = async (_host, _session, profile, patch) => { launchedOn.push(profile.id); return patch; };

    await expect(h.service.configure(h.service.host.getSession('session-a'), { backendProfileId: 'c', model: 'claude-opus-5-5' })).rejects.toMatchObject({ code: 'NATIVE_PROFILE_SWITCH_UNSUPPORTED' });
    // The transcript goes on within its model line, never to another one.
    await expect(h.service.configure(h.service.host.getSession('session-a'), { backendProfileId: 'b', model: 'opensource/deepseek_v4_1_flash' })).rejects.toMatchObject({ code: 'NATIVE_PROFILE_SWITCH_MODEL' });
    expect(launchedOn).toEqual([]);

    const moved = await h.service.configure(h.service.host.getSession('session-a'), { backendProfileId: 'b', model: 'claude-haiku-5-5' });
    expect(launchedOn).toEqual(['b']);
    expect(moved).toMatchObject({ backendProfileId: 'b', model: 'claude-haiku-5-5', configRevision: 4 });
  });

  it('offers and accepts only protocol-compatible providers within a shared store', async () => {
    const h = harness();
    h.switchTo({ backendProfileId: 'a', model: 'gpt-6-astra', nativeRuntime: { address: 'unix:///writer-a', fingerprint: 'writer-a', profileId: 'a' } });
    h.driver.profiles = () => ['a', 'b', 'c'].map(id => ({ id, backendId: 'dsh', name: id, isDefault: id === 'a', config: { store: 'shared' } }));
    h.driver.continuationKey = profile => String(profile.config.store);
    h.driver.canContinueProfile = (from, to, session) => from.id === 'a' && to.id === 'b' && session.nativeRuntime?.profileId === 'a';
    h.driver.available = async () => ({ available: true });
    const listed: string[] = [];
    h.driver.listModels = async (_host, _project, profile) => {
      listed.push(profile.id);
      return [{ value: 'gpt-6-astra', name: 'GPT', configOptions: [] }];
    };
    const applied: string[] = [];
    h.driver.configure = async (_host, _session, profile, patch) => { applied.push(profile.id); return patch; };
    const current = h.service.host.getSession('session-a');
    const catalog = await h.service.catalog.entry('dsh', project as never, undefined, current);
    expect(catalog.continuations?.map(item => item.profile.id)).toEqual(['b']);
    expect(listed).toEqual(['a', 'b']);
    await expect(h.service.configure(current, { backendProfileId: 'c', model: 'gpt-6-astra' })).rejects.toMatchObject({ code: 'NATIVE_PROFILE_SWITCH_UNSUPPORTED' });
    expect(applied).toEqual([]);
    expect((await h.service.configure(current, { backendProfileId: 'b', model: 'gpt-6-astra' })).backendProfileId).toBe('b');
    expect(applied).toEqual(['b']);
  });

  it('notifies deferred work after the target and revision are published, including repeated intent', async () => {
    const h = harness();
    h.switchTo({ backendProfileId: 'a', model: 'gpt-6-astra', configRevision: 3 });
    h.driver.profiles = () => ['a', 'b'].map(id => ({ id, backendId: 'dsh', name: id, isDefault: id === 'a', config: { store: 'shared' } }));
    h.driver.continuationKey = profile => String(profile.config.store);
    h.driver.configure = async (_host, _session, _profile, patch) => patch;
    const notices: Session[] = [];
    h.driver.afterConfigure = (host, saved, profile) => {
      expect(saved).toBe(host.getSession(saved.id));
      expect(saved).toMatchObject({ backendProfileId: profile.id, model: 'gpt-6-sol', configRevision: 4 });
      expect(h.publishedSessions.at(-1)).toBe(saved);
      notices.push(saved);
      // The request still succeeded if scheduling fails after its configuration was committed.
      if (notices.length === 2) throw new Error('scheduler unavailable');
    };
    const first = await h.service.configure(h.service.host.getSession('session-a'), { backendProfileId: 'b', model: 'gpt-6-sol' });
    const repeated = await h.service.configure(h.service.host.getSession('session-a'), { backendProfileId: 'b', model: 'gpt-6-sol' });
    expect(repeated).toBe(first);
    expect(notices).toEqual([first, repeated]);
    expect(h.publishedSessions).toEqual([first]);
  });

  it('allows cross-family continuations and CLI-owned source catalog/usage when declared by traits', async () => {
    const h = harness();
    Object.defineProperty(h.driver, 'traits', {
      value: { consumesProtocols: ['trae-gateway'], modelSourceCatalogFromCli: true, crossFamilyProfileContinuation: true },
    });
    provideModelSources(() => [{
      id: 'trae-overseas',
      label: 'TRAE Overseas',
      protocols: ['trae-gateway'],
      resolve: () => ({ endpoints: { 'trae-gateway': { baseUrl: 'https://overseas.example', headers: { 'x-ide-function': 'custom_fn' } } } }),
      catalog: async () => { throw new Error('plugin catalog should not be called'); },
    }]);
    try {
      h.switchTo({ backendProfileId: 'a', model: 'deepseek-v4.1-flash', configRevision: 1 });
      h.driver.profiles = () => [
        { id: 'a', backendId: 'dsh', name: 'Domestic', isDefault: true, config: { store: 'shared' } },
        { id: 'b', backendId: 'dsh', name: 'Overseas', config: { store: 'shared', modelSource: 'trae-overseas' } },
      ];
      h.driver.continuationKey = profile => String(profile.config.store);
      h.driver.available = async () => ({ available: true });
      h.driver.listModels = async (_host, _project, profile) => profile.config.modelSource === 'trae-overseas'
        ? [{ value: 'gpt-6-sol', name: 'GPT-6-Sol', configOptions: [] }, { value: 'seed-evolving', name: 'Seed', configOptions: [] }]
        : [{ value: 'deepseek-v4.1-flash', name: 'DeepSeek', configOptions: [] }];
      h.driver.usage = async (_host, _project, profile) => ({
        account: { plan: String(profile.config.modelSource ?? 'domestic'), windows: [] },
        models: {},
        fetchedAt: '2026-12-07T00:00:00Z',
      });
      h.driver.configure = async (_host, _session, _profile, patch) => patch;

      const current = h.service.host.getSession('session-a');
      const catalog = await h.service.catalog.entry('dsh', project as never, undefined, current);
      expect(catalog.continuations?.map(item => ({ id: item.profile.id, models: item.models.map(m => m.value) }))).toEqual([
        { id: 'b', models: ['gpt-6-sol', 'seed-evolving'] },
      ]);
      const moved = await h.service.configure(current, { backendProfileId: 'b', model: 'gpt-6-sol' });
      expect(moved).toMatchObject({ backendProfileId: 'b', model: 'gpt-6-sol', configRevision: 2 });

      const probed = await h.service.catalog.probeModels('dsh', { modelSource: 'trae-overseas' });
      expect(probed.map(m => m.value)).toEqual(['gpt-6-sol', 'seed-evolving']);
      expect((await h.service.catalog.capabilitiesFor('dsh', 'b')).supportsUsage).toBe(true);
      const usage = await h.service.catalog.usage('dsh', project as never, 'b');
      expect(usage?.account?.plan).toBe('trae-overseas');
    } finally {
      provideModelSources(() => []);
    }
  });
});

describe('NativeBackendService controls after a pending provider is deleted', () => {
  it('keeps the existing writer controllable and allows cancellation while new sends still reject the missing target', async () => {
    const h = harness();
    h.switchTo({
      backendProfileId: 'b', model: 'gpt-6-astra', nativeSessionId: 'thread-a', configPending: true,
      nativeRuntime: { address: 'unix:///writer-a', fingerprint: 'writer-a', profileId: 'a' },
    });
    h.driver.profiles = () => [{ id: 'a', backendId: 'dsh', name: 'A', isDefault: true, config: {} }];
    const routed: string[] = [];
    const checkRoute = (method: string, current: Session, profile: ProfileConfig) => {
      expect(current.backendProfileId).toBe('a');
      expect(profile.id).toBe('a');
      // Codex's status/control paths can resolve the profile again through the host.
      expect(h.service.host.getProfile?.(current).id).toBe('a');
      routed.push(method);
    };
    const approval: NativeInteraction = {
      id: 'approval-a', revision: '1', transport: 'protocol', kind: 'permission', title: 'Approve', options: [], actions: [],
    };
    h.driver.status = (_host, current, profile) => {
      checkRoute('status', current, profile);
      return { phase: 'busy', activeTurn: { nativeSessionId: 'thread-a', turnId: 'turn-a' } };
    };
    h.driver.interrupt = async (_host, current, profile, options) => {
      checkRoute('interrupt', current, profile);
      options?.beforeWrite?.();
    };
    h.driver.interaction = async (_host, current, profile) => { checkRoute('interaction', current, profile); return approval; };
    h.driver.respond = async (_host, current, profile) => { checkRoute('respond', current, profile); return { status: 'completed' }; };
    h.driver.extendInteraction = async (_host, current, profile) => { checkRoute('extend', current, profile); return approval; };
    h.driver.stopActivity = async (_host, current, profile) => {
      checkRoute('stopActivity', current, profile);
      return { id: 'background-a', kind: 'background_task', status: 'stopping', title: 'Task' };
    };
    h.driver.runtimeAction = async (_host, current, profile) => { checkRoute('runtimeAction', current, profile); };
    h.driver.available = async () => ({ available: true });
    h.driver.listModels = async (_host, _project, profile) => {
      expect(profile.id).toBe('a');
      return [{ value: 'gpt-6-astra', name: 'GPT', configOptions: [] }];
    };
    const current = h.service.host.getSession('session-a');
    expect(h.service.status(current.id).phase).toBe('busy');
    await h.service.interrupt(current.id, { expectedStop: { requestId: 'stop-a', nativeSessionId: 'thread-a', turnId: 'turn-a' } });
    expect(await h.service.interaction(current)).toBe(approval);
    expect(await h.service.respondInteraction(current, { interactionId: approval.id, revision: '1', requestId: 'answer-a', action: 'approve' })).toEqual({ status: 'completed' });
    expect(await h.service.extendInteraction(current, approval.id)).toBe(approval);
    expect((await h.service.stopActivity(current, 'background-a')).status).toBe('stopping');
    await h.service.runtimeAction(current.id, { action: 'control-a', revision: '1' });
    expect((await h.service.capabilities(current)).supportsModelSelection).toBe(true);
    const catalog = await h.service.catalog.entry('dsh', project as never, 'b', current);
    expect(catalog.models).toEqual([]);
    expect(catalog.continuations).toMatchObject([{ profile: { id: 'a' }, models: [{ value: 'gpt-6-astra' }] }]);
    expect(h.service.host.getSession(current.id)).toMatchObject({ backendProfileId: 'b', configPending: true });
    const accepted = h.accepted();
    await expect(h.service.sendRun(current, accepted, () => accepted)).rejects.toMatchObject({ code: 'NATIVE_PROFILE_NOT_FOUND' });
    expect(h.delivered).toEqual([]);
    await expect(h.service.configure(current, { model: 'gpt-6-astra' })).rejects.toMatchObject({ code: 'NATIVE_PROFILE_NOT_FOUND' });
    await expect(h.service.configure(current, { backendProfileId: 'b', model: 'gpt-6-astra' })).rejects.toMatchObject({ code: 'NATIVE_PROFILE_NOT_FOUND' });
    h.driver.configure = async (host, _session, profile, patch) => {
      expect(profile.id).toBe('a');
      host.updateSession(current.id, { configPending: false });
      return patch;
    };
    expect(await h.service.configure(current, { backendProfileId: 'a', model: 'gpt-6-astra' })).toMatchObject({ backendProfileId: 'a', configPending: false });
    expect(routed).toEqual(expect.arrayContaining(['interrupt', 'interaction', 'respond', 'extend', 'stopActivity', 'runtimeAction', 'status']));
  });

  it.each([
    { backendProfileId: 'a', configPending: false, actual: 'a' },
    { backendProfileId: 'b', configPending: true, actual: 'a' },
    { backendProfileId: 'b', configPending: false, actual: 'a' },
  ])('keeps deleted actual providers unavailable ($backendProfileId, pending $configPending)', async ({ backendProfileId, configPending, actual }) => {
    const h = harness();
    h.switchTo({ backendProfileId, configPending, nativeRuntime: { address: 'unix:///writer-a', fingerprint: 'writer-a', profileId: actual } });
    h.driver.profiles = () => [{ id: 'other', backendId: 'dsh', name: 'Other', isDefault: true, config: {} }];
    h.driver.interrupt = async () => { throw new Error('must not reach a deleted writer'); };
    await expect(h.service.interrupt('session-a')).rejects.toMatchObject({ code: 'NATIVE_PROFILE_NOT_FOUND' });
    await expect(h.service.configure(h.service.host.getSession('session-a'), { backendProfileId: 'a' })).rejects.toMatchObject({ code: 'NATIVE_PROFILE_NOT_FOUND' });
  });
});

describe('NativeBackendService.slashCatalog', () => {
  function catalogService(
    slashItems?: (host: unknown, proj: unknown, profile: unknown, sess?: { id: string; agentMemberId?: string }) => Promise<NativeSlashItem[]>,
    options: { startsNewTopic?: boolean; newTopic?: (sessionId: string, text: string) => boolean; compactCommand?: string } = {},
  ) {
    const driver = {
      id: 'claude',
      label: 'Test backend',
      ...(options.startsNewTopic ? { traits: { startsNewTopic: true } } : {}),
      profiles: () => [{ id: 'local', backendId: 'claude', name: 'Local', isDefault: true, config: {} }] as ProfileConfig[],
      capabilities: () => ({
        backendId: 'claude', label: 'Test backend', modes: [], permissions: [], interactionTransport: 'terminal',
        supportsResume: true, supportsInterrupt: true, supportsHistory: true,
        supportsModelSelection: false, supportsModeSelection: false, supportsPermissionSelection: false,
        slashCommands: [{ name: '/model', description: 'static', result: 'terminal' }, { name: 'permissions' }],
        inlineSkills: true,
        ...(options.compactCommand ? { compactCommand: options.compactCommand } : {}),
      }),
      ...(slashItems ? { slashItems } : {}),
    } as unknown as NativeBackendDriver;
    const service = new NativeBackendService({
      store: { onRunChanged: () => () => undefined } as never, workspace: {} as never, terminal: {} as never,
      runtime: { withSession: async <T>(_id: string, operation: () => Promise<T> | T) => await operation() } as never,
      registry: { require: () => driver } as never,
      ...(options.newTopic ? { standing: { launch: () => undefined, newTopic: options.newTopic } } : {}),
    });
    services.push(service);
    return service;
  }

  it('lists built-ins first, lets a discovered entry describe a built-in, and caches the discovery', async () => {
    let calls = 0;
    const service = catalogService(async () => {
      calls += 1;
      return [{ name: 'model', kind: 'command', description: 'discovered' }, { name: 'dataviz', kind: 'skill' }, { name: 'dataviz', kind: 'skill', description: 'shadowed' }];
    });
    const catalog = await service.catalog.slashCatalog('claude', project as never);
    expect(catalog).toEqual({
      inlineSkills: true,
      items: [{ name: 'permissions', kind: 'command' }, { name: 'model', kind: 'command', description: 'discovered', result: 'terminal' }, { name: 'dataviz', kind: 'skill' }],
    });
    await service.catalog.slashCatalog('claude', project as never);
    expect(calls).toBe(1);
  });

  it('answers with the built-ins and a reason when discovery fails', async () => {
    const service = catalogService(async () => { throw new Error('probe failed'); });
    expect(await service.catalog.slashCatalog('claude', project as never)).toEqual({
      inlineSkills: true,
      reason: 'probe failed',
      items: [{ name: 'model', description: 'static', kind: 'command', result: 'terminal' }, { name: 'permissions', kind: 'command' }],
    });
  });

  it('prepends /new for standing sessions via host.standing.newTopic and caches slash discovery per member', async () => {
    const service = catalogService(
      async (_host, _proj, _profile, sess) => sess?.agentMemberId
        ? [{ name: `member-${sess.agentMemberId}`, kind: 'skill' }]
        : [{ name: 'project-skill', kind: 'skill' }, { name: 'model', kind: 'skill' }],
      { startsNewTopic: true, newTopic: (id, text) => id === 'member-main' && text === '/new' },
    );
    const regular = await service.catalog.slashCatalog('claude', project as never, undefined, session({ id: 'regular' }));
    expect(regular.items.map(item => item.name)).toEqual(['permissions', 'project-skill', 'model']);
    expect(regular.items.at(-1)).toEqual({ name: 'model', kind: 'skill' });

    const memberSession = { ...session({ id: 'member-main' }), agentMemberId: 'pm' };
    const member = await service.catalog.slashCatalog('claude', project as never, undefined, memberSession);
    expect(member.items.map(item => item.name)).toEqual(['new', 'model', 'permissions', 'member-pm']);
    expect(member.items[0]).toMatchObject({ name: 'new', kind: 'command' });
  });

  it('routes compression to the conversation unless a skill owns the name', async () => {
    const target = async (name: string, items: NativeSlashItem[]) => {
      const service = catalogService(async () => items, { compactCommand: name });
      const catalog = await service.catalog.slashCatalog('claude', project as never);
      return catalog.items.filter(item => item.name === name);
    };
    expect(await target('compact', [])).toEqual([{ name: 'compact', kind: 'command', result: 'conversation' }]);
    expect(await target('summarize', [{ name: 'summarize', kind: 'command' }])).toMatchObject([{ result: 'conversation' }]);
    const skill = { name: 'compact', kind: 'skill' } as const;
    expect(await target('compact', [skill])).toEqual([skill]);
  });
});

describe('NativeBackendService.sendRun', () => {
  it('delivers a queued message under the settings in effect now, not the ones it was accepted with', async () => {
    const { service, delivered, switchTo } = harness();
    const accepted = run({ model: 'old-model', mode: 'agent', approval: 'allowlist' });
    switchTo({ model: 'new-model', approval: 'never', configRevision: 1 });

    await service.sendRun(session({ model: 'new-model', approval: 'never', configRevision: 1 }), accepted, () => accepted);

    expect(delivered).toEqual([{ model: 'new-model', mode: 'agent', approval: 'never' }]);
    // The accepted snapshot stays untouched: it is the record of what the user submitted under.
    expect(accepted.native!.config).toEqual({ model: 'old-model', mode: 'agent', approval: 'allowlist' });
  });

  it('omits what the session does not name instead of resurrecting the accepted value', async () => {
    const { service, delivered } = harness();
    const accepted = run({ model: 'old-model', mode: 'agent', approval: 'allowlist' });

    // A session with neither a model nor an approval (a backend that resolves both itself) must not
    // inherit the accepted snapshot: `resolvedConfig` would then claim a route nobody asked for.
    await service.sendRun(session({ model: undefined, approval: undefined }), accepted, () => accepted);

    expect(delivered).toEqual([{ mode: 'agent' }]);
  });
});

/**
 * The fence is the last thing before a provider is touched. It used to refuse a run whose accepted
 * revision no longer matched the conversation; under the settings-in-effect rule it must instead let
 * the delivery through and record what the provider is really receiving.
 */
describe('NativeBackendService.commitDispatchFence', () => {
  it('revokes the right to reset terminal input if the message is cancelled during preparation', async () => {
    const h = harness();
    const run = h.accepted();
    run.native!.replaceInput = true;
    h.driver.send = async (_host, request) => {
      expect(request.replaceInput).toBe(true);
      request.beforeWrite!();
      h.setRun({ ...run, state: 'cancelled', native: { ...run.native!, delivery: 'cancelled' } });
      expect(() => request.beforeWrite!()).toThrow(expect.objectContaining({ code: 'RUN_CANCELLED' }));
    };
    await h.service.sendRun(session(), run, () => { throw new Error('Unexpected submission'); });
  });

  it('records the submission intent before Enter and rejects a stale attempt after rebinding', async () => {
    const h = harness();
    h.driver.send = async (_host, request) => {
      expect(request.replaceInput).toBeUndefined();
      request.commitDispatchFence({ terminalId: 'terminal' });
      request.onInputProgress!('pasted');
      expect(h.accepted().native?.stage).toBe('pasted');
      request.onInputProgress!('submitting');
      expect(h.accepted().native?.stage).toBe('submitting');
      h.switchTo({ terminalId: 'replacement' });
      expect(() => request.onInputProgress!('submitting')).toThrow(expect.objectContaining({ code: 'TERMINAL_INTERACTION_STALE' }));
    };
    const current = session({ terminalId: 'terminal' });
    h.switchTo(current);
    await h.service.sendRun(current, h.accepted(), binding => h.service.commitDispatchFence('run-a', binding));
  });

  it('lets a message whose settings moved in the queue through, and records what was delivered', () => {
    const { service, switchTo, accepted } = harness();
    switchTo({ model: 'new-model', approval: 'never', configRevision: 3 });

    const fenced = service.commitDispatchFence('run-a', {
      backendId: 'dsh',
      resolvedConfig: { model: 'new-model', mode: 'agent', approval: 'never' },
      nativeInputBoundary: JSON.stringify({ v: 1, leafId: 'native-leaf', lastEntryId: 'native-tail' }),
    });

    expect(fenced.native?.delivery).toBe('dispatching');
    expect(fenced.native?.resolvedConfig).toEqual({ model: 'new-model', mode: 'agent', approval: 'never' });
    expect(accepted().native?.nativeInputBoundary).toBe(JSON.stringify({ v: 1, leafId: 'native-leaf', lastEntryId: 'native-tail' }));
    // What the user submitted under is still on the run, untouched by the delivery.
    expect(fenced.native?.config).toEqual(accepted().native?.config);
  });
});


describe('NativeBackendService steer boundary', () => {
  function instruction() {
    const value = run({ mode: 'agent', model: 'original-model' });
    value.native = { ...value.native!, intent: 'steer', nativeSessionId: 'thread-1', nativeTurnId: 'turn-1', delivery: 'preparing' };
    return value;
  }

  it('dispatches to the explicit method with the immutable target and original configuration', async () => {
    const h = harness();
    const capabilities = h.driver.capabilities.bind(h.driver);
    h.driver.capabilities = async (host, profile) => ({ ...await capabilities(host, profile), supportsSteer: true });
    const accepted = instruction();
    let delivered: unknown;
    h.driver.steer = async (_host, request) => { delivered = request; };
    h.switchTo({ nativeSessionId: 'thread-1', model: 'next-model' });
    const current = session({ nativeSessionId: 'thread-1', model: 'next-model' });
    expect(await h.service.supportsSteer(current)).toBe(true);
    await h.service.steerRun(current, accepted, () => accepted);
    expect(delivered).toMatchObject({ target: { nativeSessionId: 'thread-1', turnId: 'turn-1' }, config: { mode: 'agent', model: 'original-model' } });
    expect(h.delivered).toHaveLength(0);
  });

  it('never rebinds a durable steer target at the external write fence', () => {
    const h = harness();
    const accepted = instruction(); h.setRun(accepted);
    h.switchTo({ nativeSessionId: 'thread-1' });
    expect(() => h.service.commitDispatchFence(accepted.id, { nativeSessionId: 'thread-1', nativeTurnId: 'turn-2' })).toThrow(expect.objectContaining({ code: 'STEER_TARGET_CHANGED' }));
    expect(h.accepted().native!.delivery).toBe('preparing');
    const fenced = h.service.commitDispatchFence(accepted.id, { nativeSessionId: 'thread-1', nativeTurnId: 'turn-1', ownerRunId: 'owner', resolvedConfig: { model: 'original-model', mode: 'agent' } });
    expect(fenced.native).toMatchObject({ delivery: 'dispatching', nativeSessionId: 'thread-1', nativeTurnId: 'turn-1', ownerRunId: 'owner', resolvedConfig: { model: 'original-model' } });
  });
});


it('keeps global model, usage and skill queries separate from project caches without opening a session', async () => {
  const {service,driver}=harness();
  const scopes:unknown[]=[];
  driver.available=async()=>({available:true});
  driver.listModels=async(_host,context)=>{scopes.push(context);return [{value:context?'project-model':'global-model',name:'Model',configOptions:[]}];};
  driver.usage=async(_host,context)=>({models:{},fetchedAt:context?'project':'global'});
  driver.slashItems=async(_host,context)=>[{name:context?'project-skill':'global-skill',kind:'skill'}];
  driver.openOrResume=async()=>{throw new Error('A management query must not open a session');};
  expect((await service.catalog.entry('dsh',undefined)).models[0]?.value).toBe('global-model');
  expect((await service.catalog.entry('dsh',project as never)).models[0]?.value).toBe('project-model');
  expect((await service.catalog.entry('dsh',undefined)).models[0]?.value).toBe('global-model');
  expect(scopes).toEqual([undefined,project]);
  expect((await service.catalog.usage('dsh',undefined))?.fetchedAt).toBe('global');
  expect((await service.catalog.usage('dsh',project as never))?.fetchedAt).toBe('project');
  expect((await service.catalog.slashCatalog('dsh',undefined)).items[0]?.name).toBe('global-skill');
  expect((await service.catalog.slashCatalog('dsh',project as never)).items[0]?.name).toBe('project-skill');
});

it('probes extensions with the session and caches each member and public chat separately in one cwd', async () => {
  const { service, driver } = harness();
  const loaded = vi.fn(async (_host: unknown, _project: unknown, _profile: unknown, current?: Session) => ({
    mcp: [], skills: [{ name: current?.origin?.channel?.chatId ?? current?.agentMemberId ?? 'regular' }],
  }));
  Object.assign(driver, { extensions: { loaded } });
  const read = async (current?: Session) => (await service.catalog.loadedExtensions('dsh', project as never, 'local', current)).skills[0]?.name;
  const group = (chatId: string) => session({
    id: chatId, agentMemberId: 'writer',
    origin: { kind: 'channel', channel: { kind: 'feishu', account: 'bot', chatId, audience: 'public' } },
  });
  const sessions = [undefined, session(), session({ agentMemberId: 'writer' }), session({ agentMemberId: 'editor' }), group('a'), group('b')];
  expect(await Promise.all(sessions.map(read))).toEqual(['regular', 'regular', 'writer', 'editor', 'a', 'b']);
  expect(await read(group('a'))).toBe('a');
  expect(loaded).toHaveBeenCalledTimes(5);
});

it('keeps session MCP observations out of the project launch cache, including an empty live list', async () => {
  const { service, driver } = harness();
  const loaded = vi.fn(async () => ({ mcp: [{ name: 'configured' }], skills: [] }));
  const sessionMcp = vi.fn().mockResolvedValueOnce([{ name: 'live', state: 'loaded' }]).mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('offline'));
  Object.assign(driver, { extensions: { loaded, sessionMcp } });
  const read = (current?: Session) => service.catalog.loadedExtensions('dsh', project as never, 'local', current);
  expect((await read(session())).runtimeMcp).toEqual([{ name: 'live', state: 'loaded' }]);
  expect(loaded).not.toHaveBeenCalled();
  const launch = await service.catalog.loadedExtensions('dsh', project as never, 'local', session(), 'launch');
  expect(sessionMcp).toHaveBeenCalledOnce();
  expect(launch.runtimeMcp).toBeUndefined();
  expect(launch.mcp).toEqual([{ name: 'configured' }]);
  expect((await read(session({ id: 'other' }))).runtimeMcp).toEqual([]);
  expect(await read(session())).toEqual(launch);
  expect(loaded).toHaveBeenCalledOnce();
});

it('shares a seat only inside its plugin and drops late or anonymous readings on account changes', async () => {
  const { service, driver } = harness();
  let seat: string | undefined = 'one';
  const ids = ['first', 'second', 'unrelated'];
  driver.profiles = () => ids.map(id => ({ id, backendId: 'dsh', name: id, config: { modelSource: id } }));
  const usage = vi.fn(async () => ({ models: {}, fetchedAt: 'current' }));
  let secondSeat: string | undefined;
  const sources = ids.map(id => ({ id, label: id, resolve: () => ({}), catalog: async () => [], usage, usageKey: () => id === 'second' ? secondSeat ?? seat : seat }));
  provideModelSources(() => sources, undefined, undefined, {
    owner: id => id === 'unrelated' ? 'other' : 'first-party',
    declaration: () => undefined, savedConfig: (_, id) => ({ modelSource: id }),
    currentEndpoint: () => undefined, backendProtocols: () => [], serverPorts: () => [],
  });
  const read = (id: string) => service.catalog.usage('dsh', undefined, id);
  await Promise.all(ids.map(read));
  expect(usage).toHaveBeenCalledTimes(2);
  seat = 'two';
  usage.mockImplementationOnce(async () => { seat = 'three'; return { models: {}, fetchedAt: 'stale' }; });
  await expect(read('second')).rejects.toMatchObject({ code: 'NATIVE_PROFILE_CHANGED' });
  expect((await read('first'))?.fetchedAt).toBe('current');
  seat = undefined;
  await read('first');
  await read('first');
  expect(usage).toHaveBeenCalledTimes(6);
  seat = 'shared';
  usage.mockImplementationOnce(async () => { secondSeat = 'switched'; return { models: {}, fetchedAt: 'shared' }; });
  const [first, second] = await Promise.allSettled([read('first'), read('second')]);
  expect(first).toMatchObject({ status: 'fulfilled', value: { fetchedAt: 'shared' } });
  expect(second).toMatchObject({ status: 'rejected', reason: { code: 'NATIVE_PROFILE_CHANGED' } });
  expect(usage).toHaveBeenCalledTimes(7);
});

it('reads quota from the selected model source with isolated credentials and no CLI account fallback', async () => {
  const { service, driver } = harness();
  const calls: unknown[] = [];
  const first = { modelSource: 'fixture-source', apiEndpoint: 'https://gateway.example', apiKey: 'first-key' };
  const second = { ...first, apiKey: 'second-key' };
  driver.profiles = () => [
    { id: 'first', backendId: 'dsh', name: 'First', config: first },
    { id: 'second', backendId: 'dsh', name: 'Second', config: second },
  ];
  const provider = {
    id: 'fixture-source', label: 'Fixture', resolve: () => ({}), catalog: async () => [],
    usage: async (overrides: unknown) => { calls.push(overrides); return { models: {}, fetchedAt: `read-${calls.length}` }; },
  };
  provideModelSources(() => [provider]);
  // The backend itself need not implement usage (Claude is one such consumer).
  expect(driver.usage).toBeUndefined();
  expect((await service.catalog.capabilitiesFor('dsh', 'first')).supportsUsage).toBe(true);
  expect(calls).toHaveLength(0);
  const [a, b] = await Promise.all([
    service.catalog.usage('dsh', undefined, 'first'), service.catalog.usage('dsh', undefined, 'first'),
  ]);
  expect(a).toEqual(b);
  expect((await service.catalog.usage('dsh', undefined, 'second'))?.fetchedAt).toBe('read-2');
  expect(calls).toEqual([
    { apiEndpoint: first.apiEndpoint, apiKey: first.apiKey },
    { apiEndpoint: second.apiEndpoint, apiKey: second.apiKey },
  ]);
  service.catalog.invalidateModelCatalogs();
  expect((await service.catalog.usage('dsh', undefined, 'first'))?.fetchedAt).toBe('read-3');
  driver.usage = async () => { throw new Error('The CLI login belongs to a different account'); };
  provideModelSources(() => [{ ...provider, usage: undefined }]);
  service.catalog.invalidateModelCatalogs();
  expect((await service.catalog.capabilitiesFor('dsh', 'first')).supportsUsage).toBe(false);
  expect(await service.catalog.usage('dsh', undefined, 'first')).toBeUndefined();
  provideModelSources(() => []);
  expect(await service.catalog.usage('dsh', undefined, 'first')).toBeUndefined();
});

it('serves fresh quota immediately and lets waiting callers join a stale revalidation', async () => {
  const { service, driver } = harness();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  const first = { models: {}, fetchedAt: 'first' };
  const second = { models: {}, fetchedAt: 'second' };
  const third = { models: {}, fetchedAt: 'third' };
  let finishRead!: (usage: typeof second) => void;
  const pending = new Promise<typeof second>((resolve) => { finishRead = resolve; });
  const upstream = vi.fn<NonNullable<NativeBackendDriver['usage']>>()
    .mockResolvedValueOnce(first).mockReturnValueOnce(pending).mockResolvedValueOnce(third);
  driver.usage = upstream;
  const read = (options?: { wait?: boolean; refresh?: boolean }) => service.catalog.usage('dsh', undefined, 'local', undefined, options);
  try {
    expect(await read({ wait: true })).toEqual(first);
    clock.mockReturnValue(129_999);
    expect(await read({ wait: true })).toEqual(first);
    expect(upstream).toHaveBeenCalledOnce();

    clock.mockReturnValue(130_000);
    expect(await read()).toEqual(first);
    const waiting = read({ wait: true });
    const refreshing = read({ refresh: true });
    expect(upstream).toHaveBeenCalledTimes(2);
    finishRead(second);
    expect(await Promise.all([waiting, refreshing])).toEqual([second, second]);
    expect(await read({ wait: true })).toEqual(second);
    expect(await read({ refresh: true })).toEqual(third);
    expect(upstream).toHaveBeenCalledTimes(3);
  } finally {
    clock.mockRestore();
  }
});

it('reads current quota settings for a session bound to an older launch snapshot and never falls back after deletion', async () => {
  const { service, driver } = harness();
  const launchConfig = Object.freeze({ apiEndpoint: 'https://old-gateway.example', apiKey: 'old-key' });
  const launchProfile: ProfileConfig = Object.freeze({ id: 'bound', backendId: 'dsh', name: 'Bound', config: launchConfig });
  const savedConfig = { modelSource: 'fixture-source', apiEndpoint: 'https://current-gateway.example', apiKey: 'current-key' };
  let savedProfiles: ProfileConfig[] = [
    { id: 'default', backendId: 'dsh', name: 'Default', isDefault: true, config: { ...savedConfig, apiKey: 'different-account' } },
    { id: 'bound', backendId: 'dsh', name: 'Bound', config: savedConfig },
  ];
  driver.profiles = () => savedProfiles;
  const calls: unknown[] = [];
  provideModelSources(() => [{
    id: 'fixture-source', label: 'Fixture', resolve: () => ({}), catalog: async () => [],
    usage: async overrides => { calls.push(overrides); return { models: {}, fetchedAt: 'current-reading' }; },
  }]);
  const catalog = new BackendCatalog({ require: () => driver } as never, service.host, {}, () => launchProfile);
  const current = session({ backendProfileId: 'bound' });
  expect(await catalog.usage('dsh', undefined, 'bound', current)).toEqual({ models: {}, fetchedAt: 'current-reading' });
  // A conversation without an explicit choice still uses its bound identity, not today's default.
  expect(await catalog.usage('dsh', undefined, undefined, session())).toEqual({ models: {}, fetchedAt: 'current-reading' });
  expect(calls).toEqual([{ apiEndpoint: savedConfig.apiEndpoint, apiKey: savedConfig.apiKey }]);
  expect(launchProfile.config).toBe(launchConfig);
  expect(launchConfig).toEqual({ apiEndpoint: 'https://old-gateway.example', apiKey: 'old-key' });
  expect(current.backendProfileId).toBe('bound');
  await expect(catalog.usage('dsh', undefined, 'default', current)).rejects.toMatchObject({ code: 'NATIVE_PROFILE_NOT_FOUND', statusCode: 404 });
  savedProfiles = savedProfiles.filter(profile => profile.id !== 'bound');
  await expect(catalog.usage('dsh', undefined, 'bound', current)).rejects.toMatchObject({ code: 'NATIVE_PROFILE_NOT_FOUND', statusCode: 404 });
  expect(calls).toHaveLength(1);
});


it('reuses a saved API key only for an adapter on the same connection while probing an unsaved type change', async () => {
  const { service, driver } = harness();
  Object.defineProperty(driver, 'traits', { value: { consumesProtocols: ['openai-responses'] } });
  const endpoint = 'https://gateway.example/v1';
  const storedConfig: Record<string, unknown> = { apiEndpoint: endpoint, apiKey: 'saved-key' };
  const observed: unknown[] = [];
  provideModelSources(() => [
    { id: 'adapter', role: 'adapter', label: 'Adapter', protocols: ['openai-responses'], resolve: () => ({}), catalog: async (_backend, overrides) => { observed.push(overrides); return []; } },
    { id: 'source', label: 'Source', protocols: ['openai-responses'], resolve: () => ({}), catalog: async (_backend, overrides) => { observed.push(overrides); return []; } },
  ]);
  const catalog = new BackendCatalog({ require: () => driver } as never, service.host, {
    profiles: { get: () => undefined, getConfig: () => storedConfig } as never,
  }, () => driver.profiles(service.host)[0]!);
  await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: endpoint, modelSource: 'adapter' });
  await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: 'https://other.example/v1', modelSource: 'adapter' });
  await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: endpoint, modelSource: 'source' });
  await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: endpoint, modelSource: 'adapter', apiKey: '' });
  storedConfig.modelSource = 'adapter';
  await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: `${endpoint}/`, modelSource: 'adapter' });
  await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: 'https://other.example/v1', modelSource: 'adapter' });
  await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: 'https://other.example/v1', modelSource: 'adapter', apiKey: 'new-key' });
  await catalog.probeModels('dsh', { profileId: 'local', modelSource: 'adapter' });
  storedConfig.modelSource = 'source';
  await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: endpoint, modelSource: 'adapter' });
  expect(observed).toEqual([
    { apiEndpoint: endpoint, apiKey: 'saved-key' },
    { apiEndpoint: 'https://other.example/v1' },
    { apiEndpoint: endpoint },
    { apiEndpoint: endpoint },
    { apiEndpoint: endpoint, apiKey: 'saved-key' },
    { apiEndpoint: 'https://other.example/v1' },
    { apiEndpoint: 'https://other.example/v1', apiKey: 'new-key' },
    {},
    { apiEndpoint: endpoint },
  ]);
});


it('reuses a disabled adapter key only for its unchanged API connection without activating the adapter', async () => {
  const { service, driver } = harness();
  const endpoint = 'https://gateway.example/v1';
  const storedConfig: Record<string, unknown> = { modelSource: 'disabled-adapter', apiEndpoint: endpoint, apiKey: 'saved-key' };
  const activate = vi.fn(async () => { throw new Error('A disabled adapter must not activate'); });
  provideModelSources(() => [], activate, id => id === 'disabled-adapter' ? 'adapter' : id === 'disabled-source' ? 'source' : undefined);
  const catalog = new BackendCatalog({ require: () => driver } as never, service.host, {
    profiles: { get: () => undefined, getConfig: () => storedConfig } as never,
  }, () => driver.profiles(service.host)[0]!);
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ data: [{ id: 'm1' }] }));
  try {
    await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: endpoint });
    await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: 'https://other.example/v1' });
    await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: endpoint, apiKey: '' });
    // Probed as the plain connection it was layered on, still with its own saved key.
    await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: endpoint, modelSource: 'disabled-adapter' });
    // An uninstalled plugin leaves no role behind; the key is the one saved with this same address.
    storedConfig.modelSource = 'unrecognized-source';
    await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: endpoint });
    // A declared connection source supplies its own connection, so its key does not move to a typed address.
    storedConfig.modelSource = 'disabled-source';
    await catalog.probeModels('dsh', { profileId: 'local', apiEndpoint: endpoint });
    expect(fetch.mock.calls.map(([, init]) => (init?.headers as Record<string, string>).authorization)).toEqual([
      'Bearer saved-key', undefined, undefined, 'Bearer saved-key', 'Bearer saved-key', undefined,
    ]);
    expect(activate).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); }
});

it('keeps auxiliary bindings to the same explicit API profile after adding a gateway adapter and resolves every request', async () => {
  const { service, driver } = harness();
  const config: Record<string, unknown> = { apiEndpoint: 'https://gateway.example/input', apiKey: 'profile-key' };
  const profile: ProfileConfig = { id: 'bound', backendId: 'dsh', name: 'Bound', config };
  driver.profiles = () => [profile];
  const ref = { backendId: 'dsh' as const, profileId: profile.id, model: 'm1' };
  const profiles = (backendId: Parameters<typeof service.catalog.gatewayProfiles>[0]) => backendId === 'dsh' ? service.catalog.gatewayProfiles(backendId) : [];
  expect(await auxiliaryEndpoint(ref, profiles)).toMatchObject({ baseUrl: config.apiEndpoint, apiKey: 'profile-key', profileName: 'Bound' });
  const prepare = vi.fn(async () => undefined);
  const resolve = vi.fn((overrides: { apiEndpoint?: string; apiKey?: string }) => ({
    endpoints: { 'openai-chat': { baseUrl: 'https://gateway.example/resolved/v1', headers: { 'X-Adapter': 'resolved' } } },
    credential: { kind: 'static' as const, key: overrides.apiKey! },
  }));
  provideModelSources(() => [{ id: 'gateway-adapter', role: 'adapter', label: 'Adapter', protocols: ['openai-chat'], prepare, resolve, catalog: async () => [] }], undefined, () => 'adapter');
  config.modelSource = 'gateway-adapter';
  expect(profiles('dsh').map(item => item.id)).toEqual([ref.profileId]);
  const endpoint = await auxiliaryEndpoint(ref, profiles);
  expect(endpoint).toEqual({ protocol: 'chat', baseUrl: 'https://gateway.example/resolved/v1', apiKey: 'profile-key', headers: { 'X-Adapter': 'resolved' }, model: 'm1', profileName: 'Bound' });
  const listModels = vi.fn(async () => [{ value: 'm1', name: 'M1', configOptions: [] }]);
  expect(await listAuxiliaryModels(profiles, { listModels })).toEqual([{ ...ref, profileName: 'Bound', transport: 'http' }]);
  expect(listModels).toHaveBeenCalledExactlyOnceWith({ baseUrl: endpoint.baseUrl, apiKey: 'profile-key', headers: endpoint.headers, timeoutMs: 5_000 });
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(resolve).toHaveBeenCalledWith({ apiEndpoint: config.apiEndpoint, apiKey: 'profile-key' });
  provideModelSources(() => [], undefined, () => 'adapter');
  expect(profiles('dsh').map(item => item.id)).toEqual([ref.profileId]);
  // Without its adapter the binding keeps working over the profile's own connection.
  expect(await auxiliaryEndpoint(ref, profiles)).toMatchObject({ baseUrl: config.apiEndpoint, apiKey: 'profile-key', profileName: 'Bound' });
});
