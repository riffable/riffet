import { colorToHex, parseColor } from '@contracts';

export const TERMINAL_COLOR_SCHEME_IDS = [
  'auto',
  'tokyo-night',
  'catppuccin-mocha',
  'catppuccin-latte',
  'rose-pine',
  'github-dark-dimmed',
  'nord',
  'gruvbox-dark',
  'one-dark',
  'custom',
] as const;

export type TerminalColorSchemeId = (typeof TERMINAL_COLOR_SCHEME_IDS)[number];

export interface TerminalColorScheme {
  id: Exclude<TerminalColorSchemeId, 'auto'>;
  name: string;
  dark: boolean;
  background: string;
  foreground: string;
  cursor: string;
  selection?: string;
  ansi: readonly [
    string, string, string, string, string, string, string, string,
    string, string, string, string, string, string, string, string,
  ];
}

export interface CustomTerminalColorScheme {
  name: string;
  dark: boolean;
  background: string;
  foreground: string;
  cursor?: string;
  selection?: string;
  ansi: readonly string[];
}

export const TERMINAL_CJK_FONT_PRESETS = [
  'PingFang SC',
  'Sarasa Term SC',
  'Maple Mono CN',
  'LXGW WenKai Mono',
  'Noto Sans Mono CJK SC',
] as const;

export const TERMINAL_COLOR_SCHEMES: readonly TerminalColorScheme[] = [
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    dark: true,
    background: '#1a1b26',
    foreground: '#c0caf5',
    cursor: '#c0caf5',
    selection: '#33467c',
    ansi: [
      '#15161e', '#f7768e', '#9ece6a', '#e0af68', '#7aa2f7', '#bb9af7', '#7dcfff', '#a9b1d6',
      '#414868', '#f7768e', '#9ece6a', '#e0af68', '#7aa2f7', '#bb9af7', '#7dcfff', '#c0caf5',
    ],
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    dark: true,
    background: '#1e1e2e',
    foreground: '#cdd6f4',
    cursor: '#f5e0dc',
    selection: '#45475a',
    ansi: [
      '#45475a', '#f38ba8', '#a6e3a1', '#f9e2af', '#89b4fa', '#f5c2e7', '#94e2d5', '#bac2de',
      '#585b70', '#f38ba8', '#a6e3a1', '#f9e2af', '#89b4fa', '#f5c2e7', '#94e2d5', '#a6adc8',
    ],
  },
  {
    id: 'catppuccin-latte',
    name: 'Catppuccin Latte',
    dark: false,
    background: '#eff1f5',
    foreground: '#4c4f69',
    cursor: '#dc8a78',
    selection: '#acb0be',
    ansi: [
      '#5c5f77', '#d20f39', '#40a02b', '#df8e1d', '#1e66f5', '#ea76cb', '#179299', '#acb0be',
      '#6c6f85', '#d20f39', '#40a02b', '#df8e1d', '#1e66f5', '#ea76cb', '#179299', '#bcc0cc',
    ],
  },
  {
    id: 'rose-pine',
    name: 'Rosé Pine',
    dark: true,
    background: '#191724',
    foreground: '#e0def4',
    cursor: '#524f67',
    selection: '#403d52',
    ansi: [
      '#26233a', '#eb6f92', '#31748f', '#f6c177', '#9ccfd8', '#c4a7e7', '#ebbcba', '#e0def4',
      '#6e6a86', '#eb6f92', '#31748f', '#f6c177', '#9ccfd8', '#c4a7e7', '#ebbcba', '#e0def4',
    ],
  },
  {
    id: 'github-dark-dimmed',
    name: 'GitHub Dark Dimmed',
    dark: true,
    background: '#22272e',
    foreground: '#adbac7',
    cursor: '#539bf5',
    selection: '#316dca',
    ansi: [
      '#545d68', '#f47067', '#57ab5a', '#c69026', '#539bf5', '#b083f0', '#39c5cf', '#909dab',
      '#636e7b', '#ff938a', '#6bc46d', '#daaa3f', '#6cb6ff', '#dcbdfb', '#56d4dd', '#cdd9e5',
    ],
  },
  {
    id: 'nord',
    name: 'Nord',
    dark: true,
    background: '#2e3440',
    foreground: '#d8dee9',
    cursor: '#d8dee9',
    selection: '#4c566a',
    ansi: [
      '#3b4252', '#bf616a', '#a3be8c', '#ebcb8b', '#81a1c1', '#b48ead', '#88c0d0', '#e5e9f0',
      '#4c566a', '#bf616a', '#a3be8c', '#ebcb8b', '#81a1c1', '#b48ead', '#8fbcbb', '#eceff4',
    ],
  },
  {
    id: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    dark: true,
    background: '#282828',
    foreground: '#ebdbb2',
    cursor: '#ebdbb2',
    selection: '#504945',
    ansi: [
      '#282828', '#cc241d', '#98971a', '#d79921', '#458588', '#b16286', '#689d6a', '#a89984',
      '#928374', '#fb4934', '#b8bb26', '#fabd2f', '#83a598', '#d3869b', '#8ec07c', '#ebdbb2',
    ],
  },
  {
    id: 'one-dark',
    name: 'One Dark Pro',
    dark: true,
    background: '#21252b',
    foreground: '#abb2bf',
    cursor: '#528bff',
    selection: '#3e4451',
    ansi: [
      '#282c34', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#abb2bf',
      '#5c6370', '#e06c75', '#98c379', '#e5c07b', '#61afef', '#c678dd', '#56b6c2', '#ffffff',
    ],
  },
];

