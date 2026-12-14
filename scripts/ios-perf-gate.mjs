#!/usr/bin/env node
// One-command iOS performance gate (counterpart to scripts/android-perf-gate.mjs).
//
// Simulator mode (default, Debug build with PerfProbe + StallMonitor):
//   Gate 1  Idle 0 Hz & CPU         (5s settled idle window: cpuPct <= 2.0%, 0 stalls > 17ms)
//   Gate 2  Steady 12x 4-Tab Switch (12 rapid tab switches after warm-up: max stall <= budget)
//   Gate 3  Model Panel Open/Close  (3 open/close cycles on New Session: max stall <= budget)
//   Gate 4  KMP Bridge Scaling      (RiffetTests/KmpBridgeScalingTests: 5,000-entry O(1) lookup + AppPreferences isolation)
//
// Device mode (--mode device, any dev-signed Release/Debug build on a connected iPhone via xctrace):
//   Gate 1  Device Idle Main Busy   (main-thread busy % <= budget during Time Profiler capture)
//   Gate 2  Zero Known Regressions  (0 samples in Dictionary._unconditionallyBridgeFromObjectiveC or RB::SurfacePool::alloc)
//
// Usage:
//   node scripts/ios-perf-gate.mjs [options]
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, '..');
const IOS_DIR = join(ROOT_DIR, 'apps/mobile/iosApp');
const BUNDLE = 'io.github.riffable.iphone';

const USAGE = `Usage: node scripts/ios-perf-gate.mjs [options]

One-command iOS performance gate with hard PASS/FAIL assertions.

Options:
  --mode <simulator|device>   Target mode (default: simulator)
  --simulator <udid>          Simulator UDID or "booted" (default: RIFFET_SIMULATOR_ID or booted)
  --device <udid>             Physical iPhone UDID for --mode device (default: RIFFET_DEVICE_ID or first attached)
  --derived-data <path>       DerivedData path for Gate 4 XCTest (default: /tmp/riffet-ios-gate-dd)
  --stall-ms <ms>             StallMonitor log threshold on simulator launch (default: 17)
  --idle-seconds <s >         Idle measurement window in seconds (default: 5)
  --idle-settle-ms <ms>       Wait before idle sampling so initial settle finishes (default: 3500)
  --max-idle-cpu-pct <pct>    Gate 1 max idle CPU % (default: 2.0)
  --max-idle-stalls <n>       Gate 1 max >stall-ms stalls while idle (default: 0)
  --max-tab-stall-ms <ms>     Gate 2 max single stall during 12x tab switch (default: 100)
  --max-panel-stall-ms <ms>   Gate 3 max single stall during model panel cycles (default: 120)
  --device-seconds <s>        Device Time Profiler duration for --mode device (default: 10)
  --max-device-busy-pct <pct> Device Gate 1 max main-thread busy % (default: 5.0)
  --dsym <path>               Optional dSYM path for --mode device xctrace symbolication
  --no-relaunch               Do not relaunch the simulator app before running gates
  --skip-unit                 Skip Gate 4 (RiffetTests/KmpBridgeScalingTests)
  --json                      Print machine-readable JSON report to stdout
  -h, --help                  Show this help message`;

