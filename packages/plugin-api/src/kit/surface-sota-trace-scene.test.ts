import { describe, expect, it } from 'vitest';
import { decodeSurfaceGrid, type TerminalSurfaceFrame } from './surface-grid.js';
import { extractSurfaceScene } from './surface-scene.js';
import { formatSurfaceSceneForAgent, locateBoxedPrompt, serializeGridRowsWithSgr } from './surface-widgets.js';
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
  type TuiSurfaceProfile,
} from './surface.js';
import { attachRowMeta, makeFrame, profile } from './surface-sota-harness.js';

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
    const unverifiable = formatSurfaceTrace(header, [
      formatDecisionEvent(0.3, { frameId: 42, reason: null, action: 'submit', outcome: 'confirmed' }),
      formatDecisionEvent(0.4, { frameIndex: 1, action: 'submit', outcome: 'confirmed' }),
    ]);
    const missing = replaySurfaceTrace(unverifiable, frames, profile);
    expect(missing.decisions.map(d => d.matched)).toEqual([false, false]);
    expect(missing.allMatched).toBe(false);
    expect(replaySurfaceTrace(formatSurfaceTrace(header, []), frames, profile).allMatched).toBe(false);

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
