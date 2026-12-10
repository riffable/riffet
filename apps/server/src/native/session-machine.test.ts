import fc from 'fast-check';
import { describe, it } from 'vitest';
import type { NativeRunDetails, NativeStatus, NativeWorkbenchEvent, Run } from '../../../../packages/contracts/src/index.js';
import type { IdentifiedSession } from '../session-identity.js';
import {
  bucketOfRun, lifecycleOf, shapeOf, type RunLifecycle,
} from '../store/run-lifecycle.js';
import type { RunEvent } from '../store/run-machine.js';
import { annotatedRun, stepRun, type StepContext } from '../store/run-step.js';
import { reduce, type ActorMemory, type Clock, type DurableView, type Effect, type MachineEvent, type MachineState } from './session-machine.js';

/*
 * The session-level core (`session-machine.ts#reduce`) under arbitrary observations, over an in-memory store that
 * applies its effects through the same pure step the store writes with (`store/run-step.ts`), and checks each effect
 * against what the core expected of it. A conversation holds three messages that
 * are written one at a time, as the dispatcher writes them (the next only once nothing written still holds the queue).
 * The schedule interleaves what the CLI says (echoes, receipts, turn ends, re-opened and continued turns, output, statuses
 * naming turns right or wrong), the clock, and what the user and the dispatcher do (a stop, a lost receipt, a release).
 * After every step the invariants of docs/TURN-LIFECYCLE.md §12.5 that this level can observe are checked:
 *   I1 at most one message is running or unresolved,
 *   I2 a received input stays received and keeps its message id,
 *   I3 a released input never runs again,
 *   I5 a user's stop is never undone,
 * and that every transition the core asked for is one the lifecycle knows (`illegalEdge`) and is one the run takes.
 *
 * RIFFET_PROPERTY_RUNS=5000 RIFFET_PROPERTY_SEED=<n> looks for more; RIFFET_PROPERTY_PATH replays a reported path.
 */

const COUNT = 3;
const SESSION_ID = 's1';
const CHAT = 'chat';
const IN_EXECUTION = new Set(['running', 'unresolved']);

const commandOf = (run: number) => `cmd-${run}`;
const idOf = (run: number) => `run-${run}`;
const messageOf = (run: number) => `msg-${run}`;
const turnOf = (run: number, variant: number) => `turn-${run}${'abc'[variant]}`;

type Spec = { kind: 'echo' | 'receipt' | 'completed' | 'failed' | 'cancelled' | 'dropped' | 'reopened' | 'continued' | 'output'; run: number; variant: number; other: number; tagged: boolean; revision: number };
type Action =
  | { kind: 'batch'; events: Spec[] }
  | { kind: 'status'; phase: NativeStatus['phase']; turn?: { run: number; variant: number } }
  | { kind: 'tick'; ms: number }
  | { kind: 'write' }
  | { kind: 'lose'; run: number }
  | { kind: 'check'; run: number }
  | { kind: 'release'; run: number }
  | { kind: 'stop'; run: number }
  | { kind: 'interrupt'; on: boolean };

class Model {
  readonly runs = new Map<string, Run>();
  readonly violations: string[] = [];
  t = 1_000_000;
  seq = 0;

  constructor() {
    for (let run = 0; run < COUNT; run++) {
      const stamp = new Date(this.t).toISOString();
      this.runs.set(idOf(run), {
        id: idOf(run), sessionId: SESSION_ID, commandId: commandOf(run), prompt: `message ${run}`, state: 'queued', createdAt: stamp, updatedAt: stamp,
        native: { input: { text: `message ${run}` }, config: { model: 'sim', mode: 'agent' }, fingerprint: String(run), delivery: 'queued', attempt: 0, backendId: 'sim', nativeSessionId: CHAT, configRevision: 0 },
      } as unknown as Run);
    }
  }

  readonly clock: Clock = { now: () => this.t, elapsedSince: (at, now = this.t) => now - at };
  private readonly session = { id: SESSION_ID, kind: 'native', backendId: 'sim', nativeSessionId: CHAT, projectId: 'p' } as unknown as IdentifiedSession;

  view(): DurableView {
    const all = () => [...this.runs.values()];
    const own = (run: Run) => run.sessionId === SESSION_ID;
    return {
      sessionId: SESSION_ID,
      idleReconcileMs: 60_000,
      getSession: () => this.session,
      hasDriverSend: () => false,
      providerStatus: () => ({ phase: 'idle' }),
      getRun: id => { const run = this.runs.get(id); if (!run) throw new Error(`no run ${id}`); return run; },
      findRunByCommand: (_session, commandId) => all().find(run => run.commandId === commandId),
      findRunByNativeMessage: (_session, nativeMessageId) => all().findLast(run => run.native?.nativeMessageId === nativeMessageId),
      findRunsByNativeTurn: (_session, chat, turn) => all().filter(run => run.native?.nativeSessionId === chat && run.native.nativeTurnId === turn),
      listActiveRuns: () => all().filter(run => own(run) && bucketOfRun(run) === 'active'),
      listReconcilableRuns: () => all().filter(run => own(run) && bucketOfRun(run) === 'reconcilable'),
      listRecentNativeRuns: (_session, limit) => all().reverse().slice(0, limit),
      runOrder: () => [...this.runs.keys()],
      terminal: () => undefined,
      stopReceipts: () => [],
      lifecycleModelSince: () => undefined,
      traits: () => ({}),
    };
  }

