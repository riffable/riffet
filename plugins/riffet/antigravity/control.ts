import { setTimeout as delay } from 'node:timers/promises';
import { SERVER_BUDGET } from '@riffet/contracts';
import { waitFor, type SurfaceReading, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import type { AgentContext, AgentHost, AgentInterruptOutcome, AgentStopOptions } from '@riffet/plugin-api/experimental/agent';
import { composerHolds, editableComposer, escapeClosesOverlay, imageOnlyDraft, readyComposer, wipeComposer } from './composer.js';
import { required } from './lifecycle.js';
import { changed, foregroundIdle, latestTurn, loadContext, nativeStatus, verifyOwnership, type Hub, type Runtime } from './runtime.js';
import { refresh } from './poll.js';
import { mapLiveSnapshot } from './transcript.js';

export async function runtimeAction(
  hub: Hub,
  host: AgentHost,
  context: AgentContext,
  request: { action: string; revision: string },
): Promise<void> {
  if (request.action !== 'stop-current') throw host.error('RUNTIME_ACTION_UNKNOWN', 'Unknown Antigravity runtime action', 400);
  await host.withSessionLock(context.session.id, async () => {
    if (host.view.session(context.session.id)?.terminalHold) {
      throw host.error('SESSION_IN_TERMINAL', 'The conversation is controlled from its terminal', 409);
    }
    const runtime = await required(hub, host, await loadContext(host, context.session.id));
    if (request.revision !== runtime.status.runtimeControl?.revision) {
      throw host.error('RUNTIME_ACTION_STALE', 'The Antigravity runtime changed', 409);
    }
    await interrupt(hub, host, context);
  });
}

const compact = (value: string) => value.replace(/\s/g, '');

function boundaryMatchesLaunch(boundary: string | undefined, launchNonce: string): boolean {
  if (!boundary) return false;
  try {
    const parsed = JSON.parse(boundary) as { version?: unknown; nonce?: unknown };
    return parsed?.version === 1 && (typeof parsed.nonce !== 'string' || parsed.nonce === launchNonce);
  } catch {
    return false;
  }
}

/**
 * Only erase a residual draft that belongs to an unbound first-turn run of this launch
 * (full prompt, paste chip, scrolled tail, partial paste prefix, or shortened wipe remainder).
 */
function eraseOwnedFirstTurnDraft(
  ownedTexts: readonly string[],
  allowImageOnly: boolean,
  getFrame: () => TerminalSurfaceFrame | undefined,
): (reading: SurfaceReading) => boolean {
  const compactOwned = ownedTexts.map(compact).filter(Boolean);
  let previous: string | undefined;
  return reading => {
    if (!editableComposer(reading) || reading.draft === 'empty' || reading.draft === 'placeholder' || !reading.draftText) return false;
    const draft = reading.draftText;
    const current = compact(draft);
    if (!current) return false;
    const frame = getFrame();
    const matchesOwned = () =>
      (allowImageOnly && imageOnlyDraft(reading))
      || ownedTexts.some(expected => composerHolds(draft, expected, false, { frame, reading }))
      || compactOwned.some(expected => expected.startsWith(current));
    if (previous === undefined) {
      if (!matchesOwned()) return false;
    } else if (!previous.includes(current) && !matchesOwned()) {
      return false;
    }
    previous = current;
    return true;
  };
}

function alreadyEnded(nativeSessionId?: string, turn?: ReturnType<typeof latestTurn>): AgentInterruptOutcome {
  const status = turn?.status;
  return {
    kind: 'already_ended',
    ...(turn ? { turnId: turn.id } : {}),
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(status && status !== 'interrupted' ? { status } : {}),
    ...(turn?.error ? { error: turn.error } : {}),
  };
}

export async function interrupt(
  hub: Hub,
  host: AgentHost,
  context: AgentContext,
  options: AgentStopOptions = {},
): Promise<AgentInterruptOutcome> {
  if (options.clearPrompt) throw host.error('CLEAR_INPUT_UNSUPPORTED', 'Clear the Antigravity draft in the terminal', 409);
  if (options.expectedStop) {
    throw host.error('TARGETED_STOP_UNSUPPORTED', 'Antigravity cannot atomically stop a specified execution', 409);
  }
  const sessionId = context.session.id;
  const confirm = (outcome: AgentInterruptOutcome): AgentInterruptOutcome => {
    options.onConfirmed?.(outcome);
    return outcome;
  };
  const confirmEnded = (nativeSessionId: string | undefined): AgentInterruptOutcome => {
    const snapshot = hub.runtimes.get(sessionId)?.snapshot;
    const turn = nativeSessionId && snapshot?.conversationId === nativeSessionId ? latestTurn(snapshot, sessionId) : undefined;
    return confirm(alreadyEnded(nativeSessionId, turn));
  };
  const initialSession = host.view.session(sessionId);
  const initialTerminal = initialSession?.terminalId
    ? await host.terminals.get(initialSession.terminalId).catch(() => undefined)
    : undefined;
  if (!initialSession?.terminalId || !initialTerminal || initialTerminal.state === 'exited') {
    const existing = hub.runtimes.get(sessionId);
    const outcome = confirmEnded((initialSession ?? context.session).nativeSessionId);
    if (existing) await refresh(hub, existing).catch(() => undefined);
    return outcome;
  }
  let runtime: Runtime;
  try {
    runtime = await required(hub, host, context);
  } catch (error) {
    const nativeSessionId = host.view.session(sessionId)?.nativeSessionId;
    const existing = hub.runtimes.get(sessionId);
    const code = (error as { code?: unknown }).code;
    if (
      code === 'AGY_NOT_RUNNING' ||
      (code === 'CLI_INTERACTION_REQUIRED' && existing?.status.requiredAction?.reason === 'setup')
    ) {
      return confirmEnded(nativeSessionId);
    }
    if (code === 'CLI_BUSY' && !nativeSessionId) {
      const pending = await host.runs.find(sessionId, { unfinished: true });
      if (!pending.some(run => run.nativeInputBoundary && !run.queueReleasedAt)) return confirm(alreadyEnded());
    }
    throw error;
  }
  // On the first send, the model can already be streaming before the status hook binds its cascade.
  runtime.pendingSubmit = undefined;
  let id = host.view.session(sessionId)?.nativeSessionId;
  if (!id) {
    const pending = await host.runs.find(sessionId, { unfinished: true });
    const unboundRuns = pending.filter(run => run.nativeInputBoundary && !run.queueReleasedAt);
    if (!unboundRuns.length) return confirm(alreadyEnded());
    id = await waitFor(async () => {
      await refresh(hub, runtime);
      return host.view.session(sessionId)?.nativeSessionId;
    }, { timeoutMs: 3_000, intervalMs: 200 });
    if (!id) {
      const bound = await host.terminals.interact(runtime.launch.terminalId, async control => {
        await verifyOwnership(host, runtime);
        await refresh(hub, runtime);
        const nativeSessionId = host.view.session(sessionId)?.nativeSessionId;
        if (nativeSessionId) return nativeSessionId;
        const status = await nativeStatus(runtime);
        const { frame, reading } = await runtime.surface.read({ control });
        if (frame && !status?.conversation_id && foregroundIdle(runtime, status) && !runtime.snapshot) {
          if (readyComposer(reading)) return confirm(alreadyEnded());
          if (editableComposer(reading)) {
            const ownedRuns = unboundRuns.filter(run => boundaryMatchesLaunch(run.nativeInputBoundary, runtime.launch.nonce));
            const ownedTexts = ownedRuns
              .map(run => run.renderedText ?? run.inputText)
              .filter((text): text is string => Boolean(text?.trim()));
            const allowImageOnly = ownedRuns.some(run => run.renderedText === '');
            let latestFrame: TerminalSurfaceFrame | undefined = frame;
            const read = async () => {
              const current = await runtime.surface.read({ control, expectedEpoch: frame.epoch, expectedPane: frame });
              latestFrame = current.frame;
              return current.reading;
            };
            const wiped = await runtime.surface.withInteraction(async () => {
              runtime.pushedSurfaceFrame = undefined;
              return await wipeComposer(control, read, async () => {
                const current = await nativeStatus(runtime).catch(() => undefined);
                return Boolean(
                  runtime.stopped ||
                  host.view.session(sessionId)?.nativeSessionId ||
                  current?.conversation_id ||
                  !foregroundIdle(runtime, current) ||
                  runtime.snapshot,
                );
              }, eraseOwnedFirstTurnDraft(ownedTexts, allowImageOnly, () => latestFrame));
            });
            if (wiped.cleared) return confirm({ kind: 'input_retracted' });
          }
        }
        throw host.error('NATIVE_INTERRUPT_UNCONFIRMED', 'Antigravity has not identified the conversation to stop', 409);
      });
      if (typeof bound !== 'string') {
        await refresh(hub, runtime);
        changed(hub, runtime);
        return bound;
      }
      id = bound;
    }
  }
  const cascadeId = id;
  runtime.cancelling = true;
  runtime.steerInputs?.reject('当前任务正在停止，引导尚未发送');
  try {
    return await runtime.surface.withInteraction(() => {
      runtime.pushedSurfaceFrame = undefined;
      return host.terminals.interact(runtime.launch.terminalId, async control => {
        await verifyOwnership(host, runtime);
        const status = await nativeStatus(runtime);
        if (runtime.stopped || status?.conversation_id !== cascadeId
          || host.view.session(sessionId)?.nativeSessionId !== cascadeId) {
          throw host.error('AGY_IDENTITY_CONFLICT', 'The Antigravity terminal changed conversation', 409);
        }
        runtime.snapshot = await runtime.rpc!.snapshot(cascadeId);
        const before = latestTurn(runtime.snapshot, sessionId);
        const execution = before && !before.status && !foregroundIdle(runtime, status) ? before.id : undefined;
        const outcomeFor = (turn: typeof before): AgentInterruptOutcome =>
          execution && (turn?.status === 'cancelled' || turn?.status === 'interrupted')
            ? { kind: 'interrupted', turnId: execution, nativeSessionId: cascadeId }
            : alreadyEnded(cascadeId, turn ?? before);
        runtime.stream?.abort();
        await runtime.rpc!.call('CancelCascadeInvocation', { cascadeId, killBackgroundTasks: true });
        if (execution) options.onAccepted?.({ nativeSessionId: cascadeId, turnId: execution });
        // An active execution can go idle before its durable end arrives. Keep the pane exclusive
        // until its end or a successor appears. Without an execution, check that both native views are idle.
        const deadline = Date.now() + SERVER_BUDGET.nativeSoftStopAcceptedMs;
        while (Date.now() < deadline) {
          await host.checkStopTarget(sessionId, true);
          const snapshot = await runtime.rpc!.snapshot(cascadeId);
          runtime.snapshot = snapshot;
          const latest = latestTurn(snapshot, sessionId);
          if (execution && latest && latest.id !== execution) {
            // A successor proves the original execution ended. Read its own outcome if it is still in the snapshot.
            const ended = mapLiveSnapshot(snapshot, sessionId).turns.find(turn => turn.id === execution);
            return confirm(outcomeFor(ended));
          }
          const stopped = execution
            ? latest?.id === execution && latest.status && snapshot.status === 'CASCADE_RUN_STATUS_IDLE'
            : foregroundIdle(runtime, await nativeStatus(runtime));
          if (stopped) {
            const confirmedTurn = before?.status || latest?.id !== before?.id ? before : latest;
            const outcome = confirm(outcomeFor(confirmedTurn));
            const { frame, reading } = await runtime.surface.read({ control });
            if (escapeClosesOverlay(frame, reading)) await control.keys(['Escape']);
            return outcome;
          }
          await delay(200);
        }
        throw host.error('NATIVE_INTERRUPT_UNCONFIRMED', 'Antigravity has not confirmed that the task stopped', 409);
      });
    });
  } finally {
    runtime.cancelling = false;
    await refresh(hub, runtime);
    changed(hub, runtime);
  }
}
