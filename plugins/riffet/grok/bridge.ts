import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { GROK_RUNTIME_BUDGET } from '@contracts';
import type { GrokTurnEnd, GrokTurnId, GrokTurnOutcome, GrokTurnOutcomes } from './turns.js';

const MAX_PROMPT_BYTES = 1024 * 1024;

/**
 * The hook command Grok runs. Outside a Riffet pane (`RIFFET_GROK_BRIDGE` unset) it does nothing. Inside one it drops
 * the few fields the plugin reads into the session's directory and prints nothing: a `Stop` hook's output can
 * block the turn. Prompts are kept for receipts only; tool events are not hooked at all.
 */
export const HOOK_SCRIPT = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const dir = process.env.RIFFET_GROK_BRIDGE;
if (!dir) process.exit(0);
const LIMIT = ${MAX_PROMPT_BYTES * 2};
const chunks = [];
let size = 0;
process.stdin.on('data', chunk => { size += chunk.length; if (size <= LIMIT) chunks.push(chunk); });
process.stdin.on('error', () => process.exit(0));
process.stdin.on('end', () => {
  try {
    if (size > LIMIT) process.exit(0);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const text = (value, max = 4096) => (typeof value === 'string' ? value.slice(0, max) : undefined);
    const payload = {};
    const copy = (name, ...keys) => { for (const key of keys) { const value = text(input[key], name === 'prompt' ? ${MAX_PROMPT_BYTES} : 4096); if (value !== undefined) { payload[name] = value; return; } } };
    copy('event', 'hook_event_name');
    copy('sessionId', 'sessionId', 'session_id');
    copy('promptId', 'promptId', 'prompt_id');
    copy('prompt', 'prompt');
    copy('reason', 'reason');
    copy('source', 'source');
    copy('error', 'error');
    copy('errorDetails', 'errorDetails', 'error_details');
    copy('notificationType', 'notificationType', 'notification_type');
    copy('timestamp', 'timestamp');
    const at = Date.now();
    const name = String(at).padStart(14, '0') + '-' + crypto.randomBytes(6).toString('hex');
    const temporary = path.join(dir, '.' + name + '.tmp');
    fs.writeFileSync(temporary, JSON.stringify({ at, nonce: process.env.RIFFET_GROK_NONCE, payload }), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, path.join(dir, name + '.json'));
  } catch {}
  process.exit(0);
});
`;

/** `<stateDir>/bridge/hook.cjs`, shared by every session; rewritten only when its content differs. */
export async function installHookScript(stateDir: string): Promise<string> {
  const script = join(stateDir, 'bridge', 'hook.cjs');
  const current = await readFile(script, 'utf8').catch(() => undefined);
  if (current === HOOK_SCRIPT) return script;
  await mkdir(dirname(script), { recursive: true, mode: 0o700 });
  const temporary = `${script}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, HOOK_SCRIPT, { mode: 0o600, flag: 'wx' });
    await rename(temporary, script);
  } finally {
    await rm(temporary, { force: true });
  }
  return script;
}

export type HookKind = 'UserPromptSubmit' | 'Stop' | 'StopCancelled' | 'StopFailure' | 'Notification' | 'SessionStart';

export interface HookEvent {
  kind: HookKind;
  /** Epoch ms the hook script ran. */
  at: number;
  sessionId?: string;
  promptId?: string;
  prompt?: string;
  reason?: string;
  source?: string;
  error?: string;
  errorDetails?: string;
  notificationType?: string;
}

const KINDS = new Set<string>(['UserPromptSubmit', 'Stop', 'StopCancelled', 'StopFailure', 'Notification', 'SessionStart']);
const str = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

/** One dropped file, or undefined for a launch other than `nonce` and for anything that is not a hook of this plugin. */
export function parseHookDrop(raw: string, nonce: string): HookEvent | undefined {
  let drop: unknown;
  try {
    drop = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!drop || typeof drop !== 'object') return undefined;
  const { at, nonce: dropped, payload } = drop as Record<string, unknown>;
  if (dropped !== nonce || typeof at !== 'number' || !payload || typeof payload !== 'object') return undefined;
  const p = payload as Record<string, unknown>;
  const kind = str(p.event);
  if (!kind || !KINDS.has(kind)) return undefined;
  return {
    kind: kind as HookKind,
    at,
    ...(str(p.sessionId) ? { sessionId: str(p.sessionId) } : {}),
    ...(str(p.promptId) ? { promptId: str(p.promptId) } : {}),
    ...(typeof p.prompt === 'string' ? { prompt: p.prompt } : {}),
    ...(str(p.reason) ? { reason: str(p.reason) } : {}),
    ...(str(p.source) ? { source: str(p.source) } : {}),
    ...(str(p.error) ? { error: str(p.error) } : {}),
    ...(str(p.errorDetails) ? { errorDetails: str(p.errorDetails) } : {}),
    ...(str(p.notificationType) ? { notificationType: str(p.notificationType) } : {}),
  };
}

export interface HookBatch {
  /** In order: by time, a prompt before the end of its own turn. */
  events: HookEvent[];
  /** Calls once the events are recorded: removes their drop files. */
  settle(): Promise<void>;
}

const RANK: Record<HookKind, number> = { SessionStart: 0, UserPromptSubmit: 1, Notification: 2, Stop: 3, StopCancelled: 3, StopFailure: 3 };

/**
 * Reads the session's drop directory. Files of another launch (a wrong nonce) or of a subagent (a session other than
 * `nativeSessionId`; a `SessionStart` is kept, it says the CLI moved to a new session) are dropped by `settle`. A file that does not parse is removed at once: drops are written by rename, so it is never half written.
 */
