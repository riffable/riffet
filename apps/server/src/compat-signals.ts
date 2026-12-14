import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactSurfaceDriftSample, type SurfaceDriftMeta, type SurfaceReading, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import { SERVER_BUDGET } from '../../../packages/contracts/src/index.js';
import { compactSurfaceDrift, saveSurfaceDriftSample } from './surface-drift.js';

/**
 * Signs that an Agent CLI and Riffet's reading of it disagree, counted per day, backend and CLI version
 * (docs/guide/cli-compat.md §5.4). Counts only: no prompt, screen or answer text. Kept on this machine in
 * `diagnostics/compat-signals.json`, where `riffet doctor` reads them, and never sent anywhere.
 *
 * - `untested-version`: a CLI newer than its backend's `testedThrough` was found (once per version per process).
 * - `screen-drift`: a draft read from the screen differed from the text the transcript then recorded.
 * - `conservative-hold`: an untested version made Riffet hand a multi-step screen action to the terminal.
 * - `delivery-uncertain`: a message's delivery could not be confirmed (`docs/DELIVERY.md` §3).
 * - `surface-unknown`: an unrecognized keyboard, foreground or background state blocked an operation.
 * - `reconfigure-blocked`: a new block prevented Claude from applying pending settings.
 * - `receipt-orphan`: a submitted message's prompt hook did not match, or a session handoff released its unreceipted Run.
 */
export type CompatSignalKind = 'untested-version' | 'screen-drift' | 'conservative-hold' | 'delivery-uncertain'
  | 'surface-unknown' | 'reconfigure-blocked' | 'receipt-orphan';

export interface CompatSignalRow {
  /** UTC day, `YYYY-MM-DD`. */
  day: string;
  backendId: string;
  cliVersion?: string;
  kind: CompatSignalKind;
  count: number;
  lastAt: string;
}

const FILE = join('diagnostics', 'compat-signals.json');
const DAY_MS = 24 * 60 * 60_000;

let stateDir: string | undefined;
// perf-rules: allow trimmed to SERVER_BUDGET.compatSignalRows on every insert past it
let rows = new Map<string, CompatSignalRow>();
let flushTimer: NodeJS.Timeout | undefined;
/** The last version each backend's availability probe read, for signals raised where no version is at hand. */
// perf-rules: allow one entry per backend
const versions = new Map<string, string>();
// perf-rules: allow one entry per CLI version seen by this process, a handful per backend
const announced = new Set<string>();

const keyOf = (row: Pick<CompatSignalRow, 'day' | 'backendId' | 'cliVersion' | 'kind'>) => `${row.day}|${row.backendId}|${row.cliVersion ?? ''}|${row.kind}`;

function current(rowsIn: Iterable<CompatSignalRow>, now: number): CompatSignalRow[] {
  const oldest = new Date(now - SERVER_BUDGET.compatSignalDays * DAY_MS).toISOString().slice(0, 10);
  return [...rowsIn].filter(row => row.day >= oldest).sort((a, b) => b.lastAt.localeCompare(a.lastAt)).slice(0, SERVER_BUDGET.compatSignalRows);
}

/** Signals recorded on this machine within `SERVER_BUDGET.compatSignalDays`, newest first. */
export function readCompatSignals(dir: string, now = Date.now()): CompatSignalRow[] {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, FILE), 'utf8')) as { rows?: unknown };
    const valid = Array.isArray(parsed.rows) ? parsed.rows.filter((row): row is CompatSignalRow =>
      Boolean(row) && typeof row.day === 'string' && typeof row.backendId === 'string' && typeof row.kind === 'string'
      && Number.isSafeInteger(row.count) && typeof row.lastAt === 'string') : [];
    return current(valid, now);
  } catch {
    return [];
  }
}

/** Called once per sustained episode. Only the redacted sample crosses the diagnostics boundary. */
export function recordSurfaceUnknown(
  frame: TerminalSurfaceFrame, reading: SurfaceReading, meta: SurfaceDriftMeta, signalAlreadyCounted = false,
): void {
  if (!stateDir) return;
  try {
    const sample = redactSurfaceDriftSample(frame, reading, { ...meta, cliVersion: meta.cliVersion ?? versions.get(meta.backendId) });
    if (!sample) return;
    // An empty version suppresses the generic recorder's fallback to the original version string.
    if (!signalAlreadyCounted) recordCompatSignal(sample.backendId, 'surface-unknown', sample.cliVersion ?? '');
    saveSurfaceDriftSample(stateDir, sample);
  } catch {
    console.warn('[surface-drift] could not record local diagnostic');
  }
}

/** Called once by the server; before that, and in tests, recording is a no-op. */
export function configureCompatSignals(dir: string | undefined): void {
  stateDir = dir;
  rows = new Map(dir ? readCompatSignals(dir).map(row => [keyOf(row), row]) : []);
  if (dir) compactSurfaceDrift(dir);
}

export function recordCompatSignal(backendId: string, kind: CompatSignalKind, cliVersion = versions.get(backendId)): void {
  if (!stateDir) return;
  const at = new Date();
  const base = { day: at.toISOString().slice(0, 10), backendId, ...(cliVersion ? { cliVersion } : {}), kind };
  const key = keyOf(base);
  const previous = rows.get(key);
  rows.set(key, { ...base, count: (previous?.count ?? 0) + 1, lastAt: at.toISOString() });
  if (rows.size > SERVER_BUDGET.compatSignalRows) rows = new Map(current(rows.values(), at.getTime()).map(row => [keyOf(row), row]));
  flushTimer ??= setTimeout(flushCompatSignals, SERVER_BUDGET.compatSignalFlushMs);
  flushTimer.unref?.();
}

/** What an availability probe read: remembered for later signals, and an untested version is itself a signal. */
export function noteCliVersion(backendId: string, version: string | undefined, untested: boolean): void {
  if (!version) return;
  versions.set(backendId, version);
  if (!untested || announced.has(`${backendId}@${version}`)) return;
  announced.add(`${backendId}@${version}`);
  recordCompatSignal(backendId, 'untested-version', version);
}

export function flushCompatSignals(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = undefined;
  if (!stateDir) return;
  compactSurfaceDrift(stateDir);
  try {
    const target = join(stateDir, FILE);
    mkdirSync(join(stateDir, 'diagnostics'), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ version: 1, rows: current(rows.values(), Date.now()) })}\n`, { mode: 0o600 });
    renameSync(temporary, target);
  } catch (error) {
    console.warn('[compat-signals] could not save', error instanceof Error ? error.message : error);
  }
}

/** Saves what is pending and stops recording for `dir`; another server configured since is left alone. */
export function closeCompatSignals(dir: string): void {
  if (stateDir !== dir) return;
  flushCompatSignals();
  configureCompatSignals(undefined);
}
