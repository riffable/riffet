import { describe, expect, it } from 'vitest';
import {
  MUX_FRAME_KIND,
  MuxFrameDecoder,
  decodeOutputEvent,
  decodeResBytesPayload,
  encodeMuxFrame,
  encodeResBytesPayload,
  muxSocketPath,
} from './mux-client.js';
import { buildMuxSurfaceFrame } from './mux-host.js';
import { normalizeTerminalKeys, parseTerminalKey } from './key-names.js';

describe('riffet-mux binary framing & native CellGrid contract', () => {
  it('encodes and decodes v1 binary frames across arbitrary chunk boundaries', () => {
    const req = encodeMuxFrame(MUX_FRAME_KIND.REQ_JSON, 7, Buffer.from('{"op":"status"}', 'utf8'));
    const resBytes = encodeMuxFrame(
      MUX_FRAME_KIND.RES_BYTES,
      7,
      encodeResBytesPayload({ seq: 9, cols: 80, rows: 24 }, Buffer.from('seed-bytes', 'utf8')),
    );
    const outPayload = Buffer.alloc(24 + 5);
    outPayload.writeBigUInt64LE(42n, 0);
    outPayload.writeBigUInt64LE(12n, 8);
    outPayload.writeBigUInt64LE(999n, 16);
    outPayload.write('hello', 24, 'utf8');
    const evt = encodeMuxFrame(MUX_FRAME_KIND.EVT_OUTPUT, 0, outPayload);
    const combined = Buffer.concat([req, resBytes, evt]);

    const decoder = new MuxFrameDecoder();
    const decoded = [];
    for (let i = 0; i < combined.length; i += 3) {
      decoded.push(...decoder.push(combined.subarray(i, i + 3)));
    }
    expect(decoded).toHaveLength(3);
    expect(decoded[0]!.kind).toBe(MUX_FRAME_KIND.REQ_JSON);
    expect(decoded[0]!.reqId).toBe(7);
    expect(decoded[0]!.payload.toString('utf8')).toBe('{"op":"status"}');

    expect(decoded[1]!.kind).toBe(MUX_FRAME_KIND.RES_BYTES);
    const parsedBytes = decodeResBytesPayload<{ seq: number; cols: number; rows: number }>(decoded[1]!.payload);
    expect(parsedBytes.meta).toEqual({ seq: 9, cols: 80, rows: 24 });
    expect(parsedBytes.bytes.toString('utf8')).toBe('seed-bytes');

    expect(decoded[2]!.kind).toBe(MUX_FRAME_KIND.EVT_OUTPUT);
    const outputEvent = decodeOutputEvent(decoded[2]!.payload);
    expect(outputEvent.seq).toBe(42);
    expect(outputEvent.outputRevision).toBe(12);
    expect(outputEvent.lastOutputMonoMs).toBe(999);
    expect(outputEvent.data.toString('utf8')).toBe('hello');
  });

  it('rejects Unix socket paths exceeding 100 bytes', () => {
    expect(() => muxSocketPath('/' + 'a'.repeat(80), '00000000-0000-4000-8000-000000000001')).toThrow(/100 bytes/);
  });

  it('constructs a read-only CellGrid directly from native riffet-mux rowsData (UTF-16 columns & 7-tuple runs)', () => {
    // Matches `crates/riffet-mux/src/surface.rs`:
    // Row 0: "中A " (cols=6, columns=[0,-1,1,2,3,3], runs=[[0,2,2,0x0a141e,0,0,1], [3,5,0,0,1,4,0]])
    const built = buildMuxSurfaceFrame('term-1', 3, {
      paneId: 'mux:term-1',
      cols: 6,
      rows: 2,
      cursorX: 5,
      cursorY: 0,
      cursorVisible: true,
      cursorPendingWrap: true,
      alternateScreen: false,
      paneDead: false,
      rowsData: [
        {
          text: '中A ',
          columns: [0, -1, 1, 2, 3, 3],
          runs: [
            [0, 2, 2, (10 << 16) | (20 << 8) | 30, 0, 0, 1],
            [3, 5, 0, 0, 1, 4, 0],
          ],
        },
        {
          text: 'tail',
          geometryUnknown: true,
          runs: [],
        },
      ],
    }, () => 99);

    expect(built).toBeDefined();
    const { frame } = built!;
    expect(frame.paneId).toBe('mux:term-1');
    expect(frame.paneInMode).toBe(false);
    // Ghostty cursorPendingWrap at cols - 1 maps to cursorX === cols.
    expect(frame.cursorX).toBe(6);
    expect(frame.frameId).toBe(99);
    expect(frame.grid.plainText()).toBe('中A \ntail');
    expect(frame.grid.row(1)).toEqual({ text: 'tail', geometryUnknown: true });
    expect(frame.grid.styledRuns(0)).toHaveLength(2);

    expect(frame.grid.cell(0, 0)).toEqual({
      char: '中',
      width: 2,
      continuation: false,
      style: { fg: { kind: 'rgb', r: 10, g: 20, b: 30 }, bg: 'default', dim: false, bold: true, inverse: false, underline: false },
    });
    expect(frame.grid.cell(1, 0)).toMatchObject({ char: '', width: 0, continuation: true });
    expect(frame.grid.cell(2, 0)).toMatchObject({ char: 'A', width: 1, continuation: false });
    // Explicit trailing space with background style & trailing empty cell carrying bg run.
    expect(frame.grid.cell(3, 0)).toMatchObject({ char: ' ', width: 1, style: { bg: { kind: 'indexed', value: 4 } } });
    expect(frame.grid.cell(4, 0)).toMatchObject({ char: ' ', width: 1, style: { bg: { kind: 'indexed', value: 4 } } });
    expect(frame.grid.cell(5, 0)).toMatchObject({ char: ' ', width: 1, style: { bg: 'default' } });
    expect(frame.grid.cell(6, 0)).toBeUndefined();
  });

  it('normalizes key aliases and strong terminal key spellings', () => {
    expect(parseTerminalKey('S-Tab')).toBe('BTab');
    expect(parseTerminalKey('C-C')).toBe('C-c');
    expect(parseTerminalKey('x')).toEqual({ literal: 'x' });
    expect(normalizeTerminalKeys(['Enter', 'S-Tab', 'C-C', 'M-f', 'z'])).toEqual(['Enter', 'BTab', 'C-c', 'M-f', 'z']);
  });
});
