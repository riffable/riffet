import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import {
  formatDecisionEvent,
  formatSurfaceTrace,
  parseDecisionEvent,
  serializeGridRowsWithSgr,
  type SurfaceDecisionRecord,
  type SurfaceTraceEvent,
  type SurfaceTraceHeader,
  type SurfaceTraceSnapshot,
  type TerminalSurfaceFrame,
} from '@riffet/plugin-api/kit';
import { TERMINAL_BUDGET } from '../../packages/contracts/src/budgets.js';
import { muxExecutable } from '../../apps/server/src/terminal/mux-bin.js';
import { buildMuxSurfaceFrame, type MuxSurfaceFramePayload } from '../../apps/server/src/terminal/mux-surface.js';
import type { TerminalInteractionControl, TerminalService } from '../../apps/server/src/terminal/service.js';

export type SurfaceDecisionInput =
  | (SurfaceDecisionRecord & { readonly ts?: number })
  | { readonly ts: number; readonly record: SurfaceDecisionRecord };

export interface WriteRedactedSurfaceTraceOptions {
  /** Maximum UTF-8 byte size for the serialized trace file (default: `TERMINAL_BUDGET.muxOutputTailBytes`). */
  readonly maxBytes?: number;
  /** Override home directory used for local path redaction (default: `os.homedir()`). */
  readonly home?: string;
  /** Additional literal strings (such as raw prompts or test credentials) to scrub before writing. */
  readonly redactTerms?: readonly string[];
}

export interface WrittenSurfaceTrace {
  readonly filePath: string;
  readonly bytesWritten: number;
  readonly eventCount: number;
  readonly decisionCount: number;
  readonly truncated: boolean;
}

export type FailureTraceTerminal = Pick<TerminalService, 'surfaceFrame'>
  & Partial<Pick<TerminalService, 'tail' | 'screen'>>;

export interface CaptureTerminalFailureTraceMeta {
  /** Explicit destination `.cast` path; mutually exclusive with `outDir` fallback naming. */
  readonly outputPath?: string;
  /** Output directory when generating a deterministic `<backend>-<version>[-<scenario>]-failure.cast` filename. */
  readonly outDir?: string;
  readonly backendId: string;
  readonly cliVersion?: string;
  readonly scenario?: string;
  readonly title?: string;
  /** Optional earlier trace events to prepend ahead of the captured final surface snapshot. */
  readonly events?: readonly SurfaceTraceEvent[];
  readonly redactTerms?: readonly string[];
  readonly home?: string;
  readonly maxBytes?: number;
  /** Fallback geometry when `surfaceFrame` is unavailable (default: 80x24). */
  readonly cols?: number;
  readonly rows?: number;
  /** Scrollback rows to inspect when falling back to `terminal.tail()` (default: 80). */
  readonly tailRows?: number;
}

export interface CapturedFailureTrace extends WrittenSurfaceTrace {
  readonly header: SurfaceTraceHeader;
  readonly frameCaptured: boolean;
}

export interface ReplayTraceWithMuxOptions {
  readonly muxBin?: string;
  readonly cols?: number;
  readonly rows?: number;
  readonly atActions?: boolean;
  readonly terminalId?: string;
  readonly epoch?: number;
  readonly timeoutMs?: number;
}

const DEFAULT_TRACE_MAX_BYTES = TERMINAL_BUDGET.muxOutputTailBytes;
const MAX_TRACE_BYTES = TERMINAL_BUDGET.recordingMaxBytes;

const OSC_SEQUENCE_RE = /(?:\x1b\]|\x9d)(?:[^\x07\x1b\x9c]|\x1b(?!\\))*(?:\x07|\x1b\\|\x9c|$)/g;
const VT_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|$)/g;
const SENSITIVE_ENV_KEY_RE = /(?:api[_-]?key|token|secret|password|passwd|authorization|auth|credential|cookie|private[_-]?key|session[_-]?id)/i;
const KEY_VALUE_SECRET_RE = /\b((?:(?:[a-z\d]+[_-])*(?:api[_-]?key|(?:access|refresh|auth|session|id|csrf)[_-]?token|authorization|password|passwd|secret|credential|set-cookie|cookie|x-api-key|x-goog-api-key)|token)\s*[:=][ \t]*)(?:(["'])(?:Bearer[ \t]+)?([^"'\r\n\x1b]*)(\2)|(?:Bearer[ \t]+)?([^\s,"';}\x1b]+))/gi;

