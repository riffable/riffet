import type { PluginDeviceCallFile, PluginDeviceCallResult, PluginDevicesHost, PluginVstreamCallbacks, PluginVstreamPointerRequest, PluginVstreamRequest, PluginVirtualDisplayHost } from '@riffet/plugin-api';
import { controlReceipt } from './control-receipt.js';
import { SCREEN_PLUGIN } from './screen-frames.js';
import { materializeAttachment } from '../backends/attachments.js';
import type { Auth } from '../auth.js';
import { AppError } from '../errors.js';
import type { Store } from '../store.js';
import type { WorkspaceService } from '../workspace/index.js';
import { deviceGroupIds, type DeviceChannel, type StoredDeviceCall } from './devices.js';
import type { MediaHub, MediaViewer } from './media-hub.js';
import { normalizeTarget } from './t2-bridge.js';
import type { T2Bridge } from './t2-bridge.js';

/*
 * The `host.devices` port for in-process plugins: the same session-bound, control-gated `plugin.call`
 * bridge the `device_plugin_call` MCP tool uses. A plugin never names an arbitrary device — only one the
 * conversation snapshot bound and that still allows control. Attached files are read from the workspace
 * and materialized to durable named copies, exactly as `callDeviceTool` does.
 */

const DEFAULT_TIMEOUT_SECONDS = 30;
const MAX_TIMEOUT_SECONDS = 120;
const MAX_ID_LENGTH = 120;
const MAX_ARGS_BYTES = 128 * 1024;

export interface PluginDevicesHostDeps {
  store: Store;
  auth: Auth;
  devices: DeviceChannel;
  workspace: WorkspaceService;
  t2?: T2Bridge;
  /** VS2 fan-out hub; enables the `stream`/`pointer` host methods. */
  mediaHub?: MediaHub;
}

const failure = (deviceId: string, code: string, message: string): PluginDeviceCallResult => ({ ok: false, deviceId, code, message });

function boundDeviceIds(deps: PluginDevicesHostDeps, sessionId: string): string[] {
  let session;
  try { session = deps.store.getSession(sessionId); } catch { return []; }
  if (session.archivedAt) return [];
  return deviceGroupIds(session).filter(id => Boolean(deps.auth.device(id)));
}

