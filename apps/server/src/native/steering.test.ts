import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NativeStatus, NativeWorkbenchEvent, Run, Session } from '../../../../packages/contracts/src/index.js';
import type { NativeBackendTraits, NativeDispatchBinding } from '../backends/types.js';
import { CODEX_TRAITS } from '../backends/codex/index.js';
import { CLAUDE_TRAITS } from '../backends/claude/index.js';
import { AppError } from '../errors.js';
import { SessionCommands } from '../orchestration/session-commands.js';
import { registerNativeRoutes } from '../routes/native.js';
import type { NativeMessageBody, RouteDeps } from '../routes/deps.js';
import { StatsLedger } from '../stats/ledger.js';
import { Store } from '../store.js';
import { NativeDispatcher, type DispatchObservation } from './dispatch.js';
import { readStopReceipt } from './stop-receipt.js';
import { seedNativeRun } from '../store/testing.js';

/** The traits the Cursor plugin declares (`plugins/riffet/cursor/backend.ts`): the dispatcher reads traits, never a backend id. */
const CURSOR_TRAITS: NativeBackendTraits = { settlesSlashOnSubmit: true, untaggedEcho: true, ownsSessionObservation: true, resumesByNativeId: true, terminalName: 'Cursor' };

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const input = (text: string) => ({ text, attachmentIds: [], context: [] });
const config = { mode: 'agent', model: 'original-model' };

function harness(options: { idleReconcileMs?: number; confirmationMs?: number } = {}) {
  const store = new Store(':memory:');
  cleanups.push(() => store.close());
  const project = store.createProject('/tmp/riffet-steering-test', 'steering');
  const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex', nativeSessionId: 'thread-1', mode: 'agent' });
  const target = { nativeSessionId: 'thread-1', turnId: 'turn-1' };
  const owner = store.acceptNativeRun(session.id, 'original', input('original task'), config);
  seedNativeRun(store, owner.id, ['queued'], { delivery: 'observed', nativeTurnId: target.turnId, nativeMessageId: 'original-user', timings: { busyAt: Date.now() - 1000, firstOutputAt: Date.now() - 500 } }, { state: 'running' });
  let listener: ((message: DispatchObservation) => void) | undefined;
  let corrections: ((sessionId: string, message: DispatchObservation) => void) | undefined;
  const events: NativeWorkbenchEvent[] = [];
  let status: NativeStatus = { phase: 'busy', activeTurn: { ...target, ownerRunId: owner.id } };
  let mode: 'echo' | 'silent' | 'reject' | 'unknown' | 'expire' | 'deferred' | 'terminal' = 'echo';
  const deferredFences = new Map<string, () => void>();
  let supported = true, missingAttachment = false;
  const emit = (event: NativeWorkbenchEvent) => {
    events.push(event);
    if (listener) listener({ type: 'events', events: [event] });
    else if (['run_completed', 'run_failed', 'run_cancelled'].includes(event.type)
      || (event.type === 'user_message_chunk' && typeof event.data.commandId === 'string')) {
      corrections?.(session.id, { type: 'events', events: [event] });
    }
  };
  const user = (run: Run) => emit({ sequence: events.length + 1, sessionId: session.id, nativeId: `user:${run.commandId}`, nativeTurnId: target.turnId, runId: run.id,
    type: 'user_message_chunk', data: { commandId: run.commandId, content: { text: run.prompt } }, createdAt: new Date().toISOString() });
  const native = {
    assertAvailable: () => undefined,
    capabilities: async () => ({ supportsInterrupt: true, supportsTargetedStop: true }),
    traits: (backendId: string) => ({ codex: CODEX_TRAITS, cursor: CURSOR_TRAITS, claude: CLAUDE_TRAITS } as Record<string, object>)[backendId] ?? {},
    status: () => status,
    supportsSteer: vi.fn(async () => supported),
    subscribe: vi.fn((_id: string, fn: typeof listener) => { listener = fn; return () => { listener = undefined; }; }),
    subscribeCorrections: vi.fn((fn: typeof corrections) => { corrections = fn; return () => { corrections = undefined; }; }),
    snapshot: vi.fn(async () => ({ status, nativeSessionId: target.nativeSessionId, events: [...events] })),
    canReleaseInput: vi.fn(async () => false),
    withdrawUnconfirmedInput: vi.fn(async (_session: Session, _run: Run, _beforeWrite: () => void) => false),
    interrupt: vi.fn(async () => undefined),
    sendRun: vi.fn(async (_session: Session, _run: Run, _fence: (binding?: NativeDispatchBinding) => Run) => undefined),
    observeTranscripts: vi.fn(() => () => undefined),
    steerRun: vi.fn(async (_session: Session, run: Run, fence: (binding?: NativeDispatchBinding) => Run) => {
      const commit = () => fence({ backendId: 'codex', nativeSessionId: target.nativeSessionId, nativeTurnId: target.turnId, ownerRunId: owner.id, baselineSequence: events.length, renderedText: run.prompt, resolvedConfig: config,
        ...(mode === 'terminal' ? { nativeInputBoundary: 'test', inputReleaseProofRequired: true } : {}), });
      if (mode === 'deferred') { deferredFences.set(run.commandId, commit); return { deferred: true as const }; }
      if (mode === 'expire') status = { phase: 'idle' };
      commit();
      if (mode === 'terminal') return { submitted: true as const };
      if (mode === 'reject') throw new AppError('STEER_TARGET_CHANGED', 'turn ended', 409);
      if (mode === 'unknown') throw new Error('connection lost after write');
      if (mode === 'echo') user(run);
    }),
  };
  let tail = Promise.resolve();
  const runtime = {
    ensure: vi.fn(async () => undefined),
    withSession<T>(_id: string, operation: () => Promise<T> | T): Promise<T> {
      const next = tail.then(operation);
      tail = next.then(() => undefined, () => undefined);
      return next;
    },
  };
  const dispatch = new NativeDispatcher(store, native, runtime, {} as never, { intervalMs: 60_000, ...options });
  cleanups.push(() => dispatch.close());
  const app = Fastify();
  app.setErrorHandler<Error>((error, _request, reply) => reply.code(error instanceof AppError ? error.statusCode : 500).send({ error: { code: error instanceof AppError ? error.code : 'INTERNAL_ERROR', message: error.message } }));
  cleanups.push(() => app.close());
  const readNativeInput = vi.fn(async (body: NativeMessageBody, options?: { validateAttachments?: boolean }) => {
    if (missingAttachment && body.attachments?.length && options?.validateAttachments !== false) throw new AppError('ATTACHMENT_NOT_FOUND', 'removed', 404);
    return { text: body.text.trim(), attachmentIds: body.attachments?.map(item => item.id!) ?? [], context: body.context?.map(item => ({ path: item.path!, ...(item.line ? { line: item.line } : {}) })) ?? [] };
  });
  // These messages name no other conversation: references pass straight through.
  const contextReferences = { requireFeature: () => undefined, validateSources: () => undefined, prepare: async () => [], finishInterrupt: () => undefined, commit: <T>(_recipient: string, _prepared: unknown, action: (snapshots: never[]) => T) => action([]) };
  registerNativeRoutes(app, { store, dispatch, nativeBackends: native, sessionCommands: new SessionCommands(), readNativeInput, contextReferences } as unknown as RouteDeps);
  const submit = (commandId = 'steer-1', extra: object = {}) => app.inject({ method: 'POST', url: `/api/sessions/${session.id}/native/steer`, payload: { commandId, text: 'focus on login', target, ...extra } });
  const acceptSteer = (commandId: string) => store.acceptNativeRun(session.id, commandId, input('focus on login'), config, undefined, { target, ownerRunId: owner.id });
  const internal = (run: Run, type: string, data: Record<string, unknown> = {}) => emit({ sequence: events.length + 1, sessionId: session.id,
    nativeId: `${type}:${run.commandId}`, nativeTurnId: target.turnId, runId: run.id, type, data: { commandId: run.commandId, ...data }, createdAt: new Date().toISOString() });
  const claim = (run: Run, receipt = true) => {
    deferredFences.get(run.commandId)!(); deferredFences.delete(run.commandId);
    internal(run, 'native_input_submitted');
    if (receipt) internal(run, 'native_input_receipt', { receiptKind: 'hook_context', content: { text: run.prompt }, sourceNativeId: 'real-tool-result' });
  };
  const steerQueued = (source: Run, commandId = 'queued-steer', extra: object = {}) => app.inject({ method: 'POST', url: `/api/sessions/${session.id}/native/runs/${source.id}/steer`, payload: { commandId, target, ...extra } });
  const finish = (type = 'run_completed') => {
    for (const run of store.listRuns(session.id).filter(run => run.id === owner.id || run.native?.intent === 'steer')) {
      emit({ sequence: events.length + 1, nativeId: `end:${run.commandId}`, nativeTurnId: target.turnId, runId: owner.id, sessionId: session.id, type,
        data: { commandId: run.commandId, ...(type === 'run_failed' ? { error: 'tool failed' } : {}) }, createdAt: new Date().toISOString() });
    }
    status = { phase: 'idle' };
    listener?.({ type: 'status', status });
  };
  return { app, store, session, owner, target, native, runtime, dispatch, readNativeInput, submit, acceptSteer, finish, user, internal, claim, steerQueued, emit,
    hasListener: () => Boolean(listener),
    setMode: (next: typeof mode) => { mode = next; }, setStatus: (next: NativeStatus) => { status = next; listener?.({ type: 'status', status }); },
    setSupported: (next: boolean) => { supported = next; }, removeAttachment: () => { missingAttachment = true; } };
}

