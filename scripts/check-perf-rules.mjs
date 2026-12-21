#!/usr/bin/env node
// Resource rules that can be read off the source text (docs/guide/performance.md §3):
//
//   nscacheLimit       a Swift file that constructs an NSCache sets countLimit or totalCostLimit (§3.1). Hard rule.
//   ratchets           per file, these counts may not grow past scripts/perf-rules-baseline.json (a file new to it
//                      starts at 0):
//     unboundedChannel   Kotlin Channel.UNLIMITED: queue at most STREAM_QUEUE_FRAMES and resync on overflow (§3.2)
//     byteLiteral        a hand-written megabyte size (`N * 1024 * 1024`, `N * MIB`, `N << 20`): take it from
//                        packages/contracts/src/budgets.ts (§2)
//     kibLiteral         a hand-written kilobyte size (`N * 1024`, `N << 10`): same budget source; a
//                        `1024 * 1024` MiB shape or a bytes↔MiB display conversion is left to byteLiteral / formatting
//     timeoutLiteral     a hardcoded millisecond timeout or duration (`N * 1000`, `N * 60_000`, `N * 60 * 1000`):
//                        derive it from budgets.ts or name the budget; epoch `timeIntervalSince1970 * 1000` is unit math
//     moduleCollection   Web/server module-level `new Map()` / `new Set()` that grows at runtime: bound it or clear it
//                        when its owner goes (§3.1)
//     staticDictionary   Swift `static var x = [:]`: the same, for Mac and iPhone
//     formatterPerCall   Swift date/number formatter or NSRegularExpression built outside a `static` declaration:
//                        building one costs more than using it, and these sit on render paths (ios-performance.md §2.5)
//     regexPerCall       Kotlin `Regex("…")` built inside a function: Kotlin/Native compiles a pattern far slower
//                        than it matches, and shared timeline code runs per row (ios-performance.md §2.5)
//     webInterval        Web `setInterval`: a timer that keeps firing in a hidden tab; use useVisibleInterval
//                        (apps/web/src/lib/use-visible-interval.ts) or say why it must run (web-performance.md §2.7)
//     standardDefaults   iPhone write to UserDefaults.standard: every write makes each @AppStorage in the app
//                        report a change, so state rewritten while the app is used goes to AppStateDefaults
//                        (ios-performance.md §2.2)
//     iosMainStandardDefaults
//                        Kotlin/Native iosMain access to NSUserDefaults.standardUserDefaults: runtime caches
//                        must use suite `io.github.riffable.iphone.state` to avoid @AppStorage storms (§2.2)
//     kotlinMapBridge    Swift access to large Kotlin Map properties (objectServers, workItemsById, projectNames,
//                        defaultProjectSummaries, teamMemberRowStates): triggers full-table
//                        Dictionary._unconditionallyBridgeFromObjectiveC; use O(1) Kotlin query methods (§2.13)
//     iosUnthrottledTimeline
//                        iPhone TimelineView(.animation): drives 120 Hz redraws and saturates RenderBox;
//                        use .periodic(from:by:) and stop at 0 Hz when settled/off-screen/backgrounded (§2.7)
//     serverHostCapacityProbe
//                        Server direct `os.cpus()` / `availableParallelism()` calls outside `resource-policy.ts`,
//                        `monitor.ts`, and `links/remote-info.ts`: read `ServerResourcePolicy` instead (§3.9)
//     serverHardcodedHeapLimit
//                        Server hardcoded `--max-old-space-size=<digits>` literals: derive from `budgets.ts` /
//                        `ServerResourcePolicy` (§3.9)
//     serverWorkerSpawn  Server `new Worker(...)` / child_process `fork(...)` calls: must be bounded by
//                        `ServerResourcePolicy` / `budgets.ts` with idle reap and documented via `perf-rules: allow` (§3.9)
//
// A deliberate exception carries `perf-rules: allow <reason>` on the line or the line above.
//
//   node scripts/check-perf-rules.mjs            exit 1 and list violations
//   node scripts/check-perf-rules.mjs --update   lower the baselines (they never raise an entry)
//   node scripts/check-perf-rules.mjs --update --add <path>   also record <path> at its current counts
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const baselinePath = join(root, 'scripts/perf-rules-baseline.json');
const update = process.argv.includes('--update');
const added = new Set(process.argv.flatMap((arg, at, all) => (arg === '--add' && all[at + 1] ? [all[at + 1]] : [])));
if (added.size && !update) {
  console.error('perf rules: --add only works with --update');
  process.exit(2);
}

