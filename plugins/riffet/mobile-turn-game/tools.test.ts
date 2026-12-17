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
  it('exposes the five game_* tools', () => {
    const group = toolGroup(hostWith(vi.fn()));
    expect(group.tools.map(t => t.name)).toEqual([
      'game_observe_board', 'game_wait_turn', 'game_play', 'game_profiles', 'game_status',
    ]);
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
