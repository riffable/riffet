// Shared fixtures and the in-memory call-service harness for the agent-calls service split suites.
//
// This file is intentionally NOT named *.test.ts: vitest only collects *.test.ts (see
// vitest.config.ts include), and the production checks (check:layers / check:modules /
// check:perf) scan apps/server/src and packages rather than tests/. Every service*.test.ts
// owns its own `open` handle and its own afterEach cleanup; nothing mutable is shared here.
import { vi } from 'vitest';
import type {
  AgentMember,
  AgentMention,
  ModelInfo,
  NativeBackendCapabilities,
  NativeBackendCatalogEntry,
  NativeBackendId,
  Run,
  Session,
  TimelineRow,
  ToolGroupId,
} from '../../packages/contracts/src/index.js';
import { AppError } from '../../apps/server/src/errors.js';
import { NoticeLog } from '../../apps/server/src/riffet-mcp/notices.js';
import { Store } from '../../apps/server/src/store.js';
import { AgentCallService, type AgentCallDeps, type AgentCallSteerAttempt } from '../../apps/server/src/agent-calls/service.js';
import { seedNativeRun, seedRun } from '../../apps/server/src/store/testing.js';

export const CODEX: NativeBackendCatalogEntry = {
  backendId: 'codex', label: 'Codex', available: true, models: [],
  profiles: [{ id: 'default', backendId: 'codex', name: 'Default', isDefault: true }, { id: 'work', backendId: 'codex', name: 'Work', isDefault: false }],
  capabilities: { consultPermission: 'read-only' } as NativeBackendCapabilities,
};
export const DROID: NativeBackendCatalogEntry = {
  backendId: 'droid', label: 'Droid', available: true, models: [],
  profiles: [{ id: 'default', backendId: 'droid', name: 'Droid', isDefault: true }],
  capabilities: {} as NativeBackendCapabilities,
};
const select = (id: string, category: string, currentValue: string, values: string[]) => ({ id, name: id, category, type: 'select' as const, currentValue, options: values.map(value => ({ value, name: value })) });
export const MODELS: ModelInfo[] = [{
  value: 'gpt-5.5', name: 'GPT-5.5',
  configOptions: [select('effort', 'thought_level', 'medium', ['low', 'medium', 'high']), select('fast', 'model_config', 'false', ['false', 'true'])],
}];

export const text = (value: string) => ({ text: value, attachmentIds: [], context: [] });

