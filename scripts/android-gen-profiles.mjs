#!/usr/bin/env node
// Regenerates Android Startup Profile and Baseline Profile on a real device via standard `adb`
// (respecting `ANDROID_SERIAL`) and Gradle.
//
// Usage:
//   node scripts/android-gen-profiles.mjs [--pkg io.github.riffable.android.benchmark] [--tabs x0,y0;x1,y1;x2,y2;x3,y3] [--skip-build]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(SCRIPT_DIR, '..');
const MOBILE_DIR = resolve(ROOT_DIR, 'apps/mobile');
const APK_PATH = resolve(MOBILE_DIR, 'androidApp/build/outputs/apk/benchmark/androidApp-benchmark.apk');
const STARTUP_PROFILE_PATH = resolve(MOBILE_DIR, 'androidApp/src/main/baselineProfiles/startup-prof.txt');
const BASELINE_PROFILE_PATH = resolve(MOBILE_DIR, 'androidApp/src/main/baseline-prof.txt');
const CHECK_PROFILES_SCRIPT = join(SCRIPT_DIR, 'check-android-profiles.mjs');

const DEFAULT_PKG = process.env.RIFFET_PACKAGE ?? 'io.github.riffable.android.benchmark';
const ACTIVITY = 'riffet.android.RiffetActivity';
const PROFILE_RECEIVER = 'androidx.profileinstaller.ProfileInstallReceiver';

const TAB_LABELS = [
  ['新会话', 'New'],
  ['团队', '助理', 'Team', 'Assistant'],
  ['会话', 'Sessions'],
  ['设置', 'Settings'],
];

const SYNTHETIC_RE = /\$\$ExternalSynthetic|\$r8\$lambda\$|\$\$Lambda\$/;
const EXCLUDED_PKG_RE = /\/(?:test|androidTest|jvmTest|commonTest|testing|benchmark|macrobenchmark|microbenchmark|debug)\//i;
const EXCLUDED_CLS_RE = /(?:^|\/)(?:BuildConfig|Debug[A-Z0-9_$][^/;]*|Preview[A-Z0-9_$][^/;]*|[^/;]*(?:Test|Tests|Benchmark|Macrobenchmark|Microbenchmark|DebugOnly|Preview|PreviewKt))(?:\$[^/;]*)?;$/;

const USAGE = `Usage: node scripts/android-gen-profiles.mjs [options]

Regenerate Android Startup and Baseline Profiles from a connected device using adb and Gradle.
Set ANDROID_SERIAL when multiple adb devices are attached.

Options:
  --pkg <package>   Android package (default: ${DEFAULT_PKG})
  --tabs <coords>   Explicit 4-tab coordinates: x0,y0;x1,y1;x2,y2;x3,y3
  --skip-build      Skip Gradle :androidApp:assembleBenchmark build step
  -h, --help        Show this help message`;

function parseArgs(argv) {
  const opts = {
    pkg: DEFAULT_PKG,
    tabs: null,
    skipBuild: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '-h' || raw === '--help') {
      opts.help = true;
      continue;
    }
    if (raw === '--skip-build') {
      opts.skipBuild = true;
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
      case '--tabs':
        opts.tabs = parseTabsArg(nextValue());
        break;
      default:
        throw new Error(`Unknown option: ${raw}`);
    }
  }

  if (opts.help) return opts;
  if (!/^[a-zA-Z0-9_.]+$/.test(opts.pkg)) throw new Error(`Invalid package name: ${opts.pkg}`);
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

function verifyDevice() {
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
  if (state !== 'device') throw new Error(`adb device is not ready (state: ${state})`);
}

function getDisplayMetrics() {
  const sizeOut = adb(['shell', 'wm', 'size']);
  const match = sizeOut.match(/Override size:\s*(\d+)x(\d+)/) ?? sizeOut.match(/Physical size:\s*(\d+)x(\d+)/);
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
  let y = Math.round(height * 0.935);
  if (density && density > 0) {
    const candidate = height - Math.round(62 * (density / 160));
    y = Math.max(Math.round(height * 0.88), Math.min(Math.round(height * 0.96), candidate));
  }
  return [0.20, 0.40, 0.60, 0.80].map(f => ({ x: Math.round(width * f), y }));
}

