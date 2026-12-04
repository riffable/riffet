import { describe, expect, it } from 'vitest';
import { classifyBytes, parseProto, protoShape, splitEnvelopes, treeSignature } from '../scripts/cli-compat/cursor-wire/protobuf.js';
import { buildShape, diffShapes } from '../scripts/cli-compat/cursor-wire/shape.js';
import type { Exchange } from '../scripts/cli-compat/cursor-wire/recording.js';

const varint = (n: number) => Buffer.from([n]);
const field = (n: number, payload: Buffer) => Buffer.concat([Buffer.from([(n << 3) | 2]), varint(payload.length), payload]);
const text = (n: number, s: string) => field(n, Buffer.from(s));
const num = (n: number, v: number) => Buffer.from([(n << 3) | 0, v]);

describe('cursor-wire protobuf walker', () => {
  it('walks nested messages, keeps strings as leaves and rejects malformed input', () => {
    const msg = Buffer.concat([field(4, Buffer.concat([num(1, 7), text(2, 'hello world')])), num(9, 1)]);
    expect(treeSignature(protoShape(msg))).toBe('4{1,2},9');
    expect(classifyBytes(Buffer.from('hello world')).kind).toBe('text');
    expect(() => parseProto(Buffer.from([0x0a, 0x05, 0x01]))).toThrow();
  });

  it('splits Connect envelopes and drops a truncated tail', () => {
    const body = Buffer.from([0, 0, 0, 0, 2, 0x08, 0x01]);
    const cut = Buffer.concat([body, Buffer.from([0, 0, 0, 0, 9, 1])]);
    expect(splitEnvelopes(cut).map((e) => e.payload.toString('hex'))).toEqual(['0801']);
  });
});

function recordingWith(serverFields: Buffer[]): Exchange[] {
  const env = (p: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, 0, p.length]), p]);
  const chunk = Buffer.concat(serverFields.map(env));
  return [{
    label: 'agent', id: 1, path: '/agent.v1.AgentService/RunSSE', t0: 1,
    reqHeaders: { 'x-request-id': 'r' }, reqBody: env(text(1, 'abc')).toString('base64'),
    resHeaders: { 'connect-content-encoding': 'gzip' }, chunks: [{ t: 1, b: chunk.toString('base64') }],
  }];
}

describe('cursor-wire shape diff', () => {
  const base = buildShape(recordingWith([field(4, Buffer.concat([num(1, 1), num(2, 1)]))]));

  it('is data-free and equal for the same shape with different values', () => {
    const other = buildShape(recordingWith([field(4, Buffer.concat([num(1, 9), num(2, 3)]))]));
    expect(JSON.stringify(base)).not.toContain('abc');
    expect(diffShapes(base, other)).toMatchObject({ added: [], removed: [] });
  });

  it('reports new and removed fields and message kinds', () => {
    const next = buildShape(recordingWith([field(4, Buffer.concat([num(1, 1), num(3, 1)])), field(6, num(1, 1))]));
    const d = diffShapes(base, next);
    expect(d.added).toEqual(expect.arrayContaining(['agent server 4.4.3', 'agent server kind 6']));
    expect(d.removed).toEqual(['agent server 4.4.2']);
  });
});
