/**
 * Constrained 2-CPU / 4 GiB Linux soak & latency benchmark gate for Server Resource Governance
 * (docs/guide/performance.md §3.9).
 *
 * Usage:
 *   pnpm soak:constrained -- --seconds 15 --pin-cpus
 *   pnpm soak:constrained -- --seconds 60 --cpus 2 --ram-mb 4096 --report /tmp/soak-constrained.json
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { SERVER_PROFILE_BUDGET, type ServiceMonitorSnapshot } from '../packages/contracts/src/index.js';
import { createApp } from '../apps/server/src/app.js';
import { NativeHookServer } from '../apps/server/src/backends/shared/hook-server.js';
import { muxExecutable } from '../apps/server/src/terminal/mux-bin.js';
import { indexExecutable } from '../apps/server/src/workspace/index-bin.js';
import { IndexDaemonClient, indexSocketPath } from '../apps/server/src/workspace/index-client.js';

const MIB = 1024 * 1024;

const { values } = parseArgs({
  args: process.argv.slice(2).filter(arg => arg !== '--'),
  options: {
    seconds: { type: 'string', default: '15' },
    cpus: { type: 'string', default: '2' },
    'ram-mb': { type: 'string', default: '4096' },
    files: { type: 'string', default: '3000' },
    hooks: { type: 'string', default: '100' },
    'pin-cpus': { type: 'boolean', default: false },
    report: { type: 'string' },
  },
});

// Optional real 2-core CPU pinning on Linux via `taskset` so background indexing contends on 2 logical cores.
if (values['pin-cpus'] && process.platform === 'linux' && process.env.RIFFET_SOAK_PINNED !== '1') {
  const cpuCount = Math.max(1, Number(values.cpus) || 2);
  const mask = cpuCount === 1 ? '0' : `0-${cpuCount - 1}`;
  let hasTaskset = false;
  try {
    execFileSync('which', ['taskset'], { stdio: 'ignore' });
    hasTaskset = true;
  } catch { /* fallback without taskset */ }
  if (hasTaskset) {
    const child = spawn('taskset', ['-c', mask, process.execPath, ...process.execArgv, ...process.argv.slice(1)], {
      stdio: 'inherit',
      env: { ...process.env, RIFFET_SOAK_PINNED: '1' },
    });
    const code = await new Promise<number>(resolve => child.once('exit', c => resolve(c ?? 1)));
    process.exit(code);
  }
}

const seconds = Math.max(5, Number(values.seconds) || 15);
const cpus = Math.max(1, Number(values.cpus) || 2);
const ramMb = Math.max(512, Number(values['ram-mb']) || 4096);
const fileCount = Math.max(100, Number(values.files) || 3000);
const hookCount = Math.max(10, Number(values.hooks) || 100);

function percentile(samples: number[], p: number): number {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((sorted.length * p) / 100) - 1));
  return Math.round(sorted[idx]! * 100) / 100;
}

function createSyntheticRepo(root: string, count: number): void {
  const langs = ['ts', 'rs', 'py'] as const;
  const dirs = 20;
  for (let d = 0; d < dirs; d++) mkdirSync(join(root, `pkg_${d}`), { recursive: true });
  for (let i = 0; i < count; i++) {
    const ext = langs[i % langs.length]!;
    const dir = join(root, `pkg_${i % dirs}`);
    const body = ext === 'ts'
      ? `export interface Item${i} { id: number; label: string; }\nexport function computeItem${i}(x: number): number { return x * ${(i % 7) + 1} + ${i}; }\n`
      : ext === 'rs'
        ? `pub struct Item${i} { pub id: usize }\npub fn compute_item_${i}(x: usize) -> usize { x.wrapping_add(${i}) }\n`
        : `class Item${i}:\n    def compute(self, x: int) -> int:\n        return x + ${i}\n`;
    writeFileSync(join(dir, `module_${i}.${ext}`), body, 'utf8');
  }
}

async function runNativeHookBurst(muxBin: string, count: number): Promise<number[]> {
  let received = 0;
  const server = new NativeHookServer(async (payload) => {
    received += 1;
    return { continue: true, seen: payload.seq };
  });
  const { url, token } = await server.start();
  const cfgDir = mkdtempSync(join(tmpdir(), 'riffet-soak-hook-'));
  const cfgPath = join(cfgDir, 'config.json');
  writeFileSync(cfgPath, JSON.stringify({ url, token }), { mode: 0o600 });
  const latencies: number[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const t0 = performance.now();
      const input = JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 'soak', seq: i });
      const out = await new Promise<string>((resolve, reject) => {
        const child = spawn(muxBin, ['hook', '5000', '--config', cfgPath], { stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.once('error', reject);
        child.once('exit', code => {
          if (code !== 0) reject(new Error(`hook exited with ${code}`));
          else resolve(stdout);
        });
        child.stdin.end(input);
      });
      latencies.push(performance.now() - t0);
      const parsed = JSON.parse(out.trim()) as { continue?: boolean; seen?: number };
      assert.equal(parsed.continue, true);
      assert.equal(parsed.seen, i);
    }
    assert.equal(received, count);
  } finally {
    await server.close();
    rmSync(cfgDir, { recursive: true, force: true });
  }
  return latencies;
}

const workDir = mkdtempSync(join(tmpdir(), 'riffet-soak-constrained-'));
const stateDir = join(workDir, 'state');
const repoDir = join(workDir, 'repo');
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
mkdirSync(repoDir, { recursive: true });
createSyntheticRepo(repoDir, fileCount);

const token = 'soak-constrained-token';
const { app, store, workspace, cacheRegistry } = await createApp({
  stateDir,
  token,
  sweepHostMux: false,
  hostCapacity: {
    cpuCount: cpus,
    totalMemBytes: ramMb * MIB,
    effectiveMemBytes: ramMb * MIB,
  },
});

