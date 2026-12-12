/**
 * The AI-friendly engineering mechanism (docs/guide/aif.md): modules declared in their own AGENTS.md,
 * context handed out by changed path, checks picked by changed path, and fix attribution in CI.
 *
 *   pnpm aif modules                    list the declared modules
 *   pnpm aif context [path...]          rules, co-change hits, recordings and verify commands for the scope
 *   pnpm verify [path...] [--dry-run]   run the module, global and related checks for the scope
 *   pnpm check:modules [--update]       validate declarations, anchors and the file size ratchet
 *   pnpm aif commits <base>..<head>     CI: fix commits without `Missed:` fail (warn before MISSED_REQUIRED_FROM); warn without recordings
 *   pnpm aif hooks                      install the commit-msg hook that refuses a fix commit without `Missed:`
 *   pnpm aif coupling [--days 90]       file pairs in different modules that change together without importing each other
 *   pnpm aif sizes [--days 90]          fix share by file size per language, the hotspots, and the size exemptions
 *   pnpm aif report [--days 30]         weekly report: rework, attribution, review signals, complexity/duplication signals (written outside the repo)
 *
 * A module is a directory whose AGENTS.md starts with front matter carrying `module:`. Its files are the
 * directory minus deeper modules. The scope is the paths given, else the working tree's changes (which
 * may include other sessions' edits in a shared checkout: pass paths to narrow it).
 *
 * File sizes (docs/guide/aif.md §5.1 & §10): a non-test hand-written source file in a module that
 * is not in scripts/aif-baseline.json may not pass LINE_LIMIT (error); a file already recorded in
 * `lines` emits a warning when growing past its baseline rather than failing CI (split by hotspot,
 * not ad-hoc baseline bumps); a file under `exempt` fails if it passes its declared `limit`.
 * `--update` lowers entries and drops the ones back under the limit; `--update --add <path>` also
 * records <path> at its current size. Generated source files (`.generated.` or top-of-file
 * `Generated ... Do not edit` banner) are excluded from the hand-written line ratchet and covered
 * by their `gen:*:check` scripts instead.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, normalize, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = join(root, 'scripts/aif-baseline.json');
const LINE_LIMIT = 1000;
const BODY_LIMIT = 80;
const CONTEXT_TOKENS = 2000;
const SECTIONS = ['职责', '入口', '不变量', '外部行为', '排障'];
const MISSED = ['context', 'co-change', 'external', 'invariant', 'cross-platform', 'logic'];
/** Fix commits authored from this day on must carry `Missed:`; CI only warns about older ones, which cannot be reworded once pushed. */
const MISSED_REQUIRED_FROM = '2026-11-21';
const SOURCE = /\.(ts|tsx|mts|mjs|swift|kt)$/;
const TEST = /(\.test\.|\.spec\.|\/test\/|Test\.kt$|Tests?\.swift$|\/fixtures\/)/;
const TESTING_HELPER = /\/testing\//;
const GENERATED_NAME = /\.generated\./;
const GENERATED_HEADER = /\b(?:generated\s+by|do\s+not\s+edit(?:\s+by\s+hand)?|auto-generated)\b/i;

/** High-complexity zones where `aif context` appends the §5.1.2 simplification reminder. */
const HIGH_COMPLEXITY_ZONES = /(?:^|\/)(?:backends|plugins\/riffet|native|terminal|timeline|web\/src\/app\/session)\//;
export const SIMPLIFICATION_REMINDER = '减法核对：先查同族共用层与上游信号；新增特判/定时器/过渡层前确认能否删旧逻辑（docs/guide/aif.md §5.1.2）';

/** Returns the §5.1.2 simplification reminder when non-test source files touch high-complexity zones. */
export function simplificationReminderFor(files: readonly string[]): string | null {
  return files.some((file) => SOURCE.test(file) && !TEST.test(file) && HIGH_COMPLEXITY_ZONES.test(file))
    ? SIMPLIFICATION_REMINDER
    : null;
}

/** Standard lifecycle/interface entrypoints excluded from cross-sibling duplicate helper detection. */
const GENERIC_HELPER_NAMES = new Set([
  'create', 'send', 'stop', 'poll', 'start', 'close', 'dispose', 'pause', 'read', 'write',
  'reset', 'parse', 'format', 'normalize', 'render', 'init', 'ready', 'load', 'save', 'build',
  'run', 'check', 'main', 'index', 'default', 'register', 'activate', 'deactivate', 'probe',
  'status', 'config', 'launch', 'connect', 'disconnect', 'destroy', 'cleanup', 'handler',
  'resolve', 'match', 'trim', 'compact', 'sha', 'sleep', 'doctorChecks', 'activatePlugin',
]);

const CONTROL_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'constructor', 'super', 'await', 'typeof',
  'function', 'class', 'new', 'delete', 'throw', 'else', 'try', 'finally', 'case', 'default',
  'export', 'import', 'get', 'set',
]);

export interface SiblingDuplicate {
  name: string;
  siblings: string[];
  files: string[];
  maxBodyLines: number;
}

export interface AsyncWaitHotspot {
  file: string;
  count: number;
  breakdown: Record<string, number>;
}

export interface ReportCommit {
  sha: string;
  subject: string;
  body: string;
  files: { file: string; added: number; removed: number }[];
}

export interface PatchGrowthHotspot {
  file: string;
  fixes: number;
  added: number;
  removed: number;
}

export interface ScaffoldingItem {
  label: string;
  total: number;
  fileCount: number;
  topFiles: { file: string; count: number }[];
}

function siblingGroupOf(file: string): string | null {
  const match = /^(apps\/server\/src\/backends\/[^/]+|plugins\/riffet\/[^/]+)\//.exec(file);
  if (!match || match[1] === 'apps/server/src/backends/shared') return null;
  return match[1]!;
}

/** Estimates the line span of a function/method body starting at `startIdx`, skipping parameter-type braces. */
function estimateBodyLines(lines: readonly string[], startIdx: number): number {
  let parenDepth = 0;
  let seenParen = false;
  let braceDepth = 0;
  let inBody = false;
  const limit = Math.min(lines.length, startIdx + 250);
  for (let i = startIdx; i < limit; i++) {
    const line = lines[i]!;
    for (const ch of line) {
      if (!inBody) {
        if (ch === '(') { parenDepth++; seenParen = true; }
        else if (ch === ')' && parenDepth > 0) parenDepth--;
        else if (ch === '{' && (!seenParen || parenDepth === 0)) { inBody = true; braceDepth = 1; }
      } else if (ch === '{') {
        braceDepth++;
      } else if (ch === '}') {
        braceDepth--;
        if (braceDepth <= 0) return i - startIdx + 1;
      }
    }
    if (!inBody && (!seenParen || parenDepth === 0) && line.trimEnd().endsWith(';')) return i - startIdx + 1;
  }
  return 1;
}

/**
 * Finds non-generic helper function names duplicated across >= 2 sibling backends/plugins
 * (`apps/server/src/backends/<name>/` excluding `shared/`, and `plugins/riffet/<name>/`).
 * A candidate must appear as a standalone `function` or `const` arrow in at least one sibling
 * (class methods in other siblings are matched too, while interface-only methods are filtered out).
 */
export function findSiblingDuplicateHelpers(
  sources: ReadonlyArray<{ file: string; text: string }>,
  options: { ignoredNames?: ReadonlySet<string>; minNameLength?: number; minSiblings?: number } = {},
): SiblingDuplicate[] {
  const ignored = options.ignoredNames;
  const minNameLength = options.minNameLength ?? 8;
  const minSiblings = options.minSiblings ?? 2;
  const standaloneNames = new Set<string>();
  const defs = new Map<string, Map<string, { file: string; bodyLines: number }>>();

  for (const { file, text } of sources) {
    if (!/\.(ts|tsx|mts)$/.test(file) || file.endsWith('.d.ts') || TEST.test(file) || TESTING_HELPER.test(file)) continue;
    if (isGeneratedSource(file, text)) continue;
    const sibling = siblingGroupOf(file);
    if (!sibling) continue;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      let match = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[<(]/.exec(line);
      let isStandalone = Boolean(match);
      if (!match) {
        match = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>|function\b)/.exec(line);
        isStandalone = Boolean(match);
      }
      if (!match) {
        const method = /^\s{2}(?:(?:public|private|protected)\s+)?(?:static\s+)?(?:async\s+)?([a-z][A-Za-z0-9_$]*)\s*\(/.exec(line);
        if (method && !/[=;]$/.test(line.trim())) match = method;
      }
      if (!match) continue;
      const name = match[1]!;
      if (CONTROL_KEYWORDS.has(name) || GENERIC_HELPER_NAMES.has(name) || ignored?.has(name)) continue;
      if (name.length < minNameLength || !/[A-Z_]/.test(name.slice(1))) continue;
      if (isStandalone) standaloneNames.add(name);
      let perSibling = defs.get(name);
      if (!perSibling) { perSibling = new Map(); defs.set(name, perSibling); }
      const bodyLines = estimateBodyLines(lines, i);
      const prev = perSibling.get(sibling);
      if (!prev || bodyLines > prev.bodyLines) perSibling.set(sibling, { file, bodyLines });
    }
  }

  return [...defs]
    .filter(([name, perSibling]) => standaloneNames.has(name) && perSibling.size >= minSiblings)
    .map(([name, perSibling]) => {
      const entries = [...perSibling.entries()].sort(([a], [b]) => a.localeCompare(b));
      return {
        name,
        siblings: entries.map(([sibling]) => sibling),
        files: entries.map(([, entry]) => entry.file),
        maxBodyLines: Math.max(...entries.map(([, entry]) => entry.bodyLines)),
      };
    })
    .sort((a, b) => b.siblings.length - a.siblings.length || b.maxBodyLines - a.maxBodyLines || a.name.localeCompare(b.name));
}

