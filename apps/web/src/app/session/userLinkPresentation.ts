/**
 * Breakpoint and presentation helpers for bare URLs and long unbroken tokens inside user messages
 * (`docs/design/user-message-and-composer.md` §4).
 *
 * All functions are pure and never mutate the underlying source text: copy operations and link
 * `href`s always preserve the original URL verbatim.
 */

/** Minimum length for an unspaced non-URL ASCII token to receive soft break opportunities. */
export const LONG_TOKEN_THRESHOLD = 32;
/** Character threshold above which an unrecognised bare URL collapses to a compact inline pill. */
export const LONG_URL_PILL_THRESHOLD = 72;

/** Characters inside a URL after which a soft line-break (`<wbr>`) is preferred. */
const URL_BREAK_AFTER = new Set(['/', '?', '&', '=', '#', '-', '_']);
/** Characters inside a long identifier/path after which a soft line-break is preferred. */
const TOKEN_BREAK_AFTER = new Set(['/', '_', '-', '.']);

/** RFC 2606 reserved example hosts and local hosts that must never trigger title resolution. */
const RESERVED_OR_LOCAL_HOSTS = new Set([
  'localhost', 'example.com', 'www.example.com', 'example.org', 'www.example.org', 'example.net', 'www.example.net',
]);
const PLACEHOLDER_URL_RE = /[{}\[\]<>]|\.\.\.|…/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export interface BareAutolinkCheckOptions {
  /** True when the Markdown link has an explicit `"title"` attribute (`[x](url "title")`). */
  hasExplicitTitle?: boolean;
  /** True when the link wraps non-text rich nodes (`<code>`, `<img>`, `<strong>`, etc.). */
  hasRichChildren?: boolean;
  /** True when the link carries inline-code styling (``[`url`](url)``). */
  isCodeStyled?: boolean;
}

function normalizeComparableUrl(value: string): string {
  const trimmed = value.trim();
  const withScheme = /^www\./i.test(trimmed) ? `https://${trimmed}` : trimmed;
  return withScheme.replace(/\/+$/, '').toLowerCase();
}

/**
 * Community-standard AST-level guard deciding whether a rendered Markdown `<a>` node is genuinely
 * a bare autolink eligible for title resolution (zero false positives on explicit anchor text,
 * inline code, badges/images, placeholder templates, or local/example URLs).
 */
export function isBareWebAutolink(
  href: string | undefined,
  rawText: string,
  options: BareAutolinkCheckOptions = {},
): boolean {
  if (!href || options.hasExplicitTitle || options.hasRichChildren || options.isCodeStyled) return false;
  const trimmedHref = href.trim();
  const trimmedText = rawText.trim();
  if (!trimmedHref || !trimmedText || trimmedHref.length > 2048) return false;
  if (PLACEHOLDER_URL_RE.test(trimmedHref) || PLACEHOLDER_URL_RE.test(trimmedText)) return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmedHref);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || RESERVED_OR_LOCAL_HOSTS.has(host) || host.endsWith('.local') || host.endsWith('.localhost') || host.endsWith('.example') || host.endsWith('.test') || host.endsWith('.invalid')) {
    return false;
  }
  if (IPV4_RE.test(host) || host.includes(':')) return false;

  // Strict anchor-text equivalence: any human-authored label (`[设计文档](https://...)`) is preserved verbatim.
  if (normalizeComparableUrl(trimmedText) === normalizeComparableUrl(trimmedHref)) return true;
  // Also tolerate `http://` vs `https://` normalisation when remark/GFM auto-prefixed `www.`.
  if (/^www\./i.test(trimmedText) && normalizeComparableUrl(`http://${trimmedText}`) === normalizeComparableUrl(trimmedHref)) return true;
  return false;
}

