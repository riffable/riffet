/**
 * Benchmark for the sync v3 stream (docs/SYNC-V3.md, U11): time to `hello` and to the final snapshot
 * part for a session of 6,844 entries in one long open turn (the case U2 measured the fold on), over a
 * real HTTP connection with gzip. Reported for
 *
 * - a cold open: the lane was never folded, so `hello` waits for the fold of the open turn;
 * - a warm open: the lane is folded and held;
 * - a resume of a client that holds the lane (`delta`);
 * - a restart after another 100 entries were added to the journal while the client was away;
 * - an open after a restart: the rows are stored, only the open turn is folded again.
 *
 * The journal is written straight into a temporary state directory; no CLI runs and nothing outside it is read.
 * Run: node --import tsx scripts/bench-sync-v3.ts [--entries N] [--runs N]
 */
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createGunzip } from 'node:zlib';
import type { NativeWorkbenchEvent, SyncFrame } from '../packages/contracts/src/index.js';
import { createApp } from '../apps/server/src/app.js';
import { JournalLaneWriter, type TranscriptSource } from '../apps/server/src/journal/ingest.js';
import { storageLayoutForStateDir } from '../apps/server/src/sqlite-storage.js';
import { Store } from '../apps/server/src/store.js';

const args = process.argv.slice(2);
const option = (name: string) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const ENTRIES = Number(option('--entries') ?? 6844);
const RUNS = Number(option('--runs') ?? 5);
assert(Number.isSafeInteger(ENTRIES) && ENTRIES > 0, '--entries must be a positive integer');
assert(Number.isSafeInteger(RUNS) && RUNS > 0, '--runs must be a positive integer');
const host = '127.0.0.1:4317';
const ms = (value: number) => `${value.toFixed(1)}ms`;
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

const dir = mkdtempSync(join(tmpdir(), 'riffet-bench-sync-'));
const stateDir = join(dir, 'state');

/** An app over the bench's state, reading no transcript and reporting an idle provider. */
async function boot(directory = stateDir) {
  const services = await createApp({ stateDir: directory, auth: false, cliPath: '/nonexistent/cursor-agent' });
  // The journal already holds the whole conversation: a read finds nothing new.
  const source: TranscriptSource = { identity: () => undefined, pull: async () => ({ caughtUp: true }), drain: async () => undefined };
  services.nativeBackends.transcriptSource = () => source;
  services.nativeBackends.watchControl = () => ({ status: () => ({ phase: 'idle' }), context: () => undefined, close: () => undefined });
  const status = await services.app.inject({ method: 'GET', url: '/api/auth/status', headers: { host } });
  const cookie = String(status.headers['set-cookie']).split(';')[0]!;
  await services.app.listen({ host: '127.0.0.1', port: 0 });
  return { ...services, cookie, port: (services.app.server.address() as { port: number }).port };
}

