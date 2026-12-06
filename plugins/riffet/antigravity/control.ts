import { setTimeout as delay } from 'node:timers/promises';
import { waitFor } from '@riffet/plugin-api/kit';
import type { AgentContext, AgentHost, AgentStopOptions } from '@riffet/plugin-api/experimental/agent';
import { editableComposer, emptyComposer, wipeComposer } from './composer.js';
import { required } from './lifecycle.js';
import { changed, foregroundIdle, latestTurn, loadContext, nativeStatus, owned, type Hub, type Runtime } from './runtime.js';
import { refresh } from './poll.js';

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

export async function interrupt(hub: Hub, host: AgentHost, context: AgentContext, options: AgentStopOptions = {}) {
  if (options.clearPrompt) throw host.error('CLEAR_INPUT_UNSUPPORTED', 'Clear the Antigravity draft in the terminal', 409);
  if (options.expectedStop) {
    throw host.error('TARGETED_STOP_UNSUPPORTED', 'Antigravity cannot atomically stop a specified execution', 409);
  }
  const initialSession = host.view.session(context.session.id);
  const initialTerminal = initialSession?.terminalId
    ? await host.terminals.get(initialSession.terminalId).catch(() => undefined)
    : undefined;
  if (!initialSession?.terminalId || !initialTerminal || initialTerminal.state === 'exited') {
    const existing = hub.runtimes.get(context.session.id);
    if (existing) await refresh(hub, existing).catch(() => undefined);
    return;
  }
  let runtime: Runtime;
  try {
    runtime = await required(hub, host, context);
  } catch (error) {
    const latest = host.view.session(context.session.id);
    if (!latest?.nativeSessionId) {
      const existing = hub.runtimes.get(context.session.id);
      const code = (error as { code?: unknown }).code;
      if (
        code === 'AGY_NOT_RUNNING' ||
        (code === 'CLI_INTERACTION_REQUIRED' && existing?.status.requiredAction?.reason === 'setup')
      ) {
        return;
      }
      if (code === 'CLI_BUSY') {
        const pending = await host.runs.find(context.session.id, { unfinished: true });
        if (!pending.some(run => run.nativeInputBoundary && !run.queueReleasedAt)) return;
      }
    }
    throw error;
  }
  // On the first send, the model can already be streaming before the status hook binds its cascade.
  let id = host.view.session(context.session.id)?.nativeSessionId;
  if (!id) {
    const pending = await host.runs.find(context.session.id, { unfinished: true });
    if (!pending.some(run => run.nativeInputBoundary && !run.queueReleasedAt)) return;
    id = await waitFor(async () => {
      await refresh(hub, runtime);
      return host.view.session(context.session.id)?.nativeSessionId;
    }, { timeoutMs: 3_000, intervalMs: 200 });
    if (!id) {
      await host.terminals.interact(runtime.launch.terminalId, async control => {
        await owned(runtime);
        await refresh(hub, runtime);
        id = host.view.session(context.session.id)?.nativeSessionId;
        if (id) return;
        const status = await nativeStatus(runtime);
        const screen = await control.screen().catch(() => undefined);
        if (!status?.conversation_id && foregroundIdle(runtime, status) && !runtime.snapshot) {
          if (emptyComposer(screen)) return;
          if (editableComposer(screen)) {
            const wiped = await wipeComposer(control, async () => {
              const current = await nativeStatus(runtime).catch(() => undefined);
              return Boolean(
                runtime.stopped ||
                host.view.session(context.session.id)?.nativeSessionId ||
                current?.conversation_id ||
                !foregroundIdle(runtime, current) ||
                runtime.snapshot,
              );
            });
            if (wiped.cleared) return;
          }
        }
        throw host.error('NATIVE_INTERRUPT_UNCONFIRMED', 'Antigravity has not identified the conversation to stop', 409);
      });
      if (!id) {
        await refresh(hub, runtime);
        changed(hub, runtime);
        return;
      }
    }
  }
  const cascadeId = id;
  runtime.cancelling = true;
  runtime.steerInputs?.reject('当前任务正在停止，引导尚未发送');
  try {
    await host.terminals.interact(runtime.launch.terminalId, async control => {
      await owned(runtime);
      const status = await nativeStatus(runtime);
      if (runtime.stopped || status?.conversation_id !== cascadeId
        || host.view.session(context.session.id)?.nativeSessionId !== cascadeId) {
        throw host.error('AGY_IDENTITY_CONFLICT', 'The Antigravity terminal changed conversation', 409);
      }
      runtime.snapshot = await runtime.rpc!.snapshot(cascadeId);
      const latest = latestTurn(runtime.snapshot, context.session.id);
      const execution = latest && !latest.status && !foregroundIdle(runtime, status) ? latest.id : undefined;
      runtime.stream?.abort();
      await runtime.rpc!.call('CancelCascadeInvocation', { cascadeId, killBackgroundTasks: true });
      // An active execution can go idle before its durable end arrives. Keep the pane exclusive
      // until its end or a successor appears. Without an execution, check that both native views are idle.
      for (let attempt = 0; attempt < 15; attempt++) {
        runtime.snapshot = await runtime.rpc!.snapshot(cascadeId);
        const latest = latestTurn(runtime.snapshot, context.session.id);
        if (execution && latest && latest.id !== execution) return;
        const stopped = execution
          ? latest?.id === execution && latest.status && runtime.snapshot.status === 'CASCADE_RUN_STATUS_IDLE'
          : foregroundIdle(runtime, await nativeStatus(runtime));
        if (stopped) {
          const screen = await control.screen();
          if (/esc to cancel/i.test(screen ?? '')) await control.keys(['Escape']);
          return;
        }
        await delay(200);
      }
      throw host.error('NATIVE_INTERRUPT_UNCONFIRMED', 'Antigravity has not confirmed that the task stopped', 409);
    });
  } finally {
    runtime.cancelling = false;
    await refresh(hub, runtime);
    changed(hub, runtime);
  }
}
