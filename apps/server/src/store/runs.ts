import { randomUUID } from 'node:crypto';
import type {
  CapturedSessionReference, NativeDeliveryState, NativeRunConfig,
  NativeRunDetails, NativeRunInput, NativeTurnTarget, Run, RunMetrics, Session,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { recordCompatSignal } from '../compat-signals.js';
import { NATIVE_MODEL_LIMIT, restartObservation, retiresInputsOnIdRotation, type IdentifiedRun } from '../session-identity.js';
import { hitFromSession } from './derived-search.js';
import {
  agrees, bucketOfRun, illegalEdge, shapeOf, legacyLifecycleOf, lifecycleOf, lifecycleViolations, refreshed, storedLifecycle, withLifecycle,
  type LifecycleBucket,
} from './run-lifecycle.js';
import { advance, type RunEvent } from './run-machine.js';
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
    if (source.native.intent || source.state !== 'queued' || source.native.delivery !== 'queued') throw new AppError('RUN_NOT_QUEUED', 'This message has left the queue; refresh and try again', 409);
    const run = acceptNativeRun(port, sessionId, commandId, source.native.input, config, undefined, { target, sourceRunId, ownerRunId }, source.native.contextSnapshots);
    const cancelled = transitionNativeRun(port, source.id, ['queued'], { delivery: 'cancelled', stage: 'steer_replaced' }, { state: 'cancelled' });
    if (!cancelled) throw new AppError('RUN_NOT_QUEUED', 'This message has left the queue; refresh and try again', 409);
    return run;
  });
}

