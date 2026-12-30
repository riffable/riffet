import type { DatabaseSync, StatementSync } from 'node:sqlite';
import type { AgentCallMode, Run, Session } from '../../../../packages/contracts/src/index.js';
import { normalizeRunIdentity, normalizeSessionIdentity, type IdentifiedSession } from '../session-identity.js';
import type { ScreenCheckpoint } from './screen-progress.js';
import type { DeliveryState } from './state.js';

/** One turn a caller asked of a called conversation (`agent_call_turns`, docs/AGENT-CALLS.md §7). */
export interface CallTurnRow {
  /** Initial run id (primary key of the call turn). */
  runId: string;
  /** Currently tracked run id; advances when the user continues a stopped/failed call in its conversation. */
  activeRunId: string;
  callId: string;
  callerSessionId: string;
  callerRunId?: string;
  prompt: string;
  mode: AgentCallMode;
  screen?: ScreenCheckpoint;
  /** The caller stopped waiting: the answer is sent to it as a message when the turn ends (§4.1). */
  background: boolean;
  /** Background delivery is suppressed (caller stopped or permanently undeliverable). */
  suppressed: boolean;
  /** Caller explicitly abandoned this turn via `agent_stop`; user follow-ups will not auto-adopt it. */
  abandonedByStop: boolean;
  /** Number of outcomes already handed back to the caller (foreground or background). */
  deliveredRevision: number;
  /** Highest outcome state handed back to the caller so far. */
  deliveredState?: DeliveryState;
  /** The run id whose outcome was last handed back. */
  deliveredRunId?: string;
  /** Timestamp of the latest delivery; NULL means a background delivery is currently owed. */
  deliveredAt?: string;
  createdAt: string;
  /** Opened by the server on the caller's behalf (a task's 核验): listed for the owner, out of the caller's reach. Stored as mode `check`. */
  byServer?: boolean;
}

interface Raw {
  run_id: string;
  active_run_id: string | null;
  call_id: string;
  caller_session_id: string;
  caller_run_id: string | null;
  prompt: string;
  mode: string;
  screen_progress: string | null;
  background: number;
  suppressed: number;
  abandoned_by_stop: number;
  delivered_revision: number;
  delivered_state: string | null;
  delivered_run_id: string | null;
  delivered_at: string | null;
  created_at: string;
}

export interface CallListEntry {
  session: IdentifiedSession;
  turns: CallTurnRow[];
  runs: Map<string, Run>;
  branch?: string;
}

const parseDeliveryState = (value: string | null): DeliveryState | undefined =>
  value === 'completed' || value === 'failed' || value === 'cancelled' ? value : undefined;

const row = (raw: Raw): CallTurnRow => ({
  runId: raw.run_id,
  activeRunId: raw.active_run_id ?? raw.run_id,
  callId: raw.call_id,
  callerSessionId: raw.caller_session_id,
  ...(raw.caller_run_id ? { callerRunId: raw.caller_run_id } : {}),
  prompt: raw.prompt,
  mode: raw.mode === 'work' ? 'work' : 'consult',
  ...(raw.screen_progress ? { screen: JSON.parse(raw.screen_progress) as ScreenCheckpoint } : {}),
  background: raw.background === 1,
  suppressed: raw.suppressed === 1,
  abandonedByStop: raw.abandoned_by_stop === 1,
  deliveredRevision: Number(raw.delivered_revision ?? 0),
  ...(parseDeliveryState(raw.delivered_state) ? { deliveredState: parseDeliveryState(raw.delivered_state) } : {}),
  ...(raw.delivered_run_id ? { deliveredRunId: raw.delivered_run_id } : {}),
  ...(raw.mode === 'check' ? { byServer: true } : {}),
  ...(raw.delivered_at ? { deliveredAt: raw.delivered_at } : {}),
  createdAt: raw.created_at,
});

export class AgentCallStore {
  private readonly statements = new Map<string, StatementSync>();

  constructor(private readonly db: DatabaseSync) {
    this.migrate();
  }