function parseArgs(argv) {
  const opts = {
    mode: 'simulator',
    simulator: process.env.RIFFET_SIMULATOR_ID ?? 'booted',
    device: process.env.RIFFET_DEVICE_ID ?? null,
    derivedData: '/tmp/riffet-ios-gate-dd',
    stallMs: 17,
    idleSeconds: 5,
    idleSettleMs: 3500,
    maxIdleCpuPct: 2.0,
    maxIdleStalls: 0,
    maxTabStallMs: 100,
    maxPanelStallMs: 120,
    deviceSeconds: 10,
    maxDeviceBusyPct: 5.0,
    dsym: null,
    relaunch: true,
    skipUnit: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '-h' || raw === '--help') { opts.help = true; continue; }
    if (raw === '--no-relaunch') { opts.relaunch = false; continue; }
    if (raw === '--skip-unit') { opts.skipUnit = true; continue; }
    if (raw === '--json') { opts.json = true; continue; }

    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const nextValue = () => {
      if (eq >= 0) return raw.slice(eq + 1);
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      return argv[++i];
    };

    switch (flag) {
      case '--mode': opts.mode = nextValue(); break;
      case '--simulator': opts.simulator = nextValue(); break;
      case '--device': opts.device = nextValue(); break;
      case '--derived-data': opts.derivedData = nextValue(); break;
      case '--stall-ms': opts.stallMs = Number(nextValue()); break;
      case '--idle-seconds': opts.idleSeconds = Number(nextValue()); break;
      case '--idle-settle-ms': opts.idleSettleMs = Number(nextValue()); break;
      case '--max-idle-cpu-pct': opts.maxIdleCpuPct = Number(nextValue()); break;
      case '--max-idle-stalls': opts.maxIdleStalls = Number(nextValue()); break;
      case '--max-tab-stall-ms': opts.maxTabStallMs = Number(nextValue()); break;
      case '--max-panel-stall-ms': opts.maxPanelStallMs = Number(nextValue()); break;
      case '--device-seconds': opts.deviceSeconds = Number(nextValue()); break;
      case '--max-device-busy-pct': opts.maxDeviceBusyPct = Number(nextValue()); break;
      case '--dsym': opts.dsym = nextValue(); break;
      default: throw new Error(`Unknown option: ${raw}`);
    }
  }

  if (opts.help) return opts;
  if (!['simulator', 'device'].includes(opts.mode)) {
    throw new Error(`--mode must be simulator or device, got ${opts.mode}`);
  }
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const simctl = (sim, ...args) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });

function resolveBootedSimulator(requested) {
  const json = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'devices', 'booted', '-j'], { encoding: 'utf8' }));
  const booted = Object.values(json.devices ?? {}).flat().filter((d) => d.state === 'Booted');
  if (requested === 'booted') {
    if (!booted.length) throw new Error('No booted iOS simulator found. Boot one or pass --simulator <udid>.');
    return booted[0];
  }
  const match = booted.find((d) => d.udid === requested || d.name === requested);
  if (!match) throw new Error(`Simulator ${requested} is not booted.`);
  return match;
}

function collectPerfLog(simId, ms, until) {
  const predicate = `subsystem == "${BUNDLE}" AND category == "perf"`;
  return new Promise((resolvePromise) => {
    const lines = [];
    const stream = spawn('xcrun', ['simctl', 'spawn', simId, 'log', 'stream', '--level', 'info', '--style', 'compact', '--predicate', predicate]);
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.kill();
      resolvePromise(lines);
    };
    const timer = setTimeout(done, ms);
    let buffered = '';
    stream.stdout.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      const parts = buffered.split('\n');
      buffered = parts.pop() ?? '';
      for (const line of parts) {
        lines.push(line);
        if (until && until.test(line)) done();
      }
    });
  });
}

function parseStalls(lines) {
  const stalls = lines
    .map((line) => /stall (\d+) ms/.exec(line)?.[1])
    .filter(Boolean)
    .map(Number)
    .sort((a, b) => a - b);
  return {
    count: stalls.length,
    sumMs: stalls.reduce((a, b) => a + b, 0),
    maxMs: stalls.at(-1) ?? 0,
    samplesMs: stalls,
  };
}

async function runSimGate1Idle(simId, opts, log) {
  log(`\n[Gate 1] Idle 0 Hz & CPU (${opts.idleSeconds}s after ${opts.idleSettleMs}ms settle, budget cpuPct <= ${opts.maxIdleCpuPct}%, stalls <= ${opts.maxIdleStalls})...`);
  const spec = `${opts.idleSeconds},${opts.idleSettleMs}`;
  simctl(simId, 'spawn', simId, 'defaults', 'write', BUNDLE, 'riffet.perf.idle', spec);
  const timeoutMs = (opts.idleSeconds * 1000) + opts.idleSettleMs + 15_000;
  const promise = collectPerfLog(simId, timeoutMs, / idle seconds=/);
  await sleep(1000);
  simctl(simId, 'spawn', simId, 'notifyutil', '-p', `${BUNDLE}.perf.idle`);
  const seen = await promise;
  const startAt = seen.findIndex((line) => / idle start /.test(line));
  const metricLine = seen.find((line) => / idle seconds=/.test(line));
  const match = metricLine ? /idle seconds=([\d.]+) cpuMs=(\d+) cpuPct=([\d.]+)/.exec(metricLine) : null;
  const stalls = parseStalls(startAt >= 0 ? seen.slice(startAt) : seen);
  const cpuMs = match ? Number(match[2]) : null;
  const cpuPct = match ? Number(match[3]) : null;
  const passed = cpuPct != null && cpuPct <= opts.maxIdleCpuPct && stalls.count <= opts.maxIdleStalls;

  return {
    id: 'gate1-idle-0hz',
    name: 'Idle 0 Hz & CPU',
    status: passed ? 'PASS' : 'FAIL',
    metrics: { seconds: match ? Number(match[1]) : null, cpuMs, cpuPct, stalls },
    thresholds: { maxIdleCpuPct: opts.maxIdleCpuPct, maxIdleStalls: opts.maxIdleStalls },
    summary: match
      ? `cpuPct=${cpuPct}% (<=${opts.maxIdleCpuPct}%), cpuMs=${cpuMs}ms, stalls=${stalls.count} (<=${opts.maxIdleStalls})`
      : 'no idle metric received (is Debug build running on simulator?)',
  };
}