const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bwkn_[0-9a-f]{16}_[A-Za-z0-9_-]{16,}/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bglpat-[A-Za-z0-9_-]{16,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{12,}/g,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
];

const HOME_PATH_RE = /(?<![\w.~])\/(?:Users|home)\/[^/\s'"`)\]}>:;,\\\x1b]+/g;
const WIN_HOME_PATH_RE = /[A-Za-z]:\\Users\\[^\\\s'"`)\]}>:;,\\\x1b]+/g;
const URL_RE = /\b(https?|wss?):\/\/([^\s'"`)\]}>,;\x1b]+)/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
const PRIVATE_IP_RE = /(?<![\w.])(?:10(?:\.\d{1,3}){3}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|192\.168(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2})(?![\w.]*\w)/g;

const SAFE_KEY_SPEC_RE = /^(?:(?:[CMS]-){0,3}(?:Enter|Escape|Esc|Tab|BTab|Space|BSpace|Backspace|Up|Down|Left|Right|Home|End|PPage|NPage|PageUp|PageDown|DC|IC|Delete|Insert|F(?:[1-9]|1\d|2[0-4])|[\x21-\x7e])|<redacted>|<text:\d+>)$/;

function safeFileSegment(value: string, fallback: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

function normalizeTerms(terms: readonly string[] | undefined): readonly string[] {
  if (!terms?.length) return [];
  return [...new Set(terms.filter(term => typeof term === 'string' && term.length > 0))]
    .sort((a, b) => b.length - a.length);
}

function redactPlainSegment(text: string, home: string, terms: readonly string[]): string {
  let out = text;
  for (const term of terms) {
    out = out.split(term).join('[REDACTED]');
  }
  if (home && home.length > 1) {
    out = out.split(home).join('/home/user');
  }
  out = out.replace(HOME_PATH_RE, '/home/user');
  out = out.replace(WIN_HOME_PATH_RE, 'C:\\Users\\user');
  out = out.replace(KEY_VALUE_SECRET_RE, (_full, prefix: string, quote: string | undefined) => (
    quote ? `${prefix}${quote}[REDACTED]${quote}` : `${prefix}[REDACTED]`
  ));
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]');
  }
  out = out.replace(URL_RE, (full, scheme: string, rest: string) => {
    try {
      const parsed = new URL(`${scheme}://${rest}`);
      const host = parsed.hostname.toLowerCase();
      if (host === '127.0.0.1' || host === 'localhost' || host === '::1') {
        return `${parsed.protocol}//127.0.0.1${parsed.port ? ':<port>' : ''}${parsed.pathname}`;
      }
      return `${parsed.protocol}//redacted.example.invalid${parsed.pathname}`;
    } catch {
      return full.replace(/\/\/[^/\s]+/, '//redacted.example.invalid');
    }
  });
  out = out.replace(EMAIL_RE, match => (
    /@(?:[a-z0-9-]+\.)*example\.invalid$/i.test(match) ? match : 'redacted@example.invalid'
  ));
  out = out.replace(PRIVATE_IP_RE, '192.0.2.1');
  return out;
}

/**
 * Redacts credentials, home paths, URLs, emails, private IPs, OSC sequences, and custom terms
 * from a VT output chunk while keeping CSI/SGR control sequences intact for deterministic replay.
 */
export function redactTraceOutput(
  raw: string,
  options: Pick<WriteRedactedSurfaceTraceOptions, 'home' | 'redactTerms'> = {},
): string {
  const home = options.home ?? homedir();
  const terms = normalizeTerms(options.redactTerms);
  const stripped = raw
    .replace(PRIVATE_KEY_BLOCK_RE, '[REDACTED]')
    .replace(OSC_SEQUENCE_RE, '');

  let out = '';
  let lastIndex = 0;
  for (const match of stripped.matchAll(VT_ESCAPE_RE)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      out += redactPlainSegment(stripped.slice(lastIndex, start), home, terms);
    }
    out += match[0];
    lastIndex = start + match[0].length;
  }
  if (lastIndex < stripped.length) {
    out += redactPlainSegment(stripped.slice(lastIndex), home, terms);
  }
  return out;
}

function redactTraceHeader(
  header: SurfaceTraceHeader,
  home: string,
  terms: readonly string[],
): SurfaceTraceHeader {
  let env: Record<string, string> | undefined;
  if (header.env) {
    const kept: Record<string, string> = {};
    for (const [key, value] of Object.entries(header.env)) {
      if (SENSITIVE_ENV_KEY_RE.test(key)) continue;
      kept[key] = redactPlainSegment(value, home, terms);
    }
    if (Object.keys(kept).length > 0) env = kept;
  }
  return {
    version: 2,
    width: Math.max(1, Math.min(1000, Math.trunc(header.width))),
    height: Math.max(1, Math.min(1000, Math.trunc(header.height))),
    ...(header.timestamp !== undefined ? { timestamp: header.timestamp } : {}),
    ...(header.backendId !== undefined ? { backendId: redactPlainSegment(header.backendId, home, terms) } : {}),
    ...(header.cliVersion !== undefined ? { cliVersion: redactPlainSegment(header.cliVersion, home, terms) } : {}),
    ...(header.title !== undefined ? { title: redactPlainSegment(header.title, home, terms) } : {}),
    ...(env ? { env } : {}),
  };
}

function sanitizeKeySpec(spec: string): string {
  return SAFE_KEY_SPEC_RE.test(spec) ? spec : `<text:${[...spec].length}>`;
}

function redactKeyEventPayload(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as unknown;
    if (Array.isArray(parsed) && parsed.every(item => typeof item === 'string')) {
      return JSON.stringify(parsed.map(sanitizeKeySpec));
    }
  } catch {
    // Fall back to treating raw string as untrusted key text.
  }
  return JSON.stringify([sanitizeKeySpec(payload)]);
}

function redactPasteEventPayload(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.bytes === 'number' && Number.isFinite(rec.bytes) && rec.bytes >= 0) {
        const lines = typeof rec.lines === 'number' && Number.isFinite(rec.lines) && rec.lines >= 0
          ? Math.trunc(rec.lines)
          : 1;
        return JSON.stringify({
          bytes: Math.trunc(rec.bytes),
          lines,
          ...(typeof rec.bracketed === 'boolean' ? { bracketed: rec.bracketed } : {}),
        });
      }
      if (typeof rec.text === 'string' || typeof rec.paste === 'string') {
        const raw = typeof rec.text === 'string' ? rec.text : (rec.paste as string);
        return JSON.stringify({
          bytes: Buffer.byteLength(raw, 'utf8'),
          lines: raw.length === 0 ? 0 : raw.split(/\r\n|\r|\n/).length,
          bracketed: Boolean(rec.bracketed),
        });
      }
    }
  } catch {
    // Raw unredacted paste string: keep only byte and line counts.
  }
  return JSON.stringify({
    bytes: Buffer.byteLength(payload, 'utf8'),
    lines: payload.length === 0 ? 0 : payload.split(/\r\n|\r|\n/).length,
    bracketed: false,
  });
}

