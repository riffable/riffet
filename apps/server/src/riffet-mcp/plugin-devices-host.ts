import type { PluginDeviceCallFile, PluginDeviceCallResult, PluginDevicesHost } from '@riffet/plugin-api';
import { materializeAttachment } from '../backends/attachments.js';
import type { Auth } from '../auth.js';
import type { Store } from '../store.js';
import type { WorkspaceService } from '../workspace/index.js';
import { deviceGroupIds, type DeviceChannel, type StoredDeviceCall } from './devices.js';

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
}

const failure = (deviceId: string, code: string, message: string): PluginDeviceCallResult => ({ ok: false, deviceId, code, message });

function boundDeviceIds(deps: PluginDevicesHostDeps, sessionId: string): string[] {
  let session;
  try { session = deps.store.getSession(sessionId); } catch { return []; }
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
        const call = await deps.devices.call({
          sessionId, deviceId, capability: 'plugin.call',
          args: { pluginId, op, args },
          timeoutMs: timeoutSeconds * 1000,
          ...(request.signal ? { signal: request.signal } : {}),
        });
        return await settle(deviceId, call);
      } catch (error) {
        return failure(deviceId, 'DEVICE_CALL_FAILED', error instanceof Error ? error.message : 'The device call failed');
      }
    },
  };
}
