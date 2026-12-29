// Repeated fault injection against one installed CLI. Only the isolated TCK mock profile is allowed.
// pnpm exec tsx scripts/soak-agent.ts --backend claude --seconds 120 --interval 30 --report /tmp/agent.json
import assert from 'node:assert/strict';
import { readdirSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { CLI_COMPAT_VERIFYING_ENV } from '../packages/plugin-api/src/kit/cli-version.js';
import { installedExecutable } from './cli-compat/backends/adapters.js';
import { getBackendCompatSpec } from './cli-compat/backends/index.js';
import { assertIsolatedPath } from './cli-compat/sandbox.js';
import { runTckSuite } from './cli-compat/tck.js';

const { values } = parseArgs({
  options: {
    backend: { type: 'string', default: 'claude' },
    seconds: { type: 'string', default: '1' },
    interval: { type: 'string', default: '60' },
    report: { type: 'string' },
  },
});
const seconds = Number(values.seconds), interval = Number(values.interval);
assert(Number.isSafeInteger(seconds) && seconds > 0 && Number.isSafeInteger(seconds * 1000));
assert(Number.isSafeInteger(interval) && interval > 0 && interval * 1000 <= 2 ** 31 - 1);
if (values.report) assertIsolatedPath(values.report);
const scenarios = ['busy-queue', 'restart-mid-turn', 'cli-sigkill-recovery'] as const;
const started = performance.now();
const deadline = started + seconds * 1000;
const counts = { 'busy-queue': 0, 'restart-mid-turn': 0, 'cli-sigkill-recovery': 0 };
const stats = {
  backend: values.backend, boot: new Date().toISOString(), seconds, interval, rounds: 0, counts,
  version: '', leakedMux: false, baseFd: 0, maxFd: 0, fd: 0, baseRss: 0, rss: 0, peakRss: 0,
};

function report(state: 'running' | 'failed' | 'interrupted' | 'passed', failure?: string) {
  const json = JSON.stringify({
    ...stats, state, updatedAt: new Date().toISOString(),
    elapsedSeconds: Math.floor((performance.now() - started) / 1000), failure,
  });
  if (!values.report) return console.log(json);
  const temp = values.report + '.' + process.pid + '.tmp';
  writeFileSync(temp, json + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temp, values.report);
}

// Let the current round release model gates, terminals and sandbox files before exiting.
const stop = new AbortController();
process.once('SIGINT', () => stop.abort('SIGINT'));
process.once('SIGTERM', () => stop.abort('SIGTERM'));

let stage = 'setup';
try {
  report('running');
  const spec = getBackendCompatSpec(values.backend);
  assert(spec.tier === 'A' && spec.supportsRestartTakeover, 'Requires an offline mock and mid-turn takeover');
  const bin = installedExecutable(spec);
  assert(bin, 'Install the requested CLI first');
  process.env[CLI_COMPAT_VERIFYING_ENV] = '1';
  do {
    const start = performance.now();
    stage = 'suite';
    const run = await runTckSuite({ spec, bin, scenarios, live: false });
    stats.leakedMux = run.leakedMux;
    stats.version ||= run.cliVersion ?? '';
    assert(run.mode === 'mock-llm' && stats.version && run.cliVersion === stats.version, 'Mock mode or CLI version changed');
    for (const [index, id] of scenarios.entries()) {
      const result = run.results[index];
      stage = id;
      assert(result?.id === id && result.verdict.status === 'pass' && result.checks.length,
        `${id}: ${result?.verdict.status ?? 'missing'} ${result?.checks.find(check => !check.ok)?.name ?? ''}`);
      counts[id]++;
    }
    stage = 'cleanup';
    assert(!run.leakedMux, 'Mux survived graceful cleanup');
    stats.fd = readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length;
    stats.baseFd ||= stats.fd;
    stats.maxFd = Math.max(stats.maxFd, stats.fd);
    stats.rss = process.memoryUsage.rss();
    stats.baseRss ||= stats.rss;
    stats.peakRss = Math.max(stats.peakRss, stats.rss);
    assert(stats.fd <= stats.baseFd + 2, 'Descriptor count grew after cleanup');
    stats.rounds++;
    if (stop.signal.aborted || performance.now() >= deadline) break;
    report('running');
    const next = Math.min(start + interval * 1000, deadline);
    const wait = Math.ceil(next - performance.now());
    if (wait > 0) {
      try { await sleep(wait, undefined, { signal: stop.signal }); }
      catch (error) { if (!stop.signal.aborted) throw error; }
    }
  } while (!stop.signal.aborted && performance.now() < deadline);
  if (stop.signal.aborted) {
    report('interrupted', stop.signal.reason);
    process.exitCode = stop.signal.reason === 'SIGINT' ? 130 : 143;
  } else report('passed');
} catch (error) {
  report('failed', stage);
  throw error;
}
