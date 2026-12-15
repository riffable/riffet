import { describe, expect, it, vi } from 'vitest';
import { AppError } from './errors.js';
import { actKeys, actPaste, runInterruptTransaction } from './surface-actuator.js';
import {
  confirmSubmittedComposer,
  matchesDraftCodec,
  stageAndSubmitComposer,
  type DraftCodec,
} from './surface-composer.js';
import {
  decodeSurfaceGrid,
  type CellGrid,
  type CellGridRow,
  type TerminalSurfaceFrame,
  type TerminalSurfaceModes,
  type TerminalWriteReceipt,
} from './surface-grid.js';
import { navigateSurface, readSurfaceNode, type SurfaceNavigationGraph } from './surface-navigation.js';
import { extractSurfaceScene } from './surface-scene.js';
import {
  formatSurfaceSceneForAgent,
  locateBoxedPrompt,
  serializeGridRowsWithSgr,
} from './surface-widgets.js';
import {
  SurfaceSession,
  type SurfaceBinding,
  type SurfaceTerminalPort,
  type SurfaceWatchOptions,
} from './surface-session.js';
import {
  formatDecisionEvent,
  formatSurfaceTrace,
  parseDecisionEvent,
  parseSurfaceTrace,
  replaySurfaceFrames,
  replaySurfaceTrace,
  type SurfaceDecisionRecord,
  type SurfaceTraceHeader,
} from './surface-trace.js';
import {
  readSurface,
  surfaceFrameFromString,
  SurfaceTracker,
  UNKNOWN_ESCALATION_MS,
  type SurfaceStringOptions,
  type TuiSurfaceProfile,
} from './surface.js';

const RULE = '─────────────────────';

const RULE_PATTERN = /^─{8,}$/;

const profile: TuiSurfaceProfile = {
  supportedBuffers: ['normal'],
  allowSoftwareCursor: true,
  placeholderStyles: ['dim'],
  locateComposer(grid) {
    const top = Array.from({ length: grid.rows }, (_, y) => y).find(y => RULE_PATTERN.test(grid.rowText(y)?.trimEnd() ?? ''));
    if (top === undefined) return undefined;
    let bottom = top + 2;
    while (bottom < grid.rows && !RULE_PATTERN.test(grid.rowText(bottom)?.trimEnd() ?? '')) bottom++;
    if (bottom >= grid.rows || grid.cell(0, top + 1)?.char !== '❯') return undefined;
    return {
      top, bottom: bottom + 1, left: 0, right: grid.cols,
      input: { top: top + 1, bottom, left: 2, right: grid.cols },
      continuationLeft: 2,
      hint: { x: 2, y: top + 1 },
    };
  },
  locateStatus(grid, composer) {
    return composer.top >= 2 ? { left: 0, right: grid.cols, top: composer.top - 2, bottom: composer.top } : undefined;
  },
  locateOverlay(grid) {
    const top = Array.from({ length: grid.rows }, (_, y) => y).find(y => grid.rowText(y)?.startsWith('Approve:'));
    return top === undefined ? undefined : { left: 0, right: grid.cols, top, bottom: grid.rows };
  },
  foreground(grid, { status }) {
    const line = status && grid.rowText(status.bottom - 1);
    if (line?.startsWith('Working…')) return 'busy';
    if (line?.startsWith('  ')) return 'ambiguous';
    return 'ready';
  },
  background: () => 'none',
};

function makeFrame(opts: {
  status?: string;
  draftLines?: readonly string[];
  footer?: string;
  terminalId?: string;
  paneId?: string;
  epoch?: number;
  frameId?: number;
  outputRevision?: number;
  capturedAt?: number;
  quietMs?: number;
  coverage?: 'continuous' | 'gap' | 'detached';
  cols?: number;
  cursorX?: number;
  cursorY?: number;
  passwordInput?: boolean;
  syncActive?: boolean;
  modes?: TerminalSurfaceModes;
  softWrappedRows?: ReadonlySet<number>;
} = {}): TerminalSurfaceFrame {
  const cols = opts.cols ?? 60;
  const ruleLine = '─'.repeat(Math.min(RULE.length, cols));
  const draftLines = opts.draftLines ?? [''];
  const lines = [
    'Transcript',
    '',
    opts.status ?? 'Ready',
    ruleLine,
    `❯ ${draftLines[0] ?? ''}`,
    ...draftLines.slice(1).map(line => `  ${line}`),
    ruleLine,
    opts.footer ?? 'Enter:send',
  ];
  const cursorY = opts.cursorY ?? 4;
  const cursorX = opts.cursorX ?? 2 + (draftLines[0]?.length ?? 0);
  const base = surfaceFrameFromString(lines.join('\n'), {
    cols,
    styleAvailable: true,
    terminalId: opts.terminalId ?? 'term-1',
    paneId: opts.paneId ?? 'pane-1',
    epoch: opts.epoch ?? 1,
    frameId: opts.frameId ?? 1,
    capturedAt: opts.capturedAt ?? 1_000,
    cursorVisible: true,
    cursorX,
    cursorY,
    passwordInput: opts.passwordInput,
    modes: opts.modes,
  });
  let grid: CellGrid = base.grid;
  if (opts.softWrappedRows) {
    const wrapped = opts.softWrappedRows;
    grid = {
      cols: base.grid.cols,
      rows: base.grid.rows,
      styleAvailable: base.grid.styleAvailable,
      truncated: base.grid.truncated,
      row(y): CellGridRow | undefined {
        const inner = base.grid.row(y);
        return inner ? { ...inner, softWrapped: wrapped.has(y) } : undefined;
      },
      cell: (x, y) => base.grid.cell(x, y),
      rowText: y => base.grid.rowText(y),
      styledRuns: y => base.grid.styledRuns(y),
      plainText: () => base.grid.plainText(),
    };
  }
  return {
    ...base,
    grid,
    coverage: opts.coverage ?? 'continuous',
    ...(opts.outputRevision !== undefined ? { outputRevision: opts.outputRevision } : {}),
    ...(opts.quietMs !== undefined ? { quietMs: opts.quietMs } : {}),
    ...(opts.syncActive !== undefined ? { syncActive: opts.syncActive } : {}),
  };
}