  private get stepContext(): StepContext {
    return { now: new Date(this.t).toISOString(), session: () => this.session, modelSince: () => undefined };
  }

  /** `Store.applyRunEvent` over the shared step: the event applies or it does not, and the edge it makes is checked. */
  event(runId: string, event: RunEvent, native: Partial<NativeRunDetails> = {}, patch: Partial<Run> = {}): Run | undefined {
    const current = this.runs.get(runId)!;
    const step = stepRun(current, event, native, patch, this.stepContext);
    if (!step) return undefined;
    if (step.illegal) { this.violations.push(`${runId} ${event.type}: ${step.illegal}`); return undefined; }
    this.runs.set(runId, step.run);
    return step.run;
  }

  /** `Store.annotateNativeRun`. */
  annotate(runId: string, native: Partial<NativeRunDetails>, patch: Partial<Run> = {}): boolean {
    const result = annotatedRun(this.runs.get(runId)!, native, patch, this.stepContext);
    if (!result) return false;
    if ('refused' in result) { this.violations.push(`${runId} annotate: "${result.refused.before}" -> "${result.refused.after}"`); return false; }
    this.runs.set(runId, result.run);
    return true;
  }

  /** What the shell does with the core's effects, and what the core expected of each. */
  apply(effects: readonly Effect[]): void {
    const expected = (what: string, expect: unknown, actual: unknown) => { if (expect !== actual) this.violations.push(`${what}: expected ${String(expect)}, the store made ${String(actual)}`); };
    for (const effect of effects) {
      if (effect.type === 'run_event') {
        const run = this.event(effect.runId, effect.event, effect.native, effect.run);
        if (!this.violations.length) expected(`${effect.runId} ${effect.event.type}`, effect.expect, run && shapeOf(lifecycleOf(run)!));
      } else if (effect.type === 'annotate') {
        const applied = this.annotate(effect.runId, effect.native, effect.run);
        if (!this.violations.length) expected(`${effect.runId} annotate`, effect.expect, applied ? 'applied' : 'refused');
      }
    }
  }

  /** What the dispatcher does to write the next message: only once nothing written still holds the queue. */
  write(): void {
    const runs = [...this.runs.values()];
    const next = runs.find(run => run.native?.delivery === 'queued');
    if (!next || runs.some(run => run.native?.delivery !== 'queued' && bucketOfRun(run) === 'active')) return;
    this.t += 1;
    this.event(next.id, { type: 'taken' }, { delivery: 'preparing', stage: 'runtime', attempt: 1, timings: { prepareAt: this.t } });
    this.t += 1;
    this.event(next.id, { type: 'fenced', at: this.t }, { delivery: 'dispatching', stage: 'input', baselineSequence: this.seq, timings: { prepareAt: this.t - 1, dispatchAt: this.t } });
    this.t += 1;
    this.event(next.id, { type: 'submitted', at: this.t }, { delivery: 'input_sent', stage: 'confirmation', timings: { ...this.runs.get(next.id)!.native!.timings, inputSentAt: this.t } });
  }

  workbenchEvent(type: string, nativeTurnId: string | undefined, data: Record<string, unknown>, nativeId = `e-${this.seq + 1}`): NativeWorkbenchEvent {
    return { id: `ev-${++this.seq}`, sessionId: SESSION_ID, sequence: this.seq, type, nativeId, ...(nativeTurnId ? { nativeTurnId } : {}), data } as unknown as NativeWorkbenchEvent;
  }

  /**
   * A CLI runs one turn at a time, and a driver that retracts or revises an earlier turn's end (`native_turn_reopened`, or an
   * outcome with a higher revision than the guess it replaces) says that turn runs again: the core takes the driver's word,
   * so a later message already written is a schedule no driver produces.
   * (A continuation or a status naming the turn is another matter: `overtaken` holds those, and they are generated freely.)
   */
  private retractsBehindALaterMessage(spec: Spec): boolean {
    return (spec.kind === 'reopened' || spec.revision > 1 && ['completed', 'failed', 'cancelled', 'dropped'].includes(spec.kind)) && [...this.runs.values()].some((run, index) => index > spec.run && run.native?.delivery !== 'queued');
  }