try {
  const loginRes = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { token } });
  assert.equal(loginRes.statusCode, 200);
  const rawCookie = loginRes.headers['set-cookie'];
  const headers = { cookie: Array.isArray(rawCookie) ? rawCookie[0]! : String(rawCookie) };

  const project = store.createProject(repoDir, 'soak-repo');
  const session = store.createSession({ projectId: project.id, kind: 'native', mode: 'agent', backendId: 'claude', title: 'soak' });

  const healthLatencies: number[] = [];
  const searchLatencies: number[] = [];
  let peakRssBytes = process.memoryUsage.rss();
  const stopAt = performance.now() + seconds * 1000;

  // 1. Trigger heavy full trigram + symbol index build concurrently with foreground API polling.
  const indexBuild = (async () => {
    const t0 = performance.now();
    await workspace.watchCodeIndex(project, 'soak', true);
    // Drive searches & fuzzy finds while indexing and after completion.
    while (performance.now() < stopAt) {
      const s0 = performance.now();
      const res = await app.inject({ method: 'GET', url: `/api/projects/${project.id}/find?q=computeItem42`, headers });
      assert.equal(res.statusCode, 200);
      searchLatencies.push(performance.now() - s0);
      await app.inject({ method: 'GET', url: `/api/projects/${project.id}/search?q=computeItem99&limit=20`, headers });
      await sleep(150);
    }
    return Math.round(performance.now() - t0);
  })();

  // 2. Continuous foreground API load (/health, /api/system/monitor, /api/v3/sessions/:id/outputs).
  const foregroundLoop = (async () => {
    let tick = 0;
    while (performance.now() < stopAt) {
      const t0 = performance.now();
      const health = await app.inject({ method: 'GET', url: '/health' });
      assert.equal(health.statusCode, 200);
      healthLatencies.push(performance.now() - t0);
      if (tick % 10 === 0) {
        const out = await app.inject({ method: 'GET', url: `/api/v3/sessions/${session.id}/outputs`, headers });
        assert.equal(out.statusCode, 200);
      }
      peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
      tick++;
      await sleep(50);
    }
  })();

  // 3. Burst of native riffet-mux hook invocations.
  const muxBin = muxExecutable();
  const hookPromise = muxBin ? runNativeHookBurst(muxBin, hookCount) : Promise.resolve<number[]>([]);

  const [indexElapsedMs, , hookLatencies] = await Promise.all([indexBuild, foregroundLoop, hookPromise]);

  // Verify idle trim & inspect daemon status.
  cacheRegistry.trim('idle');
  const monitorRes = await app.inject({ method: 'GET', url: '/api/system/monitor', headers });
  assert.equal(monitorRes.statusCode, 200);
  const monitor = monitorRes.json() as ServiceMonitorSnapshot;

  let indexStatus: Record<string, unknown> | undefined;
  const idxBin = indexExecutable();
  if (idxBin && workspace.hasNativeWatch()) {
    const probe = new IndexDaemonClient({ bin: idxBin, stateDir });
    try { indexStatus = await probe.status() as unknown as Record<string, unknown>; }
    finally { await probe.close(false); }
  }

  const changesSpawned = existsSync(indexSocketPath(stateDir, 'changes'));
  const summary = {
    ok: true,
    pinnedCpus: process.env.RIFFET_SOAK_PINNED === '1',
    config: { seconds, cpus, ramMb, fileCount, hookCount },
    tier: monitor.resources?.tier,
    indexThreads: monitor.resources?.limits.indexThreads,
    indexStatus,
    pressure: monitor.resources?.pressure,
    health: { samples: healthLatencies.length, p50Ms: percentile(healthLatencies, 50), p99Ms: percentile(healthLatencies, 99) },
    search: { samples: searchLatencies.length, p50Ms: percentile(searchLatencies, 50), p99Ms: percentile(searchLatencies, 99) },
    nativeHook: muxBin
      ? { samples: hookLatencies.length, p50Ms: percentile(hookLatencies, 50), p99Ms: percentile(hookLatencies, 99) }
      : { skipped: true },
    eventLoopStalls: monitor.eventLoop.stalls,
    changesSpawned,
    peakRssMiB: Math.round((peakRssBytes / MIB) * 10) / 10,
    indexElapsedMs,
  };

  if (values.report) {
    writeFileSync(values.report + '.tmp', `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 });
    renameSync(values.report + '.tmp', values.report);
  }
  console.log(JSON.stringify(summary, null, 2));

  // Hard SOTA gate assertions.
  assert.equal(monitor.resources?.tier, 'constrained', 'expected constrained tier');
  assert.equal(monitor.resources?.limits.indexThreads, 1, 'expected 1 background index thread on 2-CPU host');
  if (indexStatus) assert.equal(indexStatus.threads, 1, 'riffet-index daemon should report threads=1');
  assert.equal(changesSpawned, false, 'riffet-changes must remain lazy and never spawn during outputs/index soak');
  assert.equal(monitor.eventLoop.stalls, 0, `expected 0 event-loop stalls, got ${monitor.eventLoop.stalls}`);
  assert(summary.health.p99Ms < 50, `foreground /health P99 ${summary.health.p99Ms}ms exceeded 50ms budget`);
  if (muxBin) {
    assert(percentile(hookLatencies, 99) < 25, `native hook P99 ${percentile(hookLatencies, 99)}ms exceeded 25ms budget`);
  }
  assert(peakRssBytes < SERVER_PROFILE_BUDGET.full.steadyFootprintBytes, `peak RSS ${summary.peakRssMiB} MiB exceeded steady budget`);
} finally {
  await app.close();
  rmSync(workDir, { recursive: true, force: true });
}
