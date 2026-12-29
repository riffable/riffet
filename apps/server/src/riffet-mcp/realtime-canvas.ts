import { toolObject as object, type ToolDefinition } from '../assistant-capability.js';
import type { Auth, PublicDevice } from '../auth.js';
import { AppError } from '../errors.js';
import type { DeviceChannel, StoredDeviceCall } from './devices.js';
import { isT2BlockedPackage } from './t2-bridge.js';
import { errorResult, type McpToolResult } from './tool-catalog.js';
import { REALTIME_CANVAS_BUDGET } from '../../../../packages/contracts/src/budgets.js';

/*
 * Independent MCP channel for Realtime Canvas Mode (`riffet.mobile.realtime-canvas`).
 *
 * Bridges low-frequency cloud L1 tactical orchestration (`device_realtime_start`,
 * `device_realtime_summary`, `device_realtime_intent`, `device_realtime_stop`) over the existing
 * `plugin.call` device channel while enforcing three hard boundaries:
 *   1. Finance / payment packages and disabled/unauthorized devices are refused before dispatch;
 *   2. High-FPS raw frames are NEVER returned into LLM context (compact `L0StateSummary v1` JSON only);
 *   3. High-frequency `summary`/`intent` calls stay ephemeral (zero SQLite audit writes), while
 *      lifecycle `start`/`stop` transitions leave durable audit records.
 */

export const REALTIME_CANVAS_PLUGIN_ID = 'riffet.mobile.realtime-canvas';

export const REALTIME_CANVAS_TOOL_NAMES: ReadonlySet<string> = new Set([
  'device_realtime_start',
  'device_realtime_summary',
  'device_realtime_intent',
  'device_realtime_stop',
]);

export const REALTIME_INTENT_MODES = [
  'engage',
  'retreat',
  'roam',
  'farm',
  'objective',
  'hold',
  'fallback',
] as const;

export const REALTIME_FALLBACK_MODES = ['hold', 'retreat', 'roam'] as const;

const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const FORBIDDEN_SUMMARY_IMAGE_KEYS = ['frame', 'rawFrame', 'image', 'jpegBase64', 'rgb24Base64', 'dataBase64'] as const;
const MAX_TIMEOUT_SECONDS = 60;
const MIN_FRAME_EDGE = 64;
const MIN_LEASE_MS = 100;
const MIN_RETREAT_HP = 10;
const MAX_RETREAT_HP = 60;
const MAX_ID_CHARS = 96;
const MAX_HINT_CHARS = 120;
const MAX_REASON_CHARS = 200;

/**
 * Only expose realtime canvas tools to conversations that hold an Android device explicitly
 * reporting `plugin.call` and an enabled `riffet.mobile.realtime-canvas` plugin.
 */
export function hasRealtimeCanvasDevice(device: PublicDevice | undefined): boolean {
  if (!device || device.platform !== 'android') return false;
  if (!(device.capabilities ?? []).includes('plugin.call')) return false;
  return (device.mobilePlugins ?? []).some(
    plugin => plugin.id === REALTIME_CANVAS_PLUGIN_ID && plugin.enabled === true,
  );
}

interface RealtimeToolSpec {
  name: string;
  description: string;
  properties: Record<string, unknown>;
  required?: string[];
}

const ERRORS = 'Errors: DEVICE_NOT_ALLOWED (control off, plugin disabled, package not allowlisted, or finance package blocked), DEVICE_HANDOFF_REQUIRED (anti-IAP payment fuse), DEVICE_STOPPED (owner emergency stop), DEVICE_BUSY (screen lease held by audit mode or another session), STALE_INTENT, NO_ACTIVE_SESSION, INVALID_ARGUMENT, DEVICE_UNREACHABLE, DEVICE_TIMEOUT.';

