import { describe, expect, it } from 'vitest';
import {
  readSurface, SurfaceTracker,
  type CellGrid, type CellGridRow, type TerminalSurfaceFrame,
} from '@riffet/plugin-api/kit';
import { CLAUDE_CODE_BUSY_PATTERN, CLAUDE_CODE_READY_PATTERN, CLAUDE_SURFACE_PROFILE, claudeStringFrame, claudeComposer, claudeComposerHoldsPrompt, claudeFooterFocused, claudeSurface, claudeTasksEntryFocused, claudeViewsSubagent } from './claude-code.js';

const rule = '─'.repeat(100);

/** The last lines of a real `tmux capture-pane`. */
function pane(composer: string, footer: string): string {
  return ['', '● The History of the Terminal Emulator', '', rule, composer, rule, `  ⏸ manual mode on · ${footer} · ← for agents`].join('\n');
}

const idle = (screen: string) => !CLAUDE_CODE_BUSY_PATTERN.test(screen) && CLAUDE_CODE_READY_PATTERN.test(screen);

describe('claude code screen markers', () => {
  it('reads a freshly launched composer as ready despite its suggestion text', () => {
    // Claude fills an empty composer with a hint, so the prompt is never alone on its line.
    expect(idle(pane('❯ Try "write a test for Timeline.tsx"', '? for shortcuts'))).toBe(true);
  });

  it('reads a used composer as ready', () => {
    expect(idle(pane('❯ ', '? for shortcuts'))).toBe(true);
  });

  it('recognizes only the contiguous wrapped API error beside an empty composer', () => {
    const screen = (output: string[]) => ['❯ Continue', '', ...output, '', rule, '❯ ', rule, '    Opus 5.5 · ctx 100%'].join('\n');
    const error = '⏺ API Error: 503 upstream unavailable.';
    const wrapped = ['  Try again in a moment.', '  Check the configured gateway if the issue persists.'];
    expect(claudeSurface(screen([error, ...wrapped]))).toEqual({
      keyboard: 'main_composer', foreground: 'ready', background: 'none', draft: false,
    });
    expect(claudeSurface(screen(['⏺ Request details', ...wrapped])).foreground).toBe('unknown');
    expect(claudeSurface(screen(['⏺ Request details', '    A hanging list continuation.'])).foreground).toBe('unknown');
    expect(claudeSurface(screen([error, '', ...wrapped])).foreground).toBe('unknown');
    expect(claudeSurface(screen(['⠋ Unrecognized status… (3s)'])).foreground).toBe('unknown');
    expect(claudeSurface(screen(['✻ Waiting for 3s'])).foreground).toBe('unknown');
  });

  it('reads a composer as busy while a turn runs', () => {
    // The box stays drawn during a turn; older CLIs show an interrupt hint in the footer.
    expect(idle(pane('❯ ', 'esc to interrupt'))).toBe(false);
    expect(claudeSurface(pane('❯ ', 'esc to interrupt')).foreground).toBe('busy');
    // Since 2.1.302 the footer no longer prints `esc to interrupt`; busy turns draw a spinner above the box.
    const withSpinner = (above: string[]) => [...above, '', rule, '❯ ', rule, '  ⏵⏵ auto mode on'].join('\n');
    expect(claudeSurface(withSpinner(['✽ Noodling… (6m 22s · ↓ 21.2k tokens)', '  ⎿ \u00a0Tip: Use /btw'])).foreground).toBe('busy');
    expect(claudeSurface(withSpinner(['✶ Recombobulating…'])).foreground).toBe('busy');
    expect(claudeSurface(withSpinner(['⏺ Static answer line'])).foreground).toBe('unknown');
    expect(claudeSurface(withSpinner(['⏺ Done.', '', '✻ Worked for 17s · done 11:25 PM'])).foreground).toBe('ready');
    expect(claudeSurface(withSpinner([
      '✻ Cooked for 4m 46s · done 12:57 AM', '',
      '※ recap: 已完成浏览器插件修复，所有测试通过。 (disable',
      '  recaps in /config)',
    ])).foreground).toBe('ready');
    expect(claudeSurface(withSpinner(['⏺ Done.', '', '✻ Worked for 17s · done 11:25 PM', '                                            ✔ Update installed · Restart to apply'])).foreground).toBe('ready');
    expect(claudeSurface(withSpinner(['✽ Noodling… (6m 22s · ↓ 21.2k tokens)', '                                            ✔ Update installed · Restart to apply'])).foreground).toBe('busy');
    expect(claudeSurface(withSpinner(['⏺ Bash(sleep 120)', '  ⎿ \u00a0Interrupted · What should Claude do instead?'])).foreground).toBe('ready');
  });

  it('uses physical composer boundaries before trusting a cursor or draft', () => {
    const read = (rows: string[], cursorX = 2, cursorY = 1) => readSurface(
      claudeStringFrame(rows.join('\n'), { cursorVisible: true, cursorX, cursorY }),
      CLAUDE_SURFACE_PROFILE,
    );
    const footer = '  ⏵⏵ auto mode on';
    expect(read([rule, '❯', rule, footer])).toMatchObject({ keyboard: 'main_composer', draft: 'empty' });
    expect(read(['', '❯', ''], 2, 1)).toMatchObject({ keyboard: 'main_composer', draft: 'empty' });
    expect(read([`  ${rule}`, '❯', rule, footer])).toMatchObject({ keyboard: 'unknown', draft: 'unknown' });
    expect(read([rule, `❯ ${'x'.repeat(rule.length)}`, rule, footer])).toMatchObject({ keyboard: 'unknown', draft: 'unknown' });
    expect(read([rule, '❯', 'x', rule, footer])).toMatchObject({ keyboard: 'unknown', draft: 'unknown' });
    expect(read([rule, '! ', rule, footer])).toMatchObject({ keyboard: 'terminal_blocker' });
    // Expected `!` bash command sends unblock the `!` prompt only when `expectedOwnedText` starts with `!`.
    expect(readSurface(
      claudeStringFrame([rule, '! ls', rule, footer].join('\n'), { cursorVisible: true, cursorX: 4, cursorY: 1 }),
      CLAUDE_SURFACE_PROFILE,
      { nativeTurnOpen: false, expectedOwnedText: '!ls' },
    )).toMatchObject({ keyboard: 'main_composer', draftText: 'ls' });
    expect(readSurface(
      claudeStringFrame([rule, '! ls', rule, footer].join('\n'), { cursorVisible: true, cursorX: 4, cursorY: 1 }),
      CLAUDE_SURFACE_PROFILE,
      { nativeTurnOpen: false, expectedOwnedText: 'ls' },
    )).toMatchObject({ keyboard: 'terminal_blocker' });
  });

  it('locates a clipped multi-line draft with short and blank lines without matching transcript output', () => {
    const narrowRule = '─'.repeat(40);
    const footer = '  ⏵⏵ auto mode on (shift+tab to cycle)';
    const read = (rows: string[], cursorX = 12, cursorY = 4) => readSurface(
      claudeStringFrame(rows.join('\n'), { cols: 40, rows: rows.length, cursorVisible: true, cursorX, cursorY }),
      CLAUDE_SURFACE_PROFILE,
    );
    expect(read(['  first visible line', '  short', '', '    indented', '  last line', narrowRule, footer])).toMatchObject({
      keyboard: 'main_composer', foreground: 'ready', draft: 'foreignDraft',
      draftText: 'first visible line\nshort\n\n  indented\nlast line',
    });
    expect(read(['❯ first line', '  short', '', '  last line', narrowRule, footer], 11, 3)).toMatchObject({
      keyboard: 'main_composer', foreground: 'ready', draft: 'foreignDraft',
    });
    // Ordinary transcript markers, above-composer chrome, or blank padding above a missing top rule must not match.
    expect(read(['⏺ assistant reply', '  short', '', '  more', '  end', narrowRule, footer])).toMatchObject({
      keyboard: 'unknown', reason: 'missing_composer',
    });
    expect(read(['  first line', '  second', '  third', '  ⎿  Tip: Use /btw', '  last', narrowRule, footer])).toMatchObject({
      keyboard: 'unknown', reason: 'missing_composer',
    });
    expect(read(['❯ prompt', '', '', '', '', narrowRule, footer], 2, 0)).toMatchObject({
      keyboard: 'unknown', reason: 'missing_composer',
    });
  });

  it('detects inverse tasks-entry focus across style changes and holds when the hardware cursor disagrees', () => {
    const screen = pane('❯ ', '\x1b[1;7m1\x1b[38;5;44m shell\x1b[0m');
    expect(claudeTasksEntryFocused(screen)).toBe(true);
    expect(claudeTasksEntryFocused(pane('❯ ', '\x1b[38;5;7m1 shell\x1b[0m'))).toBe(false);
    expect(claudeSurface(screen)).toMatchObject({ keyboard: 'footer', background: 'present' });
    const frame = claudeStringFrame(screen, { cursorVisible: true, cursorX: 2, cursorY: 4 });
    expect(readSurface(frame, CLAUDE_SURFACE_PROFILE)).toMatchObject({ keyboard: 'unknown', reason: 'focus_conflict' });
  });

  it('does not mistake a quoted prompt character in transcript text for the composer', () => {
    const screen = ['● It printed:', '', '> some quoted output', '', '  and then stopped.'].join('\n');
    expect(CLAUDE_CODE_READY_PATTERN.test(screen)).toBe(false);
  });

  it('ignores poisoned prose quoting overlay hints or short markdown dividers', () => {
    const proseHintAboveComposer = [
      rule,
      '⏺ Note: dialogs end with · Enter to confirm · Esc to cancel at the bottom.',
      '',
      rule,
      '❯ ',
      rule,
      '  ⏵⏵ auto mode on',
    ].join('\n');
    expect(claudeSurface(proseHintAboveComposer)).toMatchObject({
      keyboard: 'main_composer',
      draft: false,
    });

    // Transcript bullet between a full-width rule and a quoted hint line is not a stacked panel.
    const bulletInProse = [
      rule,
      '⏺ Summary of keyboard shortcuts:',
      'Enter to confirm · Esc to cancel',
      '',
      rule,
      '❯ ',
      rule,
      '  ⏵⏵ auto mode on',
    ].join('\n');
    expect(claudeSurface(bulletInProse)).toMatchObject({
      keyboard: 'main_composer',
      draft: false,
    });

    // Short markdown rules in a wide pane without a real composer must not pose as a boxed composer.
    const shortMarkdownQuote = [
      ' '.repeat(100),
      '─────',
      '> quoted block',
      '─────',
      'Select login method:',
    ].join('\n');
    expect(readSurface(claudeStringFrame(shortMarkdownQuote, { cols: 100 }), CLAUDE_SURFACE_PROFILE)).toMatchObject({
      keyboard: 'unknown',
      reason: 'missing_composer',
    });

    // Prose mentioning `· Esc to close` without a composer is not a standalone dialog overlay.
    const standaloneProse = [
      rule,
      'Pressing Esc works · Esc to close when done.',
    ].join('\n');
    expect(readSurface(claudeStringFrame(standaloneProse, { cols: 100 }), CLAUDE_SURFACE_PROFILE)).toMatchObject({
      keyboard: 'unknown',
      reason: 'missing_composer',
    });
  });

  it('tags partitioned overlays as stacked_panel, background_panel, or dialog', () => {
    const stackedPanel = [
      '! sleep 40',
      '  ⎿  Running… (10s)',
      '',
      rule,
      '  Auto-compact window',
      '',
      '  Select auto-compact window: auto',
      '',
      '  ←/→ to adjust · Enter to apply · Esc to cancel',
      '',
      rule,
      '❯ ',
      rule,
      '  ⏵⏵ auto mode on (shift+tab to cycle)',
    ].join('\n');
    expect(readSurface(claudeStringFrame(stackedPanel, { cols: 100 }), CLAUDE_SURFACE_PROFILE)).toMatchObject({
      keyboard: 'dialog',
      reason: 'dialog',
      overlayTag: 'stacked_panel',
      zones: { overlay: { top: 3, bottom: 9, left: 0, right: 100 } },
    });

    // A stacked panel whose top rule does not match composer width or sits past maxGap is rejected.
    const misalignedRule = stackedPanel.replace(rule, '  ' + '─'.repeat(96));
    const misaligned = readSurface(claudeStringFrame(misalignedRule, { cols: 100 }), CLAUDE_SURFACE_PROFILE);
    expect(misaligned.keyboard).toBe('main_composer');
    expect(misaligned.overlayTag).toBeUndefined();
    const beyondMaxGap = stackedPanel.replace(
      '  ←/→ to adjust · Enter to apply · Esc to cancel\n\n',
      '  ←/→ to adjust · Enter to apply · Esc to cancel\n\n\n\n',
    );
    const gapped = readSurface(claudeStringFrame(beyondMaxGap, { cols: 100 }), CLAUDE_SURFACE_PROFILE);
    expect(gapped.keyboard).toBe('main_composer');
    expect(gapped.overlayTag).toBeUndefined();

    const backgroundList = [
      '✻ Worked for 4s · done 2:34 AM · 2 shells still running',
      '',
      rule,
      '  Background',
      '  2 shells',
      '',
      '  ❯ ⏺ sleep 181   running',
      '',
      '  ↑/↓ to navigate · x to stop · Enter to view · Esc to close',
    ].join('\n');
    expect(readSurface(claudeStringFrame(backgroundList, { cols: 100 }), CLAUDE_SURFACE_PROFILE)).toMatchObject({
      keyboard: 'dialog',
      reason: 'dialog',
      overlayTag: 'background_panel',
      zones: { overlay: { top: 2, bottom: 9, left: 0, right: 100 } },
    });

    const backgroundTaskCut = [
      '✻ Cogitated for 1s · done 2:26 PM · 1 shell, 1 monitor still running',
      '',
      rule,
      '  Monitor details',
      '',
      '  Status:   running',
      '  Runtime:  1m 11s',
      '  │ tick1',
    ].join('\n');
    expect(readSurface(claudeStringFrame(backgroundTaskCut, { cols: 100 }), CLAUDE_SURFACE_PROFILE)).toMatchObject({
      keyboard: 'dialog',
      reason: 'dialog',
      overlayTag: 'background_panel',
      zones: { overlay: { top: 2, bottom: 8, left: 0, right: 100 } },
    });

    const standaloneDialog = [
      '⏺ Bash(touch approved.txt)',
      '  ⎿  Waiting…',
      '',
      rule,
      ' Bash command',
      ' Do you want to proceed?',
      ' ❯ 1. Yes',
      '   2. No',
      '',
      ' Esc to cancel · Tab to amend',
    ].join('\n');
    expect(readSurface(claudeStringFrame(standaloneDialog, { cols: 100 }), CLAUDE_SURFACE_PROFILE)).toMatchObject({
      keyboard: 'dialog',
      reason: 'dialog',
      overlayTag: 'dialog',
      zones: { overlay: { top: 3, bottom: 10, left: 0, right: 100 } },
    });
  });

  it('blocks transcript rowId hijacking across SurfaceTracker frames', () => {
    const withRowIds = (base: TerminalSurfaceFrame, rowIds: readonly string[]): TerminalSurfaceFrame => {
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
    };

    const rowIds = ['t0', 't1', 't2', 't3', 't4', 't5', 'c0', 'c1', 'c2', 'f0'];
    const tracker = new SurfaceTracker(CLAUDE_SURFACE_PROFILE);

    const settled = withRowIds(
      claudeStringFrame([
        '● Earlier answer quoting a box:',
        rule,
        '❯ quoted historical prompt',
        rule,
        '',
        '✻ Worked for 2s · done 10:00 AM',
        rule,
        '❯ ',
        rule,
        '  ⏵⏵ auto mode on',
      ].join('\n'), {
        terminalId: 'term-1', paneId: 'pane-1', epoch: 1, frameId: 1, capturedAt: 100,
        cols: 100, rows: 10, cursorVisible: true, cursorX: 2, cursorY: 7,
      }),
      rowIds,
    );
    expect(tracker.observe(settled)).toMatchObject({
      keyboard: 'main_composer',
      foreground: 'ready',
      zones: { composer: { top: 6, bottom: 9 } },
    });

    // Real composer vanishes, leaving only the historical quoted box carrying transcript rowId 't2'.
    const hijacked = withRowIds(
      claudeStringFrame([
        '● Earlier answer quoting a box:',
        rule,
        '❯ quoted historical prompt',
        rule,
        '',
        '✻ Worked for 2s · done 10:00 AM',
        '',
        '',
        '',
        'Select login method:',
      ].join('\n'), {
        terminalId: 'term-1', paneId: 'pane-1', epoch: 1, frameId: 2, capturedAt: 200,
        cols: 100, rows: 10, cursorVisible: true, cursorX: 2, cursorY: 2,
      }),
      rowIds,
    );
    // Without the tracker anchor a single-frame scan would mistake the quoted box for a composer.
    expect(readSurface(hijacked, CLAUDE_SURFACE_PROFILE)).toMatchObject({
      keyboard: 'main_composer',
      zones: { composer: { top: 1, bottom: 4 } },
    });
    // With the tracker anchor, transcriptRowIds blocks the hijacked composer on both readCurrent and observe.
    expect(tracker.readCurrent(hijacked)).toMatchObject({ keyboard: 'unknown', reason: 'missing_composer' });
    expect(tracker.observe(hijacked)).toMatchObject({ keyboard: 'unknown', reason: 'missing_composer' });
  });
});

