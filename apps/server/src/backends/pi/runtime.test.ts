import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Project, Run, Session } from '../../../../../packages/contracts/src/index.js';
import type { NativeBackendHost, NativeBackendProfileConfig, NativeDispatchBinding, NativePtyLaunchSpec } from '../types.js';
import type { PiTerminalBinding, PiTerminalConnection } from './binding.js';
import { PiRuntime } from './runtime.js';
import { PiBackendAdapter } from './index.js';
import { listPiSlashItems, rememberPiModels } from './models.js';
import { PiRpcError, PiRpcTransport } from './transport.js';

type RecordValue = Record<string, unknown>;
type PiTerminalEvents = ConstructorParameters<typeof PiTerminalBinding>[3];

const terminals = new WeakMap<NativeBackendHost, FakePiTerminal>();

vi.mock('./binding.js', () => ({
  PiTerminalBinding: class {
    private readonly terminal: FakePiTerminal;

    constructor(host: NativeBackendHost, _bridge: unknown, _sessionId: string, private readonly events: PiTerminalEvents) {
      this.terminal = terminals.get(host)!;
    }

    async launch(_session: Session, _project: Project, _profile: NativeBackendProfileConfig, spec: NativePtyLaunchSpec, launchKey: string) {
      this.terminal.launchSpec = spec;
      return this.terminal.bind(this.events, { adopted: false, launchKey });
    }

    async observe(session: Session) {
      if (!session.terminalId || !this.terminal.live) return;
      return this.terminal.bind(this.events, { adopted: true });
    }

    async connect(connection: PiTerminalConnection) { return connection.rpc; }
    async stop() { await this.terminal.exit(); }
    detach() { this.terminal.events = undefined; this.terminal.connection?.rpc?.close?.(); }
  },
}));

class FakePiTerminal {
  readonly commands: RecordValue[] = [];
  readonly entries: RecordValue[] = [];
  readonly receipts: RecordValue[] = [];
  readonly prompts: string[] = [];
  events?: PiTerminalEvents;
  connection?: PiTerminalConnection;
  model = { provider: 'anthropic', id: 'claude-fable-5' };
  thinking = 'off';
  live = false;
  trust = false;
  activeEntryId?: string;
  settling?: RecordValue;
  holdState?: Promise<void>;
  launchSpec?: NativePtyLaunchSpec;
  promptResult?: Promise<RecordValue>;
  pendingCommandId?: string;
  private active = false;

  constructor(private readonly session: RecordValue) {}

  bind(events: PiTerminalEvents, options: { adopted: boolean; launchKey?: string }): PiTerminalConnection {
    const connection = {
      terminalId: 'terminal-1', terminalEpoch: 3,
      ...options,
      rpc: { isClosed: false, request: this.request.bind(this) },
    } as unknown as PiTerminalConnection;
    this.session.terminalId = connection.terminalId;
    this.live = true;
    this.events = events;
    this.connection = connection;
    events.onConnect(connection);
    return connection;
  }

  private async request(command: RecordValue, options?: { onWritten?: () => void }): Promise<RecordValue> {
    this.commands.push(command);
    options?.onWritten?.();
    switch (command.type) {
      case 'get_state': {
        const pending = this.holdState;
        this.holdState = undefined;
        await pending;
        return this.trust ? { ready: false, projectTrust: true } : {
          ready: true, pid: 12345, sessionId: this.session.nativeSessionId,
          model: this.model, thinkingLevel: this.thinking,
          isStreaming: this.active, activeEntryId: this.activeEntryId, lastSettled: this.settling, pendingSubmission: this.pendingCommandId,
        };
      }
      case 'get_entry_boundary': {
        const leafId = this.entries.at(-1)?.id ?? null;
        return { lastEntryId: leafId, leafId };
      }
      case 'get_receipts':
        return { receipts: this.receipts.filter(receipt => (command.commandIds as string[]).includes(receipt.commandId as string)) };
      case 'prompt':
        this.prompts.push(command.message as string);
        this.pendingCommandId = command.commandId as string;
        return this.promptResult ?? { disposition: 'accepted' };
      case 'get_available_thinking_levels':
        return { levels: ['off', 'low', 'high'] };
      case 'set_model':
        this.model = { provider: command.provider as string, id: command.modelId as string };
        this.frame({ type: 'model_select', model: this.model, thinkingLevel: this.thinking });
        return { model: this.model };
      case 'set_thinking_level':
        this.thinking = command.level as string;
        this.frame({ type: 'thinking_level_changed', level: this.thinking });
        return {};
      case 'abort':
        if (command.expectedCommandId && this.pendingCommandId === command.expectedCommandId) {
          this.pendingCommandId = undefined;
          this.frame({ type: 'riffet_input_unresolved', commandId: command.expectedCommandId, cancelled: true });
        } else {
          if (command.expectedEntryId !== (this.activeEntryId ?? null)) throw new Error('The Pi turn to stop has changed');
          this.settle(true);
        }
        return {};
      default:
        return {};
    }
  }

