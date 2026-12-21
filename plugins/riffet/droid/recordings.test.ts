import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  droidToolResultEvent,
  messageFromProtocol,
  projectDroidMessage,
  projectDroidTurnEnd,
} from './events.js';
import { permissionInteraction } from './runtime-shared.js';

/*
 * Sanitized Droid JSON-RPC frame recordings replayed through the real protocol parser and projection:
 * `messageFromProtocol` + `projectDroidMessage` for `create_message`, `droidToolResultEvent` for
 * `tool_result`, `projectDroidTurnEnd` for `agent_turn_completed`, and `permissionInteraction` for
 * `droid.request_permission`. Fixtures live under fixtures/protocol/<cliVersion>/<scenario>.json.
 */

type Frame =
  | { kind: 'notification'; type: 'create_message'; message: unknown }
  | { kind: 'notification'; type: 'tool_result'; toolUseId: string; messageId?: string; content: unknown; isError?: boolean }
  | { kind: 'notification'; type: 'agent_turn_completed'; turnId: string; reason: string }
  | { kind: 'request'; method: 'droid.request_permission'; rpcId: string; params: Record<string, unknown> }
  | { kind: 'notification'; type: 'permission_resolved'; requestId: string };

interface DroidRecording {
  cliVersion: string;
  scenario: string;
  frames: Frame[];
}

const fixtureRoot = join(import.meta.dirname, 'fixtures', 'protocol');

function loadRecordings(): Array<{ version: string; scenario: string; recording: DroidRecording; file: string }> {
  const out: Array<{ version: string; scenario: string; recording: DroidRecording; file: string }> = [];
  for (const version of readdirSync(fixtureRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    const dir = join(fixtureRoot, version);
    for (const file of readdirSync(dir).filter(name => name.endsWith('.json')).sort()) {
      const recording = JSON.parse(readFileSync(join(dir, file), 'utf8')) as DroidRecording;
      out.push({ version, scenario: recording.scenario ?? file.replace(/\.json$/, ''), recording, file: join(version, file) });
    }
  }
  return out;
}

const recordings = loadRecordings();
const options = { sessionId: 'wb-rec' };

/** Replay a recording's frames through the parser/projection, returning the workbench events and interactions. */
function replay(recording: DroidRecording) {
  const events: unknown[] = [];
  const interactions: unknown[] = [];
  let lastSeq: number | undefined;
  for (const frame of recording.frames) {
    if (frame.kind === 'notification' && frame.type === 'create_message') {
      const message = messageFromProtocol(frame.message);
      if (!message) continue;
      if (typeof message.seq === 'number') lastSeq = Math.max(lastSeq ?? -1, message.seq);
      events.push(...projectDroidMessage(message, options));
    } else if (frame.kind === 'notification' && frame.type === 'tool_result') {
      const event = droidToolResultEvent(
        { seq: (lastSeq ?? 0) + 1, createdAt: new Date(1796119200000).toISOString() },
        { toolUseId: frame.toolUseId, content: frame.content, isError: frame.isError === true },
        options,
      );
      if (event) events.push(event);
    } else if (frame.kind === 'notification' && frame.type === 'agent_turn_completed') {
      const event = projectDroidTurnEnd({ turnId: frame.turnId, reason: frame.reason }, lastSeq ?? 1, new Date(1796119200000).toISOString(), options);
      if (event) events.push(event);
    } else if (frame.kind === 'request' && frame.method === 'droid.request_permission') {
      interactions.push(permissionInteraction(`droid:wb-rec:${frame.rpcId}`, frame.rpcId, frame.params));
    }
  }
  return { events, interactions };
}

describe('Droid recordings', () => {
  it('ships a non-empty, versioned fixture for every core scenario', () => {
    const scenarios = new Set(recordings.map(item => item.scenario));
    for (const required of ['answer', 'tool', 'approval', 'interrupt']) {
      expect(scenarios.has(required), `missing droid fixture for ${required}`).toBe(true);
    }
    for (const item of recordings) expect(item.recording.frames.length, `${item.file}: no frames`).toBeGreaterThan(0);
  });

  for (const item of recordings) {
    it(`${item.version} ${item.scenario} replays through the protocol parser`, () => {
      const { events, interactions } = replay(item.recording);
      expect(events.length + interactions.length).toBeGreaterThan(0);

      switch (item.scenario) {
        case 'answer': {
          expect(events.some(event => (event as { type: string }).type === 'agent_message_chunk'
            && JSON.stringify(event).includes('three steps'))).toBe(true);
          expect(events.some(event => (event as { type: string }).type === 'run_completed')).toBe(true);
          break;
        }
        case 'tool': {
          const call = events.find(event => (event as { type: string }).type === 'tool_call') as
            | { data?: { toolName?: string; kind?: string } }
            | undefined;
          expect(call?.data).toMatchObject({ toolName: 'Execute', kind: 'execute' });
          expect(events.some(event => (event as { type: string }).type === 'tool_call_update'
            && JSON.stringify(event).includes('12 passed'))).toBe(true);
          expect(events.some(event => (event as { type: string }).type === 'run_completed')).toBe(true);
          break;
        }
        case 'approval': {
          expect(interactions).toHaveLength(1);
          const interaction = interactions[0] as { kind?: string; actions?: Array<{ id: string; tone?: string }> };
          expect(interaction.kind).toBe('permission');
          expect(interaction.actions?.map(action => action.id)).toEqual(['proceed_once', 'proceed_always', 'cancel']);
          expect(interaction.actions?.find(action => action.id === 'proceed_once')?.tone).toBe('primary');
          expect(interaction.actions?.find(action => action.id === 'cancel')?.tone).toBe('danger');
          expect(events.some(event => (event as { type: string }).type === 'run_completed')).toBe(true);
          break;
        }
        case 'interrupt': {
          expect(events.some(event => (event as { type: string }).type === 'tool_call_update'
            && JSON.stringify(event).includes('cancelled by user'))).toBe(true);
          expect(events.some(event => (event as { type: string }).type === 'run_cancelled')).toBe(true);
          break;
        }
        default:
          throw new Error(`no assertions for scenario ${item.scenario}`);
      }
    });
  }
});
