import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ASSISTANT_BUDGET } from '../../../../packages/contracts/src/index.js';
import { resolvePromptLanguage } from '../locale.js';
import { promptLanguageLabel } from '../prompts/index.js';
import type { Store } from '../store.js';
import { LEGACY_DEFAULT_MEMBER_ID } from './team.js';
import { isPublicSession } from '../session-audience.js';

/*
 * Memory consolidation (docs/ASSISTANT.md §7.4, docs/TEAM.md): each night, and before a member's private
 * conversation is summarized, a background run reads what was said since the last one across that member's
 * conversations and puts what is worth keeping into that member's memory files.
 */

/** The hour of the night it runs, in the owner's time zone. */
const NIGHT_HOUR = 4;
const TICK_MS = 5 * 60_000;
/** Legacy cursor key read as a one-time fallback for migrated `'default'` members. */
const LEGACY_CURSOR_KEY = 'assistant-consolidated-through';
/** A summary right after a consolidation adds nothing to it. */
const COMPACT_GAP_MS = 30 * 60_000;
const MESSAGE_CHARS = 2_000;

export interface ConsolidationTarget {
  memberId: string;
  cwd: string;
  /** Optional path to the effective USER.md profile (shared read-only profile for team members). */
  userFile?: string;
  /** Unarchived private interactive conversations owned by this member (newest first). */
  sessionIds: string[];
  enabled: boolean;
}

export interface ConsolidationDeps {
  store: Store;
  /** All active members eligible for keep-alive and/or consolidation. */
  targets(): ConsolidationTarget[];
  timeZone(): string;
  /** Queues the run for [memberId]; false when [key] was used already, and nothing new starts. */
  enqueue(key: string, brief: Record<string, string | number>, memberId: string): boolean;
  /** Whether a run under [key] exists. */
  has(key: string): boolean;
  /**
   * Marks a conversation's CLI history as in use. Other conversations' CLIs clean old histories out of the
   * config directory they share by their own period (docs/ASSISTANT.md §4); one touched each night is never old.
   */
  keepAlive?(sessionId: string): Promise<void>;
  /** Owner's configured UI locale (`settings.assistant.locale`), used as fallback for `replyLanguage`. */
  locale?(): string | undefined;
}

export class Consolidation {
  private timer?: NodeJS.Timeout;
  private readonly lastCompactAt = new Map<string, number>();
  private readonly keptOn = new Map<string, string>();

  constructor(private readonly deps: ConsolidationDeps) {}

  start(): () => void {
    this.timer = setInterval(() => { try { this.nightly(); } catch (error) { console.warn('[riffet] memory consolidation failed', error); } }, TICK_MS);
    this.timer.unref?.();
    return () => { if (this.timer) clearInterval(this.timer); };
  }

  private cursorKey(memberId: string, sessionId: string): string {
    return `member-consolidated-through:${memberId}:${sessionId}`;
  }

  private legacyMemberCursorKey(memberId: string): string {
    return `member-consolidated-through:${memberId}`;
  }

  private nightlyKey(memberId: string, date: string): string {
    return `consolidate:${memberId}:${date}`;
  }

  private compactKey(memberId: string, sessionId: string, stamp: string): string {
    return `consolidate:${memberId}:compact:${sessionId}:${stamp}`;
  }

  /** Once a night, after the hour, for every active member whose private conversations said anything since the last one. */
  nightly(now = new Date()): void {
    const { date, hour } = localParts(now, this.deps.timeZone());
    if (hour < NIGHT_HOUR) return;
    const targets = this.deps.targets();
    const activeIds = new Set(targets.map(target => target.memberId));
    const activeSessions = new Set(targets.flatMap(target => target.sessionIds));
    for (const id of this.keptOn.keys()) { if (!activeIds.has(id)) this.keptOn.delete(id); }
    for (const id of this.lastCompactAt.keys()) { if (!activeSessions.has(id)) this.lastCompactAt.delete(id); }
    for (const target of targets) {
      if (this.keptOn.get(target.memberId) !== date && this.deps.keepAlive) {
        this.keptOn.set(target.memberId, date);
        for (const sessionId of target.sessionIds) {
          void this.deps.keepAlive(sessionId).catch(error => console.warn('[riffet] could not keep member history alive', target.memberId, error instanceof Error ? error.message : error));
        }
      }
      const key = this.nightlyKey(target.memberId, date);
      if (this.deps.has(key)) continue;
      this.consolidate(target, target.sessionIds, key, 'nightly consolidation');
    }
  }