function redactMouseEventPayload(payload: string): string {
  try {
    const parsed = JSON.parse(payload) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      if (typeof rec.action === 'string') out.action = rec.action.slice(0, 32);
      if (typeof rec.button === 'string') out.button = rec.button.slice(0, 32);
      if (typeof rec.col === 'number' && Number.isFinite(rec.col)) out.col = Math.trunc(rec.col);
      if (typeof rec.row === 'number' && Number.isFinite(rec.row)) out.row = Math.trunc(rec.row);
      if (Array.isArray(rec.mods)) {
        out.mods = rec.mods.filter((m): m is string => typeof m === 'string').map(m => m.slice(0, 16));
      }
      return JSON.stringify(out);
    }
  } catch {
    // Drop malformed raw mouse bytes.
  }
  return '{}';
}

function redactDecisionRecord(
  record: SurfaceDecisionRecord,
  home: string,
  terms: readonly string[],
): SurfaceDecisionRecord {
  return {
    ...(record.frameId !== undefined ? { frameId: record.frameId } : {}),
    ...(record.frameIndex !== undefined ? { frameIndex: record.frameIndex } : {}),
    ...(record.action !== undefined ? { action: redactPlainSegment(record.action, home, terms) } : {}),
    ...(record.keyboard !== undefined ? { keyboard: record.keyboard } : {}),
    ...(record.foreground !== undefined ? { foreground: record.foreground } : {}),
    ...(record.background !== undefined ? { background: record.background } : {}),
    ...(record.draft !== undefined ? { draft: record.draft } : {}),
    ...(record.reason !== undefined ? { reason: record.reason } : {}),
    ...(record.overlayTag !== undefined
      ? { overlayTag: record.overlayTag === null ? null : redactPlainSegment(record.overlayTag, home, terms) }
      : {}),
    ...(record.escalationReady !== undefined ? { escalationReady: record.escalationReady } : {}),
    ...(record.outcome !== undefined ? { outcome: redactPlainSegment(record.outcome, home, terms) } : {}),
  };
}

