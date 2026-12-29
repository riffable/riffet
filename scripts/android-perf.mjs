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
//   node scripts/android-perf.mjs startup [runs=20] [--json]
//       Force-stops the selected package before each launch. A warm or missing run invalidates the series.
//   node scripts/android-perf.mjs resume [runs=20] [--json]
//       Open the target page first. Each sample goes Home for 3 s, then returns via the launcher.
//   node scripts/android-perf.mjs frames reset
//   node scripts/android-perf.mjs frames report [label] [--stdin] [--json]
//       Whole frames since `reset` (vsync to the GPU finishing, so main-thread stalls before the
//       frame and render-thread time count), with the main thread's share beside it. gfxinfo keeps
//       the last 120 frames; split longer scenarios.
//   node scripts/android-perf.mjs profile <seconds> [filter]
//       Samples the main thread with simpleperf while you drive the app, then prints the app's
//       frames by inclusive share. The benchmark build keeps real names for exactly this.
//   node scripts/android-perf.mjs bg-soak [seconds=60] [--grace 20] [--json]
//       Presses Home, waits out the background grace window, then measures dormant CPU ticks,
//       thread delta, and RSS/Swap via /proc (avoiding dumpsys meminfo IPC during the window).
//
// RIFFET_PACKAGE overrides the package (default io.github.riffable.android.benchmark).
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { seed } from './perf-seed.mjs';

const app = process.env.RIFFET_PACKAGE ?? 'io.github.riffable.android.benchmark';
const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', maxBuffer: 64 << 20 });
const [command, ...rest] = process.argv.slice(2);

if (command === 'frames') frames(rest[0], rest[1]?.startsWith('--') ? '' : rest[1]);
else if (command === 'startup' || command === 'resume') measureLaunch(command === 'resume');
else if (command === 'profile') profile(Number(rest[0] ?? 8), rest[1]);
else if (command === 'bg-soak') bgSoak();
else if (command === 'seed') {
  const option = (name, fallback) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : fallback);
  await seed(rest[0], option('--server', 'http://127.0.0.1:4399'), { shortSessions: Number(option('--sessions', 1500)) });
}
else {
  console.error('usage: android-perf.mjs seed <dir> | startup [runs] [--json] | resume [runs] [--json] | frames reset|report [label] [--stdin] [--json] | profile <seconds> [filter] | bg-soak [seconds] [--grace 20] [--json]');
  process.exit(2);
}