export function requeueSteer(port: StorePort, id: string, options?: { provenInputEmpty: true }): IdentifiedRun | undefined {
  return port.transaction(() => {
    const native = port.getRun(id).native;
    if (native?.intent !== 'steer') return undefined;
    if (options && (!native.inputReleaseProofRequired || native.nativeMessageId || native.queueReleasedAt)) return undefined;
    return transitionNativeRun(port, id, options ? ['uncertain'] : ['queued', 'preparing'], {
      intent: undefined, ownerRunId: undefined, diagnostic: undefined,
      ...(!options ? { nativeTurnId: undefined, renderedText: undefined } : {}),
      delivery: 'queued', stage: 'steer_fallback', timings: { ...native.timings, fallbackAt: native.timings?.fallbackAt ?? Date.now() },
    }, { state: 'queued', error: undefined });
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
  if (native?.intent !== 'steer') return false;
  if (native.stage === 'steer_stopped') return true;
  const settledOwner = (candidate: Run) =>
    candidate.native?.intent !== 'steer'
    && (['completed', 'failed', 'cancelled'].includes(candidate.state)
      || (candidate.state === 'interrupted' && candidate.native?.delivery === 'cancelled'));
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
  if (!current.native || current.native.intent === 'steer' || JSON.stringify(current.native.metrics) === JSON.stringify(metrics)) return;
  // An ended run keeps its provider count: a later estimate can only come from a replayed or late stream.
  if (['completed', 'failed', 'cancelled', 'interrupted'].includes(current.state) && current.native.metrics?.tokens === 'provider' && metrics.tokens !== 'provider') return;
  const run = { ...current, native: { ...current.native, metrics } };
  writeRun(port, run);
  port.runChanged(run);
}

export function listRuns(port: StorePort, sessionId: string): IdentifiedRun[] {
  return (port.sql('SELECT json FROM runs WHERE session_id=? ORDER BY rowid').all(sessionId) as { json: string }[]).map(r => port.run(r.json));
}

/** `errorRef` words `error`: a patch that writes the message without naming its ref leaves no ref behind. */
const withErrorRef = (patch: Partial<Run>): Partial<Run> => 'error' in patch && !('errorRef' in patch) ? { ...patch, errorRef: undefined } : patch;

/** Patches a run's own fields. A native run's lifecycle moves only through `transitionNativeRun`. */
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

/** A confirmed Claude handoff ends this input's claim on the queue, while its delivery stays unknown. */
export function isRetiredUnconfirmed(session: Session, native: NativeRunDetails): boolean {
  return native.delivery === 'uncertain' && !native.inputReleaseProofRequired && !native.nativeMessageId && !native.queueReleasedAt
    && retiresInputsOnIdRotation(session.backendId) && native.backendId === session.backendId
    && !!native.nativeSessionId && native.nativeSessionId !== session.nativeSessionId
    && session.previousNativeSessionIds?.includes(native.nativeSessionId) === true;
}

/**
 * The lifecycle's edges are checked where every one of them is written (`run-lifecycle.ts#illegalEdge`). A run created
 * under the model is refused the write, which its caller sees as it sees a lost compare-and-set: the transition does
 * not apply. One from before is read into the model on a best effort, so an edge that looks wrong there is reported
 * and let through.
 */
function legalEdge(port: StorePort, current: Run, next: Run): boolean {
  const illegal = illegalEdge(lifecycleOf(current)!, lifecycleOf(next)!);
  if (!illegal) return true;
  const detail = `${current.native!.delivery}/${current.native!.stage ?? ''}/${current.state} -> ${next.native!.delivery}/${next.native!.stage ?? ''}/${next.state}`;
  const since = port.getSetting<string | undefined>(LIFECYCLE_MODEL_SINCE, undefined);
  const older = since !== undefined && current.createdAt < since;
  lifecycleViolations.report(`[dispatch] run ${current.id} ${older ? 'made' : 'was refused'} a transition its lifecycle does not allow (${illegal}): ${detail}`);
  return older;
}

/** Writes a run its transition produced and tells everyone who follows runs. Inside the caller's transaction. */
function commit(port: StorePort, current: Run, run: IdentifiedRun): void {
  writeRun(port, run);
  port.appendEvent(run.sessionId, 'run_updated', { run }, { runId: run.id });
  if (['completed', 'failed', 'cancelled', 'interrupted'].includes(run.state) || ['failed', 'cancelled'].includes(run.native!.delivery)) port.pruneRunSnapshots(run.sessionId, run.id);
  port.runChanged(run);
  // Counted once, on entry: a later patch that keeps the run uncertain is the same unconfirmed delivery.
  if (run.native!.delivery === 'uncertain' && current.native!.delivery !== 'uncertain') {
    recordCompatSignal(run.native!.backendId ?? port.getSession(run.sessionId).backendId, 'delivery-uncertain');
  }
}

function patched(port: StorePort, current: IdentifiedRun, native: NativeRunDetails, runPatch: Partial<Run>): IdentifiedRun {
  return port.identified({
    ...current, ...withErrorRef(runPatch),
    id: current.id, sessionId: current.sessionId, commandId: current.commandId, prompt: current.prompt, updatedAt: now(), native,
  });
}

/**
 * The older entry: a compare-and-set on `delivery` with the fields to write. The lifecycle is read back from those
 * fields, except after a write that moved none of them, which keeps what the machine said.
 */
export function transitionNativeRun(port: StorePort, id: string, expectedDelivery: NativeDeliveryState[], nativePatch: Partial<NativeRunDetails>, runPatch: Partial<Run> = {}): IdentifiedRun | undefined {
  return port.transaction(() => {
    const current = getRun(port, id);
    if (!current.native || !expectedDelivery.includes(current.native.delivery)) return undefined;
    const native = { ...current.native, ...nativePatch };
    // A send crossing the handoff can first become uncertain after the binding has already moved.
    if (native.delivery === 'uncertain' && isRetiredUnconfirmed(port.getSession(current.sessionId), native)) native.queueReleasedAt = now();
    const written = patched(port, current, native, runPatch);
    const before = legacyLifecycleOf(current)!, after = legacyLifecycleOf(written)!;
    const stored = storedLifecycle(current.native);
    const run = { ...written, native: withLifecycle(written.native!, stored && shapeOf(before) === shapeOf(after) ? refreshed(stored, after) : after) };
    if (!legalEdge(port, current, run)) return undefined;
    commit(port, current, run);
    return run;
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
    let next = advance(lifecycleOf(current)!, event);
    if (!next) return undefined;
    const native = { ...current.native, ...nativePatch };
    // A send crossing the handoff can first become uncertain after the binding has already moved.
    if (next.ingress.kind === 'unconfirmed_blocking' && isRetiredUnconfirmed(port.getSession(current.sessionId), native)) {
      native.queueReleasedAt = now();
      next = advance(next, { type: 'released', at: native.queueReleasedAt, proof: 'session_rotated' }) ?? next;
    }
    const written = patched(port, current, native, runPatch);
    const fields = legacyLifecycleOf(written)!;
    if (!agrees(next, fields)) {
      lifecycleViolations.report(`[dispatch] run ${id} ${event.type}: the fields written read as "${shapeOf(fields)}", the run is "${shapeOf(next)}"`);
    }
    // The older fields stay the record of what a run carries; the machine's word is the state it is in.
    const run = { ...written, native: withLifecycle(written.native!, shapeOf(next) === shapeOf(fields) ? refreshed(next, fields) : next) };
    if (!legalEdge(port, current, run)) return undefined;
    commit(port, current, run);
    return run;
  });
}

/** The run's message has been taken up for the CLI and the CLI has not been seen with it yet. */
export function isDeliveringRun(run: Run): boolean {
  // A completed slash command can retain input_sent as its delivery evidence.
  if (run.state === 'completed' || run.state === 'failed' || run.state === 'cancelled') return false;
  const delivery = run.native?.delivery;
  return !run.native?.queueReleasedAt && (delivery === 'preparing' || delivery === 'dispatching' || delivery === 'input_sent');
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
    if (run.state === 'interrupted' && run.native?.delivery === 'cancelled' && run.native.stage === 'provider_cancelled') return true;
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
