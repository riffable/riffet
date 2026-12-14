import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { GROK_SESSION_BUDGET } from '@contracts';
import { decodeRoot, parseMessage, type ChatMessage, type DecodedRoot } from './proto.js';

/*
 * Read-only access to one Grok Build session: `<GROK_HOME>/agent-host/sessions/<id>/session.sqlite` (WAL).
 *
 * Tables `ItemTable(key, value)` and `cursorDiskKV(key, value)`. Blobs are content-addressed under
 * `cursorDiskKV['agentKv:blob:<64 hex>']`; the latest root is named by `ItemTable['agentHost:sessionManifest']`
 * (`latestRootBlobIdHex`). Every step rewrites the root and appends to the WAL, while the main file's mtime stays
 * where it was, so change detection looks at the WAL too (`signature`). Everything is defensive: the layout is the
 * CLI's own.
 *
 * A read-only handle pays a WAL index recovery on every open and waits on Grok while it writes, so handles are kept
 * per file and closed after `idleDbCloseMs` without use (least recently used first beyond `maxIdleDbs`).
 */

const BLOB_PREFIX = 'agentKv:blob:';
const HEX_ID = /^[0-9a-f]{64}$/;

interface Handle {
  readonly path: string;
  readonly db: DatabaseSync;
  itemStmt: StatementSync | undefined;
  blobStmt: StatementSync | undefined;
  root: { id: string; decoded: DecodedRoot } | undefined;
  idle: NodeJS.Timeout | undefined;
}

// perf-rules: allow read-only SQLite handles; each closes on GROK_SESSION_BUDGET.idleDbCloseMs or beyond maxIdleDbs (LRU)
const handles = new Map<string, Handle>();
// perf-rules: allow global LRU bounded by GROK_SESSION_BUDGET.maxEntries and maxBytes
const messages = new Map<string, { value: ChatMessage | null; bytes: number }>();
let messageBytes = 0;

function drop(handle: Handle): void {
  if (handle.idle) clearTimeout(handle.idle);
  if (handles.get(handle.path) === handle) handles.delete(handle.path);
  try { handle.db.close(); } catch { /* already closed */ }
}

function touch(handle: Handle): void {
  // Map order is recency.
  if (handles.get(handle.path) === handle) { handles.delete(handle.path); handles.set(handle.path, handle); }
  if (handle.idle) clearTimeout(handle.idle);
  handle.idle = setTimeout(() => drop(handle), GROK_SESSION_BUDGET.idleDbCloseMs);
  handle.idle.unref();
  while (handles.size > GROK_SESSION_BUDGET.maxIdleDbs) {
    const oldest = handles.values().next().value as Handle | undefined;
    if (!oldest || oldest === handle) break;
    drop(oldest);
  }
}

function open(path: string): Handle | undefined {
  const known = handles.get(path);
  if (known) { touch(known); return known; }
  if (!existsSync(path)) return undefined;
  let db: DatabaseSync;
  try { db = new DatabaseSync(path, { readOnly: true, timeout: GROK_SESSION_BUDGET.busyTimeoutMs }); }
  catch { return undefined; }
  const handle: Handle = { path, db, itemStmt: undefined, blobStmt: undefined, root: undefined, idle: undefined };
  handles.set(path, handle);
  touch(handle);
  return handle;
}

/** A busy or locked read leaves the handle sound: the caller sees "not read" and the next poll retries. */
function dropUnlessBusy(handle: Handle, error: unknown): void {
  const code = (error as { errcode?: number } | undefined)?.errcode;
  if (code !== 5 && code !== 6) drop(handle);
}