const SOURCES = [
  'apps/server/src', 'apps/web/src', 'apps/macos/Riffet', 'apps/mobile/iosApp',
  'apps/mobile/core/src', 'apps/mobile/client/src', 'apps/mobile/shared/src', 'apps/mobile/androidApp/src', 'apps/mobile/terminal/src',
  'packages/contracts/src', 'packages/timeline/src', 'packages/plugin-api/src', 'plugins',
];
const SKIP_DIR = /(^|\/)(node_modules|build|dist|\.gradle|generated|test|commonTest|androidTest|jvmTest|iosTest|macosTest|RiffetTests)(\/|$)/;
const SKIP_FILE = /(\.test\.tsx?|\.spec\.tsx?|Test\.kt|Tests\.swift|\.generated\.(?:ts|tsx|mjs|kt|swift))$/;
const EXEMPT = new Set(['packages/contracts/src/budgets.ts']);
// The Kotlin mirror of budgets.ts carries the same unit math and is the sanctioned source for Android.
const EXEMPT_FILE = /(^|\/)Budgets\.kt$/;

const RATCHETS = {
  unboundedChannel: {
    lang: /\.kt$/,
    test: (line) => /Channel\.UNLIMITED|\(\s*UNLIMITED\s*\)/.test(line),
    hint: 'Channel.UNLIMITED — queue at most STREAM_QUEUE_FRAMES and resync on overflow (performance.md §3.2)',
  },
  byteLiteral: {
    lang: /\.(tsx?|mjs|swift|kt)$/,
    test: (line) => /\b\d+(\.\d+)?\s*\*\s*1024\s*\*\s*1024\b|\b[\d_]+L?\s*\*\s*MIB\b|\b\d+\s*<<\s*20\b/.test(line),
    hint: 'hand-written megabyte size — take it from packages/contracts/src/budgets.ts (performance.md §2)',
  },
  kibLiteral: {
    lang: /\.(tsx?|mjs|swift|kt)$/,
    // A KiB budget is `N * 1024` (or `N << 10`) with a literal N. Strip the MiB chain (`N * 1024 * 1024`,
    // byteLiteral's job) and the `1024 * 1024` bytes↔MiB pair (incl. Kotlin `L` and float `1024.0` display
    // forms) first, so they are not read as KiB; division like `bytes / 1024` never matches a multiply.
    test: (line) => {
      // A line that is itself a block-comment line (`/* … */` or a ` * …` continuation) is prose;
      // it may document a budget literal without being code.
      if (/^\s*(?:\/\*|\*)/.test(line)) return false;
      let code = line.replace(/\/\/.*$/, '');
      code = code.replace(/\d[\d_]*(?:\.\d+)?[Ll]?\s*\*\s*1024(?:\.\d+)?[Ll]?\s*\*\s*1024(?:\.\d+)?[Ll]?/g, ' ');
      code = code.replace(/1024(?:\.\d+)?[Ll]?\s*\*\s*1024(?:\.\d+)?[Ll]?/g, ' ');
      const multiply = /\b\d[\d_]*(?:\.\d+)?[Ll]?\s*\*\s*1024(?![\d.])(?!\s*\*\s*1024)/.test(code);
      const shift = /\b\d[\d_]*(?:\.\d+)?[Ll]?\s*<<\s*10\b/.test(code);
      return multiply || shift;
    },
    hint: 'hand-written kilobyte size (`N * 1024` / `N << 10`) — take it from packages/contracts/src/budgets.ts (performance.md §2)',
  },
  timeoutLiteral: {
    lang: /\.(tsx?|mjs|swift|kt)$/,
    // Millisecond durations spelled as literal multiplications. The unit may sit directly (`N * 1000`,
    // `N * 60_000`) or be chained (`N * 60 * 1000` matches on its `60 * 1000` tail). `timeIntervalSince1970
    // * 1000` is the seconds→ms epoch conversion, not a timeout; `/ 1000` and `Date.now()` are unit math.
    test: (line) => {
      if (/^\s*(?:\/\*|\*)/.test(line)) return false;
      const code = line.replace(/\/\/.*$/, '').replace(/1970\s*\*\s*(?:1000|1_000)\b/g, '');
      return /\b\d[\d_]*(?:\.\d+)?[Ll]?\s*\*\s*(?:1000|1_000|60_000|60000)\b/.test(code);
    },
    hint: 'hardcoded millisecond timeout/duration (`N * 1000`, `N * 60_000`, `N * 60 * 1000`) — derive it from budgets.ts or document the budget with perf-rules: allow (performance.md §2)',
  },
  moduleCollection: {
    lang: /\.tsx?$/,
    test: (line) => /^(export\s+)?(const|let)\s+\w+(\s*:\s*[^=]+)?\s*=\s*new\s+(Map|Set)\s*(<[^(]*>)?\(\s*\)/.test(line),
    hint: 'module-level Map/Set that grows at runtime — bound it or clear it with its owner (performance.md §3.1)',
  },
  staticDictionary: {
    lang: /\.swift$/,
    test: (line) => /\bstatic\s+(private\s+)?var\s+\w+\s*(:\s*\[[^\]]+:[^\]]+\])?\s*=\s*\[:\]/.test(line),
    hint: 'static mutable dictionary — bound it or clear it with its owner (performance.md §3.1)',
  },
  formatterPerCall: {
    lang: /\.swift$/,
    // A `static` or file-level declaration, or the body of a closure that initializes one, runs once.
    test: (line, previous) => /\b(ISO8601DateFormatter|DateFormatter|NumberFormatter|ByteCountFormatter|DateComponentsFormatter|RelativeDateTimeFormatter|ListFormatter)\(\)|\bNSRegularExpression\(/.test(line)
      && ![line, previous].some((text) => /\bstatic\b|^(private |fileprivate )?(nonisolated\(unsafe\) )?(let|var) /.test(text) && (text === line || /=\s*\{\s*$/.test(text))),
    hint: 'formatter or regular expression built per call — keep one in a `static let` (ios-performance.md §2.5)',
  },
  regexPerCall: {
    lang: /\/(commonMain|appleMain|iosMain|macosMain|nativeMain)\/.*\.kt$/,
    // A constant pattern outside a top-level or `UPPER_CASE` declaration is compiled on every call; patterns built
    // from a value (`${…}`) are left alone.
    test: (line) => /\bRegex\(\s*"/.test(line) && !/\$\{|\$[a-z]/.test(line.slice(line.indexOf('Regex(')))
      && !/^(private |internal )?val \w+|^\s*(private |internal )?(const )?val [A-Z][A-Z0-9_]*\b/.test(line),
    hint: 'Regex compiled per call — Kotlin/Native compiles a pattern far slower than it matches; keep it in a top-level `private val` (ios-performance.md §2.5)',
  },
  webInterval: {
    lang: /^apps\/web\/src\/(?!lib\/use-visible-interval\.ts$).*\.tsx?$/,
    test: (line) => /\bsetInterval\(/.test(line),
    hint: 'setInterval keeps firing in a hidden tab — use useVisibleInterval, or say why with perf-rules: allow (web-performance.md §2.7)',
  },
  iosSizedProgress: {
    lang: /^apps\/mobile\/iosApp\/.*\.swift$/,
    test: (line, previous) => /ProgressView\(\)\s*\.controlSize\(/.test(line.trim()) ||
      (/ProgressView\(\)\s*$/.test(previous) && /^\s*\.controlSize\(/.test(line)),
    hint: 'use a visibility-aware activity indicator (ios-performance.md §2.7)',
  },
  iosRepeatForever: {
    lang: /^apps\/mobile\/iosApp\/.*\.swift$/,
    test: (line) => /\.repeatForever\(/.test(line),
    hint: 'gate animation on visibility and reduced motion (ios-performance.md §2.7)',
  },
  webLocalStorage: {
    lang: /^apps\/web\/src\/.*\.tsx?$/,
    test: (line) => /\blocalStorage\s*\??\.\s*setItem\s*\(/.test(line),
    hint: 'use writeStored for preferences and writeLocalCache for rebuildable caches (performance.md §3.1)',
  },
  standardDefaults: {
    lang: /^apps\/mobile\/iosApp\/Riffet\/.*\.swift$/,
    test: (line) => /\bUserDefaults\.standard\.(set|removeObject)\(/.test(line),
    hint: 'UserDefaults.standard write — each one re-evaluates every @AppStorage; state rewritten during use goes to AppStateDefaults (ios-performance.md §2.2)',
  },
  iosMainStandardDefaults: {
    lang: /^apps\/mobile\/(client|core|shared|terminal)\/src\/iosMain\/.*\.kt$/,
    test: (line) => /\bNSUserDefaults\.standardUserDefaults\b/.test(line.replace(/\/\/.*$/, '')),
    hint: 'NSUserDefaults.standardUserDefaults in iosMain — runtime writes invalidate every @AppStorage in the iPhone app; use suite io.github.riffable.iphone.state (ios-performance.md §2.2)',
  },
  macosMainStandardDefaults: {
    lang: /^apps\/mobile\/(client|core|shared|terminal)\/src\/macosMain\/.*\.kt$/,
    test: (line) => /\bNSUserDefaults\.standardUserDefaults\b/.test(line.replace(/\/\/.*$/, '')),
    hint: 'NSUserDefaults.standardUserDefaults in macosMain — runtime writes invalidate every @AppStorage in the Mac app; use suite io.github.riffable.mac.state',
  },
  kotlinMapBridge: {
    lang: /^apps\/(mobile\/iosApp|macos)\/Riffet\/.*\.swift$/,
    test: (line) => /\.(objectServers|workItemsById|projectNames|defaultProjectSummaries|teamMemberRowStates)\b/.test(line.replace(/\/\/.*$/, '')),
    hint: 'large Kotlin Map accessed from Swift — triggers full-table Dictionary._unconditionallyBridgeFromObjectiveC; use an O(1) Kotlin query or SessionListState overload (ios-performance.md §2.13)',
  },
  iosUnthrottledTimeline: {
    lang: /^apps\/mobile\/iosApp\/Riffet\/.*\.swift$/,
    test: (line) => /\bTimelineView\s*\(\s*\.animation\b/.test(line.replace(/\/\/.*$/, '')),
    hint: 'unthrottled TimelineView(.animation) — drives 120 Hz redraws and saturates RenderBox; use .periodic(from:by:) and stop at 0 Hz when settled, off-screen, or backgrounded (ios-performance.md §2.7)',
  },
  serverHostCapacityProbe: {
    lang: /^apps\/server\/src\/(?!memory\/resource-policy\.ts$|monitor\.ts$|links\/remote-info\.ts$).*\.ts$/,
    test: (line) => /\b(?:os\.)?(?:cpus|availableParallelism)\s*\(/.test(line.replace(/\/\/.*$/, '')),
    hint: 'direct host CPU probe outside resource-policy.ts — consume ServerResourcePolicy so concurrency scales uniformly across tiers (performance.md §3.9)',
  },
  serverHardcodedHeapLimit: {
    lang: /^apps\/server\/src\/.*\.ts$/,
    test: (line) => /--max-old-space-size=\d+/.test(line.replace(/\/\/.*$/, '')),
    hint: 'hardcoded V8 heap limit literal — derive from budgets.ts / ServerResourcePolicy (performance.md §3.9)',
  },
  serverWorkerSpawn: {
    lang: /^apps\/server\/src\/.*\.ts$/,
    test: (line) => {
      const code = line.replace(/\/\/.*$/, '');
      if (/^\s*(\/\*|\*)/.test(code)) return false;
      if (/\bnew\s+Worker\s*\(/.test(code)) return true;
      return /(?<![.\w])fork\s*\(/.test(code) && !/^\s*(?:(?:private|public|protected|async|static)\s+)*fork\s*\(/.test(code);
    },
    hint: 'unreviewed Worker/fork spawn — bound concurrency, heap, and idle exit via ServerResourcePolicy and document with perf-rules: allow (performance.md §3.9)',
  },
};

const allowed = (lines, index) => [lines[index], lines[index - 1] ?? ''].some((line) => line.includes('perf-rules: allow'));

function* walk(dir) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const rel = relative(root, path);
    if (SKIP_DIR.test(rel)) continue;
    const stat = statSync(path);
    if (stat.isDirectory()) yield* walk(path);
    else if (/\.(tsx?|mjs|swift|kt)$/.test(name) && !SKIP_FILE.test(name) && !EXEMPT.has(rel) && !EXEMPT_FILE.test(rel)) yield rel;
  }
}

const counts = Object.fromEntries(Object.keys(RATCHETS).map((kind) => [kind, {}]));
const hits = Object.fromEntries(Object.keys(RATCHETS).map((kind) => [kind, {}]));
const problems = [];

for (const path of [...new Set(SOURCES.flatMap((dir) => [...walk(join(root, dir))]))].sort()) {
  const text = readFileSync(join(root, path), 'utf8');
  const lines = text.split('\n');
  // Only a file that constructs one: a cache made by a helper (`CacheRegistry.cache`) has its limits set there.
  if (path.endsWith('.swift') && /\bNSCache\s*<[^>]*>\s*\(\s*\)/.test(text) && !/\b(countLimit|totalCostLimit)\b/.test(text)) {
    const at = lines.findIndex((line) => /\bNSCache\s*<[^>]*>\s*\(\s*\)/.test(line));
    if (!allowed(lines, at)) problems.push(`${path}:${at + 1}: NSCache without countLimit or totalCostLimit (performance.md §3.1)`);
  }
  for (const [kind, rule] of Object.entries(RATCHETS)) {
    if (!rule.lang.test(path)) continue;
    lines.forEach((line, index) => {
      if (!rule.test(line, lines[index - 1] ?? '') || allowed(lines, index)) return;
      counts[kind][path] = (counts[kind][path] ?? 0) + 1;
      (hits[kind][path] ??= []).push(index + 1);
    });
  }
}

const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : {};
if (update) {
  const first = !existsSync(baselinePath);
  const next = {};
  for (const kind of Object.keys(RATCHETS)) {
    const recorded = baseline[kind] ?? {};
    // A rule brand-new to the baseline bootstraps at its exact current counts; existing rules stay
    // min-only so `--update` can never raise a recorded count.
    const bootstrap = !(kind in baseline);
    const kept = {};
    for (const [path, count] of Object.entries(counts[kind])) {
      if (path in recorded) kept[path] = Math.min(recorded[path], count);
      else if (bootstrap || first || added.has(path)) kept[path] = count;
    }
    next[kind] = Object.fromEntries(Object.entries(kept).sort(([a], [b]) => a.localeCompare(b)));
  }
  writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`perf rules: baselines written (${Object.entries(next).map(([kind, byPath]) => `${kind} ${Object.keys(byPath).length}`).join(', ')} files)`);
} else {
  let lowered = 0;
  for (const [kind, { hint }] of Object.entries(RATCHETS)) {
    const recorded = baseline[kind] ?? {};
    for (const [path, count] of Object.entries(counts[kind])) {
      const limit = recorded[path] ?? 0;
      if (count > limit) problems.push(`${path}:${hits[kind][path].join(',')}: ${hint}; ${count} here, baseline ${limit}${path in recorded ? '' : ' (a file new to the baseline starts at 0)'}`);
    }
    lowered += Object.entries(recorded).filter(([path, limit]) => (counts[kind][path] ?? 0) < limit).length;
  }
  if (lowered && !problems.length) console.log(`perf rules: ${lowered} baseline entr${lowered === 1 ? 'y is' : 'ies are'} now higher than needed; run with --update to lock it in`);
}

if (problems.length) {
  console.error(problems.join('\n'));
  console.error('\nperf rules: a deliberate exception carries `perf-rules: allow <reason>` on the line or the line above.');
  process.exit(1);
}
console.log('perf rules: ok');