describe('SurfaceSession', () => {
  const binding: SurfaceBinding = { id: 'term-1', epoch: 1, paneId: 'pane-1' };

  it('wakes waitForFrame immediately on watchSurface push without waiting for fallbackIntervalMs', async () => {
    const listeners = new Set<(frame: TerminalSurfaceFrame, reason?: string) => void>();
    const frame1 = makeFrame({ frameId: 1, outputRevision: 1, draftLines: [''] });
    const frame2 = makeFrame({ frameId: 2, outputRevision: 2, draftLines: ['hello'], syncActive: false });
    const surfaceFrame = vi.fn(async () => frame1);
    const port: SurfaceTerminalPort = {
      surfaceFrame,
      watchSurface: (_id, listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    const session = new SurfaceSession(port, profile);

    const startedAt = Date.now();
    const pending = session.waitForFrame(
      binding,
      (_frame, reading) => (reading.draftText === 'hello' ? 'matched' : false),
      { timeoutMs: 3_000, fallbackIntervalMs: 2_500, afterFrameId: 1, afterRevision: 1 },
    );

    setTimeout(() => {
      for (const listener of listeners) listener(frame2, 'sync');
    }, 10);

    const result = await pending;
    expect(result?.value).toBe('matched');
    expect(result?.frame.frameId).toBe(2);
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(listeners.size).toBe(0);
    // Pushed frame bypassed an extra RPC capture.
    expect(surfaceFrame).toHaveBeenCalledTimes(1);
  });

  it('rejects stale epoch or paneId frames in capture, resolve, and waitForFrame', async () => {
    const staleEpoch = makeFrame({ epoch: 2, frameId: 2 });
    const stalePane = makeFrame({ paneId: 'pane-2', frameId: 3 });
    const port: SurfaceTerminalPort = {
      surfaceFrame: vi.fn(async () => staleEpoch),
    };
    const session = new SurfaceSession(port, profile);

    expect(await session.capture(binding)).toBeUndefined();
    await expect(session.capture(binding, { throwOnStale: true })).rejects.toThrow(AppError);
    expect(session.resolve(stalePane, binding).reading).toMatchObject({ keyboard: 'unknown', reason: 'stale_frame' });
    await expect(session.waitForFrame(binding, () => true, {
      timeoutMs: 500,
      fallbackIntervalMs: 50,
      throwOnStale: true,
    })).rejects.toMatchObject({ code: 'TERMINAL_INTERACTION_STALE', statusCode: 409 });
  });

  it('falls back to screen() when surfaceFrame is absent and uses a non-overlapping fallback poll when watchSurface is absent', async () => {
    const raw = ['Transcript', '', 'Ready', RULE, '❯ ok', RULE, 'Enter:send'].join('\n');
    const port: SurfaceTerminalPort = {
      screen: vi.fn(async () => raw),
    };
    const session = new SurfaceSession(port, profile);
    expect(session.createWake('term-1')).toBeUndefined();

    const seen: TerminalSurfaceFrame[] = [];
    const stop = session.watch('term-1', frame => { seen.push(frame); }, {
      fallbackPollMs: 15,
      getBinding: () => binding,
    });
    await new Promise(resolve => setTimeout(resolve, 60));
    stop();
    expect(seen.length).toBeGreaterThanOrEqual(1);
    expect(seen[0]!.frameId).toBeGreaterThanOrEqual(1);
    expect(seen[0]!.terminalId).toBe('term-1');
    session.dispose();
  });
});

describe('stageAndSubmitComposer', () => {
  const defaultModes: TerminalSurfaceModes = {
    bracketedPaste: true,
    applicationCursor: false,
    focusReporting: false,
    kittyKeyboardFlags: 0,
  };

  it('blocks on passwordInput before commitFence and performs zero writes', async () => {
    const frame = makeFrame({ passwordInput: true, modes: defaultModes });
    const commitFence = vi.fn(async () => {});
    const paste = vi.fn(async () => {});
    const keys = vi.fn(async () => {});

    const result = await stageAndSubmitComposer({
      control: { paste, keys },
      read: async () => ({ frame, reading: readSurface(frame, profile) }),
      text: 'secret-free prompt',
      commitFence,
      submit: { mode: 'single' },
    });

    expect(result).toMatchObject({ status: 'blocked', reason: 'password_input' });
    expect(commitFence).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
  });

  it('blocks when requireBracketedPaste is true and bracketedPaste mode is explicitly false', async () => {
    const frame = makeFrame({ modes: { ...defaultModes, bracketedPaste: false } });
    const commitFence = vi.fn(async () => {});
    const paste = vi.fn(async () => {});
    const keys = vi.fn(async () => {});

    const result = await stageAndSubmitComposer({
      control: { paste, keys },
      read: async () => ({ frame, reading: readSurface(frame, profile) }),
      text: 'hello',
      requireBracketedPaste: true,
      commitFence,
      submit: { mode: 'single' },
    });

    expect(result).toMatchObject({ status: 'blocked', reason: 'bracketed_paste_disabled' });
    expect(commitFence).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
  });

  it('blocks and leaves a pre-existing foreign draft untouched before commitFence', async () => {
    const frame = makeFrame({ draftLines: ['user draft'], modes: defaultModes });
    const commitFence = vi.fn(async () => {});
    const paste = vi.fn(async () => {});
    const keys = vi.fn(async () => {});

    const result = await stageAndSubmitComposer({
      control: { paste, keys },
      read: async () => ({ frame, reading: readSurface(frame, profile) }),
      text: 'new prompt',
      commitFence,
      submit: { mode: 'single' },
    });

    expect(result).toMatchObject({ status: 'blocked', reason: 'foreign_draft' });
    expect(commitFence).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
    expect(keys).not.toHaveBeenCalled();
  });

  it.each(['replace', 'still occupied', 'different pane', 'background', 'unknown foreground', 'empty',
    'partial reset', 'partial paste', 'partial enter'])('resets an authorized composer once: %s', async scenario => {
    const actions: string[] = [];
    let draft = scenario === 'empty' ? '' : 'old input';
    let revision = 1;
    const result = await stageAndSubmitComposer({
      text: 'message   with spaces',
      read: async expected => {
        expect(expected).toBeUndefined();
        const frame = makeFrame({ draftLines: [draft], outputRevision: revision, modes: defaultModes,
          paneId: scenario === 'different pane' && revision > 1 ? 'other' : 'original' });
        const reading = readSurface(frame, profile);
        return { frame, reading: scenario === 'unknown foreground' ? { ...reading, foreground: 'unknown' } : reading };
      },
      control: {
        keys: async () => { throw new Error('Use the receipt writer'); },
        writeKeys: async keys => {
          actions.push(keys.join(' '));
          if (scenario !== 'still occupied') draft = '';
          return { writeComplete: scenario !== (keys.includes('Enter') ? 'partial enter' : 'partial reset'), outputRevision: revision++ };
        },
        paste: async () => { throw new Error('Use the receipt writer'); },
        writePaste: async text => {
          actions.push(text);
          draft = '[collapsed]';
          return { writeComplete: scenario !== 'partial paste', outputRevision: revision++ };
        },
      },
      commitFence: async () => { actions.push('fence'); },
      stageTimeoutMs: 5,
      exclusive: { deadline: Date.now() + 1000, beforeEnter: () => true,
        reset: { authorized: scenario !== 'background', keys: ['Escape', 'Escape'], canReset: () => true } },
      submit: { mode: 'single' },
    });
    if (scenario === 'replace' || scenario === 'empty') {
      expect(result.status).toBe('submitted');
      expect(actions).toEqual([...(scenario === 'replace' ? ['Escape Escape'] : []), 'fence', 'message   with spaces', 'Enter']);
    } else if (scenario === 'partial paste' || scenario === 'partial enter') {
      expect(result).toMatchObject({ status: scenario === 'partial paste' ? 'withdrawn' : 'unconfirmed',
        reason: 'write_failed', receipt: { writeComplete: false } });
      expect(actions).toEqual(['Escape Escape', 'fence', 'message   with spaces', ...(scenario === 'partial enter' ? ['Enter'] : [])]);
    } else {
      const denied = scenario === 'background' || scenario === 'unknown foreground';
      expect(result).toMatchObject({ status: 'blocked', reason: denied ? 'foreign_draft' : 'reset_unconfirmed' });
      expect(actions).toEqual(denied ? [] : ['Escape Escape']);
    }
  });

  it.each(['', 'manual'])('rechecks a zero-byte paste refusal under the original lease, intervening draft %j', async intervening => {
    let draft = '';
    let revision = 1;
    const paste = vi.fn(async (text: string, _submit: boolean, options?: { expectOutputRevision?: number }) => {
      if (options?.expectOutputRevision !== revision) throw Object.assign(new Error('stale'), { code: 'SURFACE_EPOCH_MISMATCH' });
      draft = text;
      revision++;
    });
    const keys = vi.fn(async () => {});
    const fence = vi.fn(async () => { draft = intervening; revision++; });
    const send = stageAndSubmitComposer({
      control: { paste, keys }, text: 'requested', commitFence: fence,
      read: async expectedOwnedText => {
        const frame = makeFrame({ draftLines: [draft], outputRevision: revision, modes: defaultModes });
        return { frame, reading: readSurface(frame, profile, { nativeTurnOpen: false, expectedOwnedText }) };
      },
      exclusive: { deadline: Date.now() + 1_000, beforeEnter: () => true },
      submit: { mode: 'single' },
    });
    if (intervening) await expect(send).resolves.toMatchObject({ status: 'blocked', reason: 'surface_epoch_changed' });
    else await expect(send).resolves.toMatchObject({ status: 'submitted', enterCount: 1 });
    expect(fence).toHaveBeenCalledTimes(1);
    expect(paste).toHaveBeenCalledTimes(intervening ? 1 : 2);
    expect(keys).toHaveBeenCalledTimes(intervening ? 0 : 1);
    expect(draft).toBe(intervening || 'requested');
  });

  it('cleanly withdraws a partial paste before Enter without C-c using wake', async () => {
    let draft = '';
    let frameId = 1;
    const wakeListeners = new Set<() => void>();
    const notify = () => { for (const fn of wakeListeners) fn(); };
    const pressed: string[] = [];
    const commitFence = vi.fn(async () => {});

    const result = await stageAndSubmitComposer({
      control: {
        paste: async () => {
          draft = 'hello'; // Only a prefix of 'hello world' arrived!
          frameId += 1;
          notify();
        },
        keys: async ks => {
          pressed.push(...ks);
          if (ks.includes('C-u')) {
            draft = '';
            frameId += 1;
            notify();
          }
        },
      },
      read: async expectedOwnedText => {
        const frame = makeFrame({ draftLines: [draft], frameId, modes: defaultModes });
        return { frame, reading: readSurface(frame, profile, { nativeTurnOpen: false, expectedOwnedText }) };
      },
      text: 'hello world',
      wake: fn => {
        wakeListeners.add(fn);
        return () => { wakeListeners.delete(fn); };
      },
      commitFence,
      stageTimeoutMs: 60,
      stageIntervalMs: 20,
      wipe: { afterKeyWaitMs: 500, settleMs: 10 },
      submit: { mode: 'single' },
    });

    expect(commitFence).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: 'withdrawn', clean: true, reason: 'stage_timeout' });
    expect(pressed).toContain('C-u');
    expect(pressed).not.toContain('C-c');
    expect(pressed).not.toContain('Enter');
  });

  it('never wipes a foreign draft that appears during withdraw after a failed paste', async () => {
    let draft = '';
    let frameId = 1;
    const pressed: string[] = [];

    const result = await stageAndSubmitComposer({
      control: {
        paste: async () => {
          draft = 'someone typed unrelated text';
          frameId += 1;
        },
        keys: async ks => { pressed.push(...ks); },
      },
      read: async expectedOwnedText => {
        const frame = makeFrame({ draftLines: [draft], frameId, modes: defaultModes });
        return { frame, reading: readSurface(frame, profile, { nativeTurnOpen: false, expectedOwnedText }) };
      },
      text: 'our expected prompt',
      commitFence: async () => {},
      stageTimeoutMs: 50,
      stageIntervalMs: 15,
      wipe: { keyPauseMs: 0 },
      submit: { mode: 'single' },
    });

    expect(result).toMatchObject({ status: 'withdrawn', clean: false, reason: 'wipe_incomplete' });
    expect(pressed).toEqual([]);
  });

  it('enforces Enter anti-coalesce cooldown (minResendGapMs) and skips transient frames in guarded_retry', async () => {
    let draft = '';
    let frameId = 1;
    let transient = false;
    let taken = false;
    const enterTimes: number[] = [];

    const result = await stageAndSubmitComposer({
      control: {
        paste: async text => {
          draft = text;
          frameId += 1;
        },
        keys: async ks => {
          if (ks.includes('Enter')) {
            enterTimes.push(Date.now());
            if (enterTimes.length === 1) {
              // First Enter triggers a transient frame, then stays in composer.
              transient = true;
              setTimeout(() => { transient = false; frameId += 1; }, 40);
            } else if (enterTimes.length === 2) {
              taken = true;
              draft = '';
              frameId += 1;
            }
          }
        },
      },
      read: async expectedOwnedText => {
        const frame = makeFrame({ draftLines: [draft], frameId, modes: defaultModes });
        return { frame, reading: readSurface(frame, profile, { nativeTurnOpen: false, expectedOwnedText }) };
      },
      text: 'run tests',
      commitFence: async () => {},
      stageTimeoutMs: 500,
      stageIntervalMs: 15,
      submit: {
        mode: 'guarded_retry',
        minResendGapMs: 160,
        maxRetries: 2,
        confirmTimeoutMs: 1_000,
        confirmIntervalMs: 20,
        isTransientFrame: () => transient,
        isTaken: () => taken,
      },
    });

    expect(result).toMatchObject({ status: 'submitted', enterCount: 2 });
    expect(enterTimes).toHaveLength(2);
    expect(enterTimes[1]! - enterTimes[0]!).toBeGreaterThanOrEqual(150);
  });

  it('aborts Enter resend immediately when a 180ms approval overlay appears while native status still lags', async () => {
    let draft = '';
    let frameId = 1;
    let footer = 'Enter:send';
    const wakeListeners = new Set<() => void>();
    const notify = () => { for (const fn of wakeListeners) fn(); };
    const enterTimes: number[] = [];

    const result = await stageAndSubmitComposer({
      control: {
        paste: async text => {
          draft = text;
          frameId += 1;
          notify();
        },
        keys: async ks => {
          if (ks.includes('Enter')) {
            enterTimes.push(Date.now());
            // Simulate fast model popping a tool confirmation 180ms after Enter #1 while native isTaken lags.
            setTimeout(() => {
              footer = 'Approve: Run shell command? 1. Yes / 2. No';
              frameId += 1;
              notify();
            }, 180);
          }
        },
      },
      read: async expectedOwnedText => {
        const frame = makeFrame({ draftLines: [draft], footer, frameId, modes: defaultModes });
        return { frame, reading: readSurface(frame, profile, { nativeTurnOpen: false, expectedOwnedText }) };
      },
      text: 'deploy build',
      wake: fn => {
        wakeListeners.add(fn);
        return () => { wakeListeners.delete(fn); };
      },
      commitFence: async () => {},
      stageTimeoutMs: 500,
      stageIntervalMs: 20,
      submit: {
        mode: 'guarded_retry',
        minResendGapMs: 250,
        maxRetries: 3,
        confirmTimeoutMs: 2_000,
        confirmIntervalMs: 30,
        isTaken: () => false, // Native RPC state lags > 200ms behind the TUI dialog.
        abortOverlay: frame => frame.grid.plainText().includes('Approve:'),
      },
    });

    expect(result).toMatchObject({ status: 'unconfirmed', reason: 'overlay_aborted', enterCount: 1 });
    expect(enterTimes).toHaveLength(1);
  });

  it('executes clean pre-Enter wipe on staging abort, forwards atomic paste guards, and re-reads after async canResend', async () => {
    // 1. Outer abortCheck during staging triggers clean pre-Enter wipe instead of aborting withdrawal.
    let draft = '';
    let aborted = false;
    const pressed: string[] = [];
    const abortedResult = await stageAndSubmitComposer({
      control: {
        paste: async () => {
          draft = 'hel'; // partial paste
          aborted = true;
        },
        keys: async ks => {
          pressed.push(...ks);
          if (ks.includes('C-u')) draft = '';
        },
      },
      read: async expectedOwnedText => {
        const frame = makeFrame({ draftLines: [draft], modes: defaultModes });
        return { frame, reading: readSurface(frame, profile, { nativeTurnOpen: false, expectedOwnedText }) };
      },
      text: 'hello world',
      abortCheck: () => aborted,
      commitFence: async () => {},
      wipe: { keyPauseMs: 0 },
      submit: { mode: 'single' },
    });
    expect(abortedResult).toMatchObject({ status: 'withdrawn', clean: true, reason: 'stage_aborted' });
    expect(pressed).toEqual(['C-u']);

    // 2. Host-side atomic PASTE_MODE_INACTIVE on first step returns structured blocked result.
    const pasteOptsSeen: unknown[] = [];
    const blockedResult = await stageAndSubmitComposer({
      control: {
        paste: async (_text, _submit, opts) => {
          pasteOptsSeen.push(opts);
          const err = new Error('mode off') as Error & { code?: string };
          err.code = 'PASTE_MODE_INACTIVE';
          throw err;
        },
        keys: async () => {},
      },
      read: async () => {
        const frame: TerminalSurfaceFrame = { ...makeFrame({ draftLines: [''], modes: defaultModes }), surfaceEpoch: 7 };
        return { frame, reading: readSurface(frame, profile) };
      },
      text: 'hello',
      commitFence: async () => {},
      submit: { mode: 'single' },
    });
    expect(pasteOptsSeen).toEqual([{ requireBracketedPaste: true, expectSurfaceEpoch: 7 }]);
    expect(blockedResult).toMatchObject({ status: 'blocked', reason: 'bracketed_paste_disabled' });

    // 3. Re-reads after async canResend and aborts if an approval overlay appeared during the yield.
    let retryDraft = '';
    let overlayNow = false;
    let enters = 0;
    const retryResult = await stageAndSubmitComposer({
      control: {
        paste: async t => { retryDraft = t; },
        keys: async ks => { if (ks.includes('Enter')) enters += 1; },
      },
      read: async expectedOwnedText => {
        const frame = makeFrame({ draftLines: [retryDraft], footer: overlayNow ? 'Approve: run bash?' : 'Enter:send', modes: defaultModes });
        return { frame, reading: readSurface(frame, profile, { nativeTurnOpen: false, expectedOwnedText }) };
      },
      text: 'hello',
      commitFence: async () => {},
      submit: {
        mode: 'guarded_retry',
        minResendGapMs: 20,
        maxRetries: 2,
        confirmTimeoutMs: 500,
        confirmIntervalMs: 15,
        isTaken: () => false,
        abortOverlay: frame => frame.grid.plainText().includes('Approve:'),
        canResend: async () => {
          overlayNow = true; // Overlay arrives while canResend yields!
          return true;
        },
      },
    });
    expect(retryResult).toMatchObject({ status: 'unconfirmed', reason: 'overlay_aborted', enterCount: 1 });
    expect(enters).toBe(1);
  });

  it('runs the unified matchesDraftCodec ladder across ownedDraft, chip, custom, softWrapped, and fallback rows', () => {
    const codec: DraftCodec = {
      matchChip: (draft, expected) => draft === `[Pasted #1 ${expected.length} chars]`,
      matchCustom: (_frame, reading, expected) => reading.draftText === `CUSTOM:${expected}`,
    };

    const chipFrame = makeFrame({ draftLines: ['[Pasted #1 12 chars]'] });
    expect(matchesDraftCodec(chipFrame, readSurface(chipFrame, profile), 'hello world!', codec)).toBe(true);

    const customFrame = makeFrame({ draftLines: ['CUSTOM:abc'] });
    expect(matchesDraftCodec(customFrame, readSurface(customFrame, profile), 'abc', codec)).toBe(true);

    // Soft-wrapped composer rows matched via matchGridWrappedRows
    const softFrame = makeFrame({
      cols: 10,
      draftLines: ['abcdefgh', 'ij'],
      cursorX: 4,
      cursorY: 5,
      softWrappedRows: new Set([4]),
    });
    const softReading = readSurface(softFrame, profile);
    expect(matchesDraftCodec(softFrame, softReading, 'abcdefghij')).toBe(true);
    expect(matchesDraftCodec(softFrame, softReading, 'abcdefgh\nij')).toBe(false);

    // Dim placeholder must never match even if its text equals the raw prompt.
    const hintFrame = makeFrame({ draftLines: ['\x1b[2mAsk anything\x1b[0m'], cursorX: 2, cursorY: 4 });
    expect(matchesDraftCodec(hintFrame, readSurface(hintFrame, profile), 'Ask anything')).toBe(false);
  });
});

