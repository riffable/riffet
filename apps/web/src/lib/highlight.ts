import { TEXT_CACHE_BYTES } from '@contracts';
import type { ThemedToken } from 'shiki/core';
import { boundedCache } from './bounded-cache';
import { registerBounded } from './cache-registry';

/** Language names, keyed by lower-cased file extension. */
const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'markup',
  htm: 'markup',
  xml: 'markup',
  svg: 'markup',
  vue: 'markup',
  svelte: 'markup',
  sql: 'sql',
  md: 'markdown',
  markdown: 'markdown',
  mdown: 'markdown',
  mkd: 'markdown',
  mdx: 'markdown',
  mdc: 'markdown',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  rb: 'ruby',
  php: 'php',
  cs: 'csharp',
};

/**
 * Language names an assistant may write in a fence info string, keyed by what they write.
 *
 * Deliberately separate from `LANGUAGE_BY_EXTENSION`: a fence says `ts`/`sh`/`yml`, a path says
 * `.ts`/`.sh`/`.yml`, and the two vocabularies only mostly overlap. Fence info strings are
 * assistant-authored and resolved against the table's own keys.
 */
const LANGUAGE_BY_FENCE: Record<string, string> = {
  ts: 'typescript', typescript: 'typescript',
  tsx: 'tsx',
  js: 'javascript', javascript: 'javascript', mjs: 'javascript', cjs: 'javascript',
  jsx: 'jsx',
  json: 'json', jsonc: 'json', json5: 'json5',
  yml: 'yaml', yaml: 'yaml',
  toml: 'toml',
  ini: 'ini', cfg: 'ini', conf: 'ini', properties: 'ini', env: 'ini',
  sh: 'bash', bash: 'bash', zsh: 'bash', shell: 'bash', console: 'bash', shellscript: 'bash',
  ps1: 'powershell', powershell: 'powershell',
  py: 'python', python: 'python', python3: 'python',
  go: 'go', golang: 'go',
  rs: 'rust', rust: 'rust',
  java: 'java',
  kt: 'kotlin', kts: 'kotlin', kotlin: 'kotlin',
  swift: 'swift',
  c: 'c', h: 'c',
  cc: 'cpp', cpp: 'cpp', 'c++': 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp',
  cs: 'csharp', csharp: 'csharp', 'c#': 'csharp',
  rb: 'ruby', ruby: 'ruby',
  php: 'php',
  dart: 'dart',
  scala: 'scala',
  lua: 'lua',
  r: 'r',
  pl: 'perl', perl: 'perl',
  m: 'objectivec', mm: 'objectivec', objc: 'objectivec', objectivec: 'objectivec',
  ex: 'elixir', exs: 'elixir', elixir: 'elixir',
  erl: 'erlang', erlang: 'erlang',
  hs: 'haskell', haskell: 'haskell',
  clj: 'clojure', cljs: 'clojure', clojure: 'clojure',
  graphql: 'graphql', gql: 'graphql',
  proto: 'protobuf', protobuf: 'protobuf',
  dockerfile: 'docker', docker: 'docker',
  makefile: 'makefile', make: 'makefile', mk: 'makefile',
  hcl: 'hcl', terraform: 'hcl',
  nginx: 'nginx', apache: 'apacheconf', apacheconf: 'apacheconf',
  diff: 'diff', patch: 'diff',
  regex: 'regex', regexp: 'regex',
  html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup', vue: 'markup', svelte: 'markup',
  css: 'css', scss: 'scss', less: 'less',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown', mdc: 'markdown',
  sql: 'sql',
};

/**
 * Resolve a language name from a file path. Extension-based, pure, and
 * free of any dynamic import so it is safe to unit-test in a Node environment.
 */
export function languageForPath(path: string): string | undefined {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return undefined;
  const extension = base.slice(dot + 1).toLowerCase();
  return Object.hasOwn(LANGUAGE_BY_EXTENSION, extension) ? LANGUAGE_BY_EXTENSION[extension] : undefined;
}

