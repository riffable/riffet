// Keep secrets out of the per-tab logs, before the MCP response is assembled.
import { realpath, stat, readFile } from 'node:fs/promises';
import { SourceMap } from 'node:module';
import { basename, resolve } from 'node:path';
import { BROWSER_PLUGIN_BUDGET as budget } from '@contracts';
import type { AgentToolContext, PluginHost } from '@riffet/plugin-api';
import { isWithin, redactProviderError, redactSensitiveText } from '@riffet/plugin-api/kit';

const secret = /password|passwd|token|credential|auth|secret|cookie|session|signature|csrf|xsrf|(?:api|access|private)[_-]?key|^(?:key|sid|jwt|sig|ticket|otp|pin)$/i;

export function diagnosticText(text: string): string {
  return redactSensitiveText(redactProviderError(text.slice(0, budget.diagnosticChars))
    .replace(/(\b(?:set-cookie|cookie|signature|sessionid)["']?\s*[:=][ \t]*)[^\r\n]*/gi, '$1[redacted]'));
}

export function diagnosticUrl(text: string): string {
  if (text === 'about:blank') return text;
  const url = URL.parse(text);
  if (url && !['http:', 'https:', 'file:', 'webpack:'].includes(url.protocol)) return url.protocol;
  // Even nonstandard and encoded parameter names may contain credentials. Keep only the route.
  return diagnosticText(url ? `${url.protocol}//${url.host}${url.pathname}` : text.split(/[?#]/, 1)[0]!).slice(0, budget.urlChars);
}

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  let left = budget.diagnosticChars;
  for (const [key, value] of Object.entries(headers)) {
    if (left <= key.length) break;
    const safe = secret.test(key) ? '[redacted]' : /^(?:location|referer|origin|content-location)$/i.test(key) ? diagnosticUrl(value) : diagnosticText(value);
    out[key] = safe.slice(0, left - key.length);
    left -= key.length + out[key]!.length;
  }
  return out;
}

/** Parse before clipping so a partially rendered secret or nested credential object never bypasses key checks. */
export function bodyPreview(text: string, type: string): string {
  if (/json/i.test(type)) {
    try {
      return JSON.stringify(JSON.parse(text), (key, value: unknown) => {
        if (secret.test(key)) return '[redacted]';
        if (typeof value !== 'string') return value;
        return /^https?:\/\//i.test(value) ? diagnosticUrl(value) : diagnosticText(value);
      }).slice(0, budget.diagnosticChars);
    } catch { return '[unavailable]'; }
  }
  if (/x-www-form-urlencoded/i.test(type)) {
    const form = new URLSearchParams(text);
    return JSON.stringify([...form].map(([key, value]) => [key, secret.test(key) ? '[redacted]' : diagnosticText(value)])).slice(0, budget.diagnosticChars);
  }
  return diagnosticText(text);
}

export interface Position { url: string; line: number; column: number }
export type MapFrame = (frame: Position) => Position | undefined;

/** Only open a map explicitly named by the caller. Never fetch a URL or open a path supplied by page script. */
export async function projectMap(raw: unknown, context: AgentToolContext, error: PluginHost['error']): Promise<MapFrame | undefined> {
  if (raw === undefined) return;
  if (!context.projectPath || typeof raw !== 'string' || !raw.endsWith('.map')) throw error('INVALID_ARGUMENT', 'sourceMap must be a .map file in the project');
  try {
    const root = await realpath(context.projectPath);
    const file = await realpath(resolve(root, raw));
    if (!isWithin(root, file) || !file.endsWith('.map')) throw new Error();
    const info = await stat(file);
    if (!info.isFile() || info.size > budget.sourceMapBytes) throw new Error();
    const payload = JSON.parse(await readFile(file, { encoding: 'utf8', signal: context.signal }));
    if (payload.version !== 3 || !Array.isArray(payload.sources) || typeof payload.mappings !== 'string') throw new Error();
    const script = basename(payload.file || file.slice(0, -4));
    const map = new SourceMap(payload);
    return ({ url, line, column }) => {
      if (basename(url) !== script) return;
      const original = map.findOrigin(line, column);
      if ('fileName' in original && original.fileName) {
        return { url: diagnosticUrl(original.fileName), line: original.lineNumber, column: original.columnNumber };
      }
    };
  } catch {
    throw error('INVALID_ARGUMENT', `Unreadable project source map (v3, max ${budget.sourceMapBytes} bytes)`);
  }
}

/** Chromium V8 stacks have one-based line and column numbers. Preserve unmapped frames. */
export function mapStack(stack: string, map?: MapFrame): string {
  return stack.replace(/((?:https?|file):\/\/[^\s)]+):(\d+):(\d+)/g, (_, location: string, line: string, column: string) => {
    const url = diagnosticUrl(location);
    const mapped = map?.({ url, line: Number(line), column: Number(column) });
    return mapped ? `${mapped.url}:${mapped.line}:${mapped.column}` : `${url}:${line}:${column}`;
  }).slice(0, budget.diagnosticChars);
}
