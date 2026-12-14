import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSurfaceDriftSample, type SurfaceDriftSample, type SurfaceReading, type TerminalSurfaceFrame } from '@riffet/plugin-api/kit';
import { SERVER_BUDGET } from '../../../packages/contracts/src/index.js';

const SURFACE_DRIFT_FILE = join('diagnostics', 'surface-drift.json');
const SURFACE_DRIFT_TTL_MS = SERVER_BUDGET.compatSignalDays * 24 * 60 * 60_000;
// This local diagnostic ring has its own byte and sample budgets.
const SURFACE_DRIFT_MAX_BYTES = 64 * 1024;
const SURFACE_DRIFT_MAX_SAMPLE_BYTES = 12 * 1024;
const SURFACE_DRIFT_MAX_COUNT = 16;

interface StoredSurfaceDrift {
  at: number;
  sample: SurfaceDriftSample;
}

function encodeSurfaceDrift(records: readonly StoredSurfaceDrift[]): string {
  return `${JSON.stringify({ version: 1, samples: records })}\n`;
}

function loadSurfaceDrift(dir: string, now: number): { records: StoredSurfaceDrift[]; needsCompaction: boolean } {
  try {
    const fd = openSync(join(dir, SURFACE_DRIFT_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stats = fstatSync(fd);
      if (!stats.isFile()) return { records: [], needsCompaction: false };
      if (stats.size > SURFACE_DRIFT_MAX_BYTES) return { records: [], needsCompaction: true };
      const data = Buffer.alloc(SURFACE_DRIFT_MAX_BYTES + 1);
      const length = readSync(fd, data);
      if (length > SURFACE_DRIFT_MAX_BYTES) return { records: [], needsCompaction: true };
      const raw = data.toString('utf8', 0, length);
      const records: StoredSurfaceDrift[] = [];
      try {
        const parsed = JSON.parse(raw) as { samples?: unknown };
        const oldest = now - SURFACE_DRIFT_TTL_MS;
        if (Array.isArray(parsed?.samples)) {
          for (const record of parsed.samples.slice(0, SURFACE_DRIFT_MAX_COUNT)) {
            if (!record || !Number.isSafeInteger(record.at) || record.at < oldest || record.at > now) continue;
            const sample = parseSurfaceDriftSample(record.sample);
            if (!sample || records.some(entry => entry.sample.id === sample.id)) continue;
            const entry = { at: record.at, sample };
            if (Buffer.byteLength(JSON.stringify(entry)) <= SURFACE_DRIFT_MAX_SAMPLE_BYTES) records.push(entry);
          }
        }
      } catch { /* Drop malformed JSON at the next server compaction. */ }
      return { records, needsCompaction: (stats.mode & 0o777) !== 0o600 || encodeSurfaceDrift(records) !== raw };
    } finally { closeSync(fd); }
  } catch {
    return { records: [], needsCompaction: false };
  }
}

/** Reads the private, bounded local ring. Doctor uses only the validated fingerprints. */
export function readSurfaceDriftSamples(dir: string, now = Date.now()): StoredSurfaceDrift[] {
  return loadSurfaceDrift(dir, now).records;
}

function writeSurfaceDrift(dir: string, records: StoredSurfaceDrift[]): void {
  let serialized = encodeSurfaceDrift(records);
  while (Buffer.byteLength(serialized) > SURFACE_DRIFT_MAX_BYTES) {
    records.pop();
    serialized = encodeSurfaceDrift(records);
  }
  const diagnostics = join(dir, 'diagnostics');
  mkdirSync(diagnostics, { recursive: true, mode: 0o700 });
  const stats = lstatSync(diagnostics);
  if (!stats.isDirectory()) return;
  if ((stats.mode & 0o777) !== 0o700) chmodSync(diagnostics, 0o700);
  const target = join(dir, SURFACE_DRIFT_FILE);
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, serialized, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, target);
  } finally {
    try { unlinkSync(temporary); } catch { /* renamed or never created */ }
  }
}

export function saveSurfaceDriftSample(dir: string, candidate: SurfaceDriftSample): void {
  const sample = parseSurfaceDriftSample(candidate);
  if (!sample) return;
  const now = Date.now();
  const record = { at: now, sample };
  if (Buffer.byteLength(JSON.stringify(record)) > SURFACE_DRIFT_MAX_SAMPLE_BYTES) return;
  const previous = readSurfaceDriftSamples(dir, now).filter(entry => entry.sample.id !== sample.id);
  writeSurfaceDrift(dir, [record, ...previous].slice(0, SURFACE_DRIFT_MAX_COUNT));
}

export interface SurfaceDriftGroup {
  backendId: string;
  cliVersion?: string;
  reason?: string;
  stage?: string;
  count: number;
  latestAt: string;
  sampleIds: string[];
}

/**
 * A foreignDraft with the hardware cursor parked at the very start of the input box rarely comes from
 * a person typing; it usually means an unrecognized CLI ghost suggestion or placeholder blocked delivery.
 */
export function isSuspectComposerDraft(frame: TerminalSurfaceFrame, reading: SurfaceReading): boolean {
  const input = reading.zones.composer?.input;
  return reading.keyboard === 'main_composer'
    && reading.draft === 'foreignDraft'
    && Boolean(input)
    && frame.cursorVisible === true
    && frame.cursorX === input!.left
    && frame.cursorY === input!.top;
}

/** Groups retained local structural drift samples by backend, CLI version, reason, and stage. */
export function summarizeSurfaceDriftSamples(dir: string, now = Date.now()): SurfaceDriftGroup[] {
  const groups = new Map<string, { group: SurfaceDriftGroup; latestMs: number }>();
  for (const { at, sample } of readSurfaceDriftSamples(dir, now)) {
    const key = [sample.backendId, sample.cliVersion ?? '', sample.reason ?? '', sample.stage ?? ''].join('|');
    const existing = groups.get(key);
    const shortId = sample.id.slice(0, 12);
    if (existing) {
      existing.group.count += 1;
      existing.group.sampleIds.push(shortId);
      if (at > existing.latestMs) {
        existing.latestMs = at;
        existing.group.latestAt = new Date(at).toISOString();
      }
      continue;
    }
    groups.set(key, {
      latestMs: at,
      group: {
        backendId: sample.backendId,
        ...(sample.cliVersion ? { cliVersion: sample.cliVersion } : {}),
        ...(sample.reason ? { reason: sample.reason } : {}),
        ...(sample.stage ? { stage: sample.stage } : {}),
        count: 1,
        latestAt: new Date(at).toISOString(),
        sampleIds: [shortId],
      },
    });
  }
  return [...groups.values()]
    .sort((a, b) => b.group.count - a.group.count || b.latestMs - a.latestMs)
    .map(entry => entry.group);
}

/** The daemon prunes expired and invalid entries while it owns the state directory. */
export function compactSurfaceDrift(dir: string): void {
  const { records, needsCompaction } = loadSurfaceDrift(dir, Date.now());
  if (!needsCompaction) return;
  try { writeSurfaceDrift(dir, records); } catch { /* Local diagnostics are best-effort. */ }
}
