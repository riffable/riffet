import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { encodeRoot } from '../testing/build-session.js';
import { MessageMapper } from './messages.js';
import { decodeRoot } from './proto.js';

const result = (toolName: string, highLevelToolCallResult: unknown) => ({
  role: 'tool',
  content: [{ type: 'tool-result', toolCallId: 'c1', toolName, result: 'x' }],
  providerOptions: { cursor: { highLevelToolCallResult } },
});

describe('Grok store decoding', () => {
  it('decodes the message ids and the step in flight of a root', () => {
    const id = 'ab'.repeat(32);
    const pending = { role: 'assistant', content: [{ type: 'text', text: 'working' }] };
    const root = decodeRoot(encodeRoot([id, id], pending));
    assert.deepEqual(root.messageIds, [id, id]);
    assert.deepEqual(root.pending, pending);
  });

  it('reads a result from outputDigest as well as output, and an aborted one as failed', () => {
    const call = { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'Shell', args: { command: 'x' } }] };
    const run = (message: unknown) => { const mapper = new MessageMapper(); mapper.map(call, ''); return mapper.map(message as never, '')[0]!.data; };
    assert.equal((run(result('Shell', { outputDigest: { failure: { exitCode: 7, stderr: 'no' } }, isError: false })).jobResult as { exitCode: number }).exitCode, 7);
    assert.equal((run(result('Shell', { output: { failure: { exitCode: 2 } }, isError: false })).jobResult as { exitCode: number }).exitCode, 2);
    assert.equal(run(result('Shell', { outputDigest: { spawnError: { error: 'Aborted' } }, isError: true })).status, 'failed');
  });
});
