/**
 * AIF 3.0 runtime helpers: session-scoped edited files & first-edit metrics from local `workbench.db`,
 * stale-anchor detection (§5.3), and local rule/module trigger tracking for 180-day retirement (§5.7).
 *
 * Uses Node's built-in `node:sqlite` (zero new dependencies) and gracefully degrades to no-op when
 * `workbench.db` is absent (e.g. CI or external contributors).
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SQLITE_BUSY_TIMEOUT_MS = 2000;

/** Canonicalizes symlinks on `rawPath`, falling back to canonicalizing the nearest existing ancestor. */
function canonicalPathSync(rawPath: string): string {
  const abs = resolve(rawPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = realpathSync(cursor);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

export interface WorkbenchToolMetrics {
  runsWithEdits: number;
  medianCallsBeforeEdit: number | null;
  avgCallsBeforeEdit: number | null;
  totalCalls: number;
  failedCalls: number;
  callsWithPath: number;
  perModule: Array<{
    moduleId: string;
    runsWithEdits: number;
    medianCallsBeforeEdit: number;
    failedCalls: number;
  }>;
}

export interface UsageEntry {
  count: number;
  lastSeen: string;
}

export interface UsageStore {
  startedAt: string;
  modules: Record<string, UsageEntry>;
  coChanges: Record<string, UsageEntry>;
}

export interface RetirementSummary {
  trackingDays: number;
  trackedModules: number;
  trackedCoChanges: number;
  staleModules: string[];
  staleCoChanges: string[];
  topCoChanges: Array<{ key: string; count: number; lastSeen: string }>;
}

/** Resolves the active Riffet session ID from `RIFFET_SESSION_ID` or `RIFFET_MCP_CREDENTIAL_FILE`. */
export function resolveActiveSessionId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.RIFFET_SESSION_ID?.trim();
  if (explicit) return explicit;
  const cred = env.RIFFET_MCP_CREDENTIAL_FILE?.trim();
  if (!cred) return undefined;
  const parent = dirname(cred);
  if (basename(dirname(parent)) === 'riffet-mcp') {
    const id = basename(parent);
    if (id) return id;
  }
  return undefined;
}

/** Resolves the local `workbench.db` path without creating anything. */
export function resolveWorkbenchDbPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates: string[] = [];
  if (env.RIFFET_WORKBENCH_DB?.trim()) candidates.push(resolve(env.RIFFET_WORKBENCH_DB.trim()));
  if (env.RIFFET_STATE_DIR?.trim()) candidates.push(join(resolve(env.RIFFET_STATE_DIR.trim()), 'workbench.db'));
  const cred = env.RIFFET_MCP_CREDENTIAL_FILE?.trim();
  if (cred && basename(dirname(dirname(cred))) === 'riffet-mcp') {
    candidates.push(join(dirname(dirname(dirname(cred))), 'workbench.db'));
  }
  candidates.push(join(homedir(), '.local/share/riffet/workbench.db'));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function normalizeRepoPath(rawPath: string, canonicalRoot: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const abs = isAbsolute(trimmed) ? canonicalPathSync(trimmed) : canonicalPathSync(resolve(canonicalRoot, trimmed));
  const rel = relative(canonicalRoot, abs).split('\\').join('/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel;
}

function hasToolCallPathColumns(db: DatabaseSync): boolean {
  const cols = db.prepare('PRAGMA table_info(tool_calls)').all() as Array<{ name?: string }>;
  const names = new Set(cols.map((col) => col.name));
  return names.has('target_path') && names.has('kind');
}

function hasTable(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { ok?: number } | undefined;
  return row?.ok === 1;
}

/**
 * Queries edited files for `sessionId` from `workbench.db#tool_calls` (AIF §5.5 #2).
 * Returns repo-relative paths inside `repoRoot`, ordered by latest edit first, or `[]` when unavailable.
 */
export function readSessionEditedFiles(
  sessionId: string,
  repoRoot: string,
  dbPath = resolveWorkbenchDbPath(),
): string[] {
  if (!sessionId || !dbPath || !existsSync(dbPath)) return [];
  const canonicalRoot = canonicalPathSync(repoRoot);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: SQLITE_BUSY_TIMEOUT_MS });
    if (!hasToolCallPathColumns(db)) return [];
    const rows = db
      .prepare(
        `SELECT target_path FROM tool_calls
         WHERE session_id = ? AND kind = 'edit' AND target_path IS NOT NULL AND target_path <> ''
         GROUP BY target_path
         ORDER BY MAX(at) DESC, target_path ASC`,
      )
      .all(sessionId) as Array<{ target_path: string }>;
    const out: string[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const rel = normalizeRepoPath(row.target_path, canonicalRoot);
      if (rel && !seen.has(rel)) {
        seen.add(rel);
        out.push(rel);
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch {}
  }
}

function median(sorted: readonly number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Reads AIF §2 metrics from local `workbench.db#tool_calls`: calls before first edit per run,
 * failed tool calls, path coverage, and per-module breakdown scoped to `repoRoot`.
 */
export function readWorkbenchToolMetrics(
  days: number,
  repoRoot: string,
  moduleOfPath: (repoRelPath: string) => string | undefined,
  options: { dbPath?: string | null; nowMs?: number } = {},
): WorkbenchToolMetrics | null {
  const dbPath = options.dbPath !== undefined ? options.dbPath : resolveWorkbenchDbPath();
  if (!dbPath || !existsSync(dbPath)) return null;
  const canonicalRoot = canonicalPathSync(repoRoot);
  const nowMs = options.nowMs ?? Date.now();
  const fromMs = nowMs - days * 86_400_000;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: SQLITE_BUSY_TIMEOUT_MS });
    if (!hasToolCallPathColumns(db)) return null;

    type ToolCallMetricRow = {
      run_id: string | null;
      kind: string | null;
      target_path: string | null;
      failed: number;
      at: number;
    };

    let rows: ToolCallMetricRow[];
    if (hasTable(db, 'sessions') && hasTable(db, 'projects')) {
      const projectRows = db
        .prepare("SELECT id, json_extract(json, '$.cwd') AS cwd FROM projects")
        .all() as Array<{ id: string; cwd: string | null }>;
      const matchingProjectIds = projectRows
        .filter((project) => typeof project.cwd === 'string' && project.cwd.trim() && canonicalPathSync(project.cwd) === canonicalRoot)
        .map((project) => project.id);
      if (!matchingProjectIds.length) return null;
      const placeholders = matchingProjectIds.map(() => '?').join(', ');
      rows = db
        .prepare(
          `SELECT t.run_id, t.kind, t.target_path, t.failed, t.at
           FROM tool_calls t
           JOIN sessions s ON s.id = t.session_id
           WHERE t.at >= ? AND t.at <= ? AND s.project_id IN (${placeholders})
           ORDER BY t.at ASC, t.rowid ASC`,
        )
        .all(fromMs, nowMs, ...matchingProjectIds) as ToolCallMetricRow[];
    } else {
      rows = db
        .prepare(
          `SELECT run_id, kind, target_path, failed, at
           FROM tool_calls
           WHERE at >= ? AND at <= ?
           ORDER BY at ASC, rowid ASC`,
        )
        .all(fromMs, nowMs) as ToolCallMetricRow[];
    }
    if (!rows.length) return null;

    let totalCalls = 0;
    let failedCalls = 0;
    let callsWithPath = 0;
    const byRun = new Map<string, ToolCallMetricRow[]>();
    const moduleFailed = new Map<string, number>();

    for (const row of rows) {
      totalCalls++;
      if (row.failed) failedCalls++;
      const rel = row.target_path ? normalizeRepoPath(row.target_path, canonicalRoot) : null;
      if (row.target_path) callsWithPath++;
      if (row.failed && rel) {
        const mod = moduleOfPath(rel);
        if (mod) moduleFailed.set(mod, (moduleFailed.get(mod) ?? 0) + 1);
      }
      if (row.run_id) {
        const list = byRun.get(row.run_id);
        if (list) list.push(row);
        else byRun.set(row.run_id, [row]);
      }
    }

    const beforeEditCounts: number[] = [];
    const perModuleBefore = new Map<string, number[]>();
    for (const runRows of byRun.values()) {
      const firstEditIdx = runRows.findIndex((row) => row.kind === 'edit');
      if (firstEditIdx === -1) continue;
      beforeEditCounts.push(firstEditIdx);
      const firstEditPath = runRows[firstEditIdx]!.target_path;
      const rel = firstEditPath ? normalizeRepoPath(firstEditPath, canonicalRoot) : null;
      const mod = rel ? moduleOfPath(rel) : undefined;
      if (mod) {
        const list = perModuleBefore.get(mod) ?? [];
        list.push(firstEditIdx);
        perModuleBefore.set(mod, list);
      }
    }

    beforeEditCounts.sort((a, b) => a - b);
    const perModule = [...perModuleBefore.entries()]
      .map(([moduleId, counts]) => {
        counts.sort((a, b) => a - b);
        return {
          moduleId,
          runsWithEdits: counts.length,
          medianCallsBeforeEdit: median(counts),
          failedCalls: moduleFailed.get(moduleId) ?? 0,
        };
      })
      .sort((a, b) => b.runsWithEdits - a.runsWithEdits || b.medianCallsBeforeEdit - a.medianCallsBeforeEdit);

    return {
      runsWithEdits: beforeEditCounts.length,
      medianCallsBeforeEdit: beforeEditCounts.length ? median(beforeEditCounts) : null,
      avgCallsBeforeEdit: beforeEditCounts.length
        ? beforeEditCounts.reduce((sum, n) => sum + n, 0) / beforeEditCounts.length
        : null,
      totalCalls,
      failedCalls,
      callsWithPath,
      perModule,
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

/** Default local usage ledger path (outside the repository, per AIF §5.7 / §9). */
export function defaultUsagePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.AIF_USAGE_PATH?.trim() || join(homedir(), '.local/share/riffet/aif/usage.json');
}

function readUsageStore(usagePath: string, nowIso: string): UsageStore {
  if (!existsSync(usagePath)) return { startedAt: nowIso, modules: {}, coChanges: {} };
  try {
    const parsed = JSON.parse(readFileSync(usagePath, 'utf8')) as Partial<UsageStore>;
    return {
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : nowIso,
      modules: parsed.modules && typeof parsed.modules === 'object' ? parsed.modules : {},
      coChanges: parsed.coChanges && typeof parsed.coChanges === 'object' ? parsed.coChanges : {},
    };
  } catch {
    return { startedAt: nowIso, modules: {}, coChanges: {} };
  }
}

/** Records module distribution and co-change rule hits in local usage tracking (§5.7). */
export function recordUsage(
  event: { modules?: readonly string[]; coChanges?: readonly string[] },
  options: { usagePath?: string; nowIso?: string } = {},
): void {
  const usagePath = options.usagePath ?? defaultUsagePath();
  const nowIso = options.nowIso ?? new Date().toISOString();
  try {
    const store = readUsageStore(usagePath, nowIso);
    for (const id of event.modules ?? []) {
      const prev = store.modules[id];
      store.modules[id] = { count: (prev?.count ?? 0) + 1, lastSeen: nowIso };
    }
    for (const key of event.coChanges ?? []) {
      const prev = store.coChanges[key];
      store.coChanges[key] = { count: (prev?.count ?? 0) + 1, lastSeen: nowIso };
    }
    mkdirSync(dirname(usagePath), { recursive: true });
    writeFileSync(usagePath, `${JSON.stringify(store, null, 2)}\n`);
  } catch {
    // Never fail context/verify if local usage directory is read-only.
  }
}

/** Summarizes tracked triggers and 180-day retirement candidates (§5.7). */
export function summarizeUsageRetirement(
  allModuleIds: readonly string[],
  allCoChangeKeys: readonly string[],
  options: { usagePath?: string; nowMs?: number; staleDays?: number } = {},
): RetirementSummary | null {
  const usagePath = options.usagePath ?? defaultUsagePath();
  if (!existsSync(usagePath)) return null;
  const nowMs = options.nowMs ?? Date.now();
  const staleDays = options.staleDays ?? 180;
  const store = readUsageStore(usagePath, new Date(nowMs).toISOString());
  const startedMs = Date.parse(store.startedAt) || nowMs;
  const trackingDays = Math.max(0, Math.floor((nowMs - startedMs) / 86_400_000));
  const cutoffMs = nowMs - staleDays * 86_400_000;

  const isValidEntry = (entry: UsageEntry | undefined): entry is UsageEntry =>
    Boolean(entry && typeof entry.count === 'number' && Number.isFinite(entry.count) && typeof entry.lastSeen === 'string');

  const isStale = (entry: UsageEntry | undefined) => {
    if (!isValidEntry(entry)) return trackingDays >= staleDays;
    const seen = Date.parse(entry.lastSeen);
    return Number.isFinite(seen) && seen < cutoffMs;
  };

  const validModules = new Set(allModuleIds);
  const validCoChanges = new Set(allCoChangeKeys);
  const trackedModules = [...validModules].filter((id) => isValidEntry(store.modules[id])).length;
  const trackedCoChanges = [...validCoChanges].filter((key) => isValidEntry(store.coChanges[key])).length;

  const staleModules = allModuleIds.filter((id) => isStale(store.modules[id])).sort();
  const staleCoChanges = allCoChangeKeys.filter((key) => isStale(store.coChanges[key])).sort();
  const topCoChanges = Object.entries(store.coChanges)
    .filter(([key, entry]) => validCoChanges.has(key) && isValidEntry(entry))
    .map(([key, entry]) => ({ key, count: entry.count, lastSeen: entry.lastSeen.slice(0, 10) }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    .slice(0, 10);

  return {
    trackingDays,
    trackedModules,
    trackedCoChanges,
    staleModules,
    staleCoChanges,
    topCoChanges,
  };
}

/**
 * Identifies anchored source files in `refs` whose latest git commit timestamp is newer than the
 * module doc's own latest commit timestamp (AIF §5.3 unreviewed anchor indicator).
 */
export function findStaleAnchorFiles(
  docPath: string,
  anchoredFiles: readonly string[],
  lastCommitUnix: (repoPath: string) => number | null,
  limit = 5,
): string[] {
  const docTs = lastCommitUnix(docPath);
  if (docTs === null) return [];
  const stale: string[] = [];
  const seen = new Set<string>();
  for (const file of anchoredFiles) {
    if (file === docPath || seen.has(file)) continue;
    seen.add(file);
    const fileTs = lastCommitUnix(file);
    if (fileTs !== null && fileTs > docTs) {
      stale.push(file);
      if (stale.length >= limit) break;
    }
  }
  return stale;
}
