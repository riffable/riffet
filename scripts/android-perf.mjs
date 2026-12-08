#!/usr/bin/env node
// Android performance checks (docs/guide/android-performance.md §3). Run against the benchmark build
// (`./gradlew :androidApp:assembleBenchmark`), never the debug build: debug code runs interpreted and
// is several times slower, so its numbers say nothing about what users see.
//
//   node scripts/android-perf.mjs seed <dir> [--server http://127.0.0.1:4399] [--sessions 1500]
//       Writes Claude Code transcripts that stress the app (a 260-turn session with diagrams, tables
//       and code; 700-line edits; 6,000-line outputs; screenshots; 1,500 short sessions over 4 git
//       projects, the size of a real list) under <dir>, then imports them into a server started with
//       CLAUDE_CONFIG_DIR=<dir>/claude RIFFET_ENV_KEEP=CLAUDE_CONFIG_DIR --no-auth. Nothing is sent to an agent.
//   node scripts/android-perf.mjs frames reset
//   node scripts/android-perf.mjs frames report [label]
//       Whole frames since `reset` (vsync to the GPU finishing, so main-thread stalls before the
//       frame and render-thread time count), with the main thread's share beside it. gfxinfo keeps
//       the last 120 frames; split longer scenarios.
//   node scripts/android-perf.mjs profile <seconds> [filter]
//       Samples the main thread with simpleperf while you drive the app, then prints the app's
//       frames by inclusive share. The benchmark build keeps real names for exactly this.
//
// RIFFET_PACKAGE overrides the package (default io.github.riffable.android.benchmark).
import { execFileSync } from 'node:child_process';
import { seed } from './perf-seed.mjs';

const app = process.env.RIFFET_PACKAGE ?? 'io.github.riffable.android.benchmark';
const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', maxBuffer: 64 << 20 });
const [command, ...rest] = process.argv.slice(2);

if (command === 'frames') frames(rest[0], rest[1]);
else if (command === 'profile') profile(Number(rest[0] ?? 8), rest[1]);
else if (command === 'seed') {
  const option = (name, fallback) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : fallback);
  await seed(rest[0], option('--server', 'http://127.0.0.1:4399'), { shortSessions: Number(option('--sessions', 1500)) });
}
else {
  console.error('usage: android-perf.mjs seed <dir> | frames reset|report [label] | profile <seconds> [filter]');
  process.exit(2);
}

function frames(action, label = '') {
  if (action === 'reset') { adb('shell', 'dumpsys', 'gfxinfo', app, 'reset'); return; }
  const out = adb('shell', 'dumpsys', 'gfxinfo', app, 'framestats');
  let header = null;
  const frames = [];
  for (const line of out.split('\n')) {
    if (line.startsWith('Flags,')) { header = line.split(','); continue; }
    if (!header || !/^\d/.test(line)) continue;
    const row = Object.fromEntries(line.split(',').map((value, index) => [header[index], Number(value)]));
    if (!row.IntendedVsync || !row.FrameCompleted) continue;
    frames.push({
      total: (row.FrameCompleted - row.IntendedVsync) / 1e6,
      main: (row.SyncQueued - row.HandleInputStart) / 1e6,
      late: row.FrameDeadline ? row.FrameCompleted > row.FrameDeadline : false,
    });
  }
  const at = (values, q) => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0; };
  const total = frames.map(frame => frame.total);
  const main = frames.map(frame => frame.main);
  const late = frames.filter(frame => frame.late).length;
  console.log(`${label} | frames ${frames.length} · whole p50 ${at(total, 0.5).toFixed(1)} · p99 ${at(total, 0.99).toFixed(1)} · max ${Math.max(0, ...total).toFixed(1)} ms · past deadline ${late}`);
  console.log(`${' '.repeat(label.length)} | main thread p50 ${at(main, 0.5).toFixed(1)} · p99 ${at(main, 0.99).toFixed(1)} · max ${Math.max(0, ...main).toFixed(1)} ms`);
}

function profile(seconds, filter = 'riffet\\.') {
  const pid = adb('shell', 'pidof', app).trim();
  if (!pid) throw new Error(`${app} is not running`);
  console.log(`Sampling the main thread for ${seconds}s — use the app now.`);
  adb('shell', `simpleperf record --app ${app} -t ${pid} -e cpu-clock -g -f 2000 --duration ${seconds} -o /data/local/tmp/riffet-perf.data`);
  const report = adb('shell', 'simpleperf report -i /data/local/tmp/riffet-perf.data --children --sort symbol --percent-limit 1');
  const pattern = new RegExp(`${filter}|Choreographer\\.doFrame`);
  for (const line of report.split('\n')) if (/^\s*[\d.]+%/.test(line) && pattern.test(line)) console.log(line.slice(0, 180));
}