describe('navigateSurface event wake and stageText', () => {
  const graph: SurfaceNavigationGraph<'menu' | 'done'> = {
    nodes: {
      menu: frame => {
        const text = frame.grid.plainText();
        return text.includes('Menu:') ? { labels: ['Save', 'Cancel'], focus: 'Save' } : undefined;
      },
      done: frame => (frame.grid.plainText().includes('Saved:') ? { labels: ['Saved'] } : undefined),
    },
    edges: [
      {
        id: 'save',
        from: 'menu',
        key: 'Enter',
        to: ['done'],
        kind: 'navigate',
        versions: [{ minimum: '1.0.0', testedThrough: '2.0.0' }],
        stageText: {
          text: 'my-value',
          verify: frame => frame.grid.plainText().includes('Input: my-value'),
          clearKeys: ['C-u'],
        },
      },
    ],
  };

  it('wakes immediately on watch events, stages edge text, holds off during syncActive, and rejects passwordInput', async () => {
    const baseOpts: SurfaceStringOptions = {
      cols: 40, rows: 3, styleAvailable: false, terminalId: 't1', paneId: 'p1', epoch: 1,
    };
    let nextFrameId = 0;
    const mk = (text: string, outputRevision: number, extra: Partial<TerminalSurfaceFrame> = {}): TerminalSurfaceFrame => {
      const frameId = ++nextFrameId;
      return {
        ...surfaceFrameFromString(text, { ...baseOpts, frameId, capturedAt: frameId * 100 }),
        coverage: 'continuous',
        outputRevision,
        quietMs: 100,
        ...extra,
      };
    };

    expect(readSurfaceNode(graph, mk('Menu:\n> Save', 1, { passwordInput: true }))).toBeUndefined();

    let screenText = 'Menu:\nInput: old\n> Save';
    let screenRevision = 1;
    let screenExtra: Partial<TerminalSurfaceFrame> = {};
    const watchers = new Set<(frame: TerminalSurfaceFrame) => void>();
    const emit = (text: string, revision: number, extra: Partial<TerminalSurfaceFrame> = {}) => {
      screenText = text;
      screenRevision = revision;
      screenExtra = extra;
      const snapshot = mk(text, revision, extra);
      for (const listener of watchers) listener(snapshot);
    };
    const pressed: string[] = [];
    const pasted: string[] = [];

    const startedAt = Date.now();
    const result = await navigateSurface({
      graph,
      version: '1.5.0',
      target: { node: 'done' },
      capture: async () => mk(screenText, screenRevision, screenExtra),
      press: async key => {
        pressed.push(key);
        if (key === 'Enter') {
          // First emit an in-progress ?2026 sync frame, then the completed frame 10ms later.
          setTimeout(() => emit('Saved: partial\n\n', 3, { syncActive: true }), 5);
          setTimeout(() => emit('Saved: my-value\n\n', 4, { syncActive: false }), 15);
        }
      },
      paste: async text => {
        pasted.push(text);
        setTimeout(() => emit(`Menu:\nInput: ${text}\n> Save`, 2), 5);
      },
      watch: listener => {
        watchers.add(listener);
        return () => { watchers.delete(listener); };
      },
      intervalMs: 2_000, // Huge fallback poll to prove watch woke both stageText and observeRedraw.
      timeoutMs: 3_000,
    });

    expect(result.status).toBe('reached');
    if (result.status === 'reached') {
      expect(result.state.node).toBe('done');
      expect(result.frame.grid.plainText()).toContain('Saved: my-value');
    }
    expect(pressed).toEqual(['C-u', 'Enter']);
    expect(pasted).toEqual(['my-value']);
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(watchers.size).toBe(0);
  });
});