  frame(frame: RecordValue): void { this.events?.onEvent(this.connection!, frame); }

  disconnect(): void {
    const connection = this.connection!;
    connection.rpc = undefined;
    this.events?.onDisconnect(connection, 'disconnected');
  }

  reconnect(transport?: PiRpcTransport): void {
    this.disconnect();
    const connection = this.connection!;
    connection.rpc = transport ?? { isClosed: false, request: this.request.bind(this) } as unknown as PiRpcTransport;
    this.events?.onConnect(connection);
  }

  start(text: string, commandId?: string): string {
    this.active = true;
    this.frame({ type: 'before_agent_start', messageType: 'user' });
    this.frame({ type: 'agent_start' });
    const entryId = `u${this.entries.length + 1}`;
    const timestamp = new Date().toISOString();
    this.entries.push({
      id: entryId, type: 'message', timestamp, parentId: this.entries.at(-1)?.id ?? null,
      message: { role: 'user', content: [{ type: 'text', text }] },
    });
    if (commandId) {
      if (this.pendingCommandId === commandId) this.pendingCommandId = undefined;
      const receipt = { commandId, entryId, timestamp };
      this.receipts.push(receipt);
      this.frame({ type: 'riffet_input_receipt', ...receipt });
    }
    this.activeEntryId = entryId;
    this.frame({ type: 'riffet_active_entry', entryId });
    return entryId;
  }

  acceptTrust(): void {
    this.trust = false;
    this.frame({ type: 'session_start', sessionId: this.session.nativeSessionId });
  }

  settle(aborted = false): void {
    this.active = false;
    this.settling = { type: 'agent_settled', entryId: this.activeEntryId, aborted };
    this.activeEntryId = undefined;
    this.frame(this.settling);
  }

  async exit(): Promise<void> {
    this.live = false;
    if (this.connection) await this.events?.onExit(this.connection, 'terminal exited');
  }
}

const cleanups: Array<() => unknown | Promise<unknown>> = [];
let configDir = '';