export const REALTIME_CANVAS_TOOL_SPECS: readonly RealtimeToolSpec[] = [
  {
    name: 'device_realtime_start',
    description: `Start an on-device Realtime Canvas session for an owner-allowlisted app, acquiring an exclusive main-screen ScreenArbiter lease (mutually exclusive with Audit Mode). Finance and payment packages are refused. ${ERRORS}`,
    properties: {
      packageName: { type: 'string', description: 'Owner-allowlisted Android package name, e.g. space.ekza.omoba.beta.' },
      width: { type: 'integer', minimum: MIN_FRAME_EDGE, maximum: REALTIME_CANVAS_BUDGET.maxFrameWidth, description: `On-device L0 frame width; default ${REALTIME_CANVAS_BUDGET.defaultFrameWidth}.` },
      height: { type: 'integer', minimum: MIN_FRAME_EDGE, maximum: REALTIME_CANVAS_BUDGET.maxFrameHeight, description: `On-device L0 frame height; default ${REALTIME_CANVAS_BUDGET.defaultFrameHeight}.` },
      fps: { type: 'integer', minimum: 1, maximum: REALTIME_CANVAS_BUDGET.maxFps, description: 'On-device L0 target FPS; default 30.' },
      leaseMs: { type: 'integer', minimum: MIN_LEASE_MS, maximum: REALTIME_CANVAS_BUDGET.maxLeaseMs, description: `Multi-touch watchdog lease in ms; default ${REALTIME_CANVAS_BUDGET.defaultLeaseMs}.` },
      heartbeatMs: { type: 'integer', minimum: REALTIME_CANVAS_BUDGET.minHeartbeatMs, maximum: REALTIME_CANVAS_BUDGET.maxHeartbeatMs, description: `L0-L1 heartbeat budget in ms; default ${REALTIME_CANVAS_BUDGET.defaultHeartbeatMs}.` },
      displayId: { type: 'integer', minimum: 0, description: 'Target display id; default 0 (main display).' },
    },
    required: ['packageName'],
  },
  {
    name: 'device_realtime_summary',
    description: `Read the latest compact L0StateSummary v1 JSON from an active Realtime Canvas session. Ephemeral (no SQLite audit write) and strictly image-free to protect LLM context budgets. ${ERRORS}`,
    properties: {},
  },
  {
    name: 'device_realtime_intent',
    description: `Atomically hot-swap an L1TacticalIntent v1 policy into the running on-device L0 loop without blocking touch continuity. Enforces based_on_seq freshness (lag <= ${REALTIME_CANVAS_BUDGET.maxIntentSeqLag}) and TTL bounds (${REALTIME_CANVAS_BUDGET.minIntentTtlMs}..${REALTIME_CANVAS_BUDGET.maxIntentTtlMs} ms) with automatic safe fallback on expiry. Ephemeral (no SQLite audit write). ${ERRORS}`,
    properties: {
      intent_id: { type: 'string', description: 'Unique tactical intent id (1..96 chars).' },
      based_on_seq: { type: 'integer', minimum: 0, description: 'Latest L0 summary seq this decision is based on.' },
      ttl_ms: { type: 'integer', minimum: REALTIME_CANVAS_BUDGET.minIntentTtlMs, maximum: REALTIME_CANVAS_BUDGET.maxIntentTtlMs, description: 'Intent lifetime in milliseconds before safe fallback activates.' },
      mode: { type: 'string', enum: [...REALTIME_INTENT_MODES], description: 'High-level tactical mode.' },
      aggression: { type: 'number', minimum: 0, maximum: 1, description: 'Aggression scalar in [0, 1].' },
      retreat_hp: { type: 'integer', minimum: MIN_RETREAT_HP, maximum: MAX_RETREAT_HP, description: 'HP percentage threshold [10..60] triggering defensive retreat.' },
      target_hint: { type: 'string', description: 'Optional short objective hint (max 120 chars).' },
      fallback_on_expire: { type: 'string', enum: [...REALTIME_FALLBACK_MODES], description: 'Safe mode applied automatically if TTL expires; default hold.' },
    },
    required: ['intent_id', 'based_on_seq', 'ttl_ms', 'mode', 'aggression', 'retreat_hp'],
  },
  {
    name: 'device_realtime_stop',
    description: `Gracefully stop the active Realtime Canvas session, release all multi-touch pointer slots and return the ScreenArbiter lease. Idempotent and audited. ${ERRORS}`,
    properties: {
      reason: { type: 'string', description: 'Optional stop reason recorded in telemetry (max 200 chars).' },
    },
  },
];

/** Tool definitions for `tools/list`, scoped to the conversation's eligible Android devices. */
export function realtimeCanvasToolDefinitions(
  devices: readonly string[],
  names: Record<string, string>,
): ToolDefinition[] {
  return REALTIME_CANVAS_TOOL_SPECS.map(spec => {
    const common = {
      device: {
        type: 'string',
        ...(devices.length ? { enum: [...devices] } : {}),
        description: `Target paired Android device id${devices.length > 1 ? `: ${devices.map(id => `${id} (${names[id] ?? id})`).join(', ')}` : ''}.${devices.length === 1 ? ' May be omitted.' : ''}`,
      },
      timeoutSeconds: { type: 'number', minimum: 1, maximum: MAX_TIMEOUT_SECONDS, description: 'How long to wait for the device, in seconds.' },
    };
    return {
      name: spec.name,
      description: spec.description,
      inputSchema: object(
        { ...spec.properties, ...common },
        [...(spec.required ?? []), ...(devices.length > 1 ? ['device'] : [])],
      ),
    };
  });
}