function redactTraceEvent(
  event: SurfaceTraceEvent,
  home: string,
  terms: readonly string[],
): SurfaceTraceEvent {
  const [ts, type, payload] = event;
  const safeTs = Number.isFinite(ts) && ts >= 0 ? ts : 0;
  switch (type) {
    case 'o':
      return [safeTs, 'o', redactTraceOutput(payload, { home, redactTerms: terms })];
    case 'r':
      return [safeTs, 'r', /^\d+x\d+$/i.test(payload.trim()) ? payload.trim().toLowerCase() : '80x24'];
    case 'k':
      return [safeTs, 'k', redactKeyEventPayload(payload)];
    case 'p':
      return [safeTs, 'p', redactPasteEventPayload(payload)];
    case 'm':
      return [safeTs, 'm', redactMouseEventPayload(payload)];
    case 'd': {
      const parsed = parseDecisionEvent(event);
      return formatDecisionEvent(safeTs, redactDecisionRecord(parsed ?? {}, home, terms));
    }
  }
}

function normalizeDecisionEntry(
  input: SurfaceDecisionInput,
  fallbackTs: number,
  home: string,
  terms: readonly string[],
): SurfaceTraceEvent {
  if ('record' in input) {
    const ts = Number.isFinite(input.ts) && input.ts >= 0 ? input.ts : fallbackTs;
    return formatDecisionEvent(ts, redactDecisionRecord(input.record, home, terms));
  }
  const { ts: rawTs, ...record } = input;
  const ts = typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs >= 0 ? rawTs : fallbackTs;
  return formatDecisionEvent(ts, redactDecisionRecord(record, home, terms));
}

function trimOutputEventToBudget(ts: number, payload: string, maxEventBytes: number): SurfaceTraceEvent | undefined {
  const emptyBytes = Buffer.byteLength(`${JSON.stringify([ts, 'o', ''])}\n`, 'utf8');
  if (maxEventBytes <= emptyBytes) return undefined;

  let slice = payload.slice(-Math.max(1, maxEventBytes - emptyBytes));
  // Drop any truncated leading escape fragment so the remaining tail parses cleanly in VT replay.
  const firstEsc = slice.indexOf('\x1b');
  if (firstEsc > 0 && /^[\d;?:]*[A-Za-z~]/.test(slice.slice(0, firstEsc))) {
    slice = slice.slice(firstEsc);
  }
  while (slice.length > 0) {
    const candidate: SurfaceTraceEvent = [ts, 'o', slice];
    const encodedBytes = Buffer.byteLength(`${JSON.stringify(candidate)}\n`, 'utf8');
    if (encodedBytes <= maxEventBytes) return candidate;
    const excess = encodedBytes - maxEventBytes;
    const cut = Math.max(1, Math.min(slice.length, Math.ceil(excess / 2)));
    slice = slice.slice(cut);
  }
  return undefined;
}

