import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { vi } from 'vitest';
import { AppError } from '../../apps/server/src/errors.js';
import { Journal } from '../../apps/server/src/journal/journal.js';
import { JournalLaneWriter, pullLane } from '../../apps/server/src/journal/ingest.js';
import { rowsOf } from '../../apps/server/src/journal/ingest-contract.js';
import { activityOfEvent } from '../../apps/server/src/journal/activity.js';
import type { NativeBackendId, NativeInteractionResponse, NativeStatus, NativeStreamMessage, Project, Run, RunMetrics, Session } from '../../packages/contracts/src/index.js';
import type { UsageRecord } from '../../packages/plugin-api/src/kit/stats.js';
import type { CodexAppServerClient, CodexAppServerFactory, CodexAppServerOptions, JsonRpcId, JsonRpcServerRequest } from '../../apps/server/src/backends/shared/codex-app-server.js';
import { CodexAppServer, NO_SERVER_RESPONSE } from '../../apps/server/src/backends/shared/codex-app-server.js';
import { nativeModelEffort, nativeModelFast, parseNativeModelSelection } from '../../apps/server/src/backends/shared/model-selection.js';
import { resolveCliExecutable } from '../../apps/server/src/backends/shared/cli-resolve.js';
import type { NativeBackendHost, NativeBackendProfileConfig, NativeBackendSendRequest, NativeControlMessage, NativeDispatchBinding } from '../../apps/server/src/backends/types.js';
import type { NativeRuntimeHook, RuntimeContext } from '@riffet/plugin-api';
import { CodexBackendAdapter } from '../../apps/server/src/backends/codex/index.js';
import { codexAccountUsage, redeemReset } from '../../apps/server/src/backends/codex/account-usage.js';
import type { CodexSessionRuntime } from '../../apps/server/src/backends/codex/runtime.js';
import { CodexSubagents } from '../../apps/server/src/backends/codex/subagents.js';
import { CodexTurnMetering } from '../../apps/server/src/backends/codex/metering.js';
import type { RpcTurn } from '../../apps/server/src/backends/codex/types.js';
import * as codexConfig from '../../apps/server/src/backends/codex/config.js';
import { codexFlavor, traexFlavor, type CodexFlavor } from '../../apps/server/src/backends/codex/flavors.js';
import type { CodexTurns } from '../../apps/server/src/backends/codex/turns.js';

// The injected app-server does not expose a real TUI, but speaks the verified steer protocol.

/** Opens the conversation's runtime and reads its thread once, as the service's watch does when a reader attaches. */
async function prime(h: { adapter: CodexBackendAdapter; host: NativeBackendHost; session: Session; profile: NativeBackendProfileConfig }): Promise<{ status: ReturnType<CodexBackendAdapter['status']> }> {
  const project = h.host.getProject(h.session.projectId);
  const runtime = await (h.adapter as unknown as { ensureRuntime(...args: unknown[]): Promise<{ prime(): Promise<void> }> }).ensureRuntime(h.host, h.session, project, h.profile);
  await runtime.prime();
  return { status: h.adapter.status(h.host, h.session) };
}

const fakeProbe = { version: 'codex-cli 0.160.0', appServer: false, unixSocket: false, wsAuth: false, remoteUnix: false, remoteWs: false, noAltScreen: false };

