import { randomUUID } from 'node:crypto';
import type {
  CapturedSessionReference, NativeDeliveryState, NativeRunConfig,
  NativeRunDetails, NativeRunInput, NativeTurnTarget, Run, RunMetrics, Session, TerminalInfo,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { recordCompatSignal } from '../compat-signals.js';
import { NATIVE_MODEL_LIMIT, restartObservation, type IdentifiedRun } from '../session-identity.js';
import { hitFromSession } from './derived-search.js';
import { agree, bucketOfRun, executionOfLifecycle, shapeOf, legacyLifecycleOf, lifecycleOf, lifecycleViolations, type LifecycleBucket, type RunLifecycle } from './run-lifecycle.js';
import type { RunEvent } from './run-machine.js';
import { annotatedRun, isRetiredUnconfirmed, steerFallbackPatch, stepRun, withErrorRef, type Step, type StepContext } from './run-step.js';
import {
  fingerprint, normalizeNativeConfig, now, PENDING_FORK_BRIEF_PREFIX, searchScope,
  type MessageSearchHit, type PendingForkBrief, type StorePort,
} from './shared.js';

/** Since when runs are created under the lifecycle model; older ones are read into it on a best effort. */
export const LIFECYCLE_MODEL_SINCE = 'run-lifecycle-model-since';

/**
 * The only writers of a run's row. `lifecycle_bucket` is `bucketOfRun` of the JSON written with it, null for `closed`
 * and for runs that are not native submissions: a closed run is never rewritten just to say so.
 */
const stored = (run: Run): LifecycleBucket | null => {
  const bucket = bucketOfRun(run);
  return bucket === 'closed' ? null : bucket;
};
function insertRun(port: StorePort, run: Run): void {
  port.sql('INSERT INTO runs(id,session_id,command_id,json,lifecycle_bucket) VALUES(?,?,?,?,?)').run(run.id, run.sessionId, run.commandId, JSON.stringify(run), stored(run));
}
function writeRun(port: StorePort, run: Run): void {
  port.sql('UPDATE runs SET json=?, lifecycle_bucket=? WHERE id=?').run(JSON.stringify(run), stored(run), run.id);
}

export function createRun(port: StorePort, sessionId: string, commandId: string, prompt: string): Run {
  return port.transaction(() => {
    const duplicate = port.sql('SELECT json FROM runs WHERE session_id=? AND command_id=?').get(sessionId, commandId) as { json: string } | undefined;
    if (duplicate) return port.run(duplicate.json);
    port.getSession(sessionId);
    const stamp = now();
    const run: Run = { id: randomUUID(), sessionId, commandId, prompt, state: 'queued', createdAt: stamp, updatedAt: stamp };
    insertRun(port, run);
    port.updateSessionActivity(sessionId, stamp);
    port.nameFromMessage(sessionId, prompt);
    port.runChanged(run);
    return run;
  });
}

export function acceptNativeRun(
  port: StorePort,
  sessionId: string,
  commandId: string,
  input: NativeRunInput,
  config: NativeRunConfig,
  expectedConfigRevision?: number,
  steer?: { target: NativeTurnTarget; ownerRunId?: string; sourceRunId?: string },
  contextSnapshots?: CapturedSessionReference[],
  options?: { replaceInput?: boolean },
): IdentifiedRun {
  if (typeof commandId !== 'string' || !commandId || commandId.length > 200) throw new AppError('INVALID_COMMAND_ID', 'commandId must be a non-empty string up to 200 characters');
  const normalizedInput = port.normalizeNativeInput(input);
  // Ordinary requests need no session lookup before the transaction; long, qualified side-chat selectors do.
  const owner = typeof config?.model === 'string' && config.model.length > NATIVE_MODEL_LIMIT ? port.getSession(sessionId) : undefined;
  const normalizedConfig = normalizeNativeConfig(config, owner?.backendId === 'chat' && owner.origin?.kind === 'discussion');
  const idempotencyFingerprint = fingerprint(steer
    ? { input: normalizedInput, intent: 'steer', target: { nativeSessionId: steer.target.nativeSessionId, turnId: steer.target.turnId }, ...(steer.sourceRunId ? { sourceRunId: steer.sourceRunId } : {}) }
    : { input: normalizedInput, config: normalizedConfig });
  return port.transaction(() => {
    const session = port.getSession(sessionId);
    if (session.kind !== 'native') throw new AppError('NOT_NATIVE', 'Native submissions require a native conversation', 409);
    const duplicate = port.sql('SELECT json FROM runs WHERE session_id=? AND command_id=?').get(sessionId, commandId) as { json: string } | undefined;
    if (duplicate) {
      const existing = port.run(duplicate.json);
      if (existing.native?.fingerprint !== idempotencyFingerprint) throw new AppError('COMMAND_ID_CONFLICT', 'This commandId was already used for a different native submission', 409);
      return existing;
    }
    if (session.archivedAt) throw new AppError('ARCHIVED_SESSION', 'Restore this conversation before sending a message', 409);
    if (steer && (!steer.target.nativeSessionId || !steer.target.turnId || session.nativeSessionId !== steer.target.nativeSessionId)) {
      throw new AppError('STEER_TARGET_CHANGED', 'The current task changed; the instruction was not sent', 409);
    }
    const configRevision = session.configRevision ?? 0;
    if (expectedConfigRevision !== undefined && expectedConfigRevision !== configRevision) {
      throw new AppError('NATIVE_CONFIG_CHANGED', 'Native conversation settings changed before this submission was accepted', 409, { expected: expectedConfigRevision, actual: configRevision });
    }
    const stamp = now();
    let effectiveInput = normalizedInput;
    if (!steer) {
      const briefKey = `${PENDING_FORK_BRIEF_PREFIX}${sessionId}`;
      const pendingBrief = port.getSetting<PendingForkBrief | undefined>(briefKey, undefined);
      if (pendingBrief) {
        const trimmedStart = normalizedInput.text.trimStart();
        if (trimmedStart.startsWith('/')) {
          if (/^\/(?:clear|new)(?:\s|$)/i.test(trimmedStart)) port.deleteSetting(briefKey);
        } else {
          const heading = pendingBrief.language === 'en' ? '## Next step' : '## 接下来';
          effectiveInput = { ...normalizedInput, text: `${pendingBrief.brief}\n\n${heading}\n${normalizedInput.text}` };
          port.deleteSetting(briefKey);
        }
      }
    }
    const run = port.identified({
      id: randomUUID(), sessionId, commandId, prompt: effectiveInput.text, state: 'queued', createdAt: stamp, updatedAt: stamp,
      native: {
        input: effectiveInput,
        ...(!steer && options?.replaceInput ? { replaceInput: true } : {}),
        ...(contextSnapshots?.length ? { contextSnapshots } : {}),
        config: normalizedConfig,
        fingerprint: idempotencyFingerprint,
        delivery: 'queued',
        attempt: 0,
        ...(session.terminalId ? { terminalId: session.terminalId } : {}),
        backendId: session.backendId,
        ...(session.nativeSessionId ? { nativeSessionId: session.nativeSessionId } : {}),
        configRevision,
        ...(steer ? {
          intent: 'steer' as const, nativeSessionId: steer.target.nativeSessionId, nativeTurnId: steer.target.turnId,
          ...(steer.ownerRunId ? { ownerRunId: steer.ownerRunId } : {}), ...(steer.sourceRunId ? { sourceRunId: steer.sourceRunId } : {}), stage: 'steer_pending',
        } : {}),
      },
    });
    insertRun(port, run);
    port.updateSessionActivity(sessionId, stamp);
    port.appendEvent(sessionId, 'run_updated', { run }, { runId: run.id });
    port.nameFromMessage(sessionId, normalizedInput.text);
    port.runChanged(run);
    return run;
  });
}

/** Accept a distinct steering command and cancel its queued source in the same durable write. */
export function steerQueuedNativeRun(port: StorePort, sessionId: string, sourceRunId: string, commandId: string, target: NativeTurnTarget, config: NativeRunConfig, ownerRunId?: string): IdentifiedRun {
  return port.transaction(() => {
    const existing = port.findRunByCommand(sessionId, commandId);
    if (existing) {
      if (!existing.native || existing.native.sourceRunId !== sourceRunId) throw new AppError('COMMAND_ID_CONFLICT', 'This request was already used for another message', 409);
      return acceptNativeRun(port, sessionId, commandId, existing.native.input, existing.native.config, undefined, { target, sourceRunId, ownerRunId: existing.native.ownerRunId });
    }
    const source = port.getRun(sourceRunId);
    if (source.sessionId !== sessionId || !source.native) throw new AppError('RUN_NOT_FOUND', 'The queued message does not exist', 404);
    const sourceLife = lifecycleOf(source);
    if (agree('store/runs.steerQueuedNativeRun', Boolean(source.native.intent) || source.state !== 'queued' || source.native.delivery !== 'queued',
      sourceLife?.role === 'steer' || sourceLife?.ingress.kind !== 'queued')) throw new AppError('RUN_NOT_QUEUED', 'This message has left the queue; refresh and try again', 409);
    const run = acceptNativeRun(port, sessionId, commandId, source.native.input, config, undefined, { target, sourceRunId, ownerRunId }, source.native.contextSnapshots);
    const cancelled = applyRunEvent(port, source.id, { type: 'replaced_by_steer' }, { delivery: 'cancelled', stage: 'steer_replaced' }, { state: 'cancelled' });
    if (!cancelled) throw new AppError('RUN_NOT_QUEUED', 'This message has left the queue; refresh and try again', 409);
    return run;
  });
}

export function requeueSteer(port: StorePort, id: string, options?: { provenInputEmpty: true }): IdentifiedRun | undefined {
  return port.transaction(() => {
    const fallback = steerFallbackPatch(port.getRun(id), Date.now(), Boolean(options));
    return fallback && applyRunEvent(port, id, fallback.event, fallback.native, fallback.run);
  });
}

export function getRun(port: StorePort, id: string): IdentifiedRun {
  const row = port.sql('SELECT json FROM runs WHERE id=?').get(id) as { json: string } | undefined;
  if (!row) throw new AppError('RUN_NOT_FOUND', 'Run does not exist', 404);
  return port.run(row.json);
}

export function previousRunId(port: StorePort, sessionId: string, runId: string): string | undefined {
  const row = port.sql('SELECT id FROM runs WHERE session_id=? AND rowid < (SELECT rowid FROM runs WHERE session_id=? AND id=?) ORDER BY rowid DESC LIMIT 1')
    .get(sessionId, sessionId, runId) as { id: string } | undefined;
  return row?.id;
}

export function findRunByCommand(port: StorePort, sessionId: string, commandId: string): IdentifiedRun | undefined {
  const row = port.sql('SELECT json FROM runs WHERE session_id=? AND command_id=?').get(sessionId, commandId) as { json: string } | undefined;
  return row ? port.run(row.json) : undefined;
}

export function findRunsByNativeTurn(port: StorePort, sessionId: string, nativeSessionId: string, turnId: string): IdentifiedRun[] {
  return (port.sql("SELECT json FROM runs WHERE session_id=? AND json_extract(json,'$.native.nativeSessionId')=? AND json_extract(json,'$.native.nativeTurnId')=? ORDER BY rowid")
    .all(sessionId, nativeSessionId, turnId) as { json: string }[]).map(row => port.run(row.json));
}

/** Runs that went on from this turn id under another one (`previousTurnIds`, docs/TURN-LIFECYCLE.md T7). */
export function findRunsContinuingTurn(port: StorePort, sessionId: string, nativeSessionId: string, turnId: string): IdentifiedRun[] {
  return (port.sql("SELECT json FROM runs WHERE session_id=? AND json_extract(json,'$.native.nativeSessionId')=? AND EXISTS (SELECT 1 FROM json_each(json,'$.native.previousTurnIds') WHERE value=?) ORDER BY rowid")
    .all(sessionId, nativeSessionId, turnId) as { json: string }[]).map(row => port.run(row.json));
}

export function isSteerTargetTurnEnded(port: StorePort, run: Run): boolean {
  const native = run.native;
  const life = lifecycleOf(run);
  if (agree('store/runs.isSteerTargetTurnEnded.steer', native?.intent !== 'steer', life?.role !== 'steer') || !native) return false;
  if (agree('store/runs.isSteerTargetTurnEnded.stopped', native.stage === 'steer_stopped',
    (life?.ingress.kind === 'unconfirmed_blocking' || life?.ingress.kind === 'unconfirmed_released') && life.ingress.cause === 'target_stopped')) return true;
  const settledOwner = (candidate: Run) => agree('store/runs.isSteerTargetTurnEnded.owner',
    candidate.native?.intent !== 'steer'
    && (['completed', 'failed', 'cancelled'].includes(candidate.state)
      || (candidate.state === 'interrupted' && candidate.native?.delivery === 'cancelled')),
    endedMessage(candidate));
  if (native.ownerRunId) {
    try { if (settledOwner(getRun(port, native.ownerRunId))) return true; } catch { /* owner deleted */ }
  }
  if (native.nativeSessionId && native.nativeTurnId) {
    if (findRunsByNativeTurn(port, run.sessionId, native.nativeSessionId, native.nativeTurnId).some(settledOwner)) return true;
    const anchor = port.sql('SELECT rowid FROM runs WHERE id=?').get(run.id) as { rowid: number } | undefined;
    if (anchor) {
      const steerAt = native.timings?.dispatchAt ?? (Date.parse(run.createdAt) || 0);
      const newer = port.sql(`SELECT 1 FROM runs
        WHERE session_id=?
          AND id!=?
          AND (rowid > ? OR (? > 0 AND COALESCE(json_extract(json,'$.native.timings.observedAt'), json_extract(json,'$.native.timings.dispatchAt'), 0) > ?))
          AND json_extract(json,'$.native.intent') IS NULL
          AND json_extract(json,'$.native.nativeSessionId')=?
          AND json_extract(json,'$.native.nativeTurnId') IS NOT NULL
          AND json_extract(json,'$.native.nativeTurnId')!=?
          AND (json_extract(json,'$.native.delivery')='observed' OR json_extract(json,'$.state') IN ('completed','failed'))
        LIMIT 1`).get(run.sessionId, native.ownerRunId ?? '', anchor.rowid, steerAt, steerAt, native.nativeSessionId, native.nativeTurnId);
      if (newer) return true;
    }
  }
  if (native.terminalId && restartObservation(native.backendId ?? '') === 'hook') {
    try {
      const terminal = port.getTerminal(native.terminalId);
      if (terminal.sessionId === run.sessionId && terminal.state === 'exited') return true;
    } catch { /* terminal pruned */ }
  }
  return false;
}

export function findRunByNativeMessage(port: StorePort, sessionId: string, nativeMessageId: string): IdentifiedRun | undefined {
  const row = port.sql("SELECT json FROM runs WHERE session_id=? AND json_extract(json,'$.native.nativeMessageId')=? ORDER BY rowid DESC LIMIT 1")
    .get(sessionId, nativeMessageId) as { json: string } | undefined;
  return row ? port.run(row.json) : undefined;
}

export function saveRunMetrics(port: StorePort, id: string, metrics: RunMetrics): void {
  const current = getRun(port, id);
  if (!current.native || steerRun(current, 'store/runs.saveRunMetrics.steer') || JSON.stringify(current.native.metrics) === JSON.stringify(metrics)) return;
  // An ended run keeps its provider count: a later estimate can only come from a replayed or late stream.
  if (endedRun(current, 'store/runs.saveRunMetrics.ended') && current.native.metrics?.tokens === 'provider' && metrics.tokens !== 'provider') return;
  const run = { ...current, native: { ...current.native, metrics } };
  writeRun(port, run);
  port.runChanged(run);
}

export function listRuns(port: StorePort, sessionId: string): IdentifiedRun[] {
  return (port.sql('SELECT json FROM runs WHERE session_id=? ORDER BY rowid').all(sessionId) as { json: string }[]).map(r => port.run(r.json));
}

/** Patches a run's own fields. A native run's lifecycle moves only through `applyRunEvent`. */
export function updateRun(port: StorePort, id: string, patch: Partial<Run>): IdentifiedRun {
  const current = getRun(port, id);
  const item = port.identified({ ...current, ...withErrorRef(patch), id, updatedAt: now() });
  if (current.native && JSON.stringify(legacyLifecycleOf(current)) !== JSON.stringify(legacyLifecycleOf(item))) {
    throw new AppError('RUN_TRANSITION_ILLEGAL', 'A native run changes state only through its transition', 500);
  }
  writeRun(port, item);
  port.runChanged(item);
  return item;
}

export { isRetiredUnconfirmed };

/**
 * The lifecycle's edges are checked where every one of them is written (`run-lifecycle.ts#illegalEdge`). A run created
 * under the model is refused the write, which its caller sees as it sees a lost compare-and-set: the transition does
 * not apply. One from before is read into the model on a best effort, so an edge that looks wrong there is reported
 * and let through.
 */
function legalEdge(current: Run, step: Step): boolean {
  if (!step.illegal) return true;
  const next = step.run;
  const detail = `${current.native!.delivery}/${current.native!.stage ?? ''}/${current.state} -> ${next.native!.delivery}/${next.native!.stage ?? ''}/${next.state}`;
  lifecycleViolations.report(`[dispatch] run ${current.id} ${step.older ? 'made' : 'was refused'} a transition its lifecycle does not allow (${step.illegal}): ${detail}`);
  return step.older;
}

/** Writes a run its transition produced and tells everyone who follows runs. Inside the caller's transaction. */
function commit(port: StorePort, current: Run, run: IdentifiedRun): void {
  writeRun(port, run);
  port.appendEvent(run.sessionId, 'run_updated', { run }, { runId: run.id });
  if (['completed', 'failed', 'cancelled', 'interrupted'].includes(run.state) || ['failed', 'cancelled'].includes(run.native!.delivery)) port.pruneRunSnapshots(run.sessionId, run.id);
  port.runChanged(run);
  // Counted once, on entry: a later patch that keeps the run uncertain is the same unconfirmed delivery.
  const entered = (life: RunLifecycle | undefined, other: RunLifecycle | undefined) => Boolean(life && unconfirmedLifecycle(life) && !(other && unconfirmedLifecycle(other)));
  if (agree('store/runs.commit.uncertain', run.native!.delivery === 'uncertain' && current.native!.delivery !== 'uncertain', entered(lifecycleOf(run), lifecycleOf(current)))) {
    recordCompatSignal(run.native!.backendId ?? port.getSession(run.sessionId).backendId, 'delivery-uncertain');
  }
}

const stepContext = (port: StorePort, current: Run): StepContext => ({
  now: now(),
  session: () => port.getSession(current.sessionId),
  modelSince: () => port.getSetting<string | undefined>(LIFECYCLE_MODEL_SINCE, undefined),
});

/**
 * Writes what a run carries without moving it: an id, a turn binding, a time, a diagnostic. A patch that reads as
 * another state is refused and reported: states change through `applyRunEvent`.
 */
export function annotateNativeRun(port: StorePort, id: string, nativePatch: Partial<NativeRunDetails>, runPatch: Partial<Run> = {}): IdentifiedRun | undefined {
  return port.transaction(() => {
    const current = getRun(port, id);
    if (!current.native) return undefined;
    const result = annotatedRun(current, nativePatch, runPatch, stepContext(port, current))!;
    if ('refused' in result) {
      lifecycleViolations.report(`[dispatch] run ${id} was refused a data patch that reads as a change of state ("${result.refused.before}" to "${result.refused.after}")`);
      return undefined;
    }
    commit(port, current, result.run);
    return result.run;
  });
}

/**
 * A native run changes state here: `event` says what happened, the run machine says what the run becomes
 * (`run-machine.ts#advance`), and nothing is written when the event does not apply where the run stands. The patches
 * are the older fields clients still read; they are checked against what the machine said, and go with those fields.
 */
export function applyRunEvent(port: StorePort, id: string, event: RunEvent, nativePatch: Partial<NativeRunDetails> = {}, runPatch: Partial<Run> = {}): IdentifiedRun | undefined {
  return port.transaction(() => {
    const current = getRun(port, id);
    if (!current.native) return undefined;
    const step = stepRun(current, event, nativePatch, runPatch, stepContext(port, current));
    if (!step) return undefined;
    if (!step.agreed) {
      lifecycleViolations.report(`[dispatch] run ${id} ${event.type}: the fields written read as "${shapeOf(step.fields)}", the run is "${shapeOf(step.next)}"`);
    }
    if (!legalEdge(current, step)) return undefined;
    commit(port, current, step.run);
    return step.run;
  });
}

/** The run's message has been taken up for the CLI and the CLI has not been seen with it yet. */
export function isDeliveringRun(run: Run): boolean {
  // A completed slash command can retain input_sent as its delivery evidence.
  if (run.state === 'completed' || run.state === 'failed' || run.state === 'cancelled') return false;
  const delivery = run.native?.delivery;
  const kind = lifecycleOf(run)?.ingress.kind;
  return agree('store/runs.isDeliveringRun', !run.native?.queueReleasedAt && (delivery === 'preparing' || delivery === 'dispatching' || delivery === 'input_sent'),
    kind === 'preparing' || kind === 'fenced');
}

/*
 * Reads of a run's state that more than one module asks (docs/TURN-LIFECYCLE.md §12): each computes the older
 * field expression and the lifecycle's answer through `agree`, and returns the older one.
 */

const authoritativeByProvider = (life: RunLifecycle | undefined, outcomes: readonly string[]): boolean => {
  const execution = life && executionOfLifecycle(life);
  return execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.by === 'provider' && outcomes.includes(execution.outcome);
};
const neverWent = (life: RunLifecycle | undefined): boolean => life?.ingress.kind === 'aborted' && (life.ingress.cause === 'not_sent' || life.ingress.cause === 'rejected');

/**
 * What the older fields call `uncertain`: an input with no receipt that holds the queue or was let go on something
 * other than its turn's outcome, or a received input whose turn is unresolved.
 */
export function unconfirmedLifecycle(life: RunLifecycle): boolean {
  const { ingress } = life;
  if (ingress.kind === 'unconfirmed_blocking') return true;
  if (ingress.kind === 'unconfirmed_released') return ingress.proof !== 'stop_confirmed' && ingress.proof !== 'turn_settled';
  return executionOfLifecycle(life)?.kind === 'unresolved';
}

/** `run.native?.intent === 'steer'`. */
export function steerRun(run: Run, label: string): boolean {
  const legacy = run.native?.intent === 'steer';
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? life.role === 'steer' : legacy);
}