/** Opens the stream and times `hello` and the end of what it was sent first. */
async function open(app: Awaited<ReturnType<typeof boot>>, sessionId: string, query = '', missed = 0) {
  const started = performance.now();
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    httpGet({ host: '127.0.0.1', port: app.port, path: `/api/v3/sessions/${sessionId}/sync${query}`,
      headers: { host, cookie: app.cookie, 'accept-encoding': 'gzip' }, signal: AbortSignal.timeout(120_000) }, resolve).on('error', reject);
  });
  try {
    assert.equal(response.statusCode, 200, 'sync HTTP status');
    assert.equal(response.headers['content-encoding'], 'gzip', 'sync encoding');
    const params = new URLSearchParams(query.slice(1));
    const after = Number(params.get('after'));
    let held = after;
    let frames = 0, rows = 0, raw = 0, wire = 0, buffer = '';
    let hello: Extract<SyncFrame, { type: 'hello' }> | undefined;
    let helloMs = 0, sawLastRow = false;
    response.on('data', (chunk: Buffer) => { wire += chunk.length; });
    const body = response.pipe(createGunzip());
    response.on('error', error => body.destroy(error));
    for await (const chunk of body.setEncoding('utf8')) {
      buffer += chunk;
      for (let at = buffer.indexOf('\n\n'); at >= 0; at = buffer.indexOf('\n\n')) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const data = block.split('\n').find(line => line.startsWith('data: '));
        if (!data) continue;
        frames += 1;
        raw += data.length;
        const frame: SyncFrame = JSON.parse(data.slice(6));
        if (frame.type === 'error') throw new Error(`${frame.code}: ${frame.message}`);
        if (frame.type === 'hello') {
          if (query) {
            assert.equal(frame.mode, 'delta', 'resume must use deltas');
            assert.equal(frame.generation, params.get('generation'));
            assert.equal(frame.headSeq, after + missed, 'resume head');
          }
          hello = frame;
          helloMs = performance.now() - started;
        }
        assert(hello, 'missing sync hello');
        if (frame.type === 'snapshot') {
          rows += frame.rows.length;
          sawLastRow ||= frame.rows.some(row => row.event.sourceIds.includes(lastNativeId));
          if (!frame.final) continue;
          assert(sawLastRow, `snapshot missing final sample ${lastNativeId}`);
        } else if (frame.type === 'rows' && missed) {
          assert.equal(frame.generation, hello.generation);
          assert.equal(frame.from, held + 1, 'gap on resume');
          for (const row of frame.upserts) {
            assert.equal(row.seq, ++held);
            assert(row.event.sourceIds.includes('missed-' + ++rows), 'out-of-order resume');
          }
          assert.equal(held, frame.to);
          if (held < hello.headSeq) continue;
          assert.equal(rows, missed);
        } else if (frame.type === 'hello' && frame.mode === 'delta') {
          if (missed) continue;
        } else continue;
        return { hello: helloMs, done: performance.now() - started, frames, rows, rawKB: raw / 1024, wireKB: wire / 1024,
          generation: hello.generation, headSeq: hello.headSeq, mode: hello.mode };
      }
    }
    throw new Error('sync stream ended before the initial response was complete');
  } finally {
    response.destroy();
  }
}

const report = (label: string, samples: Array<Awaited<ReturnType<typeof open>>>) => {
  const last = samples.at(-1)!;
  console.log(`${label}: hello ${ms(median(samples.map(sample => sample.hello)))}, first frames done ${ms(median(samples.map(sample => sample.done)))} (median of ${samples.length}); mode ${last.mode}, ${last.frames} frames, ${last.rows} rows, ${last.rawKB.toFixed(0)}KB JSON, ${last.wireKB.toFixed(0)}KB gzip`);
};

const lastIndex = ENTRIES - 1;
const lastNativeId = lastIndex === 0 ? 'user' : `${['th', 'as', 'tool', 'tool'][lastIndex % 4]}${lastIndex}`;

function seed(store: Store) {
  const sessionId = store.createSession({ projectId: store.createProject(dir, 'bench').id, kind: 'native' }).id;
  const writer = JournalLaneWriter.open(store.journal, sessionId);
  let tick = 0, cursor = 0;
  const at = () => new Date(Date.UTC(2026, 9, 1) + ++tick * 1000).toISOString();
  const event = (nativeId: string, type: string, data: Record<string, unknown>): NativeWorkbenchEvent => ({ sequence: 0, sessionId, type, data, createdAt: at(), nativeId, nativeTurnId: 'turn-open' });
  const text = (value: string) => ({ content: { type: 'text', text: value } });
  const prose = (index: number) => `Step ${index}: ${'reading the code and deciding what to change next. '.repeat(4)}`;
  writer.turnStarted('turn-open', at());
  writer.commit({ events: [event('user', 'user_message_chunk', text('The long task'))], cursor: String(++cursor) });
  for (let offset = 1; offset < ENTRIES; offset += 500) {
    const events: NativeWorkbenchEvent[] = [];
    for (let index = offset; index < Math.min(ENTRIES, offset + 500); index += 1) {
      const kind = index % 4;
      if (kind === 0) events.push(event(`th${index}`, 'agent_thought_chunk', text(prose(index))));
      else if (kind === 1) events.push(event(`as${index}`, 'agent_message_chunk', text(prose(index))));
      else events.push(event(`tool${index}`, 'tool_call', { toolCallId: `call-${index}`, title: `Read file ${index}`, kind: 'read', status: 'completed', rawInput: { path: `src/file-${index}.ts` }, content: [{ type: 'content', content: { type: 'text', text: prose(index).repeat(3) } }] }));
    }
    writer.commit({ events, cursor: String(++cursor) });
  }
  return sessionId;
}