const ASYNC_WAIT_PATTERNS: ReadonlyArray<{ key: string; pattern: RegExp }> = [
  { key: 'setTimeout', pattern: /\bsetTimeout\b/g },
  { key: 'setInterval', pattern: /\bsetInterval\b/g },
  { key: 'waitFor', pattern: /\bwaitFor\s*\(/g },
  { key: 'rAF', pattern: /\brequestAnimationFrame\b/g },
  { key: 'MutationObserver', pattern: /\bMutationObserver\b/g },
];

/**
 * Flags non-test TS source files with a high concentration of timer, polling, rAF or MutationObserver calls.
 * Comment-only lines are skipped to reduce doc-comment noise.
 */
export function findAsyncWaitHotspots(
  sources: ReadonlyArray<{ file: string; text: string }>,
  options: { minCount?: number; limit?: number } = {},
): AsyncWaitHotspot[] {
  const minCount = options.minCount ?? 6;
  const limit = options.limit ?? 10;
  const hotspots: AsyncWaitHotspot[] = [];

  for (const { file, text } of sources) {
    if (!/\.(ts|tsx|mts)$/.test(file) || file.endsWith('.d.ts') || TEST.test(file) || TESTING_HELPER.test(file)) continue;
    if (isGeneratedSource(file, text)) continue;
    const code = text.split('\n').filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line)).join('\n');
    const breakdown: Record<string, number> = {};
    let count = 0;
    for (const { key, pattern } of ASYNC_WAIT_PATTERNS) {
      const hits = code.match(pattern)?.length ?? 0;
      if (hits > 0) {
        breakdown[key] = hits;
        count += hits;
      }
    }
    if (count >= minCount) hotspots.push({ file, count, breakdown });
  }

  return hotspots.sort((a, b) => b.count - a.count || a.file.localeCompare(b.file)).slice(0, limit);
}

/**
 * Finds non-test source files touched by >= `minFixes` fix commits in the window whose cumulative fix diff
 * adds at least `minAdded` lines and at least `minRatio` times as many lines as it removes ("patch-only growth").
 */
export function findPatchOnlyGrowthHotspots(
  commits: ReadonlyArray<Pick<ReportCommit, 'subject' | 'files'>>,
  options: { minFixes?: number; minAdded?: number; minRatio?: number; limit?: number; existingFiles?: ReadonlySet<string> } = {},
): PatchGrowthHotspot[] {
  const minFixes = options.minFixes ?? 3;
  const minAdded = options.minAdded ?? 80;
  const minRatio = options.minRatio ?? 2;
  const limit = options.limit ?? 15;
  const stats = new Map<string, { fixes: number; added: number; removed: number }>();

  for (const commit of commits) {
    if (!/^fix[(!:]/.test(commit.subject)) continue;
    const seen = new Set<string>();
    for (const entry of commit.files) {
      const { file } = entry;
      if (!SOURCE.test(file) || file.endsWith('.d.ts') || TEST.test(file) || TESTING_HELPER.test(file)) continue;
      if (options.existingFiles && !options.existingFiles.has(file)) continue;
      const cur = stats.get(file) ?? { fixes: 0, added: 0, removed: 0 };
      if (!seen.has(file)) { cur.fixes += 1; seen.add(file); }
      cur.added += entry.added;
      cur.removed += entry.removed;
      stats.set(file, cur);
    }
  }

  return [...stats]
    .map(([file, entry]) => ({ file, ...entry }))
    .filter((row) => row.fixes >= minFixes && row.added >= minAdded && row.added >= minRatio * row.removed)
    .sort((a, b) => (b.added - b.removed) - (a.added - a.removed) || b.fixes - a.fixes || a.file.localeCompare(b.file))
    .slice(0, limit);
}

const SCAFFOLDING_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: '`agree(`', pattern: /\bagree\s*\(/g },
  { label: '`@deprecated`', pattern: /@deprecated\b/g },
  { label: '`// legacy`', pattern: /\/\/[^\n]*\blegacy\b/gi },
  { label: '`TODO / FIXME`', pattern: /\/\/[^\n]*\b(?:TODO|FIXME)\b/g },
];

/** Counts transitional scaffolding markers across non-test, non-generated source files. */
export function scanScaffoldingInventory(
  sources: ReadonlyArray<{ file: string; text: string }>,
  options: { topN?: number } = {},
): ScaffoldingItem[] {
  const topN = options.topN ?? 5;
  const eligible = sources.filter(
    ({ file, text }) =>
      file !== 'scripts/aif.ts' &&
      SOURCE.test(file) &&
      !file.endsWith('.d.ts') &&
      !TEST.test(file) &&
      !TESTING_HELPER.test(file) &&
      !isGeneratedSource(file, text),
  );

  return SCAFFOLDING_PATTERNS.map(({ label, pattern }) => {
    let total = 0;
    const perFile: { file: string; count: number }[] = [];
    for (const { file, text } of eligible) {
      const count = text.match(pattern)?.length ?? 0;
      if (count > 0) {
        total += count;
        perFile.push({ file, count });
      }
    }
    perFile.sort((a, b) => b.count - a.count || a.file.localeCompare(b.file));
    return { label, total, fileCount: perFile.length, topFiles: perFile.slice(0, topN) };
  });
}