// `send` presses Enter once, 80 ms after the paste, and that press is the whole submission. When the
// TUI swallows it the pane is the only witness that the message never went out, so the check has to
// read the box itself — a prompt Claude has taken is echoed above the box with the same `❯` prefix.
describe('reading whether the composer still holds a pasted prompt', () => {
  const prompt = '还有，cursor 的 plan 模式无法被识别为web 卡，第二张图也是另一个 case';

  it('reads the lines between the composer’s own rules, not the transcript above them', () => {
    const screen = ['● Ready to help.', '', `❯ ${prompt}`, '', '⏺ working on it', '', rule, '❯ ', rule, '  ⏵⏵ auto mode on'];
    expect(claudeComposer(screen.join('\n'))).toBe('❯ ');
    expect(claudeComposerHoldsPrompt(screen.join('\n'), prompt)).toBe(false);
  });

  it('sees a paste the CLI never submitted', () => {
    expect(claudeComposerHoldsPrompt(pane(`❯ ${prompt}`, '⏵⏵ auto mode on'), prompt)).toBe(true);
  });

  it('sees a multi-line paste, which the CLI collapses into its own placeholder', () => {
    // Verified against Claude Code 2.1.252: a three-line paste renders as this placeholder and the
    // text itself never reaches the composer, so the text comparison above cannot catch it.
    const pasted = `${prompt}\n\n/var/folders/probe/image.png`;
    expect(claudeComposerHoldsPrompt(pane('❯ [Pasted text #1 +3 lines]', '⏵⏵ auto mode on · paste again to expand'), pasted)).toBe(true);
  });

  it('sees a long single-line paste, whose placeholder carries no line count', () => {
    expect(claudeComposerHoldsPrompt(pane('❯ [Pasted text #2]', '⏵⏵ auto mode on · paste again to expand'), 'w'.repeat(900))).toBe(true);
  });

  it('ignores where the TUI wrapped the paste and what the paste ended with', () => {
    // The pane is narrower than the message, so Claude re-wraps it and shows only its first line.
    const rendered = ['❯ 还有，cursor 的 plan 模式无法被', '  识别为web 卡，第二张图也是另一个 case', '', '  /var/folders/probe/image.png'];
    const pasted = `${prompt}\n\n/var/folders/probe/image.png`;
    expect(claudeComposerHoldsPrompt(pane(rendered.join('\n'), '⏵⏵ auto mode on'), pasted)).toBe(true);
  });

  it('reads a prompt whose attached image paths the CLI turned into [Image #N]', () => {
    const pasted = `${prompt}\n\n/var/folders/probe/a.png\n/var/folders/probe/b.png`;
    expect(claudeComposerHoldsPrompt(pane(`❯ ${prompt}\n\n  [Image #1]\n  [Image #2]`, '⏵⏵ auto mode on'), pasted)).toBe(true);
    expect(claudeComposerHoldsPrompt(pane('❯ [Image #1]', '⏵⏵ auto mode on'), pasted)).toBe(false);
  });

  it('does not claim a prompt that is simply not there', () => {
    expect(claudeComposerHoldsPrompt(pane('❯ ', '⏵⏵ auto mode on'), prompt)).toBe(false);
    expect(claudeComposerHoldsPrompt(pane('❯ Try "write a test"', '? for shortcuts'), prompt)).toBe(false);
  });
});

