#!/usr/bin/env node
// Validates Android ART Baseline and Startup profiles and (with `--verify-build`) the benchmark
// APK artifacts produced by R8, so cold-start AOT and startup-DEX optimizations cannot silently drop.
//
//   node scripts/check-android-profiles.mjs                 fast source-only check (no Android SDK)
//   node scripts/check-android-profiles.mjs --verify-build  also inspect R8 output and benchmark APK
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const verifyBuild = process.argv.includes('--verify-build');

const BASELINE_PROF = join(root, 'apps/mobile/androidApp/src/main/baseline-prof.txt');
const STARTUP_PROF = join(root, 'apps/mobile/androidApp/src/main/baselineProfiles/startup-prof.txt');
const GRADLE_PROPS = join(root, 'apps/mobile/gradle.properties');
const R8_PROFILE = join(
  root,
  'apps/mobile/androidApp/build/intermediates/r8_art_profile/benchmark/minifyBenchmarkWithR8/baseline-prof.txt',
);
const BENCHMARK_APK = join(
  root,
  'apps/mobile/androidApp/build/outputs/apk/benchmark/androidApp-benchmark.apk',
);

const MIN_BASELINE_RIFFET_LINES = 1000;
const MIN_STARTUP_RIFFET_LINES = 500;
const MIN_R8_RIFFET_LINES = 500;
const MIN_APK_BASELINE_PROF_BYTES = 15_000;

// ART Human-Readable Profile Format (HRF): optional H/S/P flags, class descriptor (or array of),
// optionally followed by `->method(args)ret`.
const HRF_RULE = /^([HSP]{0,3})(\[*L[^;\s]+;)(?:->([^\s(]+\([^)\s]*\)[^\s]+))?$/;
const SYNTHETIC_RULE = /\$\$ExternalSynthetic|\$r8\$lambda\$|\$\$Lambda\$/;
const TEST_OR_DEBUG_PATH =
  /L(?:androidx\/benchmark\/|androidx\/test\/|org\/junit\/|junit\/|kotlin\/test\/|org\/mockito\/|io\/mockk\/|org\/robolectric\/|riffet\/[^;]*(?:Test|Benchmark)(?:[;$]|\/)|[^;]*\/(?:androidTest|debug)\/)/;

const rel = (file) => relative(root, file).split('\\').join('/');
const problems = [];

function checkGradleProperties() {
  if (!existsSync(GRADLE_PROPS)) {
    problems.push(`${rel(GRADLE_PROPS)}: file missing — expected android.experimental.r8.dex-startup-optimization=true`);
    return;
  }
  const lines = readFileSync(GRADLE_PROPS, 'utf8').replace(/\r\n/g, '\n').split('\n');
  const enabled = lines.some((raw) => {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) return false;
    return /^android\.experimental\.r8\.dex-startup-optimization\s*=\s*true$/.test(line);
  });
  if (!enabled) {
    problems.push(
      `${rel(GRADLE_PROPS)}: missing \`android.experimental.r8.dex-startup-optimization=true\` — R8 startup DEX splitting will be disabled`,
    );
  }
}

