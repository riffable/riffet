import type { AwakeClock } from './awake-clock.js';
import type { TerminalSurfaceFrame } from './surface-grid.js';
import {
  SurfaceTracker,
  type SurfaceObservationContext,
  type SurfaceReading,
  type TuiSurfaceProfile,
} from './surface.js';

export interface SurfaceTraceHeader {
  readonly version: 1 | 2;
  readonly width: number;
  readonly height: number;
  readonly timestamp?: number;
  readonly backendId?: string;
  readonly cliVersion?: string;
  readonly title?: string;
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * Trace event channel code (aligned with `crates/riffet-mux/src/server.rs`):
 * `o` output, `r` resize, `k` keys, `p` paste metadata, `m` redacted mouse metadata,
 * `d` redacted surface decision/assertion event.
 */
export type SurfaceTraceEventType = 'o' | 'r' | 'k' | 'p' | 'm' | 'd';

export type SurfaceTraceEvent = readonly [number, SurfaceTraceEventType, string];

/** Redacted surface decision or replay assertion attached to a trace (`'d'` event). */
export interface SurfaceDecisionRecord {
  /** Frame identifier (`TerminalSurfaceFrame.frameId`) this decision/assertion targets. */
  readonly frameId?: number;
  /** Zero-based index into the replayed frame sequence when `frameId` is omitted. */
  readonly frameIndex?: number;
  /** Redacted stage or action tag (e.g. `'precheck'`, `'submit'`, `'overlay'`, `'interrupt'`). */
  readonly action?: string;
  readonly keyboard?: SurfaceReading['keyboard'];
  readonly foreground?: SurfaceReading['foreground'];
  readonly background?: SurfaceReading['background'];
  readonly draft?: SurfaceReading['draft'];
  /** Expected `reading.reason`; `null` explicitly asserts `reading.reason === undefined`. */
  readonly reason?: SurfaceReading['reason'] | null;
  /** Expected `reading.overlayTag`; `null` explicitly asserts `reading.overlayTag === undefined`. */
  readonly overlayTag?: string | null;
  /** Expected `reading.overlayDisposition`; `null` explicitly asserts `reading.overlayDisposition === undefined`. */
  readonly overlayDisposition?: SurfaceReading['overlayDisposition'] | null;
  readonly escalationReady?: boolean;
  /** Optional redacted driver verdict/outcome label (e.g. `'submitted'`, `'blocked'`, `'confirmed'`). */
  readonly outcome?: string;
}

export interface SurfaceDecisionMismatch {
  readonly field: 'keyboard' | 'foreground' | 'background' | 'draft' | 'reason' | 'overlayTag' | 'overlayDisposition' | 'escalationReady';
  readonly expected: unknown;
  readonly actual: unknown;
}

export interface SurfaceDecisionComparison {
  readonly ts: number;
  readonly recorded: SurfaceDecisionRecord;
  readonly frameId?: number;
  readonly actual?: SurfaceReading;
  readonly matched: boolean;
  readonly mismatches: readonly SurfaceDecisionMismatch[];
}

export interface SurfaceTraceReplayResult {
  readonly header: SurfaceTraceHeader;
  readonly events: readonly SurfaceTraceEvent[];
  readonly frames: readonly TerminalSurfaceFrame[];
  readonly entries: readonly SurfaceReplayEntry[];
  readonly decisions: readonly SurfaceDecisionComparison[];
  readonly allMatched: boolean;
}

export interface SurfaceTraceSnapshot {
  readonly event: string;
  readonly ts: number;
  readonly data?: string;
  readonly frame: TerminalSurfaceFrame;
}

export interface SurfaceReplayEntry {
  readonly frameId: number;
  readonly reading: SurfaceReading;
}

export interface ReplaySurfaceFramesOptions {
  readonly context?: (frame: TerminalSurfaceFrame, index: number) => SurfaceObservationContext;
  readonly unknownEscalationMs?: number;
  readonly clock?: Pick<AwakeClock, 'elapsedSince'>;
}

const VALID_EVENT_TYPES = new Set<SurfaceTraceEventType>(['o', 'r', 'k', 'p', 'm', 'd']);

function parseHeader(raw: unknown): SurfaceTraceHeader {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid surface trace header: expected JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 && obj.version !== 2) {
    throw new Error('Invalid surface trace header: version must be 1 or 2');
  }
  if (typeof obj.width !== 'number' || !Number.isSafeInteger(obj.width) || obj.width <= 0) {
    throw new Error('Invalid surface trace header: width must be a positive integer');
  }
  if (typeof obj.height !== 'number' || !Number.isSafeInteger(obj.height) || obj.height <= 0) {
    throw new Error('Invalid surface trace header: height must be a positive integer');
  }
  if (obj.timestamp !== undefined && (typeof obj.timestamp !== 'number' || !Number.isFinite(obj.timestamp))) {
    throw new Error('Invalid surface trace header: timestamp must be a finite number');
  }
  for (const field of ['backendId', 'cliVersion', 'title'] as const) {
    if (obj[field] !== undefined && typeof obj[field] !== 'string') {
      throw new Error(`Invalid surface trace header: ${field} must be a string`);
    }
  }
  let env: Record<string, string> | undefined;
  if (obj.env !== undefined) {
    if (!obj.env || typeof obj.env !== 'object' || Array.isArray(obj.env)) {
      throw new Error('Invalid surface trace header: env must be a string record');
    }
    env = {};
    for (const [k, v] of Object.entries(obj.env as Record<string, unknown>)) {
      if (typeof v !== 'string') throw new Error(`Invalid surface trace header: env.${k} must be a string`);
      env[k] = v;
    }
  }
  return {
    version: obj.version,
    width: obj.width,
    height: obj.height,
    ...(obj.timestamp !== undefined ? { timestamp: obj.timestamp } : {}),
    ...(obj.backendId !== undefined ? { backendId: obj.backendId as string } : {}),
    ...(obj.cliVersion !== undefined ? { cliVersion: obj.cliVersion as string } : {}),
    ...(obj.title !== undefined ? { title: obj.title as string } : {}),
    ...(env !== undefined ? { env } : {}),
  };
}

