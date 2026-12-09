import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadavg } from 'node:os';
import type { Run } from '../../packages/contracts/src/index.js';
import { SERVER_BUDGET } from '../../packages/contracts/src/budgets.js';
import { readStopReceipt, streamedStops } from '../../apps/server/src/native/stop-receipt.js';
import { turnMetaId } from '../../apps/server/src/journal/ingest.js';
import { hasToolResultForCurrentTurn, replyText, routeByTag } from './mock-llm/index.js';
import type { TckContext, ScenarioRunOutput } from './tck.js';

/** Real CLI cancellation, without suspending the CLI or replacing its stop implementation. */
export async function runHealthyStops(ctx: TckContext,
  runningWorkers: (ctx: TckContext, id: string) => Promise<string[]>): Promise<ScenarioRunOutput> {
  const repetitions = Number(process.env.RIFFET_TCK_STOP_SAMPLES ?? 1);
  if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 10) throw new Error('RIFFET_TCK_STOP_SAMPLES must be 1..10');
  const { nativeBackends: native, store } = ctx.server.services;
  const server = ctx.server;
  const interrupt = native.interrupt;
  const createSession = ctx.createSession;
  const samples: Array<Record<string, unknown>> = [];
  const checks: ScenarioRunOutput['checks'] = [];
  let current: { state: string; iteration: number; requestedAt?: number; driverStartedAt?: number; confirmedAt?: number;
    returnedAt?: number; settledAt?: number; acceptedAt?: number; receiptState?: string; confirmation?: string; runId?: string; sessionId?: string; error?: string } | undefined;
  const createdSessions: string[] = [];
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const wait = async <T>(read: () => T | undefined, ms = ctx.timeoutMs): Promise<T> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) { const result = read(); if (result !== undefined) return result; await sleep(50); }
    throw new Error('Healthy stop evidence did not arrive');
  };
  native.interrupt = async (id, options) => {
    const sample = current;
    if (sample) {
      sample.driverStartedAt = Date.now();
      sample.sessionId = id;
      sample.runId = store.listUnfinishedNativeRuns(id).find(run => !run.native?.intent && run.native?.delivery === 'observed')?.id;
    }
    try {
      const outcome = await interrupt.call(native, id, { ...options, onAccepted: target => {
        if (sample && !options?.signal?.aborted) sample.acceptedAt ??= Date.now();
        options?.onAccepted?.(target);
      }, onConfirmed: evidence => {
        if (sample && !options?.signal?.aborted) {
          sample.confirmedAt ??= Date.now(); sample.confirmation = 'driver-onConfirmed:' + evidence.kind;
        }
        options?.onConfirmed?.(evidence);
      } });
      if (sample && outcome && !options?.signal?.aborted) {
        sample.confirmedAt ??= Date.now(); sample.confirmation ??= 'driver-return';
      }
      return outcome;
    } catch (error) {
      if (sample) sample.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally { if (sample) sample.returnedAt = Date.now(); }
  };
  const callRaw: typeof server.callRaw = async (method, url, body) => {
    if (method === 'POST' && /\/cancel(?:\?|$)/.test(url)) {
      const id = url.split('/')[3]!;
      const run = store.listUnfinishedNativeRuns(id).find(run => !run.native?.intent && run.native?.delivery === 'observed');
      if (!run) throw new Error('Healthy stop has no observed foreground run');
      if (current) { current.requestedAt = Date.now(); current.runId = run.id; current.sessionId = id; }
      const request = { requestId: randomUUID(), commandId: run.commandId };
      const accepted = await server.callRaw(method, url.split('?')[0] + '?delivery=stream', request);
      const receipt = await wait(() => {
        const receipt = streamedStops(store, id).find(receipt => receipt.requestId === request.requestId);
        return receipt && receipt.state !== 'pending' ? receipt : undefined;
      }, SERVER_BUDGET.nativeStopLockMs + SERVER_BUDGET.nativeStopTargetCheckMs + SERVER_BUDGET.nativeSoftStopMs
        + SERVER_BUDGET.nativeStopShutdownMs + SERVER_BUDGET.nativeStopJournalMs + 1000);
      if (current) {
        current.receiptState = receipt.state;
        current.settledAt = Date.now();
        const turnId = store.getRun(run.id).native?.nativeTurnId;
        const end = turnId && store.journal.entity(id, turnMetaId(turnId, 'ended'));
        const outcome = readStopReceipt(store, id, request)?.outcome;
        const journalConfirmed = outcome && (outcome.kind === 'interrupted' || outcome.kind === 'already_ended')
          && outcome.journaled && outcome.turnId === turnId;
        if ((end && end.kind === 'meta.turn_ended' || journalConfirmed) && store.getRun(run.id).native?.diagnostic?.code !== 'NATIVE_STOP_FORCED') {
          current.confirmedAt ??= current.settledAt;
          current.confirmation ??= end ? 'journal:' + end.kind : 'journal:stop-receipt:' + outcome!.kind;
        }
      }
      return accepted;
    }
    return server.callRaw(method, url, body);
  };
  ctx.server = { ...server, callRaw, call: async <T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown): Promise<T> => {
    const result = await callRaw(method, url, body);
    if (result.statusCode >= 400) throw new Error('Healthy stop HTTP ' + result.statusCode);
    return result.json as T;
  } };
  ctx.createSession = async options => {
    const result = await createSession.call(ctx, options); createdSessions.push(result.session.id); return result;
  };
  const foreground = async (state: 'stream' | 'tool', existing?: Awaited<ReturnType<TckContext['createSession']>>) => {
    const tag = state === 'stream' ? 'interrupt-mid-stream' : 'interrupt-during-tool';
    ctx.mockHub.gates.reset(tag);
    const { session } = existing ?? await ctx.createSession({ title: 'Healthy ' + state + ' stop', approval: ctx.spec.approvalModes?.auto });
    const run = await ctx.sendMessage(session.id, '[TCK:' + tag + ']');
    if (current) { current.runId = run.id; current.sessionId = session.id; }
    await ctx.mockHub.gates.waitUntilReached(tag, ctx.timeoutMs);
    if (state === 'tool') ctx.mockHub.gates.release(tag);
    await ctx.waitForObserved(run.id);
    if (state === 'tool') await wait(() => existsSync(join(ctx.sandbox.projectDir, 'tck-tool-ready')) ? true : undefined);
    await ctx.server.callRaw('POST', '/api/sessions/' + session.id + '/cancel', {});
    const stopped = await ctx.waitForRun(run.id);
    return { ok: ['interrupted', 'cancelled', 'completed'].includes(stopped.state), checks: [] } satisfies ScenarioRunOutput;
  };
  try {
    for (const state of ['stream', 'tool', 'child'] as const) {
      // A CLI may offer a native Task tool even when this integration does not follow child lanes.
      const offeredChild = ctx.spec.toolMap?.subagent && ctx.mockHub.requests().some(request =>
        request.toolNames.includes(ctx.spec.toolMap!.subagent!));
      if (state === 'child' && !ctx.spec.supportsSubagents && !offeredChild) {
        checks.push({ name: 'child state applicability', ok: true, detail: 'No native child tool was offered by this CLI' }); continue;
      }
      for (let iteration = 1; iteration <= repetitions; iteration++) {
        current = { state, iteration };
        const sample = current;
        const sessionsBefore = createdSessions.length;
        const workerGate = 'healthy-child-' + randomUUID();
        const parentGate = workerGate + '-parent';
        let backgroundSession: Awaited<ReturnType<TckContext['createSession']>> | undefined;
        let removeWorker: (() => void) | undefined;
        let removeParent: (() => void) | undefined;
        let backgroundBefore: string[] = [];
        try {
          await rm(join(ctx.sandbox.projectDir, 'tck-tool-ready'), { force: true });
          await rm(join(ctx.sandbox.projectDir, 'tck-tool-release'), { force: true });
          let result: ScenarioRunOutput;
          if (state !== 'child') {
            result = await foreground(state);
          } else if (ctx.spec.supportsBackgroundTasks) {
            ctx.mockHub.gates.reset('subagent-bg:worker');
            backgroundSession = await ctx.createSession({ title: 'Healthy stop with background work', approval: ctx.spec.approvalModes?.auto });
            const launched = await ctx.sendAndWait(backgroundSession.session.id, '[TCK:subagent-bg-unblocked]');
            if (launched.state !== 'completed') throw new Error('Background launch did not complete');
            backgroundBefore = await runningWorkers(ctx, backgroundSession.session.id);
            result = await foreground('stream', backgroundSession);
          } else {
            removeWorker = ctx.mockHub.addRoute({ ...routeByTag('[TCK:subagent-worker]', () => replyText('HEALTHY_CHILD_RUNNING '.repeat(20),
              { chunkSize: 8, gates: { afterChunk: { index: 1, gate: workerGate } } })), priority: 100 });
            removeParent = ctx.mockHub.addRoute({ id: parentGate, priority: 99,
              match: request => request.lastUserText.includes('[TCK:subagent-sync]') && hasToolResultForCurrentTurn(request),
              handle: () => replyText('HEALTHY_PARENT_RUNNING', { gates: { beforeFirstToken: parentGate } }),
            });
            const created = await ctx.createSession({ title: 'Healthy stop with active child', approval: ctx.spec.approvalModes?.auto });
            const { session } = created;
            const run = await ctx.sendMessage(session.id, '[TCK:subagent-sync]');
            sample.runId = run.id; sample.sessionId = session.id;
            await ctx.mockHub.gates.waitUntilReached(workerGate, ctx.timeoutMs);
            await ctx.waitForObserved(run.id);
            await ctx.server.callRaw('POST', '/api/sessions/' + session.id + '/cancel', {});
            const stopped = await ctx.waitForRun(run.id);
            ctx.mockHub.gates.release(workerGate); ctx.mockHub.gates.release(parentGate);
            result = { ok: ['interrupted', 'cancelled', 'completed'].includes(stopped.state), checks: [] };
          }
          const stopped: Run | undefined = sample.runId ? store.getRun(sample.runId) : undefined;
          const forced = stopped?.native?.diagnostic?.code === 'NATIVE_STOP_FORCED';
          const healthy = Boolean(stopped && !forced && sample.confirmedAt !== undefined && sample.requestedAt !== undefined
            && ['stopped', 'already_ended'].includes(sample.receiptState ?? ''));
          const detail = { ...sample, confirmationMs: sample.confirmedAt !== undefined && sample.requestedAt !== undefined
            ? sample.confirmedAt - sample.requestedAt : undefined, forced, runState: stopped?.state, diagnostic: stopped?.native?.diagnostic?.code,
            backgroundBefore, loadAverage: loadavg(), windowMs: SERVER_BUDGET.nativeSoftStopMs, sourceChecks: result.checks.filter(check => !check.ok) };
          samples.push(detail);
          checks.push({ name: state + ' sample ' + iteration + ': healthy CLI confirms stop without runtime retirement', ok: healthy && result.ok, detail });
        } catch (error) {
          const stopped = sample.runId ? store.getRun(sample.runId) : undefined;
          const detail = { ...sample, confirmationMs: sample.confirmedAt !== undefined && sample.requestedAt !== undefined
            ? sample.confirmedAt - sample.requestedAt : undefined, forced: stopped?.native?.diagnostic?.code === 'NATIVE_STOP_FORCED',
            runState: stopped?.state, error: error instanceof Error ? error.message : String(error), windowMs: SERVER_BUDGET.nativeSoftStopMs };
          samples.push(detail); checks.push({ name: state + ' sample ' + iteration + ': preparation or completion', ok: false, detail });
        } finally {
          current = undefined;
          ctx.mockHub.gates.release(workerGate); ctx.mockHub.gates.release(parentGate); ctx.mockHub.gates.release('subagent-bg:worker');
          ctx.mockHub.gates.release('interrupt-mid-stream'); ctx.mockHub.gates.release('interrupt-during-tool');
          removeWorker?.(); removeParent?.();
          await writeFile(join(ctx.sandbox.projectDir, 'tck-tool-release'), '');
          for (const id of createdSessions.slice(sessionsBefore)) {
            await ctx.server.callRaw('PATCH', '/api/sessions/' + id, { archived: true });
          }
          await writeFile(join(ctx.sandbox.stateDir, 'healthy-stop-evidence.json'), JSON.stringify(samples, null, 2) + '\n');
        }
      }
    }
    return { ok: checks.every(check => check.ok), checks };
  } finally {
    native.interrupt = interrupt; ctx.server = server; ctx.createSession = createSession;
  }
}
