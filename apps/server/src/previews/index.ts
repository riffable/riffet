import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_DIAGRAM_LANGUAGES } from '../../../../packages/contracts/src/plugins.js';
import { FILE_BUDGET, SERVER_RESOURCE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { RegisteredServerCache } from '../memory/cache-registry.js';
import type { ServerResourcePolicy } from '../memory/resource-policy.js';
import type { DiagramAssets } from '../diagram-assets.js';
import { AppError } from '../errors.js';
import { browserScript, mathStyles } from './browser-assets.js';
import { contentPreviewPage } from './content.js';
import { escapeHtml, inlineScript, previewDocument, previewTheme, scriptHash, scriptJson, type PreviewTheme, type PreviewQuery } from './document.js';
import { decodePreviewText, diagramLanguage, downloadOnlyPreview, extensionOf, MAX_PREVIEW_FILE_BYTES, previewKind, type PreviewKind } from './formats.js';

type Parsed = { body: string; styles?: string; scripts?: string[]; asset?: 'structured'; data?: unknown; images?: { token: string; sources: string[] }[] };
type Input = { data: Uint8Array; name: string; kind: PreviewKind; theme: PreviewTheme; databasePath?: string };
const MAX_QUEUED = 8;
let previewLimits: ServerResourcePolicy['preview'] = {
  maxConcurrent: SERVER_RESOURCE_BUDGET.ample.previewMaxConcurrent,
  workerHeapMb: SERVER_RESOURCE_BUDGET.ample.previewWorkerHeapMb,
  cacheEntries: SERVER_RESOURCE_BUDGET.ample.previewCacheEntries,
  cacheBytes: SERVER_RESOURCE_BUDGET.ample.previewCacheBytes,
};
let active = 0;
const waiting: (() => void)[] = [];

/** Applies host-tier and profile preview concurrency, worker heap, and page cache limits. */
export function configurePreviews(limits: Partial<ServerResourcePolicy['preview']>): void {
  previewLimits = {
    maxConcurrent: Math.max(1, Math.floor(limits.maxConcurrent ?? previewLimits.maxConcurrent)),
    workerHeapMb: Math.max(64, Math.floor(limits.workerHeapMb ?? previewLimits.workerHeapMb)),
    cacheEntries: Math.max(1, Math.floor(limits.cacheEntries ?? previewLimits.cacheEntries)),
    cacheBytes: Math.max(0, Math.floor(limits.cacheBytes ?? previewLimits.cacheBytes)),
  };
  enforcePreviewCacheBudget();
}

/** Read-only permission flags for the built database preview worker: blocks fs writes, child processes, workers, addons and WASI. */
function databasePermissionArgs(entry: string): string[] {
  const reads = new Set<string>();
  const add = (path: string) => {
    try { if (existsSync(path)) reads.add(realpathSync(path)); } catch { /* ignore */ }
  };
  const realEntry = realpathSync(entry);
  reads.add(realEntry);
  const distDir = dirname(realEntry);
  add(join(distDir, '..', 'node_modules'));
  try {
    const resolved = realpathSync(createRequire(realEntry).resolve('yaml'));
    const marker = `${sep}node_modules${sep}`;
    const index = resolved.indexOf(marker);
    if (index >= 0) reads.add(resolved.slice(0, index + marker.length - 1));
  } catch { /* resolved relative to package root above */ }
  return ['--permission', ...[...reads].map(path => `--allow-fs-read=${path}`)];
}

/** Expensive parsers live outside the API process, with a memory budget and a hard deadline. */
async function parse(input: Input): Promise<Parsed> {
  if (active >= previewLimits.maxConcurrent) {
    if (waiting.length >= MAX_QUEUED) throw new AppError('PREVIEW_BUSY', 'Too many previews are queued; try again shortly', 503);
    await new Promise<void>(resolve => waiting.push(resolve));
  } else active++;
  let temporary: string | undefined;
  try {
    if (input.kind === 'database') {
      temporary = await mkdtemp(join(tmpdir(), 'riffet-preview-'));
      input.databasePath = join(temporary, 'snapshot.sqlite');
      await writeFile(input.databasePath, input.data, { mode: 0o600 });
      input.data = new Uint8Array();
    }
    return await new Promise<Parsed>((resolve, reject) => {
      const development = import.meta.url.endsWith('.ts');
      const entry = fileURLToPath(new URL(development ? './worker.ts' : './preview-worker.js', import.meta.url));
      const execArgv = [
        `--max-old-space-size=${previewLimits.workerHeapMb}`,
        ...(development ? ['--import', createRequire(import.meta.url).resolve('tsx')] : input.kind === 'database' ? databasePermissionArgs(entry) : []),
      ];
      // perf-rules: allow bounded by previewLimits.maxConcurrent and previewLimits.workerHeapMb with a 12s kill timer
      const child = fork(entry, [], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'], execArgv, env: { ...process.env, NODE_OPTIONS: '' } });
      let settled = false;
      const done = (error?: Error, result?: Parsed) => {
        if (settled) return;
        settled = true; clearTimeout(timer); child.kill('SIGTERM');
        if (error) reject(error); else resolve(result!);
      };
      const timer = setTimeout(() => { child.kill('SIGKILL'); done(new AppError('PREVIEW_TIMEOUT', 'The file took too long to parse; download the original file to view it', 422)); }, 12_000);
      child.stderr?.resume();
      child.once('error', error => done(error));
      child.once('exit', () => done(new AppError('PREVIEW_FAILED', 'This file could not be parsed; download the original file to view it', 422)));
      child.once('message', (message: { ok: boolean; result?: Parsed; message?: string }) => {
        if (!message.ok || !message.result || typeof message.result.body !== 'string') return done(new AppError('PREVIEW_FAILED', message.message ? `This file could not be parsed: ${message.message}` : 'This file could not be parsed', 422));
        done(undefined, message.result);
      });
      child.send(input, error => { if (error) done(error); });
    });
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
    const next = waiting.shift();
    if (next) next(); else active--;
  }
}

const mediaMime: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac' };

type Page = { html: string; csp: string };
type Resource = (path: string) => Promise<{ mimeType: string; data: Buffer }>;
const MAX_EMBEDDED_IMAGE_BYTES = FILE_BUDGET.previewEmbeddedImageBytes;
const MAX_EMBEDDED_IMAGES = 24;
// perf-rules: allow bounded to 8 pages and FILE_BUDGET.previewCacheBytes with FIFO eviction plus a 30s freshness window
const pages = new Map<string, { page: Page; bytes: number; at: number }>();
// perf-rules: allow only in-flight renders; the task's finally deletes its key when the render settles
const pending = new Map<string, Promise<Page>>();
let cachedBytes = 0;

function enforcePreviewCacheBudget(incomingBytes = 0, reserveSlot = false): void {
  const maxEntries = reserveSlot ? Math.max(0, previewLimits.cacheEntries - 1) : previewLimits.cacheEntries;
  while (pages.size && (pages.size > maxEntries || cachedBytes + incomingBytes > previewLimits.cacheBytes)) {
    const oldest = pages.keys().next().value!;
    cachedBytes -= pages.get(oldest)!.bytes;
    pages.delete(oldest);
  }
}

/** `ServerCacheRegistry` entry for the bounded rendered file-preview cache. */
export const previewCache: RegisteredServerCache = {
  name: 'file-preview',
  stats: () => ({ count: pages.size, bytes: cachedBytes, limitBytes: previewLimits.cacheBytes }),
  trim: (reason) => {
    const now = Date.now();
    for (const [key, entry] of [...pages.entries()]) {
      if (reason === 'idle' || reason === 'pressure' || now - entry.at >= 30_000) {
        cachedBytes -= entry.bytes;
        pages.delete(key);
      }
    }
  },
};

/** A short, bounded cache avoids parsing twice when a client validates a document before loading
 * its isolated HTTP frame. Callers still resolve scope and read the current bytes on every request. */
export async function renderFilePreview(data: Buffer, name: string, query: PreviewQuery = {}, resource?: Resource, diagrams?: DiagramAssets): Promise<Page> {
  if (data.byteLength > MAX_PREVIEW_FILE_BYTES) throw new AppError('PREVIEW_TOO_LARGE', 'Preview exceeds the 32 MB limit; download the original file', 413, undefined, { limit: '32 MB' });
  const kind = previewKind(name, data, diagrams?.declarations());
  // Plugin-generated HTML follows the live registry and never enters the shared preview cache.
  const isDocument = kind === 'markdown' || kind === 'notebook';
  const hasPluginDiagrams = Boolean(diagrams?.declarations().length);
  if ((isDocument && (resource || hasPluginDiagrams)) || (kind === 'diagram' && hasPluginDiagrams)) {
    return renderUncached(data, name, query, resource, diagrams);
  }
  const key = createHash('sha256').update(data).update(JSON.stringify([name, previewTheme(query)])).digest('base64url');
  const current = pages.get(key);
  if (current) {
    pages.delete(key);
    if (Date.now() - current.at < 30_000) { pages.set(key, current); return current.page; }
    cachedBytes -= current.bytes;
  }
  const running = pending.get(key);
  if (running) return running;
  const task = renderUncached(data, name, query).then(page => {
    const bytes = Buffer.byteLength(page.html) + Buffer.byteLength(page.csp);
    if (bytes <= previewLimits.cacheBytes && previewLimits.cacheEntries > 0) {
      enforcePreviewCacheBudget(bytes, true);
      pages.set(key, { page, bytes, at: Date.now() }); cachedBytes += bytes;
    }
    return page;
  }).finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

/**
 * A player for a media file streamed from `src` rather than inlined: the file is not read here, so its
 * size is not bound by the preview limit, and the player seeks with range requests. The page runs no
 * script, so the wider `media-src` admits only the element written here.
 */
export function mediaPreviewPage(name: string, src: string, query: PreviewQuery = {}): Page {
  const page = mediaPage(name, src, previewTheme(query));
  return { html: page.html, csp: page.csp.replace('media-src data: blob:', 'media-src data: blob: http: https:') };
}

function mediaPage(name: string, src: string, theme: PreviewTheme): Page {
  const tag = mediaMime[extensionOf(name)]?.startsWith('video/') ? 'video' : 'audio';
  return previewDocument(`<main class="media"><${tag} controls preload="metadata" playsinline src="${escapeHtml(src)}"></${tag}></main>`, theme, [], '', name, undefined, { selection: false });
}

async function renderUncached(data: Buffer, name: string, query: PreviewQuery = {}, resource?: Resource, diagrams?: DiagramAssets): Promise<Page> {
  if (data.byteLength > MAX_PREVIEW_FILE_BYTES) throw new AppError('PREVIEW_TOO_LARGE', 'Preview exceeds the 32 MB limit; download the original file', 413, undefined, { limit: '32 MB' });
  const kind = previewKind(name, data, diagrams?.declarations());
  const theme = previewTheme(query);
  const extension = extensionOf(name);
  if (kind === 'pdf' || (kind !== 'diagram' && downloadOnlyPreview(name))) throw new AppError('UNSUPPORTED_PREVIEW', 'Open or download the original file to view this format', 415);
  if (kind === 'html') return contentPreviewPage(decodePreviewText(data) ?? '', 'html', theme);
  if (kind === 'diagram') {
    const language = diagramLanguage(name, diagrams?.declarations()) ?? 'mermaid';
    const { renderDiagramPage } = await import('../diagram-assets.js');
    const page = diagrams ? await diagrams.renderDiagramPage(language) : await renderDiagramPage();
    const source = decodePreviewText(data) ?? '';
    if (!page) return previewDocument(`<main><pre>${escapeHtml(source.slice(0, 512 * 1024))}</pre></main>`, theme, [], '', name);
    const params = new URLSearchParams({ source, language, scheme: theme.dark ? 'dark' : 'light', color: theme.foreground, background: theme.background, line: theme.line, accent: theme.accent });
    const script = inlineScript(`location.hash=${scriptJson(params.toString())};`);
    // The fragment is populated before the renderer starts, without a second authenticated request.
    const csp = page.csp.replace('script-src ', `script-src ${scriptHash(script)} `);
    const html = page.html.replace(page.csp, csp).replace('<body>', () => `<body><script>${script}</script>`);
    return { html, csp };
  }
  if (kind === 'media') return mediaPage(name, `data:${mediaMime[extension]};base64,${data.toString('base64')}`, theme);
  if (kind === 'font') {
    return previewDocument(`<main><div class="font-sample" contenteditable="true" spellcheck="false">Aa Bb Cc Dd Ee Ff Gg Hh Ii Jj Kk Ll Mm Nn<br>Oo Pp Qq Rr Ss Tt Uu Vv Ww Xx Yy Zz<br>0123456789<br>天地玄黄，宇宙洪荒。<br>The quick brown fox jumps over the lazy dog.</div></main>`, theme, [], `@font-face{font-family:RiffetPreview;src:url(data:font/${extension};base64,${data.toString('base64')})}`, name);
  }
  if (kind === 'image' && extension === 'svg') return contentPreviewPage(decodePreviewText(data) ?? '', 'svg', theme);
  if (kind === 'image' && extension === 'ico') return previewDocument(`<main class="media"><img alt="" src="data:image/x-icon;base64,${data.toString('base64')}"></main>`, theme, [], '', name);
  if (!kind) {
    const text = decodePreviewText(data);
    if (text === undefined) throw new AppError('UNSUPPORTED_PREVIEW', 'Download this format to view it', 415);
    return previewDocument(`<main><pre>${escapeHtml(text.slice(0, 512 * 1024))}</pre>${text.length > 512 * 1024 ? '<small>仅显示前 512 KB</small>' : ''}</main>`, theme, [], '', name);
  }
  const result = await parse({ data, name, kind, theme });
  if (kind === 'markdown' || kind === 'notebook') {
    let bytes = 0, count = 0;
    const loaded = new Map<string, string | undefined>();
    const embeddedByToken = new Map<string, string>();
    for (const image of result.images ?? []) {
      let embedded: string | undefined;
      if (resource) for (const source of image.sources) {
        if (!source || /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(source) && !/^attachment:[a-f0-9-]{36}$/i.test(source)) continue;
        if (loaded.has(source)) { embedded = loaded.get(source); if (embedded) break; continue; }
        if (count >= MAX_EMBEDDED_IMAGES || bytes >= MAX_EMBEDDED_IMAGE_BYTES) break;
        try {
          const file = await resource(source);
          if (file.data.length + bytes > MAX_EMBEDDED_IMAGE_BYTES) { loaded.set(source, undefined); continue; }
          embedded = `data:${file.mimeType};base64,${file.data.toString('base64')}`;
          loaded.set(source, embedded); bytes += file.data.length; count++;
          break;
        } catch { loaded.set(source, undefined); }
      }
      // The generated document has no network access. An empty data URL also removes the
      // original path from failed or scope-denied images without making another request.
      embeddedByToken.set(image.token, embedded ?? 'data:,');
    }
    result.body = result.body.replace(/riffet-preview-image-[a-f0-9]{32}/g, token => embeddedByToken.get(token) ?? 'data:,');
  }
  const scripts = [...(result.scripts ?? [])];
  if (result.asset) scripts.push(await browserScript());
  let diagramWasm = false;
  let hasDiagramScript = false;
  if (kind === 'markdown' || kind === 'notebook') {
    const fences = new Set<string>();
    for (const match of result.body.matchAll(/<code\b[^>]*class="language-([a-z0-9-]+)"/gi)) fences.add(match[1]!.toLowerCase());
    const engines = (diagrams?.declarations() ?? []).filter(item => item.languages.some(language => fences.has(language))).map(item => item.languages[0]!);
    if (BUILTIN_DIAGRAM_LANGUAGES.some(language => fences.has(language))) engines.unshift('mermaid');
    if (engines.length) {
      const renderDiagramScript = diagrams?.renderDiagramScript ?? (async () => {
        const builtin = await import('../diagram-assets.js');
        return { script: await builtin.renderDiagramScript(), wasm: false };
      });
      let bytes = Buffer.byteLength(result.body);
      for (const language of engines) {
        const renderer = await renderDiagramScript(language);
        if (!renderer) continue;
        const size = Buffer.byteLength(renderer.script);
        if (bytes + size > MAX_PREVIEW_FILE_BYTES) continue;
        bytes += size;
        scripts.push(renderer.script);
        hasDiagramScript = true;
        diagramWasm ||= renderer.wasm;
      }
    }
  }
  const styles = (result.body.includes('class="katex') ? await mathStyles() : '') + (result.styles ?? '');
  const page = previewDocument(result.body, theme, scripts, styles, name, result.data, { wasm: diagramWasm, diagram: hasDiagramScript });
  if (Buffer.byteLength(page.html) > MAX_PREVIEW_FILE_BYTES) throw new AppError('PREVIEW_TOO_LARGE', 'Rendered preview exceeds the 32 MB limit; download the original file', 413, undefined, { limit: '32 MB' });
  return page;
}
