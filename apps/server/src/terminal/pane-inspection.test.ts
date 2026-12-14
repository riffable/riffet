import { beforeEach, expect, it, vi } from 'vitest';
import { collectDescendantPids, PaneInspector } from './pane-inspection.js';
import type { ProcessSnapshot } from '../process/index.js';
import { processExists } from './orphans.js';

it('keeps permission denial distinct from an OS-confirmed process exit', () => {
  const signal = vi.spyOn(process, 'kill');
  try {
    signal.mockImplementationOnce(() => { throw Object.assign(new Error('permission denied'), { code: 'EPERM' }); });
    expect(processExists(42)).toBe(true);
    signal.mockImplementationOnce(() => { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); });
    expect(processExists(42)).toBe(false);
  } finally { signal.mockRestore(); }
});

const probe = vi.hoisted(() => ({
  parents: [] as Array<[number, number]>,
  complete: true,
  argvs: {} as Record<number, string[]>,
  cwds: {} as Record<number, string | undefined>,
  calls: [] as Array<[number, string]>,
  scans: 0,
}));

function sample(parents: Array<[number, number]>): ProcessSnapshot {
  const rows = new Map(parents.map(([pid, ppid]) => [pid, {
    pid, ppid, pgid: pid, uid: 1, start: `test-${pid}`, name: 'test', startSec: 0, rssBytes: 1, cpuSeconds: 0, elapsedSec: 1,
  }]));
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of parents) children.set(ppid, [...children.get(ppid) ?? [], pid]);
  return { rows, children, groups: new Map(), complete: probe.complete, sampledAt: Date.now() };
}

vi.mock('node:fs/promises', async importOriginal => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  realpath: async (path: string) => path,
}));

vi.mock('../process/index.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../process/index.js')>()),
  snapshot: async () => { probe.scans++; return sample(probe.parents); },
  details: async ({ pid }: { pid: number }, fields: string[]) => {
    for (const field of fields) probe.calls.push([pid, field]);
    return { argv: probe.argvs[pid], cwd: probe.cwds[pid] };
  },
}));

function createInspector(panePid = 12345): PaneInspector {
  return new PaneInspector({
    store: {
      getTerminal: () => ({ kind: 'native', sessionId: 's', state: 'running' }),
      getSession: () => ({ kind: 'native', terminalId: 't', projectId: 'p' }),
      getProject: () => ({ cwd: '/workspace/project' }),
    } as never,
    runtime: new Map(),
    muxHost: {} as never,
    host: {
      inspectLaunchTarget: async () => ({ panePid }),
    } as never,
    ready: Promise.resolve(),
    surfaceGeneration: () => undefined,
    ensureRestored: async () => undefined,
  });
}

beforeEach(() => {
  probe.parents = [[12345, 1]];
  probe.complete = true;
  probe.scans = 0;
  probe.argvs = { 12345: ['agy'] };
  probe.cwds = {};
  probe.calls = [];
});

it('leaves an incomplete OS lookup unknown and requires the verified project directory', async () => {
  const inspector = createInspector();
  const inspect = () => inspector.inspectPane('t', 's', { deadline: Date.now() + 3000, select: argv => argv[0] === 'agy' });
  await expect(inspect()).resolves.toBeUndefined();
  probe.cwds = { 12345: '/workspace/project' };
  await expect(inspect()).resolves.toEqual([{ pid: 12345, start: 'test-12345', argv: ['agy'], root: true }]);
  probe.complete = false;
  await expect(inspect()).resolves.toBeUndefined();
  probe.complete = true;
  probe.cwds = { 12345: '/workspace/other' };
  await expect(inspect()).resolves.toEqual([]);
});

it('uses one snapshot and only inspects the pane tree and matching working directories', async () => {
  probe.parents = [[1, 0], [12345, 1], [12346, 12345], [12347, 12346], [12348, 12345], [99999, 1]];
  probe.argvs = {
    12345: ['/bin/zsh', '-i'],
    12346: ['/usr/local/bin/agy', '--project', '/workspace/my project'],
    12347: ['/usr/local/bin/agy', '--worker'],
    12348: ['/usr/bin/sleep', '60'],
  };
  probe.cwds = {
    12346: '/workspace/project',
    12347: '/workspace/other',
  };

  const inspector = createInspector(12345);
  const found = await inspector.inspectPane('t', 's', {
    deadline: Date.now() + 3000,
    select: argv => argv[0]?.endsWith('/agy') ?? false,
  });

  expect(found).toEqual([
    { pid: 12346, start: 'test-12346', argv: ['/usr/local/bin/agy', '--project', '/workspace/my project'] },
  ]);
  expect(probe.scans).toBe(1);
  expect(probe.calls.filter(([, field]) => field === 'cwd')).toEqual([[12346, 'cwd'], [12347, 'cwd']]);
  expect(probe.calls.some(([pid]) => pid === 99999)).toBe(false);
});

it('skips cwd when no process matches and rejects partial results', async () => {
  probe.parents = [[12345, 1], [12346, 12345], [12347, 12345]];
  probe.argvs = {
    12345: ['/bin/zsh', '-i'],
    12346: ['agy', '--one'],
    12347: ['agy', '--two'],
  };
  const inspector = createInspector(12345);

  await expect(inspector.inspectPane('t', 's', {
    deadline: Date.now() + 3000,
    select: () => false,
  })).resolves.toEqual([]);
  expect(probe.calls.filter(([, field]) => field === 'cwd')).toHaveLength(0);

  probe.cwds = { 12346: '/workspace/project' };
  await expect(inspector.inspectPane('t', 's', {
    deadline: Date.now() + 3000,
    select: argv => argv[0] === 'agy',
  })).resolves.toBeUndefined();
});

it('handles cycles, missing roots, and process limits', () => {
  const cyclic = sample([[10, 20], [20, 10], [30, 20]]);
  expect(collectDescendantPids(10, cyclic, 32)).toEqual([10, 20, 30]);
  expect(collectDescendantPids(999, cyclic, 32)).toBeUndefined();
  expect(collectDescendantPids(10, cyclic, 2)).toBeUndefined();
});
