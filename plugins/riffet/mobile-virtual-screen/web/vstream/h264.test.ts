import { describe, expect, it } from 'vitest';
import { annexBToAvcc, extractAvcConfig, splitAnnexBNalus } from './h264.js';

// Minimal but structurally valid SPS/PPS NAL units for Baseline profile 66 (0x42), constraint flags 0xe0,
// level 30 (0x1e): NAL header 0x67 (SPS) / 0x68 (PPS), followed by dummy RBSP bytes.
const SPS = new Uint8Array([0x67, 0x42, 0xe0, 0x1e, 0xab, 0xcd, 0x00, 0x01]);
const PPS = new Uint8Array([0x68, 0xce, 0x38, 0x80]);

const START3 = new Uint8Array([0x00, 0x00, 0x01]);
const START4 = new Uint8Array([0x00, 0x00, 0x00, 0x01]);

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

describe('splitAnnexBNalus', () => {
  it('splits on 3-byte start codes and strips them', () => {
    const stream = concat(START3, SPS, START3, PPS);
    const nalus = splitAnnexBNalus(stream);
    expect(nalus).toHaveLength(2);
    expect(Array.from(nalus[0]!)).toEqual(Array.from(SPS));
    expect(Array.from(nalus[1]!)).toEqual(Array.from(PPS));
  });

  it('splits on 4-byte start codes without leaking the extra zero', () => {
    const stream = concat(START4, SPS, START4, PPS);
    const nalus = splitAnnexBNalus(stream);
    expect(nalus).toHaveLength(2);
    expect(Array.from(nalus[0]!)).toEqual(Array.from(SPS));
    expect(Array.from(nalus[1]!)).toEqual(Array.from(PPS));
  });

  it('handles mixed 3/4-byte codes and a leading 4-byte code', () => {
    const idr = new Uint8Array([0x65, 0x88, 0x84]);
    const stream = concat(START4, SPS, START3, PPS, START4, idr);
    const nalus = splitAnnexBNalus(stream);
    expect(nalus).toHaveLength(3);
    expect(Array.from(nalus[0]!)).toEqual(Array.from(SPS));
    expect(Array.from(nalus[1]!)).toEqual(Array.from(PPS));
    expect(Array.from(nalus[2]!)).toEqual(Array.from(idr));
  });

  it('exposes views into the source buffer with correct offsets', () => {
    const stream = concat(START4, SPS, START3, PPS);
    const nalus = splitAnnexBNalus(stream);
    expect(nalus[0]!.byteOffset).toBe(4);
    expect(nalus[0]!.buffer).toBe(stream.buffer);
  });

  it('returns an empty list for start codes alone and one NAL for a bare payload', () => {
    expect(splitAnnexBNalus(START3)).toEqual([new Uint8Array(0)]);
    const bare = new Uint8Array([0x65, 1, 2]);
    expect(Array.from(splitAnnexBNalus(bare)[0]!)).toEqual([0x65, 1, 2]);
  });
});

describe('extractAvcConfig', () => {
  it('builds the standard avcC layout and avc1.42e01e codec string', () => {
    const config = extractAvcConfig(concat(START4, SPS, START3, PPS));
    expect(config).not.toBeNull();
    expect(config!.codec).toBe('avc1.42e01e');

    const d = config!.description;
    const view = new DataView(d.buffer, d.byteOffset, d.byteLength);
    expect(d[0]).toBe(1); // configurationVersion
    expect(d[1]).toBe(0x42); // AVCProfileIndication
    expect(d[2]).toBe(0xe0); // profile_compatibility
    expect(d[3]).toBe(0x1e); // AVCLevelIndication
    expect(d[4]).toBe(0xff); // 4-byte length size
    expect(d[5]).toBe(0xe1); // one SPS
    expect(view.getUint16(6, false)).toBe(SPS.byteLength);
    expect(Array.from(d.subarray(8, 8 + SPS.byteLength))).toEqual(Array.from(SPS));
    const ppsCountOffset = 8 + SPS.byteLength;
    expect(d[ppsCountOffset]).toBe(1);
    const ppsLenOffset = ppsCountOffset + 1;
    expect(view.getUint16(ppsLenOffset, false)).toBe(PPS.byteLength);
    expect(Array.from(d.subarray(ppsLenOffset + 2))).toEqual(Array.from(PPS));
    expect(d.byteLength).toBe(11 + SPS.byteLength + PPS.byteLength);
  });

  it('formats single-digit profile/level bytes with leading zeros', () => {
    const low = new Uint8Array([0x67, 0x42, 0x00, 0x0a, 1, 2]);
    const config = extractAvcConfig(concat(START3, low, START3, PPS));
    expect(config!.codec).toBe('avc1.42000a');
  });

  it('returns null when SPS or PPS is missing', () => {
    expect(extractAvcConfig(concat(START3, SPS))).toBeNull();
    expect(extractAvcConfig(concat(START3, PPS))).toBeNull();
    expect(extractAvcConfig(new Uint8Array([0x65, 1, 2]))).toBeNull();
  });
});

describe('annexBToAvcc', () => {
  it('prefixes every NAL with a big-endian 4-byte length and drops empty NALs', () => {
    const stream = concat(START3, SPS, START4, START3, PPS);
    const avcc = annexBToAvcc(stream);
    const view = new DataView(avcc.buffer);
    let offset = 0;

    expect(view.getUint32(offset, false)).toBe(SPS.byteLength);
    offset += 4;
    expect(Array.from(avcc.subarray(offset, offset + SPS.byteLength))).toEqual(Array.from(SPS));
    offset += SPS.byteLength;

    expect(view.getUint32(offset, false)).toBe(PPS.byteLength);
    offset += 4;
    expect(Array.from(avcc.subarray(offset, offset + PPS.byteLength))).toEqual(Array.from(PPS));
    offset += PPS.byteLength;
    expect(offset).toBe(avcc.byteLength);
  });

  it('round-trips a key frame through length-prefixed chunks', () => {
    const idr = new Uint8Array([0x65, 0x88, 0x84, 0x00, 0x10]);
    const avcc = annexBToAvcc(concat(START4, idr));
    expect(avcc.byteLength).toBe(4 + idr.byteLength);
    expect(new DataView(avcc.buffer).getUint32(0, false)).toBe(idr.byteLength);
    expect(Array.from(avcc.subarray(4))).toEqual(Array.from(idr));
  });
});
