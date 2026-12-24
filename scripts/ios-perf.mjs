#!/usr/bin/env node
// iPhone performance checks (docs/guide/ios-performance.md §3), on a simulator running a Debug build.
// Nothing here goes through XCTest: once XCTest attaches to the app, accessibility automation stays on
// and adds its own work to every frame (about 40 ms per frame on a long transcript), so frames are
// measured with the app's own monitors instead.
//
//   node scripts/ios-perf.mjs seed <dir> [--server http://127.0.0.1:4399] [--sessions 44]
//       The same stress data as Android (scripts/perf-seed.mjs).
//   node scripts/ios-perf.mjs launch [--open <session-id>] [--stall-ms 17]
//       Relaunches the app, logging every main-thread stall over --stall-ms (StallMonitor), and opens
//       the session when given (PerfProbe, Debug builds only).
//   node scripts/ios-perf.mjs open <session-id> [seconds]
//       Opens the session in the running app (PerfProbe), reporting opening shifts and stalls (default 6 seconds).
//   node scripts/ios-perf.mjs type [count,interval-ms]
//       Types into the composer on screen (default 150 characters, one per 60 ms) and prints the stalls.
//   node scripts/ios-perf.mjs history
//       Reads the open conversation's older history until it stops growing (PerfProbe), so a following
//       `scroll` crosses rows that were never on screen; prints the pages read and the stalls meanwhile.
//   node scripts/ios-perf.mjs idle [seconds,settle-ms]
//       Waits for initial animations to settle, then measures idle process CPU and stalls (default 5,3500).
//   node scripts/ios-perf.mjs tabs [count,interval-ms]
//       Warms and cycles across the 4 root tabs (default 12,350) and prints stalls.
//   node scripts/ios-perf.mjs panel [cycles,open-ms,close-ms]
//       Opens and closes the new-session model panel (default 3,500,350) and prints stalls.
//   node scripts/ios-perf.mjs stalls <seconds>
//       Collects the stalls logged while you drive the app, then prints their count, sum and largest.
//   node scripts/ios-perf.mjs scroll <speed,distance,cycles>...
//       Scrolls the page on screen at a constant speed (points per second), towards the top and back,
//       and prints frame pacing and the stalls during it.
//   node scripts/ios-perf.mjs sample <seconds> [filter]
//       Samples the main thread with `sample`, then prints the app's frames by inclusive time.
//   node scripts/ios-perf.mjs stream <dir> [calls] [every-ms]
//       Appends calls to the seeded long turn (`长回合（进行中）`, default 40, one per 500 ms): a turn still working,
//       whose open process the page plans in full on every update.
//   node scripts/ios-perf.mjs trace <seconds> [filter] [--dsym <Riffet.app.dSYM>]
//       On a connected iPhone (RIFFET_DEVICE_ID, default the first one `xctrace` lists): attaches Time Profiler
//       to the Riffet already running there — any development-signed build, Release included, no XCTest — then
//       prints the main thread's busy time, the app's frames by inclusive time, and the bursts of `filter`.
//       Export crashes on a build whose dSYM it cannot find by itself; pass the one from that build.
//
// RIFFET_SIMULATOR_ID picks the simulator (default: the booted one).
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendTools, seed } from './perf-seed.mjs';

const bundle = 'io.github.riffable.iphone';
const device = process.env.RIFFET_SIMULATOR_ID ?? 'booted';
const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });
const predicate = `subsystem == "${bundle}" AND category == "perf"`;
const [command, ...rest] = process.argv.slice(2);
const option = (name, fallback) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : fallback);