function parseTabsFromUiXml(xml, height) {
  const attr = (tag, name) => {
    const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
    return m ? m[1] : '';
  };
  const found = [null, null, null, null];
  for (const tag of xml.match(/<node\b[^>]*>/g) ?? []) {
    const b = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(attr(tag, 'bounds'));
    if (!b) continue;
    const [x1, y1, x2, y2] = b.slice(1).map(Number);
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

async function discoverTabs(pkg, explicitTabs) {
  const display = getDisplayMetrics();
  if (explicitTabs) {
    console.log(`Tabs (explicit): ${explicitTabs.map((t, i) => `${i}=(${t.x},${t.y})`).join(' ')}`);
    return { tabs: explicitTabs, display };
  }

  const fallback = proportionalTabs(display);
  adb(['shell', 'am', 'start', '-W', '-n', `${pkg}/${ACTIVITY}`], { stdio: 'ignore' });
  await sleep(1500);

  let discovered = tryDumpTabs(display.height);
  if (!discovered) {
    adb(['shell', 'input', 'tap', String(fallback[3].x), String(fallback[3].y)], { stdio: 'ignore' });
    await sleep(900);
    discovered = tryDumpTabs(display.height);
    if (discovered) {
      adb(['shell', 'input', 'tap', String(discovered[0].x), String(discovered[0].y)], { stdio: 'ignore' });
      await sleep(400);
    }
  }

  if (discovered) {
    console.log(`Tabs (uiautomator, ${display.width}x${display.height}): ${discovered.map((t, i) => `${i}=(${t.x},${t.y})`).join(' ')}`);
    return { tabs: discovered, display };
  }

  console.log(
    `Tabs (proportional fallback, ${display.width}x${display.height}): ${fallback.map((t, i) => `${i}=(${t.x},${t.y})`).join(' ')} ` +
    `(override with --tabs ${fallback.map(t => `${t.x},${t.y}`).join(';')})`,
  );
  return { tabs: fallback, display };
}

function buildBenchmarkApk() {
  const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
  console.log('\n[1/6] Building :androidApp:assembleBenchmark with readable stacks...');
  execFileSync(
    gradlew,
    [':androidApp:assembleBenchmark', '-Priffet.benchmark.readableStacks=true'],
    {
      cwd: MOBILE_DIR,
      stdio: 'inherit',
      env: { ...process.env },
    },
  );
  if (!existsSync(APK_PATH)) {
    throw new Error(`Expected benchmark APK not found at ${APK_PATH}`);
  }
}

function installAndReset(pkg, skipBuild) {
  console.log('\n[2/6] Installing APK (preserving pairing) and resetting compiled profiles...');
  if (existsSync(APK_PATH)) {
    adb(['install', '-r', APK_PATH], { stdio: 'inherit' });
  } else if (skipBuild) {
    let installed = '';
    try { installed = adb(['shell', 'pm', 'path', pkg], { stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch { installed = ''; }
    if (!installed.includes('package:')) {
      throw new Error(`--skip-build was set, but ${APK_PATH} does not exist and ${pkg} is not installed.`);
    }
    console.log(`APK not present locally; reusing installed package ${pkg}.`);
  } else {
    throw new Error(`Expected benchmark APK not found at ${APK_PATH}`);
  }

  adb(['shell', 'cmd', 'package', 'compile', '--reset', pkg], { stdio: 'inherit' });
}

async function saveAndPullProfile(pkg, outPath) {
  adb(
    ['shell', 'am', 'broadcast', '-a', 'androidx.profileinstaller.action.SAVE_PROFILE', '-n', `${pkg}/${PROFILE_RECEIVER}`],
    { stdio: 'inherit' },
  );
  await sleep(1500);
  adb(['shell', 'cmd', 'package', 'dump-profiles', '--dump-classes-and-methods', pkg], { stdio: 'inherit' });

  const remotePath = `/data/misc/profman/${pkg}-primary.prof.txt`;
  try {
    adb(['pull', remotePath, outPath], { stdio: 'ignore' });
  } catch (err) {
    throw new Error(
      `Failed to pull ${remotePath}. Verify the device supports "cmd package dump-profiles" and the package is profileable. ` +
      `(${(err.stderr || err.message || '').trim()})`,
    );
  }
  return readFileSync(outPath, 'utf8');
}

async function captureStartupProfile(pkg, workDir) {
  console.log('\n[3/6] Capturing Startup Profile (3x cold starts, 6s rest on Tab 0)...');
  // Ensure clean profile state before recording startup-only runs.
  adb(['shell', 'cmd', 'package', 'compile', '--reset', pkg], { stdio: 'ignore' });

  for (let i = 1; i <= 3; i++) {
    console.log(`  Startup run ${i}/3...`);
    adb(['shell', `am force-stop ${pkg} && sleep 0.6 && am start -W -n ${pkg}/${ACTIVITY}`], { stdio: 'ignore' });
    await sleep(6000);
  }

  return saveAndPullProfile(pkg, join(workDir, 'startup-raw.prof.txt'));
}

async function captureBaselineProfile(pkg, tabs, display, workDir) {
  console.log('\n[4/6] Capturing Baseline Profile (2x full CUJ)...');
  const cx = Math.round(display.width * 0.5);
  const swipeStartY = Math.round(display.height * 0.72);
  const swipeEndY = Math.round(display.height * 0.30);
  const rowTapY = Math.round(display.height * 0.36);

  for (let i = 1; i <= 2; i++) {
    console.log(`  CUJ run ${i}/2...`);
    adb(['shell', `am force-stop ${pkg} && sleep 0.6 && am start -W -n ${pkg}/${ACTIVITY}`], { stdio: 'ignore' });
    await sleep(1000);

    // Tab 1 -> Tab 2 -> scroll -> tap session row to open Timeline -> wait 1s -> BACK
    adb(['shell', `input tap ${tabs[1].x} ${tabs[1].y}`], { stdio: 'ignore' });
    await sleep(800);
    adb(['shell', `input tap ${tabs[2].x} ${tabs[2].y}`], { stdio: 'ignore' });
    await sleep(800);
    adb(['shell', `input swipe ${cx} ${swipeStartY} ${cx} ${swipeEndY} 300`], { stdio: 'ignore' });
    await sleep(600);
    adb(['shell', `input tap ${cx} ${rowTapY}`], { stdio: 'ignore' });
    await sleep(1000);
    adb(['shell', 'input keyevent KEYCODE_BACK'], { stdio: 'ignore' });
    await sleep(700);

    // Tab 3 -> scroll -> Tab 0 -> wait 1.5s
    adb(['shell', `input tap ${tabs[3].x} ${tabs[3].y}`], { stdio: 'ignore' });
    await sleep(800);
    adb(['shell', `input swipe ${cx} ${swipeStartY} ${cx} ${swipeEndY} 300`], { stdio: 'ignore' });
    await sleep(600);
    adb(['shell', `input tap ${tabs[0].x} ${tabs[0].y}`], { stdio: 'ignore' });
    await sleep(1500);
  }

  return saveAndPullProfile(pkg, join(workDir, 'baseline-raw.prof.txt'));
}

function codePointCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cleanProfile(rawText, { startupOnly }) {
  const classes = new Set();
  const methods = new Map();

  for (const originalLine of rawText.split(/\r?\n/)) {
    let line = originalLine.trim();
    if (!line || line.startsWith('#')) continue;

    // Strip inline-cache annotations (`+]...`).
    const icIndex = line.indexOf('+]');
    if (icIndex >= 0) line = line.slice(0, icIndex).trim();

    const parsed = /^([HSP]*)(L.+)$/.exec(line);
    if (!parsed) continue;
    const [, flagsStr, sig] = parsed;

    // Keep only app-owned namespaces.
    if (!sig.startsWith('Lriffet/') && !sig.startsWith('Lriffet_mobile/')) continue;

    // Exclude D8/R8 synthetics and test/benchmark/debug-only classes.
    if (SYNTHETIC_RE.test(sig)) continue;
    const arrowIdx = sig.indexOf('->');
    const cls = arrowIdx >= 0 ? sig.slice(0, arrowIdx) : sig;
    if (EXCLUDED_PKG_RE.test(cls) || EXCLUDED_CLS_RE.test(cls)) continue;

    if (arrowIdx < 0) {
      if (sig.endsWith(';')) classes.add(sig);
      continue;
    }

    let flagSet = methods.get(sig);
    if (!flagSet) {
      flagSet = new Set();
      methods.set(sig, flagSet);
    }
    for (const ch of flagsStr) flagSet.add(ch);
  }

  const sortedClasses = [...classes].sort(codePointCompare);
  const sortedMethods = [];
  for (const sig of [...methods.keys()].sort(codePointCompare)) {
    const flagSet = methods.get(sig);
    if (startupOnly && !flagSet.has('S')) continue;
    const mergedFlags =
      (flagSet.has('H') ? 'H' : '') +
      (flagSet.has('S') ? 'S' : '') +
      (flagSet.has('P') ? 'P' : '');
    if (!mergedFlags) continue;
    sortedMethods.push(`${mergedFlags}${sig}`);
  }

  const lines = [...sortedClasses, ...sortedMethods];
  return {
    text: lines.length ? `${lines.join('\n')}\n` : '',
    classCount: sortedClasses.length,
    methodCount: sortedMethods.length,
    totalLines: lines.length,
  };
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

  verifyDevice();

  if (opts.skipBuild) {
    console.log('\n[1/6] Skipping Gradle build (--skip-build).');
  } else {
    buildBenchmarkApk();
  }

  installAndReset(opts.pkg, opts.skipBuild);
  const { tabs, display } = await discoverTabs(opts.pkg, opts.tabs);

  const workDir = mkdtempSync(join(tmpdir(), 'riffet-profiles-'));
  let startupRaw;
  let baselineRaw;
  try {
    startupRaw = await captureStartupProfile(opts.pkg, workDir);
    baselineRaw = await captureBaselineProfile(opts.pkg, tabs, display, workDir);
  } finally {
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  console.log('\n[5/6] Cleaning and writing profiles...');
  const startupCleaned = cleanProfile(startupRaw, { startupOnly: true });
  const baselineCleaned = cleanProfile(baselineRaw, { startupOnly: false });

  if (!startupCleaned.totalLines) {
    throw new Error('Cleaned startup profile is empty; aborting before overwriting startup-prof.txt.');
  }
  if (!baselineCleaned.totalLines) {
    throw new Error('Cleaned baseline profile is empty; aborting before overwriting baseline-prof.txt.');
  }

  mkdirSync(dirname(STARTUP_PROFILE_PATH), { recursive: true });
  mkdirSync(dirname(BASELINE_PROFILE_PATH), { recursive: true });
  writeFileSync(STARTUP_PROFILE_PATH, startupCleaned.text, 'utf8');
  writeFileSync(BASELINE_PROFILE_PATH, baselineCleaned.text, 'utf8');

  console.log(
    `  Wrote startup-prof.txt:  ${startupCleaned.totalLines} lines ` +
    `(${startupCleaned.classCount} classes, ${startupCleaned.methodCount} startup methods)`,
  );
  console.log(
    `  Wrote baseline-prof.txt: ${baselineCleaned.totalLines} lines ` +
    `(${baselineCleaned.classCount} classes, ${baselineCleaned.methodCount} methods)`,
  );

  console.log('\n[6/6] Running profile checker...');
  if (existsSync(CHECK_PROFILES_SCRIPT)) {
    execFileSync(process.execPath, [CHECK_PROFILES_SCRIPT], { cwd: ROOT_DIR, stdio: 'inherit' });
  } else {
    console.log('  scripts/check-android-profiles.mjs not present; skipped checker.');
  }

  console.log('\nNext steps to verify the compiled APK profiles:');
  console.log('  1. cd apps/mobile && ./gradlew :androidApp:assembleBenchmark');
  console.log('  2. node scripts/check-android-profiles.mjs --verify-build');
}

main().catch(err => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
