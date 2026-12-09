import { expect, it, vi } from 'vitest';
import { PaneInspector } from './pane-inspection.js';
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

const probe = vi.hoisted(() => ({ cwd: undefined as string | undefined }));
vi.mock('node:fs/promises', async importOriginal => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  realpath: async (path: string) => path,
  readFile: async () => Buffer.from('agy\0'),
  readlink: async () => { if (probe.cwd === undefined) throw new Error('lookup timed out'); return probe.cwd; },
}));
vi.mock('../exec.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../exec.js')>()),
  exec: async (command: string) => {
    if (command === 'pgrep') return { stdout: '' };
    if (command === 'ps') return { stdout: 'agy' };
    if (command === 'lsof' && probe.cwd !== undefined) return { stdout: 'n' + probe.cwd };
    throw new Error('lookup timed out');
  },
}));

it('leaves an incomplete OS lookup unknown and requires the verified project directory', async () => {
  const inspector = new PaneInspector({
    store: {
      getTerminal: () => ({ kind: 'native', sessionId: 's', state: 'running' }),
      getSession: () => ({ kind: 'native', terminalId: 't', projectId: 'p' }),
      getProject: () => ({ cwd: '/workspace/project' }),
    },
    runtime: new Map(), ready: Promise.resolve(), surfaceGeneration: () => undefined,
    runTmux: async () => '12345 0',
  } as never);
  const inspect = () => inspector.inspectPane('t', 's', { deadline: Date.now() + 3000, select: argv => argv[0] === 'agy' });
  await expect(inspect()).resolves.toBeUndefined();
  probe.cwd = '/workspace/project';
  await expect(inspect()).resolves.toEqual([{ pid: 12345, argv: ['agy'], root: true }]);
  probe.cwd = '/workspace/other';
  await expect(inspect()).resolves.toEqual([]);
});
