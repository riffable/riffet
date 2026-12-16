import { describe, expect, it, vi } from 'vitest';
import { actKeys, actPaste, runInterruptTransaction } from './surface-actuator.js';
import { confirmSubmittedComposer, stageAndSubmitComposer } from './surface-composer.js';
import {
  type TerminalSurfaceFrame,
  type TerminalSurfaceModes,
  type TerminalWriteReceipt,
} from './surface-grid.js';
import { navigateSurface, type SurfaceNavigationGraph } from './surface-navigation.js';
import {
  SurfaceSession,
  type SurfaceBinding,
  type SurfaceTerminalPort,
  type SurfaceWatchOptions,
} from './surface-session.js';
import { readSurface, surfaceFrameFromString, type TuiSurfaceProfile } from './surface.js';
import { makeFrame, profile, RULE } from './surface-sota-harness.js';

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