function applyTraceByteBudget(
  header: SurfaceTraceHeader,
  events: readonly SurfaceTraceEvent[],
  maxBytes: number,
): { header: SurfaceTraceHeader; events: SurfaceTraceEvent[]; truncated: boolean } {
  let effectiveHeader = header;
  let headerBytes = Buffer.byteLength(`${JSON.stringify(effectiveHeader)}\n`, 'utf8');
  if (headerBytes > maxBytes) {
    effectiveHeader = { version: 2, width: header.width, height: header.height };
    headerBytes = Buffer.byteLength(`${JSON.stringify(effectiveHeader)}\n`, 'utf8');
    if (headerBytes > maxBytes) {
      throw new Error(`Surface trace maxBytes (${maxBytes}) is smaller than the trace header (${headerBytes} bytes)`);
    }
  }

  const encoded = events.map((event, index) => ({
    index,
    event,
    bytes: Buffer.byteLength(`${JSON.stringify(event)}\n`, 'utf8'),
  }));
  const totalBytes = headerBytes + encoded.reduce((sum, entry) => sum + entry.bytes, 0);
  if (totalBytes <= maxBytes) {
    return { header: effectiveHeader, events: [...events], truncated: effectiveHeader !== header };
  }

  let remaining = maxBytes - headerBytes;
  const kept = new Map<number, SurfaceTraceEvent>();

  // Keep decision ('d') assertions first so replay verification metadata survives output truncation.
  for (let i = encoded.length - 1; i >= 0; i--) {
    const item = encoded[i]!;
    if (item.event[1] !== 'd') continue;
    if (item.bytes <= remaining) {
      kept.set(item.index, item.event);
      remaining -= item.bytes;
    }
  }

  // Fill remaining budget with newest non-decision events in reverse order.
  let keptAnyOutput = false;
  for (let i = encoded.length - 1; i >= 0; i--) {
    const item = encoded[i]!;
    if (item.event[1] === 'd') continue;
    if (item.bytes <= remaining) {
      kept.set(item.index, item.event);
      remaining -= item.bytes;
      if (item.event[1] === 'o') keptAnyOutput = true;
    } else if (!keptAnyOutput && item.event[1] === 'o' && remaining > 0) {
      const trimmed = trimOutputEventToBudget(item.event[0], item.event[2], remaining);
      if (trimmed) {
        kept.set(item.index, trimmed);
        remaining -= Buffer.byteLength(`${JSON.stringify(trimmed)}\n`, 'utf8');
        keptAnyOutput = true;
      }
    }
  }

  const ordered = [...kept.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, event]) => event);

  return { header: effectiveHeader, events: ordered, truncated: true };
}

function writeAtomic0600(targetPath: string, content: string): void {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, targetPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
}

/**
 * Writes a `0600` (parent dir `0700`) asciicast v2 + `'d'` decision JSONL trace via
 * `formatSurfaceTrace` + `formatDecisionEvent`, scrubbing secrets, paths, URLs, emails, raw
 * prompts/pastes, and OSC sequences while enforcing a strict byte budget.
 */
export function writeRedactedSurfaceTrace(
  outputPath: string,
  header: SurfaceTraceHeader,
  events: readonly SurfaceTraceEvent[],
  decisions?: readonly SurfaceDecisionInput[],
  options: WriteRedactedSurfaceTraceOptions = {},
): WrittenSurfaceTrace {
  const home = options.home ?? homedir();
  const terms = normalizeTerms(options.redactTerms);
  const rawBudget = options.maxBytes ?? DEFAULT_TRACE_MAX_BYTES;
  const maxBytes = Math.min(MAX_TRACE_BYTES, Math.max(1, Math.trunc(rawBudget)));

  const redactedHeader = redactTraceHeader(header, home, terms);
  const redactedEvents = events.map(event => redactTraceEvent(event, home, terms));
  const lastEventTs = redactedEvents.reduce((max, ev) => Math.max(max, ev[0]), 0);
  const decisionEvents = (decisions ?? []).map(entry => normalizeDecisionEntry(entry, lastEventTs, home, terms));

  // Merge existing events and appended decisions stably in timestamp order.
  const combined = [
    ...redactedEvents.map((event, order) => ({ event, order })),
    ...decisionEvents.map((event, idx) => ({ event, order: redactedEvents.length + idx })),
  ]
    .sort((a, b) => (a.event[0] === b.event[0] ? a.order - b.order : a.event[0] - b.event[0]))
    .map(entry => entry.event);

  const bounded = applyTraceByteBudget(redactedHeader, combined, maxBytes);
  const jsonl = formatSurfaceTrace(bounded.header, bounded.events);
  const resolvedPath = resolve(outputPath);
  writeAtomic0600(resolvedPath, jsonl);

  const decisionCount = bounded.events.filter(ev => ev[1] === 'd').length;
  return {
    filePath: resolvedPath,
    bytesWritten: Buffer.byteLength(jsonl, 'utf8'),
    eventCount: bounded.events.length,
    decisionCount,
    truncated: bounded.truncated,
  };
}

