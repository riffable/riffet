import type {
  ChangeRequestCheck,
  ChangeRequestDetail,
  ChangeRequestDiff,
  ChangeRequestFile,
  ChangeRequestScope,
  ChangeRequestSummary,
  ChangeRequestThread,
  CodeAnalysisIssue,
  CodeHostingAccount,
  CodeHostingDiagnostic,
  CodeHostingProviderInfo,
  CodeIssueSummary,
  CodeRepoSummary,
  CodeSnippetSummary,
} from '@contracts';

const STORAGE_KEY = 'riffet:code-hosting-cache:v1';
const MAX_BUCKETS = 8;
const MAX_ITEMS_PER_BUCKET = 50;
const MAX_DETAIL_ENTRIES = 24;
const MAX_SECTION_CACHE = 12;

export interface CodeCachedList {
  items: ChangeRequestSummary[];
  nextPageToken?: string;
  hasMore: boolean;
  updatedAt: number;
}

export interface CodeCachedSnapshot {
  version: 1;
  providers: CodeHostingProviderInfo[];
  accounts: CodeHostingAccount[];
  activeProviderId?: string;
  lists: Record<string, CodeCachedList>;
}

export interface CachedMrChecksBundle {
  checks: ChangeRequestCheck[];
  diagnostic: CodeHostingDiagnostic | null;
  analysis: CodeAnalysisIssue[];
}

function lruGet<T>(map: Map<string, T>, key: string): T | undefined {
  const entry = map.get(key);
  if (entry === undefined) return undefined;
  map.delete(key);
  map.set(key, entry);
  return entry;
}

function lruSet<T>(map: Map<string, T>, key: string, value: T, max: number): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

// perf-rules: allow 全部内存缓存统一经 lruSet 按 MAX_DETAIL_ENTRIES / MAX_SECTION_CACHE 上限淘汰
const detailCache = new Map<string, { detail: ChangeRequestDetail; updatedAt: number }>();
// perf-rules: allow 按 MAX_DETAIL_ENTRIES 做 LRU 淘汰
const mrFilesCache = new Map<string, ChangeRequestFile[]>();
// perf-rules: allow 按 MAX_DETAIL_ENTRIES 做 LRU 淘汰
const mrDiffsCache = new Map<string, ChangeRequestDiff[]>();
// perf-rules: allow 按 MAX_DETAIL_ENTRIES 做 LRU 淘汰
const mrChecksCache = new Map<string, CachedMrChecksBundle>();
// perf-rules: allow 按 MAX_DETAIL_ENTRIES 做 LRU 淘汰
const mrThreadsCache = new Map<string, ChangeRequestThread[]>();
// perf-rules: allow 按 MAX_SECTION_CACHE 做 LRU 淘汰
const reposListCache = new Map<string, CodeRepoSummary[]>();
// perf-rules: allow 按 MAX_SECTION_CACHE 做 LRU 淘汰
const issuesListCache = new Map<string, CodeIssueSummary[]>();
// perf-rules: allow 按 MAX_SECTION_CACHE 做 LRU 淘汰
const snippetsListCache = new Map<string, CodeSnippetSummary[]>();

export function crListCacheKey(
  providerId: string,
  scope: ChangeRequestScope,
  query?: string,
  repo?: string,
): string {
  return `${providerId}|${scope}|${repo?.trim() ?? ''}|${query?.trim() ?? ''}`;
}

export function mrDetailCacheKey(providerId: string, repoPath: string, selector: string | number): string {
  return `${providerId}|${repoPath}|${selector}`;
}

export function loadCodeSnapshot(): CodeCachedSnapshot | undefined {
  if (typeof localStorage === 'undefined') return undefined;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<CodeCachedSnapshot>;
    if (parsed.version !== 1 || !Array.isArray(parsed.accounts) || !Array.isArray(parsed.providers)) return undefined;
    return {
      version: 1,
      providers: parsed.providers,
      accounts: parsed.accounts,
      ...(typeof parsed.activeProviderId === 'string' ? { activeProviderId: parsed.activeProviderId } : {}),
      lists: parsed.lists && typeof parsed.lists === 'object' ? parsed.lists : {},
    };
  } catch {
    return undefined;
  }
}

