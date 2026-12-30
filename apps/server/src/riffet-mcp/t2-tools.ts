import { toolObject as object, type ToolDefinition } from '../assistant-capability.js';
import { AppError } from '../errors.js';
import {
  buildArcPoints,
  parseWirelessConnectInput,
  T2Bridge,
  type T2Point,
} from './t2-bridge.js';
import { errorResult, imageResult, type McpToolResult } from './tool-catalog.js';
import { VIRTUAL_SCREEN_BUDGET } from '../../../../packages/contracts/src/budgets.js';

/*
 * R4 / T2 MCP tools for the background virtual display. They are offered only to conversations
 * that have at least one paired Android phone in their `device:*` groups; `callT2Tool` resolves
 * and re-checks the device against that snapshot, and `T2Bridge` enforces `allowControl` and the
 * finance-package block on every device call.
 */

export const T2_TOOL_NAMES: ReadonlySet<string> = new Set([
  'device_virtual_status',
  'device_virtual_launch',
  'device_virtual_observe',
  'device_virtual_act',
  'device_virtual_stop',
  'device_virtual_connect',
]);

const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const COMPONENT_RE = /^[A-Za-z][A-Za-z0-9_.$]*(?:\/[A-Za-z0-9_.$][A-Za-z0-9_.$]*)?$/;
const MAX_STEPS = 32;
const MAX_POINTS = 64;

const pointSchema = {
  type: 'object', additionalProperties: false, required: ['x', 'y'],
  properties: {
    x: { type: 'integer', minimum: 0, maximum: 999 },
    y: { type: 'integer', minimum: 0, maximum: 999 },
  },
};

const stepSchema = {
  type: 'object', additionalProperties: false, required: ['type'],
  properties: {
    type: { type: 'string', enum: ['tap', 'drag', 'drag_card', 'back', 'home', 'delay'] },
    x: { type: 'integer', minimum: 0, maximum: 999, description: 'tap x in 0..999 normalized coordinates.' },
    y: { type: 'integer', minimum: 0, maximum: 999, description: 'tap y in 0..999 normalized coordinates.' },
    holdMs: { type: 'integer', minimum: 0, maximum: 5000, description: 'tap press duration; default 50.' },
    points: {
      type: 'array', minItems: 2, maxItems: MAX_POINTS, items: pointSchema,
      description: 'drag path in 0..999 normalized coordinates.',
    },
    durationMs: { type: 'integer', minimum: 0, maximum: 10_000, description: 'drag duration in milliseconds.' },
    from: pointSchema,
    to: pointSchema,
    arcHeight: { type: 'number', minimum: -999, maximum: 999, description: 'drag_card: perpendicular arc offset in normalized units; default 180.' },
    segments: { type: 'integer', minimum: 1, maximum: 64, description: 'drag_card: Bézier segments; default 16.' },
    ms: { type: 'integer', minimum: 0, maximum: 10_000, description: 'delay duration in milliseconds.' },
  },
};

export interface T2ToolSpec {
  name: string;
  description: string;
  properties: Record<string, unknown>;
  required?: string[];
}

// Panel routing can start a paired daemon on demand. Probes must not report that as a live connection.
function virtualStatusResult(status: Awaited<ReturnType<T2Bridge['getStatus']>>) {
  return status.wireless?.paired && !status.running ? { ...status, adbState: 'paired' } : { ...status };
}

const ERRORS = 'Errors: DEVICE_NOT_ALLOWED (device not in this conversation or control is off; finance packages are blocked), T2_ADB_UNAVAILABLE, T2_DEX_MISSING, T2_DAEMON_FAILED, T2_TIMEOUT, INVALID_ARGUMENT.';