function measureLaunch(resume) {
  const args = rest.filter(arg => arg !== '--json');
  const runs = Number(args[0] ?? 20);
  if (args.length > 1 || !Number.isSafeInteger(runs) || runs < 1 || runs > 100) throw new Error('Expected 1–100 runs');
  if (!/^[a-zA-Z0-9_.]+$/.test(app)) throw new Error('Invalid package');
  const pid = resume ? adb('shell', 'pidof', app).trim() : null;
  if (resume && !/^[1-9]\d*$/.test(pid)) throw new Error(`Open the target page in ${app} before measuring resume`);
  const activity = `${app}/riffet.android.RiffetActivity`;
  const launch = resume
    ? 'input keyevent KEYCODE_HOME && sleep 3 && am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER'
    : `am force-stop ${app} && sleep 0.6 && log -t RiffetPerf`;
  const expected = resume ? 'HOT' : 'COLD';
  const samples = [];
  const fullyDrawnMs = [];
  for (let i = 0; i < runs; i++) {
    const marker = resume ? null : randomUUID();
    const start = marker ? `${launch} ${marker} && am start -W` : launch;
    const output = adb('shell', `${start} -n ${activity} && sleep 3`);
    const ms = Number(output.match(/^TotalTime:\s*(\d+)\s*$/m)?.[1]);
    const state = output.match(/^LaunchState:\s*(\w+)\s*$/m)?.[1];
    if (!/^Status:\s*ok\s*$/m.test(output) || state !== expected || !Number.isSafeInteger(ms) || ms <= 0) {
      throw new Error(`Run ${i + 1} expected a successful ${expected} launch with TotalTime, got ${state ?? 'unknown'} (${ms} ms)`);
    }
    if (resume && adb('shell', 'pidof', app).trim() !== pid) throw new Error(`Run ${i + 1} changed the app process`);
    samples.push(ms);
    if (marker) {
      const lines = adb('logcat', '-d', '-s', 'RiffetPerf:I', 'ActivityTaskManager:I').split('\n');
      const markerIndex = lines.findIndex(line => line.endsWith(marker));
      const prefix = `Fully drawn ${activity}: +`;
      const drawn = markerIndex < 0 ? undefined : lines.slice(markerIndex + 1).find(line => line.includes(prefix));
      const duration = /^(?=\d)(?:(\d+)s)?(?:(\d+)ms)?$/.exec(drawn?.split(prefix)[1]?.trim() ?? '');
      fullyDrawnMs.push(duration ? Number(duration[1] ?? 0) * 1000 + Number(duration[2] ?? 0) : null);
    }
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const median = (sorted[Math.floor((runs - 1) / 2)] + sorted[Math.floor(runs / 2)]) / 2;
  const p95 = sorted[Math.ceil(runs * 0.95) - 1];
  const max = sorted.at(-1);
  if (rest.includes('--json')) console.log(JSON.stringify({ package: app, [resume ? 'hotResumeMs' : 'coldStartMs']: samples, median, p95, max, ...(resume ? {} : { fullyDrawnMs }) }));
  else console.log(`${resume ? 'Hot resume' : 'Cold start'} TotalTime (ms): ${samples.join(' ')} · median ${median} · p95 ${p95} · max ${max}`);
}

function frames(action, label = '') {
  if (action === 'reset') { adb('shell', 'dumpsys', 'gfxinfo', app, 'reset'); return; }
  if (action !== 'report') throw new Error('frames requires reset or report');
  const out = rest.includes('--stdin') ? readFileSync(0, 'utf8') : adb('shell', 'dumpsys', 'gfxinfo', app, 'framestats');
  const intervals = [];
  let incomplete = 0;
  let skipped = 0;
  let header = null;
  const frames = [];
  for (const line of out.split('\n')) {
    if (line.startsWith('Flags,')) { header = line.split(','); continue; }
    if (line.startsWith('---PROFILEDATA---')) { header = null; continue; }
    if (!header || !/^\d+,/.test(line)) continue;
    const row = Object.fromEntries(line.split(',').map((value, index) => [header[index], Number(value)]));
    const valid = value => Number.isSafeInteger(value) && value > 0;
    // HWUI FrameInfoFlags::SkippedFrame. Completion fields can belong to an older frame.
    // Keep these in the incomplete count. Do not reject other nonzero flags.
    if (Number.isSafeInteger(row.Flags) && (row.Flags & 8) !== 0) {
      skipped++;
      incomplete++;
      continue;
    }
    if (!valid(row.IntendedVsync) || !valid(row.FrameCompleted) || row.FrameCompleted <= row.IntendedVsync) {
      incomplete++;
      continue;
    }
    if (valid(row.SyncQueued) && valid(row.HandleInputStart) && row.SyncQueued >= row.HandleInputStart) {
      intervals.push((row.SyncQueued - row.HandleInputStart) / 1e6);
    }
    frames.push({
      total: (row.FrameCompleted - row.IntendedVsync) / 1e6,
      late: valid(row.FrameDeadline) && row.FrameDeadline > row.IntendedVsync ? row.FrameCompleted > row.FrameDeadline : null,
    });
  }
  const stats = values => {
    if (!values.length) return null;
    values.sort((a, b) => a - b);
    const at = q => Number(values[Math.min(values.length - 1, Math.floor(values.length * q))].toFixed(2));
    return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
  };
  const deadlines = frames.filter(frame => frame.late != null);
  const late = deadlines.filter(frame => frame.late).length;
  const summary = {
    label, frames: frames.length, incomplete, skipped, deadlines: deadlines.length,
    missingDeadlines: frames.length - deadlines.length,
    late: deadlines.length ? late : null,
    latePercent: deadlines.length && deadlines.length === frames.length && !incomplete
      ? Number((100 * late / deadlines.length).toFixed(2)) : null,
    wholeMs: stats(frames.map(frame => frame.total)), mainMs: stats(intervals),
  };
  if (rest.includes('--json')) console.log(JSON.stringify(summary));
  else {
    const format = stats => stats ? Object.entries(stats).map(([key, ms]) => key + ' ' + ms).join(' · ') + ' ms' : 'unavailable';
    console.log(`${label} | frames ${summary.frames} · incomplete ${incomplete} (skipped ${skipped}) · whole ${format(summary.wholeMs)}`);
    console.log(`main thread ${format(summary.mainMs)} · past deadline ${summary.late ?? 'unknown'}/${summary.deadlines} · missing ${summary.missingDeadlines} · late ${summary.latePercent == null ? 'unknown' : summary.latePercent + '%'}`);
  }
  // Missing deadlines are common on older APIs. Report timings, never claim a zero miss rate.
  if (!frames.length) process.exitCode = 2;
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

function bgSoak() {
  const option = (name, fallback) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : fallback);
  const positional = rest.filter((arg, i) => !arg.startsWith('--') && rest[i - 1] !== '--grace');
  const seconds = Number(positional[0] ?? 60);
  const grace = Number(option('--grace', 20));
  if (!Number.isFinite(seconds) || seconds < 5 || !Number.isFinite(grace) || grace < 0) {
    throw new Error('Expected positive seconds (>=5) and non-negative --grace');
  }
  const pid = adb('shell', 'pidof', app).trim();
  if (!/^[1-9]\d*$/.test(pid)) throw new Error(`Open ${app} before measuring bg-soak`);
  const readProc = () => {
    const out = adb('shell', `cat /proc/${pid}/stat && echo "---" && grep -E '^(Threads|VmRSS|VmSwap):' /proc/${pid}/status && echo "---" && cat /proc/${pid}/oom_score_adj`);
    const [statPart, statusPart, oomPart] = out.split('---');
    const fields = statPart.slice(statPart.lastIndexOf(') ') + 2).trim().split(/\s+/);
    const utime = Number(fields[11]);
    const stime = Number(fields[12]);
    const parseKb = (key) => Number(statusPart.match(new RegExp(`^${key}:\\s*(\\d+)`, 'm'))?.[1] ?? 0);
    return {
      cpuTicks: utime + stime,
      threads: Number(statusPart.match(/^Threads:\s*(\d+)/m)?.[1] ?? 0),
      rssKb: parseKb('VmRSS'),
      swapKb: parseKb('VmSwap'),
      oomAdj: Number(oomPart.trim()),
    };
  };
  adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
  if (grace > 0) execFileSync('sleep', [String(grace)]);
  const start = readProc();
  execFileSync('sleep', [String(seconds)]);
  const pidEnd = adb('shell', 'pidof', app).trim();
  if (pidEnd !== pid) throw new Error(`Process ${pid} changed or exited during bg-soak (now ${pidEnd || 'stopped'})`);
  const end = readProc();
  const fgs = adb('shell', 'dumpsys', 'activity', 'services', app).includes('isForeground=true');
  const summary = {
    package: app,
    pid: Number(pid),
    graceSeconds: grace,
    soakSeconds: seconds,
    cpuTicksDelta: end.cpuTicks - start.cpuTicks,
    cpuMsApprox: (end.cpuTicks - start.cpuTicks) * 10,
    threadsStart: start.threads,
    threadsEnd: end.threads,
    threadsDelta: end.threads - start.threads,
    rssDeltaKb: end.rssKb - start.rssKb,
    swapDeltaKb: end.swapKb - start.swapKb,
    oomAdjEnd: end.oomAdj,
    foregroundServiceActive: fgs,
  };
  if (rest.includes('--json')) console.log(JSON.stringify(summary));
  else {
    console.log(
      `bg-soak (${seconds}s after ${grace}s grace) | cpu ~${summary.cpuMsApprox} ms (${summary.cpuTicksDelta} ticks) · ` +
      `threads ${summary.threadsStart}->${summary.threadsEnd} (${summary.threadsDelta >= 0 ? '+' : ''}${summary.threadsDelta}) · ` +
      `rssDelta ${summary.rssDeltaKb} kB · swapDelta ${summary.swapDeltaKb} kB · oom_adj ${summary.oomAdjEnd} · fgs ${summary.foregroundServiceActive}`,
    );
  }
}
