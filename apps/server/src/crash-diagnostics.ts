import { mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ID, SERVER_BUDGET } from '../../../packages/contracts/src/index.js';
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
  suspectedPluginId?: string;
  memory: { rssBytes: number; heapUsedBytes: number; heapTotalBytes: number };
  loop?: { stalls: number; lastStallAt?: string; recentLagMs: number };
  file?: string;
}

export interface CrashGuardRecord {
  at: string;
  action: 'disabled-plugin' | 'enabled-recovery';
  pluginId?: string;
  crashCount: number;
  latestCrashFile?: string;
}

const CRASH_PREFIX = 'crash-';
const CRASH_SUFFIX = '.json';
const REJECTIONS_FILE = 'unhandled-rejections.jsonl';
const CRASH_GUARD_FILE = 'crash-guard.json';
const isPluginId = (value: string): boolean => value.length > 0 && value.length <= 64 && PLUGIN_ID.test(value);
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

function normalizePath(value: string): string {
  const normalized = value.replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Extracts file paths from stack frames in top-to-bottom order, preserving spaces and Windows drive letters. */
function normalizedStackPaths(stack: string): string[] {
  const paths: string[] = [];
  for (const rawLine of stack.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const target = /\(([^()]+)\)\s*$/.exec(line)?.[1] ?? /^\s*at\s+(.+)$/.exec(line)?.[1];
    if (!target) continue;
    const stripped = target.trim().replace(/:\d+(?::\d+)?$/, '');
    if (stripped.startsWith('file://')) {
      try { paths.push(normalizePath(fileURLToPath(stripped))); } catch { /* ignore malformed URL */ }
    } else if (/^(?:\/|[a-zA-Z]:[\\/])/.test(stripped)) {
      paths.push(normalizePath(stripped));
    }
  }
  return paths;
}

function developmentPluginRoots(stateDir: string): Array<[string, string]> {
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, 'plugins.json'), 'utf8')) as { development?: Record<string, unknown> };
    if (!raw?.development || typeof raw.development !== 'object') return [];
    const entries: Array<[string, string]> = [];
    for (const [id, dir] of Object.entries(raw.development)) {
      if (!isPluginId(id) || typeof dir !== 'string' || !dir) continue;
      entries.push([id, normalizePath(resolve(dir))]);
      try {
        const real = normalizePath(realpathSync(dir));
        if (real !== entries.at(-1)![1]) entries.push([id, real]);
      } catch { /* directory may not exist */ }
    }
    return entries.sort((a, b) => b[1].length - a[1].length);
  } catch {
    return [];
  }
}

/**
 * Attributes a stack trace (top-most frame first) to an installed (`<stateDir>/plugins/<id>/...`),
 * cached development (`<stateDir>/plugin-cache/<id>/...`), or registered development plugin directory.
 */
export function attributePluginFromStack(stack: string | undefined, stateDir: string): string | undefined {
  if (!stack) return undefined;
  const frames = normalizedStackPaths(stack);
  if (!frames.length) return undefined;
  const roots = new Set<string>([normalizePath(resolve(stateDir))]);
  try { roots.add(normalizePath(realpathSync(stateDir))); } catch { /* ignore */ }
  const packagePrefixes = [...roots].flatMap(root => [`${root}/plugins/`, `${root}/plugin-cache/`]);
  const devRoots = developmentPluginRoots(stateDir);
  for (const frame of frames) {
    for (const prefix of packagePrefixes) {
      if (!frame.startsWith(prefix)) continue;
      const candidate = frame.slice(prefix.length).split('/')[0];
      if (candidate && isPluginId(candidate)) return candidate;
    }
    for (const [id, root] of devRoots) {
      if (frame === root || frame.startsWith(`${root}/`)) return id;
    }
  }
  return undefined;
}