// Observe the receipt-returning writer without bypassing its epoch/revision guards.
// Both forms of the public control pass through this same wrapper exactly once.
type ObservedControl = Pick<TerminalInteractionControl, 'screen' | 'surfaceFrame'> & {
  paste: NonNullable<TerminalInteractionControl['writePaste']>;
  keys: NonNullable<TerminalInteractionControl['writeKeys']>;
};
type TerminalObserver = {
  matches(id: string): boolean;
  wrap(control: ObservedControl, id: string): ObservedControl;
};
const terminalObservers = new WeakMap<TerminalService, {
  original: TerminalService['withInteraction'];
  observers: Set<TerminalObserver>;
}>();

export function observeTerminalInteraction(terminal: TerminalService, matches: TerminalObserver['matches'],
  wrap: TerminalObserver['wrap']): () => void {
  let watchers = terminalObservers.get(terminal);
  if (!watchers) {
    const original = terminal.withInteraction;
    const observers = new Set<TerminalObserver>();
    watchers = { original, observers };
    terminalObservers.set(terminal, watchers);
    const interact = original.bind(terminal);
    terminal.withInteraction = (id, task, options) => interact(id, control => {
      const active = [...observers].filter(observer => observer.matches(id));
      if (!active.length) return task(control);
      let current: ObservedControl = {
        screen: control.screen,
        surfaceFrame: control.surfaceFrame,
        paste: control.writePaste ?? (async (...args) => { await control.paste(...args); return undefined; }),
        keys: control.writeKeys ?? (async (...args) => { await control.keys(...args); return undefined; }),
      };
      for (const observer of active) current = observer.wrap(current, id);
      return task({
        ...current,
        paste: async (...args) => { await current.paste(...args); },
        keys: async (...args) => { await current.keys(...args); },
        ...(control.writePaste && { writePaste: current.paste }),
        ...(control.writeKeys && { writeKeys: current.keys }),
      });
    }, options);
  }
  const observer = { matches, wrap };
  const { original, observers } = watchers;
  observers.add(observer);
  return () => {
    observers.delete(observer);
    if (observers.size) return;
    terminal.withInteraction = original;
    terminalObservers.delete(terminal);
  };
}

type ActionFrame = { kind: 'p' | 'k'; frame: TerminalSurfaceFrame };

/** Keep action preconditions only for this mock scenario. Never request an extra
 * screen or store the arguments of a write. The final frame is read separately. */
export class MockSurfaceHistory {
  private readonly actions: ActionFrame[] = [];
  private readonly issues = new Map<string, 'password' | 'no-frame' | 'truncated'>();

  observe(id: string, control: ObservedControl): ObservedControl {
    let last: TerminalSurfaceFrame | undefined;
    const record = (kind: ActionFrame['kind'], guard?: { expectSurfaceEpoch?: number; expectOutputRevision?: number }) => {
      const frame = last;
      last = undefined;
      if (this.issues.get(id) === 'password') return;
      if (!frame || frame.terminalId !== id ||
          (guard?.expectSurfaceEpoch !== undefined && guard.expectSurfaceEpoch !== frame.surfaceEpoch) ||
          (guard?.expectOutputRevision !== undefined && guard.expectOutputRevision !== frame.outputRevision)) {
        this.issues.set(id, 'no-frame');
        return;
      }
      this.actions.push({ kind, frame });
      if (this.actions.length > TERMINAL_BUDGET.surfaceCachedFrames) {
        const dropped = this.actions.shift()!.frame.terminalId;
        if (!this.issues.has(dropped)) this.issues.set(dropped, 'truncated');
      }
    };
    return {
      ...control,
      surfaceFrame: async options => {
        last = undefined;
        const frame = await control.surfaceFrame?.(options);
        if (frame?.passwordInput) this.issues.set(id, 'password');
        else last = frame;
        return frame;
      },
      paste: (...args) => { record('p', args[2]); return control.paste(...args); },
      keys: (...args) => { if (args[0].length) record('k', args[1]); return control.keys(...args); },
    };
  }

