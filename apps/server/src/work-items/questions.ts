import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { WORK_ITEM_LIMITS, type SessionQuestion } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';

/*
 * Questions a conversation outside a task asks the owner (`ask_user`, docs/TASK-BOARD.md §7). The inbox's 要你回答 lists
 * the open ones; the answer is sent to the asking conversation as a message, once per `commandId`, and the question
 * closes. A conversation has at most one open question: asking again replaces it, and a message the owner types into
 * the conversation instead withdraws it (the caller says so). Answered rows stay as the record that makes a retried
 * answer a no-op, and are dropped with their conversation.
 */

interface Row { id: string; session_id: string; created_at: number; answered_at: number | null; command_id: string | null; json: string }

export interface SessionQuestionsDeps {
  db: DatabaseSync;
  /**
   * Sends the answer into the conversation as the owner's message; a retried `commandId` sends nothing new. Throws when
   * it cannot (the conversation is gone or busy refusing), and then the question stays open.
   */
  send(sessionId: string, text: string, commandId: string): Promise<void> | void;
  /** The message the conversation gets: the question quoted with the owner's answer. */
  format(question: SessionQuestion, answer: string): string;
  /** A question that was not open before: where the phone push hangs. A failure is the callee's to handle. */
  opened?(question: SessionQuestion): void;
  now?: () => number;
}