describe('native steering through HTTP and durable dispatch', () => {
  it('injects multiple distinct inputs into the active turn without starting or interrupting it', async () => {
    const h = harness();
    const queued = h.store.acceptNativeRun(h.session.id, 'next-task', input('next task'), config);
    const first = await h.submit(), second = await h.submit('steer-2');
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect(first.json()).toMatchObject({ state: 'running', native: { intent: 'steer', delivery: 'observed', nativeTurnId: 'turn-1', ownerRunId: h.owner.id } });
    expect(h.native.steerRun).toHaveBeenCalledTimes(2);
    expect(h.native.sendRun).not.toHaveBeenCalled();
    expect(h.native.interrupt).not.toHaveBeenCalled();
    expect(h.runtime.ensure).not.toHaveBeenCalled();
    expect(h.store.getRun(queued.id).native?.delivery).toBe('queued');
    h.setStatus({ phase: 'idle' });
    expect(h.store.getRun(h.owner.id).state).toBe('running');
    h.finish();
    expect(h.store.getRun(first.json<Run>().id).state).toBe('completed');
    expect(h.store.getRun(second.json<Run>().id).state).toBe('completed');
  });

  it('holds a steer while draining for a restart and sends it to its turn once the drain ends', async () => {
    const h = harness();
    h.dispatch.drain(true);
    const held = (await h.submit()).json<Run>();
    expect(held).toMatchObject({ state: 'queued', native: { intent: 'steer', delivery: 'queued' } });
    expect(h.native.steerRun).not.toHaveBeenCalled();
    expect(h.dispatch.restartability().restartable).toBe(true);
    h.dispatch.drain(false);
    await vi.waitFor(() => expect(h.store.getRun(held.id)).toMatchObject({ native: { intent: 'steer', delivery: 'observed', nativeTurnId: 'turn-1' } }));
    expect(h.native.steerRun).toHaveBeenCalledTimes(1);
  });

  it('returns one receipt for concurrent retries and still retrieves it after the target and attachment disappear', async () => {
    const h = harness();
    const extra = { attachments: [{ id: 'attachment-1' }] };
    const [a, b] = await Promise.all([h.submit('same-id', extra), h.submit('same-id', extra)]);
    expect(a.statusCode).toBe(202); expect(b.json<Run>().id).toBe(a.json<Run>().id);
    expect(h.native.steerRun).toHaveBeenCalledTimes(1);
    h.removeAttachment(); h.setStatus({ phase: 'idle' }); h.setSupported(false);
    expect((await h.submit('same-id', extra)).json<Run>().id).toBe(a.json<Run>().id);
    expect(h.readNativeInput).toHaveBeenLastCalledWith(expect.anything(), { validateAttachments: false });
    expect(h.native.steerRun).toHaveBeenCalledTimes(1);
  });

  it('rejects changed targets, configuration overrides, and reuse across ordinary send endpoints', async () => {
    const h = harness();
    const accepted = await h.submit();
    expect(accepted.statusCode).toBe(202);
    expect((await h.submit('steer-1', { target: { ...h.target, turnId: 'turn-2' } })).statusCode).toBe(409);
    expect((await h.submit('new', { expectedConfigRevision: 0 })).statusCode).toBe(400);
    const normal = await h.app.inject({ method: 'POST', url: `/api/sessions/${h.session.id}/native/send`, payload: { commandId: 'steer-1', text: 'focus on login' } });
    expect(normal.statusCode).toBe(409);
    expect(h.native.steerRun).toHaveBeenCalledTimes(1);
  });

  it('rechecks expiry at the write fence and sends what missed the turn once, as the next message', async () => {
    const h = harness(); h.setMode('expire');
    const response = await h.submit();
    expect(response.statusCode).toBe(202);
    const run = response.json<Run>();
    expect(run).toMatchObject({ state: 'queued', native: { delivery: 'queued', stage: 'steer_fallback' } });
    expect(run.native?.intent).toBeUndefined();
    // It waits for the turn it missed to close, then goes out once.
    h.dispatch.kick();
    expect(h.native.sendRun).not.toHaveBeenCalled();
    h.finish();
    h.dispatch.kick();
    await vi.waitFor(() => expect(h.native.sendRun).toHaveBeenCalledTimes(1));
    expect(h.native.sendRun).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: run.id }), expect.any(Function), undefined);
    h.dispatch.kick();
    expect(h.native.sendRun).toHaveBeenCalledTimes(1);
    expect(h.native.steerRun).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a definite provider rejection from a lost result and never retries a fenced input', async () => {
    const h = harness(); h.setMode('reject');
    expect((await h.submit('rejected')).json()).toMatchObject({ state: 'failed', native: { delivery: 'failed' } });
    h.setMode('unknown');
    const unknown = (await h.submit('unknown')).json<Run>();
    expect(unknown).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain' } });
    expect((await h.submit('unknown')).json<Run>().id).toBe(unknown.id);
    h.dispatch.kick();
    expect(h.native.steerRun).toHaveBeenCalledTimes(2);
    expect(h.native.sendRun).not.toHaveBeenCalled();
  });

  it('keeps an uncertain stopped input interrupted when its native receipt arrives late', async () => {
    const mode = 'unknown';
    const h = harness(); h.setMode(mode);
    const run = (await h.submit()).json<Run>();
    await h.dispatch.interrupt(h.session.id);
    expect(h.store.getRun(h.owner.id).state).toBe('interrupted');
    expect(h.store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain', stage: 'steer_stopped', queueReleasedAt: expect.any(String) } });
    // Releasing the stopped steer drops the standing live watch so idle reclaim is not pinned,
    // while late journal receipts still settle the run through subscribeCorrections.
    expect(h.hasListener()).toBe(false);
    h.user(run);
    expect(h.store.getRun(run.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'cancelled', nativeMessageId: 'user:steer-1' } });
    h.finish('run_cancelled');
    expect(h.store.getRun(run.id).state).toBe('interrupted');
  });

  it('protects steering from old queue and resolve actions while allowing pre-write cancellation', async () => {
    const h = harness(); const pending = h.acceptSteer('pending');
    const sendNow = await h.app.inject({ method: 'POST', url: `/api/sessions/${h.session.id}/native/runs/${pending.id}/send-now`, payload: { stop: { requestId: 'stop-pending', ...h.target } } });
    expect(sendNow.statusCode).toBe(409);
    expect(h.native.interrupt).not.toHaveBeenCalled();
    expect((await h.app.inject({ method: 'POST', url: `/api/sessions/${h.session.id}/native/runs/${pending.id}/cancel` })).statusCode).toBe(200);
    const unknown = h.acceptSteer('uncertain');
    seedNativeRun(h.store, unknown.id, ['queued'], { delivery: 'uncertain' }, { state: 'interrupted' });
    const resolve = (target?: object) => h.app.inject({ method: 'POST', url: `/api/sessions/${h.session.id}/native/runs/${unknown.id}/resolve`, payload: { outcome: 'discard', ...(target ? { target } : {}) } });
    expect((await resolve()).statusCode).toBe(409);
    expect((await resolve({ ...h.target, turnId: 'different' })).statusCode).toBe(409);
    expect((await resolve(h.target)).statusCode).toBe(409);
    expect(h.store.getRun(h.owner.id).state).toBe('running');
    expect(h.store.getRun(unknown.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain' } });
  });

  it('recovers pre-write steers as unsent and post-write steers as uncertain', () => {
    const h = harness();
    const queued = h.acceptSteer('queued'), preparing = h.acceptSteer('preparing'), sent = h.acceptSteer('sent');
    seedNativeRun(h.store, preparing.id, ['queued'], { delivery: 'preparing' });
    seedNativeRun(h.store, sent.id, ['queued'], { delivery: 'dispatching' });
    h.store.recoverInterruptedRuns();
    // A restart loses the inbox that held them for the turn: they wait to be sent as the next message.
    for (const run of [queued, preparing]) expect(h.store.getRun(run.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued', stage: 'steer_fallback' } });
    expect(h.store.getRun(sent.id)).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain' } });
  });

  it('observes receipted hook turns through restart and accepts their real late outcome without resending', async () => {
    for (const backendId of ['cursor', 'claude'] as const) {
      const h = harness(), steer = (await h.submit()).json<Run>();
      h.store.updateSession(h.session.id, { backendId });
      seedNativeRun(h.store, h.owner.id, ['observed'], { backendId });
      seedNativeRun(h.store, steer.id, ['observed'], { backendId });
      const queued = h.store.acceptNativeRun(h.session.id, 'after-recovery', input('next task'), config);
      // Repair rows parked by older service versions as well as already-observed rows.
      seedNativeRun(h.store, steer.id, ['observed'], { delivery: 'uncertain', stage: 'turn_outcome_unknown' }, { state: 'interrupted', error: 'old recovery fence' });
      h.store.recoverInterruptedRuns();
      h.setStatus({ phase: 'busy', activeTurn: h.target });
      h.dispatch.kick();
      for (const run of [h.owner, steer]) expect(h.store.getRun(run.id)).toMatchObject({
        state: 'running', native: { delivery: 'observed', stage: 'executing' },
      });
      expect(h.store.getRun(steer.id).error).toBeUndefined();
      expect(h.native.sendRun).not.toHaveBeenCalled();
      expect(h.native.steerRun).toHaveBeenCalledTimes(1);
      h.finish('run_failed');
      for (const run of [h.owner, steer]) expect(h.store.getRun(run.id).state).toBe('failed');
      h.dispatch.kick();
      await vi.waitFor(() => expect(h.native.sendRun).toHaveBeenCalledTimes(1));
      expect(h.native.sendRun).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: queued.id }), expect.any(Function), undefined);
      expect(h.native.interrupt).not.toHaveBeenCalled();
    }
  });

  it.each(['idle', 'superseded'] as const)('closes receipted hook turns after restart as interrupted when %s, without a manual resend check', async end => {
    const h = harness({ idleReconcileMs: 0 }), steer = (await h.submit()).json<Run>();
    h.store.updateSession(h.session.id, { backendId: 'claude' });
    seedNativeRun(h.store, h.owner.id, ['observed'], { backendId: 'claude' });
    seedNativeRun(h.store, steer.id, ['observed'], { backendId: 'claude' });
    const queued = h.store.acceptNativeRun(h.session.id, 'after-idle-recovery', input('next task'), config);
    h.store.recoverInterruptedRuns();
    h.setStatus(end === 'idle' ? { phase: 'idle' } : { phase: 'busy', activeTurn: { ...h.target, turnId: 'newer-turn' } });
    for (const run of [h.owner, steer]) expect(h.store.getRun(run.id)).toMatchObject({
      state: 'interrupted', native: { delivery: 'cancelled', stage: 'turn_outcome_unknown' },
    });
    if (end === 'superseded') {
      // The newer turn is the CLI's own: the next message waits for it to end.
      h.dispatch.kick();
      expect(h.native.sendRun).not.toHaveBeenCalled();
      h.setStatus({ phase: 'idle' });
    }
    h.dispatch.kick();
    await vi.waitFor(() => expect(h.native.sendRun).toHaveBeenCalledTimes(1));
    expect(h.native.sendRun).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: queued.id }), expect.any(Function), undefined);
    expect(h.native.steerRun).toHaveBeenCalledTimes(1);
    expect(h.native.interrupt).not.toHaveBeenCalled();
    // A real late outcome can still refine the interrupted result; it does not resend anything.
    h.emit({ sequence: 99, nativeId: 'replayed-failed-outcome', nativeTurnId: h.target.turnId, sessionId: h.session.id,
      type: 'run_failed', data: { nativeSessionId: h.target.nativeSessionId, error: 'replayed native failure' }, createdAt: new Date().toISOString() });
    for (const run of [h.owner, steer]) expect(h.store.getRun(run.id).state).toBe('failed');
  });

  it.each(['completed', 'failed', 'acknowledged'] as const)('keeps a %s owner settled while replayed outcomes finish eligible steers only', async ownerState => {
    const h = harness(), steer = (await h.submit()).json<Run>();
    seedNativeRun(h.store, h.owner.id, ['observed'], {
      delivery: ownerState === 'completed' ? 'observed' : ownerState === 'failed' ? 'failed' : 'cancelled',
      stage: ownerState === 'acknowledged' ? 'acknowledged' : ownerState,
    }, { state: ownerState === 'acknowledged' ? 'cancelled' : ownerState });
    const manual = h.acceptSteer('manually-closed');
    seedNativeRun(h.store, manual.id, ['queued'], { delivery: 'cancelled', stage: 'acknowledged', nativeMessageId: 'manual-receipt' }, { state: 'cancelled' });
    const before = h.store.getRun(h.owner.id), manualBefore = h.store.getRun(manual.id);
    h.emit({ sequence: 99, nativeId: 'replayed-complete-outcome', nativeTurnId: h.target.turnId, sessionId: h.session.id,
      type: 'run_completed', data: { nativeSessionId: h.target.nativeSessionId }, createdAt: new Date().toISOString() });
    expect(h.store.getRun(h.owner.id)).toEqual(before);
    expect(h.store.getRun(manual.id)).toEqual(manualBefore);
    expect(h.store.getRun(steer.id)).toMatchObject({ state: 'completed', native: { delivery: 'observed' } });
    expect(h.native.steerRun).toHaveBeenCalledTimes(1);
    expect(h.native.sendRun).not.toHaveBeenCalled();
    expect(h.native.interrupt).not.toHaveBeenCalled();
  });

  it('counts a steered turn once and attributes its usage to the stable execution owner', async () => {
    const h = harness(), ledger = new StatsLedger(h.store);
    cleanups.push(() => ledger.close());
    const steer = (await h.submit()).json<Run>();
    ledger.recordUsage(h.session.id, steer.id, { stepId: 'step-1', outputTokens: 42, tokenSource: 'provider' });
    h.finish();
    const facts = h.store.db.prepare('SELECT * FROM run_facts').all() as Array<{ run_id: string; output_tokens: number }>;
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ run_id: h.owner.id, output_tokens: 42 });
    expect(h.store.db.prepare('SELECT run_id FROM usage_steps').get()).toMatchObject({ run_id: h.owner.id });
    expect(h.store.getRun(steer.id).native?.metrics).toBeUndefined();
  });

  it('releases the session lock while a deferred input waits and records only a native receipt as accepted', async () => {
    const h = harness(); h.setMode('deferred');
    const run = (await h.submit()).json<Run>();
    expect(run.native).toMatchObject({ delivery: 'preparing', stage: 'steer_waiting_boundary' });
    expect(run.native?.timings?.inputSentAt).toBeUndefined();
    await expect(h.runtime.withSession(h.session.id, async () => 'lock released')).resolves.toBe('lock released');
    h.claim(run, false);
    expect(h.store.getRun(run.id).native).toMatchObject({ delivery: 'input_sent', stage: 'steer_confirmation' });
    expect(h.store.getRun(run.id).native?.timings?.providerAcceptedAt).toBeUndefined();
    h.internal(run, 'native_input_receipt', { receiptKind: 'hook_context' });
    expect(h.store.getRun(run.id)).toMatchObject({ state: 'running', native: { delivery: 'observed', nativeMessageId: 'native_input_receipt:steer-1' } });
    expect(h.store.getRun(run.id).native?.timings?.providerAcceptedAt).toBeTypeOf('number');
    h.finish();
    expect(h.store.getRun(run.id).state).toBe('completed');
    expect(h.native.sendRun).not.toHaveBeenCalled(); expect(h.native.interrupt).not.toHaveBeenCalled();
  });

  it('queues a deferred input its turn ended before, without treating a late pre-write rejection as proof after the fence', async () => {
    const h = harness(); h.setMode('deferred');
    h.store.acceptNativeRun(h.session.id, 'queued-before-steer', input('older task'), config);
    const unsent = (await h.submit('unsent')).json<Run>();
    h.internal(unsent, 'native_input_rejected', { beforeWrite: true, reason: 'turn ended' });
    expect(h.store.getRun(unsent.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued', stage: 'steer_fallback' } });
    expect(() => h.claim(unsent)).toThrow('sent on as the next message');
    // The refused claim's own rejection speaks for the old turn: it must not bind the message to it.
    h.internal(unsent, 'native_input_rejected', { beforeWrite: true, reason: 'claim refused' });
    expect(h.store.getRun(unsent.id).native?.nativeTurnId).toBeUndefined();
    // Still ahead of what was queued before it, after an attempt rewrote its stage.
    seedNativeRun(h.store, unsent.id, ['queued'], { stage: 'waiting' });
    expect(h.dispatch.queue(h.session.id, h.native.status()).next).toBe(unsent.id);
    const sent = (await h.submit('sent')).json<Run>(); h.claim(sent, false);
    h.internal(sent, 'native_input_rejected', { beforeWrite: true, reason: 'late rejection' });
    expect(h.store.getRun(sent.id).native?.delivery).toBe('input_sent');
    expect(h.native.sendRun).not.toHaveBeenCalled();
  });

  it('takes a hook receipt for the turn it names, whatever turn its transcript row was grouped into', async () => {
    const h = harness(); h.setMode('deferred');
    const run = (await h.submit()).json<Run>(); h.claim(run, false);
    // An answered question reopens the turn in the journal under a key of its own.
    h.emit({ sequence: 50, sessionId: h.session.id, nativeId: 'steer:receipt', nativeTurnId: 'claude-turn:reopened', runId: run.id, type: 'native_input_receipt',
      data: { commandId: run.commandId, receiptKind: 'hook_context', content: { text: run.prompt }, sourceNativeId: 'tool-result', targetTurnId: h.target.turnId }, createdAt: new Date().toISOString() });
    expect(h.store.getRun(run.id)).toMatchObject({ state: 'running', native: { delivery: 'observed', nativeMessageId: 'steer:receipt' } });
  });

  it('does not infer a turn end or release a steer from idle while the terminal cannot confirm its prompt', async () => {
    const h = harness({ idleReconcileMs: 0 });
    h.setMode('unknown');
    const steer = (await h.submit()).json<Run>();
    const queued = h.store.acceptNativeRun(h.session.id, 'blocked', input('next task'), config);
    const driver = Object.assign(h.native, { dispatchHold: vi.fn<() => 'turn_running' | 'attention' | null>() });
    for (const hold of ['turn_running', 'attention'] as const) {
      driver.dispatchHold.mockReturnValue(hold);
      h.setStatus({ phase: 'idle' });
      h.dispatch.kick();
      expect(h.store.getRun(h.owner.id).state).toBe('running');
      expect(h.store.getRun(steer.id).native?.queueReleasedAt).toBeUndefined();
      expect(h.dispatch.queue(h.session.id, h.native.status())).toMatchObject({
        next: queued.id, held: { reason: 'unconfirmed', runId: steer.id },
      });
    }
    h.finish();
    expect(h.store.getRun(steer.id).native?.queueReleasedAt).toBeDefined();
    expect(h.native.sendRun).not.toHaveBeenCalled();
    driver.dispatchHold.mockReturnValue(null);
    h.setStatus({ phase: 'idle' });
    await vi.waitFor(() => expect(h.native.sendRun).toHaveBeenCalledTimes(1));
  });

  it('holds the next message behind an unconfirmed steer only while its turn runs, even after the CLI goes offline', async () => {
    const h = harness(); h.setMode('unknown');
    const steer = (await h.submit()).json<Run>();
    expect(steer).toMatchObject({ state: 'interrupted', native: { delivery: 'uncertain' } });
    const queued = h.store.acceptNativeRun(h.session.id, 'after-steer', input('next task'), config);
    h.dispatch.kick();
    expect(h.dispatch.queue(h.session.id, h.native.status())).toMatchObject({ next: queued.id, held: { reason: 'unconfirmed', runId: steer.id } });
    h.finish();
    expect(h.store.getRun(steer.id).native).toMatchObject({ delivery: 'uncertain', queueReleasedAt: expect.any(String) });
    // Going offline (reclaimed CLI or restart) must not resurrect the ended steer as an unconfirmed hold.
    h.setStatus({ phase: 'offline' });
    expect(h.dispatch.queue(h.session.id, h.native.status())).toEqual({ next: queued.id });
    h.dispatch.kick();
    await vi.waitFor(() => expect(h.native.sendRun).toHaveBeenCalledTimes(1));
    expect(h.native.sendRun).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: queued.id }), expect.any(Function), undefined);
  });

  it('releases a stopped unconfirmed steer so later messages dispatch after the CLI goes offline', async () => {
    const h = harness(); h.setMode('unknown');
    const steer = (await h.submit()).json<Run>();
    await h.dispatch.interrupt(h.session.id);
    expect(h.store.getRun(steer.id)).toMatchObject({
      state: 'interrupted',
      native: { delivery: 'uncertain', stage: 'steer_stopped', queueReleasedAt: expect.any(String) },
    });
    expect(h.dispatch.busy(h.session.id)).toBe(false);
    h.setStatus({ phase: 'offline' });
    const next = h.store.acceptNativeRun(h.session.id, 'after-stop-offline', input('follow up'), config);
    expect(h.dispatch.queue(h.session.id, h.native.status())).toEqual({ next: next.id });
    h.dispatch.kick();
    await vi.waitFor(() => expect(h.native.sendRun).toHaveBeenCalledTimes(1));
    expect(h.native.sendRun).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: next.id }), expect.any(Function), undefined);
  });

  it('keeps deferred cancellation and stop cancellable before the provider fence', async () => {
    const h = harness(); h.setMode('deferred');
    const cancelled = (await h.submit('cancelled')).json<Run>();
    expect(h.dispatch.cancel(h.session.id, cancelled.id).native?.delivery).toBe('cancelled');
    expect(() => h.claim(cancelled)).toThrow('The steer message was cancelled');
    const stopped = (await h.submit('stopped')).json<Run>();
    const declined = (await h.submit('declined-during-stop')).json<Run>();
    h.native.interrupt.mockImplementationOnce(async () => {
      h.internal(declined, 'native_input_rejected', { beforeWrite: true });
    });
    await h.dispatch.interrupt(h.session.id);
    expect(h.store.getRun(declined.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued', stage: 'steer_fallback' } });
    // A stop keeps it as it keeps the messages queued behind it; the CLI is still busy, so nothing is sent yet.
    expect(h.store.getRun(stopped.id)).toMatchObject({ state: 'queued', native: { delivery: 'queued', stage: 'steer_fallback' } });
    expect(() => h.claim(stopped)).toThrow('sent on as the next message');
    expect(h.native.sendRun).not.toHaveBeenCalled();
  });

  it('atomically steers a queued message with a new command identity and preserves all original input', async () => {
    const h = harness();
    const original = { text: 'review login', attachmentIds: ['file-1'], context: [{ path: 'src/login.ts', line: 42 }] };
    const source = h.store.acceptNativeRun(h.session.id, 'queued-source', original, { mode: 'plan', model: 'next-model' });
    const [a, b] = await Promise.all([h.steerQueued(source), h.steerQueued(source)]);
    expect(a.statusCode).toBe(202); expect(b.json<Run>().id).toBe(a.json<Run>().id);
    const run = a.json<Run>();
    expect(run.id).not.toBe(source.id);
    expect(run.native).toMatchObject({ input: original, config, intent: 'steer', sourceRunId: source.id, ownerRunId: h.owner.id });
    expect(h.store.getRun(source.id)).toMatchObject({ state: 'cancelled', native: { delivery: 'cancelled', stage: 'steer_replaced' } });
    expect(h.native.steerRun).toHaveBeenCalledTimes(1);
    expect(h.native.sendRun).not.toHaveBeenCalled(); expect(h.native.interrupt).not.toHaveBeenCalled();
    h.removeAttachment(); h.setStatus({ phase: 'idle' }); h.setSupported(false);
    h.store.db.prepare('DELETE FROM runs WHERE id=?').run(source.id);
    expect((await h.steerQueued(source)).json<Run>().id).toBe(run.id);
    expect(h.native.steerRun).toHaveBeenCalledTimes(1);
    expect((await h.submit('queued-steer', { text: original.text, attachments: [{ id: 'file-1' }], context: original.context })).statusCode).toBe(409);
  });

  it('leaves the queue unchanged on a rejected conversion and refuses changed source or target retries', async () => {
    const h = harness();
    const source = h.store.acceptNativeRun(h.session.id, 'queued-source', input('next task'), config);
    h.setSupported(false);
    expect((await h.steerQueued(source)).json()).toMatchObject({ error: { code: 'STEER_UNSUPPORTED' } });
    expect(h.store.getRun(source.id).native?.delivery).toBe('queued');
    h.setSupported(true);
    expect((await h.steerQueued(source, source.commandId)).statusCode).toBe(409);
    expect(h.store.getRun(source.id).native?.delivery).toBe('queued');
    expect((await h.steerQueued(source)).json()).toMatchObject({ error: { code: 'STEER_UNSUPPORTED' } });
    expect((await h.steerQueued(source, 'queued-steer-retry')).statusCode).toBe(202);
    const other = h.store.acceptNativeRun(h.session.id, 'other-source', input('another task'), config);
    expect((await h.steerQueued(other)).statusCode).toBe(409);
    expect(h.store.getRun(other.id).native?.delivery).toBe('queued');
    expect((await h.steerQueued(source, 'queued-steer-retry', { target: { ...h.target, turnId: 'new-turn' } })).statusCode).toBe(409);
    expect((await h.steerQueued(other, 'other-steer', { model: 'override' })).statusCode).toBe(400);
    expect(h.native.steerRun).toHaveBeenCalledTimes(1);
  });

  it('binds Cursor native turn identity from its unique untagged echo and backfills it by native message identity', async () => {
    const h = harness(); h.store.updateSession(h.session.id, { backendId: 'cursor' });
    // Establish the durable observer without invoking a new ordinary task.
    await h.submit();
    seedNativeRun(h.store, h.owner.id, ['observed'], { nativeTurnId: undefined });
    h.emit({ sequence: 50, sessionId: h.session.id, nativeId: 'original-user', nativeTurnId: h.target.turnId,
      type: 'user_message_chunk', data: { content: { text: h.owner.prompt } }, createdAt: new Date().toISOString() });
    expect(h.store.getRun(h.owner.id).native?.nativeTurnId).toBe(h.target.turnId);
    const run = h.store.acceptNativeRun(h.session.id, 'tolerant-owner', input('check the repository'), config);
    seedNativeRun(h.store, run.id, ['queued'], { delivery: 'input_sent', baselineSequence: 50, renderedText: run.prompt });
    h.emit({ sequence: 51, sessionId: h.session.id, nativeId: 'next-original-user', nativeTurnId: 'next-generation',
      type: 'user_message_chunk', data: { content: { text: run.prompt } }, createdAt: new Date().toISOString() });
    expect(h.store.getRun(run.id).native).toMatchObject({ delivery: 'observed', nativeMessageId: 'next-original-user', nativeTurnId: 'next-generation' });
  });

  it('recovers a steering owner when the original native echo becomes visible after acceptance', async () => {
    const h = harness(); h.setMode('silent');
    const steer = (await h.submit()).json<Run>();
    seedNativeRun(h.store, steer.id, ['input_sent'], { ownerRunId: undefined });
    seedNativeRun(h.store, h.owner.id, ['observed'], { nativeTurnId: undefined });
    h.emit({ sequence: 50, sessionId: h.session.id, nativeId: 'original-user', nativeTurnId: h.target.turnId,
      type: 'user_message_chunk', data: { content: { text: h.owner.prompt } }, createdAt: new Date().toISOString() });
    h.internal(steer, 'native_input_receipt', { receiptKind: 'hook_context' });
    expect(h.store.getRun(steer.id)).toMatchObject({ state: 'running', native: { ownerRunId: h.owner.id, delivery: 'observed' } });
  });

  it('settles a failed Cursor owner when its native outcome precedes the original transcript echo', async () => {
    const type = 'run_failed';
    const h = harness(), steer = (await h.submit()).json<Run>(); h.store.updateSession(h.session.id, { backendId: 'cursor' });
    seedNativeRun(h.store, h.owner.id, ['observed'], { delivery: 'input_sent', nativeTurnId: undefined, nativeMessageId: undefined,
      baselineSequence: 1, renderedText: h.owner.prompt }, { state: 'queued' });
    h.emit({ sequence: 2, sessionId: h.session.id, nativeId: 'stop-before-echo', nativeTurnId: h.target.turnId, type,
      data: { nativeSessionId: h.target.nativeSessionId, error: 'native failed' }, createdAt: new Date().toISOString() });
    expect(h.store.getRun(h.owner.id).state).toBe('queued');
    h.emit({ sequence: 3, sessionId: h.session.id, nativeId: 'real-late-original', nativeTurnId: h.target.turnId,
      type: 'user_message_chunk', data: { content: { text: h.owner.prompt } }, createdAt: new Date().toISOString() });
    expect(h.store.getRun(h.owner.id)).toMatchObject({ state: 'failed',
      native: { nativeTurnId: h.target.turnId, nativeMessageId: 'real-late-original' } });
    expect(h.store.getRun(steer.id).state).toBe('failed');
    h.setStatus({ phase: 'idle' });
    expect(h.store.getRun(h.owner.id).state).toBe('failed');
  });

  it('does not apply an untagged terminal notification to a different native target', async () => {
    const h = harness(); await h.submit(); h.store.updateSession(h.session.id, { backendId: 'cursor' });
    h.emit({ sequence: 2, sessionId: h.session.id, nativeId: 'foreign-stop', nativeTurnId: h.target.turnId, type: 'run_failed',
      data: { nativeSessionId: 'another-native-session' }, createdAt: new Date().toISOString() });
    h.emit({ sequence: 3, sessionId: h.session.id, nativeId: 'previous-stop', nativeTurnId: 'previous-generation', type: 'run_failed',
      data: { nativeSessionId: h.target.nativeSessionId }, createdAt: new Date().toISOString() });
    h.emit({ sequence: 4, sessionId: h.session.id, nativeId: 'original-user', nativeTurnId: h.target.turnId, type: 'user_message_chunk',
      data: { content: { text: h.owner.prompt } }, createdAt: new Date().toISOString() });
    expect(h.store.getRun(h.owner.id).state).toBe('running');
  });

  it('never completes a Cursor run on an idle screen, before or after a status named its turn', () => {
    const backendId = 'cursor';
    const h = harness();
    h.store.updateSession(h.session.id, { backendId });
    seedNativeRun(h.store, h.owner.id, ['observed'], { backendId });
    h.setStatus({ phase: 'idle' });
    h.dispatch.kick();
    expect(h.store.getRun(h.owner.id).state).toBe('running');
    h.setStatus({ phase: 'busy', activeTurn: { ...h.target, ownerRunId: h.owner.id } });
    h.setStatus({ phase: 'idle' });
    expect(h.store.getRun(h.owner.id).state).toBe('running');
    h.finish('run_failed');
    expect(h.store.getRun(h.owner.id).state).toBe('failed');
  });

  it('fails non-transient pre-write steer rejections instead of silently requeuing them as steer_fallback', async () => {
    const h = harness();
    h.native.steerRun.mockRejectedValueOnce(new AppError('STEER_REJECTED', 'Steer text exceeds limit', 400));
    const response = await h.submit('reject-me');
    expect(response.statusCode).toBe(202);
    const run = response.json<Run>();
    await vi.waitFor(() => {
      expect(h.store.getRun(run.id).state).toBe('failed');
    });
    expect(h.store.getRun(run.id).native).toMatchObject({
      delivery: 'failed',
      stage: 'steer_rejected',
      intent: 'steer',
    });
    expect(h.store.getRun(run.id).error).toContain('Steer text exceeds limit');

    // Claude's missing-runtime turn-ended error must still fall back cleanly to a queued message.
    h.native.steerRun.mockRejectedValueOnce(new AppError('NATIVE_STEER_TARGET_GONE', 'turn ended before hook', 409));
    const gone = (await h.submit('claude-gone')).json<Run>();
    await vi.waitFor(() => {
      expect(h.store.getRun(gone.id).native).toMatchObject({ delivery: 'queued', stage: 'steer_fallback' });
      expect(h.store.getRun(gone.id).native?.intent).toBeUndefined();
    });
  });

  it('rejects unsupported steer input at the route before persisting a steer run or cancelling a queued run', async () => {
    const h = harness();
    const assertSteerInput = vi.fn(async () => {
      throw new AppError('NATIVE_STEER_UNSUPPORTED_INPUT', 'Steering on this backend cannot invoke slash commands or skills; send a new message instead', 400);
    });
    (h.native as Record<string, unknown>).assertSteerInput = assertSteerInput;

    const runsBefore = h.store.listRuns(h.session.id).length;
    const direct = await h.submit('reject-before-persist', { text: 'run /review' });
    expect(direct.statusCode).toBe(400);
    expect(direct.json()).toMatchObject({ error: { code: 'NATIVE_STEER_UNSUPPORTED_INPUT' } });
    expect(h.store.listRuns(h.session.id)).toHaveLength(runsBefore);
    expect(h.native.steerRun).not.toHaveBeenCalled();

    const queued = h.store.acceptNativeRun(h.session.id, 'queued-skill', input('run /review'), { mode: 'agent' });
    const queuedResponse = await h.steerQueued(queued, 'reject-queued-before-cancel');
    expect(queuedResponse.statusCode).toBe(400);
    expect(queuedResponse.json()).toMatchObject({ error: { code: 'NATIVE_STEER_UNSUPPORTED_INPUT' } });
    expect(h.store.getRun(queued.id)).toMatchObject({ state: 'queued' });
    expect(h.store.getRun(queued.id).native?.delivery).toBe('queued');
    expect(h.native.steerRun).not.toHaveBeenCalled();
  });

  it('marks an unaccepted deferred steer uncertain after confirmationMs even while the owner turn remains busy, and recovers if a late receipt arrives', async () => {
    const h = harness({ confirmationMs: 40 });
    // Submit the provider-accepted RPC steer first so its inputSentAt is guaranteed <= the deferred
    // steer's inputSentAt: once the deferred steer times out, this one has also passed confirmationMs.
    h.setMode('silent');
    const acceptedSteer = (await h.submit('accepted-busy')).json<Run>();
    expect(h.store.getRun(acceptedSteer.id).native).toMatchObject({ delivery: 'input_sent', stage: 'steer_confirmation' });
    expect(h.store.getRun(acceptedSteer.id).native?.timings?.providerAcceptedAt).toBeTypeOf('number');

    h.setMode('deferred');
    const deferredSteer = (await h.submit('deferred-timeout')).json<Run>();
    h.claim(deferredSteer, false);
    expect(h.store.getRun(deferredSteer.id).native).toMatchObject({ delivery: 'input_sent', stage: 'steer_confirmation' });
    expect(h.store.getRun(deferredSteer.id).native?.timings?.providerAcceptedAt).toBeUndefined();

    await vi.waitFor(() => {
      expect(h.store.getRun(deferredSteer.id)).toMatchObject({
        state: 'interrupted',
        native: { delivery: 'uncertain', stage: 'confirmation', diagnostic: { code: 'NATIVE_RECEIPT_TIMEOUT' } },
      });
    }, { timeout: 2_000 });
    expect(h.store.getRun(acceptedSteer.id).native).toMatchObject({ delivery: 'input_sent', stage: 'steer_confirmation' });

    // A late receipt still recovers the timed-out steer to observed.
    h.internal(deferredSteer, 'native_input_receipt', { receiptKind: 'hook_context', content: { text: deferredSteer.prompt } });
    expect(h.store.getRun(deferredSteer.id)).toMatchObject({
      state: 'running',
      native: { delivery: 'observed', stage: 'executing', nativeMessageId: 'native_input_receipt:deferred-timeout' },
    });
  });
});