if (command === 'seed') await seed(rest[0], option('--server', 'http://127.0.0.1:4399'), { shortSessions: Number(option('--sessions', '44')) });
else if (command === 'launch') launch();
else if (command === 'open') await open(rest[0], Number(rest[1] ?? 6));
else if (command === 'type') await type(rest[0] ?? '150,60');
else if (command === 'history') await history();
else if (command === 'idle') await idle(rest[0] ?? '5,3500');
else if (command === 'tabs') await tabs(rest[0] ?? '12,350');
else if (command === 'panel') await panel(rest[0] ?? '3,500,350');
else if (command === 'stalls') report(await collect(Number(rest[0] ?? 5) * 1000), 'stalls');
else if (command === 'scroll') for (const spec of rest) await scroll(spec);
else if (command === 'sample') sample(Number(rest[0] ?? 5), rest[1]);
else if (command === 'stream') await stream(rest[0], Number(rest[1] ?? 40), Number(rest[2] ?? 500));
else if (command === 'trace') trace(Number(rest[0] ?? 20), rest[1]?.startsWith('--') ? undefined : rest[1]);
else {
  console.error('usage: ios-perf.mjs seed <dir> [--sessions n] | launch [--open <id>] [--stall-ms n] | open <id> [s] | type [n,ms] | history | idle [s,settleMs] | tabs [n,ms] | panel [n,openMs,closeMs] | stalls <s> | scroll <speed,distance,cycles>... | sample <s> [filter] | stream <dir> [calls] [ms] | trace <s> [filter]');
  process.exit(2);
}

function launch() {
  try { simctl('terminate', device, bundle); } catch {}
  const args = ['-riffet.perf.stallMs', option('--stall-ms', '17')];
  const open = option('--open');
  if (open) args.push('-riffet.perf.open', `riffet://session?id=${open}`);
  simctl('launch', device, bundle, ...args);
}

async function open(id, seconds) {
  simctl('spawn', device, 'defaults', 'write', bundle, 'riffet.perf.open', `riffet://session?id=${id}`);
  const lines = collect(seconds * 1000);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  simctl('spawn', device, 'notifyutil', '-p', `${bundle}.perf.open`);
  const seen = await lines;
  const startAt = seen.findLastIndex((line) => line.includes(' opening start'));
  const result = startAt < 0 ? undefined : seen.slice(startAt + 1).find((line) => line.includes(' opening samples='));
  console.log(result?.replace(/.* opening /, 'opening ') ?? 'opening: no measurement (open a fresh page and allow 2 seconds after it appears)');
  report(seen, `open ${id}`);
}

async function type(spec) {
  simctl('spawn', device, 'defaults', 'write', bundle, 'riffet.perf.type', spec);
  const lines = collect(120_000, / typed \d+ characters/);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  simctl('spawn', device, 'notifyutil', '-p', `${bundle}.perf.type`);
  const seen = await lines;
  console.log(seen.find((line) => / typed /.test(line))?.replace(/.* typed /, 'typed ') ?? 'no result (is the composer on screen?)');
  report(seen, '  stalls');
}

async function history() {
  const lines = collect(300_000, / history (pages=|: no)/);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  simctl('spawn', device, 'notifyutil', '-p', `${bundle}.perf.history`);
  const seen = await lines;
  console.log(seen.find((line) => / history /.test(line))?.replace(/.* history/, 'history') ?? 'no result');
  report(seen, '  stalls');
}

async function idle(spec) {
  simctl('spawn', device, 'defaults', 'write', bundle, 'riffet.perf.idle', spec);
  const lines = collect(60_000, / idle seconds=/);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  simctl('spawn', device, 'notifyutil', '-p', `${bundle}.perf.idle`);
  const seen = await lines;
  const startAt = seen.findIndex((line) => / idle start /.test(line));
  console.log(seen.find((line) => / idle seconds=/.test(line))?.replace(/.* idle /, 'idle ') ?? 'no result');
  report(startAt >= 0 ? seen.slice(startAt) : seen, '  stalls');
}

async function tabs(spec) {
  simctl('spawn', device, 'defaults', 'write', bundle, 'riffet.perf.tabs', spec);
  const lines = collect(60_000, / tabs done /);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  simctl('spawn', device, 'notifyutil', '-p', `${bundle}.perf.tabs`);
  const seen = await lines;
  const startAt = seen.findIndex((line) => / tabs start /.test(line));
  console.log(seen.find((line) => / tabs done /.test(line))?.replace(/.* tabs done /, 'tabs ') ?? 'no result');
  report(startAt >= 0 ? seen.slice(startAt) : seen, '  stalls');
}

