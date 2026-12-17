import { describe, expect, it } from 'vitest';
import {
  buildVs2Frame,
  parseVs2Header,
  VS2_FLAG_CONFIG,
  VS2_FLAG_DELTA,
  VS2_FLAG_DISCONTINUITY,
  VS2_FLAG_KEY,
  VS2_HEADER_SIZE,
  VS2_MAGIC,
  VS2_VERSION,
  Vs2WireError,
} from './vstream-wire.js';

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

describe('vstream-wire', () => {
  it('builds and parses a CONFIG frame with a u64 pts', () => {
    const payload = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xc0, 0x1e]);
    const frame = buildVs2Frame({ flags: VS2_FLAG_CONFIG, streamId: 1, seq: 0, ptsUs: 123_456_789 }, payload);
    expect(frame.length).toBe(VS2_HEADER_SIZE + payload.length);
    expect(frame.readUInt32BE(0)).toBe(VS2_MAGIC);
    expect(frame[4]).toBe(VS2_VERSION);
    expect(frame[5]).toBe(VS2_FLAG_CONFIG);
    expect(frame.readUInt16BE(6)).toBe(1);
    expect(frame.readUInt32BE(8)).toBe(0);
    expect(frame.readBigUInt64BE(12)).toBe(123_456_789n);
    expect(frame.readUInt32BE(20)).toBe(payload.length);

    const parsed = parseVs2Header(frame);
    expect(parsed.version).toBe(2);
    expect(parsed.flags).toBe(VS2_FLAG_CONFIG);
    expect(parsed.streamId).toBe(1);
    expect(parsed.seq).toBe(0);
    expect(parsed.ptsUs).toBe(123_456_789n);
    expect(parsed.payloadLen).toBe(payload.length);
    expect(hex(parsed.payload)).toBe(hex(payload));
  });

  it.each([
    ['KEY', VS2_FLAG_KEY],
    ['DELTA', VS2_FLAG_DELTA],
    ['DISCONTINUITY', VS2_FLAG_DISCONTINUITY],
    ['KEY|DISCONTINUITY', VS2_FLAG_KEY | VS2_FLAG_DISCONTINUITY],
  ])('round-trips a %s frame', (_name, flags) => {
    const frame = buildVs2Frame({ flags, streamId: 7, seq: 42, ptsUs: 9_999_999n }, Buffer.from('nalu'));
    const parsed = parseVs2Header(frame);
    expect(parsed.flags).toBe(flags);
    expect(parsed.streamId).toBe(7);
    expect(parsed.seq).toBe(42);
    expect(parsed.ptsUs).toBe(9_999_999n);
    expect(Buffer.from(parsed.payload).toString('utf8')).toBe('nalu');
  });

  it('accepts an empty payload and a full u64 timestamp', () => {
    const frame = buildVs2Frame({ seq: 1, ptsUs: 0xffff_ffff_ffff_ffffn });
    const parsed = parseVs2Header(frame);
    expect(parsed.payloadLen).toBe(0);
    expect(parsed.payload.byteLength).toBe(0);
    expect(parsed.ptsUs).toBe(0xffff_ffff_ffff_ffffn);
  });

  it('rejects a bad magic', () => {
    const frame = buildVs2Frame({ flags: VS2_FLAG_KEY }, Buffer.from('x'));
    frame[0] = 0x52; // still 'R'
    frame[1] = 0x58; // 'X' instead of 'V'
    expect(() => parseVs2Header(frame)).toThrow(Vs2WireError);
    expect(() => parseVs2Header(frame)).toThrow(/magic/);
  });

  it('rejects an unsupported version', () => {
    const frame = buildVs2Frame({ flags: VS2_FLAG_KEY }, Buffer.from('x'));
    frame[4] = 3;
    expect(() => parseVs2Header(frame)).toThrow(/version/);
  });

  it('rejects a frame shorter than the header', () => {
    expect(() => parseVs2Header(Buffer.alloc(12))).toThrow(/too short/);
  });

  it('rejects a truncated payload declared by payloadLen', () => {
    const frame = buildVs2Frame({ flags: VS2_FLAG_KEY }, Buffer.from('abcdef'));
    const truncated = frame.subarray(0, frame.length - 2);
    expect(() => parseVs2Header(truncated)).toThrow(/length mismatch/);
  });

  it('rejects trailing bytes beyond payloadLen', () => {
    const frame = buildVs2Frame({ flags: VS2_FLAG_KEY }, Buffer.from('abc'));
    const trailing = Buffer.concat([frame, Buffer.from([0, 0])]);
    expect(() => parseVs2Header(trailing)).toThrow(/length mismatch/);
  });

  it('validates build inputs', () => {
    expect(() => buildVs2Frame({ flags: 256 })).toThrow(/u8/);
    expect(() => buildVs2Frame({ streamId: 70_000 })).toThrow(/u16/);
    expect(() => buildVs2Frame({ seq: -1 })).toThrow(/u32/);
    expect(() => buildVs2Frame({ ptsUs: -1n })).toThrow(/u64/);
  });
});