export const T2_TOOL_SPECS: readonly T2ToolSpec[] = [
  {
    name: 'device_virtual_status',
    description: `Probe the Android phone for adb reachability, the T2 daemon dex, and whether its hidden background virtual display is running (displayId, trusted, ownFocus). For the wireless plugin, paired means a saved pairing only. Check running and wireless.phase before use. Read-only; does not start anything. ${ERRORS}`,
    properties: {},
  },
  {
    name: 'device_virtual_launch',
    description: `Start (or reuse) the phone's hidden background virtual display and launch an app on that display only; the main screen is never touched. The display has no focus and stays in the background. Finance and payment packages are refused. Follow with device_virtual_observe. ${ERRORS}`,
    properties: {
      packageName: { type: 'string', description: 'Android package name, e.g. com.tencent.mm.' },
      component: { type: 'string', description: 'Optional explicit component (package/Class).' },
      width: { type: 'integer', minimum: 240, maximum: 4320, description: 'Virtual display width; default 1080 (only when starting a new session).' },
      height: { type: 'integer', minimum: 240, maximum: 4320, description: 'Virtual display height; default 2400.' },
      dpi: { type: 'integer', minimum: 72, maximum: 1200, description: 'Virtual display dpi; default 420.' },
    },
    required: ['packageName'],
  },
  {
    name: 'device_virtual_observe',
    description: `Capture one JPEG frame from the hidden virtual display's ImageReader. Coordinates are 0..999 normalized; set drawGrid to overlay the coordinate grid. Returns the image block plus JSON with width, height, displayId and secure. ${ERRORS}`,
    properties: {
      maxEdge: { type: 'integer', minimum: 64, maximum: 4096, description: 'Long-edge cap for the frame; default 1024.' },
      drawGrid: { type: 'boolean', description: 'Overlay the 0..999 coordinate grid before returning the image.' },
    },
  },
  {
    name: 'device_virtual_act',
    description: `Run 1–32 steps on the hidden virtual display in order: tap {x,y,holdMs?}, drag {points,durationMs?}, drag_card {from,to,arcHeight?,segments?,durationMs?} (a quadratic Bézier arc), back, home, delay {ms}. All coordinates are 0..999 normalized. A failed step stops the batch. Set observeAfter to return a frame afterwards (drawGrid also applies). Never use these on a finance or payment screen. ${ERRORS}`,
    properties: {
      steps: { type: 'array', minItems: 1, maxItems: MAX_STEPS, items: stepSchema },
      observeAfter: { type: 'boolean', description: 'Capture a frame after the batch.' },
      drawGrid: { type: 'boolean', description: 'Overlay the 0..999 coordinate grid on the optional after-frame.' },
    },
    required: ['steps'],
  },
  {
    name: 'device_virtual_stop',
    description: `Destroy the hidden virtual display, shut down the T2 daemon and release the adb forward for the phone. Idempotent.`,
    properties: {},
  },
  {
    name: 'device_virtual_connect',
    description: `Connect this server's adb to the phone over LAN wireless debugging: supply the phone's IP:port from Wireless debugging (and, when prompted to pair, the pairing IP:port plus the 6-digit code from "Pair device with pairing code"). Runs adb pair then adb connect, then re-probes the phone so you can see whether its riffet-installation-id matched. Use this only when the phone is reachable on the server's LAN; otherwise the on-device plugin relay is used automatically. ${ERRORS}`,
    properties: {
      address: { type: 'string', description: 'The phone\'s wireless debugging address as host:port, e.g. 192.168.1.10:5555.' },
      pairingAddress: { type: 'string', description: 'Optional pairing address host:port shown by "Pair device with pairing code".' },
      pairingCode: { type: 'string', description: 'Optional 6-digit pairing code shown on the phone.' },
    },
    required: ['address'],
  },
];

/** Tool definitions for `tools/list`, with the conversation's device enum injected. */
export function t2ToolDefinitions(devices: readonly string[], names: Record<string, string>): ToolDefinition[] {
  return T2_TOOL_SPECS.map(spec => {
    const deviceProperty = {
      type: 'string',
      description: `Target paired Android device id${devices.length > 1 ? `: ${devices.map(id => `${id} (${names[id] ?? id})`).join(', ')}` : ''}.${devices.length === 1 ? ' May be omitted.' : ''}`,
    };
    const inputSchema = object(
      { ...spec.properties, device: deviceProperty },
      [...(spec.required ?? []), ...(devices.length > 1 ? ['device'] : [])],
    );
    return { name: spec.name, description: spec.description, inputSchema };
  });
}

