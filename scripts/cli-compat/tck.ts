import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type {
  NativeActivity,
  NativeBackendCapabilities,
  NativeBackendCatalogEntry,
  NativeBackendId,
  NativeInteraction,
  NativeRunRecovery,
  NativeSlashCatalog,
  NativeStatus,
  NativeStopRequest,
  Run,
  Session,
  SyncFrame,
  SyncLane,
  TimelineChanges,
  TimelineRow,
} from '../../packages/contracts/src/index.js';
import { CLIENT_FEATURES_HEADER } from '../../packages/contracts/src/protocol.js';
import { isLiveActivity } from '../../packages/plugin-api/src/kit/activity.js';
import { parseVersion } from '../../packages/plugin-api/src/kit/cli-version.js';
import { createApp } from '../../apps/server/src/app.js';
import { listWorkbenchAppServers } from '../../apps/server/src/backends/shared/app-server-daemons.js';
import type { NativeBackendTraits, NativePrewarmResult } from '../../apps/server/src/backends/types.js';
import {
  answerChecks,
  laneOutline,
  laneRows,
  openLane,
  seqChecks,
  subagentLanes,
  type Check,
  type LaneStream,
  type ProbeServer,
} from '../probe-sync-e2e-lib.js';
import type { BackendCompatSpec } from './backends/adapters.js';
import { collectObservedRawVocabulary, type VocabularySnapshot } from './drift.js';
import type { BackendTier, CompatRunMode, ScenarioId, ScenarioStatus, ScenarioVerdict } from './manifest.js';
import { currentTurnToolResults, isRecord, MockLlmHub, registerTckScripts, replyText, routeByTag } from './mock-llm/index.js';
import {
  applyIsolatedProcessEnv,
  assertIsolatedPath,
  createCompatSandbox,
  createHangingStubExecutable,
  type CompatSandbox,
} from './sandbox.js';

const execFileAsync = promisify(execFile);

export type TckCategory =
  | 'probe-lifecycle'
  | 'basic-rich'
  | 'tools-approval'
  | 'steer-interrupt'
  | 'subagent-bg'
  | 'slash-config'
  | 'restart-fault-upgrade'
  | 'extensions-mcp-sidechat';

export const TCK_CATEGORY_LABELS: Record<TckCategory, string> = {
  'probe-lifecycle': '1. 探测与生命周期',
  'basic-rich': '2. 基础与富对话',
  'tools-approval': '3. 工具与审批闭环',
  'steer-interrupt': '4. Steer、排队与打断',
  'subagent-bg': '5. Subagent 与后台任务',
  'slash-config': '6. 斜杠、压缩与动态配置',
  'restart-fault-upgrade': '7. 重启、故障与跨版本',
  'extensions-mcp-sidechat': '8. 扩展、MCP 与辅助对话',
};

export type TckTraitRequirement =
  | 'survivesRestart'
  | 'prewarm'
  | 'backgroundTasks'
  | 'subagents'
  | 'slashCompact'
  | 'slashClear'
  | 'sideChat';

export interface TckScenarioRequirements {
  /** Scenario requires MockLlmHub deterministic scripting (Tier B/C skip without `--live`). */
  mockLlm?: boolean;
  /** Scenario specifically injects mock-only faults/barriers that cannot be forced on a live model. */
  mockLlmOnly?: boolean;
  /** Scenario requires specific backend capabilities from `/api/backends/:id/catalog`. */
  capabilities?: Array<keyof NativeBackendCapabilities>;
  /** Scenario requires specific driver traits / derived capabilities. */
  traits?: TckTraitRequirement[];
  /** Scenario requires `--prev-bin <path>` for cross-version resume. */
  prevBin?: boolean;
  /** Scenario only runs when `--live` is enabled. */
  liveOnly?: boolean;
  /** Scenario needs persistent (non-tmp) stateDir so tmux survives `app.close()`. */
  persistentStateDir?: boolean;
}

export interface ScenarioRunOutput {
  ok: boolean;
  /** Optional explicit verdict override (e.g. `not-applicable` discovered at runtime). */
  status?: ScenarioStatus;
  note?: string;
  checks: Check[];
}

export interface TckScenarioDefinition {
  readonly id: ScenarioId;
  readonly category: TckCategory;
  readonly title: string;
  readonly requires: TckScenarioRequirements;
  run(ctx: TckContext): Promise<ScenarioRunOutput>;
}

export interface TckApplicabilityInput {
  tier: BackendTier;
  live: boolean;
  /** The backend's profile can run against the mock hub (a tier B/C backend with an offline protocol module). */
  offlineMock?: boolean;
  prevBin?: string;
  capabilities: Partial<NativeBackendCapabilities>;
  traits: Partial<NativeBackendTraits>;
  supportsSideChat: boolean;
  supportsBackgroundTasks?: boolean;
  supportsSubagents?: boolean;
}

export type TckApplicabilityDecision =
  | { run: true }
  | { run: false; verdict: ScenarioVerdict };

export interface CompatServer extends ProbeServer {
  call: <T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => Promise<T>;
  callRaw: (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
  ) => Promise<{ statusCode: number; body: string; json: unknown }>;
}

export interface TckContext {
  readonly spec: BackendCompatSpec;
  readonly sandbox: CompatSandbox;
  readonly mockHub: MockLlmHub;
  server: CompatServer;
  readonly projectId: string;
  readonly profileId: string;
  readonly model?: string;
  readonly capabilities: NativeBackendCapabilities;
  readonly traits: NativeBackendTraits;
  readonly catalog: NativeBackendCatalogEntry;
  readonly timeoutMs: number;
  readonly live: boolean;
  readonly bin?: string;
  readonly prevBin?: string;
  readonly trackedSessions: Set<string>;
  readonly trackedRuns: Set<string>;
  readonly liveStreams: Map<string, LaneStream>;
  /** Boots a fresh in-process Riffet server over the same `sandbox.stateDir` (for restart scenarios). */
  rebootServer(): Promise<CompatServer>;
  /** Opens a new native session on the active server, tracking it and its Sync v3 main lane stream. */
  createSession(options?: {
    title?: string;
    approval?: string;
    mode?: string;
    model?: string;
    profileId?: string;
  }): Promise<{ session: Session; stream: LaneStream }>;
  /** Sends a message and returns the accepted Run immediately (does not wait for completion). */
  sendMessage(
    sessionId: string,
    text: string,
    extra?: { attachments?: Array<{ id: string }>; commandId?: string },
  ): Promise<Run>;
  /** Sends a message and waits for the run to reach a terminal state. */
  sendAndWait(
    sessionId: string,
    text: string,
    extra?: { attachments?: Array<{ id: string }>; timeoutMs?: number },
  ): Promise<Run>;
  /** Waits for a specific run to reach a terminal state. */
  waitForRun(runId: string, timeoutMs?: number): Promise<Run>;
  /**
   * Waits (best effort, 20 s) until the run shows as running (`observed`): the earliest moment a user can press Stop on it. It does not wait for
   * the backend to name an active turn; a stop rejected in between is a defect the scenario must surface.
   */
  waitForObserved(runId: string): Promise<void>;
  /** Waits until session phase reaches one of the target phases. */
  waitForPhase(sessionId: string, phases: readonly NativeStatus['phase'][], timeoutMs?: number): Promise<NativeStatus>;
  /** Waits until an interaction card appears (preferring `protocol` transport when backend uses `both`). */
  waitForInteraction(sessionId: string, timeoutMs?: number): Promise<NativeInteraction>;
  /** Builds a valid `NativeStopRequest` for `/cancel` or `/interrupt-and-send`. */
  buildStopRequest(sessionId: string): NativeStopRequest;
  /** Extracts concatenated assistant text from a timeline snapshot. */
  latestAssistantText(sessionId: string, lane?: SyncLane): Promise<string>;
}

export interface ScenarioExecutionResult {
  id: ScenarioId;
  category: TckCategory;
  title: string;
  verdict: ScenarioVerdict;
  durationMs: number;
  checks: Check[];
}

export interface TckSuiteOptions {
  spec: BackendCompatSpec;
  scenarios?: readonly ScenarioId[];
  bin?: string;
  prevBin?: string;
  model?: string;
  live?: boolean;
  keep?: boolean;
  timeoutSeconds?: number;
  /** Cursor only: whether the mock server asks the CLI to run backend-driven hooks (`server`) or never does (`none`, a gateway). */
  cursorHooks?: 'server' | 'none';
  onScenarioDone?: (result: ScenarioExecutionResult) => void;
}

export interface TckSuiteReport {
  backendId: string;
  tier: BackendTier;
  mode: CompatRunMode;
  cliVersion?: string;
  os: string;
  startedAt: string;
  finishedAt: string;
  results: ScenarioExecutionResult[];
  summary: Record<ScenarioStatus, number>;
  observedVocabulary: VocabularySnapshot;
  leakedTmux: boolean;
  /** What the run was, beyond mode and version (the Cursor mock's hook variant); recorded into the manifest. */
  notes?: string;
}

const ALL_CLIENT_FEATURES = 'pi-agent,antigravity-agent,plugin-agents,quick-chat,projectless-tasks';
const TERMINAL_RUN_STATES = new Set<Run['state']>(['completed', 'failed', 'cancelled', 'interrupted']);
const INTERRUPTED_RUN_STATES = new Set<Run['state']>(['interrupted', 'cancelled']);
const GATEWAY_BACKENDS = new Set(['claude', 'codex', 'pi', 'dsh']);
const THINKING_PROTOCOLS = new Set(['anthropic-messages', 'openai-responses', 'google-generative-ai']);

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function until<T>(
  predicate: () => Promise<T | undefined | false> | T | undefined | false,
  options: { timeoutMs: number; intervalMs?: number; describe: () => string },
): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  const intervalMs = options.intervalMs ?? 120;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value !== undefined && value !== false) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  const extra = lastError instanceof Error ? ` (last error: ${lastError.message})` : '';
  throw new Error(`Timed out after ${options.timeoutMs}ms: ${options.describe()}${extra}`);
}

function capabilitySatisfied(
  capabilities: Partial<NativeBackendCapabilities>,
  key: keyof NativeBackendCapabilities,
): boolean {
  const value = capabilities[key];
  if (key === 'interactionTransport') {
    return value !== undefined && value !== 'none';
  }
  if (key === 'modes' || key === 'permissions' || key === 'slashCommands' || key === 'consumesProtocols') {
    return Array.isArray(value) && value.length > 0;
  }
  if (key === 'extensionToggles') {
    const toggles = value as { mcp?: boolean; skills?: boolean } | undefined;
    return Boolean(toggles?.mcp || toggles?.skills);
  }
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  return value === true;
}

/**
 * Pure capability-driven 4-state applicability evaluator:
 * - Missing required capability or trait -> `not-applicable`
 * - Missing prerequisite (`--prev-bin`, `--live` on Tier B/C, mock-only scenario in live mode) -> `not-exercised`
 * - Otherwise -> `{ run: true }`
 */
export function evaluateScenarioApplicability(
  scenario: Pick<TckScenarioDefinition, 'id' | 'requires'>,
  env: TckApplicabilityInput,
): TckApplicabilityDecision {
  const req = scenario.requires;

  if (req.capabilities) {
    for (const cap of req.capabilities) {
      if (!capabilitySatisfied(env.capabilities, cap)) {
        return {
          run: false,
          verdict: { status: 'not-applicable', note: `capability "${String(cap)}" is not supported` },
        };
      }
    }
  }

  if (req.traits) {
    for (const trait of req.traits) {
      switch (trait) {
        case 'survivesRestart':
          if (env.traits.survivesRestart !== true) {
            return {
              run: false,
              verdict: { status: 'not-applicable', note: 'backend does not declare traits.survivesRestart' },
            };
          }
          break;
        case 'prewarm':
          if (env.capabilities.supportsPrewarm !== true) {
            return {
              run: false,
              verdict: { status: 'not-applicable', note: 'backend does not declare supportsPrewarm' },
            };
          }
          break;
        case 'backgroundTasks':
          if (env.supportsBackgroundTasks === false) {
            return {
              run: false,
              verdict: { status: 'not-applicable', note: 'backend does not support background tasks' },
            };
          }
          break;
        case 'subagents':
          if (env.supportsSubagents === false) {
            return {
              run: false,
              verdict: { status: 'not-applicable', note: 'backend does not support subagents' },
            };
          }
          break;
        case 'slashCompact':
          if (!env.capabilities.compactCommand) {
            return {
              run: false,
              verdict: { status: 'not-applicable', note: 'backend does not expose compactCommand' },
            };
          }
          break;
        case 'slashClear':
          if (env.traits.startsNewTopic !== true && env.capabilities.supportsStandingMember !== true) {
            return {
              run: false,
              verdict: { status: 'not-applicable', note: 'backend does not declare startsNewTopic / /clear' },
            };
          }
          break;
        case 'sideChat':
          if (!env.supportsSideChat) {
            return {
              run: false,
              verdict: { status: 'not-applicable', note: 'backend does not support side-chat discussions' },
            };
          }
          break;
      }
    }
  }

  if (req.prevBin && !env.prevBin) {
    return {
      run: false,
      verdict: { status: 'not-exercised', note: 'requires --prev-bin <path> for cross-version resume' },
    };
  }

  if (req.liveOnly && !env.live) {
    return {
      run: false,
      verdict: { status: 'not-exercised', note: 'requires --live mode' },
    };
  }

  if (env.live && req.mockLlmOnly) {
    return {
      run: false,
      verdict: { status: 'not-exercised', note: 'deterministic mock-llm fault/barrier scenario skipped in --live mode' },
    };
  }

  if ((env.tier === 'B' || env.tier === 'C') && !env.live && !env.offlineMock && req.mockLlm) {
    return {
      run: false,
      verdict: {
        status: 'not-exercised',
        note: `Tier ${env.tier} backend requires --live mode for conversation scenarios`,
      },
    };
  }

  return { run: true };
}

/**
 * Enables a required built-in plugin via `PATCH /api/integrations/:id` using `{ enablement: 'on' }`.
 * Throws immediately on any non-2xx response so contract mismatches (e.g. 400) are never swallowed.
 */
export async function enableBuiltinPluginIfNeeded(
  callRaw: CompatServer['callRaw'],
  pluginId: string | undefined,
  refresh?: () => Promise<void>,
): Promise<void> {
  if (!pluginId) return;
  const res = await callRaw(
    'PATCH',
    `/api/integrations/${encodeURIComponent(pluginId)}`,
    { enablement: 'on' },
  );
  if (res.statusCode >= 300) {
    throw new Error(
      `Failed to enable built-in plugin "${pluginId}": PATCH /api/integrations/${pluginId} returned ${res.statusCode} ${res.body}`,
    );
  }
  await refresh?.();
}

/**
 * Boots an isolated in-process Riffet server, enabling any required built-in plugin and honoring
 * `RIFFET_DEV_PLUGINS` for out-of-tree plugin backends.
 */
