import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { AgentCallMode, Run, Session } from '../../../../packages/contracts/src/index.js';
import { normalizeRunIdentity, normalizeSessionIdentity, type IdentifiedSession } from '../session-identity.js';

/** One turn a caller asked of a called conversation (`agent_call_turns`, docs/AGENT-CALLS.md §7). */
export interface CallTurnRow {
  runId: string;
  callId: string;
  callerSessionId: string;
  callerRunId?: string;
  prompt: string;
  mode: AgentCallMode;
  /** The caller stopped waiting: the answer is sent to it as a message when the turn ends (§4.1). */
  background: boolean;
  /** Handed back (as a tool result or a message) or given up on; nothing more is sent. */
  deliveredAt?: string;
  createdAt: string;
  /** Opened by the server on the caller's behalf (a task's 核验): listed for the owner, out of the caller's reach. Stored as mode `check`. */
  byServer?: boolean;
}

interface Raw {
  run_id: string; call_id: string; caller_session_id: string; caller_run_id: string | null; prompt: string;
  mode: string; background: number; delivered_at: string | null; created_at: string;
}

export interface CallListEntry {
  session: IdentifiedSession;
  turns: CallTurnRow[];
  runs: Map<string, Run>;
  directCommands: string[];
  branch?: string;
}

const row = (raw: Raw): CallTurnRow => ({
  runId: raw.run_id, callId: raw.call_id, callerSessionId: raw.caller_session_id,
  ...(raw.caller_run_id ? { callerRunId: raw.caller_run_id } : {}),
  prompt: raw.prompt, mode: raw.mode === 'work' ? 'work' : 'consult', background: raw.background === 1, ...(raw.mode === 'check' ? { byServer: true } : {}),
  ...(raw.delivered_at ? { deliveredAt: raw.delivered_at } : {}), createdAt: raw.created_at,
});

export class AgentCallStore {
  private readonly statements = new Map<string, StatementSync>();

  constructor(private readonly db: DatabaseSync) {}

  private sql(text: string): StatementSync {
    let stmt = this.statements.get(text);
    if (!stmt) this.statements.set(text, stmt = this.db.prepare(text));
    return stmt;
  }

  insert(turn: Omit<CallTurnRow, 'background' | 'deliveredAt'>): void {
    const mode = turn.byServer ? 'check' : turn.mode;
    this.sql(`INSERT OR IGNORE INTO agent_call_turns(run_id, call_id, caller_session_id, caller_run_id, prompt, mode, background, delivered_at, created_at)
      VALUES(?,?,?,?,?,?,0,NULL,?)`).run(turn.runId, turn.callId, turn.callerSessionId, turn.callerRunId ?? null, turn.prompt, mode, turn.createdAt);
  }

  get(runId: string): CallTurnRow | undefined {
    const raw = this.sql('SELECT * FROM agent_call_turns WHERE run_id=?').get(runId) as Raw | undefined;
    return raw ? row(raw) : undefined;
  }

  /** A call's turns, oldest first. */
  turns(callId: string): CallTurnRow[] {
    return (this.sql('SELECT * FROM agent_call_turns WHERE call_id=? ORDER BY created_at, rowid').all(callId) as unknown as Raw[]).map(row);
  }