export async function readHookDrops(dir: string, nonce: string, nativeSessionId: string | undefined): Promise<HookBatch> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter(name => name.endsWith('.json') && !name.startsWith('.')).sort();
  const events: HookEvent[] = [];
  const used: string[] = [];
  for (const name of names.slice(0, GROK_RUNTIME_BUDGET.dropsPerRead)) {
    const raw = await readFile(join(dir, name), 'utf8').catch(() => undefined);
    used.push(name);
    if (raw === undefined) continue;
    const event = parseHookDrop(raw, nonce);
    if (!event) continue;
    if (event.kind !== 'SessionStart' && nativeSessionId && event.sessionId !== nativeSessionId) continue;
    events.push(event);
  }
  events.sort((a, b) => a.at - b.at || RANK[a.kind] - RANK[b.kind]);
  return { events, settle: async () => { await Promise.all(used.map(name => rm(join(dir, name), { force: true }))); } };
}

// ── Turns ────────────────────────────────────────────────────────────────────

type TurnRecord =
  | { t: 'start'; sid: string; id: GrokTurnId; at: string }
  | { t: 'end'; sid: string; id: GrokTurnId; at: string; end: GrokTurnEnd; error?: string };

const key = (sid: string, id: string) => `${sid}\n${id}`;

/**
 * What the hooks said about a session's turns: which prompts opened and how each ended. Kept in a JSON-lines file so a
 * restarted server still has it, and in memory (bounded) for `GrokTurnOutcomes`. Reading the file is synchronous
 * and happens once per session per server run.
 */
export class TurnLog implements GrokTurnOutcomes {
  private readonly opened = new Map<string, { sid: string; id: GrokTurnId; at: string }>();
  private readonly ended = new Map<string, GrokTurnOutcome & { startedAt?: string }>();
  private lines = 0;

  constructor(private readonly path: string) {
    let raw = '';
    try {
      raw = readFileSync(path, 'utf8');
    } catch {
      /* no log yet */
    }
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        this.apply(JSON.parse(line) as TurnRecord);
        this.lines += 1;
      } catch {
        /* a torn last line */
      }
    }
    if (this.lines > GROK_RUNTIME_BUDGET.outcomesInMemory * 2) this.compact();
  }

  private apply(record: TurnRecord): void {
    const k = key(record.sid, record.id);
    if (record.t === 'start') {
      if (!this.ended.has(k)) this.opened.set(k, { sid: record.sid, id: record.id, at: record.at });
      return;
    }
    const startedAt = this.opened.get(k)?.at;
    this.opened.delete(k);
    this.ended.delete(k);
    this.ended.set(k, { nativeSessionId: record.sid, promptId: record.id, end: record.end, at: record.at, ...(startedAt ? { startedAt } : {}), ...(record.error ? { error: record.error } : {}) });
    while (this.ended.size > GROK_RUNTIME_BUDGET.outcomesInMemory) this.ended.delete(this.ended.keys().next().value as string);
  }

  private compact(): void {
    const records: TurnRecord[] = [
      ...[...this.ended.values()].map((o): TurnRecord => ({ t: 'end', sid: o.nativeSessionId, id: o.promptId, at: o.at, end: o.end, ...(o.error ? { error: o.error } : {}) })),
      ...[...this.opened.values()].map((o): TurnRecord => ({ t: 'start', ...o })),
    ];
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, records.map(record => `${JSON.stringify(record)}\n`).join(''), { mode: 0o600 });
    // Replaced by rename: a crash leaves the old log or the new one, never a truncated one.
    renameSync(temporary, this.path);
    this.lines = records.length;
  }

  private write(record: TurnRecord): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    appendFileSync(this.path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    this.lines += 1;
    this.apply(record);
  }

  outcome(nativeSessionId: string, promptId: GrokTurnId): GrokTurnOutcome | undefined {
    return this.ended.get(key(nativeSessionId, promptId));
  }

  /** Turns that opened and have not ended, oldest first. */
  open(): Array<{ nativeSessionId: string; promptId: GrokTurnId; at: string }> {
    return [...this.opened.values()].map(turn => ({ nativeSessionId: turn.sid, promptId: turn.id, at: turn.at }));
  }

  isOpen(nativeSessionId: string, promptId: GrokTurnId): boolean {
    return this.opened.has(key(nativeSessionId, promptId));
  }

  /** Whether an independent turn of `nativeSessionId` completed strictly after `sinceMs`. */
  hasCompletedAfter(nativeSessionId: string, sinceMs: number): boolean {
    if (!Number.isFinite(sinceMs)) return false;
    for (const item of this.ended.values()) {
      if (item.nativeSessionId !== nativeSessionId || item.end !== 'completed') continue;
      const anchor = Date.parse(item.startedAt ?? item.at);
      if (Number.isFinite(anchor) && anchor > sinceMs) return true;
    }
    return false;
  }

  /** False when the prompt is known already (a drop replayed after a crash). */
  start(nativeSessionId: string, promptId: GrokTurnId, at: string): boolean {
    const k = key(nativeSessionId, promptId);
    if (this.opened.has(k) || this.ended.has(k)) return false;
    this.write({ t: 'start', sid: nativeSessionId, id: promptId, at });
    return true;
  }

  /** False when the turn had already ended. */
  end(nativeSessionId: string, promptId: GrokTurnId, end: GrokTurnEnd, at: string, error?: string): boolean {
    if (this.ended.has(key(nativeSessionId, promptId))) return false;
    this.write({ t: 'end', sid: nativeSessionId, id: promptId, at, end, ...(error ? { error } : {}) });
    return true;
  }

  /** Creates the directory's permissions the way the drop directory has them. */
  static async prepareDirectory(dir: string): Promise<void> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  }
}