// ---------------------------------------------------------------------------
// Strict argument validation (pure)
// ---------------------------------------------------------------------------

const invalid = (message: string): AppError => new AppError('INVALID_ARGUMENT', message);
const given = (value: unknown): boolean => value !== undefined && value !== null;

function intField(value: unknown, name: string, min: number, max: number): number | undefined {
  if (!given(value)) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function parseTimeoutSeconds(raw: unknown, fallback: number): number {
  if (!given(raw)) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1 || raw > MAX_TIMEOUT_SECONDS) {
    throw invalid(`timeoutSeconds must be a number from 1 to ${MAX_TIMEOUT_SECONDS}`);
  }
  return raw;
}

export interface ParsedRealtimeStartArgs {
  packageName: string;
  width: number;
  height: number;
  fps: number;
  leaseMs: number;
  heartbeatMs: number;
  displayId: number;
}

export function parseRealtimeStartArgs(input: Record<string, unknown>): ParsedRealtimeStartArgs {
  const packageName = typeof input.packageName === 'string' ? input.packageName.trim() : '';
  if (!packageName || packageName.length > 255 || !PACKAGE_RE.test(packageName)) {
    throw invalid('packageName must be a valid Android package name');
  }
  if (isT2BlockedPackage(packageName)) {
    throw new AppError('DEVICE_NOT_ALLOWED', `Package ${packageName} is blocked for realtime canvas control`, 403);
  }
  return {
    packageName,
    width: intField(input.width, 'width', MIN_FRAME_EDGE, REALTIME_CANVAS_BUDGET.maxFrameWidth) ?? REALTIME_CANVAS_BUDGET.defaultFrameWidth,
    height: intField(input.height, 'height', MIN_FRAME_EDGE, REALTIME_CANVAS_BUDGET.maxFrameHeight) ?? REALTIME_CANVAS_BUDGET.defaultFrameHeight,
    fps: intField(input.fps, 'fps', 1, REALTIME_CANVAS_BUDGET.maxFps) ?? 30,
    leaseMs: intField(input.leaseMs, 'leaseMs', MIN_LEASE_MS, REALTIME_CANVAS_BUDGET.maxLeaseMs) ?? REALTIME_CANVAS_BUDGET.defaultLeaseMs,
    heartbeatMs: intField(input.heartbeatMs, 'heartbeatMs', REALTIME_CANVAS_BUDGET.minHeartbeatMs, REALTIME_CANVAS_BUDGET.maxHeartbeatMs) ?? REALTIME_CANVAS_BUDGET.defaultHeartbeatMs,
    displayId: intField(input.displayId, 'displayId', 0, 1024) ?? 0,
  };
}

export function parseRealtimeSummaryArgs(input: Record<string, unknown>): Record<string, never> {
  for (const key of ['includeRawFrame', 'includeImage', 'includeFrame', 'rawFrame']) {
    if (input[key] === true) {
      throw invalid(`${key} is not supported: device_realtime_summary never streams raw frames into LLM context`);
    }
  }
  return {};
}

export interface ParsedRealtimeIntentArgs {
  intent_id: string;
  based_on_seq: number;
  ttl_ms: number;
  mode: (typeof REALTIME_INTENT_MODES)[number];
  aggression: number;
  retreat_hp: number;
  target_hint?: string;
  fallback_on_expire: (typeof REALTIME_FALLBACK_MODES)[number];
}