describe('SurfaceTrace', () => {
  it('round-trips JSONL traces and rejects malformed headers or events', () => {
    const header: SurfaceTraceHeader = {
      version: 2,
      width: 100,
      height: 40,
      timestamp: 1_765_000_000,
      backendId: 'riffet.grok',
      cliVersion: '2.0.15',
      title: 'paste-flow',
      env: { TERM: 'xterm-256color' },
    };
    const events = [
      [0.01, 'o', '\x1b[?2026h❯ \x1b[?2026l'],
      [0.12, 'p', 'hello'],
      [0.25, 'k', 'Enter'],
      [0.5, 'r', '120x40'],
      [0.8, 'm', 'turn_started'],
    ] as const;

    const jsonl = formatSurfaceTrace(header, events);
    const parsed = parseSurfaceTrace(jsonl);
    expect(parsed.header).toEqual(header);
    expect(parsed.events).toEqual(events);

    expect(() => parseSurfaceTrace('')).toThrow(/empty/i);
    expect(() => parseSurfaceTrace('{"version":3,"width":80,"height":24}\n')).toThrow(/version/i);
    expect(() => parseSurfaceTrace('{"version":2,"width":80,"height":24}\n[0.1,"z","bad"]\n')).toThrow(/event type/i);
  });

  it('deterministically replays frames through SurfaceTracker independent of wall clock', () => {
    const frames: TerminalSurfaceFrame[] = [
      makeFrame({ frameId: 1, capturedAt: 100, status: 'Working…' }),
      makeFrame({ frameId: 2, capturedAt: 300, status: '⠋ Preparing… (1s)' }),
      makeFrame({ frameId: 3, capturedAt: 500, status: '⠙ Preparing… (2s)' }),
      makeFrame({ frameId: 4, capturedAt: 700, status: '  Wrapped prose', coverage: 'continuous', quietMs: 0, outputRevision: 4 }),
      makeFrame({ frameId: 5, capturedAt: 2_800, status: '  Wrapped prose', coverage: 'continuous', quietMs: 2_100, outputRevision: 4 }),
      makeFrame({ frameId: 6, capturedAt: 3_000, passwordInput: true }),
      makeFrame({ frameId: 7, capturedAt: 3_000 + UNKNOWN_ESCALATION_MS, passwordInput: true }),
    ];

    const first = replaySurfaceFrames(frames, profile);
    const second = replaySurfaceFrames(frames, profile);
    expect(first).toEqual(second);

    expect(first.map(e => ({ id: e.frameId, fg: e.reading.foreground, reason: e.reading.reason, esc: e.reading.escalationReady }))).toEqual([
      { id: 1, fg: 'busy', reason: 'foreground_busy', esc: false },
      { id: 2, fg: 'ready', reason: undefined, esc: false },
      { id: 3, fg: 'busy', reason: 'status_activity', esc: false },
      { id: 4, fg: 'unknown', reason: 'ambiguous_status', esc: false },
      { id: 5, fg: 'ready', reason: undefined, esc: false },
      { id: 6, fg: 'unknown', reason: 'password_input', esc: false },
      { id: 7, fg: 'unknown', reason: 'password_input', esc: true },
    ]);
  });

  it('formats, parses, and replays redacted "d" surface decision events against frames', () => {
    const header: SurfaceTraceHeader = { version: 2, width: 60, height: 8, backendId: 'test.cli' };
    const frames: TerminalSurfaceFrame[] = [
      makeFrame({ frameId: 10, capturedAt: 100, status: 'Working…' }),
      makeFrame({ frameId: 11, capturedAt: 300, status: 'Ready' }),
      makeFrame({ frameId: 12, capturedAt: 500, passwordInput: true }),
    ];
    const d1: SurfaceDecisionRecord = {
      frameId: 10,
      action: 'precheck',
      keyboard: 'main_composer',
      foreground: 'busy',
      reason: 'foreground_busy',
      outcome: 'wait',
    };
    const d2: SurfaceDecisionRecord = {
      frameId: 11,
      action: 'submit',
      keyboard: 'main_composer',
      foreground: 'ready',
      reason: null,
      outcome: 'submitted',
    };
    const d3: SurfaceDecisionRecord = {
      frameId: 12,
      action: 'guard',
      keyboard: 'terminal_blocker',
      reason: 'password_input',
    };

    const ev1 = formatDecisionEvent(0.1, d1);
    const ev2 = formatDecisionEvent(0.3, d2);
    const ev3 = formatDecisionEvent(0.5, d3);
    expect(ev1[1]).toBe('d');
    expect(parseDecisionEvent(ev1)).toEqual(d1);
    expect(parseDecisionEvent([0.2, 'm', '{"action":"down","button":"left","col":3,"row":4,"mods":[]}'])).toBeUndefined();

    const jsonl = formatSurfaceTrace(header, [
      ev1,
      [0.2, 'm', '{"action":"down","button":"left","col":3,"row":4,"mods":[]}'],
      ev2,
      ev3,
    ]);
    const replayed = replaySurfaceTrace(jsonl, frames, profile);
    expect(replayed.allMatched).toBe(true);
    expect(replayed.decisions).toHaveLength(3);
    expect(replayed.decisions.every(d => d.matched && d.mismatches.length === 0)).toBe(true);

    // Mismatching expectation surfaces exact field diffs and flips allMatched to false.
    const failingJsonl = formatSurfaceTrace(header, [
      formatDecisionEvent(0.3, { frameId: 11, foreground: 'busy', reason: 'foreground_busy' }),
    ]);
    const failing = replaySurfaceTrace(failingJsonl, frames, profile);
    expect(failing.allMatched).toBe(false);
    expect(failing.decisions[0]!.matched).toBe(false);
    expect(failing.decisions[0]!.mismatches).toEqual([
      { field: 'foreground', expected: 'busy', actual: 'ready' },
      { field: 'reason', expected: 'foreground_busy', actual: undefined },
    ]);
  });

  it('propagates overlayDisposition on SurfaceReading, fails closed when omitted, and checks it in trace replay', () => {
    const overlayProfile: TuiSurfaceProfile = {
      ...profile,
      overlayRegions: [
        {
          region: 'fullscreen_absent',
          detect(slice) {
            const rows = slice.nonEmptyRows();
            if (!rows.length) return undefined;
            const zone = { top: rows[0]!.y, bottom: rows.at(-1)!.y + 1, left: 0, right: slice.cols };
            const text = rows.map(r => r.text).join('\n');
            if (text.includes('DISMISSIBLE')) return { zone, tag: 'viewer', disposition: 'dismissible' };
            if (text.includes('UNTAGGED')) return { zone, tag: 'dialog' };
            return undefined;
          },
        },
      ],
    };
    const dismissFrame = surfaceFrameFromString('DISMISSIBLE\nEsc to close', {
      styleAvailable: false, cols: 40, rows: 2, terminalId: 't1', paneId: 't1', epoch: 1, frameId: 20, capturedAt: 100,
    });
    const untaggedFrame = surfaceFrameFromString('UNTAGGED\nEsc to cancel', {
      styleAvailable: false, cols: 40, rows: 2, terminalId: 't1', paneId: 't1', epoch: 1, frameId: 21, capturedAt: 200,
    });
    expect(readSurface(dismissFrame, overlayProfile)).toMatchObject({
      keyboard: 'dialog',
      overlayTag: 'viewer',
      overlayDisposition: 'dismissible',
    });
    const untaggedReading = readSurface(untaggedFrame, overlayProfile);
    expect(untaggedReading.keyboard).toBe('dialog');
    expect(untaggedReading.overlayDisposition).toBeUndefined();

    const header: SurfaceTraceHeader = { version: 2, width: 40, height: 6, backendId: 'test.cli' };
    const trace = formatSurfaceTrace(header, [
      formatDecisionEvent(0.1, { frameId: 20, keyboard: 'dialog', overlayTag: 'viewer', overlayDisposition: 'dismissible' }),
      formatDecisionEvent(0.2, { frameId: 21, keyboard: 'dialog', overlayTag: 'dialog', overlayDisposition: null }),
    ]);
    expect(replaySurfaceTrace(trace, [dismissFrame, untaggedFrame], overlayProfile).allMatched).toBe(true);

    const badTrace = formatSurfaceTrace(header, [
      formatDecisionEvent(0.2, { frameId: 21, overlayDisposition: 'dismissible' }),
    ]);
    const mismatch = replaySurfaceTrace(badTrace, [dismissFrame, untaggedFrame], overlayProfile);
    expect(mismatch.allMatched).toBe(false);
    expect(mismatch.decisions[0]!.mismatches).toEqual([
      { field: 'overlayDisposition', expected: 'dismissible', actual: undefined },
    ]);
  });
});

