import type { TextParams } from '@riffet/contracts';
import { redactProviderError } from './gateway.js';

// Shared by the host and the browser outbox. Keep this module independent of the filesystem.
export const REDACTED = '[REDACTED]';
export const SECRET_KEY = /(?:secret|token|password|passwd|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key)/i;

export function redactSensitiveText(content: string): string {
  if (hasUnsupportedConfigSecrets(content)) return '[REDACTED: multiline credentials require the native editor]';
  return content
    .replace(/((?:["'][^"']*(?:secret|token|password|passwd|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key)[^"']*["']|(?:secret|token|password|passwd|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key))\s*[:=]\s*)(["'])(.*?)(\2)/gi, `$1$2${REDACTED}$4`)
    .replace(/((?:["'][^"']*(?:secret|token|password|passwd|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key)[^"']*["']|(?:secret|token|password|passwd|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key))\s*[:=][ \t]*)([^\s,"';}][^\s,;}]*)/gi, `$1${REDACTED}`)
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, `$1${REDACTED}`)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g, REDACTED);
}

/** Raw formats cannot safely round-trip multiline secret values without a native parser. */
export function hasUnsupportedConfigSecrets(content: string): boolean {
  try { JSON.parse(content); return false; } catch { /* JSON uses the recursive projection. */ }
  if (/-----BEGIN[^\r\n]*PRIVATE KEY-----/.test(content)) return true;
  return content.split(/\r?\n/).some(line => {
    const field = line.match(/^\s*(?:-\s*)?([\w.\-"']+)\s*[:=][ \t]*(.*)$/);
    if (!field || !SECRET_KEY.test(field[1])) return false;
    const value = field[2].trim();
    if (!value || /^(?:[|>][+\-\d]*\s*(?:#.*)?$|"""|'''|\[|\{)/.test(value)) return true;
    if (value.startsWith('"')) return !/^"(?:[^"\\]|\\.)*"/.test(value);
    if (value.startsWith("'")) return !/^'[^']*'/.test(value);
    return /\s/.test(value.split(/\s+#/)[0].trim());
  });
}

export function safeDiagnostic(text: string, limit = 1000): string {
  // Headers can contain several credentials separated by semicolons. Drop the full value.
  const stripped = text.replace(/(\b(?:set-cookie|cookie|signature)["']?\s*[:=][ \t]*)[^\r\n]*/gi, '$1[REDACTED]');
  return redactSensitiveText(redactProviderError(stripped)).slice(0, limit);
}

/** Plugin-supplied values cross IPC and can be interpolated in client text or persisted in a Run. */
export function safeErrorParams(input: unknown, redact?: (text: string) => string): TextParams | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const params: Array<[string, string | number]> = [];
  for (const key of Object.keys(input)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) || Object.hasOwn(Object.prototype, key) || SECRET_KEY.test(key) || /cookie|signature/i.test(key)) continue;
    const value: unknown = Object.getOwnPropertyDescriptor(input, key)?.value;
    if (typeof value === 'string') params.push([key, safeDiagnostic(redact?.(value) ?? value)]);
    else if (typeof value === 'number' && Number.isFinite(value)) params.push([key, value]);
    if (params.length === 16) break;
  }
  return params.length ? Object.fromEntries(params) : undefined;
}
