import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { Store } from '../../store.js';
import { createApp } from '../../app.js';
import { PiTerminalBinding } from './binding.js';
import { seedNativeRun } from '../../store/testing.js';

// A pane can run normally yet never load the extension (e.g. a broken CLI installation).
it.skipIf(spawnSync('tmux', ['-V']).status !== 0)('releases a dispatch waiting for the bridge on shutdown, and disposes its cold credential after restart', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'riffet-pi-close-'));
  const cwd = join(stateDir, 'work');
  const cli = join(stateDir, 'test-pi.sh');
  const agentDir = join(stateDir, 'agent');
  let service: Awaited<ReturnType<typeof createApp>> | undefined;
  const connecting = vi.spyOn(PiTerminalBinding.prototype, 'connect');
  const boot = () => createApp({ stateDir, auth: false, plugins: [] });
  try {
    await mkdir(cwd);
    await mkdir(agentDir);
    await writeFile(cli, '#!/bin/sh\ncase "$1" in\n--version) echo 1.7.0;;\n--help) echo "--extension --session-id";;\n*) exec sleep 90;;\nesac\n', { mode: 0o700 });
    vi.stubEnv('PI_CLI', cli);
    vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
    service = await boot();
    const project = service.store.createProject(cwd, 'Bridge lifecycle');
    const session = service.store.createSession({ projectId: project.id, kind: 'native', backendId: 'pi' });
    const run = service.store.acceptNativeRun(session.id, 'before-handshake', { text: 'hello', context: [], attachmentIds: [] }, { mode: 'agent' });
    service.dispatch.kick(session.id);
    // The observer and the sender both wait on the same handshake.
    await vi.waitFor(() => expect(connecting.mock.calls.length, service!.store.getRun(run.id).error).toBeGreaterThanOrEqual(2), { timeout: 8_000 });
    const tokens = async () => (await readdir(join(stateDir, 'pi-bridge'))).filter(file => file.endsWith('.token'));
    expect(await tokens()).toHaveLength(1);
    const shutdown = service.app.close();
    // On regression, release the worker so the test and its cleanup still terminate.
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; service?.nativeBackends.quiesce(); }, 5_000);
    try { await shutdown; expect(timedOut).toBe(false); } finally { clearTimeout(timeout); }
    service = undefined;

    const persisted = new Store(join(stateDir, 'workbench.db'));
    try {
      expect(persisted.getRun(run.id).native).toMatchObject({ delivery: 'queued' });
      expect(persisted.getRun(run.id).native?.nativeInputBoundary).toBeUndefined();
      seedNativeRun(persisted, run.id, ['queued'], { delivery: 'cancelled' }, { state: 'cancelled' });
    } finally { persisted.close(); }
    service = await boot();
    expect(await tokens()).toHaveLength(1);
    await service.nativeBackends.dispose(session.id);
    expect(await tokens()).toEqual([]);
  } finally {
    service?.nativeBackends.quiesce();
    await service?.app.close();
    connecting.mockRestore();
    vi.unstubAllEnvs();
    await rm(stateDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});