function checkProfileFile(file, { minRiffetLines, requireStartupFlagOnMethods }) {
  const path = rel(file);
  if (!existsSync(file)) {
    problems.push(`${path}: file missing — regenerate with \`pnpm perf:android:profiles\``);
    return null;
  }
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    problems.push(`${path}: unreadable (${err.message})`);
    return null;
  }

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const seen = new Map();
  let totalRules = 0;
  let riffetLines = 0;
  let methodLines = 0;
  let startupMethodLines = 0;
  let fileErrors = 0;
  const MAX_ERRORS_PER_FILE = 12;

  const addError = (lineNumber, message) => {
    fileErrors += 1;
    if (fileErrors <= MAX_ERRORS_PER_FILE) {
      problems.push(`${path}:${lineNumber}: ${message}`);
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const lineNumber = i + 1;
    totalRules += 1;

    if (line.includes('+]')) {
      addError(lineNumber, 'inline-cache annotation (`+]`) is not allowed in checked-in profiles — strip via `pnpm perf:android:profiles`');
      continue;
    }

    const match = HRF_RULE.exec(line);
    if (!match) {
      addError(lineNumber, `invalid ART HRF rule: \`${line.slice(0, 120)}\``);
      continue;
    }

    const [, flags, , method] = match;
    if (new Set(flags).size !== flags.length) {
      addError(lineNumber, `duplicate ART HRF flags \`${flags}\` in \`${line.slice(0, 120)}\``);
    }

    if (SYNTHETIC_RULE.test(line)) {
      addError(lineNumber, `D8/R8 synthetic entry is unstable across builds: \`${line.slice(0, 120)}\``);
    }

    if (TEST_OR_DEBUG_PATH.test(line)) {
      addError(lineNumber, `test/benchmark/debug-only package path is not allowed: \`${line.slice(0, 120)}\``);
    }

    const prevLine = seen.get(line);
    if (prevLine !== undefined) {
      addError(lineNumber, `duplicate profile entry (first seen on line ${prevLine})`);
    } else {
      seen.set(line, lineNumber);
    }

    if (line.includes('Lriffet/')) riffetLines += 1;
    if (method) {
      methodLines += 1;
      if (flags.includes('S')) {
        startupMethodLines += 1;
      } else if (requireStartupFlagOnMethods) {
        addError(lineNumber, `startup profile method is missing \`S\` flag: \`${line.slice(0, 120)}\``);
      }
    }
  }

  if (fileErrors > MAX_ERRORS_PER_FILE) {
    problems.push(`${path}: ...and ${fileErrors - MAX_ERRORS_PER_FILE} more rule errors`);
  }

  if (riffetLines < minRiffetLines) {
    problems.push(
      `${path}: only ${riffetLines} \`Lriffet/\` rules (minimum ${minRiffetLines}) — regenerate with \`pnpm perf:android:profiles\``,
    );
  }
  if (requireStartupFlagOnMethods && startupMethodLines === 0) {
    problems.push(
      `${path}: contains no startup-flagged (\`S\`) methods — regenerate with \`pnpm perf:android:profiles\``,
    );
  }

  return { totalRules, riffetLines, methodLines, startupMethodLines };
}

/**
 * Pure-Node ZIP central-directory reader (handles standard ZIP and ZIP64) returning Map<entryName, uncompressedSize>.
 */
