import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { illegalEdge, type RunLifecycle, type SteerTarget, type TurnBinding } from './run-lifecycle.js';
import { accepted, advance, type RunEvent } from './run-machine.js';

const turn: TurnBinding = { nativeSessionId: 'chat', turnId: 'turn-1' };
const target: SteerTarget = { nativeSessionId: 'chat', turnId: 'turn-0' };
const at = 1_000;

const EVENTS: RunEvent[] = [
  { type: 'held_for_stop' }, { type: 'follows_stop' }, { type: 'hold_lifted' }, { type: 'unblocked' },
  { type: 'taken' }, { type: 'step', step: 'resuming' }, { type: 'step', step: 'awaiting_boundary' },
  { type: 'refused', at, reason: 'cli_busy' }, { type: 'deferred' }, { type: 'returned' },
  { type: 'fenced', at }, { type: 'fenced', at, target, releaseProofRequired: true },
  { type: 'submitted', at }, { type: 'command_settled', at },
  { type: 'receipt', via: 'echo', at, nativeMessageId: 'message-1', turn },
  { type: 'receipt', via: 'provider', at, nativeMessageId: 'message-1', targetOpen: true },
  { type: 'receipt', via: 'echo', at, nativeMessageId: 'message-2' },
  { type: 'unconfirmed', cause: 'no_receipt' }, { type: 'unconfirmed', cause: 'runtime_exit' }, { type: 'unconfirmed', cause: 'server_restart' },
  { type: 'released', at: '2026-12-10T00:00:00.000Z', proof: 'user' }, { type: 'released', at: '2026-12-10T00:00:00.000Z', proof: 'later_turn' }, { type: 'released', at: '2026-12-10T00:00:00.000Z', proof: 'runtime_ended' },
  { type: 'withdrawn' }, { type: 'dismissed' }, { type: 'replaced_by_steer' }, { type: 'not_sent', restorable: true }, { type: 'rejected' },
  { type: 'fell_back' }, { type: 'proven_empty' }, { type: 'started_own_turn', at, nativeMessageId: 'message-3', turn }, { type: 'steer_unproven', target }, { type: 'received_as_steer', at, nativeMessageId: 'message-4', target, targetOpen: true },
  { type: 'target_ended' }, { type: 'target_reopened' }, { type: 'target_stopped', at: '2026-12-10T00:00:00.000Z' }, { type: 'target_stopped', at: '2026-12-10T00:00:00.000Z', runtimeEnded: true },
  { type: 'turn_bound', turn }, { type: 'continued', turnId: 'turn-2' }, { type: 'busy', at }, { type: 'first_output', at },
  { type: 'ended', outcome: 'completed', at }, { type: 'ended', outcome: 'failed', at, error: 'boom' }, { type: 'ended', outcome: 'cancelled', at },
  { type: 'guessed', by: 'idle', at }, { type: 'guessed', by: 'superseded', at }, { type: 'guessed', by: 'continued', at }, { type: 'guessed', by: 'runtime_exit', at },
  { type: 'reopened' }, { type: 'stopped', at }, { type: 'stop_unconfirmed' }, { type: 'stop_abandoned' }, { type: 'runtime_lost' },
];

const executionOf = (lifecycle: RunLifecycle) => lifecycle.role === 'message' && 'execution' in lifecycle ? lifecycle.execution : undefined;
const written = (lifecycle: RunLifecycle) => !['queued', 'preparing', 'aborted'].includes(lifecycle.ingress.kind);

type Path = Array<{ event?: RunEvent; state: RunLifecycle }>;

/** Runs a schedule from acceptance and returns every state the run passed through. */
function walk(start: RunLifecycle, schedule: readonly RunEvent[]): Path {
  const path: Path = [{ state: start }];
  for (const event of schedule) {
    const next = advance(path.at(-1)!.state, event);
    if (next) path.push({ event, state: next });
  }
  return path;
}

/** Each pick chooses among the events that apply where the run stands, so a schedule goes deep instead of mostly missing. */
function explore(start: RunLifecycle, picks: readonly number[]): Path {
  const path: Path = [{ state: start }];
  for (const pick of picks) {
    const state = path.at(-1)!.state;
    const moves = EVENTS.flatMap(event => { const next = advance(state, event); return next ? [{ event, state: next }] : []; });
    if (!moves.length) break;
    path.push(moves[pick % moves.length]!);
  }
  return path;
}

const schedules = fc.array(fc.nat(1000), { maxLength: 30 });
const starts = fc.constantFrom<RunLifecycle>(accepted('message'), accepted('steer', target));
const runs = Number(process.env.RIFFET_PROPERTY_RUNS ?? 2000);