/** Let go of by the queue without its own outcome (`native.queueReleasedAt`): released unconfirmed, or heard of only afterwards. */
export function releasedFromQueue(life: RunLifecycle): boolean {
  const execution = executionOfLifecycle(life);
  // An older server's acknowledgement of an unconfirmed input settled it; the queue let go of nothing.
  if (execution?.kind === 'settled' && execution.by === 'user_ack') return false;
  // A stop or a turn's outcome that took the input's place settled it without a release.
  if (life.ingress.kind === 'unconfirmed_released') return life.ingress.proof !== 'turn_settled' && life.ingress.proof !== 'stop_confirmed';
  if (life.ingress.kind !== 'delivered') return false;
  return life.ingress.receipt.late === true || life.ingress.releasedAt !== undefined
    || execution?.kind === 'settled' && execution.finality === 'inferred' && execution.by === 'released';
}

/** `native.queueReleasedAt` is set (`releasedFromQueue`). */
export function queueReleasedRun(run: Run, label: string): boolean {
  const legacy = Boolean(run.native?.queueReleasedAt);
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? releasedFromQueue(life) : legacy);
}

/** `run.state === 'running'`: a message whose turn runs (a stop not confirmed included), or a steer whose target turn is open. */
export function runningStateRun(run: Run, label: string): boolean {
  const legacy = run.state === 'running';
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? life.role === 'steer' ? Boolean(life.target.open) : executionOfLifecycle(life)?.kind === 'running' : legacy);
}

