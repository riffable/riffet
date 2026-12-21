import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  readSurface, surfaceFrameFromString, SurfaceTracker,
  type CellGrid, type CellGridRow, type TerminalSurfaceFrame,
} from '@riffet/plugin-api/kit';
import {
  CURSOR_SURFACE_PROFILE, cursorIdleComposer, inspectCursorSurface, parseScreen, readLegacyCursorSurface,
} from './screen.js';

function withRowIds(base: TerminalSurfaceFrame, rowIds: readonly string[]): TerminalSurfaceFrame {
  const grid: CellGrid = {
    cols: base.grid.cols,
    rows: base.grid.rows,
    styleAvailable: base.grid.styleAvailable,
    truncated: base.grid.truncated,
    row(y): CellGridRow | undefined {
      const inner = base.grid.row(y);
      if (!inner) return undefined;
      const rowId = rowIds[y];
      return rowId !== undefined ? { ...inner, rowId } : inner;
    },
    cell: (x, y) => base.grid.cell(x, y),
    rowText: y => base.grid.rowText(y),
    styledRuns: y => base.grid.styledRuns(y),
    plainText: () => base.grid.plainText(),
  };
  return { ...base, grid };
}

function rgbBandRow(cols: number, bg: string, inner: string, visibleLen = inner.length): string {
  const fill = Math.max(0, cols - 2 - visibleLen);
  return ` \x1b[48;2;${bg}m${inner}${' '.repeat(fill)}\x1b[49m `;
}

describe('cursor surface adversarial zone isolation', () => {
  const footer = (prompt: string) => [
    prompt,
    '',
    '',
    '  Claude Opus 5.5 300K High Fast · MAX · 7.4%                          Run Everything',
    '  /private/tmp/probe · master',
  ].join('\n');

  it('ignores poisoned transcript prose containing paths, errors, prompts, dialogs, and login text above the composer', () => {
    const poisoned = [
      '  Here is the investigation summary:',
      '  → old quoted prompt arrow',
      '  /tmp/unrelated/path',
      '  Error: simulated failure in unit test',
      '  Write to this file?',
      '  Do you want to run this command?',
      '  Press any key to log in...',
      '    /compact wrapped line at start',
      '    ~/workspace/notes',
      '',
      footer('  → Add a follow-up'),
    ].join('\n');

    const surface = readLegacyCursorSurface(poisoned);
    expect(surface.reading.keyboard).toBe('main_composer');
    expect(surface.state).toEqual({
      phase: 'idle',
      footer: true,
      model: 'Claude Opus 5.5 300K High Fast · MAX',
      permission: 'Run Everything',
    });
    expect(surface.login).toBe(false);
    expect(surface.feedback).toBe(false);
  });

  it('reads slash command menus with non-first highlights, wrapped descriptions, and poisoned prose above', () => {
    const screen = [
      '  • Summary line referencing:',
      '    /compact and ~/config in prose',
      '  Press any key to log in...',
      '',
      '  → /s',
      '',
      '     /sdk                      Guide users building apps, scripts, CI pipelines,',
      '                               and automations across workspaces',
      '   → /summarize                Summarize the conversation to reduce context',
      '     /status [verbose]         Inspect current session and provider details',
    ].join('\n');

    const surface = readLegacyCursorSurface(screen);
    expect(surface.reading.keyboard).toBe('main_composer');
    expect(surface.state).toEqual({ phase: 'idle', footer: false });
    expect(surface.selectedCommand).toBe('/summarize');
    expect(surface.login).toBe(false);
  });

  it('does not lock out long multiline drafts or drafts quoting overlay phrases', () => {
    const lines = [
      '  → Line 1 of a long user draft',
      '    Write to this file?',
      '    Question 1 of 2',
      '    Do you want to run this command?',
      '    Line 5',
      '    Line 6',
      '    Line 7',
      '    Line 8',
      '    Line 9',
      '    Line 10',
    ];
    const screen = footer(lines.join('\n'));
    const surface = readLegacyCursorSurface(screen);
    expect(surface.reading.keyboard).toBe('main_composer');
    expect(surface.reading.draft).toBe('foreignDraft');
    expect(surface.state.phase).toBe('idle');
    expect(surface.state.footer).toBe(true);
  });

  it('separates a narrow 45-column wrapped status+workspace footer from the composer', () => {
    const dim = (text: string) => `\x1b[2m${text}\x1b[0m`;
    const narrow = [
      '  │ Quote line from previous reply',
      '',
      '  → \x1b[2mAdd a follow-up\x1b[0m',
      '',
      '',
      `  ${dim('Gemini 4 · 12.3%')}  Run Everything`,
      `  ${dim('Neon 4K  ·  MAX')}`,
      `  ${dim('/data00/home/dev/workspace/riffet ·')}`,
      `  ${dim('main')}`,
    ].join('\n');

    const frame = surfaceFrameFromString(narrow, {
      cols: 45,
      rows: 9,
      styleAvailable: true,
      cursorVisible: true,
      cursorX: 4,
      cursorY: 2,
    });
    const surface = inspectCursorSurface(frame);
    expect(surface.reading).toMatchObject({
      keyboard: 'main_composer',
      foreground: 'ready',
      draft: 'placeholder',
      zones: { composer: { top: 2, bottom: 3, input: { left: 4, top: 2, bottom: 3 } } },
    });
    expect(surface.state.footer).toBe(true);
  });

  it('does not promote bare slash prose to a footer when no composer is visible', () => {
    expect(parseScreen(['  Starting up...', '    /compact pending', '  still booting'].join('\n'))).toEqual({
      phase: 'attention',
      footer: false,
    });
    const frame = surfaceFrameFromString(['  earlier output', '  /tmp/example'].join('\n'), {
      styleAvailable: false,
      cursorVisible: false,
    });
    expect(readSurface(frame, CURSOR_SURFACE_PROFILE)).toMatchObject({
      keyboard: 'unknown',
      reason: 'missing_composer',
    });
  });
});