function pruneLists(lists: Record<string, CodeCachedList>): Record<string, CodeCachedList> {
  const entries = Object.entries(lists).sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
  const next: Record<string, CodeCachedList> = {};
  for (const [key, value] of entries.slice(0, MAX_BUCKETS)) {
    next[key] = {
      ...value,
      items: value.items.slice(0, MAX_ITEMS_PER_BUCKET),
    };
  }
  return next;
}

export function saveCodeSnapshot(updater: (prev: CodeCachedSnapshot) => CodeCachedSnapshot): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const prev: CodeCachedSnapshot = loadCodeSnapshot() ?? {
      version: 1,
      providers: [],
      accounts: [],
      lists: {},
    };
    const next = updater(prev);
    const trimmed: CodeCachedSnapshot = {
      ...next,
      version: 1,
      lists: pruneLists(next.lists),
    };
    // perf-rules: allow 可重建的代码托管快照，写入前 pruneLists 裁剪并按配额 try/catch
    localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore quota/storage errors; live fetch still works.
  }
}

export function clearCodeCache(): void {
  detailCache.clear();
  mrFilesCache.clear();
  mrDiffsCache.clear();
  mrChecksCache.clear();
  mrThreadsCache.clear();
  reposListCache.clear();
  issuesListCache.clear();
  snippetsListCache.clear();
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

export function invalidateMrCaches(key: string): void {
  detailCache.delete(key);
  mrFilesCache.delete(key);
  mrDiffsCache.delete(key);
  mrChecksCache.delete(key);
  mrThreadsCache.delete(key);
}

export function getCachedMrDetail(key: string): ChangeRequestDetail | undefined {
  return lruGet(detailCache, key)?.detail;
}

export function setCachedMrDetail(key: string, detail: ChangeRequestDetail): void {
  lruSet(detailCache, key, { detail, updatedAt: Date.now() }, MAX_DETAIL_ENTRIES);
}

export const getCachedMrFiles = (key: string) => lruGet(mrFilesCache, key);
export const setCachedMrFiles = (key: string, files: ChangeRequestFile[]) => lruSet(mrFilesCache, key, files, MAX_DETAIL_ENTRIES);

export const getCachedMrDiffs = (key: string) => lruGet(mrDiffsCache, key);
export const setCachedMrDiffs = (key: string, diffs: ChangeRequestDiff[]) => lruSet(mrDiffsCache, key, diffs, MAX_DETAIL_ENTRIES);

export const getCachedMrChecks = (key: string) => lruGet(mrChecksCache, key);
export const setCachedMrChecks = (key: string, bundle: CachedMrChecksBundle) => lruSet(mrChecksCache, key, bundle, MAX_DETAIL_ENTRIES);

export const getCachedMrThreads = (key: string) => lruGet(mrThreadsCache, key);
export const setCachedMrThreads = (key: string, threads: ChangeRequestThread[]) => lruSet(mrThreadsCache, key, threads, MAX_DETAIL_ENTRIES);

export const getCachedReposList = (key: string) => lruGet(reposListCache, key);
export const setCachedReposList = (key: string, repos: CodeRepoSummary[]) => lruSet(reposListCache, key, repos, MAX_SECTION_CACHE);

export const getCachedIssuesList = (key: string) => lruGet(issuesListCache, key);
export const setCachedIssuesList = (key: string, issues: CodeIssueSummary[]) => lruSet(issuesListCache, key, issues, MAX_SECTION_CACHE);

export const getCachedSnippetsList = (key: string) => lruGet(snippetsListCache, key);
export const setCachedSnippetsList = (key: string, snippets: CodeSnippetSummary[]) => lruSet(snippetsListCache, key, snippets, MAX_SECTION_CACHE);
