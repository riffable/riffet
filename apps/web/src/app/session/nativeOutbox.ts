import { PENDING_ROW_POS, type Run, type RunStanding, type Session, type TimelineRow } from '@contracts';
import { isSteerRun, runFailed, runOpen, runStatusIn } from '../../../../../packages/timeline/src/standing';
import { HttpError, listNativeSendRequests, nativeOutboxFailure, nativeOutboxUncertainReason, removeNativeSendRequest, SERVER_UNAVAILABLE_CODES, type NativeMessageInput, type NativeSendOutboxEntry } from '@/lib/api';
import { updateRuns, type NativeSessionStore, type NativeSessionTracking } from './nativeSessionStore';

/*
 * The send outbox seen as runs. A send is saved before its POST goes out; until the server answers,
 * this tab shows a local copy of it, and these rules decide when that copy is replaced, dropped or
 * reported as unknown.
 */

/** What this tab says of its own copy: the server has not stood behind it. */
function localStanding(status: 'submitting' | 'unconfirmed' | 'send_failed', kind: RunStanding['kind']): RunStanding {
  // Nothing is written to the CLI yet from this tab's own view: the HTTP request is in flight, stuck, or was never sent.
  switch (status) {
    case 'submitting': return { status, kind, input: 'unwritten', occupying: true, actions: [] };
    case 'unconfirmed': return { status, kind, input: 'unwritten', occupying: true, actions: ['retry', 'check'] };
    case 'send_failed': return { status, kind, input: 'unwritten', occupying: false, actions: ['restore'] };
  }
}

export function optimisticRun(session: Session, body: NativeMessageInput, at: string, uncertain: boolean, entry?: NativeSendOutboxEntry): Run {
  const steer = Boolean(entry?.steerTarget || entry?.version !== undefined || entry?.sourceRunId !== undefined);
  const failure = entry && nativeOutboxFailure(entry);
  const uncertainReason = !failure && uncertain && entry ? nativeOutboxUncertainReason(entry) : undefined;
  const standing = localStanding(failure ? 'send_failed' : uncertain ? 'unconfirmed' : 'submitting', steer ? 'steer' : 'message');
  return {
    id: body.commandId,
    sessionId: session.id,
    commandId: body.commandId,
    prompt: body.text,
    state: failure ? 'failed' : uncertain ? 'interrupted' : 'queued',
    ...(failure ?? uncertainReason),
    createdAt: at,
    updatedAt: at,
    native: {
      standing,
      // older fields: removed with the contract fields
      ...(steer && entry ? { intent: 'steer' as const, nativeSessionId: entry.steerTarget?.nativeSessionId, nativeTurnId: entry.steerTarget?.turnId, ownerRunId: entry.ownerRunId, ...(entry.sourceRunId ? { sourceRunId: entry.sourceRunId } : {}) } : {}),
      input: {
        text: body.text,
        attachmentIds: body.attachments?.map(({ id }) => id) ?? [],
        context: body.context?.map(({ path, line }) => ({ path, ...(line ===undefined ? {} : { line }) })) ?? [],
        ...(body.references ? { references: body.references } : {}),
        ...(body.agents ? { agents: body.agents } : {}),
      },
      config: { ...(session.model ? { model: session.model } : {}), mode: session.mode, ...(session.approval ? { approval: session.approval } : {}) },
      fingerprint: 'client-pending',
      delivery: failure ? 'failed' : uncertain ? 'uncertain' : 'queued',
      attempt: 0,
      stage: failure ? 'outbox_failure' : uncertain ? 'http_unknown' : 'http_pending',
      configRevision: body.expectedConfigRevision ?? session.configRevision ?? 0,
    },
  };
}

/** How long a local copy may wait for the server to claim it before it is reported as unknown. */
const UNCLAIMED_GRACE_MS = 20_000;

/** A copy this tab made before the server answered; the server's own run replaces it by command id. */
export function isLocalCopy(run: Run): boolean {
  return run.native?.fingerprint === 'client-pending'
    && (runStatusIn(run, 'unconfirmed', 'send_failed') || (!isSteerRun(run) && runStatusIn(run, 'submitting')));
}

const TERMINAL_RUN_STATES: ReadonlySet<Run['state']> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
// perf-rules: allow empty shared readonly array sentinel, never mutated
const EMPTY_RUNS: readonly Run[] = [];

/** Earliest placed (non-pending) row timestamp in the window, used to retire settled runs scrolled off the top. */
function oldestPlacedAt(rows: readonly TimelineRow[]): number {
  for (const row of rows) {
    if (row.pos >= PENDING_ROW_POS) continue;
    const at = Date.parse(row.event.createdAt);
    if (Number.isFinite(at)) return at;
  }
  return Number.NEGATIVE_INFINITY;
}