async function panel(spec) {
  simctl('spawn', device, 'defaults', 'write', bundle, 'riffet.perf.panel', spec);
  const lines = collect(60_000, / panel done /);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  simctl('spawn', device, 'notifyutil', '-p', `${bundle}.perf.panel`);
  const seen = await lines;
  const startAt = seen.findIndex((line) => / panel start /.test(line));
  console.log(seen.find((line) => / panel done /.test(line))?.replace(/.* panel done /, 'panel ') ?? 'no result');
  report(startAt >= 0 ? seen.slice(startAt) : seen, '  stalls');
}

/** The perf log lines for `ms`, or until `until` matches one of them. */
function collect(ms, until) {
  return new Promise((resolve) => {
    const lines = [];
    const stream = spawn('xcrun', ['simctl', 'spawn', device, 'log', 'stream', '--level', 'info', '--style', 'compact', '--predicate', predicate]);
    const done = () => { clearTimeout(timer); stream.kill(); resolve(lines); };
    const timer = setTimeout(done, ms);
    let buffered = '';
    stream.stdout.on('data', (chunk) => {
      buffered += chunk;
      const parts = buffered.split('\n');
      buffered = parts.pop();
      for (const line of parts) {
        lines.push(line);
        if (until && until.test(line)) done();
      }
    });
  });
}

function report(lines, label) {
  const stalls = lines.map((line) => /stall (\d+) ms/.exec(line)?.[1]).filter(Boolean).map(Number).sort((a, b) => a - b);
  const sum = stalls.reduce((a, b) => a + b, 0);
  console.log(stalls.length
    ? `${label}: ${stalls.length} stalls, ${sum} ms in all, largest ${stalls.at(-1)} ms  [${stalls.join(' ')}]`
    : `${label}: no stalls over the threshold`);
}

async function scroll(spec) {
  simctl('spawn', device, 'defaults', 'write', bundle, 'riffet.perf.scroll', spec);
  const lines = collect(120_000, / scroll .*frames=/);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  simctl('spawn', device, 'notifyutil', '-p', `${bundle}.perf.scroll`);
  const seen = await lines;
  const result = seen.find((line) => / scroll .*frames=/.test(line))?.replace(/.* scroll /, '') ?? 'no result (is a scrollable page on screen?)';
  console.log(`scroll ${spec}: ${result}`);
  report(seen, '  stalls');
}

function sample(seconds, filter) {
  const pid = execFileSync('pgrep', ['-f', 'Riffet.app/Riffet'], { encoding: 'utf8' }).trim().split('\n')[0];
  const file = join(mkdtempSync(join(tmpdir(), 'riffet-sample-')), 'main.txt');
  execFileSync('sample', [pid, String(seconds), '1', '-mayDie', '-file', file], { stdio: 'ignore' });
  const lines = readFileSync(file, 'utf8').split('\n');
  const start = lines.findIndex((line) => /Thread_\d+.*(Main Thread|com\.apple\.main-thread)/.test(line));
  const totals = new Map();
  for (const line of lines.slice(start + 1)) {
    if (/^\s{4}\d+ Thread_/.test(line)) break;
    const match = /^[\s+!:|]*(\d+)\s+(.*?)\s+\(in ([^)]+)\)/.exec(line);
    if (!match || !match[3].startsWith('Riffet')) continue;
    const name = match[2].replace(/\s+\+ \d+.*$/, '');
    if (filter && !name.includes(filter)) continue;
    totals.set(name, (totals.get(name) ?? 0) + Number(match[1]));
  }
  console.log(`main thread, ${seconds} s, samples in the app's own code (1 sample = 1 ms):`);
  for (const [name, count] of [...totals].sort((a, b) => b[1] - a[1]).slice(2, 32)) console.log(`${String(count).padStart(6)}  ${name.slice(0, 150)}`);
}

async function stream(dir, calls, everyMs) {
  const manifest = JSON.parse(readFileSync(join(dir, 'seed.json'), 'utf8'));
  const session = manifest.sessions.find((s) => s.title.startsWith('长回合'));
  if (!session) throw new Error('no long turn in this seed: seed again');
  await appendTools(session, calls, everyMs);
  session.calls = (session.calls ?? 0) + calls;
  writeFileSync(join(dir, 'seed.json'), JSON.stringify(manifest, null, 2));
}

