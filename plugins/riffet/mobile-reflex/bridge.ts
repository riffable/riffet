import { readFile } from 'node:fs/promises';
import type { AgentToolContent, AgentToolResult, PluginDeviceCallResult, PluginHost } from '@riffet/plugin-api';

/*
 * Thin adapter over `host.devices` for the reflex server plugin. It keeps every call session-bound and
 * turns the host's structured failure into an `isError` tool result the Agent reads as `CODE: message`.
 */

export const REFLEX_PLUGIN_ID = 'riffet.mobile.reflex';

export interface CallOptions {
  sessionId: string;
  deviceId?: string;
  signal: AbortSignal;
  timeoutSeconds?: number;
}

export async function invokeReflex(host: PluginHost, op: string, args: Record<string, unknown>, options: CallOptions): Promise<PluginDeviceCallResult> {
  if (!host.devices) throw host.error('DEVICES_UNAVAILABLE', 'This server does not offer paired-device calls to plugins', 501);
  return host.devices.invokePlugin({
    sessionId: options.sessionId,
    ...(options.deviceId ? { deviceId: options.deviceId } : {}),
    pluginId: REFLEX_PLUGIN_ID,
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

/** Pick the image the op named (singular fileId) or the only image the call attached. */
export function pickImage(call: PluginDeviceCallResult, ...preferredKeys: string[]): { fileId: string; path: string; mimeType: string } | undefined {
  const images = (call.files ?? []).filter(file => file.mimeType.startsWith('image/'));
  if (!images.length) return undefined;
  const result = call.result ?? {};
  for (const key of preferredKeys) {
    const wanted = result[key];
    if (typeof wanted === 'string') {
      const match = images.find(file => file.fileId === wanted);
      if (match) return match;
    }
  }
  return images[0];
}

/** A bounded JPEG preview block for an attached screenshot; undefined when it cannot be decoded. */
export async function previewImageBlock(path: string): Promise<AgentToolContent | undefined> {
  try {
    const { default: sharp } = await import('sharp');
    const data = await readFile(path);
    const encoded = await sharp(data, { limitInputPixels: 64 * 1024 * 1024 }) // perf-rules: allow 插件边界不得引用 contracts/budgets；sharp 解码像素上限，与服务端截图预览同值
      .rotate()
      .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 80 }).toBuffer();
    return { type: 'image', data: encoded.toString('base64'), mimeType: 'image/jpeg' };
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
