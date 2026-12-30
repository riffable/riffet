import type { Session } from '../../../../packages/contracts/src/index.js';
import { DEVICE_BUDGET, IMAGE_OCR_BUDGET, VIRTUAL_SCREEN_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { bindFrameWait, canvasIssue, delegatedFrame, frameRegion, frameRequest, type CheckProgress } from './screen-frames.js';
import type { Store } from '../store.js';
import type { Auth } from '../auth.js';
import { materializeAttachment } from '../backends/attachments.js';
import { AppError } from '../errors.js';
import type { WorkspaceService } from '../workspace/index.js';
import type { DeviceChannel, StoredDeviceCall } from './devices.js';
import { isControlWait, normalizeControlInput } from './control-input.js';
import { openDestination } from './device-open.js';
import { controlReceipt, rejectedInput } from './control-receipt.js';
import { isScreenHandoff } from './decision-watch.js';
import { SCREEN_TOOLS, stoppedLine } from './screen.js';
import { extractSomBoxes, overlaySomOnFile, type SomBox } from './som-overlay.js';
import { DEFAULT_WAIT, errorResult, imageResult, textResult, stringArg, type DeviceTool, type McpToolResult } from './tool-catalog.js';

/** A fresh frame cannot restore a delegated grant after the phone hands control to its owner. */
function revokeScreen(store: Store, sessionId: string, deviceId: string) {
  const groups = store.getSession(sessionId).toolGroups;
  const grant = `call-screen:${deviceId}` as const;
  if (groups?.includes(grant)) store.updateSession(sessionId, { toolGroups: groups.filter(group => group !== grant) });
}

function endOnHandoff(deps: DeviceCallDeps, session: Session, call: StoredDeviceCall, outside = false) {
  const outcome = call.receipt?.outcome;
  const code = outside ? 'DEVICE_NOT_ALLOWED' : outcome && !outcome.ok ? outcome.code : call.error?.code;
  if (!code || !isScreenHandoff(code)) return;
  revokeScreen(deps.store, session.id, call.deviceId);
  throw new AppError(code, 'Screen access ended. Stop and return control to the owner. Do not retry. An input already submitted may have taken effect.', 403);
}

/*
 * Running one `device_*` tool (docs/DEVICES.md §3) for a conversation whose devices `service.ts` already narrowed to
 * the snapshot's paired ones: the device's own permission and capabilities, the wait, the audit, and the result with
 * the files the device sent back.
 */

export interface DeviceCallDeps { store: Store; auth: Auth; devices: DeviceChannel; workspace: WorkspaceService }

/** The image block an agent sees of a photo; the full file stays at its path. */
const PREVIEW_EDGE = 1024, PREVIEW_FALLBACK_BYTES = 1024 * 1024;

export async function callDeviceTool(deps: DeviceCallDeps, session: Session, devices: string[], tool: DeviceTool, input: Record<string, unknown>, signal?: AbortSignal, checkProgress?: CheckProgress, granted?: () => boolean): Promise<McpToolResult> {
  const requested = stringArg(input, 'device', 100, false);
  if (requested === undefined && devices.length !== 1) throw new AppError('INVALID_ARGUMENT', `device is required: one of ${devices.join(', ')}`);
  const deviceId = requested ?? devices[0]!;
  if (!devices.includes(deviceId)) return errorResult('DEVICE_NOT_ALLOWED', `${deviceId} is not one of this conversation's devices (${devices.join(', ')})`);
  const device = deps.auth.device(deviceId)!;
  if (device.allowControl !== true) return errorResult('DEVICE_NOT_ALLOWED', `${device.name} does not allow being controlled; the user can turn it on in the Riffet app on that device`);
  const readOnly = tool.name === 'device_observe';
  const compact = (readOnly || tool.name === 'device_act') &&
    (!!checkProgress || ['from', 'view', 'tap', 'until'].some(k => k in input));
  const reject = compact ? rejectedInput : errorResult;
  const state = checkProgress?.({});
  if (tool.name === 'device_open') {
    const call = await openDestination(deps, session, deviceId, input, signal, checkProgress);
    if ('content' in call) return call;
    if (call.args.list !== true) deps.devices.audit.record('launch', call);
    if (checkProgress) {
      const answer = call.receipt?.outcome;
      // A chooser or failed launch must not turn into a grant to inspect the previous application.
      endOnHandoff(deps, session, call, !!answer?.ok && (answer.result.foreground !== true ||
        answer.result.package !== state?.scope?.visual?.packageName || !!call.fileIds?.length));
      if (answer?.ok) {
        checkProgress({ open: 'confirmed' });
        return textResult({ result: { foreground: true, package: answer.result.package, receipt: controlReceipt(call, false) } });
      }
    }
    return deviceResult(deps.workspace, call, device.name, true, undefined, undefined,
      { receipt: controlReceipt(call, call.args.list === true) }, !!checkProgress);
  }
  if (state?.scope?.open && state.opening !== 'confirmed') return reject('DEVICE_NOT_ALLOWED', 'Open the fixed destination before observing or acting.');
  const from = input.from;
  const until = input.until as Record<string, unknown> | undefined;
  if (state?.scope?.regions && until && typeof until === 'object' && !Array.isArray(until)) {
    for (const key of ['changed', 'returned']) {
      const name = until[key];
      if (typeof name !== 'string') continue;
      if (!Object.hasOwn(state.scope.regions, name)) throw new AppError('INVALID_ARGUMENT', 'Unknown observation area');
      input = { ...input, until: { ...until, [key]: state.scope.regions[name] } };
    }
  }
  if (readOnly && from && input.view === undefined && !until && deps.devices.currentFrame(deviceId, session.id)?.frameId === from) {
    input = { ...input, view: 'visual' };
  }
  input = normalizeControlInput(tool.name, input, !!checkProgress);
  if (isControlWait(tool.name, input)) {
    if (!device.capabilities?.includes('screen.observe')) return reject('DEVICE_CAPABILITY_MISSING', 'Control waits need screen.observe');
    tool = SCREEN_TOOLS.find(t => t.name === 'device_act')!;
  }
  // Without a previous frame a full-screen wait would spend the user's deadline establishing a baseline.
  const previous = input.canvas === true || input.frameId !== undefined ? deps.devices.currentFrame(deviceId, session.id) : undefined;
  if (compact && from !== undefined) {
    if (input.snapshotId !== undefined) {
      if (deps.devices.currentSnapshot(deviceId, session.id) !== from) return reject('SNAPSHOT_EXPIRED', 'Observe this screen again before deciding.');
    } else if (!previous || previous.frameId !== from) {
      return reject('FRAME_CHANGED', 'Read the current screen before choosing a new action. No input was sent.');
    } else if (readOnly && until && !previous.frameWait) {
      return reject('DEVICE_CAPABILITY_MISSING', 'This phone cannot wait from a specific frame');
    }
  }
  const baselineMissing = readOnly && !!until && input.canvas === true && !previous;
  if (baselineMissing) {
    const { changeRoi: _region, waitMs: _wait, ...capture } = input;
    input = capture;
  }
  const implicit = tool.name === 'device_observe' && input.canvas === true && input.waitMs !== undefined && input.changeRoi === undefined;
  if (implicit && previous) {
    input = { ...input, changeRoi: [0, 0, 999, 999] };
  }
  const delegated = checkProgress && delegatedFrame(tool.name, input, state);
  const frame = delegated?.frame ?? frameRequest(tool.name, input);
  if (frame) {
    bindFrameWait(frame, previous, implicit);
    if (tool.name === 'device_act' && previous?.frameWait && previous.frameId === input.frameId) frame.args.refreshOnChange = true;
    if (frame.args.waitForReturn && (!previous?.returnWait || previous.frameId !== input.frameId)) {
      return reject('DEVICE_CAPABILITY_MISSING', 'waitForReturn needs the latest frame with supportsReturnWait. No tap was sent.');
    }
    const issue = canvasIssue(device, [frame.op]);
    if (issue) return reject('DEVICE_CAPABILITY_MISSING', issue + ' Do not retry as an unguarded tap.');
  } else if (!device.capabilities?.includes(tool.capability)) {
    return reject('DEVICE_CAPABILITY_MISSING', `${device.name} does not offer ${tool.capability} right now`);
  }
  const wait = tool.wait ?? DEFAULT_WAIT;
  const statusProbe = tool.name === 'device_plugin_call' && input.pluginId === 'riffet.mobile.virtual-screen' && input.op === 'status';
  const probeSeconds = VIRTUAL_SCREEN_BUDGET.statusTimeoutMs / 1000;
  const canvasSeconds = frame && frame.op !== 'capture_frame'
    ? probeSeconds + Number(frame.args.timeoutMs ?? DEVICE_BUDGET.screenStepTimeoutMs) / 1000 : probeSeconds;
  const timeout = input.timeoutSeconds ?? (frame || statusProbe ? canvasSeconds : wait.initial);
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 1 || timeout > wait.max) throw new AppError('INVALID_ARGUMENT', `timeoutSeconds must be a number from 1 to ${wait.max}`);
  const args: Record<string, unknown> = frame ?? tool.args(input);
  if (tool.name === 'device_launch_app' && args.observe === true &&
      (device.platform !== 'android' || !device.capabilities?.includes('screen.observe'))) {
    return reject('DEVICE_CAPABILITY_MISSING', 'Launch with observation requires Android with screen.observe');
  }
  const capability = frame ? 'plugin.call' : tool.name === 'device_act' && typeof args.snapshotId === 'string' ? 'screen.act.conditional' : tool.capability;
  if (capability !== tool.capability && !(device.capabilities ?? []).includes(capability)) return reject('DEVICE_CAPABILITY_MISSING', `${device.name} does not offer ${capability} right now`);
  if (capability === 'plugin.call' && device.mobilePlugins?.some(p => p.id === args.pluginId && p.enabled && p.active === false)) {
    return reject('DEVICE_CAPABILITY_MISSING', `${device.name}: plugin ${args.pluginId} is enabled but inactive`);
  }
  // Validate the entire request before advancing progress. No await before the channel takes the call.
  if (delegated && delegated.visual) {
    if (!previous || previous.frameId !== input.frameId) return reject('FRAME_CHANGED', 'Read the current screen before choosing a new action.');
    if (state?.scope?.open?.url) {
      if (!previous.webOrigin) return reject('DEVICE_CAPABILITY_MISSING', 'Cannot verify this browser address. Stop. No tap was sent.');
      delegated.frame.args.webHost = new URL(state.scope.open.url).hostname;
    }
    if (!previous.visualPackage) return reject('DEVICE_CAPABILITY_MISSING', 'Update the Android client for visual regions.');
    if (previous.visualPackage !== delegated.visual.packageName) return reject('DEVICE_NOT_ALLOWED', 'The frame belongs to another app. Stop.');
  }
  const reported = delegated && checkProgress ? checkProgress(delegated.report) : undefined;
  const decision = frame ? {
    granted: granted ?? (() => deps.store.getSession(session.id).toolGroups?.includes(`device:${deviceId}`) === true),
    regions: state?.scope?.regions,
    ...(delegated && { onHandoff: () => revokeScreen(deps.store, session.id, deviceId) }),
  } : undefined;
  const call = await deps.devices.call({ sessionId: session.id, deviceId, capability, args, timeoutMs: timeout * 1000, signal, decision });
  if (tool.audit && !readOnly) deps.devices.audit.record(tool.audit, call,
    reported && delegated?.report.tap && delegated.report.currentRound !== 0 ? reported.currentRound : undefined);
  const screen = SCREEN_TOOLS.includes(tool);
  // annotateRefs is server-only: screen.ts validates it but never forwards it to the device.
  const somRequested = tool.name === 'device_observe' && input.annotateRefs === true && input.includeScreenshot === true;
  const outcome = call.receipt?.outcome;
  if (delegated) {
    // Older phones can attach images without issuing a frameId. Check before loading attachments.
    const target = state?.scope?.open && state.scope.visual?.packageName;
    const failedReadback = !readOnly && outcome?.ok && outcome.result.executed === 1 && outcome.result.observationError &&
      !outcome.result.frameId && !call.fileIds?.length;
    endOnHandoff(deps, session, call, !!target && !!outcome?.ok && !failedReadback && outcome.result.packageName !== target);
  }
  const som = somRequested && outcome?.ok ? { boxes: extractSomBoxes(outcome.result) } : undefined;
  const hint = frame && outcome?.ok ? frameRegion(deps.store, deviceId, input, outcome.result) : undefined;
  const metadata: Record<string, unknown> = compact ? { receipt: controlReceipt(call, readOnly) } : {};
  if (baselineMissing) metadata.baselineOnly = true;
  const rejectedTap = frame && tool.name === 'device_act' && outcome?.ok &&
    outcome.result.executed === 0 && (outcome.result.actionError === 'FRAME_CHANGED' || outcome.result.actionError === 'FRAME_EXPIRED');
  if (frame && outcome?.ok) {
    const progress = checkProgress?.({});
    if (progress) {
      const { scope, ...dynamic } = progress;
      metadata.screenProgress = previous ? dynamic : progress;
      if (progress.currentRound && !progress.exitOnly && progress.currentRound !== state?.currentRound) {
        metadata.nextStep = 'Verify the active turn, visible values and time. Preview controls may appear early. Watch the first change for brief results.';
      }
      if (reported && (input.settledRound !== undefined || progress.exitOnly)) {
        Object.assign(metadata, deps.devices.audit.screenReport(session.id, [deviceId],
          progress.exitOnly ? undefined : reported.settledRound));
      }
    }
    if (hint || (call.suggestedChangeRoi && !input.forgetRegion && !input.pageKey)) metadata.suggestedChangeRoi = hint ?? call.suggestedChangeRoi;
    metadata.timing = {
      ...(call.frameGapMs !== undefined ? { previousFrameToRequestMs: call.frameGapMs } : {}),
      ...(call.deliveredAt && call.settledAt ? { deviceRoundTripMs: Math.max(0, Date.parse(call.settledAt) - Date.parse(call.deliveredAt)) } : {}),
    };
    if (rejectedTap) {
      metadata.nextStep = 'No input sent. Decide from the current picture below. Do not replay the old tap.';
    } else if (outcome.result.executed === 1 && (outcome.result.observationError || !outcome.result.frameId)) {
      metadata.nextStep = 'Input was dispatched. Read the current page again before deciding. Never replay this tap.';
    } else if (outcome.result.returned === false && outcome.result.executed === 1) {
      metadata.nextStep = 'Tap dispatched. The watched area did not return in time. Check the current image before deciding.';
    } else if (outcome.result.timedOut) {
      metadata.nextStep = 'The wait ended. Check the latest picture. If a small control changed, narrow changeRoi to the result area on future waits.';
    }
  }
  const result = await deviceResult(deps.workspace, call, device.name, screen, tool.render, som, metadata, Boolean(delegated));
  if (call.changeImage && result.content.some(item => item.type === 'image')) {
    const history = await previewImage(call.changeImage);
    if (history) result.content.splice(1, 0, { type: 'text', text: 'Earlier change (history only):' },
      { type: 'image', ...history }, { type: 'text', text: 'Current screen (use this for decisions):' });
  }
  if (rejectedTap) return { ...result, isError: true };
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

function compactScreenPayload(result: Record<string, unknown>): Record<string, unknown> {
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
async function deviceResult(workspace: WorkspaceService, call: StoredDeviceCall, name: string, compact = false, render?: DeviceTool['render'], som?: { boxes: readonly SomBox[] }, metadata: Record<string, unknown> = {}, delegated = false): Promise<McpToolResult> {
  const outcome = call.receipt?.outcome;
  const failed = (code: string, message: string) => {
    const result = errorResult(code, message);
    if (!metadata.receipt) return result;
    const body = { receipt: metadata.receipt };
    return { ...result, structuredContent: { code, message, result: body },
      content: [...result.content, { type: 'text' as const, text: JSON.stringify(body) }] };
  };
  if (!outcome) return failed(call.error?.code ?? 'DEVICE_UNREACHABLE', `${name}: ${call.error?.message ?? 'The call ended without an answer'}`);
  if (!outcome.ok) {
    const gap = call.frameGapMs !== undefined && outcome.code === 'FRAME_EXPIRED'
      ? ` The previous picture reached the server ${call.frameGapMs} ms before this request. Read again and discard the old decision.` : '';
    return failed(outcome.code, `${name}: ${outcome.message ?? 'The device could not complete the call'}${gap}`);
  }
  const json = (value: Record<string, unknown>) => compact ? JSON.stringify(value) : JSON.stringify(value, null, 2);
  const textValue = (value: { device: { id: string; name: string }; result: Record<string, unknown> }) =>
    compact ? { device: value.device, result: compactScreenPayload(value.result) } : value;
  const fileIds = Array.isArray(outcome.result.fileIds) ? [...outcome.result.fileIds] as string[] : [];
  for (const id of [outcome.result.fileId, outcome.result.screenshotFileId]) {
    if (typeof id === 'string' && call.fileIds?.includes(id) && !fileIds.includes(id)) fileIds.push(id);
  }
  // Native virtual-screen captures carry an inline JPEG. Use the same image block as
  // device_virtual_observe so clients do not truncate the picture as a large text result.
  if (call.capability === 'plugin.call' && call.args.pluginId === 'riffet.mobile.virtual-screen' &&
      call.args.op === 'capture' && typeof outcome.result.jpegBase64 === 'string' && outcome.result.jpegBase64) {
    const { jpegBase64, ...result } = outcome.result;
    return imageResult({ device: { id: call.deviceId, name }, result }, jpegBase64);
  }
  // Only the frame id is an action reference. Keep attachment identifiers and local paths out of delegated results.
  const publicResult = { ...outcome.result, ...metadata };
  if (delegated || fileIds.length) delete publicResult.fileIds;
  if (delegated) {
    delete publicResult.timestampMs;
    delete publicResult.fileId;
    delete publicResult.screenshotFileId;
  }
  if (!fileIds.length) {
    const somOverlay = som ? { boxes: som.boxes.length, annotated: false } : undefined;
    const value = { device: { id: call.deviceId, name }, result: { ...publicResult, ...(somOverlay && { somOverlay }) } };
    const note = som ? `\n${somNote(som.boxes.length, false, true)}` : '';
    return { content: [{ type: 'text', text: render ? `${name}\n${render(publicResult)}${note}` : json(textValue(value)) + note }], structuredContent: value };
  }
  const files: Array<Record<string, unknown>> = [];
  const images: McpToolResult['content'] = [];
  let somAnnotated = false;
  for (const id of fileIds) {
    try {
      const { attachment, data } = await workspace.readAttachment(id);
      const filePath = delegated ? undefined : await materializeAttachment(attachment, data, { durable: true });
      if (filePath) files.push({ path: filePath, name: attachment.name, mimeType: attachment.mimeType, size: attachment.size });
      if (!attachment.mimeType.startsWith('image/')) continue;
      let preview: { data: string; mimeType: string } | undefined;
      if (filePath && som && som.boxes.length) {
        const overlaid = await overlaySomOnFile(filePath, som.boxes);
        if (overlaid.annotated && overlaid.data.length) {
          preview = { data: overlaid.data.toString('base64'), mimeType: 'image/jpeg' };
          somAnnotated = true;
        }
      }
      if (!preview) preview = await previewImage(data);
      if (preview) images.push({ type: 'image', ...preview });
      else if (data.length <= PREVIEW_FALLBACK_BYTES) images.push({ type: 'image', data: data.toString('base64'), mimeType: attachment.mimeType });
    } catch { files.push({ ...(!delegated && { fileId: id }), error: 'The file is no longer available' }); }
  }
  const somOverlay = som ? { boxes: som.boxes.length, annotated: somAnnotated } : undefined;
  const value = { device: { id: call.deviceId, name }, result: { ...publicResult, ...((!delegated || files.length) && { files }), ...(somOverlay ? { somOverlay } : {}) } };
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