/**
 * Resolve the language for a fence info string (` ```ts title="a.ts" `, ` ```bash`).
 *
 * Only the first token is a language — everything after it belongs to a code-block title some
 * other renderer understands — and an unknown token resolves to nothing, which is how a fence
 * marked ```` ```text ```` or ```` ```output ```` keeps its plain-text rendering.
 */
export function languageForFence(info: string): string | undefined {
  const token = info.trim().toLowerCase().split(/[\s:,]/, 1)[0];
  return token && Object.hasOwn(LANGUAGE_BY_FENCE, token) ? LANGUAGE_BY_FENCE[token] : undefined;
}

// The existing token selectors also let the paper and ink share cards override code colors.
const TOKEN_CLASS: ReadonlyMap<string, string> = new Map([
  ['attribute', 'attr-name'], ['declaration', 'function'], ['type', 'class-name'],
]);
const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function tokenHtml(token: ThemedToken): string {
  const text = token.content.replace(/[&<>"']/g, (character) => ENTITIES[character]!);
  const role = /^var\(--code-([a-z]+)\)$/.exec(token.color ?? '')?.[1];
  if (!role || role === 'fg') return text;
  if (role === 'heading' || role === 'link') return `<span style="color:var(--code-${role})">${text}</span>`;
  const italic = role !== 'comment' && Boolean((token.fontStyle ?? 0) & 1);
  return `<span class="token ${TOKEN_CLASS.get(role) ?? role}${italic ? ' italic' : ''}">${text}</span>`;
}

/** Highlight a whole source so multi-line tokens keep their style, then render each line independently. */
export async function highlightLines(code: string, language: string | undefined): Promise<string[] | undefined> {
  if (!language) return undefined;
  try {
    // Only the first highlight pays for Shiki and the JavaScript regex engine.
    const { CODE_THEME, loadCodeHighlighter } = await import('./shiki-shared');
    const highlighter = await loadCodeHighlighter(language);
    if (!highlighter) return undefined;
    const lines = highlighter.codeToTokensBase(code, { lang: language, theme: CODE_THEME });
    // Shiki omits line endings from its tokens. Keep the CR of CRLF as in a split on LF.
    const endings = code.includes('\r\n') ? code.match(/\r?\n/g) : null;
    return lines.map((line, index) => line.map(tokenHtml).join('') + (endings?.[index] === '\r\n' ? '\r' : ''));
  } catch {
    return undefined;
  }
}

/** Longest fence highlighted on the main thread. Longer blocks stay plain monospace. */
const HIGHLIGHT_MAX_CHARS = 100_000;

/** Highlight a whole block as inner HTML, with `undefined` for the plain-text fallback. */
export async function highlightCode(code: string, language: string | undefined): Promise<string | undefined> {
  if (!language || code.length > HIGHLIGHT_MAX_CHARS) return undefined;
  const cached = cachedHighlight(code, language);
  if (cached !== undefined) return cached;
  const lines = await highlightLines(code, language);
  if (!lines) return undefined;
  const html = lines.join('\n');
  const key = `${language}\u0000${code}`;
  if (!codeCache.has(key)) codeCache.set(key, html);
  return html;
}

/**
 * Highlighted blocks by `language\0code`. A transcript row the window unmounts and mounts again
 * builds a new fence, and without this it would tokenize from scratch behind a plain-text frame.
 * Bounded by count and by total length, the HTML being several times the size of its source; only
 * successes are kept, so a grammar that failed to load is tried again.
 */
/** A quarter of the web's text-cache budget; weight counts string length, two bytes each at worst. */
const CODE_CACHE_BYTES = TEXT_CACHE_BYTES.web / 4 / 2;
const codeCache = boundedCache<string, string>({ limit: 256, maxWeight: CODE_CACHE_BYTES, weigh: (key, html) => key.length + html.length });
registerBounded('highlighted-code', codeCache, 256, CODE_CACHE_BYTES);

/** What `highlightCode` already produced for this exact text, synchronously, so a fence can paint it on mount. */
export function cachedHighlight(code: string, language: string | undefined): string | undefined {
  return language ? codeCache.get(`${language}\u0000${code}`) : undefined;
}