const SCHEME_BY_ID = new Map<string, TerminalColorScheme>(
  TERMINAL_COLOR_SCHEMES.map((scheme) => [scheme.id, scheme]),
);

export function findTerminalColorScheme(id: TerminalColorSchemeId): TerminalColorScheme | undefined {
  return SCHEME_BY_ID.get(id);
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function normalizeHex(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  const candidate = /^[0-9a-f]{6}$/i.test(trimmed) ? `#${trimmed}` : trimmed;
  const parsed = parseColor(candidate);
  return parsed ? colorToHex([parsed[0], parsed[1], parsed[2], 1]) : undefined;
}

/** Perceived relative luminance (WCAG) to classify dark vs light imported schemes. */
function isDarkHex(hex: string): boolean {
  const parsed = parseColor(hex);
  if (!parsed) return true;
  const toLinear = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * toLinear(parsed[0]) + 0.7152 * toLinear(parsed[1]) + 0.0722 * toLinear(parsed[2]);
  return luminance < 0.35;
}

export function sanitizeCustomTerminalScheme(value: unknown): CustomTerminalColorScheme | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const background = typeof raw.background === 'string' && HEX_COLOR.test(raw.background) ? raw.background.toLowerCase() : undefined;
  const foreground = typeof raw.foreground === 'string' && HEX_COLOR.test(raw.foreground) ? raw.foreground.toLowerCase() : undefined;
  if (!background || !foreground) return null;
  if (!Array.isArray(raw.ansi) || raw.ansi.length !== 16) return null;
  const ansi: string[] = [];
  for (const item of raw.ansi) {
    if (typeof item !== 'string' || !HEX_COLOR.test(item)) return null;
    ansi.push(item.toLowerCase());
  }
  const cursor = typeof raw.cursor === 'string' && HEX_COLOR.test(raw.cursor) ? raw.cursor.toLowerCase() : undefined;
  const selection = typeof raw.selection === 'string' && HEX_COLOR.test(raw.selection) ? raw.selection.toLowerCase() : undefined;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 64) : 'Imported';
  const dark = typeof raw.dark === 'boolean' ? raw.dark : isDarkHex(background);
  return { name, dark, background, foreground, ...(cursor ? { cursor } : {}), ...(selection ? { selection } : {}), ansi };
}

