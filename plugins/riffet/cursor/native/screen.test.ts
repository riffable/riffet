import { describe, expect, it } from 'vitest';
import { readSurface, surfaceFrameFromString } from '@riffet/plugin-api/kit';
import { CURSOR_SURFACE_PROFILE, inspectCursorSurface, parseScreen, readLegacyCursorSurface } from './screen.js';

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
    expect(surface.barLines).toEqual(['  → /s']);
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
    expect(surface.barLines).toHaveLength(10);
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
    expect(surface.barLines).toEqual(['  → Add a follow-up']);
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
