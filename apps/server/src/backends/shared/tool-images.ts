import { isAbsolute } from 'node:path';

export * from '../../../../../packages/plugin-api/src/kit/tool-images.js';

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const parseSavedScreenshot = (text: string): string | undefined => {
  try {
    const value = record(JSON.parse(text))?.screenshot;
    return typeof value === 'string' && isAbsolute(value) && !/[\r\n]/.test(value) ? value : undefined;
  } catch { return undefined; }
};

/** The absolute `screenshot` path in a `browser_screenshot` result's JSON text (single or multi-line), if it named one. */
export function savedScreenshot(text: string): string | undefined {
  const direct = parseSavedScreenshot(text);
  if (direct) return direct;
  if (!text.includes('\n')) return undefined;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    const found = parseSavedScreenshot(trimmed);
    if (found) return found;
  }
  return undefined;
}

/** Extracts `screenshot` from individual `text` blocks so trailing CLI image-source notices do not break JSON parsing. */
export function savedScreenshotFromBlocks(blocks: readonly Record<string, unknown>[]): string | undefined {
  for (const block of blocks) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    const found = parseSavedScreenshot(block.text);
    if (found) return found;
  }
  return undefined;
}
