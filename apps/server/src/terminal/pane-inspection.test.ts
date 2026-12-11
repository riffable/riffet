import { beforeEach, expect, it, vi } from 'vitest';
import {
  collectDescendantPids,
  PaneInspector,
  parseLsofCwdOutput,
  parsePsSnapshot,
} from './pane-inspection.js';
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
  psStdout: undefined as string | undefined,
  lsofStdout: undefined as string | undefined,
  argvs: {} as Record<number, string[]>,
  cwds: {} as Record<number, string | undefined>,
  calls: [] as Array<{ command: string; args: string[]; timeout?: number }>,
}));

vi.mock('node:fs/promises', async importOriginal => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  realpath: async (path: string) => path,
  readFile: async (path: string | Buffer | URL) => {
    const match = /\/proc\/(\d+)\/cmdline$/.exec(String(path));
    if (match) {
      const argv = probe.argvs[Number(match[1])];
      if (!argv) throw new Error('lookup failed');
      return Buffer.from(`${argv.join('\0')}\0`);
    }
    throw new Error(`unexpected readFile(${String(path)})`);
  },
  readlink: async (path: string | Buffer | URL) => {
    const match = /\/proc\/(\d+)\/cwd$/.exec(String(path));
    if (match) {
      const cwd = probe.cwds[Number(match[1])];
      if (cwd === undefined) throw new Error('lookup timed out');
      return cwd;
    }
    throw new Error(`unexpected readlink(${String(path)})`);
  },
}));

vi.mock('../exec.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../exec.js')>()),
  exec: async (command: string, args: string[], options?: { timeout?: number }) => {
    probe.calls.push({ command, args: [...args], timeout: options?.timeout });
    if (command === 'ps') {
      if (probe.psStdout !== undefined) return { stdout: probe.psStdout, stderr: '' };
      throw new Error('ps timed out');
    }
    if (command === 'lsof') {
      if (probe.lsofStdout !== undefined) return { stdout: probe.lsofStdout, stderr: '' };
      const pidArg = args[args.indexOf('-p') + 1] ?? '';
      const pids = pidArg.split(',').map(Number);
      const lines: string[] = [];
      for (const pid of pids) {
        const cwd = probe.cwds[pid];
        if (cwd === undefined) throw new Error('lookup timed out');
        lines.push(`p${pid}`, 'fcwd', `n${cwd}`);
      }
      return { stdout: `${lines.join('\n')}\n`, stderr: '' };
    }
    throw new Error(`unexpected command: ${command}`);
  },
}));

function createInspector(paneReply = '12345 0'): PaneInspector {
  return new PaneInspector({
    store: {
      getTerminal: () => ({ kind: 'native', sessionId: 's', state: 'running' }),
      getSession: () => ({ kind: 'native', terminalId: 't', projectId: 'p' }),
      getProject: () => ({ cwd: '/workspace/project' }),
    },
    runtime: new Map(),
    ready: Promise.resolve(),
    surfaceGeneration: () => undefined,
    runTmux: async () => paneReply,
  } as never);
}

beforeEach(() => {
  probe.psStdout = '  12345     1 agy\n';
  probe.lsofStdout = undefined;
  probe.argvs = { 12345: ['agy'] };
  probe.cwds = {};
  probe.calls = [];
});

it('leaves an incomplete OS lookup unknown and requires the verified project directory', async () => {
  const inspector = createInspector();
  const inspect = () => inspector.inspectPane('t', 's', { deadline: Date.now() + 3000, select: argv => argv[0] === 'agy' });
  await expect(inspect()).resolves.toBeUndefined();
  probe.cwds = { 12345: '/workspace/project' };
  await expect(inspect()).resolves.toEqual([{ pid: 12345, argv: ['agy'], root: true }]);
  probe.cwds = { 12345: '/workspace/other' };
  await expect(inspect()).resolves.toEqual([]);
});

it('snapshots the process tree and batches cwd lookups into at most two OS calls', async () => {
  probe.psStdout = [
    '      1     0 /sbin/launchd',
    '  12345     1 /bin/zsh -i',
    '  12346 12345   /usr/local/bin/agy --project \'/workspace/my project\'',
    '  12347 12346 /usr/local/bin/agy --worker',
    '  12348 12345 /usr/bin/sleep 60',
    '  99999     1 /usr/local/bin/agy --unrelated',
  ].join('\n');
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

  const inspector = createInspector('12345 0');
  const found = await inspector.inspectPane('t', 's', {
    deadline: Date.now() + 3000,
    select: argv => argv[0]?.endsWith('/agy') ?? false,
  });

  expect(found).toEqual([
    { pid: 12346, argv: ['/usr/local/bin/agy', '--project', '/workspace/my project'] },
  ]);
  expect(probe.calls.filter(c => c.command === 'pgrep')).toHaveLength(0);
  expect(probe.calls.filter(c => c.command === 'ps')).toEqual([
    expect.objectContaining({ command: 'ps', args: ['-ww', '-eo', 'pid=,ppid=,command='] }),
  ]);
  if (process.platform !== 'linux') {
    expect(probe.calls.filter(c => c.command === 'lsof')).toEqual([
      expect.objectContaining({ command: 'lsof', args: ['-a', '-p', '12346,12347', '-d', 'cwd', '-Fpn'] }),
    ]);
  }
});

it('skips lsof when no process matches select and rejects partial lsof cwd output', async () => {
  probe.psStdout = [
    '  12345     1 /bin/zsh -i',
    '  12346 12345 agy --one',
    '  12347 12345 agy --two',
  ].join('\n');
  probe.argvs = {
    12345: ['/bin/zsh', '-i'],
    12346: ['agy', '--one'],
    12347: ['agy', '--two'],
  };
  const inspector = createInspector('12345 0');

  await expect(inspector.inspectPane('t', 's', {
    deadline: Date.now() + 3000,
    select: () => false,
  })).resolves.toEqual([]);
  expect(probe.calls.filter(c => c.command === 'lsof')).toHaveLength(0);

  // One selected PID missing from lsof / readlink must yield undefined (unknown), not a partial match.
  probe.cwds = { 12346: '/workspace/project' };
  probe.lsofStdout = 'p12346\nfcwd\nn/workspace/project\n';
  await expect(inspector.inspectPane('t', 's', {
    deadline: Date.now() + 3000,
    select: argv => argv[0] === 'agy',
  })).resolves.toBeUndefined();
});

it('handles cycles, missing roots, process limits, and lsof field records cleanly', () => {
  const cyclic = parsePsSnapshot([
    '  10   20 root-cmd',
    '  20   10 child-cmd',
    '  30   20 leaf-cmd --with   spaces',
  ].join('\n'));
  expect(collectDescendantPids(10, cyclic, 32)).toEqual([10, 20, 30]);
  expect(collectDescendantPids(999, cyclic, 32)).toBeUndefined();
  expect(collectDescendantPids(10, cyclic, 2)).toBeUndefined();
  expect(cyclic.commands.get(30)).toBe('leaf-cmd --with   spaces');

  const cwds = parseLsofCwdOutput([
    'p10',
    'ftxt',
    'n/usr/bin/ignore-non-cwd',
    'fcwd',
    'n/workspace/with spaces',
    'p20',
    'fcwd',
    'n/workspace/second',
  ].join('\n'));
  expect(cwds.get(10)).toBe('/workspace/with spaces');
  expect(cwds.get(20)).toBe('/workspace/second');
});