// ---------------------------------------------------------------------------
// Argument parsing (pure; unit-tested without a device or bridge)
// ---------------------------------------------------------------------------

const invalid = (message: string): AppError => new AppError('INVALID_ARGUMENT', message);

function given(value: unknown): boolean { return value !== undefined && value !== null; }

function intField(value: unknown, name: string, min: number, max: number): number | undefined {
  if (!given(value)) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function boolField(value: unknown, name: string): boolean | undefined {
  if (!given(value)) return undefined;
  if (typeof value !== 'boolean') throw invalid(`${name} must be true or false`);
  return value;
}

function pointField(value: unknown, label: string): T2Point {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${label} must be {x, y}`);
  const raw = value as Record<string, unknown>;
  const x = intField(raw.x, `${label}.x`, 0, 999);
  const y = intField(raw.y, `${label}.y`, 0, 999);
  if (x === undefined || y === undefined) throw invalid(`${label} needs integer x and y from 0 to 999`);
  return { x, y };
}

export type ParsedT2Step =
  | { type: 'tap'; x: number; y: number; holdMs: number }
  | { type: 'drag'; points: T2Point[]; durationMs: number }
  | { type: 'drag_card'; from: T2Point; to: T2Point; arcHeight: number; segments: number; durationMs: number }
  | { type: 'back' }
  | { type: 'home' }
  | { type: 'delay'; ms: number };

/** Validate and normalize the `steps` array; anything not part of a step is dropped. */
export function parseT2Steps(raw: unknown): ParsedT2Step[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_STEPS) {
    throw invalid(`steps must list 1 to ${MAX_STEPS} steps`);
  }
  return raw.map((entry, index) => {
    const at = `steps[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid(`${at} must be an object`);
    const input = entry as Record<string, unknown>;
    const type = input.type;
    if (type === 'tap') {
      const x = intField(input.x, `${at}.x`, 0, 999);
      const y = intField(input.y, `${at}.y`, 0, 999);
      if (x === undefined || y === undefined) throw invalid(`${at} tap needs integer x and y from 0 to 999`);
      return { type, x, y, holdMs: intField(input.holdMs, `${at}.holdMs`, 0, 5000) ?? 50 };
    }
    if (type === 'drag') {
      if (!Array.isArray(input.points) || input.points.length < 2 || input.points.length > MAX_POINTS) {
        throw invalid(`${at} drag needs 2 to ${MAX_POINTS} points`);
      }
      const points = input.points.map((point, i) => pointField(point, `${at}.points[${i}]`));
      return { type, points, durationMs: intField(input.durationMs, `${at}.durationMs`, 0, 10_000) ?? 300 };
    }
    if (type === 'drag_card') {
      const from = pointField(input.from, `${at}.from`);
      const to = pointField(input.to, `${at}.to`);
      const arcHeight = input.arcHeight === undefined ? 180 : input.arcHeight;
      if (typeof arcHeight !== 'number' || !Number.isFinite(arcHeight) || Math.abs(arcHeight) > 999) {
        throw invalid(`${at}.arcHeight must be a number from -999 to 999`);
      }
      const segments = intField(input.segments, `${at}.segments`, 1, 64) ?? 16;
      return {
        type, from, to, arcHeight, segments,
        durationMs: intField(input.durationMs, `${at}.durationMs`, 0, 10_000) ?? 380,
      };
    }
    if (type === 'back' || type === 'home') return { type };
    if (type === 'delay') {
      return { type, ms: intField(input.ms, `${at}.ms`, 0, 10_000) ?? 300 };
    }
    throw invalid(`${at}.type must be tap, drag, drag_card, back, home or delay`);
  });
}

