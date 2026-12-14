import { describe, expect, it } from 'vitest';
import { parseTerminalThemeFile, sanitizeCustomTerminalScheme } from './terminal-schemes';
import { resolveTerminalFontFamily, terminalTheme } from './terminal-theme';

const GHOSTTY_SAMPLE = `
# Tokyo Night sample
background = #1a1b26 #comment starting with hex char
foreground = c0caf5 # comment without leading hash on hex
cursor-color = #f7768e
selection-background = #33467c
palette = 0=#15161e #black
palette = 1=#f7768e
palette = 2=#9ece6a
palette = 3=#e0af68
palette = 4=#7aa2f7
palette = 5=#bb9af7
palette = 6=#7dcfff
palette = 7=#a9b1d6
palette = 8=#414868
palette = 9=#f7768e
palette = 10=#9ece6a
palette = 11=#e0af68
palette = 12=#7aa2f7
palette = 13=#bb9af7
palette = 14=#7dcfff
palette = 15=#c0caf5
`;

describe('terminal color schemes and typography', () => {
  it('parses Ghostty theme files and resolves independent palette tokens', () => {
    const parsed = parseTerminalThemeFile(GHOSTTY_SAMPLE, 'tokyo.ghostty');
    expect(parsed).toMatchObject({
      name: 'tokyo',
      dark: true,
      background: '#1a1b26',
      foreground: '#c0caf5',
      cursor: '#f7768e',
      selection: '#33467c',
    });
    expect(parsed?.ansi).toHaveLength(16);

    const theme = terminalTheme('riffet', false, undefined, 'custom', parsed);
    expect(theme.background).toBe('#1a1b26');
    expect(theme.foreground).toBe('#c0caf5');
    expect(theme.cursor).toBe('#f7768e');
    expect(theme.selectionInactiveBackground).toBeTruthy();
    expect(theme.scrollbarSliderBackground).toBeTruthy();
    expect(theme.overviewRulerBorder).toBe('transparent');
  });

  it('rejects incomplete theme files and invalid persisted custom schemes', () => {
    expect(parseTerminalThemeFile('background = #111111\nforeground = #eeeeee')).toBeNull();
    expect(sanitizeCustomTerminalScheme({ background: '#000', foreground: '#fff', ansi: [] })).toBeNull();
  });

  it('resolves built-in presets independently from workbench light/dark mode', () => {
    const latte = terminalTheme('riffet', true, undefined, 'catppuccin-latte');
    expect(latte.background).toBe('#eff1f5');
    expect(latte.foreground).toBe('#4c4f69');
  });

  it('prepends explicit CJK fallback font ahead of default CJK stack', () => {
    const stack = resolveTerminalFontFamily('JetBrains Mono', 'Sarasa Term SC');
    expect(stack).toContain('"Sarasa Term SC"');
    expect(stack.indexOf('"Sarasa Term SC"')).toBeLessThan(stack.indexOf('"PingFang SC"'));
  });
});