/** `run.state === 'queued'`: not written yet, or written with no word of it. */
export function queuedStateRun(run: Run, label: string): boolean {
  const legacy = run.state === 'queued';
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? ['queued', 'preparing', 'fenced'].includes(life.ingress.kind) : legacy);
}

/** `native.delivery === 'uncertain'` (`unconfirmedLifecycle`). */
export function unconfirmedRun(run: Run, label: string): boolean {
  const legacy = run.native?.delivery === 'uncertain';
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? unconfirmedLifecycle(life) : legacy);
}

/** `native.delivery === 'observed'` on a run the queue still owes something: received, and its turn is not unresolved. */
export function observedRun(run: Run, label: string): boolean {
  const legacy = run.native?.delivery === 'observed';
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? life.ingress.kind === 'delivered' && executionOfLifecycle(life)?.kind !== 'unresolved' : legacy);
}

/** `native.delivery === 'failed'`: the input never went, or its turn failed. */
export function failedDeliveryRun(run: Run, label: string): boolean {
  const legacy = run.native?.delivery === 'failed';
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? neverWent(life) || authoritativeByProvider(life, ['failed']) : legacy);
}

/** `run.state === 'completed' || run.state === 'failed'` on a message: the provider ended its turn, or the input was refused. */
export function providerEndedRun(run: Run, label: string): boolean {
  const legacy = run.state === 'completed' || run.state === 'failed';
  const life = lifecycleOf(run);
  return agree(label, legacy, life ? neverWent(life) || authoritativeByProvider(life, ['completed', 'failed']) : legacy);
}

