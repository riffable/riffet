import { GROK_RUNTIME_BUDGET } from '@contracts';
import { runInterruptTransaction, type SurfaceReading } from '@riffet/plugin-api/kit';
import type { AgentContext, AgentHost, AgentInterruptOutcome, AgentStopOptions } from '@riffet/plugin-api/experimental/agent';
import { attach, changed, drain, requestInterrupt, watch, type Hub } from './runtime.js';
import type { GrokSurface } from './screen.js';
import type { GrokTurnEnd } from './turns.js';

const EXITED_READING: SurfaceReading = {
  zones: {},
  keyboard: 'unknown',
  foreground: 'unknown',
  background: 'unknown',
  draft: 'unknown',
  reason: 'pane_dead',
  escalationReady: false,
};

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
  if (!terminal || terminal.state === 'exited') {
    return confirm({ kind: 'already_ended', ...(open ? { turnId: open.promptId } : {}), nativeSessionId: sid });
  }
  const initialFrame = await runtime.surface.capture(host.terminals, terminal, { fresh: true }).catch(() => undefined);
  const busy = initialFrame ? runtime.surface.inspect(initialFrame, terminal, { observe: false }).state.busy : false;
  if (!open && !busy) return confirm({ kind: 'already_ended', nativeSessionId: sid });

  let resolvedOutcome: { readonly end: GrokTurnEnd; readonly error?: string } | undefined;
  let latestSurface: GrokSurface | undefined;
  let terminalExited = false;

  const tx = await runtime.surface.withInteraction(() => {
    runtime.pushedFrame = undefined;
    return host.terminals.interact(runtime.launch.terminalId, async control => {
    const surfaceWake = runtime.surface.createWake(host.terminals, runtime.launch.terminalId, {
      mode: 'sync_or_quiet',
      quietMs: 30,
      maxIntervalMs: 80,
      deltaOnly: true,
      watchRowsFromBottom: 18,
    });
    const sessionWake = watch(hub, sessionId);
    const wake = (notify: () => void) => {
      const stopSurface = surfaceWake?.(notify);
      const stopSession = sessionWake(notify);
      return () => {
        stopSurface?.();
        stopSession();
      };
    };

    return runInterruptTransaction({
      control,
      key: 'C-c',
      maxAttempts: 1,
      minRepeatGapMs: GROK_RUNTIME_BUDGET.interruptGapMs,
      lastInterruptAt: runtime.lastCancelAt,
      attemptTimeoutMs: GROK_RUNTIME_BUDGET.interruptConfirmMs,
      intervalMs: 100,
      wake,
      read: async () => {
        const current = await host.terminals.get(runtime.launch.terminalId).catch(() => undefined);
        if (!current || current.state === 'exited') {
          terminalExited = true;
          latestSurface = undefined;
          return { reading: EXITED_READING };
        }
        const frame = await runtime.surface.capture(host.terminals, current, { control }).catch(() => undefined);
        const surface = runtime.surface.inspect(frame, current, { observe: false });
        latestSurface = surface;
        return { frame, reading: surface.reading };
      },
      beforeWrite: async () => {
        await host.checkStopTarget?.(sessionId, true);
        runtime.lastCancelAt = Date.now();
      },
      checkOutcome: async (frame, _reading, attempt) => {
        await drain(hub, runtime);
        if (open) {
          const outcome = runtime.log.outcome(sid, open.promptId);
          if (outcome) {
            resolvedOutcome = outcome;
            if (attempt === 0) return 'already_ended';
            return outcome.end === 'cancelled' || outcome.end === 'interrupted' ? 'confirmed' : 'already_ended';
          }
          if (terminalExited || frame?.paneDead) {
            resolvedOutcome = { end: 'interrupted' };
            return attempt === 0 ? 'already_ended' : 'confirmed';
          }
          return false;
        }
        if (terminalExited || frame?.paneDead) {
          resolvedOutcome = { end: 'interrupted' };
          return attempt === 0 ? 'already_ended' : 'confirmed';
        }
        if (frame && latestSurface && !latestSurface.state.busy) {
          resolvedOutcome = { end: 'cancelled' };
          return attempt === 0 ? 'already_ended' : 'confirmed';
        }
        return false;
      },
    });
    });
  });

  if (tx.lastInterruptAt !== undefined) runtime.lastCancelAt = tx.lastInterruptAt;
  changed(hub, runtime);

  if (tx.status === 'write_failed' && tx.error) throw tx.error;
  if (tx.status === 'confirmed' || tx.status === 'already_ended') {
    if (!open) {
      if (tx.attempts === 0) return confirm({ kind: 'already_ended', nativeSessionId: sid });
      return confirm({ kind: 'interrupted', nativeSessionId: sid });
    }
    if (resolvedOutcome) {
      // The CLI exiting under the key ends the turn too (`interrupted`), as the stop asked.
      if (resolvedOutcome.end === 'cancelled' || resolvedOutcome.end === 'interrupted') {
        return confirm({ kind: 'interrupted', turnId: open.promptId, nativeSessionId: sid });
      }
      return confirm({
        kind: 'already_ended',
        turnId: open.promptId,
        nativeSessionId: sid,
        status: resolvedOutcome.end,
        ...(resolvedOutcome.error ? { error: resolvedOutcome.error } : {}),
      });
    }
  }

  throw host.error('NATIVE_INTERRUPT_UNCONFIRMED', 'Grok Build has not confirmed that the turn stopped', 409);
}
