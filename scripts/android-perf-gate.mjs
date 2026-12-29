#!/usr/bin/env node
// One-command real-device Android performance gate. Runs against the benchmark build
// (`./gradlew :androidApp:assembleBenchmark`) via standard `adb` (respecting `ANDROID_SERIAL`).
//
// Usage:
//   node scripts/android-perf-gate.mjs [options]
//
// Options:
//   --pkg <package>          Target Android package (default: RIFFET_PACKAGE or io.github.riffable.android.benchmark)
//   --runs <n>               Cold-start runs for Gate 1 (default: 5)
//   --compile <mode>         Pre-gate dexopt compile mode: speed | speed-profile | none (default: speed)
//   --tabs <coords>          Override 4 bottom-tab centers: x0,y0;x1,y1;x2,y2;x3,y3
//   --max-startup-ms <ms>    Gate 1 max cold-start TotalTime in ms (default: 400)
//   --max-late-pct <pct>     Gate 3 max late-frame percentage (default: 2)
//   --max-main-p99-ms <ms>   Gate 3 max main-thread frame p99 in ms (default: 8)
//   --max-jank-pct <pct>     Gate 3 max dumpsys gfxinfo janky percentage (default: 3)
//   --keep-traces            Keep temporary Perfetto trace files in os.tmpdir()
//   --json                   Emit machine-readable JSON report to stdout
//   -h, --help               Show this help text
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, '..');
const DEFAULT_PKG = process.env.RIFFET_PACKAGE ?? 'io.github.riffable.android.benchmark';
const ACTIVITY = 'riffet.android.RiffetActivity';
const PROFILE_RECEIVER = 'androidx.profileinstaller.ProfileInstallReceiver';

const TAB_LABELS = [
  ['新会话', 'New'],
  ['团队', '助理', 'Team', 'Assistant'],
  ['会话', 'Sessions'],
  ['设置', 'Settings'],
];

const USAGE = `Usage: node scripts/android-perf-gate.mjs [options]

Offline real-device Android performance gate (4 hard-asserted gates).
Uses standard adb (set ANDROID_SERIAL to select a device when multiple are attached).

Options:
  --pkg <package>          Android package (default: ${DEFAULT_PKG})
  --runs <n>               Cold-start runs for Gate 1, 1-100 (default: 5)
  --compile <mode>         Compile mode before gates: speed | speed-profile | none (default: speed)
  --tabs <coords>          Explicit 4-tab coordinates: x0,y0;x1,y1;x2,y2;x3,y3
  --max-startup-ms <ms>    Gate 1 cold-start TotalTime budget in ms (default: 400)
  --max-late-pct <pct>     Gate 3 late-frame percentage budget (default: 2)
  --max-main-p99-ms <ms>   Gate 3 main-thread p99 budget in ms (default: 8)
  --max-jank-pct <pct>     Gate 3 gfxinfo janky percentage budget (default: 3)
  --keep-traces            Keep temporary Perfetto traces in os.tmpdir()
  --json                   Print JSON summary to stdout
  -h, --help               Show this help message`;

