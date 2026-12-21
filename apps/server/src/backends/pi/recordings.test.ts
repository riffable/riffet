import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JournalLaneWriter } from '../../journal/ingest.js';
import { rowsOf } from '../../journal/ingest-contract.js';
import { Journal } from '../../journal/journal.js';
import { parsePiTranscript } from './history.js';
import { projectPiChain } from './projection.js';
import { PiTranscriptSource } from './transcript.js';

/*
 * Sanitized Pi session-tree recordings (.jsonl, LF-terminated as pi commits them) replayed through the
 * real parser/projection (`parsePiTranscript` + `projectPiChain`) and the transcript source + journal.
 * Fixtures live under fixtures/session/<cliVersion>/<scenario>.jsonl; see fixtures/README.md.
 */

const fixtureRoot = join(import.meta.dirname, 'fixtures', 'session');

interface PiRecording {
  version: string;
  scenario: string;
  file: string;
  path: string;
  content: string;
  sessionId: string;
}

function loadRecordings(): PiRecording[] {
  const out: PiRecording[] = [];
  for (const version of readdirSync(fixtureRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    const dir = join(fixtureRoot, version);
    for (const file of readdirSync(dir).filter(name => name.endsWith('.jsonl')).sort()) {
      const path = join(dir, file);
      const content = readFileSync(path, 'utf8');
      const header = JSON.parse(content.split('\n')[0]!) as { id?: string };
      out.push({ version, scenario: file.replace(/\.jsonl$/, ''), file: join(version, file), path, content, sessionId: header.id ?? 'pi-rec' });
    }
  }
  return out;
}

const recordings = loadRecordings();

describe('Pi recordings', () => {
  it('ships a non-empty, versioned fixture for every core scenario', () => {
    const scenarios = new Set(recordings.map(item => item.scenario));
    for (const required of ['answer', 'tool', 'multi-turn', 'interrupt']) {
      expect(scenarios.has(required), `missing pi fixture for ${required}`).toBe(true);
    }
    for (const item of recordings) {
      expect(item.content.endsWith('\n'), `${item.file} must be LF-terminated`).toBe(true);
      expect(item.content.trim().split('\n').length).toBeGreaterThan(1);
    }
  });

  for (const item of recordings) {
    it(`${item.version} ${item.scenario} projects through the parser and replays through the transcript source`, async () => {
      // Layer 1: the real parser reduces the append-only tree to the active branch; projection emits events.
      const transcript = parsePiTranscript(item.content, item.path, item.sessionId);
      expect(transcript.chain.length).toBeGreaterThan(0);
      const events = projectPiChain(transcript, { sessionId: 'wb-rec' }, () => ({}));
      expect(events.length).toBeGreaterThan(0);

      // Layer 2: the transcript source reads the fixture file into an in-memory journal.
      const db = new DatabaseSync(':memory:');
      try {
        const journal = new Journal(db);
        const writer = JournalLaneWriter.open(journal, 'wb-rec');
        const source = new PiTranscriptSource({
          sessionId: 'wb-rec',
          nativeSessionId: () => item.sessionId,
          locate: async () => item.path,
        });
        await source.drain(writer);
        const rows = rowsOf(journal, 'wb-rec');
        expect(rows.length).toBeGreaterThan(0);

        switch (item.scenario) {
          case 'answer': {
            expect(events.some(event => event.type === 'agent_message_chunk'
              && JSON.stringify(event.data).includes('three steps'))).toBe(true);
            expect(events.some(event => event.type === 'run_completed')).toBe(true);
            expect(rows.some(row => row.kind === 'agent_message_chunk')).toBe(true);
            break;
          }
          case 'tool': {
            expect(events.some(event => event.type === 'tool_call'
              && (event.data as { toolName?: string }).toolName === 'read')).toBe(true);
            expect(events.some(event => event.type === 'tool_call_update'
              && (event.data as { status?: string }).status === 'completed')).toBe(true);
            expect(events.some(event => event.type === 'agent_message_chunk'
              && JSON.stringify(event.data).includes('main'))).toBe(true);
            expect(rows.some(row => row.kind === 'tool_call_update')).toBe(true);
            break;
          }
          case 'multi-turn': {
            const prompts = events.filter(event => event.type === 'user_message_chunk');
            expect(prompts).toHaveLength(2);
            expect(events.filter(event => event.type === 'run_completed')).toHaveLength(2);
            expect(JSON.stringify(events)).toContain('First answer.');
            expect(JSON.stringify(events)).toContain('Second answer.');
            break;
          }
          case 'interrupt': {
            expect(events.some(event => event.type === 'run_cancelled')).toBe(true);
            expect(events.some(event => event.type === 'agent_message_chunk'
              && JSON.stringify(event.data).includes('Starting with the schema'))).toBe(true);
            break;
          }
          default:
            throw new Error(`no assertions for scenario ${item.scenario}`);
        }
      } finally {
        db.close();
      }
    });
  }
});