function readZipEntries(file) {
  const buf = readFileSync(file);
  if (buf.length < 22) throw new Error('file too small to be a ZIP archive');

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from the tail (max comment 65535 bytes).
  const minPos = Math.max(0, buf.length - 22 - 65535);
  let eocdPos = -1;
  for (let pos = buf.length - 22; pos >= minPos; pos -= 1) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        eocdPos = pos;
        break;
      }
    }
  }
  if (eocdPos < 0) throw new Error('missing ZIP End of Central Directory record');

  let entryCount = buf.readUInt16LE(eocdPos + 10);
  let cdOffset = buf.readUInt32LE(eocdPos + 16);

  // ZIP64 fallback when standard EOCD fields saturate.
  if (entryCount === 0xffff || cdOffset === 0xffffffff) {
    const locatorPos = eocdPos - 20;
    if (locatorPos < 0 || buf.readUInt32LE(locatorPos) !== 0x07064b50) {
      throw new Error('ZIP64 archive missing EOCD locator');
    }
    const zip64EocdOffset = Number(buf.readBigUInt64LE(locatorPos + 8));
    if (buf.readUInt32LE(zip64EocdOffset) !== 0x06064b50) {
      throw new Error('invalid ZIP64 EOCD record');
    }
    entryCount = Number(buf.readBigUInt64LE(zip64EocdOffset + 32));
    cdOffset = Number(buf.readBigUInt64LE(zip64EocdOffset + 48));
  }

  const entries = new Map();
  let offset = cdOffset;
  for (let i = 0; i < entryCount; i += 1) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`corrupt ZIP central directory header at offset ${offset}`);
    }
    let uncompressedSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');

    if (uncompressedSize === 0xffffffff && extraLen >= 4) {
      let ex = offset + 46 + nameLen;
      const exEnd = ex + extraLen;
      while (ex + 4 <= exEnd) {
        const headerId = buf.readUInt16LE(ex);
        const dataSize = buf.readUInt16LE(ex + 2);
        if (headerId === 0x0001 && dataSize >= 8) {
          uncompressedSize = Number(buf.readBigUInt64LE(ex + 4));
          break;
        }
        ex += 4 + dataSize;
      }
    }

    entries.set(name, uncompressedSize);
    offset += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function checkBuildArtifacts() {
  const r8Rel = rel(R8_PROFILE);
  const apkRel = rel(BENCHMARK_APK);
  let r8RiffetLines = 0;
  let baselineProfBytes = 0;
  let dexFiles = [];

  if (!existsSync(R8_PROFILE)) {
    problems.push(
      `${r8Rel}: missing — build the benchmark APK first (\`./gradlew :androidApp:assembleBenchmark\`)`,
    );
  } else {
    const lines = readFileSync(R8_PROFILE, 'utf8').replace(/\r\n/g, '\n').split('\n');
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.includes('Lriffet/')) r8RiffetLines += 1;
    }
    if (r8RiffetLines < MIN_R8_RIFFET_LINES) {
      problems.push(
        `${r8Rel}: R8 retained only ${r8RiffetLines} \`Lriffet/\` lines (minimum ${MIN_R8_RIFFET_LINES}) — R8 may have silently dropped the app profile; re-capture with \`pnpm perf:android:profiles\``,
      );
    }
  }

  if (!existsSync(BENCHMARK_APK)) {
    problems.push(
      `${apkRel}: missing — build the benchmark APK first (\`./gradlew :androidApp:assembleBenchmark\`)`,
    );
  } else {
    let entries;
    try {
      entries = readZipEntries(BENCHMARK_APK);
    } catch (err) {
      problems.push(`${apkRel}: failed to read APK zip entries (${err.message})`);
      return null;
    }

    if (!entries.has('assets/dexopt/baseline.prof')) {
      problems.push(
        `${apkRel}: missing \`assets/dexopt/baseline.prof\` — baseline profile was not packaged into the APK`,
      );
    } else {
      baselineProfBytes = entries.get('assets/dexopt/baseline.prof');
      if (baselineProfBytes < MIN_APK_BASELINE_PROF_BYTES) {
        problems.push(
          `${apkRel}: \`assets/dexopt/baseline.prof\` is only ${baselineProfBytes} bytes (minimum ${MIN_APK_BASELINE_PROF_BYTES}) — regenerate with \`pnpm perf:android:profiles\``,
        );
      }
    }

    dexFiles = [...entries.keys()].filter((name) => /^classes\d*\.dex$/.test(name)).sort();
    if (!entries.has('classes.dex') || !entries.has('classes2.dex')) {
      problems.push(
        `${apkRel}: expected both \`classes.dex\` and \`classes2.dex\` for R8 startup DEX splitting (found: ${dexFiles.join(', ') || 'none'}) — check \`android.experimental.r8.dex-startup-optimization=true\` and startup profile`,
      );
    }
  }

  return { r8RiffetLines, baselineProfBytes, dexCount: dexFiles.length };
}

checkGradleProperties();
const baselineStats = checkProfileFile(BASELINE_PROF, {
  minRiffetLines: MIN_BASELINE_RIFFET_LINES,
  requireStartupFlagOnMethods: false,
});
const startupStats = checkProfileFile(STARTUP_PROF, {
  minRiffetLines: MIN_STARTUP_RIFFET_LINES,
  requireStartupFlagOnMethods: true,
});
const buildStats = verifyBuild ? checkBuildArtifacts() : null;

if (problems.length > 0) {
  console.error(problems.join('\n'));
  console.error('\nandroid profiles: fix the issues above or regenerate profiles with `pnpm perf:android:profiles`.');
  process.exit(1);
}

const parts = [
  `baseline ${baselineStats.totalRules} rules (${baselineStats.riffetLines} Lriffet/)`,
  `startup ${startupStats.totalRules} rules (${startupStats.riffetLines} Lriffet/, ${startupStats.startupMethodLines} S-methods)`,
];
if (buildStats) {
  parts.push(
    `R8 ${buildStats.r8RiffetLines} Lriffet/`,
    `APK baseline.prof ${buildStats.baselineProfBytes} B`,
    `${buildStats.dexCount} dex`,
  );
}
console.log(`android profiles: ok (${parts.join('; ')})`);