  private migrate(): void {
    const columns = new Set(
      (this.db.prepare('PRAGMA table_info(agent_call_turns)').all() as Array<{ name: string }>).map(col => col.name),
    );
    const additions: Array<[string, string]> = [
      ['active_run_id', 'TEXT'],
      ['screen_progress', 'TEXT'],
      ['suppressed', 'INTEGER NOT NULL DEFAULT 0'],
      ['abandoned_by_stop', 'INTEGER NOT NULL DEFAULT 0'],
      ['delivered_revision', 'INTEGER NOT NULL DEFAULT 0'],
      ['delivered_state', 'TEXT'],
      ['delivered_run_id', 'TEXT'],
    ];
    for (const [name, definition] of additions) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE agent_call_turns ADD COLUMN ${name} ${definition}`);
    }
    if (columns.has('screen_round_limit') && columns.has('completed_rounds')) {
      this.db.exec(`UPDATE agent_call_turns SET screen_progress=json_object(
        'startRound', 1, 'lastRound', screen_round_limit, 'completedRounds', completed_rounds)
        WHERE screen_round_limit IS NOT NULL AND screen_progress IS NULL`);
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS agent_call_turns_active_run ON agent_call_turns(active_run_id)');
    // Backfill legacy rows that already settled before watermark columns existed.
    this.db.exec(`UPDATE agent_call_turns
      SET active_run_id = COALESCE(active_run_id, run_id),
          delivered_revision = CASE WHEN delivered_at IS NOT NULL AND delivered_revision = 0 THEN 1 ELSE delivered_revision END,
          delivered_state = CASE WHEN delivered_at IS NOT NULL AND delivered_state IS NULL THEN 'completed' ELSE delivered_state END,
          delivered_run_id = CASE WHEN delivered_at IS NOT NULL AND delivered_run_id IS NULL THEN COALESCE(active_run_id, run_id) ELSE delivered_run_id END
      WHERE active_run_id IS NULL OR (delivered_at IS NOT NULL AND (delivered_revision = 0 OR delivered_state IS NULL))`);
  }

  private sql(text: string): StatementSync {
    let stmt = this.statements.get(text);
    if (!stmt) this.statements.set(text, stmt = this.db.prepare(text));
    return stmt;
  }

  insert(turn: Pick<CallTurnRow, 'runId' | 'callId' | 'callerSessionId' | 'callerRunId' | 'prompt' | 'mode' | 'createdAt' | 'byServer' | 'screen'>): void {
    const mode = turn.byServer ? 'check' : turn.mode;
    // A synchronous steer fallback may have been recorded by onRunChanged before steer() returns.
    // Fill in its caller without changing the delivery state that observer has already recorded.
    this.sql(`INSERT INTO agent_call_turns(
        run_id, active_run_id, call_id, caller_session_id, caller_run_id, prompt, mode, screen_progress,
        background, suppressed, abandoned_by_stop, delivered_revision, delivered_state, delivered_run_id, delivered_at, created_at
      ) VALUES(?,?,?,?,?,?,?,?,0,0,0,0,NULL,NULL,NULL,?)
    ON CONFLICT(run_id) DO UPDATE SET caller_run_id=excluded.caller_run_id
      WHERE caller_run_id IS NULL AND excluded.caller_run_id IS NOT NULL`)
      .run(turn.runId, turn.runId, turn.callId, turn.callerSessionId, turn.callerRunId ?? null, turn.prompt, mode, turn.screen ? JSON.stringify(turn.screen) : null, turn.createdAt);
  }

  saveScreen(runId: string, state: ScreenCheckpoint): void {
    this.sql('UPDATE agent_call_turns SET screen_progress=? WHERE run_id=?').run(JSON.stringify(state), runId);
  }

  get(runId: string): CallTurnRow | undefined {
    const raw = this.sql('SELECT * FROM agent_call_turns WHERE run_id=?').get(runId) as Raw | undefined;
    return raw ? row(raw) : undefined;
  }

  findByActiveRun(activeRunId: string): CallTurnRow | undefined {
    const raw = this.sql('SELECT * FROM agent_call_turns WHERE active_run_id=? OR run_id=? LIMIT 1').get(activeRunId, activeRunId) as Raw | undefined;
    return raw ? row(raw) : undefined;
  }

  firstForCall(callId: string): CallTurnRow | undefined {
    const raw = this.sql('SELECT * FROM agent_call_turns WHERE call_id=? ORDER BY created_at, rowid LIMIT 1').get(callId) as Raw | undefined;
    return raw ? row(raw) : undefined;
  }

  findForRun(callId: string, runId: string): CallTurnRow | undefined {
    const raw = this.sql(`SELECT * FROM agent_call_turns
      WHERE call_id=? AND (active_run_id=? OR delivered_run_id=? OR run_id=?)
      ORDER BY created_at, rowid LIMIT 1`).get(callId, runId, runId, runId) as Raw | undefined;
    return raw ? row(raw) : undefined;
  }

  latestForCall(callId: string): CallTurnRow | undefined {
    const raw = this.sql('SELECT * FROM agent_call_turns WHERE call_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(callId) as Raw | undefined;
    return raw ? row(raw) : undefined;
  }

  /** A call's turns, oldest first. */
  turns(callId: string): CallTurnRow[] {
    return (this.sql('SELECT * FROM agent_call_turns WHERE call_id=? ORDER BY created_at, rowid').all(callId) as unknown as Raw[]).map(row);
  }

  /** Reads the call list in bulk, with its currently tracked runs and worktree branches. */
  forCaller(callerSessionId: string): CallListEntry[] {
    const entries = new Map<string, CallListEntry>();
    const rows = this.sql(`WITH calls AS (
      SELECT call_id, MIN(created_at) AS first_at, MIN(rowid) AS first_row
      FROM agent_call_turns WHERE caller_session_id=? GROUP BY call_id
    )
    SELECT t.*, s.json AS session_json, r.json AS run_json, json_extract(p.json,'$.worktree.branch') AS branch
    FROM calls c JOIN sessions s ON s.id=c.call_id
    JOIN agent_call_turns t ON t.call_id=c.call_id LEFT JOIN runs r ON r.id=COALESCE(t.active_run_id, t.run_id)
    LEFT JOIN projects p ON t.mode='work' AND p.id=json_extract(s.json,'$.projectId')
    ORDER BY c.first_at, c.first_row, t.created_at, t.rowid`)
      .all(callerSessionId) as unknown as Array<Raw & { session_json: string; run_json: string | null; branch: string | null }>;
    for (const raw of rows) {
      let entry = entries.get(raw.call_id);
      if (!entry) {
        entry = {
          session: normalizeSessionIdentity(JSON.parse(raw.session_json) as Session),
          turns: [], runs: new Map(),
          ...(raw.branch !== null ? { branch: raw.branch } : {}),
        };
        entries.set(raw.call_id, entry);
      }
      const turn = row(raw);
      entry.turns.push(turn);
      if (raw.run_json !== null) {
        const { backendId } = entry.session;
        entry.runs.set(turn.activeRunId, normalizeRunIdentity(JSON.parse(raw.run_json) as Run, () => backendId));
      }
    }
    return [...entries.values()];
  }

  /** Turns in the background whose current execution has not been handed back. */
  pending(): CallTurnRow[] {
    return (this.sql(`SELECT * FROM agent_call_turns
      WHERE background=1 AND suppressed=0 AND delivered_at IS NULL AND mode!='check'
      ORDER BY created_at`).all() as unknown as Raw[]).map(row);
  }

  /** Every turn not yet handed back goes to the background: at a start no tool call is waiting on one. */
  backgroundAll(): void {
    this.sql(`UPDATE agent_call_turns SET background=1
      WHERE background=0 AND suppressed=0 AND delivered_at IS NULL AND mode!='check'`).run();
  }

  /** Re-arms non-completed, non-suppressed turns whose tracked run reopened or completed while the server was down. */
  rearmReopenedOnStart(): void {
    this.sql(`UPDATE agent_call_turns
      SET background=1, delivered_at=NULL
      WHERE mode!='check' AND suppressed=0 AND abandoned_by_stop=0 AND delivered_at IS NOT NULL
        AND delivered_state IS NOT NULL AND delivered_state!='completed'
        AND EXISTS (
          SELECT 1 FROM runs r
          WHERE r.id = COALESCE(agent_call_turns.active_run_id, agent_call_turns.run_id)
            AND json_extract(r.json,'$.state') IN ('running','completed')
        )`).run();
  }

  background(runId: string): void {
    this.sql(`UPDATE agent_call_turns SET background=1
      WHERE run_id=? AND suppressed=0 AND delivered_at IS NULL`).run(runId);
  }

  /**
   * Advances the delivery watermark when this call claimed the pending slot.
   * Returns true when this call transitioned `delivered_at` from NULL to `at`.
   */
  recordDelivery(runId: string, input: {
    state: DeliveryState;
    deliveredRunId: string;
    at: string;
    incrementRevision?: boolean;
    abandonedByStop?: boolean;
    suppress?: boolean;
  }): boolean {
    const step = input.incrementRevision === false ? 0 : 1;
    const abandoned = input.abandonedByStop ? 1 : 0;
    const suppressed = input.suppress ? 1 : 0;
    const result = this.sql(`UPDATE agent_call_turns
      SET delivered_at=?,
          delivered_state=?,
          delivered_run_id=?,
          delivered_revision=delivered_revision+?,
          abandoned_by_stop=CASE WHEN ?=1 THEN 1 ELSE abandoned_by_stop END,
          suppressed=CASE WHEN ?=1 THEN 1 ELSE suppressed END
      WHERE run_id=? AND delivered_at IS NULL`)
      .run(input.at, input.state, input.deliveredRunId, step, abandoned, suppressed, runId);
    return Number(result.changes) > 0;
  }

  /** Suppresses further background delivery for a turn without erasing previously delivered state. */
  suppress(runId: string, options: { abandonedByStop?: boolean; state?: DeliveryState; deliveredRunId?: string; at?: string } = {}): void {
    const at = options.at ?? new Date().toISOString();
    const abandoned = options.abandonedByStop ? 1 : 0;
    this.sql(`UPDATE agent_call_turns
      SET suppressed=1,
          abandoned_by_stop=CASE WHEN ?=1 THEN 1 ELSE abandoned_by_stop END,
          delivered_at=COALESCE(delivered_at, ?),
          delivered_state=COALESCE(delivered_state, ?),
          delivered_run_id=COALESCE(delivered_run_id, ?)
      WHERE run_id=?`)
      .run(abandoned, at, options.state ?? null, options.deliveredRunId ?? null, runId);
  }

  /**
   * Re-arms a non-completed, non-abandoned turn to track `activeRunId` in the background
   * (either the same run reopened via T7/T8 or a user continuation run in the called conversation).
   */
  rearm(runId: string, activeRunId: string): boolean {
    const result = this.sql(`UPDATE agent_call_turns
      SET active_run_id=?, background=1, suppressed=0, delivered_at=NULL
      WHERE run_id=? AND mode!='check' AND abandoned_by_stop=0
        AND COALESCE(delivered_state,'')!='completed'`)
      .run(activeRunId, runId);
    return Number(result.changes) > 0;
  }

  /** Marks a server-initiated check turn closed immediately upon creation. */
  markServerCheckClosed(runId: string, at: string): void {
    this.sql(`UPDATE agent_call_turns
      SET delivered_at=?, delivered_state='completed', delivered_revision=1, delivered_run_id=run_id
      WHERE run_id=? AND delivered_at IS NULL`).run(at, runId);
  }

  /** Forgets the turns of deleted conversations, called or calling. */
  forget(sessionIds: readonly string[]): void {
    if (!sessionIds.length) return;
    const ids = JSON.stringify(sessionIds);
    this.sql(`DELETE FROM agent_call_turns WHERE call_id IN (SELECT value FROM json_each(?))`).run(ids);
    // A deleted caller has nothing to be sent to; its calls stay readable as conversations of their own.
    this.sql(`UPDATE agent_call_turns
      SET suppressed=1, delivered_at=COALESCE(delivered_at, ?)
      WHERE caller_session_id IN (SELECT value FROM json_each(?))`).run(new Date().toISOString(), ids);
  }
}