interface FakeAppServerState {
  nativeSettingsProtocol?: boolean;
  ignoreNativeSettings?: boolean;
  turnSequence: number;
  turns: Array<Record<string, unknown>>;
  turnsListError: string | Error;
  turnsListAvailable: boolean;
  threadStatus: 'idle' | 'active' | 'systemError';
  legacyTurnsError?: string;
  subagentThreads: Map<string, { turns: Array<Record<string, unknown>>; model?: string | null; name?: string | null; agentNickname?: string; agentRole?: string }>;
  requestParams: Array<{ method: string; params: Record<string, unknown> }>;
  models: Array<Record<string, unknown>>;
  mcpServers?: string[];
  loadedThreads: Set<string>;
  requestGates: Map<string, { entered: () => void; wait: Promise<void> }>;
  resumeInFlight: number;
  resumeError?: string;
  startError?: string;
  resumeThreadId?: string;
  startThreadId?: string;
  threadSettings?: Record<string, unknown>;
  /** null represents a legacy empty settings-update reply, rather than a current reply with settings. */
  settingsUpdateResponse?: Record<string, unknown> | null;
  modeChangeError?: Error;
  /** TRAE CLI acknowledges a steer with `{ turnId }`, Codex with `{ turn: { id } }`. */
  steerAck?: 'turn' | 'turnId';
  steerError?: string;
  rateLimits?: Record<string, unknown>;
  internalUsage?: Record<string, unknown>;
  contextUsage?: unknown;
  skills?: Array<Record<string, unknown>>;
  reviewTurnId?: string;
  /** Serve `thread/turns/list` with real paging (limit, cursor, direction, itemsView), as the app-server does. */
  pagedTurns?: boolean;
  /** Fail the nth ascending page read once, to interrupt a background import. */
  failAscPage?: number;
  ascPages?: number;
  /** Background terminals the app-server lists; undefined means the method does not exist. */
  terminals?: Array<{ processId: string; itemId: string; command: string; cwd: string }>;
  /** What a stop answers: Codex says `terminated`, TRAE CLI an `outcome`; `survives` leaves the process listed. */
  terminalStop?: { terminated?: boolean; outcome?: string; survives?: boolean };
}

function makeFakeAppServerState(): FakeAppServerState {
  return {
    turnSequence: 0, turns: [], turnsListError: 'list_turns is not supported yet', turnsListAvailable: false, threadStatus: 'idle',
    subagentThreads: new Map(), requestParams: [], models: [], loadedThreads: new Set(), requestGates: new Map(), resumeInFlight: 0,
  };
}

class FakeAppServer implements CodexAppServerClient {
  readonly responses = new Map<string, unknown>();
  serverUserAgent: string | undefined = 'riffet/0.210.1 (isolated protocol fixture)';
  isOnline = true;
  disposed = false;
  detached = false;
  private requestToRaise: JsonRpcServerRequest | undefined;
  private deferResolvedNotification = false;
  constructor(
    private readonly options: CodexAppServerOptions,
    readonly threadId = 'native-thread',
    readonly remoteAddress = 'unix:///fake-codex.sock',
    private readonly state: FakeAppServerState = makeFakeAppServerState(),
  ) {}
  legacyThreadReads = 0;
  /** Recorded protocol requests, in call order. */
  get requestParams(): Array<{ method: string; params: Record<string, unknown> }> { return this.state.requestParams; }

  queueServerRequest(request: JsonRpcServerRequest): void {
    this.requestToRaise = request;
  }

  setModels(models: Array<Record<string, unknown>>): void { this.state.models = models; }
  setMcpServers(names: string[]): void { this.state.mcpServers = names; }
  setThreadSettings(settings: Record<string, unknown>): void { this.state.threadSettings = settings; }
  enableNativeSettings(ignore = false): void {
    this.state.nativeSettingsProtocol = true;
    this.state.ignoreNativeSettings = ignore;
    this.state.threadSettings = { model: 'gpt-5-codex', cwd: this.options.cwd, approvalPolicy: 'on-request', approvalsReviewer: 'user',
      sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
      reasoningEffort: 'medium', serviceTier: null, activePermissionProfile: null };
  }
  setSettingsUpdateResponse(settings: Record<string, unknown> | null): void { this.state.settingsUpdateResponse = settings; }
  setModeChangeError(error: Error | undefined): void { this.state.modeChangeError = error; }
  setSkills(skills: Array<Record<string, unknown>> | undefined): void { this.state.skills = skills; }
  setReviewTurnId(turnId: string): void { this.state.reviewTurnId = turnId; }
  setResumeError(message: string | undefined): void { this.state.resumeError = message; }
  setLoadedThreads(threads: string[]): void { this.state.loadedThreads = new Set(threads); }
  lastParams(method: string): Record<string, unknown> | undefined {
    return [...this.requestParams].reverse().find(entry => entry.method === method)?.params;
  }