/** Deduces backend/plugin interface method names so duplicate-helper scanning excludes contract overrides. */
function contractMethodNames(): Set<string> {
  const names = new Set<string>();
  for (const file of ['packages/plugin-api/src/agent.ts', 'packages/plugin-api/src/index.ts', 'apps/server/src/backends/types.ts']) {
    const abs = join(root, file);
    if (!existsSync(abs)) continue;
    for (const match of readFileSync(abs, 'utf8').matchAll(/^\s+([a-z][A-Za-z0-9_$]*)\??\s*(?:<[^>]*>)?\s*\(/gm)) names.add(match[1]!);
  }
  return names;
}

/** Returns true for generated source files covered by `gen:*:check` rather than the hand-written size ratchet. */
export function isGeneratedSource(file: string, content: string): boolean {
  if (GENERATED_NAME.test(file)) return true;
  const head = content.split('\n', 6).join('\n');
  return GENERATED_HEADER.test(head);
}

const PACKAGE_LINE = /^package\s+[\w.]+;?$/;
const IMPORT_START = /^(?:@(?:testable|_exported)\s+)?(?:(?:public|internal|private|fileprivate)\s+)?import\s+(?:type\s+)?(?:[\w*{]|['"])/;
const SINGLE_MODULE_IMPORT = /^(?:@(?:testable|_exported)\s+)?(?:(?:public|internal|private|fileprivate)\s+)?import\s+(?:(?:struct|class|enum|protocol|typealias|func|var|let)\s+)?[\w.*]+(?:\s+as\s+\w+)?\s*;?$/;

/**
 * Counts effective code lines in TS/JS, Swift, and Kotlin source files, excluding:
 * - blank / whitespace-only lines
 * - line comments (`// ...`) and block comments (`/* ... *\/`, including nested blocks)
 * - `import` declarations (single- and multi-line) and Kotlin `package` headers
 *
 * Keeps comments, readable formatting, and clean imports free from penalizing the 1000-line ratchet.
 */
export function countEffectiveLines(content: string): number {
  const lines = content.split('\n');
  let count = 0;
  let blockDepth = 0;
  let inTemplate = false;
  let inImport = false;
  for (const raw of lines) {
    const startedInTemplate = inTemplate;
    let code = '';
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!;
      const next = raw[i + 1];
      if (blockDepth > 0) {
        if (ch === '/' && next === '*') { blockDepth++; i++; }
        else if (ch === '*' && next === '/') { blockDepth--; i++; }
        continue;
      }
      if (inTemplate) {
        code += ch;
        if (ch === '\\' && next !== undefined) { code += next; i++; }
        else if (ch === '`') inTemplate = false;
        continue;
      }
      if (quote) {
        code += ch;
        if (ch === '\\' && next !== undefined) { code += next; i++; }
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { blockDepth = 1; i++; continue; }
      if (ch === '"' || ch === "'") { quote = ch; code += ch; continue; }
      if (ch === '`') { inTemplate = true; code += ch; continue; }
      code += ch;
    }
    const trimmed = code.trim();
    if (!trimmed) continue;
    if (!startedInTemplate && !inTemplate) {
      if (inImport) {
        if (/\bfrom\s*['"]/.test(trimmed) || trimmed.endsWith(';')) inImport = false;
        continue;
      }
      if (PACKAGE_LINE.test(trimmed)) continue;
      if (IMPORT_START.test(trimmed)) {
        const done = /\bfrom\s*['"]/.test(trimmed) || /^import\s+['"]/.test(trimmed) || SINGLE_MODULE_IMPORT.test(trimmed);
        if (!done) inImport = true;
        continue;
      }
    }
    count++;
  }
  return count;
}

/** Trees where every source file must belong to a module (docs/guide/aif.md §5.1); more join as they are declared. */
const COVERED = [
  'apps/server/src/',
  'apps/web/src/',
  'packages/contracts/src/',
  'packages/plugin-api/src/',
  'packages/plugin-web/src/',
  'packages/timeline/src/',
  'plugins/',
  'apps/macos/Riffet/',
  'apps/mobile/',
];

/**
 * Global checks by changed path; what AGENTS.md's "改了什么跑什么" table said, in executable form. The
 * module-level ones live in each module's `verify`; the `gen:*:check` ones are derived from the
 * generator scripts (`generatorChecks`).
 */
const GLOBAL_CHECKS: { when: RegExp; run: string }[] = [
  { when: /\.(ts|tsx|mts)$/, run: 'pnpm typecheck' },
  { when: /^(?:apps\/(?:server|web)\/src\/|packages\/|scripts\/check-layers\.mjs)/, run: 'pnpm check:layers' },
  { when: /^apps\/(web|macos|mobile)\//, run: 'pnpm check:design' },
  { when: /^apps\/web\/src\//, run: 'pnpm check:servers' },
  { when: /^apps\/(web|macos|mobile|server)\//, run: 'pnpm check:perf' },
  { when: /^(?:apps\/(?:server\/src|macos\/Riffet)\/|packages\/(?:plugin-api|contracts)\/src\/|plugins\/|scripts\/check-path-rules\.mjs)/, run: 'pnpm check:paths' },
  { when: /^(?:package\.json|pnpm-(?:workspace|lock)\.yaml|scripts\/(?:check-deps\.mjs|(?:runtime-package|third-party-notices)\.ts)|apps\/(?:mobile\/(?:gradle\/libs\.versions\.toml|iosApp\/project\.yml)|macos\/project\.yml)|(?:apps|packages|plugins)\/.*\.(?:[cm]?[jt]s|[jt]sx|css))$/, run: 'pnpm check:deps' },
  { when: /^apps\/web\//, run: 'pnpm check:motion' },
  { when: /^apps\/web\/src\/.*\.tsx$/, run: 'pnpm check:a11y' },
  { when: /^apps\/web\/src\/.*\.tsx?$/, run: 'pnpm i18n:check' },
  { when: /^apps\/mobile\//, run: 'pnpm check:mobile-strings' },
  { when: /^apps\/mobile\/.*\.kt$/, run: 'pnpm check:compose' },
  { when: /^(packages\/plugin|plugins\/|apps\/server\/src\/plugins)/, run: 'pnpm check:plugins' },
  { when: /\.md$/, run: 'pnpm check:docs' },
  { when: /(^|\/)AGENTS\.md$|^scripts\/aif/, run: 'pnpm check:modules' },
  { when: /^(?:apps\/server\/src\/backends\/|plugins\/riffet\/(?:antigravity|cursor|droid)\/|scripts\/cli-compat\/)/, run: 'pnpm cli:compat check-manifest' },
];

/**
 * 真实 CLI + 假 LLM 的投递回归：消息怎么进 CLI、怎么确认、怎么停，只有真实 TUI 能证明。
 * 改到这些路径的非测试源码时重跑对应后端，共用层重跑全部；不需要凭据。三种 TUI 后端会额外扫描折行和折叠边界。
 * 场景取 `docs/guide/cli-compat.md` §3.2 里依赖输入框和按键的那几条。
 */
const DELIVERY_SCENARIOS = 'basic-turn,multiline-boundary,long-paste,paste-boundaries,image-attachment,slash-compact,slash-clear,busy-queue,interrupt-mid-stream,interrupt-and-send,bg-send-after-prose,configure-while-bg,turn-error-settles,healthy-stop,stop-always-releases';
const DELIVERY_CHECKS: { when: RegExp; backend: string }[] = [
  { when: /^apps\/server\/src\/(?:backends\/claude\/|adapters\/cli\/claude-code\.ts$)/, backend: 'claude' },
  { when: /^apps\/server\/src\/backends\/(codex|dsh|pi)\//, backend: '$1' },
  { when: /^plugins\/riffet\/(antigravity|cursor|droid|grok)\//, backend: '$1' },
  { when: /^(?:apps\/server\/src\/(?:native|terminal|backends\/shared)\/|apps\/server\/src\/backends\/[^/]+\.ts$|packages\/plugin-api\/src\/kit\/(?:surface|terminal)|scripts\/cli-compat\/)/, backend: 'all' },
];

function deliveryBackends(files: string[]): string[] {
  const hit = new Set<string>();
  for (const file of files) {
    if (!SOURCE.test(file) || TEST.test(file)) continue;
    for (const check of DELIVERY_CHECKS) {
      const match = check.when.exec(file);
      if (match) hit.add(check.backend === '$1' ? match[1]! : check.backend);
    }
  }
  return hit.has('all') ? ['all'] : [...hit].sort();
}

type CoChange = { when: string; with: string[]; reason: string };
type Module = {
  id: string;
  dir: string;
  doc: string;
  body: string;
  bodyStart: number;
  verify: string[];
  coChange: CoChange[];
  recordings?: string;
};

const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
const tracked = () => git('ls-files', '-co', '--exclude-standard').split('\n').filter(Boolean);
const fail = (problems: string[]) => {
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
};

function frontMatter(text: string): { data: Record<string, unknown>; body: string; bodyStart: number } | null {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!match) return null;
  return { data: (parseYaml(match[1]) ?? {}) as Record<string, unknown>, body: text.slice(match[0].length), bodyStart: match[0].split('\n').length };
}

function loadModules(files = tracked()): { modules: Module[]; problems: string[] } {
  const modules: Module[] = [];
  const problems: string[] = [];
  for (const doc of files.filter((file) => file.endsWith('/AGENTS.md') && existsSync(join(root, file)))) {
    const parsed = frontMatter(readFileSync(join(root, doc), 'utf8'));
    if (!parsed || parsed.data.module === undefined) continue;
    const { data } = parsed;
    const list = (value: unknown, key: string): string[] => {
      if (value === undefined) return [];
      if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return value;
      problems.push(`${doc}: \`${key}\` must be a list of strings`);
      return [];
    };
    const coChange = (Array.isArray(data['co-change']) ? data['co-change'] : data['co-change'] === undefined ? [] : null) as unknown[] | null;
    if (!coChange) problems.push(`${doc}: \`co-change\` must be a list`);
    const rules: CoChange[] = [];
    for (const rule of coChange ?? []) {
      const { when, with: also, reason } = (rule ?? {}) as Record<string, unknown>;
      if (typeof when !== 'string' || !Array.isArray(also) || !also.every((item) => typeof item === 'string') || typeof reason !== 'string') {
        problems.push(`${doc}: each \`co-change\` entry needs \`when\` (path), \`with\` (paths) and \`reason\``);
        continue;
      }
      rules.push({ when, with: also, reason });
    }
    if (typeof data.module !== 'string' || !/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/.test(data.module)) problems.push(`${doc}: \`module\` must be a dotted lowercase id`);
    if (data.layer !== undefined) problems.push(`${doc}: \`layer\` is read from LAYERS in scripts/check-layers.mjs; remove it here`);
    modules.push({
      id: String(data.module),
      dir: posix.dirname(doc),
      doc,
      body: parsed.body,
      bodyStart: parsed.bodyStart,
      verify: list(data.verify, 'verify'),
      coChange: rules,
      recordings: typeof data.recordings === 'string' ? data.recordings : undefined,
    });
  }
  modules.sort((a, b) => b.dir.length - a.dir.length);
  return { modules, problems };
}

/**
 * The server's layers, read from the one place they are declared (`LAYERS` in scripts/check-layers.mjs)
 * rather than repeated in module docs. Empty when that literal cannot be read.
 */
function serverLayers(): [string, string[]][] {
  const text = readFileSync(join(root, 'scripts/check-layers.mjs'), 'utf8');
  const literal = /^const LAYERS = (\[[\s\S]*?\n\]);/m.exec(text)?.[1];
  try { return literal ? JSON.parse(literal.replace(/'/g, '"').replace(/,(\s*\])/g, '$1')) : []; } catch { return []; }
}

/** The layer of a server module directory: an exact entry, then a `dir/*` entry, then the nearest enclosing entry. */
function layerOf(dir: string, layers = serverLayers()): string | undefined {
  const prefix = 'apps/server/src/';
  if (!dir.startsWith(prefix)) return undefined;
  const path = dir.slice(prefix.length);
  const find = (match: (entry: string) => boolean) => layers.find(([, entries]) => entries.some(match))?.[0];
  return find((entry) => entry === path)
    ?? find((entry) => entry.endsWith('/*') && posix.dirname(path) === entry.slice(0, -2))
    ?? [...path.split('/').keys()].reverse().map((at) => path.split('/').slice(0, at).join('/')).filter(Boolean).map((parent) => find((entry) => entry === parent)).find(Boolean);
}

const shellQuote = (value: string) => (/^[\w./:@%+=-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

/**
 * `gen:*:check` scripts and the paths each one depends on: its script, the repo files it imports
 * (transitively within scripts/; a whole package for a file in packages/) and the repo paths written in it, which
 * are its inputs and outputs. Derived on every run, so a new generator needs no entry here.
 */
function generatorChecks(): { run: string; watch: string[] }[] {
  const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts as Record<string, string>;
  const out: { run: string; watch: string[] }[] = [];
  for (const [name, command] of Object.entries(scripts)) {
    if (!/^gen:.*:check$/.test(name)) continue;
    const watch = new Set<string>();
    const queue = [...command.matchAll(/scripts\/[\w.-]+\.(?:ts|mjs)/g)].map((match) => match[0]);
    for (let file; (file = queue.shift()); ) {
      if (watch.has(file) || !existsSync(join(root, file))) continue;
      watch.add(file);
      const text = readFileSync(join(root, file), 'utf8');
      for (const [, spec] of text.matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)) {
        const target = posix.normalize(posix.join(posix.dirname(file), spec!));
        const candidates = [target, target.replace(/\.js$/, '.ts'), `${target}.ts`, `${target}.mjs`, `${target}/index.ts`];
        const found = candidates.find((candidate) => existsSync(join(root, candidate)) && statSync(join(root, candidate)).isFile());
        if (!found || found.startsWith('..')) continue;
        // A package's files import one another freely: any change in it may change what is generated.
        if (found.startsWith('packages/')) watch.add(`${found.split('/').slice(0, 2).join('/')}/`);
        else queue.push(found);
      }
      for (const [, path] of text.matchAll(/['`]((?:apps|packages|scripts|docs|i18n|plugins)\/[^'`*$<>{}\s]+)['`]/g)) watch.add(path!);
    }
    out.push({ run: `pnpm ${name}`, watch: [...watch] });
  }
  return out;
}

const touches = (file: string, watch: string) => file === watch || file.startsWith(watch.endsWith('/') ? watch : `${watch}/`);

/** The deepest module containing `file`. */
const moduleOf = (modules: Module[], file: string) => modules.find((module) => file.startsWith(`${module.dir}/`));

/** Every AGENTS.md between the repo root (exclusive) and `file`, outermost first. */
function guidesFor(file: string, docs: Set<string>): string[] {
  const out: string[] = [];
  for (let dir = posix.dirname(file); dir !== '.' && dir !== ''; dir = posix.dirname(dir)) if (docs.has(`${dir}/AGENTS.md`)) out.unshift(`${dir}/AGENTS.md`);
  return out;
}

/** `path#symbol` → repo path and symbol; paths starting with a top-level entry are repo-relative, others module-relative. */
function anchor(ref: string, base: string): { path: string; symbol?: string } {
  const [path, symbol] = ref.split('#');
  const repoRelative = /^(apps|packages|scripts|docs|plugins)\//.test(path);
  return { path: repoRelative ? path : normalize(join(base, path)).split('\\').join('/'), symbol };
}

const symbolPattern = (symbol: string) => new RegExp(`\\b${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);

function anchorProblem(ref: string, base: string): string | null {
  const { path, symbol } = anchor(ref, base);
  if (!existsSync(join(root, path))) return `\`${ref}\`: ${path} does not exist`;
  if (symbol && statSync(join(root, path)).isFile() && !symbolPattern(symbol).test(readFileSync(join(root, path), 'utf8'))) return `\`${ref}\`: ${symbol} not found in ${path}`;
  return null;
}

/**
 * Anchors in a module body: backticked `file#symbol`, and backticked paths that name a source file or
 * end in `/` (a directory). Protocol method names such as `thread/turns/list` are neither.
 */
const bodyAnchors = (body: string) => [
  ...[...body.matchAll(/`([^`\s]+#[A-Za-z_$][\w$]*)`/g)].map((match) => match[1]!),
  ...[...body.matchAll(/`([\w.-]+(?:\/[\w.-]+)*(?:\.(?:ts|tsx|mts|mjs|swift|kt|json|md)|\/))`/g)].map((match) => match[1]!),
];

/**
 * Negative anchors in Markdown: `<!-- absent: file#symbol -->` (one or more refs, space-separated) after a statement
 * that something is not implemented. The check fails once a ref resolves, by the same rule as a positive anchor, so
 * the statement is updated when the code lands.
 */
function absentAnchorProblems(files: string[]): string[] {
  const problems: string[] = [];
  for (const file of files) {
    if (!file.endsWith('.md') || /^(ref\/|CHANGELOG(\.zh-CN)?\.md$)|(^|\/)node_modules\//.test(file) || !existsSync(join(root, file))) continue;
    let fence: string | null = null;
    readFileSync(join(root, file), 'utf8').split('\n').forEach((text, at) => {
      const marker = /^\s*(```+|~~~+)/.exec(text);
      if (marker) { fence = !fence ? marker[1]![0]! : marker[1]![0] === fence ? null : fence; return; }
      if (fence) return;
      for (const [, list] of text.matchAll(/<!--\s*absent:\s*([^>]*?)\s*-->/g)) {
        const refs = list!.split(/\s+/).filter(Boolean);
        if (!refs.length) problems.push(`${file}:${at + 1}: absent anchor names nothing`);
        for (const ref of refs) if (anchorProblem(ref, '.') === null) problems.push(`${file}:${at + 1}: 文档称未实现，但 ${ref} 已存在，更新这条说法`);
      }
    });
  }
  return problems;
}

function scope(paths: string[]): { files: string[]; note?: string } {
  if (paths.length) {
    const all = tracked();
    const files = paths.flatMap((path) => {
      const clean = relative(root, resolve(process.cwd(), path)).split('\\').join('/').replace(/\/$/, '');
      return existsSync(join(root, clean)) && statSync(join(root, clean)).isDirectory() ? all.filter((file) => file.startsWith(`${clean}/`)) : [clean];
    });
    return { files: [...new Set(files)] };
  }
  // -z: paths are verbatim (no quoting or escapes); a rename is followed by its original path, kept too.
  const fields = git('status', '--porcelain=v1', '-z', '--untracked-files=all').split('\0');
  const files: string[] = [];
  for (let at = 0; at < fields.length; at++) {
    const entry = fields[at]!;
    if (entry.length < 4) continue;
    files.push(entry.slice(3));
    if (/^[RC]/.test(entry)) files.push(fields[++at]!);
  }
  return { files, note: '范围取自工作区的全部改动，可能包含其他会话的修改；传入路径可以缩小范围。' };
}

/** Lines changed in `file` against HEAD, plus hunk headers; the whole file when it is new. */
function changedText(file: string): string {
  try {
    const diff = git('diff', 'HEAD', '-U0', '--', file);
    if (diff) return diff.split('\n').filter((line) => /^(@@|[+-])/.test(line)).join('\n');
  } catch {}
  return existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8') : '';
}

function coChangeHits(modules: Module[], files: string[]) {
  const inScope = new Set(files);
  const hits: { module: Module; rule: CoChange; missing: string[] }[] = [];
  for (const module of modules) {
    for (const rule of module.coChange) {
      const when = anchor(rule.when, module.dir);
      if (!inScope.has(when.path)) continue;
      if (when.symbol && !symbolPattern(when.symbol).test(changedText(when.path))) continue;
      const missing = rule.with.map((ref) => anchor(ref, module.dir).path).filter((path) => !inScope.has(path));
      if (missing.length === rule.with.length) hits.push({ module, rule, missing });
    }
  }
  return hits;
}

function recordingSummary(module: Module): string | null {
  if (!module.recordings) return null;
  const dir = `${module.dir}/${module.recordings}`;
  const files = tracked().filter((file) => file.startsWith(`${dir}/`));
  const cells = new Map<string, Set<string>>();
  for (const file of files) {
    const [channel, version] = file.slice(dir.length + 1).split('/');
    if (!version) continue;
    if (!cells.has(channel)) cells.set(channel, new Set());
    cells.get(channel)!.add(version);
  }
  if (!cells.size) return `录制数据：${dir}/（空）`;
  return `录制数据：${dir}/ — ${[...cells].map(([channel, versions]) => `${channel} ${[...versions].sort().join(', ')}`).join('；')}`;
}

/** A rough token count: CJK characters count one each, the rest one per four characters. */
const tokens = (text: string) => {
  const cjk = text.match(/[\u3000-\u9fff\uff00-\uffef]/g)?.length ?? 0;
  return cjk + Math.ceil((text.length - cjk) / 4);
};

function context(paths: string[]) {
  const { modules, problems } = loadModules();
  if (problems.length) fail(problems);
  const { files, note } = scope(paths);
  if (!files.length) return console.log('范围内没有文件。');
  const docs = new Set(tracked().filter((file) => file.endsWith('AGENTS.md')));
  const touched = new Map<Module, string[]>();
  const guides = new Set<string>();
  for (const file of files) {
    const module = moduleOf(modules, file);
    if (module) touched.set(module, [...(touched.get(module) ?? []), file]);
    // Directory guides and enclosing modules' docs are named, not printed: the module itself is printed in full.
    for (const guide of guidesFor(file, docs)) if (guide !== module?.doc) guides.add(guide);
  }
  const hits = coChangeHits(modules, files);
  const out: string[] = [];
  if (note) out.push(`> ${note}`, '');
  for (const [module] of touched) guides.delete(module.doc);
  if (guides.size) out.push(`目录规则与上级模块（开工前读）：${[...guides].join('、')}`, '');
  const full = [...touched].map(([module, own]) => [`# ${module.id}（${module.doc}，范围内 ${own.length} 个文件）`, module.body.trim(), recordingSummary(module), module.verify.length ? `验证：${module.verify.join('；')}` : null].filter(Boolean).join('\n\n'));
  // Under token pressure, shrink in steps and keep 入口 (landing spots) and 不变量 (state ownership) longest:
  // those two in full with the rest as bullet leads; every bullet as a lead; only those two as leads; headings.
  const PRIORITY = new Set(['入口', '不变量']);
  const lead = (line: string) => line.replace(/^(\s*-\s[^：:。]{0,60}).*$/, '$1…');
  const shrink = (module: Module, own: string[], keep: (section: string) => 'full' | 'lead' | 'drop') => {
    let section = '';
    const kept: string[] = [];
    for (const line of module.body.split('\n')) {
      const heading = /^##\s+(.+?)\s*$/.exec(line);
      if (heading) { section = heading[1]!; kept.push(line); continue; }
      if (!/^\s*-\s/.test(line)) continue;
      const mode = keep(section);
      if (mode !== 'drop') kept.push(mode === 'full' ? line : lead(line));
    }
    return [
      `# ${module.id}（${module.doc}，范围内 ${own.length} 个文件）`,
      ...kept,
      recordingSummary(module),
      module.verify.length ? `验证：${module.verify.join('；')}` : null,
    ].filter(Boolean).join('\n');
  };
  const levels: ((section: string) => 'full' | 'lead' | 'drop')[] = [
    (section) => (PRIORITY.has(section) ? 'full' : 'lead'),
    () => 'lead',
    (section) => (PRIORITY.has(section) ? 'lead' : 'drop'),
    () => 'drop',
  ];
  const shrunk = levels.map((keep) => [...touched].map(([module, own]) => shrink(module, own, keep)));
  const tail: string[] = [];
  for (const { module, rule, missing } of hits) tail.push(`同改：改了 \`${rule.when}\`（${module.id}），还没动 ${missing.map((path) => `\`${path}\``).join('、')}。${rule.reason}`);
  const reminder = simplificationReminderFor(files);
  if (reminder) tail.push(reminder);
  const unowned = files.filter((file) => SOURCE.test(file) && !moduleOf(modules, file));
  if (unowned.length) tail.push(`未归属模块的源文件 ${unowned.length} 个（模块尚未覆盖，按目录规则处理）。`);
  // The cap covers everything printed; the co-change and coverage lines are kept, the module text shrinks.
  const budget = CONTEXT_TOKENS - tokens([...out, ...tail].join('\n'));
  const candidates = [full, ...shrunk].map((parts) => parts.join('\n\n'));
  const bodyText = candidates.find((text) => tokens(text) <= budget);
  out.push(bodyText ?? candidates.at(-1)!);
  if (bodyText !== full.join('\n\n')) out.push('', `（模块说明超过 ${CONTEXT_TOKENS} token，已缩短；全文见模块文档。）`);
  if (tail.length) out.push('', ...tail);
  console.log(out.join('\n').trim());
}

function verify(args: string[]) {
  const dryRun = args.includes('--dry-run');
  const paths = args.filter((arg) => arg !== '--dry-run');
  const { modules, problems } = loadModules();
  if (problems.length) fail(problems);
  const { files, note } = scope(paths);
  if (note) console.log(`> ${note}`);
  if (!files.length) return console.log('范围内没有文件。');
  const commands: string[] = [];
  const add = (command: string) => !commands.includes(command) && commands.push(command);
  for (const module of new Set(files.map((file) => moduleOf(modules, file)).filter((m): m is Module => !!m))) module.verify.forEach(add);
  for (const check of GLOBAL_CHECKS) if (files.some((file) => check.when.test(file))) add(check.run);
  for (const check of generatorChecks()) if (files.some((file) => check.watch.some((watch) => touches(file, watch)))) add(check.run);
  for (const backend of deliveryBackends(files)) add(`pnpm -s cli:compat run ${backend} --installed-only --scenario ${DELIVERY_SCENARIOS}`);
  const related = files.filter((file) => /\.(ts|tsx|mts)$/.test(file) && existsSync(join(root, file)) && !/^(apps\/(macos|mobile))\//.test(file));
  if (related.length) add(`npx vitest related --run --passWithNoTests ${related.map(shellQuote).join(' ')}`);
  const hits = coChangeHits(modules, files);
  for (const { module, rule, missing } of hits) console.log(`warning: 同改：改了 ${rule.when}（${module.id}），还没动 ${missing.join('、')}。${rule.reason}`);
  const baseline = readBaseline();
  for (const file of files) {
    if (!SOURCE.test(file) || TEST.test(file) || !existsSync(join(root, file))) continue;
    const text = readFileSync(join(root, file), 'utf8');
    if (isGeneratedSource(file, text)) continue;
    const recorded = baseline.lines[file];
    if (recorded === undefined) continue;
    const lines = countEffectiveLines(text);
    if (lines > recorded) {
      const diff = diffLineStats(file);
      const delta = diff ? `（本次 +${diff.added} / -${diff.removed}，净增 ${diff.added - diff.removed >= 0 ? '+' : ''}${diff.added - diff.removed}）` : '';
      console.log(`warning: 基线大文件增长：${file} 当前 ${lines} 行（基线 ${recorded} 行）${delta}；请按 AIF 2.0 核对是否应落到已有扩展点或拆出独立所有者（docs/guide/aif.md）。`);
    }
  }
  if (dryRun) return console.log(commands.join('\n'));
  const failed: string[] = [];
  for (const command of commands) {
    console.log(`\n$ ${command}`);
    const result = spawnSync(command, { cwd: root, shell: true, stdio: 'inherit' });
    if (result.status !== 0) failed.push(command);
  }
  console.log(failed.length ? `\n${failed.length} 项失败：\n${failed.map((command) => `  ${command}`).join('\n')}` : `\n${commands.length} 项通过。`);
  process.exit(failed.length ? 1 : 0);
}

function diffLineStats(file: string): { added: number; removed: number } | null {
  try {
    const out = git('diff', '--numstat', 'HEAD', '--', file).trim();
    if (!out) return null;
    const [added, removed] = out.split('\t');
    const a = Number(added), r = Number(removed);
    return Number.isFinite(a) && Number.isFinite(r) ? { added: a, removed: r } : null;
  } catch { return null; }
}

/**
 * Evaluates file line counts against the AIF 2.0 ratchet (docs/guide/aif.md §5.1 & §10):
 * - New/unlisted files passing `limit` fail (`errors`).
 * - Exempt files passing their declared `exempt.limit` fail (`errors`).
 * - Existing baseline files growing past `baseline.lines[file]` warn (`warnings`), not fail.
 */
export function evaluateFileSizes(
  sizes: ReadonlyMap<string, number>,
  baseline: Baseline,
  options: { limit?: number; update?: boolean; added?: ReadonlySet<string> } = {},
): { errors: string[]; warnings: string[] } {
  const limit = options.limit ?? LINE_LIMIT;
  const update = options.update ?? false;
  const added = options.added ?? new Set<string>();
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const [file, lines] of sizes) {
    const exempt = baseline.exempt[file];
    const recorded = baseline.lines[file];
    if (exempt) {
      if (lines > exempt.limit) errors.push(`${file}: ${lines} lines, its exemption allows ${exempt.limit}`);
    } else if (recorded !== undefined) {
      if (lines > recorded && !(update && added.has(file))) {
        warnings.push(`${file}: ${lines} lines, ${lines - recorded} past its baseline of ${recorded} (split by hotspot or land new behavior in a dedicated owner)`);
      }
    } else if (lines > limit && !(update && added.has(file))) {
      errors.push(`${file}: ${lines} lines, the limit for a file not in scripts/aif-baseline.json is ${limit}`);
    }
  }
  return { errors, warnings };
}

function check(args: string[]) {
  const update = args.includes('--update');
  const added = new Set(args.flatMap((arg, at, all) => (arg === '--add' && all[at + 1] ? [all[at + 1]] : [])));
  const files = tracked();
  const { modules, problems } = loadModules(files);
  const ids = new Map<string, string>();
  for (const module of modules) {
    if (ids.has(module.id)) problems.push(`${module.doc}: module id ${module.id} is also declared in ${ids.get(module.id)}`);
    ids.set(module.id, module.doc);
    const headings = [...module.body.matchAll(/^##\s+(.+?)\s*$/gm)].map((match) => match[1]);
    if (headings.join('|') !== SECTIONS.join('|')) problems.push(`${module.doc}: sections must be exactly ## ${SECTIONS.join(' / ## ')} in that order (found: ${headings.join(', ') || 'none'})`);
    const bodyLines = module.body.trim().split('\n').length;
    if (bodyLines > BODY_LIMIT) problems.push(`${module.doc}: body is ${bodyLines} lines, the limit is ${BODY_LIMIT}`);
    for (const ref of bodyAnchors(module.body)) {
      const problem = anchorProblem(ref, module.dir);
      if (problem) problems.push(`${module.doc}: ${problem}`);
    }
    for (const rule of module.coChange) for (const ref of [rule.when, ...rule.with]) {
      const problem = anchorProblem(ref, module.dir);
      if (problem) problems.push(`${module.doc}: co-change ${problem}`);
    }
    if (module.recordings && !existsSync(join(root, module.dir, module.recordings))) problems.push(`${module.doc}: recordings directory ${module.dir}/${module.recordings} does not exist`);
    const scripts = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts as Record<string, string>;
    for (const command of module.verify) {
      const script = /^pnpm (?:run )?([\w:-]+)/.exec(command)?.[1];
      if (script && !scripts[script]) problems.push(`${module.doc}: verify runs pnpm ${script}, which package.json does not define`);
      for (const token of command.split(/\s+/).filter((token) => /^(apps|packages|scripts)\//.test(token))) if (!existsSync(join(root, token))) problems.push(`${module.doc}: verify names ${token}, which does not exist`);
    }
  }
  problems.push(...absentAnchorProblems(files));
  for (const file of files) {
    if (!COVERED.some((prefix) => file.startsWith(prefix)) || !SOURCE.test(file) || TEST.test(file) || !existsSync(join(root, file))) continue;
    if (isGeneratedSource(file, readFileSync(join(root, file), 'utf8'))) continue;
    if (!moduleOf(modules, file)) problems.push(`${file}: belongs to no module; declare one in an enclosing directory's AGENTS.md`);
  }
  const baseline = readBaseline();
  for (const [file, entry] of Object.entries(baseline.exempt)) {
    if (!(entry.limit > LINE_LIMIT) || !entry.reason?.trim()) problems.push(`scripts/aif-baseline.json: the exemption of ${file} needs a limit above ${LINE_LIMIT} and a reason`);
  }
  const sizes = new Map<string, number>();
  for (const file of files) {
    if (!SOURCE.test(file) || TEST.test(file) || !moduleOf(modules, file) || !existsSync(join(root, file))) continue;
    const text = readFileSync(join(root, file), 'utf8');
    if (isGeneratedSource(file, text)) continue;
    sizes.set(file, countEffectiveLines(text));
  }
  const { errors: over, warnings } = evaluateFileSizes(sizes, baseline, { update, added });
  if (update) {
    const next: Record<string, number> = {};
    for (const [file, allowed] of Object.entries(baseline.lines)) {
      const lines = sizes.get(file);
      if (lines !== undefined && lines > LINE_LIMIT) next[file] = added.has(file) ? lines : Math.min(allowed, lines);
    }
    for (const file of added) if ((sizes.get(file) ?? 0) > LINE_LIMIT) next[file] = sizes.get(file)!;
    const exempt = Object.keys(baseline.exempt).length ? { exempt: baseline.exempt } : {};
    writeFileSync(baselinePath, `${JSON.stringify({ lines: Object.fromEntries(Object.entries(next).sort()), ...exempt }, null, 2)}\n`);
  }
  for (const warning of warnings) console.warn(`warning: ${warning}`);
  problems.push(...over);
  if (problems.length) {
    console.error(`modules: ${problems.length} problem(s)`);
    fail(problems);
  }
  console.log(`modules OK (${modules.length} module(s), ${sizes.size} source file(s) under the size ratchet${warnings.length ? `, ${warnings.length} baseline warning(s)` : ''}).`);
}

/** The `Missed:` trailer of a fix commit's message and what is wrong with it; nothing for any other commit. */
function missedOf(message: string): { missed?: string; problem?: string } | undefined {
  const [subject = '', ...body] = message.split('\n');
  if (!/^fix(\(|:|!)/.test(subject)) return undefined;
  const missed = body.map((line) => /^Missed:\s*(.+?)\s*$/i.exec(line)?.[1]).find(Boolean);
  if (!missed) return { problem: `no \`Missed:\` trailer (${MISSED.join(' | ')}); see docs/guide/aif.md §5.6.` };
  if (!missed.split(/[,\s]+/).every((value) => MISSED.includes(value))) return { missed, problem: `\`Missed: ${missed}\` is not one of ${MISSED.join(', ')}.` };
  return { missed };
}

function commits(range: string) {
  if (!range) fail(['usage: pnpm aif commits <base>..<head>']);
  const { modules } = loadModules();
  const say = (level: 'warning' | 'error', message: string) => console.log(process.env.GITHUB_ACTIONS ? `::${level} title=AIF::${message}` : `${level}: ${message}`);
  const warn = (message: string) => say('warning', message);
  const shas = git('log', '--no-merges', '--format=%H', range).split('\n').filter(Boolean);
  let fixes = 0, refused = 0;
  for (const sha of shas) {
    const message = git('log', '-1', '--format=%B', sha);
    const [subject] = message.split('\n');
    const fix = missedOf(message);
    if (!fix) continue;
    fixes++;
    const short = `${sha.slice(0, 9)} ${subject}`;
    const missed = fix.missed;
    // The author date survives a rebase, so a commit made before the rule is not held to it afterwards.
    const required = git('log', '-1', '--format=%aI', sha).slice(0, 10) >= MISSED_REQUIRED_FROM;
    if (fix.problem) { say(required ? 'error' : 'warning', `${short}: ${fix.problem}`); if (required) refused++; }
    const changed = git('show', '--name-only', '--format=', sha).split('\n').filter(Boolean);
    for (const module of modules.filter((m) => m.recordings)) {
      const recordings = `${module.dir}/${module.recordings}/`;
      const parsing = changed.filter((file) => file.startsWith(`${module.dir}/`) && SOURCE.test(file) && !TEST.test(file));
      if (parsing.length && !changed.some((file) => file.startsWith(recordings)) && (!missed || /external/.test(missed))) {
        warn(`${short}: changes ${module.id} (${parsing.length} source file(s)) without touching ${recordings}; a fix to how CLI output is read needs a recording (docs/guide/aif.md §5.4), ignore this otherwise.`);
      }
    }
  }
  console.log(`${shas.length} commit(s) in ${range}, ${fixes} fix(es) checked.`);
  if (refused) process.exit(1);
}

/** The commit-msg hook: refuses a fix commit whose message has no valid `Missed:` trailer. */
function commitMsg(file: string) {
  if (!file) fail(['usage: pnpm aif commit-msg <message file>']);
  // Git strips comment lines and everything under the scissors line after this hook has run.
  const text = readFileSync(file, 'utf8').split(/^# -+ >8 -+$/m)[0]!;
  const fix = missedOf(text.split('\n').filter((line) => !line.startsWith('#')).join('\n').trimStart());
  if (fix?.problem) fail([`commit refused: ${fix.problem}`]);
}

const HOOK = `#!/bin/sh
# Installed by \`pnpm aif hooks\` (docs/guide/aif.md §5.6): a fix commit says what was missing.
[ -x node_modules/.bin/tsx ] || exit 0
exec node_modules/.bin/tsx scripts/aif.ts commit-msg "$1"
`;

/**
 * Writes `.git/hooks/commit-msg`, then asks the hook git would really run to judge a fix commit with no trailer:
 * with `core.hooksPath` set (a company-wide hook directory), ours runs only if the hook there calls it.
 */
function installHooks() {
  const hooks = resolve(root, git('rev-parse', '--git-common-dir').trim(), 'hooks');
  const target = join(hooks, 'commit-msg');
  if (existsSync(target) && readFileSync(target, 'utf8') !== HOOK && !readFileSync(target, 'utf8').includes('pnpm aif hooks')) {
    fail([`${relative(root, target)} already exists and is not ours; call \`node_modules/.bin/tsx scripts/aif.ts commit-msg "$1"\` from it.`]);
  }
  mkdirSync(hooks, { recursive: true });
  writeFileSync(target, HOOK);
  chmodSync(target, 0o755);
  let effective = hooks;
  try { effective = resolve(root, git('config', '--type=path', '--get', 'core.hooksPath').trim()); } catch { /* unset: git runs .git/hooks */ }
  const probe = join(mkdtempSync(join(tmpdir(), 'aif-hook-')), 'message');
  writeFileSync(probe, 'fix: probe\n');
  const run = existsSync(join(effective, 'commit-msg')) ? spawnSync(join(effective, 'commit-msg'), [probe], { cwd: root, encoding: 'utf8' }) : undefined;
  rmSync(dirname(probe), { recursive: true, force: true });
  console.log(`installed ${relative(root, target)}`);
  if (run && run.status !== 0 && /Missed/.test(`${run.stdout}${run.stderr}`)) console.log('in effect: a fix commit without `Missed:` is refused.');
  else fail([`not in effect: core.hooksPath is ${effective}, and its commit-msg hook does not call .git/hooks/commit-msg. Call it from there, or unset core.hooksPath for this repository.`]);
}

/** The relative imports of a source file, resolved to repo paths (extension-less and `.js` specifiers included). */
function importsOf(file: string): Set<string> {
  const out = new Set<string>();
  if (!existsSync(join(root, file))) return out;
  for (const [, spec] of readFileSync(join(root, file), 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const target = posix.normalize(posix.join(posix.dirname(file), spec!));
    out.add(target.replace(/\.(js|mjs)$/, ''));
  }
  return out;
}

/**
 * Change coupling (docs/guide/aif.md §5.2): source files in different modules (or areas outside the
 * modules) changed by the same commits while neither imports the other. Commits touching more than
 * 30 source files are left out: a sweep says nothing about a pair.
 */
function couplingRows(days: number) {
  const { modules } = loadModules();
  const ownerOf = (file: string) => moduleOf(modules, file)?.id ?? file.split('/').slice(0, file.startsWith('apps/') ? 2 : 1).join('/');
  const log = git('log', `--since=${days}.days`, '--no-merges', '--format=@@%h', '--name-only');
  const changes = new Map<string, number>();
  const pairs = new Map<string, number>();
  for (const block of log.split('@@').slice(1)) {
    const files = [...new Set(block.split('\n').slice(1).filter((file) => SOURCE.test(file) && !TEST.test(file) && existsSync(join(root, file))))];
    if (files.length < 2 || files.length > 30) continue;
    for (const file of files) changes.set(file, (changes.get(file) ?? 0) + 1);
    for (let a = 0; a < files.length; a++) for (let b = a + 1; b < files.length; b++) {
      if (ownerOf(files[a]!) === ownerOf(files[b]!)) continue;
      const key = [files[a], files[b]].sort().join('\0');
      pairs.set(key, (pairs.get(key) ?? 0) + 1);
    }
  }
  return [...pairs].map(([key, together]) => {
    const [a, b] = key.split('\0') as [string, string];
    const strength = together / Math.min(changes.get(a)!, changes.get(b)!);
    return { a, b, together, strength, ownerA: ownerOf(a), ownerB: ownerOf(b) };
  }).filter((row) => row.together >= 3 && row.strength >= 0.5)
    .filter((row) => !importsOf(row.a).has(row.b.replace(/\.(ts|tsx|mts|mjs)$/, '')) && !importsOf(row.b).has(row.a.replace(/\.(ts|tsx|mts|mjs)$/, '')))
    .sort((x, y) => y.together * y.strength - x.together * x.strength).slice(0, 25);
}
const COUPLING_TITLE = (days: number) => `变更耦合（近 ${days} 天，跨模块，互不导入，共同修改 ≥ 3 次且占较少一方的一半以上）`;
const COUPLING_HINT = '跨端契约（服务端 ↔ 客户端）的耦合是预期的；其余每一对先找原因：能从结构上消除就消除，消除不了写成同改规则，找不到原因就复核模块边界。';
const couplingLine = (row: ReturnType<typeof couplingRows>[number]) => `${String(row.together).padStart(3)}× ${(row.strength * 100).toFixed(0).padStart(3)}%  ${row.a} [${row.ownerA}]  ↔  ${row.b} [${row.ownerB}]`;

function coupling(args: string[]) {
  const days = Number(args[args.indexOf('--days') + 1]) || 90;
  const rows = couplingRows(days);
  console.log(`${COUPLING_TITLE(days)}：`);
  for (const row of rows) console.log(couplingLine(row));
  if (!rows.length) console.log('（无）');
  console.log(`\n${COUPLING_HINT}`);
}

interface Baseline { lines: Record<string, number>; exempt: Record<string, { limit: number; reason: string }> }
function readBaseline(): Baseline {
  const read = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) as Partial<Baseline> : {};
  return { lines: read.lines ?? {}, exempt: read.exempt ?? {} };
}

/**
 * Whether size goes with rework here, per language, so LINE_LIMIT stays a measured line rather than a
 * guess: for files changed at least three times in the window, the share of fix commits by size bucket.
 * It is a correlation (the large files are also the central ones), read as a trend. Then the hotspots,
 * changes × lines, which decide what to split, and the exemptions with their reasons.
 */
/** Non-test source files changed at least three times in the window, with their size and fix count. */
function churn(days: number) {
  const log = git('log', `--since=${days}.days`, '--no-merges', '--format=@@%s', '--name-only');
  const touched = new Map<string, { changes: number; fixes: number }>();
  for (const block of log.split('@@').slice(1)) {
    const [subject = '', ...files] = block.split('\n');
    const fix = /^fix[(!:]/.test(subject);
    for (const file of new Set(files)) {
      if (!SOURCE.test(file) || TEST.test(file) || !existsSync(join(root, file))) continue;
      const entry = touched.get(file) ?? { changes: 0, fixes: 0 };
      entry.changes += 1; entry.fixes += fix ? 1 : 0;
      touched.set(file, entry);
    }
  }
  return [...touched].filter(([, entry]) => entry.changes >= 3).flatMap(([file, entry]) => {
    const text = readFileSync(join(root, file), 'utf8');
    if (isGeneratedSource(file, text)) return [];
    return [{ file, lines: countEffectiveLines(text), ...entry, language: /\.swift$/.test(file) ? 'Swift' : /\.kt$/.test(file) ? 'Kotlin' : 'TypeScript' }];
  });
}

function sizes(args: string[]) {
  const days = Number(args[args.indexOf('--days') + 1]) || 90;
  const rows = churn(days);
  const buckets: Array<[string, number, number]> = [['< 300', 0, 300], [`300–${LINE_LIMIT}`, 300, LINE_LIMIT], [`${LINE_LIMIT}–1500`, LINE_LIMIT, 1500], ['≥ 1500', 1500, Infinity]];
  console.log(`文件大小与修复比例（近 ${days} 天，改动 ≥ 3 次的非测试文件；相关不等于因果）：`);
  for (const language of ['TypeScript', 'Swift', 'Kotlin']) {
    const own = rows.filter((row) => row.language === language);
    if (!own.length) continue;
    console.log(`  ${language}`);
    for (const [label, low, high] of buckets) {
      const group = own.filter((row) => row.lines >= low && row.lines < high);
      if (!group.length) continue;
      const share = group.reduce((sum, row) => sum + row.fixes, 0) / group.reduce((sum, row) => sum + row.changes, 0);
      console.log(`    ${label.padEnd(9)} ${String(group.length).padStart(4)} 个文件  修复占比 ${(share * 100).toFixed(0).padStart(3)}%`);
    }
  }
  console.log('\n热点（改动次数 × 行数，前 15；拆分按这里排，而不是按行数）：');
  for (const row of [...rows].sort((a, b) => b.changes * b.lines - a.changes * a.lines).slice(0, 15)) {
    console.log(`  ${String(row.changes).padStart(3)} 次  ${String(row.fixes).padStart(3)} fix  ${String(row.lines).padStart(5)} 行  ${row.file}`);
  }
  const { exempt } = readBaseline();
  console.log('\n豁免（复核原因是否仍成立）：');
  for (const [file, entry] of Object.entries(exempt)) console.log(`  ${file}（上限 ${entry.limit}）：${entry.reason}`);
  if (!Object.keys(exempt).length) console.log('  （无）');
}

/** The role hosts of docs/guide/aif.md §5.1.1: composition hosts, feature coordinators and the web transport. */
const ROLE_HOSTS = [
  { file: 'apps/server/src/app.ts', client: 'server' },
  { file: 'apps/web/src/app/Workbench.tsx', client: 'web' },
  { file: 'apps/web/src/app/terminal/NativeSession.tsx', client: 'web' },
  { file: 'apps/web/src/lib/api.ts', client: 'web' },
  { file: 'apps/macos/Riffet/App/Workbench.swift', client: 'mac' },
  { file: 'apps/macos/Riffet/Features/Transcript/TranscriptController.swift', client: 'mac' },
  { file: 'apps/mobile/shared/src/commonMain/kotlin/riffet/ui/app/RiffetApp.kt', client: 'mobile' },
  { file: 'apps/mobile/client/src/commonMain/kotlin/riffet/ui/state/SessionStore.kt', client: 'mobile' },
];

/**
 * The weekly report (docs/guide/aif.md §5.8): rework and fix attribution per module, the review signals of
 * §5.1.1, role-host growth, hotspots, change coupling, recordings and exemptions. Written outside the
 * repository (it is public; the report is the reader's own trend data).
 */
function report(args: string[]) {
  const days = Number(args[args.indexOf('--days') + 1]) || 30;
  const outArg = args.includes('--out') ? args[args.indexOf('--out') + 1] : undefined;
  const { modules, problems } = loadModules();
  if (problems.length) fail(problems);
  const since = `--since=${days}.days`;
  const commitsIn: ReportCommit[] = git('log', since, '--no-merges', '--numstat', '--format=%x1e%h%x1f%s%x1f%B%x1f').split('\x1e').slice(1).map((record) => {
    const [sha = '', subject = '', body = '', stats = ''] = record.split('\x1f');
    const files = stats.split('\n').flatMap((line) => {
      const [added, removed, path] = line.split('\t');
      // A rename prints as `dir/{old => new}/file` or `old => new`; count it under the new path.
      const file = path?.replace(/\{[^{}]*? => ([^{}]*)\}/g, '$1').replace(/^.* => /, '').replace(/\/{2,}/g, '/');
      return file ? [{ file, added: Number(added) || 0, removed: Number(removed) || 0 }] : [];
    });
    return { sha, subject, body, files };
  });
  const isFix = (commit: ReportCommit) => /^fix[(!:]/.test(commit.subject);
  const isFeat = (commit: ReportCommit) => /^feat[(!:]/.test(commit.subject);
  const out: string[] = [`# AIF 报告（近 ${days} 天，${new Date().toISOString().slice(0, 10)}）`, '', `${commitsIn.length} 个提交，fix ${commitsIn.filter(isFix).length} 个。指标只看趋势，不设门槛（§2）。`];

  // Rework and attribution per module.
  const perModule = new Map<string, { commits: number; fixes: number; missed: Map<string, string[]> }>();
  for (const commit of commitsIn) {
    const owners = new Set(commit.files.filter(({ file }) => SOURCE.test(file) && !TEST.test(file)).map(({ file }) => moduleOf(modules, file)?.id).filter((id): id is string => !!id));
    const missed = isFix(commit) ? missedOf(`${commit.subject}\n${commit.body}`)?.missed : undefined;
    for (const id of owners) {
      const entry = perModule.get(id) ?? { commits: 0, fixes: 0, missed: new Map() };
      entry.commits += 1;
      if (isFix(commit)) {
        entry.fixes += 1;
        for (const kind of (missed ?? '未标注').split(/[,\s]+/).filter(Boolean)) entry.missed.set(kind, [...(entry.missed.get(kind) ?? []), commit.sha]);
      }
      perModule.set(id, entry);
    }
  }
  out.push('', '## 模块返工与修复归因', '', '| 模块 | 提交 | fix | 返工率 | 归因 |', '|---|---:|---:|---:|---|');
  for (const [id, entry] of [...perModule].sort(([, a], [, b]) => b.fixes - a.fixes || b.commits - a.commits)) {
    const missed = [...entry.missed].map(([kind, shas]) => `${kind} ${shas.length}`).join('，') || '—';
    out.push(`| ${id} | ${entry.commits} | ${entry.fixes} | ${((entry.fixes / entry.commits) * 100).toFixed(0)}% | ${missed} |`);
  }

  // Review signals (§5.1.1): what a reviewer should open, not a gate. A module's three latest attributed fixes
  // sharing one kind is a streak; the kinds' remedies are in §5.6.
  const signals: string[] = [];
  for (const [id, entry] of perModule) {
    const position = (sha: string) => commitsIn.findIndex((commit) => commit.sha === sha);
    const kindsOf = new Map<string, Set<string>>();
    for (const [kind, shas] of entry.missed) if (kind !== '未标注') for (const sha of shas) kindsOf.set(sha, (kindsOf.get(sha) ?? new Set()).add(kind));
    const latest = [...kindsOf.keys()].sort((a, b) => position(a) - position(b)).slice(0, 3);
    const shared = latest.length === 3 ? [...kindsOf.get(latest[0]!)!].filter((kind) => kind !== 'logic' && latest.every((sha) => kindsOf.get(sha)!.has(kind))) : [];
    if (shared.length) signals.push(`${id}：最近 3 个 fix 都归因为 \`${shared.join('、')}\`（${latest.join(' ')}），按 §5.6 加强对应环节。`);
  }
  const baseline = readBaseline();
  for (const [file, recorded] of Object.entries(baseline.lines)) {
    if (!existsSync(join(root, file))) continue;
    const text = readFileSync(join(root, file), 'utf8');
    const lines = countEffectiveLines(text);
    if (lines > recorded) signals.push(`基线文件增长：${file} ${recorded} → ${lines} 行，核对新增内容的所有者（§5.1.1 所有权五问）。`);
  }
  const hostGrowth = ROLE_HOSTS.flatMap(({ file, client }) => {
    if (!existsSync(join(root, file))) return [];
    const changes = commitsIn.flatMap((commit) => commit.files.filter((entry) => entry.file === file));
    return [{ file, client, commits: changes.length, added: changes.reduce((n, e) => n + e.added, 0), removed: changes.reduce((n, e) => n + e.removed, 0) }];
  });
  for (const host of hostGrowth) if (host.added - host.removed >= 300) signals.push(`宿主净增长：${host.file} +${host.added - host.removed} 行（${host.commits} 个提交），核对是否有新状态或生命周期应移出宿主。`);
  // Hosts of one client touched by one feature: the shape of "the same action written once per layout".
  const feats = commitsIn.filter(isFeat);
  const hostsOf = (commit: ReportCommit) => ROLE_HOSTS.filter(({ file }) => commit.files.some((entry) => entry.file === file));
  const sameClient = feats.filter((commit) => {
    const clients = hostsOf(commit).map(({ client }) => client).filter((client) => client !== 'server');
    return clients.length !== new Set(clients).size;
  });
  for (const commit of sameClient.slice(0, 8)) signals.push(`同一端的多个宿主在一个 feat 里一起改：${commit.sha} ${commit.subject}（${hostsOf(commit).map(({ file }) => file.split('/').pop()).join('、')}），核对同一动作是否写了两份。`);
  if (sameClient.length > 8) signals.push(`……另有 ${sameClient.length - 8} 个同类 feat。`);
  out.push('', '## Review 信号', '', ...(signals.length ? signals.map((line) => `- ${line}`) : ['（无）']));
  const untagged = commitsIn.filter((commit) => isFix(commit) && !missedOf(`${commit.subject}\n${commit.body}`)?.missed).length;
  if (untagged) out.push('', `${untagged} 个 fix 没有 \`Missed:\` 尾注（${MISSED_REQUIRED_FROM} 之前的提交不要求），不计入归因信号。`);
  out.push('', '「两种模式新增相似 JSX」「同一副作用出现两处」「增长集中在转发壳」需要读代码判断，从上面的宿主增长和同端多宿主 feat 入手。');

  // Role-host growth and the 2.0 effect measure: role hosts touched per feature commit.
  out.push('', '## 宿主与入口数', '', '| 宿主 | 提交 | 增 | 删 |', '|---|---:|---:|---:|');
  for (const host of hostGrowth) out.push(`| ${host.file} | ${host.commits} | ${host.added} | ${host.removed} |`);
  const mean = feats.length ? feats.reduce((sum, commit) => sum + hostsOf(commit).length, 0) / feats.length : 0;
  out.push('', `feat 提交 ${feats.length} 个，平均每个改动 ${mean.toFixed(2)} 个宿主；同一端改动多个宿主的 ${sameClient.length} 个（§5.1.1「同类改动修改入口数」，看趋势，越低越好）。`);

  // Complexity & duplication signals (§5.1.2): trend/review signals deduced from code & git history, not CI gates.
  const trackedFiles = tracked();
  const existingSourceFiles = new Set(trackedFiles.filter((file) => SOURCE.test(file) && existsSync(join(root, file))));
  const sourceTexts = [...existingSourceFiles]
    .filter((file) => !file.endsWith('.d.ts') && !TEST.test(file) && !TESTING_HELPER.test(file))
    .map((file) => ({ file, text: readFileSync(join(root, file), 'utf8') }));
  const siblingDups = findSiblingDuplicateHelpers(sourceTexts, { ignoredNames: contractMethodNames() });
  const asyncWaitHotspots = findAsyncWaitHotspots(sourceTexts);
  const patchGrowthHotspots = findPatchOnlyGrowthHotspots(commitsIn, { existingFiles: existingSourceFiles });
  const scaffolding = scanScaffoldingInventory(sourceTexts);

  out.push('', '## 复杂度与重复信号', '', '用于周报分诊与重构排期，不设综合分、不阻塞合入（§5.1.2）。');
  out.push('', `### 同族重复函数候选（跨 ≥ 2 个后端/插件，共 ${siblingDups.length} 项，前 20）`, '');
  if (siblingDups.length) {
    out.push('| 函数 | 同族数 | 最大行数 | 位置 |', '|---|---:|---:|---|');
    for (const dup of siblingDups.slice(0, 20)) out.push(`| \`${dup.name}\` | ${dup.siblings.length} | ${dup.maxBodyLines} | ${dup.files.join('，')} |`);
  } else {
    out.push('（无）');
  }
  out.push('', '### 异步等待与轮询热点（非测试 TS 文件 ≥ 6 处，前 10）', '');
  if (asyncWaitHotspots.length) {
    out.push('| 次数 | 分布 | 文件 |', '|---:|---|---|');
    for (const row of asyncWaitHotspots) {
      const detail = Object.entries(row.breakdown).map(([key, n]) => `${key} ${n}`).join('，');
      out.push(`| ${row.count} | ${detail} | ${row.file} |`);
    }
  } else {
    out.push('（无）');
  }
  out.push('', `### 只增不减 fix 热点（近 ${days} 天，≥ 3 次 fix、新增 ≥ 80 行且增 ≥ 2×删，前 15）`, '');
  if (patchGrowthHotspots.length) {
    out.push('| fix | 增 | 删 | 文件 |', '|---:|---:|---:|---|');
    for (const row of patchGrowthHotspots) out.push(`| ${row.fixes} | +${row.added} | -${row.removed} | ${row.file} |`);
  } else {
    out.push('（无）');
  }
  out.push('', '### 过渡脚手架留存', '', '| 模式 | 总计 | 文件数 | 主要文件 |', '|---|---:|---:|---|');
  for (const item of scaffolding) {
    const top = item.topFiles.length ? item.topFiles.map(({ file, count }) => `${file}（${count}）`).join('，') : '—';
    out.push(`| ${item.label} | ${item.total} | ${item.fileCount} | ${top} |`);
  }

  // Hotspots, coupling, recordings, exemptions.
  out.push('', '## 热点（改动次数 × 行数，前 20）', '', '| 改动 | fix | 行数 | 文件 |', '|---:|---:|---:|---|');
  for (const row of churn(days).sort((a, b) => b.changes * b.lines - a.changes * a.lines).slice(0, 20)) out.push(`| ${row.changes} | ${row.fixes} | ${row.lines} | ${row.file} |`);
  const couplings = couplingRows(days);
  out.push('', `## ${COUPLING_TITLE(days)}`, '', ...(couplings.length ? ['```', ...couplings.map(couplingLine), '```'] : ['（无）']), '', COUPLING_HINT);
  out.push('', '## 录制数据', '');
  for (const module of modules.filter((m) => m.recordings)) out.push(`- ${module.id}：${recordingSummary(module) ?? '（无）'}`);
  out.push('', '## 豁免（复核原因是否仍成立）', '');
  for (const [file, entry] of Object.entries(baseline.exempt)) out.push(`- ${file}（上限 ${entry.limit}）：${entry.reason}`);
  if (!Object.keys(baseline.exempt).length) out.push('（无）');
  out.push('', '首次编辑前调用数与验证失败数要等 `tool_calls` 记录目标路径（§2、阶段 2），本报告暂不含。');

  const dir = outArg ? resolve(outArg) : join(homedir(), '.local/share/riffet/aif');
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `report-${new Date().toISOString().slice(0, 10)}.md`);
  writeFileSync(target, `${out.join('\n')}\n`);
  console.log(`${target}\n${signals.length} 条 Review 信号；feat 平均改动 ${mean.toFixed(2)} 个宿主，同一端多宿主 ${sameClient.length} 个。`);
}

const isMain = Boolean(process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'modules') {
    const { modules, problems } = loadModules();
    if (problems.length) fail(problems);
    const layers = serverLayers();
    for (const module of [...modules].sort((a, b) => a.id.localeCompare(b.id))) {
      const layer = layerOf(module.dir, layers);
      console.log(`${module.id.padEnd(32)} ${module.dir}${layer ? `  [${layer}]` : ''}`);
    }
  } else if (command === 'context') context(rest);
  else if (command === 'verify') verify(rest);
  else if (command === 'check') check(rest);
  else if (command === 'commits') commits(rest[0]);
  else if (command === 'commit-msg') commitMsg(rest[0]);
  else if (command === 'hooks') installHooks();
  else if (command === 'coupling') coupling(rest);
  else if (command === 'sizes') sizes(rest);
  else if (command === 'report') report(rest);
  else {
    console.error('usage: tsx scripts/aif.ts modules | context [path...] | verify [path...] [--dry-run] | check [--update [--add <path>]] | commits <base>..<head> | hooks | coupling [--days N] | sizes [--days N] | report [--days N] [--out dir]');
    process.exit(2);
  }
}