function parseEvent(raw: unknown, lineNumber: number): SurfaceTraceEvent {
  if (!Array.isArray(raw) || raw.length !== 3) {
    throw new Error(`Invalid surface trace event at line ${lineNumber}: expected [ts, type, payload]`);
  }
  const [ts, type, payload] = raw;
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) {
    throw new Error(`Invalid surface trace event at line ${lineNumber}: timestamp must be a non-negative number`);
  }
  if (typeof type !== 'string' || !VALID_EVENT_TYPES.has(type as SurfaceTraceEventType)) {
    throw new Error(`Invalid surface trace event at line ${lineNumber}: unsupported event type "${String(type)}"`);
  }
  if (typeof payload !== 'string') {
    throw new Error(`Invalid surface trace event at line ${lineNumber}: payload must be a string`);
  }
  return [ts, type as SurfaceTraceEventType, payload];
}

/** Parse a JSONL surface trace into its validated header and ordered event tuples. */
export function parseSurfaceTrace(jsonl: string): { header: SurfaceTraceHeader; events: SurfaceTraceEvent[] } {
  const lines = jsonl.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines.length === 0) throw new Error('Surface trace is empty');
  const header = parseHeader(JSON.parse(lines[0]!));
  const events: SurfaceTraceEvent[] = [];
  for (let i = 1; i < lines.length; i++) {
    events.push(parseEvent(JSON.parse(lines[i]!), i + 1));
  }
  return { header, events };
}

/** Serialize a surface trace header and events as deterministic NDJSON (JSONL). */
export function formatSurfaceTrace(header: SurfaceTraceHeader, events: readonly SurfaceTraceEvent[]): string {
  const validatedHeader = parseHeader(header);
  const lines = [JSON.stringify(validatedHeader)];
  for (let i = 0; i < events.length; i++) {
    lines.push(JSON.stringify(parseEvent(events[i], i + 2)));
  }
  return `${lines.join('\n')}\n`;
}

function sanitizeDecisionRecord(raw: unknown): SurfaceDecisionRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid surface decision record: expected JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const out: {
    frameId?: number;
    frameIndex?: number;
    action?: string;
    keyboard?: SurfaceReading['keyboard'];
    foreground?: SurfaceReading['foreground'];
    background?: SurfaceReading['background'];
    draft?: SurfaceReading['draft'];
    reason?: SurfaceReading['reason'] | null;
    overlayTag?: string | null;
    overlayDisposition?: SurfaceReading['overlayDisposition'] | null;
    escalationReady?: boolean;
    outcome?: string;
  } = {};

  if (obj.frameId !== undefined) {
    if (typeof obj.frameId !== 'number' || !Number.isSafeInteger(obj.frameId)) {
      throw new Error('Invalid surface decision record: frameId must be a safe integer');
    }
    out.frameId = obj.frameId;
  }
  if (obj.frameIndex !== undefined) {
    if (typeof obj.frameIndex !== 'number' || !Number.isSafeInteger(obj.frameIndex) || obj.frameIndex < 0) {
      throw new Error('Invalid surface decision record: frameIndex must be a non-negative integer');
    }
    out.frameIndex = obj.frameIndex;
  }
  for (const key of ['action', 'keyboard', 'foreground', 'background', 'draft', 'outcome'] as const) {
    if (obj[key] !== undefined) {
      if (typeof obj[key] !== 'string') {
        throw new Error(`Invalid surface decision record: ${key} must be a string`);
      }
      (out as Record<string, unknown>)[key] = obj[key];
    }
  }
  for (const key of ['reason', 'overlayTag', 'overlayDisposition'] as const) {
    if (obj[key] !== undefined) {
      if (obj[key] !== null && typeof obj[key] !== 'string') {
        throw new Error(`Invalid surface decision record: ${key} must be a string or null`);
      }
      (out as Record<string, unknown>)[key] = obj[key];
    }
  }
  if (obj.escalationReady !== undefined) {
    if (typeof obj.escalationReady !== 'boolean') {
      throw new Error('Invalid surface decision record: escalationReady must be a boolean');
    }
    out.escalationReady = obj.escalationReady;
  }
  return out;
}

