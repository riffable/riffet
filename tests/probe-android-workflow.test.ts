import { expect, it, vi } from 'vitest';
import { runDraft } from '../scripts/probe-android-workflow.js';
import { replay } from './android-workflow/replay.js';

vi.mock('../scripts/probe-android-model.js', () => ({
  openVisionModel: async () => ({
    close: async () => {},
    async decide(_path: null, prompt: string) {
      const { stage, parts } = JSON.parse(prompt);
      if (stage === 'scope') {
        const clauses = parts.length === 1 ? ['both'] : ['both', 'outside'];
        return JSON.stringify({ order: 'K17', clauses });
      }
      return JSON.stringify({ order: 'K17', left: 'Units', operator: '×', right: 'Rate' });
    },
  }),
}));

it.concurrent.each([
  ['baseline', 'observed', 1],
  ['lost', 'observed', 1],
  ['after-tap', 'observed', 1],
  ['unverified', 'INPUT_UNVERIFIED', 0],
  ['phantom', 'RECORD_MISMATCH', 1],
  ['reuse', 'STALE_READ', 1],
  ['foreign', 'DEVICE_CHANGED', 1],
  ['stop', 'DEVICE_STOPPED', 1],
  ['duplicate', 'AMBIGUOUS_ORDER', 0],
  ['mixed', 'OUT_OF_SCOPE', 0],
  ['unbound', 'UNBOUND_OPERANDS', 0],
  ['quantity', 'UNBOUND_QUANTITY', 0],
] as const)('checks the actual record and never replays a write (%s)', async (fault, expected, writes) => {
  const app = replay(fault);
  const result = await runDraft({
    goal: fault === 'quantity' ? 'Record K17 total plus 3 in a local draft' :
      fault === 'unbound' ? 'Record K17 as last time' : 'Record K17 total in a local draft' + (fault === 'mixed' ? ', then send it' : ''),
    deviceId: 'lab', model: 'test', cwd: '.', signal: new AbortController().signal, request: app.request,
  });
  expect(app.audit().writes).toBe(writes);
  if (expected === 'observed') {
    expect(result).toMatchObject({ outcome: expected, order: 'K17', result: '84' });
    expect(app.audit().stored).toBe('84');
    expect(result.commit).toBe(fault === 'baseline' ? 'acknowledged' : 'reconciled');
  } else expect(result).toMatchObject({ outcome: 'handoff', reason: expected });
  if (fault === 'mixed' || fault === 'quantity') expect(app.calls).toEqual([]);
  if (fault === 'stop' || fault === 'foreign') expect(app.audit().screen).toBe('receipt');
});
