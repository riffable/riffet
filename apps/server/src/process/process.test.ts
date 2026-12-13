import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isDescendantProcess,
  listProcessChildren,
  listProcesses,
  tokenizeArgs,
} from '@riffet/plugin-api/kit';
import {
  canTerminateInstance,
  details,
  hasLaunchMarker,
  listRiffetTaskHosts,
  loopbackListeners,
  loopbackPorts,
  nativeProcessAvailable,
  probe,
  probeTaskHostVersion,
  processBinaryInfo,
  processBuildHash,
  processDiagnostics,
  ProcessControls,
  sameBoot,
  sameScope,
  snapshot,
  waitExit,
  type ProcessRow,
} from './index.js';
import { cgroupPopulated, delegatedCgroupRoot } from './cgroup.js';
import { stopInstances } from './stop.js';

const spawned: ChildProcess[] = [];

function spawnIdleChild(extraArgs: string[] = [], env: NodeJS.ProcessEnv = process.env): ChildProcess {
  const child = spawn(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000);', ...extraArgs],
    { stdio: 'ignore', env },
  );
  spawned.push(child);
  return child;
}

function waitClose(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    child.once('close', () => resolve());
  });
}

afterEach(async () => {
  const children = spawned.splice(0);
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }
  await Promise.all(children.map(waitClose));
});

const describeNative = nativeProcessAvailable ? describe : describe.skip;

