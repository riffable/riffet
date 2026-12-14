import { setTimeout as delay } from 'node:timers/promises';
import { GROK_RUNTIME_BUDGET } from '@contracts';
import { waitFor } from '@riffet/plugin-api/kit';
import type { AgentContext, AgentHost, AgentInterruptOutcome, AgentStopOptions } from '@riffet/plugin-api/experimental/agent';
import { attach, changed, drain, requestInterrupt, type Hub } from './runtime.js';

/**
 * One Ctrl+C (Esc does not interrupt; a second press within a second quits the CLI), confirmed by the open turn's
 * end hook. A turn that ended before the key is `already_ended`; one nobody confirmed is an error, not a retry.
 */
export async function interrupt(hub: Hub, host: AgentHost, context: AgentContext, options: AgentStopOptions = {}): Promise<AgentInterruptOutcome> {
  if (options.clearPrompt) throw host.error('CLEAR_INPUT_UNSUPPORTED', 'Clear the Grok Build draft in the terminal', 409);
  if (options.expectedStop) throw host.error('TARGETED_STOP_UNSUPPORTED', 'Grok Build cannot atomically stop a specified turn', 409);
  const sessionId = context.session.id;
  requestInterrupt(hub, sessionId);
  const confirm = (outcome: AgentInterruptOutcome): AgentInterruptOutcome => {
    options.onConfirmed?.(outcome);
    return outcome;
  };
  const session = host.view.session(sessionId) ?? context.session;
  const nativeSessionId = session.nativeSessionId;
  const runtime = await attach(hub, host, sessionId);
  if (!runtime) return confirm({ kind: 'already_ended', ...(nativeSessionId ? { nativeSessionId } : {}) });
  await drain(hub, runtime);
  const sid = nativeSessionId ?? runtime.launch.nativeSessionId;
  const open = runtime.log.open().filter(turn => turn.nativeSessionId === sid).at(-1);
  const terminal = await host.terminals.get(runtime.launch.terminalId).catch(() => undefined);
  const readBusy = async () => {
    if (!terminal || terminal.state === 'exited') return false;
    const frame = await runtime.surface.capture(host.terminals, terminal, { fresh: true }).catch(() => undefined);
    return frame ? runtime.surface.inspect(frame, terminal, { observe: false }).state.busy : false;
  };
  const busy = await readBusy();
  if (!open && !busy) return confirm({ kind: 'already_ended', nativeSessionId: sid });

  const gap = runtime.lastCancelAt ? runtime.lastCancelAt + GROK_RUNTIME_BUDGET.interruptGapMs - Date.now() : 0;
  if (gap > 0) await delay(gap);
  await host.terminals.interact(runtime.launch.terminalId, async control => {
    await drain(hub, runtime);
    // Re-read under the lock: the turn may have ended while this waited.
    if (open && !runtime.log.isOpen(sid, open.promptId)) return;
    await host.checkStopTarget?.(sessionId, true);
    runtime.lastCancelAt = Date.now();
    await control.keys(['C-c']);
  });
  const ended = await waitFor(async () => {
    await drain(hub, runtime);
    if (open) return runtime.log.outcome(sid, open.promptId);
    const current = await host.terminals.get(runtime.launch.terminalId).catch(() => undefined);
    if (!current || current.state === 'exited') return { end: 'interrupted' as const, promptId: undefined };
    const frame = await runtime.surface.capture(host.terminals, current, { fresh: true }).catch(() => undefined);
    if (!frame) return false;
    const surface = runtime.surface.inspect(frame, current, { observe: false });
    return !surface.state.busy ? ({ end: 'cancelled' as const, promptId: undefined }) : false;
  }, { timeoutMs: GROK_RUNTIME_BUDGET.interruptConfirmMs, intervalMs: 150 });
  changed(hub, runtime);
  if (!ended) throw host.error('NATIVE_INTERRUPT_UNCONFIRMED', 'Grok Build has not confirmed that the turn stopped', 409);
  const turnId = open?.promptId;
  // The CLI exiting under the key ends the turn too (`interrupted`), as the stop asked.
  if (ended.end === 'cancelled' || ended.end === 'interrupted') return confirm({ kind: 'interrupted', ...(turnId ? { turnId } : {}), nativeSessionId: sid });
  return confirm({
    kind: 'already_ended', ...(turnId ? { turnId } : {}), nativeSessionId: sid, status: ended.end,
    ...('error' in ended && ended.error ? { error: ended.error } : {}),
  });
}