/** The run is over for the queue: `['completed', 'failed', 'cancelled', 'interrupted'].includes(run.state)`. */
export function endedRun(run: Run, label: string): boolean {
  const legacy = ['completed', 'failed', 'cancelled', 'interrupted'].includes(run.state);
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return agree(label, legacy, life ? !(['queued', 'preparing', 'fenced'].includes(life.ingress.kind) || execution?.kind === 'running' || (life.role === 'steer' && Boolean(life.target.open))) : legacy);
}

/** A message whose end was recorded under it: `['completed', 'failed', 'cancelled'].includes(state) || state === 'interrupted' && delivery === 'cancelled'`. */
export function endedMessage(run: Run): boolean {
  const life = lifecycleOf(run);
  const execution = life && executionOfLifecycle(life);
  return life?.role === 'message' && (life.ingress.kind === 'aborted'
    || execution?.kind === 'settled' && !(execution.finality === 'inferred' && (execution.by === 'released' || execution.by === 'dropped')));
}

/**
 * Over before a stop reached it. A message: refused or withdrawn, let go by the user or by its turn's end with no
 * receipt, or settled by the provider (a cancelled turn only when `providerCancelled`) or the user's acknowledgement.
 * A steer: withdrawn or refused, or received and its target turn closed. The older fields'
 * `['cancelled', 'completed', 'failed'].includes(run.state)`, with `providerCancelled` adding `stage === 'provider_cancelled'`.
 */
