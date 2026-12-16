import { isAfterWriteReceipt } from './surface-actuator.js';
import type { ComposerTxBlockReason, ComposerSurfaceSample, ComposerTxOptions, ComposerTxResult, PasteStep } from './surface-composer.js';
import type { TerminalSurfaceFrame, TerminalWriteReceipt } from './surface-grid.js';
import type { SurfaceReading } from './surface.js';
import { waitFor } from './wait-for.js';

const occupied = (reading: SurfaceReading) => reading.draft === 'foreignDraft' || reading.draft === 'ownedDraft';
const empty = (reading: SurfaceReading) => reading.draft === 'empty' || reading.draft === 'placeholder';
const QUIET_MS = 25;
const quiet = (frame: TerminalSurfaceFrame) =>
  frame.coverage !== 'continuous' || frame.quietMs === undefined || frame.quietMs >= QUIET_MS;

function versions(frame: TerminalSurfaceFrame) {
  return {
    ...(frame.surfaceEpoch !== undefined ? { expectSurfaceEpoch: frame.surfaceEpoch } : {}),
    ...(frame.outputRevision !== undefined ? { expectOutputRevision: frame.outputRevision } : {}),
  };
}

function advanced(a: TerminalSurfaceFrame, b: TerminalSurfaceFrame): boolean {
  if (a.outputRevision !== undefined && (b.outputRevision === undefined || b.outputRevision < a.outputRevision)) return false;
  if (a.surfaceEpoch !== undefined && (b.surfaceEpoch === undefined || b.surfaceEpoch < a.surfaceEpoch)) return false;
  return (a.outputRevision !== undefined && b.outputRevision !== a.outputRevision)
    || (a.surfaceEpoch !== undefined && b.surfaceEpoch !== a.surfaceEpoch);
}

// Compare two observations of the editor, never the rendered text with the original prompt (chips, wrapping).
function changedDraft(previous: SurfaceReading, current: SurfaceReading): boolean {
  if (empty(previous)) return occupied(current);
  return occupied(previous) && (empty(current) || (occupied(current) && previous.draftText !== current.draftText));
}