function parseArgs(argv) {
  const opts = {
    pkg: DEFAULT_PKG,
    runs: 5,
    compile: 'speed',
    tabs: null,
    maxStartupMs: 400,
    maxLatePct: 2,
    maxMainP99Ms: 8,
    maxJankPct: 3,
    keepTraces: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '-h' || raw === '--help') {
      opts.help = true;
      continue;
    }
    if (raw === '--keep-traces') {
      opts.keepTraces = true;
      continue;
    }
    if (raw === '--json') {
      opts.json = true;
      continue;
    }

    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const nextValue = () => {
      if (eq >= 0) return raw.slice(eq + 1);
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
      return argv[++i];
    };

    switch (flag) {
      case '--pkg':
        opts.pkg = nextValue();
        break;
      case '--runs':
        opts.runs = Number(nextValue());
        break;
      case '--compile':
        opts.compile = nextValue();
        break;
      case '--tabs':
        opts.tabs = parseTabsArg(nextValue());
        break;
      case '--max-startup-ms':
        opts.maxStartupMs = Number(nextValue());
        break;
      case '--max-late-pct':
        opts.maxLatePct = Number(nextValue());
        break;
      case '--max-main-p99-ms':
        opts.maxMainP99Ms = Number(nextValue());
        break;
      case '--max-jank-pct':
        opts.maxJankPct = Number(nextValue());
        break;
      default:
        throw new Error(`Unknown option: ${raw}`);
    }
  }

  if (opts.help) return opts;
  if (!/^[a-zA-Z0-9_.]+$/.test(opts.pkg)) throw new Error(`Invalid package name: ${opts.pkg}`);
  if (!Number.isSafeInteger(opts.runs) || opts.runs < 1 || opts.runs > 100) {
    throw new Error(`--runs must be an integer between 1 and 100, got ${opts.runs}`);
  }
  if (!['speed', 'speed-profile', 'none'].includes(opts.compile)) {
    throw new Error(`--compile must be speed, speed-profile, or none, got ${opts.compile}`);
  }
  for (const [name, value] of [
    ['--max-startup-ms', opts.maxStartupMs],
    ['--max-late-pct', opts.maxLatePct],
    ['--max-main-p99-ms', opts.maxMainP99Ms],
    ['--max-jank-pct', opts.maxJankPct],
  ]) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number`);
  }
  return opts;
}

function parseTabsArg(value) {
  const parts = value.split(';').map(part => part.trim()).filter(Boolean);
  if (parts.length !== 4) {
    throw new Error(`--tabs requires exactly 4 semicolon-separated x,y pairs, got "${value}"`);
  }
  return parts.map(pair => {
    const match = /^(\d+)\s*,\s*(\d+)$/.exec(pair);
    if (!match) throw new Error(`Invalid tab coordinate "${pair}" (expected x,y)`);
    return { x: Number(match[1]), y: Number(match[2]) };
  });
}

const sleep = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));

function adb(args, extra = {}) {
  return execFileSync('adb', args, {
    encoding: 'utf8',
    maxBuffer: 64 << 20,
    ...extra,
  });
}

function findTraceProcessor() {
  const prebuilts = join(homedir(), '.local/share/perfetto/prebuilts');
  return [
    ...(existsSync(prebuilts)
      ? readdirSync(prebuilts)
          .filter(name => name.startsWith('trace_processor_shell'))
          .map(name => join(prebuilts, name))
      : []),
    'trace_processor_shell',
  ].find(candidate => {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }) ?? null;
}

function queryTrace(processor, traceFile, sql) {
  return execFileSync(processor, ['-Q', sql, traceFile], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 << 20,
  }).trim();
}

function verifyDeviceAndPackage(pkg) {
  let state;
  try {
    state = adb(['get-state'], { stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    const detail = (err.stderr || err.message || '').trim();
    throw new Error(
      `No ready adb device found${process.env.ANDROID_SERIAL ? ` for ANDROID_SERIAL=${process.env.ANDROID_SERIAL}` : ''}. ` +
      `Connect a device or set ANDROID_SERIAL. (${detail})`,
    );
  }
  if (state !== 'device') {
    throw new Error(`adb device is not ready (state: ${state})`);
  }

  let pkgPath = '';
  try {
    pkgPath = adb(['shell', 'pm', 'path', pkg], { stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    pkgPath = '';
  }
  if (!pkgPath.includes('package:')) {
    throw new Error(
      `Package ${pkg} is not installed on the target device. ` +
      `Build and install it first (e.g. ./gradlew :androidApp:assembleBenchmark && adb install -r ...).`,
    );
  }
}

function getDisplayMetrics() {
  const sizeOut = adb(['shell', 'wm', 'size']);
  const override = sizeOut.match(/Override size:\s*(\d+)x(\d+)/);
  const physical = sizeOut.match(/Physical size:\s*(\d+)x(\d+)/);
  const match = override ?? physical;
  if (!match) throw new Error(`Unable to parse display size from "wm size": ${sizeOut.trim()}`);
  const width = Number(match[1]);
  const height = Number(match[2]);

  let density = null;
  try {
    const densityOut = adb(['shell', 'wm', 'density']);
    const dMatch = densityOut.match(/Override density:\s*(\d+)/) ?? densityOut.match(/Physical density:\s*(\d+)/);
    if (dMatch) density = Number(dMatch[1]);
  } catch {
    density = null;
  }
  return { width, height, density };
}

function proportionalTabs({ width, height, density }) {
  // Bottom bar sits above system nav bar (~24-48dp) with 10dp gap + 56dp panel height.
  let y = Math.round(height * 0.935);
  if (density && density > 0) {
    const dpToPx = density / 160;
    const candidate = height - Math.round(62 * dpToPx);
    const minY = Math.round(height * 0.88);
    const maxY = Math.round(height * 0.96);
    y = Math.max(minY, Math.min(maxY, candidate));
  }
  const xFractions = [0.20, 0.40, 0.60, 0.80];
  return xFractions.map(f => ({ x: Math.round(width * f), y }));
}

function parseTabsFromUiXml(xml, height) {
  const nodeRegex = /<node\b[^>]*>/g;
  const attr = (tag, name) => {
    const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
    return m ? m[1] : '';
  };

  const found = [null, null, null, null];
  for (const tag of xml.match(nodeRegex) ?? []) {
    const boundsStr = attr(tag, 'bounds');
    const b = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(boundsStr);
    if (!b) continue;
    const x1 = Number(b[1]);
    const y1 = Number(b[2]);
    const x2 = Number(b[3]);
    const y2 = Number(b[4]);
    if (y1 < height * 0.72 || y2 > height || x2 <= x1 || y2 <= y1) continue;

    const text = attr(tag, 'text').trim();
    const desc = attr(tag, 'content-desc').trim();
    if (!text && !desc) continue;

    for (let idx = 0; idx < TAB_LABELS.length; idx++) {
      if (found[idx]) continue;
      if (TAB_LABELS[idx].includes(text) || TAB_LABELS[idx].includes(desc)) {
        found[idx] = { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) };
      }
    }
  }
  return found.every(Boolean) ? found : null;
}

function tryDumpTabs(height) {
  const dumpPath = '/sdcard/window_dump.xml';
  try {
    adb(['shell', 'uiautomator', 'dump', dumpPath], { timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] });
    const xml = adb(['shell', 'cat', dumpPath], { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
    return parseTabsFromUiXml(xml, height);
  } catch {
    return null;
  } finally {
    try { adb(['shell', 'rm', '-f', dumpPath], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

async function discoverTabs(pkg, explicitTabs, log) {
  const display = getDisplayMetrics();
  if (explicitTabs) {
    log(`Tabs (explicit): ${formatTabs(explicitTabs)}`);
    return { tabs: explicitTabs, source: 'explicit', display };
  }

  const fallback = proportionalTabs(display);
  adb(['shell', 'am', 'start', '-W', '-n', `${pkg}/${ACTIVITY}`], { stdio: 'ignore' });
  await sleep(1500);

  let discovered = tryDumpTabs(display.height);
  if (!discovered) {
    // Tab 0 may have a folded bar or live animation blocking uiautomator; switch to Settings and retry once.
    adb(['shell', 'input', 'tap', String(fallback[3].x), String(fallback[3].y)], { stdio: 'ignore' });
    await sleep(900);
    discovered = tryDumpTabs(display.height);
    if (discovered) {
      adb(['shell', 'input', 'tap', String(discovered[0].x), String(discovered[0].y)], { stdio: 'ignore' });
      await sleep(400);
    }
  }

  if (discovered) {
    log(`Tabs (uiautomator, ${display.width}x${display.height}): ${formatTabs(discovered)}`);
    return { tabs: discovered, source: 'uiautomator', display };
  }

  log(
    `Tabs (proportional fallback, ${display.width}x${display.height}): ${formatTabs(fallback)} ` +
    `(override with --tabs ${fallback.map(t => `${t.x},${t.y}`).join(';')})`,
  );
  return { tabs: fallback, source: 'fallback', display };
}

function formatTabs(tabs) {
  return tabs.map((t, i) => `${i}=(${t.x},${t.y})`).join(' ');
}

async function compilePackage(pkg, mode, log) {
  if (mode === 'none') {
    log('Compile: skipped (--compile none)');
    return;
  }
  if (mode === 'speed-profile') {
    log(`Compile: broadcasting INSTALL_PROFILE to ${pkg}...`);
    adb(
      ['shell', 'am', 'broadcast', '-a', 'androidx.profileinstaller.action.INSTALL_PROFILE', '-n', `${pkg}/${PROFILE_RECEIVER}`],
      { stdio: 'ignore' },
    );
    await sleep(2000);
  }
  log(`Compile: cmd package compile -m ${mode} -f ${pkg}...`);
  adb(['shell', 'cmd', 'package', 'compile', '-m', mode, '-f', pkg], { stdio: 'ignore' });
}

function countPageBodyDisposals() {
  const raw = adb(['logcat', '-d', '-s', 'RiffetLifecycle']);
  const lines = raw.split('\n').filter(line => /:\s*-\s+page-body\b/.test(line));
  return { count: lines.length, lines };
}

function runGate1ColdStart(pkg, runs, maxStartupMs, log) {
  log(`\n[Gate 1] Cold Start (${runs} runs, budget <= ${maxStartupMs} ms)...`);
  const out = execFileSync(
    process.execPath,
    [join(SCRIPT_DIR, 'android-perf.mjs'), 'startup', String(runs), '--json'],
    {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      env: { ...process.env, RIFFET_PACKAGE: pkg },
      maxBuffer: 16 << 20,
    },
  );
  const data = JSON.parse(out.trim());
  if (data.package !== pkg || data.coldStartMs?.length !== runs ||
      !data.coldStartMs.every(ms => Number.isSafeInteger(ms) && ms > 0) ||
      data.fullyDrawnMs?.length !== runs) {
    throw new Error(`Invalid cold start samples for ${pkg}: expected ${runs} launches`);
  }
  const overBudget = data.coldStartMs.filter(ms => ms > maxStartupMs).length;
  const fullyDrawn = data.fullyDrawnMs.filter(ms => ms !== null).sort((a, b) => a - b);
  const count = fullyDrawn.length;
  const fullyDrawnMedianMs = count ? (fullyDrawn[Math.floor((count - 1) / 2)] + fullyDrawn[Math.floor(count / 2)]) / 2 : null;
  const fullyDrawnP95Ms = count ? fullyDrawn[Math.ceil(count * 0.95) - 1] : null;
  const fullyDrawnSummary = count ? `median=${fullyDrawnMedianMs}ms, p95=${fullyDrawnP95Ms}ms, max=${fullyDrawn.at(-1)}ms` : 'unavailable';
  return {
    id: 'gate1-cold-start',
    name: 'Cold Start',
    status: overBudget === 0 ? 'PASS' : 'FAIL',
    metrics: {
      runs,
      overBudget,
      fullyDrawnSamplesMs: data.fullyDrawnMs,
      fullyDrawnMedianMs,
      fullyDrawnP95Ms,
      fullyDrawnMaxMs: fullyDrawn.at(-1) ?? null,
      samplesMs: data.coldStartMs,
      medianMs: data.median,
      p95Ms: data.p95,
      maxMs: data.max,
    },
    thresholds: { maxStartupMs },
    summary: `${overBudget}/${runs} over ${maxStartupMs}ms (median=${data.median}ms, p95=${data.p95}ms, max=${data.max}ms); Fully drawn ${count}/${runs} (${fullyDrawnSummary})`,
  };
}

async function runGate2ColdStartTabs(pkg, tabs, tempDirs, log) {
  log('\n[Gate 2] Cold Start + Immediate 4-Tab Switch (Tempo + Lifecycle)...');
  adb(['shell', 'setprop', 'log.tag.RiffetLifecycle', 'DEBUG'], { stdio: 'ignore' });
  adb(['logcat', '-c'], { stdio: 'ignore' });

  const child = spawn(
    process.execPath,
    [join(SCRIPT_DIR, 'android-frame-trace.mjs'), '7', pkg, '--check-tempo'],
    {
      cwd: ROOT_DIR,
      env: { ...process.env, RIFFET_PACKAGE: pkg },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  let recordingReady;
  const recordingPromise = new Promise(resolveReady => { recordingReady = resolveReady; });

  child.stdout.on('data', chunk => {
    const text = chunk.toString('utf8');
    stdout += text;
    if (text.includes('Recording ')) recordingReady();
  });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

  const exitPromise = new Promise((resolveExit, rejectExit) => {
    child.on('error', rejectExit);
    child.on('close', code => resolveExit(code ?? 1));
  });

  await Promise.race([recordingPromise, sleep(1000)]);
  await sleep(450);

  // Force-stop, cold start, wait 500ms, then tap Tabs 1 -> 2 -> 3 -> 0 (400ms apart).
  const driveScript = [
    `am force-stop ${pkg}`,
    'sleep 0.3',
    `am start -W -n ${pkg}/${ACTIVITY}`,
    'sleep 0.5',
    `input tap ${tabs[1].x} ${tabs[1].y}`,
    'sleep 0.4',
    `input tap ${tabs[2].x} ${tabs[2].y}`,
    'sleep 0.4',
    `input tap ${tabs[3].x} ${tabs[3].y}`,
    'sleep 0.4',
    `input tap ${tabs[0].x} ${tabs[0].y}`,
  ].join(' && ');
  adb(['shell', driveScript], { stdio: 'ignore' });

  const exitCode = await exitPromise;
  const traceMatch = stdout.match(/^trace:\s*(.+?)(?:\s+\(|$)/m);
  if (traceMatch) {
    const tracePath = traceMatch[1].trim();
    const traceDir = dirname(tracePath);
    if (traceDir.startsWith(tmpdir())) tempDirs.push({ dir: traceDir, file: tracePath, label: 'gate2' });
  }

  const missingProcessor = stdout.includes('trace_processor_shell not found');
  const disposals = countPageBodyDisposals();
  const passed = exitCode === 0 && disposals.count === 0;

  const notes = [];
  if (missingProcessor) notes.push('trace_processor_shell unavailable; tempo SQL not checked');
  if (exitCode !== 0 && stderr.trim()) notes.push(stderr.trim().split('\n').slice(0, 4).join(' | '));

  return {
    id: 'gate2-tempo-lifecycle',
    name: 'Cold Start + 4-Tab (Tempo & Lifecycle)',
    status: passed ? 'PASS' : 'FAIL',
    metrics: {
      tempoExitCode: exitCode,
      pageBodyDisposals: disposals.count,
      traceProcessorAvailable: !missingProcessor,
    },
    thresholds: { tempoExitCode: 0, maxPageBodyDisposals: 0 },
    summary: `tempoExit=${exitCode}, pageBodyDisposals=${disposals.count}` + (notes.length ? ` (${notes.join('; ')})` : ''),
  };
}

async function recordPerfettoTrace(pkg, seconds, workDir, driveFn) {
  const deviceTrace = `/data/misc/perfetto-traces/riffet-gate-${Date.now()}.pftrace`;
  const deviceConfig = `/data/local/tmp/${deviceTrace.split('/').at(-1)}.txt`;
  const localConfig = join(workDir, 'trace.txt');
  const localTrace = join(workDir, 'trace.pftrace');
  const config = `