export function parseRealtimeIntentArgs(input: Record<string, unknown>): ParsedRealtimeIntentArgs {
  const rawId = input.intent_id ?? input.intentId;
  const intentId = typeof rawId === 'string' ? rawId.trim() : '';
  if (!intentId || intentId.length > MAX_ID_CHARS) {
    throw invalid(`intent_id must be a non-empty string of at most ${MAX_ID_CHARS} characters`);
  }
  const rawSeq = input.based_on_seq ?? input.basedOnSeq;
  const basedOnSeq = intField(rawSeq, 'based_on_seq', 0, Number.MAX_SAFE_INTEGER);
  if (basedOnSeq === undefined) throw invalid('based_on_seq is required');

  const rawTtl = input.ttl_ms ?? input.ttlMs;
  const ttlMs = intField(rawTtl, 'ttl_ms', REALTIME_CANVAS_BUDGET.minIntentTtlMs, REALTIME_CANVAS_BUDGET.maxIntentTtlMs);
  if (ttlMs === undefined) throw invalid('ttl_ms is required');

  const mode = typeof input.mode === 'string' ? input.mode.trim() : '';
  if (!(REALTIME_INTENT_MODES as readonly string[]).includes(mode)) {
    throw invalid(`mode must be one of ${REALTIME_INTENT_MODES.join(', ')}`);
  }

  const aggression = input.aggression;
  if (typeof aggression !== 'number' || !Number.isFinite(aggression) || aggression < 0 || aggression > 1) {
    throw invalid('aggression must be a finite number from 0 to 1');
  }

  const rawRetreatHp = input.retreat_hp ?? input.retreatHp;
  const retreatHp = intField(rawRetreatHp, 'retreat_hp', MIN_RETREAT_HP, MAX_RETREAT_HP);
  if (retreatHp === undefined) throw invalid('retreat_hp is required');

  const rawHint = input.target_hint ?? input.targetHint;
  let targetHint: string | undefined;
  if (given(rawHint)) {
    if (typeof rawHint !== 'string' || rawHint.trim().length > MAX_HINT_CHARS) {
      throw invalid(`target_hint must be a string of at most ${MAX_HINT_CHARS} characters`);
    }
    targetHint = rawHint.trim() || undefined;
  }

  const rawFallback = input.fallback_on_expire ?? input.fallbackOnExpire
    ?? (input.fallback && typeof input.fallback === 'object' && !Array.isArray(input.fallback)
      ? ((input.fallback as Record<string, unknown>).on_expire ?? (input.fallback as Record<string, unknown>).onExpire)
      : undefined)
    ?? 'hold';
  const fallbackOnExpire = typeof rawFallback === 'string' ? rawFallback.trim() : '';
  if (!(REALTIME_FALLBACK_MODES as readonly string[]).includes(fallbackOnExpire)) {
    throw invalid(`fallback_on_expire must be one of ${REALTIME_FALLBACK_MODES.join(', ')}`);
  }

  const payload: ParsedRealtimeIntentArgs = {
    intent_id: intentId,
    based_on_seq: basedOnSeq,
    ttl_ms: ttlMs,
    mode: mode as ParsedRealtimeIntentArgs['mode'],
    aggression,
    retreat_hp: retreatHp,
    ...(targetHint ? { target_hint: targetHint } : {}),
    fallback_on_expire: fallbackOnExpire as ParsedRealtimeIntentArgs['fallback_on_expire'],
  };
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > REALTIME_CANVAS_BUDGET.maxIntentBytes) {
    throw invalid(`intent payload exceeds budget of ${REALTIME_CANVAS_BUDGET.maxIntentBytes} bytes`);
  }
  return payload;
}

export function parseRealtimeStopArgs(input: Record<string, unknown>): { reason?: string } {
  if (!given(input.reason)) return {};
  if (typeof input.reason !== 'string' || input.reason.trim().length > MAX_REASON_CHARS) {
    throw invalid(`reason must be a string of at most ${MAX_REASON_CHARS} characters`);
  }
  const trimmed = input.reason.trim();
  return trimmed ? { reason: trimmed } : {};
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export interface CallRealtimeCanvasToolOptions {
  auth: Pick<Auth, 'device'>;
  devicesChannel: Pick<DeviceChannel, 'call' | 'audit'>;
  devices: readonly string[];
  sessionId: string;
  name: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
}

function resolveDeviceId(args: Record<string, unknown>, devices: readonly string[]): string {
  const requested = typeof args.device === 'string' && args.device.length ? args.device : undefined;
  if (requested === undefined && devices.length !== 1) {
    throw invalid(`device is required: one of ${devices.join(', ')}`);
  }
  const deviceId = requested ?? devices[0]!;
  if (!devices.includes(deviceId)) {
    throw new AppError('DEVICE_NOT_ALLOWED', `${deviceId} is not one of this conversation's devices (${devices.join(', ')})`, 403);
  }
  return deviceId;
}

function checkSummaryPayload(result: Record<string, unknown>): void {
  const candidates: Array<Record<string, unknown>> = [result];
  if (result.summary && typeof result.summary === 'object' && !Array.isArray(result.summary)) {
    candidates.push(result.summary as Record<string, unknown>);
  }
  for (const obj of candidates) {
    for (const forbidden of FORBIDDEN_SUMMARY_IMAGE_KEYS) {
      if (obj[forbidden] !== undefined) {
        throw new AppError('SUMMARY_BUDGET_EXCEEDED', `Realtime summary must not carry raw frame field '${forbidden}'`, 502);
      }
    }
  }
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > REALTIME_CANVAS_BUDGET.maxSummaryBytes) {
    throw new AppError(
      'SUMMARY_BUDGET_EXCEEDED',
      `Realtime summary exceeds ${REALTIME_CANVAS_BUDGET.maxSummaryBytes} byte budget`,
      502,
    );
  }
}

