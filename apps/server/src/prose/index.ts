import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROSE_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import {
  decodeHighlightLines,
  decodeMathScene,
  decodeProseDocument,
  PROSE_FLAGS,
  type ExcerptResult,
  type HighlightedLines,
  type MathScene,
  type ProseDocument,
  type SelectionSlice,
} from '../../../../packages/timeline/src/prose/index.js';

export interface ProseBinaryInfo {
  nativeAvailable: boolean;
  addonInstalled: boolean;
  stale: boolean;
  origin?: string;
  buildHash?: string;
  metaSourceHash?: string;
}

type NativeBytesResult = Uint8Array | Buffer | undefined | null;
type NativeTextResult = string | Uint8Array | Buffer | undefined | null;

interface NativeProseBinding {
  buildHash?: string | (() => string);
  parse?: (markdown: string, flags?: number) => NativeBytesResult;
  parseProse?: (markdown: string, flags?: number) => NativeBytesResult;
  highlight?: (lang: string, code: string) => NativeBytesResult;
  highlightCode?: (lang: string, code: string) => NativeBytesResult;
  mathLayout?: (tex: string, display?: boolean) => NativeBytesResult;
  layoutMath?: (tex: string, display?: boolean) => NativeBytesResult;
  visibleText?: (markdown: string) => NativeTextResult;
  preview?: (data: Buffer, request: string) => NativeTextResult;
  extractVisibleText?: (markdown: string) => NativeTextResult;
  excerpt?: (markdown: string, maxVisibleChars?: number, maxRawChars?: number) => NativeTextResult | ExcerptResult;
  makeExcerpt?: (markdown: string, maxVisibleChars?: number, maxRawChars?: number) => NativeTextResult | ExcerptResult;
  sliceSelection?: (markdown: string, startUtf16: number, endUtf16: number) => NativeTextResult | SelectionSlice;
  selectionSlice?: (markdown: string, startUtf16: number, endUtf16: number) => NativeTextResult | SelectionSlice;
}

const HASH_RE = /^[0-9a-f]{64}$/i;
const FIXED_HASH_FILES = ['Cargo.toml', 'Cargo.lock', 'build.rs', 'binding.c'] as const;