export function endedBeforeStop(run: Run, providerCancelled: boolean): boolean {
  const life = lifecycleOf(run);
  if (!life) return false;
  const { ingress } = life;
  if (life.role === 'steer') return ingress.kind === 'aborted' || ingress.kind === 'delivered' && !life.target.open;
  if (ingress.kind === 'aborted') return true;
  const execution = executionOfLifecycle(life);
  // An input let go with its turn's end and no receipt: ended unless that end was a guess. One the user let go waits on.
  if (ingress.kind === 'unconfirmed_released' && !execution) return ingress.proof === 'turn_settled';
  return execution?.kind === 'settled' && execution.finality === 'authoritative'
    && (execution.by === 'user_ack' || execution.by === 'provider' && (providerCancelled || execution.outcome !== 'cancelled'));
}

/**
 * `endedBeforeStop(run, false)` beside the older fields' expression, which also counts a received steer whose target
 * closed as over (whatever state it was left in).
 */
export function endedBeforeStopRun(run: Run, label: string): boolean {
  const native = run.native;
  const legacy = ['completed', 'failed', 'cancelled'].includes(run.state)
    || native?.intent === 'steer' && Boolean(native.nativeMessageId) && native.delivery !== 'uncertain'
      && !(native.delivery === 'observed' && !native.queueReleasedAt && (run.state === 'running' || run.state === 'queued'));
  return agree(label, legacy, lifecycleOf(run) ? endedBeforeStop(run, false) : legacy);
}

