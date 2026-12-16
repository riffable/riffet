// A private workbench with one project. No CLI accounts, production DB or user commands.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { TaskService } from '../apps/server/src/tasks/service.js';
import { TaskStore } from '../apps/server/src/tasks/store.js';
import { nativeProcessAvailable, probe, snapshot, taskHostBinary, terminateInstance } from '../apps/server/src/process/index.js';

const { values } = parseArgs({
  // pnpm forwards a literal `--` to the script; drop it so `pnpm soak:process -- --seconds 1` parses.
  args: process.argv.slice(2).filter(arg => arg !== '--'),
  options: {
    seconds: { type: 'string', default: '86400' }, interval: { type: 'string', default: '60' },
    report: { type: 'string' }, tree: { type: 'boolean' },
  },
});
const seconds = Number(values.seconds), interval = Number(values.interval);
assert(Number.isSafeInteger(seconds) && seconds > 0 && Number.isSafeInteger(interval) && interval > 0);
assert(nativeProcessAvailable && taskHostBinary(), 'Run pnpm build:process first');
const tree = Boolean(values.tree);
const dir = mkdtempSync(join(tmpdir(), 'riffet-soak-'));
const cwd = join(dir, 'project');
mkdirSync(cwd);
const boot = new Date().toISOString();
const started = performance.now();
const project = { id: 'project', name: 'fixture', cwd, createdAt: boot, updatedAt: boot };
const providerId = 'test.soak/run';
const count = { completed: 0, cancelled: 0, recoveries: 0, lockChecks: 0, commandStarts: 0, lostHosts: 0 };
let peakRss = 0, baseFd = -1, maxFd = 0, steps = 0, peakRecoveryMs = 0;
function report(state: string, error?: unknown) {
  const record = JSON.stringify({ state, tree, boot, updatedAt: new Date().toISOString(), seconds, interval,
    elapsedSeconds: Math.floor((performance.now() - started) / 1000), steps, ...count, baseFd, maxFd,
    peakRecoveryMs, peakRss, rss: process.memoryUsage.rss(), ...(error ? { error: String(error) } : {}) });
  if (values.report) {
    writeFileSync(values.report + '.tmp', record + '\n', { mode: 0o600 });
    renameSync(values.report + '.tmp', values.report);
  } else console.log(record);
}
function open() {
  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  const store = new TaskStore(db);
  const service = new TaskService({
    db, stateDir: dir, project: () => project, environment: () => ({ PATH: '/usr/bin:/bin' }), killGraceMs: 100,
    providers: { taskProviders: () => [{ owner: 'test.soak', version: '1', projectType: 'fixture', provider: {
      id: providerId, detect: async () => true,
      actions: async () => ['finish', 'cancel'].map(id => ({ id, title: { en: id } })),
      plan: async action => {
        const command = action === 'cancel' ? 'trap "" TERM; echo ready > ready; exec sleep 30'
          : 'echo ready > ready; i=0; while [ ! -f release ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i+1)); done; echo done > late';
        return { file: 'sh', lock: 'work', args: ['-c', 'echo run >> count; ' +
          (tree ? `setsid sh -c '${command}' & exit 0` : command)], ...(tree ? {completion: 'tree' as const} : {}) };
      },
    } }] },
  });
  return { service, store, close: () => { service.close(); store.close(); db.close(); } };
}

async function until(condition: () => boolean, name: string) {
  const deadline = performance.now() + 15000;
  while (!condition()) {
    assert(performance.now() < deadline, name);
    await sleep(25);
  }
}

let current = open();
async function cycle(cancel: boolean, loseHost: boolean) {
  for (const file of ['count', 'release', 'ready', 'late']) rmSync(join(cwd, file), {force: true});
  const input = { requestId: 'request-' + count.commandStarts, actionId: cancel ? 'cancel' : 'finish', providerId, projectId: project.id };
  const task = await current.service.start(input);
  assert.equal(task.state, 'running');
  const identity = current.store.get(task.id)!.process!;
  assert(identity.host?.start && identity.start);
  await until(() => existsSync(join(cwd, 'ready')), 'command did not start');
  current.close();
  if (loseHost) {
    // Exclusively our test host, before releasing the still-running writer.
    const host = await probe(identity.host.pid);
    assert(host.kind === 'found' && host.start === identity.host.start);
    assert(await terminateInstance(host, 'SIGKILL'));
    count.lostHosts++;
    await sleep(200);
  }
  current = open();
  const start = performance.now();
  await current.service.recover();
  peakRecoveryMs = Math.max(peakRecoveryMs, performance.now() - start);
  count.recoveries++;
  assert.equal((await current.service.start(input)).id, task.id);
  await assert.rejects(current.service.start({ ...input, requestId: 'conflict-' + count.commandStarts }), { code: 'TASK_BUSY' });
  count.lockChecks++;
  if (cancel) await current.service.cancel(task.id);
  else writeFileSync(join(cwd, 'release'), '');
  await until(() => !current.store.holder(project.id, 'work'), 'lock not released');
  const outcome = current.store.get(task.id)!.task;
  assert.equal(outcome.state, loseHost ? 'unknown' : cancel ? 'cancelled' : 'succeeded');
  assert.equal(existsSync(join(cwd, 'late')), !cancel);
  assert.equal(readFileSync(join(cwd, 'count'), 'utf8'), 'run\n');
  count.commandStarts++;
  if (!loseHost) cancel ? count.cancelled++ : count.completed++;
  await until(() => !existsSync('/proc/' + identity.host!.pid) || process.platform !== 'linux', 'host still visible');
  for (const instance of [identity, identity.host]) {
    const row = await probe(instance.pid);
    assert(row.kind === 'gone' || row.kind === 'found' && row.start !== instance.start);
  }
  assert.equal(current.store.open().length, 0);
}

try {
  report('running');
  do {
    const start = performance.now();
    await cycle(false, false);
    await cycle(true, false);
    if (tree) await cycle(false, true);
    const sample = await snapshot();
    assert(sample?.rows.has(process.pid));
    const fd = readdirSync(process.platform === 'linux' ? '/proc/self/fd' : '/dev/fd').length;
    if (baseFd < 0) baseFd = fd;
    maxFd = Math.max(fd, maxFd);
    assert(fd <= baseFd + 2, 'descriptor count grew');
    peakRss = Math.max(peakRss, process.memoryUsage.rss());
    steps++;
    report('running');
    const next = Math.min(start + interval * 1000, started + seconds * 1000);
    while (next > performance.now()) await sleep(Math.ceil(next - performance.now()));
  } while (performance.now() - started < seconds * 1000);
  report('passed');
} catch (error) {
  report('failed', error);
  throw error;
} finally {
  current.close();
  rmSync(dir, { recursive: true, force: true });
}