async function runSimGate2Tabs(simId, opts, log) {
  log(`\n[Gate 2] Steady-State 12x Rapid 4-Tab Switch (maxStall <= ${opts.maxTabStallMs}ms)...`);
  simctl(simId, 'spawn', simId, 'defaults', 'write', BUNDLE, 'riffet.perf.tabs', '12,350');
  const promise = collectPerfLog(simId, 45_000, / tabs done /);
  await sleep(1000);
  simctl(simId, 'spawn', simId, 'notifyutil', '-p', `${BUNDLE}.perf.tabs`);
  const seen = await promise;
  const startAt = seen.findIndex((line) => / tabs start /.test(line));
  const metricLine = seen.find((line) => / tabs done /.test(line));
  const match = metricLine ? /tabs done count=(\d+) p95Ms=(\d+) maxMs=(\d+)/.exec(metricLine) : null;
  const stalls = parseStalls(startAt >= 0 ? seen.slice(startAt) : seen);
  const passed = Boolean(match) && stalls.maxMs <= opts.maxTabStallMs;

  return {
    id: 'gate2-steady-tabs',
    name: 'Steady 12x 4-Tab Switch',
    status: passed ? 'PASS' : 'FAIL',
    metrics: {
      count: match ? Number(match[1]) : 0,
      yieldP95Ms: match ? Number(match[2]) : null,
      yieldMaxMs: match ? Number(match[3]) : null,
      stalls,
    },
    thresholds: { maxTabStallMs: opts.maxTabStallMs },
    summary: match
      ? `switches=${match[1]}, maxStall=${stalls.maxMs}ms (<=${opts.maxTabStallMs}ms), stalls=${stalls.count} (sum=${stalls.sumMs}ms)`
      : 'no tabs metric received',
  };
}

async function runSimGate3Panel(simId, opts, log) {
  log(`\n[Gate 3] New Session Model Panel Open/Close 3x (maxStall <= ${opts.maxPanelStallMs}ms)...`);
  simctl(simId, 'spawn', simId, 'defaults', 'write', BUNDLE, 'riffet.perf.panel', '3,500,350');
  const promise = collectPerfLog(simId, 45_000, / panel done /);
  await sleep(1000);
  simctl(simId, 'spawn', simId, 'notifyutil', '-p', `${BUNDLE}.perf.panel`);
  const seen = await promise;
  const startAt = seen.findIndex((line) => / panel start /.test(line));
  const metricLine = seen.find((line) => / panel done /.test(line));
  const match = metricLine ? /panel done cycles=(\d+) p95Ms=(\d+) maxMs=(\d+)/.exec(metricLine) : null;
  const stalls = parseStalls(startAt >= 0 ? seen.slice(startAt) : seen);
  const passed = Boolean(match) && stalls.maxMs <= opts.maxPanelStallMs;

  return {
    id: 'gate3-model-panel',
    name: 'Model Panel Open/Close 3x',
    status: passed ? 'PASS' : 'FAIL',
    metrics: {
      cycles: match ? Number(match[1]) : 0,
      yieldP95Ms: match ? Number(match[2]) : null,
      yieldMaxMs: match ? Number(match[3]) : null,
      stalls,
    },
    thresholds: { maxPanelStallMs: opts.maxPanelStallMs },
    summary: match
      ? `cycles=${match[1]}, maxStall=${stalls.maxMs}ms (<=${opts.maxPanelStallMs}ms), stalls=${stalls.count} (sum=${stalls.sumMs}ms)`
      : 'no panel metric received',
  };
}

