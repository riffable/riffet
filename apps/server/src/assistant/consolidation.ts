import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StatementSync } from 'node:sqlite';
import { ASSISTANT_BUDGET, type MemberMemoryStatus, type Session } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { resolvePromptLanguage } from '../locale.js';
import { servingKey } from '../journal/ingest.js';
import { promptLanguageLabel } from '../prompts/index.js';
import { isPrivateMemberInteractiveSession } from '../session-audience.js';
import { redactOutbound } from '../settings/outbound-redaction.js';
import type { Store } from '../store.js';
import { MEMBER_MEMORY_TRIM_PREFIX } from '../store/shared.js';
import { LEGACY_DEFAULT_MEMBER_ID } from './team.js';

const NIGHT_HOUR = 4;
const TICK_MS = 5 * 60_000;
const LEGACY_CURSOR_KEY = 'assistant-consolidated-through';
const LEGACY_BASELINE_KEY = 'member-consolidated-through';
const INTRODUCED_AT_KEY = 'member-memory-v2-started-at';

export interface ConsolidationTarget {
  memberId: string;
  cwd: string;
  userFile?: string;
  /** All eligible unarchived conversations, newest first. */
  sessionIds: string[];
  enabled: boolean;
}

interface MessageReference {
  messageId: string;
  at: string;
  kind: 'user' | 'assistant';
  version: string;
  text?: string;
}

export interface ConsolidationSource extends Omit<MessageReference, 'text'> {
  sourceId: string;
  sessionId: string;
  projectId: string;
  sessionTitle?: string;
  /** UTF-16 offsets into the message text supplied as evidence. */
  start: number;
  end: number;
  length: number;
}

export interface ConsolidationBatch {
  id: string;
  memberId: string;
  revision: string;
  sources: ConsolidationSource[];
}

type MemoryRunSummary = NonNullable<MemberMemoryStatus['latest']>;

export interface ConsolidationDeps {
  store: Store;
  targets(memberId?: string): ConsolidationTarget[];
  timeZone(): string;
  enqueue(batch: ConsolidationBatch, brief: Record<string, string | number>, attempt: number): void;
  latest(memberId: string): (MemoryRunSummary & { attempt?: number }) | undefined;
  atLimit?(memberId: string): boolean;
  revision?(memberId: string): string;
  withdrawn?(memberId: string, sessionId: string, messageId: string): boolean;
  keepAlive?(sessionId: string): Promise<void>;
  locale?(): string | undefined;
}

function indexVersion(message: { kind: MessageReference['kind']; text: string; at: string; messageId: string }): MessageReference {
  return { ...message, version: createHash('sha256').update(JSON.stringify([message.kind, message.text])).digest('hex') };
}

export function sourceVersion(store: Store, sessionId: string, messageId: string): string | undefined {
  if (servingKey(store.journal, sessionId, 'main').scratch) return undefined;
  if (store.journal.peek(sessionId)) return store.journal.locate(sessionId, messageId)?.digest;
  for (const message of store.indexedMessageSources(sessionId, messageId)) return indexVersion(message).version;
  return undefined;
}

export class Consolidation {
  private readonly upsertProgress: StatementSync;
  private readonly upgradedAt: string;
  private readonly keptOn = new Map<string, string>();
  /** Counts by immutable journal head; a growing conversation only invalidates its own count. */
  private readonly counts = new Map<string, { memberId: string; head: string; pending: number }>();

  constructor(private readonly deps: ConsolidationDeps) {
    const introducedAt = deps.store.getSetting<string | undefined>(INTRODUCED_AT_KEY, undefined);
    this.upgradedAt = introducedAt ?? new Date().toISOString();
    if (!introducedAt) deps.store.setSetting(INTRODUCED_AT_KEY, this.upgradedAt);
    deps.store.db.exec(`
      CREATE TABLE IF NOT EXISTS member_memory_progress (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        version TEXT NOT NULL,
        next_offset INTEGER NOT NULL,
        complete INTEGER NOT NULL,
        PRIMARY KEY (session_id,member_id,message_id,version)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS member_memory_progress_member ON member_memory_progress(member_id);
      CREATE TABLE IF NOT EXISTS member_memory_legacy (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        member_id TEXT NOT NULL,
        source TEXT NOT NULL,
        PRIMARY KEY (session_id,member_id,source)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS member_memory_legacy_member ON member_memory_legacy(member_id);
    `);
    this.upsertProgress = deps.store.db.prepare(`INSERT INTO member_memory_progress(session_id,member_id,message_id,version,next_offset,complete)
      VALUES(?,?,?,?,?,?) ON CONFLICT DO UPDATE SET next_offset=MAX(next_offset,excluded.next_offset),complete=MAX(complete,excluded.complete)`);
  }

