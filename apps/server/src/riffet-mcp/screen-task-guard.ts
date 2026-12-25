import { createHash } from 'node:crypto';

/*
 * Stateful per-(sessionId, deviceId) safety guard for screen writes (Stage 3 P0):
 * - Prevents repeating an identical write on an unchanged screen (`REPEAT_WRITE_BLOCKED`).
 * - Forces a fresh `device_observe` after `DEVICE_RESULT_UNKNOWN` / `DEVICE_TIMEOUT`
 *   before any new write may run (`OBSERVE_REQUIRED_AFTER_UNKNOWN`).
 * Bounded to a fixed LRU table so memory never grows unboundedly across sessions.
 */

export type WriteOutcome = 'applied' | 'rejected' | 'unknown';
export type GuardBlockCode = 'REPEAT_WRITE_BLOCKED' | 'OBSERVE_REQUIRED_AFTER_UNKNOWN';

export type GuardDecision =
  | { ok: true }
  | { ok: false; code: GuardBlockCode; message: string };

interface GuardEntry {
  snapshotId?: string;
  fingerprint?: string;
  requiresObserve: boolean;
  unknownAtSnapshotId?: string;
  lastApplied?: { fingerprint: string; step: string };
}

const DEFAULT_MAX_KEYS = 64;
const UNOBSERVED_FP = '__unobserved__';
const NODE_KEYS = [
  'ref', 'role', 'text', 'desc', 'hint', 'resourceId', 'bounds', 'in',
  'clickable', 'longClickable', 'editable', 'scrollable', 'checked',
  'selected', 'focused', 'disabled', 'secret', 'textTruncated', 'rowIndex',
] as const;

export function guardKey(sessionId: string, deviceId: string): string {
  return `${sessionId}\0${deviceId}`;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

function canonicalStep(step: string | Record<string, unknown>): string {
  return typeof step === 'string' ? step : stableJson(step);
}

/** Stable signature for a screen write tool call, ignoring volatile fields like `observe` and `snapshotId`. */
export function canonicalStepSignature(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'device_act') {
    return stableJson({ tool: toolName, steps: args.steps ?? [] });
  }
  if (toolName === 'device_launch_app') {
    return stableJson({ tool: toolName, package: args.package, name: args.name });
  }
  return stableJson({ tool: toolName, args });
}

function normalizeNode(node: unknown): Record<string, unknown> | unknown {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of NODE_KEYS) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  return out;
}

function normalizeWindow(win: unknown): unknown {
  if (!win || typeof win !== 'object' || Array.isArray(win)) return win;
  const w = win as Record<string, unknown>;
  const base = {
    id: w.id,
    type: w.type,
    package: w.package,
    title: w.title,
    active: w.active,
    truncated: w.truncated,
  };
  if (Array.isArray(w.nodes)) {
    return { ...base, nodes: w.nodes.map(normalizeNode) };
  }
  if (Array.isArray(w.columns) && Array.isArray(w.rows)) {
    return { ...base, columns: w.columns, rows: w.rows };
  }
  return base;
}

/**
 * Computes a stable content fingerprint for a screen observation, ignoring volatile `snapshotId`
 * so two reads of an unchanged screen yield the same fingerprint. Returns `undefined` when an
 * incremental diff reports zero changes (keeping the previously observed fingerprint).
 */
export function fingerprintObservation(observation: Record<string, unknown> | undefined): string | undefined {
  if (!observation) return undefined;
  const header = {
    package: observation.package,
    app: observation.app,
    frontPackage: observation.frontPackage,
    foreground: observation.foreground,
    keyboard: observation.keyboard,
    secure: observation.secure,
    blocked: observation.blocked,
  };
  if (Array.isArray(observation.windows)) {
    const payload = stableJson({ ...header, windows: observation.windows.map(normalizeWindow) });
    return createHash('sha256').update(payload).digest('hex').slice(0, 24);
  }
  if (observation.diff && typeof observation.diff === 'object' && !Array.isArray(observation.diff)) {
    const diff = observation.diff as Record<string, unknown>;
    const added = Array.isArray(diff.added) ? diff.added : [];
    const changed = Array.isArray(diff.changed) ? diff.changed : [];
    const removed = Array.isArray(diff.removed) ? diff.removed : [];
    if (!added.length && !changed.length && !removed.length) return undefined;
    const payload = stableJson({ ...header, base: observation.base, diff: { added, changed, removed }, snapshotId: observation.snapshotId });
    return createHash('sha256').update(payload).digest('hex').slice(0, 24);
  }
  const hasHeader = Object.values(header).some(v => v !== undefined);
  if (hasHeader) {
    return createHash('sha256').update(stableJson(header)).digest('hex').slice(0, 24);
  }
  return typeof observation.snapshotId === 'string' && observation.snapshotId ? `snap:${observation.snapshotId}` : undefined;
}