beforeEach(async () => {
  configDir = await mkdtemp(join(tmpdir(), 'riffet-pi-runtime-'));
  cleanups.push(() => rm(configDir, { recursive: true, force: true }));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function harness(riffetMcp?: NativeBackendHost['riffetMcp']) {
  const emitted: RecordValue[] = [];
  const order: string[] = [];
  const runs: Run[] = [];
  const session = { id: 'session-1', projectId: 'project-1', title: 'Test', model: 'anthropic/claude-fable-5' } as Session;
  const project = { id: 'project-1', cwd: configDir } as Project;
  const profile: NativeBackendProfileConfig = {
    id: 'local', backendId: 'pi', name: 'pi', isDefault: true, config: { executable: process.execPath, configDir },
  };
  const host = {
    riffetMcp,
    getSession: () => session,
    getProject: () => project,
    getProfile: () => profile,
    updateSession: (_id: string, patch: Partial<Session>) => Object.assign(session, patch),
    bumpConfig: (_id: string, patch: Partial<Session>) => Object.assign(session, patch),
    setNativeSessionId: (_id: string, nativeSessionId: string) => Object.assign(session, { nativeSessionId }),
    emitEvent: (_id: string, event: RecordValue) => { emitted.push(event); },
    saveRunMetrics: vi.fn(),
    findRunIdByNativeMessage: () => undefined,
    listRuns: () => runs,
    stats: { recordUsage: vi.fn(), observeEvents: vi.fn() },
    transcript: {
      drain: async () => { order.push('drain'); },
      endTurn: async (_id: string, turnId: string, status: string) => { order.push(`endTurn:${turnId}:${status}`); },
    },
  } as unknown as NativeBackendHost;
  const terminal = new FakePiTerminal(session as unknown as RecordValue);
  terminals.set(host, terminal);
  const createRuntime = () => {
    const runtime = new PiRuntime(host, configDir);
    cleanups.push(() => runtime.close());
    return runtime;
  };
  return { runtime: createRuntime(), createRuntime, terminal, session, project, profile, emitted, order, runs };
}

type Harness = ReturnType<typeof harness>;

async function until(predicate: () => boolean): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > 2_000) throw new Error('condition did not become true');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function send(h: Harness, text = 'hello', runId = 'run-1', commandId = 'command-1'): Promise<NativeDispatchBinding | undefined> {
  let bound: NativeDispatchBinding | undefined;
  await h.runtime.send({
    session: h.session, project: h.project, profile: h.profile, commandId, runId,
    input: { text, context: [], attachmentIds: [] } as never,
    config: { mode: 'agent' }, isCancelled: () => false,
    commitDispatchFence: binding => { bound = binding; },
  });
  return bound;
}

it('lists Pi skills from the nearest project first and stops at a worktree .git file', async () => {
  const home = join(configDir, 'home');
  const repo = join(configDir, 'repo');
  const cwd = join(repo, 'subdir');
  const agent = join(configDir, 'agent');
  const profile: NativeBackendProfileConfig = { id: 'local', backendId: 'pi', name: 'pi', config: { configDir: agent } };
  const add = async (root: string, name: string) => {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: fixture\n---\n`);
  };
  vi.stubEnv('HOME', home);
  await Promise.all([
    add(join(repo, '.agents/skills'), 'parent'), add(join(cwd, '.agents/skills'), 'near'),
    add(join(configDir, '.agents/skills'), 'outside'), add(join(home, '.agents/skills'), 'personal'),
    add(join(agent, 'skills'), 'near'),
  ]);
  await writeFile(join(repo, '.git'), 'gitdir: elsewhere');
  const items = await listPiSlashItems(profile, cwd);
  expect(items.map(item => item.name)).toEqual(['skill:near', 'skill:parent', 'skill:personal']);
  expect(items[0]).toMatchObject({ kind: 'command', path: join(cwd, '.agents/skills/near/SKILL.md') });
  expect((await listPiSlashItems(profile, undefined)).map(item => item.name)).toEqual(['skill:near', 'skill:personal']);
});

it('pins ambiguous side-chat model names to the provider that served the parent', async () => {
  const adapter = new PiBackendAdapter();
  const profile: NativeBackendProfileConfig = { id: 'side-chat-providers', backendId: 'pi', name: 'pi', config: {} };
  rememberPiModels(profile, ['first/model', 'second/model', 'first/unique'].map(value => ({ value, name: value, configOptions: [] })));
  expect(await adapter.resolveDiscussionModel(profile, '', undefined)).toBeUndefined();
  expect(await adapter.resolveDiscussionModel(profile, 'model')).toBeUndefined();
  expect(await adapter.resolveDiscussionModel(profile, 'model', 'second/model[effort=high]')).toBe('second/model[effort=high]');
  expect(await adapter.resolveDiscussionModel(profile, 'model[effort=low]', 'second/model[effort=high]')).toBe('second/model[effort=low]');
  expect(await adapter.resolveDiscussionModel(profile, 'unique')).toBe('first/unique');
});

describe('Pi terminal runtime', () => {
  it('reads history passively and returns the pane during the project trust prompt', async () => {
    const h = harness();
    h.terminal.trust = true;
    h.runtime.subscribe(h.session, h.project, h.profile, vi.fn());
    expect(h.terminal.live).toBe(false);

    const opened = await h.runtime.open(h.session, h.project, h.profile);
    expect(opened.terminalId).toBe('terminal-1');
    await until(() => h.runtime.status(h.session).phase === 'attention');
    expect(h.runtime.status(h.session).requiredAction).toEqual({ reason: 'trust', target: 'terminal' });
    await expect(send(h)).rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
    expect(h.terminal.prompts).toEqual([]);

    h.terminal.acceptTrust();
    await until(() => h.runtime.status(h.session).phase === 'idle');
    expect(h.runtime.status(h.session).requiredAction).toBeUndefined();
    await send(h);
    expect(h.terminal.prompts).toEqual(['hello']);
  });

  it('settles only at agent_settled and drains before recording the outcome', async () => {
    const h = harness();
    const binding = await send(h);
    expect(binding).toMatchObject({ terminalId: 'terminal-1', terminalEpoch: 3, nativeSessionId: h.session.nativeSessionId });
    expect(JSON.parse(binding!.nativeInputBoundary!)).toEqual({ v: 2, lastEntryId: null, leafId: null });
    h.terminal.start('hello', 'command-1');
    h.terminal.frame({ type: 'turn_end' });
    h.terminal.frame({ type: 'agent_end' });
    expect(h.order).toEqual([]);

    h.terminal.settle();
    await until(() => h.order.includes('endTurn:u1:completed'));
    expect(h.order).toEqual(['drain', 'endTurn:u1:completed']);
  });

  it('keeps terminal input distinct from a concurrent Web command with the same text', async () => {
    const h = harness();
    await send(h);
    h.terminal.start('hello');
    expect(h.runtime.status(h.session).activeTurn).toMatchObject({ turnId: 'u1' });
    expect(h.runtime.status(h.session).activeTurn?.ownerRunId).toBeUndefined();
    h.terminal.settle();
    h.terminal.start('hello', 'command-1');
    expect(h.runtime.status(h.session).activeTurn).toMatchObject({ turnId: 'u2', ownerRunId: 'run-1' });
    h.terminal.settle();

    await until(() => h.order.includes('endTurn:u2:completed'));
    expect(h.emitted.filter(event => event.type === 'native_input_receipt')).toEqual([
      expect.objectContaining({ nativeId: 'msg:u2', runId: 'run-1' }),
    ]);
    expect(h.order).toEqual(['drain', 'endTurn:u1:completed', 'drain', 'endTurn:u2:completed']);
  });

  it('guards the exact native entry before aborting and records an Escape cancellation', async () => {
    const h = harness();
    await send(h);
    h.terminal.start('hello', 'command-1');
    await expect(h.runtime.interrupt(h.session, () => { throw new Error('stop target changed'); })).rejects.toThrow('stop target changed');
    expect(h.terminal.commands.some(command => command.type === 'abort')).toBe(false);

    await h.runtime.interrupt(h.session);
    expect(h.terminal.commands).toContainEqual({ type: 'abort', expectedEntryId: 'u1' });
    await until(() => h.order.includes('endTurn:u1:cancelled'));
  });

  it('blocks dispatch during a Pi UI prompt and hot-updates the model, thinking and title', async () => {
    const h = harness();
    await h.runtime.open(h.session, h.project, h.profile);
    await until(() => h.runtime.status(h.session).phase === 'idle');
    h.terminal.frame({ type: 'ui_prompt_start', kind: 'confirm' });
    expect(h.runtime.status(h.session).phase).toBe('attention');
    await expect(send(h)).rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
    h.terminal.frame({ type: 'ui_prompt_end', kind: 'confirm' });
    expect(h.runtime.status(h.session).phase).toBe('idle');

    await h.runtime.configure(h.session, h.project, h.profile, { model: 'anthropic/other[effort=high]' });
    expect(h.runtime.status(h.session).model).toBe('anthropic/other[effort=high]');
    h.terminal.frame({ type: 'model_select', model: { provider: 'anthropic', id: 'third' }, thinkingLevel: 'low' });
    h.terminal.frame({ type: 'session_info_changed', name: 'Name from Pi' });
    expect(h.session).toMatchObject({ title: 'Name from Pi', model: 'anthropic/third[effort=low]' });

    h.session.backendProfileId = 'replacement-profile';
    h.terminal.frame({ type: 'model_select', model: { provider: 'anthropic', id: 'previous-pane-model' }, thinkingLevel: 'low' });
    expect(h.session.model).toBe('anthropic/third[effort=low]');
  });

  it('drains before interrupting an active turn on pane exit', async () => {
    const h = harness();
    await send(h);
    const entry = h.terminal.start('hello', 'command-1');
    await h.terminal.exit();
    expect(h.order).toEqual(['drain', `endTurn:${entry}:interrupted`]);
  });

  it('synchronizes the replacement socket while the previous state request is pending', async () => {
    const h = harness();
    let release!: () => void;
    h.terminal.holdState = new Promise<void>(resolve => { release = resolve; });
    await h.runtime.open(h.session, h.project, h.profile);
    expect(h.runtime.status(h.session).phase).toBe('starting');
    h.terminal.reconnect();
    await until(() => h.runtime.status(h.session).phase === 'idle');
    expect(h.runtime.activePids()).toEqual(new Set([12345]));
    release();
  });

  it('replays a newer event in the same transport chunk as the initial get_state response', async () => {
    const h = harness();
    await h.runtime.open(h.session, h.project, h.profile);
    await until(() => h.runtime.status(h.session).phase === 'idle');

    const input = new PassThrough();
    const output = new PassThrough();
    const transport = new PiRpcTransport(input, output, { onEvent: frame => h.terminal.frame(frame) });
    cleanups.push(() => { input.destroy(); output.destroy(); });
    input.once('data', (chunk: Buffer) => {
      const request = JSON.parse(chunk.toString());
      const frames = [
        {
          type: 'response', id: request.id, success: true,
          data: { ready: true, sessionId: h.session.nativeSessionId, eventSequence: 5 },
        },
        { type: 'ui_prompt_start', id: 3, eventSequence: 6 },
      ];
      output.write(frames.map(frame => JSON.stringify(frame) + '\n').join(''));
    });

    h.terminal.reconnect(transport);
    await until(() => h.runtime.status(h.session).phase === 'attention');
    await expect(send(h)).rejects.toMatchObject({ code: 'CLI_INTERACTION_REQUIRED' });
  });

  it('keeps a written command fenced after a local timeout and keeps the late receipt after reconnect', async () => {
    const h = harness();
    let reject!: (error: Error) => void;
    h.terminal.promptResult = new Promise((_resolve, failure) => { reject = failure; });
    await send(h);
    reject(new PiRpcError('Timed out waiting for Pi prompt', 'prompt'));
    h.terminal.reconnect();
    await until(() => h.runtime.activePids().size === 1);
    await expect(send(h, 'other', 'run-2', 'command-2')).rejects.toMatchObject({ code: 'CLI_BUSY' });
    const entryId = h.terminal.start('hello', 'command-1');
    expect(h.runtime.status(h.session).activeTurn).toMatchObject({ turnId: entryId, ownerRunId: 'run-1' });
    expect(h.emitted).toContainEqual(expect.objectContaining({ nativeId: `msg:${entryId}`, runId: 'run-1' }));
  });

  it('ends a definitively refused prompt without blocking the next request', async () => {
    const h = harness();
    let reject!: (error: Error) => void;
    h.terminal.promptResult = new Promise((_resolve, failure) => { reject = failure; });
    await send(h, '/terminal-command');
    reject(new PiRpcError('Run this Pi command in its terminal.', 'prompt', true));
    await until(() => h.runtime.status(h.session).phase === 'idle');
    expect(h.emitted).toContainEqual(expect.objectContaining({
      type: 'run_failed', runId: 'run-1',
      data: expect.objectContaining({ commandId: 'command-1', error: 'Run this Pi command in its terminal.' }),
    }));
    h.terminal.promptResult = undefined;
    await send(h, 'next message', 'run-2', 'command-2');
  });

  it('uses the command fence when stopping before the Pi user entry exists', async () => {
    const h = harness();
    await send(h);
    const status = h.runtime.status(h.session);
    expect(status.activeTurnId).toBe('run-1');
    expect(status.activeTurn).toBeUndefined();
    const beforeWrite = vi.fn();
    await h.runtime.interrupt(h.session, beforeWrite);
    expect(beforeWrite).toHaveBeenCalledOnce();
    expect(h.terminal.commands).toContainEqual({ type: 'abort', expectedCommandId: 'command-1' });
    expect(h.emitted).toContainEqual(expect.objectContaining({
      type: 'run_cancelled', runId: 'run-1', data: expect.objectContaining({ commandId: 'command-1' }),
    }));
  });

  it('releases live protection and preserves a completed native result when the pane exits disconnected', async () => {
    const h = harness();
    await send(h);
    const entry = h.terminal.start('hello', 'command-1');
    h.terminal.disconnect();
    const file = h.terminal.launchSpec!.args[h.terminal.launchSpec!.args.indexOf('--session') + 1]!;
    const assistant = {
      id: 'a1', parentId: entry, type: 'message', timestamp: new Date().toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop' },
    };
    await appendFile(file, [...h.terminal.entries, assistant].map(row => JSON.stringify(row) + '\n').join(''));
    await h.terminal.exit();
    expect(h.order).toEqual(['drain', `endTurn:${entry}:completed`]);
  });

  it('sets Pi startup flags and passes a custom session location and provider key through their launch environments', async () => {
    const h = harness();
    h.session.model = 'google/gemini-3-pro[effort=high]';
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', 'sessions-override');
    vi.stubEnv('GEMINI_API_KEY', 'test-pi-key');
    await h.runtime.open(h.session, h.project, h.profile);
    const spec = h.terminal.launchSpec!;
    expect(spec.env?.PI_CODING_AGENT_SESSION_DIR).toBe(join(configDir, 'sessions-override'));
    expect(spec.env?.GEMINI_API_KEY).toBeUndefined();
    expect(spec.secretEnv?.GEMINI_API_KEY).toBe('test-pi-key');
    expect(spec.args.slice(-6)).toEqual(['--provider', 'google', '--model', 'gemini-3-pro', '--thinking', 'high']);
    const file = spec.args[spec.args.indexOf('--session') + 1]!;
    expect(file.startsWith(join(configDir, 'sessions-override') + '/')).toBe(true);
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ type: 'session', id: h.session.nativeSessionId });
    await h.terminal.exit();
    const restarted = h.createRuntime();
    await expect(restarted.open(h.session, h.project, h.profile)).resolves.toMatchObject({ terminalId: 'terminal-1' });
    expect(h.terminal.launchSpec?.args).toContain(file);
  });

  it('registers Riffet MCP with a 330-second tool timeout on startup', async () => {
    const server = { name: 'riffet', command: 'node', args: ['shim.mjs'], credentialFile: 'credential.json' };
    const h = harness({ server: () => server });

    await h.runtime.open(h.session, h.project, h.profile);

    const args = h.terminal.launchSpec!.args;
    const path = args[args.indexOf('-e') + 1]!;
    const source = await readFile(path);
    const extension = await import(/* @vite-ignore */ `data:text/javascript;base64,${source.toString('base64')}`);
    const registerMcpServer = vi.fn();
    extension.default({ registerMcpServer });
    expect(registerMcpServer).toHaveBeenCalledWith(server.name, {
      type: 'stdio', command: server.command, args: server.args, timeout: 330,
    });
    expect(new PiBackendAdapter().traits.mcpToolTimeoutSeconds).toBe(330);
  });

  it('refuses to recreate a pre-existing native id if its file disappeared', async () => {
    const h = harness();
    h.session.nativeSessionId = 'imported-with-missing-file';
    await expect(h.runtime.open(h.session, h.project, h.profile)).rejects.toMatchObject({ code: 'NATIVE_SESSION_NOT_FOUND' });
    expect(h.terminal.live).toBe(false);
  });

  it('keeps the pane running and recovers a receipt and completed turn after restart', async () => {
    const h = harness();
    const binding = await send(h);
    h.runs.push({
      id: 'run-1', commandId: 'command-1', createdAt: new Date().toISOString(),
      native: {
        nativeSessionId: h.session.nativeSessionId, delivery: 'uncertain',
        nativeInputBoundary: binding?.nativeInputBoundary,
      },
    } as Run);
    await h.runtime.close();
    expect(h.terminal.live).toBe(true);
    h.terminal.start('hello', 'command-1');
    h.terminal.settle();

    const restored = h.createRuntime();
    restored.subscribe(h.session, h.project, h.profile, vi.fn());
    await until(() => h.order.includes('endTurn:u1:completed'));
    expect(h.emitted).toContainEqual(expect.objectContaining({ nativeId: 'msg:u1', runId: 'run-1' }));
    expect(h.terminal.prompts).toEqual(['hello']);
    await restored.dispose(h.session.id);
    expect(h.terminal.live).toBe(false);
  });
});