describe('fenced terminal steer delivery', () => {
  for (const phase of ['dispatching', 'input_sent'] as const) {
    it(`holds a ${phase} attempt across restart and binds only its exact next-turn receipt`, async () => {
      const h = harness();
      h.setMode('terminal');
      const accepted = (await h.submit()).json<Run>();
      expect(accepted.native).toMatchObject({ delivery: 'input_sent', stage: 'steer_confirmation' });
      expect(accepted.native?.timings?.providerAcceptedAt).toBeUndefined();
      const next = h.store.acceptNativeRun(h.session.id, 'ordinary', input('ordinary'), config);
      if (phase === 'dispatching') seedNativeRun(h.store, accepted.id, ['input_sent'], { delivery: phase });
      h.finish();
      h.store.recoverInterruptedRuns();
      const restarted = h.store.getRun(accepted.id);
      expect(restarted.native).toMatchObject({ intent: 'steer', delivery: 'uncertain' });
      expect(restarted.native?.queueReleasedAt).toBeUndefined();
      expect(h.store.getRun(next.id).native?.delivery).toBe('queued');
      expect(h.native.sendRun).not.toHaveBeenCalled();
      expect((await h.submit()).json<Run>().id).toBe(accepted.id);
      expect(h.native.steerRun).toHaveBeenCalledTimes(1);

      h.setStatus({ phase: 'busy', activeTurn: { nativeSessionId: h.target.nativeSessionId, turnId: 'new-turn' } });
      const event = {
        sequence: 999, sessionId: h.session.id, nativeId: 'blob:steer', nativeTurnId: 'new-turn',
        runId: accepted.id, type: 'native_input_receipt', createdAt: new Date().toISOString(),
        data: { receiptKind: 'fenced_steer', commandId: accepted.commandId, nativeSessionId: h.target.nativeSessionId,
          targetTurnId: h.target.turnId, fallback: true },
      };
      h.emit({ ...event, data: { ...event.data, targetTurnId: 'wrong-turn' } });
      expect(h.store.getRun(accepted.id).native?.delivery).toBe('uncertain');
      h.emit(event);
      h.emit(event);
      expect(h.store.getRun(accepted.id).native).toMatchObject({
        delivery: 'observed', stage: 'steer_fallback', nativeTurnId: 'new-turn', nativeMessageId: 'blob:steer',
        timings: { fallbackAt: expect.any(Number) },
      });
      expect(h.store.getRun(accepted.id).native?.intent).toBeUndefined();
      expect(h.store.getRun(accepted.id).native?.timings?.providerAcceptedAt).toBeUndefined();
      expect(h.native.steerRun).toHaveBeenCalledTimes(1);
      expect(h.native.sendRun).not.toHaveBeenCalled();
    });
  }
});

