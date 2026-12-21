import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServiceMonitorSnapshot } from '../../../../packages/contracts/src/index.js';
import { createApp } from '../app.js';
import { SessionLock } from '../agent-host/session-lock.js';
import { NativeBackendRegistry } from '../backends/registry.js';
import { NativeBackendService } from '../backends/service.js';
import { AgentReclaimer } from '../native/reclaim.js';
import { Store } from '../store.js';
import { indexExecutable } from '../workspace/index-bin.js';
import { IndexDaemonClient, indexSocketPath } from '../workspace/index-client.js';

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Server Resource Governance end-to-end', () => {
  it('exposes constrained-tier limits on /api/system/monitor, keeps riffet-changes lazy, and passes --threads/--workspace-idle-ms to riffet-index', async () => {
    const stateDir = makeTempDir('riffet-gov-state-');
    const projectDir = makeTempDir('riffet-gov-repo-');
    writeFileSync(join(projectDir, 'hello.ts'), 'export const greeting = "hello";\n', 'utf8');

    const token = 'test-governance-token';
    const { app, store, workspace } = await createApp({
      stateDir,
      token,
      sweepHostMux: false,
      hostCapacity: { cpuCount: 2, totalMemBytes: 8 * GIB, effectiveMemBytes: 8 * GIB },
    });
    try {
      const loginRes = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { token } });
      expect(loginRes.statusCode).toBe(200);
      const cookie = loginRes.headers['set-cookie'];
      const headers = { cookie: Array.isArray(cookie) ? cookie[0]! : String(cookie) };

      const monitorRes = await app.inject({ method: 'GET', url: '/api/system/monitor', headers });
      expect(monitorRes.statusCode).toBe(200);
      const snapshot = monitorRes.json() as ServiceMonitorSnapshot;

      expect(snapshot.resources).toBeDefined();
      expect(snapshot.resources?.profile).toBe('full');
      expect(snapshot.resources?.tier).toBe('constrained');
      expect(snapshot.resources?.host.cpuCount).toBe(2);
      expect(snapshot.resources?.limits.indexThreads).toBe(1);
      expect(snapshot.resources?.limits.indexMaxWorkspaces).toBe(2);
      expect(snapshot.resources?.limits.indexWorkspaceIdleMs).toBe(3 * 60_000);
      expect(snapshot.resources?.limits.indexMaxWatches).toBe(16_384);
      expect(snapshot.resources?.limits.changesObjectSyncWorkers).toBe(1);
      expect(snapshot.resources?.limits.changesMaxWatches).toBe(4);
      expect(snapshot.resources?.limits.muxScrollbackBytesAgent).toBe(4 * MIB);
      expect(snapshot.resources?.limits.previewMaxConcurrent).toBe(1);
      expect(snapshot.resources?.limits.previewWorkerHeapMb).toBe(256);
      expect(snapshot.resources?.limits.agentDefaultMemoryBytes).toBe(Math.floor((8 * 1024 * 35) / 100) * MIB);
      expect(snapshot.caches?.some(entry => entry.name === 'file-preview')).toBe(true);

      // Creating a project & querying session outputs must never eagerly spawn riffet-changes.
      const project = store.createProject(projectDir, 'gov-test');
      const session = store.createSession({ projectId: project.id, kind: 'native', mode: 'agent', backendId: 'claude', title: 'gov-session' });

      const outputsRes = await app.inject({
        method: 'GET',
        url: `/api/v3/sessions/${session.id}/outputs`,
        headers,
      });
      expect(outputsRes.statusCode).toBe(200);
      expect(existsSync(indexSocketPath(stateDir, 'changes'))).toBe(false);

      // Triggering a workspace file find launches riffet-index with the constrained-tier flags.
      const bin = indexExecutable();
      if (bin && workspace.hasNativeWatch()) {
        const findRes = await app.inject({
          method: 'GET',
          url: `/api/projects/${project.id}/find?q=hello`,
          headers,
        });
        expect(findRes.statusCode).toBe(200);

        const probe = new IndexDaemonClient({ bin, stateDir });
        try {
          const status = await probe.status();
          expect(status.threads).toBe(1);
          expect(status.workspaceIdleMs).toBe(3 * 60_000);
          expect(status.maxWorkspaces).toBe(2);
          expect(status.maxWatches).toBe(16_384);
        } finally {
          await probe.close(false);
        }
      }
    } finally {
      await app.close();
    }
  }, 30_000);

  it('applies policy defaults in AgentReclaimer when settings are unset and lets explicit user 0 override them', async () => {
    const store = new Store(':memory:');
    const sessionLock = new SessionLock();
    const nativeBackends = new NativeBackendService({
      store,
      terminal: {} as never,
      workspace: {} as never,
      runtime: sessionLock,
      registry: new NativeBackendRegistry(),
    });
    let currentSettings: { idleReclaimMinutes?: number; maxAgentMemoryMb?: number } = {};
    const reclaimer = new AgentReclaimer({
      store,
      terminal: {
        reapStraySessions: async () => [],
        paneActivity: async () => new Map(),
        paneProcesses: async () => ({ panes: [] }),
        listViewers: () => [],
        viewerCount: () => 0,
      } as never,
      nativeBackends,
      runtime: sessionLock,
      settings: () => currentSettings,
      defaults: { idleMinutes: 120, memoryBytes: 1024 * MIB },
      log: () => undefined,
      pressure: async () => 'normal',
      memory: async () => new Map(),
      muxBuildHash: async () => undefined,
    });

    await reclaimer.tick();
    const withDefaults = reclaimer.report()!;
    expect(withDefaults.idleMinutes).toBe(120);
    expect(withDefaults.memoryLimitBytes).toBe(1024 * MIB);

    currentSettings = { idleReclaimMinutes: 0, maxAgentMemoryMb: 0 };
    await reclaimer.tick();
    const withExplicitZero = reclaimer.report()!;
    expect(withExplicitZero.idleMinutes).toBe(0);
    expect(withExplicitZero.memoryLimitBytes).toBe(0);
  });
});