describe('visual-first RGB composer box isolation', () => {
  const poisonedTranscript = (cols: number) => [
    rgbBandRow(cols, '31;31;37', ''),
    rgbBandRow(cols, '31;31;37', ' → quoted user prompt inside history bubble'),
    rgbBandRow(cols, '31;31;37', ''),
    '  /compact wrapped path line',
    '  Error: simulated failure in transcript',
    '  Write to this file?',
    '  Press any key to log in...',
    '',
  ];

  it('locates a 6-row blank-padded paste box (paste-blank-rows shape) and isolates poisoned transcript', () => {
    const cols = 80;
    const bg = '18;18;18';
    const tailText = '   long-enough-tail-for-matching';
    const tailLine = ` \x1b[48;2;${bg}m${tailText}\x1b[7m \x1b[0m\x1b[48;2;${bg}m${' '.repeat(cols - 2 - tailText.length - 1)}\x1b[49m `;
    const lines = [
      ...poisonedTranscript(cols),
      rgbBandRow(cols, bg, ''),
      rgbBandRow(cols, bg, ' →'),
      rgbBandRow(cols, bg, ''),
      rgbBandRow(cols, bg, ''),
      rgbBandRow(cols, bg, ''),
      rgbBandRow(cols, bg, ''),
      tailLine,
      rgbBandRow(cols, bg, ''),
      '',
      '  \x1b[2mClaude Mock 4\x1b[0m',
      '  ~/project · main',
      '',
    ];
    const frame = surfaceFrameFromString(lines.join('\n'), { cols, rows: lines.length, styleAvailable: true, cursorVisible: false });
    const surface = inspectCursorSurface(frame);
    expect(surface.reading).toMatchObject({
      keyboard: 'main_composer',
      foreground: 'ready',
      draft: 'foreignDraft',
      zones: { composer: { top: 8, bottom: 16, input: { left: 4, top: 9, bottom: 15 } } },
    });
    expect(surface.state).toEqual({ phase: 'idle', footer: true, model: 'Claude Mock 4' });
    expect(surface.login).toBe(false);
    expect(surface.feedback).toBe(false);
  });

  it('reads slash command menu strictly below the RGB composer box (slash-clear-draft shape)', () => {
    const cols = 100;
    const bg = '18;18;18';
    const promptLine = ` \x1b[48;2;${bg}m → \x1b[1m\x1b[36m/clear\x1b[0;7m\x1b[48;2;${bg}m \x1b[0m\x1b[48;2;${bg}m${' '.repeat(cols - 2 - 10)}\x1b[49m `;
    const lines = [
      ...poisonedTranscript(cols),
      rgbBandRow(cols, bg, ''),
      promptLine,
      rgbBandRow(cols, bg, ''),
      '',
      '   → \x1b[1m/clear\x1b[0m                    \x1b[1mStart a new chat session\x1b[0m',
      '   \x1b[2m  /bedrock [subcommand] […\x1b[0m  \x1b[2mConfigure Bedrock in-chat (configure/status/disable/clear)\x1b[0m',
      '',
    ];
    const frame = surfaceFrameFromString(lines.join('\n'), { cols, rows: lines.length, styleAvailable: true, cursorVisible: false });
    const surface = inspectCursorSurface(frame);
    expect(surface.reading).toMatchObject({
      keyboard: 'main_composer',
      foreground: 'ready',
      draft: 'foreignDraft',
      draftText: '/clear',
      zones: { composer: { top: 8, bottom: 11, input: { left: 4, top: 9, bottom: 10 } } },
    });
    expect(surface.selectedCommand).toBe('/clear');
    expect(surface.state).toEqual({ phase: 'idle', footer: false });
    expect(surface.login).toBe(false);
    expect(surface.feedback).toBe(false);
  });

  it('reads busy stop hint, background task count, and footer below a 21;21;21 box (send-now shape)', () => {
    const cols = 125;
    const bg = '21;21;21';
    const gap = ' '.repeat(cols - 2 - (' → Add a follow-up'.length + 'ctrl+c to stop '.length));
    const promptLine = ` \x1b[48;2;${bg}m \x1b[2m→ \x1b[0;7m\x1b[48;2;${bg}mA\x1b[0;2m\x1b[48;2;${bg}mdd a follow-up\x1b[0m\x1b[48;2;${bg}m${gap}\x1b[2mctrl+c to stop\x1b[0m\x1b[48;2;${bg}m \x1b[49m`;
    const lines = [
      ...poisonedTranscript(cols),
      ' \x1b[32m⠰⠰\x1b[39m \x1b[1mRunning\x1b[0m \x1b[2m 239 tokens\x1b[0m',
      '',
      rgbBandRow(cols, bg, ''),
      promptLine,
      rgbBandRow(cols, bg, ''),
      '',
      '  \x1b[34m1 task\x1b[39m',
      `  \x1b[2mGPT-5.4 Nano Medium\x1b[0m \x1b[2m·\x1b[0m \x1b[2m4.6%\x1b[0m${' '.repeat(60)}\x1b[35mRun Everything\x1b[39m`,
      '  \x1b[2m/tmp/project\x1b[0m',
      '',
    ];
    const frame = surfaceFrameFromString(lines.join('\n'), { cols, rows: lines.length, styleAvailable: true, cursorVisible: false });
    const surface = inspectCursorSurface(frame);
    expect(surface.reading).toMatchObject({
      keyboard: 'main_composer',
      foreground: 'busy',
      background: 'present',
      draft: 'placeholder',
      zones: { composer: { top: 10, bottom: 13, input: { left: 4, top: 11, bottom: 12 } } },
    });
    expect(surface.controls).toEqual({ exitArmed: false, stoppable: true });
    expect(surface.state).toEqual({
      phase: 'busy',
      footer: true,
      model: 'GPT-5.4 Nano Medium',
      permission: 'Run Everything',
    });
    expect(surface.login).toBe(false);
    expect(surface.feedback).toBe(false);
  });

  it('derives login, feedback, and dialog exclusively from overlayRegions overlayTag', () => {
    const cols = 80;
    const loginSplash = surfaceFrameFromString([
      rgbBandRow(cols, '31;31;37', ''),
      rgbBandRow(cols, '31;31;37', ' → quoted history bubble without live composer'),
      rgbBandRow(cols, '31;31;37', ''),
      '  Cursor Agent',
      '  Press any key to log in...',
    ].join('\n'), { cols, rows: 5, styleAvailable: true, cursorVisible: false });
    const loginSurface = inspectCursorSurface(loginSplash);
    expect(loginSurface.reading).toMatchObject({ keyboard: 'dialog', overlayTag: 'login' });
    expect(loginSurface.login).toBe(true);
    expect(loginSurface.feedback).toBe(false);

    const feedbackBox = surfaceFrameFromString([
      rgbBandRow(cols, '18;18;18', ''),
      rgbBandRow(cols, '18;18;18', ' → Tell the agent what to do instead (Enter to send)'),
      rgbBandRow(cols, '18;18;18', ''),
      '',
      '  Claude Mock 4                                        Run Everything',
      '  ~/project · main',
    ].join('\n'), { cols, rows: 6, styleAvailable: true, cursorVisible: false });
    const feedbackSurface = inspectCursorSurface(feedbackBox);
    expect(feedbackSurface.reading).toMatchObject({ keyboard: 'dialog', overlayTag: 'feedback' });
    expect(feedbackSurface.feedback).toBe(true);
    expect(feedbackSurface.login).toBe(false);

    // Historical user bubbles starting with `→ Proceed (y)` or `→ plain text` (no software cursor,
    // no live footer/menu below) must not spoof a live composer or mask login/subview screens.
    const bubbleAboveLogin = surfaceFrameFromString([
      rgbBandRow(cols, '36;36;40', ''),
      rgbBandRow(cols, '36;36;40', ' → Proceed (y)'),
      rgbBandRow(cols, '36;36;40', ''),
      '  Cursor Agent',
      '  Press any key to log in...',
    ].join('\n'), { cols, rows: 5, styleAvailable: true, cursorVisible: false });
    expect(inspectCursorSurface(bubbleAboveLogin)).toMatchObject({
      login: true,
      reading: { keyboard: 'dialog', overlayTag: 'login' },
    });

    const loneUserBubble = surfaceFrameFromString([
      rgbBandRow(cols, '36;36;40', ''),
      rgbBandRow(cols, '36;36;40', ' → user message starting with an arrow'),
      rgbBandRow(cols, '36;36;40', ''),
    ].join('\n'), { cols, rows: 3, styleAvailable: true, cursorVisible: false });
    expect(inspectCursorSurface(loneUserBubble).reading).toMatchObject({
      keyboard: 'unknown',
      reason: 'missing_composer',
    });

    // Narrow 4-line wrapped feedback box without background still triggers `feedback`.
    const narrowFeedback = surfaceFrameFromString([
      '  → Tell the agent what to do instead',
      '    (Enter to send, empty to skip,',
      '    Esc to cancel)',
      '    ctrl+c to stop',
    ].join('\n'), { cols: 40, rows: 4, styleAvailable: false, cursorVisible: false });
    expect(inspectCursorSurface(narrowFeedback)).toMatchObject({
      feedback: true,
      reading: { keyboard: 'dialog', overlayTag: 'feedback' },
    });
  });
});

