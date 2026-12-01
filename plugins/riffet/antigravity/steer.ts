import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { NativeTurnTarget, Run } from '@riffet/contracts';
import type { AgentHost, AgentRunRef, AgentSendRequest } from '@riffet/plugin-api/experimental/agent';
import { DeferredSteerInputs, materializeNativeInput, slashTokens, versionAtLeast } from '@riffet/plugin-api/kit';
import { isAgyHookProcess } from './steer-hooks.js';
import { AGY_ID, AGY_STEER_MIN_VERSION, type AgyRecord, type AgySnapshot } from './protocol.js';
import { nativeStatus, owned, waiting, type Hub, type Runtime } from './runtime.js';
import { agyStepIdentity, mapLiveSnapshot, type AgySteerReceipts } from './transcript.js';

const sameTarget = (a: NativeTurnTarget | undefined, b: NativeTurnTarget) => a?.nativeSessionId === b.nativeSessionId && a.turnId === b.turnId;
type Endpoint = NonNullable<Runtime['steerEndpoint']>;
const sameEndpoint = (a: Endpoint | undefined, b: Endpoint) => a?.epoch === b.epoch && a.trajectoryId === b.trajectoryId;
const unsupportedVersion = (status?: AgyRecord) => typeof status?.version === 'string' && !versionAtLeast(status.version, AGY_STEER_MIN_VERSION);

function asRun(run: AgentRunRef): Run {
  return {
    id: run.id, sessionId: run.sessionId, commandId: run.commandId, state: run.state, error: run.error,
    native: {
      delivery: run.delivery, intent: run.intent, stage: run.stage, nativeMessageId: run.nativeMessageId,
      renderedText: run.renderedText, ownerRunId: run.ownerRunId, input: { text: run.inputText },
    },
  } as Run;
}

function inputs(
  host: AgentHost, sessionId: string, currentTarget: () => NativeTurnTarget | undefined,
  runsOfTurn = (id: string, nativeId: string, turnId: string) => host.view.runsOfTurn?.(id, nativeId, turnId).map(asRun) ?? [],
) {
  return new DeferredSteerInputs({
    getSession: id => host.view.session(id) ?? {},
    emitEvent: (id, event) => host.emitEvent(id, event),
    findRunsByNativeTurn: runsOfTurn,
  }, { backendId: 'antigravity', sessionId, currentTarget });
}

function writableTurn(runtime: Runtime) {
  const session = runtime.host.view.session(runtime.context.session.id);
  const terminal = session?.terminalId ? runtime.host.view.terminal(session.terminalId) : undefined;
  const target = runtime.status.activeTurn;
  const snapshot = runtime.snapshot;
  if (!target || runtime.stopped || runtime.cancelling || runtime.conflict || runtime.applying
    || runtime.status.phase !== 'busy' || runtime.status.connection?.state !== 'connected'
    || runtime.status.interaction || runtime.status.activity?.compacting || waiting(snapshot)
    || snapshot?.conversationId !== target.nativeSessionId || snapshot.status !== 'CASCADE_RUN_STATUS_RUNNING'
    || !session || session.archivedAt || session.terminalHold || session.nativeSessionId !== target.nativeSessionId
    || terminal?.id !== runtime.launch.terminalId || terminal.epoch === undefined || terminal.state === 'exited') return;
  return { target, epoch: terminal.epoch, trajectoryId: snapshot.trajectoryId };
}

export async function steer(hub: Hub, host: AgentHost, request: AgentSendRequest & { target: NativeTurnTarget }) {
  const { input, sourceText } = request;
  if (input.attachmentIds.length || slashTokens(sourceText ?? input.text).length) {
    throw host.error('STEER_REJECTED', 'Send attachments and slash commands in a new turn', 409);
  }
  // The host renders available session excerpts and agent mentions into input.text.
  if ((input.references?.length || input.agents?.length) && (sourceText === undefined || sourceText === input.text)) {
    throw host.error('STEER_REJECTED', 'The reference or mention could not be included in the steer message', 409);
  }
  const { text } = await materializeNativeInput({
    readAttachment: async id => {
      const file = await host.readAttachment(id);
      return { ...file, data: Buffer.from(file.data) };
    },
  }, input);
  const sessionId = request.context.session.id;
  const runtime = hub.runtimes.get(sessionId);
  const turn = runtime && writableTurn(runtime);
  if (!runtime || !turn || !sameTarget(turn.target, request.target)) {
    throw host.error('STEER_TARGET_CHANGED', 'The target turn ended or changed; the steer message was not sent', 409);
  }
  await owned(runtime);
  if (unsupportedVersion(await nativeStatus(runtime))) {
    throw host.error('STEER_UNSUPPORTED', 'Restart this Antigravity session on a CLI version that supports steering', 409);
  }
  await hub.steerHooks.bind(runtime.launch, sessionId);
  const assertTarget = () => {
    const current = writableTurn(runtime);
    if (hub.runtimes.get(sessionId) !== runtime || !sameEndpoint(current, turn) || !sameTarget(current?.target, request.target)) {
      throw host.error('STEER_TARGET_CHANGED', 'The target turn ended or changed; the steer message was not sent', 409);
    }
  };
  assertTarget();
  runtime.steerInputs ??= inputs(host, sessionId, () => writableTurn(runtime)?.target);
  if (!sameEndpoint(runtime.steerEndpoint, turn)) runtime.steerInputs.reject('当前任务的终端或原生记录已改变，引导尚未发送');
  runtime.steerEndpoint = { epoch: turn.epoch, trajectoryId: turn.trajectoryId };
  return runtime.steerInputs.enqueue({
    runId: request.runId, commandId: request.commandId, target: request.target,
    commitDispatchFence: binding => {
      assertTarget();
      return host.commitDispatchFence(request.runId, {
        nativeSessionId: binding?.nativeSessionId,
        nativeTurnId: binding?.nativeTurnId,
        ownerRunId: binding?.ownerRunId,
        renderedText: binding?.renderedText,
        nativeInputBoundary: binding?.nativeInputBoundary,
        resolvedConfig: binding?.resolvedConfig,
        terminal: { id: runtime.launch.terminalId, epoch: turn.epoch },
      });
    },
  }, text);
}