// The composer is located by its pair of rules; where a turn stands is read from the transcript and
// hooks, never from the pane. Frames below are real captures.
describe('locating the composer', () => {
  it('locates the Fast composer while a turn runs, including a narrow multiline input', () => {
    for (const width of [157, 12]) {
      const box = width < 30 ? '❯ first part\n  more input' : '❯ [Pasted text #1 +3 lines]\n  continued input';
      const screen = [
        '  ● Earlier answer', '', '· Gitifying… (3m 1s · ↓ 8.0k tokens)',
        '  ⎿  Tip: Ask a quick side question', '',
        `${'─'.repeat(width - 4)} ↯ ─`, box, '─'.repeat(width),
        '  Opus 5.5 · ctx 53%', '  ⏵⏵ auto mode on',
      ].join('\n');
      expect(claudeComposer(screen)).toBe(box);
      expect(claudeComposerHoldsPrompt(screen, width < 30 ? 'first part\nmore input' : 'a pasted multiline request')).toBe(true);
    }
  });

  it('locates a composer whose top rule carries the session name (2.1.252+)', () => {
    for (const title of ['fix-transcript-runtime-state', '修复会话状态']) {
      const top = `${'─'.repeat(4)} ${title} ─`;
      const width = [...top].reduce((sum, char) => sum + (/[\u4e00-\u9fff]/.test(char) ? 2 : 1), 0);
      const screen = ['  ● earlier answer', '', top, '❯ ', '─'.repeat(width), '  Opus 5.5 · ctx 12%'].join('\n');
      expect(claudeComposer(screen)).toBe('❯ ');
      expect(claudeSurface(screen)).toMatchObject({ keyboard: 'main_composer', draft: false });
    }
    // Prose that merely contains a dashed heading is not a composer.
    expect(claudeComposer(['──── Results ─', '> quoted', '', 'text'].join('\n'))).toBeUndefined();
  });

  it('does not find a missing or incomplete composer', () => {
    for (const screen of ['', '❯ ', `${rule}\n❯ `, `❯ \n${rule}`, `${rule}\nquoted output\n${rule}`]) {
      expect(claudeComposer(screen)).toBeUndefined();
    }
  });
});

