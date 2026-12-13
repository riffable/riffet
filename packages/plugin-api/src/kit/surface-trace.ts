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
 * Trace event channel code:
 * `o` output, `r` resize, `k` keys, `p` paste, `m` marker.
 */
export type SurfaceTraceEventType = 'o' | 'r' | 'k' | 'p' | 'm';

export type SurfaceTraceEvent = readonly [number, SurfaceTraceEventType, string];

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

const VALID_EVENT_TYPES = new Set<SurfaceTraceEventType>(['o', 'r', 'k', 'p', 'm']);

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
