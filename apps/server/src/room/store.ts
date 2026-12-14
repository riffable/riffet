import type { DatabaseSync } from 'node:sqlite';
import type { AgentMention, NativeBackendId, RoomParticipant, RoomParticipantRole, RoomTurn, RoomTurnStatus } from '../../../../packages/contracts/src/index.js';

export interface StoredRoomParticipant extends RoomParticipant {
  briefed: boolean;
  heard: string[];
}

interface ParticipantRow {
  id: string;
  room_session_id: string;
  seat_session_id: string;
  role: string;
  backend_id: string;
  backend_profile_id: string | null;
  model: string | null;
  member_id: string | null;
  label: string;
  briefed: number;
  heard_json: string;
  created_at: string;
  updated_at: string;
}

interface TurnRow {
  id: string;
  room_session_id: string;
  message_id: string;
  participant_id: string;
  seat_session_id: string;
  seat_run_id: string;
  backend_id: string;
  model: string | null;
  member_id: string | null;
  speaker_label: string;
  user_text: string;
  user_prompt: string;
  mentions_json: string;
  after_main_run_id: string | null;
  status: string;
  answer_text: string | null;
  changed_files_json: string | null;
  error: string | null;
  created_at: string;
  completed_at: string | null;
}

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function toParticipant(row: ParticipantRow): StoredRoomParticipant {
  return {
    id: row.id,
    roomSessionId: row.room_session_id,
    seatSessionId: row.seat_session_id,
    role: row.role === 'main' ? 'main' : 'guest',
    backendId: row.backend_id as NativeBackendId,
    ...(row.backend_profile_id ? { backendProfileId: row.backend_profile_id } : {}),
    ...(row.model ? { model: row.model } : {}),
    ...(row.member_id ? { memberId: row.member_id } : {}),
    label: row.label,
    briefed: row.briefed === 1,
    heard: parseJson<string[]>(row.heard_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toTurn(row: TurnRow): RoomTurn {
  const changedFiles = parseJson<string[]>(row.changed_files_json, []);
  return {
    id: row.id,
    roomSessionId: row.room_session_id,
    messageId: row.message_id,
    participantId: row.participant_id,
    seatSessionId: row.seat_session_id,
    seatRunId: row.seat_run_id,
    backendId: row.backend_id as NativeBackendId,
    ...(row.model ? { model: row.model } : {}),
    ...(row.member_id ? { memberId: row.member_id } : {}),
    speakerLabel: row.speaker_label,
    userText: row.user_text,
    userPrompt: row.user_prompt,
    mentions: parseJson<AgentMention[]>(row.mentions_json, []),
    ...(row.after_main_run_id ? { afterMainRunId: row.after_main_run_id } : {}),
    status: row.status as RoomTurnStatus,
    ...(row.answer_text !== null ? { answerText: row.answer_text } : {}),
    ...(changedFiles.length ? { changedFiles } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    createdAt: row.created_at,
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
  };
}

export function publicParticipant(item: StoredRoomParticipant): RoomParticipant {
  const { briefed: _b, heard: _h, ...rest } = item;
  return rest;
}

/** Sole writer for `room_participants` and `room_turns` in `workbench.db`. */
export class RoomStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS room_participants (
        room_session_id TEXT NOT NULL,
        id TEXT NOT NULL,
        seat_session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        backend_id TEXT NOT NULL,
        backend_profile_id TEXT,
        model TEXT,
        member_id TEXT,
        label TEXT NOT NULL,
        briefed INTEGER NOT NULL DEFAULT 0,
        heard_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (room_session_id, id)
      );
      CREATE INDEX IF NOT EXISTS idx_room_participants_seat ON room_participants(seat_session_id);

      CREATE TABLE IF NOT EXISTS room_turns (
        id TEXT PRIMARY KEY,
        room_session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        participant_id TEXT NOT NULL,
        seat_session_id TEXT NOT NULL,
        seat_run_id TEXT NOT NULL,
        backend_id TEXT NOT NULL,
        model TEXT,
        member_id TEXT,
        speaker_label TEXT NOT NULL,
        user_text TEXT NOT NULL,
        user_prompt TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        after_main_run_id TEXT,
        status TEXT NOT NULL,
        answer_text TEXT,
        changed_files_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_room_turns_session ON room_turns(room_session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_room_turns_message ON room_turns(room_session_id, message_id);
      CREATE INDEX IF NOT EXISTS idx_room_turns_seat_run ON room_turns(seat_session_id, seat_run_id);
    `);
  }

  hasRoom(roomSessionId: string): boolean {
    const row = this.db.prepare('SELECT 1 AS found FROM room_participants WHERE room_session_id = ? LIMIT 1').get(roomSessionId) as { found: number } | undefined;
    return Boolean(row);
  }

  listParticipants(roomSessionId: string): StoredRoomParticipant[] {
    const rows = this.db.prepare('SELECT * FROM room_participants WHERE room_session_id = ? ORDER BY created_at ASC, id ASC').all(roomSessionId) as unknown as ParticipantRow[];
    return rows.map(toParticipant);
  }

  getParticipant(roomSessionId: string, id: string): StoredRoomParticipant | undefined {
    const row = this.db.prepare('SELECT * FROM room_participants WHERE room_session_id = ? AND id = ?').get(roomSessionId, id) as ParticipantRow | undefined;
    return row ? toParticipant(row) : undefined;
  }

  findParticipantBySeat(seatSessionId: string): StoredRoomParticipant | undefined {
    const row = this.db.prepare('SELECT * FROM room_participants WHERE seat_session_id = ? LIMIT 1').get(seatSessionId) as ParticipantRow | undefined;
    return row ? toParticipant(row) : undefined;
  }

  upsertParticipant(input: {
    roomSessionId: string;
    id: string;
    seatSessionId: string;
    role: RoomParticipantRole;
    backendId: NativeBackendId;
    backendProfileId?: string;
    model?: string;
    memberId?: string;
    label: string;
    briefed: boolean;
    heard: readonly string[];
    now?: string;
  }): StoredRoomParticipant {
    const now = input.now ?? new Date().toISOString();
    const existing = this.getParticipant(input.roomSessionId, input.id);
    const createdAt = existing?.createdAt ?? now;
    const heard = [...new Set(input.heard)];
    this.db.prepare(`
      INSERT INTO room_participants (
        room_session_id, id, seat_session_id, role, backend_id, backend_profile_id, model, member_id,
        label, briefed, heard_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(room_session_id, id) DO UPDATE SET
        seat_session_id = excluded.seat_session_id,
        backend_id = excluded.backend_id,
        backend_profile_id = excluded.backend_profile_id,
        model = excluded.model,
        member_id = excluded.member_id,
        label = excluded.label,
        briefed = excluded.briefed,
        heard_json = excluded.heard_json,
        updated_at = excluded.updated_at
    `).run(
      input.roomSessionId,
      input.id,
      input.seatSessionId,
      input.role,
      input.backendId,
      input.backendProfileId ?? null,
      input.model ?? null,
      input.memberId ?? null,
      input.label,
      input.briefed ? 1 : 0,
      JSON.stringify(heard),
      createdAt,
      now,
    );
    return this.getParticipant(input.roomSessionId, input.id)!;
  }

  markHeard(roomSessionId: string, participantId: string, addedIds: readonly string[], briefed = true): StoredRoomParticipant | undefined {
    const current = this.getParticipant(roomSessionId, participantId);
    if (!current) return undefined;
    const heard = [...new Set([...current.heard, ...addedIds])];
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE room_participants
      SET briefed = ?, heard_json = ?, updated_at = ?
      WHERE room_session_id = ? AND id = ?
    `).run(briefed || current.briefed ? 1 : 0, JSON.stringify(heard), now, roomSessionId, participantId);
    return this.getParticipant(roomSessionId, participantId);
  }

  listTurns(roomSessionId: string): RoomTurn[] {
    const rows = this.db.prepare('SELECT * FROM room_turns WHERE room_session_id = ? ORDER BY created_at ASC, rowid ASC').all(roomSessionId) as unknown as TurnRow[];
    return rows.map(toTurn);
  }

  getTurn(id: string): RoomTurn | undefined {
    const row = this.db.prepare('SELECT * FROM room_turns WHERE id = ?').get(id) as TurnRow | undefined;
    return row ? toTurn(row) : undefined;
  }

  findTurnsByMessage(roomSessionId: string, messageId: string): RoomTurn[] {
    const rows = this.db.prepare('SELECT * FROM room_turns WHERE room_session_id = ? AND message_id = ? ORDER BY created_at ASC, rowid ASC').all(roomSessionId, messageId) as unknown as TurnRow[];
    return rows.map(toTurn);
  }

  findTurnBySeatRun(seatSessionId: string, seatRunId: string): RoomTurn | undefined {
    const row = this.db.prepare('SELECT * FROM room_turns WHERE seat_session_id = ? AND seat_run_id = ? LIMIT 1').get(seatSessionId, seatRunId) as TurnRow | undefined;
    return row ? toTurn(row) : undefined;
  }

  listOpenTurns(): RoomTurn[] {
    const rows = this.db.prepare("SELECT * FROM room_turns WHERE status IN ('running', 'waiting') ORDER BY created_at ASC").all() as unknown as TurnRow[];
    return rows.map(toTurn);
  }

  insertTurn(turn: Omit<RoomTurn, 'draftText'>): RoomTurn {
    this.db.prepare(`
      INSERT INTO room_turns (
        id, room_session_id, message_id, participant_id, seat_session_id, seat_run_id,
        backend_id, model, member_id, speaker_label, user_text, user_prompt, mentions_json,
        after_main_run_id, status, answer_text, changed_files_json, error, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      turn.id,
      turn.roomSessionId,
      turn.messageId,
      turn.participantId,
      turn.seatSessionId,
      turn.seatRunId,
      turn.backendId,
      turn.model ?? null,
      turn.memberId ?? null,
      turn.speakerLabel,
      turn.userText,
      turn.userPrompt,
      JSON.stringify(turn.mentions),
      turn.afterMainRunId ?? null,
      turn.status,
      turn.answerText ?? null,
      turn.changedFiles?.length ? JSON.stringify(turn.changedFiles) : null,
      turn.error ?? null,
      turn.createdAt,
      turn.completedAt ?? null,
    );
    return this.getTurn(turn.id)!;
  }

  updateTurn(id: string, patch: {
    status?: RoomTurnStatus;
    answerText?: string;
    changedFiles?: string[];
    error?: string | null;
    completedAt?: string | null;
    model?: string;
  }): RoomTurn | undefined {
    const current = this.getTurn(id);
    if (!current) return undefined;
    const status = patch.status ?? current.status;
    const answerText = patch.answerText !== undefined ? patch.answerText : (current.answerText ?? null);
    const changedFiles = patch.changedFiles !== undefined ? patch.changedFiles : current.changedFiles;
    const error = patch.error !== undefined ? patch.error : (current.error ?? null);
    const completedAt = patch.completedAt !== undefined ? patch.completedAt : (current.completedAt ?? null);
    const model = patch.model !== undefined ? patch.model : (current.model ?? null);
    this.db.prepare(`
      UPDATE room_turns
      SET status = ?, answer_text = ?, changed_files_json = ?, error = ?, completed_at = ?, model = ?
      WHERE id = ?
    `).run(
      status,
      answerText,
      changedFiles?.length ? JSON.stringify(changedFiles) : null,
      error,
      completedAt,
      model,
      id,
    );
    return this.getTurn(id);
  }

  seatIdsOf(roomSessionId: string): string[] {
    const rows = this.db.prepare("SELECT seat_session_id FROM room_participants WHERE room_session_id = ? AND role = 'guest'").all(roomSessionId) as Array<{ seat_session_id: string }>;
    return rows.map(row => row.seat_session_id);
  }

  holdsSeat(roomSessionId: string, seatSessionId: string): boolean {
    const row = this.db.prepare("SELECT 1 AS found FROM room_participants WHERE room_session_id = ? AND seat_session_id = ? AND role = 'guest' LIMIT 1").get(roomSessionId, seatSessionId) as { found: number } | undefined;
    return Boolean(row);
  }

  forget(sessionIds: readonly string[]): void {
    if (!sessionIds.length) return;
    const delTurnsByRoom = this.db.prepare('DELETE FROM room_turns WHERE room_session_id = ?');
    const delTurnsBySeat = this.db.prepare('DELETE FROM room_turns WHERE seat_session_id = ?');
    const delPartByRoom = this.db.prepare('DELETE FROM room_participants WHERE room_session_id = ?');
    const delPartBySeat = this.db.prepare('DELETE FROM room_participants WHERE seat_session_id = ?');
    for (const id of sessionIds) {
      delTurnsByRoom.run(id);
      delTurnsBySeat.run(id);
      delPartByRoom.run(id);
      delPartBySeat.run(id);
    }
  }
}