  eventOf(source: Spec): NativeWorkbenchEvent {
    const spec = this.retractsBehindALaterMessage(source) ? { ...source, kind: 'output' as const } : source;
    const turn = turnOf(spec.run, spec.variant);
    const base = { nativeSessionId: CHAT, ...(spec.tagged ? { commandId: commandOf(spec.run) } : {}) };
    switch (spec.kind) {
      case 'echo': return this.workbenchEvent('user_message_chunk', turn, { ...base, content: { text: `message ${spec.run}` } }, messageOf(spec.run));
      case 'receipt': return this.workbenchEvent('native_input_receipt', turn, { ...base, commandId: commandOf(spec.run) }, messageOf(spec.run));
      case 'completed': return this.workbenchEvent('run_completed', turn, { ...base, outcomeRevision: spec.revision });
      case 'failed': return this.workbenchEvent('run_failed', turn, { ...base, outcomeRevision: spec.revision, error: 'failed' });
      case 'cancelled': return this.workbenchEvent('run_cancelled', turn, { ...base, outcomeRevision: spec.revision, reason: 'cancelled' });
      case 'dropped': return this.workbenchEvent('run_cancelled', turn, { ...base, outcomeRevision: spec.revision, turnEndStatus: 'interrupted' });
      case 'reopened': return this.workbenchEvent('native_turn_reopened', turn, { ...base, outcomeRevision: spec.revision + 1 });
      case 'continued': return this.workbenchEvent('native_turn_continued', turnOf(spec.run, spec.other), { nativeSessionId: CHAT, previousTurnId: turn });
      case 'output': return this.workbenchEvent('agent_message_chunk', turn, { nativeSessionId: CHAT });
    }
  }
}

const spec: fc.Arbitrary<Spec> = fc.record({
  kind: fc.constantFrom('echo', 'receipt', 'completed', 'failed', 'cancelled', 'dropped', 'reopened', 'continued', 'output'),
  run: fc.constantFrom(0, 0, 0, 1, 1, 2),
  variant: fc.constantFrom(0, 0, 0, 1, 2),
  other: fc.integer({ min: 0, max: 2 }),
  tagged: fc.boolean(),
  revision: fc.integer({ min: 1, max: 3 }),
});
const runIndex = fc.constantFrom(0, 0, 0, 1, 1, 2);
const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 6, arbitrary: fc.array(spec, { minLength: 1, maxLength: 3 }).map((events): Action => ({ kind: 'batch', events })) },
  { weight: 4, arbitrary: fc.record({
    kind: fc.constant('status' as const),
    phase: fc.constantFrom<NativeStatus['phase']>('busy', 'idle', 'attention', 'offline'),
    turn: fc.option(fc.record({ run: runIndex, variant: fc.integer({ min: 0, max: 2 }) }), { nil: undefined }),
  }) },
  { weight: 2, arbitrary: fc.constantFrom(1_000, 30_000, 70_000).map((ms): Action => ({ kind: 'tick', ms })) },
  { weight: 4, arbitrary: fc.constant<Action>({ kind: 'write' }) },
  { weight: 1, arbitrary: runIndex.map((run): Action => ({ kind: 'lose', run })) },
  { weight: 2, arbitrary: runIndex.map((run): Action => ({ kind: 'check', run })) },
  { weight: 1, arbitrary: runIndex.map((run): Action => ({ kind: 'release', run })) },
  { weight: 1, arbitrary: runIndex.map((run): Action => ({ kind: 'stop', run })) },
  { weight: 1, arbitrary: fc.boolean().map((on): Action => ({ kind: 'interrupt', on })) },
);

const written = (lifecycle: RunLifecycle) => !['queued', 'preparing', 'aborted'].includes(lifecycle.ingress.kind);
const executionOf = (lifecycle: RunLifecycle) => lifecycle.role === 'message' && 'execution' in lifecycle ? lifecycle.execution : undefined;
const userSettled = (lifecycle: RunLifecycle) => {
  const execution = executionOf(lifecycle);
  return execution?.kind === 'settled' && execution.finality === 'authoritative' && execution.by !== 'provider' ? execution : undefined;
};

