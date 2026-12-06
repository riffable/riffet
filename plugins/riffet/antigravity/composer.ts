import { createHash } from 'node:crypto';
import { samePromptText } from '@contracts';

export const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const opensPrompt = (block: string[] | undefined) => /^\s*>/.test(block?.[0] ?? '');
const indentedRows = (block: string[]) => block.some(line => line.trim()) && block.every(line => !line.trim() || /^\s/.test(line));
const checkboxPrompt = (block: string[] | undefined) => /^\s*>\s*(?:\[[ xX]\]|\d+\.\s)/.test(block?.[0] ?? '');

function composerBounds(screen: string | undefined): { lines: string[]; start: number; end: number; block: string[] } | undefined {
  const lines = (screen ?? '').split(/\r?\n/);
  // agy draws borders at column zero and indents every continuation of pasted text.
  const borders = lines.flatMap((line, index) => (/^[─━]{8,}[ \t]*$/.test(line) ? [index] : []));
  if (borders.length < 2) return undefined;
  const blocks = borders.slice(1).map((end, index) => ({
    start: borders[index]! + 1,
    end,
    lines: lines.slice(borders[index]! + 1, end),
  }));
  const [above, last] = [blocks.at(-2), blocks.at(-1)!];
  const chosen = !opensPrompt(last.lines) && above && opensPrompt(above.lines) && indentedRows(last.lines) ? above : last;
  return { lines, start: chosen.start, end: chosen.end, block: chosen.lines };
}

function composerBlock(screen: string | undefined): string[] | undefined {
  return composerBounds(screen)?.block;
}

/**
 * The text between the composer's borders. While background tasks run, agy draws them as indented rows in another
 * bordered block under the composer (1.5.18). Only that block is skipped: a dialog in its place must not send us
 * up into the transcript, whose blocks can open with an earlier `>` prompt.
 */
export const composerText = (screen: string | undefined): string => {
  const block = composerBlock(screen);
  return block ? block.join('\n').replace(/^\s*>\s?/, '') : '';
};

// An empty composer may still show the current mode's grey hint, e.g. "Plan mode: research & plan only (shift+tab to cycle)".
const EMPTY_COMPOSER = /^[─━]{8,}\r?\n[ \t]*>[ \t]*(?:[A-Z][A-Za-z-]* mode: [^\n]* \(shift\+tab to cycle\)[ \t]*)?\r?\n[─━]{8,}[ \t]*$/m;
export const emptyComposer = (screen: string | undefined) => Boolean(screen && EMPTY_COMPOSER.test(screen));

/**
 * Whether a numbered choice sits under the last border. agy (1.5.23) draws a confirmation (`Run this command?`,
 * `> 1. Yes, run command`) below the echo of the message it just took, and that echo, between the two borders above,
 * reads as our prompt in the composer: an Enter there picks option 1.
 */
export function choiceOpen(screen: string): boolean {
  const lines = screen.split(/\r?\n/);
  let last = -1;
  lines.forEach((line, index) => { if (/^[─━]{8,}[ \t]*$/.test(line)) last = index; });
  return last >= 0 && lines.slice(last + 1).some(line => /^\s*>\s*\d+\.\s+\S/.test(line));
}

/** Whether `screen` shows agy's editable prompt box (not onboarding, menu selection, or a numbered confirmation). */
export function editableComposer(screen: string | undefined): boolean {
  if (!screen || onboardingScreen(screen) || choiceOpen(screen)) return false;
  const bounds = composerBounds(screen);
  if (!bounds || !opensPrompt(bounds.block) || checkboxPrompt(bounds.block)) return false;
  const outside = [...bounds.lines.slice(0, bounds.start), ...bounds.lines.slice(bounds.end)].join('\n');
  return !/↑\/↓|\benter Confirm\b|\benter Toggle\b/i.test(outside);
}

export interface WipeComposerControl {
  screen(): Promise<string | undefined>;
  keys(keys: string[]): Promise<void>;
}

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const MAX_WIPE_ROUNDS = 20;
const WIPE_KEY_PAUSE_MS = 40;