it.each(['replace', 'send-now'] as const)('keeps %s queued when a pending terminal steer has already moved the stop target', async operation => {
  const h = harness();
  h.setMode('terminal');
  const steer = (await h.submit()).json<Run>();
  expect(steer.native?.delivery).toBe('input_sent');
  h.setStatus({ phase: 'busy', activeTurn: { nativeSessionId: h.target.nativeSessionId, turnId: 'cli-new' } });
  const path = `/api/sessions/${h.session.id}/native`;
  const stop = { requestId: 'stop-request', ...h.target };
  const response = operation === 'replace'
    ? await h.app.inject({ method: 'POST', url: `${path}/interrupt-and-send?delivery=stream`,
      payload: { commandId: 'replacement', text: 'next request', stop } })
    : await h.app.inject({ method: 'POST',
      url: `${path}/runs/${h.store.acceptNativeRun(h.session.id, 'replacement', input('next request'), config).id}/send-now?delivery=stream`, payload: { stop } });
  expect(response.statusCode, response.body).toBe(202);
  await vi.waitFor(() => expect(h.store.findRunByCommand(h.session.id, 'replacement')).toMatchObject({
    state: 'queued', native: { delivery: 'queued', stage: 'interrupt_followup' },
  }));
  expect(h.native.interrupt).not.toHaveBeenCalled();
  expect(h.native.sendRun).not.toHaveBeenCalled();
  expect(h.native.steerRun).toHaveBeenCalledTimes(1);
});