/** A synchronous hook is held by the native invocation until we return a response. */
export function hookTarget(snapshot: AgySnapshot, payload: AgyRecord): NativeTurnTarget | undefined {
  if (snapshot.status !== 'CASCADE_RUN_STATUS_RUNNING' || snapshot.metadata?.parentConversationId
    || snapshot.conversationId !== payload.conversationId || waiting(snapshot)) return;
  const boundary = payload.initialNumSteps;
  if (!Number.isSafeInteger(boundary) || boundary < 1 || boundary > snapshot.steps.length) return;
  const indexed = snapshot.steps.slice(0, boundary);
  const original = indexed.findLast(step => step.userInput && step.metadata?.source === 'CORTEX_STEP_SOURCE_USER_EXPLICIT');
  const turnId = original?.metadata?.executionId;
  if (typeof turnId !== 'string' || !AGY_ID.test(turnId) || indexed.at(-1)?.metadata?.executionId !== turnId
    || snapshot.executors.some(executor => executor.executionId === turnId && executor.terminationReason
      && !String(executor.terminationReason).endsWith('_UNSPECIFIED'))) return;
  if (payload.hookEventName === 'PreInvocation') {
    if (snapshot.steps.length !== boundary) return;
  } else if (payload.hookEventName === 'PostInvocation') {
    const appended = snapshot.steps.slice(boundary);
    if (appended.some(step => step.metadata?.executionId !== turnId)
      || appended.filter(step => step.plannerResponse && step.status === 'CORTEX_STEP_STATUS_DONE').length !== 1
      || appended.some(step => step.userInput && step.metadata?.source === 'CORTEX_STEP_SOURCE_USER_EXPLICIT')) return;
  } else return;
  return { nativeSessionId: snapshot.conversationId, turnId };
}