  /** A member's private conversation is about to be summarized: what it holds is read once more before the details go. */
  compacting(sessionId: string): void {
    const target = this.deps.targets().find(item => item.sessionIds.includes(sessionId));
    if (!target) return;
    const prev = this.lastCompactAt.get(sessionId) ?? 0;
    if (Date.now() - prev < COMPACT_GAP_MS) return;
    this.lastCompactAt.set(sessionId, Date.now());
    this.consolidate(target, [sessionId], this.compactKey(target.memberId, sessionId, new Date().toISOString().slice(0, 16)), 'conversation is about to compact');
  }

  private consolidate(target: ConsolidationTarget, sessionIds: readonly string[], key: string, note: string): void {
    if (!target.enabled || !sessionIds.length) return;
    let legacySince = this.deps.store.getSetting<string | undefined>(this.legacyMemberCursorKey(target.memberId), undefined);
    if (legacySince === undefined && target.memberId === LEGACY_DEFAULT_MEMBER_ID) {
      legacySince = this.deps.store.getSetting<string | undefined>(LEGACY_CURSOR_KEY, undefined);
    }
    const messages: Array<{ sessionId: string; at: string; kind: 'user' | 'assistant'; text: string }> = [];
    for (const sessionId of sessionIds) {
      // What was said in a shared chat is never put into the member's memory (docs/design/channels.md).
      try { if (isPublicSession(this.deps.store.getSession(sessionId))) continue; } catch { continue; }
      const since = this.deps.store.getSetting<string | undefined>(this.cursorKey(target.memberId, sessionId), undefined) ?? legacySince;
      for (const message of this.deps.store.indexedMessages(sessionId)) {
        if (message.kind !== 'tool' && (!since || message.at > since)) {
          messages.push({ sessionId, at: message.at, kind: message.kind, text: message.text });
        }
      }
    }
    if (!messages.length) return;
    messages.sort((a, b) => a.at.localeCompare(b.at));
    // The newest are kept when it is too much: older ones were there for an earlier night.
    const rendered = messages.map(message => `[${message.at.slice(0, 16).replace('T', ' ')}] ${message.kind === 'user' ? 'User' : 'You'}: ${clip(message.text.trim().replace(/<\/?riffet-context>/g, ''), MESSAGE_CHARS)}`);
    let total = 0, first = rendered.length;
    while (first > 0 && total + rendered[first - 1]!.length <= ASSISTANT_BUDGET.consolidationChars) total += rendered[--first]!.length + 2;
    if (first === rendered.length) first = rendered.length - 1;
    const included = messages.slice(first);
    const through = included.at(-1)!.at;
    const language = resolvePromptLanguage({
      text: included.map(message => message.text).join('\n'),
      ownerLocale: this.deps.locale?.(),
      fallback: 'en',
    });
    const queued = this.deps.enqueue(key, {
      since: included[0]!.at.slice(0, 16).replace('T', ' '),
      until: through.slice(0, 16).replace('T', ' '),
      note: first > 0 ? `${note}; ${first} earlier message(s) omitted for length` : note,
      messages: rendered.slice(first).join('\n\n'),
      userChars: size(target.userFile ?? join(target.cwd, 'USER.md')).chars,
      indexLines: size(join(target.cwd, 'memory', 'MEMORY.md')).lines,
      replyLanguage: promptLanguageLabel(language),
    }, target.memberId);
    // Advance each session's own cursor independently so compacting one parallel session never skips another.
    if (queued) {
      const latestBySession = new Map<string, string>();
      for (const message of included) latestBySession.set(message.sessionId, message.at);
      for (const [sessionId, at] of latestBySession) {
        this.deps.store.setSetting(this.cursorKey(target.memberId, sessionId), at);
      }
    }
  }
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

function clip(text: string, limit: number): string { return text.length > limit ? `${text.slice(0, limit)} […]` : text; }