it('releases a fenced input only after the backend proves it absent, preserving the original draft', async () => {
  const h = harness();
  h.setMode('terminal');
  const steer = (await h.submit()).json<Run>();
  h.finish();
  h.store.recoverInterruptedRuns();
  const path = `/api/sessions/${h.session.id}/native/runs/${steer.id}/resolve`;
  const next = h.store.acceptNativeRun(h.session.id, 'after-recovery', input('next request'), config);
  const release = () => h.app.inject({ method: 'POST', url: path, payload: { outcome: 'continue', queuedRunIds: [next.id] } });
  expect((await release()).statusCode).toBe(409);
  expect(h.store.getRun(steer.id).native?.delivery).toBe('uncertain');
  h.native.canReleaseInput.mockResolvedValue(true);
  const checked = await release();
  expect(checked.statusCode, checked.body).toBe(200);
  expect(checked.json()).toMatchObject({ id: steer.id, state: 'failed', prompt: steer.prompt,
    native: { delivery: 'failed', stage: 'steer_rejected', queueReleasedAt: expect.any(String) } });
  expect((await release()).json<Run>().id).toBe(steer.id);
  expect(h.native.steerRun).toHaveBeenCalledTimes(1);
});

it('automatically queues a proven empty terminal steer in the existing fallback position', async () => {
  const h = harness();
  h.setMode('terminal');
  const steer = (await h.submit()).json<Run>();
  h.store.acceptNativeRun(h.session.id, 'other', input('next request'), config);
  h.finish('run_cancelled');
  await vi.waitFor(() => expect(h.native.canReleaseInput).toHaveBeenCalled());
  expect(h.store.getRun(steer.id).native?.delivery).toBe('uncertain');
  expect(h.native.sendRun).not.toHaveBeenCalled();

  h.native.sendRun.mockImplementationOnce(async (_session, _run, fence) => { fence(); return undefined; });
  h.native.canReleaseInput.mockResolvedValue(true);
  h.setStatus({ phase: 'idle' });
  await vi.waitFor(() => expect(h.native.sendRun).toHaveBeenCalled());
  expect(h.native.sendRun.mock.calls[0]?.[1].id).toBe(steer.id);
  expect(h.store.getRun(steer.id).native?.timings?.fallbackAt).toBeDefined();
  expect(h.native.sendRun.mock.calls.filter(([, run]) => run.id === steer.id)).toHaveLength(1);
  expect(h.native.steerRun).toHaveBeenCalledTimes(1);
});