/** `endedMessage` beside the older fields' expression for it. */
export function endedMessageRun(run: Run, label: string): boolean {
  const legacy = ['completed', 'failed', 'cancelled'].includes(run.state) || run.state === 'interrupted' && run.native?.delivery === 'cancelled';
  return agree(label, legacy, lifecycleOf(run) ? endedMessage(run) : legacy);
}

function listBucket(port: StorePort, bucket: Exclude<LifecycleBucket, 'closed'>, sessionId?: string): IdentifiedRun[] {
  const index = bucket === 'active' ? 'run_active' : 'run_reconcilable';
  const sessionFilter = sessionId === undefined ? '' : 'AND r.session_id=?';
  const parameters = sessionId === undefined ? [] : [sessionId];
  return (port.sql(`SELECT r.json FROM runs r INDEXED BY ${index} JOIN sessions s ON s.id=r.session_id
    WHERE r.lifecycle_bucket='${bucket}' ${sessionFilter} AND json_extract(s.json,'$.kind')='native'
    ORDER BY r.rowid`).all(...parameters) as { json: string }[]).map(row => port.run(row.json));
}

/**
 * The runs the dispatcher still owes something: queued, on their way in, unconfirmed and holding the queue, or
 * executing. What scheduling, reclaiming, deletion guards and busy checks mean by "unfinished".
 */
