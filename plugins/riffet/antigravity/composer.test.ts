import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import {
  SurfaceTracker, matchesDraftCodec, readSurface, surfaceFrameFromString,
  type CellGrid, type CellGridRow, type SurfaceStringOptions, type TerminalSurfaceFrame,
} from '@riffet/plugin-api/kit';
import {
  AGY_DRAFT_CODEC, ANTIGRAVITY_SURFACE_PROFILE, choiceOpen, composerHolds, composerImageMarks,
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
  expect(composerHolds(read(withTasks('> hello there')).draftText ?? '', 'hello there')).toBe(true);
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
  expect(composerHolds(read(screen).draftText ?? '', 'hello there')).toBe(false);
});

it('keeps indented horizontal rules inside multiline input', () => {
  const body = ['section one', '─'.repeat(40), 'section two', 'TAIL_SENTINEL_99'];
  const prompt = '> ' + body.join('\n  ');
  expect(composerHolds(read(withTasks(prompt)).draftText ?? '', body.join('\n'))).toBe(true);
});

it.each([
  ['paste-scroll', '字'.repeat(798) + '末'],
  ['paste-scroll-tall', '[TCK:long-paste]' + '字'.repeat(967) + 'LONG_PASTE_111'],
])('verifies the counted scrolled tail at the caret in %s', (name, draft) => {
  const { frames: [capture] } = JSON.parse(readFileSync(new URL(`./fixtures/frames/${name}.json`, import.meta.url), 'utf8'));
  const frame = surfaceFrameFromString(capture.rawLines.join('\n'), { ...capture, styleAvailable: true });
  const reading = readSurface(frame, ANTIGRAVITY_SURFACE_PROFILE);
  expect(composerHolds(reading.draftText ?? '', draft, false, { frame, reading })).toBe(true);
  expect(composerHolds(reading.draftText ?? '', draft + '尾', false, { frame, reading })).toBe(false);
});

it('verifies a scrolled multiline draft even when the first visible row is blank or short', () => {
  const rows = 24;
  const hiddenLine = '第一行被滚出顶部视口的中文标题内容';
  const tailLines = [
    '',
    '<riffet_agents>',
    '用户在这条消息里提到了三个团队成员，需要时调用它们获取参考信息：',
    '- 成员一：负责需求拆解与端到端质量验收',
    '- 成员二：负责架构评审与发布流水线维护',
    '- 成员三：负责数据分析与线上排障支持',
    '补充说明第一段：内容保留原有换行与中文标点。',
    '补充说明第二段：测试多行滚动草稿的尾部反向对齐。',
    '补充说明第三段：即使首可见行是空行或短标签也能确认。',
    '补充说明第四段：校验光标位于末行结尾且右侧无残留。',
    '</riffet_agents>',
    'TAIL_END',
  ];
  const body = [
    rule,
    '> ↑ 1 more lines',
    ...tailLines.map(line => (line ? `  ${line}` : '')),
    rule,
    '                                    accept-edits · Gemini 4 Hydrogen',
  ];
  const pad = rows - body.length;
  const screen = [...Array.from({ length: pad }, () => ''), ...body].join('\n');
  const frame = surfaceFrameFromString(screen, {
    cols: 176,
    rows,
    cursorVisible: true,
    cursorX: 2 + 'TAIL_END'.length,
    cursorY: pad + 1 + 1 + tailLines.length - 1,
    styleAvailable: false,
  });
  const reading = readSurface(frame, ANTIGRAVITY_SURFACE_PROFILE, { nativeTurnOpen: false, allowPlainPlaceholder: true });
  const expected = [hiddenLine, ...tailLines].join('\n');
  expect(composerHolds(reading.draftText ?? '', expected, false, { frame, reading })).toBe(true);
  expect(composerHolds(reading.draftText ?? '', expected + '!', false, { frame, reading })).toBe(false);
  // Reject when the visible tail starts right at offset 0 with no hidden prefix left.
  expect(composerHolds(reading.draftText ?? '', tailLines.join('\n'), false, { frame, reading })).toBe(false);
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

it('honors native softWrapped rows via matchGridWrappedRows in composerHolds and AGY_DRAFT_CODEC', () => {
  const narrowRule = '─'.repeat(12);
  const screen = `${narrowRule}\n> abcdefghij\n  kl\n${narrowRule}`;
  const base = surfaceFrameFromString(screen, {
    cols: 12,
    rows: 4,
    cursorVisible: true,
    cursorX: 4,
    cursorY: 2,
    styleAvailable: false,
  });
  const grid: CellGrid = {
    cols: base.grid.cols,
    rows: base.grid.rows,
    styleAvailable: base.grid.styleAvailable,
    truncated: base.grid.truncated,
    row(y): CellGridRow | undefined {
      const inner = base.grid.row(y);
      return inner ? { ...inner, softWrapped: y === 1 } : undefined;
    },
    cell: (x, y) => base.grid.cell(x, y),
    rowText: y => base.grid.rowText(y),
    styledRuns: y => base.grid.styledRuns(y),
    plainText: () => base.grid.plainText(),
  };
  const frame = { ...base, grid };
  const reading = readSurface(frame, ANTIGRAVITY_SURFACE_PROFILE, { nativeTurnOpen: false, allowPlainPlaceholder: true });
  expect(composerHolds(reading.draftText ?? '', 'abcdefghijkl', false, { frame, reading })).toBe(true);
  expect(composerHolds(reading.draftText ?? '', 'abcdefghij\nkl', false, { frame, reading })).toBe(false);
  expect(matchesDraftCodec(frame, reading, 'abcdefghijkl', AGY_DRAFT_CODEC)).toBe(true);
  expect(matchesDraftCodec(frame, reading, 'abcdefghij\nkl', AGY_DRAFT_CODEC)).toBe(false);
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

it('scopes composerImageMarks to composer/below-composer rows and aligns AGY_DRAFT_CODEC with image-marked drafts', () => {
  const screen = [
    '● Earlier assistant quoted [Image #1] and 1 media attached in transcript prose',
    rule,
    '> [Image #2] describe this',
    rule,
    '  1 media attached · image/png',
  ].join('\n');
  const frame = surfaceFrameFromString(screen, { styleAvailable: false });
  const reading = readSurface(frame, ANTIGRAVITY_SURFACE_PROFILE, { nativeTurnOpen: false, allowPlainPlaceholder: true });
  expect(composerImageMarks(frame, reading)).toBe('[Image #2]|1 media attached|image/png');
  expect(matchesDraftCodec(frame, reading, 'describe this', AGY_DRAFT_CODEC)).toBe(true);
  expect(composerHolds(reading.draftText ?? '', 'describe this', true, { frame, reading })).toBe(true);

  // Without a composer zone, composerImageMarks cleanly falls back to the full frame.
  const noComposer = surfaceFrameFromString('1 media attached\n[Image #1]', { styleAvailable: false });
  const missingReading = readSurface(noComposer, ANTIGRAVITY_SURFACE_PROFILE, { nativeTurnOpen: false, allowPlainPlaceholder: true });
  expect(composerImageMarks(noComposer, missingReading)).toBe('1 media attached|[Image #1]');
});
