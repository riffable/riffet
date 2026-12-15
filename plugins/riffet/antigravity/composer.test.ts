import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import {
  SurfaceTracker, readSurface, surfaceFrameFromString,
  type CellGrid, type CellGridRow, type SurfaceStringOptions, type TerminalSurfaceFrame,
} from '@riffet/plugin-api/kit';
import {
  ANTIGRAVITY_SURFACE_PROFILE, choiceOpen, composerAttachmentCount,
  editableComposer, emptyComposer, wipeComposer,
} from './composer.js';

const read = (screen: string, options: Partial<SurfaceStringOptions> = {}, expectedOwnedText?: string) =>
  readSurface(surfaceFrameFromString(screen, { styleAvailable: false, ...options }), ANTIGRAVITY_SURFACE_PROFILE, {
    nativeTurnOpen: false, allowPlainPlaceholder: true, expectedOwnedText,
  });

afterEach(() => {
  vi.useRealTimers();
});

const rule = '─'.repeat(176);
// agy 1.5.18 with a background command running: the task list sits in its own bordered block under the composer.
const withTasks = (prompt: string) =>
  [
    '● ! sleep 120 && echo done (run in background)',
    rule,
    prompt,
    rule,
    '  ● [23:22:10] ! sleep 120 && echo done running',
    rule,
    '                                    auto · Gemini 3.8 Flash · high · 1 task(s) · /tasks',
  ].join('\n');

it('reads the composer above the background task list', () => {
  expect(read(withTasks('>'))).toMatchObject({ background: 'present', draft: 'empty' });
  expect(emptyComposer(read(withTasks('>')))).toBe(true);
  expect(emptyComposer(read(withTasks('> hello there')))).toBe(false);
});

it('reads the composer above agy 1.5.25 active-items tray rows for running subagents and swarms', () => {
  const screen = [
    rule,
    '>',
    rule,
    '  ● Agent(self) upload members to devbox · Gemini 4 Neon  Running command · 12s',
    '  ⠋ Agent(explorer) inspect repo · Gemini 4 Neon  Reading file · 1m05s',
    '  ● Swarm(Refactor) latest post · 3 posts',
    rule,
    '                                    accept-edits · Gemini 4 Neon · 3 task(s) · /tasks',
  ].join('\n');
  expect(read(screen, { cursorVisible: true, cursorX: 2, cursorY: 1 })).toMatchObject({
    keyboard: 'main_composer', foreground: 'ready', background: 'present', draft: 'empty',
  });
  // Overlay/choice controls inside the bottom block must not be mistaken for taskBlock.
  const menuInTray = [
    rule,
    '>',
    rule,
    '  ● Agent(self) upload members · Gemini 4 Neon  Running · 12s',
    '  > 1. Yes',
    rule,
  ].join('\n');
  expect(read(menuInTray, { cursorVisible: true, cursorX: 2, cursorY: 1 })).toMatchObject({
    keyboard: 'unknown', reason: 'missing_composer',
  });
  expect(editableComposer(read(menuInTray, { cursorVisible: true, cursorX: 2, cursorY: 1 }))).toBe(false);
  // Choice below the tray's bottom rule still triggers dialog overlay.
  const menuBelowTray = `${screen}\n> 1. Yes`;
  expect(read(menuBelowTray, { cursorVisible: true, cursorX: 2, cursorY: 1 })).toMatchObject({
    keyboard: 'dialog',
  });
});

it('does not take an earlier prompt in the transcript for the composer when a dialog sits at the bottom', () => {
  const screen = [rule, '> hello there', '▸ Thought for 2s', rule, 'Allow this command?', '> Yes', '  No', rule].join('\n');
  expect(editableComposer(read(screen))).toBe(false);
});

it('keeps indented horizontal rules inside multiline input', () => {
  const body = ['section one', '─'.repeat(40), 'section two', 'TAIL_SENTINEL_99'];
  const prompt = '> ' + body.join('\n  ');
  expect(editableComposer(read(withTasks(prompt)))).toBe(true);
});

