import { describe, expect, it } from 'vitest';
import { BLOCK_FLAGS, decodeProseDocument } from './wire.js';

interface TestBlockSpec {
  id: bigint;
  hash: bigint;
  text: string;
  flags?: number;
  srcStart: number;
  srcEnd: number;
  visStart: number;
  visEnd: number;
}

/** Encodes a minimal valid `RPRS` v1 buffer containing prose blocks for wire-decoder tests. */
function encodeRprs(settledPrefixBlocks: number, specs: readonly TestBlockSpec[]): Uint8Array {
  const enc = new TextEncoder();
  const strChunks: Uint8Array[] = [];
  let strLen = 0;
  const intern = (value: string): [number, number] => {
    const bytes = enc.encode(value);
    const off = strLen;
    strChunks.push(bytes);
    strLen += bytes.byteLength;
    return [off, bytes.byteLength];
  };

  const visibleText = specs.map(s => s.text).join('\n');
  const visibleBytes = enc.encode(visibleText);

  const blockBuffers: Uint8Array[] = [];
  for (const spec of specs) {
    const [textOff, textLen] = intern(spec.text);
    // Prose payload: u32 runCount (1) + InlineRun (kind=0 text): u8 kind, u8 style, 4x u32 offsets, u32 off, u32 len = 4 + 26 = 30 bytes.
    const payloadLen = 30;
    const blockBuf = new Uint8Array(48 + payloadLen);
    const view = new DataView(blockBuf.buffer);
    view.setBigUint64(0, spec.id, true);
    view.setBigUint64(8, spec.hash, true);
    view.setUint8(16, 0); // kind = prose
    view.setUint8(17, 0); // widthClass = prose
    view.setUint8(18, 0); // quoteDepth
    view.setUint8(19, 0); // listDepth
    view.setUint8(20, 0); // listMarkerKind = none
    view.setUint8(21, spec.flags ?? BLOCK_FLAGS.SETTLED);
    view.setUint16(22, 0, true); // reserved
    view.setUint32(24, 0, true); // listOrder
    view.setUint32(28, spec.srcStart, true);
    view.setUint32(32, spec.srcEnd, true);
    view.setUint32(36, spec.visStart, true);
    view.setUint32(40, spec.visEnd, true);
    view.setUint32(44, payloadLen, true);
    // Payload
    view.setUint32(48, 1, true); // 1 run
    view.setUint8(52, 0); // kind = text
    view.setUint8(53, 0); // style
    view.setUint32(54, spec.srcStart, true);
    view.setUint32(58, spec.srcEnd, true);
    view.setUint32(62, spec.visStart, true);
    view.setUint32(66, spec.visEnd, true);
    view.setUint32(70, textOff, true);
    view.setUint32(74, textLen, true);
    blockBuffers.push(blockBuf);
  }

  const headerBytes = 52;
  const visibleOff = headerBytes;
  const blocksOff = visibleOff + visibleBytes.byteLength;
  const blocksBytes = blockBuffers.reduce((sum, b) => sum + b.byteLength, 0);
  const headingsOff = blocksOff + blocksBytes;
  const footnotesOff = headingsOff;
  const strPoolOff = footnotesOff;
  const totalBytes = strPoolOff + strLen;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  out.set([0x52, 0x50, 0x52, 0x53], 0); // RPRS
  view.setUint16(4, 1, true); // version 1
  view.setUint16(6, 0, true); // flags
  view.setUint32(8, settledPrefixBlocks, true);
  view.setUint32(12, specs.length, true);
  view.setUint32(16, 0, true); // headings
  view.setUint32(20, 0, true); // footnotes
  view.setUint32(24, visibleOff, true);
  view.setUint32(28, visibleBytes.byteLength, true);
  view.setUint32(32, blocksOff, true);
  view.setUint32(36, headingsOff, true);
  view.setUint32(40, footnotesOff, true);
  view.setUint32(44, strPoolOff, true);
  view.setUint32(48, strLen, true);

  out.set(visibleBytes, visibleOff);
  let pos = blocksOff;
  for (const b of blockBuffers) { out.set(b, pos); pos += b.byteLength; }
  pos = strPoolOff;
  for (const s of strChunks) { out.set(s, pos); pos += s.byteLength; }
  return out;
}

describe('decodeProseDocument settled prefix reuse', () => {
  it('reuses identical settled prefix block references and stays deep-equal to full decode', () => {
    const b0: TestBlockSpec = { id: 1n, hash: 101n, text: 'First settled paragraph.', srcStart: 0, srcEnd: 24, visStart: 0, visEnd: 24 };
    const b1: TestBlockSpec = { id: 2n, hash: 202n, text: 'Second settled paragraph.', srcStart: 26, srcEnd: 51, visStart: 25, visEnd: 50 };
    const b2v1: TestBlockSpec = { id: 3n, hash: 301n, text: 'Streaming tail...', flags: 0, srcStart: 53, srcEnd: 70, visStart: 51, visEnd: 68 };
    const b2v2: TestBlockSpec = { id: 3n, hash: 302n, text: 'Streaming tail grows!', flags: 0, srcStart: 53, srcEnd: 74, visStart: 51, visEnd: 72 };

    const doc1 = decodeProseDocument(encodeRprs(0, [b0, b1, b2v1]));
    const buf2 = encodeRprs(2, [b0, b1, b2v2]);

    const fresh = decodeProseDocument(buf2);
    const reused = decodeProseDocument(buf2, doc1);

    expect(reused).toEqual(fresh);
    expect(reused.blocks[0]).toBe(doc1.blocks[0]);
    expect(reused.blocks[1]).toBe(doc1.blocks[1]);
    expect(reused.blocks[2]).not.toBe(doc1.blocks[2]);

    // A header change inside the settled prefix falls back to normal decoding.
    const b1Changed: TestBlockSpec = { ...b1, hash: 299n, text: 'Updated second paragraph.' };
    const buf3 = encodeRprs(2, [b0, b1Changed, b2v2]);
    const reusedChanged = decodeProseDocument(buf3, doc1);
    expect(reusedChanged).toEqual(decodeProseDocument(buf3));
    expect(reusedChanged.blocks[0]).toBe(doc1.blocks[0]);
    expect(reusedChanged.blocks[1]).not.toBe(doc1.blocks[1]);
  });
});
