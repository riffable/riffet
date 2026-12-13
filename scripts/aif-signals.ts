/**
 * Pure complexity/duplication signals, effective line counting, generated-file detection,
 * and file-size / module-doc token ratchet evaluators for `scripts/aif.ts` (docs/guide/aif.md §5.1–§5.1.2).
 */

export const LINE_LIMIT = 1000;
export const BASELINE_GRACE = 100;
export const DOC_TOKEN_LIMIT = 2500;
export const DOC_TOKEN_GRACE = 500;

export const SOURCE = /\.(ts|tsx|mts|mjs|swift|kt)$/;
export const TEST = /(\.test\.|\.spec\.|\/test\/|(?:common|jvm|android|ios)(?:Unit|Instrumented)?Test\/|Test\.kt$|Tests?\.swift$|\/fixtures\/)/;
export const TESTING_HELPER = /\/testing\//;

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

export interface Baseline {
  lines: Record<string, number>;
  exempt: Record<string, { limit: number; reason: string }>;
  docTokens?: Record<string, number>;
}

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
  options: { ignoredNames?: ReadonlySet<string>; minNameLength?: number; minSiblings?: number; minBodyLines?: number } = {},
): SiblingDuplicate[] {
  const ignored = options.ignoredNames;
  const minNameLength = options.minNameLength ?? 8;
  const minSiblings = options.minSiblings ?? 2;
  const minBodyLines = options.minBodyLines ?? 1;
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
    .filter((dup) => dup.maxBodyLines >= minBodyLines)
    .sort(
      (a, b) =>
        b.siblings.length * b.maxBodyLines - a.siblings.length * a.maxBodyLines
        || b.siblings.length - a.siblings.length
        || b.maxBodyLines - a.maxBodyLines
        || a.name.localeCompare(b.name),
    );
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
      file !== 'scripts/aif-signals.ts' &&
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

/**
 * Evaluates file line counts against the AIF 2.2 stepped ratchet (docs/guide/aif.md §5.1 & §10):
 * - New/unlisted files passing `limit` fail (`errors`).
 * - Exempt files passing their declared `exempt.limit` fail (`errors`).
 * - Existing baseline files growing past `recorded + baselineGrace` fail (`errors`).
 * - Existing baseline files growing within `recorded + 1 .. recorded + baselineGrace` warn (`warnings`).
 */
export function evaluateFileSizes(
  sizes: ReadonlyMap<string, number>,
  baseline: Baseline,
  options: { limit?: number; baselineGrace?: number; update?: boolean; added?: ReadonlySet<string> } = {},
): { errors: string[]; warnings: string[] } {
  const limit = options.limit ?? LINE_LIMIT;
  const baselineGrace = options.baselineGrace ?? BASELINE_GRACE;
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
        if (lines > recorded + baselineGrace) {
          errors.push(
            `${file}: ${lines} lines, ${lines - recorded} past its baseline of ${recorded} (exceeds +${baselineGrace} grace ceiling; split by hotspot or move new behavior to a dedicated owner)`,
          );
        } else {
          warnings.push(
            `${file}: ${lines} lines, ${lines - recorded} past its baseline of ${recorded} (split by hotspot or land new behavior in a dedicated owner)`,
          );
        }
      }
    } else if (lines > limit && !(update && added.has(file))) {
      errors.push(`${file}: ${lines} lines, the limit for a file not in scripts/aif-baseline.json is ${limit}`);
    }
  }
  return { errors, warnings };
}

/**
 * Evaluates module `AGENTS.md` body token counts against the AIF 2.2 doc-token ratchet:
 * - Docs not in `baseline.docTokens` exceeding `limit` (default 2500) fail (`errors`).
 * - Docs in `baseline.docTokens` exceeding `recorded + grace` (default +500) fail (`errors`).
 * - Docs in `baseline.docTokens` growing within `recorded + 1 .. recorded + grace` warn (`warnings`).
 */
export function evaluateDocTokens(
  docTokenCounts: ReadonlyMap<string, number>,
  baseline: Baseline,
  options: { limit?: number; grace?: number; update?: boolean; added?: ReadonlySet<string> } = {},
): { errors: string[]; warnings: string[] } {
  const limit = options.limit ?? DOC_TOKEN_LIMIT;
  const grace = options.grace ?? DOC_TOKEN_GRACE;
  const update = options.update ?? false;
  const added = options.added ?? new Set<string>();
  const recordedMap = baseline.docTokens ?? {};
  const errors: string[] = [];
  const warnings: string[] = [];
  for (const [doc, count] of docTokenCounts) {
    const recorded = recordedMap[doc];
    if (recorded !== undefined) {
      if (count > recorded && !(update && added.has(doc))) {
        if (count > recorded + grace) {
          errors.push(
            `${doc}: ${count} tokens, ${count - recorded} past its baseline of ${recorded} (exceeds +${grace} grace ceiling; move deep notes to docs/ and keep AGENTS.md concise)`,
          );
        } else {
          warnings.push(
            `${doc}: ${count} tokens, ${count - recorded} past its baseline of ${recorded} (keep module docs concise; move deep notes to docs/)`,
          );
        }
      }
    } else if (count > limit && !(update && added.has(doc))) {
      errors.push(`${doc}: ${count} tokens, the limit for a module doc not in scripts/aif-baseline.json is ${limit}`);
    }
  }
  return { errors, warnings };
}
