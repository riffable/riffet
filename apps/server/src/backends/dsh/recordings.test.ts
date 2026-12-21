import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JournalLaneWriter, pullLane } from '../../journal/ingest.js';
import { rowsOf } from '../../journal/ingest-contract.js';
import { Journal } from '../../journal/journal.js';
import { projectDshEvent } from './events.js';
import { DshTranscriptSource } from './journal-source.js';
import type { DshLog, DshLogReader } from './log-store.js';

/*
 * Sanitized DSH journal recordings replayed through both layers the backend relies on:
 *   1. `projectDshEvent` — the committed-record → workbench-event parser (what the bridge projects);
 *   2. `DshTranscriptSource` + the journal ingest — the driver that reads the stored session log.
 * Fixtures live under fixtures/journal/<cliVersion>/<scenario>.json; see fixtures/README.md for the shape.
 */

interface FixtureRecord {
  type: string;
  seq?: number;
  time?: number;
  data?: Record<string, unknown>;
}
interface FixtureSession {
  id: string;
  createdAt?: number;
  cwd?: string;
  records: FixtureRecord[];
}
interface DshRecording {
  cli: string;
  cliVersion: string;
  scenario: string;
  sessions: FixtureSession[];
}

const fixtureRoot = join(import.meta.dirname, 'fixtures', 'journal');

function loadRecordings(): Array<{ version: string; scenario: string; recording: DshRecording; file: string }> {
  const out: Array<{ version: string; scenario: string; recording: DshRecording; file: string }> = [];
  for (const version of readdirSync(fixtureRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    const dir = join(fixtureRoot, version);
    for (const file of readdirSync(dir).filter(name => name.endsWith('.json')).sort()) {
      const recording = JSON.parse(readFileSync(join(dir, file), 'utf8')) as DshRecording;
      out.push({ version, scenario: recording.scenario ?? file.replace(/\.json$/, ''), recording, file: join(version, file) });
    }
  }
  return out;
}

/** In-memory DSH log store backed by a recording's sessions. */
class RecordingLogReader implements DshLogReader {
  private readonly sessions = new Map<string, FixtureSession>();
  constructor(recording: DshRecording) {
    for (const session of recording.sessions) this.sessions.set(session.id, session);
  }
  async revision(id: string): Promise<string | undefined> {
    const session = this.sessions.get(id);
    return session ? `${session.createdAt ?? 0}:${session.records.length}` : undefined;
  }
  async read(id: string): Promise<DshLog | undefined> {
    const session = this.sessions.get(id);
    return session ? { createdAt: session.createdAt, cwd: session.cwd, events: session.records } : undefined;
  }
}

const recordings = loadRecordings();

describe('DSH recordings', () => {
  it('ships a non-empty, versioned fixture for every core scenario', () => {
    const scenarios = new Set(recordings.map(item => item.scenario));
    for (const required of ['answer', 'tool-command', 'subagent', 'error', 'interrupt']) {
      expect(scenarios.has(required), `missing dsh fixture for ${required}`).toBe(true);
    }
    for (const item of recordings) {
      expect(item.recording.sessions.length, `${item.file}: no sessions`).toBeGreaterThan(0);
      for (const session of item.recording.sessions) {
        expect(session.records.length, `${item.file}#${session.id}: no records`).toBeGreaterThan(0);
      }
    }
  });

  for (const item of recordings) {
    it(`${item.version} ${item.scenario} projects through the event parser and replays through the journal driver`, async () => {
      const { recording } = item;
      const main = recording.sessions[0]!;

      // Layer 1: every committed record projects without throwing; collect the wire events.
      const events = recording.sessions.flatMap(session =>
        session.records.flatMap(record => projectDshEvent(record, { sessionId: 'wb-rec' })),
      );
      expect(events.length).toBeGreaterThan(0);

      // Layer 2: drive the real transcript source into an in-memory journal.
      const db = new DatabaseSync(':memory:');
      try {
        const journal = new Journal(db);
        const writer = JournalLaneWriter.open(journal, 'wb-rec');
        const source = new DshTranscriptSource({
          sessionId: 'wb-rec',
          nativeSessionId: () => main.id,
          cwd: () => main.cwd ?? '/workspace/project',
          logs: new RecordingLogReader(recording),
          runOf: commandId => (commandId === 'cmd-1' ? 'run-1' : undefined),
        });
        const signal = new AbortController().signal;
        let pulls = 0;
        while (!(await pullLane(source, writer, signal)).caughtUp) {
          pulls += 1;
          expect(pulls, 'replay did not catch up').toBeLessThan(50);
        }
        const rows = rowsOf(journal, 'wb-rec');
        expect(rows.length).toBeGreaterThan(0);

        const turnEnded = rows.find(row => row.kind === 'meta.turn_ended' && row.turnId === 'turn-1')?.payload as
          | { status?: string }
          | undefined;

        switch (recording.scenario) {
          case 'answer': {
            expect(events.some(event => event.type === 'agent_message_chunk'
              && JSON.stringify(event.data).includes('three steps'))).toBe(true);
            expect(events.some(event => event.type === 'run_completed')).toBe(true);
            expect(turnEnded?.status).toBe('completed');
            expect(rows.some(row => row.kind === 'agent_message_chunk')).toBe(true);
            break;
          }
          case 'tool-command': {
            const call = events.find(event => event.type === 'tool_call');
            expect(call?.data).toMatchObject({ kind: 'execute', title: 'bash' });
            expect(events.some(event => event.type === 'tool_call_update'
              && (event.data as { status?: string }).status === 'completed')).toBe(true);
            expect(JSON.stringify(rows)).toContain('ls -la');
            expect(turnEnded?.status).toBe('completed');
            break;
          }
          case 'subagent': {
            const childId = '7c31a9e2-4b6d-4f0a-9c21-0a1b2c3d4e5f';
            const call = events.find(event => event.type === 'tool_call');
            expect(call?.data).toMatchObject({ kind: 'agent', title: 'Survey the layout' });
            expect(events.some(event => event.type === 'tool_call_update'
              && JSON.stringify(event.data).includes(childId))).toBe(true);
            const sub = rows.find(row => row.kind === 'meta.subagent')?.payload;
            expect(sub).toMatchObject({ toolCallId: 'agent-1', agentId: childId, lane: 'sub:agent-1', title: 'Survey the layout' });
            // The child session the call started is replayed on its own lane.
            const childRows = rowsOf(journal, 'wb-rec#sub:agent-1');
            expect(childRows.some(row => row.kind === 'user_message_chunk')).toBe(true);
            break;
          }
          case 'error': {
            expect(events.some(event => event.type === 'tool_call_update'
              && (event.data as { status?: string }).status === 'failed')).toBe(true);
            expect(events.some(event => event.type === 'run_failed')).toBe(true);
            expect(turnEnded?.status).toBe('failed');
            break;
          }
          case 'interrupt': {
            expect(events.some(event => event.type === 'run_cancelled')).toBe(true);
            expect(turnEnded?.status).toBe('cancelled');
            break;
          }
          default:
            throw new Error(`no assertions for scenario ${recording.scenario}`);
        }
      } finally {
        db.close();
      }
    });
  }
});