function attachRowMeta(
  frame: TerminalSurfaceFrame,
  rowIds?: readonly string[],
  dirtyRows?: ReadonlySet<number>,
  frameDirty?: TerminalSurfaceFrame['dirty'],
): TerminalSurfaceFrame {
  const grid: CellGrid = {
    cols: frame.grid.cols,
    rows: frame.grid.rows,
    styleAvailable: frame.grid.styleAvailable,
    truncated: frame.grid.truncated,
    row(y): CellGridRow | undefined {
      const inner = frame.grid.row(y);
      if (!inner) return undefined;
      return {
        ...inner,
        ...(rowIds?.[y] !== undefined ? { rowId: rowIds[y] } : {}),
        ...(dirtyRows !== undefined ? { dirty: dirtyRows.has(y) } : {}),
      };
    },
    cell: (x, y) => frame.grid.cell(x, y),
    rowText: y => frame.grid.rowText(y),
    styledRuns: y => frame.grid.styledRuns(y),
    plainText: () => frame.grid.plainText(),
  };
  return {
    ...frame,
    grid,
    ...(frameDirty !== undefined ? { dirty: frameDirty } : {}),
  };
}

describe('Surface v2 Scene IR, Widget Locators, and Lossless SGR Serializer', () => {
  it('extracts boxes, choice lists, focus styles, rowId/dirty motion, and redacts passwordInput in formatSurfaceSceneForAgent', () => {
    const bg = '\x1b[48;2;24;24;32m';
    const raw = [
      '╭─ Approve tool ───────────╮',
      '│ ❯ 1. Allow once          │',
      '│   2. Allow always        │',
      '│   3. Deny                │',
      '╰──────────────────────────╯',
      '  [x] Remember choice',
      '  [ ] Dry run',
      ` ${bg}${' '.repeat(34)}\x1b[49m `,
      ` ${bg} token=sk-secret1234567890abcdef   \x1b[49m `,
      '⠋ Running checks (2s)',
    ].join('\n');
    const baseFrame = surfaceFrameFromString(raw, {
      cols: 36,
      rows: 10,
      styleAvailable: true,
      cursorVisible: false,
      terminalId: 't1',
      paneId: 'p1',
      epoch: 1,
      frameId: 1,
    });
    const frame1 = attachRowMeta(
      { ...baseFrame, coverage: 'continuous', outputRevision: 10, surfaceEpoch: 2 },
      ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'],
      new Set([9]),
      'partial',
    );

    const scene1 = extractSurfaceScene(frame1);
    expect(scene1.boxes).toEqual([
      {
        left: 0,
        right: 28,
        top: 0,
        bottom: 5,
        kind: 'rounded',
        title: 'Approve tool',
        inner: { left: 1, right: 27, top: 1, bottom: 4 },
      },
      {
        left: 1,
        right: 35,
        top: 7,
        bottom: 9,
        kind: 'background_band',
        inner: { left: 1, right: 35, top: 7, bottom: 9 },
      },
    ]);
    expect(scene1.choiceLists).toHaveLength(2);
    expect(scene1.choiceLists[0]).toMatchObject({
      selectedIndex: 0,
      items: [
        { index: 0, row: 1, text: 'Allow once', selected: true, kind: 'numbered', focusStyle: 'cursor_prefix' },
        { index: 1, row: 2, text: 'Allow always', selected: false, kind: 'numbered' },
        { index: 2, row: 3, text: 'Deny', selected: false, kind: 'numbered' },
      ],
    });
    expect(scene1.choiceLists[1]).toMatchObject({
      items: [
        { index: 0, row: 5, text: 'Remember choice', checked: true, kind: 'checkbox' },
        { index: 1, row: 6, text: 'Dry run', checked: false, kind: 'checkbox' },
      ],
    });
    expect(scene1.busyHint).toBe(true);
    expect(scene1.focus.kind).toBe('highlighted_row');
    expect(scene1.focus.row).toBe(1);

    // Agent snapshot redacts secret tokens in viewport and retains semantic structure.
    const snapshot = formatSurfaceSceneForAgent(scene1, frame1, { maxChars: 2_000 });
    expect(snapshot.passwordInput).toBe(false);
    expect(String(snapshot.viewport)).toContain('[REDACTED]');
    expect(String(snapshot.viewport)).not.toContain('sk-secret1234567890abcdef');

    // Software single-cell inverse cursor and hardware hollow cursor focus resolution.
    const swFrame = surfaceFrameFromString('❯ \x1b[7m \x1b[0m\n', {
      cols: 20,
      rows: 2,
      styleAvailable: true,
      cursorVisible: false,
    });
    expect(extractSurfaceScene(swFrame).focus).toMatchObject({ kind: 'software_inverse', x: 2, y: 0, focused: true });

    const hollowFrame = surfaceFrameFromString('❯ hi\n', {
      cols: 20,
      rows: 2,
      styleAvailable: true,
      cursorVisible: true,
      cursorX: 4,
      cursorY: 0,
      cursorVisualStyle: 'block_hollow',
    });
    expect(extractSurfaceScene(hollowFrame).focus).toMatchObject({
      kind: 'hardware',
      x: 4,
      y: 0,
      cursorVisualStyle: 'block_hollow',
      focused: false,
    });

    // Motion classification across prev -> next: unchanged, in_place_update, scroll_append.
    const unchanged = attachRowMeta(
      { ...baseFrame, coverage: 'continuous', outputRevision: 10, frameId: 2 },
      ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9'],
      new Set(),
      'none',
    );
    expect(extractSurfaceScene(unchanged, frame1).motion).toEqual({
      kind: 'unchanged',
      dirtyRows: [],
      appendedRowIds: [],
    });

    const scrolledBase = surfaceFrameFromString(
      raw.replace('⠋ Running checks (2s)', '✓ Checks passed'),
      { cols: 36, rows: 10, styleAvailable: true, cursorVisible: false, terminalId: 't1', paneId: 'p1', epoch: 1, frameId: 3 },
    );
    const scrolled = attachRowMeta(
      { ...scrolledBase, coverage: 'continuous', outputRevision: 11 },
      ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10'],
      new Set([9]),
      'partial',
    );
    expect(extractSurfaceScene(scrolled, frame1).motion).toEqual({
      kind: 'scroll_append',
      dirtyRows: [9],
      appendedRowIds: ['r10'],
    });

    // Password input hides viewport/box text and flags handoffRequired: true.
    const pwdFrame: TerminalSurfaceFrame = { ...frame1, passwordInput: true };
    const pwdScene = extractSurfaceScene(pwdFrame);
    const pwdSnapshot = formatSurfaceSceneForAgent(pwdScene, pwdFrame);
    expect(pwdSnapshot).toMatchObject({ passwordInput: true, handoffRequired: true, busyHint: false });
    expect(pwdSnapshot.viewport).toBeUndefined();
    expect(pwdSnapshot.boxes).toBeUndefined();
    expect(pwdSnapshot.choiceLists).toBeUndefined();
  });

  it('locates boxed prompts with scrollbar exclusion and anchor anti-hijack', () => {
    const raw = [
      '╭──────────────────╮',
      '│ ❯ quoted prompt  │',
      '╰──────────────────╯',
      '╭──────────────────╮',
      '│ ❯ live draft   █ │',
      '╰──────────────────╯',
    ].join('\n');
    const frame = attachRowMeta(
      surfaceFrameFromString(raw, { cols: 24, rows: 6, styleAvailable: true }),
      ['q0', 'q1', 'q2', 'c0', 'c1', 'c2'],
    );
    const located = locateBoxedPrompt(frame.grid, {
      promptGlyphs: ['❯'],
      excludeRightScrollbar: true,
    });
    expect(located).toEqual({
      left: 0,
      right: 20,
      top: 3,
      bottom: 6,
      input: { left: 4, right: 17, top: 4, bottom: 5 },
      continuationLeft: 4,
      hint: { x: 4, y: 4 },
    });

    // Untouched anchored transcript row prevents hijacking the quoted box if the live box vanishes.
    const quotedOnly = attachRowMeta(
      surfaceFrameFromString(raw.split('\n').slice(0, 3).concat(['', '', '']).join('\n'), {
        cols: 24,
        rows: 6,
        styleAvailable: true,
      }),
      ['q0', 'q1', 'q2', 'c0', 'c1', 'c2'],
    );
    expect(locateBoxedPrompt(quotedOnly.grid, {
      promptGlyphs: ['❯'],
      anchor: {
        composer: located!,
        transcriptRows: [{ rowId: 'q1', text: '│ ❯ quoted prompt  │' }],
        cols: 24,
        rows: 6,
      },
    })).toBeUndefined();
  });

  it('losslessly round-trips styled CellGrids via serializeGridRowsWithSgr -> decodeSurfaceGrid', () => {
    const rawLines = [
      '\x1b[1;31mBoldRed\x1b[0m \x1b[2;4;38;5;208mDimUnder256\x1b[0m',
      '\x1b[7;38;2;12;34;56;48;2;200;210;220mInvRgb 界\x1b[0m plain',
      ' \x1b[48;2;18;18;18m   bg-band trailing   \x1b[49m ',
      'Plain unstyled row',
    ];
    const original = decodeSurfaceGrid(rawLines, { cols: 40, rows: 4, styled: true });
    const serialized = serializeGridRowsWithSgr(original);
    const decoded = decodeSurfaceGrid(serialized, { cols: 40, rows: 4, styled: true });

    for (let y = 0; y < original.rows; y++) {
      expect(decoded.rowText(y)).toBe(original.rowText(y));
      expect(decoded.styledRuns(y)).toEqual(original.styledRuns(y));
      for (let x = 0; x < original.cols; x++) {
        expect(decoded.cell(x, y)).toEqual(original.cell(x, y));
      }
    }

    // Unstyled grid serializes directly to plain rowText without SGR codes.
    const unstyled = decodeSurfaceGrid(rawLines, { cols: 40, rows: 4, styled: false });
    const plainSerialized = serializeGridRowsWithSgr(unstyled);
    expect(plainSerialized.every(line => !line.includes('\x1b'))).toBe(true);
    expect(plainSerialized[0]).toBe('BoldRed DimUnder256');
  });
});