export async function bootCompatServer(
  stateDir: string,
  options: { cliPath?: string; requiresPlugin?: string } = {},
): Promise<CompatServer> {
  assertIsolatedPath(stateDir);
  const services = await createApp({
    stateDir,
    auth: false,
    sweepHostTmux: false,
    ...(options.cliPath ? { cliPath: options.cliPath } : {}),
  });
  await services.app.listen({ host: '127.0.0.1', port: 0 });
  const port = (services.app.server.address() as { port: number }).port;
  const host = `127.0.0.1:${port}`;
  const origin = {
    [CLIENT_FEATURES_HEADER]: ALL_CLIENT_FEATURES,
    host,
    origin: `http://${host}`,
  };
  const status = await services.app.inject({ url: '/api/auth/status', headers: origin });
  const cookie = String(status.headers['set-cookie']).split(';')[0]!;
  const csrfToken = String(status.json().csrfToken);
  const headers = { ...origin, cookie, 'x-csrf-token': csrfToken };

  const callRaw = async (
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
  ): Promise<{ statusCode: number; body: string; json: unknown }> => {
    const response = await services.app.inject({
      method,
      url,
      headers,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    let json: unknown;
    try {
      json = response.body ? response.json() : undefined;
    } catch {
      json = undefined;
    }
    return { statusCode: response.statusCode, body: response.body, json };
  };

  const call = async <T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    url: string,
    payload?: unknown,
  ): Promise<T> => {
    const res = await callRaw(method, url, payload);
    if (res.statusCode >= 400) {
      throw new Error(`${method} ${url}: ${res.statusCode} ${res.body}`);
    }
    return res.json as T;
  };

  await enableBuiltinPluginIfNeeded(callRaw, options.requiresPlugin, () => services.plugins.refresh());

  return {
    services,
    port,
    cookie,
    call,
    callRaw,
    close: () => services.app.close(),
  };
}

function chooseApprovalAction(interaction: NativeInteraction, kind: 'allow' | 'deny'): string {
  if (kind === 'allow') {
    const byId = interaction.actions.find(a =>
      /^(allow|approve|proceed_once|accept|yes|submit|confirm)$/i.test(a.id),
    );
    if (byId) return byId.id;
    const primary = interaction.actions.find(a => a.tone === 'primary');
    if (primary) return primary.id;
    return interaction.actions[0]?.id ?? 'allow';
  }
  const byId = interaction.actions.find(a =>
    /^(deny|reject|decline|cancel|no)$/i.test(a.id),
  );
  if (byId) return byId.id;
  const danger = interaction.actions.find(a => a.tone === 'danger');
  if (danger) return danger.id;
  return interaction.actions.at(-1)?.id ?? 'deny';
}

function chooseQuestionAction(interaction: NativeInteraction): { action: string; selectedIds?: string[] } {
  const action =
    interaction.actions.find(a => /^(answer|submit|allow|confirm)$/i.test(a.id))?.id
    ?? interaction.actions.find(a => a.tone === 'primary')?.id
    ?? interaction.actions[0]?.id
    ?? 'answer';
  const staging = interaction.options.find(opt => /staging/i.test(opt.label)) ?? interaction.options[0];
  return {
    action,
    ...(staging ? { selectedIds: [staging.id] } : {}),
  };
}

async function deliveredUserRows(ctx: TckContext, sessionId: string, prompt: string) {
  const { rows } = await laneRows(ctx.server, sessionId);
  return rows.filter(row => row.kind === 'user' && !row.pending && row.text === prompt);
}

async function waitForSettle(): Promise<void> {
  await sleep(600);
}

// ---------------------------------------------------------------------------
// All 40 Standard TCK Scenarios (aligned 1-to-1 with `TCK_SCENARIO_IDS`)
// ---------------------------------------------------------------------------

export const TCK_SCENARIOS: readonly TckScenarioDefinition[] = [
  // =========================================================================
  // 1. 探测与生命周期
  // =========================================================================
  {
    id: 'probe-basic',
    category: 'probe-lifecycle',
    title: 'CLI availability & version probe',
    requires: {},
    async run(ctx) {
      const entry = await ctx.server.call<NativeBackendCatalogEntry>(
        'GET',
        `/api/backends/${encodeURIComponent(ctx.spec.id)}/catalog?projectId=${encodeURIComponent(ctx.projectId)}&profileId=${encodeURIComponent(ctx.profileId)}`,
      );
      const parsed = parseVersion(entry.cliVersion?.version);
      const checks: Check[] = [
        { name: 'catalog available === true', ok: entry.available === true, detail: entry.reason ?? entry.available },
        {
          name: 'cliVersion is readable and parseable',
          ok: Boolean(entry.cliVersion?.version && parsed),
          detail: entry.cliVersion,
        },
      ];
      return {
        ok: checks.every(c => c.ok),
        note: entry.cliVersion?.version ? `version=${entry.cliVersion.version}` : entry.reason,
        checks,
      };
    },
  },

  {
    id: 'probe-timeout-recovery',
    category: 'probe-lifecycle',
    title: 'Hanging CLI stub probe terminates within timeout budget',
    requires: {},
    async run(ctx) {
      const stubPath = await createHangingStubExecutable(ctx.sandbox.stubsDir, `hang-${randomUUID().slice(0, 8)}`);
      const tempProfileId = `compat-hang-${randomUUID().slice(0, 8)}`;
      const startedAt = Date.now();
      let catalogRes: { statusCode: number; json: unknown; body: string } | undefined;
      try {
        await ctx.server.call('POST', `/api/backends/${encodeURIComponent(ctx.spec.id)}/profiles`, {
          id: tempProfileId,
          name: 'Compat Hanging Stub',
          executable: stubPath,
        });
        catalogRes = await ctx.server.callRaw(
          'GET',
          `/api/backends/${encodeURIComponent(ctx.spec.id)}/catalog?projectId=${encodeURIComponent(ctx.projectId)}&profileId=${encodeURIComponent(tempProfileId)}`,
        );
      } finally {
        await ctx.server.callRaw(
          'DELETE',
          `/api/backends/${encodeURIComponent(ctx.spec.id)}/profiles/${encodeURIComponent(tempProfileId)}`,
        );
      }
      const elapsedMs = Date.now() - startedAt;
      const entry = catalogRes?.json as NativeBackendCatalogEntry | undefined;
      const bounded = elapsedMs < 45_000;
      const unavailable = catalogRes !== undefined && (catalogRes.statusCode >= 400 || entry?.available === false);
      const checks: Check[] = [
        { name: 'probe returned within timeout budget (<45s)', ok: bounded, detail: { elapsedMs } },
        { name: 'hanging stub reported unavailable/error', ok: unavailable, detail: { status: catalogRes?.statusCode, available: entry?.available, reason: entry?.reason } },
      ];
      return {
        ok: checks.every(c => c.ok),
        note: `elapsed=${elapsedMs}ms`,
        checks,
      };
    },
  },

  {
    id: 'prewarm-hit-miss',
    category: 'probe-lifecycle',
    title: 'Prewarm hit and cold-start miss on config change',
    requires: { mockLlm: true, traits: ['prewarm'] },
    async run(ctx) {
      const config = {
        projectId: ctx.projectId,
        backendId: ctx.spec.id,
        backendProfileId: ctx.profileId,
        ...(ctx.model ? { model: ctx.model } : {}),
      };
      const claims = new Set<string>();
      const prepare = async () => {
        const ask = (claimId?: string) => ctx.server.call<NativePrewarmResult>('POST', '/api/native/prewarm', { ...config, claimId });
        const first = await ask();
        if (first.claimId) claims.add(first.claimId);
        if (first.state === 'skipped') throw new Error(`Prewarm skipped: ${first.reason}`);
        if (first.state === 'ready') return first;
        return until(async () => {
          const result = await ask(first.claimId);
          return result.state === 'ready' && result.claimId === first.claimId && result;
        }, { timeoutMs: ctx.timeoutMs, describe: () => 'the original prewarm lease to become ready' });
      };
      const servers = async () => {
        if (ctx.live || ctx.spec.id !== 'traex') return [];
        const dir = join(ctx.sandbox.cliHome, '.riffet', 'traex', 'endpoints');
        return (await listWorkbenchAppServers([dir])).filter(server => server.tokenFile).map(server => server.address);
      };
      try {
        const first = await prepare();
        const beforeHit = await servers();
        const { session } = await ctx.createSession({ title: 'TCK prewarm hit' });
        const run1 = await ctx.sendAndWait(session.id, '[TCK:basic-turn] prewarm-hit');
        const second = await prepare();
        const beforeMiss = await servers();
        const { session: miss } = await ctx.createSession({ title: 'TCK prewarm miss', approval: ctx.spec.approvalModes?.ask });
        const run2 = await ctx.sendAndWait(miss.id, '[TCK:basic-turn] prewarm-miss');
        const checks: Check[] = [
          { name: 'warm-claimed turn completed', ok: run1.state === 'completed', detail: run1.state },
          { name: 'mismatched config cold-start turn completed', ok: run2.state === 'completed', detail: run2.state },
        ];
        if (!ctx.live && ctx.spec.id === 'traex') {
          const hitAddress = ctx.server.services.store.getSession(session.id).nativeRuntime?.address;
          const missAddress = ctx.server.services.store.getSession(miss.id).nativeRuntime?.address;
          checks.push({ name: 'hit reused the ready app-server and miss started another', ok: Boolean(
            hitAddress && beforeHit.includes(hitAddress) && missAddress && !beforeMiss.includes(missAddress),
          ) });
          const remaining = await prepare();
          checks.push({ name: 'matching session consumed the first lease', ok: Boolean(first.claimId && second.claimId && first.claimId !== second.claimId) },
            { name: 'different permission left the second lease ready', ok: remaining.claimId === second.claimId });
        }
        return { ok: checks.every(c => c.ok), checks };
      } finally {
        for (const claimId of claims) {
          await ctx.server.call('POST', '/api/native/prewarm/release', { backendId: ctx.spec.id, claimId });
        }
      }
    },
  },

  // =========================================================================
  // 2. 基础与富对话
  // =========================================================================
  {
    id: 'basic-turn',
    category: 'basic-rich',
    title: 'Single basic turn, commandId claim, and Sync v3 delivery',
    requires: { mockLlm: true },
    async run(ctx) {
      const { session } = await ctx.createSession({ title: 'TCK basic-turn' });
      const prompt = ctx.live ? 'Reply with exactly the token TCK_BASIC_OK.' : '[TCK:basic-turn] ping';
      const afterId = ctx.mockHub.requests().at(-1)?.id ?? 0;
      const run = await ctx.sendAndWait(session.id, prompt);
      await waitForSettle();
      const rows = await laneRows(ctx.server, session.id);
      const userRows = rows.rows.filter(r => r.kind === 'user');
      const answer = await ctx.latestAssistantText(session.id);

      const checks: Check[] = [
        { name: 'run completed', ok: run.state === 'completed', detail: run.error ?? run.state },
        ...(!ctx.live ? [{
          name: 'mock received this prompt',
          ok: ctx.mockHub.requests(req => req.id > afterId && req.lastUserText.includes(prompt)).length > 0,
        }] : []),
        { name: 'exactly one user row recorded', ok: userRows.length === 1, detail: { count: userRows.length } },
        {
          name: 'assistant answer delivered',
          ok: ctx.live ? answer.trim().length > 0 : answer.includes('TCK_BASIC_OK'),
          detail: answer.slice(0, 120),
        },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'multi-turn',
    category: 'basic-rich',
    title: 'Multi-turn conversation retains history across turns',
    requires: { mockLlm: true },
    async run(ctx) {
      const { session } = await ctx.createSession({ title: 'TCK multi-turn' });
      const run1 = await ctx.sendAndWait(session.id, '[TCK:multi-turn] remember=ALPHA_42');
      const run2 = await ctx.sendAndWait(session.id, '[TCK:multi-turn] recall second turn');
      await waitForSettle();
      const answer = await ctx.latestAssistantText(session.id);
      const outline = await laneOutline(ctx.server, session.id);

      const checks: Check[] = [
        { name: 'turn 1 completed', ok: run1.state === 'completed', detail: run1.state },
        { name: 'turn 2 completed', ok: run2.state === 'completed', detail: run2.state },
        { name: 'outline has 2 turns', ok: outline.turnCount >= 2, detail: { turnCount: outline.turnCount } },
        {
          name: 'second answer reflects multi-turn context',
          ok: ctx.live ? answer.trim().length > 0 : answer.includes('TCK_MULTI_TURN_2') && answer.includes('ALPHA_42'),
          detail: answer.slice(0, 160),
        },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'multiline-boundary',
    category: 'basic-rich',
    title: 'Multiline paste containing horizontal rules does not split prompt boundary',
    requires: { mockLlm: true },
    async run(ctx) {
      const { session } = await ctx.createSession({ title: 'TCK multiline-boundary' });
      const prompt = [
        '[TCK:multiline-boundary]',
        'section one',
        '────────────────────────────────────────',
        'section two',
        'TAIL_SENTINEL_99',
      ].join('\n');
      const run = await ctx.sendAndWait(session.id, prompt);
      await waitForSettle();
      const answer = await ctx.latestAssistantText(session.id);
      const rows = await laneRows(ctx.server, session.id);
      const userRows = rows.rows.filter(r => r.kind === 'user');

      const checks: Check[] = [
        { name: 'run completed', ok: run.state === 'completed', detail: run.state },
        { name: 'multiline input stays a single user row', ok: userRows.length === 1, detail: { count: userRows.length } },
        {
          name: 'model received rule and tail line intact',
          ok: ctx.live
            ? answer.trim().length > 0
            : answer.includes('TCK_MULTILINE_OK') && answer.includes('hasRule=true')
              && (ctx.spec.protocol === 'google-generative-ai' ? answer.endsWith(' tail=TAIL_SENTINEL_99') : answer.includes('TAIL_SENTINEL_99')),
          detail: answer.slice(0, 160),
        },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'image-attachment',
    category: 'basic-rich',
    title: 'Image attachment reaches LLM request without silent degradation',
    requires: { mockLlm: true },
    async run(ctx) {
      const pngBytes = readFileSync(ctx.sandbox.imagePath);
      const uploaded = await ctx.server.call<{ id: string; path: string }>(
        'POST',
        `/api/projects/${encodeURIComponent(ctx.projectId)}/attachments`,
        {
          name: 'red-square.png',
          mimeType: 'image/png',
          dataBase64: pngBytes.toString('base64'),
          width: 1,
          height: 1,
        },
      );
      const { session } = await ctx.createSession({
        title: 'TCK image-attachment',
        approval: !ctx.live && ctx.spec.id === 'claude' ? ctx.spec.approvalModes?.auto : undefined,
      });
      const beforeCount = ctx.mockHub.requests().length;
      const run = await ctx.sendAndWait(session.id, '[TCK:image-attachment] inspect image', {
        attachments: [{ id: uploaded.id }],
      });
      await waitForSettle();
      const newReqs = ctx.mockHub.requests().slice(beforeCount);
      const sawImagePayload = newReqs.some(r => r.hasImage === true);
      const answer = await ctx.latestAssistantText(session.id);

      const checks: Check[] = [
        { name: 'run completed', ok: run.state === 'completed', detail: run.state },
        {
          name: 'mock LLM observed image payload (hasImage === true)',
          ok: ctx.live ? answer.trim().length > 0 : sawImagePayload,
          detail: { requests: newReqs.length, hasImage: sawImagePayload },
        },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'rich-stream',
    category: 'basic-rich',
    title: 'Rich stream with thinking/narration, wide table, and draft promotion',
    requires: { mockLlm: true },
    async run(ctx) {
      const { session } = await ctx.createSession({ title: 'TCK rich-stream' });
      const run = await ctx.sendAndWait(session.id, '[TCK:rich-stream] narration=true');
      await waitForSettle();
      const rows = await laneRows(ctx.server, session.id);
      const answer = await ctx.latestAssistantText(session.id);
      const assistantRows = rows.rows.filter(
        (r): r is Extract<TimelineRow, { kind: 'assistant' }> => r.kind === 'assistant',
      );
      const expectsThinking = !ctx.live && THINKING_PROTOCOLS.has(ctx.spec.protocol);
      const sawThoughtOrNarration = rows.rows.some(r => r.kind === 'thought')
        || assistantRows.some(r => r.text.includes('Checking workspace status'));

      const checks: Check[] = [
        { name: 'run completed', ok: run.state === 'completed', detail: run.state },
        {
          name: 'rich answer with wide markdown table delivered',
          ok: ctx.live
            ? answer.trim().length > 0
            : answer.includes('TCK_RICH_STREAM_OK') && answer.includes('Column A') && answer.includes('epsilon-value-05'),
          detail: answer.slice(0, 160),
        },
        ...(expectsThinking
          ? [{
            name: 'thinking or narration block observed in timeline',
            ok: sawThoughtOrNarration,
            detail: { rowKinds: [...new Set(rows.rows.map(r => r.kind))] },
          }]
          : []),
        {
          name: 'draft promoted without duplicate assistant rows',
          ok: assistantRows.length >= 1 && assistantRows.filter(r => r.text.includes('TCK_RICH_STREAM_OK')).length <= 1,
          detail: { assistantRowCount: assistantRows.length },
        },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  // =========================================================================
  // 3. 工具与审批闭环
  // =========================================================================
  {
    id: 'tool-read-bash',
    category: 'tools-approval',
    title: 'Read file and streaming bash tool execution',
    requires: { mockLlm: true },
    async run(ctx) {
      const { session } = await ctx.createSession({
        title: 'TCK tool-read-bash',
        ...(ctx.spec.approvalModes?.auto ? { approval: ctx.spec.approvalModes.auto } : {}),
      });
      const afterId = ctx.mockHub.requests().at(-1)?.id ?? 0;
      const run = await ctx.sendAndWait(session.id, '[TCK:tool-read-bash] file=README.md');
      await waitForSettle();
      const rows = await laneRows(ctx.server, session.id);
      const toolRows = rows.rows.filter(r => r.kind === 'tool');
      const answer = await ctx.latestAssistantText(session.id);

      const checks: Check[] = [
        { name: 'run completed', ok: run.state === 'completed', detail: run.state },
        ...(!ctx.live ? [toolOutputCheck(ctx, afterId, 'tool-read-bash', [
          ['Riffet Compat Sandbox'], ['tick-1', 'tick-2'],
        ])] : []),
        { name: 'at least one tool row recorded', ok: toolRows.length >= 1, detail: { toolRows: toolRows.length } },
        {
          name: 'tool-result closed loop reached final answer',
          ok: ctx.live ? answer.trim().length > 0 : answer.includes('TCK_TOOL_READ_BASH_DONE'),
          detail: answer.slice(0, 160),
        },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'tool-parallel-ooo',
    category: 'tools-approval',
    title: 'Parallel out-of-order tool completions without spurious lane rebuild',
    requires: { mockLlm: true },
    async run(ctx) {
      const { session, stream } = await ctx.createSession({
        title: 'TCK tool-parallel-ooo',
        ...(ctx.spec.approvalModes?.auto ? { approval: ctx.spec.approvalModes.auto } : {}),
      });
      // A new CLI conversation can legitimately bind its native identity with a reset.
      // Start measuring after the first turn is visible on this stream.
      if (!ctx.live) {
        const setupPrompt = '[TCK:basic-turn] prepare parallel tools';
        const setup = await ctx.sendAndWait(session.id, setupPrompt);
        if (setup.state !== 'completed') return { ok: false, checks: [{ name: 'parallel tool setup turn completed', ok: false, detail: setup.state }] };
        if (ctx.spec.id === 'traex') {
          const request = ctx.mockHub.requests(req => req.lastUserText === setupPrompt && req.toolNames.includes(ctx.spec.toolMap.bash)).at(-1);
          if (isRecord(request?.raw) && request.raw.parallel_tool_calls === false) {
            return { ok: true, status: 'not-applicable', note: 'TRAE Responses request disables parallel tool calls for this model', checks: [] };
          }
        }
        const baseline = await laneRows(ctx.server, session.id);
        await until(() => stream.generation() === baseline.generation && stream.head() >= baseline.headSeq, {
          timeoutMs: ctx.timeoutMs, describe: () => 'parallel tool setup turn to reach the stream',
        });
      }
      const startFrame = stream.frames.length;
      const afterId = ctx.mockHub.requests().at(-1)?.id ?? 0;
      const run = await ctx.sendAndWait(session.id, '[TCK:tool-parallel-ooo]');
      await waitForSettle();
      const answer = await ctx.latestAssistantText(session.id);
      const resets = stream.frames.slice(startFrame).filter(
        (frame): frame is Extract<SyncFrame, { type: 'reset' }> => frame.type === 'reset' && frame.reason === 'rebuilt',
      );

      const checks: Check[] = [
        { name: 'run completed', ok: run.state === 'completed', detail: run.state },
        ...(!ctx.live ? [toolOutputCheck(ctx, afterId, 'tool-parallel-ooo', [['SLOW_DONE'], ['FAST_DONE']])] : []),
        { name: 'no spurious lane rebuild reset', ok: resets.length === 0, detail: { resets: resets.length } },
        {
          name: 'both parallel tools completed and summarized',
          ok: ctx.live ? answer.trim().length > 0 : answer.includes('TCK_TOOL_PARALLEL_DONE'),
          detail: answer.slice(0, 160),
        },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'tool-malformed-recovery',
    category: 'tools-approval',
    title: 'Recovery after malformed JSON tool arguments',
    requires: { mockLlm: true, mockLlmOnly: true },
    async run(ctx) {
      const { session } = await ctx.createSession({
        title: 'TCK tool-malformed-recovery',
        ...(ctx.spec.approvalModes?.auto ? { approval: ctx.spec.approvalModes.auto } : {}),
      });
      const run1 = await ctx.sendAndWait(session.id, '[TCK:tool-malformed-recovery]');
      const run2 = await ctx.sendAndWait(session.id, '[TCK:basic-turn] after-malformed');

      const checks: Check[] = [
        { name: 'malformed turn settled cleanly', ok: TERMINAL_RUN_STATES.has(run1.state), detail: run1.state },
        { name: 'subsequent turn completed normally', ok: run2.state === 'completed', detail: run2.state },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'approval-deny',
    category: 'tools-approval',
    title: 'Tool approval denied prevents target file creation on disk',
    requires: { mockLlm: true, capabilities: ['supportsPermissionSelection', 'interactionTransport'] },
    async run(ctx) {
      const filename = `tck-deny-${randomUUID().slice(0, 8)}.txt`;
      const targetPath = join(ctx.sandbox.projectDir, filename);
      await rm(targetPath, { force: true });

      const { session } = await ctx.createSession({
        title: 'TCK approval-deny',
        ...(ctx.spec.approvalModes?.ask ? { approval: ctx.spec.approvalModes.ask } : {}),
      });
      const run = await ctx.sendMessage(session.id, `[TCK:approval-deny] file=${filename}`);
      const interaction = await ctx.waitForInteraction(session.id);
      const action = chooseApprovalAction(interaction, 'deny');

      await ctx.server.call('POST', `/api/sessions/${encodeURIComponent(session.id)}/native/interaction`, {
        interactionId: interaction.id,
        revision: interaction.revision,
        requestId: randomUUID(),
        action,
      });

      const finished = await ctx.waitForRun(run.id);
      await waitForSettle();
      const fileCreated = existsSync(targetPath);

      const checks: Check[] = [
        { name: 'interaction card surfaced and answered', ok: Boolean(interaction.id), detail: { id: interaction.id, action, transport: interaction.transport } },
        { name: 'run settled after denial', ok: TERMINAL_RUN_STATES.has(finished.state), detail: finished.state },
        { name: 'target file does NOT exist on disk', ok: !fileCreated, detail: { targetPath, exists: fileCreated } },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'approval-allow',
    category: 'tools-approval',
    title: 'Tool approval allowed writes target file to disk',
    requires: { mockLlm: true, capabilities: ['supportsPermissionSelection', 'interactionTransport'] },
    async run(ctx) {
      const filename = `tck-allow-${randomUUID().slice(0, 8)}.txt`;
      const targetPath = join(ctx.sandbox.projectDir, filename);
      await rm(targetPath, { force: true });

      const { session } = await ctx.createSession({
        title: 'TCK approval-allow',
        ...(ctx.spec.approvalModes?.ask ? { approval: ctx.spec.approvalModes.ask } : {}),
      });
      const run = await ctx.sendMessage(session.id, `[TCK:approval-allow] file=${filename}`);
      const interaction = await ctx.waitForInteraction(session.id);
      const action = chooseApprovalAction(interaction, 'allow');

      await ctx.server.call('POST', `/api/sessions/${encodeURIComponent(session.id)}/native/interaction`, {
        interactionId: interaction.id,
        revision: interaction.revision,
        requestId: randomUUID(),
        action,
      });

      const finished = await ctx.waitForRun(run.id);
      await waitForSettle();
      const fileCreated = existsSync(targetPath);

      const checks: Check[] = [
        { name: 'interaction card surfaced and allowed', ok: Boolean(interaction.id), detail: { id: interaction.id, action, transport: interaction.transport } },
        { name: 'run completed after approval', ok: finished.state === 'completed', detail: finished.state },
        { name: 'target file EXISTS on disk', ok: fileCreated, detail: { targetPath, exists: fileCreated } },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'approval-cancel',
    category: 'tools-approval',
    title: 'Cancelling during pending approval aborts tool without disk side effects',
    requires: { mockLlm: true, capabilities: ['supportsPermissionSelection', 'supportsInterrupt', 'interactionTransport'] },
    async run(ctx) {
      const filename = `tck-cancel-${randomUUID().slice(0, 8)}.txt`;
      const targetPath = join(ctx.sandbox.projectDir, filename);
      await rm(targetPath, { force: true });

      const { session } = await ctx.createSession({
        title: 'TCK approval-cancel',
        ...(ctx.spec.approvalModes?.ask ? { approval: ctx.spec.approvalModes.ask } : {}),
      });
      const run = await ctx.sendMessage(session.id, `[TCK:approval-cancel] file=${filename}`);
      const interaction = await ctx.waitForInteraction(session.id);

      await ctx.server.call(
        'POST',
        `/api/sessions/${encodeURIComponent(session.id)}/cancel`,
        ctx.buildStopRequest(session.id),
      );

      const finished = await ctx.waitForRun(run.id);
      await waitForSettle();
      const fileCreated = existsSync(targetPath);

      const checks: Check[] = [
        { name: 'approval card observed before cancel', ok: Boolean(interaction.id), detail: interaction.id },
        { name: 'run terminated cleanly', ok: TERMINAL_RUN_STATES.has(finished.state), detail: finished.state },
        { name: 'target file does NOT exist on disk', ok: !fileCreated, detail: { targetPath, exists: fileCreated } },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'question-answer',
    category: 'tools-approval',
    title: 'AskUserQuestion interaction card echoes selected option back to model',
    requires: { mockLlm: true, capabilities: ['interactionTransport'] },
    async run(ctx) {
      if (!ctx.spec.toolMap.askUser) return { ok: true, status: 'not-applicable', note: 'Isolated CLI has no model-facing question tool', checks: [] };
      const { session } = await ctx.createSession({ title: 'TCK question-answer' });
      const run = await ctx.sendMessage(session.id, '[TCK:question-answer]');
      if (!ctx.live && ctx.spec.id === 'antigravity') {
        try {
          await ctx.mockHub.gates.waitUntilReached('question:tool', ctx.timeoutMs);
          await until(() => ctx.server.services.store.getRun(run.id).native?.delivery === 'observed', {
            timeoutMs: ctx.timeoutMs, describe: () => 'Antigravity to confirm the submitted question turn',
          });
        } finally { ctx.mockHub.gates.release('question:tool'); }
      }
      const interaction = await ctx.waitForInteraction(session.id);
      const reply = chooseQuestionAction(interaction);

      await ctx.server.call('POST', `/api/sessions/${encodeURIComponent(session.id)}/native/interaction`, {
        interactionId: interaction.id,
        revision: interaction.revision,
        requestId: randomUUID(),
        ...reply,
      });

      const finished = await ctx.waitForRun(run.id);
      await waitForSettle();
      const answer = await ctx.latestAssistantText(session.id);

      const checks: Check[] = [
        { name: 'question interaction card surfaced', ok: interaction.kind === 'question', detail: interaction.kind },
        { name: 'run completed after answer', ok: finished.state === 'completed', detail: finished.state },
        {
          name: 'model echoed selected option',
          ok: ctx.live ? answer.trim().length > 0 : answer.includes('TCK_QUESTION_ANSWERED') && /staging/i.test(answer),
          detail: answer.slice(0, 160),
        },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'mode-switch',
    category: 'tools-approval',
    title: 'Switch backend mode and run a turn in the selected mode',
    requires: { mockLlm: true, capabilities: ['supportsModeSelection', 'modes'] },
    async run(ctx) {
      const modes = ctx.capabilities.modes;
      const targetMode = modes[1]?.id ?? modes[0]!.id;
      const baseMode = modes[0]!.id;
      const { session } = await ctx.createSession({ title: 'TCK mode-switch', mode: baseMode });

      await ctx.server.call('POST', `/api/sessions/${encodeURIComponent(session.id)}/native/mode`, {
        mode: targetMode,
      });
      const updated = ctx.server.services.store.getSession(session.id);
      const run = await ctx.sendAndWait(session.id, '[TCK:basic-turn] mode-switched');

      await ctx.server.call('POST', `/api/sessions/${encodeURIComponent(session.id)}/native/mode`, {
        mode: baseMode,
      });

      const checks: Check[] = [
        { name: 'session mode updated to targetMode', ok: updated.mode === targetMode, detail: { expected: targetMode, actual: updated.mode } },
        { name: 'turn completed in switched mode', ok: run.state === 'completed', detail: run.state },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  // =========================================================================
  // 4. Steer、排队与打断
  // =========================================================================
  {
    id: 'steer-valid',
    category: 'steer-interrupt',
    title: 'In-turn steering with valid activeTurn target',
    requires: { mockLlm: true, mockLlmOnly: true, capabilities: ['supportsSteer'] },
    async run(ctx) {
      ctx.mockHub.gates.reset('steer-valid:hold');
      const { session } = await ctx.createSession({ title: 'TCK steer-valid' });
      const beforeCount = ctx.mockHub.requests().length;
      const primary = await ctx.sendMessage(session.id, '[TCK:steer-valid]');
      try {
        await ctx.mockHub.gates.waitUntilReached('steer-valid:hold', ctx.timeoutMs);
        const status = await until(
          () => {
            const st = ctx.server.services.nativeBackends.status(session.id);
            return st.activeTurn ? st : undefined;
          },
          {
            timeoutMs: ctx.timeoutMs,
            describe: () => `activeTurn for steer-valid (phase=${ctx.server.services.nativeBackends.status(session.id).phase})`,
          },
        );
        const steerRun = await ctx.server.call<Run>(
          'POST',
          `/api/sessions/${encodeURIComponent(session.id)}/native/steer`,
          {
            commandId: `tck-steer-${randomUUID()}`,
            text: '[TCK:steer-followup] pivot now',
            target: {
              nativeSessionId: status.activeTurn!.nativeSessionId,
              turnId: status.activeTurn!.turnId,
            },
          },
        );
        ctx.trackedRuns.add(steerRun.id);
        ctx.mockHub.gates.release('steer-valid:hold');

        const [donePrimary, doneSteer] = await Promise.all([
          ctx.waitForRun(primary.id),
          ctx.waitForRun(steerRun.id),
        ]);
        await waitForSettle();
        const newReqs = ctx.mockHub.requests().slice(beforeCount);
        const rows = await laneRows(ctx.server, session.id);
        const steerObserved = newReqs.some(req =>
          req.messages.some(m => m.text.includes('pivot now') || m.text.includes('[TCK:steer-followup]')),
        ) || rows.rows.some(
          r => (r.kind === 'assistant' || r.kind === 'user')
            && (r.text.includes('TCK_STEER_APPLIED') || r.text.includes('pivot now')),
        );
        const checks: Check[] = [
          { name: 'primary run completed', ok: donePrimary.state === 'completed', detail: donePrimary.state },
          { name: 'steer run completed', ok: doneSteer.state === 'completed', detail: doneSteer.state },
          { name: 'steer payload reached model or timeline', ok: steerObserved, detail: { requests: newReqs.length } },
          ...(['antigravity', 'traex'].includes(ctx.spec.id) ? [{
            name: 'steer was delivered once on the targeted turn',
            ok: (ctx.spec.id !== 'antigravity' || newReqs.some(req => req.messages.some(message => message.role === 'user' && message.text.includes('[TCK:steer-followup] pivot now'))))
              && donePrimary.native?.nativeTurnId === status.activeTurn!.turnId && doneSteer.native?.nativeTurnId === status.activeTurn!.turnId
              && rows.rows.filter(row => row.kind === 'user' && !row.pending && row.text === '[TCK:steer-followup] pivot now').length === 1
              && rows.rows.some(row => row.kind === 'assistant' && row.text.includes('TCK_STEER_APPLIED')),
          }] : []),
        ];
        return { ok: checks.every(c => c.ok), checks };
      } finally {
        ctx.mockHub.gates.release('steer-valid:hold');
      }
    },
  },

  {
    id: 'steer-stale',
    category: 'steer-interrupt',
    title: 'Steer against ended turn is rejected with 409 STEER_TARGET_CHANGED',
    requires: { mockLlm: true, mockLlmOnly: true, capabilities: ['supportsSteer'] },
    async run(ctx) {
      ctx.mockHub.gates.reset('steer-stale:hold');
      const { session } = await ctx.createSession({ title: 'TCK steer-stale' });
      const primary = await ctx.sendMessage(session.id, '[TCK:steer-stale]');
      let staleTarget: { nativeSessionId: string; turnId: string } | undefined;
      try {
        await ctx.mockHub.gates.waitUntilReached('steer-stale:hold', ctx.timeoutMs);
        const status = await until(
          () => {
            const st = ctx.server.services.nativeBackends.status(session.id);
            return st.activeTurn ? st : undefined;
          },
          { timeoutMs: ctx.timeoutMs, describe: () => 'activeTurn before releasing steer-stale' },
        );
        staleTarget = {
          nativeSessionId: status.activeTurn!.nativeSessionId,
          turnId: status.activeTurn!.turnId,
        };
      } finally {
        ctx.mockHub.gates.release('steer-stale:hold');
      }
      await ctx.waitForRun(primary.id);
      await ctx.waitForPhase(session.id, ['idle', 'offline']);

      const res = await ctx.server.callRaw(
        'POST',
        `/api/sessions/${encodeURIComponent(session.id)}/native/steer`,
        {
          commandId: `tck-steer-stale-${randomUUID()}`,
          text: '[TCK:steer-followup] too late',
          target: staleTarget,
        },
      );
      const errCode = (res.json as { error?: { code?: string } } | undefined)?.error?.code;
      const checks: Check[] = [
        { name: 'stale steer rejected with 409', ok: res.statusCode === 409, detail: { statusCode: res.statusCode, body: res.body } },
        { name: 'error code is STEER_TARGET_CHANGED', ok: errCode === 'STEER_TARGET_CHANGED', detail: errCode },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'busy-queue',
    category: 'steer-interrupt',
    title: 'Message sent while busy queues and dispatches exactly once after turn finishes',
    requires: { mockLlm: true, mockLlmOnly: true },
    async run(ctx) {
      ctx.mockHub.gates.reset('busy-queue:hold');
      const { session } = await ctx.createSession({ title: 'TCK busy-queue' });
      const run1 = await ctx.sendMessage(session.id, '[TCK:busy-queue] primary');
      const queuedPrompt = '[TCK:busy-queue] queued=1 followup';
      let run2: Run;
      let observedQueued = false;
      try {
        await ctx.mockHub.gates.waitUntilReached('busy-queue:hold', ctx.timeoutMs);
        run2 = await ctx.sendMessage(session.id, queuedPrompt);
        observedQueued = run2.state === 'queued' || ctx.server.services.store.getRun(run2.id).state === 'queued';
      } finally {
        ctx.mockHub.gates.release('busy-queue:hold');
      }

      const [done1, done2] = await Promise.all([ctx.waitForRun(run1.id), ctx.waitForRun(run2.id)]);
      await waitForSettle();
      const queuedRows = await deliveredUserRows(ctx, session.id, queuedPrompt);
      const answer = await ctx.latestAssistantText(session.id);

      const checks: Check[] = [
        { name: 'second message observed queued while first active', ok: observedQueued, detail: { observedQueued } },
        { name: 'first turn completed', ok: done1.state === 'completed', detail: done1.state },
        { name: 'queued turn completed', ok: done2.state === 'completed', detail: done2.state },
        { name: 'queued message dispatched exactly once', ok: queuedRows.length === 1, detail: { count: queuedRows.length } },
        { name: 'queued answer delivered', ok: answer.includes('TCK_BUSY_QUEUED_DELIVERED'), detail: answer.slice(0, 120) },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'shared-root-no-takeover',
    category: 'steer-interrupt',
    title: 'A second process on the same data root does not take over a mid-turn conversation',
    requires: { mockLlm: true, mockLlmOnly: true },
    async run(ctx) {
      if (ctx.spec.id !== 'antigravity') return { ok: true, status: 'not-applicable', note: 'antigravity shares one data root across sessions', checks: [] };
      ctx.mockHub.gates.reset('shared-root:hold');
      const { session: first } = await ctx.createSession({ title: 'TCK shared-root 1' });
      const run1 = await ctx.sendMessage(first.id, '[TCK:shared-root] hold');
      let nativeBefore: string | undefined;
      let run2: Run;
      let second: Session;
      try {
        await ctx.mockHub.gates.waitUntilReached('shared-root:hold', ctx.timeoutMs);
        await ctx.waitForObserved(run1.id);
        nativeBefore = ctx.server.services.nativeBackends.status(first.id).activeTurn?.nativeSessionId;
        second = (await ctx.createSession({ title: 'TCK shared-root 2' })).session;
        // A completed turn proves the second process started while the first conversation was still mid-turn.
        run2 = await ctx.sendAndWait(second.id, '[TCK:basic-turn] second process');
      } finally {
        ctx.mockHub.gates.release('shared-root:hold');
      }
      const done1 = await ctx.waitForRun(run1.id);
      await waitForSettle();
      const answer = await ctx.latestAssistantText(first.id);
      const logs = (id: string): string[] => {
        const launches = join(ctx.sandbox.stateDir, 'plugin-data', 'riffet.antigravity', 'sessions', id, 'launches');
        if (!existsSync(launches)) return [];
        return readdirSync(launches).map(launch => join(launches, launch, 'agy.log')).filter(file => existsSync(file));
      };
      const resumed = (id: string): boolean => logs(id).some(file => /Resuming \d+ conversation\(s\) interrupted by server restart/.test(readFileSync(file, 'utf8')));
      const checks: Check[] = [
        { name: 'second session turn completed while the first was held', ok: run2.state === 'completed', detail: run2.state },
        { name: 'second process wrote an agy log', ok: logs(second.id).length > 0, detail: logs(second.id).length },
        { name: 'second process did not resume an interrupted conversation', ok: !resumed(second.id) },
        { name: 'first turn completed normally', ok: done1.state === 'completed', detail: done1.state },
        { name: 'first turn kept its native conversation', ok: !nativeBefore || done1.native?.nativeSessionId === nativeBefore, detail: { nativeBefore, after: done1.native?.nativeSessionId } },
        { name: 'first answer delivered whole', ok: answer.includes('TCK_SHARED_ROOT_FIRST_HALF') && answer.includes('TCK_SHARED_ROOT_SECOND_HALF'), detail: answer.slice(0, 120) },
        { name: 'first process did not resume anything', ok: !resumed(first.id) },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'interrupt-before-first-token',
    category: 'steer-interrupt',
    title: 'Interrupt before first token leaves no synthetic placeholder and allows resume',
    requires: { mockLlm: true, mockLlmOnly: true, capabilities: ['supportsInterrupt'] },
    async run(ctx) {
      ctx.mockHub.gates.reset('interrupt-before-first-token');
      const { session } = await ctx.createSession({ title: 'TCK interrupt-before-first-token' });
      const run1 = await ctx.sendMessage(session.id, '[TCK:interrupt-before-first-token]');
      let done1: Run;
      try {
        await ctx.mockHub.gates.waitUntilReached('interrupt-before-first-token', ctx.timeoutMs);
        await ctx.waitForObserved(run1.id);
        await ctx.server.call(
          'POST',
          `/api/sessions/${encodeURIComponent(session.id)}/cancel`,
          ctx.buildStopRequest(session.id),
        );
        // Wait for cancellation while the gate is still held so the stream cannot finish normally.
        done1 = await ctx.waitForRun(run1.id);
        await ctx.waitForPhase(session.id, ['idle', 'offline']);
      } finally {
        ctx.mockHub.gates.release('interrupt-before-first-token');
      }
      const rowsAfterCancel = await laneRows(ctx.server, session.id);
      const hasSyntheticPlaceholder = rowsAfterCancel.rows.some(
        r => r.kind === 'assistant' && r.text.includes('No response requested.'),
      );
      const leakedPreCancelToken = rowsAfterCancel.rows.some(
        r => (r.kind === 'assistant' || r.kind === 'thought')
          && r.text.includes('TCK_SHOULD_NOT_EMIT_BEFORE_FIRST_TOKEN'),
      );
      const run2 = await ctx.sendAndWait(session.id, '[TCK:basic-turn] after-early-interrupt');

      const checks: Check[] = [
        { name: 'interrupted run entered interrupted/cancelled state', ok: INTERRUPTED_RUN_STATES.has(done1.state), detail: done1.state },
        { name: 'no orphan synthetic placeholder row', ok: !hasSyntheticPlaceholder, detail: { hasSyntheticPlaceholder } },
        { name: 'no post-gate token leaked into timeline', ok: !leakedPreCancelToken, detail: { leakedPreCancelToken } },
        { name: 'follow-up turn completed cleanly', ok: run2.state === 'completed', detail: run2.state },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'interrupt-mid-stream',
    category: 'steer-interrupt',
    title: 'Interrupt mid-stream stops active turn and preserves subsequent turns',
    requires: { mockLlm: true, mockLlmOnly: true, capabilities: ['supportsInterrupt'] },
    async run(ctx) {
      ctx.mockHub.gates.reset('interrupt-mid-stream');
      const { session } = await ctx.createSession({ title: 'TCK interrupt-mid-stream' });
      const run1 = await ctx.sendMessage(session.id, '[TCK:interrupt-mid-stream]');
      let done1: Run;
      try {
        await ctx.mockHub.gates.waitUntilReached('interrupt-mid-stream', ctx.timeoutMs);
        await ctx.waitForObserved(run1.id);
        await ctx.server.call(
          'POST',
          `/api/sessions/${encodeURIComponent(session.id)}/cancel`,
          ctx.buildStopRequest(session.id),
        );
        // Wait for cancellation while the gate is held so the stream cannot complete normally.
        done1 = await ctx.waitForRun(run1.id);
        await ctx.waitForPhase(session.id, ['idle', 'offline']);
      } finally {
        ctx.mockHub.gates.release('interrupt-mid-stream');
      }
      const run2 = await ctx.sendAndWait(session.id, '[TCK:basic-turn] after-mid-interrupt');

      const checks: Check[] = [
        { name: 'mid-stream run entered interrupted/cancelled state', ok: INTERRUPTED_RUN_STATES.has(done1.state), detail: done1.state },
        { name: 'follow-up turn completed cleanly', ok: run2.state === 'completed', detail: run2.state },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'interrupt-during-tool',
    category: 'steer-interrupt',
    title: 'Interrupt while a long-running tool is executing',
    requires: { mockLlm: true, mockLlmOnly: true, capabilities: ['supportsInterrupt'] },
    async run(ctx) {
      ctx.mockHub.gates.reset('interrupt-during-tool');
      const { session } = await ctx.createSession({
        title: 'TCK interrupt-during-tool',
        ...(ctx.spec.approvalModes?.auto ? { approval: ctx.spec.approvalModes.auto } : {}),
      });
      const run1 = await ctx.sendMessage(session.id, '[TCK:interrupt-during-tool]');
      try {
        await ctx.mockHub.gates.waitUntilReached('interrupt-during-tool', ctx.timeoutMs);
      } finally {
        ctx.mockHub.gates.release('interrupt-during-tool');
      }
      await ctx.waitForObserved(run1.id);
      const shellMarker = ctx.spec.id === 'claude' || ctx.spec.id === 'traex';
      if (shellMarker) {
        await until(() => existsSync(join(ctx.sandbox.projectDir, 'tck-tool-ready')), {
          timeoutMs: ctx.timeoutMs, describe: () => 'Bash fixture to start',
        });
      } else {
        await sleep(800);
      }
      try {
        await ctx.server.call(
          'POST',
          `/api/sessions/${encodeURIComponent(session.id)}/cancel`,
          ctx.buildStopRequest(session.id),
        );
      } finally {
        if (shellMarker) await writeFile(join(ctx.sandbox.projectDir, 'tck-tool-release'), '');
      }
      const done1 = await ctx.waitForRun(run1.id);
      await ctx.waitForPhase(session.id, ['idle', 'offline']);
      const run2 = await ctx.sendAndWait(session.id, '[TCK:basic-turn] after-tool-interrupt');

      const checks: Check[] = [
        { name: 'tool turn entered interrupted/cancelled state', ok: INTERRUPTED_RUN_STATES.has(done1.state), detail: done1.state },
        { name: 'follow-up turn completed cleanly', ok: run2.state === 'completed', detail: run2.state },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'interrupt-and-send',
    category: 'steer-interrupt',
    title: 'Interrupt active turn and atomically dispatch replacement message',
    requires: { mockLlm: true, mockLlmOnly: true, capabilities: ['supportsInterrupt', 'supportsTargetedStop'] },
    async run(ctx) {
      ctx.mockHub.gates.reset('interrupt-and-send');
      const { session } = await ctx.createSession({ title: 'TCK interrupt-and-send' });
      const run1 = await ctx.sendMessage(session.id, '[TCK:interrupt-and-send] first');
      let replacement: Run;
      let done1: Run;
      try {
        await ctx.mockHub.gates.waitUntilReached('interrupt-and-send', ctx.timeoutMs);
        await ctx.waitForObserved(run1.id);
        replacement = await ctx.server.call<Run>(
          'POST',
          `/api/sessions/${encodeURIComponent(session.id)}/native/interrupt-and-send`,
          {
            commandId: `tck-int-send-${randomUUID()}`,
            text: '[TCK:interrupt-and-send] after-interrupt=1',
            stop: ctx.buildStopRequest(session.id),
          },
        );
        ctx.trackedRuns.add(replacement.id);
        // Wait for original run to interrupt while gate is still held so it cannot finish normally.
        done1 = await ctx.waitForRun(run1.id);
      } finally {
        ctx.mockHub.gates.release('interrupt-and-send');
      }

      const done2 = await ctx.waitForRun(replacement.id);
      await waitForSettle();
      const answer = await ctx.latestAssistantText(session.id);

      const checks: Check[] = [
        { name: 'original run entered interrupted/cancelled state', ok: INTERRUPTED_RUN_STATES.has(done1.state), detail: done1.state },
        { name: 'replacement run completed', ok: done2.state === 'completed', detail: done2.state },
        { name: 'replacement answer delivered', ok: answer.includes('TCK_AFTER_INTERRUPT_OK'), detail: answer.slice(0, 120) },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  // =========================================================================
  // 5. Subagent 与后台任务
  // =========================================================================
  {
    id: 'subagent-sync',
    category: 'subagent-bg',
    title: 'Synchronous subagent call completes with consistent sub-lane Sync v3 seq',
    requires: { mockLlm: true, traits: ['subagents'] },
    async run(ctx) {
      const { session } = await ctx.createSession({
        title: 'TCK subagent-sync',
        ...(ctx.spec.approvalModes?.auto ? { approval: ctx.spec.approvalModes.auto } : {}),
      });
      const requestStart = ctx.mockHub.requests().length;
      const run = await ctx.sendAndWait(session.id, '[TCK:subagent-sync]');
      await waitForSettle();
      const mainRows = await laneRows(ctx.server, session.id);
      const childLanes = subagentLanes(mainRows.rows);
      const hasSubagentRow = mainRows.rows.some(
        row =>
          row.kind === 'tool'
          && (Boolean(row.subagent) || row.event.data.kind === 'agent'),
      );
      const subChecks: Check[] = [];
      if (!ctx.live && (ctx.spec.id === 'codex' || ctx.spec.id === 'traex' || ctx.spec.id === 'antigravity')) {
        const result = await until(async () => {
          for (const lane of childLanes) {
            const child = await laneRows(ctx.server, session.id, lane);
            const reply = child.rows.find(row => row.kind === 'assistant' && row.text.startsWith('TCK_SUBAGENT_WORKER_RESULT:'));
            if (reply) return reply.key;
          }
          return undefined;
        }, { timeoutMs: ctx.timeoutMs, describe: () => 'the delegated result on the child lane' });
        subChecks.push({ name: 'child lane delivered the worker result', ok: true, detail: result });
      }
      for (const lane of childLanes) {
        const subStream = openLane(ctx.server, session.id, lane);
        await sleep(500);
        subStream.close();
        const subFinal = await laneRows(ctx.server, session.id, lane);
        subChecks.push(...seqChecks(lane, subStream, subFinal));
      }
      const parentRequests = ctx.mockHub.requests().slice(requestStart).filter(r => r.lastUserText.includes('[TCK:subagent-sync]'));
      const toolResults = parentRequests.flatMap(currentTurnToolResults);
      const successfulCall = toolResults.some(result => result.toolName === ctx.spec.toolMap.subagent && !result.isError);
      const parentTurn = mainRows.rows.find(row => row.kind === 'user' && row.text === '[TCK:subagent-sync]')?.turn;
      const answer = mainRows.rows.find(row => row.turn === parentTurn && row.kind === 'assistant'
        && (ctx.live || row.text.startsWith('TCK_SUBAGENT_SYNC_DONE:')));
      const summary = answer?.kind === 'assistant' ? answer.text : '';

      const checks: Check[] = [
        { name: 'subagent sync run completed', ok: run.state === 'completed', detail: run.state },
        {
          name: 'subagent child lane or agent tool row observed',
          ok: childLanes.length >= 1 || hasSubagentRow,
          detail: { childLanes: childLanes.length, hasSubagentRow },
        },
        {
          name: 'parent turn received subagent summary',
          ok: Boolean(summary) && (ctx.live || (successfulCall
            && (ctx.spec.id !== 'droid' || summary.includes('TCK_SUBAGENT_WORKER_RESULT:')))),
          detail: summary.slice(0, 240),
        },
        ...subChecks,
      ];
      return { ok: checks.every(c => c.ok), note: `subLanes=${childLanes.length}`, checks };
    },
  },

  {
    id: 'subagent-bg-unblocked',
    category: 'subagent-bg',
    title: 'Background subagent leaves foreground session idle and unblocked',
    requires: { mockLlm: true, mockLlmOnly: true, traits: ['subagents', 'backgroundTasks'] },
    async run(ctx) {
      ctx.mockHub.gates.reset('subagent-bg:worker');
      const { session } = await ctx.createSession({
        title: 'TCK subagent-bg-unblocked',
        ...(ctx.spec.approvalModes?.auto ? { approval: ctx.spec.approvalModes.auto } : {}),
      });
      try {
        const launchRun = await ctx.sendAndWait(session.id, '[TCK:subagent-bg-unblocked]');
        await ctx.waitForPhase(session.id, ['idle']);
        const runningBg = await waitForRunningWorkers(ctx, session.id);
        const fgRun = await ctx.sendAndWait(session.id, '[TCK:basic-turn] foreground-while-bg');

        const checks: Check[] = [
          { name: 'background launcher turn completed', ok: launchRun.state === 'completed', detail: launchRun.state },
          {
            name: 'background subagent activity is actively running before foreground turn',
            ok: runningBg.length >= 1,
            detail: runningBg,
          },
          { name: 'foreground message dispatched and completed while bg running', ok: fgRun.state === 'completed', detail: fgRun.state },
        ];
        if (ctx.spec.completionStartsTurn) {
          // The child ends and the CLI answers with a turn nobody typed: it must be reported and must not block the next message.
          ctx.mockHub.gates.release('subagent-bg:worker');
          const reported = await until(async () => {
            const { rows } = await laneRows(ctx.server, session.id);
            return rows.some(row => row.kind === 'task_notification') && rows.some(row => row.kind === 'assistant' && row.text.includes('TCK_BG_TASK_REPORTED')) ? true : undefined;
          }, { timeoutMs: Math.min(ctx.timeoutMs, 30_000), describe: () => 'a task notification and the answer to it' }).catch(() => false);
          const settled = reported ? await ctx.waitForPhase(session.id, ['idle']).then(() => true, () => false) : false;
          const next = settled ? await ctx.sendAndWait(session.id, '[TCK:basic-turn] after-bg-completion') : undefined;
          checks.push(
            { name: 'the turn the CLI starts when the background task ends is reported', ok: reported },
            { name: 'session settles to idle after that turn', ok: settled },
            { name: 'next message dispatched and completed after it', ok: next?.state === 'completed', detail: next?.state },
          );
        }
        return { ok: checks.every(c => c.ok), checks };
      } finally {
        ctx.mockHub.gates.release('subagent-bg:worker');
      }
    },
  },

  {
    id: 'bg-stop-single-and-multi',
    category: 'subagent-bg',
    title: 'Stopping 1 vs 2 parallel background agent tasks via activity stop API',
    requires: { mockLlm: true, mockLlmOnly: true, traits: ['backgroundTasks'] },
    async run(ctx) {
      ctx.mockHub.gates.reset('subagent-bg:worker');
      const { session } = await ctx.createSession({
        title: 'TCK bg-stop',
        ...(ctx.spec.approvalModes?.auto ? { approval: ctx.spec.approvalModes.auto } : {}),
      });
      const checks: Check[] = [];
      try {
        // Single background task
        const singleRun = await ctx.sendAndWait(session.id, '[TCK:bg-stop-single]');
        checks.push({ name: 'single bg launch completed', ok: singleRun.state === 'completed', detail: singleRun.state });
        const singleActs = await waitForStoppableActivities(ctx, session.id, 1, Math.min(ctx.timeoutMs, 15_000));
        checks.push({
          name: 'at least 1 stoppable single bg activity surfaced',
          ok: singleActs.length >= 1,
          detail: { count: singleActs.length, ids: singleActs.map(a => a.id), live: await describeLiveActivities(ctx, session.id) },
        });
        for (const act of singleActs) {
          const res = await ctx.server.callRaw(
            'POST',
            `/api/sessions/${encodeURIComponent(session.id)}/native/activities/${encodeURIComponent(act.id)}/stop`,
          );
          checks.push({ name: `stop single bg activity ${act.id}`, ok: res.statusCode < 400, detail: res.statusCode });
        }
        if (singleActs.length >= 1) {
          const settledSingle = await waitForActivitiesSettled(
            ctx,
            session.id,
            singleActs.map(a => a.id),
            Math.min(ctx.timeoutMs, 20_000),
          );
          checks.push({
            name: 'single bg activity converged to non-running after stop',
            ok: settledSingle.ok,
            detail: settledSingle.stillRunning,
          });
        }

        // Multiple (2) parallel background tasks
        const multiRun = await ctx.sendAndWait(session.id, '[TCK:bg-stop-multi]');
        checks.push({ name: 'multi bg launch completed', ok: multiRun.state === 'completed', detail: multiRun.state });
        const multiActs = await waitForStoppableActivities(ctx, session.id, 2, Math.min(ctx.timeoutMs, 15_000));
        checks.push({
          name: 'at least 2 stoppable parallel bg activities surfaced',
          ok: multiActs.length >= 2,
          detail: { count: multiActs.length, ids: multiActs.map(a => a.id), live: await describeLiveActivities(ctx, session.id) },
        });
        const sessionStop = multiActs.find(activity => activity.stop?.via === 'session');
        for (const act of sessionStop ? [sessionStop] : multiActs) {
          const res = await ctx.server.callRaw(
            'POST',
            `/api/sessions/${encodeURIComponent(session.id)}/native/activities/${encodeURIComponent(act.id)}/stop`,
          );
          checks.push({ name: `stop multi bg activity ${act.id}`, ok: res.statusCode < 400, detail: res.statusCode });
        }
        if (multiActs.length >= 1) {
          const settledMulti = await waitForActivitiesSettled(
            ctx,
            session.id,
            multiActs.map(a => a.id),
            Math.min(ctx.timeoutMs, 20_000),
          );
          checks.push({
            name: 'multi bg activities converged to non-running after stop',
            ok: settledMulti.ok,
            detail: settledMulti.stillRunning,
          });
        }
      } finally {
        ctx.mockHub.gates.release('subagent-bg:worker');
      }
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'bg-shell-stop',
    category: 'subagent-bg',
    title: 'Stopping a detached background shell task via activity stop API',
    requires: { mockLlm: true, mockLlmOnly: true, traits: ['backgroundTasks'] },
    async run(ctx) {
      const { session } = await ctx.createSession({
        title: 'TCK bg-shell-stop',
        ...(ctx.spec.approvalModes?.auto ? { approval: ctx.spec.approvalModes.auto } : {}),
      });
      const run = await ctx.sendAndWait(session.id, '[TCK:bg-shell-stop]');
      const acts = await waitForStoppableActivities(ctx, session.id, 1, Math.min(ctx.timeoutMs, 15_000));
      const checks: Check[] = [
        { name: 'bg shell launch completed', ok: run.state === 'completed', detail: run.state },
        {
          name: 'at least 1 stoppable bg shell activity surfaced',
          ok: acts.length >= 1,
          detail: { count: acts.length, ids: acts.map(a => a.id), live: await describeLiveActivities(ctx, session.id) },
        },
      ];
      for (const act of acts) {
        const res = await ctx.server.callRaw(
          'POST',
          `/api/sessions/${encodeURIComponent(session.id)}/native/activities/${encodeURIComponent(act.id)}/stop`,
        );
        checks.push({ name: `stop bg shell ${act.id}`, ok: res.statusCode < 400, detail: res.statusCode });
      }
      if (acts.length >= 1) {
        const settled = await waitForActivitiesSettled(
          ctx,
          session.id,
          acts.map(a => a.id),
          Math.min(ctx.timeoutMs, 20_000),
        );
        checks.push({
          name: 'bg shell activity converged to non-running after stop',
          ok: settled.ok,
          detail: settled.stillRunning,
        });
      }
      return { ok: checks.every(c => c.ok), note: `activities=${acts.length}`, checks };
    },
  },

  // =========================================================================
  // 6. 斜杠、压缩与动态配置
  // =========================================================================
  {
    id: 'slash-compact',
    category: 'slash-config',
    title: 'Manual context compaction command preserves key anchor constraint',
    requires: { mockLlm: true, traits: ['slashCompact'] },
    async run(ctx) {
      const compactCmd = ctx.capabilities.compactCommand ?? 'compact';
      const { session } = await ctx.createSession({ title: 'TCK slash-compact' });
      const r1 = await ctx.sendAndWait(session.id, '[TCK:basic-turn] [TCK:compact-anchor] preserve this constraint');
      const beforeCompactReqs = ctx.mockHub.requests().length;
      const r2 = await ctx.sendAndWait(session.id, `/${compactCmd}`);
      const statusAfterCompact = await ctx.waitForPhase(session.id, ['idle', 'offline']);
      const r3 = await ctx.sendAndWait(session.id, '[TCK:basic-turn] post-compact');
      const postCompactReqs = ctx.mockHub.requests().slice(beforeCompactReqs);

      const checks: Check[] = [
        { name: 'initial anchored turn completed', ok: r1.state === 'completed', detail: r1.state },
        { name: `/${compactCmd} turn settled`, ok: TERMINAL_RUN_STATES.has(r2.state), detail: r2.state },
        { name: 'session returned to idle/offline after compact', ok: statusAfterCompact.phase === 'idle' || statusAfterCompact.phase === 'offline', detail: statusAfterCompact.phase },
        { name: 'compacting activity cleared after compact', ok: !statusAfterCompact.activity?.compacting, detail: statusAfterCompact.activity },
        ...(ctx.live
          ? []
          : [{
            name: 'mock LLM received compaction / follow-up requests',
            ok: postCompactReqs.length >= 1,
            detail: { requestsAfterCompact: postCompactReqs.length },
          }]),
        ...(!ctx.live && ctx.spec.id === 'claude' ? [{
          name: 'post-compact model context contains the summary with the original anchor',
          ok: postCompactReqs.some(req => req.toolNames.length > 0 && req.lastUserText.includes('post-compact')
            && req.messages.some(message => message.text.includes('TCK_COMPACT_SUMMARY: preserved [TCK:compact-anchor]'))),
        }] : []),
        { name: 'post-compact turn completed', ok: r3.state === 'completed', detail: r3.state },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'slash-clear',
    category: 'slash-config',
    title: '/clear isolates subsequent requests from previous topic context',
    requires: { mockLlm: true, traits: ['slashClear'] },
    async run(ctx) {
      const command = ctx.spec.newTopicCommand ?? '/clear';
      const first = '[TCK:basic-turn] TCK_OLD_TOPIC_SECRET';
      let session: Session;
      let r1: Run;
      if (command === '/new') {
        // Riffet handles /new only in a continuous member’s main conversation.
        const member = await ctx.server.call<{ id: string; projectId: string }>('POST', '/api/team/members', {
          name: 'Compat new topic', scope: { kind: 'personal' }, sessionMode: 'continuous',
          target: { backendId: ctx.spec.id, profileId: ctx.profileId, model: ctx.model },
        });
        const created = await ctx.server.call<{ session: Session; run: Run }>('POST', '/api/sessions', {
          projectId: member.projectId, agentMemberId: member.id, backendId: ctx.spec.id,
          backendProfileId: ctx.profileId, model: ctx.model, kind: 'native', clientSessionId: randomUUID(),
          initialMessage: { commandId: randomUUID(), text: first },
        });
        session = created.session;
        ctx.trackedSessions.add(session.id);
        ctx.trackedRuns.add(created.run.id);
        ctx.liveStreams.set(session.id, openLane(ctx.server, session.id, 'main'));
        r1 = await ctx.waitForRun(created.run.id);
      } else {
        ({ session } = await ctx.createSession({ title: 'TCK slash-clear' }));
        r1 = await ctx.sendAndWait(session.id, first);
      }
      const r2 = await ctx.sendAndWait(session.id, command);
      const beforeCount = ctx.mockHub.requests().length;
      const r3 = await ctx.sendAndWait(session.id, '[TCK:slash-clear] check new topic');
      await waitForSettle();

      const answer = await ctx.latestAssistantText(session.id);
      const afterReqs = ctx.mockHub.requests().slice(beforeCount).filter(req => req.toolNames.length > 0
        && req.lastUserText.includes('[TCK:slash-clear]'));
      const leakedInRequest = afterReqs.some(req =>
        req.system.includes('TCK_OLD_TOPIC_SECRET') || req.messages.some(m => m.text.includes('TCK_OLD_TOPIC_SECRET')),
      );

      const checks: Check[] = [
        { name: 'pre-clear turn completed', ok: r1.state === 'completed', detail: r1.state },
        { name: `${command} completed`, ok: r2.state === 'completed', detail: r2.state },
        { name: 'post-clear turn completed', ok: r3.state === 'completed', detail: r3.state },
        {
          name: `post-${command} model requests contain no old topic secret`,
          ok: ctx.live ? answer.trim().length > 0 : afterReqs.length > 0 && !leakedInRequest,
          detail: { requests: afterReqs.length, leakedInRequest },
        },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'configure-idle',
    category: 'slash-config',
    title: 'Dynamic native session reconfiguration while idle',
    requires: { mockLlm: true, capabilities: ['supportsModelSelection'] },
    async run(ctx) {
      const { session } = await ctx.createSession({ title: 'TCK configure-idle' });
      const r1 = await ctx.sendAndWait(session.id, '[TCK:basic-turn] before-config');
      const patch = pickDifferentConfigPatch(ctx, session.id);
      if (!patch) {
        return {
          ok: true,
          status: 'not-applicable',
          note: 'no distinct configurable approval/mode/model option available to switch',
          checks: [],
        };
      }

      await ctx.server.call('POST', `/api/sessions/${encodeURIComponent(session.id)}/native/configure`, patch);
      const r2 = await ctx.sendAndWait(session.id, '[TCK:basic-turn] after-config');
      const applied = r2.native?.config;

      const checks: Check[] = [
        { name: 'turn before configure completed', ok: r1.state === 'completed', detail: r1.state },
        { name: 'turn after configure completed', ok: r2.state === 'completed', detail: { patch, state: r2.state } },
        { name: 'post-configure turn used the requested settings',
          ok: Boolean(applied && Object.entries(patch).every(([key, value]) => applied[key as keyof typeof applied] === value)),
          detail: { patch, config: applied } },
      ];
      return { ok: checks.every(c => c.ok), note: `switched=${Object.keys(patch).join(',')}`, checks };
    },
  },

  {
    id: 'configure-while-bg',
    category: 'slash-config',
    title: 'Reconfiguration during background activity surfaces runtimeControl or defers safely',
    requires: { mockLlm: true, mockLlmOnly: true, traits: ['backgroundTasks'], capabilities: ['supportsModelSelection'] },
    async run(ctx) {
      ctx.mockHub.gates.reset('subagent-bg:worker');
      const { session } = await ctx.createSession({
        title: 'TCK configure-while-bg',
        ...(ctx.spec.approvalModes?.auto ? { approval: ctx.spec.approvalModes.auto } : {}),
      });
      const alternateModel = ctx.spec.id === 'codex' ? ctx.catalog.models.find(model => model.value !== session.model)?.value : undefined;
      const patch = alternateModel ? { model: alternateModel } : pickDifferentConfigPatch(ctx, session.id);
      if (!patch) return { ok: true, status: 'not-applicable', note: 'No distinct configurable option in this profile', checks: [] };
      const checks: Check[] = [];
      try {
        const launch = await ctx.sendAndWait(session.id, '[TCK:subagent-bg-unblocked]');
        checks.push({ name: 'background task launched', ok: launch.state === 'completed', detail: launch.state });

        const runningBefore = await waitForRunningWorkers(ctx, session.id);
        checks.push({
          name: 'background activity is still running when configure is called',
          ok: runningBefore.length >= 1,
          detail: runningBefore,
        });

        await ctx.server.call('POST', `/api/sessions/${encodeURIComponent(session.id)}/native/configure`, patch);
        const st = ctx.server.services.nativeBackends.status(session.id);
        const rcAction = st.runtimeControl?.notice?.action ?? st.runtimeControl?.actions?.[0];
        if (st.runtimeControl && rcAction) {
          const res = await ctx.server.callRaw(
            'POST',
            `/api/sessions/${encodeURIComponent(session.id)}/native/runtime-control`,
            { action: rcAction.id, revision: st.runtimeControl.revision },
          );
          checks.push({ name: 'runtime-control action accepted', ok: res.statusCode < 400, detail: { action: rcAction.id, status: res.statusCode } });
        } else {
          const updated = ctx.server.services.store.getSession(session.id);
          const recorded = Object.entries(patch).every(([key, value]) => updated[key as keyof Session] === value);
          const deferred = Boolean(updated.configPending || st.profilePending);
          checks.push({ name: 'configuration was applied or explicitly deferred', ok: recorded || deferred,
            detail: { patch, recorded, deferred } });
        }
      } finally {
        ctx.mockHub.gates.release('subagent-bg:worker');
      }
      const beforeRequest = ctx.mockHub.requests().length;
      const after = await ctx.sendAndWait(session.id, '[TCK:basic-turn] after-bg-config');
      checks.push({ name: 'post-reconfigure turn completed', ok: after.state === 'completed', detail: after.state });
      const afterConfig = after.native?.config;
      checks.push({ name: 'follow-up run used the requested configuration',
        ok: Boolean(afterConfig && Object.entries(patch).every(([key, value]) => afterConfig[key as keyof typeof afterConfig] === value)),
        detail: afterConfig });
      if (patch.model) {
        const models = ctx.mockHub.requests().slice(beforeRequest).filter(req => req.toolNames.length && req.lastUserText.includes('[TCK:basic-turn] after-bg-config')).map(req => req.model);
        checks.push({ name: 'follow-up reached the selected model', ok: models.includes(patch.model), detail: models });
      }
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  // =========================================================================
  // 7. 重启、故障与跨版本
  // =========================================================================
  {
    id: 'restart-idle',
    category: 'restart-fault-upgrade',
    title: 'Server restart while idle preserves nativeSessionId, Sync v3 seq/generation, and empty delta',
    requires: { mockLlm: true, traits: ['survivesRestart'], persistentStateDir: true },
    async run(ctx) {
      const { session } = await ctx.createSession({ title: 'TCK restart-idle' });
      const run1 = await ctx.sendAndWait(session.id, '[TCK:basic-turn] before-restart');
      await ctx.waitForPhase(session.id, ['idle', 'offline']);
      await waitForSettle();

      const beforeSession = ctx.server.services.store.getSession(session.id);
      const beforeRows = await laneRows(ctx.server, session.id);

      await ctx.rebootServer();

      const afterSession = ctx.server.services.store.getSession(session.id);
      const afterRows = await laneRows(ctx.server, session.id);
      const afterSeqs = new Map(afterRows.rows.map(r => [r.key, r.seq]));
      const drifted = beforeRows.rows.filter(r => afterSeqs.get(r.key) !== r.seq);

      const resumedStream = openLane(ctx.server, session.id, 'main', {
        generation: beforeRows.generation,
        after: beforeRows.headSeq,
      });
      await sleep(1_200);
      resumedStream.close();
      const hello = resumedStream.frames.find(
        (frame): frame is Extract<SyncFrame, { type: 'hello' }> => frame.type === 'hello',
      );
      const resent = resumedStream.frames.filter(f => f.type === 'rows' || f.type === 'snapshot').length;

      const run2 = await ctx.sendAndWait(session.id, '[TCK:basic-turn] after-restart');

      const checks: Check[] = [
        { name: 'pre-restart turn completed', ok: run1.state === 'completed', detail: run1.state },
        {
          name: 'nativeSessionId preserved across restart',
          ok: beforeSession.nativeSessionId === afterSession.nativeSessionId,
          detail: { before: beforeSession.nativeSessionId, after: afterSession.nativeSessionId },
        },
        {
          name: 'Sync v3 generation and row seq unchanged after restart',
          ok: drifted.length === 0 && beforeRows.rows.length === afterRows.rows.length && beforeRows.generation === afterRows.generation,
          detail: { drifted: drifted.length, count: [beforeRows.rows.length, afterRows.rows.length], generation: [beforeRows.generation, afterRows.generation] },
        },
        {
          name: 'resuming at head after restart yields empty delta',
          ok: hello?.mode === 'delta' && resent === 0,
          detail: { mode: hello?.mode, resent },
        },
        { name: 'post-restart turn completed', ok: run2.state === 'completed', detail: run2.state },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'restart-mid-turn',
    category: 'restart-fault-upgrade',
    title: 'Server restart mid-turn adopts live CLI without losing turn outcome',
    requires: { mockLlm: true, mockLlmOnly: true, traits: ['survivesRestart'], persistentStateDir: true },
    async run(ctx) {
      ctx.mockHub.gates.reset('interrupt-mid-stream');
      const { session } = await ctx.createSession({ title: 'TCK restart-mid-turn' });
      const run1 = await ctx.sendMessage(session.id, '[TCK:interrupt-mid-stream]');
      try {
        await ctx.mockHub.gates.waitUntilReached('interrupt-mid-stream', ctx.timeoutMs);
        // A server restart is eligible for takeover after Riffet observes delivery.
        await until(() => ctx.server.services.store.getRun(run1.id).native?.delivery === 'observed', {
          timeoutMs: ctx.timeoutMs, describe: () => 'delivery to be observed before restart',
        });
        const beforeRows = await laneRows(ctx.server, session.id);
        const nativeSessionId = ctx.server.services.store.getSession(session.id).nativeSessionId;
        const nativeTurnId = ctx.server.services.store.getRun(run1.id).native?.nativeTurnId;
        await ctx.rebootServer();
        if (ctx.spec.id === 'traex') {
          await until(() => {
            const active = ctx.server.services.nativeBackends.status(session.id).activeTurn;
            return Boolean(active && active.nativeSessionId === nativeSessionId && active.turnId === nativeTurnId);
          }, { timeoutMs: ctx.timeoutMs, describe: () => 'the restarted server to observe the same active TRAE turn' });
        }
        ctx.mockHub.gates.release('interrupt-mid-stream');

        const done1 = await ctx.waitForRun(run1.id);
        await waitForSettle();
        const afterRows = await laneRows(ctx.server, session.id);

        const checks: Check[] = [
          { name: 'mid-turn run completed after restart', ok: done1.state === 'completed', detail: done1.state },
          {
            name: 'generation stayed stable across mid-turn restart',
            ok: afterRows.generation === beforeRows.generation,
            detail: { before: beforeRows.generation, after: afterRows.generation },
          },
          { name: 'timeline contains the end of the resumed answer', ok: afterRows.headSeq > beforeRows.headSeq
            && afterRows.rows.some(row => row.kind === 'assistant' && row.text.includes('TCK_MID_CHUNK_THREE')), detail: { before: beforeRows.headSeq, after: afterRows.headSeq } },
        ];
        return { ok: checks.every(c => c.ok), checks };
      } finally {
        ctx.mockHub.gates.release('interrupt-mid-stream');
      }
    },
  },

  {
    id: 'cli-sigkill-recovery',
    category: 'restart-fault-upgrade',
    title: 'CLI exit exposes the interrupted turn and preserves at-most-once delivery',
    requires: { mockLlm: true, mockLlmOnly: true },
    async run(ctx) {
      const { session } = await ctx.createSession({ title: 'TCK cli-sigkill-recovery' });
      const marker = randomUUID();
      const original = `[TCK:cli-sigkill-recovery] ${marker}`;
      const followup = `[TCK:basic-turn] after-sigkill ${marker}`;
      const followupReachedModel = () => ctx.mockHub.requests(req => req.lastUserText.split(/\r?\n/).includes(followup)).length > 0;
      // Droid starts a separate JSON-RPC process for each session in the same project.
      const previousPids = ctx.spec.id === 'droid' ? await directCliPids(ctx) : [];
      const originalRequests: number[] = [];
      const removeRoute = ctx.mockHub.addRoute(routeByTag(original, req => {
        originalRequests.push(req.id);
        return replyText('TCK_SIGKILL_STREAM', { chunkSize: 4, gates: { afterChunk: { index: 1, gate: marker } } });
      }));
      ctx.sandbox.registerCleanup(removeRoute);
      const run1 = await ctx.sendMessage(session.id, original);
      const checks: Check[] = [];
      try {
        await ctx.mockHub.gates.waitUntilReached(marker, ctx.timeoutMs);
        if (ctx.spec.id === 'codex' || ctx.spec.id === 'traex') {
          await until(() => ctx.server.services.store.getRun(run1.id).native?.delivery === 'observed', {
            timeoutMs: ctx.timeoutMs, describe: () => 'app-server to bind the running turn before SIGKILL',
          });
        }
        const target = await findCliSignalTarget(ctx, session.id, previousPids);
        if (!target || Math.abs(target) <= 1 || Math.abs(target) === process.pid) {
          throw new Error('No unique session-owned CLI signal target');
        }
        process.kill(target, 'SIGKILL');
        await until(() => {
          try { process.kill(target, 0); return false; }
          catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
        }, { timeoutMs: ctx.timeoutMs, describe: () => `CLI signal target ${target} to exit` });
        checks.push({ name: 'confirmed CLI exit before releasing the stream', ok: true,
          detail: target < 0 ? { processGroup: -target } : { pid: target } });
      } finally {
        ctx.mockHub.gates.release(marker);
      }

      let done1: Run;
      try {
        done1 = await ctx.waitForRun(run1.id);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        checks.push({ name: 'gated run settled after confirmed CLI exit', ok: false, detail });
        return { ok: false, checks };
      }
      const run2 = await ctx.sendMessage(session.id, followup);
      checks.push({ name: 'CLI exit interrupted the gated turn',
        ok: done1.state === 'interrupted' || done1.state === 'failed', detail: done1.state });
      if (done1.native?.delivery === 'uncertain' && !done1.native.queueReleasedAt) {
        const base = `/api/sessions/${session.id}/native/runs/${run1.id}`;
        const recovery = await ctx.server.call<NativeRunRecovery>('POST', `${base}/check`);
        const queued = ctx.server.services.store.getRun(run2.id);
        checks.push({ name: 'unconfirmed input blocks the reviewed queue',
          ok: recovery.run.native?.delivery === 'uncertain' && recovery.queuedRunIds.includes(run2.id)
            && queued.native?.delivery === 'queued' && !followupReachedModel(),
          detail: { previous: recovery.run.native?.delivery, next: queued.native?.delivery, canContinue: recovery.canContinue } });
        const resolved = await ctx.server.callRaw('POST', `${base}/resolve`, { outcome: 'continue', queuedRunIds: recovery.queuedRunIds });
        if (!recovery.canContinue) {
          checks.push({ name: 'unsafe continuation is rejected', ok: resolved.statusCode === 409 && resolved.body.includes('NATIVE_RECOVERY_UNSAFE'), detail: resolved.statusCode });
          await ctx.server.call('POST', `/api/sessions/${session.id}/native/runs/${run2.id}/cancel`);
          const cancelled = await ctx.waitForRun(run2.id);
          checks.push({ name: 'held follow-up could be withdrawn without delivery', ok: cancelled.state === 'cancelled' && !followupReachedModel(), detail: cancelled.state });
        } else {
          checks.push({ name: 'reviewed queue released on confirmation', ok: resolved.statusCode === 200, detail: resolved.statusCode });
        }
      }
      if (ctx.server.services.store.getRun(run2.id).state !== 'cancelled') {
        const next = await ctx.waitForRun(run2.id);
        checks.push({ name: 'deliverable follow-up completed once', ok: next.state === 'completed' && (await deliveredUserRows(ctx, session.id, followup)).length === 1, detail: next.state });
      }
      const { rows } = await laneRows(ctx.server, session.id);
      const originalRows = rows.filter(row => row.kind === 'user' && row.text === original);
      checks.push({ name: 'original input occurs at most once on timeline', ok: originalRows.length <= 1, detail: originalRows.map(row => row.key) });
      checks.push({ name: 'model received original input once without replay', ok: originalRequests.length === 1, detail: originalRequests });
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'stream-disconnect',
    category: 'restart-fault-upgrade',
    title: 'True mid-stream TCP disconnect settles cleanly and recovers on retry',
    requires: { mockLlm: true, mockLlmOnly: true },
    async run(ctx) {
      const { session } = await ctx.createSession({ title: 'TCK stream-disconnect' });
      const beforeRun1 = ctx.mockHub.requests().length;
      const run1 = await ctx.sendAndWait(session.id, '[TCK:stream-disconnect]');
      const run1Reqs = ctx.mockHub.requests().slice(beforeRun1);
      const beforeRun2 = ctx.mockHub.requests().length;
      const run2 = await ctx.sendAndWait(session.id, '[TCK:stream-disconnect] retry');
      const run2Reqs = ctx.mockHub.requests().slice(beforeRun2);
      await waitForSettle();
      const answer = await ctx.latestAssistantText(session.id);

      const checks: Check[] = [
        {
          name: 'mock LLM received and executed disconnect request on first turn',
          ok: run1Reqs.length >= 1,
          detail: { run1Requests: run1Reqs.length },
        },
        { name: 'disconnected turn settled cleanly without hang', ok: TERMINAL_RUN_STATES.has(run1.state), detail: run1.state },
        { name: 'retry turn completed after disconnect', ok: run2.state === 'completed', detail: { state: run2.state, run2Requests: run2Reqs.length } },
        {
          name: 'recovery answer delivered after disconnect',
          ok: answer.includes('TCK_DISCONNECT_RECOVERED') && run2Reqs.some(req => req.lastUserText.includes('[TCK:stream-disconnect] retry')),
          detail: answer.slice(0, 120),
        },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'http-error-recovery',
    category: 'restart-fault-upgrade',
    title: 'Recovery after HTTP 429 rate-limit and HTTP 500 server error',
    requires: { mockLlm: true, mockLlmOnly: true },
    async run(ctx) {
      const { session } = await ctx.createSession({ title: 'TCK http-error-recovery' });
      const firstRequest = ctx.mockHub.requests().length;
      const r429 = await ctx.sendAndWait(session.id, '[TCK:http-error-recovery] status=429');
      const r500 = await ctx.sendAndWait(session.id, '[TCK:http-error-recovery] status=500');
      const rOk = await ctx.sendAndWait(session.id, '[TCK:basic-turn] post-http-error');

      const checks: Check[] = [
        ...[429, 500].map(status => ({
          name: `mock received HTTP ${status} fault request`,
          ok: ctx.mockHub.requests().slice(firstRequest).some(req => req.lastUserText.includes(`[TCK:http-error-recovery] status=${status}`)),
        })),
        { name: '429 turn settled', ok: TERMINAL_RUN_STATES.has(r429.state), detail: r429.state },
        { name: '500 turn settled', ok: TERMINAL_RUN_STATES.has(r500.state), detail: r500.state },
        { name: 'follow-up turn completed cleanly', ok: rOk.state === 'completed' && (await ctx.latestAssistantText(session.id)).includes('TCK_BASIC_OK'), detail: rOk.state },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },

  {
    id: 'cross-version-resume',
    category: 'restart-fault-upgrade',
    title: 'Session created with --prev-bin resumes seamlessly on candidate --bin',
    requires: { mockLlm: true, prevBin: true, capabilities: ['supportsResume'] },
    async run(ctx) {
      const prevBuilt = ctx.spec.buildProfilePayload({
        mockHub: ctx.mockHub,
        sandbox: ctx.sandbox,
        executable: ctx.prevBin,
        model: ctx.model,
        profileId: `compat-prev-${randomUUID().slice(0, 6)}`,
        live: ctx.live,
      });
      await ctx.server.call('POST', `/api/backends/${encodeURIComponent(ctx.spec.id)}/profiles`, prevBuilt.payload);

      const { session } = await ctx.createSession({
        title: 'TCK cross-version-resume',
        profileId: prevBuilt.profileId,
      });
      const r1 = await ctx.sendAndWait(session.id, '[TCK:multi-turn] created-by-prev-bin');
      await ctx.waitForPhase(session.id, ['idle', 'offline']);
      const beforeSession = ctx.server.services.store.getSession(session.id);
      const beforeRows = await laneRows(ctx.server, session.id);

      // A durable app-server survives reboot. Close the old CLI before testing its successor.
      if (ctx.spec.id === 'traex') {
        await ctx.server.call('PATCH', `/api/sessions/${session.id}`, { archived: true });
        await ctx.server.call('PATCH', `/api/sessions/${session.id}`, { archived: false });
      }
      // Switch the profile executable to the candidate binary and reboot to force fresh process resume.
      const candidateBuilt = ctx.spec.buildProfilePayload({
        mockHub: ctx.mockHub,
        sandbox: ctx.sandbox,
        executable: ctx.bin,
        model: ctx.model,
        profileId: prevBuilt.profileId,
        live: ctx.live,
      });
      let versions: string | undefined;
      if (!ctx.live && ctx.spec.id === 'traex') {
        const versionOf = async (executable: unknown) => {
          const { stdout } = await execFileAsync(String(executable), ['--version'], { timeout: ctx.timeoutMs });
          return parseVersion(stdout)?.text;
        };
        const [previous, candidate] = await Promise.all([versionOf(prevBuilt.payload.executable), versionOf(candidateBuilt.payload.executable)]);
        if (!previous || !candidate || previous === candidate) throw new Error('Cross-version resume requires two distinct CLI versions');
        versions = `${previous} to ${candidate}`;
      }
      const { id: _ignored, ...patchBody } = candidateBuilt.payload;
      await ctx.server.call(
        'PATCH',
        `/api/backends/${encodeURIComponent(ctx.spec.id)}/profiles/${encodeURIComponent(prevBuilt.profileId)}`,
        patchBody,
      );
      await ctx.rebootServer();

      const r2 = await ctx.sendAndWait(session.id, '[TCK:multi-turn] resumed-by-new-bin');
      await waitForSettle();
      const afterSession = ctx.server.services.store.getSession(session.id);
      const afterRows = await laneRows(ctx.server, session.id);
      const afterKeys = new Set(afterRows.rows.map(r => r.key));
      const preservedHistory = beforeRows.rows.every(r => afterKeys.has(r.key));

      const checks: Check[] = [
        { name: 'prev-bin turn 1 completed', ok: r1.state === 'completed', detail: r1.state },
        { name: 'candidate-bin turn 2 completed', ok: r2.state === 'completed', detail: r2.state },
        {
          name: 'nativeSessionId preserved across version upgrade',
          ok: Boolean(beforeSession.nativeSessionId) && beforeSession.nativeSessionId === afterSession.nativeSessionId,
          detail: { before: beforeSession.nativeSessionId, after: afterSession.nativeSessionId },
        },
        ...(ctx.spec.id === 'traex' ? [{
          name: 'candidate resumed on a fresh app-server',
          ok: Boolean(afterSession.nativeRuntime?.address && beforeSession.nativeRuntime?.address
            && afterSession.nativeRuntime.address !== beforeSession.nativeRuntime.address),
        }] : []),
        { name: 'prior timeline entry keys preserved', ok: preservedHistory, detail: { before: beforeRows.rows.length, after: afterRows.rows.length } },
      ];
      return { ok: checks.every(c => c.ok), note: versions, checks };
    },
  },

  // =========================================================================
  // 8. 扩展、MCP 与辅助对话
  // =========================================================================
  {
    id: 'skills-discovery',
    category: 'extensions-mcp-sidechat',
    title: 'Isolated project skill appears consistently in extensions and slash catalog',
    requires: {},
    async run(ctx) {
      const extRes = await ctx.server.call<{ items: Array<{ name: string; kind: string }> }>(
        'GET',
        `/api/backends/${encodeURIComponent(ctx.spec.id)}/extensions?projectId=${encodeURIComponent(ctx.projectId)}&profileId=${encodeURIComponent(ctx.profileId)}`,
      );
      const slashRes = await ctx.server.call<NativeSlashCatalog>(
        'GET',
        `/api/backends/${encodeURIComponent(ctx.spec.id)}/slash?projectId=${encodeURIComponent(ctx.projectId)}&profileId=${encodeURIComponent(ctx.profileId)}`,
      );

      const extHasCompat = extRes.items.some(item => item.kind === 'skill' && item.name === 'compat-skill');
      const fixture = ctx.spec.skillFixture;
      const slashHasCompat = slashRes.items.some(item => item.kind === (fixture?.slashKind ?? 'skill') && item.name === (fixture?.slashName ?? 'compat-skill'));

      const checks: Check[] = [
        { name: 'extensions endpoint lists compat-skill', ok: extHasCompat, detail: extRes.items.filter(i => i.kind === 'skill').map(i => i.name) },
        { name: 'slash catalog lists compat-skill', ok: slashHasCompat, detail: { count: slashRes.items.length, slashHasCompat } },
      ];
      return { ok: checks.every(c => c.ok), note: `ext=${extHasCompat} slash=${slashHasCompat}`, checks };
    },
  },

  {
    id: 'mcp-tools-audit',
    category: 'extensions-mcp-sidechat',
    title: 'Audit tools exposed to LLM request journal',
    requires: { mockLlm: true, mockLlmOnly: true },
    async run(ctx) {
      const { session } = await ctx.createSession({ title: 'TCK mcp-tools-audit' });
      const beforeCount = ctx.mockHub.requests().length;
      const run = await ctx.sendAndWait(session.id, '[TCK:basic-turn] audit-tools');
      const newReqs = ctx.mockHub.requests().slice(beforeCount);
      const observedTools = [...new Set(newReqs.flatMap(r => r.toolNames))];

      const checks: Check[] = [
        { name: 'run completed', ok: run.state === 'completed', detail: run.state },
        { name: 'mock LLM recorded at least one request', ok: newReqs.length >= 1, detail: { requests: newReqs.length } },
        {
          name: 'LLM request carried non-empty tool list',
          ok: observedTools.length > 0,
          detail: { toolsCount: observedTools.length, sample: observedTools.slice(0, 10) },
        },
      ];
      if (ctx.spec.id === 'traex') {
        checks.push({ name: 'Responses request advertised the Riffet MCP tools', ok: observedTools.includes('mcp__riffet__.read_context') });
      }
      return { ok: checks.every(c => c.ok), note: `tools=${observedTools.length}`, checks };
    },
  },

  {
    id: 'side-chat',
    category: 'extensions-mcp-sidechat',
    title: 'Side-chat discussion streams answer anchored to parent turn',
    requires: { mockLlm: true, traits: ['sideChat'] },
    async run(ctx) {
      const { session } = await ctx.createSession({ title: 'TCK side-chat parent' });
      const parentRun = await ctx.sendAndWait(session.id, '[TCK:basic-turn] parent-context-passage');
      await waitForSettle();
      const rows = await laneRows(ctx.server, session.id);
      const assistantRow = rows.rows.findLast(r => r.kind === 'assistant');
      if (!assistantRow || assistantRow.kind !== 'assistant') {
        return {
          ok: false,
          note: 'No assistant row found in parent session to anchor side-chat',
          checks: [{ name: 'parent assistant row exists', ok: false }],
        };
      }

      const quoteText = assistantRow.text.slice(0, 60).trim() || 'TCK_BASIC_OK';
      const firstRequest = ctx.mockHub.requests().length;
      const created = await ctx.server.call<{ session: Session; run: Run }>(
        'POST',
        `/api/sessions/${encodeURIComponent(session.id)}/discussions`,
        {
          clientSessionId: `tck-disc-${randomUUID()}`,
          commandId: `tck-disc-cmd-${randomUUID()}`,
          text: '[TCK:side-chat] explain this passage',
          anchor: {
            messageId: assistantRow.key,
            ...(assistantRow.runId ? { runId: assistantRow.runId } : {}),
            ...(assistantRow.event.nativeTurnId ? { nativeTurnId: assistantRow.event.nativeTurnId } : {}),
          },
          quote: {
            exact: quoteText,
            prefix: '',
            suffix: '',
          },
        },
      );
      ctx.trackedSessions.add(created.session.id);
      ctx.trackedRuns.add(created.run.id);

      const discRun = await ctx.waitForRun(created.run.id);
      await waitForSettle();
      const discAnswer = await ctx.latestAssistantText(created.session.id);

      const checks: Check[] = [
        { name: 'parent turn completed', ok: parentRun.state === 'completed', detail: parentRun.state },
        ...(!ctx.live && ctx.spec.id === 'traex' ? [{
          name: 'native side question received the frozen quote without tools',
          ok: ctx.mockHub.requests().slice(firstRequest).some(req => req.toolNames.length === 0 && req.lastUserText.includes('[TCK:side-chat]')
            && (req.system.includes(quoteText) || req.messages.some(message => message.text.includes(quoteText)))),
        }] : []),
        { name: 'side-chat run completed', ok: discRun.state === 'completed', detail: discRun.error ?? discRun.state },
        {
          name: 'side-chat answer streamed',
          ok: ctx.live ? discAnswer.trim().length > 0 : discAnswer.includes('TCK_SIDE_CHAT'),
          detail: discAnswer.slice(0, 120),
        },
      ];
      return { ok: checks.every(c => c.ok), checks };
    },
  },
];

// Check distinct native tool results sent back to the model, before it summarizes them.
function toolOutputCheck(ctx: TckContext, afterId: number, scenario: ScenarioId, expected: string[][]): Check {
  const requests = ctx.mockHub.requests(req => req.id > afterId && req.lastUserText.includes(`[TCK:${scenario}]`));
  const results = requests.map(currentTurnToolResults).findLast(turn => turn.length > 0) ?? [];
  // Gemini may return two same-name function responses without call IDs.
  const remaining = results.filter(result => !result.isError);
  const ok = expected.every(markers => {
    const index = remaining.findIndex(result => markers.every(marker => result.content.includes(marker)));
    if (index < 0) return false;
    remaining.splice(index, 1);
    return true;
  });
  return {
    name: 'native tools returned expected output', ok,
    detail: results.map(result => ({ tool: result.toolName ?? result.toolCallId, output: result.content.slice(0, 200) })),
  };
}

function liveActivities(rows: TimelineRow[]): NativeActivity[] {
  const activities = new Map<string, NativeActivity>();
  for (const row of rows) {
    const activity = row.kind === 'activity' || row.kind === 'tool' ? row.activity : undefined;
    if (activity && isLiveActivity(activity)) activities.set(activity.id, activity);
  }
  return [...activities.values()];
}

async function listStoppableActivities(ctx: TckContext, sessionId: string): Promise<NativeActivity[]> {
  const { rows } = await laneRows(ctx.server, sessionId);
  return liveActivities(rows).filter(activity => activity.status === 'running' && activity.stop);
}

async function waitForRunningWorkers(ctx: TckContext, sessionId: string): Promise<string[]> {
  return until(async () => {
    const rows = await laneRows(ctx.server, sessionId);
    const lanes = rows.rows.flatMap(row => row.kind === 'tool' && row.subagent?.running ? [row.subagent.lane] : []);
    const activities = liveActivities(rows.rows).filter(activity => activity.status === 'running');
    const ids = [...lanes, ...activities.map(activity => activity.id)];
    return ids.length ? ids : undefined;
  }, { timeoutMs: Math.min(ctx.timeoutMs, 15_000), describe: () => 'a running child lane or background activity' });
}

/** What the timeline holds as live activities, for the detail of a check that found none stoppable. */
async function describeLiveActivities(ctx: TckContext, sessionId: string): Promise<Array<{ id: string; kind: string; status: string; stop?: string }>> {
  const { rows } = await laneRows(ctx.server, sessionId);
  return liveActivities(rows).map(activity => ({ id: activity.id, kind: activity.kind, status: activity.status, ...(activity.stop ? { stop: activity.stop.via } : {}) }));
}

async function waitForStoppableActivities(
  ctx: TckContext,
  sessionId: string,
  minCount: number,
  timeoutMs: number,
): Promise<NativeActivity[]> {
  const deadline = Date.now() + timeoutMs;
  let last: NativeActivity[] = [];
  while (Date.now() < deadline) {
    last = await listStoppableActivities(ctx, sessionId);
    if (last.length >= minCount) return last;
    await sleep(150);
  }
  return last;
}

async function waitForActivitiesSettled(
  ctx: TckContext,
  sessionId: string,
  activityIds: readonly string[],
  timeoutMs: number,
): Promise<{ ok: boolean; stillRunning: string[] }> {
  const target = new Set(activityIds);
  const deadline = Date.now() + timeoutMs;
  let stillRunning: string[] = [...target];
  while (Date.now() < deadline) {
    const running = liveActivities((await laneRows(ctx.server, sessionId)).rows);
    stillRunning = running.filter(a => target.has(a.id)).map(a => `${a.id}:${a.status}`);
    if (stillRunning.length === 0) return { ok: true, stillRunning: [] };
    await sleep(150);
  }
  return { ok: stillRunning.length === 0, stillRunning };
}

function pickDifferentConfigPatch(ctx: TckContext, sessionId: string): Record<string, string> | undefined {
  const session = ctx.server.services.store.getSession(sessionId);
  if (ctx.capabilities.supportsPermissionSelection) {
    const permCandidates = [
      ctx.spec.approvalModes?.ask,
      ctx.spec.approvalModes?.auto,
      ...ctx.capabilities.permissions.map(p => p.id),
    ].filter((v): v is string => Boolean(v));
    const distinctPerm = permCandidates.find(id => id !== session.approval);
    if (distinctPerm) return { approval: distinctPerm };
  }
  if (ctx.capabilities.supportsModeSelection) {
    const distinctMode = ctx.capabilities.modes.find(m => m.id !== session.mode)?.id;
    if (distinctMode) return { mode: distinctMode };
  }
  if (ctx.capabilities.supportsModelSelection) {
    const catalogModels = ctx.catalog.models.map(m => m.value);
    const distinctCatalogModel = catalogModels.find(id => id && id !== session.model);
    if (distinctCatalogModel) return { model: distinctCatalogModel };
  }
  return undefined;
}

async function findCliSignalTarget(ctx: TckContext, sessionId: string, previousPids: number[]): Promise<number | undefined> {
  const latestSession = ctx.server.services.store.getSession(sessionId);

  // The app-server owns the model connection. Its attached TUI has a different PID.
  const runtimeAddress = latestSession.nativeRuntime?.address;
  if (runtimeAddress) {
    const credentialDirs = [
      join(ctx.sandbox.cliHome, ctx.spec.id),
      join(ctx.sandbox.cliHome, 'codex'),
      join(ctx.sandbox.cliHome, '.riffet', 'traex', 'endpoints'),
    ];
    const servers = await listWorkbenchAppServers(credentialDirs).catch(() => []);
    const matched = servers.find(s => s.address === runtimeAddress);
    if (matched && matched.pgid > 1) return -matched.pgid;
    return undefined;
  }

  // Terminal-backed CLIs (Claude, Pi TUI, Antigravity).
  if (latestSession.terminalId) {
    const pid = await ctx.server.services.terminal.panePid(latestSession.terminalId).catch(() => undefined);
    if (pid && pid > 1) return pid;
  }

  const candidates = (await directCliPids(ctx)).filter(pid => !previousPids.includes(pid));
  return candidates.length === 1 ? candidates[0] : undefined;
}

async function directCliPids(ctx: TckContext): Promise<number[]> {
  const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,command='], { timeout: 5_000 });
  return stdout.split(/\r?\n/).flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match || Number(match[2]) !== process.pid) return [];
    if (!match[3].includes(ctx.bin ?? ctx.spec.defaultCommand)) return [];
    return [Number(match[1])];
  });
}

export const TCK_SCENARIO_MAP = new Map<ScenarioId, TckScenarioDefinition>(
  TCK_SCENARIOS.map(scenario => [scenario.id, scenario]),
);

function buildTckContext(params: {
  spec: BackendCompatSpec;
  sandbox: CompatSandbox;
  mockHub: MockLlmHub;
  server: CompatServer;
  projectId: string;
  profileId: string;
  model?: string;
  catalog: NativeBackendCatalogEntry;
  traits: NativeBackendTraits;
  timeoutMs: number;
  live: boolean;
  bin?: string;
  prevBin?: string;
}): TckContext {
  const trackedSessions = new Set<string>();
  const trackedRuns = new Set<string>();
  const liveStreams = new Map<string, LaneStream>();

  const ctx: TckContext = {
    spec: params.spec,
    sandbox: params.sandbox,
    mockHub: params.mockHub,
    server: params.server,
    projectId: params.projectId,
    profileId: params.profileId,
    model: params.model,
    capabilities: params.catalog.capabilities,
    traits: params.traits,
    catalog: params.catalog,
    timeoutMs: params.timeoutMs,
    live: params.live,
    bin: params.bin,
    prevBin: params.prevBin,
    trackedSessions,
    trackedRuns,
    liveStreams,

    async rebootServer() {
      const previouslySubscribed = [...liveStreams.keys()];
      for (const stream of liveStreams.values()) stream.close();
      liveStreams.clear();
      await ctx.server.close();
      ctx.server = await bootCompatServer(ctx.sandbox.stateDir, {
        ...(ctx.spec.requiresPlugin ? { requiresPlugin: ctx.spec.requiresPlugin } : {}),
        ...(ctx.spec.id === 'cursor' && ctx.bin ? { cliPath: ctx.bin } : {}),
      });
      // Re-open Sync v3 main-lane subscriptions for active sessions so global invariants keep observing post-reboot traffic.
      for (const sessionId of previouslySubscribed) {
        try {
          ctx.server.services.store.getSession(sessionId);
          liveStreams.set(sessionId, openLane(ctx.server, sessionId, 'main'));
        } catch {
          // Session no longer exists after reboot.
        }
      }
      return ctx.server;
    },

    async createSession(opts = {}) {
      const session = await ctx.server.call<Session>('POST', '/api/sessions', {
        projectId: ctx.projectId,
        kind: 'native',
        title: opts.title ?? `TCK ${ctx.spec.id}`,
        backendId: ctx.spec.id,
        backendProfileId: opts.profileId ?? ctx.profileId,
        ...(opts.model ?? ctx.model ? { model: opts.model ?? ctx.model } : {}),
        ...(opts.mode ? { mode: opts.mode } : {}),
        ...(opts.approval ? { approval: opts.approval } : {}),
      });
      trackedSessions.add(session.id);
      const stream = openLane(ctx.server, session.id, 'main');
      liveStreams.set(session.id, stream);
      return { session, stream };
    },

    async sendMessage(sessionId, text, extra = {}) {
      const commandId = extra.commandId ?? `tck-${randomUUID()}`;
      const run = await ctx.server.call<Run>(
        'POST',
        `/api/sessions/${encodeURIComponent(sessionId)}/native/send`,
        {
          commandId,
          text,
          ...(extra.attachments ? { attachments: extra.attachments } : {}),
        },
      );
      trackedRuns.add(run.id);
      return run;
    },

    async waitForObserved(runId) {
      await until(
        () => {
          const run = ctx.server.services.store.getRun(runId);
          return run.native?.delivery === 'observed' ? true : undefined;
        },
        { timeoutMs: Math.min(20_000, ctx.timeoutMs), intervalMs: 150, describe: () => `run ${runId} to be observed` },
      ).catch(() => undefined);
    },

    async waitForRun(runId, timeoutMs = ctx.timeoutMs) {
      return await until(
        () => {
          const run = ctx.server.services.store.getRun(runId);
          return TERMINAL_RUN_STATES.has(run.state) ? run : undefined;
        },
        {
          timeoutMs,
          intervalMs: 150,
          describe: () => {
            try {
              const run = ctx.server.services.store.getRun(runId);
              const phase = ctx.server.services.nativeBackends.status(run.sessionId).phase;
              return `run ${runId} to settle (state=${run.state}, phase=${phase}, mockReqs=${ctx.mockHub.requests().length})`;
            } catch {
              return `run ${runId} to settle (mockReqs=${ctx.mockHub.requests().length})`;
            }
          },
        },
      );
    },

    async sendAndWait(sessionId, text, extra = {}) {
      const run = await ctx.sendMessage(sessionId, text, { attachments: extra.attachments });
      return await ctx.waitForRun(run.id, extra.timeoutMs ?? ctx.timeoutMs);
    },

    async waitForPhase(sessionId, phases, timeoutMs = ctx.timeoutMs) {
      return await until(
        () => {
          const st = ctx.server.services.nativeBackends.status(sessionId);
          return phases.includes(st.phase) ? st : undefined;
        },
        {
          timeoutMs,
          intervalMs: 120,
          describe: () => {
            const st = ctx.server.services.nativeBackends.status(sessionId);
            return `session ${sessionId} phase in [${phases.join(',')}] (current=${st.phase}, mockReqs=${ctx.mockHub.requests().length})`;
          },
        },
      );
    },

    async waitForInteraction(sessionId, timeoutMs = ctx.timeoutMs) {
      const preferProtocol = ctx.capabilities.interactionTransport === 'both';
      const deadline = Date.now() + timeoutMs;
      let fallbackCard: NativeInteraction | undefined;
      let firstFallbackAt: number | undefined;
      while (Date.now() < deadline) {
        const st = ctx.server.services.nativeBackends.status(sessionId);
        const card = st.interaction;
        if (card) {
          if (!preferProtocol || card.transport === 'protocol') {
            return card;
          }
          fallbackCard = card;
          firstFallbackAt ??= Date.now();
          // Give the protocol hook card a 2.5s grace window from first fallback sighting to supersede the screen card.
          if (Date.now() - firstFallbackAt >= 2_500) return card;
        }
        await sleep(150);
      }
      if (fallbackCard) return fallbackCard;
      const st = ctx.server.services.nativeBackends.status(sessionId);
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for interaction on ${sessionId} (phase=${st.phase}, mockReqs=${ctx.mockHub.requests().length})`,
      );
    },

    buildStopRequest(sessionId) {
      const session = ctx.server.services.store.getSession(sessionId);
      const st = ctx.server.services.nativeBackends.status(sessionId);
      return {
        requestId: `tck-stop-${randomUUID()}`,
        nativeSessionId: st.activeTurn?.nativeSessionId ?? session.nativeSessionId ?? '',
        ...(st.activeTurn?.turnId ? { turnId: st.activeTurn.turnId } : {}),
        ...(session.terminalId ? { terminalId: session.terminalId } : {}),
      };
    },

    async latestAssistantText(sessionId, lane = 'main') {
      const rows = await laneRows(ctx.server, sessionId, lane);
      const assistants = rows.rows.filter(
        (r): r is Extract<TimelineRow, { kind: 'assistant' }> => r.kind === 'assistant',
      );
      return assistants.sort((a, b) => a.pos - b.pos).at(-1)?.text ?? '';
    },
  };

  return ctx;
}

async function runGlobalInvariants(ctx: TckContext): Promise<Check[]> {
  const checks: Check[] = [];

  // 1. Every live main lane stream tiles contiguous, unique seq numbers, reaches head,
  //    and delivered the last answer of every completed turn.
  for (const [sessionId, stream] of ctx.liveStreams.entries()) {
    try {
      let final: TimelineChanges = await laneRows(ctx.server, sessionId, 'main');
      // Give the SSE stream a brief settle window to receive trailing frames before checking head parity.
      if (final.rows.length > 0 && stream.head() < final.headSeq) {
        const settleDeadline = Date.now() + 2_000;
        while (Date.now() < settleDeadline && stream.head() < final.headSeq) {
          await sleep(80);
        }
        final = await laneRows(ctx.server, sessionId, 'main');
      }
      if (final.rows.length > 0) {
        checks.push(...seqChecks('main', stream, final));
        const outline = await laneOutline(ctx.server, sessionId, 'main');
        // A standalone provider notification has no user input or assistant reply.
        const noticeTurns = new Set(final.rows.filter(r => r.kind === 'task_notification').map(r => r.turn));
        for (const row of final.rows) if (row.kind !== 'task_notification') noticeTurns.delete(row.turn);
        const localCommands = new Set([ctx.spec.newTopicCommand ?? '/clear', `/${ctx.capabilities.compactCommand ?? 'compact'}`]);
        const commandTurns = new Set(final.rows.filter(row => row.kind === 'user' && localCommands.has(row.text)).map(row => row.turn));
        // A local slash command may produce only an activity. If it has an answer, still verify delivery.
        for (const row of final.rows) if (row.kind === 'assistant') commandTurns.delete(row.turn);
        const answered = answerChecks('main', stream, final, outline.turns.filter(t =>
          !commandTurns.has(t.turn) && (t.runId || !noticeTurns.has(t.turn))));
        // A miss names the turns and what the timeline holds for them, so the report shows where the answer went.
        for (const check of answered) {
          if (!check.ok) {
            check.detail = {
              missing: check.detail,
              turns: outline.turns.map(t => ({ turn: t.turn, status: t.status, runId: t.runId, rows: final.rows.filter(row => row.turn === t.turn).map(row => row.kind) })),
            };
          }
        }
        checks.push(...answered);
      }
    } catch (error) {
      checks.push({
        name: `invariant: laneRows readable for ${sessionId}`,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    stream.close();
  }
  ctx.liveStreams.clear();

  // 2. Every tracked run settled in a terminal state (no leftover `starting` / dangling run).
  const stuckRuns: string[] = [];
  for (const runId of ctx.trackedRuns) {
    try {
      const run = ctx.server.services.store.getRun(runId);
      if (!TERMINAL_RUN_STATES.has(run.state)) {
        stuckRuns.push(`${run.id}:${run.state}`);
      }
    } catch {
      // session may have been cleaned up
    }
  }
  if (ctx.trackedRuns.size > 0) {
    checks.push({
      name: 'invariant: all scenario runs reached terminal state',
      ok: stuckRuns.length === 0,
      ...(stuckRuns.length ? { detail: stuckRuns } : {}),
    });
  }

  return checks;
}

type TckScriptsHandle =
  | (() => void)
  | {
    resetCounters?: () => void;
    unregister?: () => void;
  };

/**
 * Executes the unified TCK suite for a single backend (built-in or external plugin).
 */
export async function runTckSuite(options: TckSuiteOptions): Promise<TckSuiteReport> {
  const { spec } = options;
  const live = Boolean(options.live);
  const keep = Boolean(options.keep);
  const timeoutMs = (options.timeoutSeconds ?? 120) * 1_000;
  const startedAt = new Date().toISOString();

  const selectedIds: ScenarioId[] = options.scenarios?.length
    ? [...options.scenarios]
    : TCK_SCENARIOS.map(s => s.id);
  const scenarios = selectedIds.map(id => {
    const def = TCK_SCENARIO_MAP.get(id);
    if (!def) throw new Error(`Unknown TCK scenario "${id}"`);
    return def;
  });

  const needsPersistent = scenarios.some(s => s.requires.persistentStateDir);
  const sandbox = await createCompatSandbox({
    backend: spec.id,
    persistentStateDir: needsPersistent,
    skillDirectory: spec.skillFixture?.directory,
    keep,
  });

  const mockHub = new MockLlmHub({ strict: !live, auxiliaryDefaults: true, cursorHooks: options.cursorHooks ?? 'server' });
  await mockHub.start();
  sandbox.registerCleanup(async () => {
    await mockHub.close().catch(() => undefined);
  });
  const scriptsHandle = registerTckScripts(mockHub, { tools: spec.toolMap, projectDir: sandbox.projectDir }) as TckScriptsHandle;

  let restoreEnv: (() => void) | undefined;
  const results: ScenarioExecutionResult[] = [];
  let cliVersion: string | undefined;
  let server: CompatServer | undefined;
  let leakedTmux = false;
  let observedVocabulary: VocabularySnapshot | undefined;

  try {
    const chosenModel = options.model ?? (live ? undefined : spec.defaultModel);
    if (!live && spec.prepareCliHome) {
      await spec.prepareCliHome({ sandbox, mockHub, model: chosenModel ?? spec.defaultModel, executable: options.bin, prevExecutable: options.prevBin });
    }

    const envOverrides: Record<string, string | undefined> = {
      ...(spec.extraEnv?.({ sandbox, mockHub, live }) ?? {}),
      ...(spec.pluginDir ? { RIFFET_DEV_PLUGINS: spec.pluginDir } : {}),
    };
    restoreEnv = applyIsolatedProcessEnv(envOverrides, { live });

    const builtProfile = spec.buildProfilePayload({
      mockHub,
      sandbox,
      executable: options.bin,
      model: chosenModel,
      live,
    });
    const profileConfigDir = typeof builtProfile.payload.configDir === 'string'
      ? builtProfile.payload.configDir
      : undefined;
    if (profileConfigDir) {
      assertIsolatedPath(profileConfigDir);
      await mkdir(profileConfigDir, { recursive: true, mode: 0o700 });
    }

    server = await bootCompatServer(sandbox.stateDir, {
      ...(spec.requiresPlugin ? { requiresPlugin: spec.requiresPlugin } : {}),
      ...(spec.id === 'cursor' && options.bin ? { cliPath: options.bin } : {}),
    });
    sandbox.registerCleanup(async () => {
      if (server) {
        await server.close();
        server = undefined;
      }
    });

    const project = server.services.store.createProject(sandbox.projectDir, `Compat TCK (${spec.id})`);
    await server.call('POST', `/api/backends/${encodeURIComponent(spec.id)}/profiles`, builtProfile.payload);

    const catalog = await server.call<NativeBackendCatalogEntry>(
      'GET',
      `/api/backends/${encodeURIComponent(spec.id)}/catalog?projectId=${encodeURIComponent(project.id)}&profileId=${encodeURIComponent(builtProfile.profileId)}`,
    );
    cliVersion = catalog.cliVersion?.version;

    const driver = server.services.nativeBackends.registry.get(spec.id as NativeBackendId);
    const traits: NativeBackendTraits = driver?.traits ?? {};
    const supportsSideChat = Boolean(driver?.streamDiscussion) || GATEWAY_BACKENDS.has(spec.id);

    const applicabilityEnv: TckApplicabilityInput = {
      tier: spec.tier,
      live,
      offlineMock: !builtProfile.liveOnly,
      prevBin: options.prevBin,
      capabilities: catalog.capabilities,
      traits,
      supportsSideChat,
      supportsBackgroundTasks: spec.supportsBackgroundTasks,
      supportsSubagents: spec.supportsSubagents,
    };

    for (const scenario of scenarios) {
      const t0 = Date.now();
      const mockReason = live ? undefined : spec.mockNotApplicable?.[scenario.id];
      const decision: TckApplicabilityDecision = mockReason
        ? { run: false, verdict: { status: 'not-applicable', note: mockReason } }
        : evaluateScenarioApplicability(scenario, applicabilityEnv);

      if (!decision.run) {
        const entry: ScenarioExecutionResult = {
          id: scenario.id,
          category: scenario.category,
          title: scenario.title,
          verdict: decision.verdict,
          durationMs: Date.now() - t0,
          checks: [],
        };
        results.push(entry);
        options.onScenarioDone?.(entry);
        continue;
      }

      mockHub.gates.reset();
      if (typeof scriptsHandle === 'object' && scriptsHandle !== null) {
        scriptsHandle.resetCounters?.();
      }
      const ctx = buildTckContext({
        spec,
        sandbox,
        mockHub,
        server,
        projectId: project.id,
        profileId: builtProfile.profileId,
        model: builtProfile.model,
        catalog,
        traits,
        timeoutMs,
        live,
        bin: options.bin,
        prevBin: options.prevBin,
      });

      let output: ScenarioRunOutput;
      try {
        output = await scenario.run(ctx);
      } catch (error) {
        output = {
          ok: false,
          note: error instanceof Error ? error.message : String(error),
          checks: [{ name: 'scenario execution', ok: false, detail: error instanceof Error ? error.message : String(error) }],
        };
      } finally {
        server = ctx.server;
      }

      const invariantChecks = await runGlobalInvariants(ctx);

      // Each TRAE conversation owns a native process. Release it before starting the next scenario.
      if (!live && spec.id === 'traex') {
        for (const id of ctx.trackedSessions) {
          const archived = await ctx.server.callRaw('PATCH', `/api/sessions/${encodeURIComponent(id)}`, { archived: true });
          invariantChecks.push({ name: 'released scenario session', ok: archived.statusCode === 200, detail: archived.statusCode });
        }
      }
      const allChecks = [...output.checks, ...invariantChecks];
      const allOk = output.ok && invariantChecks.every(c => c.ok);
      const firstFailed = allChecks.find(c => !c.ok);
      const verdict: ScenarioVerdict = output.status && allOk
        ? { status: output.status, ...(output.note ? { note: output.note } : {}) }
        : allOk
          ? { status: 'pass', ...(output.note ? { note: output.note } : {}) }
          : {
            status: 'fail',
            note: firstFailed && firstFailed.name !== 'scenario execution' ? `${firstFailed.name} failed` : output.note ?? 'scenario failed',
          };

      const entry: ScenarioExecutionResult = {
        id: scenario.id,
        category: scenario.category,
        title: scenario.title,
        verdict,
        durationMs: Date.now() - t0,
        checks: allChecks,
      };
      results.push(entry);
      options.onScenarioDone?.(entry);
    }

    // Collect raw CLI vocabulary directly from sandbox rollout/transcript JSONL before cleanup removes temp dirs.
    observedVocabulary = await collectObservedRawVocabulary(spec.id, sandbox, {
      baselineVersion: cliVersion,
    });
  } finally {
    if (typeof scriptsHandle === 'function') {
      scriptsHandle();
    } else if (typeof scriptsHandle === 'object' && scriptsHandle !== null) {
      scriptsHandle.unregister?.();
    }
    await mockHub.close().catch(() => undefined);
    try {
      leakedTmux = (await sandbox.cleanup()).leakedTmux;
    } finally {
      restoreEnv?.();
    }
  }

  const summary: Record<ScenarioStatus, number> = {
    pass: 0,
    fail: 0,
    'not-applicable': 0,
    'not-exercised': 0,
  };
  for (const r of results) {
    summary[r.verdict.status] += 1;
  }

  const mode: CompatRunMode = live ? 'live' : spec.tier === 'B' ? 'hybrid' : 'mock-llm';
  observedVocabulary ??= await collectObservedRawVocabulary(spec.id, sandbox, {
    baselineVersion: cliVersion,
  });

  return {
    backendId: spec.id,
    tier: spec.tier,
    mode,
    ...(cliVersion ? { cliVersion } : {}),
    os: process.platform,
    startedAt,
    finishedAt: new Date().toISOString(),
    results,
    summary,
    observedVocabulary,
    leakedTmux,
    ...(!live && spec.id === 'cursor' ? { notes: `Offline mock hub (RunSSE + BidiAppend over HTTP/1), hooks=${options.cursorHooks ?? 'server'}` } : {}),
  };
}
