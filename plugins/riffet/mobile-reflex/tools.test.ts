import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import type { PluginDeviceCallResult, PluginDevicesHost, PluginHost } from '@riffet/plugin-api';
import { slimSnapshot, toolGroup } from './tools.js';
import { GkdUrlError } from './url-fetch.js';

const ctx = { callId: 'c1', sessionId: 's1', signal: new AbortController().signal };

type InvokeRequest = Parameters<PluginDevicesHost['invokePlugin']>[0];
type InvokeFn = (req: InvokeRequest) => Promise<PluginDeviceCallResult>;
const invokeMock = (impl: InvokeFn) => vi.fn(impl);

function hostWith(invoke: ReturnType<typeof vi.fn>): PluginHost {
  return {
    error: (code: string, message: string, statusCode = 400) => Object.assign(new Error(message), { code, statusCode }),
    devices: { listForSession: () => [], invokePlugin: invoke },
  } as unknown as PluginHost;
}

const ok = (result: Record<string, unknown>, files?: PluginDeviceCallResult['files']): PluginDeviceCallResult =>
  ({ ok: true, deviceId: 'd1', result, ...(files ? { files } : {}) });

describe('mobile-reflex tool group', () => {
  it('exposes the seven reflex_* tools with the declared prefix', () => {
    const group = toolGroup(hostWith(vi.fn()));
    expect(group.tools.map(t => t.name)).toEqual([
      'reflex_snapshot', 'reflex_list_rules', 'reflex_propose_rule', 'reflex_import_gkd', 'reflex_import_gkd_url', 'reflex_stats', 'reflex_help',
    ]);
    expect(group.tools.every(t => t.name.startsWith('reflex_'))).toBe(true);
  });

  it('reflex_help returns the selector guide without a device call', async () => {
    const invoke = vi.fn();
    const res = await toolGroup(hostWith(invoke)).call(ctx, 'reflex_help', {});
    expect(res.content[0]).toMatchObject({ type: 'text' });
    expect((res.content[0] as { text: string }).text).toContain('fastQuery');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('snapshot forwards includeScreenshot and projects package/activity and a slimmed tree', async () => {
    const invoke = invokeMock(async () => ok({
      capturedAtMs: 123,
      place: { packageName: 'com.example.app', activityName: '.Main' },
      tree: {
        screenWidth: 1080, screenHeight: 1920,
        nodes: [
          { id: 'n1', cls: 'android.widget.Button', text: '跳过', clickable: true, depth: 3, bounds: { left: 1, top: 2, right: 3, bottom: 4 } },
          { id: 'n2', text: 'x', enabled: false, visibleToUser: false, childIds: ['a', 'b'], parentId: 'p' },
        ],
      },
      screenshotFileId: 'f1',
    }));
    const group = toolGroup(hostWith(invoke));
    const res = await group.call(ctx, 'reflex_snapshot', { device: 'd1', includeScreenshot: false });
    const value = JSON.parse((res.content[0] as { text: string }).text);
    expect(value).toMatchObject({ packageName: 'com.example.app', activityName: '.Main', nodeCount: 2 });
    expect(value.nodes[0]).toMatchObject({ text: '跳过', clickable: true });
    // Heavy/internal fields are dropped by the slim projection.
    expect(value.nodes[1]).not.toHaveProperty('childIds');
    expect(value.nodes[1]).not.toHaveProperty('visibleToUser');
    expect(invoke.mock.calls[0]![0]).toMatchObject({ pluginId: 'riffet.mobile.reflex', op: 'snapshot', args: { includeScreenshot: false }, deviceId: 'd1' });
  });

  it('attaches a downscaled screenshot image block when a file is present', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reflex-img-'));
    try {
      const path = join(dir, 'shot.png');
      await sharp({ create: { width: 2000, height: 1000, channels: 3, background: '#123' } }).png().toFile(path);
      const invoke = invokeMock(async () => ok(
        { place: { packageName: 'p' }, tree: { nodes: [] }, screenshotFileId: 'f1' },
        [{ fileId: 'f1', path, mimeType: 'image/png', name: 'shot.png' }],
      ));
      const res = await toolGroup(hostWith(invoke)).call(ctx, 'reflex_snapshot', {});
      const image = res.content.find(block => block.type === 'image');
      expect(image).toBeDefined();
      expect(image).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
      expect(typeof (image as { data: string }).data).toBe('string');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('propose_rule sends the rule and states owner approval is required', async () => {
    const invoke = invokeMock(async () => ok({ id: 'r1', approvedByOwner: false, enabled: false }));
    const res = await toolGroup(hostWith(invoke)).call(ctx, 'reflex_propose_rule', { rule: { name: 'skip', matches: ['[text*="跳过"]@'] } });
    expect(invoke.mock.calls[0]![0]).toMatchObject({ op: 'rules.propose', args: { rule: { name: 'skip' } } });
    const value = JSON.parse((res.content[0] as { text: string }).text);
    expect(value.approval).toMatch(/owner|机主/i);
    expect(value.enabled).toBe(false);
  });

  it('validates the rule and subscription arguments', async () => {
    const group = toolGroup(hostWith(vi.fn()));
    await expect(group.call(ctx, 'reflex_propose_rule', { rule: 'nope' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(group.call(ctx, 'reflex_import_gkd', { subscription: [] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('import_gkd forwards a subscription object and reports the approval caveat', async () => {
    const invoke = invokeMock(async () => ok({ imported: 2, ids: ['a', 'b'] }));
    const res = await toolGroup(hostWith(invoke)).call(ctx, 'reflex_import_gkd', { subscription: { apps: [] } });
    expect(invoke.mock.calls[0]![0].op).toBe('rules.import_gkd');
    const value = JSON.parse((res.content[0] as { text: string }).text);
    expect(value.imported).toBe(2);
    expect(value.approval).toMatch(/approv|批准/i);
  });

  it('import_gkd_url fetches safely and forwards raw text as a draft', async () => {
    const invoke = invokeMock(async () => ok({ imported: 3, ids: ['gkd:a:g1:r1'] }));
    const fetchSubscription = vi.fn(async () => ({ text: '// json5\n{"apps":[]}', bytes: 17, finalUrl: 'https://gkd.example/sub' }));
    const res = await toolGroup(hostWith(invoke), { fetchSubscription }).call(ctx, 'reflex_import_gkd_url', { url: 'https://gkd.example/sub' });
    expect(fetchSubscription).toHaveBeenCalledWith('https://gkd.example/sub', { signal: ctx.signal });
    const request = invoke.mock.calls[0]![0];
    expect(request).toMatchObject({ op: 'rules.import_gkd', args: { subscription: '// json5\n{"apps":[]}' } });
    const value = JSON.parse((res.content[0] as { text: string }).text);
    expect(value.imported).toBe(3);
    expect(value.sourceUrl).toBe('https://gkd.example/sub');
    expect(value.bytes).toBe(17);
    expect(value.approval).toMatch(/approv|批准/i);
  });

  it('import_gkd_url rejects bad urls and SSRF targets without calling the phone', async () => {
    const invoke = vi.fn();
    const fetchSubscription = vi.fn(async () => { throw new GkdUrlError('UNSAFE_URL', 'private', 400); });
    const group = toolGroup(hostWith(invoke), { fetchSubscription });
    await expect(group.call(ctx, 'reflex_import_gkd_url', { url: 'http://127.0.0.1/' })).rejects.toMatchObject({ code: 'UNSAFE_URL' });
    await expect(group.call(ctx, 'reflex_import_gkd_url', { url: '   ' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('lists rules and stats', async () => {
    const invoke = invokeMock(async (req) => ok(req.op === 'stats' ? { hits: 3 } : { count: 1, rules: [{ id: 'r' }] }));
    const group = toolGroup(hostWith(invoke));
    const list = await group.call(ctx, 'reflex_list_rules', {});
    expect(JSON.parse((list.content[0] as { text: string }).text)).toMatchObject({ count: 1 });
    const stats = await group.call(ctx, 'reflex_stats', {});
    expect(JSON.parse((stats.content[0] as { text: string }).text)).toMatchObject({ hits: 3 });
  });

  it('returns an isError result when the device rejects the call', async () => {
    const invoke = invokeMock(async () => ({ ok: false, deviceId: 'd1', code: 'DEVICE_NOT_ALLOWED', message: 'off' }));
    const res = await toolGroup(hostWith(invoke)).call(ctx, 'reflex_stats', {});
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toMatch(/DEVICE_NOT_ALLOWED/);
  });

  it('throws 501 when host.devices is absent', async () => {
    const host = { error: (c: string, m: string, s = 400) => Object.assign(new Error(m), { code: c, statusCode: s }) } as unknown as PluginHost;
    await expect(toolGroup(host).call(ctx, 'reflex_stats', {})).rejects.toMatchObject({ code: 'DEVICES_UNAVAILABLE', statusCode: 501 });
  });

  it('slimSnapshot caps nodes and flags truncation', () => {
    const nodes = Array.from({ length: 300 }, (_, i) => ({ id: `n${i}`, text: `t${i}` }));
    const slim = slimSnapshot({ tree: { nodes } });
    expect(slim.nodeCount).toBe(300);
    expect((slim.nodes as unknown[]).length).toBe(240);
    expect(slim.nodesTruncated).toBeTruthy();
  });
});