  start(): () => void {
    const timer = setInterval(() => {
      try { this.tick(); } catch (error) { console.warn('[riffet] memory consolidation failed', error); }
    }, TICK_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  private tick(now = new Date()): void {
    if (localParts(now, this.deps.timeZone()).hour === NIGHT_HOUR) this.nightly(now);
    const idleBefore = new Date(now.getTime() - ASSISTANT_BUDGET.consolidationIdleMs).toISOString();
    for (const target of this.deps.targets()) {
      this.select(target, 'idle conversation', now, { idleBefore });
    }
  }

  nightly(now = new Date()): void {
    const { date, hour } = localParts(now, this.deps.timeZone());
    if (hour < NIGHT_HOUR) return;
    const targets = this.deps.targets();
    const activeIds = new Set(targets.map(target => target.memberId));
    const activeSessions = new Set(targets.flatMap(target => target.sessionIds));
    for (const id of this.keptOn.keys()) if (!activeIds.has(id)) this.keptOn.delete(id);
    for (const id of this.counts.keys()) if (!activeSessions.has(id)) this.counts.delete(id);
    for (const target of targets) {
      if (this.keptOn.get(target.memberId) !== date && this.deps.keepAlive) {
        this.keptOn.set(target.memberId, date);
        for (const sessionId of target.sessionIds.slice(0, ASSISTANT_BUDGET.consolidationHistoryPage)) {
          void this.deps.keepAlive(sessionId).catch(error => console.warn('[riffet] could not keep member history alive', target.memberId, error instanceof Error ? error.message : error));
        }
      }
      this.select(target, 'nightly consolidation', now);
    }
  }

  compacting(sessionId: string): void {
    const target = this.deps.targets().find(item => item.sessionIds.includes(sessionId));
    if (target) this.select(target, 'conversation is about to compact', new Date(), { sessionId });
  }

  trigger(memberId: string): MemberMemoryStatus {
    const target = this.deps.targets(memberId).find(item => item.memberId === memberId);
    if (target) this.select(target, 'manual consolidation', new Date(), { manual: true });
    return this.status(memberId);
  }

  status(memberId: string): MemberMemoryStatus {
    const target = this.deps.targets(memberId).find(item => item.memberId === memberId);
    const latest = this.deps.latest(memberId);
    const latestStatus = latest && this.publicSummary(latest);
    let pending = 0;
    if (target?.enabled) for (const session of this.sessions(target.sessionIds)) pending += this.pending(target.memberId, session);
    const state = !target?.enabled ? 'disabled' : latest?.state === 'running' ? 'running'
      : !pending ? 'idle' : this.deps.atLimit?.(memberId) ? 'budget'
      : latest?.state === 'failed' ? 'failed' : latest?.state === 'queued' ? 'queued' : 'pending';
    return { enabled: target?.enabled ?? false, state, pending, ...(latestStatus ? { latest: latestStatus } : {}) };
  }

  private publicSummary({ attempt: _attempt, ...summary }: MemoryRunSummary & { attempt?: number }): MemoryRunSummary {
    return summary;
  }

  /** Used at launch and immediately before a report can write anything. */
  validate(batch: ConsolidationBatch): boolean {
    const target = this.deps.targets(batch.memberId).find(item => item.memberId === batch.memberId);
    if (!target?.enabled || batch.revision !== (this.deps.revision?.(batch.memberId) ?? '')) return false;
    const eligible = new Set(target.sessionIds);
    const checked = new Set<string>();
    return batch.sources.every(source => {
      const key = JSON.stringify([source.sessionId, source.messageId, source.version]);
      if (checked.has(key)) return true;
      const session = this.deps.store.findSession(source.sessionId);
      if (!eligible.has(source.sessionId) || !isPrivateMemberInteractiveSession(session) || session?.projectId !== source.projectId) return false;
      if (this.deps.withdrawn?.(batch.memberId, source.sessionId, source.messageId)
        || sourceVersion(this.deps.store, source.sessionId, source.messageId) !== source.version) return false;
      checked.add(key);
      return true;
    });
  }

  /** Reads a queued batch's exact evidence just before launch. The queue keeps references only. */
  render(batch: ConsolidationBatch): string {
    if (!this.validate(batch)) throw new AppError('MEMORY_BATCH_STALE', 'Memory sources or settings changed', 409);
    const rows: string[] = [];
    let last: ConsolidationSource | undefined;
    let messageText: string | undefined;
    for (const source of batch.sources) {
      if (source.sessionId !== last?.sessionId) rows.push(sourceHeader(batch.memberId, source.projectId, source.sessionId, source.sessionTitle));
      if (source.sessionId !== last?.sessionId || source.messageId !== last?.messageId) messageText = this.textFor(source.sessionId, source);
      if (!messageText || messageText.length !== source.length) throw new AppError('MEMORY_BATCH_STALE', 'A memory source changed or is missing', 409);
      rows.push(sourceRow(source,messageText.slice(source.start, source.end)));
      last = source;
    }
    return rows.join('\n');
  }

  /** A claimed statement must quote the exact redacted fragment from a directly opened owner conversation. */
  quoted(source: ConsolidationSource, quote: string): boolean {
    if (source.kind !== 'user' || !quote.trim()) return false;
    const session = this.deps.store.findSession(source.sessionId);
    if (!session || session.origin || session.inheritedHistory || session.projectId !== source.projectId
      || !isPrivateMemberInteractiveSession(session)) return false;
    const text = this.textFor(source.sessionId, source);
    return Boolean(text && text.length === source.length && text.slice(source.start, source.end).includes(quote));
  }

  /** Committed with the run's receipt, after the reported change has been applied. */
  confirm(batch: ConsolidationBatch): void {
    const store = this.deps.store;
    const completedThrough = new Map<string, string>();
    for (const source of batch.sources) {
      const complete = source.end === source.length;
      this.record(batch.memberId, source.sessionId, source, source.end, complete);
      this.counts.delete(source.sessionId);
      if (complete && source.at > (completedThrough.get(source.sessionId) ?? '')) completedThrough.set(source.sessionId, source.at);
    }
    // The legacy timestamp still protects old tool outputs. Only a fully covered session can move that protection forward.
    for (const [id, at] of completedThrough) {
      const session = store.findSession(id);
      if (!session) continue;
      let pending = false;
      for (const _message of this.pendingMessages(batch.memberId, session)) { pending = true; break; }
      if (pending) continue;
      const key = `${MEMBER_MEMORY_TRIM_PREFIX}${id}`;
      const prior = store.getSetting<{ memberId: string; at: string } | undefined>(key, undefined);
      if (prior?.memberId !== batch.memberId || prior.at < at) store.setSetting(key, { memberId: batch.memberId, at });
    }
    const last = batch.sources.at(-1);
    if (last) store.setSetting(`member-memory-last-session:${batch.memberId}`, last.sessionId);
  }

  removeMember(memberId: string): void {
    this.deps.store.db.prepare('DELETE FROM member_memory_progress WHERE member_id=?').run(memberId);
    this.deps.store.db.prepare('DELETE FROM member_memory_legacy WHERE member_id=?').run(memberId);
    this.deps.store.deleteSetting(`member-memory-last-session:${memberId}`);
    this.keptOn.delete(memberId);
    for (const [id, count] of this.counts) if (count.memberId === memberId) this.counts.delete(id);
  }

  private *sessions(ids: readonly string[]): Generator<Session> {
    const pageSize = ASSISTANT_BUDGET.consolidationHistoryPage;
    for (let start = 0; start < ids.length; start += pageSize) {
      for (const id of ids.slice(start, start + pageSize)) {
        const session = this.deps.store.findSession(id);
        if (session && isPrivateMemberInteractiveSession(session)) yield session;
      }
    }
  }

  private *references(sessionId: string): Generator<MessageReference> {
    const store = this.deps.store;
    // Canonical turns survive a disposable search-index rebuild and contain the complete message.
    if (servingKey(store.journal, sessionId, 'main').scratch) return;
    if (store.journal.peek(sessionId)) {
      yield* store.journal.messageReferences(sessionId);
      return;
    }
    for (const message of store.indexedMessageSources(sessionId)) yield indexVersion(message);
  }

  private textFor(sessionId: string, message: MessageReference): string | undefined {
    if (message.text !== undefined) return evidenceText(message.text);
    const store = this.deps.store;
    const journal = store.journal;
    if (!journal.peek(sessionId)) {
      for (const row of store.indexedMessageSources(sessionId, message.messageId)) {
        if (indexVersion(row).version === message.version) return evidenceText(row.text);
      }
      return undefined;
    }
    const head = journal.locate(sessionId, message.messageId);
    if (!head || head.digest !== message.version) return undefined;
    const row = journal.storedRow(sessionId, head.seq);
    if (!row || row.blobMissing) return undefined;
    const content = (JSON.parse(row.text) as { data?: { content?: { text?: unknown } } })?.data?.content;
    return typeof content?.text === 'string' ? evidenceText(content.text) : undefined;
  }

  private restoreLegacyBaseline(memberId: string, session: Session): boolean {
    const store = this.deps.store;
    const source = store.journal.peek(session.id) ? 'journal' : 'index';
    const migrated = store.db.prepare('SELECT 1 FROM member_memory_legacy WHERE session_id=? AND member_id=? AND source=?');
    const old = store.getSetting<string | undefined>(`${LEGACY_BASELINE_KEY}:${memberId}:${session.id}`, undefined)
      ?? store.getSetting<string | undefined>(`${LEGACY_BASELINE_KEY}:${memberId}`, undefined)
      ?? (memberId === LEGACY_DEFAULT_MEMBER_ID ? store.getSetting<string | undefined>(LEGACY_CURSOR_KEY, undefined) : undefined)
      // Existing conversations with no previous progress do not initiate a historical replay on upgrade.
      ?? (session.createdAt <= this.upgradedAt ? this.upgradedAt : undefined);
    if (!old || migrated.get(session.id, memberId, source)) return true;
    // An empty or still importing journal cannot establish which old versions were already present.
    let hasSource = false;
    for (const _message of this.references(session.id)) { hasSource = true; break; }
    if (!hasSource) return false;
    store.transaction(() => {
      for (const message of this.references(session.id)) {
        if (message.at <= old) this.record(memberId, session.id, message, 0, true);
      }
      store.db.prepare('INSERT INTO member_memory_legacy(session_id,member_id,source) VALUES(?,?,?)').run(session.id, memberId, source);
    });
    return true;
  }

  private record(memberId: string, sessionId: string, message: MessageReference, next: number, complete: boolean): void {
    this.upsertProgress.run(sessionId, memberId, message.messageId, message.version, next, Number(complete));
  }

  private *pendingMessages(memberId: string, session: Session): Generator<MessageReference & { offset: number }> {
    if (!this.restoreLegacyBaseline(memberId, session)) return;
    const processed = this.deps.store.db.prepare('SELECT next_offset,complete FROM member_memory_progress WHERE session_id=? AND member_id=? AND message_id=? AND version=?');
    for (const message of this.references(session.id)) {
      const progress = processed.get(session.id, memberId, message.messageId, message.version) as { next_offset: number; complete: number } | undefined;
      if (!progress?.complete && !this.deps.withdrawn?.(memberId, session.id, message.messageId)) yield { ...message, offset: progress?.next_offset ?? 0 };
    }
  }

  private pending(memberId: string, session: Session): number {
    const journal = !servingKey(this.deps.store.journal, session.id, 'main').scratch && this.deps.store.journal.peek(session.id);
    const policy = this.deps.store.getSetting('member-memory-receipt:' + memberId, '');
    const head = journal && `${journal.generation}:${journal.lastSeq}:${policy}`;
    const previous = this.counts.get(session.id);
    if (head && previous?.head === head && previous.memberId === memberId) return previous.pending;
    let pending = 0;
    for (const _message of this.pendingMessages(memberId, session)) pending++;
    if (head) this.counts.set(session.id, { head, memberId: memberId, pending });
    return pending;
  }

  private select(target: ConsolidationTarget, note: string, now: Date, options: { sessionId?: string; idleBefore?: string; manual?: boolean } = {}): void {
    if (!target.enabled || this.deps.atLimit?.(target.memberId)) return;
    const latest = this.deps.latest(target.memberId);
    if (latest?.state === 'queued' || latest?.state === 'running') return;
    const failures = latest?.state === 'failed' ? (latest.attempt ?? 1) : 0;
    if (!options.manual && failures && (failures >= ASSISTANT_BUDGET.consolidationRetries
      || now.getTime() - Date.parse(latest?.endedAt ?? latest!.createdAt) < ASSISTANT_BUDGET.consolidationRetryMs)) return;
    const last = this.deps.store.getSetting<string | null>(`member-memory-last-session:${target.memberId}`, null);
    let ids = options.sessionId ? [options.sessionId] : [...target.sessionIds].sort();
    const pivot = last ? ids.findIndex(id => id > last) : 0;
    if (pivot > 0) ids = [...ids.slice(pivot), ...ids.slice(0, pivot)];

    const batch: ConsolidationBatch = { id: randomUUID(), memberId: target.memberId, revision: '', sources: [] };
    const rendered: string[] = [];
    let budget = ASSISTANT_BUDGET.consolidationChars as number;
    let textChars = 0;
    const included: string[] = [];
    for (const session of this.sessions(ids)) {
      if (options.idleBefore && (!(session.state === 'idle' || session.state === 'interrupted' || session.state === 'failed')
        || (session.lastActivityAt ?? session.updatedAt) > options.idleBefore)) continue;
      const cached = this.counts.get(session.id);
      if (cached?.pending===0 && this.pending(target.memberId,session)===0) continue;
      const title = redactOutbound(session.displayTitle ?? session.title).text.slice(0, ASSISTANT_BUDGET.consolidationTitleChars);
      const header = sourceHeader(target.memberId, session.projectId, session.id, title);
      let started = false;
      for (const message of this.pendingMessages(target.memberId, session)) {
        const text = this.textFor(session.id, message);
        if (!text || message.offset >= text.length) continue;
        let offset = message.offset;
        while (offset < text.length) {
          const source: ConsolidationSource = {
            sourceId: `S${batch.sources.length + 1}`, sessionId: session.id, projectId: session.projectId, sessionTitle: title,
            messageId: message.messageId, at: message.at, kind: message.kind, version: message.version,
            start: offset, end: fragmentEnd(text, offset), length: text.length,
          };
          const fragment = text.slice(source.start, source.end);
          const row = sourceRow(source, fragment);
          const cost = row.length + 1 + (started ? 0 : header.length + 1);
          if (cost > budget) break;
          if (!started) rendered.push(header);
          rendered.push(row);
          started = true;
          budget -= cost;
          offset = source.end;
          textChars += fragment.length;
          included.push(fragment);
          batch.sources.push(source);
        }
        if (offset < text.length) break;
      }
      if (!started && !this.counts.has(session.id)) this.pending(target.memberId, session);
      if (budget < ASSISTANT_BUDGET.consolidationFragmentChars) break;
    }
    if (!batch.sources.length || (options.idleBefore && textChars < ASSISTANT_BUDGET.consolidationIdleChars)) return;
    const language = resolvePromptLanguage({ text: included.join('\n'), ownerLocale: this.deps.locale?.(), fallback: 'en' });
    batch.revision = this.deps.revision?.(target.memberId) ?? '';
    this.deps.enqueue(batch, {
      since: batch.sources[0]!.at,
      until: batch.sources.at(-1)!.at,
      note,
      messages: rendered.join('\n'),
      userChars: size(target.userFile ?? join(target.cwd, 'USER.md')).chars,
      indexLines: size(join(target.cwd, 'memory', 'MEMORY.md')).lines,
      replyLanguage: promptLanguageLabel(language),
    }, options.manual ? 1 : failures + 1);
  }
}

function sourceHeader(memberId: string, projectId: string, sessionId: string, title?: string): string {
  return JSON.stringify({ memberId, projectId, sessionId, ...(title ? { title } : {}) });
}

function sourceRow(source: ConsolidationSource, text: string): string {
  return JSON.stringify({ sourceId: source.sourceId, messageId: redactOutbound(source.messageId).text, at: source.at, author: source.kind, version: source.version,
    start: source.start, end: source.end, length: source.length, text });
}

function evidenceText(text: string): string {
  return redactOutbound(text.replace(/<riffet-context>[\s\S]*?<\/riffet-context>/gi, '').trim()).text;
}

function fragmentEnd(text: string, start: number): number {
  const end = Math.min(start + ASSISTANT_BUDGET.consolidationFragmentChars, text.length);
  const after = text.charCodeAt(end);
  return after >= 0xdc00 && after <= 0xdfff ? end - 1 : end;
}

function size(path: string): { chars: number; lines: number } {
  try { const text = readFileSync(path, 'utf8'); return { chars: text.length, lines: text.split('\n').filter(line => line.trim()).length }; } catch { return { chars: 0, lines: 0 }; }
}

function localParts(at: Date, timeZone: string): { date: string; hour: number } {
  let zone = timeZone;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); } catch { zone = Intl.DateTimeFormat().resolvedOptions().timeZone; }
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(at);
  const value = (type: string) => parts.find(part => part.type === type)?.value ?? '';
  return { date: `${value('year')}-${value('month')}-${value('day')}`, hour: Number(value('hour')) };
}