describe('run machine', () => {
  it('only makes transitions the lifecycle allows', () => {
    fc.assert(fc.property(starts, schedules, (start, schedule) => {
      const path = explore(start, schedule);
      for (let index = 1; index < path.length; index++) {
        expect(illegalEdge(path[index - 1]!.state, path[index]!.state), JSON.stringify(path.slice(index - 1, index + 1))).toBeUndefined();
      }
    }), { numRuns: runs });
  });

  it('keeps a received input received, a released one unrun, and a stop final', () => {
    fc.assert(fc.property(starts, schedules, (start, schedule) => {
      const path = explore(start, schedule);
      for (let index = 1; index < path.length; index++) {
        const before = path[index - 1]!.state, after = path[index]!.state, context = JSON.stringify(path.slice(index - 1, index + 1));
        const was = executionOf(before), is = executionOf(after);
        // I2: a receipt is never taken back, and the message it names never changes.
        if (before.ingress.kind === 'delivered') {
          expect(after.ingress.kind, context).toBe('delivered');
          const id = before.ingress.receipt.nativeMessageId;
          if (id && after.ingress.kind === 'delivered') expect(after.ingress.receipt.nativeMessageId, context).toBe(id);
        }
        // I3: let go on anything but its own turn's outcome, it is never run or watched again.
        if (before.ingress.kind === 'unconfirmed_released' && before.ingress.proof !== 'turn_settled') {
          expect(['running', 'unresolved'], context).not.toContain(is?.kind);
        }
        if (was?.kind === 'settled' && was.finality === 'inferred' && was.by === 'released') expect(['running', 'unresolved'], context).not.toContain(is?.kind);
        // I4: once written it never waits in the queue again, unless it was a steer the driver proved it never took.
        if (written(before) && !written(after) && after.ingress.kind !== 'aborted') {
          expect(before.role === 'steer' && before.releaseProofRequired === true && before.ingress.kind === 'unconfirmed_blocking', context).toBe(true);
        }
        // I5: what the user settled stays as the user settled it.
        if (was?.kind === 'settled' && was.finality === 'authoritative' && was.by !== 'provider') expect(is, context).toMatchObject({ kind: 'settled', by: was.by, outcome: was.outcome });
        // Only an input that was written has a turn.
        if (is) expect(written(after), context).toBe(true);
      }
    }), { numRuns: runs });
  });

  it('follows a message from the queue to its turn, and what a stop or a late echo make of it', () => {
    const through = (...schedule: RunEvent[]) => walk(accepted('message'), schedule).at(-1)!.state;
    const sent: RunEvent[] = [{ type: 'taken' }, { type: 'fenced', at }, { type: 'submitted', at }];
    const echo: RunEvent = { type: 'receipt', via: 'echo', at, nativeMessageId: 'message-1', turn };
    expect(through(...sent, echo, { type: 'ended', outcome: 'completed', at })).toMatchObject({
      ingress: { kind: 'delivered', receipt: { via: 'echo', nativeMessageId: 'message-1' } }, execution: { kind: 'settled', by: 'provider', outcome: 'completed', turn },
    });
    // The turn's end is the receipt of an input whose echo never came; the echo, when it comes, names the message.
    expect(through(...sent, { type: 'ended', outcome: 'cancelled', at }, echo)).toMatchObject({
      ingress: { kind: 'delivered', receipt: { via: 'echo', nativeMessageId: 'message-1' } }, execution: { kind: 'settled', by: 'provider', outcome: 'cancelled' },
    });
    // Stopped before its echo: settled by the stop, which let go of nothing the queue held, so the echo is not late;
    // it does not undo the stop either.
    const stoppedThenEcho = through(...sent, { type: 'stopped', at }, echo);
    expect(stoppedThenEcho).toMatchObject({ ingress: { kind: 'delivered' }, execution: { kind: 'settled', by: 'user_stop' } });
    expect(stoppedThenEcho?.ingress.kind === 'delivered' && stoppedThenEcho.ingress.receipt.late).toBeFalsy();
    // No receipt in time, released by the user, then the echo: delivered, and never taken up as running.
    expect(through(...sent, { type: 'unconfirmed', cause: 'no_receipt' }, { type: 'released', at: '2026-12-10T00:00:00.000Z', proof: 'user' }, echo, { type: 'reopened' })).toMatchObject({
      ingress: { kind: 'delivered', receipt: { late: true } }, execution: { kind: 'settled', by: 'released' },
    });
    // A stop nobody confirmed leaves the turn watched as running, until its end, a confirmed stop, or the user lets it go.
    expect(through(...sent, echo, { type: 'stop_unconfirmed' })).toMatchObject({ execution: { kind: 'running', stopUnconfirmed: true } });
    expect(through(...sent, echo, { type: 'stop_unconfirmed' }, { type: 'stopped', at })).toMatchObject({ execution: { kind: 'settled', by: 'user_stop' } });
    expect(through(...sent, echo, { type: 'stop_unconfirmed' }, { type: 'released', at: '2026-12-10T00:00:00.000Z', proof: 'user' }))
      .toMatchObject({ execution: { kind: 'settled', finality: 'inferred', by: 'released' } });
    // Given up on, it is no longer watched: it holds the conversation until it is confirmed, heard of, or let go, and is not reopened.
    expect(through(...sent, echo, { type: 'stop_abandoned' }, { type: 'reopened' })).toMatchObject({ execution: { kind: 'unresolved', cause: 'stop_unconfirmed' } });
    expect(through(...sent, echo, { type: 'stop_unconfirmed' }, { type: 'stop_abandoned' })).toMatchObject({ execution: { kind: 'unresolved', cause: 'stop_unconfirmed' } });
    // Nor does a guess end it; only a confirmed stop, the real outcome or the user's release does.
    expect(through(...sent, echo, { type: 'stop_abandoned' }, { type: 'guessed', by: 'idle', at })).toMatchObject({ execution: { kind: 'unresolved', cause: 'stop_unconfirmed' } });
    // Let go by the user, it stays let go: its turn's end is still recorded, and nothing runs it again (I3 over several steps).
    const letGo: RunEvent[] = [...sent, echo, { type: 'stop_abandoned' }, { type: 'released', at: '2026-12-10T00:00:00.000Z', proof: 'user' }];
    expect(through(...letGo, { type: 'ended', outcome: 'cancelled', at }, { type: 'reopened' })).toMatchObject({
      ingress: { kind: 'delivered', releasedAt: '2026-12-10T00:00:00.000Z' }, execution: { kind: 'settled', by: 'provider', outcome: 'cancelled' },
    });
    expect(through(...sent, { type: 'unconfirmed', cause: 'no_receipt' }, { type: 'released', at: '2026-12-10T00:00:00.000Z', proof: 'user' }, echo,
      { type: 'ended', outcome: 'cancelled', at }, { type: 'reopened' })).toMatchObject({ execution: { kind: 'settled', by: 'provider', outcome: 'cancelled' } });
    // Refused by a busy CLI, it goes back to the lane it came from.
    expect(walk(accepted('message'), [{ type: 'follows_stop' }, { type: 'taken' }, { type: 'refused', at, reason: 'cli_busy' }]).at(-1)!.state)
      .toEqual({ role: 'message', ingress: { kind: 'queued', lane: 'stop_followup', refused: { since: at, reason: 'cli_busy' } } });
  });

  it('follows a steer into its turn, back to the queue as a message, or out with a stopped turn', () => {
    const through = (...schedule: RunEvent[]) => walk(accepted('steer', target), schedule).at(-1)!.state;
    const receipt: RunEvent = { type: 'receipt', via: 'provider', at, nativeMessageId: 'message-1', targetOpen: true };
    expect(through({ type: 'taken' }, { type: 'fenced', at }, { type: 'submitted', at }, receipt, { type: 'target_ended' }))
      .toMatchObject({ role: 'steer', ingress: { kind: 'delivered' }, target: { turnId: 'turn-0' } });
    expect(through({ type: 'taken' }, { type: 'fell_back' })).toEqual({ role: 'message', sentOn: true, ingress: { kind: 'queued', lane: 'steer_fallback' } });
    // Written behind a fence the driver must clear: it holds through a stop, and only proof it took nothing requeues it.
    const fenced: RunEvent[] = [{ type: 'taken' }, { type: 'fenced', at, releaseProofRequired: true }, { type: 'submitted', at }];
    expect(through(...fenced, { type: 'fell_back' })).toMatchObject({ role: 'steer', ingress: { kind: 'fenced' } });
    expect(through(...fenced, { type: 'target_stopped', at: '2026-12-10T00:00:00.000Z' })).toMatchObject({ role: 'steer', ingress: { kind: 'unconfirmed_blocking', cause: 'target_stopped' } });
    expect(through(...fenced, { type: 'unconfirmed', cause: 'no_receipt' }, { type: 'fell_back' })).toMatchObject({ role: 'steer', ingress: { kind: 'unconfirmed_blocking' } });
    expect(through(...fenced, { type: 'unconfirmed', cause: 'no_receipt' }, { type: 'proven_empty' })).toEqual({ role: 'message', sentOn: true, releaseProofRequired: true, ingress: { kind: 'queued', lane: 'steer_fallback' } });
    expect(through({ type: 'taken' }, { type: 'fenced', at }, { type: 'target_stopped', at: '2026-12-10T00:00:00.000Z' }))
      .toMatchObject({ role: 'steer', ingress: { kind: 'unconfirmed_released', cause: 'target_stopped', proof: 'target_turn_ended' } });
  });
});
