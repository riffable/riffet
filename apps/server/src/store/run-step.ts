import type { NativeRunDetails, Run, Session } from '../../../../packages/contracts/src/index.js';
import { normalizeRunIdentity, retiresInputsOnIdRotation, type IdentifiedRun } from '../session-identity.js';
import {
  agree, agrees, illegalEdge, legacyLifecycleOf, lifecycleOf, refreshed, shapeOf, storedLifecycle, withLifecycle, type RunLifecycle,
} from './run-lifecycle.js';
import { advance, type RunEvent } from './run-machine.js';

/**
 * What a native run becomes when something is written to it, as pure functions: the one implementation both
 * `store/runs.ts` (which writes it) and `native/session-machine.ts` (which predicts it) call. Nothing here reads a
 * store or a clock; the caller passes the time and the facts about the session.
 */

/** `errorRef` words `error`: a patch that writes the message without naming its ref leaves no ref behind. */
export const withErrorRef = (patch: Partial<Run>): Partial<Run> => 'error' in patch && !('errorRef' in patch) ? { ...patch, errorRef: undefined } : patch;

/** A confirmed Claude handoff ends this input's claim on the queue, while its delivery stays unknown. */
export function isRetiredUnconfirmed(session: Session, native: NativeRunDetails): boolean {
  return native.delivery === 'uncertain' && !native.inputReleaseProofRequired && !native.nativeMessageId && !native.queueReleasedAt
    && retiresInputsOnIdRotation(session.backendId) && native.backendId === session.backendId
    && !!native.nativeSessionId && native.nativeSessionId !== session.nativeSessionId
    && session.previousNativeSessionIds?.includes(native.nativeSessionId) === true;
}

export interface StepContext {
  /** The write's time, as the store stamps `updatedAt` and a release. */
  now: string;
  /** The run's session; asked only when the answer matters. */
  session(): Session;
  /** Since when runs are created under the lifecycle model (`store/runs.ts#LIFECYCLE_MODEL_SINCE`); asked only for an illegal edge. */
  modelSince(): string | undefined;
}

function patched(current: Run, native: NativeRunDetails, runPatch: Partial<Run>, ctx: Pick<StepContext, 'now' | 'session'>): IdentifiedRun {
  return normalizeRunIdentity({
    ...current, ...withErrorRef(runPatch),
    id: current.id, sessionId: current.sessionId, commandId: current.commandId, prompt: current.prompt, updatedAt: ctx.now, native,
  }, () => ctx.session().backendId);
}

export interface Step {
  run: IdentifiedRun;
  /** What the machine says the run is. */
  next: RunLifecycle;
  /** What the older fields written say. */
  fields: RunLifecycle;
  /** The fields read as the machine's state (`run-lifecycle.ts#agrees`). */
  agreed: boolean;
  /** Why the edge from `current` to `run` is not one the model knows. */
  illegal?: string;
  /** The run predates the lifecycle model: an illegal edge is reported and let through. */
  older: boolean;
}

/**
 * The run after `event` and its patches: undefined when the run is not native or the event does not apply where it
 * stands. The caller decides what to do with an illegal edge (the store refuses it unless the run is `older`).
 */
export function stepRun(current: Run, event: RunEvent, nativePatch: Partial<NativeRunDetails>, runPatch: Partial<Run>, ctx: StepContext): Step | undefined {
  if (!current.native) return undefined;
  let next = advance(lifecycleOf(current)!, event);
  if (!next) return undefined;
  const native = { ...current.native, ...nativePatch };
  // A send crossing the handoff can first become uncertain after the binding has already moved.
  if (next.ingress.kind === 'unconfirmed_blocking' && isRetiredUnconfirmed(ctx.session(), native)) {
    native.queueReleasedAt = ctx.now;
    next = advance(next, { type: 'released', at: native.queueReleasedAt, proof: 'session_rotated' }) ?? next;
  }
  const written = patched(current, native, runPatch, ctx);
  const fields = legacyLifecycleOf(written)!;
  // The older fields stay the record of what a run carries; the machine's word is the state it is in.
  const run = { ...written, native: withLifecycle(written.native!, shapeOf(next) === shapeOf(fields) ? refreshed(next, fields) : next) };
  const illegal = illegalEdge(lifecycleOf(current)!, lifecycleOf(run)!);
  const since = illegal ? ctx.modelSince() : undefined;
  return { run, next, fields, agreed: agrees(next, fields), ...(illegal ? { illegal } : {}), older: since !== undefined && current.createdAt < since };
}

/** The run after a data-only patch, or why it is refused: a patch that reads as another state is not a data patch. */
export function annotatedRun(current: Run, nativePatch: Partial<NativeRunDetails>, runPatch: Partial<Run>, ctx: Pick<StepContext, 'now' | 'session'>):
  { run: IdentifiedRun } | { refused: { before: string; after: string } } | undefined {
  if (!current.native) return undefined;
  const written = patched(current, { ...current.native, ...nativePatch }, runPatch, ctx);
  const before = legacyLifecycleOf(current)!, after = legacyLifecycleOf(written)!;
  if (shapeOf(before) !== shapeOf(after)) return { refused: { before: shapeOf(before), after: shapeOf(after) } };
  const stored = storedLifecycle(current.native);
  return { run: { ...written, native: withLifecycle(written.native!, stored ? refreshed(stored, after) : after) } as IdentifiedRun };
}

/**
 * A steer goes on as the next message. `proven`: the driver proved the CLI holds none of what was written, which only a
 * fenced steer still awaiting that proof can claim. Undefined when this is not a steer the write applies to.
 */
export function steerFallbackPatch(run: Run | undefined, nowMs: number, proven: boolean):
  { event: RunEvent; native: Partial<NativeRunDetails>; run: Partial<Run> } | undefined {
  const native = run?.native;
  const life = run && lifecycleOf(run);
  if (agree('store/run-step.steerFallbackPatch.steer', native?.intent !== 'steer', life?.role !== 'steer') || !native) return undefined;
  if (proven && agree('store/run-step.steerFallbackPatch.proof', !native.inputReleaseProofRequired || Boolean(native.nativeMessageId) || Boolean(native.queueReleasedAt),
    life?.role !== 'steer' || !life.releaseProofRequired || life.ingress.kind === 'delivered' || life.ingress.kind === 'unconfirmed_released')) return undefined;
  return {
    event: { type: proven ? 'proven_empty' : 'fell_back' },
    native: {
      intent: undefined, ownerRunId: undefined, diagnostic: undefined,
      ...(!proven ? { nativeTurnId: undefined, renderedText: undefined } : {}),
      delivery: 'queued', stage: 'steer_fallback', timings: { ...native.timings, fallbackAt: native.timings?.fallbackAt ?? nowMs },
    },
    run: { state: 'queued', error: undefined },
  };
}