function runSimGate4Unit(simId, opts, log) {
  if (opts.skipUnit) {
    return {
      id: 'gate4-kmp-bridge-tests',
      name: 'KMP Bridge & Prefs Contract',
      status: 'SKIP',
      metrics: null,
      thresholds: null,
      summary: 'skipped (--skip-unit)',
    };
  }
  log('\n[Gate 4] KMP Bridge Scaling & AppPreferences Isolation (RiffetTests/KmpBridgeScalingTests)...');
  const started = Date.now();
  try {
    execFileSync(
      'xcodebuild',
      [
        '-project', join(IOS_DIR, 'Riffet.xcodeproj'),
        '-scheme', 'Riffet',
        '-configuration', 'Debug',
        '-destination', `platform=iOS Simulator,id=${simId}`,
        '-derivedDataPath', opts.derivedData,
        '-only-testing:RiffetTests/KmpBridgeScalingTests',
        'CODE_SIGNING_ALLOWED=YES',
        'CODE_SIGN_IDENTITY=-',
        '-skipPackagePluginValidation',
        '-skipMacroValidation',
        'test',
      ],
      { cwd: IOS_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 },
    );
    const ms = Date.now() - started;
    return {
      id: 'gate4-kmp-bridge-tests',
      name: 'KMP Bridge & Prefs Contract',
      status: 'PASS',
      metrics: { durationMs: ms },
      thresholds: { exitCode: 0 },
      summary: `KmpBridgeScalingTests passed in ${(ms / 1000).toFixed(1)}s`,
    };
  } catch (err) {
    const tail = `${err.stdout ?? ''}\n${err.stderr ?? ''}`.split('\n').filter((l) => /error:|failed|XCTAssert/i.test(l)).slice(-4).join(' | ');
    return {
      id: 'gate4-kmp-bridge-tests',
      name: 'KMP Bridge & Prefs Contract',
      status: 'FAIL',
      metrics: { exitCode: err.status ?? 1 },
      thresholds: { exitCode: 0 },
      summary: tail || 'xcodebuild test failed',
    };
  }
}