/**
 * Parse a Ghostty theme file or an iTerm2 `.itermcolors` XML plist into a validated local scheme.
 * Returns `null` when required colours (background, foreground, all 16 ANSI slots) are missing.
 */
export function parseTerminalThemeFile(content: string, fallbackName = 'Imported'): CustomTerminalColorScheme | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  const name = fallbackName.replace(/\.(?:itermcolors|ghostty|conf|txt)$/i, '').trim().slice(0, 64) || 'Imported';
  if (trimmed.startsWith('<?xml') || trimmed.includes('<plist')) {
    return parseItermColors(trimmed, name);
  }
  return parseGhosttyTheme(trimmed, name);
}

function parseGhosttyTheme(content: string, name: string): CustomTerminalColorScheme | null {
  let background: string | undefined;
  let foreground: string | undefined;
  let cursor: string | undefined;
  let selection: string | undefined;
  const ansi = new Array<string | undefined>(16);

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().toLowerCase();
    const val = trimmed.slice(eq + 1).trim().replace(/\s+#.*$/, '').trim();
    if (key === 'background') background = normalizeHex(val);
    else if (key === 'foreground') foreground = normalizeHex(val);
    else if (key === 'cursor-color') cursor = normalizeHex(val);
    else if (key === 'selection-background') selection = normalizeHex(val);
    else if (key === 'palette') {
      const pair = val.match(/^(\d{1,2})\s*=\s*(.+)$/);
      if (pair) {
        const index = Number(pair[1]);
        const hex = normalizeHex(pair[2]);
        if (index >= 0 && index < 16 && hex) ansi[index] = hex;
      }
    }
  }
  if (!background || !foreground || ansi.some((slot) => !slot)) return null;
  return sanitizeCustomTerminalScheme({
    name,
    dark: isDarkHex(background),
    background,
    foreground,
    cursor,
    selection,
    ansi,
  });
}

function parseItermColors(xml: string, name: string): CustomTerminalColorScheme | null {
  if (typeof DOMParser === 'undefined') return null;
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const rootDict = doc.querySelector('plist > dict');
  if (!rootDict) return null;

  const colors = new Map<string, string>();
  const children = Array.from(rootDict.children);
  for (let i = 0; i < children.length - 1; i += 1) {
    const keyNode = children[i]!;
    const valNode = children[i + 1]!;
    if (keyNode.tagName !== 'key' || valNode.tagName !== 'dict') continue;
    const key = keyNode.textContent?.trim();
    if (!key) continue;
    let r: number | undefined;
    let g: number | undefined;
    let b: number | undefined;
    const dictChildren = Array.from(valNode.children);
    for (let j = 0; j < dictChildren.length - 1; j += 1) {
      const k = dictChildren[j]!;
      const v = dictChildren[j + 1]!;
      if (k.tagName !== 'key') continue;
      const component = k.textContent?.trim();
      const num = Number(v.textContent?.trim());
      if (!Number.isFinite(num)) continue;
      const byte = Math.round(Math.min(1, Math.max(0, num)) * 255);
      if (component === 'Red Component') r = byte;
      else if (component === 'Green Component') g = byte;
      else if (component === 'Blue Component') b = byte;
    }
    if (r !== undefined && g !== undefined && b !== undefined) {
      colors.set(key, colorToHex([r, g, b, 1]));
    }
  }

  const background = colors.get('Background Color');
  const foreground = colors.get('Foreground Color');
  const ansi: (string | undefined)[] = Array.from({ length: 16 }, (_, idx) => colors.get(`Ansi ${idx} Color`));
  if (!background || !foreground || ansi.some((slot) => !slot)) return null;
  return sanitizeCustomTerminalScheme({
    name,
    dark: isDarkHex(background),
    background,
    foreground,
    cursor: colors.get('Cursor Color'),
    selection: colors.get('Selection Color'),
    ansi,
  });
}