export type LinkSourceKind =
  | 'lark-doc'
  | 'lark-wiki'
  | 'lark-sheet'
  | 'lark-base'
  | 'lark-board'
  | 'lark-slides'
  | 'lark-minutes'
  | 'lark-drive'
  | 'github-pr'
  | 'github-issue'
  | 'github-commit'
  | 'github-repo'
  | 'linear'
  | 'figma'
  | 'notion'
  | 'web';

export interface LinkPresentation {
  mode: 'inline' | 'pill';
  kind: LinkSourceKind;
  /** Secondary short label (e.g. `owner/repo#42` or `host/…/tail`); for `lark-*`, only the short token suffix. */
  detail: string;
}

/**
 * Splits a URL into segments ending right after semantic separators (`/`, `?`, `&`, `=`, `#`, `-`, `_`)
 * so callers can render `<wbr />` between segments. Joining the returned array reproduces `url` verbatim.
 */
export function splitBreakableUrl(url: string): string[] {
  if (!url) return [];
  const segments: string[] = [];
  let start = 0;
  for (let i = 0; i < url.length; i += 1) {
    const ch = url[i]!;
    // Keep `://` together instead of breaking right after the first `/`.
    if (ch === '/' && url[i - 1] === ':' && url[i + 1] === '/') continue;
    if (URL_BREAK_AFTER.has(ch) && i + 1 < url.length) {
      segments.push(url.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < url.length) segments.push(url.slice(start));
  return segments;
}

export interface PlainTextPiece {
  text: string;
  /** True when `text` is an unbroken ASCII token long enough to deserve soft break hints. */
  breakable: boolean;
}

const LONG_ASCII_TOKEN_RE = /[A-Za-z0-9._:/\\~@#%+=,-]{32,}/g;

/**
 * Splits a plain-text slice (already free of bare URLs and mentions) into ordinary prose and long
 * unbroken ASCII tokens (file paths, commit SHAs, error codes) that should break without leaving
 * ragged empty space on the preceding line.
 */
export function splitLongTokens(text: string): PlainTextPiece[] {
  if (text.length < LONG_TOKEN_THRESHOLD) return [{ text, breakable: false }];
  const pieces: PlainTextPiece[] = [];
  let cursor = 0;
  LONG_ASCII_TOKEN_RE.lastIndex = 0;
  for (let match = LONG_ASCII_TOKEN_RE.exec(text); match; match = LONG_ASCII_TOKEN_RE.exec(text)) {
    const start = match.index;
    const token = match[0];
    if (start > cursor) pieces.push({ text: text.slice(cursor, start), breakable: false });
    pieces.push({ text: token, breakable: true });
    cursor = start + token.length;
  }
  if (!pieces.length) return [{ text, breakable: false }];
  if (cursor < text.length) pieces.push({ text: text.slice(cursor), breakable: false });
  return pieces;
}

/** Splits a long identifier/path at `/`, `_`, `-`, `.` boundaries for `<wbr />` insertion. */
export function splitBreakableToken(token: string): string[] {
  if (!token) return [];
  const segments: string[] = [];
  let start = 0;
  for (let i = 0; i < token.length; i += 1) {
    if (TOKEN_BREAK_AFTER.has(token[i]!) && i + 1 < token.length) {
      segments.push(token.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < token.length) segments.push(token.slice(start));
  return segments;
}

function shortTail(value: string, keep = 8): string {
  const clean = value.replace(/\/+$/, '');
  if (!clean) return '';
  return clean.length <= keep ? clean : `…${clean.slice(-keep)}`;
}

function compactWebUrl(parsed: URL): string {
  const host = parsed.hostname.replace(/^www\./i, '');
  const path = `${parsed.pathname}${parsed.search}${parsed.hash}`.replace(/\/$/, '');
  if (!path || path === '/') return host;
  const parts = parsed.pathname.split('/').filter(Boolean);
  const head = parts[0] ? `/${parts[0]}` : '';
  const tailSource = `${parsed.pathname}${parsed.search}${parsed.hash}`.replace(/\/+$/, '');
  const tail = tailSource.length > 12 ? tailSource.slice(-12) : tailSource;
  if (`${host}${path}`.length <= 44) return `${host}${path}`;
  return head && head.length <= 20 && !tail.startsWith(head)
    ? `${host}${head}/…${tail}`
    : `${host}/…${tail}`;
}

/**
 * Classifies a bare URL into either L1 (ordinary inline link with soft breaks) or L2 (compact
 * semantic inline pill for recognised workplace resources and very long URLs).
 */
export function classifyUserLink(href: string, rawText: string): LinkPresentation {
  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    return { mode: 'inline', kind: 'web', detail: rawText };
  }
  const host = parsed.hostname.toLowerCase();
  const segments = parsed.pathname.split('/').filter(Boolean);

  if (/(?:^|\.)(?:larkoffice\.com|feishu\.cn|larksuite\.com)$/.test(host)) {
    const first = segments[0]?.toLowerCase() ?? '';
    const token = segments[1] ?? '';
    const suffix = token ? shortTail(token, 6) : '';
    if (first === 'docx' || first === 'docs') return { mode: 'pill', kind: 'lark-doc', detail: suffix };
    if (first === 'wiki') return { mode: 'pill', kind: 'lark-wiki', detail: suffix };
    if (first === 'sheets') return { mode: 'pill', kind: 'lark-sheet', detail: suffix };
    if (first === 'base') return { mode: 'pill', kind: 'lark-base', detail: suffix };
    if (first === 'board') return { mode: 'pill', kind: 'lark-board', detail: suffix };
    if (first === 'slides') return { mode: 'pill', kind: 'lark-slides', detail: suffix };
    if (first === 'minutes') return { mode: 'pill', kind: 'lark-minutes', detail: suffix };
    if (first === 'drive' || first === 'file') return { mode: 'pill', kind: 'lark-drive', detail: shortTail(segments[segments.length - 1] ?? '', 6) };
  }

  if (host === 'github.com' && segments.length >= 2) {
    const [owner, repo, section, id] = segments;
    if (section === 'pull' && id && /^\d+$/.test(id)) return { mode: 'pill', kind: 'github-pr', detail: `${owner}/${repo}#${id}` };
    if (section === 'issues' && id && /^\d+$/.test(id)) return { mode: 'pill', kind: 'github-issue', detail: `${owner}/${repo}#${id}` };
    if (section === 'commit' && id) return { mode: 'pill', kind: 'github-commit', detail: `${owner}/${repo}@${id.slice(0, 7)}` };
    if (segments.length >= 4) return { mode: 'pill', kind: 'github-repo', detail: `${owner}/${repo}/${shortTail(segments.slice(3).join('/'), 18)}` };
  }

  if (host === 'linear.app' && segments.length >= 3 && segments[1] === 'issue') {
    return { mode: 'pill', kind: 'linear', detail: segments[2]! };
  }

  if ((host === 'figma.com' || host === 'www.figma.com') && segments.length >= 2) {
    const label = segments[2] ? decodeURIComponent(segments[2]).replace(/-/g, ' ') : shortTail(segments[1]!, 8);
    return { mode: 'pill', kind: 'figma', detail: label.length > 28 ? `${label.slice(0, 27)}…` : label };
  }

  if (host === 'notion.so' || host === 'www.notion.so' || host.endsWith('.notion.site')) {
    const last = segments[segments.length - 1] ?? '';
    if (last) {
      const cleaned = decodeURIComponent(last).replace(/-[0-9a-f]{32}$/i, '').replace(/-/g, ' ').trim();
      const label = cleaned || shortTail(last, 8);
      return { mode: 'pill', kind: 'notion', detail: label.length > 28 ? `${label.slice(0, 27)}…` : label };
    }
  }

  if (rawText.length > LONG_URL_PILL_THRESHOLD) {
    return { mode: 'pill', kind: 'web', detail: compactWebUrl(parsed) };
  }

  return { mode: 'inline', kind: 'web', detail: rawText };
}
