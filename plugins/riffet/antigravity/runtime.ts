import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { NativeRuntimeNotice, NativeStatus } from '@contracts';
import type { AgentConfigurePatch, AgentContext, AgentHost, AgentOpenResult } from '@riffet/plugin-api/experimental/agent';
import { readJson } from './bridge.js';
import { sha, type AgySurfaceReader } from './composer.js';
import type { PreparedAgySession } from './config.js';
import { agyRecord, type AgyRecord, type AgySnapshot } from './protocol.js';
import { canonicalPathSync, type DeferredSteerInputs, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import type { AgySteerHookServer } from './steer-hooks.js';
import type { AgyModel } from './models.js';
import type { AgyRpc } from './rpc.js';
import { agyStepIdentity, mapLiveSnapshot } from './transcript.js';

export interface Launch extends PreparedAgySession {
  config?: AgentConfigurePatch;
  /** The `--model` this launch passed and the labels agy reports for it (models.ts `agyLaunchModel`). */
  requestedModel?: { id: string; labels: string[] };
  configRevision?: number;
  appearanceTone?: 'dark' | 'light';
  command: string;
  args: string[];
  marker: string;
  nonce: string;
  token: string;
  terminalId: string;
  epoch: number;
  startedAt: number;
}

export interface Runtime {
  configBlocked?: 'draft';
  composerDraft?: boolean;
  terminalBlocked?: boolean;
  pendingSubmit?: { at: number; users: number; conversationId?: string };
  surface: AgySurfaceReader;
  surfaceEscalationSince?: number;
  surfaceUnwatch?: () => void;
  surfaceWake?: ReturnType<typeof setTimeout>;
  surfaceWakePending?: boolean;
  pushedSurfaceFrame?: TerminalSurfaceFrame;
  failure?: string;
  ownershipMisses?: number;
  cancelling?: boolean;
  /** agy's own models, to read the label its status line reports back into an id. */
  models?: AgyModel[];
  /** agy started on another model than the launch asked for; said while this launch runs. */
  modelFallback?: string;
  /** Startup log evidence, scoped to this launch and superseded by an explicit working mode. */
  autoModeRejected?: boolean;
  appearancePending?: boolean;
  applying?: boolean;
  conflict?: boolean;
  host: AgentHost;
  context: AgentContext;
  launch: Launch;
  rpc?: AgyRpc;
  snapshot?: AgySnapshot;
  status: NativeStatus;
  /** Last confirmed foreground turn, kept while its executor end is still arriving. */
  lastActiveTurn?: NativeStatus['activeTurn'];
  stopped: boolean;
  tick?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  /** A pending wake for stream frames, which arrive per token and are folded together. */
  frameWake?: ReturnType<typeof setTimeout>;
  stream?: AbortController;
  /** When the stream last failed: it is not reopened on every poll tick while agy keeps refusing it. */
  streamFailedAt?: number;
  /** When the stream last delivered a frame, or was reopened. */
  frameAt?: number;
  streamId?: string;
  /** When the bridge wrote the status `nativeStatus` last returned. */
  statusAt?: number;
  /** The bridge status that last triggered an idle resync; each status record triggers one. */
  idleResyncAt?: number;
  /** Last emitted status fingerprint so idle ticks do not broadcast identical status frames. */
  lastStatusJson?: string;
  /** Last emitted context window fingerprint. */
  lastContextJson?: string;
  unbind?: () => void;
  verifiedAt?: number;
  steerInputs?: DeferredSteerInputs;
  steerEndpoint?: { epoch: number; trajectoryId: string };
  steerClaim?: Promise<void>;
}

/** State shared by every session of one backend instance. */
export interface Hub {
  readonly stateDir: string;
  closed: boolean;
  readonly runtimes: Map<string, Runtime>;
  readonly attaching: Map<string, Promise<Runtime | undefined>>;
  readonly opening: Map<string, Promise<AgentOpenResult>>;
  readonly watchers: Map<string, Set<() => void>>;
  readonly lifecycle: Map<string, number>;
  /** `agy models` per sign-in kind and executable (models.ts `nativeModels`); at most a few, each re-read after a while. */
  readonly catalogs: Map<string, { at: number; models: Promise<AgyModel[]> }>;
  readonly steerHooks: AgySteerHookServer;
  /** Set by the backend: a queued configuration relaunches through its own `open`. */
  reopen: (host: AgentHost, context: AgentContext) => Promise<AgentOpenResult>;
}

/** Three definite misses in a row (about two seconds of polling) is a pane that is not ours, not a slow lookup. */
export const OWNERSHIP_MISSES = 3;
export const OWNERSHIP_FAILED =
  "Riffet could not verify the Antigravity process in this conversation's terminal. " +
  'Close that terminal; the next message starts a new one.';

export class AgyOwnershipError extends Error {}

export const waiting = (snapshot?: AgySnapshot) => snapshot?.steps.some(step => String(step.status).endsWith('_WAITING')) ?? false;

/** Antigravity can retain older steps after dropping their executors. */
export function latestTurn(snapshot: AgySnapshot | undefined, sessionId: string) {
  return snapshot && mapLiveSnapshot(snapshot, sessionId).turns.at(-1);
}

export function cascadeIdle(snapshot?: AgySnapshot): boolean {
  return snapshot?.status === 'CASCADE_RUN_STATUS_IDLE' && !waiting(snapshot);
}

export const userBoundary = (snapshot?: AgySnapshot) =>
  snapshot?.steps.flatMap((step, index) => (step.userInput ? [agyStepIdentity(snapshot, step, index)] : [])) ?? [];

export const sessionRoot = (hub: Hub, id: string) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new Error('Invalid session identity');
  return join(hub.stateDir, 'sessions', id);
};