const here = dirname(fileURLToPath(import.meta.url));
// The installed CLI is in dist/, the development module in apps/server/src/prose/.
const base = resolve(here, here.replaceAll('\\', '/').endsWith('/src/prose') ? '../../../..' : '..', 'bin/prose');
const tag = `${process.platform}-${process.arch}`;
const musl = process.platform === 'linux' && existsSync(join(base, `riffet-prose-${tag}-musl.node`)) &&
  !(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime;
const suffix = tag + (musl ? '-musl' : '');
const addonPath = join(base, `riffet-prose-${suffix}.node`);
const metaPath = join(base, `riffet-prose-${suffix}.meta.json`);

function load(): NativeProseBinding | undefined {
  if (!existsSync(addonPath)) return undefined;
  try { return createRequire(import.meta.url)(addonPath) as NativeProseBinding; }
  catch { return undefined; }
}

function readBuildHash(native: NativeProseBinding | undefined): string | undefined {
  if (!native) return undefined;
  try {
    const raw = typeof native.buildHash === 'function' ? native.buildHash() : native.buildHash;
    return typeof raw === 'string' && HASH_RE.test(raw.trim()) ? raw.trim().toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

const binding = load();
export const nativeProseAvailable = Boolean(binding);
export const proseBuildHash: string | undefined = readBuildHash(binding);

const compareByteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function collectCrateFiles(dir: string, baseDir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareByteOrder(a.name, b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectCrateFiles(full, baseDir, out);
    else if (entry.isFile()) out.push(relative(baseDir, full).replaceAll('\\', '/'));
  }
}

function isRegularFile(path: string): boolean {
  try { return statSync(path).isFile(); }
  catch { return false; }
}

function proseCrateInputFiles(crateDir: string): string[] {
  const files: string[] = [];
  for (const fixed of FIXED_HASH_FILES) {
    if (isRegularFile(join(crateDir, fixed))) files.push(fixed);
  }
  collectCrateFiles(join(crateDir, 'src'), crateDir, files);
  collectCrateFiles(join(crateDir, 'include'), crateDir, files);
  files.sort(compareByteOrder);
  return files;
}

function computeProseSourceHash(crateDir: string): string {
  const hash = createHash('sha256');
  for (const rel of proseCrateInputFiles(crateDir)) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(join(crateDir, rel)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function readProseMeta(): { origin?: string; sourceHash?: string } | undefined {
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    return {
      ...(typeof record.origin === 'string' && record.origin ? { origin: record.origin } : {}),
      ...(typeof record.sourceHash === 'string' && HASH_RE.test(record.sourceHash)
        ? { sourceHash: record.sourceHash.toLowerCase() }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export function proseBinaryInfo(): ProseBinaryInfo {
  const meta = readProseMeta();
  const origin = meta?.origin;
  const addonInstalled = existsSync(addonPath);
  const repoRoot = dirname(dirname(base));
  const crateDir = join(repoRoot, 'crates', 'riffet-prose');
  let stale = false;
  if (existsSync(join(crateDir, 'Cargo.toml')) && addonInstalled) {
    try {
      const expectedHash = proseBuildHash ?? meta?.sourceHash;
      if (expectedHash) {
        stale = expectedHash !== computeProseSourceHash(crateDir);
      } else {
        const binMtime = statSync(addonPath).mtimeMs;
        stale = proseCrateInputFiles(crateDir).some(rel => statSync(join(crateDir, rel)).mtimeMs > binMtime);
      }
    } catch {
      stale = false;
    }
  }
  return {
    nativeAvailable: nativeProseAvailable,
    addonInstalled,
    stale,
    ...(origin ? { origin } : {}),
    ...(proseBuildHash ? { buildHash: proseBuildHash } : {}),
    ...(meta?.sourceHash ? { metaSourceHash: meta.sourceHash } : {}),
  };
}

function asUint8Array(value: NativeBytesResult): Uint8Array | undefined {
  if (!value) return undefined;
  if (value instanceof Uint8Array) return value;
  return undefined;
}

function asUtf8String(value: NativeTextResult): string | undefined {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
  return undefined;
}

function parseJsonOrObject<T extends object>(value: NativeTextResult | T): T | undefined {
  if (!value) return undefined;
  if (typeof value === 'string' || value instanceof Uint8Array) {
    const text = asUtf8String(value);
    if (!text) return undefined;
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : undefined;
  }
  if (typeof value === 'object' && !Array.isArray(value)) return value as T;
  return undefined;
}

function withinInputBudget(text: string): boolean {
  return Buffer.byteLength(text, 'utf8') <= PROSE_BUDGET.maxInputBytes;
}

/** Only used by the isolated preview worker, with its own input and output budgets. */
export function previewNative<T extends object>(data: string | Uint8Array, request:
  | { kind: 'table'; separator: string; rows: number; columns: number; cell: number; characters: number }
  | { kind: 'tar'; entries: number }
  | { kind: 'json' | 'jsonl'; items: number },
): T | undefined {
  if (!binding?.preview) return undefined;
  try {
    const bytes = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return parseJsonOrObject<T>(binding.preview(bytes, JSON.stringify(request)));
  } catch { return undefined; }
}

/** Select the portion that could fit before V8 allocates every row. The prefix remains JSON
 * source, preserving JS number conversion, property order and per-line parse diagnostics. */
export function jsonPrefixNative(text: string, kind: 'json' | 'jsonl', items: number): { text: string; totalLines?: number } | undefined {
  if (!binding?.preview) return undefined;
  const bytes = Buffer.from(text);
  const result = previewNative<{ end: number; totalLines?: number }>(bytes, { kind, items });
  if (!result || !Number.isSafeInteger(result.end) || result.end <= 0 || result.end >= bytes.length) return undefined;
  return { text: bytes.toString('utf8', 0, result.end) + (kind === 'json' ? ']' : ''), totalLines: result.totalLines };
}

/** Parses Markdown into a canonical `ProseDocument` using the native `riffet-prose` N-API addon. */
export function parseProse(markdown: string, flags: number = PROSE_FLAGS.DEFAULT): ProseDocument | undefined {
  const fn = binding?.parse ?? binding?.parseProse;
  if (!fn || !withinInputBudget(markdown)) return undefined;
  try {
    const bytes = asUint8Array(fn(markdown, flags >>> 0));
    return bytes ? decodeProseDocument(bytes) : undefined;
  } catch {
    return undefined;
  }
}

/** Highlights a source code snippet using the native `riffet-prose` tokenizer. */
export function highlightCodeNative(language: string, code: string): HighlightedLines | undefined {
  const fn = binding?.highlight ?? binding?.highlightCode;
  if (!fn || code.length > PROSE_BUDGET.highlightMaxChars) return undefined;
  try {
    const bytes = asUint8Array(fn(language, code));
    return bytes ? decodeHighlightLines(bytes) : undefined;
  } catch {
    return undefined;
  }
}

/** Lays out a LaTeX math expression into an offline vector `MathScene`. */
export function mathLayoutNative(tex: string, display = true): MathScene | undefined {
  const fn = binding?.mathLayout ?? binding?.layoutMath;
  if (!fn || !withinInputBudget(tex)) return undefined;
  try {
    const bytes = asUint8Array(fn(tex, Boolean(display)));
    return bytes ? decodeMathScene(bytes) : undefined;
  } catch {
    return undefined;
  }
}

/** Extracts visible prose text from Markdown using the native `riffet-prose` parser. */
export function visibleTextNative(markdown: string): string | undefined {
  const fn = binding?.visibleText ?? binding?.extractVisibleText;
  if (!fn || !withinInputBudget(markdown)) return undefined;
  try {
    return asUtf8String(fn(markdown));
  } catch {
    return undefined;
  }
}

/** Computes a bounded share-image excerpt using the native `riffet-prose` engine. */
export function excerptNative(
  markdown: string,
  maxVisibleChars: number = PROSE_BUDGET.excerptVisibleChars,
  maxRawChars: number = PROSE_BUDGET.excerptRawChars,
): ExcerptResult | undefined {
  const fn = binding?.excerpt ?? binding?.makeExcerpt;
  if (!fn || !withinInputBudget(markdown)) return undefined;
  try {
    return parseJsonOrObject<ExcerptResult>(fn(markdown, Math.max(0, Math.trunc(maxVisibleChars)) >>> 0, Math.max(0, Math.trunc(maxRawChars)) >>> 0));
  } catch {
    return undefined;
  }
}

/** Slices a cross-block UTF-16 visible-text selection into plain text and a Markdown quote. */
export function sliceSelectionNative(markdown: string, startUtf16: number, endUtf16: number): SelectionSlice | undefined {
  const fn = binding?.sliceSelection ?? binding?.selectionSlice;
  if (!fn || !withinInputBudget(markdown)) return undefined;
  if (!Number.isSafeInteger(startUtf16) || !Number.isSafeInteger(endUtf16) || startUtf16 < 0 || endUtf16 < startUtf16) {
    return undefined;
  }
  try {
    return parseJsonOrObject<SelectionSlice>(fn(markdown, startUtf16 >>> 0, endUtf16 >>> 0));
  } catch {
    return undefined;
  }
}