  /** Reads the call list in bulk, with just the requested runs and commands that could have taken it over. */
  forCaller(callerSessionId: string): CallListEntry[] {
    const entries = new Map<string, CallListEntry>();
    const rows = this.sql(`WITH calls AS (
      SELECT call_id, MIN(created_at) AS first_at, MIN(rowid) AS first_row
      FROM agent_call_turns WHERE caller_session_id=? GROUP BY call_id
    )
    SELECT t.*, s.json AS session_json, r.json AS run_json, json_extract(p.json,'$.worktree.branch') AS branch
    FROM calls c JOIN sessions s ON s.id=c.call_id
    JOIN agent_call_turns t ON t.call_id=c.call_id LEFT JOIN runs r ON r.id=t.run_id
    LEFT JOIN projects p ON t.mode='work' AND p.id=json_extract(s.json,'$.projectId')
    ORDER BY c.first_at, c.first_row, t.created_at, t.rowid`)
      .all(callerSessionId) as unknown as Array<Raw & { session_json: string; run_json: string | null; branch: string | null }>;
    for (const raw of rows) {
      let entry = entries.get(raw.call_id);
      if (!entry) {
        entry = {
          session: normalizeSessionIdentity(JSON.parse(raw.session_json) as Session),
          turns: [], runs: new Map(), directCommands: [],
          ...(raw.branch !== null ? { branch: raw.branch } : {}),
        };
        entries.set(raw.call_id, entry);
      }
      entry.turns.push(row(raw));
      if (raw.run_json !== null) {
        const { backendId } = entry.session;
        entry.runs.set(raw.run_id, normalizeRunIdentity(JSON.parse(raw.run_json) as Run, () => backendId));
      }
    }
    if (entries.size) {
      const commands = this.sql(`WITH calls AS (
        SELECT call_id FROM agent_call_turns WHERE caller_session_id=? GROUP BY call_id
      )
      SELECT c.call_id, r.command_id FROM calls c JOIN runs r ON r.session_id=c.call_id
      WHERE NOT EXISTS (SELECT 1 FROM agent_call_turns t WHERE t.run_id=r.id AND t.call_id=c.call_id)
        AND json_extract(r.json,'$.createdAt') >= (SELECT MAX(t.created_at) FROM agent_call_turns t WHERE t.call_id=c.call_id)`)
        .all(callerSessionId) as Array<{ call_id: string; command_id: string }>;
      for (const command of commands) entries.get(command.call_id)?.directCommands.push(command.command_id);
    }
    return [...entries.values()];
  }

  /** Calls and follow-ups one turn of the caller made. */
  countForCallerRun(callerRunId: string): number {
    return Number((this.sql('SELECT COUNT(*) AS n FROM agent_call_turns WHERE caller_run_id=?').get(callerRunId) as { n: number }).n);
  }

  /** Only turns requested by the caller occupy its slots, even if a user later takes over a called session. */
  countActiveCalls(callerSessionId: string, ended: ReadonlySet<Run['state']>): number {
    const result = this.sql(`SELECT COUNT(DISTINCT t.call_id) AS n
      FROM agent_call_turns t JOIN runs r ON r.id=t.run_id
      WHERE t.caller_session_id=? AND t.mode!='check'
        AND json_extract(r.json,'$.state') NOT IN (SELECT value FROM json_each(?))`)
      .get(callerSessionId, JSON.stringify([...ended])) as { n: number };
    return result.n;
  }

  /** Turns in the background whose answer has not been handed back. */
  pending(): CallTurnRow[] {
    return (this.sql('SELECT * FROM agent_call_turns WHERE background=1 AND delivered_at IS NULL ORDER BY created_at').all() as unknown as Raw[]).map(row);
  }

  /** Every turn not yet handed back goes to the background: at a start no tool call is waiting on one. */
  backgroundAll(): void {
    this.sql('UPDATE agent_call_turns SET background=1 WHERE background=0 AND delivered_at IS NULL').run();
  }

  background(runId: string): void {
    this.sql('UPDATE agent_call_turns SET background=1 WHERE run_id=? AND delivered_at IS NULL').run(runId);
  }

  /** True when this call marked it: the one that hands the answer back. */
  deliver(runId: string, at: string): boolean {
    return Number(this.sql('UPDATE agent_call_turns SET delivered_at=? WHERE run_id=? AND delivered_at IS NULL').run(at, runId).changes) > 0;
  }

  /** Forgets the turns of deleted conversations, called or calling. */
  forget(sessionIds: readonly string[]): void {
    if (!sessionIds.length) return;
    const ids = JSON.stringify(sessionIds);
    this.sql(`DELETE FROM agent_call_turns WHERE call_id IN (SELECT value FROM json_each(?))`).run(ids);
    // A deleted caller has nothing to be sent to; its calls stay readable as conversations of their own.
    this.sql(`UPDATE agent_call_turns SET delivered_at=COALESCE(delivered_at, ?) WHERE caller_session_id IN (SELECT value FROM json_each(?))`).run(new Date().toISOString(), ids);
  }
}
