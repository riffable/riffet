import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentSessionView } from '@riffet/plugin-api/experimental/agent';
import { listProcessChildren } from '@riffet/plugin-api/kit';
import { ChatReader, type ChatMeta } from './chat-store.js';
import { CHAT_STORE, openPaths, tryExec, workingChat } from './open-stores.js';
import { OPEN_STORES_GRACE_MS, SCAN_INTERVAL_MS, type Watch } from './watch.js';

export interface WorkspaceChat { id: string; mtime: number; meta: ChatMeta }

/** Directory enumeration and metadata reads, shared by the sessions in the same workspace. */
export class WorkspaceChatScanner {
  /** Each chat store's last-read metadata, keyed by path and valid while the store's files are unchanged. */
  private readonly chatMetas = new Map<string, { stamp: string; meta: ChatMeta }>();
  private readonly scans = new Map<string, { expiresAt: number; promise: Promise<WorkspaceChat[]> }>();

  async list(dir: string): Promise<WorkspaceChat[]> {
    const cached = this.scans.get(dir);
    if (cached && cached.expiresAt > Date.now()) return cached.promise;
    const promise = (async () => {
      const entries = await readdir(dir);
      const chats = await Promise.all(entries.filter((id) => /^[0-9a-f-]{36}$/i.test(id)).map(async (id) => {
        const path = join(dir, id, 'store.db');
        const [info, wal] = await Promise.all([stat(path).catch(() => undefined), stat(`${path}-wal`).catch(() => undefined)]);
        if (!info) return undefined;
        // A chat's metadata only changes when the CLI commits to its store (the database or its WAL),
        // so an untouched store is not reopened: a workspace holds dozens of them, scanned every tick.
        const mtime = Math.max(info.mtimeMs, wal?.mtimeMs ?? 0);
        const stamp = `${info.mtimeMs}:${info.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;
        const cached = this.chatMetas.get(path);
        if (cached?.stamp === stamp) return { id, mtime, meta: cached.meta };
        const reader = new ChatReader(path);
        try {
          const meta = reader.meta();
          if (!meta) return undefined;
          this.chatMetas.delete(path);
          this.chatMetas.set(path, { stamp, meta });
          while (this.chatMetas.size > 1024) this.chatMetas.delete(this.chatMetas.keys().next().value!);
          return { id, mtime, meta };
        } finally { reader.close(); }
      }));
      return chats.filter((item): item is WorkspaceChat => Boolean(item));
    })();
    this.scans.set(dir, { expiresAt: Date.now() + SCAN_INTERVAL_MS, promise });
    while (this.scans.size > 32) this.scans.delete(this.scans.keys().next().value!);
    try { return await promise; }
    catch (error) { if (this.scans.get(dir)?.promise === promise) this.scans.delete(dir); throw error; }
  }

  clear(): void {
    this.scans.clear();
    this.chatMetas.clear();
  }
}

/**
 * Chats the CLI has opened but not written to yet: `/clear` creates the new chat's `meta.json` at once and its
 * `store.db` only with the next prompt, so neither the store scan nor the CLI's open files can name it before the
 * prompt that needs the name. Newest first.
 */
export async function emptyChats(dir: string): Promise<Array<{ id: string; createdAt: number }>> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  const found = await Promise.all(entries.filter((id) => /^[0-9a-f-]{36}$/i.test(id)).map(async (id) => {
    if (await stat(join(dir, id, 'store.db')).then(() => true, () => false)) return undefined;
    const createdAt = await chatCreatedAt(dir, id);
    return createdAt === undefined ? undefined : { id, createdAt };
  }));
  return found.filter((item): item is { id: string; createdAt: number } => Boolean(item)).sort((a, b) => b.createdAt - a.createdAt);
}

/** When the CLI created the chat (`meta.json`), if it says. */
export async function chatCreatedAt(dir: string, id: string): Promise<number | undefined> {
  try {
    const value = (JSON.parse(await readFile(join(dir, id, 'meta.json'), 'utf8')) as { createdAtMs?: unknown }).createdAtMs;
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  } catch { return undefined; }
}

/**
 * The chats a pane's CLI has open in `dir`, asked of the process itself.
 *
 * `shell:` launchers start through a shell function, so the pane process is a shell and the CLI
 * is its child; both are asked in one pass. Costs about 50ms and is only used when a
 * conversation is being followed at all.
 */
export async function openChats(pane: number | undefined, dir: string, readPaths = openPaths): Promise<string[]> {
  if (!pane) return [];
  const nativeChildren = await listProcessChildren(pane);
  const children = nativeChildren
    ?? (await tryExec('pgrep', ['-P', String(pane)]))?.split('\n').flatMap((line) => (Number(line.trim()) > 0 ? [Number(line.trim())] : []))
    ?? [];
  const canonicalDir = await realpath(dir).catch(() => undefined);
  const canonicalRoots = new Map<string, Promise<string | undefined>>();
  const chats = new Set<string>();
  for (const pid of [pane, ...children]) {
    for (const path of await readPaths(pid)) {
      const match = CHAT_STORE.exec(path);
      if (!match) continue;
      const root = match[1]!;
      let canonicalRoot = canonicalRoots.get(root);
      if (!canonicalRoot) {
        canonicalRoot = realpath(root).catch(() => undefined);
        canonicalRoots.set(root, canonicalRoot);
      }
      const resolvedRoot = await canonicalRoot;
      if (canonicalDir && resolvedRoot ? resolvedRoot === canonicalDir : root === dir) chats.add(match[2]!);
    }
  }
  return [...chats];
}

export interface ChatDiscoveryProbes {
  workspaceChats(dir: string): Promise<WorkspaceChat[]>;
  openChats(dir: string, terminalId: string): Promise<string[]>;
  terminalRunning(terminalId: string): boolean;
  /** Records the chat this terminal's CLI is working in; returns the session record after. */
  recordChat(chatId: string): AgentSessionView;
}

/**
 * Learns which chats exist in this workspace and keeps the conversation on the one its CLI is
 * working in — including after `/clear`, `/resume`, `/fork` or the resume picker. Updates the
 * watch's chat metadata and open-subagent answer; returns the session record after.
 */
export async function discoverWorkingChat(watch: Watch, session: AgentSessionView, dir: string, probes: ChatDiscoveryProbes): Promise<AgentSessionView> {
  let entries: WorkspaceChat[];
  try { entries = await probes.workspaceChats(dir); } catch { return session; }
  const topLevel: Array<{ id: string; mtime: number }> = [];
  const byId = new Map<string, ChatMeta>();
  // Insert oldest first so the bounded caches evict stale chats rather than active ones that
  // happen to sit earlier in `readdir` order.
  const ordered = [...entries].sort((a, b) => a.mtime - b.mtime);
  for (const { id, mtime, meta } of ordered) {
    byId.set(id, meta);
    watch.metas.delete(id);
    watch.metas.set(id, meta);
    if (meta.subagentInfo?.toolCallId) {
      watch.subagentByToolCallId.delete(meta.subagentInfo.toolCallId);
      watch.subagentByToolCallId.set(meta.subagentInfo.toolCallId, id);
    }
    if (meta.subagentInfo) continue;
    topLevel.push({ id, mtime });
  }
  while (watch.metas.size > 512) watch.metas.delete(watch.metas.keys().next().value!);
  while (watch.subagentByToolCallId.size > 256) watch.subagentByToolCallId.delete(watch.subagentByToolCallId.keys().next().value!);
  if (!session.terminalId || !probes.terminalRunning(session.terminalId)) {
    watch.openSubagentCalls = [];
    watch.openStoresKnown = false;
    return session;
  }

  // Chats are bucketed per workspace, not per terminal, so mtime cannot say which terminal a chat
  // belongs to. The CLI itself can, because it keeps the store of the chat it is working in open
  // (SQLite WAL) — so panes are attributed exactly and two conversations in one project never
  // interfere. Subagent chats are excluded: the CLI may hold one of those open at the same time.
  // The previous answer stays in force while this one is read: history requests and subscribers
  // judge subagents meanwhile, and an empty list would read as "every subagent finished".
  const open = await probes.openChats(dir, session.terminalId);
  // A CLI that is up holds at least its own conversation open; nothing open means no answer —
  // usually one failed `lsof`, which must not flip working subagents to the quiet-time guess.
  if (open.length) {
    watch.openStoresKnown = true;
    watch.openStoresAt = Date.now();
    watch.openSubagentCalls = open.flatMap((id) => {
      const meta = byId.get(id) ?? watch.metas.get(id);
      if (!meta) return [];
      // Pin currently open stores at the recency tail so long-running quiet subagents survive the
      // cache caps and remain resolvable by `rehydrateSubagent`.
      watch.metas.delete(id);
      watch.metas.set(id, meta);
      const toolCallId = meta.subagentInfo?.toolCallId;
      if (!toolCallId) return [];
      watch.subagentByToolCallId.delete(toolCallId);
      watch.subagentByToolCallId.set(toolCallId, id);
      return [toolCallId];
    });
    while (watch.metas.size > 512) watch.metas.delete(watch.metas.keys().next().value!);
    while (watch.subagentByToolCallId.size > 256) watch.subagentByToolCallId.delete(watch.subagentByToolCallId.keys().next().value!);
  } else if (Date.now() - watch.openStoresAt >= OPEN_STORES_GRACE_MS) {
    watch.openStoresKnown = false;
    watch.openSubagentCalls = [];
  }
  // Only the CLI's own answer moves the conversation (docs/NATIVE-BINDING.md §3). Chats are bucketed per
  // workspace, so the newest one says nothing about which terminal wrote it: after `/new` that guess
  // took back the chat just archived, or another conversation's. Without an answer the binding stays —
  // including a chat id this launch assigned whose store the CLI only creates on its first prompt.
  const working = workingChat(open, topLevel);
  if (!working || working.id === session.nativeSessionId) return session;
  return probes.recordChat(working.id);
}