it.each(['paste-wrap', 'paste-scroll', 'paste-scroll-tall'])('recognizes editable input in %s', name => {
  const { frames } = JSON.parse(readFileSync(new URL(`./fixtures/frames/${name}.json`, import.meta.url), 'utf8'));
  for (const capture of frames) {
    const reading = read(capture.rawLines.join('\n'), capture);
    expect(reading).toMatchObject({ keyboard: 'main_composer', draft: 'foreignDraft' });
  }
});

it('rejects non-editable menus/dialogs and aborts wiping mid-sequence on activity without sending C-c', async () => {
  expect(editableComposer(read(`${rule}\n> [x] Yes\n${rule}`))).toBe(false);
  expect(editableComposer(read(`${rule}\n> draft\n${rule}\n> 1. Yes`))).toBe(false);
  expect(editableComposer(read(`${rule}\n> draft\n${rule}\n↑/↓ to navigate`))).toBe(false);
  expect(editableComposer(read(`${rule}\n> check ↑/↓ and enter Confirm\n${rule}`))).toBe(true);
  expect(editableComposer(read(`${rule}\n> draft\n${rule}`))).toBe(true);

  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  let aborted = false;
  const pressed: string[][] = [];
  const task = wipeComposer(
    {
      keys: async keys => {
        pressed.push(keys);
        if (keys.includes('C-u')) aborted = true;
      },
    },
    async () => read(`${rule}\n> partial\n${rule}`),
    () => aborted,
  );
  await vi.advanceTimersByTimeAsync(200);
  await expect(task).resolves.toMatchObject({ cleared: false, aborted: true });
  expect(pressed.flat()).not.toContain('C-c');
});

it('uses the physical insertion point and preserves a user draft even when it resembles the expected paste', () => {
  const geometry = { cursorVisible: true, cursorY: 1, cursorX: 10 };
  const screen = `${rule}\n> my draft\n${rule}`;
  expect(read(screen, geometry, 'draft')).toMatchObject({ keyboard: 'main_composer', draft: 'foreignDraft' });
  expect(read(screen, geometry, 'my draft')).toMatchObject({ keyboard: 'main_composer', draft: 'ownedDraft' });
  expect(read(screen, { ...geometry, paneInMode: true })).toMatchObject({ keyboard: 'terminal_blocker', foreground: 'unknown' });
  expect(read(screen, { ...geometry, cursorY: 2 })).toMatchObject({ keyboard: 'unknown', reason: 'focus_unknown' });
  expect(read(`${rule}\n> Plan mode: research & plan only (shift+tab to cycle)\n${rule}`)).toMatchObject({ draft: 'placeholder' });
  // Frames that trim trailing default-style blanks (such as riffet-mux) report rowText ">" with cursorX = 2.
  expect(read(`${rule}\n>\n${rule}`, { cursorVisible: true, cursorY: 1, cursorX: 2 })).toMatchObject({
    keyboard: 'main_composer', foreground: 'ready', draft: 'empty', draftText: '',
  });
  expect(read(`${rule}\n>\n${rule}`, { cursorVisible: true, cursorY: 1, cursorX: 3 })).toMatchObject({
    keyboard: 'main_composer', foreground: 'ready', draft: 'foreignDraft', draftText: '',
  });
});