  forTerminal(id: string) {
    return { issue: this.issues.get(id), actions: this.actions.filter(step => step.frame.terminalId === id) };
  }
}

export function serializeSurfaceFrameToVt(frame: TerminalSurfaceFrame): string {
  const lines = frame.grid.styleAvailable
    ? serializeGridRowsWithSgr(frame.grid)
    : Array.from({ length: frame.rows }, (_, y) => frame.grid.rowText(y) ?? '');
  let vt = '';
  if (frame.alternateScreen) vt += '\x1b[?1049h';
  if (frame.modes?.bracketedPaste) vt += '\x1b[?2004h';
  if (frame.modes?.applicationCursor) vt += '\x1b[?1h';
  if (frame.modes?.focusReporting) vt += '\x1b[?1004h';
  vt += '\x1b[0m\x1b[2J';
  for (let y = 0; y < frame.rows; y++) {
    const row = lines[y] ?? '';
    vt += `\x1b[${y + 1};1H${row}\x1b[0m`;
  }
  vt += frame.cursorVisible ? '\x1b[?25h' : '\x1b[?25l';
  const cursorRow = Math.max(1, Math.min(frame.rows, frame.cursorY + 1));
  const cursorCol = Math.max(1, Math.min(frame.cols, frame.cursorX + 1));
  vt += `\x1b[${cursorRow};${cursorCol}H`;
  return vt;
}

/**
 * Captures the latest terminal surface (or output tail fallback) plus redacted decision records
 * into a deterministic replayable `.cast` trace file for `cli:compat` failure or drift analysis.
 */
export async function captureTerminalFailureTrace(
  terminal: FailureTraceTerminal,
  terminalId: string,
  meta: CaptureTerminalFailureTraceMeta,
  decisions?: readonly SurfaceDecisionInput[],
): Promise<CapturedFailureTrace> {
  const outputPath = meta.outputPath
    ? resolve(meta.outputPath)
    : meta.outDir
      ? resolve(
          meta.outDir,
          `${safeFileSegment(meta.backendId, 'backend')}-${safeFileSegment(meta.cliVersion ?? 'unknown', 'unknown')}${meta.scenario ? `-${safeFileSegment(meta.scenario, 'scenario')}` : ''}-failure.cast`,
        )
      : undefined;
  if (!outputPath) {
    throw new Error('captureTerminalFailureTrace requires meta.outputPath or meta.outDir');
  }

  const priorEvents: SurfaceTraceEvent[] = [...(meta.events ?? [])];
  const lastPriorTs = priorEvents.reduce((max, ev) => Math.max(max, ev[0]), 0);
  const snapshotTs = Math.round((lastPriorTs + 0.01) * 1_000_000) / 1_000_000;

  let frame: TerminalSurfaceFrame | undefined;
  try {
    frame = await terminal.surfaceFrame(terminalId, { fresh: true });
  } catch {
    frame = undefined;
  }

  let cols = meta.cols ?? 80;
  let rows = meta.rows ?? 24;
  if (frame) {
    cols = frame.cols;
    rows = frame.rows;
    priorEvents.push([snapshotTs, 'o', serializeSurfaceFrameToVt(frame)]);
  } else {
    let fallbackText: string | undefined;
    if (terminal.tail) {
      const tailed = await terminal.tail(terminalId, meta.tailRows ?? 80).catch(() => undefined);
      if (tailed) {
        cols = tailed.cols || cols;
        fallbackText = tailed.text;
      }
    }
    if (fallbackText === undefined && terminal.screen) {
      fallbackText = await terminal.screen(terminalId, { fresh: true }).catch(() => undefined);
    }
    if (fallbackText) {
      priorEvents.push([snapshotTs, 'o', fallbackText.replace(/\r?\n/g, '\r\n')]);
    }
  }

  const header: SurfaceTraceHeader = {
    version: 2,
    width: cols,
    height: rows,
    backendId: meta.backendId,
    ...(meta.cliVersion ? { cliVersion: meta.cliVersion } : {}),
    ...(meta.title ?? meta.scenario ? { title: meta.title ?? meta.scenario } : {}),
  };

  // Bind decision records that omit both frameId and frameIndex to the final replayed snapshot.
  const actionCount = priorEvents.filter(ev => ev[1] === 'k' || ev[1] === 'p' || ev[1] === 'm').length;
  const boundDecisions = decisions?.map((entry): SurfaceDecisionInput => {
    if ('record' in entry) {
      const hasTarget = entry.record.frameId !== undefined || entry.record.frameIndex !== undefined;
      return hasTarget ? entry : { ts: entry.ts, record: { ...entry.record, frameIndex: actionCount } };
    }
    const hasTarget = entry.frameId !== undefined || entry.frameIndex !== undefined;
    return hasTarget ? entry : { ...entry, frameIndex: actionCount };
  });

  const written = writeRedactedSurfaceTrace(outputPath, header, priorEvents, boundDecisions, {
    maxBytes: meta.maxBytes,
    home: meta.home,
    redactTerms: meta.redactTerms,
  });

  return {
    ...written,
    header,
    frameCaptured: Boolean(frame),
  };
}

