import { randomBytes } from 'node:crypto';

/**
 * Zero-latency bucketed frame padding for interactive remote terminal WebSocket JSON messages.
 *
 * Keystrokes are never batched or delayed; instead, each JSON frame is padded immediately with a
 * random base64url `_pad` field so its UTF-8 wire length lands on a fixed bucket boundary, masking
 * single-character input lengths without adding any interactive latency.
 */
export const DEFAULT_SHELL_PADDING_BUCKETS = [64, 128, 256, 512, 1024] as const;

function randomBase64Url(length: number): string {
  if (length <= 0) return '';
  // Each 3 random bytes encode to 4 base64url ASCII characters.
  const bytes = Math.ceil((length * 3) / 4);
  return randomBytes(bytes).toString('base64url').slice(0, length);
}

/**
 * Serializes `msg` to JSON and adds a random `_pad` field so the UTF-8 byte length matches the next
 * bucket in `buckets` (default `[64, 128, 256, 512, 1024]`). Messages larger than the largest
 * bucket are serialized without padding.
 */
export function padShellMessage(
  msg: Record<string, unknown>,
  buckets: readonly number[] = DEFAULT_SHELL_PADDING_BUCKETS,
): string {
  const clean: Record<string, unknown> = { ...msg };
  delete clean._pad;

  const base = JSON.stringify(clean);
  const sorted: readonly number[] = buckets === DEFAULT_SHELL_PADDING_BUCKETS
    ? DEFAULT_SHELL_PADDING_BUCKETS
    : [...buckets].filter(size => Number.isInteger(size) && size > 0).sort((a, b) => a - b);

  if (!sorted.length) return base;

  const baseBytes = Buffer.byteLength(base, 'utf8');
  if (baseBytes > sorted[sorted.length - 1]!) return base;
  if (sorted.includes(baseBytes)) return base;

  const withEmptyPad = JSON.stringify({ ...clean, _pad: '' });
  const emptyBytes = Buffer.byteLength(withEmptyPad, 'utf8');
  const target = sorted.find(size => size >= emptyBytes);
  if (target === undefined) return base;

  const padLen = target - emptyBytes;
  return JSON.stringify({ ...clean, _pad: randomBase64Url(padLen) });
}

/**
 * Parses a remote shell WebSocket JSON frame and strips `_pad`. Returns `undefined` for malformed
 * or non-object payloads without throwing.
 */
export function parseShellMessage(raw: string | Buffer): Record<string, unknown> | undefined {
  try {
    const text = typeof raw === 'string' ? raw : raw.toString('utf8');
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const result = { ...(parsed as Record<string, unknown>) };
    delete result._pad;
    return result;
  } catch {
    return undefined;
  }
}