export async function loadContext(host: AgentHost, id: string): Promise<AgentContext> {
  const session = await host.session(id);
  return { session, project: await host.project(session.projectId), profile: await host.profile(id) };
}

export const epochOf = (hub: Hub, id: string) => hub.lifecycle.get(id) ?? 0;

export function assertCurrent(hub: Hub, id: string, epoch: number): void {
  if (hub.closed || epochOf(hub, id) !== epoch) throw new Error('Antigravity operation was closed');
}

export const FINISHED_SUBAGENT_STATES = new Set(['done', 'completed', 'stopped', 'failed', 'cancelled', 'canceled']);

export function detach(hub: Hub, id: string): void {
  hub.lifecycle.set(id, epochOf(hub, id) + 1);
  const runtime = hub.runtimes.get(id);
  if (!runtime) return;
  runtime.stopped = true;
  runtime.surfaceWakePending = false;
  runtime.pushedSurfaceFrame = undefined;
  runtime.pendingSubmit = undefined;
  runtime.composerDraft = false;
  runtime.steerInputs?.reject('当前连接已关闭，引导尚未发送');
  hub.steerHooks.unbind(id, runtime.launch.nonce);
  clearTimeout(runtime.timer);
  clearTimeout(runtime.frameWake);
  clearTimeout(runtime.surfaceWake);
  runtime.surfaceWake = undefined;
  runtime.surfaceUnwatch?.();
  runtime.surfaceUnwatch = undefined;
  runtime.surface.dispose();
  runtime.stream?.abort();
  (runtime.rpc as { close?: () => void } | undefined)?.close?.();
  runtime.rpc = undefined;
  runtime.unbind?.();
  hub.runtimes.delete(id);
}

/**
 * A saved model/mode/permission change only reaches agy through a relaunch of its TUI, which waits for the
 * native work and the terminal draft. Say so while it waits: the terminal will restart, and a draft holds it.
 */
function configNotice(runtime: Runtime): NativeRuntimeNotice | undefined {
  const session = runtime.host.view.session(runtime.context.session.id);
  if (!session?.configPending || session.configRevision === runtime.launch.configRevision) return undefined;
  return {
    tone: 'neutral',
    label:
      runtime.configBlocked === 'draft'
        ? { en: 'Clear terminal draft to apply', 'zh-Hans': '处理终端未发送内容后生效' }
        : { en: 'Applies after Antigravity restarts', 'zh-Hans': 'Antigravity 空闲重启后生效' },
  };
}

const STOP_LABEL = { en: 'Stop current Antigravity work', 'zh-Hans': '停止当前 Antigravity 任务' };

export function changed(hub: Hub, runtime: Runtime): void {
  for (const wake of hub.watchers.get(runtime.context.session.id) ?? []) wake();
  runtime.host.transcript.wake(runtime.context.session.id);
  const connected = runtime.status.connection?.state === 'connected';
  const stoppable =
    connected &&
    ((['busy', 'attention'].includes(runtime.status.phase) && !runtime.status.requiredAction) ||
      (runtime.status.activity?.background ?? 0) > 0);
  const notice = connected ? configNotice(runtime) : undefined;
  runtime.status.runtimeControl =
    stoppable || notice
      ? {
          owner: 'riffet.antigravity',
          revision: sha(`${runtime.launch.nonce}:${runtime.status.activeTurnId ?? 'current'}`),
          ...(notice ? { notice } : {}),
          ...(stoppable ? { actions: [{ id: 'stop-current', label: STOP_LABEL }] } : {}),
        }
      : undefined;
  const statusJson = JSON.stringify([runtime.status, Boolean(runtime.composerDraft)]);
  if (statusJson !== runtime.lastStatusJson) {
    runtime.lastStatusJson = statusJson;
    runtime.host.emit(runtime.context.session.id, { type: 'status', status: runtime.status });
  }
}