describe('SurfaceTracker v2 dirty fast-path and hollow cursor hint', () => {
  it('treats block_hollow hardware cursor without software cursor as unfocused and respects dirty=none/row.dirty=false', () => {
    const hollow = makeFrame({ frameId: 1, cursorX: 2, cursorY: 4 });
    expect(readSurface({ ...hollow, cursorVisualStyle: 'block_hollow' }, profile)).toMatchObject({
      keyboard: 'unknown',
      reason: 'focus_unknown',
    });

    const tracker = new SurfaceTracker(profile);
    const f1 = attachRowMeta(
      makeFrame({ frameId: 1, capturedAt: 100, status: '⠋ Working (1s)', outputRevision: 5 }),
      ['t0', 's0', 's1', 'c0', 'c1', 'c2', 'f0'],
      new Set([2]),
      'partial',
    );
    expect(tracker.observe(f1).foreground).toBe('ready');

    // Explicit frame.dirty='none' with unchanged outputRevision skips false motion.
    const f2 = attachRowMeta(
      makeFrame({ frameId: 2, capturedAt: 200, status: '⠙ Working (2s)', outputRevision: 5 }),
      ['t0', 's0', 's1', 'c0', 'c1', 'c2', 'f0'],
      new Set(),
      'none',
    );
    expect(tracker.observe(f2)).toMatchObject({ foreground: 'ready', reason: undefined });

    // Explicit row.dirty=false across all status rows with unchanged rowIds does not trigger status_activity.
    const f3 = attachRowMeta(
      makeFrame({ frameId: 3, capturedAt: 300, status: '⠹ Working (3s)', outputRevision: 6 }),
      ['t0', 's0', 's1', 'c0', 'c1', 'c2', 'f0'],
      new Set([4]),
      'partial',
    );
    expect(tracker.observe(f3)).toMatchObject({ foreground: 'ready', reason: undefined });
  });
});

