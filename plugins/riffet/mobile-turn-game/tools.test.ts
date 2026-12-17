import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import type { PluginDeviceCallResult, PluginDevicesHost, PluginHost } from '@riffet/plugin-api';
import { toolGroup } from './tools.js';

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

async function boardFile(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'game-board-'));
  const path = join(dir, 'board.png');
  await sharp({ create: { width: 1024, height: 768, channels: 3, background: '#203040' } }).png().toFile(path);
  return { dir, path };
}

describe('mobile-turn-game tool group', () => {
  it('exposes the six game_* tools', () => {
    const group = toolGroup(hostWith(vi.fn()));
    expect(group.tools.map(t => t.name)).toEqual([
      'game_observe_board', 'game_wait_turn', 'game_play', 'game_profiles', 'game_status', 'game_help',
    ]);
  });

  it('game_help returns the combined guide and a per-game playbook without a device call', async () => {
    const invoke = invokeMock(async () => ok({}));
    const group = toolGroup(hostWith(invoke));
    const all = await group.call(ctx, 'game_help', {});
    const allText = (all.content[0] as { text: string }).text;
    expect(allText).toContain('select_and_play');
    expect(allText).toContain('lumaCondition');
    expect(allText).toContain('炉石');
    expect(invoke).not.toHaveBeenCalled();

    const hs = await group.call(ctx, 'game_help', { game: 'hearthstone' });
    const hsText = (hs.content[0] as { text: string }).text;
    expect(hsText).toContain('905');
    expect(hsText).toContain('drag_card');
    expect(JSON.parse(JSON.stringify(hs.structuredContent)).game).toBe('hearthstone');

    await expect(group.call(ctx, 'game_help', { game: 'pokemon' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('observe_board forwards profile/maxEdge and returns a grid-overlaid image by default', async () => {
    const { dir, path } = await boardFile();
    try {
      const invoke = invokeMock(async () => ok(
        { fileId: 'b1', width: 1024, height: 768, profileId: 'hearthstone', packageName: 'com.blizzard.wtcg.hearthstone' },
        [{ fileId: 'b1', path, mimeType: 'image/png', name: 'board.png' }],
      ));
      const res = await toolGroup(hostWith(invoke)).call(ctx, 'game_observe_board', { profileId: 'hearthstone', maxEdge: 1024 });
      const req = invoke.mock.calls[0]![0];
      expect(req).toMatchObject({ pluginId: 'riffet.mobile.turn-game', op: 'observe_board', args: { profileId: 'hearthstone', maxEdge: 1024 } });
      const value = JSON.parse((res.content[0] as { text: string }).text);
      expect(value).toMatchObject({ profileId: 'hearthstone', gridOverlaid: true });
      expect(res.content.some(b => b.type === 'image' && b.mimeType === 'image/jpeg')).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('drawGrid=false returns the JSON without an image block', async () => {
    const { dir, path } = await boardFile();
    try {
      const invoke = invokeMock(async () => ok({ fileId: 'b1' }, [{ fileId: 'b1', path, mimeType: 'image/png', name: 'b.png' }]));
      const res = await toolGroup(hostWith(invoke)).call(ctx, 'game_observe_board', { drawGrid: false });
      expect(res.content.some(b => b.type === 'image')).toBe(false);
      expect(JSON.parse((res.content[0] as { text: string }).text).gridOverlaid).toBe(false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('cropRois adds extra HD image blocks with crop metadata', async () => {
    const { dir, path } = await boardFile();
    try {
      const invoke = invokeMock(async () => ok(
        { fileId: 'b1', profileId: 'hearthstone' },
        [{ fileId: 'b1', path, mimeType: 'image/png', name: 'board.png' }],
      ));
      const res = await toolGroup(hostWith(invoke)).call(ctx, 'game_observe_board', {
        drawGrid: false,
        cropRois: [{ label: 'hand', left: 150, top: 780, right: 850, bottom: 999 }],
      });
      const images = res.content.filter(b => b.type === 'image');
      expect(images).toHaveLength(1);
      const value = JSON.parse((res.content[0] as { text: string }).text);
      expect(value.crops).toHaveLength(1);
      expect(value.crops[0]).toMatchObject({ label: 'hand', roi: { left: 150, top: 780, right: 850, bottom: 999 } });
      expect(value.crops[0].width).toBeGreaterThan(0);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('includeHandCrop auto-crops device-reported hand/board rois', async () => {
    const { dir, path } = await boardFile();
    try {
      const invoke = invokeMock(async () => ok(
        {
          fileId: 'b1', profileId: 'hearthstone',
          handRoi: { left: 10, top: 20, right: 30, bottom: 40 },
          boardRoi: { left: 50, top: 60, right: 70, bottom: 80 },
        },
        [{ fileId: 'b1', path, mimeType: 'image/png', name: 'board.png' }],
      ));
      const res = await toolGroup(hostWith(invoke)).call(ctx, 'game_observe_board', { includeHandCrop: true });
      const value = JSON.parse((res.content[0] as { text: string }).text);
      expect(value.crops.map((c: { label: string }) => c.label)).toEqual(['hand', 'board']);
      // grid + 2 crops = 3 image blocks.
      expect(res.content.filter(b => b.type === 'image')).toHaveLength(3);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('rejects malformed cropRois before invoking the device', async () => {
    const invoke = invokeMock(async () => ok({}));
    const group = toolGroup(hostWith(invoke));
    await expect(group.call(ctx, 'game_observe_board', { cropRois: [{ left: 900, top: 0, right: 10, bottom: 10 }] }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('forwards lumaCondition to wait_turn', async () => {
    const invoke = invokeMock(async () => ok({ changed: true, lumaMatched: true, lumaMean: 210 }));
    const res = await toolGroup(hostWith(invoke)).call(ctx, 'game_wait_turn', {
      lumaCondition: { roi: { left: 852, top: 388, right: 978, bottom: 612 }, mode: 'above', threshold: 150 },
    });
    const req = invoke.mock.calls[0]![0];
    expect(req.args!.lumaCondition).toMatchObject({ mode: 'above', threshold: 150 });
    expect(JSON.parse((res.content[0] as { text: string }).text).lumaMatched).toBe(true);
  });

  it('wait_turn maps timeoutSeconds to timeoutMs and leaves capture headroom in the call deadline', async () => {
    const invoke = invokeMock(async () => ok({ changed: true, diffRatio: 0.2, timedOut: false }));
    await toolGroup(hostWith(invoke)).call(ctx, 'game_wait_turn', { timeoutSeconds: 20, rois: [{ left: 800, top: 400, right: 990, bottom: 600 }] });
    const req = invoke.mock.calls[0]![0];
    expect(req.op).toBe('wait_turn');
    expect(req.args!.timeoutMs).toBe(20000);
    expect(req.timeoutSeconds).toBe(40);
    expect(req.args!.rois).toHaveLength(1);
  });

  it('play validates actions and forwards them with settle mode', async () => {
    const invoke = invokeMock(async () => ok({ ok: true, executed: 2 }));
    const group = toolGroup(hostWith(invoke));
    await expect(group.call(ctx, 'game_play', { actions: [] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(group.call(ctx, 'game_play', { actions: [{ type: 'tap', point: { x: 100, y: 200 } }], settleMode: 'bogus' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const res = await group.call(ctx, 'game_play', {
      actions: [{ type: 'tap', point: { x: 100, y: 200 } }], settleMode: 'frame_stable', observeAfter: false,
    });
    const req = invoke.mock.calls[0]![0];
    expect(req.op).toBe('play');
    expect(req.args!.actions).toHaveLength(1);
    expect(req.args!.settleMode).toBe('frame_stable');
    expect(req.args!.observeAfter).toBe(false);
    expect(req.timeoutSeconds).toBe(120);
    expect(JSON.parse((res.content[0] as { text: string }).text).executed).toBe(2);
  });

  it('play overlays the post-action board when observeAfter leaves a frame', async () => {
    const { dir, path } = await boardFile();
    try {
      const invoke = invokeMock(async () => ok({ fileId: 'r1', executed: 1 }, [{ fileId: 'r1', path, mimeType: 'image/jpeg', name: 'r.jpg' }]));
      const res = await toolGroup(hostWith(invoke)).call(ctx, 'game_play', { actions: [{ type: 'tap', point: { x: 1, y: 1 } }] });
      expect(res.content.some(b => b.type === 'image')).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('game_profiles lists by default and upserts when given a profile', async () => {
    const invoke = invokeMock(async (req) => req.op === 'profiles.upsert'
      ? ok({ profileId: 'mine', saved: true })
      : ok({ profiles: [{ id: 'generic' }] }));
    const group = toolGroup(hostWith(invoke));
    const listed = await group.call(ctx, 'game_profiles', {});
    expect(JSON.parse((listed.content[0] as { text: string }).text).profiles).toHaveLength(1);
    const upserted = await group.call(ctx, 'game_profiles', { upsert: { id: 'mine', name: 'Mine', packageNames: ['p'], orientation: 'landscape', turnWatchRois: [] } });
    expect(invoke.mock.calls[1]![0]).toMatchObject({ op: 'profiles.upsert', args: { profile: { id: 'mine' } } });
    expect(JSON.parse((upserted.content[0] as { text: string }).text).saved).toBe(true);
  });

  it('game_status returns the allowlist and baseline state', async () => {
    const invoke = invokeMock(async () => ok({ id: 'riffet.mobile.turn-game', approvedPackages: ['com.game'], hasBaseline: true, packageName: 'com.game' }));
    const res = await toolGroup(hostWith(invoke)).call(ctx, 'game_status', {});
    expect(JSON.parse((res.content[0] as { text: string }).text)).toMatchObject({ approvedPackages: ['com.game'], hasBaseline: true });
  });

  it('surfaces device rejections as isError', async () => {
    const invoke = invokeMock(async () => ({ ok: false, deviceId: 'd1', code: 'DEVICE_NOT_ALLOWED', message: 'not approved' }));
    const res = await toolGroup(hostWith(invoke)).call(ctx, 'game_status', {});
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain('DEVICE_NOT_ALLOWED');
  });

  it('throws 501 without host.devices', async () => {
    const host = { error: (c: string, m: string, s = 400) => Object.assign(new Error(m), { code: c, statusCode: s }) } as unknown as PluginHost;
    await expect(toolGroup(host).call(ctx, 'game_status', {})).rejects.toMatchObject({ code: 'DEVICES_UNAVAILABLE', statusCode: 501 });
  });
});