/** One input lease. The CLI may redraw or change focus independently of the PTY writer. */
export async function submitExclusive<T>(
  options: ComposerTxOptions<T>, lease: NonNullable<ComposerTxOptions<T>['exclusive']>,
  timeoutMs: number, intervalMs: number,
): Promise<ComposerTxResult<T>> {
  const { read, control, now = Date.now, abortCheck, submit, wake } = options;
  if (submit.mode !== 'single' || options.stageRetries || options.wipe || submit.isTaken || !Number.isFinite(lease.deadline)) {
    throw new Error('Exclusive submission requires a finite deadline, single Enter and confirmation outside the lease');
  }
  type Sample = ComposerSurfaceSample<T>;
  type Ready = Sample & { frame: TerminalSurfaceFrame };
  type Gate = (value: Ready) => boolean | 'aborted' | Promise<boolean>;
  const cancelled = async () => await abortCheck?.() || now() >= lease.deadline;
  const initial = await read();
  const origin = initial.frame;
  if (!origin) return { status: 'blocked', reason: 'frame_unavailable', ...initial };
  const same = (frame: TerminalSurfaceFrame) => frame.terminalId === origin.terminalId && frame.paneId === origin.paneId
    && frame.epoch === origin.epoch && frame.streamId === origin.streamId && !frame.paneDead;
  const requirePaste = options.requireBracketedPaste || origin.modes?.bracketedPaste;
  const pasteReady = (frame: TerminalSurfaceFrame) => !requirePaste || frame.modes?.bracketedPaste !== false;
  const canStart: Gate = ({ frame, reading, state }) => empty(reading) && pasteReady(frame)
    && (!options.canStart || options.canStart(frame, reading, state));
  const keys = async (value: string[], frame: TerminalSurfaceFrame) => {
    const opts = versions(frame);
    if (control.writeKeys) return control.writeKeys(value, opts);
    await control.keys(value, opts);
    return undefined;
  };
  let sample = initial;
  let receipt: TerminalWriteReceipt | undefined;
  const blocked = (reason: ComposerTxBlockReason): ComposerTxResult<T> =>
    ({ status: 'blocked', reason, ...sample });

  // A synchronised redraw can be incomplete. On a complete frame, loss of the target
  // always wins over transient transcript growth, even if both happen in the same frame.
  const settle = async (accept: Gate, { first, after, preserve, until = lease.deadline, needQuiet = false }: {
    first?: Ready; after?: TerminalWriteReceipt; preserve?: SurfaceReading; until?: number; needQuiet?: boolean;
  }): Promise<Ready | undefined> => {
    const probe = async (): Promise<Ready | 'aborted' | false> => {
      if (await cancelled()) return 'aborted';
      sample = first ?? await read();
      first = undefined;
      const { frame, reading, state } = sample;
      if (await cancelled()) return 'aborted';
      if (!frame) return false;
      if (!same(frame) || frame.passwordInput || reading.reason === 'password_input') return 'aborted';
      if (frame.syncActive || !isAfterWriteReceipt(frame, after)) return false;
      if (reading.keyboard === 'dialog' || reading.keyboard === 'terminal_blocker' || reading.keyboard === 'subagent_composer'
        || reading.zones.overlay || submit.abortOverlay?.(frame, reading, state)
        || (preserve && changedDraft(preserve, reading))) return 'aborted';
      if (reading.reason === 'output_growth') return false;
      // Claude can paint a busy status on an empty editor while restoring a session.
      // Wait without writing. A live turn revokes authorization through abortCheck.
      if (reading.foreground === 'busy') return empty(reading) ? false : 'aborted';
      if (reading.keyboard !== 'main_composer' || (needQuiet && !quiet(frame))) return false;
      const current = { ...sample, frame };
      const accepted = await accept(current);
      return accepted === true ? current : accepted;
    };
    // waitFor normally retries a thrown probe. A revoked control or a failed authorization
    // must end this interaction. Missing frames are reported by read() as samples without a frame.
    const result = await waitFor(() => probe().catch(error => ({ error })), {
      timeoutMs: Math.min(timeoutMs, Math.max(0, until - now())), intervalMs, wake, maxStallAllowanceMs: 0,
    });
    if (result && typeof result === 'object' && 'error' in result) throw result.error;
    return result && result !== 'aborted' ? result : undefined;
  };

  // Only mux refusals before enqueue allow another attempt. Every retry needs
  // a newer version in this lease and the same editor contents as before the refusal.
  const write = async (
    target: Ready, kind: 'reset' | 'paste' | 'enter', verify: Gate,
    send: (frame: TerminalSurfaceFrame) => Promise<TerminalWriteReceipt | undefined>,
  ) => {
    const until = Math.min(lease.deadline, now() + timeoutMs);
    for (;;) {
      if (await cancelled() || (kind === 'enter' && !lease.beforeEnter(target.frame, target.reading, target.state))) {
        return { ok: false, reason: 'precheck_rejected' } as const;
      }
      try {
        const written = await send(target.frame);
        return { ok: true, receipt: written } as const;
      } catch (error) {
        const code = (error as { code?: string })?.code;
        const modeOff = kind === 'paste' && code === 'PASTE_MODE_INACTIVE';
        if (!modeOff && code !== 'SURFACE_EPOCH_MISMATCH') throw error;
        const reason = modeOff ? 'bracketed_paste_disabled' : 'surface_epoch_changed';
        if (now() >= until) return { ok: false, reason } as const;
        const next = await settle(verify, { preserve: target.reading, after: receipt, needQuiet: true, until });
        if (!next || now() >= until || !advanced(target.frame, next.frame)) return { ok: false, reason } as const;
        target = next;
      }
    }
  };

  if (origin.passwordInput || initial.reading.reason === 'password_input') return blocked('password_input');
  const reset = lease.reset;
  const replacing = occupied(initial.reading);
  const canReset: Gate = ({ frame, reading, state }) => {
    if (!pasteReady(frame)) return false;
    return reading.foreground === 'ready' && occupied(reading) && reset?.canReset(frame, reading, state) || 'aborted';
  };
  if (replacing && (!reset?.authorized || !reset.keys.length)) return blocked('foreign_draft');
  let ready = await settle(replacing ? canReset : canStart, {
    first: { ...initial, frame: origin }, preserve: initial.reading, needQuiet: true,
  });
  if (!ready) return blocked(!pasteReady(origin) ? 'bracketed_paste_disabled' : replacing ? 'foreign_draft' : 'precheck_rejected');
  if (replacing && reset) {
    const cleared = await write(ready, 'reset', canReset, frame => keys([...reset.keys], frame));
    if (!cleared.ok) return blocked(cleared.reason);
    receipt = cleared.receipt;
    if (receipt?.writeComplete === false) return blocked('reset_unconfirmed');
    ready = await settle(canStart, { after: receipt, needQuiet: true });
    if (!ready) return blocked('reset_unconfirmed');
  }
  if (await cancelled()) return blocked('precheck_rejected');
  await options.commitFence();
  const steps: readonly PasteStep<T>[] = options.codec?.chunk?.(options.text) ?? [{ kind: 'text', text: options.text }];
  let accumulated = '';
  let verify = canStart;
  const interrupted = (reason: string): ComposerTxResult<T> => ({ status: 'withdrawn', clean: false, reason, ...sample, receipt });
  if (!steps.length) return interrupted('stage_empty');
  for (const [index, step] of steps.entries()) {
    const pasted = await write(ready, 'paste', value => pasteReady(value.frame) && verify(value), async frame => {
      const opts = { ...versions(frame), ...(requirePaste ? { requireBracketedPaste: true } : {}) };
      if (control.writePaste) return control.writePaste(step.text, false, opts);
      await control.paste(step.text, false, opts);
      return undefined;
    });
    if (!pasted.ok) return index === 0 ? blocked(pasted.reason) : interrupted('stage_aborted');
    receipt = pasted.receipt;
    if (receipt?.writeComplete === false) return interrupted('write_failed');
    lease.onPaste?.(receipt);
    if (step.kind === 'text') accumulated += step.text;
    verify = ({ frame, reading, state }) => step.verify ? step.verify(frame, reading, accumulated, state) : occupied(reading);
    ready = await settle(verify, { after: receipt });
    if (!ready) return interrupted('stage_aborted');
  }
  const unconfirmed = (reason: string): ComposerTxResult<T> => ({ status: 'unconfirmed', reason, enterCount: 0, ...sample, receipt });
  const cooldown = submit.postPasteCooldownMs;
  if (cooldown) {
    await new Promise(resolve => setTimeout(resolve, Math.min(cooldown, Math.max(0, lease.deadline - now()))));
    ready = await settle(verify, { after: receipt, preserve: ready.reading });
    if (!ready) return unconfirmed('submission_aborted');
  }
  const enter = await write(ready, 'enter', verify, frame => keys([submit.enterKey ?? 'Enter'], frame));
  if (!enter.ok) return unconfirmed(enter.reason === 'precheck_rejected' ? 'submission_aborted' : 'write_failed');
  if (enter.receipt?.writeComplete === false) {
    return { status: 'unconfirmed', reason: 'write_failed', enterCount: 1, ...sample, receipt: enter.receipt };
  }
  return { status: 'submitted', enterCount: 1, ...sample, receipt: enter.receipt };
}