it('keeps numbered/checkbox user drafts editable and ignores quoted onboarding or transcript rules', () => {
  const footer = '                                    auto · Gemini 4 Neon · high';
  // Numbered user prompts must never self-lock as a choice dialog.
  const numbered = read(`${rule}\n> 1. Fix the login bug\n  2. Add tests\n${rule}\n${footer}`, {
    cursorVisible: true, cursorX: 14, cursorY: 2,
  });
  expect(numbered).toMatchObject({
    keyboard: 'main_composer',
    foreground: 'ready',
    draft: 'foreignDraft',
    draftText: '1. Fix the login bug\n2. Add tests',
  });
  expect(editableComposer(numbered)).toBe(true);

  // Checkbox text inside a live composer with a status footer remains editable, while a bare
  // checkbox prompt without a composer footer still registers as a dialog.
  const checkboxDraft = read(`${rule}\n> [x] Ship the fix\n${rule}\n${footer}`, {
    cursorVisible: true, cursorX: 18, cursorY: 1,
  });
  expect(checkboxDraft).toMatchObject({
    keyboard: 'main_composer',
    draft: 'foreignDraft',
    draftText: '[x] Ship the fix',
  });
  const bareCheckboxFrame = surfaceFrameFromString(`${rule}\n> [x] Yes\n${rule}`, { styleAvailable: false });
  const bareCheckboxReading = readSurface(bareCheckboxFrame, ANTIGRAVITY_SURFACE_PROFILE, {
    nativeTurnOpen: false, allowPlainPlaceholder: true,
  });
  expect(bareCheckboxReading).toMatchObject({ keyboard: 'dialog', reason: 'dialog', overlayTag: 'choice' });
  expect(editableComposer(bareCheckboxReading)).toBe(false);
  expect(choiceOpen(bareCheckboxFrame, bareCheckboxReading)).toBe(true);

  // Below-composer overlays carry accurate tags (`choice` vs `menu`) and `choiceOpen` agrees.
  const belowChoiceFrame = surfaceFrameFromString(`${rule}\n> draft\n${rule}\n> 1. Yes`, { styleAvailable: false });
  const belowChoice = readSurface(belowChoiceFrame, ANTIGRAVITY_SURFACE_PROFILE, {
    nativeTurnOpen: false, allowPlainPlaceholder: true,
  });
  expect(belowChoice).toMatchObject({ keyboard: 'dialog', overlayTag: 'choice' });
  expect(choiceOpen(belowChoiceFrame, belowChoice)).toBe(true);

  const belowMenuFrame = surfaceFrameFromString(`${rule}\n> draft\n${rule}\n↑/↓ to navigate`, { styleAvailable: false });
  const belowMenu = readSurface(belowMenuFrame, ANTIGRAVITY_SURFACE_PROFILE, {
    nativeTurnOpen: false, allowPlainPlaceholder: true,
  });
  expect(belowMenu).toMatchObject({ keyboard: 'dialog', overlayTag: 'menu' });
  expect(choiceOpen(belowMenuFrame, belowMenu)).toBe(false);

  // Quoting onboarding text (including terms checkbox + menu keys) in transcript prose above a live
  // composer must not lock out input.
  const quotedOnboarding = [
    'Welcome to Antigravity CLI!',
    'Choose your color scheme:',
    '  > terminal',
    'Terms of Service & Data Use',
    '  > [x] Yes, I agree to help improve Antigravity CLI',
    '  ↑/↓ Navigate · enter Toggle',
    rule,
    '> hello',
    rule,
    footer,
  ].join('\n');
  expect(read(quotedOnboarding, { cursorVisible: true, cursorX: 7, cursorY: 7 })).toMatchObject({
    keyboard: 'main_composer',
    draft: 'foreignDraft',
    draftText: 'hello',
  });

  // Markdown horizontal rules in transcript scrollback above assistant output are not a composer.
  const transcriptRules = [
    rule,
    '> quoted markdown line',
    rule,
    '● Assistant continued answering below the divider.',
  ].join('\n');
  expect(read(transcriptRules)).toMatchObject({
    keyboard: 'unknown',
    reason: 'missing_composer',
  });

  // Rules of mismatched widths cannot form a composer box.
  const mismatchedRules = [
    '─'.repeat(24),
    '> hello',
    rule,
    footer,
  ].join('\n');
  expect(read(mismatchedRules)).toMatchObject({
    keyboard: 'unknown',
    reason: 'missing_composer',
  });

  // Without a composer, a residual choice/survey below the last rule still registers as a dialog.
  expect(read(['● Output', rule, '> 1. Allow once'].join('\n'))).toMatchObject({
    keyboard: 'dialog',
    reason: 'dialog',
    overlayTag: 'choice',
  });
  expect(read(["How's the CLI experience so far?", '  1. Good'].join('\n'))).toMatchObject({
    keyboard: 'dialog',
    reason: 'dialog',
    overlayTag: 'menu',
  });
});

it.each([
  'onboarding-theme.txt',
  'onboarding-terms.txt',
])('classifies real onboarding fixture %s as a dialog tagged onboarding', name => {
  const screen = readFileSync(new URL(`./fixtures/screens/1.5.18/${name}`, import.meta.url), 'utf8');
  const frame = surfaceFrameFromString(screen, { styleAvailable: false });
  const reading = readSurface(frame, ANTIGRAVITY_SURFACE_PROFILE, {
    nativeTurnOpen: false, allowPlainPlaceholder: true,
  });
  expect(reading).toMatchObject({
    keyboard: 'dialog',
    reason: 'dialog',
    overlayTag: 'onboarding',
  });
  expect(choiceOpen(frame, reading)).toBe(false);
});