export async function claimAgySteer(hub: Hub, sessionId: string, nonce: string, payload: AgyRecord, signal: AbortSignal) {
  const runtime = hub.runtimes.get(sessionId);
  if (!runtime || runtime.launch.nonce !== nonce || !runtime.steerInputs?.hasPending || !runtime.rpc) return;
  const currentInputs = runtime.steerInputs;
  const claim = async (): Promise<AgyRecord | undefined> => {
    const turn = writableTurn(runtime);
    if (!turn || !sameEndpoint(runtime.steerEndpoint, turn)) return;
    const active = turn.target;
    if (signal.aborted || !currentInputs.hasPending || !runtime.rpc
      || payload.conversationId !== active.nativeSessionId || payload.parentConversationId
      || (payload.rootConversationId && payload.rootConversationId !== active.nativeSessionId)
      || (payload.hookEventName !== 'PreInvocation' && payload.hookEventName !== 'PostInvocation')
      || !Number.isSafeInteger(payload.invocationNum) || payload.invocationNum < 0
      || typeof payload.artifactDirectoryPath !== 'string'
      || resolve(payload.artifactDirectoryPath) !== resolve(runtime.launch.geminiDir, 'antigravity-cli', 'brain', active.nativeSessionId)) return;
    const cwd = runtime.context.project.cwd;
    const project = [cwd, await realpath(cwd).catch(() => cwd)];
    if (!Array.isArray(payload.workspacePaths) || !project.some(dir => payload.workspacePaths.includes(dir))
      || ![runtime.launch.bridgeDir, ...project].includes(payload.cwd)) return;
    if (!await isAgyHookProcess(payload.hookPid, await owned(runtime), signal)) return;
    const status = await nativeStatus(runtime);
    if (status?.conversation_id !== active.nativeSessionId || status.tool_confirmation_pending || unsupportedVersion(status)) return;
    if (signal.aborted) return;
    const snapshot = await runtime.rpc.snapshot(active.nativeSessionId, signal);
    const target = hookTarget(snapshot, payload);
    const latest = writableTurn(runtime);
    if (!target || !sameEndpoint(latest, turn) || !sameTarget(latest?.target, target) || hub.runtimes.get(sessionId) !== runtime
      || snapshot.trajectoryId !== turn.trajectoryId || signal.aborted) return;
    const owner = runtime.host.view.runsOfTurn?.(sessionId, target.nativeSessionId, target.turnId)
      .find(run => run.intent !== 'steer');
    const anchor = snapshot.steps[payload.initialNumSteps - 1]!;
    const context = await currentInputs.claimAsync(target, {
      nativeInputBoundary: JSON.stringify({
        event: payload.hookEventName, invocationNum: payload.invocationNum, trajectoryId: snapshot.trajectoryId,
        anchor: agyStepIdentity(snapshot, anchor, payload.initialNumSteps - 1),
      }),
      ...(owner ? { ownerRunId: owner.id, resolvedConfig: owner.resolvedConfig ?? owner.config } : {}),
    }, signal);
    const afterFence = writableTurn(runtime);
    return context && !signal.aborted && sameEndpoint(afterFence, turn) && sameTarget(afterFence?.target, target) ? {
      injectSteps: [{ userMessage: context }],
      ...(payload.hookEventName === 'PostInvocation' ? { terminationBehavior: 'force_continue' } : {}),
    } : undefined;
  };
  // TUI writes and stops hold the session lock while agy can be waiting for this hook. Serialize callbacks
  // here, and use the dispatch fence (which rechecks the owner and actor state) as the write boundary.
  const task = (runtime.steerClaim ?? Promise.resolve()).then(claim);
  const barrier = task.then(() => undefined, () => undefined);
  runtime.steerClaim = barrier;
  try { return await task; }
  finally { if (runtime.steerClaim === barrier) runtime.steerClaim = undefined; }
}

export function steerReceipts(host: AgentHost, sessionId: string): AgySteerReceipts {
  return (_body, id, at, target, contexts) => {
    const local = contexts.filter(context => context.sessionId === sessionId);
    const runs = local.length ? host.view.runsOfTurn?.(sessionId, target.nativeSessionId, target.turnId) ?? [] : [];
    if (!runs.length) return { events: [], knownCommands: new Set(), confirmed: false };
    const runRecords = runs.map(asRun);
    const recovery = inputs(host, sessionId, () => undefined, () => runRecords);
    const events = recovery.receiptEvents(local.map(context => context.carrier).join('\n\n'), id, at, { includeAcknowledged: true })
      .filter(event => event.type === 'native_input_receipt' && event.nativeTurnId === target.turnId);
    const knownCommands = new Set(local.filter(context =>
      runs.some(run => run.intent === 'steer' && run.commandId === context.commandId),
    ).map(context => context.commandId));
    const confirmed = events.length === contexts.length && events.every(event =>
      runs.some(run => run.id === event.runId && run.nativeMessageId === event.nativeId),
    );
    return { events, knownCommands, confirmed };
  };
}

export function syncSteering(runtime: Runtime, unfinished: AgentRunRef[] = []): void {
  const snapshot = runtime.snapshot;
  if (!snapshot || snapshot.conversationId !== runtime.host.view.session(runtime.context.session.id)?.nativeSessionId) return;
  const sessionId = runtime.context.session.id;
  const observed = new Set(unfinished.flatMap(run =>
    run.intent === 'steer' && run.nativeSessionId === snapshot.conversationId && run.nativeTurnId && run.nativeMessageId ? [run.nativeTurnId] : [],
  ));
  if (!runtime.steerInputs?.hasPending && !observed.size) return;
  runtime.steerInputs ??= inputs(runtime.host, sessionId, () => writableTurn(runtime)?.target);
  const active = writableTurn(runtime);
  if (active && !sameEndpoint(runtime.steerEndpoint, active)) runtime.steerInputs.reject('当前任务的终端或原生记录已改变，引导尚未发送');
  if (!active && (runtime.status.phase === 'idle' || runtime.status.phase === 'offline' || runtime.conflict)) {
    runtime.steerInputs.reject('当前任务已结束或改变，引导尚未发送');
  }
  for (const turn of mapLiveSnapshot(snapshot, sessionId).turns) {
    const target = { nativeSessionId: snapshot.conversationId, turnId: turn.id };
    if (turn.status || turn.handedOn) runtime.steerInputs.reject('当前任务已结束或改变，引导尚未发送', target);
    if (!observed.has(turn.id)) continue;
    if (turn.status === 'completed') runtime.steerInputs.finish(target, { type: 'run_completed' });
    else if (turn.status === 'failed') runtime.steerInputs.finish(target, { type: 'run_failed', error: turn.error });
    else if (turn.status === 'cancelled') runtime.steerInputs.finish(target, { type: 'run_cancelled', reason: turn.error });
  }
}