describe('reading which agent the composer talks to', () => {
  /** Captured from Claude Code 2.1.302 with two background agents running. */
  const agents = (composer: string, hint: string, rows: string[]) => [
    '⏺ Both agents are still running their sleep.', `${'─'.repeat(80)} Sleep 600 seconds ─`, composer, rule, `  ${hint}`, ...rows,
  ].join('\n');
  const row = (name: string) => `${name}  Sleep 600 seconds                       12s · ↓ 243 tokens`;

  it('sees the view of a background agent the reader opened', () => {
    const screen = agents('❯ Message @general-purpose…', '⏵⏵ auto mode on · 2 shells · ↓ to manage', ['  ◯ main', `  ⏺ ${row('general-purpose')}`, `  └ ◯ ${row('general-purpose')}`]);
    expect(claudeViewsSubagent(screen)).toBe(true);
    expect(claudeFooterFocused(screen)).toBe(false);
  });

  it('sees it from the list alone once the box holds a draft', () => {
    expect(claudeViewsSubagent(agents('❯ z', '⏵⏵ auto mode on · 2 shells', ['  ◯ main', `  └ ⏺ ${row('general-purpose')}`]))).toBe(true);
  });

  it('reads the main agent with the keyboard still on the list', () => {
    const screen = [rule, '❯ ', rule, '  ↑/↓ to select', '❯ ⏺ main', `  ◯ ${row('general-purpose')}`].join('\n');
    expect(claudeViewsSubagent(screen)).toBe(false);
    expect(claudeFooterFocused(screen)).toBe(true);
  });

  it('does not take the footer’s effort badge for an agent', () => {
    const screen = [rule, '❯ ', rule, '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents', '                                      ● high · /effort'].join('\n');
    expect(claudeViewsSubagent(screen)).toBe(false);
    expect(claudeFooterFocused(screen)).toBe(false);
  });
});