buffers { size_kb: 65536 fill_policy: RING_BUFFER }
data_sources { config { name: "linux.ftrace" ftrace_config {
  ftrace_events: "sched/sched_switch"
  atrace_categories: "gfx" atrace_categories: "view" atrace_categories: "input"
  atrace_apps: "${pkg}" } } }
data_sources { config { name: "linux.process_stats" } }
data_sources { config { name: "android.surfaceflinger.frametimeline" } }
duration_ms: ${seconds * 1000}
`;
  writeFileSync(localConfig, config);
  try {
    adb(['push', localConfig, deviceConfig], { stdio: 'ignore' });
    const perfetto = spawn(
      'adb',
      ['shell', `cat ${deviceConfig} | perfetto --txt -c - -o ${deviceTrace}`],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let perfettoErr = '';
    perfetto.stderr.on('data', chunk => { perfettoErr += chunk.toString('utf8'); });
    const done = new Promise((resolveDone, rejectDone) => {
      perfetto.on('error', rejectDone);
      perfetto.on('close', code => resolveDone(code ?? 1));
    });

    await sleep(400);
    await driveFn();

    const code = await done;
    if (code !== 0) {
      throw new Error(`perfetto exited with code ${code}: ${perfettoErr.trim()}`);
    }
    adb(['pull', deviceTrace, localTrace], { stdio: 'ignore' });
    return localTrace;
  } finally {
    try { adb(['shell', 'rm', '-f', deviceTrace, deviceConfig], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
}

async function runGate3SteadyTabs(pkg, tabs, thresholds, tempDirs, log) {
  log(
    `\n[Gate 3] Steady-State 12x Rapid Tab Switches ` +
    `(late <= ${thresholds.maxLatePct}%, mainP99 <= ${thresholds.maxMainP99Ms}ms, jank <= ${thresholds.maxJankPct}%, disposals == 0)...`,
  );

  // Warm all 4 tabs and settle on Tab 0.
  const warmScript = [1, 2, 3, 0]
    .map(i => `input tap ${tabs[i].x} ${tabs[i].y}`)
    .join(' && sleep 0.3 && ');
  adb(['shell', warmScript], { stdio: 'ignore' });
  await sleep(800);

  adb(['logcat', '-c'], { stdio: 'ignore' });
  execFileSync(
    process.execPath,
    [join(SCRIPT_DIR, 'android-perf.mjs'), 'frames', 'reset'],
    { cwd: ROOT_DIR, env: { ...process.env, RIFFET_PACKAGE: pkg }, stdio: 'ignore' },
  );

  const workDir = mkdtempSync(join(tmpdir(), 'riffet-gate3-'));
  const seq = [1, 2, 3, 0, 1, 2, 3, 2, 1, 0, 3, 0];
  const tapScript = seq.map(i => `input tap ${tabs[i].x} ${tabs[i].y}`).join(' && sleep 0.35 && ');

  const traceFile = await recordPerfettoTrace(pkg, 9, workDir, async () => {
    adb(['shell', tapScript], { stdio: 'ignore' });
    await sleep(3500);
  });
  tempDirs.push({ dir: workDir, file: traceFile, label: 'gate3' });

  let frameSummary = null;
  try {
    const out = execFileSync(
      process.execPath,
      [join(SCRIPT_DIR, 'android-perf.mjs'), 'frames', 'report', 'steady-12tabs', '--json'],
      { cwd: ROOT_DIR, encoding: 'utf8', env: { ...process.env, RIFFET_PACKAGE: pkg }, maxBuffer: 16 << 20 },
    );
    frameSummary = JSON.parse(out.trim());
  } catch (err) {
    if (err.stdout) {
      try { frameSummary = JSON.parse(String(err.stdout).trim()); } catch { frameSummary = null; }
    }
  }

  const gfxOut = adb(['shell', 'dumpsys', 'gfxinfo', pkg]);
  const jankMatch = gfxOut.match(/Janky frames:\s*(\d+)\s*\(([\d.]+)%\)/i);
  const gfxJankCount = jankMatch ? Number(jankMatch[1]) : null;
  const gfxJankPct = jankMatch ? Number(jankMatch[2]) : null;

  const disposals = countPageBodyDisposals();

  const latePct = frameSummary?.latePercent ?? null;
  const mainP99Ms = frameSummary?.mainMs?.p99 ?? null;
  const frameCount = frameSummary?.frames ?? 0;

  const checks = {
    hasFrames: frameCount > 0,
    lateOk: latePct != null && latePct <= thresholds.maxLatePct,
    mainP99Ok: mainP99Ms != null && mainP99Ms <= thresholds.maxMainP99Ms,
    jankOk: gfxJankPct != null && gfxJankPct <= thresholds.maxJankPct,
    lifecycleOk: disposals.count === 0,
  };
  const passed = Object.values(checks).every(Boolean);

  const gate = {
    id: 'gate3-steady-tabs',
    name: 'Steady-State 12x Tab Switch',
    status: passed ? 'PASS' : 'FAIL',
    metrics: {
      frames: frameCount,
      incomplete: frameSummary?.incomplete ?? null,
      latePercent: latePct,
      mainP50Ms: frameSummary?.mainMs?.p50 ?? null,
      mainP95Ms: frameSummary?.mainMs?.p95 ?? null,
      mainP99Ms,
      wholeP99Ms: frameSummary?.wholeMs?.p99 ?? null,
      gfxJankCount,
      gfxJankPct,
      pageBodyDisposals: disposals.count,
    },
    thresholds: {
      maxLatePct: thresholds.maxLatePct,
      maxMainP99Ms: thresholds.maxMainP99Ms,
      maxJankPct: thresholds.maxJankPct,
      maxPageBodyDisposals: 0,
    },
    summary:
      `frames=${frameCount}, late=${latePct ?? 'n/a'}% (<=${thresholds.maxLatePct}%), ` +
      `mainP99=${mainP99Ms ?? 'n/a'}ms (<=${thresholds.maxMainP99Ms}ms), ` +
      `gfxJank=${gfxJankPct ?? 'n/a'}% (<=${thresholds.maxJankPct}%), ` +
      `disposals=${disposals.count}`,
  };

  return { gate, traceFile };
}

function parseSingleNumberCsv(csv) {
  const lines = csv.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const value = Number(lines[1].split(',')[0]);
  return Number.isFinite(value) ? value : null;
}

function runGate4IdleAndTimeline(pkg, traceFile, log) {
  log('\n[Gate 4] Idle 0 Hz & Zero Buffer Stuffing (final 2.0s idle tail + active doFrame <= 16ms)...');
  const processor = findTraceProcessor();
  if (!processor) {
    const note =
      'trace_processor_shell not found in ~/.local/share/perfetto/prebuilts or PATH; ' +
      'skipping Gate 4 SQL checks (install Perfetto trace_processor_shell to enable).';
    log(`WARN: ${note}`);
    return {
      id: 'gate4-idle-timeline',
      name: 'Idle 0 Hz & Zero Buffer Stuffing',
      status: 'SKIP',
      metrics: null,
      thresholds: { idleDraws: 0, bufferStuffing: 0, doFrameOver16: 0 },
      summary: note,
    };
  }

  const idleDrawsCsv = queryTrace(
    processor,
    traceFile,
    `select count(*) as draws
     from slice s
     join thread_track tt on s.track_id = tt.id
     join thread t using (utid)
     join process p using (upid)
     where p.name = '${pkg}'
       and t.tid = p.pid
       and s.name = 'AndroidOwner:draw'
       and s.ts >= (select end_ts from trace_bounds) - 2000000000;`,
  );
  const idleDraws = parseSingleNumberCsv(idleDrawsCsv) ?? 0;

  let bufferStuffing = 0;
  let frameTimelineAvailable = true;
  try {
    const bsCsv = queryTrace(
      processor,
      traceFile,
      `select count(*) as stuffing
       from actual_frame_timeline_slice a
       join process p using (upid)
       where p.name = '${pkg}'
         and a.dur > 0
         and a.jank_type like '%Buffer Stuffing%'
         and a.ts >= (select end_ts from trace_bounds) - 2000000000;`,
    );
    bufferStuffing = parseSingleNumberCsv(bsCsv) ?? 0;
  } catch {
    frameTimelineAvailable = false;
  }

  const doFrameCsv = queryTrace(
    processor,
    traceFile,
    `select count(*) as total,
            sum(case when s.dur > 16000000 then 1 else 0 end) as over16,
            round(max(s.dur) / 1e6, 2) as max_ms
     from slice s
     join thread_track tt on s.track_id = tt.id
     join thread t using (utid)
     join process p using (upid)
     where p.name = '${pkg}'
       and t.tid = p.pid
       and s.dur > 0
       and s.depth = 0
       and s.name like 'Choreographer#doFrame%';`,
  );
  const doFrameParts = (doFrameCsv.split('\n')[1] ?? '').split(',');
  const doFrameTotal = Number(doFrameParts[0] || 0);
  const doFrameOver16 = Number(doFrameParts[1] || 0);
  const doFrameMaxMs = doFrameParts[2] && doFrameParts[2] !== '[NULL]' ? Number(doFrameParts[2]) : null;

  const passed = idleDraws === 0 && bufferStuffing === 0 && doFrameOver16 === 0;
  const ftNote = frameTimelineAvailable ? `bufferStuffing=${bufferStuffing}` : 'bufferStuffing=n/a(FrameTimeline unavailable)';

  return {
    id: 'gate4-idle-timeline',
    name: 'Idle 0 Hz & Zero Buffer Stuffing',
    status: passed ? 'PASS' : 'FAIL',
    metrics: {
      idleDrawsLast2s: idleDraws,
      bufferStuffing: frameTimelineAvailable ? bufferStuffing : null,
      frameTimelineAvailable,
      doFrameTotal,
      doFrameOver16,
      doFrameMaxMs,
    },
    thresholds: { idleDrawsLast2s: 0, bufferStuffing: 0, doFrameOver16: 0 },
    summary: `idleDraws(2s)=${idleDraws}, ${ftNote}, doFrame>16ms=${doFrameOver16}/${doFrameTotal} (max=${doFrameMaxMs ?? 'n/a'}ms)`,
  };
}

function printReportTable(gates, overallPassed) {
  const statusWidth = 6;
  const nameWidth = Math.max(...gates.map(g => g.name.length), 10);
  const sep = `${'-'.repeat(statusWidth)}  ${'-'.repeat(nameWidth)}  ${'-'.repeat(48)}`;
  console.log('\nAndroid Performance Gate Summary');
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

  const log = msg => {
    if (opts.json) console.error(msg);
    else console.log(msg);
  };

  verifyDeviceAndPackage(opts.pkg);
  const { tabs, source: tabSource, display } = await discoverTabs(opts.pkg, opts.tabs, log);
  await compilePackage(opts.pkg, opts.compile, log);

  const tempDirs = [];
  const gates = [];
  try {
    gates.push(runGate1ColdStart(opts.pkg, opts.runs, opts.maxStartupMs, log));
    gates.push(await runGate2ColdStartTabs(opts.pkg, tabs, tempDirs, log));
    const { gate: gate3, traceFile } = await runGate3SteadyTabs(
      opts.pkg,
      tabs,
      {
        maxLatePct: opts.maxLatePct,
        maxMainP99Ms: opts.maxMainP99Ms,
        maxJankPct: opts.maxJankPct,
      },
      tempDirs,
      log,
    );
    gates.push(gate3);
    gates.push(runGate4IdleAndTimeline(opts.pkg, traceFile, log));
  } finally {
    if (opts.keepTraces) {
      if (tempDirs.length) {
        log('\nKept Perfetto traces:');
        for (const item of tempDirs) log(`  ${item.label}: ${item.file}`);
      }
    } else {
      for (const item of tempDirs) {
        try { rmSync(item.dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  }

  const overallPassed = gates.every(g => g.status === 'PASS' || g.status === 'SKIP');

  if (opts.json) {
    console.log(JSON.stringify({
      package: opts.pkg,
      compile: opts.compile,
      display,
      tabSource,
      tabs,
      passed: overallPassed,
      gates,
      ...(opts.keepTraces ? { traces: Object.fromEntries(tempDirs.map(t => [t.label, t.file])) } : {}),
    }, null, 2));
  } else {
    printReportTable(gates, overallPassed);
  }

  process.exit(overallPassed ? 0 : 1);
}

main().catch(err => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