function withRowIds(frame: TerminalSurfaceFrame, rowIds: readonly string[]): TerminalSurfaceFrame {
  const grid: CellGrid = {
    cols: frame.grid.cols,
    rows: frame.grid.rows,
    styleAvailable: frame.grid.styleAvailable,
    truncated: frame.grid.truncated,
    row(y): CellGridRow | undefined {
      const inner = frame.grid.row(y);
      const rowId = rowIds[y];
      return inner ? (rowId !== undefined ? { ...inner, rowId } : inner) : undefined;
    },
    cell: (x, y) => frame.grid.cell(x, y),
    rowText: y => frame.grid.rowText(y),
    styledRuns: y => frame.grid.styledRuns(y),
    plainText: () => frame.grid.plainText(),
  };
  return { ...frame, grid };
}

it('prevents quoted transcript rule pairs from hijacking the composer across frames via SurfaceTracker rowIds', () => {
  const narrowRule = '─'.repeat(40);
  const footer = 'auto · Gemini 4 Neon · high';
  const tracker = new SurfaceTracker(ANTIGRAVITY_SURFACE_PROFILE);
  const frame1 = withRowIds(
    surfaceFrameFromString(
      [narrowRule, '> quoted', narrowRule, '', narrowRule, '> ', narrowRule, footer, ''].join('\n'),
      {
        terminalId: 't1', paneId: '%1', epoch: 1, frameId: 1, capturedAt: 100,
        cols: 40, rows: 9, cursorVisible: true, cursorX: 2, cursorY: 5, styleAvailable: false,
      },
    ),
    ['t0', 't1', 't2', 't3', 'c0', 'c1', 'c2', 'f0', 'f1'],
  );
  expect(tracker.observe({ ...frame1, streamId: 's1' })).toMatchObject({
    keyboard: 'main_composer',
    foreground: 'ready',
    draft: 'empty',
  });

  // Next frame drops the live composer while the previous frame's transcript block (`────\n> quoted\n────`)
  // keeps its original rowIds; SurfaceTracker must reject hijacking it as main_composer.
  const frame2 = withRowIds(
    surfaceFrameFromString(
      [narrowRule, '> quoted', narrowRule, '', '', '', '', '', ''].join('\n'),
      {
        terminalId: 't1', paneId: '%1', epoch: 1, frameId: 2, capturedAt: 200,
        cols: 40, rows: 9, cursorVisible: true, cursorX: 2, cursorY: 1, styleAvailable: false,
      },
    ),
    ['t0', 't1', 't2', 't3', 'x4', 'x5', 'x6', 'x7', 'x8'],
  );
  expect(tracker.readCurrent({ ...frame2, streamId: 's1' })).toMatchObject({
    keyboard: 'unknown',
    reason: 'missing_composer',
  });
  const second = tracker.observe({ ...frame2, streamId: 's1' });
  expect(second).toMatchObject({ keyboard: 'unknown', reason: 'missing_composer' });
  expect(editableComposer(second)).toBe(false);
});

it('only reads the agy 1.5.31 attachment tray immediately above the composer', () => {
  const { frames: [capture] } = JSON.parse(readFileSync(new URL('./fixtures/frames/attachment-tray.json', import.meta.url), 'utf8'));
  const marks = (rawLines: string[]) => {
    const frame = surfaceFrameFromString(rawLines.join('\n'), { ...capture, styleAvailable: false });
    return composerAttachmentCount(frame, readSurface(frame, ANTIGRAVITY_SURFACE_PROFILE));
  };
  expect(marks(capture.rawLines)).toBe(1);
  const quoted = [...capture.rawLines];
  const tray = capture.cursorY - 2;
  quoted[tray - 1] = quoted[tray];
  quoted[tray] = '  Earlier assistant quoted 1 media attached and image/png';
  expect(marks(quoted)).toBe(0);
});