/** A server's worth of calls over an in-memory store; turns end when the test says so, with the answer it gives. */
export function harness(members: AgentMember[] = [], options: {
  callerMcpTimeoutSeconds?: AgentCallDeps['callerMcpTimeoutSeconds'];
  beforeOpenReturns?(run: Run): void | Promise<void>;
  beforeRead?(): void | Promise<void>;
  beforeCatalog?(): void | Promise<void>;
  onMessage?(sessionId: string, body: string, commandId: string): void;
  onSteer?(sessionId: string, body: string, commandId: string, store: Store): Promise<AgentCallSteerAttempt> | AgentCallSteerAttempt;
  outlineStatus?: (run: Run) => 'running' | 'completed';
  worktreePath?: string;
} = {}) {
  const store = new Store(':memory:');
  const notices = new NoticeLog(store);
  const project = store.createProject('/tmp/agent-calls', 'Example');
  const answers = new Map<string, string>();
  const progress = new Map<string, TimelineRow[]>();
  const pageRequests: Array<Record<string, unknown>> = [];
  const messages: Array<{ sessionId: string; text: string; commandId: string }> = [];
  const cancel = vi.fn((_sessionId: string, runId: string) => {
    const cancelled = seedNativeRun(store, runId, ['queued', 'preparing'], { delivery: 'cancelled' }, { state: 'cancelled' });
    if (!cancelled) throw new AppError('RUN_ALREADY_DISPATCHED', 'The message may already be running');
  });
  const interruptRun = vi.fn(async (sessionId: string, runId: string) => {
    seedNativeRun(store, runId, ['observed'], { delivery: 'cancelled', stage: 'interrupted' }, { state: 'interrupted' });
    store.updateSession(sessionId, { state: 'idle' });
  });
  const deps: AgentCallDeps = {
    store,
    team: () => ({ list: () => members, find: id => members.find(item => item.id === id) }),
    timeline: {
      ready: async () => {
        await options.beforeRead?.();
        return { generation: 'g', headSeq: 0 };
      },
      outline: sessionId => ({
        generation: 'g',
        turnCount: 0,
        turns: store.listRuns(sessionId).map(run => ({
          turn: run.id,
          turnId: run.id,
          startPos: 0,
          endPos: 500,
          status: options.outlineStatus ? options.outlineStatus(run) : 'completed' as const,
          at: run.createdAt,
          rows: 0,
          runId: run.id,
        })),
      }),
      turnText: (_sessionId, turn) => answers.has(turn) ? { question: '', answer: answers.get(turn)! } : undefined,
      page: (sessionId, _lane, request) => {
        pageRequests.push(request as unknown as Record<string, unknown>);
        return { generation: 'g', rows: progress.get(sessionId) ?? [], hasBefore: false, hasAfter: false };
      },
    },
    orchestration: {
      async start(body, first, origin, ids, startOptions) {
        const { session, run } = store.createNativeSubmission(ids.sessionId, {
          projectId: body.projectId!, title: body.title, backendId: body.backendId as 'codex', origin,
          ...(startOptions?.screenDevice
            ? { toolGroups: [`call-screen:${startOptions.screenDevice}` as const] }
            : Array.isArray(body.toolGroups) && body.toolGroups.length
              ? { toolGroups: body.toolGroups as ToolGroupId[] }
              : {}),
          ...(body.agentMemberId ? { agentMemberId: body.agentMemberId } : {}),
          ...(body.backendProfileId ? { backendProfileId: body.backendProfileId } : {}), ...(body.model ? { model: body.model } : {}), ...(body.approval ? { approval: body.approval } : {}),
        }, ids.commandId, text(first), undefined, startOptions);
        await options.beforeOpenReturns?.(run);
        return session;
      },
      message(sessionId, body, commandId) {
        options.onMessage?.(sessionId, body, commandId);
        messages.push({ sessionId, text: body, commandId });
        return store.acceptNativeRun(sessionId, commandId, text(body), { mode: 'default' });
      },
      ...(options.onSteer ? {
        async steer(sessionId: string, body: string, commandId: string) {
          return await options.onSteer!(sessionId, body, commandId, store);
        },
      } : {}),
    },
    agents: async () => [CODEX, DROID],
    capabilities: async backendId => backendId === CODEX.backendId ? CODEX.capabilities : DROID.capabilities,
    callerMcpTimeoutSeconds: options.callerMcpTimeoutSeconds,
    catalog: async backendId => {
      await options.beforeCatalog?.();
      return backendId === CODEX.backendId ? ({ ...CODEX, models: MODELS, defaultModel: 'gpt-5.5' }) : DROID;
    },
    usage: async () => undefined,
    worktree: async originProjectId => {
      if (!options.worktreePath) throw new AppError('NO_WORKTREE', 'not in this test');
      return store.createProject(options.worktreePath, 'Call worktree', { originProjectId, branch: 'riffet/call' });
    },
    cancel,
    interruptRun,
    notify: input => {
      if (input.key) notices.upsert(input.key, { ...input, source: 'agent' });
      else notices.add({ ...input, source: 'agent' });
    },
    resolveNotice: key => { notices.removeByKey(key); },
    pruneNotices: predicate => { notices.removeWhere(predicate); },
    label: backendId => backendId === 'codex' ? 'Codex' : backendId === 'droid' ? 'Droid' : backendId,
    isModelChat: backendId => backendId === 'chat',
  };
  const service = new AgentCallService(deps);
  /** A conversation of the owner's whose first message mentions `agents`; its turn has ended. */
  const caller = (agents?: AgentMention[], agentMemberId?: string, backendId: NativeBackendId = 'claude'): Session => {
    const { session, run } = store.createNativeSubmission(crypto.randomUUID(), { projectId: project.id, title: 'Caller', backendId, ...(agentMemberId ? { agentMemberId } : {}) }, crypto.randomUUID(), { ...text('look at this'), ...(agents ? { agents } : {}) });
    seedRun(store, run.id, { state: 'completed' });
    return store.updateSession(session.id, { state: 'idle' });
  };
  const finish = (run: Pick<Run, 'id'>, answer: string) => { answers.set(run.id, answer); seedRun(store, run.id, { state: 'completed' }); };
  const start = (run: Run) => {
    seedNativeRun(store, run.id, ['queued'], { delivery: 'observed', nativeTurnId: `turn-${run.id}` }, { state: 'running' });
    store.updateSession(run.sessionId, { state: 'running' });
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  return { store, notices, deps, project, service, caller, finish, start, settle, messages, cancel, interruptRun, progress, pageRequests };
}
