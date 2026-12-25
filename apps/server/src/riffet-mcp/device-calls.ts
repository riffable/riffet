import type { Session } from '../../../../packages/contracts/src/index.js';
import { IMAGE_OCR_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { Auth } from '../auth.js';
import { materializeAttachment } from '../backends/attachments.js';
import { AppError } from '../errors.js';
import type { WorkspaceService } from '../workspace/index.js';
import type { DeviceChannel, StoredDeviceCall } from './devices.js';
import { SCREEN_TOOLS, stoppedLine } from './screen.js';
import {
  canonicalStepSignature,
  fingerprintObservation,
  guardKey,
  type ScreenTaskGuard,
} from './screen-task-guard.js';
import { extractSomBoxes, overlaySomOnFile, type SomBox } from './som-overlay.js';
import { DEFAULT_WAIT, errorResult, stringArg, type DeviceTool, type McpToolResult } from './tool-catalog.js';

/*
 * Running one `device_*` tool (docs/DEVICES.md §3) for a conversation whose devices `service.ts` already narrowed to
 * the snapshot's paired ones: the device's own permission and capabilities, the wait, the audit, and the result with
 * the files the device sent back.
 */

export interface DeviceCallDeps { auth: Auth; devices: DeviceChannel; workspace: WorkspaceService; screenGuard?: ScreenTaskGuard }

const READ_ONLY_ACT_ACTIONS = new Set(['wait_stable', 'wait_for', 'wait_change']);

function isMutatingScreenCall(name: string, args: Record<string, unknown>): boolean {
  if (name === 'device_launch_app') return args.list !== true;
  if (name !== 'device_act') return false;
  const steps = Array.isArray(args.steps) ? args.steps as Array<Record<string, unknown>> : [];
  if (!steps.length) return false;
  return steps.some(step => typeof step?.action !== 'string' || !READ_ONLY_ACT_ACTIONS.has(step.action));
}

function stoppedStepCode(result: Record<string, unknown>): string | undefined {
  if (typeof result.stoppedAt !== 'number') return undefined;
  const steps = Array.isArray(result.steps) ? result.steps as Array<Record<string, unknown>> : [];
  const failed = steps[result.stoppedAt] ?? steps.findLast(item => item?.ok === false);
  return typeof failed?.code === 'string' && failed.code ? failed.code : undefined;
}

/** The image block an agent sees of a photo; the full file stays at its path. */
const PREVIEW_EDGE = 1024, PREVIEW_FALLBACK_BYTES = 1024 * 1024;

export async function callDeviceTool(deps: DeviceCallDeps, session: Session, devices: string[], tool: DeviceTool, input: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult> {
  const requested = stringArg(input, 'device', 100, false);
  if (requested === undefined && devices.length !== 1) throw new AppError('INVALID_ARGUMENT', `device is required: one of ${devices.join(', ')}`);
  const deviceId = requested ?? devices[0]!;
  if (!devices.includes(deviceId)) return errorResult('DEVICE_NOT_ALLOWED', `${deviceId} is not one of this conversation's devices (${devices.join(', ')})`);
  const device = deps.auth.device(deviceId)!;
  if (device.allowControl !== true) return errorResult('DEVICE_NOT_ALLOWED', `${device.name} does not allow being controlled; the user can turn it on in the Riffet app on that device`);
  if (!(device.capabilities ?? []).includes(tool.capability)) return errorResult('DEVICE_CAPABILITY_MISSING', `${device.name} does not offer ${tool.capability} right now`);
  const wait = tool.wait ?? DEFAULT_WAIT;
  const timeout = input.timeoutSeconds ?? wait.initial;
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 1 || timeout > wait.max) throw new AppError('INVALID_ARGUMENT', `timeoutSeconds must be a number from 1 to ${wait.max}`);
  const args = tool.args(input);
  if (tool.name === 'device_launch_app' && args.observe === true &&
      (device.platform !== 'android' || !device.capabilities?.includes('screen.observe'))) {
    return errorResult('DEVICE_CAPABILITY_MISSING', 'Launch with observation requires Android with screen.observe');
  }
  const capability = tool.name === 'device_act' && typeof args.snapshotId === 'string' ? 'screen.act.conditional' : tool.capability;
  if (capability !== tool.capability && !(device.capabilities ?? []).includes(capability)) return errorResult('DEVICE_CAPABILITY_MISSING', `${device.name} does not offer ${capability} right now`);
  const guard = deps.screenGuard;
  const key = guard ? guardKey(session.id, deviceId) : undefined;
  const isWrite = Boolean(guard && isMutatingScreenCall(tool.name, args));
  const preFp = isWrite && key ? guard!.currentFingerprint(key) : undefined;
  const stepSig = isWrite ? canonicalStepSignature(tool.name, args) : undefined;
  if (isWrite && key && stepSig) {
    const decision = guard!.beforeWrite(key, preFp, stepSig);
    if (!decision.ok) return errorResult(decision.code, decision.message);
  }
  const call = await deps.devices.call({ sessionId: session.id, deviceId, capability, args, timeoutMs: timeout * 1000, ...(signal ? { signal } : {}) });
  if (tool.audit) deps.devices.audit.record(tool.audit, call);
  const screen = SCREEN_TOOLS.includes(tool);
  // annotateRefs is server-only: screen.ts validates it but never forwards it to the device.
  const somRequested = tool.name === 'device_observe' && input.annotateRefs === true && input.includeScreenshot === true;
  const outcome = call.receipt?.outcome;
  if (guard && key) {
    if (tool.name === 'device_observe' && outcome?.ok) {
      const snap = typeof outcome.result.snapshotId === 'string' ? outcome.result.snapshotId : undefined;
      guard.recordObserve(key, snap, fingerprintObservation(outcome.result));
    } else if (isWrite && stepSig) {
      const errCode = !outcome ? call.error?.code : (!outcome.ok ? outcome.code : stoppedStepCode(outcome.result));
      const isUnknown = errCode === 'DEVICE_RESULT_UNKNOWN' || errCode === 'DEVICE_TIMEOUT';
      const hasPostObs = Boolean(
        outcome?.ok &&
        outcome.result.observation &&
        typeof outcome.result.observation === 'object' &&
        !Array.isArray(outcome.result.observation),
      );
      if (isUnknown) {
        guard.recordWriteOutcome(key, preFp, stepSig, 'unknown');
      } else if (!outcome || !outcome.ok) {
        guard.recordWriteOutcome(key, preFp, stepSig, 'rejected');
      } else if (typeof outcome.result.stoppedAt === 'number') {
        guard.recordWriteOutcome(key, preFp, stepSig, outcome.result.stoppedAt > 0 ? 'applied' : 'rejected', hasPostObs);
      } else {
        guard.recordWriteOutcome(key, preFp, stepSig, 'applied', hasPostObs);
      }
      if (!isUnknown && hasPostObs && outcome?.ok) {
        const obs = outcome.result.observation as Record<string, unknown>;
        const snap = typeof obs.snapshotId === 'string' ? obs.snapshotId : (typeof outcome.result.snapshotId === 'string' ? outcome.result.snapshotId : undefined);
        guard.recordObserve(key, snap, fingerprintObservation(obs));
      }
    }
  }
  const som = somRequested && outcome?.ok ? { boxes: extractSomBoxes(outcome.result) } : undefined;
  const result = await deviceResult(deps.workspace, call, device.name, screen, tool.render, som);
  // A batch that stopped at a failing step answered, but did not do what was asked.
  const stopped = screen && outcome?.ok ? stoppedLine(outcome.result) : undefined;
  if (stopped && result.content[0]?.type === 'text') return { ...result, content: [{ type: 'text', text: `${stopped}\n${result.content[0].text}` }, ...result.content.slice(1)], isError: true };
  return result;
}

/** Compacts large window node lists into `{columns, rows}` for LLM text output when strictly smaller. */
function compactWindow(win: unknown): unknown {
  if (!win || typeof win !== 'object' || Array.isArray(win)) return win;
  const record = win as Record<string, unknown>;
  const nodes = record.nodes;
  if (!Array.isArray(nodes) || nodes.length < 2) return win;
  const counts = new Map<string, number>();
  for (const item of nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return win;
    for (const [key, val] of Object.entries(item as Record<string, unknown>)) {
      if (val === null) return win;
      if (val !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const columns = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)!);
  const rows = nodes.map(item => {
    const obj = item as Record<string, unknown>;
    const row = columns.map(key => obj[key]);
    while (row.length && row.at(-1) === undefined) row.pop();
    return row;
  });
  const { nodes: _nodes, ...rest } = record;
  const table = { ...rest, columns, rows };
  return Buffer.byteLength(JSON.stringify(table)) < Buffer.byteLength(JSON.stringify(win)) ? table : win;
}

export function compactScreenPayload(result: Record<string, unknown>): Record<string, unknown> {
  let out = result;
  if (Array.isArray(result.windows)) {
    out = { ...out, windows: result.windows.map(compactWindow) };
  }
  if (result.observation && typeof result.observation === 'object' && !Array.isArray(result.observation)) {
    const obs = result.observation as Record<string, unknown>;
    if (Array.isArray(obs.windows)) {
      out = { ...out, observation: { ...obs, windows: obs.windows.map(compactWindow) } };
    }
  }
  return out;
}

/** `compact` keeps screen trees on one line (and compacts large node lists): they are large, and the agent reads them often. */
async function deviceResult(workspace: WorkspaceService, call: StoredDeviceCall, name: string, compact = false, render?: DeviceTool['render'], som?: { boxes: readonly SomBox[] }): Promise<McpToolResult> {
  const outcome = call.receipt?.outcome;
  if (!outcome) return errorResult(call.error?.code ?? 'DEVICE_UNREACHABLE', `${name}: ${call.error?.message ?? 'The call ended without an answer'}`);
  if (!outcome.ok) return errorResult(outcome.code, `${name}: ${outcome.message ?? 'The device could not complete the call'}`);
  const json = (value: Record<string, unknown>) => compact ? JSON.stringify(value) : JSON.stringify(value, null, 2);
  const textValue = (value: { device: { id: string; name: string }; result: Record<string, unknown> }) =>
    compact ? { device: value.device, result: compactScreenPayload(value.result) } : value;
  const fileIds = Array.isArray(outcome.result.fileIds) ? [...outcome.result.fileIds] as string[] : [];
  for (const id of [outcome.result.fileId, outcome.result.screenshotFileId]) {
    if (typeof id === 'string' && call.fileIds?.includes(id) && !fileIds.includes(id)) fileIds.push(id);
  }
  if (!fileIds.length) {
    const somOverlay = som ? { boxes: som.boxes.length, annotated: false } : undefined;
    const value = { device: { id: call.deviceId, name }, result: somOverlay ? { ...outcome.result, somOverlay } : outcome.result };
    const note = som ? `\n${somNote(som.boxes.length, false, true)}` : '';
    return { content: [{ type: 'text', text: render ? `${name}\n${render(outcome.result)}${note}` : json(textValue(value)) + note }], structuredContent: value };
  }
  const { fileIds: _ids, ...rest } = outcome.result;
  const files: Array<Record<string, unknown>> = [];
  const images: McpToolResult['content'] = [];
  let somAnnotated = false;
  for (const id of fileIds) {
    try {
      const { attachment, data } = await workspace.readAttachment(id);
      // A named copy beside the attachment: tools read the format from the extension, not from `.bin`.
      const filePath = await materializeAttachment(attachment, data, { durable: true });
      files.push({ path: filePath, name: attachment.name, mimeType: attachment.mimeType, size: attachment.size });
      if (!attachment.mimeType.startsWith('image/')) continue;
      let preview: { data: string; mimeType: string } | undefined;
      if (som && som.boxes.length) {
        const overlaid = await overlaySomOnFile(filePath, som.boxes);
        if (overlaid.annotated && overlaid.data.length) {
          preview = { data: overlaid.data.toString('base64'), mimeType: 'image/jpeg' };
          somAnnotated = true;
        }
      }
      if (!preview) preview = await previewImage(data);
      if (preview) images.push({ type: 'image', ...preview });
      else if (data.length <= PREVIEW_FALLBACK_BYTES) images.push({ type: 'image', data: data.toString('base64'), mimeType: attachment.mimeType });
    } catch { files.push({ fileId: id, error: 'The file is no longer available' }); }
  }
  const somOverlay = som ? { boxes: som.boxes.length, annotated: somAnnotated } : undefined;
  const value = { device: { id: call.deviceId, name }, result: { ...rest, files, ...(somOverlay ? { somOverlay } : {}) } };
  const note = som ? `\n${somNote(som.boxes.length, somAnnotated)}` : '';
  return { content: [{ type: 'text', text: json(textValue(value)) + note }, ...images], structuredContent: value };
}

/** One line in the text summary stating how many @eN marks the screenshot carries. */
function somNote(boxes: number, annotated: boolean, noImage = false): string {
  if (annotated) return `SoM overlay: ${boxes} @eN boxes drawn on the screenshot.`;
  if (noImage) return boxes === 0
    ? 'SoM overlay: 0 @eN boxes found; no screenshot attached.'
    : `SoM overlay: ${boxes} @eN boxes found but no screenshot was attached.`;
  if (boxes === 0) return 'SoM overlay: 0 @eN boxes found.';
  return `SoM overlay: ${boxes} @eN boxes found but the screenshot could not be annotated; the original image is returned.`;
}

const MAX_INPUT_PIXELS = IMAGE_OCR_BUDGET.maxPixels * 2;

/** A JPEG no larger than PREVIEW_EDGE on its long side, or undefined when the image cannot be decoded. */
async function previewImage(data: Buffer): Promise<{ data: string; mimeType: string } | undefined> {
  try {
    const { default: sharp } = await import('sharp');
    const encoded = await sharp(data, { limitInputPixels: MAX_INPUT_PIXELS }).autoOrient()
      .resize({ width: PREVIEW_EDGE, height: PREVIEW_EDGE, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    return { data: encoded.toString('base64'), mimeType: 'image/jpeg' };
  } catch { return undefined; }
}
