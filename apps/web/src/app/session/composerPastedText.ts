/**
 * Long-paste text card model for Composer (`docs/design/user-message-and-composer.md` §5.3).
 *
 * When a user pastes a large block of plain text (logs, stack traces, JSON, long docs) outside
 * fullscreen editing, Composer captures it as a structured card instead of flooding the draft box.
 * Submitting concatenates the original text verbatim so every backend and every client receives
 * exact plain text without protocol changes.
 */

export const PASTE_CARD_MIN_LINES = 12;
export const PASTE_CARD_MIN_CHARS = 600;

export interface PastedTextCard {
  id: string;
  text: string;
  title: string;
  lines: number;
  bytes: number;
}

export function countLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') count += 1;
  }
  return count;
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** First non-empty trimmed line of pasted text, capped for card display. */
export function pastedTextTitle(text: string): string {
  const first = text
    .split('\n')
    .map(line => line.trim())
    .find(Boolean);
  if (!first) return '';
  return first.length > 48 ? `${first.slice(0, 47)}…` : first;
}

/** True when a plain-text paste in the standard (non-fullscreen) composer should collapse into a card. */
export function shouldCollapsePasteToCard(text: string, options: { fullscreen: boolean }): boolean {
  if (options.fullscreen) return false;
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return false;
  return normalized.length >= PASTE_CARD_MIN_CHARS || countLines(normalized) >= PASTE_CARD_MIN_LINES;
}

let nextPasteId = 0;

export function createPastedTextCard(rawText: string, id?: string): PastedTextCard {
  const text = rawText.replace(/\r\n?/g, '\n');
  return {
    id: id ?? `paste-${Date.now()}-${++nextPasteId}`,
    text,
    title: pastedTextTitle(text),
    lines: countLines(text),
    bytes: utf8Bytes(text),
  };
}

export function updatePastedTextCard(card: PastedTextCard, rawText: string): PastedTextCard {
  const text = rawText.replace(/\r\n?/g, '\n');
  return {
    ...card,
    text,
    title: pastedTextTitle(text),
    lines: countLines(text),
    bytes: utf8Bytes(text),
  };
}

/** Joins pasted text cards with the typed prompt body in reading order for submission. */
export function joinPastedTextCards(cards: readonly PastedTextCard[], body: string): string {
  if (!cards.length) return body;
  const blocks = cards.map(card => card.text.trimEnd()).filter(Boolean);
  const trimmedBody = body.trim();
  if (!blocks.length) return body;
  if (!trimmedBody) return blocks.join('\n\n');
  return `${trimmedBody}\n\n${blocks.join('\n\n')}`;
}
