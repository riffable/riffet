import { describe, expect, it, vi } from 'vitest';
import { AppError } from './errors.js';
import {
  matchesDraftCodec,
  stageAndSubmitComposer,
  type DraftCodec,
} from './surface-composer.js';
import { type TerminalSurfaceFrame, type TerminalSurfaceModes } from './surface-grid.js';
import { navigateSurface, readSurfaceNode, type SurfaceNavigationGraph } from './surface-navigation.js';
import { SurfaceSession, type SurfaceBinding, type SurfaceTerminalPort } from './surface-session.js';
import { readSurface, surfaceFrameFromString, type SurfaceStringOptions } from './surface.js';
import { makeFrame, profile, RULE } from './surface-sota-harness.js';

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

  it('waits for paste mode and rechecks only the refused step during a cold resume', async () => {
    const writes: string[] = [];
    let revision = 0;
    let draft = '';
    let pastes = 0;
    let enters = 0;
    const result = await stageAndSubmitComposer({
      text: 'hello',
      requireBracketedPaste: true,
      commitFence: async () => { writes.push('fence@' + revision); },
      control: {
        paste: async (text, _submit, opts) => {
          if (pastes++ === 0) throw Object.assign(new Error(), { code: 'PASTE_MODE_INACTIVE' });
          if (pastes === 2) throw Object.assign(new Error(), { code: 'SURFACE_EPOCH_MISMATCH' });
          writes.push('paste@' + opts?.expectOutputRevision);
          draft = text;
        },
        keys: async (_keys, opts) => {
          if (enters++ === 0) throw Object.assign(new Error(), { code: 'SURFACE_EPOCH_MISMATCH' });
          writes.push('enter@' + opts?.expectOutputRevision);
        },
      },
      read: async () => {
        revision++;
        const frame = makeFrame({
          draftLines: [revision === 8 ? '' : draft], outputRevision: revision, syncActive: revision === 10,
          quietMs: [2, 11].includes(revision) ? 5 : 40,
          modes: { ...defaultModes, bracketedPaste: ![1, 4].includes(revision) },
        });
        const reading = readSurface(frame, profile);
        // Claude may briefly paint a busy indicator before the paste appears after --resume.
        if (revision === 8) return { frame, reading: { ...reading, foreground: 'busy', reason: 'foreground_busy' } };
        return { frame, reading: revision === 5 ? { ...reading, foreground: 'busy', reason: 'output_growth' } : reading };
      },
      exclusive: { deadline: Date.now() + 2_000, beforeEnter: () => true },
      stageIntervalMs: 5,
      submit: { mode: 'single' },
    });
    expect(result).toMatchObject({ status: 'submitted', enterCount: 1 });
    expect(writes).toEqual(['fence@3', 'paste@7', 'enter@12']);
  });

  it.each(['empty during growth', 'replaced', 'same version', 'older version', 'stop'])(
    'never retries Enter after loss of the staged target or authorization (%s)', async scenario => {
      let draft = '';
      let revision = 1;
      let refused = false;
      const keys = vi.fn(async () => {
        if (refused) return;
        refused = true;
        if (scenario === 'empty during growth') draft = '';
        if (scenario === 'replaced') draft = 'other message';
        revision += scenario === 'same version' ? 0 : scenario === 'older version' ? -1 : 1;
        throw Object.assign(new Error(), { code: 'SURFACE_EPOCH_MISMATCH' });
      });
      const result = await stageAndSubmitComposer({
        text: 'original',
        control: { paste: async text => { draft = text; revision++; }, keys },
        commitFence: async () => {},
        read: async () => {
          const frame = makeFrame({ draftLines: [draft], outputRevision: revision, modes: defaultModes });
          const reading = readSurface(frame, profile);
          if (refused && !draft) {
            draft = 'other message';
            revision++;
            return { frame, reading: { ...reading, foreground: 'busy', reason: 'output_growth' } };
          }
          return { frame, reading };
        },
        abortCheck: () => refused && scenario === 'stop',
        exclusive: { deadline: Date.now() + 1_000, beforeEnter: () => true },
        submit: { mode: 'single' },
      });
      expect(result).toMatchObject({ status: 'unconfirmed', enterCount: 0 });
      expect(keys).toHaveBeenCalledTimes(1);
    },
  );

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
