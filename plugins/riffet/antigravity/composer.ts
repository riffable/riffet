import { createHash } from 'node:crypto';
import { samePromptText } from '@contracts';

export const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const opensPrompt = (block: string[] | undefined) => /^\s*>/.test(block?.[0] ?? '');
const indentedRows = (block: string[]) => block.some(line => line.trim()) && block.every(line => !line.trim() || /^\s/.test(line));

/**
 * The text between the composer's borders. While background tasks run, agy draws them as indented rows in another
 * bordered block under the composer (1.5.18). Only that block is skipped: a dialog in its place must not send us
 * up into the transcript, whose blocks can open with an earlier `>` prompt.
 */
export const composerText = (screen: string | undefined): string => {
  const lines = (screen ?? '').split(/\r?\n/);
  // agy draws borders at column zero and indents every continuation of pasted text.
  const borders = lines.flatMap((line, index) => (/^[─━]{8,}[ \t]*$/.test(line) ? [index] : []));
  if (borders.length < 2) return '';
  const blocks = borders.slice(1).map((end, index) => lines.slice(borders[index]! + 1, end));
  const [above, last] = [blocks.at(-2), blocks.at(-1)!];
  const composer = !opensPrompt(last) && opensPrompt(above) && indentedRows(last) ? above! : last;
  return composer.join('\n').replace(/^\s*>\s?/, '');
};

// An empty composer may still show the current mode's grey hint, e.g. "Plan mode: research & plan only (shift+tab to cycle)".
const EMPTY_COMPOSER = /^[─━]{8,}\r?\n[ \t]*>[ \t]*(?:[A-Z][A-Za-z-]* mode: [^\n]* \(shift\+tab to cycle\)[ \t]*)?\r?\n[─━]{8,}[ \t]*$/m;
export const emptyComposer = (screen: string | undefined) => Boolean(screen && EMPTY_COMPOSER.test(screen));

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
