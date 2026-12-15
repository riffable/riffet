import { SERVER_BUDGET, type NativeStatus } from '@contracts';
import type { TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import { launchRejectedAuto } from './bridge.js';
import type { AgentHost } from '@riffet/plugin-api/experimental/agent';
import { agyToolPermission } from './config.js';
import { editableComposer, onboardingScreen, readyComposer } from './composer.js';
import { queueConfiguration } from './config-queue.js';
import { launchProfile, nativeModels } from './models.js';
import { AGY_ID, agyRecord, applyAgyUpdate, type AgyRecord, type AgySnapshot } from './protocol.js';
import { receipts } from './receipts.js';
import { AgyRpc } from './rpc.js';
import { interactionOf } from './interactions.js';
import { syncSteering } from './steer.js';
import {
  FINISHED_SUBAGENT_STATES,
  OWNERSHIP_FAILED,
  OWNERSHIP_MISSES,
  cascadeIdle,
  changed,
  detach,
  expectedLaunch,
  foregroundIdle,
  idle,
  latestTurn,
  nativeStatus,
  owned,
  userBoundary,
  waiting,
  type Hub,
  type Runtime,
} from './runtime.js';
import { mapLiveSnapshot } from './transcript.js';

type Session = NonNullable<ReturnType<AgentHost['view']['session']>>;
type Surface = Awaited<ReturnType<Runtime['surface']['read']>>;

const TERMINAL_ACTION = { reason: 'terminal', target: 'terminal' } as const;

function resetTerminalSurface(runtime: Runtime, preserveBarrier = false): void {
  const hadEscalation = Boolean(runtime.terminalBlocked || runtime.surfaceEscalationSince !== undefined);
  runtime.terminalBlocked = false;
  runtime.composerDraft = false;
  runtime.surfaceEscalationSince = undefined;
  if (!preserveBarrier || hadEscalation) runtime.surface.reset();
}

/** Only a continuing unknown reading can produce a structural drift report. */
function terminalWait(runtime: Runtime, { frame, reading }: Surface): Pick<NativeStatus, 'phase' | 'requiredAction'> {
  const dialogBlocker = reading.keyboard === 'dialog';
  const draftBlocker = editableComposer(reading) && reading.draft === 'foreignDraft';
  const ready = readyComposer(reading);
  if (ready) {
    runtime.terminalBlocked = false;
    runtime.composerDraft = false;
  } else if (draftBlocker) {
    runtime.terminalBlocked = false;
    runtime.composerDraft = true;
  } else if (dialogBlocker || reading.escalationReady) {
    runtime.terminalBlocked = true;
    runtime.composerDraft = false;
  }

  if (dialogBlocker || draftBlocker) runtime.surface.reset();
  if (!reading.escalationReady || dialogBlocker || draftBlocker) runtime.surfaceEscalationSince = undefined;
  else if (frame && runtime.surfaceEscalationSince !== reading.unknownSince) {
    runtime.surfaceEscalationSince = reading.unknownSince;
    runtime.host.reportSurfaceDrift?.(frame, reading);
  }

  if (runtime.terminalBlocked) return { phase: 'attention', requiredAction: TERMINAL_ACTION };
  if (draftBlocker) return { phase: 'idle' };
  if (!frame && runtime.status.phase === 'idle') return { phase: 'idle' };
  return { phase: ready ? 'idle' : 'starting' };
}

function awaitingSetup(hub: Hub, runtime: Runtime, { frame, reading }: Surface): boolean {
  const waiting = runtime.status.requiredAction?.reason === 'setup';
  if (!readyComposer(reading) && (waiting || onboardingScreen(frame?.grid.plainText()))) {
    // A blank redraw or another wizard page does not change what the queue is waiting for.
    resetTerminalSurface(runtime);
    if (!waiting) {
      runtime.status = { phase: 'attention', requiredAction: { reason: 'setup', target: 'terminal' } };
      changed(hub, runtime);
    }
    return true;
  }
  if (waiting) {
    runtime.status = { phase: 'starting', connection: { state: 'reconnecting' } };
    changed(hub, runtime);
  }
  return false;
}

async function connect(runtime: Runtime): Promise<AgyRpc> {
  const launch = runtime.launch;
  const listener = await runtime.host.terminals.loopbackPorts?.(launch.terminalId, expectedLaunch(launch));
  if (!listener) {
    // Only a complete ownership check can count a miss. An inaccessible
    // listener alone is a transient connection failure.
    await owned(runtime);
    throw new Error('Antigravity local protocol is unavailable');
  }
  const { pid, ports } = listener;
  for (const port of ports) {
    if (runtime.stopped || runtime.cancelling || runtime.launch !== launch) break;
    const rpc = new AgyRpc({ port, token: launch.token });
    try {
      await rpc.call('Heartbeat', {}, AbortSignal.timeout(1000));
    } catch {
      rpc.close();
      continue;
    }
    try {
      if (await owned(runtime) === pid && !runtime.stopped && !runtime.cancelling && runtime.launch === launch) return rpc;
    } catch (error) {
      rpc.close();
      throw error;
    }
    rpc.close();
    break;
  }
  throw new Error('Antigravity local protocol is unavailable');
}

const ACTIVE_POLL_MS = 750;
const IDLE_POLL_MS = 3000;
const SURFACE_WAKE_MS = 25;

function cachePushedSurfaceFrame(runtime: Runtime, frame: TerminalSurfaceFrame): void {
  if (!runtime.pushedSurfaceFrame
    || frame.epoch !== runtime.pushedSurfaceFrame.epoch
    || frame.frameId > runtime.pushedSurfaceFrame.frameId) {
    runtime.pushedSurfaceFrame = frame;
  }
}

function takePushedSurfaceFrame(runtime: Runtime, explicit?: TerminalSurfaceFrame): TerminalSurfaceFrame | undefined {
  const cached = runtime.pushedSurfaceFrame;
  runtime.pushedSurfaceFrame = undefined;
  if (!explicit) return cached;
  if (!cached) return explicit;
  if (cached.epoch === explicit.epoch && cached.frameId > explicit.frameId) return cached;
  return explicit;
}

function wakeFromSurface(hub: Hub, runtime: Runtime): void {
  if (runtime.stopped || hub.closed || runtime.failure || runtime.cancelling || runtime.surface.isInteracting) return;
  if (runtime.tick) {
    runtime.surfaceWakePending = true;
    return;
  }
  if (runtime.surfaceWake) return;
  runtime.surfaceWake = setTimeout(() => {
    runtime.surfaceWake = undefined;
    if (runtime.stopped || hub.closed || runtime.failure || runtime.cancelling || runtime.surface.isInteracting) return;
    if (runtime.tick) {
      runtime.surfaceWakePending = true;
      return;
    }
    clearTimeout(runtime.timer);
    runtime.timer = undefined;
    const pushed = takePushedSurfaceFrame(runtime);
    void refresh(hub, runtime, pushed).finally(() => schedule(hub, runtime));
  }, SURFACE_WAKE_MS);
  runtime.surfaceWake.unref?.();
}

function ensureSurfaceWatch(hub: Hub, runtime: Runtime): void {
  if (runtime.surfaceUnwatch || !runtime.host.terminals.watchSurface) return;
  try {
    runtime.surfaceUnwatch = runtime.surface.watch(
      frame => {
        cachePushedSurfaceFrame(runtime, frame);
        wakeFromSurface(hub, runtime);
      },
      {
        mode: 'sync_or_quiet',
        quietMs: 80,
        maxIntervalMs: 300,
        deltaOnly: true,
        onResume: () => wakeFromSurface(hub, runtime),
      },
    );
  } catch {
    // Terminal unavailable or rejected watch; periodic timer remains active.
  }
}

export function schedule(hub: Hub, runtime: Runtime): void {
  if (runtime.stopped || hub.closed || runtime.failure) return;
  ensureSurfaceWatch(hub, runtime);
  // One loop per runtime: a recovery that reschedules while a tick is still finishing replaces it.
  clearTimeout(runtime.timer);
  const quiet =
    runtime.status.phase === 'idle' &&
    !(runtime.status.activity?.background) &&
    runtime.status.connection?.state === 'connected' &&
    Boolean(runtime.stream && !runtime.stream.signal.aborted) &&
    !runtime.appearancePending &&
    !runtime.host.view.session(runtime.context.session.id)?.configPending;
  runtime.timer = setTimeout(() => {
    void refresh(hub, runtime).finally(() => schedule(hub, runtime));
  }, quiet ? IDLE_POLL_MS : ACTIVE_POLL_MS);
  runtime.timer.unref();
}

/** Surfaces a modal-occupied idle terminal so the dispatcher holds the queue instead of retrying every 1.5 s. */
export function blockOnTerminal(hub: Hub, runtime: Runtime): void {
  runtime.terminalBlocked = true;
  runtime.composerDraft = false;
  runtime.status = {
    ...runtime.status,
    phase: 'attention',
    requiredAction: TERMINAL_ACTION,
  };
  changed(hub, runtime);
  schedule(hub, runtime);
}

/** Records a passive foreign composer draft without escalating the idle session itself to terminal attention. */
export function blockOnDraft(hub: Hub, runtime: Runtime): void {
  runtime.terminalBlocked = false;
  runtime.composerDraft = true;
  const { requiredAction: _cleared, ...rest } = runtime.status;
  runtime.status = { ...rest, phase: 'idle' };
  changed(hub, runtime);
  schedule(hub, runtime);
}

/** Marks an input as freshly submitted so passive polls do not bounce back to idle before agy's status catches up. */
export function markSubmitted(hub: Hub, runtime: Runtime, users: number, conversationId?: string): void {
  runtime.pendingSubmit = { at: Date.now(), users, ...(conversationId ? { conversationId } : {}) };
  resetTerminalSurface(runtime, true);
  const { requiredAction: _cleared, ...rest } = runtime.status;
  runtime.status = { ...rest, phase: 'busy' };
  changed(hub, runtime);
  schedule(hub, runtime);
}

/** The poll failed: record why the pane is unreachable, and end the turns of a terminal that has exited. */
async function pollFailed(hub: Hub, runtime: Runtime, surface?: Surface): Promise<void> {
  if (runtime.stopped || hub.closed || runtime.cancelling) return;
  runtime.steerInputs?.reject('当前连接已关闭，引导尚未发送');
  (runtime.rpc as { close?: () => void } | undefined)?.close?.();
  runtime.rpc = undefined;
  runtime.stream?.abort();
  const terminal = await runtime.host.terminals.get(runtime.launch.terminalId).catch(() => undefined);
  if (runtime.stopped || hub.closed || runtime.cancelling) return;
  const exited = terminal?.state === 'exited';
  if (exited) await endOpenTurns(runtime);
  if (!exited && (runtime.ownershipMisses ?? 0) >= OWNERSHIP_MISSES) runtime.failure = OWNERSHIP_FAILED;
  if (runtime.failure) {
    runtime.surfaceWakePending = false;
    runtime.pushedSurfaceFrame = undefined;
    clearTimeout(runtime.surfaceWake);
    runtime.surfaceWake = undefined;
    runtime.surfaceUnwatch?.();
    runtime.surfaceUnwatch = undefined;
  }
  if (!exited && !runtime.failure && runtime.status.requiredAction?.reason === 'setup') return;
  if (exited || runtime.failure) resetTerminalSurface(runtime);
  const { requiredAction: previousAction, ...previousStatus } = runtime.status;
  const currentSurface = surface && (!surface.frame || surface.frame.epoch === terminal?.epoch) ? surface : undefined;
  const requiredAction = !exited && !runtime.failure
    ? (currentSurface ? terminalWait(runtime, currentSurface).requiredAction : previousAction)
    : undefined;
  runtime.status = runtime.failure
    ? { phase: 'offline', notice: runtime.failure, noticeLevel: 'error', connection: { state: 'failed', message: runtime.failure } }
    : {
        ...(exited ? {} : previousStatus),
        phase: exited ? 'offline' : requiredAction?.reason === 'terminal' ? 'attention' : 'starting',
        ...(requiredAction ? { requiredAction } : {}),
        connection: { state: exited ? 'disconnected' : 'reconnecting', message: 'Antigravity connection is unavailable' },
      };
  changed(hub, runtime);
  // Nothing comes back from an exited terminal: stop polling it and release its MCP binding. The session then
  // reports offline until the next message or an explicit open launches agy again.
  if (exited && hub.runtimes.get(runtime.context.session.id) === runtime) detach(hub, runtime.context.session.id);
}

/** Ends the foreground turn agy left open when its terminal exited. */
export async function endOpenTurns(runtime: Runtime): Promise<void> {
  const sessionId = runtime.context.session.id;
  const snapshot = runtime.snapshot;
  runtime.snapshot = undefined;
  const turn = latestTurn(snapshot, sessionId);
  const last = runtime.lastActiveTurn;
  const wasActive = last && last.nativeSessionId === snapshot?.conversationId && last.turnId === turn?.id;
  if (turn && !turn.status && (!cascadeIdle(snapshot) || wasActive)) {
    await runtime.host.transcript
      .endTurn(sessionId, turn.id, 'interrupted', new Date().toISOString(), 'Antigravity terminal exited')
      .catch(() => undefined);
  }
}

export function refresh(hub: Hub, runtime: Runtime, pushedFrame?: TerminalSurfaceFrame): Promise<void> {
  if (runtime.tick) {
    if (pushedFrame) cachePushedSurfaceFrame(runtime, pushedFrame);
    return runtime.tick;
  }
  const candidate = takePushedSurfaceFrame(runtime, pushedFrame);
  const tick = poll(hub, runtime, candidate)
    .catch(() => pollFailed(hub, runtime))
    .finally(() => {
      if (runtime.tick === tick) runtime.tick = undefined;
      if (runtime.surfaceWakePending && !runtime.stopped && !hub.closed && !runtime.failure && !runtime.cancelling) {
        runtime.surfaceWakePending = false;
        wakeFromSurface(hub, runtime);
      }
    });
  runtime.tick = tick;
  return tick;
}

/** Each wake has the host map the whole conversation, so frames that arrive per token share one per window. */
const FRAME_WAKE_MS = 100;
function frameChanged(hub: Hub, runtime: Runtime): void {
  if (runtime.frameWake) return;
  runtime.frameWake = setTimeout(() => {
    runtime.frameWake = undefined;
    if (!runtime.stopped && !hub.closed) changed(hub, runtime);
  }, FRAME_WAKE_MS);
  runtime.frameWake.unref();
}

function readStream(hub: Hub, runtime: Runtime, id: string): void {
  if (runtime.stopped || hub.closed || runtime.cancelling) return;
  runtime.stream?.abort();
  const controller = new AbortController();
  runtime.stream = controller;
  runtime.streamId = id;
  void runtime
    .rpc!.stream(
      id,
      update => {
        if (controller.signal.aborted || runtime.stream !== controller || runtime.stopped || hub.closed || runtime.cancelling) return;
        runtime.frameAt = Date.now();
        runtime.snapshot = applyAgyUpdate(runtime.snapshot, update);
        const interaction = runtime.snapshot && interactionOf(runtime.snapshot)?.view;
        const isWaiting = waiting(runtime.snapshot);
        const isRunning = runtime.snapshot?.status === 'CASCADE_RUN_STATUS_RUNNING';
        if (isWaiting || isRunning) {
          runtime.pendingSubmit = undefined;
          resetTerminalSurface(runtime);
        }
        const { requiredAction: currentRequiredAction, ...restStatus } = runtime.status;
        runtime.status = {
          ...restStatus,
          ...(!isWaiting && !isRunning && currentRequiredAction ? { requiredAction: currentRequiredAction } : {}),
          ...(isWaiting
            ? { phase: 'attention' as const }
            : isRunning
            ? { phase: 'busy' as const }
            : {}),
          ...(interaction ? { interaction } : { interaction: undefined }),
        };
        frameChanged(hub, runtime);
      },
      controller.signal,
    )
    .catch(() => {
      if (runtime.stream === controller && !controller.signal.aborted) runtime.streamFailedAt = Date.now();
    })
    .finally(() => {
      controller.abort();
    });
}

/**
 * Replaces the snapshot with a fresh full read and reopens the stream on it. A unary read assigned while the
 * old stream keeps applying frames can land after a newer frame and roll a step back, and that index then
 * gets no further frame; a reopened stream starts again from a baseline.
 */
export async function resync(hub: Hub, runtime: Runtime, id: string) {
  runtime.stream?.abort();
  runtime.snapshot = await runtime.rpc!.snapshot(id);
  runtime.frameAt = Date.now();
  readStream(hub, runtime, id);
  return runtime.snapshot;
}

const STREAM_RETRY_MS = 5000;
/** The stream has no keepalive. A run with no frame for this long gets one fresh read; a long tool call may just be quiet. */
const STREAM_SILENT_MS = 30_000;
/** Grace window after Enter before passive polls treat a trailing idle bridge record as ready again. */
const PENDING_SUBMIT_MS = 3_000;

function hasPendingSubmit(runtime: Runtime, status: AgyRecord): boolean {
  const pending = runtime.pendingSubmit;
  if (!pending) return false;
  const movedConversation = Boolean(
    status.conversation_id && pending.conversationId && status.conversation_id !== pending.conversationId,
  );
  if (
    Date.now() - pending.at >= PENDING_SUBMIT_MS
    || movedConversation
    || userBoundary(runtime.snapshot).length > pending.users
    || status.agent_state !== 'idle'
    || status.tool_confirmation_pending
    || waiting(runtime.snapshot)
    || runtime.snapshot?.status === 'CASCADE_RUN_STATUS_RUNNING'
  ) {
    runtime.pendingSubmit = undefined;
    return false;
  }
  return true;
}

function derivePhase(runtime: Runtime, status: AgyRecord): NativeStatus['phase'] {
  const pending = hasPendingSubmit(runtime, status);
  if (waiting(runtime.snapshot) || status.tool_confirmation_pending) return 'attention';
  if (pending) return 'busy';
  if (foregroundIdle(runtime, status)) return 'idle';
  if (status.agent_state === 'working' || runtime.snapshot?.status === 'CASCADE_RUN_STATUS_RUNNING') return 'busy';
  return 'starting';
}

/**
 * A queued restart is acknowledged once agy is idle on a launch that carries the saved revision. What agy then
 * reports is the configuration even where it differs from the request (a model outside its agent catalog falls
 * back, the reader picks another in the TUI); `adoptObservedConfig` records that. Waiting for an exact match
 * would hold every message for good.
 */
async function settleConfiguration(hub: Hub, runtime: Runtime, session: Session): Promise<void> {
  if (session.configRevision !== runtime.launch.configRevision) {
    queueConfiguration(hub, runtime);
    return;
  }
  await runtime.host.updateSession(session.id, { configPending: false });
}

const SETTLED_STEP_STATUS = /_(?:DONE|ERROR|CANCELED|INTERRUPTED|CLEARED|INVALID)$/;

function deriveActivity(runtime: Runtime, status: AgyRecord, sessionId: string) {
  const compacting = Boolean(
    runtime.snapshot?.steps.some(step => agyRecord(step.checkpoint) && !SETTLED_STEP_STATUS.test(String(step.status ?? ''))),
  );
  const taskCount = Number(status.task_count ?? 0);
  const runningSubagents = Array.isArray(status.subagents)
    ? status.subagents.filter(
        (child: AgyRecord) => !FINISHED_SUBAGENT_STATES.has(String(child.state ?? child.status ?? '').toLowerCase()),
      ).length
    : 0;
  const runningJobs = runtime.snapshot
    ? mapLiveSnapshot(runtime.snapshot, sessionId).jobs.filter(job => job.status === 'running').length
    : 0;
  const background = Math.max(Number.isFinite(taskCount) && taskCount > 0 ? taskCount : 0, runningSubagents + runningJobs);
  return compacting || background > 0 ? { compacting, background } : undefined;
}

function observedMode(status: AgyRecord): string | undefined {
  if (status.cycle_mode === '') return 'agent';
  return ['plan', 'accept-edits', 'auto', 'agent'].includes(status.cycle_mode) ? status.cycle_mode : undefined;
}

async function modeFallback(runtime: Runtime, status: AgyRecord, session: Session): Promise<NativeStatus['modeFallback']> {
  if (runtime.launch.config?.mode !== 'auto' || ['initializing', 'authenticating'].includes(status.agent_state)) return;
  const observed = status.cycle_mode;
  const switchedInTerminal = typeof observed === 'string' && observed !== '' && observed !== 'agent';
  if (switchedInTerminal || (!session.configPending && session.mode && !['auto', 'agent'].includes(session.mode))) {
    runtime.autoModeRejected = false;
    return;
  }
  if (runtime.autoModeRejected === undefined) {
    const rejected = await launchRejectedAuto(runtime.launch);
    // The first bridge callback may win the race with agy's startup log. Stop probing after startup.
    if (rejected || Date.now() - runtime.launch.startedAt >= SERVER_BUDGET.agentStartupNoticeMs) runtime.autoModeRejected = rejected;
  }
  if (runtime.autoModeRejected) return { requestedMode: 'auto', actualMode: 'agent' };
}

/**
 * Mirror the model, mode and permission the terminal reports back into the session. agy running the model its launch
 * asked for keeps that launch's selection (its effort, a gateway id); another one - a pick in agy's `/model`, or the
 * default agy fell back to at start - is read back into agy's id. While agy starts (`authenticating`,
 * `initializing`) its status line shows the model saved in its settings, not the one it runs, so only a started
 * agy is read.
 */
async function adoptObservedConfig(runtime: Runtime, session: Session, status: AgyRecord): Promise<void> {
  const started = status.agent_state === 'idle' || status.agent_state === 'working';
  const label = started
    ? [status.model?.display_name, status.model?.id].find((value): value is string => typeof value === 'string' && !!value)
    : undefined;
  const requested = runtime.launch.requestedModel;
  const selected = runtime.launch.config?.model;
  const asked = !!label && !!requested?.labels.includes(label);
  // While the session still holds the selection this launch started with, another model is agy's own fallback.
  if (label && requested && !asked && session.model === selected)
    runtime.modelFallback = `Antigravity could not use ${requested.id}; running ${label} instead.`;
  const model = !label ? undefined : asked ? selected : runtime.models?.find(item => item.name === label)?.value;
  // A confirmed fallback describes this process only. Keep the saved choice for the next launch.
  const mode = runtime.status.modeFallback?.actualMode ?? observedMode(status) ?? session.mode ?? runtime.launch.config?.mode;
  const rawApproval = status.tool_permission ?? status.toolPermission ?? status.approval;
  let observedApproval: string | undefined;
  if (typeof rawApproval === 'string' && rawApproval) {
    try {
      observedApproval = agyToolPermission(rawApproval);
    } catch {
      /* ignore unknown native permission values */
    }
  }
  const approval = session.approval === 'dontAsk' ? 'dontAsk' : (observedApproval ?? runtime.launch.config?.approval);
  const observed = { ...(model ? { model } : {}), mode, ...(approval ? { approval } : {}) };
  runtime.status = { ...runtime.status, ...observed };
  // A default-mode callback can precede the startup diagnostic. Keep Auto until that check settles.
  const keepAuto = runtime.launch.config?.mode === 'auto' && mode === 'agent' && runtime.autoModeRejected !== false;
  const patch = keepAuto ? { ...observed, mode: session.mode } : observed;
  if (Object.entries(patch).some(([key, value]) => session[key as keyof typeof session] !== value)) {
    await runtime.host.updateSession(session.id, patch);
  }
}

const VERIFY_ACTIVE_MS = 5_000;
const VERIFY_IDLE_MS = 30_000;

function isCliBusy(error: unknown): boolean {
  return (error as { code?: unknown } | undefined)?.code === 'CLI_BUSY';
}

export async function poll(hub: Hub, runtime: Runtime, pushedFrame?: TerminalSurfaceFrame): Promise<void> {
  if (runtime.stopped || runtime.cancelling || runtime.failure || hub.closed || runtime.surface.isInteracting) return;
  let pendingPushed = takePushedSurfaceFrame(runtime, pushedFrame);
  const readObservedSurface = async (): Promise<Surface> => {
    if (pendingPushed) {
      const candidate = pendingPushed;
      pendingPushed = undefined;
      const terminal = await runtime.host.terminals.get(runtime.launch.terminalId).catch(() => undefined);
      if (terminal && terminal.id === runtime.launch.terminalId) {
        const observed = runtime.surface.observePushed(candidate, { id: terminal.id, epoch: terminal.epoch }, { observe: true });
        if (observed) return observed;
      }
    }
    return runtime.surface.read({ observe: true });
  };
  const waitingForSetup = runtime.status.requiredAction?.reason === 'setup';
  const verifyInterval = runtime.status.phase === 'idle' && !runtime.status.activity?.background ? VERIFY_IDLE_MS : VERIFY_ACTIVE_MS;
  if (runtime.rpc && (!runtime.verifiedAt || Date.now() - runtime.verifiedAt > verifyInterval)) {
    try {
      await owned(runtime);
    } catch (error) {
      if (!isCliBusy(error)) throw error;
      const terminal = await runtime.host.terminals.get(runtime.launch.terminalId).catch(() => undefined);
      if (runtime.stopped || hub.closed || runtime.cancelling) return;
      if (!terminal || terminal.state === 'exited') throw error;
      // An incomplete OS process lookup on a live terminal is transient: keep the healthy RPC/stream
      // intact instead of tearing down and flipping an idle session to `starting`, and leave
      // `verifiedAt` stale so a later tick re-verifies ownership.
    }
  }
  let surface: Surface | undefined;
  if (!runtime.rpc || runtime.status.phase === 'starting' || waitingForSetup) {
    surface = await readObservedSurface();
    if (runtime.stopped || hub.closed || runtime.cancelling) return;
    if (awaitingSetup(hub, runtime, surface)) return;
  }
  if (!runtime.rpc) {
    try {
      runtime.rpc = await connect(runtime);
    } catch {
      await pollFailed(hub, runtime, surface);
      return;
    }
  }
  const status = await nativeStatus(runtime);
  if (runtime.stopped || hub.closed || runtime.cancelling) return;
  if (!status) {
    if (runtime.failure || runtime.conflict) return;
    const interaction = await runtime.host.dialogs.current?.(runtime.context.session.id).catch(() => null);
    if (runtime.stopped || hub.closed || runtime.cancelling) return;
    if (interaction) {
      resetTerminalSurface(runtime);
      runtime.status = { phase: 'attention', interaction, connection: { state: 'connected' } };
    } else {
      const current = surface ?? await readObservedSurface();
      if (runtime.stopped || hub.closed || runtime.cancelling || runtime.surface.isInteracting) return;
      if (awaitingSetup(hub, runtime, current)) return;
      const { requiredAction } = terminalWait(runtime, current);
      const previous = runtime.status;
      if (requiredAction || previous.requiredAction?.reason === 'terminal' || previous.phase === 'starting' || previous.phase === 'idle') {
        runtime.status = {
          ...previous,
          phase: requiredAction ? 'attention' : 'starting',
          requiredAction,
          interaction: undefined,
          connection: { state: 'connected' },
        };
      }
    }
    changed(hub, runtime);
    return;
  }
  // Once per launch: a failed list is not cached by `nativeModels`, and this runs on every tick.
  runtime.models ??= await launchProfile(runtime.host, runtime.context.profile)
    .then(profile => nativeModels(hub, profile))
    .catch(() => []);
  const id = typeof status.conversation_id === 'string' && AGY_ID.test(status.conversation_id) ? status.conversation_id : undefined;
  const session = runtime.host.view.session(runtime.context.session.id);
  if (!session) return;
  if (session.nativeSessionId && ((id && id !== session.nativeSessionId) || (!id && status.agent_state === 'idle'))) {
    runtime.conflict = true;
    runtime.steerInputs?.reject('当前任务已结束或改变，引导尚未发送');
    runtime.stream?.abort();
    runtime.status = {
      phase: 'attention',
      connection: { state: 'conflict', message: 'The terminal switched to another Antigravity conversation' },
    };
    changed(hub, runtime);
    return;
  }
  runtime.conflict = false;
  if (id && !session.nativeSessionId) {
    await runtime.host.setNativeSessionId(session.id, id);
    runtime.snapshot = undefined;
    runtime.stream?.abort();
    runtime.streamId = undefined;
  }
  const streamDown = !runtime.stream || runtime.stream.signal.aborted || runtime.streamId !== id;
  const backingOff = runtime.streamId === id && Date.now() - (runtime.streamFailedAt ?? 0) < STREAM_RETRY_MS;
  const silent = runtime.snapshot?.status === 'CASCADE_RUN_STATUS_RUNNING' && Date.now() - (runtime.frameAt ?? 0) > STREAM_SILENT_MS;
  // The bridge can report idle before the stream does, or keep an idle status through a turn when agy does not
  // refresh its status line, so a disagreement is checked once per status record, not on every tick.
  const unconfirmedIdle =
    status.agent_state === 'idle' && runtime.snapshot?.status !== 'CASCADE_RUN_STATUS_IDLE' && runtime.idleResyncAt !== runtime.statusAt;
  if (id && !backingOff && (streamDown || silent || unconfirmedIdle)) {
    if (unconfirmedIdle) runtime.idleResyncAt = runtime.statusAt;
    await resync(hub, runtime, id);
  } else if (id && streamDown) runtime.snapshot = await runtime.rpc.snapshot(id);
  let interaction = runtime.snapshot && interactionOf(runtime.snapshot)?.view;
  if (!interaction && (status.tool_confirmation_pending || waiting(runtime.snapshot) || !runtime.snapshot)) {
    interaction = (await runtime.host.dialogs.current?.(session.id).catch(() => null)) ?? undefined;
  }
  let phase: NativeStatus['phase'] = derivePhase(runtime, status);
  let requiredAction: NativeStatus['requiredAction'];
  if (phase === 'idle') {
    const current = surface ?? await readObservedSurface();
    if (runtime.stopped || hub.closed || runtime.cancelling || runtime.surface.isInteracting) return;
    if (awaitingSetup(hub, runtime, current)) return;
    ({ phase, requiredAction } = terminalWait(runtime, current));
  } else {
    resetTerminalSurface(runtime);
  }
  const latest = latestTurn(runtime.snapshot, session.id);
  const turn = latest?.status || cascadeIdle(runtime.snapshot) ? undefined : latest;
  const owner = turn && id ? runtime.host.view.runsOfTurn?.(session.id, id, turn.id).find(run => run.intent !== 'steer') : undefined;
  const activity = deriveActivity(runtime, status, session.id);
  if (latest?.status || runtime.lastActiveTurn?.nativeSessionId !== id || runtime.lastActiveTurn?.turnId !== latest?.id) {
    runtime.lastActiveTurn = undefined;
  }
  if (turn && id && (phase === 'attention' || phase === 'busy')) {
    runtime.lastActiveTurn = { nativeSessionId: id, turnId: turn.id };
  }
  const fallback = await modeFallback(runtime, status, session);
  if (runtime.stopped || hub.closed || runtime.cancelling || runtime.surface.isInteracting) return;
  runtime.status = {
    phase,
    ...(fallback ? { modeFallback: fallback } : {}),
    ...(requiredAction ? { requiredAction } : {}),
    ...(turn && id ? { activeTurnId: turn.id, activeTurn: {
      nativeSessionId: id, turnId: turn.id, ...(owner ? { ownerRunId: owner.id } : {}),
    } } : {}),
    connection: { state: 'connected' },
    ...(id ? { history: { state: 'ready' as const } } : {}),
    ...(interaction ? { interaction } : {}),
    ...(activity ? { activity } : {}),
    // A model agy would not start with is said for as long as this launch runs: the first message usually rides on it.
    ...(runtime.modelFallback ? { notice: runtime.modelFallback, noticeLevel: 'warning' as const } : {}),
  };
  if (runtime.snapshot) syncSteering(runtime, await receipts(runtime));
  if (phase === 'idle' && idle(runtime, status)) {
    if (session.configPending) await settleConfiguration(hub, runtime, session);
    else if (runtime.appearancePending) queueConfiguration(hub, runtime);
  }
  if (!runtime.host.view.session(session.id)?.configPending) await adoptObservedConfig(runtime, session, status);
  const context = buildAgyContext(runtime.snapshot, status.context_window);
  if (context) {
    const contextJson = JSON.stringify(context);
    if (contextJson !== runtime.lastContextJson) {
      runtime.lastContextJson = contextJson;
      runtime.host.emit(session.id, { type: 'context', context });
    }
  }
  changed(hub, runtime);
}

const AGY_TOKEN_GROUP_META: Record<string, { id: string; label: string }> = {
  TOKEN_TYPE_SYSTEM_PROMPT: { id: 'system_prompt', label: 'System prompt' },
  '1': { id: 'system_prompt', label: 'System prompt' },
  TOKEN_TYPE_TOOLS: { id: 'system_tools', label: 'System tools' },
  '2': { id: 'system_tools', label: 'System tools' },
  TOKEN_TYPE_RULES: { id: 'rules', label: 'Rules' },
  '3': { id: 'rules', label: 'Rules' },
  TOKEN_TYPE_MCP_TOOLS: { id: 'mcp_tools', label: 'MCP tools' },
  '4': { id: 'mcp_tools', label: 'MCP tools' },
  TOKEN_TYPE_SKILLS: { id: 'skills', label: 'Skills' },
  '5': { id: 'skills', label: 'Skills' },
  TOKEN_TYPE_SUBAGENTS: { id: 'subagents', label: 'Subagents' },
  '6': { id: 'subagents', label: 'Subagents' },
  TOKEN_TYPE_CHAT_MESSAGES: { id: 'messages', label: 'Messages' },
  '7': { id: 'messages', label: 'Messages' },
  TOKEN_TYPE_WORKFLOWS: { id: 'workflows', label: 'Workflows' },
  '8': { id: 'workflows', label: 'Workflows' },
  TOKEN_TYPE_PLUGINS: { id: 'plugins', label: 'Plugins' },
  '9': { id: 'plugins', label: 'Plugins' },
  TOKEN_TYPE_FLOWS: { id: 'flows', label: 'Flows' },
  '10': { id: 'flows', label: 'Flows' },
};

function agyTokenGroupsBreakdown(cwu: AgyRecord | undefined): Array<{ id: string; label: string; tokens: number }> {
  const groups = cwu?.tokenGroups ?? cwu?.token_groups;
  if (!Array.isArray(groups)) return [];
  const merged = new Map<string, { id: string; label: string; tokens: number }>();
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const tokens = Number(group.numTokens ?? group.num_tokens ?? 0);
    if (!Number.isFinite(tokens) || tokens <= 0) continue;
    const typeKey = String(group.type ?? '');
    const meta = AGY_TOKEN_GROUP_META[typeKey] ?? {
      id: typeof group.name === 'string' && group.name.trim()
        ? group.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'other'
        : 'other',
      label: typeof group.name === 'string' && group.name.trim() ? group.name.trim() : 'Other',
    };
    const existing = merged.get(meta.id);
    if (existing) existing.tokens += Math.round(tokens);
    else merged.set(meta.id, { id: meta.id, label: meta.label, tokens: Math.round(tokens) });
  }
  return [...merged.values()];
}