describe('process identity helpers', () => {
  it('compares boot and pid-namespace scope across sameBoot and sameScope', () => {
    const plat = process.platform;
    const a = plat === 'linux' ? 'v1:linux:boot-aaa:pid:[4026531836]:1234' : `v1:${plat}:boot-aaa:1234`;
    const b = plat === 'linux' ? 'v1:linux:boot-aaa:pid:[4026531836]:5678' : `v1:${plat}:boot-aaa:5678`;
    const otherBoot = plat === 'linux' ? 'v1:linux:boot-bbb:pid:[4026531836]:1234' : `v1:${plat}:boot-bbb:1234`;

    expect(sameBoot(a, b)).toBe(true);
    expect(sameBoot(a, otherBoot)).toBe(false);
    expect(sameBoot('legacy-start', a)).toBeUndefined();
    expect(sameBoot(`v1:foreign:boot-aaa:1`, a)).toBeUndefined();

    expect(sameScope(a, b)).toBe(true);
    expect(sameScope(a, otherBoot)).toBe(false);

    if (plat === 'linux') {
      const otherNs = 'v1:linux:boot-aaa:pid:[4026531999]:5678';
      const noNs = 'v1:linux:boot-aaa:other:5678';
      expect(sameScope(a, otherNs)).toBe(false);
      expect(sameScope(a, noNs)).toBeUndefined();
    }
  });

  it('rejects invalid pids in probe, waitExit, and stopInstances', async () => {
    for (const invalid of [0, -1, 1.5, Number.NaN, 0x80000000]) {
      expect(await probe(invalid)).toEqual({ kind: 'unknown' });
      expect(await waitExit({ pid: invalid, start: 'v1:linux:boot:pid:[1]:1' }, 50)).toBeUndefined();
    }
    expect(await waitExit({ pid: process.pid, start: '' }, 50)).toBeUndefined();
    expect(await waitExit({ pid: process.pid, start: 'v1:linux:boot:pid:[1]:1' }, 0)).toBeUndefined();

    expect(await stopInstances([])).toBe(false);
    const dummy: ProcessRow = {
      pid: process.pid, ppid: process.ppid, pgid: process.pid, uid: 0,
      start: 'v1:test:boot:1', startSec: 1, name: 'node', rssBytes: 0, cpuSeconds: 0, elapsedSec: 1,
    };
    expect(await stopInstances([dummy])).toBe(false);
    expect(await stopInstances([{ ...dummy, pid: 1 }])).toBe(false);
  });

  it('exposes processBinaryInfo and a defensive copy from processDiagnostics', () => {
    const info = processBinaryInfo();
    expect(typeof info.nativeAvailable).toBe('boolean');
    expect(typeof info.taskHostInstalled).toBe('boolean');
    expect(typeof info.canTerminate).toBe('boolean');
    expect(typeof info.stale).toBe('boolean');

    const diag1 = processDiagnostics();
    const originalProbes = diag1.probes;
    diag1.probes = 999_999;
    expect(processDiagnostics().probes).toBe(originalProbes);
  });

  it('validates processBuildHash and probeTaskHostVersion gracefully across pre- and post-rebuild binaries', () => {
    const info = processBinaryInfo();
    if (processBuildHash !== undefined) {
      expect(processBuildHash).toMatch(/^[0-9a-f]{64}$/);
      expect(info.buildHash).toBe(processBuildHash);
    } else {
      expect(info.buildHash).toBeUndefined();
    }

    const hostVersion = probeTaskHostVersion();
    if (hostVersion !== undefined) {
      if (hostVersion.version !== undefined) {
        expect(hostVersion.version.length).toBeGreaterThan(0);
      }
      if (hostVersion.buildHash !== undefined) {
        expect(hostVersion.buildHash).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });

  it('rejects unset, non-cgroup, traversal, and nonexistent paths in delegatedCgroupRoot and cgroupPopulated', async () => {
    const envVar = 'RIFFET_TEST_CGROUP_ROOT';
    const previous = process.env[envVar];
    try {
      delete process.env[envVar];
      expect(await delegatedCgroupRoot(envVar)).toBeUndefined();

      for (const invalid of [
        '/tmp',
        '/var/tmp',
        '/sys/fs/cgroup',
        '/sys/fs/cgroup/',
        '/sys/fs/cgroup/../tmp',
        '/sys/fs/cgroup/riffet-nonexistent-test-cgroup-root',
      ]) {
        process.env[envVar] = invalid;
        expect(await delegatedCgroupRoot(envVar)).toBeUndefined();
      }
    } finally {
      if (previous === undefined) delete process.env[envVar];
      else process.env[envVar] = previous;
    }

    expect(await cgroupPopulated('/tmp/riffet-nonexistent-cgroup-leaf', '0:0')).toBeUndefined();
  });

  it('returns an empty list from listRiffetTaskHosts when no task host rows are present', async () => {
    const hosts = await listRiffetTaskHosts({
      rows: new Map(),
      children: new Map(),
      groups: new Map(),
      complete: true,
      sampledAt: Date.now(),
    });
    expect(hosts).toEqual([]);
  });
});

describeNative('native process layer', () => {
  it('probes live and exited processes', async () => {
    const before = processDiagnostics();
    const self = await probe(process.pid);
    expect(self.kind).toBe('found');
    if (self.kind !== 'found') return;
    expect(self.pid).toBe(process.pid);
    expect(self.ppid).toBe(process.ppid);
    expect(self.start.length).toBeGreaterThan(0);
    expect(self.rssBytes).toBeGreaterThan(0);
    expect(processDiagnostics().probes).toBeGreaterThanOrEqual(before.probes + 1);

    const short = spawn(process.execPath, ['-e', 'process.exit(0);'], { stdio: 'ignore' });
    const pid = short.pid!;
    await waitClose(short);
    const afterExit = await probe(pid);
    expect(afterExit.kind).toBe('gone');
  });

  it('coalesces concurrent snapshot calls while preserving independent deadlines', async () => {
    const before = processDiagnostics();
    const [first, second] = await Promise.all([
      snapshot(Date.now() + 5_000),
      snapshot(Date.now() + 5_000),
    ]);
    const after = processDiagnostics();
    expect(first?.complete).toBe(true);
    expect(second?.complete).toBe(true);
    expect(first?.sampledAt).toBe(second?.sampledAt);
    expect(first?.rows.get(process.pid)?.pid).toBe(process.pid);
    expect(after.snapshots).toBe(before.snapshots + 1);
    expect(after.snapshotCoalesced).toBeGreaterThanOrEqual(before.snapshotCoalesced + 1);

    const [expired, live] = await Promise.all([
      snapshot(Date.now() - 1),
      snapshot(Date.now() + 5_000),
    ]);
    expect(expired).toBeUndefined();
    expect(live?.rows.get(process.pid)?.pid).toBe(process.pid);
  });

  it('reads argv, cwd, and exe via details and rejects stale start identities', async () => {
    const self = await probe(process.pid);
    expect(self.kind).toBe('found');
    if (self.kind !== 'found') return;

    const info = await details(self, ['argv', 'cwd', 'exe']);
    expect(info?.argv?.length).toBeGreaterThan(0);
    expect(info?.cwd).toBeTruthy();
    expect(realpathSync(info!.cwd!)).toBe(realpathSync(process.cwd()));
    expect(info?.exe).toBeTruthy();
    expect(realpathSync(info!.exe!)).toBe(realpathSync(process.execPath));

    const stale = await details({ ...self, start: 'v1:bogus:0:0' }, ['argv', 'cwd', 'exe']);
    expect(stale).toBeUndefined();
  });

  it('matches private launch markers without exposing environment variables', async () => {
    const marker = randomUUID();
    const child = spawnIdleChild([], { ...process.env, RIFFET_APP_SERVER_LAUNCH: marker });
    const row = await probe(child.pid!);
    expect(row.kind).toBe('found');
    if (row.kind !== 'found') return;

    expect(await hasLaunchMarker(row, marker)).toBe(true);
    expect(await hasLaunchMarker(row, randomUUID())).toBe(false);
    expect(await hasLaunchMarker({ ...row, start: 'v1:bogus:0:0' }, marker)).toBeUndefined();
  });

  it('reports IPv4 loopback listening ports and resolves listener rows', async () => {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const self = await probe(process.pid);
      expect(self.kind).toBe('found');
      if (self.kind !== 'found') return;

      const ports = await loopbackPorts(process.pid, self.start);
      expect(ports).toContain(port);
      expect(await loopbackPorts(process.pid, 'v1:bogus:0:0')).toBeUndefined();

      const listeners = await loopbackListeners(port);
      expect(listeners.some(row => row.pid === process.pid && row.start === self.start)).toBe(true);
    } finally {
      await new Promise<void>(resolve => { server.close(() => resolve()); });
    }
  });

  it.skipIf(!canTerminateInstance)('pins, deduplicates, signals, rejects wrong-token terminate, and cleans up on close', async () => {
    const child1 = spawnIdleChild();
    const child2 = spawnIdleChild();
    const row1 = await probe(child1.pid!);
    const row2 = await probe(child2.pid!);
    expect(row1.kind).toBe('found');
    expect(row2.kind).toBe('found');
    if (row1.kind !== 'found' || row2.kind !== 'found') return;

    const before = processDiagnostics();
    const controls = new ProcessControls();
    try {
      const token1 = await controls.pin(row1);
      expect(token1).toBeTruthy();
      expect(await controls.pin(row1)).toBe(token1);
      expect(processDiagnostics().pins).toBe(before.pins + 1);
      expect(processDiagnostics().activePins).toBe(before.activePins + 1);

      expect(await controls.terminate(row1, 'wrong-token')).toBe(false);
      expect(processDiagnostics().activePins).toBe(before.activePins + 1);

      expect(await controls.signal(row1, 'SIGTERM')).toBe(true);
      await waitClose(child1);
      expect(processDiagnostics().activePins).toBe(before.activePins + 1);

      const token2 = await controls.pin(row2);
      expect(token2).toBeTruthy();
      expect(processDiagnostics().activePins).toBe(before.activePins + 2);
      expect(await controls.terminate(row2, token2!)).toBe(true);
      expect(processDiagnostics().activePins).toBe(before.activePins + 1);
      await waitClose(child2);
    } finally {
      controls.close();
    }
    expect(processDiagnostics().activePins).toBe(before.activePins);
    expect(await controls.pin(row1)).toBeUndefined();
  });

  it.skipIf(!canTerminateInstance)('stops instances gracefully and with force via stopInstances', async () => {
    const graceful = spawnIdleChild();
    const rowGraceful = await probe(graceful.pid!);
    expect(rowGraceful.kind).toBe('found');
    if (rowGraceful.kind !== 'found') return;
    expect(await stopInstances([rowGraceful])).toBe(true);
    await waitClose(graceful);

    const stubborn = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      { stdio: 'ignore' },
    );
    spawned.push(stubborn);
    const rowStubborn = await probe(stubborn.pid!);
    expect(rowStubborn.kind).toBe('found');
    if (rowStubborn.kind !== 'found') return;
    expect(await stopInstances([rowStubborn], { force: true })).toBe(true);
    await waitClose(stubborn);
  });

  it('waits for process exit via event-driven waitExit', async () => {
    const child = spawnIdleChild();
    const row = await probe(child.pid!);
    expect(row.kind).toBe('found');
    if (row.kind !== 'found') return;

    const before = processDiagnostics();
    const timedOut = await waitExit(row, 40);
    expect(processDiagnostics().waitExits).toBeGreaterThanOrEqual(before.waitExits + 1);
    expect(timedOut).toBe('timeout');

    const exitPromise = waitExit(row, 2_000);
    child.kill('SIGKILL');
    expect(await exitPromise).toBe('exited');
    await waitClose(child);
  });

  it('wires native process-table provider for listProcesses, listProcessChildren, and isDescendantProcess', async () => {
    const markerArg = 'riffet native arg with spaces';
    const child = spawn(
      process.execPath,
      [
        '-e',
        [
          'const { spawn } = require("node:child_process");',
          'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { stdio: "ignore" });',
          'console.log(gc.pid);',
          'process.on("exit", () => { try { gc.kill("SIGKILL"); } catch {} });',
          'setInterval(() => {}, 1000);',
        ].join(' '),
        markerArg,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    spawned.push(child);

    const grandchildPid = await new Promise<number>((resolve, reject) => {
      let buf = '';
      child.stdout!.on('data', chunk => {
        buf += String(chunk);
        const line = buf.split('\n')[0]?.trim();
        if (line && /^\d+$/.test(line)) resolve(Number(line));
      });
      child.once('error', reject);
      child.once('exit', () => reject(new Error('child exited before printing grandchild pid')));
    });

    try {
      const entries = await listProcesses();
      const childEntry = entries.find(entry => entry.pid === child.pid);
      expect(childEntry).toBeDefined();
      expect(childEntry!.ppid).toBe(process.pid);
      expect(tokenizeArgs(childEntry!.args)).toContain(markerArg);

      const children = await listProcessChildren(process.pid);
      expect(children).toBeDefined();
      expect(children).toContain(child.pid);

      expect(await isDescendantProcess(child.pid!, process.pid)).toBe(true);
      expect(await isDescendantProcess(grandchildPid, process.pid)).toBe(true);
      expect(await isDescendantProcess(process.pid, child.pid!)).toBe(false);
      expect(await isDescendantProcess(process.pid, process.pid)).toBe(false);
    } finally {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* already gone */ }
    }
  });
});
