import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SERVER_BUDGET } from '../../../packages/contracts/src/index.js';
import { loopHealth } from './loop-health.js';

/**
 * Crash and unhandled-rejection diagnostics stored under `<stateDir>/diagnostics/`.
 * `uncaughtExceptionMonitor` runs synchronously right before Node exits on an uncaught exception
 * without swallowing the crash, so `riffet status`, `riffet doctor` and post-mortems see what failed
 * while the service manager restarts a clean process. Non-fatal unhandled rejections are persisted
 * asynchronously with burst throttling so a rejection storm cannot stall the event loop.
 */
export interface ServerCrashReport {
  at: string;
  origin: 'uncaughtException' | 'unhandledRejection';
  pid: number;
  instanceId?: string;
  version: string;
  managedBy?: string;
  uptimeMs: number;
  error: { name: string; code?: string; message: string; stack?: string };
  memory: { rssBytes: number; heapUsedBytes: number; heapTotalBytes: number };
  loop?: { stalls: number; lastStallAt?: string; recentLagMs: number };
  file?: string;
}

const CRASH_PREFIX = 'crash-';
const CRASH_SUFFIX = '.json';
const REJECTIONS_FILE = 'unhandled-rejections.jsonl';
const MAX_MESSAGE_CHARS = 1024;
const MAX_STACK_CHARS = 16_384;
const REJECTION_BURST_WINDOW_MS = 10_000;
const REJECTION_BURST_LIMIT = 10;

