import type {
  MailAccount,
  MailDraft,
  MailFolder,
  MailLabel,
  MailMessage,
  MailMessageSummary,
  MailThread,
} from '@contracts';

const STORAGE_KEY = 'riffet:mail-cache:v1';
const MAX_BUCKETS = 8;
const MAX_ITEMS_PER_BUCKET = 50;
const MAX_DETAIL_ENTRIES = 30;
const MAX_SNIPPET_CHARS = 200;

export interface MailCachedList {
  messages: MailMessageSummary[];
  drafts: MailDraft[];
  nextPageToken?: string;
  hasMore: boolean;
  updatedAt: number;
}

export interface MailCachedSnapshot {
  version: 1;
  providerCount: number;
  providerTitle?: string;
  accounts: MailAccount[];
  activeAccountId?: string;
  foldersByAccount: Record<string, MailFolder[]>;
  labelsByAccount: Record<string, MailLabel[]>;
  lists: Record<string, MailCachedList>;
}

export interface MailCachedDetail {
  thread?: MailThread;
  message: MailMessage;
  updatedAt: number;
}

// perf-rules: allow 详情缓存按 MAX_DETAIL_ENTRIES 做 LRU 淘汰（见下方 set 路径的 while 裁剪）
const detailCache = new Map<string, MailCachedDetail>();

export function mailListCacheKey(
  accountId: string,
  opts: { kind: 'folder' | 'label' | 'flagged' | 'drafts'; id?: string; query?: string; unreadOnly?: boolean },
): string {
  const scope = opts.kind === 'folder' || opts.kind === 'label' ? `${opts.kind}:${opts.id ?? ''}` : opts.kind;
  const q = opts.query?.trim() ?? '';
  return `${accountId}|${scope}|${opts.unreadOnly ? '1' : '0'}|${q}`;
}

export function loadMailSnapshot(): MailCachedSnapshot | undefined {
  if (typeof localStorage === 'undefined') return undefined;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<MailCachedSnapshot>;
    if (parsed.version !== 1 || !Array.isArray(parsed.accounts)) return undefined;
    return {
      version: 1,
      providerCount: typeof parsed.providerCount === 'number' ? parsed.providerCount : 0,
      ...(typeof parsed.providerTitle === 'string' ? { providerTitle: parsed.providerTitle } : {}),
      accounts: parsed.accounts,
      ...(typeof parsed.activeAccountId === 'string' ? { activeAccountId: parsed.activeAccountId } : {}),
      foldersByAccount: parsed.foldersByAccount && typeof parsed.foldersByAccount === 'object' ? parsed.foldersByAccount : {},
      labelsByAccount: parsed.labelsByAccount && typeof parsed.labelsByAccount === 'object' ? parsed.labelsByAccount : {},
      lists: parsed.lists && typeof parsed.lists === 'object' ? parsed.lists : {},
    };
  } catch {
    return undefined;
  }
}

function compactSummary(item: MailMessageSummary): MailMessageSummary {
  if (item.snippet.length <= MAX_SNIPPET_CHARS) return item;
  return { ...item, snippet: `${item.snippet.slice(0, MAX_SNIPPET_CHARS - 1)}…` };
}

function pruneLists(lists: Record<string, MailCachedList>): Record<string, MailCachedList> {
  const entries = Object.entries(lists).sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
  const next: Record<string, MailCachedList> = {};
  for (const [key, value] of entries.slice(0, MAX_BUCKETS)) {
    next[key] = {
      ...value,
      messages: value.messages.slice(0, MAX_ITEMS_PER_BUCKET).map(compactSummary),
      drafts: value.drafts.slice(0, MAX_ITEMS_PER_BUCKET).map((d) => ({
        ...d,
        // Avoid persisting full draft HTML bodies in localStorage.
        bodyHtml: undefined,
      })),
    };
  }
  return next;
}

export function saveMailSnapshot(updater: (prev: MailCachedSnapshot) => MailCachedSnapshot): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const prev: MailCachedSnapshot = loadMailSnapshot() ?? {
      version: 1,
      providerCount: 0,
      accounts: [],
      foldersByAccount: {},
      labelsByAccount: {},
      lists: {},
    };
    const next = updater(prev);
    const trimmed: MailCachedSnapshot = {
      ...next,
      version: 1,
      lists: pruneLists(next.lists),
    };
    // perf-rules: allow 可重建的邮件快照，写入前 pruneLists 裁剪并按配额 try/catch，需保留整份 JSON 直写
    localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore quota/storage errors; live fetch still works.
  }
}

export function clearMailCache(): void {
  detailCache.clear();
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage errors.
  }
}

/** Merge a freshly fetched first page into existing rows without dropping already-loaded older pages. */
export function mergeIncrementalMessages(
  existing: MailMessageSummary[],
  incoming: MailMessageSummary[],
  incomingHasMore: boolean,
): MailMessageSummary[] {
  if (!existing.length || !incoming.length) return incoming;
  const incomingById = new Map(incoming.map((m) => [m.id, m]));
  const incomingIds = new Set(incoming.map((m) => m.id));
  // Keep incoming order at the top so newly arrived emails appear first.
  const merged: MailMessageSummary[] = [...incoming];
  // Only append older tail rows that were previously paginated beyond this fresh page.
  if (incomingHasMore) {
    for (const item of existing) {
      if (!incomingIds.has(item.id) && !incomingById.has(item.id)) {
        merged.push(item);
      }
    }
  }
  return merged;
}

export function getCachedDetail(key: string): MailCachedDetail | undefined {
  const entry = detailCache.get(key);
  if (!entry) return undefined;
  // Refresh LRU order.
  detailCache.delete(key);
  detailCache.set(key, entry);
  return entry;
}

export function setCachedDetail(key: string, detail: MailCachedDetail): void {
  if (detailCache.has(key)) detailCache.delete(key);
  detailCache.set(key, detail);
  while (detailCache.size > MAX_DETAIL_ENTRIES) {
    const oldest = detailCache.keys().next().value;
    if (oldest === undefined) break;
    detailCache.delete(oldest);
  }
}

export function updateCachedDetailMessage(messageId: string, updater: (msg: MailMessage) => MailMessage): void {
  for (const [key, entry] of detailCache.entries()) {
    let changed = false;
    let nextMessage = entry.message;
    if (entry.message.id === messageId) {
      nextMessage = updater(entry.message);
      changed = true;
    }
    let nextThread = entry.thread;
    if (entry.thread?.messages.some((m) => m.id === messageId)) {
      nextThread = {
        ...entry.thread,
        messages: entry.thread.messages.map((m) => (m.id === messageId ? updater(m) : m)),
      };
      changed = true;
    }
    if (changed) {
      detailCache.set(key, { ...entry, message: nextMessage, ...(nextThread ? { thread: nextThread } : {}) });
    }
  }
}