function trace(seconds, filter) {
  const xctrace = (...args) => execFileSync('xcrun', ['xctrace', ...args], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
  const target = process.env.RIFFET_DEVICE_ID
    ?? /== Devices ==\n[^\n]*\n.*?\(([0-9A-F-]{20,})\)/s.exec(xctrace('list', 'devices'))?.[1];
  if (!target) throw new Error('no device: connect and unlock the iPhone, or set RIFFET_DEVICE_ID');
  const dir = mkdtempSync(join(tmpdir(), 'riffet-trace-'));
  let input = join(dir, 'main.trace');
  let xml;
  try {
    xctrace('record', '--template', 'Time Profiler', '--device', target, '--attach', 'Riffet', '--time-limit', `${seconds}s`, '--output', input);
    const dsym = option('--dsym');
    if (dsym) {
      xctrace('symbolicate', '--input', input, '--output', join(dir, 'symbolicated.trace'), '--dsym', dsym);
      input = join(dir, 'symbolicated.trace');
    }
    // `xctrace export` crashes now and then on the same recording; a second try usually reads it.
    for (let attempt = 1; !xml; attempt++) {
      try {
        xml = xctrace('export', '--input', input, '--xpath', '/trace-toc/run[@number="1"]/data/table[@schema="time-profile"]');
      } catch (error) {
        if (attempt === 3) throw error;
      }
    }
  } catch (error) {
    console.error(`trace failed (${error.signal ?? error.status}); if the export keeps crashing, pass --dsym <the installed build's Riffet.app.dSYM>`);
    process.exit(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // Rows name a thread and a backtrace, each written once with an id and referred to afterwards.
  const threads = new Map(), frames = new Map(), stacks = new Map();
  const samples = [];
  for (const row of xml.split('<row>').slice(1)) {
    const time = Number(/<sample-time[^>]*>(\d+)</.exec(row)?.[1]);
    const thread = /<thread id="(\d+)" fmt="([^"]*)"/.exec(row);
    if (thread) threads.set(thread[1], thread[2]);
    const threadName = thread?.[2] ?? threads.get(/<thread ref="(\d+)"/.exec(row)?.[1]);
    for (const [, id, name] of row.matchAll(/<frame id="(\d+)" name="([^"]*)"/g)) frames.set(id, name);
    const stack = /<backtrace id="(\d+)"[^>]*>(.*?)<\/backtrace>/s.exec(row);
    if (stack) stacks.set(stack[1], [...stack[2].matchAll(/<frame (?:id|ref)="(\d+)"/g)].map((m) => m[1]));
    const ids = stack ? stacks.get(stack[1]) : stacks.get(/<backtrace ref="(\d+)"/.exec(row)?.[1]);
    if (threadName?.startsWith('Main Thread') && ids) samples.push({ time, names: [...new Set(ids.map((id) => frames.get(id) ?? '?'))] });
  }
  const totals = new Map();
  for (const { names } of samples) for (const name of names) totals.set(name, (totals.get(name) ?? 0) + 1);
  console.log(`main thread busy ${samples.length} ms of ${seconds} s (1 sample = 1 ms); app frames by inclusive time:`);
  const own = [...totals].filter(([name]) => !/^(0x|kotlin::|AG::|_?CF|__|start$|main$|UIApplicationMain|GSEvent)/.test(name));
  for (const [name, count] of own.sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log(`${String(count).padStart(6)}  ${name.replaceAll('&gt;', '>').replaceAll('&lt;', '<').slice(0, 150)}`);
  if (!filter) return;
  // A gap over 5 ms ends one stretch of work.
  const bursts = [];
  for (const { time } of samples.filter(({ names }) => names.some((name) => name.includes(filter))).sort((a, b) => a.time - b.time)) {
    const last = bursts.at(-1);
    if (last && time - last.end < 5e6) { last.end = time; last.ms += 1; } else bursts.push({ start: time, end: time, ms: 1 });
  }
  const sizes = bursts.map((b) => b.ms).sort((a, b) => a - b);
  console.log(`\n${filter}: ${bursts.length} bursts, ${sizes.reduce((a, b) => a + b, 0)} ms in all, largest ${sizes.at(-1) ?? 0} ms  [${sizes.join(' ')}]`);
}