/** Closes every cached handle (tests, shutdown). */
export function closeGrokStores(): void {
  for (const handle of [...handles.values()]) drop(handle);
  messages.clear();
  messageBytes = 0;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export interface GrokSnapshot {
  rootId: string;
  /** Message blob ids in order, the system prompt and injected context included. */
  messageIds: string[];
  /** The assistant step in progress (root field 4), not yet a message blob. */
  pending?: ChatMessage;
}

export class GrokSessionReader {
  constructor(readonly dir: string) {}

  get path(): string { return join(this.dir, 'session.sqlite'); }

  available(): boolean { return existsSync(this.path); }

  /** Size and change time of the database and its WAL; the main file alone does not move while a turn runs. */
  signature(): string {
    return ['', '-wal'].map((suffix) => {
      const info = statSync(this.path + suffix, { throwIfNoEntry: false, bigint: true });
      return info ? `${info.size}:${info.mtimeNs}:${info.ino}` : '-';
    }).join('|');
  }

  private item(key: string): string | undefined {
    const handle = open(this.path);
    if (!handle) return undefined;
    try {
      handle.itemStmt ??= handle.db.prepare('SELECT value FROM ItemTable WHERE key=?');
      const row = handle.itemStmt.get(key) as { value?: string | Uint8Array } | undefined;
      if (row?.value === undefined || row.value === null) return undefined;
      return typeof row.value === 'string' ? row.value : Buffer.from(row.value).toString('utf8');
    } catch (error) {
      dropUnlessBusy(handle, error);
      return undefined;
    }
  }

  private itemJson(key: string): Record<string, unknown> | undefined {
    const text = this.item(key);
    if (!text) return undefined;
    try { const value: unknown = JSON.parse(text); return isRecord(value) ? value : undefined; } catch { return undefined; }
  }

  /** The id of the latest root and when the session was created. */
  manifest(): { rootId?: string; createdAtMs?: number } | undefined {
    const value = this.itemJson('agentHost:sessionManifest');
    if (!value) return undefined;
    const id = typeof value.latestRootBlobIdHex === 'string' && HEX_ID.test(value.latestRootBlobIdHex) ? value.latestRootBlobIdHex : undefined;
    return { ...(id ? { rootId: id } : {}), ...(typeof value.createdAtMs === 'number' ? { createdAtMs: value.createdAtMs } : {}) };
  }

  /** The model key the latest turn ran with. */
  model(): string | undefined {
    const id = this.itemJson('agentHost:turnModel')?.modelId;
    return typeof id === 'string' && id ? id : undefined;
  }

  /**
   * The latest root, or `undefined` when the store, the manifest or the root blob is not there (yet): the root can be
   * committed before a reader sees its blob, and the next change brings it.
   */
  snapshot(): GrokSnapshot | undefined {
    const rootId = this.manifest()?.rootId;
    if (!rootId) return undefined;
    const handle = open(this.path);
    if (!handle) return undefined;
    if (handle.root?.id !== rootId) {
      const data = this.blob(rootId);
      if (!data) return undefined;
      try { handle.root = { id: rootId, decoded: decodeRoot(data) }; } catch { return undefined; }
    }
    const { messageIds, pending } = handle.root.decoded;
    return { rootId, messageIds, ...(pending ? { pending } : {}) };
  }

  readMessage(id: string): { status: 'ok'; message: ChatMessage } | { status: 'missing' | 'invalid' } {
    const key = `${this.path}\0${id}`;
    const cached = messages.get(key);
    if (cached !== undefined) {
      messages.delete(key);
      messages.set(key, cached);
      return cached.value ? { status: 'ok', message: cached.value } : { status: 'invalid' };
    }
    const data = this.blob(id);
    if (!data) return { status: 'missing' };
    const parsed = parseMessage(data) ?? null;
    // Content-addressed, so a hit and a parse failure are both final; only a missing blob may still arrive.
    if (data.byteLength <= GROK_SESSION_BUDGET.maxBytes) {
      messages.set(key, { value: parsed, bytes: data.byteLength });
      messageBytes += data.byteLength;
      while (messages.size > GROK_SESSION_BUDGET.maxEntries || messageBytes > GROK_SESSION_BUDGET.maxBytes) {
        const oldest = messages.keys().next().value as string | undefined;
        if (!oldest) break;
        messageBytes -= messages.get(oldest)?.bytes ?? 0;
        messages.delete(oldest);
      }
    }
    return parsed ? { status: 'ok', message: parsed } : { status: 'invalid' };
  }

  private blob(id: string): Uint8Array | undefined {
    const handle = open(this.path);
    if (!handle) return undefined;
    try {
      handle.blobStmt ??= handle.db.prepare('SELECT value FROM cursorDiskKV WHERE key=?');
      const row = handle.blobStmt.get(BLOB_PREFIX + id) as { value?: Uint8Array | string } | undefined;
      if (row?.value === undefined) return undefined;
      return typeof row.value === 'string' ? Buffer.from(row.value, 'utf8') : row.value;
    } catch (error) {
      dropUnlessBusy(handle, error);
      return undefined;
    }
  }

  /** The sidecar `meta.json` (title); absent before Grok has named the session. */
  title(): string | undefined {
    try {
      const value: unknown = JSON.parse(readFileSync(join(this.dir, 'meta.json'), 'utf8'));
      return isRecord(value) && typeof value.title === 'string' && value.title ? value.title : undefined;
    } catch { return undefined; }
  }

  /** When each turn ended, from `usage.json` (turns Grok has finished), by their request id. */
  turnEnds(): Map<string, string> {
    const ends = new Map<string, string>();
    try {
      const value: unknown = JSON.parse(readFileSync(join(this.dir, 'usage.json'), 'utf8'));
      const turns = isRecord(value) && Array.isArray(value.turns) ? value.turns : [];
      for (const turn of turns) {
        if (!isRecord(turn) || typeof turn.turnId !== 'string' || typeof turn.endedAt !== 'string') continue;
        const ms = Date.parse(turn.endedAt);
        if (Number.isFinite(ms)) ends.set(turn.turnId, new Date(ms).toISOString());
      }
    } catch { /* not written yet */ }
    return ends;
  }
}