/**
 * Replays a `.cast` trace through headless `riffet-mux replay` and decodes every emitted NDJSON
 * record into a `SurfaceTraceSnapshot` (`{ event, ts, data?, frame }`).
 */
export function replayTraceSnapshotsWithMux(
  tracePath: string,
  options: ReplayTraceWithMuxOptions = {},
): SurfaceTraceSnapshot[] {
  const bin = options.muxBin ?? muxExecutable();
  if (!bin) {
    throw new Error('riffet-mux binary is not available (run `pnpm build:mux` or set RIFFET_MUX)');
  }
  const args = ['replay', '--trace', resolve(tracePath)];
  if (options.cols !== undefined) args.push('--cols', String(options.cols));
  if (options.rows !== undefined) args.push('--rows', String(options.rows));
  if (options.atActions) args.push('--at-actions');

  const stdout = execFileSync(bin, args, {
    encoding: 'utf8',
    maxBuffer: TERMINAL_BUDGET.recordingMaxBytes,
    timeout: options.timeoutMs ?? 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const terminalId = options.terminalId ?? 'trace-replay';
  const epoch = options.epoch ?? 0;
  let nextFrameId = 0;
  const snapshots: SurfaceTraceSnapshot[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parsed = JSON.parse(line) as {
      event: string;
      ts: number;
      data?: string;
      frame: MuxSurfaceFramePayload;
    };
    const built = buildMuxSurfaceFrame(terminalId, epoch, parsed.frame, () => ++nextFrameId);
    if (!built) {
      throw new Error(`Invalid riffet-mux replay frame payload at snapshot ${nextFrameId}`);
    }
    // Keep replay timestamps deterministic even when `capturedAtMs === 0` (which buildMuxSurfaceFrame treats as absent).
    const capturedAt = typeof parsed.frame.capturedAtMs === 'number' && Number.isFinite(parsed.frame.capturedAtMs)
      ? parsed.frame.capturedAtMs
      : Math.round(Math.max(0, parsed.ts) * 1000);
    const lastOutputAt = typeof parsed.frame.lastOutputAtMs === 'number' && Number.isFinite(parsed.frame.lastOutputAtMs)
      ? (parsed.frame.lastOutputAtMs > 0 || (parsed.frame.outputRevision ?? 0) > 0 ? parsed.frame.lastOutputAtMs : undefined)
      : built.frame.lastOutputAt;
    const frame: TerminalSurfaceFrame = built.frame.capturedAt === capturedAt && built.frame.lastOutputAt === lastOutputAt
      ? built.frame
      : Object.freeze({
          ...built.frame,
          capturedAt,
          ...(lastOutputAt !== undefined ? { lastOutputAt } : {}),
        });
    snapshots.push({
      event: parsed.event,
      ts: parsed.ts,
      ...(parsed.data !== undefined ? { data: parsed.data } : {}),
      frame,
    });
  }

  return snapshots;
}

/**
 * Replays a `.cast` trace through headless `riffet-mux replay` and decodes the resulting frames
 * into `TerminalSurfaceFrame[]` ready for `replaySurfaceTrace` or `replaySurfaceFrames`.
 */
export function replayTraceWithMux(
  tracePath: string,
  options: ReplayTraceWithMuxOptions = {},
): TerminalSurfaceFrame[] {
  return replayTraceSnapshotsWithMux(tracePath, options).map(snapshot => snapshot.frame);
}