function parseLaunchArgs(args: Record<string, unknown>) {
  const packageName = typeof args.packageName === 'string' ? args.packageName.trim() : '';
  if (!packageName || packageName.length > 255 || !PACKAGE_RE.test(packageName)) {
    throw invalid('packageName must be a valid Android package name');
  }
  let component: string | undefined;
  if (given(args.component)) {
    if (typeof args.component !== 'string' || args.component.length > 255 || !COMPONENT_RE.test(args.component)) {
      throw invalid('component must be a valid component name, e.g. com.example/.MainActivity');
    }
    component = args.component;
  }
  const dims = {
    width: intField(args.width, 'width', 240, 4320),
    height: intField(args.height, 'height', 240, 4320),
    dpi: intField(args.dpi, 'dpi', 72, 1200),
  };
  return { packageName, component, dims };
}

function parseObserveArgs(args: Record<string, unknown>) {
  return {
    maxEdge: intField(args.maxEdge, 'maxEdge', 64, 4096) ?? 1024,
    drawGrid: boolField(args.drawGrid, 'drawGrid') ?? false,
  };
}

function parseActArgs(args: Record<string, unknown>) {
  return {
    steps: parseT2Steps(args.steps),
    observeAfter: boolField(args.observeAfter, 'observeAfter') ?? false,
    drawGrid: boolField(args.drawGrid, 'drawGrid') ?? false,
  };
}

// ---------------------------------------------------------------------------
// Coordinate grid overlay (pure SVG builder + sharp compositing)
// ---------------------------------------------------------------------------

export const GRID_NORM_MAX = 999;
const GRID_MAJOR = 100;

/** Normalized 0..999 coordinate to pixel offset, matching the daemon/actuator mapping. */
export function gridNormToPixel(value: number, span: number): number {
  return (value * (span - 1)) / GRID_NORM_MAX;
}

function round2(value: number): number { return Math.round(value * 100) / 100; }

/** Build the SVG layer painting the 0..999 grid over a `width`×`height` frame. Pure. */
export function buildGridSvg(width: number, height: number): string {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new AppError('INVALID_ARGUMENT', 'grid dimensions must be positive');
  }
  const unit = Math.min(width, height);
  const strokeWidth = Math.max(1, Math.round(unit / 320));
  const fontSize = Math.max(12, Math.round(unit / 42));
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
  ];
  const values = Array.from({ length: GRID_NORM_MAX / GRID_MAJOR + 1 }, (_, i) => i * GRID_MAJOR); // 0..900
  const edge = GRID_NORM_MAX; // the 999 edge line

  for (const norm of [...values, edge]) {
    const x = round2(gridNormToPixel(norm, width));
    const y = round2(gridNormToPixel(norm, height));
    const isEdge = norm === edge;
    parts.push(`<line x1="${x}" y1="0" x2="${x}" y2="${height}" stroke="#ff3b30" stroke-width="${isEdge ? strokeWidth * 1.6 : strokeWidth}" stroke-opacity="${isEdge ? 0.9 : 0.5}"/>`);
    parts.push(`<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="#ff3b30" stroke-width="${isEdge ? strokeWidth * 1.6 : strokeWidth}" stroke-opacity="${isEdge ? 0.9 : 0.5}"/>`);
  }
  // Labels along the top and left edges, kept inside the frame.
  for (const norm of values) {
    const x = gridNormToPixel(norm, width);
    const y = gridNormToPixel(norm, height);
    const labelX = Math.min(Math.max(x + fontSize * 0.2, 2), width - fontSize * 2.4);
    parts.push(`<text x="${round2(labelX)}" y="${fontSize + 2}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="${fontSize}" font-weight="700" fill="#ffd60a" stroke="#000000" stroke-width="${Math.max(1, fontSize / 7)}" paint-order="stroke">${norm}</text>`);
    parts.push(`<text x="2" y="${round2(Math.min(y + fontSize, height - 2))}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="${fontSize}" font-weight="700" fill="#ffd60a" stroke="#000000" stroke-width="${Math.max(1, fontSize / 7)}" paint-order="stroke">${norm}</text>`);
  }
  parts.push('</svg>');
  return parts.join('');
}