function buildReport(
  origin: ServerCrashReport['origin'],
  reason: unknown,
  context: { stateDir: string; version: string; instanceId?: string; managedBy?: string; startedAtMs: number },
): Omit<ServerCrashReport, 'file'> {
  const mem = process.memoryUsage();
  const loop = loopHealth();
  const error = serializeError(reason);
  const suspectedPluginId = attributePluginFromStack(error.stack, context.stateDir);
  return {
    at: new Date().toISOString(),
    origin,
    pid: process.pid,
    ...(context.instanceId ? { instanceId: context.instanceId } : {}),
    version: context.version,
    ...(context.managedBy ? { managedBy: context.managedBy } : {}),
    uptimeMs: Math.max(0, Date.now() - context.startedAtMs),
    error,
    ...(suspectedPluginId ? { suspectedPluginId } : {}),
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
    names = readdirSync(dir)
      .filter(name => name.startsWith(CRASH_PREFIX) && name.endsWith(CRASH_SUFFIX) && name !== CRASH_GUARD_FILE)
      .sort().reverse();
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
  const base = msg && msg !== tag ? `${tag}: ${msg}` : tag;
  const detail = report.suspectedPluginId ? `${base} [plugin: ${report.suspectedPluginId}]` : base;
  return detail.length > 160 ? `${detail.slice(0, 159)}…` : detail;
}

/** Reads the last crash-loop protection action taken on this state directory, if any. */
export function readCrashGuard(stateDir: string): CrashGuardRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, 'diagnostics', CRASH_GUARD_FILE), 'utf8')) as CrashGuardRecord;
    if (!parsed || typeof parsed.at !== 'string' || !Number.isFinite(Date.parse(parsed.at))) return undefined;
    if (parsed.action !== 'disabled-plugin' && parsed.action !== 'enabled-recovery') return undefined;
    if (typeof parsed.crashCount !== 'number' || !Number.isFinite(parsed.crashCount) || parsed.crashCount < 1) return undefined;
    if (parsed.action === 'disabled-plugin' && (!parsed.pluginId || !isPluginId(parsed.pluginId))) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

/** Atomically persists the last crash-loop protection action so old crashes do not re-trigger after manual recovery. */
export function writeCrashGuard(stateDir: string, record: CrashGuardRecord): void {
  try {
    const dir = diagnosticsDir(stateDir);
    const target = join(dir, CRASH_GUARD_FILE);
    const temp = `${target}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, target);
  } catch { /* best-effort */ }
}

/**
 * Evaluates recent fatal crashes inside `SERVER_BUDGET.crashLoopWindowMs` (after the last recorded guard
 * action) and decides whether to disable a repeatedly crashing plugin or enable plugin recovery mode.
 */
export function evaluateCrashLoop(
  stateDir: string,
  now = Date.now(),
  currentState?: { isPluginDisabled?: (id: string) => boolean; recoveryEnabled?: boolean },
): CrashGuardRecord | undefined {
  const lastGuard = readCrashGuard(stateDir);
  const lastGuardMs = lastGuard ? Date.parse(lastGuard.at) : 0;
  const crashes = readRecentCrashes(stateDir, SERVER_BUDGET.crashLoopWindowMs, now)
    .filter(crash => crash.origin === 'uncaughtException' && Date.parse(crash.at) > (Number.isFinite(lastGuardMs) ? lastGuardMs : 0));
  if (!crashes.length) return undefined;
  const byPlugin = new Map<string, ServerCrashReport[]>();
  for (const crash of crashes) {
    if (!crash.suspectedPluginId) continue;
    if (currentState?.isPluginDisabled?.(crash.suspectedPluginId)) continue;
    const list = byPlugin.get(crash.suspectedPluginId) ?? [];
    list.push(crash);
    byPlugin.set(crash.suspectedPluginId, list);
  }
  for (const [pluginId, hits] of byPlugin) {
    if (hits.length >= SERVER_BUDGET.crashLoopPluginThreshold) {
      return {
        at: new Date(now).toISOString(),
        action: 'disabled-plugin',
        pluginId,
        crashCount: hits.length,
        ...(hits[0]?.file ? { latestCrashFile: hits[0].file } : {}),
      };
    }
  }
  if (!currentState?.recoveryEnabled && crashes.length >= SERVER_BUDGET.crashLoopRecoveryThreshold) {
    return {
      at: new Date(now).toISOString(),
      action: 'enabled-recovery',
      crashCount: crashes.length,
      ...(crashes[0]?.file ? { latestCrashFile: crashes[0].file } : {}),
    };
  }
  return undefined;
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
      const now = Date.now();
      if (now - windowStart >= REJECTION_BURST_WINDOW_MS) { windowStart = now; windowCount = 0; }
      // Throttle BEFORE `buildReport` so a rejection storm does not repeatedly read disk for plugin attribution.
      if (++windowCount > REJECTION_BURST_LIMIT) return;
      const report = buildReport('unhandledRejection', reason, context);
      console.error('[riffet] unhandled rejection:', formatCrashSummary(report));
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
