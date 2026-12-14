import type { ITheme } from '@xterm/xterm';
import { colorToHex, composite, parseColor, type TerminalAppearance } from '@contracts';
import { ansiSlots, ansiSlotsFrom } from './terminal-ansi';
import { monoFontAlias } from './appearance-select';
import { getDisplaySettings } from './display-settings';
import { findTerminalColorScheme, type CustomTerminalColorScheme, type TerminalColorSchemeId } from './terminal-schemes';

const DEFAULT_CJK_FALLBACK = '"PingFang SC", "Noto Sans Mono CJK SC", "Microsoft YaHei"';

export const terminalFont = {
  fontFamily: `"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Monaco, Consolas, ${DEFAULT_CJK_FALLBACK}, monospace`,
  fontSize: 12.5,
  lineHeight: 1.4,
};

/** Whether the resolved terminal palette is dark (accounts for independent color schemes). */
export function isTerminalThemeDark(
  schemeId: TerminalColorSchemeId,
  customScheme: CustomTerminalColorScheme | null | undefined,
  workbenchDark: boolean,
): boolean {
  if (schemeId === 'custom' && customScheme) return customScheme.dark;
  if (schemeId !== 'auto' && schemeId !== 'custom') {
    const preset = findTerminalColorScheme(schemeId);
    if (preset) return preset.dark;
  }
  return workbenchDark;
}

/** Resolve xterm's effective minimumContrastRatio (`0` = auto: `1` on dark, `3` on light). */
export function resolveTerminalContrastRatio(setting: number, effectiveDark: boolean): number {
  if (setting <= 0) return effectiveDark ? 1 : 3;
  return setting;
}

function quoteFont(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '';
  return !trimmed.includes(',') && /\s/.test(trimmed) && !trimmed.includes('"') && !trimmed.includes("'")
    ? `"${trimmed}"`
    : trimmed;
}

/**
 * Resolve a user's chosen terminal font name and optional CJK fallback into a concrete CSS
 * font-family stack.
 *
 * - "JetBrains Mono" maps first to the bundled `@fontsource-variable/jetbrains-mono` face
 *   ("JetBrains Mono Variable") so weights 300–900 work even when the font is not installed locally.
 * - "SF Mono" uses CSS `ui-monospace` first because WebKit/Blink hide the literal "SF Mono" name
 *   from web pages for fingerprinting protection.
 */
export function resolveTerminalFontFamily(choice: string, cjkFallback = ''): string {
  const cjk = quoteFont(cjkFallback);
  const tail = cjk ? `${cjk}, ${DEFAULT_CJK_FALLBACK}, monospace` : `${DEFAULT_CJK_FALLBACK}, monospace`;
  const trimmed = choice.trim();
  if (!trimmed) {
    return `"JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Monaco, Consolas, ${tail}`;
  }
  const alias = monoFontAlias(trimmed);
  if (alias) return `${alias}, ${tail}`;
  return `${quoteFont(trimmed)}, ${tail}`;
}

function chromeColors(foreground: string, dark: boolean, selection?: string, accent?: string): Pick<
  ITheme,
  'selectionBackground' | 'selectionInactiveBackground' | 'scrollbarSliderBackground' | 'scrollbarSliderHoverBackground' | 'scrollbarSliderActiveBackground' | 'overviewRulerBorder'
> {
  return {
    selectionBackground: selection ? tint(selection, dark ? 0.55 : 0.35) : tint(accent ?? foreground, dark ? 0.3 : 0.18),
    selectionInactiveBackground: tint(foreground, dark ? 0.14 : 0.1),
    scrollbarSliderBackground: tint(foreground, dark ? 0.14 : 0.12),
    scrollbarSliderHoverBackground: tint(foreground, dark ? 0.28 : 0.24),
    scrollbarSliderActiveBackground: tint(foreground, dark ? 0.4 : 0.34),
    overviewRulerBorder: 'transparent',
  };
}

/**
 * A terminal theme built from either an independent user-selected colour scheme or the workbench's
 * active palette on screen.
 *
 * xterm resolves neither `var()` nor `color-mix()`, so the values arrive as concrete colours.
 */
export function terminalTheme(
  themeId: string,
  dark: boolean,
  ansi?: readonly string[],
  schemeId: TerminalColorSchemeId = 'auto',
  customScheme?: CustomTerminalColorScheme | null,
): ITheme {
  const custom = schemeId === 'custom' ? customScheme : undefined;
  const preset = schemeId !== 'auto' && schemeId !== 'custom' ? findTerminalColorScheme(schemeId) : undefined;
  const chosen = custom ?? preset;
  if (chosen) {
    return {
      background: chosen.background,
      foreground: chosen.foreground,
      cursor: chosen.cursor ?? chosen.foreground,
      cursorAccent: chosen.background,
      ...chromeColors(chosen.foreground, chosen.dark, chosen.selection),
      ...(ansiSlotsFrom(chosen.ansi) ?? ansiSlots(themeId, chosen.dark)),
    };
  }
  const root = typeof document === 'undefined' ? null : document.documentElement;
  const token = (name: string, fallback: string, surface = fallback) => {
    const value = root ? getComputedStyle(root).getPropertyValue(name).trim() : '';
    const parsed = parseColor(value || fallback);
    return parsed ? colorToHex([...composite(parsed, parseColor(surface)!), 1]) : fallback;
  };
  const background = token('--bg', dark ? '#141416' : '#ffffff');
  const foreground = token('--fg', dark ? '#e6e8eb' : '#1f2328', background);
  const accent = token('--accent', dark ? '#7e9ce3' : '#4968b4', background);
  return {
    background,
    foreground,
    cursor: foreground,
    cursorAccent: background,
    ...chromeColors(foreground, dark, undefined, accent),
    ...(ansiSlotsFrom(ansi) ?? ansiSlots(themeId, dark)),
  };
}

/** Capture applied terminal colours (including any independent terminal scheme) for server OSC 10/11 sync. */
export function pageTerminalAppearance(): TerminalAppearance {
  const dark = typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
  const { terminalColorScheme, terminalCustomScheme } = getDisplaySettings();
  const theme = terminalTheme('riffet', dark, undefined, terminalColorScheme, terminalCustomScheme);
  return { foreground: theme.foreground!, background: theme.background! };
}

/** `#rrggbb` at an alpha, as the `rgba(...)` xterm accepts. Non-hex input falls back to the accent. */
function tint(color: string, alpha: number): string {
  const match = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return color;
  const digits = match[1]!;
  const channel = (at: number) => parseInt(digits.slice(at, at + 2), 16);
  return `rgba(${channel(0)},${channel(2)},${channel(4)},${alpha})`;
}