/** Encode a redacted `SurfaceDecisionRecord` as a `'d'` surface trace event tuple. */
export function formatDecisionEvent(ts: number, record: SurfaceDecisionRecord): SurfaceTraceEvent {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) {
    throw new Error('Invalid surface decision event: timestamp must be a non-negative number');
  }
  const sanitized = sanitizeDecisionRecord(record);
  return [ts, 'd', JSON.stringify(sanitized)];
}

/**
 * Decode a `'d'` surface trace event into a validated `SurfaceDecisionRecord`.
 * Returns `undefined` for non-`'d'` trace events and throws on malformed `'d'` payloads.
 */
export function parseDecisionEvent(event: SurfaceTraceEvent): SurfaceDecisionRecord | undefined {
  if (event[1] !== 'd') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(event[2]);
  } catch (error) {
    throw new Error(`Invalid surface decision event JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return sanitizeDecisionRecord(parsed);
}

/**
 * Deterministically replay a sequence of captured frames through `SurfaceTracker`,
 * using frame timestamps directly unless a custom `AwakeClock` is supplied.
 */
export function replaySurfaceFrames(
  frames: readonly TerminalSurfaceFrame[],
  profile: TuiSurfaceProfile,
  options: ReplaySurfaceFramesOptions = {},
): SurfaceReplayEntry[] {
  const clock: Pick<AwakeClock, 'elapsedSince'> = options.clock
    ?? { elapsedSince: (since: number, now = since) => Math.max(0, now - since) };
  const tracker = new SurfaceTracker(profile, options.unknownEscalationMs, clock);
  return frames.map((frame, index) => {
    const context = options.context ? options.context(frame, index) : { nativeTurnOpen: false };
    const reading = tracker.observe(frame, context);
    return { frameId: frame.frameId, reading };
  });
}

function compareDecision(
  recorded: SurfaceDecisionRecord,
  actual: SurfaceReading | undefined,
): SurfaceDecisionMismatch[] | undefined {
  if (!actual) return undefined;
  let compared = false;
  const mismatches: SurfaceDecisionMismatch[] = [];
  const check = (
    field: SurfaceDecisionMismatch['field'],
    expected: unknown,
    actualValue: unknown,
  ) => {
    if (expected === undefined) return;
    compared = true;
    const normalizedExpected = expected === null ? undefined : expected;
    if (actualValue !== normalizedExpected) {
      mismatches.push({ field, expected, actual: actualValue });
    }
  };
  check('keyboard', recorded.keyboard, actual.keyboard);
  check('foreground', recorded.foreground, actual.foreground);
  check('background', recorded.background, actual.background);
  check('draft', recorded.draft, actual.draft);
  check('reason', recorded.reason, actual.reason);
  check('overlayTag', recorded.overlayTag, actual.overlayTag);
  check('overlayDisposition', recorded.overlayDisposition, actual.overlayDisposition);
  check('escalationReady', recorded.escalationReady, actual.escalationReady);
  // action and outcome are driver annotations, not assertions on a replayed reading.
  return compared ? mismatches : undefined;
}

/**
 * Parse a JSONL trace, replay `frames` through `SurfaceTracker`, and verify every `'d'` decision/assertion
 * event against the replayed `SurfaceReading`s.
 */
export function replaySurfaceTrace(
  jsonl: string,
  frames: readonly TerminalSurfaceFrame[],
  profile: TuiSurfaceProfile,
  options: ReplaySurfaceFramesOptions = {},
): SurfaceTraceReplayResult {
  const { header, events } = parseSurfaceTrace(jsonl);
  const entries = replaySurfaceFrames(frames, profile, options);
  const byFrameId = new Map<number, SurfaceReplayEntry>();
  for (const entry of entries) byFrameId.set(entry.frameId, entry);

  const decisions: SurfaceDecisionComparison[] = [];
  for (const event of events) {
    const recorded = parseDecisionEvent(event);
    if (!recorded) continue;
    const entry = recorded.frameId !== undefined
      ? byFrameId.get(recorded.frameId)
      : recorded.frameIndex !== undefined
        ? entries[recorded.frameIndex]
        : undefined;
    const mismatches = compareDecision(recorded, entry?.reading);
    decisions.push({
      ts: event[0],
      recorded,
      ...(entry !== undefined ? { frameId: entry.frameId, actual: entry.reading } : {}),
      matched: mismatches?.length === 0,
      mismatches: mismatches ?? [],
    });
  }

  return {
    header,
    events,
    frames,
    entries,
    decisions,
    allMatched: decisions.length > 0 && decisions.every(decision => decision.matched),
  };
}