it('binds a late driver receipt after proof and the rejected fallback write to the original Run', async () => {
  const h = harness();
  h.setMode('terminal');
  const steer = (await h.submit()).json<Run>();
  const writes = vi.fn();
  h.native.canReleaseInput.mockResolvedValueOnce(true);
  h.native.sendRun.mockImplementationOnce(async () => {
    throw new AppError('NATIVE_STEER_FALLBACK_UNPROVEN', 'A new blob arrived before the fallback write');
  });
  h.native.sendRun.mockImplementation(async () => { writes(); });
  h.finish();
  await vi.waitFor(() => {
    expect(h.native.sendRun).toHaveBeenCalledTimes(1);
    expect(h.store.getRun(steer.id).native).toMatchObject({ intent: 'steer', delivery: 'uncertain', timings: { fallbackAt: expect.any(Number) } });
  });
  const event = {
    sequence: 999, sessionId: h.session.id, nativeId: 'blob:late', nativeTurnId: 'late-new', runId: steer.id,
    type: 'native_input_receipt', createdAt: new Date().toISOString(), data: { receiptKind: 'fenced_steer',
      commandId: steer.commandId, nativeSessionId: h.target.nativeSessionId, targetTurnId: h.target.turnId, fallback: true, afterSafeRelease: true },
  };
  h.emit(event); h.emit(event);
  expect(h.store.getRun(steer.id).native).toMatchObject({ delivery: 'observed', stage: 'steer_fallback', nativeTurnId: 'late-new', nativeMessageId: 'blob:late' });
  expect(h.native.steerRun).toHaveBeenCalledTimes(1);
  expect(writes).not.toHaveBeenCalled();
});

