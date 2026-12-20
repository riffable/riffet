#!/usr/bin/env tsx
/** Run after pnpm build:index and pnpm build:changes. Includes watcher, storage and local RPC latency. */
import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ChangesClient, changesExecutable } from '../apps/server/src/changes/client.js';
import { indexExecutable } from '../apps/server/src/workspace/index-bin.js';
import { changesTransport, IndexDaemonClient } from '../apps/server/src/workspace/index-client.js';

const bin = changesExecutable();
const indexBin = indexExecutable();
if (!bin || !indexBin || process.platform !== 'linux') throw new Error('This benchmark requires Linux, riffet-index and riffet-changes');

const temp = await mkdtemp(join(tmpdir(), 'riffet-changes-bench-'));
const stateDir = join(temp, 'state');
const root = join(temp, 'source');
const index = new IndexDaemonClient({ bin: indexBin, stateDir });
const changes = new ChangesClient(changesTransport(stateDir, bin, true), true);
const request = (op: string, args: Record<string, unknown> = {}) => changes.request({ op, workspaceId: 'benchmark', ...args });
const latest = async () => ((await request('history', { limit: 1 })).revisions as { id: string }[])[0].id;
const pollMs = 5;

try {
  await mkdir(root);
  for (let i = 0; i < 20; i++) {
    await mkdir(join(root, String(i)));
    await Promise.all(Array.from({ length: 100 }, (_, j) =>
      writeFile(join(root, String(i), j + '.txt'), i + ':' + j + '\n' + 'a'.repeat(500))));
  }
  await index.rpc({ op: 'hello' });
  const start = performance.now();
  const watch = await request('open_workspace', { root });
  assert.equal(watch.degraded, false);
  const baselineMs = performance.now() - start;
  const samples: number[] = [];
  let last = await latest();
  for (let i = 0; i < 20; i++) {
    const path = i + '/2.txt';
    const after = 'round ' + i + '\n' + 'b'.repeat(500);
    const began = performance.now();
    await writeFile(join(root, path), after);
    let revisionId = last;
    while (revisionId === last) {
      assert(performance.now() - began < 5000, 'Watch event was not recorded within five seconds');
      await delay(pollMs);
      revisionId = await latest();
    }
    samples.push(performance.now() - began);
    const diff = await request('diff', { revisionId, path });
    assert.equal(diff.after, after);
    assert.equal(diff.gap, false);
    last = revisionId;
  }
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({
    files: 2000, rounds: samples.length, pollMs, baselineMs,
    latencyMs: { p50: samples[9], p95: samples[18], p99: samples[19] },
  }, null, 2));
} finally {
  await changes.close();
  await index.close(true);
  await rm(temp, { recursive: true, force: true });
}
