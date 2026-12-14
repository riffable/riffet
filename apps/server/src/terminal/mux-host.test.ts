import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { TERMINAL_SCROLLBACK_ROWS } from '../../../../packages/contracts/src/index.js';
import {
  MUX_FRAME_KIND,
  MuxFrameDecoder,
  decodeOutputEvent,
  decodeResBytesPayload,
  encodeMuxFrame,
  encodeResBytesPayload,
  muxSocketPath,
  type MuxSessionClient,
} from './mux-client.js';
import {
  MuxCellGrid,
  MuxHost,
  buildMuxSurfaceFrame,
  type MuxSurfaceFramePayload,
} from './mux-host.js';
import { normalizeTerminalKeys, parseTerminalKey } from './key-names.js';
import type { TerminalRuntime } from './shared.js';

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

  it('leaves the host reachable after kill or acknowledgement timeouts and never acknowledges an ambiguous legacy exit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mux-'));
    const requestJson = vi.fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ paneDead: true, signal: 9 })
      .mockResolvedValueOnce({ paneDead: true, signal: 9, exitConfirmed: true })
      .mockRejectedValueOnce(new Error('ack timeout'));
    const runtime = new Map([['a', { mux: { requestJson } } as unknown as TerminalRuntime]]);
    const host = new MuxHost({ stateDir: dir, socketDirectory: dir, runtime, getTerminalIds: () => new Map() });
    try {
      const socket = host.socketPath('a');
      writeFileSync(socket, '');
      writeFileSync(socket + '.lock', '');
      await expect(host.kill('a')).rejects.toThrow('timeout');
      await expect(host.kill('a')).rejects.toMatchObject({ code: 'MUX_EXIT_UNCONFIRMED' });
      await host.kill('a');
      expect(requestJson.mock.calls.map(call => call[0])).toEqual(['kill', 'kill', 'kill', 'ack_destroy']);
      expect(existsSync(socket) && existsSync(socket + '.lock')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  it('exposes softWrapped, optional surface metadata, and extracts overscanAboveRows without altering grid.rows', () => {
    const built = buildMuxSurfaceFrame('term-os', 2, {
      paneId: 'mux:term-os',
      cols: 20,
      rows: 3,
      cursorX: 4,
      cursorY: 1,
      cursorVisible: true,
      alternateScreen: false,
      paneDead: false,
      outputRevision: 15,
      dirty: 'full',
      passwordInput: true,
      cursorVisualStyle: 'bar',
      overscanAbove: 2,
      overscanBelow: 1,
      rowsData: [
        // Deliberately unsorted negative viewportY to verify ascending sort.
        { text: 'hist -1', viewportY: -1, softWrapped: true },
        { text: 'hist -2', viewportY: -2, geometryUnknown: true },
        { text: 'row 0 wrapped', viewportY: 0, softWrapped: true },
        { text: 'row 1 plain', viewportY: 1 },
        { text: 'row 2 tail', viewportY: 2 },
        { text: 'below overscan', viewportY: 3 },
      ],
    }, () => 11);

    expect(built).toBeDefined();
    const { frame, raw } = built!;
    expect(frame.grid.rows).toBe(3);
    expect(frame.dirty).toBe('full');
    expect(frame.passwordInput).toBe(true);
    expect(frame.cursorVisualStyle).toBe('bar');
    expect(frame.overscanAbove).toBe(2);
    expect(frame.overscanBelow).toBe(1);
    expect(frame.overscanAboveRows).toEqual([
      { text: 'hist -2', geometryUnknown: true },
      { text: 'hist -1', softWrapped: true },
    ]);
    expect(frame.grid.row(0)).toEqual({ text: 'row 0 wrapped', softWrapped: true });
    expect(frame.grid.row(1)).toEqual({ text: 'row 1 plain' });
    expect(frame.grid.row(2)).toEqual({ text: 'row 2 tail' });
    expect(frame.grid.row(3)).toBeUndefined();
    expect(raw).toEqual(['row 0 wrapped', 'row 1 plain', 'row 2 tail']);
  });

  it('merges partial deltaOnly payloads reusing untouched StoredMuxRow objects and handles unchanged zero-rebuild shortcuts', async () => {
    const requests: Array<{ op: string; params: Record<string, unknown> }> = [];
    const responses: unknown[] = [];
    const mockClient = {
      isClosed: false,
      requestJson: vi.fn(async (op: string, params: Record<string, unknown>) => {
        requests.push({ op, params });
        return responses.shift();
      }),
      requestBytes: vi.fn(async (op: string, params: Record<string, unknown>) => {
        requests.push({ op, params });
        return responses.shift();
      }),
    } as unknown as MuxSessionClient;

    const runtime = new Map<string, TerminalRuntime>([
      ['term-delta', { mux: mockClient, streamId: 's-1', outputRevision: 1 } as unknown as TerminalRuntime],
    ]);
    const host = new MuxHost({
      stateDir: '/tmp',
      socketDirectory: '/tmp',
      runtime,
      getTerminalIds: () => new Map(),
    });

    let id = 0;
    const nextId = () => ++id;

    const baselinePayload: MuxSurfaceFramePayload = {
      paneId: 'mux:term-delta',
      cols: 20,
      rows: 3,
      cursorX: 5,
      cursorY: 0,
      cursorVisible: true,
      alternateScreen: false,
      paneDead: false,
      outputRevision: 10,
      capturedAtMs: 1_000,
      lastOutputAtMs: 900,
      quietMs: 100,
      dirty: 'full',
      delta: false,
      passwordInput: false,
      cursorVisualStyle: 'block',
      overscanAbove: 0,
      overscanBelow: 0,
      rowsData: [
        { text: 'line zero', viewportY: 0, softWrapped: true },
        { text: 'line one', viewportY: 1 },
        { text: 'line two', viewportY: 2 },
      ],
    };

    // 1. Initial full capture populates lastSurface.
    responses.push({ frame: baselinePayload });
    const f1 = (await host.surfaceFrame('term-delta', 1, nextId, runtime.get('term-delta')))!;
    expect(requests[0]).toEqual({ op: 'surface_frame', params: {} });
    expect(f1.frame.frameId).toBe(1);
    expect(f1.frame.grid.plainText()).toBe('line zero\nline one\nline two');
    const grid1 = f1.frame.grid as MuxCellGrid;
    const stored1 = grid1.storedRows();

    // 2. Unchanged shortcut reuses exact grid object with zero row rebuild.
    responses.push({ unchanged: true, outputRevision: 10, quietMs: 250 });
    const f2 = (await host.surfaceFrame('term-delta', 1, nextId, runtime.get('term-delta')))!;
    expect(requests[1]).toEqual({ op: 'surface_frame', params: { sinceRevision: 10, deltaOnly: true } });
    expect(f2.frame.frameId).toBe(2);
    expect(f2.frame.grid).toBe(grid1);
    expect(f2.frame.outputRevision).toBe(10);
    expect(f2.frame.quietMs).toBe(250);
    expect(f2.frame.dirty).toBe('none');

    // 3. Partial delta updates only row 1 and preserves exact StoredMuxRow references for rows 0 and 2.
    responses.push({
      frame: {
        ...baselinePayload,
        cursorY: 1,
        outputRevision: 11,
        capturedAtMs: 1_400,
        lastOutputAtMs: 1_350,
        quietMs: 50,
        dirty: 'partial',
        delta: true,
        rowsData: [
          { text: 'line ONE updated', viewportY: 1, dirty: true },
        ],
      } satisfies MuxSurfaceFramePayload,
    });
    const f3 = (await host.surfaceFrame('term-delta', 1, nextId, runtime.get('term-delta')))!;
    expect(requests[2]).toEqual({ op: 'surface_frame', params: { sinceRevision: 10, deltaOnly: true } });
    expect(f3.frame.frameId).toBe(3);
    expect(f3.frame.dirty).toBe('partial');
    expect(f3.frame.grid.plainText()).toBe('line zero\nline ONE updated\nline two');
    expect(f3.raw).toEqual(['line zero', 'line ONE updated', 'line two']);
    const stored3 = (f3.frame.grid as MuxCellGrid).storedRows();
    expect(stored3[0]).toBe(stored1[0]);
    expect(stored3[2]).toBe(stored1[2]);
    expect(stored3[1]).not.toBe(stored1[1]);

    // 4. Resize invalidates lastSurface so the next surfaceFrame requests a full frame.
    responses.push({ ok: true });
    await host.resize('term-delta', 30, 3);
    responses.push({ frame: { ...baselinePayload, cols: 30, outputRevision: 12 } });
    const f4 = (await host.surfaceFrame('term-delta', 1, nextId, runtime.get('term-delta')))!;
    expect(requests[4]).toEqual({ op: 'surface_frame', params: {} });
    expect(f4.frame.cols).toBe(30);

    // 5. Partial delta against mismatched epoch/dimensions returns undefined in applySurfacePayload.
    expect(host.applySurfacePayload('term-delta', 99, {
      ...baselinePayload,
      cols: 30,
      dirty: 'partial',
      delta: true,
      rowsData: [{ text: 'orphan delta', viewportY: 0 }],
    }, nextId)).toBeUndefined();
  });

  it('never reuses prev.grid for full frames with dirty=none and rejects delta across alternateScreen switches', () => {
    const host = new MuxHost({
      stateDir: '/tmp',
      socketDirectory: '/tmp',
      runtime: new Map(),
      getTerminalIds: () => new Map(),
    });
    let id = 0;
    const nextId = () => ++id;

    const base: MuxSurfaceFramePayload = {
      paneId: 'mux:term-full',
      cols: 20,
      rows: 2,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: true,
      alternateScreen: false,
      paneDead: false,
      outputRevision: 1,
      dirty: 'full',
      delta: false,
      rowsData: [
        { text: 'old-row-0', viewportY: 0 },
        { text: 'old-row-1', viewportY: 1 },
      ],
    };

    const initial = host.applySurfacePayload('term-full', 1, base, nextId)!;
    expect(initial.frame.grid.plainText()).toBe('old-row-0\nold-row-1');

    // Full frame (`delta: false`) with `dirty: 'none'` MUST rebuild grid from payload.rowsData.
    const fullNone = host.applySurfacePayload('term-full', 1, {
      ...base,
      outputRevision: 2,
      dirty: 'none',
      delta: false,
      rowsData: [
        { text: 'fresh-row-0', viewportY: 0 },
        { text: 'fresh-row-1', viewportY: 1 },
      ],
    }, nextId)!;
    expect(fullNone.frame.grid).not.toBe(initial.frame.grid);
    expect(fullNone.frame.grid.plainText()).toBe('fresh-row-0\nfresh-row-1');

    // Only `delta: true && dirty: 'none' && rowsData.length === 0` reuses prev.grid.
    const deltaNone = host.applySurfacePayload('term-full', 1, {
      ...base,
      outputRevision: 2,
      dirty: 'none',
      delta: true,
      rowsData: [],
    }, nextId)!;
    expect(deltaNone.frame.grid).toBe(fullNone.frame.grid);

    // `forceFull: true` ignores cached baseline so a delta frame cannot reuse prev.grid.
    expect(host.applySurfacePayload('term-full', 1, {
      ...base,
      outputRevision: 3,
      dirty: 'none',
      delta: true,
      rowsData: [],
    }, nextId, undefined, true)).toBeUndefined();

    // Switching `alternateScreen` invalidates baseline match for both `partial` and `none` deltas.
    expect(host.applySurfacePayload('term-full', 1, {
      ...base,
      alternateScreen: true,
      outputRevision: 3,
      dirty: 'partial',
      delta: true,
      rowsData: [{ text: 'alt-row-0', viewportY: 0 }],
    }, nextId)).toBeUndefined();
    expect(host.applySurfacePayload('term-full', 1, {
      ...base,
      alternateScreen: true,
      outputRevision: 3,
      dirty: 'none',
      delta: true,
      rowsData: [],
    }, nextId)).toBeUndefined();

    // A full frame with `alternateScreen: true` succeeds and becomes the new baseline.
    const altFull = host.applySurfacePayload('term-full', 1, {
      ...base,
      alternateScreen: true,
      outputRevision: 3,
      dirty: 'full',
      delta: false,
      rowsData: [
        { text: 'alt-row-0', viewportY: 0 },
        { text: 'alt-row-1', viewportY: 1 },
      ],
    }, nextId)!;
    expect(altFull.frame.alternateScreen).toBe(true);
    expect(altFull.frame.grid.plainText()).toBe('alt-row-0\nalt-row-1');
  });

  it('exposes watchSurface, unwatchSurface, readScrollbackRange, search, and subscribe pacing options', async () => {
    const calls: Array<{ kind: 'json' | 'bytes'; op: string; params: Record<string, unknown> }> = [];
    const mockClient = {
      isClosed: false,
      requestJson: vi.fn(async (op: string, params: Record<string, unknown>) => {
        calls.push({ kind: 'json', op, params });
        if (op === 'watch_surface') return { outputRevision: 7 };
        if (op === 'search') {
          return {
            needle: 'err',
            totalMatches: 1,
            activeScreen: 'primary',
            truncated: false,
            matches: [{ startRow: 2, startCol: 0, endRow: 2, endCol: 3, viewportStartRow: 2, viewportEndRow: 2 }],
          };
        }
        return { ok: true };
      }),
      requestBytes: vi.fn(async (op: string, params: Record<string, unknown>) => {
        calls.push({ kind: 'bytes', op, params });
        if (op === 'read_scrollback_range') {
          return {
            meta: { screen: 'primary', startRow: 10, returnedRows: 2, totalScrollbackRows: 50 },
            bytes: Buffer.from('a\nb\n', 'utf8'),
          };
        }
        return { meta: { seq: 5, cols: 80, rows: 24 }, bytes: Buffer.from('seed', 'utf8') };
      }),
    } as unknown as MuxSessionClient;

    const runtime = new Map<string, TerminalRuntime>([
      ['term-rpc', { mux: mockClient } as unknown as TerminalRuntime],
    ]);
    const host = new MuxHost({
      stateDir: '/tmp',
      socketDirectory: '/tmp',
      runtime,
      getTerminalIds: () => new Map(),
    });

    await host.subscribe(mockClient, { wantSeed: true, streamMode: 'sync_paced', paceMs: 16, maxHoldMs: 120 });
    const watched = await host.watchSurface(mockClient, { mode: 'sync_or_quiet', quietMs: 50, deltaOnly: true, overscanAbove: 2 });
    await host.unwatchSurface(mockClient);
    const range = await host.readScrollbackRange('term-rpc', { startRow: 10, rowCount: 2, mode: 'plain', unwrap: true });
    const found = await host.search('term-rpc', 'err', 100);

    expect(watched).toEqual({ outputRevision: 7 });
    expect(range).toEqual({
      screen: 'primary',
      startRow: 10,
      returnedRows: 2,
      totalScrollbackRows: 50,
      bytes: Buffer.from('a\nb\n', 'utf8'),
    });
    expect(found).toEqual({
      needle: 'err',
      totalMatches: 1,
      activeScreen: 'primary',
      truncated: false,
      matches: [{ startRow: 2, startCol: 0, endRow: 2, endCol: 3, viewportStartRow: 2, viewportEndRow: 2 }],
    });
    expect(calls.map(c => [c.op, c.params])).toEqual([
      ['subscribe', { wantSeed: true, maxScrollbackRows: TERMINAL_SCROLLBACK_ROWS, streamMode: 'sync_paced', paceMs: 16, maxHoldMs: 120 }],
      ['watch_surface', { mode: 'sync_or_quiet', quietMs: 50, deltaOnly: true, overscanAbove: 2 }],
      ['unwatch_surface', {}],
      ['read_scrollback_range', { startRow: 10, rowCount: 2, mode: 'plain', unwrap: true }],
      ['search', { needle: 'err', maxMatches: 100 }],
    ]);
  });

  it('threads daemonPid, buildHash, and vtMemoryUsageBytes through paneProcessSnapshot', async () => {
    const newClient = {
      isClosed: false,
      requestJson: vi.fn(async () => ({
        terminalId: 'term-new',
        daemonPid: 4001,
        childPid: 4002,
        cols: 80,
        rows: 24,
        buildHash: 'ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789',
        memoryUsageBytes: 1_048_576,
      })),
    } as unknown as MuxSessionClient;
    const legacyClient = {
      isClosed: false,
      requestJson: vi.fn(async () => ({
        terminalId: 'term-old',
        daemonPid: 4101,
        childPid: 4102,
        cols: 80,
        rows: 24,
      })),
    } as unknown as MuxSessionClient;

    const runtime = new Map<string, TerminalRuntime>([
      ['term-new', { mux: newClient } as unknown as TerminalRuntime],
      ['term-old', { mux: legacyClient } as unknown as TerminalRuntime],
    ]);
    const host = new MuxHost({
      stateDir: '/tmp',
      socketDirectory: '/tmp',
      runtime,
      getTerminalIds: () => new Map([
        ['term-new', { id: 'term-new', host: 'mux', state: 'running' } as never],
        ['term-old', { id: 'term-old', host: 'mux', state: 'running' } as never],
      ]),
    });

    const snap = await host.paneProcessSnapshot();
    expect(snap.missingIds).toEqual([]);
    expect(snap.panes).toEqual([
      {
        terminalId: 'term-new',
        pid: 4002,
        daemonPid: 4001,
        buildHash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        vtMemoryUsageBytes: 1_048_576,
      },
      {
        terminalId: 'term-old',
        pid: 4102,
        daemonPid: 4101,
      },
    ]);
  });

  it('threads daemonStart, childStart, cgroupMemoryBytes, and cgroupOomKills through paneProcessSnapshot', async () => {
    const scopedClient = {
      isClosed: false,
      requestJson: vi.fn(async () => ({
        terminalId: 'term-scoped',
        daemonPid: 5001,
        daemonStart: 'v1:linux:boot-1:pid:[4026531836]:1000',
        childPid: 5002,
        childStart: 'v1:linux:boot-1:pid:[4026531836]:1005',
        cols: 80,
        rows: 24,
        cgroupEvents: '26:999',
        cgroupMemoryBytes: 67_108_864,
        cgroupOomKills: 0,
      })),
    } as unknown as MuxSessionClient;
    const malformedClient = {
      isClosed: false,
      requestJson: vi.fn(async () => ({
        terminalId: 'term-invalid',
        daemonPid: 5101,
        daemonStart: '   ',
        childPid: 5102,
        childStart: '',
        cols: 80,
        rows: 24,
        cgroupMemoryBytes: -1,
        cgroupOomKills: Number.NaN,
      })),
    } as unknown as MuxSessionClient;

    const runtime = new Map<string, TerminalRuntime>([
      ['term-scoped', { mux: scopedClient } as unknown as TerminalRuntime],
      ['term-invalid', { mux: malformedClient } as unknown as TerminalRuntime],
    ]);
    const host = new MuxHost({
      stateDir: '/tmp',
      socketDirectory: '/tmp',
      runtime,
      getTerminalIds: () => new Map([
        ['term-scoped', { id: 'term-scoped', host: 'mux', state: 'running' } as never],
        ['term-invalid', { id: 'term-invalid', host: 'mux', state: 'running' } as never],
      ]),
    });

    const snap = await host.paneProcessSnapshot();
    expect(snap.missingIds).toEqual([]);
    expect(snap.panes).toEqual([
      {
        terminalId: 'term-scoped',
        pid: 5002,
        daemonPid: 5001,
        daemonStart: 'v1:linux:boot-1:pid:[4026531836]:1000',
        childStart: 'v1:linux:boot-1:pid:[4026531836]:1005',
        cgroupEvents: '26:999',
        cgroupMemoryBytes: 67_108_864,
        cgroupOomKills: 0,
      },
      {
        terminalId: 'term-invalid',
        pid: 5102,
        daemonPid: 5101,
      },
    ]);
  });
});