function runDeviceGates(opts, log) {
  const xctrace = (...args) => execFileSync('xcrun', ['xctrace', ...args], { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
  const target = opts.device ?? /== Devices ==\n[^\n]*\n.*?\(([0-9A-F-]{20,})\)/s.exec(xctrace('list', 'devices'))?.[1];
  if (!target) throw new Error('No connected iPhone found. Connect and unlock it, or pass --device <udid>.');

  log(`\n[Device] Recording ${opts.deviceSeconds}s Time Profiler on ${target}...`);
  const dir = mkdtempSync(join(tmpdir(), 'riffet-ios-gate-'));
  let input = join(dir, 'main.trace');
  let xml;
  try {
    xctrace('record', '--template', 'Time Profiler', '--device', target, '--attach', 'Riffet', '--time-limit', `${opts.deviceSeconds}s`, '--output', input);
    if (opts.dsym) {
      const sym = join(dir, 'symbolicated.trace');
      xctrace('symbolicate', '--input', input, '--output', sym, '--dsym', opts.dsym);
      input = sym;
    }
    for (let attempt = 1; !xml; attempt++) {
      try {
        xml = xctrace('export', '--input', input, '--xpath', '/trace-toc/run[@number="1"]/data/table[@schema="time-profile"]');
      } catch (err) {
        if (attempt === 3) throw err;
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const threads = new Map();
  const frames = new Map();
  const stacks = new Map();
  const mainSamples = [];
  for (const row of xml.split('<row>').slice(1)) {
    const thread = /<thread id="(\d+)" fmt="([^"]*)"/.exec(row);
    if (thread) threads.set(thread[1], thread[2]);
    const threadName = thread?.[2] ?? threads.get(/<thread ref="(\d+)"/.exec(row)?.[1]);
    for (const [, id, name] of row.matchAll(/<frame id="(\d+)" name="([^"]*)"/g)) frames.set(id, name);
    const stack = /<backtrace id="(\d+)"[^>]*>(.*?)<\/backtrace>/s.exec(row);
    if (stack) stacks.set(stack[1], [...stack[2].matchAll(/<frame (?:id|ref)="(\d+)"/g)].map((m) => m[1]));
    const ids = stack ? stacks.get(stack[1]) : stacks.get(/<backtrace ref="(\d+)"/.exec(row)?.[1]);
    if (threadName?.startsWith('Main Thread') && ids) {
      mainSamples.push([...new Set(ids.map((id) => frames.get(id) ?? '?'))]);
    }
  }

  const busyMs = mainSamples.length;
  const busyPct = Number(((busyMs / (opts.deviceSeconds * 1000)) * 100).toFixed(2));
  const mapBridgeHits = mainSamples.filter((names) => names.some((n) => n.includes('_unconditionallyBridgeFromObjectiveC') && names.some((f) => f.includes('Riffet')))).length;
  const surfacePoolHits = mainSamples.filter((names) => names.some((n) => n.includes('SurfacePool::alloc'))).length;

  return {
    target,
    gates: [
      {
        id: 'gate1-device-main-busy',
        name: 'Device Main Thread Busy',
        status: busyPct <= opts.maxDeviceBusyPct ? 'PASS' : 'FAIL',
        metrics: { seconds: opts.deviceSeconds, busyMs, busyPct },
        thresholds: { maxDeviceBusyPct: opts.maxDeviceBusyPct },
        summary: `mainBusy=${busyMs}ms/${opts.deviceSeconds}s (${busyPct}% <= ${opts.maxDeviceBusyPct}%)`,
      },
      {
        id: 'gate2-device-no-known-regressions',
        name: 'Zero Map-Bridge & RenderBox Locks',
        status: mapBridgeHits === 0 && surfacePoolHits === 0 ? 'PASS' : 'FAIL',
        metrics: { mapBridgeHits, surfacePoolHits },
        thresholds: { mapBridgeHits: 0, surfacePoolHits: 0 },
        summary: `mapBridgeSamples=${mapBridgeHits}, surfacePoolAllocSamples=${surfacePoolHits}`,
      },
    ],
  };
}

function printReportTable(gates, overallPassed) {
  const statusWidth = 6;
  const nameWidth = Math.max(...gates.map((g) => g.name.length), 10);
  const sep = `${'-'.repeat(statusWidth)}  ${'-'.repeat(nameWidth)}  ${'-'.repeat(52)}`;
  console.log('\niOS Performance Gate Summary');
  console.log(sep);
  console.log(`${'STATUS'.padEnd(statusWidth)}  ${'GATE'.padEnd(nameWidth)}  DETAILS`);
  console.log(sep);
  for (const gate of gates) {
    console.log(`${gate.status.padEnd(statusWidth)}  ${gate.name.padEnd(nameWidth)}  ${gate.summary}`);
  }
  console.log(sep);
  console.log(`OVERALL: ${overallPassed ? 'PASS' : 'FAIL'}`);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}\n`);
    console.error(USAGE);
    process.exit(2);
  }
  if (opts.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const log = (msg) => { if (opts.json) console.error(msg); else console.log(msg); };

  let target;
  let gates = [];
  if (opts.mode === 'device') {
    const res = runDeviceGates(opts, log);
    target = res.target;
    gates = res.gates;
  } else {
    const sim = resolveBootedSimulator(opts.simulator);
    target = `${sim.name} (${sim.udid})`;
    log(`Simulator: ${target}`);
    if (opts.relaunch) {
      try { execFileSync('xcrun', ['simctl', 'terminate', sim.udid, BUNDLE], { stdio: 'ignore' }); } catch {}
      simctl(sim.udid, 'launch', sim.udid, BUNDLE, '-riffet.perf.stallMs', String(opts.stallMs));
      await sleep(1500);
    }
    gates.push(await runSimGate1Idle(sim.udid, opts, log));
    gates.push(await runSimGate2Tabs(sim.udid, opts, log));
    gates.push(await runSimGate3Panel(sim.udid, opts, log));
    gates.push(runSimGate4Unit(sim.udid, opts, log));
  }

  const overallPassed = gates.every((g) => g.status === 'PASS' || g.status === 'SKIP');
  if (opts.json) {
    console.log(JSON.stringify({ mode: opts.mode, target, passed: overallPassed, gates }, null, 2));
  } else {
    printReportTable(gates, overallPassed);
  }
  process.exit(overallPassed ? 0 : 1);
}

main().catch((err) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
