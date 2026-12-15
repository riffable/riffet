import { isAfterWriteReceipt } from './surface-actuator.js';
import type { ComposerSurfaceSample, ComposerTxOptions, ComposerTxResult, PasteStep } from './surface-composer.js';
import type { TerminalSurfaceFrame, TerminalWriteReceipt } from './surface-grid.js';
import type { SurfaceReading } from './surface.js';
import { waitFor } from './wait-for.js';

const occupied = (reading: SurfaceReading) => reading.draft === 'foreignDraft' || reading.draft === 'ownedDraft';
const empty = (reading: SurfaceReading) => reading.draft === 'empty' || reading.draft === 'placeholder';

function versions(frame: TerminalSurfaceFrame) {
  return {
    ...(frame.surfaceEpoch !== undefined ? { expectSurfaceEpoch: frame.surfaceEpoch } : {}),
    ...(frame.outputRevision !== undefined ? { expectOutputRevision: frame.outputRevision } : {}),
  };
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
  const expired = () => now() >= lease.deadline;
  const initial = await read();
  const origin = initial.frame;
  if (!origin) return { status: 'blocked', reason: 'frame_unavailable', ...initial };
  const same = (frame: TerminalSurfaceFrame) => frame.terminalId === origin.terminalId && frame.paneId === origin.paneId
    && frame.epoch === origin.epoch && frame.streamId === origin.streamId && !frame.paneDead;
  const editable = ({ frame, reading, state }: Sample): boolean => !!frame && same(frame) && !frame.syncActive
    && !frame.passwordInput && reading.reason !== 'password_input' && reading.foreground !== 'busy'
    && reading.keyboard === 'main_composer' && !reading.zones.overlay && !submit.abortOverlay?.(frame, reading, state);
  const canStart = async (sample: Sample): Promise<boolean> => !!sample.frame && editable(sample) && empty(sample.reading)
    && (!options.requireBracketedPaste || sample.frame.modes?.bracketedPaste !== false)
    && (!options.canStart || await options.canStart(sample.frame, sample.reading, sample.state));
  const keys = async (value: string[], frame: TerminalSurfaceFrame) => {
    const opts = versions(frame);
    if (control.writeKeys) return control.writeKeys(value, opts);
    await control.keys(value, opts);
    return undefined;
  };
  let sample = initial;
  let receipt: TerminalWriteReceipt | undefined;
  const waitForInput = async (accept: (value: Ready) => boolean | Promise<boolean>) => {
    const result = await waitFor<Ready | 'aborted'>(async () => {
      if (expired() || await abortCheck?.()) return 'aborted';
      sample = await read();
      const { frame, reading } = sample;
      if (expired() || await abortCheck?.()) return 'aborted';
      if (!frame) return false;
      if (!same(frame) || frame.passwordInput || reading.reason === 'password_input') return 'aborted';
      if (frame.syncActive || !isAfterWriteReceipt(frame, receipt)) return false;
      if (reading.keyboard === 'dialog' || reading.keyboard === 'terminal_blocker' || reading.zones.overlay) return 'aborted';
      const current = { ...sample, frame };
      return editable(current) && await accept(current) ? current : false;
    }, { timeoutMs: Math.min(timeoutMs, Math.max(0, lease.deadline - now())), intervalMs, wake, maxStallAllowanceMs: 0 });
    return result && result !== 'aborted' ? result : undefined;
  };

  if (origin.passwordInput || initial.reading.reason === 'password_input') return { status: 'blocked', reason: 'password_input', ...initial };
  if (options.requireBracketedPaste && origin.modes?.bracketedPaste === false) {
    return { status: 'blocked', reason: 'bracketed_paste_disabled', ...initial };
  }
  if (occupied(initial.reading)) {
    const reset = lease.reset;
    if (!reset?.authorized || !reset.keys.length || !editable(initial) || initial.reading.foreground !== 'ready'
      || expired() || await abortCheck?.() || !reset.canReset(origin, initial.reading, initial.state)) {
      return { status: 'blocked', reason: 'foreign_draft', ...initial };
    }
    // The same keys can trigger an unrelated action once the input becomes empty.
    // Only a rejection of the write itself proves no bytes were sent.
    try {
      receipt = await keys([...reset.keys], origin);
    } catch (error) {
      if ((error as { code?: string })?.code === 'SURFACE_EPOCH_MISMATCH') return { status: 'blocked', reason: 'surface_epoch_changed', ...initial };
      throw error;
    }
    if (receipt?.writeComplete === false || !await waitForInput(canStart)) {
      return { status: 'blocked', reason: 'reset_unconfirmed', ...sample };
    }
  } else if (!await canStart(sample)) {
    return { status: 'blocked', reason: 'precheck_rejected', ...sample };
  }
  if (await abortCheck?.() || expired()) return { status: 'blocked', reason: 'precheck_rejected', ...sample };
  await options.commitFence();
  const steps: readonly PasteStep<T>[] = options.codec?.chunk?.(options.text) ?? [{ kind: 'text', text: options.text }];
  let accumulated = '';
  let staged: Ready | undefined;
  const accepts = ({ frame, reading, state }: Ready, step: PasteStep<T>) =>
    step.verify ? step.verify(frame, reading, accumulated, state) : occupied(reading);
  const interrupted = (reason: string): ComposerTxResult<T> => ({ status: 'withdrawn', clean: false, reason, ...sample, receipt });
  for (const [index, step] of steps.entries()) {
    // A version refusal proves the host enqueued zero bytes. Never replay a partial or unknown write.
    for (let validation = 0; ; validation++) {
      if (!sample.frame || await abortCheck?.() || expired()) return interrupted('stage_aborted');
      const opts = { ...versions(sample.frame),
        ...(options.requireBracketedPaste || origin.modes?.bracketedPaste ? { requireBracketedPaste: true } : {}) };
      try {
        if (control.writePaste) receipt = await control.writePaste(step.text, false, opts);
        else { await control.paste(step.text, false, opts); receipt = undefined; }
        break;
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (index === 0 && code === 'PASTE_MODE_INACTIVE') return { status: 'blocked', reason: 'bracketed_paste_disabled', ...sample };
        if (index !== 0 || code !== 'SURFACE_EPOCH_MISMATCH') throw error;
        if (validation || expired() || !await canStart(sample = await read())) {
          return { status: 'blocked', reason: 'surface_epoch_changed', ...sample };
        }
      }
    }
    if (receipt?.writeComplete === false) return interrupted('write_failed');
    lease.onPaste?.(receipt);
    if (step.kind === 'text') accumulated += step.text;
    staged = await waitForInput(value => accepts(value, step));
    if (!staged) return interrupted('stage_aborted');
  }
  const last = steps.at(-1);
  if (!last || !staged) return interrupted('stage_empty');
  const recheck = async () => {
    sample = await read();
    const { frame } = sample;
    const next = frame && { ...sample, frame };
    return next && editable(next) && isAfterWriteReceipt(next.frame, receipt) && accepts(next, last) ? next : undefined;
  };
  const cooldown = submit.postPasteCooldownMs;
  if (cooldown) {
    await new Promise(resolve => setTimeout(resolve, Math.min(cooldown, Math.max(0, lease.deadline - now()))));
    staged = await recheck();
  }
  for (let validation = 0; ; validation++) {
    if (!staged || await abortCheck?.() || expired() || !lease.beforeEnter(staged.frame, staged.reading, staged.state)) {
      return { status: 'unconfirmed', reason: 'submission_aborted', enterCount: 0, ...sample, receipt };
    }
    try {
      const enter = await keys([submit.enterKey ?? 'Enter'], staged.frame);
      if (enter?.writeComplete === false) {
        return { status: 'unconfirmed', reason: 'write_failed', enterCount: 1, ...staged, receipt: enter };
      }
      return { status: 'submitted', enterCount: 1, ...staged, receipt: enter };
    } catch (error) {
      if ((error as { code?: string })?.code !== 'SURFACE_EPOCH_MISMATCH') throw error;
      if (validation || expired()) return { status: 'unconfirmed', reason: 'write_failed', enterCount: 0, ...sample, receipt };
      staged = await recheck();
    }
  }
}