export class SessionQuestions {
  private readonly db: DatabaseSync;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: SessionQuestionsDeps) {
    this.db = deps.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS session_questions (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, created_at INTEGER NOT NULL, answered_at INTEGER, command_id TEXT, json TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS session_questions_session ON session_questions(session_id, answered_at);`);
  }

  /** Called after every change to what is open. A listener must not throw. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private changed(): void {
    for (const listener of [...this.listeners]) {
      try { listener(); } catch (error) { console.warn('[riffet] question listener failed:', error instanceof Error ? error.message : error); }
    }
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  private question(row: Row): SessionQuestion {
    return { ...(JSON.parse(row.json) as Omit<SessionQuestion, 'id' | 'sessionId' | 'at'>), id: row.id, sessionId: row.session_id, at: new Date(row.created_at).toISOString() };
  }

  /** The open questions, oldest first. */
  list(): SessionQuestion[] {
    return (this.db.prepare('SELECT * FROM session_questions WHERE answered_at IS NULL ORDER BY created_at, id').all() as unknown as Row[]).map(row => this.question(row));
  }

  /** Whether [sessionId] waits on the owner: a background run that asked is not archived meanwhile. */
  isOpen(sessionId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM session_questions WHERE session_id=? AND answered_at IS NULL').get(sessionId));
  }

  /** Whether [commandId] carried an answer, so the message it starts does not withdraw anything. */
  isAnswer(sessionId: string, commandId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM session_questions WHERE session_id=? AND command_id=?').get(sessionId, commandId));
  }

  ask(sessionId: string, text: unknown, options: unknown, senderName?: string): SessionQuestion {
    const question = clean(text, 'question', WORK_ITEM_LIMITS.question);
    let choices: string[] | undefined;
    if (options !== undefined && options !== null) {
      if (!Array.isArray(options) || options.length > WORK_ITEM_LIMITS.options) throw invalid(`options must be a list of at most ${WORK_ITEM_LIMITS.options}`);
      choices = [...new Set(options.map(option => clean(option, 'option', WORK_ITEM_LIMITS.option)))];
      if (!choices.length) choices = undefined;
    }
    const open = (this.db.prepare('SELECT COUNT(*) AS n FROM session_questions WHERE answered_at IS NULL AND session_id<>?').get(sessionId) as { n: number }).n;
    if (open >= WORK_ITEM_LIMITS.openQuestions) throw new AppError('TOO_MANY_QUESTIONS', `${WORK_ITEM_LIMITS.openQuestions} questions already wait for the owner; tell them with notify_user instead`, 429);
    const id = randomUUID();
    const body = { text: question, ...(choices ? { options: choices } : {}), ...(senderName ? { senderName } : {}) };
    this.db.prepare('DELETE FROM session_questions WHERE session_id=? AND answered_at IS NULL').run(sessionId);
    this.db.prepare('INSERT INTO session_questions(id,session_id,created_at,json) VALUES(?,?,?,?)').run(id, sessionId, this.now(), JSON.stringify(body));
    const asked = this.question(this.db.prepare('SELECT * FROM session_questions WHERE id=?').get(id) as unknown as Row);
    this.changed();
    try { this.deps.opened?.(asked); } catch (error) { console.warn('[riffet] question push failed:', error instanceof Error ? error.message : error); }
    return asked;
  }

  /**
   * The owner's answer. The message is sent first and the question closes only once it went; a retry with the same
   * `commandId` returns the closed question, any other answer to a closed one is a 404 (answered elsewhere).
   */
  async answer(id: string, answer: unknown, commandId: unknown): Promise<SessionQuestion> {
    const reply = clean(answer, 'text', WORK_ITEM_LIMITS.comment);
    if (typeof commandId !== 'string' || !commandId.trim() || commandId.length > 128) throw invalid('commandId is required');
    const row = this.db.prepare('SELECT * FROM session_questions WHERE id=?').get(id) as unknown as Row | undefined;
    if (!row || (row.answered_at !== null && row.command_id !== commandId)) throw new AppError('QUESTION_NOT_FOUND', 'This question is no longer open', 404);
    const question = this.question(row);
    if (row.answered_at !== null) return question;
    // The command is recorded first: the message it starts reaches `noteMessage` while it is being sent.
    this.db.prepare('UPDATE session_questions SET command_id=? WHERE id=? AND answered_at IS NULL').run(commandId, id);
    try { await this.deps.send(row.session_id, this.deps.format(question, reply), commandId); }
    catch (error) {
      this.db.prepare('UPDATE session_questions SET command_id=NULL WHERE id=? AND answered_at IS NULL AND command_id=?').run(id, commandId);
      throw error;
    }
    this.db.prepare('UPDATE session_questions SET answered_at=? WHERE id=? AND answered_at IS NULL').run(this.now(), id);
    this.changed();
    return question;
  }

  /**
   * A message reached [sessionId] after its question was asked and it is not the answer: the owner wrote to the
   * conversation directly, or something else moved it on, and the question is moot.
   */
  noteMessage(sessionId: string, commandId: string, at: number): void {
    const open = this.db.prepare('SELECT created_at FROM session_questions WHERE session_id=? AND answered_at IS NULL').get(sessionId) as { created_at: number } | undefined;
    if (!open || at < open.created_at || this.isAnswer(sessionId, commandId)) return;
    this.withdraw(sessionId);
  }

  /** The conversation was archived without an answer: its question is moot. */
  withdraw(sessionId: string): void {
    if (Number(this.db.prepare('DELETE FROM session_questions WHERE session_id=? AND answered_at IS NULL').run(sessionId).changes) > 0) this.changed();
  }

  /** Dismisses an open question without sending any message to its conversation. */
  dismiss(id: string): boolean {
    const removed = Number(this.db.prepare('DELETE FROM session_questions WHERE id=? AND answered_at IS NULL').run(id).changes) > 0;
    if (removed) this.changed();
    return removed;
  }

  /** Drops open questions whose conversation no longer qualifies (deleted, archived, or disallowed origin). */
  prune(keep: (sessionId: string) => boolean): number {
    const open = this.db.prepare('SELECT id, session_id FROM session_questions WHERE answered_at IS NULL').all() as Array<{ id: string; session_id: string }>;
    const stale = open.filter(row => !keep(row.session_id));
    if (!stale.length) return 0;
    const del = this.db.prepare('DELETE FROM session_questions WHERE id=? AND answered_at IS NULL');
    let removed = 0;
    for (const row of stale) removed += Number(del.run(row.id).changes);
    if (removed > 0) this.changed();
    return removed;
  }

  /** The conversation was deleted: nothing of it stays. */
  forget(sessionId: string): void {
    const open = this.isOpen(sessionId);
    this.db.prepare('DELETE FROM session_questions WHERE session_id=?').run(sessionId);
    if (open) this.changed();
  }
}

function clean(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid(`${field} must be text`);
  if (value.length > max) throw invalid(`${field} must be at most ${max} characters`);
  return value.trim();
}

const invalid = (message: string) => new AppError('INVALID_ARGUMENT', message);