/** Composite the coordinate grid onto a JPEG frame; returns JPEG bytes. */
export async function overlayCoordinateGrid(jpeg: Buffer, width: number, height: number): Promise<Buffer> {
  const { default: sharp } = await import('sharp');
  const svg = Buffer.from(buildGridSvg(width, height), 'utf8');
  return sharp(jpeg, { limitInputPixels: VIRTUAL_SCREEN_BUDGET.maxInputPixels })
    .composite([{ input: svg, top: 0, left: 0 }])
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export interface CallT2ToolOptions {
  bridge: T2Bridge;
  /** Device ids granted to the calling conversation (`device:*` groups, still paired). */
  devices: readonly string[];
  name: string;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  /** Conversation/session id used to relay T2 ops through the on-device plugin channel. */
  sessionId?: string;
}

/** Pass sessionId as a trailing bridge argument only when known (keeps legacy call shapes exact). */
function sessionArgs(sessionId: string | undefined): [sessionId?: string] {
  return sessionId ? [sessionId] : [];
}

/** Resolve the target device with the same rule as the other device tools. */
export function resolveT2DeviceId(args: Record<string, unknown>, devices: readonly string[]): string {
  const requested = typeof args.device === 'string' && args.device.length ? args.device : undefined;
  if (requested === undefined && devices.length !== 1) {
    throw new AppError('INVALID_ARGUMENT', `device is required: one of ${devices.join(', ')}`);
  }
  const deviceId = requested ?? devices[0]!;
  if (!devices.includes(deviceId)) {
    throw new AppError('DEVICE_NOT_ALLOWED', `${deviceId} is not one of this conversation's devices (${devices.join(', ')})`, 403);
  }
  return deviceId;
}

async function observeFrame(bridge: T2Bridge, deviceId: string, devices: readonly string[], args: { maxEdge: number; drawGrid: boolean }, sessionId?: string): Promise<McpToolResult> {
  const frame = await bridge.capture(deviceId, devices, { maxEdge: args.maxEdge, quality: 80 }, ...sessionArgs(sessionId));
  let data = frame.jpegBase64;
  let grid = false;
  if (args.drawGrid) {
    try {
      const overlaid = await overlayCoordinateGrid(Buffer.from(frame.jpegBase64, 'base64'), frame.width, frame.height);
      data = overlaid.toString('base64');
      grid = true;
    } catch {
      // A grid failure must not hide the frame; return the original capture.
    }
  }
  const structured = {
    width: frame.width, height: frame.height, displayId: frame.displayId, secure: frame.secure,
    ...(grid ? { grid: true } : {}),
  };
  return imageResult(structured, data);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new AppError('REQUEST_ABORTED', 'The tool call was aborted', 499)); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    timer.unref?.();
    const onAbort = () => { clearTimeout(timer); reject(new AppError('REQUEST_ABORTED', 'The tool call was aborted', 499)); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runSteps(bridge: T2Bridge, deviceId: string, devices: readonly string[], steps: ParsedT2Step[], signal?: AbortSignal, sessionId?: string) {
  const outcomes: Array<Record<string, unknown>> = [];
  let stoppedAt: number | undefined;
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    try {
      switch (step.type) {
        case 'tap':
          await bridge.tap(deviceId, devices, { x: step.x, y: step.y, holdMs: step.holdMs }, ...sessionArgs(sessionId));
          break;
        case 'drag':
          await bridge.drag(deviceId, devices, { points: step.points, durationMs: step.durationMs }, ...sessionArgs(sessionId));
          break;
        case 'drag_card': {
          const points = buildArcPoints(step.from, step.to, step.arcHeight, step.segments);
          await bridge.drag(deviceId, devices, { points, durationMs: step.durationMs }, ...sessionArgs(sessionId));
          break;
        }
        case 'back':
          await bridge.key(deviceId, devices, { keyCode: 4 }, ...sessionArgs(sessionId));
          break;
        case 'home':
          await bridge.key(deviceId, devices, { keyCode: 3 }, ...sessionArgs(sessionId));
          break;
        case 'delay':
          await sleep(step.ms, signal);
          break;
      }
      outcomes.push({ index, type: step.type, ok: true });
    } catch (error) {
      const code = error instanceof AppError ? error.code : 'T2_STEP_FAILED';
      const message = error instanceof Error ? error.message : String(error);
      outcomes.push({ index, type: step.type, ok: false, code, message });
      stoppedAt = index;
      break;
    }
  }
  return { outcomes, stoppedAt };
}

/** Dispatch one of the six T2 tools; expected failures become MCP error results. */
export async function callT2Tool(options: CallT2ToolOptions): Promise<McpToolResult> {
  const { bridge, devices, name, args, signal, sessionId } = options;
  try {
    const deviceId = resolveT2DeviceId(args, devices);
    switch (name) {
      case 'device_virtual_status': {
        const status = await bridge.getStatus(deviceId, devices, ...sessionArgs(sessionId));
        const value = virtualStatusResult(status);
        return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value };
      }
      case 'device_virtual_launch': {
        const parsed = parseLaunchArgs(args);
        const launched = await bridge.launch(deviceId, devices, { packageName: parsed.packageName, component: parsed.component }, parsed.dims, ...sessionArgs(sessionId));
        const value = { device: deviceId, ...launched };
        return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
      }
      case 'device_virtual_observe': {
        const parsed = parseObserveArgs(args);
        return await observeFrame(bridge, deviceId, devices, parsed, sessionId);
      }
      case 'device_virtual_act': {
        const parsed = parseActArgs(args);
        const { outcomes, stoppedAt } = await runSteps(bridge, deviceId, devices, parsed.steps, signal, sessionId);
        const value: Record<string, unknown> = { device: deviceId, steps: outcomes };
        let image: { data: string; mimeType: string } | undefined;
        if (parsed.observeAfter) {
          try {
            const observed = await observeFrame(bridge, deviceId, devices, { maxEdge: 1024, drawGrid: parsed.drawGrid }, sessionId);
            value.observation = observed.structuredContent;
            const block = observed.content.find(item => item.type === 'image');
            if (block && block.type === 'image') image = { data: block.data, mimeType: block.mimeType };
          } catch (error) {
            value.observationError = error instanceof Error ? error.message : String(error);
          }
        }
        const failed = stoppedAt !== undefined;
        const firstFailure = failed ? outcomes[stoppedAt!] : undefined;
        const text = `${failed ? `${firstFailure?.code ?? 'T2_STEP_FAILED'}: ${firstFailure?.message ?? 'step failed'}\n` : ''}${JSON.stringify(value, null, 2)}`;
        return {
          content: [{ type: 'text', text }, ...(image ? [{ type: 'image' as const, ...image }] : [])],
          structuredContent: value,
          ...(failed ? { isError: true } : {}),
        };
      }
      case 'device_virtual_stop': {
        await bridge.stop(deviceId, ...sessionArgs(sessionId));
        const value = { device: deviceId, stopped: true };
        return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
      }
      case 'device_virtual_connect': {
        const input = parseWirelessConnectInput(args);
        // Gate allowControl before touching adb; optional call keeps plain test doubles working.
        await bridge.authorize?.(deviceId, devices);
        const connection = await bridge.connectWireless(input);
        const status = await bridge.getStatus(deviceId, devices, ...sessionArgs(sessionId));
        const value = { device: deviceId, ...connection, status: virtualStatusResult(status) };
        return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], structuredContent: value };
      }
      default:
        return errorResult('TOOL_NOT_FOUND', `${name} is not a virtual-display tool`);
    }
  } catch (error) {
    if (error instanceof AppError) return errorResult(error.code, error.message);
    throw error;
  }
}