describe('SurfaceTracker temporal anchor continuity and anti-hijack', () => {
  const cols = 100;
  const rows = 14;
  const rowIds = Array.from({ length: rows }, (_, i) => (i < 7 ? `t${i}` : i === 7 ? 'c0' : `b${i}`));

  function buildFrame(frameId: number, lines: string[]): TerminalSurfaceFrame {
    const padded = [...lines, ...Array.from({ length: Math.max(0, rows - lines.length) }, () => '')];
    const base = surfaceFrameFromString(padded.join('\n'), {
      cols,
      rows,
      styleAvailable: false,
      terminalId: 'term-1',
      paneId: '%0',
      epoch: 1,
      frameId,
      capturedAt: frameId * 100,
    });
    return withRowIds({ ...base, streamId: 's1', outputRevision: frameId }, rowIds);
  }

  const transcript = [
    '  • Earlier turn summary',
    '    /compact in transcript history',
    '  → old quoted prompt in transcript',
    '  Claude Old 4                                          Run Everything',
    '  /tmp/fake-history · main',
    '',
    '',
  ];

  it('inherits anchored composer across /summarize menu and footerless transient redraw while blocking transcript rowId hijack', () => {
    const tracker = new SurfaceTracker(CURSOR_SURFACE_PROFILE);

    // Frame 1: settles main_composer at row 7 (c0) and records rows 0..6 (t0..t6) as transcriptRowIds.
    const frame1 = buildFrame(1, [
      ...transcript,
      '  → Add a follow-up',
      '',
      '  Claude Opus 5.5 300K High Fast · MAX · 7.4%                          Run Everything',
      '  /private/tmp/probe · master',
    ]);
    const s1 = inspectCursorSurface(frame1, tracker, true);
    expect(s1.reading).toMatchObject({
      keyboard: 'main_composer',
      foreground: 'ready',
      zones: { composer: { top: 7, bottom: 8, input: { left: 4, top: 7, bottom: 8 } } },
    });
    expect(s1.state.footer).toBe(true);

    // Frame 2: composer switches to /summarize + command menu while poisoned /compact transcript keeps t0..t6.
    const frame2 = buildFrame(2, [
      ...transcript,
      '  → /summarize',
      '',
      '   → /summarize                Summarize the conversation to reduce context',
      '     /sdk                      Guide users building apps',
    ]);
    const s2 = inspectCursorSurface(frame2, tracker, true);
    expect(s2.reading).toMatchObject({
      keyboard: 'main_composer',
      foreground: 'ready',
      draftText: '/summarize',
      zones: { composer: { top: 7, bottom: 8, input: { left: 4, top: 7, bottom: 8 } } },
    });
    expect(s2.selectedCommand).toBe('/summarize');
    expect(s2.state).toEqual({ phase: 'idle', footer: false });

    // Frame 3: footerless transient redraw right before slash menu repaints -> anchor keeps composer alive.
    const frame3 = buildFrame(3, [
      ...transcript,
      '  → /summarize',
    ]);
    const s3 = inspectCursorSurface(frame3, tracker, true);
    expect(s3.reading).toMatchObject({
      keyboard: 'main_composer',
      foreground: 'ready',
      draftText: '/summarize',
      zones: { composer: { top: 7, bottom: 8, input: { left: 4, top: 7, bottom: 8 } } },
    });
    expect(s3.state).toEqual({ phase: 'idle', footer: false });

    // Frame 4: live composer disappears; historical transcript rows t2..t4 look like prompt + footer,
    // but anti-transcript-hijack rejects row t2 because BOTH its rowId and text are untouched.
    const frame4 = buildFrame(4, [...transcript]);
    const s4 = inspectCursorSurface(frame4, tracker, true);
    expect(s4.reading).toMatchObject({
      keyboard: 'unknown',
      reason: 'missing_composer',
    });
    expect(s4.state).toEqual({ phase: 'attention', footer: false });
  });

  it('refuses anchor inheritance when a footerless dialog reuses the old prompt row', () => {
    const tracker = new SurfaceTracker(CURSOR_SURFACE_PROFILE);
    const settled = buildFrame(1, [
      ...transcript,
      '  → Add a follow-up',
      '',
      '  Claude Opus 5.5 300K High Fast · MAX · 7.4%                          Run Everything',
      '  /private/tmp/probe · master',
    ]);
    expect(inspectCursorSurface(settled, tracker, true).reading.keyboard).toBe('main_composer');

    // A footerless approval/dialog renders its title above row 7 and puts an unrecognized focused
    // option `  → Allow once` on the exact previous prompt row 7.
    const dialogReusingPromptRow = buildFrame(2, [
      '', '', '', '', '',
      '  Run this command?',
      '  $ rm -rf build',
      '  → Allow once',
    ]);
    const surface = inspectCursorSurface(dialogReusingPromptRow, tracker, true);
    expect(surface.reading).toMatchObject({ keyboard: 'dialog', overlayTag: 'dialog' });
    expect(surface.state.phase).toBe('attention');
  });

  it('accepts empty No matches slash palette on inline paths and unknown commands, while gating non-empty inline menus', () => {
    const fixture = JSON.parse(readFileSync(
      new URL('../fixtures/frames/2026.12.15-99da7c2/path-no-matches.json', import.meta.url), 'utf8',
    )) as { frames: Array<{ cols: number; rows: number; rawLines: string[] }> };
    const captured = fixture.frames[0]!;
    const capturedFrame = surfaceFrameFromString(captured.rawLines.join('\n'), {
      cols: captured.cols, rows: captured.rows, styleAvailable: true, cursorVisible: false,
    });
    const capturedSurface = inspectCursorSurface(capturedFrame);
    expect(capturedSurface.reading).toMatchObject({ keyboard: 'main_composer', foreground: 'ready', draft: 'foreignDraft' });
    expect(capturedSurface.emptyCommandMenu).toBe(true);
    expect(capturedSurface.selectedCommand).toBeUndefined();
    expect(cursorIdleComposer(capturedSurface)).toBe(true);

    // Ordinary prompt ending with a Unix path and no leading `!` or `/`.
    // In plain/no-band frames where another row sets `styleAvailable: true`, `No matches` carries no dim run.
    const pathTail = inspectCursorSurface(surfaceFrameFromString([
      '\x1b[36mTip: example\x1b[0m',
      '  → check /tmp/missing/file.ts',
      '',
      '     No matches',
    ].join('\n'), { cols: 100, rows: 4, styleAvailable: true, cursorVisible: false }));
    expect(pathTail.reading.keyboard).toBe('main_composer');
    expect(pathTail.emptyCommandMenu).toBe(true);
    expect(cursorIdleComposer(pathTail)).toBe(true);

    // Paginated non-empty command menu with `↓ more below` locates the composer;
    // leading `/cl` reports selectedCommand while inline `check /cl` stays non-idle so Enter cannot rewrite the draft.
    const leadingPaginated = inspectCursorSurface(surfaceFrameFromString([
      rgbBandRow(100, '18;18;18', ''),
      rgbBandRow(100, '18;18;18', ' → /cl'),
      rgbBandRow(100, '18;18;18', ''),
      '',
      '     \x1b[2m↑ more above\x1b[0m',
      '   → /clear                    Start a new chat session',
      '     /logs                     Show log path',
      '     \x1b[2m↓ more below\x1b[0m',
    ].join('\n'), { cols: 100, rows: 8, styleAvailable: true, cursorVisible: false }));
    expect(leadingPaginated.reading.keyboard).toBe('main_composer');
    expect(leadingPaginated.selectedCommand).toBe('/clear');
    expect(leadingPaginated.emptyCommandMenu).toBeUndefined();

    const inlinePaginated = inspectCursorSurface(surfaceFrameFromString([
      rgbBandRow(100, '18;18;18', ''),
      rgbBandRow(100, '18;18;18', ' → check /cl'),
      rgbBandRow(100, '18;18;18', ''),
      '',
      '   → /clear                    Start a new chat session',
      '     \x1b[2m↓ more below\x1b[0m',
    ].join('\n'), { cols: 100, rows: 6, styleAvailable: true, cursorVisible: false }));
    expect(inlinePaginated.reading.keyboard).toBe('main_composer');
    expect(inlinePaginated.selectedCommand).toBeUndefined();
    expect(inlinePaginated.emptyCommandMenu).toBeUndefined();
    expect(cursorIdleComposer(inlinePaginated)).toBe(false);

    // Without a slash token in the draft, a bare `No matches` line does not spoof a live composer.
    const noSlash = inspectCursorSurface(surfaceFrameFromString([
      rgbBandRow(100, '18;18;18', ''),
      rgbBandRow(100, '18;18;18', ' → plain text without slash'),
      rgbBandRow(100, '18;18;18', ''),
      '',
      '     \x1b[2mNo matches\x1b[0m',
    ].join('\n'), { cols: 100, rows: 5, styleAvailable: true, cursorVisible: false }));
    expect(noSlash.reading).toMatchObject({ keyboard: 'unknown', reason: 'missing_composer' });
  });
});