export function createPluginDevicesHost(deps: PluginDevicesHostDeps): PluginDevicesHost {
  const materializeFiles = async (call: StoredDeviceCall, result: Record<string, unknown>): Promise<PluginDeviceCallFile[]> => {
    // `call.fileIds` is the authoritative list the device uploaded through the call's files endpoint;
    // `result.fileIds` covers answers that name files inline. The real mobile plugins return a singular
    // `fileId`/`screenshotFileId` while the upload itself is tracked on the call.
    const ids = new Set<string>([
      ...(call.fileIds ?? []),
      ...(Array.isArray(result.fileIds) ? result.fileIds.filter((id): id is string => typeof id === 'string') : []),
    ]);
    const files: PluginDeviceCallFile[] = [];
    for (const fileId of ids) {
      try {
        const { attachment, data } = await deps.workspace.readAttachment(fileId);
        const path = await materializeAttachment(attachment, data, { durable: true });
        files.push({ fileId, path, mimeType: attachment.mimeType, name: attachment.name });
      } catch { /* a pruned or missing file is simply absent from the result */ }
    }
    return files;
  };

  const settle = async (deviceId: string, call: StoredDeviceCall): Promise<PluginDeviceCallResult> => {
    const outcome = call.receipt?.outcome;
    if (!outcome) {
      return failure(deviceId, call.error?.code ?? 'DEVICE_UNREACHABLE', call.error?.message ?? 'The call ended without an answer');
    }
    if (!outcome.ok) return failure(deviceId, outcome.code, outcome.message ?? 'The device could not complete the call');
    const result = outcome.result ?? {};
    return { ok: true, deviceId, result, files: await materializeFiles(call, result) };
  };

  return {
    currentFrame(sessionId, requested) {
      const bound = boundDeviceIds(deps, sessionId);
      const deviceId = requested ?? (bound.length === 1 ? bound[0] : undefined);
      if (!deviceId || !bound.includes(deviceId)) return;
      const device = deps.auth.device(deviceId);
      if (!device?.allowControl || device.platform !== 'android' || !device.capabilities?.includes('plugin.call') ||
          !device.mobilePlugins?.some(p => p.id === 'riffet.mobile.screen-agent' && p.enabled && p.active !== false)) return;
      const frame = deps.devices.currentFrame(deviceId, sessionId);
      if (!frame) return;
      const { frameId, packageName, width, height, frameWait, returnWait } = frame;
      return { deviceId, frameId, packageName, width, height, frameWait, returnWait };
    },

    listForSession(sessionId) {
      return boundDeviceIds(deps, sessionId).map(id => deps.devices.info(deps.auth.device(id)!));
    },

    async invokePlugin(request) {
      const { sessionId, pluginId, op } = request;
      const requestedDevice = typeof request.deviceId === 'string' && request.deviceId.trim() ? request.deviceId : undefined;

      if (typeof pluginId !== 'string' || !pluginId || pluginId.length > MAX_ID_LENGTH) {
        return failure(requestedDevice ?? '', 'INVALID_ARGUMENT', `pluginId must be a non-empty string of at most ${MAX_ID_LENGTH} characters`);
      }
      if (typeof op !== 'string' || !op || op.length > MAX_ID_LENGTH) {
        return failure(requestedDevice ?? '', 'INVALID_ARGUMENT', `op must be a non-empty string of at most ${MAX_ID_LENGTH} characters`);
      }
      let args: Record<string, unknown> = {};
      if (request.args !== undefined && request.args !== null) {
        if (typeof request.args !== 'object' || Array.isArray(request.args)) {
          return failure(requestedDevice ?? '', 'INVALID_ARGUMENT', 'args must be an object');
        }
        args = request.args;
        if (Buffer.byteLength(JSON.stringify(args), 'utf8') > MAX_ARGS_BYTES) {
          return failure(requestedDevice ?? '', 'INVALID_ARGUMENT', `args must serialize to at most ${MAX_ARGS_BYTES} bytes`);
        }
      }
      const timeoutSeconds = request.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
      if (typeof timeoutSeconds !== 'number' || !Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > MAX_TIMEOUT_SECONDS) {
        return failure(requestedDevice ?? '', 'INVALID_ARGUMENT', `timeoutSeconds must be a number from 1 to ${MAX_TIMEOUT_SECONDS}`);
      }

      const bound = boundDeviceIds(deps, sessionId);
      let deviceId = requestedDevice;
      if (!deviceId) {
        if (bound.length === 0) return failure('', 'DEVICE_NOT_ALLOWED', 'This conversation has no paired device selected');
        if (bound.length > 1) return failure('', 'DEVICE_REQUIRED', `device is required: one of ${bound.join(', ')}`);
        deviceId = bound[0]!;
      }
      if (!bound.includes(deviceId)) {
        return failure(deviceId, 'DEVICE_NOT_ALLOWED', `${deviceId} is not one of this conversation's devices (${bound.join(', ')})`);
      }
      const device = deps.auth.device(deviceId);
      if (!device) return failure(deviceId, 'DEVICE_NOT_ALLOWED', 'The device is no longer paired');
      if (device.allowControl !== true) {
        return failure(deviceId, 'DEVICE_NOT_ALLOWED', `${device.name} does not allow being controlled; the user can turn it on in the Riffet app on that device`);
      }
      if (!(device.capabilities ?? []).includes('plugin.call')) {
        return failure(deviceId, 'DEVICE_CAPABILITY_MISSING', `${device.name} does not offer plugin.call right now`);
      }

      try {
        const preview = pluginId === SCREEN_PLUGIN && op === 'capture_frame' && args.preview === true;
        const decision = !preview && pluginId === SCREEN_PLUGIN && ['capture_frame', 'wait_visual', 'act_and_observe', 'act_if_unchanged'].includes(op);
        const call = await deps.devices.call({
          sessionId, deviceId, capability: 'plugin.call',
          args: preview ? { pluginId, op, preview, args: { maxEdge: args.maxEdge } } : { pluginId, op, args },
          ...(decision && { decision: { granted: () => boundDeviceIds(deps, sessionId).includes(deviceId!) } }),
          timeoutMs: timeoutSeconds * 1000,
          ...(request.signal ? { signal: request.signal } : {}),
        });
        const outcome = call.receipt?.outcome;
        if (preview && outcome?.ok) {
          if (request.signal?.aborted || !boundDeviceIds(deps, sessionId).includes(deviceId) || !deps.auth.device(deviceId)?.allowControl) {
            return failure(deviceId, 'DEVICE_NOT_ALLOWED', 'Screen preview access ended');
          }
          if (!call.changeImage) return failure(deviceId, 'DEVICE_FAILED', 'No preview image was uploaded');
          const { width, height, timestampMs } = outcome.result;
          return { ok: true, deviceId, result: { width, height, timestampMs, jpegBase64: call.changeImage.toString('base64') } };
        }
        const response = await settle(deviceId, call);
        if (decision) {
          response.receipt = controlReceipt(call, op === 'capture_frame' || op === 'wait_visual');
        }
        return response;
      } catch (error) {
        return failure(deviceId, 'DEVICE_CALL_FAILED', error instanceof Error ? error.message : 'The device call failed');
      }
    },

    ...(deps.t2 ? {
      virtualDisplay: ((): PluginVirtualDisplayHost => {
        const t2 = deps.t2!;
        const resolveAndroid = (sessionId: string, requested?: string): { deviceId: string; bound: string[] } => {
          const bound = boundDeviceIds(deps, sessionId);
          const android = bound.filter(id => deps.auth.device(id)?.platform === 'android');
          let deviceId = typeof requested === 'string' && requested.trim() ? requested.trim() : undefined;
          if (!deviceId) {
            if (android.length === 0) throw new AppError('DEVICE_NOT_ALLOWED', 'No Android device bound to this conversation', 403);
            if (android.length > 1) throw new AppError('DEVICE_REQUIRED', `deviceId is required: one of ${android.join(', ')}`, 400);
            deviceId = android[0]!;
          }
          if (!bound.includes(deviceId)) throw new AppError('DEVICE_NOT_ALLOWED', `${deviceId} is not bound to this conversation`, 403);
          const dev = deps.auth.device(deviceId);
          if (!dev || dev.platform !== 'android') throw new AppError('DEVICE_NOT_ALLOWED', 'Virtual display requires a paired Android device', 403);
          if (dev.allowControl !== true) throw new AppError('DEVICE_NOT_ALLOWED', `${dev.name} does not allow being controlled`, 403);
          return { deviceId, bound };
        };
        return {
          async status(sessionId, requested) {
            const { deviceId, bound } = resolveAndroid(sessionId, requested);
            const st = await t2.getStatus(deviceId, bound, sessionId);
            return {
              deviceId,
              adbState: st.adbState,
              dexReady: st.dexReady,
              running: st.running,
              ...(st.session ? {
                displayId: st.session.displayId,
                width: st.session.width,
                height: st.session.height,
                dpi: st.session.dpi,
                trusted: st.session.trusted,
                ownFocus: st.session.ownFocus,
              } : {}),
            };
          },
          async launch(sessionId, req) {
            const { deviceId, bound } = resolveAndroid(sessionId, req.deviceId);
            const res = await t2.launch(deviceId, bound, {
              packageName: req.packageName,
              ...(req.component ? { component: req.component } : {}),
              ...(req.target ? { target: req.target } : {}),
            }, {
              ...(req.width !== undefined ? { width: req.width } : {}),
              ...(req.height !== undefined ? { height: req.height } : {}),
              ...(req.dpi !== undefined ? { dpi: req.dpi } : {}),
            }, sessionId);
            return { deviceId, displayId: res.displayId, packageName: req.packageName };
          },
          async capture(sessionId, req) {
            const { deviceId, bound } = resolveAndroid(sessionId, req?.deviceId);
            const cap = await t2.capture(deviceId, bound, {
              ...(req?.target ? { target: req.target } : {}),
              ...(req?.maxEdge !== undefined ? { maxEdge: req.maxEdge } : {}),
              ...(req?.quality !== undefined ? { quality: req.quality } : {}),
              ...(req?.sinceTimestampMs !== undefined ? { sinceTimestampMs: req.sinceTimestampMs } : {}),
            }, sessionId);
            if (cap.unchanged === true) {
              return {
                deviceId,
                displayId: cap.displayId,
                width: 0,
                height: 0,
                jpegBase64: '',
                timestampMs: cap.timestampMs,
                secure: false,
                unchanged: true,
              };
            }
            return {
              deviceId,
              displayId: cap.displayId,
              jpegBase64: cap.jpegBase64,
              timestampMs: cap.timestampMs,
              secure: cap.secure,
              width: cap.width,
              height: cap.height,
            };
          },
          async tap(sessionId, req) {
            const { deviceId, bound } = resolveAndroid(sessionId, req.deviceId);
            await t2.tap(deviceId, bound, {
              x: req.x, y: req.y,
              ...(req.holdMs !== undefined ? { holdMs: req.holdMs } : {}),
              ...(req.target ? { target: req.target } : {}),
            }, sessionId);
          },
          async drag(sessionId, req) {
            const { deviceId, bound } = resolveAndroid(sessionId, req.deviceId);
            await t2.drag(deviceId, bound, {
              points: req.points,
              ...(req.durationMs !== undefined ? { durationMs: req.durationMs } : {}),
              ...(req.target ? { target: req.target } : {}),
            }, sessionId);
          },
          async key(sessionId, req) {
            const { deviceId, bound } = resolveAndroid(sessionId, req.deviceId);
            await t2.key(deviceId, bound, { keyCode: req.keyCode, ...(req.target ? { target: req.target } : {}) }, sessionId);
          },
          async text(sessionId, req) {
            const { deviceId, bound } = resolveAndroid(sessionId, req.deviceId);
            await t2.text(deviceId, bound, { text: req.text, ...(req.target ? { target: req.target } : {}) }, sessionId);
          },
          async rotate(sessionId, req) {
            const { deviceId, bound } = resolveAndroid(sessionId, req?.deviceId);
            return t2.rotate(deviceId, bound, { ...(req?.target ? { target: req.target } : {}) }, sessionId);
          },
          async action(sessionId, req) {
            const { deviceId, bound } = resolveAndroid(sessionId, req.deviceId);
            await t2.action(deviceId, bound, { name: req.name, ...(req.target ? { target: req.target } : {}) }, sessionId);
          },
          async listApps(sessionId, requested) {
            const { deviceId, bound } = resolveAndroid(sessionId, requested);
            return t2.listApps(deviceId, bound, sessionId);
          },
          ...(deps.mediaHub ? {
            async stream(sessionId: string, req: PluginVstreamRequest, callbacks: PluginVstreamCallbacks) {
              const { deviceId } = resolveAndroid(sessionId, req.deviceId);
              const target = normalizeTarget(req.target);
              const hub = deps.mediaHub!;
              const viewer: MediaViewer = {
                send: frame => callbacks.onFrame(frame),
                bufferedAmount: () => callbacks.bufferedAmount(),
                onSourceState: (state, meta) => callbacks.onState(state, meta),
              };
              const detach = hub.attachViewer(deviceId, target, viewer, {
                sessionId,
                ...(req.maxEdge !== undefined ? { maxEdge: req.maxEdge } : {}),
                ...(req.fps !== undefined ? { fps: req.fps } : {}),
                ...(req.bitrate !== undefined ? { bitrate: req.bitrate } : {}),
              });
              return { detach, requestIdr: () => hub.requestIdr(deviceId, target) };
            },
            async pointer(sessionId: string, req: PluginVstreamPointerRequest) {
              const { deviceId } = resolveAndroid(sessionId, req.deviceId);
              if (!Number.isInteger(req.x) || !Number.isInteger(req.y) || req.x < 0 || req.x > 999 || req.y < 0 || req.y > 999) {
                throw new AppError('INVALID_ARGUMENT', 'x and y must be integers from 0 to 999', 400);
              }
              if (!['down', 'move', 'up', 'cancel'].includes(req.phase)) {
                throw new AppError('INVALID_ARGUMENT', 'phase must be down, move, up or cancel', 400);
              }
              const target = normalizeTarget(req.target);
              return deps.mediaHub!.sendInput(deviceId, { op: 'pointer', target, phase: req.phase, x: req.x, y: req.y });
            },
          } : {}),
          async stop(sessionId, requested) {
            const { deviceId } = resolveAndroid(sessionId, requested);
            await t2.stop(deviceId, sessionId);
          },
        };
      })(),
    } : {}),
  };
}