let app: Awaited<ReturnType<typeof boot>> | undefined;
try {
  const store = new Store(storageLayoutForStateDir(stateDir).control);
  let sessionId: string;
  try { sessionId = seed(store); } finally { store.close(); }

  // Opening a snapshot persists folded rows. Validate a closed copy to keep the timed lane cold.
  const checkDir = join(dir, 'preflight');
  cpSync(stateDir, checkDir, { recursive: true });
  app = await boot(checkDir);
  const journal = app.store.journal;
  const eventCount = journal.rowCount(sessionId);
  assert.equal(eventCount, ENTRIES + 1, 'journal sample count including the turn-start record');
  assert.equal(journal.range(sessionId, 1, 1)[0]?.nativeId, 'user', 'first journal sample');
  assert.equal(journal.range(sessionId, eventCount - 1, 1)[0]?.nativeId, lastNativeId, 'last journal sample');
  const checked = await open(app, sessionId);
  assert.equal(checked.mode, 'snapshot', 'preflight sync mode');
  await app.app.close();
  console.log(`validated: ${ENTRIES} sample events + 1 turn start; journal user … ${lastNativeId}; ${checked.rows} snapshot rows including ${lastNativeId}`);

  app = await boot();
  const cold = await open(app, sessionId);
  const warm = [];
  for (let run = 0; run < RUNS; run += 1) warm.push(await open(app, sessionId));
  const { generation, headSeq } = cold;
  const resumed = [];
  for (let run = 0; run < RUNS; run += 1) resumed.push(await open(app, sessionId, `?generation=${generation}&after=${headSeq}`));
  await app.app.close();

  app = await boot();
  const restarted = await open(app, sessionId, `?generation=${generation}&after=${headSeq}`);
  await app.app.close();

  // Resume also folds the open turn. Measure a fresh restart for the snapshot client.
  app = await boot();
  const reopened = await open(app, sessionId);
  await app.app.close();

  const missed = 100;
  const offline = new Store(storageLayoutForStateDir(stateDir).control);
  try {
    const writer = JournalLaneWriter.open(offline.journal, sessionId);
    writer.commit({ cursor: 'offline', events: Array.from({ length: missed }, (_, i) => ({
      sequence: 0, sessionId, type: 'tool_call', nativeId: 'missed-' + (i + 1), nativeTurnId: 'turn-open',
      createdAt: new Date(Date.UTC(2026, 9, 1) + (ENTRIES + i + 2) * 1000).toISOString(),
      data: { toolCallId: 'missed-' + (i + 1), title: 'Read file ' + i, kind: 'read', status: 'completed' },
    })) });
  } finally { offline.close(); }
  const catchups = [];
  for (let run = 0; run < RUNS; run++) {
    app = await boot();
    catchups.push(await open(app, sessionId, `?generation=${generation}&after=${headSeq}`, missed));
    await app.app.close();
  }
  report('cold open (lane never folded)', [cold]);
  report('warm open', warm);
  report('resume, client current', resumed);
  report('resume after a restart, client current', [restarted]);
  report(`resume after a restart, missed ${missed} entries`, catchups);
  report('open after a restart (open turn folded again)', [reopened]);
} finally {
  await app?.app.close();
  rmSync(dir, { recursive: true, force: true });
}