  deferResolved(): void { this.deferResolvedNotification = true; }
  setTurns(turns: Array<Record<string, unknown>>): void { this.state.turns = turns; }
  setTurnsListAvailable(available: boolean): void { this.state.turnsListAvailable = available; }
  setPagedTurns(failAscPage?: number): void { this.state.turnsListAvailable = true; this.state.pagedTurns = true; this.state.failAscPage = failAscPage; this.state.ascPages = 0; }
  setThreadStatus(status: 'idle' | 'active' | 'systemError'): void { this.state.threadStatus = status; }
  setTurnsListError(error: string | Error): void { this.state.turnsListError = error; }
  setSteerAck(shape: 'turn' | 'turnId'): void { this.state.steerAck = shape; }
  setSteerError(message: string | undefined): void { this.state.steerError = message; }
  setContextUsage(usage: unknown): void { this.state.contextUsage = usage; }
  setRateLimits(limits: Record<string, unknown> | undefined): void { this.state.rateLimits = limits; }
  setInternalUsage(usage: Record<string, unknown> | undefined): void { this.state.internalUsage = usage; }
  setLegacyTurnsError(message: string | undefined): void { this.state.legacyTurnsError = message; }
  setTerminals(terminals: FakeAppServerState['terminals'], stop?: FakeAppServerState['terminalStop']): void { this.state.terminals = terminals; this.state.terminalStop = stop; }
  setSubagentThread(threadId: string, thread: { turns: Array<Record<string, unknown>>; model?: string | null; name?: string | null; agentNickname?: string; agentRole?: string }): void { this.state.subagentThreads.set(threadId, thread); }
  emitNativeNotification(method: string, params: Record<string, unknown>): void { this.options.onNotification(method, params); }

  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const args = params as Record<string, unknown> | undefined;
    let result: unknown;
    let ownsResumeSlot = false;
    try {
      if (method === 'thread/resume') {
        this.requestParams.push({ method, params: args ?? {} });
        if (this.state.resumeInFlight > 0) throw new Error('thread already has an active writer');
        this.state.resumeInFlight += 1;
        ownsResumeSlot = true;
        const gate = this.state.requestGates.get(method);
        if (gate) {
          this.state.requestGates.delete(method);
          gate.entered();
          await gate.wait;
        }
      }
      if (method === 'thread/start' || method === 'thread/resume') {
        if (method === 'thread/start') this.requestParams.push({ method, params: args ?? {} });
        if (method === 'thread/start' && this.state.startError) throw new Error(this.state.startError);
        if (method === 'thread/resume' && this.state.resumeError) throw new Error(this.state.resumeError);
        const threadId = method === 'thread/resume'
          ? this.state.resumeThreadId ?? String(args?.threadId ?? this.threadId)
          : this.state.startThreadId ?? this.threadId;
        this.state.loadedThreads.add(threadId);
        result = { ...this.state.threadSettings, thread: { id: threadId, status: { type: this.state.threadStatus }, name: 'Protocol smoke' } };
      } else if (method === 'model/list') {
        result = { data: this.state.models, nextCursor: null };
      } else if (method === 'config/read') {
        result = { config: { mcp_servers: Object.fromEntries((this.state.mcpServers ?? []).map(name => [name, { command: 'x' }])) } };
      } else if (method === 'skills/list') {
        if (!this.state.skills) throw new Error('Unexpected fake app-server method: skills/list');
        result = { data: [{ cwd: (args?.cwds as string[] | undefined)?.[0] ?? '', skills: this.state.skills, errors: [] }] };
      } else if (method === 'thread/loaded/list') {
        this.requestParams.push({ method, params: args ?? {} });
        result = { data: [...this.state.loadedThreads], nextCursor: null };
      } else if (method === 'thread/turns/list') {
        this.requestParams.push({ method, params: args ?? {} });
        const turns = this.state.subagentThreads.get(String(args?.threadId))?.turns ?? this.state.turns;
        if (this.state.pagedTurns) {
          const ordered = args?.sortDirection === 'asc' ? [...turns] : [...turns].reverse();
          if (args?.sortDirection === 'asc' && args.itemsView === 'full') {
            this.state.ascPages = (this.state.ascPages ?? 0) + 1;
            if (this.state.ascPages === this.state.failAscPage) { this.state.failAscPage = undefined; throw new Error('app-server interrupted'); }
          }
          const start = args?.cursor ? Number(args.cursor) : 0;
          const limit = Number(args?.limit ?? 100);
          const data = ordered.slice(start, start + limit).map(turn => args?.itemsView === 'notLoaded' ? { ...turn, items: [] } : turn);
          result = { data, nextCursor: start + limit < ordered.length ? String(start + limit) : null };
        } else if (this.state.turnsListAvailable) result = { data: [...turns].reverse(), nextCursor: null };
        else throw typeof this.state.turnsListError === 'string' ? new Error(this.state.turnsListError) : this.state.turnsListError;
      } else if (method === 'thread/read') {
        const subagent = this.state.subagentThreads.get(String(args?.threadId));
        if (args?.includeTurns === true) {
          this.legacyThreadReads += 1;
          if (this.state.legacyTurnsError) throw new Error(this.state.legacyTurnsError);
          result = { thread: { id: String(args.threadId), status: { type: this.state.threadStatus },
            model: subagent ? subagent.model : this.state.threadSettings?.model, turns: subagent?.turns ?? this.state.turns } };
        } else {
          result = { thread: {
            id: String(args?.threadId), status: { type: this.state.threadStatus }, model: this.state.threadSettings?.model,
            ...(subagent ? {
              model: subagent.model, name: subagent.name, agentNickname: subagent.agentNickname, agentRole: subagent.agentRole,
            } : {}),
          } };
        }
      } else if (method === 'thread/compact/start' || method === 'review/start') {
        this.requestParams.push({ method, params: args ?? {} });
        result = method === 'review/start'
          ? { turn: { id: this.state.reviewTurnId ?? 'review-turn' }, reviewThreadId: String(args?.threadId ?? this.threadId) }
          : {};
      } else if (method === 'turn/start') {
        this.requestParams.push({ method, params: args ?? {} });
        this.state.turnSequence += 1;
        const turnId = `turn-${this.state.turnSequence}`;
        this.options.onNotification('turn/started', { threadId: String(args?.threadId ?? this.threadId), turn: { id: turnId } });
        const request = this.requestToRaise;
        this.requestToRaise = undefined;
        if (request) queueMicrotask(() => this.resolveNativeRequest(request));
        result = { turn: { id: turnId } };
      } else if (method === 'turn/steer') {
        this.requestParams.push({ method, params: args ?? {} });
        if (this.state.steerError) throw Object.assign(new Error(this.state.steerError), { rpcError: true, rpcCode: -32600 });
        const turnId = String(args?.expectedTurnId ?? `turn-${this.state.turnSequence}`);
        result = this.state.steerAck === 'turnId' ? { turnId } : { turn: { id: turnId } };
      } else if (method === 'account/rateLimits/read') {
        if (!this.state.rateLimits) throw new Error('browser account authentication required to read rate limits');
        result = this.state.rateLimits;
      } else if (method === 'model/internalUsage/read') {
        if (!this.state.internalUsage) throw new Error('failed to fetch Trae internal usage');
        result = this.state.internalUsage;
      } else if (method === 'thread/contextUsage') {
        if (this.state.contextUsage === undefined) throw new Error('Unexpected fake app-server method: thread/contextUsage');
        result = { contextWindowUsage: this.state.contextUsage };
      } else if (method === 'thread/backgroundTerminals/list') {
        this.requestParams.push({ method, params: args ?? {} });
        if (!this.state.terminals) throw new Error('method not found');
        // TRAE CLI lists bare ids, Codex whole entries.
        result = this.options.executable.includes('trae') || this.state.terminalStop?.outcome
          ? { processIds: this.state.terminals.map(item => item.processId) } : { data: this.state.terminals, nextCursor: null };
      } else if (method === 'thread/backgroundTerminals/terminate' || method === 'thread/backgroundTerminals/stop') {
        this.requestParams.push({ method, params: args ?? {} });
        const stop = this.state.terminalStop ?? {};
        if (!stop.survives) this.state.terminals = (this.state.terminals ?? []).filter(item => item.processId !== args?.processId);
        result = stop.outcome ? { outcome: stop.outcome } : { terminated: stop.terminated ?? true };
      } else if (method === 'turn/interrupt' || method === 'thread/name/set' || method === 'thread/settings/update' || method === 'mode/change/respond') {
        this.requestParams.push({ method, params: args ?? {} });
        if (method === 'thread/settings/update' && this.state.nativeSettingsProtocol) {
          if (!this.state.ignoreNativeSettings) {
            const current = this.state.threadSettings ?? {};
            this.state.threadSettings = { ...current, ...Object.fromEntries(['model', 'cwd', 'approvalPolicy', 'approvalsReviewer', 'serviceTier', 'collaborationMode'].filter(key => args && key in args).map(key => [key, args![key]])),
              ...(args?.sandboxPolicy ? { sandbox: args.sandboxPolicy, activePermissionProfile: null } : {}),
              ...(args?.effort ? { reasoningEffort: args.effort } : {}),
            };
            this.options.onNotification('thread/settings/updated', { threadId: this.threadId, threadSettings: { ...this.state.threadSettings, sandboxPolicy: this.state.threadSettings.sandbox, effort: this.state.threadSettings.reasoningEffort } });
          }
          result = {}; // Real Codex acknowledges before dependent callers verify the effective settings.
        } else result = method === 'thread/settings/update' && this.state.settingsUpdateResponse !== null
          ? { threadSettings: this.state.settingsUpdateResponse ?? null } : {};
      } else if (method === 'initialize') {
        result = {};
      } else {
        throw new Error(`Unexpected fake app-server method: ${method}`);
      }
      if (method !== 'thread/resume') {
        const key = this.state.requestGates.has(`${method}:${args?.threadId}`) ? `${method}:${args?.threadId}` : method;
        const gate = this.state.requestGates.get(key);
        if (gate) {
          this.state.requestGates.delete(key);
          gate.entered();
          await gate.wait;
        }
      }
      if (method === 'mode/change/respond' && this.state.modeChangeError) throw this.state.modeChangeError;
      // A request the socket died under is never answered on it, even when it reached the server.
      if (!this.isOnline) throw Object.assign(new Error('Codex app-server connection closed'), { code: 'EPIPE' });
      return result as T;
    } finally {
      if (ownsResumeSlot) this.state.resumeInFlight -= 1;
    }
  }

  notify(): void {}
  respond(id: JsonRpcId, result: unknown): void { this.responses.set(String(id), result); }
  async dispose(): Promise<void> { this.isOnline = false; this.disposed = true; }
  async detach(): Promise<void> { this.isOnline = false; this.detached = true; }
  disconnect(): void { this.isOnline = false; this.options.onExit(new Error('Native transport disconnected')); }

  resolveNativeRequest(request: JsonRpcServerRequest): Promise<void> {
    return this.options.onServerRequest(request).then(result => {
      if (result !== NO_SERVER_RESPONSE) this.responses.set(String(request.id), result);
      if (!this.deferResolvedNotification) this.notifyResolved(request.id, typeof request.params.threadId === 'string' ? request.params.threadId : 'native-thread');
    });
  }

  notifyResolved(requestId: JsonRpcId, threadId = 'native-thread'): void {
    this.options.onNotification('serverRequest/resolved', { threadId, requestId });
    this.deferResolvedNotification = false;
  }

  finishTurn(turnId: string, status: 'completed' | 'failed' | 'interrupted' = 'interrupted', extra: Record<string, unknown> = {}): void {
    this.options.onNotification('turn/completed', { threadId: 'native-thread', turn: { id: turnId, status, ...extra } });
  }
}