it('requires separate empty-input evidence after a driver withdraws the staged input', async () => {
  const h = harness();
  h.setMode('terminal');
  const steer = (await h.submit()).json<Run>();
  const withdrawn = vi.fn();
  h.native.withdrawUnconfirmedInput.mockImplementationOnce(async (_session, run, beforeWrite) => {
    expect(run.id).toBe(steer.id);
    beforeWrite();
    withdrawn();
    return true;
  });
  h.finish();
  await vi.waitFor(() => expect(h.native.canReleaseInput).toHaveBeenCalledTimes(2));
  expect(h.store.getRun(steer.id).native?.delivery).toBe('uncertain');
  expect(h.native.sendRun).not.toHaveBeenCalled();
  h.native.canReleaseInput.mockResolvedValue(true);
  h.setStatus({ phase: 'idle' });
  await vi.waitFor(() => expect(h.native.sendRun).toHaveBeenCalledTimes(1));
  expect(withdrawn).toHaveBeenCalledTimes(1);
  expect(h.native.steerRun).toHaveBeenCalledTimes(1);
  expect(h.store.getRun(steer.id).native?.timings?.fallbackAt).toBeDefined();
});

it('keeps the unbound replacement and fallback out of the late settlement of their original stop', async () => {
  const h = harness();
  h.native.traits = () => ({});
  h.setMode('terminal');
  const steer = (await h.submit()).json<Run>();
  const stop = { ...h.target, requestId: 'late-stop' };
  h.native.interrupt.mockRejectedValueOnce(new AppError('CLI_INTERRUPT_TIMEOUT', 'The original stop timed out', 409));
  const accepted = await h.app.inject({ method: 'POST', url: `/api/sessions/${h.session.id}/native/interrupt-and-send?delivery=stream`,
    payload: { commandId: 'replacement', text: 'replacement task', stop } });
  expect(accepted.statusCode).toBe(202);
  await vi.waitFor(() => expect(readStopReceipt(h.store, h.session.id, stop)?.result).toBe('unconfirmed'));

  const replacement = h.store.findRunByCommand(h.session.id, 'replacement')!;
  seedNativeRun(h.store, replacement.id, ['queued'], {
    delivery: 'dispatching', stage: 'input', nativeSessionId: h.target.nativeSessionId,
  });
  seedNativeRun(h.store, steer.id, ['input_sent', 'uncertain'], {
    intent: undefined, delivery: 'dispatching', stage: 'input', nativeTurnId: undefined,
    inputReleaseProofRequired: undefined, nativeInputBoundary: undefined, timings: { fallbackAt: Date.now() },
  });
  h.setStatus({ phase: 'idle' });
  h.emit({ sequence: 999, type: 'run_cancelled', sessionId: h.session.id, nativeTurnId: h.target.turnId,
    nativeId: 'old-stop-end', createdAt: new Date().toISOString(), data: { nativeSessionId: h.target.nativeSessionId } });
  await vi.waitFor(() => expect(readStopReceipt(h.store, h.session.id, stop)?.result).toBe('stopped'));
  expect(h.store.getRun(replacement.id).native).toMatchObject({ delivery: 'dispatching', stage: 'input' });
  expect(h.store.getRun(steer.id).native).toMatchObject({ delivery: 'dispatching', stage: 'input' });
  expect(h.native.interrupt).toHaveBeenCalledTimes(1);
});
