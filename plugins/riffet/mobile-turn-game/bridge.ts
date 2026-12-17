import type { AgentToolContent, AgentToolResult, PluginDeviceCallResult, PluginHost } from '@riffet/plugin-api';
import { overlayGridFile } from './grid-overlay.js';

/*
 * Adapter over `host.devices` for the turn-game server plugin. Device-level refusals become an
 * `isError` result; board frames are composited with the normalized 0..999 coordinate grid before
 * they reach the model.
 */

export const TURN_GAME_PLUGIN_ID = 'riffet.mobile.turn-game';

export interface CallOptions {
  sessionId: string;
  deviceId?: string;
  signal: AbortSignal;
  timeoutSeconds?: number;
}

export async function invokeTurnGame(host: PluginHost, op: string, args: Record<string, unknown>, options: CallOptions): Promise<PluginDeviceCallResult> {
  if (!host.devices) throw host.error('DEVICES_UNAVAILABLE', 'This server does not offer paired-device calls to plugins', 501);
  return host.devices.invokePlugin({
    sessionId: options.sessionId,
    ...(options.deviceId ? { deviceId: options.deviceId } : {}),
    pluginId: TURN_GAME_PLUGIN_ID,
    op,
    args,
    ...(options.timeoutSeconds !== undefined ? { timeoutSeconds: options.timeoutSeconds } : {}),
    signal: options.signal,
  });
}

export function deviceFailure(call: PluginDeviceCallResult): AgentToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: `${call.code ?? 'DEVICE_ERROR'}: ${call.message ?? 'the phone could not complete the call'}` }],
  };
}

export function jsonResult(value: Record<string, unknown>, extraContent: AgentToolContent[] = []): AgentToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }, ...extraContent],
    structuredContent: value,
  };
}

/** The board frame the op named (`fileId`) or the first attached image. */
export function pickBoardImage(call: PluginDeviceCallResult): { fileId: string; path: string; mimeType: string } | undefined {
  const images = (call.files ?? []).filter(file => file.mimeType.startsWith('image/'));
  if (!images.length) return undefined;
  const wanted = call.result?.fileId;
  if (typeof wanted === 'string') return images.find(file => file.fileId === wanted) ?? images[0];
  return images[0];
}

/** Overlay the coordinate grid on the board frame and return an inline JPEG block. */
export async function gridImageBlock(path: string): Promise<AgentToolContent | undefined> {
  try {
    const { data } = await overlayGridFile(path);
    return { type: 'image', data: data.toString('base64'), mimeType: 'image/jpeg' };
  } catch {
    return undefined;
  }
}

export function optionalDevice(args: Record<string, unknown>, error: PluginHost['error']): string | undefined {
  const value = args.device;
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 120) throw error('INVALID_ARGUMENT', 'device must be a device id string of at most 120 characters', 400);
  return value;
}