function agyStatusUsageBreakdown(usage: AgyRecord | undefined): Array<{ id: string; label: string; tokens: number }> {
  if (!usage || typeof usage !== 'object') return [];
  const entries: Array<[string, string, unknown]> = [
    ['cacheRead', '缓存读取', usage.cache_read_input_tokens],
    ['cacheWrite', '缓存写入', usage.cache_creation_input_tokens],
    ['input', '未缓存输入', usage.input_tokens],
  ];
  return entries.flatMap(([id, label, raw]) => {
    const tokens = Number(raw);
    return Number.isFinite(tokens) && tokens > 0 ? [{ id, label, tokens: Math.round(tokens) }] : [];
  });
}

function finiteNonNeg(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function buildAgyContext(snapshot: AgySnapshot | undefined, meter: AgyRecord | undefined) {
  const cwu = snapshot?.contextWindowUsage;
  const cwuSize = finiteNonNeg(cwu?.maxContextTokens ?? cwu?.max_context_tokens);
  const cwuUsed = finiteNonNeg(cwu?.estimatedTokensUsed ?? cwu?.estimated_tokens_used);
  const meterSize = finiteNonNeg(meter?.context_window_size);
  const usage = meter?.current_usage && typeof meter.current_usage === 'object' ? meter.current_usage : undefined;
  const meterUsed =
    finiteNonNeg(usage?.input_tokens) +
    finiteNonNeg(usage?.cache_read_input_tokens) +
    finiteNonNeg(usage?.cache_creation_input_tokens);
  const size = meterSize > 0 ? Math.round(meterSize) : cwuSize > 0 ? Math.round(cwuSize) : 0;
  if (size <= 0) return undefined;
  const groupBreakdown = agyTokenGroupsBreakdown(cwu);
  if (groupBreakdown.length > 0) {
    const used = meterUsed > 0 ? Math.round(meterUsed) : (cwuUsed > 0 ? Math.round(cwuUsed) : groupBreakdown.reduce((s, item) => s + item.tokens, 0));
    return { used, size, breakdown: groupBreakdown, breakdownEstimated: true };
  }
  if (usage || meterUsed > 0) {
    return { used: Math.round(meterUsed), size, breakdown: agyStatusUsageBreakdown(usage) };
  }
  return undefined;
}
