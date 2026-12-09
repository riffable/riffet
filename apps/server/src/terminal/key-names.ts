/**
 * Strongly-typed terminal key enumeration shared between `MuxHost`, `TmuxHost`, and HTTP routes
 * (`routes/native.ts`). Preserves compatibility with existing `string[]` APIs while normalizing
 * aliases (e.g. `S-Tab` -> `BTab`).
 */

export const NAMED_TERMINAL_KEYS = [
  'Enter',
  'Escape',
  'Up',
  'Down',
  'Left',
  'Right',
  'Tab',
  'BTab',
  'Space',
  'Home',
  'End',
  'PgUp',
  'PgDn',
  'BSpace',
  'DC',
] as const;

export type NamedTerminalKey = (typeof NAMED_TERMINAL_KEYS)[number];

export type ControlLetter =
  | 'a' | 'b' | 'c' | 'd' | 'e' | 'f' | 'g' | 'h' | 'i' | 'j' | 'k' | 'l' | 'm'
  | 'n' | 'o' | 'p' | 'q' | 'r' | 's' | 't' | 'u' | 'v' | 'w' | 'x' | 'y' | 'z';

export type ControlTerminalKey = `C-${ControlLetter}`;
export type MetaTerminalKey = `M-${string}`;

export type TerminalKey =
  | NamedTerminalKey
  | ControlTerminalKey
  | MetaTerminalKey
  | { readonly literal: string };

/** Keys accepted by `POST /api/sessions/:id/native/keys`. */
export const NATIVE_ALLOWED_KEYS = [
  'Escape',
  'Enter',
  'Up',
  'Down',
  'Left',
  'Right',
  'Tab',
  'BTab',
  'Space',
  'C-c',
] as const satisfies readonly (NamedTerminalKey | ControlTerminalKey)[];

export const NATIVE_ALLOWED_KEY_SET: ReadonlySet<string> = new Set<string>(NATIVE_ALLOWED_KEYS);

const NAMED_KEY_SET = new Set<string>(NAMED_TERMINAL_KEYS);

const KEY_ALIASES: Readonly<Record<string, NamedTerminalKey>> = {
  'S-Tab': 'BTab',
  'Shift-Tab': 'BTab',
  'Return': 'Enter',
  'Esc': 'Escape',
  'PageUp': 'PgUp',
  'PPage': 'PgUp',
  'PageDown': 'PgDn',
  'NPage': 'PgDn',
  'Backspace': 'BSpace',
  'Delete': 'DC',
};

const CONTROL_KEY_RE = /^C-([a-zA-Z])$/;
const META_KEY_RE = /^M-(.+)$/;

/**
 * Parses a key name string into a strongly-typed `TerminalKey`, or `undefined` if unrecognized.
 * Accepts all named keys, aliases (`S-Tab` -> `BTab`), `C-a`..`C-z`, `M-<key>`, and single
 * Unicode literal characters (e.g. `'x'`, `'k'`, `'z'`, `'1'`, `'/'`).
 */
export function parseTerminalKey(raw: string): TerminalKey | undefined {
  if (!raw) return undefined;
  const aliased = KEY_ALIASES[raw];
  if (aliased) return aliased;
  if (NAMED_KEY_SET.has(raw)) return raw as NamedTerminalKey;

  const ctrl = CONTROL_KEY_RE.exec(raw);
  if (ctrl) return `C-${ctrl[1]!.toLowerCase()}` as ControlTerminalKey;

  const meta = META_KEY_RE.exec(raw);
  if (meta) {
    const inner = meta[1]!;
    // Meta over a known named key or a single character.
    if (KEY_ALIASES[inner]) return `M-${KEY_ALIASES[inner]}`;
    if (NAMED_KEY_SET.has(inner) || [...inner].length === 1) return `M-${inner}`;
    return undefined;
  }

  // Single literal character (including multi-code-unit Unicode scalar values).
  if ([...raw].length === 1) return { literal: raw };
  return undefined;
}

/**
 * Normalizes a key string for wire transport to `riffet-mux` or tmux.
 * Unknown multi-character names are passed through unchanged so existing callers never silently drop
 * tmux-specific key spellings.
 */
export function normalizeTerminalKeyString(raw: string): string {
  const parsed = parseTerminalKey(raw);
  if (!parsed) return raw;
  return typeof parsed === 'string' ? parsed : parsed.literal;
}

/** Formats a parsed or raw key for `tmux send-keys` (which accepts the same canonical names). */
export function toTmuxKeyName(key: string | TerminalKey): string {
  if (typeof key === 'string') return normalizeTerminalKeyString(key);
  return typeof key === 'string' ? key : key.literal;
}

/** Formats a parsed or raw key for the `riffet-mux` `sendKeys` protocol payload. */
export function toMuxKeyName(key: string | TerminalKey): string {
  if (typeof key === 'string') return normalizeTerminalKeyString(key);
  return typeof key === 'string' ? key : key.literal;
}

/** Normalizes a list of keys into canonical key names for host dispatch. */
export function normalizeTerminalKeys(keys: readonly (string | TerminalKey)[]): string[] {
  return keys.map(key => toMuxKeyName(key));
}