/**
 * Clears unsubmitted input from agy's composer under an existing interaction lock. Never sends Ctrl-C (twice quits
 * agy 1.5.18); uses separate `C-u` -> `C-k` -> `BSpace` rounds and stops if `emptyComposer(screen)` is reached,
 * a modal replaces the composer, or `abortCheck` reports activity.
 */
export async function wipeComposer(
  control: WipeComposerControl,
  abortCheck?: () => Promise<boolean> | boolean,
): Promise<{ cleared: boolean; aborted: boolean; screen: string | undefined }> {
  let screen = await control.screen().catch(() => undefined);
  let stalled = 0;
  for (let round = 0; round < MAX_WIPE_ROUNDS; round++) {
    if (abortCheck && (await abortCheck())) return { cleared: false, aborted: true, screen };
    if (emptyComposer(screen)) return { cleared: true, aborted: false, screen };
    if (!editableComposer(screen)) return { cleared: false, aborted: false, screen };
    const before = screen;
    await control.keys(['C-u']);
    await pause(WIPE_KEY_PAUSE_MS);
    await control.keys(['C-k']);
    await pause(WIPE_KEY_PAUSE_MS);
    screen = await control.screen().catch(() => undefined);
    if (abortCheck && (await abortCheck())) return { cleared: false, aborted: true, screen };
    if (emptyComposer(screen)) return { cleared: true, aborted: false, screen };
    if (!editableComposer(screen)) return { cleared: false, aborted: false, screen };
    await control.keys(['BSpace']);
    await pause(WIPE_KEY_PAUSE_MS);
    screen = await control.screen().catch(() => undefined);
    if (abortCheck && (await abortCheck())) return { cleared: false, aborted: true, screen };
    if (emptyComposer(screen)) return { cleared: true, aborted: false, screen };
    if (screen === before) {
      if (++stalled >= 2) return { cleared: false, aborted: false, screen };
    } else {
      stalled = 0;
    }
  }
  return { cleared: emptyComposer(screen), aborted: false, screen };
}

/** agy 1.5.18 shows these before starting its local protocol. The footer can be below a short viewport. */
export function onboardingScreen(screen: string | undefined): boolean {
  if (!screen) return false;
  const theme = /^Welcome to Antigravity CLI![ \t\r]*$/m.test(screen) && /^Choose your color scheme:/m.test(screen)
    && /^[ \t]+(?:>[ \t]+)?terminal[ \t]*(?:│|\r?$)/m.test(screen);
  const terms = /^Terms of Service & Data Use[ \t\r]*$/m.test(screen)
    && /^[ \t]+(?:> )?\[[ x]\] Yes, I agree to help improve Antigravity CLI\b/m.test(screen);
  return theme || terms;
}

const compact = (value: string) => value.replace(/\s/g, '');

/**
 * Whether the composer holds `text`. agy collapses a multi-line or long paste into one
 * `[Pasted text #N +L lines]` / `[Pasted text #N C chars]` chip (1.5.7); its USER_INPUT record
 * still carries the full text, which `receipts` matches afterwards.
 */
export const composerHolds = (composer: string, text: string): boolean => {
  if (compact(composer).includes(compact(text))) return true;
  const lines = text.split(/\r?\n/).length;
  const sizes = [text.length, [...text].length];
  return [...composer.matchAll(/\[Pasted text #\d+ (?:\+(\d+) lines?|(\d+) chars?)\]/g)].some(match =>
    match[1] ? [lines, lines - 1].includes(Number(match[1])) : sizes.includes(Number(match[2])),
  );
};

/**
 * Whether a USER_INPUT body is the text Riffet typed. In plan mode agy records it as `/plan <text>` (1.5.7);
 * Riffet itself never sends a leading slash command (`send` refuses one), so that prefix is agy's own.
 */
export const sameInput = (body: unknown, rendered: string | undefined): boolean => {
  if (typeof body !== 'string' || rendered === undefined) return false;
  if (samePromptText(rendered, body)) return true;
  const prefix = /^\/[a-z][a-z-]* /.exec(body);
  return Boolean(prefix && samePromptText(rendered, body.slice(prefix[0].length)));
};