describe('SurfaceActuator and InterruptTransaction', () => {
  const defaultModes: TerminalSurfaceModes = {
    bracketedPaste: true,
    applicationCursor: false,
    focusReporting: false,
    kittyKeyboardFlags: 0,
  };

  it('enforces password/epoch/version guards and anchors postconditions to TerminalWriteReceipt', async () => {
    const writeKeys = vi.fn(
      async (_ks: string[], _opts?: { expectSurfaceEpoch?: number }): Promise<TerminalWriteReceipt> =>
        ({ outputRevision: 10, surfaceEpoch: 3 }),
    );
    const writePaste = vi.fn(
      async (
        _text: string,
        _submit: boolean,
        _opts?: { requireBracketedPaste?: boolean; expectSurfaceEpoch?: number },
      ): Promise<TerminalWriteReceipt> => ({ outputRevision: 20, surfaceEpoch: 3 }),
    );
    const control = {
      keys: vi.fn(async () => {}),
      paste: vi.fn(async () => {}),
      writeKeys,
      writePaste,
    };

    // Password input blocks before any write.
    const pwdRes = await actKeys({
      control,
      keys: ['Enter'],
      readFrame: async () => ({ ...makeFrame({ passwordInput: true }), surfaceEpoch: 3 }),
    });
    expect(pwdRes).toMatchObject({ ok: false, reason: 'password_input' });
    expect(writeKeys).not.toHaveBeenCalled();

    // Surface epoch mismatch blocks before any write.
    const epochRes = await actKeys({
      control,
      keys: ['Enter'],
      expectSurfaceEpoch: 4,
      readFrame: async () => ({ ...makeFrame(), surfaceEpoch: 3 }),
    });
    expect(epochRes).toMatchObject({ ok: false, reason: 'surface_epoch_changed' });

    // Unverified CLI version blocks before any write.
    const verRes = await actPaste({
      control,
      text: 'hi',
      version: '0.5.0',
      verifiedVersions: [{ minimum: '1.0.0', testedThrough: '2.0.0' }],
      readFrame: async () => ({ ...makeFrame({ modes: defaultModes }), surfaceEpoch: 3 }),
    });
    expect(verRes).toMatchObject({ ok: false, reason: 'unverified_version' });

    // Receipt revision anchoring skips stale rev <= 10 and accepts rev 11.
    let rev = 10;
    let draft = 'old';
    const wakeListeners = new Set<() => void>();
    const actRes = await actKeys({
      control: {
        ...control,
        writeKeys: async (ks, opts) => {
          const receipt = await writeKeys(ks, opts);
          // Emit stale frame at rev=10 (even if text looks matched), then fresh rev=11.
          setTimeout(() => {
            draft = 'done';
            for (const fn of wakeListeners) fn();
          }, 5);
          setTimeout(() => {
            rev = 11;
            for (const fn of wakeListeners) fn();
          }, 15);
          return receipt;
        },
      },
      keys: ['Enter'],
      readFrame: async () => ({
        ...makeFrame({ draftLines: [draft], outputRevision: rev, frameId: rev }),
        surfaceEpoch: 3,
      }),
      wake: fn => {
        wakeListeners.add(fn);
        return () => { wakeListeners.delete(fn); };
      },
      expect: frame => (frame.grid.plainText().includes('done') ? `rev:${frame.outputRevision}` : false),
      timeoutMs: 1_000,
      intervalMs: 500,
    });
    expect(actRes).toMatchObject({
      ok: true,
      value: 'rev:11',
      attempts: 1,
      receipt: { outputRevision: 10, surfaceEpoch: 3 },
    });
    expect(writeKeys).toHaveBeenCalledWith(['Enter'], { expectSurfaceEpoch: 3 });

    // actPaste forwards requireBracketedPaste & expectSurfaceEpoch.
    const pasteRes = await actPaste({
      control,
      text: 'payload',
      requireBracketedPaste: true,
      readFrame: async () => ({ ...makeFrame({ modes: defaultModes }), surfaceEpoch: 3 }),
    });
    expect(pasteRes).toMatchObject({ ok: true, attempts: 1, receipt: { outputRevision: 20, surfaceEpoch: 3 } });
    expect(writePaste).toHaveBeenCalledWith('payload', false, { requireBracketedPaste: true, expectSurfaceEpoch: 3 });
  });

  it('runs runInterruptTransaction with minRepeatGapMs cooldown, target re-verification, and receipt anchoring', async () => {
    const sentTimes: number[] = [];
    const sentKeys: string[] = [];
    let rev = 1;
    let status = 'Working…';
    const wakeListeners = new Set<() => void>();
    const verifyTarget = vi.fn(() => true);

    const res = await runInterruptTransaction({
      control: {
        paste: async () => {},
        keys: async () => {},
        writeKeys: async ks => {
          sentKeys.push(...ks);
          sentTimes.push(Date.now());
          const writeRev = rev;
          if (sentTimes.length === 1) {
            setTimeout(() => {
              rev += 1; // Still busy -> triggers retry after minRepeatGapMs.
              for (const fn of wakeListeners) fn();
            }, 10);
          } else {
            setTimeout(() => {
              status = 'Ready';
              rev += 1;
              for (const fn of wakeListeners) fn();
            }, 10);
          }
          return { outputRevision: writeRev, surfaceEpoch: 5 };
        },
      },
      read: async () => {
        const frame: TerminalSurfaceFrame = {
          ...makeFrame({ status, outputRevision: rev, frameId: rev }),
          surfaceEpoch: 5,
        };
        return { frame, reading: readSurface(frame, profile) };
      },
      key: 'Escape',
      verifyTarget,
      checkOutcome: (_frame, reading, attempt) => {
        if (attempt === 0) return false;
        if (reading.foreground === 'ready') return 'confirmed';
        return 'retry';
      },
      minRepeatGapMs: 80,
      maxAttempts: 2,
      attemptTimeoutMs: 500,
      intervalMs: 25,
      wake: fn => {
        wakeListeners.add(fn);
        return () => { wakeListeners.delete(fn); };
      },
    });

    expect(res.status).toBe('confirmed');
    expect(res.attempts).toBe(2);
    expect(sentKeys).toEqual(['Escape', 'Escape']);
    expect(verifyTarget).toHaveBeenCalledWith(expect.anything(), expect.anything(), 1);
    expect(verifyTarget).toHaveBeenCalledWith(expect.anything(), expect.anything(), 2);
    expect(sentTimes[1]! - sentTimes[0]!).toBeGreaterThanOrEqual(70);

    // Target disappearing before retry stops with target_changed and zero extra writes.
    const retryWrites = vi.fn(async (): Promise<TerminalWriteReceipt> => ({ outputRevision: 1, surfaceEpoch: 5 }));
    let retryRev = 1;
    const drifted = await runInterruptTransaction({
      control: { paste: async () => {}, keys: async () => {}, writeKeys: async () => { retryRev = 2; return retryWrites(); } },
      read: async () => {
        const frame: TerminalSurfaceFrame = {
          ...makeFrame({ status: 'Working…', outputRevision: retryRev, frameId: retryRev }),
          surfaceEpoch: 5,
        };
        return { frame, reading: readSurface(frame, profile) };
      },
      verifyTarget: (_frame, _reading, attempt) => attempt === 1,
      checkOutcome: (_frame, _reading, attempt) => (attempt === 0 ? false : 'retry'),
      maxAttempts: 2,
      attemptTimeoutMs: 200,
      intervalMs: 10,
    });
    expect(drifted).toMatchObject({ status: 'target_changed', attempts: 1 });
    expect(retryWrites).toHaveBeenCalledTimes(1);
  });
});

describe('SurfaceSession v2 observePushed, watchResolved, and afterReceipt', () => {
  const binding: SurfaceBinding = { id: 'term-1', epoch: 1, paneId: 'pane-1' };

  it('observes pushed frames with zero redundant capture, drops stale frames, and propagates watchRowsFromBottom/overscanAbove', async () => {
    const surfaceFrame = vi.fn(async () => makeFrame({ frameId: 99 }));
    const receivedWatchOpts: Array<SurfaceWatchOptions | undefined> = [];
    let push: ((frame: TerminalSurfaceFrame, reason?: string) => void) | undefined;

    const port: SurfaceTerminalPort = {
      surfaceFrame,
      watchSurface: (_id, listener, opts) => {
        receivedWatchOpts.push(opts);
        push = listener;
        return () => { push = undefined; };
      },
    };
    const windowedProfile: TuiSurfaceProfile = {
      ...profile,
      watchRowsFromBottom: 14,
      overscanAbove: 4,
    };
    const session = new SurfaceSession(port, windowedProfile);

    // Direct observePushed rejects binding mismatch and non-increasing frameIds.
    const f1 = makeFrame({ frameId: 5, status: 'Ready' });
    expect(session.observePushed(makeFrame({ frameId: 6, epoch: 2 }), binding)).toBeUndefined();
    expect(session.observePushed(f1, binding)?.reading.foreground).toBe('ready');
    expect(session.observePushed(makeFrame({ frameId: 5 }), binding)).toBeUndefined();
    expect(session.observePushed(makeFrame({ frameId: 4 }), binding)).toBeUndefined();
    expect(surfaceFrame).not.toHaveBeenCalled();

    // watchResolved forwards profile watchRowsFromBottom + overscanAbove and delivers pushed readings directly.
    const events: Array<{ frameId: number; fg: string; reason?: string }> = [];
    const stop = session.watchResolved(
      'term-1',
      () => binding,
      ev => { events.push({ frameId: ev.frame.frameId, fg: ev.reading.foreground, reason: ev.reason }); },
      { mode: 'sync_or_quiet' },
    );
    expect(receivedWatchOpts[0]).toMatchObject({ mode: 'sync_or_quiet', watchRowsFromBottom: 14, overscanAbove: 4 });

    push!(makeFrame({ frameId: 5, status: 'Working…' }), 'stale'); // Ignored (frameId <= 5)
    push!(makeFrame({ frameId: 6, status: 'Working…' }), 'sync');
    expect(events).toEqual([{ frameId: 6, fg: 'busy', reason: 'sync' }]);
    expect(surfaceFrame).not.toHaveBeenCalled();
    stop();

    // Explicit watchRowsFromBottom: 0 overrides profile default in watch().
    const stop2 = session.watch('term-1', () => {}, { watchRowsFromBottom: 0 });
    expect(receivedWatchOpts[1]?.watchRowsFromBottom).toBe(0);
    stop2();

    // waitForFrame afterReceipt anchors against outputRevision and surfaceEpoch.
    const waiting = session.waitForFrame(
      binding,
      frame => `rev:${frame.outputRevision}/ep:${frame.surfaceEpoch}`,
      { timeoutMs: 1_000, fallbackIntervalMs: 500, afterReceipt: { outputRevision: 20, surfaceEpoch: 2 } },
    );
    setTimeout(() => {
      push!({ ...makeFrame({ frameId: 7, outputRevision: 20 }), surfaceEpoch: 2 }, 'stale_rev');
    }, 5);
    setTimeout(() => {
      push!({ ...makeFrame({ frameId: 8, outputRevision: 1 }), surfaceEpoch: 3 }, 'epoch_bump');
    }, 15);
    const waited = await waiting;
    expect(waited?.value).toBe('rev:1/ep:3');
    session.dispose();
  });
});