export function listActiveRuns(port: StorePort, sessionId?: string): IdentifiedRun[] {
  return listBucket(port, 'active', sessionId);
}

/**
 * Inputs released from the queue with part of their story unheard: no receipt yet, or a receipt that came after the
 * release, for a turn nobody watched. They are history to the scheduler and never come back as work; asked for by name
 * only where a late receipt may still be claimed or the CLI may still be on one (docs/TURN-LIFECYCLE.md §12.3).
 */
export function listReconcilableRuns(port: StorePort, sessionId?: string): IdentifiedRun[] {
  return listBucket(port, 'reconcilable', sessionId);
}

/**
 * Whether any reconcilable run could still be executing an unheard foreground turn on the session's
 * current runtime. Steers never own a turn, and runs bound to a different native chat or an exited /
 * replaced terminal epoch remain reconcilable only for late-receipt history correction.
 */
export function hasReleasedUnheardTurn(
  session: Pick<Session, 'nativeSessionId' | 'terminalId'>,
  reconcilable: readonly Run[],
  findTerminal?: (terminalId: string) => Pick<TerminalInfo, 'state' | 'epoch'> | undefined,
): boolean {
  return reconcilable.some(run => {
    const native = run.native;
    if (!native) return false;
    if (steerRun(run, 'store/runs.hasReleasedUnheardTurn.steer')) return false;
    if (native.nativeSessionId && session.nativeSessionId && native.nativeSessionId !== session.nativeSessionId) return false;
    if (native.terminalId) {
      if (session.terminalId !== native.terminalId) return false;
      const terminal = findTerminal?.(native.terminalId);
      if (terminal && (terminal.state === 'exited' || (native.terminalEpoch !== undefined && terminal.epoch !== native.terminalEpoch))) {
        return false;
      }
    }
    return true;
  });
}