function run(actions: readonly Action[]): void {
  const model = new Model();
  let memory: ActorMemory = {
    idleSince: new Map(), pendingSteerOutcomes: new Map(), pendingTurnOutcomes: new Map(), turnOutcomeRevisions: new Map(),
    heardEnds: new Set(), continuedTurns: new Map(), interrupting: false, stopTargets: new Set(),
  };
  const everReleased = new Set<string>();
  model.write();
  const snapshot = () => new Map([...model.runs].map(([id, item]) => [id, lifecycleOf(item)!]));
  const fail = (step: number, action: Action, message: string): never => {
    throw new Error(`step ${step} ${JSON.stringify(action)}: ${message}\n${[...model.runs.values()].map(item => `  ${item.id}: ${shapeOf(lifecycleOf(item)!)} (${item.native!.delivery}/${item.native!.stage ?? ''}/${item.state})`).join('\n')}`);
  };
  actions.forEach((item, step) => {
    const before = snapshot();
    model.t += 1;
    // The dispatcher writes nothing while a stop is in progress.
    if (item.kind === 'write') { if (!memory.interrupting) model.write(); }
    else if (item.kind === 'tick') model.t += item.ms;
    else if (item.kind === 'lose') {
      model.event(idOf(item.run), { type: 'unconfirmed', cause: 'no_receipt' }, { delivery: 'uncertain', stage: 'confirmation' }, { state: 'interrupted', error: 'unconfirmed' });
    } else if (item.kind === 'release') {
      const at = new Date(model.t).toISOString();
      model.event(idOf(item.run), { type: 'released', at, proof: 'user' }, { queueReleasedAt: at });
    } else if (item.kind === 'stop') {
      model.event(idOf(item.run), { type: 'stopped', at: model.t }, { delivery: 'cancelled', stage: 'interrupted', timings: { ...model.runs.get(idOf(item.run))!.native!.timings, interruptedAt: model.t } }, { state: 'interrupted', error: 'stopped' });
    } else if (item.kind === 'interrupt') {
      // A stop sets out to end the runs that run when it begins.
      const targets = [...before].filter(([, lifecycle]) => IN_EXECUTION.has(executionOf(lifecycle)?.kind ?? '')).map(([id]) => id);
      memory = { ...memory, interrupting: item.on, stopTargets: new Set(item.on ? targets : []) };
    } else {
      const event: MachineEvent = item.kind === 'check'
        ? { type: 'delivery_check', run: model.runs.get(idOf(item.run))!, at: model.t, confirmationMs: 30_000 }
        : item.kind === 'batch'
        ? { type: 'events', events: item.events.map(spec => model.eventOf(spec)) }
        : { type: 'status', status: { phase: item.phase, ...(item.turn ? { activeTurn: { nativeSessionId: CHAT, turnId: turnOf(item.turn.run, item.turn.variant) } } : {}) } as NativeStatus };
      const state: MachineState = { durable: model.view(), memory };
      const result = reduce(state, event, model.clock);
      if (result.failure) throw result.failure.error;
      memory = result.state.memory;
      model.apply(result.effects);
    }
    if (model.violations.length) fail(step, item, `transition refused: ${model.violations.join('; ')}`);

    const after = snapshot();
    const executing = [...after].filter(([, lifecycle]) => lifecycle.role === 'message' && IN_EXECUTION.has(executionOf(lifecycle)?.kind ?? ''));
    if (executing.length > 1) fail(step, item, `I1: ${executing.map(([id]) => id).join(', ')} are in execution at once`);
    for (const [id, now] of after) {
      const was = before.get(id)!;
      if (was.ingress.kind === 'delivered') {
        if (now.ingress.kind !== 'delivered') fail(step, item, `I2: ${id} was received and is ${now.ingress.kind}`);
        else if (was.ingress.receipt.nativeMessageId && now.ingress.receipt.nativeMessageId !== was.ingress.receipt.nativeMessageId) fail(step, item, `I2: ${id} changed its message id`);
      }
      if (now.ingress.kind === 'unconfirmed_released' && now.ingress.proof !== 'turn_settled') everReleased.add(id);
      if (everReleased.has(id) && IN_EXECUTION.has(executionOf(now)?.kind ?? '') && !IN_EXECUTION.has(executionOf(was)?.kind ?? '')) fail(step, item, `I3: released ${id} runs again`);
      const settled = userSettled(was), nowSettled = userSettled(now);
      if (settled && (!nowSettled || nowSettled.by !== settled.by || nowSettled.outcome !== settled.outcome)) fail(step, item, `I5: ${id} was settled by ${settled.by} and is now ${shapeOf(now)}`);
      if (executionOf(now) && !written(now)) fail(step, item, `${id} has a turn and was never written`);
    }
  });
}

describe('session machine', () => {
  it('keeps the run invariants under arbitrary observations', () => {
    const seed = process.env.RIFFET_PROPERTY_SEED === undefined ? undefined : Number(process.env.RIFFET_PROPERTY_SEED);
    fc.assert(fc.property(fc.array(action, { minLength: 10, maxLength: 60, size: 'max' }), actions => { run(actions); }), {
      numRuns: Number(process.env.RIFFET_PROPERTY_RUNS ?? 1000),
      ...(seed === undefined ? {} : { seed }),
      ...(process.env.RIFFET_PROPERTY_PATH ? { path: process.env.RIFFET_PROPERTY_PATH } : {}),
    });
  });
});
