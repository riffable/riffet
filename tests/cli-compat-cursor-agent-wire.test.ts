import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  CONNECT_COMPRESSED,
  CONNECT_END_STREAM,
  ConnectFrameParser,
  connectFrame,
  decodeBidiAppend,
  encodeBidiAppend,
  pb,
  pbAllBytes,
  pbDecode,
  pbNumber,
  pbPath,
  pbString,
  pbTryDecode,
  sha256,
} from '../scripts/cli-compat/mock-llm/protocols/cursor-agent-wire.js';

describe('cursor-agent wire helpers', () => {
  it('round-trips nested protobuf messages, repeated fields and millisecond timestamps', () => {
    const at = 1_796_397_814_304;
    const message = pb.concat(
      pb.bytes(1, 'first'), pb.bytes(1, 'second'), pb.varint(25, at), pb.bool(10, true),
      pb.msg(2, pb.msg(1, pb.bytes(1, 'deep'))), pb.msg(3), false, undefined,
    );
    const fields = pbDecode(message);
    expect(pbAllBytes(fields, 1).map(String)).toEqual(['first', 'second']);
    expect(pbNumber(fields, 25)).toBe(at);
    expect(pbNumber(fields, 10)).toBe(1);
    expect(pbString(pbPath(fields, 2, 1) ?? [], 1)).toBe('deep');
    // An empty submessage still selects a oneof arm.
    expect(pbPath(fields, 3)).toEqual([]);
    expect(pbPath(fields, 4)).toBeUndefined();
  });

  it('treats non-protobuf bytes as empty instead of throwing', () => {
    expect(pbTryDecode(Buffer.from([0xff, 0xff, 0xff]))).toEqual([]);
    expect(() => pbDecode(Buffer.from([0x0a, 0x05, 0x01]))).toThrow('truncated');
  });

  it('splits Connect envelopes across chunk boundaries and inflates gzip frames', () => {
    const payload = pb.bytes(1, 'hello');
    const stream = Buffer.concat([
      connectFrame(0, payload),
      connectFrame(CONNECT_COMPRESSED, gzipSync(payload)),
      connectFrame(CONNECT_END_STREAM, Buffer.from('{}')),
    ]);
    const parser = new ConnectFrameParser();
    const frames = [...parser.push(stream.subarray(0, 7)), ...parser.push(stream.subarray(7, 30)), ...parser.push(stream.subarray(30))];
    expect(frames.map((f) => f.flags)).toEqual([0, CONNECT_COMPRESSED, CONNECT_END_STREAM]);
    expect(frames[0]!.payload.equals(payload)).toBe(true);
    expect(frames[1]!.payload.equals(payload)).toBe(true);
    expect(frames[2]!.payload.toString()).toBe('{}');
  });

  it('decodes BidiAppend with binary or hex data and a missing sequence number as zero', () => {
    const data = pb.msg(1, pb.bytes(5, 'conversation'));
    const binary = decodeBidiAppend(encodeBidiAppend({ requestId: 'rid', seqno: 0, data }));
    expect(binary).toMatchObject({ requestId: 'rid', seqno: 0 });
    expect(binary.data.equals(data)).toBe(true);
    const hex = decodeBidiAppend(pb.concat(pb.bytes(1, data.toString('hex')), pb.bytes(2, 'rid'), pb.varint(3, 7)));
    expect(hex.seqno).toBe(7);
    expect(hex.data.equals(data)).toBe(true);
  });

  it('addresses blobs by the sha256 of their bytes', () => {
    expect(sha256('abc').toString('hex')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
