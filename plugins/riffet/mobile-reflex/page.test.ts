import { describe, expect, it, beforeEach, vi } from 'vitest';
import type { PluginDeviceCallResult, PluginDevicesHost, PluginHost } from '@riffet/plugin-api';
import { reflexPage } from './page.js';
import { clearStatusCache } from './status.js';

type InvokeRequest = Parameters<PluginDevicesHost['invokePlugin']>[0];
type InvokeFn = (req: InvokeRequest) => Promise<PluginDeviceCallResult>;

const ok = (result: Record<string, unknown>): PluginDeviceCallResult => ({ ok: true, deviceId: 'd1', result });

function hostWith(invoke: InvokeFn, devices: unknown[] = [
  { id: 'd1', name: 'Pixel 8', platform: 'android', online: true, allowControl: true, capabilities: ['plugin.call'] },
]): PluginHost {
  return {
    error: (code: string, message: string, statusCode = 400) => Object.assign(new Error(message), { code, statusCode }),
    sessions: { assistantMainSessionId: () => 's-main' },
    devices: { listForSession: () => devices as never, invokePlugin: invoke },
  } as unknown as PluginHost;
}

const invokeStub: InvokeFn = async req => {
  if (req.op === 'rules.list') {
    return ok({
      count: 3,
      rules: [
        { id: 'r-active', name: '开屏跳过', category: 'ad_skip', enabled: true, approvedByOwner: true },
        { id: 'r-draft', name: '青少年模式', category: 'popup_dismiss', enabled: false, approvedByOwner: false },
        { id: 'r-on', name: '已启用待批', category: 'custom', enabled: true, approvedByOwner: false },
      ],
    });
  }
  if (req.op === 'stats') {
    return ok({
      totalHits: 12, totalActions: 10, hits: 12, clicks: 10, blocked: 3,
      blockedArbiter: 1, blockedSafety: 1, blockedLimit: 1, failed: 0,
      perRule: { 'r-active': { hits: 12, blockedArbiter: 1 } },
    });
  }
  return { ok: false, deviceId: 'd1', code: 'UNKNOWN_OP', message: req.op };
};

beforeEach(() => clearStatusCache());

describe('reflex plugin page', () => {
  it('renders device rule counts and aggregate totals in Chinese', async () => {
    const page = reflexPage(hostWith(invokeStub));
    const model = await page.read({ locale: 'zh-Hans' });
    const labels = JSON.stringify(model.sections);
    expect(labels).toContain('Pixel 8');
    expect(labels).toContain('待审批');
    const deviceRow = model.sections[0]!.items.find(item => item.kind === 'row' && item.id === 'device:d1');
    expect(deviceRow).toMatchObject({ kind: 'row', value: expect.stringContaining('生效中 1') });
    expect(deviceRow).toMatchObject({ kind: 'row', value: expect.stringContaining('待审批 2') });
    const pendingRow = model.sections[1]!.items.find(item => item.kind === 'row' && item.id === 'pending-rules');
    expect(pendingRow).toMatchObject({ value: '2' });
    expect(model.refreshMs).toBe(10_000);
  });

  it('renders an empty state when no Android device is bound', async () => {
    const page = reflexPage(hostWith(invokeStub, []));
    const model = await page.read({ locale: 'en' });
    expect(JSON.stringify(model.sections)).toContain('No online Android device');
    expect(model.sections).toHaveLength(1);
  });

  it('targets each bound device and keeps independent rule and counter readings after partial failures', async () => {
    const devices = ['d1', 'd2'].map(id => ({ id, name: id, platform: 'android', online: true, allowControl: true }));
    const invoke = vi.fn<InvokeFn>(async req => {
      if (req.deviceId === 'd1' && req.op === 'rules.list') return invokeStub(req);
      if (req.deviceId === 'd2' && req.op === 'stats') return { ...await invokeStub(req), deviceId: 'd2' };
      return { ok: false, deviceId: req.deviceId ?? '', code: 'DEVICE_ERROR' };
    });
    const page = reflexPage(hostWith(invoke, devices));
    const { sections } = await page.read({ locale: 'en' });
    expect(invoke.mock.calls.map(([req]) => [req.deviceId, req.op]).sort()).toEqual([
      ['d1', 'rules.list'], ['d1', 'stats'], ['d2', 'rules.list'], ['d2', 'stats'],
    ]);
    expect(sections[1]).toMatchObject({ footer: expect.any(String) });
    expect(sections[1]!.items[0]).toMatchObject({ value: '3' });
    expect(sections[2]).toMatchObject({ footer: expect.any(String) });
    expect(sections[2]!.items[0]).toMatchObject({ value: '12' });
    const stats = await page.read({ locale: 'en', path: 'stats' });
    expect(stats.sections.find(section => section.id === 'device-stats:d1')?.items[0]).not.toHaveProperty('value');
  });

  it('shows the device error code when probing fails', async () => {
    const invoke: InvokeFn = async () => ({ ok: false, deviceId: 'd1', code: 'DEVICE_NOT_ALLOWED', message: 'control off' });
    const page = reflexPage(hostWith(invoke));
    const model = await page.read({ locale: 'zh' });
    const row = model.sections[0]!.items.find(item => item.kind === 'row' && item.id === 'device:d1');
    expect(row).toMatchObject({ tone: 'danger', detail: 'DEVICE_NOT_ALLOWED' });
    expect(model.sections.flatMap(section => section.items).some(item => 'value' in item && item.value === '0')).toBe(false);
  });

  it('renders the stats subpage with per-rule counters', async () => {
    const page = reflexPage(hostWith(invokeStub));
    const model = await page.read({ locale: 'zh-Hans', path: 'stats' });
    expect(model.title).toContain('统计');
    const json = JSON.stringify(model);
    expect(json).toContain('r-active');
    expect(json).toContain('12');
  });

  it('refresh action re-probes and unknown actions throw', async () => {
    const invoke = vi.fn(invokeStub);
    const provider = reflexPage(hostWith(invoke));
    await provider.read({ locale: 'en' });
    const callsAfterRead = invoke.mock.calls.length;
    await provider.run!({ locale: 'en' }, 'refresh');
    expect(invoke.mock.calls.length).toBeGreaterThan(callsAfterRead);
    await expect(provider.run!({ locale: 'en' }, 'nope')).rejects.toMatchObject({ code: 'UNKNOWN_ACTION' });
  });

  it('does not call devices when the host lacks a session helper', async () => {
    const invoke = vi.fn(invokeStub);
    const host = {
      error: (c: string, m: string) => Object.assign(new Error(m), { code: c }),
      devices: { listForSession: () => [], invokePlugin: invoke },
    } as unknown as PluginHost;
    const model = await reflexPage(host).read({ locale: 'en' });
    expect(invoke).not.toHaveBeenCalled();
    expect(JSON.stringify(model.sections)).toContain('No online Android device');
  });
});