/**
 * Tracks sends this tab drew locally until the server's own `user` row lands in the timeline.
 *
 * Control frames (`run`, `status`, POST receipts) deliberately race ahead of timeline folding, so
 * a Run can reach `input_sent`, `observed`, or even `completed` before its `user:<commandId>` row
 * arrives over the stream. Each tracked send records the generation it started under and stays
 * until the data plane actually covers it (a `user` row matching `user:<commandId>` or `run.id`),
 * or until it is definitively gone (`cancelled`, removed from `runs`, or a terminal run that was
 * superseded by a new confirmed generation or scrolled off the top of the window).
 */
export class OutboxHandoff {
  private readonly pending = new Map<string, string | undefined>();

  constructor(seedCommandId?: string) {
    if (seedCommandId) this.pending.set(seedCommandId, undefined);
  }

  reconcile(
    runs: readonly Run[],
    rows: readonly TimelineRow[],
    { hasBefore = false, hasAfter, generation, windowReady = true, seed }: {
      hasBefore?: boolean;
      hasAfter: boolean;
      generation?: string;
      windowReady?: boolean;
      seed?: Run;
    },
  ): readonly Run[] {
    const confirmedGeneration = windowReady ? generation : undefined;
    let hasLocal = false;
    for (const run of runs) {
      if (isLocalCopy(run)) {
        if (!this.pending.has(run.commandId)) this.pending.set(run.commandId, confirmedGeneration);
        hasLocal = true;
      }
    }
    if (!this.pending.size && !hasLocal) return EMPTY_RUNS;
    const coveredKeys = new Set<string>();
    const coveredRunIds = new Set<string>();
    for (const row of rows) {
      if (row.kind !== 'user') continue;
      coveredKeys.add(row.key);
      if (row.runId) coveredRunIds.add(row.runId);
    }
    const byCommand = new Map<string, Run>();
    for (const run of runs) {
      const prior = byCommand.get(run.commandId);
      if (!prior || isLocalCopy(prior)) byCommand.set(run.commandId, run);
    }
    if (seed && !byCommand.has(seed.commandId)) byCommand.set(seed.commandId, seed);
    const oldestAt = hasBefore && !hasAfter ? oldestPlacedAt(rows) : Number.NEGATIVE_INFINITY;
    for (const [commandId, originGeneration] of [...this.pending]) {
      const run = byCommand.get(commandId);
      if (!run || coveredKeys.has(`user:${commandId}`) || coveredRunIds.has(run.id)) {
        this.pending.delete(commandId);
        continue;
      }
      if (originGeneration === undefined && confirmedGeneration) {
        this.pending.set(commandId, confirmedGeneration);
      }
      if (isLocalCopy(run)) continue;
      if (isSteerRun(run) || runStatusIn(run, 'cancelled')) {
        this.pending.delete(commandId);
        continue;
      }
      const isTerminal = TERMINAL_RUN_STATES.has(run.state);
      if (!isTerminal) continue;
      const supersededGeneration = Boolean(originGeneration && confirmedGeneration && originGeneration !== confirmedGeneration);
      const runAt = Date.parse(run.createdAt);
      const scrolledAboveWindow = Number.isFinite(oldestAt) && Number.isFinite(runAt) && runAt < oldestAt;
      if (supersededGeneration || scrolledAboveWindow) {
        this.pending.delete(commandId);
      }
    }
    const outbox = runs.filter((run) => isLocalCopy(run) || (!hasAfter && this.pending.has(run.commandId)));
    if (seed && !hasAfter && this.pending.has(seed.commandId) && !outbox.some((run) => run.commandId === seed.commandId)) {
      outbox.push(seed);
    }
    return outbox.length ? outbox : EMPTY_RUNS;
  }
}

