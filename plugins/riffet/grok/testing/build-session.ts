import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { GrokTurnOutcome, GrokTurnOutcomes, GrokTranscriptSourceInput } from '../turns.js';

/*
 * A small synthetic `session.sqlite` in Grok Build's layout (`ItemTable`, `cursorDiskKV` with `agentKv:blob:<id>`
 * blobs, `agentHost:sessionManifest`), built from message JSON in fixtures/store. No real session is checked in.
 */

const varint = (value: number): number[] => {
  const out: number[] = [];
  let rest = value;
  while (rest >= 0x80) { out.push((rest & 0x7f) | 0x80); rest = Math.floor(rest / 128); }
  out.push(rest);
  return out;
};
const field = (number: number, bytes: Uint8Array): number[] => [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];

export function encodeRoot(ids: string[], pending?: unknown): Buffer {
  const bytes = ids.flatMap(id => field(1, Buffer.from(id, 'hex')));
  if (pending) bytes.push(...field(4, Buffer.from(JSON.stringify(pending))));
  return Buffer.from(bytes);
}

export class SyntheticSession {
  readonly dir: string;
  readonly id: string;
  private readonly db: DatabaseSync;
  private readonly ids: string[] = [];

  constructor(root: string, id = '00000000-0000-4000-8000-000000000001') {
    this.id = id;
    this.dir = join(root, 'agent-host', 'sessions', id);
    rmSync(this.dir, { recursive: true, force: true });
    mkdirSync(this.dir, { recursive: true });
    this.db = new DatabaseSync(join(this.dir, 'session.sqlite'));
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    this.db.exec('CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    this.item('agentHost:turnModel', { modelId: 'test-model' });
    this.writeMeta();
  }

  private item(key: string, value: unknown): void { this.db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(key, JSON.stringify(value)); }
  private blob(data: Buffer): string {
    const id = createHash('sha256').update(data).digest('hex');
    this.db.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)').run(`agentKv:blob:${id}`, data);
    return id;
  }
  private writeMeta(rootId?: string): void {
    writeFileSync(join(this.dir, 'meta.json'), JSON.stringify({ schemaVersion: 1, sessionId: this.id, title: 'Fixture session', ...(rootId ? { latestRootBlobIdHex: rootId } : {}) }));
  }

  /** Appends messages and writes a new root (the way each Grok step does), optionally with a step in flight. */
  append(messages: unknown[], pending?: unknown): string {
    for (const message of messages) this.ids.push(this.blob(Buffer.from(JSON.stringify(message))));
    const root = this.blob(encodeRoot(this.ids, pending));
    this.item('agentHost:sessionManifest', { manifestVersion: 1, sessionId: this.id, latestRootBlobIdHex: root, createdAtMs: Date.UTC(2026, 11, 8, 9, 0, 0) });
    this.writeMeta(root);
    return root;
  }

  /** The history starts over: a different list of messages under a new root (a rewind). */
  rewrite(messages: unknown[]): void {
    this.ids.length = 0;
    this.append(messages);
  }

  close(): void { this.db.close(); }
}

/** Outcomes the hook bridge would have recorded. */
export class FakeOutcomes implements GrokTurnOutcomes {
  private readonly items = new Map<string, GrokTurnOutcome>();
  constructor(private readonly nativeSessionId: string) {}
  set(promptId: string, end: GrokTurnOutcome['end'], error?: string): void {
    this.items.set(promptId, { nativeSessionId: this.nativeSessionId, promptId, end, at: '2026-12-08T09:30:00.000Z', ...(error ? { error } : {}) });
  }
  outcome(nativeSessionId: string, promptId: string): GrokTurnOutcome | undefined {
    return nativeSessionId === this.nativeSessionId ? this.items.get(promptId) : undefined;
  }
}

export function inputFor(session: SyntheticSession, outcomes: FakeOutcomes): GrokTranscriptSourceInput {
  return { nativeSessionId: () => session.id, sessionDir: () => session.dir, outcomes };
}
