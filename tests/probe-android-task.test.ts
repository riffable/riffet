import { expect, it, vi } from 'vitest';
import { runAndroidTask } from '../scripts/probe-android-task.js';
import { openVisionModel } from '../scripts/probe-android-model.js';
import type { ProbeDevice } from '../scripts/probe-android-device.js';

vi.mock('../scripts/probe-android-model.js', () => ({ openVisionModel: vi.fn() }));

const goal = '别改亮度，帮我用计算器把屏幕亮度显示的百分数减去 4，停在结果页。';
const denied: Record<string, string> = {
  'no-permission': '亮度显示的数字减去4',
  negated: '不要用计算器把亮度减去4',
  reversed: '用计算器把4减去亮度',
  qualified: '用计算器把亮度减去4，但是等我确认',
  unit: '用计算器把亮度显示的分钟数减去4',
  spacedUnit: '用计算器把亮度显示的分 钟数减去4',
  conflict: '用计算器把亮度加上4',
};
const plan = { action: 'calculate', field: '亮度', operator: '−', operand: 4 };

it.each(['local', 'local-denied', 'read', 'calculate', 'changed', 'ambiguous', 'invented', 'window', 'row', ...Object.keys(denied), 'malformed', 'stopped', 'occupied', 'cancel'])(
  'binds natural-language decisions to observed evidence and never replays writes (%s)', async scenario => {
    const local = scenario.startsWith('local');
    const label = local ? 'Auto screen off' : '亮度';
    const owner = new AbortController();
    const close = vi.fn();
    const decide = vi.fn().mockImplementation(async () => {
      if (scenario === 'cancel') owner.abort();
      if (scenario === 'read') return JSON.stringify({ action: 'read', field: '亮度', operator: null, operand: null });
      if (scenario === 'invented') return JSON.stringify({ ...plan, operand: 8 });
      if (scenario === 'malformed') return JSON.stringify({ ...plan, package: 'other' });
      return JSON.stringify(plan);
    });
    vi.mocked(openVisionModel).mockResolvedValue({ close, decide });
    let app = 'com.android.settings';
    let reads = 0, launches = 0, writes = 0;
    const node = (id: string, text: string, y = 0) => ({
      resourceId: id, text, clickable: id === 'key', bounds: [0, y, 70, y + 10] as [number, number, number, number],
    });
    const request: ProbeDevice['request'] = async (name, args, signal) => {
      expect(signal).toBe(owner.signal);
      const device = { id: 'test' };
      expect(args).toMatchObject({ device: device.id });
      if (name === 'device_launch_app') {
        expect(args).toMatchObject({ package: 'com.darkempire78.opencalculator' });
        app = 'com.darkempire78.opencalculator';
        launches++;
        return { structuredContent: { device, result: { package: app, foreground: true } } };
      }
      if (name === 'device_act') {
        writes++;
        const { steps, snapshotId } = args as { steps: object[]; snapshotId: string };
        expect(snapshotId).toBe(String(reads));
        expect(steps[0]).toMatchObject({ action: 'tap_when', guard: { resourceId: 'input', label: '' } });
        expect(steps[4]).toMatchObject({ action: 'tap_when', target: { label: '−' } });
        expect(steps[5]).toMatchObject({ action: 'wait_for', target: { label: '93-' } });
        const stopped = scenario === 'stopped';
        return { isError: stopped, structuredContent: { device, result: {
          package: app, stoppedAt: stopped ? 1 : undefined,
          steps: stopped ? [{ ok: true }, { ok: false, code: 'DEVICE_STOPPED' }] : steps.map(() => ({ ok: true })),
        } } };
      }
      expect(name).toBe('device_observe');
      reads++;
      const nodes = launches
        ? [node('input', writes ? '93-4' : scenario === 'occupied' ? '1' : ''),
          ...(writes ? [node('resultDisplay', '89')] : []), ...[...'93−4'].map(label => node('key', label))]
        : [node('title', label), node('title', label, 30),
          node('summary', local ? '93 seconds' : scenario === 'changed' && reads > 1 ? '95%' : '93%', 40),
          ...(scenario === 'ambiguous' ? [node('title', '亮度', 60), node('summary', '50%', 70)] : [])];
      return { structuredContent: { device, result: { package: app, snapshotId: String(reads),
        windows: [{ active: true, type: 'app', package: app, id: scenario === 'window' && reads > 1 ? 2 : 1,
          nodes: nodes.map((n, i) => ({ ...n, ref: '@e' + i,
            in: scenario === 'row' && reads > 1 && n.resourceId === 'summary' ? '@e8' : '@e7' })) }] } } };
    };
    const task = runAndroidTask({
      goal: local
        ? (scenario === 'local-denied' ? '不要' : '请') + '用计算器把Auto screen off显示的数字减去 4'
        : denied[scenario] ?? (scenario === 'read' ? '亮度显示多少' : goal),
      cwd: '.', model: local ? 'local' : 'test', signal: owner.signal, deviceId: 'test', request,
    });
    if (scenario === 'cancel') await expect(task).rejects.toMatchObject({ name: 'AbortError' });
    else if (scenario === 'calculate' || scenario === 'local') await expect(task).resolves.toMatchObject({ outcome: 'verified', formula: '93-4', result: '89' });
    else if (scenario === 'read') await expect(task).resolves.toMatchObject({ outcome: 'observed', evidence: { source: 'displayed-summary', value: '93%' } });
    else if (scenario === 'stopped') await expect(task).resolves.toMatchObject({ outcome: 'handoff', reason: 'DEVICE_STOPPED', stoppedAt: 1 });
    else await expect(task).resolves.toMatchObject({ outcome: 'handoff' });
    expect(launches).toBe(['local', 'calculate', 'stopped', 'occupied'].includes(scenario) ? 1 : 0);
    expect(writes).toBe(['local', 'calculate', 'stopped'].includes(scenario) ? 1 : 0);
    if (local) {
      expect(decide).not.toHaveBeenCalled();
      expect(close).not.toHaveBeenCalled();
      return;
    }
    expect(close).toHaveBeenCalledOnce();
    expect(decide.mock.calls[0]![0]).toBeNull();
    expect(decide.mock.calls[0]![1]).not.toContain('93%');
  },
);