export async function nativeStatus(runtime: Runtime): Promise<AgyRecord | undefined> {
  const record = await readJson(join(runtime.launch.root, 'bridge', 'status.json'), runtime.launch.root);
  if (record?.nonce !== runtime.launch.nonce || !(record.at >= runtime.launch.startedAt) || !agyRecord(record.payload)) return undefined;
  runtime.statusAt = record.at;
  return record.payload;
}

/** Absolute directories explicitly attached to this launch via `--add-dir`. */
function launchAddedDirs(args: readonly unknown[]): string[] {
  const dirs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--add-dir' && typeof args[i + 1] === 'string') {
      const dir = args[++i] as string;
      if (isAbsolute(dir)) dirs.push(dir);
    } else if (typeof arg === 'string' && arg.startsWith('--add-dir=')) {
      const dir = arg.slice('--add-dir='.length);
      if (isAbsolute(dir)) dirs.push(dir);
    }
  }
  return dirs;
}

/**
 * Verifies that a hook payload belongs to this session's workspace: `workspacePaths` must still include the
 * project directory, and `cwd` must be the project directory, the bridge directory, or a directory explicitly
 * attached to this launch via `--add-dir` (which agy may report as `cwd` when sorting workspace paths).
 */
export async function matchesLaunchWorkspace(runtime: Runtime, payload: AgyRecord | undefined): Promise<boolean> {
  if (!Array.isArray(payload?.workspacePaths) || typeof payload.cwd !== 'string' || !payload.cwd) return false;
  const project = canonicalPathSync(runtime.context.project.cwd);
  const workspacePaths = payload.workspacePaths
    .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
    .map(entry => canonicalPathSync(entry));
  if (!workspacePaths.includes(project)) return false;
  const added = Array.isArray(runtime.launch.args) ? launchAddedDirs(runtime.launch.args) : [];
  const allowed = new Set([runtime.launch.bridgeDir, runtime.context.project.cwd, ...added].map(dir => canonicalPathSync(dir)));
  return allowed.has(canonicalPathSync(payload.cwd));
}

/**
 * Whether the foreground composer and active turn are idle (accepting new user input), even if
 * detached background shell commands (`task_count > 0`) or subagents are still running.
 */
export function foregroundIdle(runtime: Runtime, status: AgyRecord | undefined): boolean {
  if (
    !status ||
    status.agent_state !== 'idle' ||
    status.tool_confirmation_pending ||
    Number(status.pending_input_count ?? 0) > 0
  ) {
    return false;
  }
  if (!status.conversation_id) return !runtime.snapshot;
  return runtime.snapshot?.conversationId === status.conversation_id && cascadeIdle(runtime.snapshot);
}

/** Whether both foreground work and all background commands/subagents are idle (safe to restart the process). */
export function idle(runtime: Runtime, status: AgyRecord | undefined): boolean {
  if (!foregroundIdle(runtime, status)) return false;
  if (Number(status!.task_count ?? 0) > 0) return false;
  if (
    Array.isArray(status!.subagents) &&
    status!.subagents.some((child: AgyRecord) => !FINISHED_SUBAGENT_STATES.has(String(child.state ?? child.status ?? '').toLowerCase()))
  ) {
    return false;
  }
  return true;
}

export function expectedLaunch(launch: Launch) {
  return { command: launch.command, args: launch.args, launchMarker: launch.marker };
}

export async function owned(runtime: Runtime): Promise<number> {
  const pids = await runtime.host.terminals.inspect(runtime.launch.terminalId, expectedLaunch(runtime.launch));
  if (pids === undefined) throw runtime.host.error('CLI_BUSY', 'Antigravity terminal could not be inspected yet', 409);
  if (pids.length !== 1) {
    runtime.ownershipMisses = (runtime.ownershipMisses ?? 0) + 1;
    throw new AgyOwnershipError('Antigravity terminal ownership could not be verified');
  }
  runtime.ownershipMisses = 0;
  runtime.verifiedAt = Date.now();
  return pids[0]!;
}

/** `owned` for an explicit request: a pane that is still exec'ing its launcher gets a moment before it counts as foreign. */
export async function verifyOwnership(host: AgentHost, runtime: Runtime): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await owned(runtime);
    } catch (error) {
      const unknown = (error as { code?: unknown }).code === 'CLI_BUSY';
      if (!(error instanceof AgyOwnershipError) && !unknown) throw error;
      if (unknown && attempt >= OWNERSHIP_MISSES) throw error;
      if (attempt >= OWNERSHIP_MISSES) throw host.error('AGY_TERMINAL_UNVERIFIED', OWNERSHIP_FAILED, 409);
      await delay(500);
    }
  }
}