export function mergeRun(current: Run[], incoming: Run): Run[] {
  const index = current.findIndex((run) => run.id === incoming.id || run.commandId === incoming.commandId);
  if (index < 0) return [...current, incoming].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const existing = current[index]!;
  const existingAt = Date.parse(existing.updatedAt);
  const incomingAt = Date.parse(incoming.updatedAt);
  const existingLocal = existing.native?.fingerprint === 'client-pending';
  const incomingLocal = incoming.native?.fingerprint === 'client-pending';
  const existingRejected = existingLocal && runStatusIn(existing, 'send_failed');
  const incomingRejected = incomingLocal && runStatusIn(incoming, 'send_failed');
  // Server receipts outrank local placeholders regardless of the client's clock. A lost POST
  // response must also never downgrade a receipt that already arrived on the stream.
  const latest = existingLocal !== incomingLocal ? existingLocal ? incoming : existing
    : existingRejected !== incomingRejected ? existingRejected ? existing : incoming
    : Number.isFinite(existingAt) && Number.isFinite(incomingAt) && existingAt > incomingAt ? existing : incoming;
  const next = current.slice();
  next[index] = latest;
  // An optimistic copy and the server's run can disagree on createdAt; keep the list in order.
  return latest.createdAt === existing.createdAt ? next : next.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function settleQueuedSource(runs: Run[], sourceRunId?: string): Run[] {
  return sourceRunId ? runs.map(run => run.id === sourceRunId && runStatusIn(run, 'queued')
    // older fields: removed with the contract fields
    ? { ...run, state: 'cancelled', native: { ...run.native!, delivery: 'cancelled', stage: 'steer_replaced', standing: { status: 'cancelled', kind: run.native!.standing!.kind, input: 'unwritten', occupying: false, actions: [] } } } : run) : runs;
}

/**
 * A created session's first run arrives as a server receipt, not a local copy, so the outbox row
 * rules do not see it on their own. It stays a stand-in until the server's own `user:` row replaces
 * it or the run settles; a failed send stays longer so its error remains readable.
 */
export function keepsInlineReceipt(run: Run): boolean {
  return run.native ? runOpen(run) || runFailed(run) || runStatusIn(run, 'unconfirmed') : run.state === 'queued' || run.state === 'running' || run.state === 'failed';
}

export function snapshotWithLocalOutbox(session: Session, snapshot: Run[], seed?: Run, inFlightCommandId?: string): Run[] {
  const byId = new Map(snapshot.map((run) => [run.id, run]));
  const commands = new Set(snapshot.map((run) => run.commandId));
  const seedActive = seed && keepsInlineReceipt(seed);
  if (seed && seedActive && seed.sessionId === session.id && !commands.has(seed.commandId)) byId.set(seed.id, seed);
  for (const entry of listNativeSendRequests(session.id)) {
    if (commands.has(entry.body.commandId)) {
      removeNativeSendRequest(session.id, entry.body.commandId);
      continue;
    }
    // A `hello` or `runs` frame arriving while this tab's POST is still in flight must keep only
    // that in-flight entry in `submitting` instead of flashing `unconfirmed` until POST returns.
    const inFlight = Boolean(inFlightCommandId && entry.body.commandId === inFlightCommandId);
    byId.set(entry.body.commandId, optimisticRun(session, entry.body, entry.createdAt, !inFlight, entry));
  }
  return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function isUncertainRequest(error: unknown): boolean {
  if (error instanceof HttpError && error.code && SERVER_UNAVAILABLE_CODES.has(error.code)) return false;
  return !(error instanceof HttpError) || error.status === 0 || error.status === 408 || error.status >= 500
    // Interrupt-and-send can await the original stop before there is a Run to return. This 409
    // does not reject the message: its original command and stop target still own the submission.
    || error.code === 'NATIVE_STOP_UNCONFIRMED' || error.code === 'NATIVE_STOP_CONFLICT' || error.code === 'COMMAND_ID_CONFLICT';
}

/**
 * Local copies are a stand-in for the server's answer, not a second source of truth: the server's own
 * row (`user:<commandId>`) or Run replaces one by command id. A copy the server has neither claimed nor
 * rejected within the grace period is reported as unknown instead of sending forever. Runs at once
 * and then while an unclaimed copy remains; the returned function stops it.
 */
export function settleLocalCopies(store: NativeSessionStore, tracking: NativeSessionTracking): () => void {
  let timer: number | undefined;
  const settle = () => {
    const current = store.get().runs;
    const now = Date.now();
    const stale = (run: Run) => runStatusIn(run, 'submitting') && !tracking.sendInFlight
      && now - Date.parse(run.createdAt) > UNCLAIMED_GRACE_MS;
    if (current.some(stale)) {
      // An unknown send keeps its outbox entry: the original request is still the way to settle it.
      updateRuns(store, tracking, (list) => list.map((run) => stale(run)
        // older fields: removed with the contract fields
        ? { ...run, state: 'interrupted' as const, updatedAt: new Date(now).toISOString(), native: { ...run.native!, delivery: 'uncertain' as const, stage: 'http_unknown', standing: localStanding('unconfirmed', run.native!.standing!.kind) } } : run));
    }
    if (store.get().runs.some((run) => runStatusIn(run, 'submitting') && isLocalCopy(run))) timer = window.setTimeout(settle, 1_000 + UNCLAIMED_GRACE_MS / 4);
  };
  settle();
  return () => window.clearTimeout(timer);
}
