import type { DeviceCapability } from '../../../../packages/contracts/src/index.js';
import type { PublicDevice } from '../auth.js';
import { AppError } from '../errors.js';
import type { DeviceTool } from './tool-catalog.js';

/*
 * Generic mobile-plugin bridge (`plugin.call`): one stable tool for every plugin a phone hosts. The
 * server knows no plugin-specific ops; `pluginId`/`op`/`args` are forwarded as the call's args and
 * the device's plugin gate (and its declared permissions in `DeviceInfo.mobilePlugins`) decides what
 * may run. Main-screen targeting is the exception: Agent actions there belong to the screened device
 * tools, while internal device-channel callers can still use it. File and image results go through
 * the same attachment handling as every other device tool.
 */

const PLUGIN_CALL_CAPABILITY: readonly DeviceCapability[] = ['plugin.call'];

/**
 * Whether a device gets the plugin bridge: Android phones, which host the mobile plugin runtime, or
 * any device reporting `plugin.call`. By platform, which does not change, so the tool list stays stable.
 */
export const isPluginCallDevice = (device: PublicDevice) =>
  device.platform === 'android' || (device.capabilities ?? []).some(item => PLUGIN_CALL_CAPABILITY.includes(item));

/** Generic op arguments are persisted with the call and sent over the device stream; keep one call bounded. */
const MAX_ARGS_BYTES = 128 * 1024;
const MAX_ID_LENGTH = 120;

const invalid = (message: string) => new AppError('INVALID_ARGUMENT', message);

export const PLUGIN_CALL_TOOLS: readonly DeviceTool[] = [
  {
    name: 'device_plugin_call', capability: 'plugin.call', wait: { initial: 30, max: 120 },
    description: 'Call a generic operation of a plugin hosted by the paired phone. Discover plugins and their ops with list_devices (the mobilePlugins field: id, ops, permissions, enabled). For standard UI-tree observation, taps, typing, scrolling, and launching apps, always use device_observe / device_act / device_launch_app instead of riffet.mobile.screen-agent; reserve riffet.mobile.screen-agent here strictly for visual-canvas ops (capture_frame, watch_frame, act_if_unchanged, wait_visual, act_gestures). Pass pluginId, the op name and the op-specific args object. The phone\'s plugin permission and app-scope gates decide whether the operation runs; a failed op returns the plugin\'s code and message. Results may include files or images, attached like other device tools.',
    properties: {
      pluginId: { type: 'string', description: 'Plugin id from mobilePlugins, e.g. riffet.mobile.reflex.' },
      op: { type: 'string', description: 'Operation name the plugin declares in its ops list, e.g. snapshot or rules.propose.' },
      args: { type: 'object', description: 'Operation arguments, shaped by the plugin.', additionalProperties: true },
    },
    required: ['pluginId', 'op'],
    args: input => {
      const { pluginId, op } = input;
      if (typeof pluginId !== 'string' || !pluginId || pluginId.length > MAX_ID_LENGTH) throw invalid(`pluginId must be a non-empty string of at most ${MAX_ID_LENGTH} characters`);
      if (typeof op !== 'string' || !op || op.length > MAX_ID_LENGTH) throw invalid(`op must be a non-empty string of at most ${MAX_ID_LENGTH} characters`);
      let args: Record<string, unknown> = {};
      if (input.args !== undefined && input.args !== null) {
        if (typeof input.args !== 'object' || Array.isArray(input.args)) throw invalid('args must be an object');
        args = input.args as Record<string, unknown>;
        if (pluginId === 'riffet.mobile.virtual-screen' && args.target === 'main') {
          throw new AppError('DEVICE_NOT_ALLOWED', 'Main-screen actions must use device_observe, device_act, or device_launch_app. Use device_virtual_* for the virtual screen.', 403);
        }
        if (Buffer.byteLength(JSON.stringify(args), 'utf8') > MAX_ARGS_BYTES) throw invalid(`args must serialize to at most ${MAX_ARGS_BYTES} bytes`);
      }
      return { pluginId, op, args };
    },
  },
];
