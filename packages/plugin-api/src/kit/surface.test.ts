import { describe, expect, it } from 'vitest';
import {
  borderColumns, hashSurfaceZone, hasRowIdentity, lastRowMatching, promptInputLeft, readSurface, rowBand,
  surfaceFrameFromString, SurfaceTracker, UNKNOWN_ESCALATION_MS, type SurfaceStringOptions, type TuiSurfaceProfile,
} from './surface.js';
import type { CellGrid, CellGridRow, TerminalSurfaceFrame } from './surface-grid.js';

const rule = '─────────────────────';
const idle = { nativeTurnOpen: false };
const nativeTurn = { nativeTurnOpen: true };

const profile: TuiSurfaceProfile = {
  supportedBuffers: ['normal', 'alternate'],
  allowSoftwareCursor: true,
  placeholderStyles: ['dim', 'inverse_then_dim'],
  locateComposer(grid) {
    const top = Array.from({ length: grid.rows }, (_, y) => y).find(y => grid.rowText(y) === rule);
    if (top === undefined) return;
    let bottom = top + 2;
    while (bottom < grid.rows && grid.rowText(bottom) !== rule) bottom++;
    if (bottom >= grid.rows || grid.cell(0, top + 1)?.char !== '❯') return;
    return {
      top, bottom: bottom + 1, left: 0, right: grid.cols,
      input: { top: top + 1, bottom, left: 2, right: grid.cols },
      continuationLeft: 0,
      hint: { x: 2, y: top + 1 },
    };
  },
  locateStatus(grid, composer) {
    return { left: 0, right: grid.cols, top: composer.top - 2, bottom: composer.top };
  },
  locateOverlay(grid) {
    const top = Array.from({ length: grid.rows }, (_, y) => y).find(y => grid.rowText(y)?.startsWith('Dialog:'));
    return top === undefined ? undefined : { left: 0, right: grid.cols, top, bottom: grid.rows };
  },
  keyboard(grid, { footer }) {
    return footer && grid.rowText(footer.top) === 'Footer focused' ? 'footer' : undefined;
  },
  foreground(grid, { status }) {
    const line = status && grid.rowText(status.bottom - 1);
    if (line?.startsWith('Working…')) return 'busy';
    return line?.startsWith('  ') ? 'ambiguous' : 'ready';
  },
  background(grid, { footer }) {
    return footer && grid.rowText(footer.top) === 'Background tasks' ? 'present' : 'none';
  },
  plainPlaceholder: text => text === 'Known legacy hint',
  isOpaqueDraft: text => /^\[Pasted text #\d+\]$/.test(text),
};

type FrameOptions = Partial<SurfaceStringOptions>;

function frame(status = '', content = '', opts: FrameOptions = {}, continuation?: string): TerminalSurfaceFrame {
  const input = ['Transcript', '', ...status.split('\n'), rule, '❯ ' + content];
  const cursorY = input.length - 1;
  if (continuation !== undefined) input.push(continuation);
  input.push(rule, 'Background tasks');
  while (input.length < 10) input.push('');
  return surfaceFrameFromString(input.join('\n'), {
    cols: 72, styleAvailable: true, cursorVisible: true, cursorX: 2, cursorY, ...opts,
  });
}

function at(capturedAt: number, status: string, opts: FrameOptions = {}): TerminalSurfaceFrame {
  return frame(status, '', { capturedAt, frameId: capturedAt + 1, ...opts });
}

describe('TUI surface', () => {
  it('preserves physical rows and resolves overlay, footer, and composer focus', () => {
    const input = frame('Status');
    expect(input.grid.rowText(1)).toBe('');
    expect(input.grid.rowText(7)).toBe('');
    expect(readSurface(input, profile)).toMatchObject({
      keyboard: 'main_composer', foreground: 'ready', background: 'present',
      zones: {
        transcript: { top: 0, bottom: 1 }, status: { top: 1, bottom: 3 },
        composer: { top: 3, bottom: 6, input: { top: 4, bottom: 5, left: 2, right: 72 } },
        footer: { top: 6, bottom: 10 },
      },
    });
    const screen = input.grid.plainText().replace('Background tasks', 'Dialog: confirm');
    const overlay = surfaceFrameFromString(screen, {
      cols: 72, styleAvailable: false, cursorVisible: true, cursorX: 2, cursorY: 4,
    });
    expect(readSurface(overlay, profile)).toMatchObject({ keyboard: 'dialog', foreground: 'unknown', zones: { overlay: { top: 6 } } });
    const footer = surfaceFrameFromString(screen.replace('Dialog: confirm', 'Footer focused'), {
      cols: 72, styleAvailable: false, cursorVisible: true, cursorX: 2, cursorY: 6,
    });
    expect(readSurface(footer, profile).keyboard).toBe('footer');
  });

  it('requires a visible editable cursor or a unique software cursor', () => {
    expect(readSurface(frame('', '\x1b[7m \x1b[0m', { cursorVisible: false }), profile).keyboard).toBe('main_composer');
    expect(readSurface(frame('', '界x', { cursorX: 3 }), profile).keyboard).toBe('unknown');
    expect(readSurface(frame('', '界x', { cursorX: 4 }), profile).keyboard).toBe('main_composer');
    expect(readSurface(frame('', '', { cursorX: 72 }), profile).keyboard).toBe('main_composer');
    expect(readSurface(frame('', '', { cursorX: 73 }), profile).keyboard).toBe('unknown');
    expect(readSurface(frame('', '\x1b[7ma\x1b[0m', { cursorX: 3 }), profile).reason).toBe('focus_conflict');
    expect(readSurface(frame('', '\x1b[7ma\x1b[0m b \x1b[7mc\x1b[0m'), profile).reason).toBe('focus_conflict');
  });

  it('fails closed when tmux or unsafe cell geometry owns the keyboard', () => {
    expect(readSurface(frame('', '', { paneInMode: true }), profile)).toMatchObject({
      keyboard: 'terminal_blocker', reason: 'terminal_blocker', draft: 'unknown',
    });
    expect(readSurface(frame('', '', { paneDead: true }), profile).reason).toBe('pane_dead');
    expect(readSurface(frame('', '', { passwordInput: true }), profile)).toMatchObject({
      keyboard: 'terminal_blocker', reason: 'password_input', foreground: 'unknown', draft: 'unknown',
    });
    expect(readSurface(frame('', '', { alternateScreen: true }), { ...profile, supportedBuffers: ['normal'] })).toMatchObject({
      keyboard: 'unknown', reason: 'alt_screen',
    });
    expect(readSurface(frame('', '\tunsafe'), profile)).toMatchObject({ keyboard: 'unknown', reason: 'geometry_unknown' });
    expect(readSurface(frame('\tunsafe'), profile)).toMatchObject({ keyboard: 'unknown', reason: 'geometry_unknown' });
    expect(readSurface(frame('', '', { rows: 11 }), profile).reason).toBe('geometry_unknown');
    // An overflowing row in the transcript does not invalidate the composer, while overflow in composer/status/overlay still fails closed.
    const transcriptOverflow = surfaceFrameFromString(
      ['x'.repeat(80), '', 'Status', rule, '❯ ', rule, 'Background tasks', '', '', ''].join('\n'),
      { cols: 72, styleAvailable: true, cursorVisible: true, cursorX: 2, cursorY: 4 },
    );
    expect(readSurface(transcriptOverflow, profile)).toMatchObject({ keyboard: 'main_composer', foreground: 'ready', draft: 'empty' });
    expect(readSurface(frame('x'.repeat(80)), profile)).toMatchObject({ keyboard: 'unknown', reason: 'geometry_unknown' });
    expect(readSurface(frame('', 'x'.repeat(80)), profile)).toMatchObject({ keyboard: 'unknown', reason: 'geometry_unknown' });
    const overlayOverflow = surfaceFrameFromString(
      ['Transcript', '', 'Status', rule, '❯ ', rule, `Dialog: ${'x'.repeat(80)}`, '', '', ''].join('\n'),
      { cols: 72, styleAvailable: true, cursorVisible: true, cursorX: 2, cursorY: 4 },
    );
    expect(readSurface(overlayOverflow, profile)).toMatchObject({ keyboard: 'unknown', reason: 'geometry_unknown' });
  });

  it('reserves placeholders for complete styles in the hint slot and preserves actual drafts', () => {
    const novelHint = '\x1b[7mN\x1b[0;2mew wording in CLI 2.2\x1b[0m';
    expect(readSurface(frame(), profile).draft).toBe('empty');
    expect(readSurface(frame('', novelHint, { cursorVisible: false }), profile).draft).toBe('placeholder');
    expect(readSurface(frame('', '\x1b[2mDifferent hint\x1b[0m'), profile).draft).toBe('placeholder');
    expect(readSurface(frame('', 'New wording in CLI 2.2'), profile).draft).toBe('foreignDraft');
    expect(readSurface(frame('', '\x1b[2mPartial\x1b[0m edit'), profile).draft).toBe('foreignDraft');
    expect(readSurface(frame('', '  ', { cursorX: 4 }), profile).draft).toBe('foreignDraft');
    expect(readSurface(frame('', '\x1b[2mDim at an edited cursor\x1b[0m', { cursorX: 4 }), profile).draft).toBe('foreignDraft');
    expect(readSurface(frame('', '\x1b[2m[Pasted text #1]\x1b[0m'), profile).draft).toBe('foreignDraft');
    expect(readSurface(frame('', novelHint, {}, 'continuation'), profile)).toMatchObject({
      draft: 'foreignDraft', draftText: 'New wording in CLI 2.2\ncontinuation',
    });
    expect(readSurface(frame('', 'my text', {}, 'next line'), profile, {
      ...idle, expectedOwnedText: 'my text\r\nnext line',
    }).draft).toBe('ownedDraft');
  });

  it('only uses plain placeholder compatibility when asked and never invents an inverse cursor', () => {
    const unstyled = frame('', '\x1b[7mK\x1b[0;2mnown legacy hint\x1b[0m', {
      styleAvailable: false, cursorVisible: false,
    });
    expect(readSurface(unstyled, profile)).toMatchObject({ keyboard: 'unknown', draft: 'foreignDraft' });
    expect(readSurface(unstyled, profile, { ...idle, allowPlainPlaceholder: true })).toMatchObject({
      keyboard: 'unknown', draft: 'placeholder',
    });
    const actualPlain = frame('', 'Someone typed a draft', { styleAvailable: false });
    expect(readSurface(actualPlain, profile, { ...idle, allowPlainPlaceholder: true }).draft).toBe('foreignDraft');
    const stringProfile: TuiSurfaceProfile = {
      ...profile,
      locateComposer(grid) {
        const composer = profile.locateComposer(grid);
        return composer && { ...composer, legacyFocus: true };
      },
    };
    const raw = unstyled.grid.plainText();
    expect(readSurface(surfaceFrameFromString(raw, { styleAvailable: false }), stringProfile).keyboard).toBe('main_composer');
    expect(readSurface(surfaceFrameFromString(raw, {
      styleAvailable: false, cursorVisible: false,
    }), stringProfile).keyboard).toBe('unknown');
  });
});

describe('SurfaceTracker', () => {
  it('detects known busy markers, in-place status animation, and growing output', () => {
    const tracker = new SurfaceTracker(profile);
    expect(tracker.observe(at(0, 'Working… now')).reason).toBe('foreground_busy');
    tracker.observe(at(200, '⠋ Streaming'));
    expect(tracker.observe(at(400, '⠙ Streaming'))).toMatchObject({ foreground: 'busy', reason: 'status_activity' });
    expect(tracker.observe(at(600, '⠙ Streaming more'))).toMatchObject({ foreground: 'busy', reason: 'output_growth' });
    expect(tracker.readCurrent(at(700, '⠙ Streaming more')).foreground).toBe('busy');
    tracker.observe(at(800, '\x1b[2m⠙ Streaming more\x1b[0m'));
    expect(tracker.observe(at(900, '⠙ Streaming more')).reason).toBe('status_activity');
  });

  it('accepts a final status text that replaces a busy marker', () => {
    const tracker = new SurfaceTracker(profile);
    tracker.observe(at(0, 'Working… now'));
    expect(tracker.readCurrent(at(200, 'Finished the turn')).foreground).toBe('ready');
    expect(tracker.observe(at(400, 'Header\nFinished the turn')).foreground).toBe('ready');
    // A passive poll can see copy mode before a lock holder finishes processing an older capture.
    tracker.observe(at(600, 'Finished the turn', { paneInMode: true }));
    expect(tracker.readCurrent(at(500, 'Finished the turn'))).toMatchObject({ keyboard: 'unknown', reason: 'stale_frame' });
  });

  it('recognizes a changing spinner and timer without classifying rewritten prose as status activity', () => {
    const tracker = new SurfaceTracker({ ...profile, foreground: () => 'ambiguous' });
    tracker.observe(at(0, '⠋ Preparing… (9s · ↓ 31 tokens)'));
    expect(tracker.observe(at(200, '⠙ Preparing… (10s · ↓ 42 tokens)')))
      .toMatchObject({ foreground: 'busy', reason: 'status_activity' });
    tracker.observe(at(400, '⏺ The sample took 3 seconds.'));
    expect(tracker.observe(at(600, '⏺ The sample took 4 seconds.')))
      .toMatchObject({ foreground: 'unknown', reason: 'ambiguous_status' });
    expect(tracker.observe(at(800, '⠇ Checking another result… (1s)')))
      .toMatchObject({ foreground: 'unknown', reason: 'ambiguous_status' });
  });

  it('settles an unrecognized status line only after two quiet seconds and a closed native turn', () => {
    const tracker = new SurfaceTracker({ ...profile, foreground: () => 'ambiguous' });
    const unknown = (time: number, quietMs: number) => ({
      ...at(time, 'Unrecognized status'), coverage: 'continuous' as const, quietMs, outputRevision: 1,
    });
    expect(tracker.observe(unknown(0, 0))).toMatchObject({ foreground: 'unknown', reason: 'ambiguous_status' });
    expect(tracker.observe(unknown(1_999, 1_999)).foreground).toBe('unknown');
    expect(tracker.observe(unknown(2_000, 2_000), nativeTurn).foreground).toBe('unknown');
    expect(tracker.observe(unknown(2_100, 2_100)).foreground).toBe('ready');
    expect(tracker.readCurrent(unknown(2_200, 2_200)).foreground).toBe('ready');
  });

  it('settles the static wrapped prose using independent captures and carries the verdict to lock-held reads', () => {
    const tracker = new SurfaceTracker(profile);
    const prose = '⏺ A line of static prose\n  continuing on another physical row';
    expect(tracker.observe(at(100, prose)).foreground).toBe('unknown');
    expect(tracker.observe(at(2_100, prose, { frameId: 101 })).foreground).toBe('unknown');
    expect(tracker.readCurrent(at(2_200, prose)).foreground).toBe('unknown');
    expect(tracker.observe(at(2_200, prose)).foreground).toBe('ready');
    expect(tracker.readCurrent(at(2_300, prose)).foreground).toBe('ready');
    expect(tracker.readCurrent(at(2_400, prose, { cols: 80 })).foreground).toBe('unknown');
    expect(tracker.readCurrent(at(2_500, prose + '\n  with new output'))).toMatchObject({ foreground: 'busy', reason: 'output_growth' });
    expect(tracker.readCurrent(at(2_600, prose)).foreground).toBe('ready');
  });

  it('requires settled prose evidence when a fresh frame changes from direct readiness to ambiguous', () => {
    const changingProfile: TuiSurfaceProfile = {
      ...profile,
      foreground: (grid, { footer }) => grid.rowText(footer!.top) === 'Ambiguous' ? 'ambiguous' : 'ready',
    };
    const tracker = new SurfaceTracker(changingProfile);
    const initial = at(0, '  Prose');
    const fresh = surfaceFrameFromString(initial.grid.plainText().replace('Background tasks', 'Ambiguous'), {
      styleAvailable: true, cursorVisible: true, cols: initial.cols, cursorX: 2, cursorY: 4, frameId: 2, capturedAt: 2_100,
    });
    expect(tracker.observe(initial).foreground).toBe('ready');
    expect(tracker.readCurrent(fresh).foreground).toBe('unknown');
  });

  it('holds ambiguous prose during a native turn and restarts the stability window after growth', () => {
    const tracker = new SurfaceTracker(profile);
    tracker.observe(at(0, '  Wrapped prose'), nativeTurn);
    expect(tracker.observe(at(2_100, '  Wrapped prose'), nativeTurn).foreground).toBe('unknown');
    expect(tracker.readCurrent(at(2_200, '  Wrapped prose')).foreground).toBe('unknown');
    expect(tracker.observe(at(2_300, '  Wrapped prose grows')).foreground).toBe('busy');
    expect(tracker.observe(at(2_400, '  Wrapped prose grows')).foreground).toBe('unknown');
    expect(tracker.observe(at(4_300, '  Wrapped prose grows')).foreground).toBe('ready');
    expect(tracker.readCurrent(at(4_400, '  Wrapped prose grows'), nativeTurn).foreground).toBe('unknown');
  });

  it('uses continuous quiet time and rejects fresh revisions that the tracker has not observed', () => {
    // Without background tasks nothing but the foreground explains new output.
    const tracker = new SurfaceTracker({ ...profile, background: () => 'none' });
    const prose = '  Continuously observed prose';
    const continuous = (time: number, quietMs: number, outputRevision = 1): TerminalSurfaceFrame => ({
      ...at(time, prose), coverage: 'continuous', quietMs, outputRevision, streamId: 'stream',
    });
    tracker.observe(continuous(0, 0));
    expect(tracker.observe(continuous(2_000, 500)).foreground).toBe('unknown');
    expect(tracker.observe(continuous(4_000, 2_000)).foreground).toBe('ready');
    expect(tracker.readCurrent(continuous(4_100, 2_100)).foreground).toBe('ready');
    expect(tracker.readCurrent(continuous(4_200, 0, 2)).foreground).toBe('unknown');
  });

  it('keeps foreground unknown when the pane keeps repainting around unchanged prose', () => {
    const tracker = new SurfaceTracker(profile);
    const repainting = (time: number, prose = '  Final answer') => ({
      ...at(time, prose), coverage: 'continuous' as const, quietMs: 300, outputRevision: time, streamId: 'stream',
    });
    tracker.observe(repainting(0));
    expect(tracker.observe(repainting(2_000)).foreground).toBe('unknown');
    expect(tracker.observe(repainting(4_000)).foreground).toBe('unknown');
    expect(tracker.readCurrent(repainting(4_300)).foreground).toBe('unknown');
    // The answer itself moving restarts the window.
    expect(tracker.observe(repainting(4_600, '  Final answer grows')).foreground).toBe('busy');
    expect(tracker.observe(repainting(6_000, '  Final answer grows')).foreground).toBe('unknown');
    expect(tracker.observe(repainting(9_000, '  Final answer grows')).foreground).toBe('unknown');
  });

  it.each([
    ['resize', (time: number) => at(time, '  Prose', { cols: 80 })],
    ['epoch', (time: number) => at(time, '  Prose', { epoch: 1 })],
    ['pane', (time: number) => at(time, '  Prose', { paneId: '%2' })],
    ['stream', (time: number) => ({ ...at(time, '  Prose'), streamId: 'new' })],
    ['coverage gap', (time: number) => ({ ...at(time, '  Prose'), coverage: 'gap' as const })],
    ['buffer switch', (time: number) => at(time, '  Prose', { alternateScreen: true })],
  ] as const)('discards temporal evidence after a %s', (_label, changed) => {
    const tracker = new SurfaceTracker(profile);
    tracker.observe(at(0, '  Prose'));
    expect(tracker.observe(at(2_000, '  Prose')).foreground).toBe('ready');
    expect(tracker.observe(changed(2_100)).foreground).toBe('unknown');
  });

  it('breaks comparisons across failed captures and keeps the unresolved deadline for the same pane', () => {
    const tracker = new SurfaceTracker(profile);
    const binding = { terminalId: 'terminal', paneId: '%1' };
    tracker.observe(at(0, '  Static prose', binding));
    expect(tracker.observeMissing('terminal', 0, 300)).toMatchObject({ foreground: 'unknown', unknownSince: 0 });
    expect(tracker.observe(at(2_000, '  Static prose', binding))).toMatchObject({ foreground: 'unknown', unknownSince: 0 });
    expect(tracker.observeMissing('terminal', 0, UNKNOWN_ESCALATION_MS).escalationReady).toBe(true);
    expect(tracker.observe(at(8_100, '  Static prose', { ...binding, paneId: '%2' }))).toMatchObject({
      foreground: 'unknown', unknownSince: 8_100, escalationReady: false,
    });
  });

  it('escalates an unresolved hold at 8s and clears the deadline on recovery', () => {
    const tracker = new SurfaceTracker(profile);
    const hidden = (time: number) => at(time, '', { cursorVisible: false });
    expect(tracker.observe(hidden(0))).toMatchObject({ unknownSince: 0, escalationReady: false });
    expect(tracker.observe(hidden(UNKNOWN_ESCALATION_MS - 1)).escalationReady).toBe(false);
    expect(tracker.observe(hidden(UNKNOWN_ESCALATION_MS))).toMatchObject({ unknownSince: 0, escalationReady: true });
    expect(tracker.observe(at(9_000, ''))).toMatchObject({ foreground: 'ready', escalationReady: false });
    expect(tracker.observe(hidden(9_100))).toMatchObject({ unknownSince: 9_100, escalationReady: false });
  });

  it('excludes suspended process time when settling ambiguous prose and unknown escalations (T9)', () => {
    let suspendedMs = 0;
    const clock = { elapsedSince: (since: number, now = Date.now()) => now - since - suspendedMs };
    const tracker = new SurfaceTracker(profile, UNKNOWN_ESCALATION_MS, clock);
    const hidden = (time: number) => at(time, '', { cursorVisible: false });
    expect(tracker.observe(hidden(0))).toMatchObject({ unknownSince: 0, escalationReady: false });
    // Process slept for 30 s: wall time crossed 8 s, awake time is only 1 s.
    suspendedMs = 30_000;
    expect(tracker.observe(hidden(31_000))).toMatchObject({ unknownSince: 0, escalationReady: false });
    expect(tracker.observe(hidden(38_000))).toMatchObject({ unknownSince: 0, escalationReady: true });

    const proseTracker = new SurfaceTracker(profile, UNKNOWN_ESCALATION_MS, clock);
    suspendedMs = 0;
    expect(proseTracker.observe(at(0, '  Static prose')).foreground).toBe('unknown');
    suspendedMs = 10_000;
    expect(proseTracker.observe(at(11_000, '  Static prose')).foreground).toBe('unknown');
    expect(proseTracker.observe(at(12_000, '  Static prose')).foreground).toBe('ready');
  });

  it('exposes statusDigest on SurfaceTracker readings matching hashSurfaceZone', () => {
    const tracker = new SurfaceTracker(profile);
    const first = at(0, 'Status A');
    const second = at(200, 'Status A   ');
    const third = at(400, 'Status B');
    const r1 = tracker.observe(first);
    const r2 = tracker.readCurrent(second);
    const r3 = tracker.observe(third);
    expect(r1.statusDigest).toBe(hashSurfaceZone(first.grid, r1.zones.status!));
    expect(r2.statusDigest).toBe(r1.statusDigest);
    expect(r3.statusDigest).toBe(hashSurfaceZone(third.grid, r3.zones.status!));
    expect(r3.statusDigest).not.toBe(r1.statusDigest);
    // Split-pane sub-rect hashes only columns inside the zone.
    const splitA = surfaceFrameFromString('left text | diff A', { styleAvailable: false, cols: 20, rows: 1 }).grid;
    const splitB = surfaceFrameFromString('left text | diff B', { styleAvailable: false, cols: 20, rows: 1 }).grid;
    const leftZone = { left: 0, right: 10, top: 0, bottom: 1 };
    expect(hashSurfaceZone(splitA, leftZone)).toBe(hashSurfaceZone(splitB, leftZone));
  });

  it('uses native rowId and dirty flags to distinguish status_activity from output_growth', () => {
    const withRowMeta = (
      base: TerminalSurfaceFrame,
      rowIds: readonly string[],
      dirtyRows: ReadonlySet<number> = new Set(),
    ): TerminalSurfaceFrame => {
      const grid: CellGrid = {
        cols: base.grid.cols,
        rows: base.grid.rows,
        styleAvailable: base.grid.styleAvailable,
        truncated: base.grid.truncated,
        row(y): CellGridRow | undefined {
          const inner = base.grid.row(y);
          if (!inner) return undefined;
          const rowId = rowIds[y];
          return {
            ...inner,
            ...(rowId !== undefined ? { rowId } : {}),
            dirty: dirtyRows.has(y),
          };
        },
        cell: (x, y) => base.grid.cell(x, y),
        rowText: y => base.grid.rowText(y),
        styledRuns: y => base.grid.styledRuns(y),
        plainText: () => base.grid.plainText(),
      };
      return { ...base, grid };
    };

    const baseIds = ['t0', 's0', 's1', 'c0', 'c1', 'c2', 'f0', 'f1', 'f2', 'f3'];
    const tracker = new SurfaceTracker(profile);

    // 1. Initial frame establishes row identity.
    const f1 = withRowMeta(at(0, '⠋ Thinking (1s)'), baseIds);
    expect(hasRowIdentity(f1.grid)).toBe(true);
    expect(hasRowIdentity(at(0, 'Thinking').grid)).toBe(false);
    expect(tracker.observe(f1).foreground).toBe('ready');

    // 2. Identical status rowId with animating spinner glyph & timer -> status_activity.
    const f2 = withRowMeta(at(100, '⠙ Thinking (2s)'), baseIds, new Set([2]));
    expect(tracker.observe(f2)).toMatchObject({ foreground: 'busy', reason: 'status_activity' });

    // 3. Redundant full-screen repaint (dirty=true, same text & style) must NOT false-positive as busy.
    const f3 = withRowMeta(at(200, '⠙ Thinking (2s)'), baseIds, new Set([2]));
    expect(tracker.observe(f3)).toMatchObject({ foreground: 'ready', reason: undefined });

    // 4. Replacing a spinner with unrelated ambiguous prose on the same rowId stays unknown (settle path), not status_activity.
    const f4 = withRowMeta(at(300, '  Settling final answer'), baseIds, new Set([2]));
    expect(tracker.observe(f4)).toMatchObject({ foreground: 'unknown', reason: 'ambiguous_status' });

    // 5. Preserved prior rowId ('s0') followed by a newly appended rowId ('s2') with unrelated text -> output_growth.
    const scrolledIds = ['t1', 's0', 's2', 'c0', 'c1', 'c2', 'f0', 'f1', 'f2', 'f3'];
    const f5 = withRowMeta(at(400, 'Brand new line'), scrolledIds);
    expect(tracker.observe(f5)).toMatchObject({ foreground: 'busy', reason: 'output_growth' });

    // 6. Full-screen clear replacing every rowId with a settled prose frame must NOT false-positive as output_growth.
    const replacedIds = ['n0', 'n1', 'n2', 'c0', 'c1', 'c2', 'f0', 'f1', 'f2', 'f3'];
    const f6 = withRowMeta(at(500, '  Fresh screen prose'), replacedIds);
    expect(tracker.observe(f6)).toMatchObject({ foreground: 'unknown', reason: 'ambiguous_status' });

    // 7. Fast scroll replacing every status rowId while spinner animates -> still detects status_activity.
    const fastScrollIds = ['x0', 'x1', 'x2', 'c0', 'c1', 'c2', 'f0', 'f1', 'f2', 'f3'];
    const fastScrollIds2 = ['y0', 'y1', 'y2', 'c0', 'c1', 'c2', 'f0', 'f1', 'f2', 'f3'];
    tracker.observe(withRowMeta(at(550, '⠋ Thinking (1s)'), fastScrollIds));
    expect(tracker.observe(withRowMeta(at(580, '⠙ Thinking (2s)'), fastScrollIds2))).toMatchObject({ foreground: 'busy', reason: 'status_activity' });

    // 8. Same rowIds, but transcript row grows in place -> output_growth.
    const transcriptFrame = (capturedAt: number, transcriptLine: string) => {
      const raw = [transcriptLine, '', 'Idle status', rule, '❯ ', rule, 'Background tasks', '', '', ''].join('\n');
      const base = surfaceFrameFromString(raw, {
        cols: 72, styleAvailable: true, cursorVisible: true, cursorX: 2, cursorY: 4,
        capturedAt, frameId: capturedAt + 1,
      });
      return withRowMeta(base, scrolledIds);
    };
    tracker.observe(transcriptFrame(600, 'Hello'));
    expect(tracker.observe(transcriptFrame(700, 'Hello world'))).toMatchObject({ foreground: 'busy', reason: 'output_growth' });
  });
});

describe('surface geometry helpers', () => {
  const grid = (lines: string[], cols = 12) => surfaceFrameFromString(lines.join('\n'), { styleAvailable: false, cols, rows: lines.length }).grid;

  it('reserves one column after the prompt glyph, with or without trailing blanks', () => {
    const g = grid(['> ', '>x', '  ❯ hi']);
    expect(promptInputLeft(g, 0, 0)).toBe(2);
    expect(promptInputLeft(g, 1, 0)).toBe(1);
    expect(promptInputLeft(g, 2, 2)).toBe(4);
  });

  it('rejects an input column at or past the right edge', () => {
    const g = grid(['> x'], 3);
    expect(promptInputLeft(g, 0, 0)).toBe(2);
    expect(promptInputLeft(g, 0, 0, 2)).toBeUndefined();
    expect(promptInputLeft(g, 0, 0, 1)).toBeUndefined();
    expect(promptInputLeft(grid(['>'], 1), 0, 0)).toBeUndefined();
  });

  it('builds full-width bands and finds the last matching row', () => {
    const g = grid(['a', 'b', 'a', '']);
    expect(rowBand(g, 1, 3)).toEqual({ left: 0, right: 12, top: 1, bottom: 3 });
    expect(rowBand(g, 2, 2)).toBeUndefined();
    expect(lastRowMatching(g, /a/)).toBe(2);
    expect(lastRowMatching(g, /a/, 2)).toBe(0);
    expect(lastRowMatching(g, /z/)).toBe(-1);
  });

  it('measures box borders and requires an interior', () => {
    const g = grid(['  ╭────╮', '  ╭╮', ''], 10);
    expect(borderColumns(g, 0, '╭', '╮')).toEqual({ left: 2, right: 7 });
    expect(borderColumns(g, 1, '╭', '╮')).toBeUndefined();
    expect(borderColumns(g, 2, '╭', '╮')).toBeUndefined();
  });
});