function makeHarness(harnessOptions: { threadId?: string; configDir?: string; terminalEndpoint?: string; resumeError?: string; startError?: string; resumeThreadId?: string; startThreadId?: string; flavor?: CodexFlavor; runtimeHooks?: ConstructorParameters<typeof CodexBackendAdapter>[2]; models?: Array<Record<string, unknown>>; internalUsage?: Record<string, unknown>; onTransport?: (transport: FakeAppServer, options: CodexAppServerOptions) => void } = {}) {
  const harnessThreadId = harnessOptions.threadId ?? 'native-thread';
  const harnessConfigDir = harnessOptions.configDir;
  const id = `smoke-${Math.random().toString(36).slice(2)}`;
  const project: Project = { id: `project-${id}`, name: 'Project', cwd: `/tmp/codex-protocol-${id}`, createdAt: '', updatedAt: '' };
  const session: Session = {
    id, projectId: project.id, kind: 'native', title: 'Protocol smoke', tags: [], state: 'idle',
    mode: 'code', approval: 'on-request', backendId: (harnessOptions.flavor?.id ?? 'codex') satisfies NativeBackendId, createdAt: '', updatedAt: '',
  };
  const threadId = harnessThreadId;
  const profile: NativeBackendProfileConfig = { id: 'local', backendId: harnessOptions.flavor?.id ?? 'codex', name: 'Codex', config: { executable: '/codex-protocol-smoke-missing-cli', ...(harnessConfigDir ? { configDir: harnessConfigDir } : {}) } };
  let transport: FakeAppServer | undefined;
  let terminalEndpoint = harnessOptions.terminalEndpoint;
  /** What the pane of a TUI attached to `address` shows the lookup. */
  const paneFor = (address: string) => [{ pid: 1, argv: ['codex', '--remote', address, '--cd', project.cwd, 'resume', threadId] }];
  let terminalState: 'missing' | 'running' | 'starting' | 'exited' = terminalEndpoint ? 'running' : 'missing';
  if (terminalEndpoint) session.terminalId = 'terminal-associated';
  const factoryCalls: CodexAppServerOptions[] = [];
  const factoryErrors: Error[] = [];
  const factoryGates: Array<{ entered: (options: CodexAppServerOptions) => void; wait: Promise<void> }> = [];
  const endpointStates = new Map<string, FakeAppServerState>();
  let localEndpointSequence = 0;
  const interactionReceipts = new Map<string, import('../../apps/server/src/backends/types.js').NativeInteractionReceipt>();
  const factory: CodexAppServerFactory = async serverOptions => {
    factoryCalls.push(serverOptions);
    const gate = factoryGates.shift();
    if (gate) {
      gate.entered(serverOptions);
      await gate.wait;
    }
    const error = factoryErrors.shift();
    if (error) throw error;
    const address = serverOptions.remoteAddress ?? (serverOptions.listen === 'ws'
      ? `ws://127.0.0.1:${40000 + ++localEndpointSequence}`
      : `unix:///fake-codex-${++localEndpointSequence}.sock`);
    let state = endpointStates.get(address);
    if (!state) {
      state = makeFakeAppServerState();
      state.models = harnessOptions.models ?? [];
      state.internalUsage = harnessOptions.internalUsage;
      state.resumeError = harnessOptions.resumeError;
      state.startError = harnessOptions.startError;
      state.resumeThreadId = harnessOptions.resumeThreadId;
      state.startThreadId = harnessOptions.startThreadId;
      endpointStates.set(address, state);
    }
    transport = new FakeAppServer(serverOptions, threadId, address, state);
    if (serverOptions.listen === 'ws') Object.defineProperty(transport, 'authToken', { value: 'fake-test-token' });
    harnessOptions.onTransport?.(transport, serverOptions);
    return transport;
  };
  const adapter = new CodexBackendAdapter(factory, harnessOptions.flavor, harnessOptions.runtimeHooks);
  const dispatchFences: Array<{ baselineSequence?: number }> = [];
  const savedMetrics: Array<{ runId: string; metrics: RunMetrics }> = [];
  const usage: Array<{ sessionId: string; runId: string | undefined; usage: UsageRecord }> = [];
  const host = {
    getSession: () => session,
    getProject: () => project,
    updateSession: (_id: string, patch: Partial<Session>) => Object.assign(session, patch),
    bumpConfig: vi.fn((_id: string, patch: Partial<Session>) => Object.assign(session, patch, { configRevision: (session.configRevision ?? 0) + 1 })),
    setNativeSessionId: (_id: string, id: string | undefined) => {
      session.nativeSessionId = id;
      session.cursorSessionId = id;
      return session;
    },
    emit: () => undefined,
    emitEvent: () => undefined,
    saveRunMetrics: (runId: string, metrics: RunMetrics) => { savedMetrics.push({ runId, metrics }); },
    findRunIdByCommand: () => undefined,
    findRunIdByNativeMessage: () => undefined,
    journal: new Journal(new DatabaseSync(':memory:')),
    stats: {
      recordUsage: (sessionId: string, runId: string | undefined, record: UsageRecord) => { usage.push({ sessionId, runId, usage: record }); },
      observeEvents: () => undefined,
    },
    getInteractionReceipt: (_sessionId: string, requestId: string) => interactionReceipts.get(requestId),
    saveInteractionReceipt: (_sessionId: string, requestId: string, receipt: import('../../apps/server/src/backends/types.js').NativeInteractionReceipt) => {
      interactionReceipts.set(requestId, receipt);
      return receipt;
    },
    readAttachment: async () => { throw new Error('No attachments in this test'); },
    commitDispatchFence: (_runId: string, binding?: NativeDispatchBinding) => { if (binding) dispatchFences.push({ baselineSequence: binding.baselineSequence }); return {}; },
    isRunCancelled: () => false,
    launchPty: async () => { throw new Error('The fake CLI should not launch a TUI'); },
    terminal: {
      get: async (terminalId: string) => {
        if (terminalId !== session.terminalId || terminalState === 'missing') throw new Error('Terminal not found');
        return { id: terminalId, state: terminalState };
      }, screen: async () => undefined,
      paste: async () => undefined, sendKeys: async () => undefined, stop: async () => undefined,
      observe: () => () => undefined, subscribe: () => () => undefined,
      inspectPane: async (terminalId: string, _sessionId: string, options: { select: (argv: string[], marker: string | undefined) => boolean }) => {
        if (terminalState !== 'running' || terminalId !== session.terminalId) return undefined;
        return (terminalEndpoint ? paneFor(terminalEndpoint) : []).filter(item => options.select(item.argv, undefined));
      },
      withInteraction: async (_id: string, task: (control: never) => Promise<unknown>) => task({} as never),
    },
    withSessionLock: async <T>(_id: string, operation: () => Promise<T> | T) => await operation(),
  } as unknown as NativeBackendHost;
  const send = async (commandId: string, model = 'gpt-5-codex', approval = 'on-request', text = 'Inspect this project', mode = 'code') => {
    const request = {
      session, project, profile, commandId, runId: `run-${commandId}`,
      input: { text, attachmentIds: [], context: [] },
      config: { model, mode, approval },
      commitDispatchFence: (binding?: NativeDispatchBinding) => { dispatchFences.push({ baselineSequence: binding?.baselineSequence }); return {}; },
    } as unknown as NativeBackendSendRequest;
    return await adapter.send(host, request);
  };
  const registerEndpoint = (address: string) => {
    let state = endpointStates.get(address);
    if (!state) {
      state = makeFakeAppServerState();
      state.resumeError = harnessOptions.resumeError;
      state.startError = harnessOptions.startError;
      state.resumeThreadId = harnessOptions.resumeThreadId;
      state.startThreadId = harnessOptions.startThreadId;
      endpointStates.set(address, state);
    }
    const noopOptions: CodexAppServerOptions = {
      executable: 'codex', cwd: project.cwd,
      onNotification: () => undefined, onServerRequest: async () => NO_SERVER_RESPONSE, onExit: () => undefined,
    };
    return new FakeAppServer(noopOptions, threadId, address, state);
  };
  const setTerminalEndpoint = (address: string | undefined) => {
    terminalEndpoint = address;
    terminalState = 'running';
    session.terminalId = 'terminal-associated';
  };
  const deferNextFactory = () => {
    let announce: (options: CodexAppServerOptions) => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<CodexAppServerOptions>(resolve => { announce = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    factoryGates.push({ entered: announce, wait });
    return { entered, release };
  };
  const deferEndpointRequest = (address: string, method: string) => {
    const state = endpointStates.get(address);
    if (!state) throw new Error(`No fake Codex endpoint registered at ${address}`);
    let announce: () => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<void>(resolve => { announce = resolve; });
    const wait = new Promise<void>(resolve => { release = resolve; });
    state.requestGates.set(method, { entered: announce, wait });
    return { entered, release };
  };
  return { adapter, host, project, session, profile, send, paneFor, dispatchFences, savedMetrics, usage, factory, factoryCalls, factoryErrors, registerEndpoint, setTerminalEndpoint, deferNextFactory, deferEndpointRequest, getReceipt: (id: string) => interactionReceipts.get(id), get transport() { return transport; } };
}

function makeBinding(h: ReturnType<typeof makeHarness>, address: string, profile = h.profile): NonNullable<Session['nativeRuntime']> {
  const configuredExecutable = typeof profile.config.executable === 'string' ? profile.config.executable : 'codex';
  const executable = resolveCliExecutable({ command: configuredExecutable }).executable;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([h.project.cwd, profile.id, executable, JSON.stringify(profile.config)]))
    .digest('hex');
  return { address, fingerprint };
}


async function waitFor<T>(read: () => T | undefined, timeoutMs = 1_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error('Timed out waiting for fake Codex protocol event');
}

/** Hooks as the registry serves them, each under the id of the plugin that provides it. */
function hooksOf(owner: string, ...hooks: NativeRuntimeHook[]): ConstructorParameters<typeof CodexBackendAdapter>[2] {
  return { runtimeHooks: backendId => hooks.filter(hook => hook.backendId === backendId).map(hook => ({ owner: owner as `${string}.${string}`, hook })) };
}

// Protocol-control fixture messages parsed from the TRAE rollout error snapshot.
const unmaterializedHistory = 'thread native-thread is not materialized yet; thread/turns/list is unavailable before first user message';
const firstRollout = JSON.parse(readFileSync(new URL('../../apps/server/src/backends/codex/fixtures/traex/rpc/0.217.0/first-rollout-error.json', import.meta.url), 'utf8')) as {
  request: { params: { threadId: string } };
  response: { error: { message: string; code: number } };
};
const missingCurrentRollout = (threadId = firstRollout.request.params.threadId, rpcCode = firstRollout.response.error.code) => Object.assign(
  new Error(firstRollout.response.error.message.replace(firstRollout.request.params.threadId, threadId)), { rpcError: true, rpcCode },
);
const emptyHistory = 'failed to read thread: thread-store internal error: rollout at /tmp/rollout-native-thread.jsonl is empty';
const emptyLineage = 'failed to list thread history: thread-store internal error: failed to read lineage metadata /tmp/rollout-native-thread.jsonl: rollout at /tmp/rollout-native-thread.jsonl is empty';
const emptyMetadata = 'failed to load thread history for thread native-thread: thread-store internal error: failed to read session metadata /tmp/rollout-native-thread.jsonl: rollout at /tmp/rollout-native-thread.jsonl is empty';

export { prime, fakeProbe, FakeAppServer, makeHarness, makeBinding, waitFor, hooksOf, unmaterializedHistory, firstRollout, missingCurrentRollout, emptyHistory, emptyLineage, emptyMetadata };
export { AppError, CodexAppServer, CodexBackendAdapter, CodexSubagents, CodexTurnMetering, DatabaseSync, Journal, JournalLaneWriter, NO_SERVER_RESPONSE, activityOfEvent, basename, codexAccountUsage, codexConfig, codexFlavor, createHash, join, mkdir, mkdtemp, nativeModelEffort, nativeModelFast, parseNativeModelSelection, pullLane, randomUUID, readFile, readFileSync, redeemReset, resolveCliExecutable, rm, rowsOf, tmpdir, traexFlavor, writeFile };
export type { CodexAppServerClient, CodexAppServerFactory, CodexAppServerOptions, CodexFlavor, CodexSessionRuntime, CodexTurns, JsonRpcId, JsonRpcServerRequest, NativeBackendHost, NativeBackendId, NativeBackendProfileConfig, NativeBackendSendRequest, NativeControlMessage, NativeDispatchBinding, NativeInteractionResponse, NativeRuntimeHook, NativeStatus, NativeStreamMessage, Project, RpcTurn, Run, RunMetrics, RuntimeContext, Session, UsageRecord };
