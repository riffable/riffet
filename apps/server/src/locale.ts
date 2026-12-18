import type { IncomingHttpHeaders } from 'node:http';
import { CLIENT_LOCALE_HEADER, type AppLocale, type PromptLanguage } from '../../../packages/contracts/src/index.js';

const CJK_TEST_RE = /[㐀-䶿一-鿿豈-﫿]/;
const CJK_COUNT_RE = /[㐀-䶿一-鿿豈-﫿]/g;
const LATIN_RE = /[A-Za-z]/g;
const FENCED_CODE_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`[^`\n]*`/g;
const URL_RE = /https?:\/\/\S+/gi;
const SLASH_COMMAND_RE = /^\/\S+\s*/;

/**
 * Normalizes any BCP-47 / client locale tag into one of Riffet's supported UI locales:
 * `zh*` -> `'zh-Hans'`, `en*` -> `'en'`, anything else -> `undefined`.
 */
export function normalizeAppLocale(raw: string | undefined | null): AppLocale | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const primary = trimmed.toLowerCase().split(/[-_]/)[0];
  if (primary === 'zh') return 'zh-Hans';
  if (primary === 'en') return 'en';
  return undefined;
}

/**
 * Parses an HTTP `Accept-Language` header respecting `q=` weights and declaration order on ties,
 * returning the highest-priority supported UI locale (`'zh-Hans'` or `'en'`).
 */
export function parseAcceptLanguage(header: string | undefined): AppLocale | undefined {
  if (typeof header !== 'string' || !header.trim()) return undefined;
  const candidates: Array<{ tag: string; q: number; order: number }> = [];
  const parts = header.split(',');
  for (let index = 0; index < parts.length; index++) {
    const raw = parts[index]!.trim();
    if (!raw) continue;
    const segments = raw.split(';');
    const tag = segments[0]!.trim();
    if (!tag || tag === '*') continue;
    let q = 1;
    let validQ = true;
    for (const param of segments.slice(1)) {
      const [key, value] = param.split('=').map(part => part.trim());
      if (key?.toLowerCase() === 'q') {
        const parsed = Number(value);
        if (value === '' || !Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          validQ = false;
          break;
        }
        q = parsed;
      }
    }
    if (!validQ || q === 0) continue;
    candidates.push({ tag, q, order: index });
  }
  candidates.sort((left, right) => right.q - left.q || left.order - right.order);
  for (const candidate of candidates) {
    const locale = normalizeAppLocale(candidate.tag);
    if (locale) return locale;
  }
  return undefined;
}

function headerValue(headers: IncomingHttpHeaders | undefined, name: string): string | undefined {
  const raw = headers?.[name];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === 'string' ? raw : undefined;
}

/**
 * Resolves the UI locale of an HTTP request: prefers explicit `x-riffet-locale`, falling back to
 * `accept-language`. Returns `undefined` when neither carries a supported locale.
 */
export function requestLocale(headers: IncomingHttpHeaders | undefined): AppLocale | undefined {
  return normalizeAppLocale(headerValue(headers, CLIENT_LOCALE_HEADER))
    ?? parseAcceptLanguage(headerValue(headers, 'accept-language'));
}

/** Converts an `AppLocale` or `PromptLanguage` into `'zh' | 'en'`. */
export function toPromptLanguage(locale: AppLocale | PromptLanguage | undefined): PromptLanguage | undefined {
  if (locale === 'zh' || locale === 'zh-Hans') return 'zh';
  if (locale === 'en') return 'en';
  return undefined;
}

function stripNonProse(text: string): string {
  return text
    .replace(FENCED_CODE_RE, ' ')
    .replace(INLINE_CODE_RE, ' ')
    .replace(URL_RE, ' ')
    .replace(SLASH_COMMAND_RE, ' ')
    .trim();
}

/**
 * Detects natural language from message/task prose:
 * - contains CJK characters outside code/URLs -> `'zh'`
 * - contains enough Latin letters (>= 3) and no CJK -> `'en'`
 * - empty, numbers, or pure code/URLs -> `undefined`
 */
export function detectTextLanguage(text: string | undefined): PromptLanguage | undefined {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const prose = stripNonProse(text);
  if (!prose) return undefined;
  if (CJK_TEST_RE.test(prose)) return 'zh';
  const latinCount = prose.match(LATIN_RE)?.length ?? 0;
  return latinCount >= 3 ? 'en' : undefined;
}

/**
 * Resolves prompt/UI response language for UI-triggered actions and configuration endpoints
 * without natural-language text input: `headers -> ownerLocale -> fallback`.
 */
export function requestPromptLanguage(
  headers?: IncomingHttpHeaders,
  ownerLocale?: string,
  fallback: PromptLanguage = 'en',
): PromptLanguage {
  return toPromptLanguage(requestLocale(headers))
    ?? toPromptLanguage(normalizeAppLocale(ownerLocale))
    ?? fallback;
}

/**
 * Resolves prompt language for text-bearing tasks, briefs, and background runs:
 * - When `text` carries no clear prose signal (empty, pure code, numbers): `headers -> ownerLocale -> fallback`.
 * - When `text` carries a clear prose signal without request headers (unattended/background): `text -> ownerLocale -> fallback`.
 * - When both request headers and `text` carry a signal: `text` wins, except when an English-UI request
 *   wraps a short quoted Chinese error/term inside predominantly English prose (`latin >= 12 && latin >= cjk * 3`),
 *   in which case the English UI header stays in effect.
 */
export function resolvePromptLanguage(opts: {
  headers?: IncomingHttpHeaders;
  text?: string;
  ownerLocale?: string;
  fallback?: PromptLanguage;
}): PromptLanguage {
  const headerLang = toPromptLanguage(requestLocale(opts.headers));
  const ownerLang = toPromptLanguage(normalizeAppLocale(opts.ownerLocale));
  const fallback = opts.fallback ?? 'en';
  const textLang = detectTextLanguage(opts.text);
  if (!textLang) return headerLang ?? ownerLang ?? fallback;
  if (headerLang === 'en' && textLang === 'zh' && opts.text) {
    const prose = stripNonProse(opts.text);
    const cjkCount = prose.match(CJK_COUNT_RE)?.length ?? 0;
    const latinCount = prose.match(LATIN_RE)?.length ?? 0;
    if (latinCount >= 12 && latinCount >= cjkCount * 3) return 'en';
  }
  return textLang;
}