export class ScreenTaskGuard {
  private readonly entries = new Map<string, GuardEntry>();
  private readonly maxKeys: number;

  constructor(maxKeys = DEFAULT_MAX_KEYS) {
    this.maxKeys = Math.max(1, Math.trunc(maxKeys));
  }

  get size(): number {
    return this.entries.size;
  }

  requiresObserve(key: string): boolean {
    return this.touch(key)?.requiresObserve === true;
  }

  currentFingerprint(key: string): string | undefined {
    return this.touch(key)?.fingerprint;
  }

  currentSnapshotId(key: string): string | undefined {
    return this.touch(key)?.snapshotId;
  }

  beforeWrite(key: string, fingerprint: string | undefined, step: string | Record<string, unknown>): GuardDecision {
    const entry = this.touch(key);
    if (entry?.requiresObserve) {
      return {
        ok: false,
        code: 'OBSERVE_REQUIRED_AFTER_UNKNOWN',
        message: 'Previous screen write ended with an unknown or timed-out outcome; call device_observe to obtain a fresh snapshotId before writing again.',
      };
    }
    const fp = fingerprint || entry?.fingerprint;
    if (!fp) return { ok: true };
    const sig = canonicalStep(step);
    if (entry?.lastApplied && entry.lastApplied.fingerprint === fp && entry.lastApplied.step === sig) {
      return {
        ok: false,
        code: 'REPEAT_WRITE_BLOCKED',
        message: 'Identical screen write blocked on an unchanged screen; observe the screen or choose a different step.',
      };
    }
    return { ok: true };
  }

  recordObserve(key: string, snapshotId: string | undefined, fingerprint: string | undefined): void {
    const entry = this.ensure(key);
    const freshSnap = typeof snapshotId === 'string' && snapshotId.length > 0 ? snapshotId : undefined;
    if (freshSnap) {
      if (entry.requiresObserve && freshSnap !== entry.unknownAtSnapshotId) {
        entry.requiresObserve = false;
        entry.unknownAtSnapshotId = undefined;
      }
      entry.snapshotId = freshSnap;
    }
    if (fingerprint) {
      if (entry.lastApplied && entry.lastApplied.fingerprint !== fingerprint) {
        entry.lastApplied = undefined;
      }
      entry.fingerprint = fingerprint;
    }
  }

  recordWriteOutcome(
    key: string,
    fingerprint: string | undefined,
    step: string | Record<string, unknown>,
    outcome: WriteOutcome,
    postWriteObserved = true,
  ): void {
    const entry = this.ensure(key);
    const fp = fingerprint || entry.fingerprint;
    const sig = canonicalStep(step);
    if (outcome === 'unknown') {
      entry.requiresObserve = true;
      entry.unknownAtSnapshotId = entry.snapshotId;
      entry.lastApplied = undefined;
      return;
    }
    if (outcome === 'applied') {
      entry.lastApplied = postWriteObserved && fp ? { fingerprint: fp, step: sig } : undefined;
    }
  }

  clear(key: string): void {
    this.entries.delete(key);
  }

  private touch(key: string): GuardEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  private ensure(key: string): GuardEntry {
    const existing = this.touch(key);
    if (existing) return existing;
    const created: GuardEntry = { requiresObserve: false };
    this.entries.set(key, created);
    while (this.entries.size > this.maxKeys) {
      // Never evict an entry awaiting post-unknown observation; fail closed on unknown writes.
      let victim: string | undefined;
      for (const [k, entry] of this.entries) {
        if (k !== key && !entry.requiresObserve) {
          victim = k;
          break;
        }
      }
      if (victim === undefined) break;
      this.entries.delete(victim);
    }
    return created;
  }
}