export function listRecentNativeRuns(port: StorePort, sessionId: string, limit = 100): IdentifiedRun[] {
  const boundedLimit = Number.isInteger(limit) ? Math.max(0, Math.min(limit, 1000)) : 100;
  return (port.sql(`SELECT r.json FROM runs r JOIN sessions s ON s.id=r.session_id
    WHERE r.session_id=? AND json_extract(s.json,'$.kind')='native'
    ORDER BY r.rowid DESC LIMIT ?`).all(sessionId, boundedLimit) as { json: string }[]).map(row => port.run(row.json));
}

export function listProviderEndedNativeRuns(port: StorePort): IdentifiedRun[] {
  const candidates = (port.sql(`SELECT r.json FROM runs r JOIN sessions s ON s.id=r.session_id
    WHERE json_extract(s.json,'$.kind')='native'
      AND ((json_extract(r.json,'$.state')='interrupted'
        AND json_extract(r.json,'$.native.delivery')='cancelled'
        AND json_extract(r.json,'$.native.stage')='provider_cancelled')
      OR (json_extract(r.json,'$.state')='failed' AND json_extract(r.json,'$.native.delivery')='failed'
        AND json_extract(r.json,'$.native.stage')='provider_failed')
      OR (json_extract(r.json,'$.state')='completed' AND json_extract(r.json,'$.native.delivery')='observed'
        AND json_extract(r.json,'$.native.stage')='completed'))
      AND json_extract(r.json,'$.native.nativeSessionId') IS NOT NULL
      AND json_extract(r.json,'$.native.nativeTurnId') IS NOT NULL`).all() as { json: string }[]).map(row => port.run(row.json));
  return candidates.filter(run => {
    if (agree('store/runs.listProviderEndedNativeRuns', run.state === 'interrupted' && run.native?.delivery === 'cancelled' && run.native.stage === 'provider_cancelled',
      authoritativeByProvider(lifecycleOf(run), ['cancelled']))) return true;
    const turnId = run.native?.nativeTurnId;
    return Boolean(turnId && port.journal.retraction(run.sessionId, `meta:turn:${turnId}:ended`));
  });
}

export function searchPrompts(port: StorePort, pattern: string, limit: number, sessionId?: string, excludedBackendIds?: readonly string[], excludeTaskWorkspaces = false, hidePluginAgents = false, assistantHistory = false): MessageSearchHit[] {
  const scope = searchScope(sessionId, excludedBackendIds, excludeTaskWorkspaces, hidePluginAgents, assistantHistory);
  const rows = port.sql(`SELECT r.command_id AS commandId, r.json AS runJson, s.json AS sessionJson
    FROM runs r JOIN sessions s ON s.id = r.session_id
    WHERE json_extract(r.json,'$.prompt') LIKE ? ESCAPE '\\'${scope.clause} ORDER BY r.rowid DESC LIMIT ?`).all(pattern, ...scope.params, limit) as Array<{ commandId: string; runJson: string; sessionJson: string }>;
  return rows.map(row => {
    const run = JSON.parse(row.runJson) as Run;
    return { ...hitFromSession(port.session(row.sessionJson), `prompt:${row.commandId}`, 'user', run.prompt, run.createdAt), runId: run.id };
  });
}
