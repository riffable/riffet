import { existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { canonicalPathSync, isWithinPath } from '@riffet/plugin-api/kit';

const DEFAULT_MAX_SESSIONS = 256;
const DEFAULT_MAX_DOC_CACHE = 256;
const DEFAULT_MAX_TOKENS = 500;
const DEFAULT_MAX_ANCESTOR_DEPTH = 16;
const MIN_TRUNCATED_BULLET_TOKENS = 20;

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---(?:\n|$)/;
const HEADING_RE = /^##\s+(.+?)\s*$/;
const FENCE_RE = /^\s*(?:```|~~~)/;
const BULLET_RE = /^\s*[-*]\s+(.*)$/;
const ENTRY_HEADING_RE = /^(?:入口|entries|entry(?:\s+points?)?)$/i;
const INVARIANT_HEADING_RE = /^(?:不变量|invariants?)$/i;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const BACKTICK_SPAN_RE = /`([^`\n]+)`/g;
const CJK_RE = /[　-鿿＀-￯]/g;

export interface CoChangeRule {
  when: string;
  with: string[];
  reason: string;
}

export interface ParsedModuleDoc {
  id: string;
  entriesHeading: string;
  entries: string[];
  invariantsHeading: string;
  invariants: string[];
  coChange: CoChangeRule[];
}

export interface ModuleContextInjectorOptions {
  /** Maximum number of session scopes kept in the dedup LRU cache. Default: 256. */
  maxSessions?: number;
  /** Maximum number of parsed module docs kept in the file cache. Default: 256. */
  maxDocCache?: number;
  /** Token budget per injected module snippet. Default: 500. */
  maxTokens?: number;
  /** Maximum ancestor directories walked upward from target file's directory. Default: 12. */
  maxAncestorDepth?: number;
  /** Environment reader (defaults to `process.env`). */
  env?: () => NodeJS.ProcessEnv;
}

interface CachedDoc {
  mtimeMs: number;
  size: number;
  parsed: ParsedModuleDoc | null;
}

/** Rough token count matching AIF CLI: CJK characters count 1 each, all other characters 1 per 4. */
export function estimateTokens(text: string): number {
  const cjk = text.match(CJK_RE)?.length ?? 0;
  return cjk + Math.ceil((text.length - cjk) / 4);
}

function toPosix(pathValue: string): string {
  return pathValue.split(sep).join('/');
}

function parseCoChange(raw: unknown): CoChangeRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: CoChangeRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const when = typeof record.when === 'string' ? record.when.trim() : '';
    const rawWith = record.with;
    const also = Array.isArray(rawWith)
      ? rawWith.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).map((entry) => entry.trim())
      : typeof rawWith === 'string' && rawWith.trim().length > 0
        ? [rawWith.trim()]
        : [];
    const reason = typeof record.reason === 'string' ? record.reason.trim() : '';
    if (!when || also.length === 0) continue;
    rules.push({ when, with: also, reason });
  }
  return rules;
}

function parseModuleDoc(content: string): ParsedModuleDoc | null {
  const normalized = content.replace(/\r\n/g, '\n');
  const fm = FRONTMATTER_RE.exec(normalized);
  if (!fm) return null;

  let data: unknown;
  try {
    data = parseYaml(fm[1]!);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const moduleId = typeof record.module === 'string' ? record.module.trim() : '';
  if (!moduleId) return null;

  const coChange = parseCoChange(record['co-change']);
  const body = normalized.slice(fm[0].length);

  let entriesHeading = '入口';
  let invariantsHeading = '不变量';
  const entries: string[] = [];
  const invariants: string[] = [];

  let activeBucket: 'entries' | 'invariants' | null = null;
  let inFence = false;
  let currentBullet: string | null = null;

  const flushBullet = () => {
    if (!currentBullet || !activeBucket) {
      currentBullet = null;
      return;
    }
    const cleaned = currentBullet.trim();
    if (cleaned) {
      if (activeBucket === 'entries') entries.push(`- ${cleaned}`);
      else invariants.push(`- ${cleaned}`);
    }
    currentBullet = null;
  };

  for (const line of body.split('\n')) {
    if (FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const heading = HEADING_RE.exec(line);
    if (heading) {
      flushBullet();
      const title = heading[1]!.trim();
      if (ENTRY_HEADING_RE.test(title)) {
        activeBucket = 'entries';
        entriesHeading = title;
      } else if (INVARIANT_HEADING_RE.test(title)) {
        activeBucket = 'invariants';
        invariantsHeading = title;
      } else {
        activeBucket = null;
      }
      continue;
    }

    if (!activeBucket) continue;

    const bullet = BULLET_RE.exec(line);
    if (bullet) {
      flushBullet();
      currentBullet = bullet[1]!.trim();
      continue;
    }

    if (currentBullet !== null) {
      if (line.trim() === '') {
        flushBullet();
      } else if (/^\s+\S/.test(line)) {
        currentBullet = `${currentBullet} ${line.trim()}`;
      } else {
        flushBullet();
      }
    }
  }
  flushBullet();

  return {
    id: moduleId,
    entriesHeading,
    entries,
    invariantsHeading,
    invariants,
    coChange,
  };
}

/**
 * Relevance score for a bullet against the target file based on its inline backtick spans:
 * 2 = exact module-relative or repo-relative path match,
 * 1 = basename match,
 * 0 = no match.
 */
function bulletRelevance(
  bullet: string,
  targetBase: string,
  targetRelToModule: string,
  targetRelToRoot: string | undefined,
): number {
  let best = 0;
  for (const match of bullet.matchAll(BACKTICK_SPAN_RE)) {
    const raw = match[1] ?? '';
    const refPath = raw.split('#')[0]!.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!refPath) continue;
    if (
      refPath === targetRelToModule
      || (targetRelToRoot !== undefined && refPath === targetRelToRoot)
      || (refPath.includes('/') && targetRelToModule.endsWith(`/${refPath}`))
      || (refPath.includes('/') && targetRelToRoot !== undefined && targetRelToRoot.endsWith(`/${refPath}`))
    ) {
      return 2;
    }
    if (refPath === targetBase || refPath.endsWith(`/${targetBase}`)) {
      best = Math.max(best, 1);
    }
  }
  return best;
}

function orderByRelevance(
  bullets: readonly string[],
  targetBase: string,
  targetRelToModule: string,
  targetRelToRoot: string | undefined,
): { matched: string[]; remaining: string[] } {
  const exact: string[] = [];
  const baseMatch: string[] = [];
  const remaining: string[] = [];
  for (const bullet of bullets) {
    const score = bulletRelevance(bullet, targetBase, targetRelToModule, targetRelToRoot);
    if (score === 2) exact.push(bullet);
    else if (score === 1) baseMatch.push(bullet);
    else remaining.push(bullet);
  }
  return { matched: [...exact, ...baseMatch], remaining };
}

function ruleMatchesTarget(
  rule: CoChangeRule,
  docDir: string,
  repoRoot: string | undefined,
  canonicalTarget: string,
  targetRelToModule: string,
  targetRelToRoot: string | undefined,
): boolean {
  const rawWhen = rule.when.split('#')[0]!.trim().replace(/\\/g, '/');
  if (!rawWhen) return false;
  const cleanWhen = rawWhen.replace(/^\.\//, '');
  if (cleanWhen === targetRelToModule) return true;
  if (targetRelToRoot !== undefined && cleanWhen === targetRelToRoot) return true;

  if (canonicalPathSync(resolve(docDir, rawWhen)) === canonicalTarget) return true;
  if (repoRoot && canonicalPathSync(resolve(repoRoot, rawWhen)) === canonicalTarget) return true;
  return false;
}

function formatCoChangeBullet(rule: CoChangeRule): string {
  const targets = rule.with.map((item) => `\`${item}\``).join(', ');
  return rule.reason
    ? `- \`${rule.when}\` -> ${targets}：${rule.reason}`
    : `- \`${rule.when}\` -> ${targets}`;
}

interface TextSegment {
  text: string;
  atomic: boolean;
}

function segmentInlineCode(line: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let cursor = 0;
  for (const match of line.matchAll(BACKTICK_SPAN_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      segments.push({ text: line.slice(cursor, start), atomic: false });
    }
    segments.push({ text: match[0]!, atomic: true });
    cursor = start + match[0]!.length;
  }
  if (cursor < line.length) {
    segments.push({ text: line.slice(cursor), atomic: false });
  }
  return segments;
}

/**
 * Truncate a single markdown bullet so `estimateTokens(out) <= maxTokens` without ever
 * cutting inside an inline backtick span.
 */
function truncatePreservingBackticks(line: string, maxTokens: number): string | undefined {
  if (maxTokens <= 0) return undefined;
  if (estimateTokens(line) <= maxTokens) return line;
  if (maxTokens < 8) return undefined;

  const segments = segmentInlineCode(line);
  let built = '';

  for (const seg of segments) {
    const candidate = `${built}${seg.text}`;
    if (estimateTokens(`${candidate}…`) <= maxTokens) {
      built = candidate;
      continue;
    }
    if (seg.atomic) {
      // Never split inside an inline code span.
      break;
    }
    // Find the longest prefix of this plain-text segment that fits within the remaining budget.
    let lo = 0;
    let hi = seg.text.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const prefix = seg.text.slice(0, mid);
      // Avoid stranding an unmatched backtick if the source line had an odd backtick.
      if (prefix.includes('`')) {
        hi = mid - 1;
        continue;
      }
      if (estimateTokens(`${built}${prefix.trimEnd()}…`) <= maxTokens) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best > 0) {
      built += seg.text.slice(0, best);
    }
    break;
  }

  const trimmed = built.replace(/[\s,;:，；：、(\[]+$/, '');
  if (!trimmed || trimmed === '-' || trimmed === '*') return undefined;
  const result = `${trimmed}…`;
  return estimateTokens(result) <= maxTokens ? result : undefined;
}

interface SnippetSections {
  header: string;
  entriesHeading: string;
  entries: string[];
  invariantsHeading: string;
  invariants: string[];
  coChange: string[];
}

function renderSnippet(sections: SnippetSections): string {
  const lines: string[] = [sections.header];
  if (sections.entries.length > 0) {
    lines.push(`## ${sections.entriesHeading}`, ...sections.entries);
  }
  if (sections.invariants.length > 0) {
    lines.push(`## ${sections.invariantsHeading}`, ...sections.invariants);
  }
  if (sections.coChange.length > 0) {
    lines.push('## co-change', ...sections.coChange);
  }
  return lines.join('\n');
}

const MAX_MODULE_DOC_BYTES = 256 * 1024;

/**
 * Pick the root that bounds the module-doc walk and anchors repo-relative co-change paths.
 *
 * The target's own nearest git root is authoritative whenever the target is outside the session
 * workspace (a sibling worktree or a separate checkout): an unrelated `canonicalWorkspace` must
 * never be substituted for it. When the target is inside the workspace, a git root above the
 * workspace is the monorepo root of a subproject `cwd` (`workspaceRoot = /repo/apps/server`), so it
 * wins; the one exception is a stray `.git` at the temp root (e.g. an empty `/tmp/.git` on a
 * shared box), which is not a real repository boundary and must not swallow temp workspaces.
 */
export function resolveModuleRepoRoot(
  canonicalTarget: string,
  canonicalWorkspace: string | undefined,
  gitRoot: string | undefined,
): string | undefined {
  if (!gitRoot) return canonicalWorkspace;
  if (!canonicalWorkspace) return gitRoot;

  const target = canonicalPathSync(canonicalTarget);
  const workspace = canonicalPathSync(canonicalWorkspace);
  const git = canonicalPathSync(gitRoot);

  // Target outside the workspace (sibling worktree / another repo): its own git root is the root.
  if (!isWithinPath(workspace, target)) return git;

  // Target inside the workspace. A git root at or below the workspace (nested worktree) is exact.
  if (isWithinPath(workspace, git)) return git;

  // Git root is above the workspace: a monorepo ancestor is correct, except for a stray temp-root `.git`.
  if (isWithinPath(git, workspace) && !isStrayTempGitRoot(git)) return git;

  return workspace;
}

/** A `.git` found directly at the OS temp root (or its parent) is usually a stray marker, not a repo. */
function isStrayTempGitRoot(gitRoot: string): boolean {
  const tempRoot = canonicalPathSync(tmpdir());
  return gitRoot === tempRoot || gitRoot === dirname(tempRoot);
}

function findNearestGitRoot(startDir: string, maxDepth: number): string | undefined {
  let dir = startDir;
  for (let depth = 0; depth <= maxDepth; depth += 1) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value === undefined) return undefined;
  map.delete(key);
  map.set(key, value);
  return value;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, capacity: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= capacity) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/**
 * In-memory AIF module context injector for any repository.
 *
 * Activates for any repository that contains an `AGENTS.md` with valid YAML `module:` frontmatter:
 * it resolves the deepest enclosing such doc, builds a compact snippet (<= `maxTokens`), and
 * deduplicates per `(sessionId, agentId, module)` until the session ends or compacts. Repositories
 * with no `module:` frontmatter (including ordinary external repos) resolve no doc and stay
 * untouched. The mechanism is repo-agnostic per docs/guide/aif.md §3.8 / §5.5.
 */
export class ModuleContextInjector {
  private readonly maxSessions: number;
  private readonly maxDocCache: number;
  private readonly maxTokens: number;
  private readonly maxAncestorDepth: number;
  private readonly getEnv: () => NodeJS.ProcessEnv;

  private readonly injectedByScope = new Map<string, Set<string>>();
  private readonly docCache = new Map<string, CachedDoc>();

  constructor(options: ModuleContextInjectorOptions = {}) {
    this.maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
    this.maxDocCache = Math.max(1, options.maxDocCache ?? DEFAULT_MAX_DOC_CACHE);
    this.maxTokens = Math.max(32, options.maxTokens ?? DEFAULT_MAX_TOKENS);
    this.maxAncestorDepth = Math.max(1, options.maxAncestorDepth ?? DEFAULT_MAX_ANCESTOR_DEPTH);
    this.getEnv = options.env ?? (() => process.env);
  }

  /**
   * Return compact module context for a tool targeting `targetPath`, or `undefined` when disabled,
   * no enclosing AIF module doc exists, or this module was already injected for the current session scope.
   */
  contextForTool(
    sessionId: string,
    targetPath: string | undefined,
    workspaceRoot?: string,
    agentId?: string,
  ): string | undefined {
    if (this.getEnv().RIFFET_DISABLE_AIF_HOOK_INJECT === '1') return undefined;
    if (!sessionId || !targetPath) return undefined;

    const trimmedTarget = targetPath.trim();
    if (!trimmedTarget || trimmedTarget.includes('\0') || URI_SCHEME_RE.test(trimmedTarget)) return undefined;

    let resolvedTarget: string;
    if (isAbsolute(trimmedTarget)) {
      resolvedTarget = resolve(trimmedTarget);
    } else if (workspaceRoot && workspaceRoot.trim().length > 0) {
      resolvedTarget = resolve(workspaceRoot, trimmedTarget);
    } else {
      return undefined;
    }

    const canonicalTarget = canonicalPathSync(resolvedTarget);
    const startDir = this.resolveStartDirectory(canonicalTarget);
    if (!startDir) return undefined;

    const canonicalWorkspace = workspaceRoot && workspaceRoot.trim().length > 0
      ? canonicalPathSync(resolve(workspaceRoot))
      : undefined;

    // The git root bounds the upward walk for repo-relative anchors; a module doc itself is what
    // activates injection, so a non-Riffet repository with `module:` frontmatter works too.
    const gitRoot = findNearestGitRoot(startDir, this.maxAncestorDepth);
    const repoRoot = resolveModuleRepoRoot(canonicalTarget, canonicalWorkspace, gitRoot);

    const found = this.findDeepestModuleDoc(startDir, repoRoot);
    if (!found) return undefined;

    const scopeKey = agentId ? `${sessionId}\0${agentId}` : sessionId;
    const seen = lruGet(this.injectedByScope, scopeKey);
    if (seen?.has(found.docPath)) return undefined;

    const snippet = this.formatSnippet(found.doc, found.docPath, found.docDir, canonicalTarget, repoRoot);
    if (!snippet) return undefined;

    const nextSeen = seen ?? new Set<string>();
    nextSeen.add(found.docPath);
    lruSet(this.injectedByScope, scopeKey, nextSeen, this.maxSessions);
    return snippet;
  }

  /** Clear dedup state for `sessionId` (main thread and all subagent scopes under it). */
  resetSession(sessionId: string): void {
    if (!sessionId) return;
    this.injectedByScope.delete(sessionId);
    const prefix = `${sessionId}\0`;
    for (const key of this.injectedByScope.keys()) {
      if (key.startsWith(prefix)) this.injectedByScope.delete(key);
    }
  }

  /** Drop all dedup state and cached module documents. */
  clear(): void {
    this.injectedByScope.clear();
    this.docCache.clear();
  }

  private resolveStartDirectory(canonicalTarget: string): string | undefined {
    try {
      const info = statSync(canonicalTarget);
      return info.isDirectory() ? canonicalTarget : dirname(canonicalTarget);
    } catch {
      // Allow Write calls targeting a brand-new file inside an existing directory,
      // while rejecting paths whose parent directory does not exist.
      const parent = dirname(canonicalTarget);
      if (parent === canonicalTarget) return undefined;
      try {
        return statSync(parent).isDirectory() ? parent : undefined;
      } catch {
        return undefined;
      }
    }
  }

  private findDeepestModuleDoc(
    startDir: string,
    stopDir: string | undefined,
  ): { docPath: string; docDir: string; doc: ParsedModuleDoc } | undefined {
    let dir = startDir;
    for (let depth = 0; depth <= this.maxAncestorDepth; depth += 1) {
      const candidate = join(dir, 'AGENTS.md');
      const parsed = this.readModuleDoc(candidate);
      if (parsed) {
        return { docPath: candidate, docDir: dir, doc: parsed };
      }

      if (stopDir && dir === stopDir) break;
      if (existsSync(join(dir, '.git'))) break;

      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return undefined;
  }

  private readModuleDoc(docPath: string): ParsedModuleDoc | null {
    let st;
    try {
      st = statSync(docPath);
    } catch {
      this.docCache.delete(docPath);
      return null;
    }
    if (!st.isFile()) return null;

    const cached = lruGet(this.docCache, docPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.parsed;
    }

    let parsed: ParsedModuleDoc | null = null;
    if (st.size <= MAX_MODULE_DOC_BYTES) {
      try {
        parsed = parseModuleDoc(readFileSync(docPath, 'utf8'));
      } catch {
        parsed = null;
      }
    }
    lruSet(this.docCache, docPath, { mtimeMs: st.mtimeMs, size: st.size, parsed }, this.maxDocCache);
    return parsed;
  }

  private formatSnippet(
    doc: ParsedModuleDoc,
    docPath: string,
    docDir: string,
    canonicalTarget: string,
    repoRoot: string | undefined,
  ): string | undefined {
    const docRel = repoRoot && isWithinPath(repoRoot, docPath)
      ? toPosix(relative(repoRoot, docPath))
      : `${basename(docDir)}/AGENTS.md`;
    const header = `[AIF module: ${doc.id} (${docRel})]`;

    const targetBase = basename(canonicalTarget);
    const targetRelToModule = toPosix(relative(docDir, canonicalTarget));
    const targetRelToRoot = repoRoot && isWithinPath(repoRoot, canonicalTarget)
      ? toPosix(relative(repoRoot, canonicalTarget))
      : undefined;

    const matchingCoChanges = doc.coChange
      .filter((rule) => ruleMatchesTarget(rule, docDir, repoRoot, canonicalTarget, targetRelToModule, targetRelToRoot))
      .map(formatCoChangeBullet);

    const orderedEntries = orderByRelevance(doc.entries, targetBase, targetRelToModule, targetRelToRoot);
    const orderedInvariants = orderByRelevance(doc.invariants, targetBase, targetRelToModule, targetRelToRoot);

    if (
      matchingCoChanges.length === 0
      && doc.entries.length === 0
      && doc.invariants.length === 0
    ) {
      return undefined;
    }

    const sections: SnippetSections = {
      header,
      entriesHeading: doc.entriesHeading,
      entries: [],
      invariantsHeading: doc.invariantsHeading,
      invariants: [],
      coChange: [],
    };

    const tryPush = (bucket: string[], bullet: string): boolean => {
      bucket.push(bullet);
      if (estimateTokens(renderSnippet(sections)) <= this.maxTokens) {
        return true;
      }
      bucket.pop();

      const currentTokens = estimateTokens(renderSnippet(sections));
      // Reserve space for the section heading (if not yet open) and joining newlines.
      const headingOverhead = bucket.length === 0 ? 6 : 1;
      let available = this.maxTokens - currentTokens - headingOverhead;
      if (available < MIN_TRUNCATED_BULLET_TOKENS) return false;

      while (available >= MIN_TRUNCATED_BULLET_TOKENS) {
        const shortened = truncatePreservingBackticks(bullet, available);
        if (!shortened) return false;
        bucket.push(shortened);
        if (estimateTokens(renderSnippet(sections)) <= this.maxTokens) {
          return true;
        }
        bucket.pop();
        available -= 4;
      }
      return false;
    };

    // Priority order under the token cap:
    // 1. Matching co-change rules for the target file
    // 2. Target-matched entry points
    // 3. Target-matched invariants
    // 4. Remaining invariants
    // 5. Remaining entry points
    for (const bullet of matchingCoChanges) {
      tryPush(sections.coChange, bullet);
    }
    for (const bullet of orderedEntries.matched) {
      tryPush(sections.entries, bullet);
    }
    for (const bullet of orderedInvariants.matched) {
      tryPush(sections.invariants, bullet);
    }
    for (const bullet of orderedInvariants.remaining) {
      if (!tryPush(sections.invariants, bullet)) break;
    }
    for (const bullet of orderedEntries.remaining) {
      if (!tryPush(sections.entries, bullet)) break;
    }

    if (
      sections.entries.length === 0
      && sections.invariants.length === 0
      && sections.coChange.length === 0
    ) {
      return undefined;
    }

    return renderSnippet(sections);
  }
}
