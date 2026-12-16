// Shared fixture for the mux-sota split suites.
//
// This file is intentionally NOT named *.test.ts: vitest only collects *.test.ts (see
// vitest.config.ts include). Every mux-sota*.test.ts owns its own afterEach env cleanup;
// createMuxFixture returns a self-contained cleanup closure with no shared mutable state.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { Store } from '../../apps/server/src/store.js';
import { TerminalService } from '../../apps/server/src/terminal/service.js';
import { muxExecutable } from '../../apps/server/src/terminal/mux-bin.js';

export const hasMuxBinary = Boolean(muxExecutable());

export async function createMuxFixture(
  script: string,
  cols: number,
  rows: number,
  launchOverride?: { command: string; args: string[] },
) {
  vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
  const dir = mkdtempSync(join(tmpdir(), 'riffet-mux-sota-'));
  const store = new Store(join(dir, 'db.sqlite'));
  const service = new TerminalService(store, { stateDir: dir, ephemeral: true });
  const project = store.createProject(dir, 'mux-sota');
  const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
  const terminal = await service.create(project, {
    kind: 'native',
    sessionId: session.id,
    cols,
    rows,
    launchSpec: {
      command: launchOverride?.command ?? process.execPath,
      args: launchOverride?.args ?? ['-e', script],
      cwd: dir,
    },
  });
  expect(terminal.host).toBe('mux');

  const cleanup = async () => {
    vi.unstubAllEnvs();
    await service.closeAll();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, store, service, terminal, cleanup };
}