function recordLifecycleAudit(
  audit: DeviceChannel['audit'],
  sessionId: string,
  deviceId: string,
  op: 'start' | 'stop',
  call: StoredDeviceCall,
  packageName?: string,
): void {
  const outcome = call.receipt?.outcome;
  const code = !outcome ? (call.error?.code ?? 'DEVICE_UNREACHABLE') : (!outcome.ok ? outcome.code : undefined);
  audit.add({
    sessionId,
    deviceId,
    kind: 'act',
    ...(packageName ? { package: packageName } : {}),
    steps: [{ action: op === 'start' ? 'realtime_start' : 'realtime_stop', ...(code ? { code } : {}) }],
    ok: !code,
    ...(code ? { code } : {}),
  });
}

/** Dispatch one of the four `device_realtime_*` tools over `plugin.call`. */
export async function callRealtimeCanvasTool(options: CallRealtimeCanvasToolOptions): Promise<McpToolResult> {
  const { auth, devicesChannel, devices, sessionId, name, args, signal } = options;
  try {
    const deviceId = resolveDeviceId(args, devices);
    const device = auth.device(deviceId);
    if (!device) return errorResult('DEVICE_NOT_ALLOWED', `Device ${deviceId} is not paired`);
    if (device.allowControl !== true) {
      return errorResult('DEVICE_NOT_ALLOWED', `${device.name} does not allow being controlled; the user can turn it on in the Riffet app on that device`);
    }
    if (!(device.capabilities ?? []).includes('plugin.call')) {
      return errorResult('DEVICE_CAPABILITY_MISSING', `${device.name} does not offer plugin.call right now`);
    }
    if (!hasRealtimeCanvasDevice(device)) {
      return errorResult('DEVICE_NOT_ALLOWED', `${device.name} has not enabled the ${REALTIME_CANVAS_PLUGIN_ID} plugin`);
    }

    let op: 'start' | 'summary' | 'intent' | 'stop';
    let opArgs: Record<string, unknown>;
    let defaultTimeoutSeconds: number;
    let auditPackage: string | undefined;

    switch (name) {
      case 'device_realtime_start': {
        op = 'start';
        const parsed = parseRealtimeStartArgs(args);
        opArgs = { ...parsed };
        auditPackage = parsed.packageName;
        defaultTimeoutSeconds = 15;
        break;
      }
      case 'device_realtime_summary': {
        op = 'summary';
        opArgs = parseRealtimeSummaryArgs(args);
        defaultTimeoutSeconds = 8;
        break;
      }
      case 'device_realtime_intent': {
        op = 'intent';
        opArgs = { ...parseRealtimeIntentArgs(args) };
        defaultTimeoutSeconds = 8;
        break;
      }
      case 'device_realtime_stop': {
        op = 'stop';
        opArgs = parseRealtimeStopArgs(args);
        defaultTimeoutSeconds = 15;
        break;
      }
      default:
        return errorResult('TOOL_NOT_FOUND', `${name} is not a realtime canvas tool`);
    }

    const timeoutSeconds = parseTimeoutSeconds(args.timeoutSeconds, defaultTimeoutSeconds);
    const call = await devicesChannel.call({
      sessionId,
      deviceId,
      capability: 'plugin.call',
      args: { pluginId: REALTIME_CANVAS_PLUGIN_ID, op, args: opArgs },
      timeoutMs: timeoutSeconds * 1000,
      ...(signal ? { signal } : {}),
    });

    if (op === 'start' || op === 'stop') {
      recordLifecycleAudit(devicesChannel.audit, sessionId, deviceId, op, call, auditPackage);
    }

    const outcome = call.receipt?.outcome;
    if (!outcome) {
      return errorResult(call.error?.code ?? 'DEVICE_UNREACHABLE', `${device.name}: ${call.error?.message ?? 'The call ended without an answer'}`);
    }
    if (!outcome.ok) {
      return errorResult(outcome.code, `${device.name}: ${outcome.message ?? 'The device rejected the realtime canvas operation'}`);
    }
    if (op === 'summary') {
      checkSummaryPayload(outcome.result);
    }

    const value = { device: { id: deviceId, name: device.name }, result: outcome.result };
    return {
      content: [{ type: 'text', text: JSON.stringify(value) }],
      structuredContent: value,
    };
  } catch (error) {
    if (error instanceof AppError) return errorResult(error.code, error.message);
    throw error;
  }
}
