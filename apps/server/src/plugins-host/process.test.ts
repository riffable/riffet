import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TIMEOUTS } from './remote.js';
import { PluginProcess } from './process.js';

const runtime = fileURLToPath(new URL('../../../../packages/plugin-api/src/runtime/child.mjs', import.meta.url));
const runCommand = 'while [ "$1" != -- ]; do shift; done\nshift\nexec "$@"';

async function withLaunchers(
  systemd: string, bwrap: string, plugin: string,
  run: (
    child: PluginProcess,
    load: () => Promise<{ protocol: number }>,
    launches: string[],
    failures: string[],
  ) => Promise<void>,
): Promise<void> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'riffet-plugin-launch-')));
  let child: PluginProcess | undefined;
  try {
    const wrap = async (name: string, body: string) => {
      const path = join(dir, name);
      await writeFile(path, `#!/bin/sh\nprintf '%s\\n' '${name}' >&2\n${body}\n`, { mode: 0o700 });
      return path;
    };
    const scoped = await wrap('systemd-run', systemd);
    const bare = await wrap('bwrap', bwrap);
    const entry = join(dir, 'plugin.mjs');
    await writeFile(entry, plugin);
    const launches: string[] = [];
    const failures: string[] = [];
    const processUnderTest = new PluginProcess({
      runtime, packageRoot: dir, stateDir: dir, serve: async () => null,
      sandbox: { kind: 'os', platform: 'linux', node: process.execPath, bwrap: bare, systemdRun: { file: scoped, env: {} } },
      onLog: message => { if (message === 'systemd-run' || message === 'bwrap') launches.push(message); },
      onFailure: reason => failures.push(reason),
    });
    child = processUnderTest;
    await run(
      processUnderTest,
      () => processUnderTest.call('load', { entry, pluginId: 'test.launch', stateDir: dir, settings: {}, secrets: {} }, TIMEOUTS.load),
      launches,
      failures,
    );
  } finally {
    await child?.stop(0);
    await rm(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === 'win32')('Linux plugin scope startup', () => {
  it('runs the pending load through bare bwrap after the scope launcher exits before its command', async () => {
    await withLaunchers('exit 1', runCommand, 'export default { activate() {} };', async (child, load, launches, failures) => {
      await expect(load()).resolves.toEqual({ protocol: 1 });
      expect(launches).toEqual(['systemd-run', 'bwrap']);
      expect(child.alive).toBe(true);
      expect(failures).toEqual([]);
    });
  }, 60_000);

  it('does not retry when bwrap fails after the scope starts', async () => {
    await withLaunchers(runCommand, 'printf "sandbox setup failed\\n" >&2\nexit 1', '', async (_child, load, launches, failures) => {
      await expect(load()).rejects.toThrow(/sandbox setup failed/);
      expect(launches).toEqual(['systemd-run', 'bwrap']);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatch(/process ended unexpectedly[\s\S]*sandbox setup failed/);
    });
  }, 60_000);

  it('keeps the original plugin load and activation errors', async () => {
    await withLaunchers(runCommand, runCommand, 'throw new Error("entry failed");', async (_child, load, launches, failures) => {
      await expect(load()).rejects.toThrow('entry failed');
      expect(launches).toEqual(['systemd-run', 'bwrap']);
      // An RPC error reply fails the call but does not end the process.
      expect(failures).toEqual([]);
    });
    await withLaunchers(runCommand, runCommand, 'export default { activate() { throw new Error("activate failed"); } };', async (child, load, launches, failures) => {
      await load();
      await expect(child.call('activate', { generation: 1 }, TIMEOUTS.activate)).rejects.toThrow('activate failed');
      expect(launches).toEqual(['systemd-run', 'bwrap']);
      expect(failures).toEqual([]);
    });
  }, 60_000);
});