/** Redacts query tokens and URL basic-auth credentials before writing or displaying error details. */
function redactSecrets(text: string): string {
  return text
    .replace(/([?&](?:token|access_token|auth|key|secret)=)[^&\s"'`)]+/gi, '$1[redacted]')
    .replace(/((?:https?|wss?):\/\/)([^/\s@:]+):([^/\s@]+)@/gi, '$1$2:[redacted]@');
}

function safeString(value: unknown): string {
  if (typeof value === 'string') return value;
  try { return String(value); } catch {
    try { return Object.prototype.toString.call(value); } catch { return '[unserializable]'; }
  }
}

function safeProp(obj: unknown, key: string): unknown {
  try { return obj && typeof obj === 'object' ? (obj as Record<string, unknown>)[key] : undefined; }
  catch { return undefined; }
}

function serializeError(reason: unknown): ServerCrashReport['error'] {
  if (reason && typeof reason === 'object') {
    const rawName = safeProp(reason, 'name');
    const rawCode = safeProp(reason, 'code');
    const rawMessage = safeProp(reason, 'message');
    const rawStack = safeProp(reason, 'stack');
    const name = typeof rawName === 'string' && rawName ? rawName.slice(0, 64) : 'Error';
    const message = redactSecrets(typeof rawMessage === 'string' && rawMessage ? rawMessage : safeString(reason)).slice(0, MAX_MESSAGE_CHARS);
    const stack = typeof rawStack === 'string' && rawStack ? redactSecrets(rawStack).slice(0, MAX_STACK_CHARS) : undefined;
    return {
      name,
      ...(typeof rawCode === 'string' && rawCode ? { code: rawCode.slice(0, 64) } : {}),
      message,
      ...(stack ? { stack } : {}),
    };
  }
  return { name: 'Error', message: redactSecrets(safeString(reason)).slice(0, MAX_MESSAGE_CHARS) };
}

function buildReport(
  origin: ServerCrashReport['origin'],
  reason: unknown,
  context: { version: string; instanceId?: string; managedBy?: string; startedAtMs: number },
): Omit<ServerCrashReport, 'file'> {
  const mem = process.memoryUsage();
  const loop = loopHealth();
  return {
    at: new Date().toISOString(),
    origin,
    pid: process.pid,
    ...(context.instanceId ? { instanceId: context.instanceId } : {}),
    version: context.version,
    ...(context.managedBy ? { managedBy: context.managedBy } : {}),
    uptimeMs: Math.max(0, Date.now() - context.startedAtMs),
    error: serializeError(reason),
    memory: { rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, heapTotalBytes: mem.heapTotal },
    ...(loop.stalls > 0 || loop.recentLagMs > 0
      ? { loop: { stalls: loop.stalls, ...(loop.lastStallAt ? { lastStallAt: loop.lastStallAt } : {}), recentLagMs: loop.recentLagMs } }
      : {}),
  };
}

function diagnosticsDir(stateDir: string): string {
  const dir = join(stateDir, 'diagnostics');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Synchronously persists a fatal crash report and prunes older reports past `SERVER_BUDGET.crashReportsKept`. */
export function writeCrashReport(stateDir: string, report: Omit<ServerCrashReport, 'file'>): string | undefined {
  try {
    const dir = diagnosticsDir(stateDir);
    const stamp = report.at.replace(/[:.]/g, '-');
    const path = join(dir, `${CRASH_PREFIX}${stamp}-${report.pid}${CRASH_SUFFIX}`);
    writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    pruneCrashReports(dir, SERVER_BUDGET.crashReportsKept);
    return path;
  } catch {
    return undefined;
  }
}

function pruneCrashReports(dir: string, keep: number): void {
  try {
    const files = readdirSync(dir)
      .filter(name => name.startsWith(CRASH_PREFIX) && name.endsWith(CRASH_SUFFIX))
      .sort();
    for (const stale of files.slice(0, Math.max(0, files.length - keep))) {
      try { unlinkSync(join(dir, stale)); } catch { /* best-effort */ }
    }
  } catch { /* best-effort */ }
}

/** Appends an unhandled rejection summary asynchronously and compacts when past `2 * cap`. */
export async function recordUnhandledRejection(stateDir: string, report: Omit<ServerCrashReport, 'file'>): Promise<void> {
  try {
    const dir = join(stateDir, 'diagnostics');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, REJECTIONS_FILE);
    await appendFile(path, `${JSON.stringify(report)}\n`, { mode: 0o600 });
    const lines = (await readFile(path, 'utf8')).split('\n').filter(Boolean);
    if (lines.length > SERVER_BUDGET.unhandledRejectionsKept) {
      await writeFile(path, `${lines.slice(-SERVER_BUDGET.unhandledRejectionsKept).join('\n')}\n`, { mode: 0o600 });
    }
  } catch { /* best-effort */ }
}

/** Reads recent server crash reports, newest first. */
export function readRecentCrashes(stateDir: string, maxAgeMs = SERVER_BUDGET.recentCrashWindowMs, now = Date.now()): ServerCrashReport[] {
  const dir = join(stateDir, 'diagnostics');
  let names: string[];
  try {
    names = readdirSync(dir).filter(name => name.startsWith(CRASH_PREFIX) && name.endsWith(CRASH_SUFFIX)).sort().reverse();
  } catch {
    return [];
  }
  const cutoff = maxAgeMs > 0 ? now - maxAgeMs : 0;
  const out: ServerCrashReport[] = [];
  for (const name of names) {
    const file = join(dir, name);
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as ServerCrashReport;
      const atMs = Date.parse(parsed.at);
      if (!Number.isFinite(atMs) || (cutoff > 0 && atMs < cutoff)) continue;
      out.push({ ...parsed, file });
    } catch { /* ignore unreadable/corrupt file */ }
  }
  return out;
}

/** The most recent server crash within `maxAgeMs`, if any. */
export function latestCrash(stateDir: string, maxAgeMs = SERVER_BUDGET.recentCrashWindowMs, now = Date.now()): ServerCrashReport | undefined {
  return readRecentCrashes(stateDir, maxAgeMs, now)[0];
}

/** Short one-line summary of a crash error (`ERR_HTTP2_INVALID_STREAM: The stream has been destroyed`). */
export function formatCrashSummary(report: ServerCrashReport): string {
  const tag = report.error.code || report.error.name || 'Error';
  const msg = report.error.message.replace(/\s+/g, ' ').trim();
  const detail = msg && msg !== tag ? `${tag}: ${msg}` : tag;
  return detail.length > 140 ? `${detail.slice(0, 139)}…` : detail;
}

/**
 * Installs process-level crash observability:
 * - `uncaughtExceptionMonitor`: writes a crash report and a stamped stderr line without swallowing the crash.
 * - `unhandledRejection`: keeps the server alive (one stray background promise must not drop active sessions)
 *   while recording throttled rejections asynchronously to `diagnostics/unhandled-rejections.jsonl`.
 */
export function registerProcessCrashHandlers(context: {
  stateDir: string;
  version: string;
  instanceId: string;
  managedBy?: string;
  startedAtMs: number;
}): () => void {
  let windowStart = 0;
  let windowCount = 0;
  let writeChain = Promise.resolve();

  const onUncaught = (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => {
    try {
      const report = buildReport(origin === 'unhandledRejection' ? 'unhandledRejection' : 'uncaughtException', error, context);
      const file = writeCrashReport(context.stateDir, report);
      console.error(`[riffet] fatal ${origin}: ${formatCrashSummary(report)}${file ? ` (report: ${file})` : ''}`);
    } catch { /* monitor must never throw */ }
  };

  const onRejection = (reason: unknown) => {
    try {
      const report = buildReport('unhandledRejection', reason, context);
      console.error('[riffet] unhandled rejection:', formatCrashSummary(report));
      const now = Date.now();
      if (now - windowStart >= REJECTION_BURST_WINDOW_MS) { windowStart = now; windowCount = 0; }
      if (++windowCount > REJECTION_BURST_LIMIT) return;
      writeChain = writeChain.then(() => recordUnhandledRejection(context.stateDir, report)).catch(() => undefined);
    } catch { /* rejection handler must never escalate into uncaughtException */ }
  };

  process.on('uncaughtExceptionMonitor', onUncaught);
  process.on('unhandledRejection', onRejection);
  return () => {
    process.off('uncaughtExceptionMonitor', onUncaught);
    process.off('unhandledRejection', onRejection);
  };
}