describe('stageAndSubmitComposer<TState> v2 and confirmSubmittedComposer', () => {
  const defaultModes: TerminalSurfaceModes = {
    bracketedPaste: true,
    applicationCursor: false,
    focusReporting: false,
    kittyKeyboardFlags: 0,
  };

  it('forwards TState, anchors confirmations to writePaste/writeKeys receipts, and retries corrupted pastes via stageRetries', async () => {
    interface DriverState {
      readonly tag: string;
      readonly taken: boolean;
    }
    let draft = '';
    let rev = 1;
    let pasteAttempt = 0;
    let taken = false;
    const seenTags: string[] = [];
    const pressed: string[] = [];
    const wakeListeners = new Set<() => void>();
    const notify = () => { for (const fn of wakeListeners) fn(); };

    const result = await stageAndSubmitComposer<DriverState>({
      control: {
        paste: async () => { throw new Error('should prefer writePaste'); },
        keys: async ks => {
          pressed.push(...ks);
          if (ks.includes('C-u')) {
            draft = '';
            rev += 1;
            notify();
          }
        },
        writePaste: async text => {
          pasteAttempt += 1;
          const writeRev = rev;
          setTimeout(() => {
            // Attempt 1 arrives corrupted; Attempt 2 lands intact.
            draft = pasteAttempt === 1 ? 'CORRUPTED_PASTE' : text;
            rev += 1;
            notify();
          }, 5);
          return { outputRevision: writeRev, surfaceEpoch: 9 };
        },
        writeKeys: async ks => {
          pressed.push(...ks);
          const writeRev = rev;
          if (ks.includes('Enter')) {
            // Even if taken flips before repaint, stale frame at writeRev is ignored until rev advances.
            taken = true;
            setTimeout(() => {
              draft = '';
              rev += 1;
              notify();
            }, 10);
          }
          return { outputRevision: writeRev, surfaceEpoch: 9 };
        },
      },
      read: async expectedOwnedText => {
        const frame: TerminalSurfaceFrame = {
          ...makeFrame({ draftLines: [draft], outputRevision: rev, frameId: rev, modes: defaultModes }),
          surfaceEpoch: 9,
        };
        return {
          frame,
          reading: readSurface(frame, profile, { nativeTurnOpen: false, expectedOwnedText }),
          state: { tag: `rev-${rev}`, taken },
        };
      },
      text: 'clean prompt',
      wake: fn => {
        wakeListeners.add(fn);
        return () => { wakeListeners.delete(fn); };
      },
      canStart: (_frame, _reading, state) => {
        if (state) seenTags.push(`start:${state.tag}`);
        return true;
      },
      commitFence: async () => {},
      stageTimeoutMs: 500,
      stageIntervalMs: 20,
      stageRetries: {
        maxAttempts: 2,
        backoffMs: () => 5,
        isCorrupted: (_frame, reading, state) => {
          if (reading.draftText === 'CORRUPTED_PASTE') {
            if (state) seenTags.push(`corrupt:${state.tag}`);
            return true;
          }
          return false;
        },
      },
      wipe: { keyPauseMs: 0, settleMs: 0 },
      submit: {
        mode: 'single',
        confirmTimeoutMs: 500,
        confirmIntervalMs: 20,
        isTaken: (_frame, _reading, state) => {
          if (state) seenTags.push(`taken:${state.tag}`);
          return Boolean(state?.taken);
        },
      },
    });

    expect(pasteAttempt).toBe(2);
    expect(pressed).toContain('C-u');
    expect(pressed).toContain('Enter');
    expect(result).toMatchObject({
      status: 'submitted',
      enterCount: 1,
      state: { taken: true },
      receipt: { surfaceEpoch: 9 },
    });
    expect(seenTags.some(t => t.startsWith('start:'))).toBe(true);
    expect(seenTags.some(t => t.startsWith('corrupt:'))).toBe(true);
    expect(seenTags.some(t => t.startsWith('taken:'))).toBe(true);
  });

  it('confirms detached submissions outside the lock via confirmSubmittedComposer anchored to writeReceipt', async () => {
    let rev = 10;
    let draft = 'late prompt';
    const wakeListeners = new Set<() => void>();
    const notify = () => { for (const fn of wakeListeners) fn(); };

    setTimeout(() => {
      // Stale rev 10 even with empty draft must be skipped until rev advances past receipt (10).
      draft = '';
      notify();
    }, 5);
    setTimeout(() => {
      rev = 11;
      notify();
    }, 20);

    const confirmed = await confirmSubmittedComposer<{ readonly revSeen: number }>({
      read: async expectedOwnedText => {
        const frame: TerminalSurfaceFrame = {
          ...makeFrame({ draftLines: [draft], outputRevision: rev, frameId: rev }),
          surfaceEpoch: 4,
        };
        return {
          frame,
          reading: readSurface(frame, profile, { nativeTurnOpen: false, expectedOwnedText }),
          state: { revSeen: rev },
        };
      },
      text: 'late prompt',
      receipt: { outputRevision: 10, surfaceEpoch: 4 },
      wake: fn => {
        wakeListeners.add(fn);
        return () => { wakeListeners.delete(fn); };
      },
      timeoutMs: 1_000,
      intervalMs: 500,
    });

    expect(confirmed).toMatchObject({
      status: 'confirmed',
      state: { revSeen: 11 },
      receipt: { outputRevision: 10, surfaceEpoch: 4 },
    });
  });

  it('passes expectSurfaceEpoch/requireBracketedPaste to navigateSurface writeKeys/writePaste and anchors redraws to receipts', async () => {
    const graph: SurfaceNavigationGraph<'menu' | 'done'> = {
      nodes: {
        menu: frame => (frame.grid.plainText().includes('Menu:') ? { labels: ['Save'], focus: 'Save' } : undefined),
        done: frame => (frame.grid.plainText().includes('Saved:') ? { labels: ['Saved'] } : undefined),
      },
      edges: [
        {
          id: 'save',
          from: 'menu',
          key: 'Enter',
          to: ['done'],
          kind: 'navigate',
          versions: [{ minimum: '1.0.0', testedThrough: '2.0.0' }],
          stageText: {
            text: 'val',
            verify: frame => frame.grid.plainText().includes('Input: val'),
          },
        },
      ],
    };

    let screenText = 'Menu:\nInput: old\n> Save';
    let rev = 5;
    let frameId = 1;
    const watchers = new Set<(frame: TerminalSurfaceFrame) => void>();
    const mk = (): TerminalSurfaceFrame => ({
      ...surfaceFrameFromString(screenText, {
        cols: 40,
        rows: 3,
        styleAvailable: false,
        terminalId: 't1',
        paneId: 'p1',
        epoch: 1,
        frameId: ++frameId,
        capturedAt: frameId * 100,
        modes: defaultModes,
      }),
      coverage: 'continuous',
      outputRevision: rev,
      quietMs: 100,
      surfaceEpoch: 12,
    });
    const writeKeys = vi.fn(async (): Promise<TerminalWriteReceipt> => {
      const writeRev = rev;
      setTimeout(() => {
        screenText = 'Saved: val\n\n';
        rev = writeRev + 1;
        const snap = mk();
        for (const fn of watchers) fn(snap);
      }, 10);
      return { outputRevision: writeRev, surfaceEpoch: 12 };
    });
    const writePaste = vi.fn(async (text: string): Promise<TerminalWriteReceipt> => {
      const writeRev = rev;
      setTimeout(() => {
        screenText = `Menu:\nInput: ${text}\n> Save`;
        rev = writeRev + 1;
        const snap = mk();
        for (const fn of watchers) fn(snap);
      }, 5);
      return { outputRevision: writeRev, surfaceEpoch: 12 };
    });

    const navRes = await navigateSurface({
      graph,
      version: '1.5.0',
      target: { node: 'done' },
      capture: async () => mk(),
      press: async () => { throw new Error('should prefer writeKeys'); },
      writeKeys,
      writePaste,
      watch: fn => {
        watchers.add(fn);
        return () => { watchers.delete(fn); };
      },
      intervalMs: 1_000,
      timeoutMs: 2_000,
    });

    expect(navRes.status).toBe('reached');
    expect(writePaste).toHaveBeenCalledWith('val', false, { requireBracketedPaste: true, expectSurfaceEpoch: 12 });
    expect(writeKeys).toHaveBeenCalledWith(['Enter'], { expectSurfaceEpoch: 12 });
  });

  it('SurfaceSession.withInteraction suppresses passive watch frames, advances the barrier, and keeps transactional wakes live', async () => {
    const watchers = new Set<(frame: TerminalSurfaceFrame, reason?: string) => void>();
    const mk = (text: string, frameId: number): TerminalSurfaceFrame => surfaceFrameFromString(text, {
      cols: 30, rows: 3, styleAvailable: false, terminalId: 't1', paneId: 'p1', epoch: 1, frameId, capturedAt: frameId * 100,
    });
    const session = new SurfaceSession(
      {
        watchSurface: (_id, listener) => {
          watchers.add(listener);
          return () => { watchers.delete(listener); };
        },
        surfaceFrame: async () => mk(`${RULE}\n> \n${RULE}`, 1),
      },
      profile,
    );

    const passiveFrames: number[] = [];
    const resumed = vi.fn();
    const stopWatch = session.watch('t1', frame => passiveFrames.push(frame.frameId), { onResume: resumed });
    const wakeFired = vi.fn();
    const stopWake = session.createWake('t1')!(wakeFired);

    const binding = { id: 't1', epoch: 1 };
    const preFrame = mk(`${RULE}\n> \n${RULE}`, 1);
    for (const fn of watchers) fn(preFrame, 'quiet');
    expect(passiveFrames).toEqual([1]);
    expect(wakeFired).toHaveBeenCalledTimes(1);

    const midFrame = mk(`${RULE}\n> pasted draft\n${RULE}`, 2);
    await session.withInteraction(async () => {
      expect(session.isInteracting).toBe(true);
      for (const fn of watchers) fn(midFrame, 'sync');
      expect(session.observePushed(midFrame, binding)).toBeUndefined();
      expect(passiveFrames).toEqual([1]);
      expect(wakeFired).toHaveBeenCalledTimes(2);
    });

    expect(session.isInteracting).toBe(false);
    expect(resumed).toHaveBeenCalledTimes(1);
    // Mid-interaction frame must never replay through observePushed after exiting withInteraction.
    expect(session.observePushed(midFrame, binding)).toBeUndefined();

    const postFrame = mk(`${RULE}\n> \n${RULE}`, 3);
    for (const fn of watchers) fn(postFrame, 'quiet');
    expect(passiveFrames).toEqual([1, 3]);
    expect(session.observePushed(postFrame, binding)?.frame.frameId).toBe(3);

    stopWake();
    stopWatch();
    session.dispose();
  });
});
