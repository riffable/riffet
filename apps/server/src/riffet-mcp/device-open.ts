import { AppError } from '../errors.js';
import { screenDestination, type ScreenProgress, type ScreenProgressInput } from '../assistant-capability.js';
import type { Session } from '../../../../packages/contracts/src/index.js';
import { type DeviceCallDeps } from './device-calls.js';
import { rejectedInput } from './control-receipt.js';
import { DEFAULT_WAIT, type DeviceTool, stringArg, textResult, type McpToolResult } from './tool-catalog.js';
import type { StoredDeviceCall } from './devices.js';

export const DEVICE_OPEN_TOOL: DeviceTool = {
  name: 'device_open', capability: 'app.open', audit: 'launch',
  description: 'Open an Android app, a web link, or a web link in one specified app. Prefer package when known. Check the foreground and page before acting. Never repeat an uncertain launch.',
  properties: {
    app: { type: 'string', description: 'Exact application name. Omit if using package.' },
    package: { type: 'string', description: 'Exact installed Android package.' },
    url: { type: 'string', description: 'Public HTTP(S) destination. Without an app the system chooses a handler.' },
  },
  args: input => {
    if (Object.keys(input).some(k => !['app', 'package', 'url', 'device', 'timeoutSeconds'].includes(k))) throw invalid('Unexpected open argument');
    const app = stringArg(input, 'app', 200, 'app' in input)?.trim();
    const pkg = stringArg(input, 'package', 255, 'package' in input);
    const url = 'url' in input ? screenDestination(input.url).href : undefined;
    if (('app' in input && (!app || pkg)) || (!app && !pkg && !url)) throw invalid('Use app or package, a URL, or both an application and URL');
    if (pkg && !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(pkg)) throw invalid('Invalid Android package');
    return { app, package: pkg, url };
  },
};

const invalid = (message: string) => new AppError('INVALID_ARGUMENT', message);
type Check = (input: ScreenProgressInput) => ScreenProgress | undefined;

/** Name lookup is read-only. A later launch must still have its original device and permission. */
export async function openDestination(
  deps: DeviceCallDeps, session: Session, deviceId: string, input: Record<string, unknown>, signal?: AbortSignal, check?: Check,
): Promise<StoredDeviceCall | McpToolResult> {
  const device = deps.auth.device(deviceId);
  if (device?.platform !== 'android') return rejectedInput('DEVICE_NOT_ALLOWED', 'Select an Android phone');
  let caps = device.capabilities ?? [];
  const fixed = check?.({})?.scope;
  if (check && (!fixed?.open || !fixed.visual || Object.keys(input).length)) {
    return rejectedInput('DEVICE_NOT_ALLOWED', 'Only the caller can specify the starting destination');
  }
  const request = DEVICE_OPEN_TOOL.args(fixed?.open ? { package: fixed.visual!.packageName, ...fixed.open } : input);
  const { app, url } = request;
  let pkg = request.package;
  const timeout = input.timeoutSeconds ?? DEFAULT_WAIT.initial;
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 1 || timeout > DEFAULT_WAIT.max) throw invalid('Invalid timeoutSeconds');
  const deadline = performance.now() + timeout * 1000;
  const call = (capability: StoredDeviceCall['capability'], args: Record<string, unknown>) =>
    deps.devices.call({ sessionId: session.id, deviceId, capability, args, timeoutMs: Math.max(1, Math.floor(deadline - performance.now())), ...(signal && { signal }) });
  const missing = (capability: string) => rejectedInput('DEVICE_CAPABILITY_MISSING', 'This destination needs ' + capability + '. No launch was sent.');
  if (app) {
    if (!caps.includes('app.launch')) return missing('app.launch');
    const lookup = await call('app.launch', { list: true, query: app });
    const answer = lookup.receipt?.outcome;
    if (!answer?.ok) return lookup;
    const apps = (Array.isArray(answer.result.apps) ? answer.result.apps : []).filter(item =>
      typeof item?.app === 'string' && typeof item.package === 'string');
    const exact = apps.filter(item => item.app.toLowerCase() === String(app).toLowerCase());
    if (exact.length !== 1) return textResult({ result: { receipt: { input: 'not_sent', wait: 'none', outcome: 'unknown' }, candidates: apps.map(({ app, package: id, blocked }) => ({ app, package: id, blocked })) } });
    if (exact[0].blocked) return rejectedInput('DEVICE_NOT_ALLOWED', 'The selected app is blocked');
    if (performance.now() >= deadline) return rejectedInput('DEVICE_TIMEOUT', 'The app search used the deadline. No app was launched.');
    pkg = DEVICE_OPEN_TOOL.args({ package: exact[0].package }).package;
    const owner = deps.store.getSession(session.id);
    const current = deps.auth.device(deviceId);
    caps = current?.capabilities ?? [];
    if (signal?.aborted || owner.archivedAt || !owner.toolGroups?.includes(`device:${deviceId}`) || current?.platform !== 'android' || !current.allowControl) {
      return rejectedInput('DEVICE_NOT_ALLOWED', 'The device grant ended before launch');
    }
  }
  if (!pkg) return caps.includes('open_url') ? call('open_url', { url }) : missing('open_url');
  const capability = caps.includes('app.open') ? 'app.open' : 'app.launch';
  if (!caps.includes(capability) || ((url || check) && capability !== 'app.open')) return missing('app.open');
  if (check) check({ open: 'request' });
  return call(capability, { package: pkg, ...(url ? { url } : {}), ...(!check && caps.includes('screen.observe') && { observe: true }) });
}
