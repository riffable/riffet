import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import type { TerminalServerMessage } from '../../../../packages/contracts/src/index.js';
import type { TerminalSurfaceFrame } from '../../../../packages/plugin-api/src/kit/surface-grid.js';
import {
  SurfaceSession,
  formatSurfaceTrace,
  replaySurfaceFrames,
  stageAndSubmitComposer,
  type TuiSurfaceProfile,
} from '../../../../packages/plugin-api/src/kit/index.js';
import { AppError } from '../errors.js';
import { registerTerminalRoutes } from '../routes/terminals.js';
import type { RouteDeps } from '../routes/deps.js';
import { Store } from '../store.js';
import { muxRequestOnce, muxSocketPath } from './mux-client.js';
import { muxExecutable } from './mux-bin.js';
import { MuxCellGrid, MuxHost, buildMuxSurfaceFrame, type MuxSurfaceFramePayload } from './mux-host.js';
import { MuxSurfaceBaselineCache, partitionMuxRows } from './mux-surface.js';
import { TerminalService } from './service.js';
import { splitCompleteUtf8, utf8ToUtf16Length } from './stream.js';

const hasMuxBinary = Boolean(muxExecutable());

async function createMuxFixture(
  script: string,
  cols: number,
  rows: number,
  launchOverride?: { command: string; args: string[] },
) {
  vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
  const dir = mkdtempSync(join(tmpdir(), 'riffet-mux-sota-'));
  const store = new Store(join(dir, 'db.sqlite'));
  const service = new TerminalService(store, { stateDir: dir, ephemeral: true });
  const project = store.createProject(dir, 'mux-sota');
  const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
  const terminal = await service.create(project, {
    kind: 'native',
    sessionId: session.id,
    cols,
    rows,
    launchSpec: {
      command: launchOverride?.command ?? process.execPath,
      args: launchOverride?.args ?? ['-e', script],
      cwd: dir,
    },
  });
  expect(terminal.host).toBe('mux');

  const cleanup = async () => {
    vi.unstubAllEnvs();
    await service.closeAll();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, store, service, terminal, cleanup };
}

describe.skipIf(!hasMuxBinary)('riffet-mux SOTA end-to-end regressions', () => {
  it('supports incremental surfaceFrame (sinceRevision, deltaOnly merge, softWrapped, overscanAboveRows)', async () => {
    const script = [
      'process.stdin.setRawMode(true);',
      'process.stdin.on("data", b => {',
      '  const s = b.toString();',
      '  if (s === "w") {',
      '    let out = "";',
      '    for (let i = 1; i <= 8; i++) out += `SB-${String(i).padStart(2, "0")}\\r\\n`;',
      '    out += "W".repeat(20) + "WRAPTAIL\\r\\n";',
      '    out += "STATIC-KEEP\\r\\n";',
      '    out += "LINE-END";',
      '    process.stdout.write(out);',
      '  }',
      '  if (s === "u") {',
      '    process.stdout.write("\\x1b[6;1HPATCHED-ROW-6");',
      '  }',
      '});',
      'process.stdout.write("ready\\r\\n");',
    ].join(' ');

    const { service, terminal, cleanup } = await createMuxFixture(script, 20, 6);
    try {
      const lease = await service.claim(terminal.id, 'tester');
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('ready');
      }, { timeout: 5_000 });

      await service.input(terminal.id, 'tester', lease.epoch, 'w');
      let baseline!: TerminalSurfaceFrame;
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('LINE-END');
        baseline = frame!;
      }, { timeout: 5_000 });

      expect(baseline.cols).toBe(20);
      expect(baseline.rows).toBe(6);
      expect(baseline.grid.rows).toBe(6);

      // Verify physical softWrapped row metadata is surfaced natively from libghostty-vt.
      let wrappedIdx = -1;
      for (let y = 0; y < baseline.rows; y += 1) {
        if (baseline.grid.rowText(y) === 'W'.repeat(20)) {
          wrappedIdx = y;
          break;
        }
      }
      expect(wrappedIdx).toBeGreaterThanOrEqual(0);
      expect(baseline.grid.row(wrappedIdx)?.softWrapped).toBe(true);
      expect(baseline.grid.rowText(wrappedIdx + 1)).toContain('WRAPTAIL');

      // Unchanged shortcut: sinceRevision matches with no new output -> reuses exact grid object.
      const unchanged = (await service.surfaceFrame(terminal.id, { fresh: true }))!;
      expect(unchanged.frameId).toBeGreaterThan(baseline.frameId);
      expect(unchanged.dirty).toBe('none');
      expect(unchanged.grid).toBe(baseline.grid);
      expect(unchanged.outputRevision).toBe(baseline.outputRevision);

      const baselineStored = (baseline.grid as MuxCellGrid).storedRows();

      // Single-row update: deltaOnly merges only the dirty row while keeping untouched rows.
      await service.input(terminal.id, 'tester', lease.epoch, 'u');
      let patched!: TerminalSurfaceFrame;
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.rowText(5)).toContain('PATCHED-ROW-6');
        patched = frame!;
      }, { timeout: 5_000 });

      expect(patched.dirty).toBe('partial');
      expect(patched.grid.rowText(wrappedIdx)).toBe('W'.repeat(20));
      expect(patched.grid.rowText(5)).toContain('PATCHED-ROW-6');
      const patchedStored = (patched.grid as MuxCellGrid).storedRows();
      expect(patchedStored[wrappedIdx]).toBe(baselineStored[wrappedIdx]);
      expect(patchedStored[5]).not.toBe(baselineStored[5]);

      // Overscan above captures scrolled-off rows without altering grid.rows.
      const overscan = (await service.surfaceFrame(terminal.id, { fresh: true, overscanAbove: 4 }))!;
      expect(overscan.grid.rows).toBe(6);
      expect(overscan.rows).toBe(6);
      expect(overscan.overscanAboveRows?.length).toBeGreaterThan(0);
      expect(overscan.overscanAboveRows!.length).toBeLessThanOrEqual(4);
      const overscanText = overscan.overscanAboveRows!.map(r => r.text).join('\n');
      expect(overscanText).toContain('SB-');
    } finally {
      await cleanup();
    }
  }, 15_000);

  it('pushes synchronized frames via reference-counted watchSurface, warms SurfaceFrameCache, and unwatches at zero', async () => {
    const script = [
      'process.stdin.setRawMode(true);',
      'process.stdin.on("data", b => {',
      '  const s = b.toString();',
      '  if (s === "s") process.stdout.write("\\x1b[?2026h\\x1b[2J\\x1b[HSYNC-FRAME-ALPHA\\r\\nSECOND-LINE\\x1b[?2026l");',
      '  if (s === "t") process.stdout.write("\\x1b[?2026h\\x1b[2J\\x1b[HSYNC-FRAME-BETA\\x1b[?2026l");',
      '  if (s === "q") process.stdout.write("\\x1b[?2026h\\x1b[2J\\x1b[HSYNC-FRAME-GAMMA\\x1b[?2026l");',
      '});',
      'process.stdout.write("watch-ready\\r\\n");',
    ].join(' ');

    const watchSpy = vi.spyOn(MuxHost.prototype, 'watchSurface');
    const unwatchSpy = vi.spyOn(MuxHost.prototype, 'unwatchSurface');
    const { service, terminal, cleanup } = await createMuxFixture(script, 40, 8);
    try {
      const lease = await service.claim(terminal.id, 'tester');
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('watch-ready');
      }, { timeout: 5_000 });

      const seen1: Array<{ frame: TerminalSurfaceFrame; reason?: string }> = [];
      const seen2: Array<{ frame: TerminalSurfaceFrame; reason?: string }> = [];

      const unwatch1 = service.watchSurface(terminal.id, (frame, reason) => {
        seen1.push({ frame, reason });
      }, { mode: 'sync_only' });
      // Register a second listener that throws on first call to verify error isolation.
      let threwOnce = false;
      const unwatch2 = service.watchSurface(terminal.id, (frame, reason) => {
        seen2.push({ frame, reason });
        if (!threwOnce) {
          threwOnce = true;
          throw new Error('advisory listener failure');
        }
      }, { mode: 'sync_only' });

      // Reference-counted: only the 1st watcher sends watch_surface.
      expect(watchSpy).toHaveBeenCalledTimes(1);
      expect(unwatchSpy).toHaveBeenCalledTimes(0);

      // Allow watch_surface RPC to settle on the daemon before triggering ?2026h..?2026l.
      await delay(40);
      await service.input(terminal.id, 'tester', lease.epoch, 's');

      await vi.waitFor(() => {
        expect(seen1.some(item => item.frame.grid.plainText().includes('SYNC-FRAME-ALPHA'))).toBe(true);
        expect(seen2.some(item => item.frame.grid.plainText().includes('SYNC-FRAME-ALPHA'))).toBe(true);
      }, { timeout: 5_000 });

      const pushed = seen1.find(item => item.frame.grid.plainText().includes('SYNC-FRAME-ALPHA'))!;
      expect(pushed.reason).toBe('sync_frame');
      expect(pushed.frame.grid.plainText()).toContain('SECOND-LINE');

      // SurfaceFrameCache should be warmed by the pushed frame (returns exact pushed frame without refetch).
      const fromCache = await service.surfaceFrame(terminal.id);
      expect(fromCache).toBe(pushed.frame);

      // Unsubscribing 1 of 2 listeners keeps watch_surface active.
      unwatch1();
      expect(unwatchSpy).toHaveBeenCalledTimes(0);

      await service.input(terminal.id, 'tester', lease.epoch, 't');
      await vi.waitFor(() => {
        expect(seen2.some(item => item.frame.grid.plainText().includes('SYNC-FRAME-BETA'))).toBe(true);
      }, { timeout: 5_000 });
      expect(seen1.some(item => item.frame.grid.plainText().includes('SYNC-FRAME-BETA'))).toBe(false);

      // Unsubscribing the last listener triggers unwatch_surface.
      unwatch2();
      expect(unwatchSpy).toHaveBeenCalledTimes(1);

      await delay(40);
      await service.input(terminal.id, 'tester', lease.epoch, 'q');
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('SYNC-FRAME-GAMMA');
      }, { timeout: 5_000 });
      expect(seen2.some(item => item.frame.grid.plainText().includes('SYNC-FRAME-GAMMA'))).toBe(false);
    } finally {
      watchSpy.mockRestore();
      unwatchSpy.mockRestore();
      await cleanup();
    }
  }, 15_000);

  it('delivers zero-copy binary snapshots/output, honors maxScrollbackRows, and drains sync_paced streams', async () => {
    const script = [
      'process.stdin.setRawMode(true);',
      'process.stdin.on("data", b => {',
      '  if (b.toString() === "b") {',
      '    let out = "\\x1b[?2026hBURST-START\\r\\n";',
      '    for (let i = 1; i <= 20; i++) out += `BURST-LINE-${i}\\r\\n`;',
      '    out += "BURST-END\\r\\n\\x1b[?2026l";',
      '    process.stdout.write(out);',
      '  }',
      '});',
      'let init = "";',
      'for (let i = 1; i <= 250; i++) init += `HIST-${String(i).padStart(3, "0")} padding-payload-to-grow-seed\\r\\n`;',
      'init += "HIST-READY\\r\\n";',
      'process.stdout.write(init);',
    ].join(' ');

    const { service, terminal, cleanup } = await createMuxFixture(script, 60, 6);
    try {
      const lease = await service.claim(terminal.id, 'tester');
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('HIST-READY');
      }, { timeout: 5_000 });

      // 1. Viewer with small maxScrollbackRows + sync_paced + binary fast path.
      const smallMessages: TerminalServerMessage[] = [];
      const smallSnapshots: Uint8Array[] = [];
      const smallOutputs: Uint8Array[] = [];
      const unsubSmall = service.subscribe(terminal.id, msg => {
        smallMessages.push(msg);
      }, {
        protocol: 5,
        streamMode: 'sync_paced',
        paceMs: 16,
        maxScrollbackRows: 50,
        sendBinarySnapshot: (_seq, _cols, _rows, _streamId, bytes) => { smallSnapshots.push(Buffer.from(bytes)); },
        sendBinaryOutput: (_seq, _streamId, bytes) => { smallOutputs.push(Buffer.from(bytes)); },
      });

      await vi.waitFor(() => {
        expect(smallSnapshots.length).toBeGreaterThanOrEqual(1);
      }, { timeout: 5_000 });

      const smallSeed = Buffer.concat(smallSnapshots);
      const smallSeedText = smallSeed.toString('utf8');
      expect(smallSeedText).toContain('HIST-READY');
      expect(smallSeedText).toContain('HIST-250');
      expect(smallSeedText).not.toContain('HIST-001');
      // Zero-copy fast path must bypass JSON snapshot/output delivery.
      expect(smallMessages.some(m => m.type === 'snapshot' || m.type === 'output')).toBe(false);

      // Verify sync_paced delivers live output cleanly over sendBinaryOutput.
      await service.input(terminal.id, 'tester', lease.epoch, 'b');
      await vi.waitFor(() => {
        const combined = Buffer.concat(smallOutputs).toString('utf8');
        expect(combined).toContain('BURST-START');
        expect(combined).toContain('BURST-END');
      }, { timeout: 5_000 });
      expect(smallMessages.some(m => m.type === 'output')).toBe(false);
      unsubSmall();

      // 2. Viewer with default full scrollback should receive significantly larger binary seed including HIST-001.
      const fullSnapshots: Uint8Array[] = [];
      const unsubFull = service.subscribe(terminal.id, () => undefined, {
        protocol: 5,
        sendBinarySnapshot: (_seq, _cols, _rows, _streamId, bytes) => { fullSnapshots.push(Buffer.from(bytes)); },
        sendBinaryOutput: () => undefined,
      });

      await vi.waitFor(() => {
        expect(fullSnapshots.length).toBeGreaterThanOrEqual(1);
      }, { timeout: 5_000 });

      const fullSeed = Buffer.concat(fullSnapshots);
      expect(fullSeed.toString('utf8')).toContain('HIST-001');
      expect(fullSeed.byteLength).toBeGreaterThan(smallSeed.byteLength * 2);
      unsubFull();
    } finally {
      await cleanup();
    }
  }, 15_000);

  it('paginates scrollback via readScrollbackRange and searches full history via search', async () => {
    const script = [
      'let out = "";',
      'for (let i = 1; i <= 80; i++) {',
      '  if (i === 5 || i === 40 || i === 79) out += `ROW-${String(i).padStart(3, "0")} NEEDLE-ALPHA-TAG\\r\\n`;',
      '  else out += `ROW-${String(i).padStart(3, "0")} regular-history-line\\r\\n`;',
      '}',
      'out += "SEARCH-READY\\r\\n";',
      'process.stdout.write(out);',
      'setInterval(() => {}, 1000);',
    ].join(' ');

    const { service, terminal, cleanup } = await createMuxFixture(script, 60, 6);
    try {
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('SEARCH-READY');
      }, { timeout: 5_000 });

      // Paginated scrollback: first page contains ROW-005, second page contains ROW-040.
      const page1 = await service.readScrollbackRange(terminal.id, {
        startRow: 0,
        rowCount: 20,
        mode: 'plain',
        trim: true,
      });
      expect(page1.screen).toBe('primary');
      expect(page1.startRow).toBe(0);
      expect(page1.returnedRows).toBe(20);
      expect(page1.totalScrollbackRows).toBeGreaterThanOrEqual(60);
      expect(page1.data).toContain('ROW-005 NEEDLE-ALPHA-TAG');
      expect(page1.data).not.toContain('ROW-040 NEEDLE-ALPHA-TAG');

      const page2 = await service.readScrollbackRange(terminal.id, {
        startRow: 20,
        rowCount: 25,
        mode: 'plain',
        trim: true,
      });
      expect(page2.startRow).toBe(20);
      expect(page2.returnedRows).toBe(25);
      expect(page2.data).toContain('ROW-040 NEEDLE-ALPHA-TAG');
      expect(page2.data).not.toContain('ROW-005 NEEDLE-ALPHA-TAG');

      // Zero-row probe still reports totalScrollbackRows cleanly.
      const countOnly = await service.readScrollbackRange(terminal.id, {
        startRow: 0,
        rowCount: 0,
        mode: 'plain',
      });
      expect(countOnly.returnedRows).toBe(0);
      expect(countOnly.totalScrollbackRows).toBe(page1.totalScrollbackRows);

      // Native full-history search finds all 3 needles across scrollback and viewport.
      const allMatches = await service.search(terminal.id, 'NEEDLE-ALPHA-TAG');
      expect(allMatches.needle).toBe('NEEDLE-ALPHA-TAG');
      expect(allMatches.activeScreen).toBe('primary');
      expect(allMatches.totalMatches).toBe(3);
      expect(allMatches.truncated).toBe(false);
      expect(allMatches.matches).toHaveLength(3);

      // Respects maxMatches truncation.
      const capped = await service.search(terminal.id, 'NEEDLE-ALPHA-TAG', 2);
      expect(capped.matches).toHaveLength(2);
      expect(capped.truncated).toBe(true);

      // Rejects invalid search queries cleanly.
      await expect(service.search(terminal.id, '')).rejects.toMatchObject({
        code: 'INVALID_SEARCH_QUERY',
        statusCode: 400,
      });
      await expect(service.search(terminal.id, 'a'.repeat(513))).rejects.toMatchObject({
        code: 'INVALID_SEARCH_QUERY',
        statusCode: 400,
      });
    } finally {
      await cleanup();
    }
  }, 15_000);

  it('keeps binary fast path UTF-8 aligned with UTF-16 unacked accounting across multibyte CJK/box-drawing/emoji bursts', async () => {
    const sample = '中文测试┌─┐│─┘😀';
    const script = [
      'process.stdin.setRawMode(true);',
      'const payload = Buffer.from(' + JSON.stringify(`${sample}\r\n`.repeat(12)) + ', "utf8");',
      'process.stdin.on("data", async b => {',
      '  if (b.toString() === "m") {',
      '    for (let i = 0; i < payload.length; i += 2) {',
      '      process.stdout.write(payload.subarray(i, i + 2));',
      '      if (i % 6 === 0) await new Promise(r => setTimeout(r, 1));',
      '    }',
      '    process.stdout.write("MB-DONE\\r\\n");',
      '  }',
      '});',
      'process.stdout.write("mb-ready\\r\\n");',
    ].join('\n');

    const { service, terminal, cleanup } = await createMuxFixture(script, 60, 8);
    try {
      const lease = await service.claim(terminal.id, 'tester');
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('mb-ready');
      }, { timeout: 5_000 });

      const snapshots: Uint8Array[] = [];
      const decodedChunks: string[] = [];
      const strictDecoder = new TextDecoder('utf-8', { fatal: true });
      let sub!: ReturnType<TerminalService['subscribe']>;
      sub = service.subscribe(terminal.id, () => undefined, {
        protocol: 5,
        sendBinarySnapshot: (_seq, _cols, _rows, _streamId, bytes) => {
          snapshots.push(Buffer.from(bytes));
          const text = new TextDecoder('utf-8').decode(bytes);
          sub.ack(text.length);
        },
        sendBinaryOutput: (_seq, _streamId, bytes) => {
          // Each binary WS output frame must decode cleanly on its own with zero U+FFFD replacement.
          const text = strictDecoder.decode(bytes);
          expect(text).not.toContain('\uFFFD');
          decodedChunks.push(text);
          // Client acks UTF-16 code unit count (`text.length`), matching server accounting.
          sub.ack(text.length);
        },
      });

      await vi.waitFor(() => expect(snapshots).toHaveLength(1), { timeout: 5_000 });
      await service.input(terminal.id, 'tester', lease.epoch, 'm');

      await vi.waitFor(() => {
        expect(decodedChunks.join('')).toContain('MB-DONE');
      }, { timeout: 5_000 });

      const combined = decodedChunks.join('');
      expect(combined).toContain(sample);
      expect(combined).not.toContain('\uFFFD');
      expect(snapshots).toHaveLength(1);
      // Verify viewer unacked debt settled back to 0 (no UTF-8 byte vs UTF-16 unit leak).
      const viewers = [...((service as unknown as { listeners: Map<string, Set<{ unacked: number }>> }).listeners.get(terminal.id) ?? [])];
      expect(viewers).toHaveLength(1);
      expect(viewers[0]!.unacked).toBe(0);
      sub();
    } finally {
      await cleanup();
    }
  }, 15_000);

  it('serves watchSurface pushed frames from hot cache when muxSubscribed is false and keeps frameId strictly monotonic across pull/push', async () => {
    const script = [
      'process.stdin.setRawMode(true);',
      'process.stdin.on("data", b => {',
      '  if (b.toString() === "p") process.stdout.write("\\x1b[?2026h\\x1b[2J\\x1b[HPUSHED-UNSUB-FRAME\\x1b[?2026l");',
      '});',
      'process.stdout.write("unsub-ready\\r\\n");',
    ].join(' ');

    const { service, terminal, cleanup } = await createMuxFixture(script, 40, 6);
    try {
      const lease = await service.claim(terminal.id, 'tester');
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('unsub-ready');
      }, { timeout: 5_000 });

      // Attach and immediately detach a viewer to trigger `maybePauseMuxOutput` (`muxSubscribed === false`).
      const unsub = service.subscribe(terminal.id, () => undefined, { protocol: 5 });
      await delay(30);
      unsub();
      await delay(30);

      const rt = (service as unknown as { runtime: Map<string, { muxSubscribed?: boolean }> }).runtime.get(terminal.id);
      expect(rt?.muxSubscribed).toBe(false);

      const pullBefore = (await service.surfaceFrame(terminal.id, { fresh: true }))!;
      const received: TerminalSurfaceFrame[] = [];
      const sharedListener = (frame: TerminalSurfaceFrame) => { received.push(frame); };
      // Register the exact same function reference twice; unsubscribing one must keep the second active.
      const unwatchA = service.watchSurface(terminal.id, sharedListener, { mode: 'sync_only' });
      const unwatchB = service.watchSurface(terminal.id, sharedListener, { mode: 'sync_only' });
      unwatchA();

      await delay(40);
      await service.input(terminal.id, 'tester', lease.epoch, 'p');

      await vi.waitFor(() => {
        expect(received.some(f => f.grid.plainText().includes('PUSHED-UNSUB-FRAME'))).toBe(true);
      }, { timeout: 5_000 });

      const pushed = received.find(f => f.grid.plainText().includes('PUSHED-UNSUB-FRAME'))!;
      expect(pushed.frameId).toBeGreaterThan(pullBefore.frameId);

      // Hot cache hit even though `muxSubscribed === false`.
      const cached = await service.surfaceFrame(terminal.id, { fresh: false });
      expect(cached).toBe(pushed);

      // Next pull capture must allocate a strictly greater frameId from the single shared counter.
      const pullAfter = (await service.surfaceFrame(terminal.id, { fresh: true }))!;
      expect(pullAfter.frameId).toBeGreaterThan(pushed.frameId);

      unwatchB();
    } finally {
      await cleanup();
    }
  }, 15_000);

  it('syncs OSC 9;4 progress lifecycle (set, error, indeterminate, remove) to WS state, get(), and listSnapshot()', async () => {
    const script = [
      'process.stdin.setRawMode(true);',
      'process.stdin.on("data", b => {',
      '  const s = b.toString();',
      '  if (s === "1") process.stdout.write("\\x1b]9;4;1;42\\x07");',
      '  if (s === "2") process.stdout.write("\\x1b]9;4;2;80\\x07");',
      '  if (s === "3") process.stdout.write("\\x1b]9;4;3\\x07");',
      '  if (s === "4") process.stdout.write("\\x1b]9;4;0\\x07");',
      '});',
      'process.stdout.write("prog-ready\\r\\n");',
    ].join(' ');

    const { service, terminal, cleanup } = await createMuxFixture(script, 60, 8);
    try {
      const lease = await service.claim(terminal.id, 'tester');
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('prog-ready');
      }, { timeout: 5_000 });

      const messages: TerminalServerMessage[] = [];
      const snapshots: Uint8Array[] = [];
      const unsub = service.subscribe(terminal.id, msg => { messages.push(msg); }, {
        protocol: 5,
        sendBinarySnapshot: (_seq, _cols, _rows, _streamId, bytes) => { snapshots.push(Buffer.from(bytes)); },
        sendBinaryOutput: () => undefined,
      });
      await vi.waitFor(() => expect(snapshots.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });

      const lastState = () => messages.filter(m => m.type === 'state').at(-1);

      // 1. set 42
      await service.input(terminal.id, 'tester', lease.epoch, '1');
      await vi.waitFor(() => {
        const st = lastState();
        expect(st?.type === 'state' && st.terminal.progress?.state === 'set' && st.terminal.progress?.value === 42).toBe(true);
      }, { timeout: 5_000 });
      expect((await service.get(terminal.id)).progress).toEqual({ state: 'set', value: 42 });
      expect(service.listSnapshot().find(t => t.id === terminal.id)?.progress).toEqual({ state: 'set', value: 42 });

      // 2. error 80
      await service.input(terminal.id, 'tester', lease.epoch, '2');
      await vi.waitFor(() => {
        const st = lastState();
        expect(st?.type === 'state' && st.terminal.progress?.state === 'error' && st.terminal.progress?.value === 80).toBe(true);
      }, { timeout: 5_000 });
      expect((await service.get(terminal.id)).progress).toEqual({ state: 'error', value: 80 });
      expect(service.listSnapshot().find(t => t.id === terminal.id)?.progress).toEqual({ state: 'error', value: 80 });

      // 3. indeterminate
      await service.input(terminal.id, 'tester', lease.epoch, '3');
      await vi.waitFor(() => {
        const st = lastState();
        expect(st?.type === 'state' && st.terminal.progress?.state === 'indeterminate' && st.terminal.progress?.value === undefined).toBe(true);
      }, { timeout: 5_000 });
      expect((await service.get(terminal.id)).progress).toEqual({ state: 'indeterminate' });
      expect(service.listSnapshot().find(t => t.id === terminal.id)?.progress).toEqual({ state: 'indeterminate' });

      // 4. remove
      await service.input(terminal.id, 'tester', lease.epoch, '4');
      await vi.waitFor(() => {
        const st = lastState();
        expect(st?.type === 'state' && st.terminal.progress === undefined).toBe(true);
      }, { timeout: 5_000 });
      expect((await service.get(terminal.id)).progress).toBeUndefined();
      expect(service.listSnapshot().find(t => t.id === terminal.id)?.progress).toBeUndefined();

      unsub();
    } finally {
      await cleanup();
    }
  }, 15_000);

  it('surfaces real PTY stty -echo passwordInput across WS state, get(), and surfaceFrame, and clears on stty echo', async () => {
    const shellScript = [
      'stty echo icanon',
      'printf "PW_INIT\\r\\n"',
      'read _step1',
      'stty -echo icanon',
      'printf "PW_ON\\r\\n"',
      'read _step2',
      'stty echo icanon',
      'printf "PW_OFF\\r\\n"',
      'read _step3',
    ].join('\n');

    const { service, terminal, cleanup } = await createMuxFixture('', 80, 12, {
      command: '/bin/sh',
      args: ['-c', shellScript],
    });
    try {
      const lease = await service.claim(terminal.id, 'tester');
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('PW_INIT');
      }, { timeout: 5_000 });

      const messages: TerminalServerMessage[] = [];
      const snapshots: Uint8Array[] = [];
      const unsub = service.subscribe(terminal.id, msg => { messages.push(msg); }, {
        protocol: 5,
        sendBinarySnapshot: (_seq, _cols, _rows, _streamId, bytes) => { snapshots.push(Buffer.from(bytes)); },
        sendBinaryOutput: () => undefined,
      });
      await vi.waitFor(() => expect(snapshots.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });

      expect((await service.get(terminal.id)).passwordInput).toBeUndefined();
      expect((await service.surfaceFrame(terminal.id, { fresh: true }))?.passwordInput).toBe(false);

      // Transition into ICANON && !ECHO (`stty -echo`)
      await service.input(terminal.id, 'tester', lease.epoch, '\n');
      await vi.waitFor(() => {
        const latest = messages.filter(m => m.type === 'state').at(-1);
        expect(latest?.type === 'state' && latest.terminal.passwordInput === true).toBe(true);
      }, { timeout: 5_000 });
      expect((await service.get(terminal.id)).passwordInput).toBe(true);
      expect(service.listSnapshot().find(t => t.id === terminal.id)?.passwordInput).toBe(true);
      expect((await service.surfaceFrame(terminal.id, { fresh: true }))?.passwordInput).toBe(true);

      // Transition back to ECHO (`stty echo`)
      await service.input(terminal.id, 'tester', lease.epoch, '\n');
      await vi.waitFor(() => {
        const latest = messages.filter(m => m.type === 'state').at(-1);
        expect(latest?.type === 'state' && latest.terminal.passwordInput === undefined).toBe(true);
      }, { timeout: 5_000 });
      expect((await service.get(terminal.id)).passwordInput).toBeUndefined();
      expect(service.listSnapshot().find(t => t.id === terminal.id)?.passwordInput).toBeUndefined();
      expect((await service.surfaceFrame(terminal.id, { fresh: true }))?.passwordInput).toBe(false);

      unsub();
    } finally {
      await cleanup();
    }
  }, 15_000);

  it('streams OSC 133 commandBlock updates, surfaces lastExitCode, serves GET /api/terminals/:id/commands, and forwards OSC 52 clipboard without notifications', async () => {
    const clipText = 'hello-clipboard-你好';
    const clipB64 = Buffer.from(clipText, 'utf8').toString('base64');
    const script = [
      'process.stdin.setRawMode(true);',
      'process.stdin.on("data", b => {',
      '  const s = b.toString();',
      '  if (s === "c") {',
      '    process.stdout.write("\\x1b]7;file://localhost/tmp/mux-cmd-demo\\x07");',
      '    process.stdout.write("\\x1b]133;A\\x07$ \\x1b]133;B\\x07echo ok\\x1b]133;C\\x07ok\\r\\n\\x1b]133;D;0\\x07");',
      '    process.stdout.write("\\x1b]133;A\\x07$ \\x1b]133;B\\x07failcmd\\x1b]133;C\\x07err\\r\\n\\x1b]133;D;7\\x07");',
      '  }',
      '  if (s === "k") {',
      `    process.stdout.write("\\x1b]52;c;${clipB64}\\x07");`,
      '    process.stdout.write("\\x1b]777;notify;BuildDone;All green\\x07");',
      '    process.stdout.write("\\x1b]9;QuickAlert\\x07\\x07");',
      '  }',
      '});',
      'process.stdout.write("events-ready\\r\\n");',
    ].join(' ');

    const { store, service, terminal, cleanup } = await createMuxFixture(script, 80, 12);
    const app = Fastify();
    await app.register(websocket);
    app.setErrorHandler((error, _req, reply) => {
      if (error instanceof AppError) {
        return reply.code(error.statusCode).send({ code: error.code, message: error.message });
      }
      throw error;
    });
    registerTerminalRoutes(app, {
      store,
      auth: {} as RouteDeps['auth'],
      terminal: service,
      nativeBackends: {} as RouteDeps['nativeBackends'],
      dispatch: {} as RouteDeps['dispatch'],
    } as RouteDeps);
    await app.ready();

    try {
      const lease = await service.claim(terminal.id, 'tester');
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('events-ready');
      }, { timeout: 5_000 });

      const messages: TerminalServerMessage[] = [];
      const snapshots: Uint8Array[] = [];
      const unsub = service.subscribe(terminal.id, msg => { messages.push(msg); }, {
        protocol: 5,
        sendBinarySnapshot: (_seq, _cols, _rows, _streamId, bytes) => { snapshots.push(Buffer.from(bytes)); },
        sendBinaryOutput: () => undefined,
      });
      await vi.waitFor(() => expect(snapshots.length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });

      // 1. OSC 133 command blocks + lastExitCode + GET /api/terminals/:id/commands
      await service.input(terminal.id, 'tester', lease.epoch, 'c');
      await vi.waitFor(() => {
        const blocks = messages.filter((m): m is Extract<TerminalServerMessage, { type: 'commandBlock' }> => m.type === 'commandBlock');
        expect(blocks.some(m => m.block.status === 'completed' && m.block.exitCode === 0)).toBe(true);
        expect(blocks.some(m => m.block.status === 'failed' && m.block.exitCode === 7)).toBe(true);
      }, { timeout: 5_000 });

      await vi.waitFor(() => {
        const latest = messages.filter(m => m.type === 'state').at(-1);
        expect(latest?.type === 'state' && latest.terminal.lastExitCode === 7).toBe(true);
      }, { timeout: 5_000 });
      expect((await service.get(terminal.id)).lastExitCode).toBe(7);
      expect(service.listSnapshot().find(t => t.id === terminal.id)?.lastExitCode).toBe(7);

      const res = await app.inject({ method: 'GET', url: `/api/terminals/${terminal.id}/commands?limit=16` });
      expect(res.statusCode).toBe(200);
      const body = res.json() as { blocks: Array<{ status: string; exitCode?: number; cwd: string }> };
      expect(body.blocks).toHaveLength(2);
      expect(body.blocks[0]).toMatchObject({ status: 'completed', exitCode: 0, cwd: '/tmp/mux-cmd-demo' });
      expect(body.blocks[1]).toMatchObject({ status: 'failed', exitCode: 7 });

      // 2. OSC 52 clipboard_write + zero-disturbance (notifications & bell are never forwarded)
      await service.input(terminal.id, 'tester', lease.epoch, 'k');
      await vi.waitFor(() => {
        expect(messages.some(m => m.type === 'clipboard' && m.text === clipText)).toBe(true);
      }, { timeout: 5_000 });

      const clipMsg = messages.find((m): m is Extract<TerminalServerMessage, { type: 'clipboard' }> => m.type === 'clipboard' && m.text === clipText)!;
      expect(clipMsg).toEqual({
        type: 'clipboard',
        location: 'standard',
        mime: 'text/plain',
        text: clipText,
        byteLen: Buffer.byteLength(clipText, 'utf8'),
      });

      // Ensure no notification or bell events are ever forwarded over WS.
      await delay(50);
      expect(messages.some(m => (m as { type: string }).type === 'notification' || (m as { type: string }).type === 'bell')).toBe(false);

      unsub();
    } finally {
      await app.close();
      await cleanup();
    }
  }, 15_000);
  it('exposes SurfaceFrame v2 modes/surfaceEpoch/rowId and drives SurfaceSession + stageAndSubmitComposer end-to-end', async () => {
    const script = [
      'process.stdin.setRawMode(true);',
      'let draft = "";',
      'let submitted = false;',
      'let inPaste = false;',
      'let buf = "";',
      'const draw = () => {',
      '  process.stdout.write("\\x1b[?2026h\\x1b[H\\x1b[2J");',
      '  process.stdout.write(submitted ? "BUSY\\r\\n" : "IDLE\\r\\n");',
      '  process.stdout.write("────────────────────\\r\\n");',
      '  process.stdout.write("❯ " + draft + "\\r\\n");',
      '  process.stdout.write("────────────────────");',
      '  process.stdout.write(`\\x1b[3;${3 + draft.length}H\\x1b[?2026l`);',
      '};',
      'process.stdin.on("data", chunk => {',
      '  buf += chunk.toString("utf8");',
      '  while (buf.length) {',
      '    if (buf.startsWith("\\x1b[200~")) { inPaste = true; buf = buf.slice(6); continue; }',
      '    if (buf.startsWith("\\x1b[201~")) { inPaste = false; buf = buf.slice(6); draw(); continue; }',
      '    if (!inPaste && buf.startsWith("B")) { process.stdout.write("\\x1b[?2004h"); buf = buf.slice(1); draw(); continue; }',
      '    if (!inPaste && (buf[0] === "\\r" || buf[0] === "\\n")) { submitted = true; draft = ""; buf = buf.slice(1); draw(); continue; }',
      '    draft += buf[0]; buf = buf.slice(1);',
      '  }',
      '  if (!inPaste) draw();',
      '});',
      'draw();',
    ].join(' ');

    const miniProfile: TuiSurfaceProfile = {
      supportedBuffers: ['normal'],
      locateComposer(grid) {
        const rule = '────────────────────';
        const top = Array.from({ length: grid.rows }, (_, y) => y).find(y => grid.rowText(y) === rule);
        if (top === undefined || grid.rowText(top + 2) !== rule || grid.cell(0, top + 1)?.char !== '❯') return undefined;
        return {
          top, bottom: top + 3, left: 0, right: grid.cols,
          input: { top: top + 1, bottom: top + 2, left: 2, right: grid.cols },
          hint: { x: 2, y: top + 1 },
        };
      },
      locateStatus: (grid, composer) => composer.top > 0 ? { left: 0, right: grid.cols, top: 0, bottom: composer.top } : undefined,
      foreground: (grid, { status }) => (status && grid.rowText(0)?.trim() === 'BUSY') ? 'busy' : 'ready',
      background: () => 'none',
    };

    const { service, terminal, cleanup } = await createMuxFixture(script, 40, 8);
    const session = new SurfaceSession(service, miniProfile);
    try {
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('IDLE');
        expect(frame?.modes?.bracketedPaste).toBe(false);
        expect(typeof frame?.surfaceEpoch).toBe('number');
        expect(frame?.grid.row(0)?.rowId).toBeTruthy();
      }, { timeout: 5_000 });

      // 1. requireBracketedPaste refuses before ?2004h is enabled, without calling commitFence.
      let fenced = 0;
      const blocked = await service.withInteraction(terminal.id, async control => {
        const live = await service.get(terminal.id);
        return stageAndSubmitComposer({
          control,
          read: expectedOwnedText => session.read(live, { control, expectedOwnedText }),
          text: 'hello-surface',
          requireBracketedPaste: true,
          commitFence: async () => { fenced += 1; },
          submit: { mode: 'single' },
        });
      });
      expect(blocked.status).toBe('blocked');
      if (blocked.status === 'blocked') expect(blocked.reason).toBe('bracketed_paste_disabled');
      expect(fenced).toBe(0);

      // 1b. Direct host-side atomic paste guard throws PASTE_MODE_INACTIVE even when bypassing TS precheck.
      await expect(service.withInteraction(terminal.id, control =>
        control.paste('should-not-write', false, { requireBracketedPaste: true }),
      )).rejects.toMatchObject({ code: 'PASTE_MODE_INACTIVE' });

      // 1c. Multi-watcher option aggregation merges strongest watch options and restores on unsubscribe.
      const watchSpy = vi.spyOn(MuxHost.prototype, 'watchSurface');
      try {
        const unwatchBg = service.watchSurface(terminal.id, () => undefined, {
          mode: 'sync_or_quiet', quietMs: 80, maxIntervalMs: 300, deltaOnly: true, watchRowsFromBottom: 4,
        });
        const unwatchFast = service.watchSurface(terminal.id, () => undefined, {
          mode: 'sync_or_quiet', quietMs: 25, maxIntervalMs: 60, deltaOnly: true,
        });
        expect(watchSpy).toHaveBeenCalledTimes(2);
        expect(watchSpy.mock.calls[1]?.[1]).toEqual({
          mode: 'sync_or_quiet', quietMs: 25, maxIntervalMs: 60, deltaOnly: true,
        });
        unwatchFast();
        expect(watchSpy).toHaveBeenCalledTimes(3);
        expect(watchSpy.mock.calls[2]?.[1]).toEqual({
          mode: 'sync_or_quiet', quietMs: 80, maxIntervalMs: 300, deltaOnly: true, watchRowsFromBottom: 4,
        });
        unwatchBg();
      } finally {
        watchSpy.mockRestore();
      }

      // 2. Enable ?2004h, then execute event-driven stageAndSubmitComposer end-to-end.
      await service.sendKeys(terminal.id, ['B']);
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.modes?.bracketedPaste).toBe(true);
      }, { timeout: 5_000 });

      const submitted = await service.withInteraction(terminal.id, async control => {
        const live = await service.get(terminal.id);
        return stageAndSubmitComposer({
          control,
          read: expectedOwnedText => session.read(live, { control, expectedOwnedText }),
          text: 'hello-surface',
          wake: session.createWake(terminal.id, { mode: 'sync_or_quiet', quietMs: 25, maxIntervalMs: 80, deltaOnly: true }),
          requireBracketedPaste: true,
          commitFence: async () => { fenced += 1; },
          submit: {
            mode: 'single',
            confirmTimeoutMs: 3_000,
            isTaken: (_frame, reading) => reading.foreground === 'busy',
          },
        });
      });
      expect(fenced).toBe(1);
      expect(submitted.status).toBe('submitted');
      if (submitted.status === 'submitted') {
        expect(submitted.enterCount).toBe(1);
        expect(submitted.reading.foreground).toBe('busy');
      }
    } finally {
      session.dispose();
      await cleanup();
    }
  }, 15_000);

  it('replays a SurfaceTrace deterministically via headless riffet-mux replay --at-actions into SurfaceTracker', () => {
    const dir = mkdtempSync(join(tmpdir(), 'riffet-surface-replay-'));
    try {
      const tracePath = join(dir, 'sample.trace.jsonl');
      const trace = formatSurfaceTrace(
        { version: 2, width: 30, height: 6 },
        [
          [0.01, 'o', '\x1b[?2004hIDLE\r\n────────────────────\r\n❯ \r\n────────────────────\x1b[3;3H'],
          [0.05, 'p', JSON.stringify({ bytes: 5, lines: 1, bracketed: true })],
          [0.06, 'o', '\x1b[3;3Hhello\x1b[3;8H'],
          [0.10, 'k', JSON.stringify(['Enter'])],
          [0.12, 'o', '\x1b[1;1HBUSY\x1b[3;3H     \x1b[3;3H'],
        ],
      );
      writeFileSync(tracePath, trace, 'utf8');

      const bin = muxExecutable()!;
      const run1 = execFileSync(bin, ['replay', '--trace', tracePath, '--at-actions'], { encoding: 'utf8' });
      const run2 = execFileSync(bin, ['replay', '--trace', tracePath, '--at-actions'], { encoding: 'utf8' });
      expect(run1).toBe(run2);

      const records = run1.trim().split('\n').map(line => JSON.parse(line) as { event: string; frame: MuxSurfaceFramePayload });
      expect(records.map(r => r.event)).toEqual(['p', 'k', 'end']);

      let frameId = 0;
      const frames = records.map(r => buildMuxSurfaceFrame('trace-term', 1, r.frame, () => ++frameId)!.frame);
      const profile: TuiSurfaceProfile = {
        supportedBuffers: ['normal'],
        locateComposer(grid) {
          const rule = '────────────────────';
          const top = Array.from({ length: grid.rows }, (_, y) => y).find(y => grid.rowText(y) === rule);
          if (top === undefined || grid.rowText(top + 2) !== rule) return undefined;
          return {
            top, bottom: top + 3, left: 0, right: grid.cols,
            input: { top: top + 1, bottom: top + 2, left: 2, right: grid.cols },
            hint: { x: 2, y: top + 1 },
          };
        },
        locateStatus: (grid, composer) => ({ left: 0, right: grid.cols, top: 0, bottom: composer.top }),
        foreground: grid => grid.rowText(0)?.trim() === 'BUSY' ? 'busy' : 'ready',
        background: () => 'none',
      };

      const replayed = replaySurfaceFrames(frames, profile, {
        context: (_f, idx) => ({ nativeTurnOpen: false, ...(idx === 1 ? { expectedOwnedText: 'hello' } : {}) }),
      });
      expect(replayed[0]?.reading).toMatchObject({ keyboard: 'main_composer', foreground: 'ready', draft: 'empty' });
      expect(replayed[1]?.reading).toMatchObject({ keyboard: 'main_composer', foreground: 'ready', draft: 'ownedDraft', draftText: 'hello' });
      expect(replayed[2]?.reading).toMatchObject({ keyboard: 'main_composer', foreground: 'busy', draft: 'empty' });
      expect(frames[0]?.modes?.bracketedPaste).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns real TerminalWriteReceipt from control.writePaste and control.writeKeys and forwards top-level write options', async () => {
    const script = [
      'process.stdin.setRawMode(true);',
      'process.stdout.write("\\x1b[?2004hreceipt-ready\\r\\n");',
      'process.stdin.on("data", chunk => {',
      '  process.stdout.write(chunk);',
      '});',
    ].join(' ');

    const { service, terminal, cleanup } = await createMuxFixture(script, 40, 8);
    try {
      let initialFrame!: TerminalSurfaceFrame;
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('receipt-ready');
        expect(frame?.modes?.bracketedPaste).toBe(true);
        initialFrame = frame!;
      }, { timeout: 5_000 });

      const initialEpoch = initialFrame.surfaceEpoch!;
      expect(typeof initialEpoch).toBe('number');

      const socket = muxSocketPath(service.socketDir, terminal.id);
      const hello = await muxRequestOnce<{ capabilities: string[] }>(socket, 'hello', { protocol: 1, role: 'server' });
      const leased = hello.capabilities.includes('input_lease');
      let beforeWriteCount = 0;
      const receipts = await service.withInteraction(terminal.id, async control => {
        const emptyKeys = await control.writeKeys!([]);
        const emptyPaste = await control.writePaste!('', false);
        expect(beforeWriteCount).toBe(0);

        const keys = await control.writeKeys!(['x'], { expectSurfaceEpoch: initialEpoch });
        const pasteOnly = await control.writePaste!('hello-receipt', false, {
          requireBracketedPaste: true,
          expectSurfaceEpoch: initialEpoch,
        });
        if (leased) {
          expect(pasteOnly?.writeComplete).toBe(true);
          await expect(muxRequestOnce(socket, 'send_keys', { keys: ['Enter'] }))
            .rejects.toMatchObject({ code: 'TERMINAL_INTERACTION_BUSY' });
          await expect(control.writeKeys!(['Enter'], { expectOutputRevision: initialFrame.outputRevision! + 999 }))
            .rejects.toMatchObject({ code: 'SURFACE_EPOCH_MISMATCH' });
        }
        const pasteSubmit = await control.writePaste!('submit-me', true, {
          requireBracketedPaste: true,
          expectSurfaceEpoch: initialEpoch,
        });
        return { emptyKeys, emptyPaste, keys, pasteOnly, pasteSubmit };
      }, {
        beforeWrite: () => { beforeWriteCount += 1; },
      });

      if (leased) {
        expect(receipts.pasteSubmit?.writeComplete).toBe(true);
        await expect(muxRequestOnce(socket, 'send_keys', { keys: ['x'] })).resolves.toMatchObject({ bytesWritten: 1 });
      }
      expect(beforeWriteCount).toBe(1);
      expect(receipts.emptyKeys).toBeUndefined();
      expect(receipts.emptyPaste).toBeUndefined();

      expect(receipts.keys).toMatchObject({
        bytesWritten: 1,
        surfaceEpoch: initialEpoch,
      });
      expect(typeof receipts.keys?.outputRevision).toBe('number');

      // Bracketed paste wraps payload with ESC[200~ ... ESC[201~ (12 extra bytes).
      expect(receipts.pasteOnly?.bytesWritten).toBeGreaterThanOrEqual('hello-receipt'.length);
      expect(receipts.pasteOnly?.surfaceEpoch).toBe(initialEpoch);
      expect(receipts.pasteOnly?.outputRevision).toBeGreaterThanOrEqual(receipts.keys!.outputRevision!);

      // When submit=true, writePaste returns the receipt from the trailing Enter write.
      expect(receipts.pasteSubmit).toMatchObject({
        bytesWritten: 1,
        surfaceEpoch: initialEpoch,
      });
      expect(receipts.pasteSubmit?.outputRevision).toBeGreaterThanOrEqual(receipts.pasteOnly!.outputRevision!);

      // Top-level paste / sendKeys forward expectSurfaceEpoch to riffet-mux.
      await expect(service.sendKeys(terminal.id, ['z'], { expectSurfaceEpoch: initialEpoch + 999 }))
        .rejects.toMatchObject({ code: 'SURFACE_EPOCH_MISMATCH' });
      await expect(service.paste(terminal.id, 'nope', false, { requireBracketedPaste: true, expectSurfaceEpoch: initialEpoch + 999 }))
        .rejects.toMatchObject({ code: 'SURFACE_EPOCH_MISMATCH' });
    } finally {
      await cleanup();
    }
  }, 15_000);
});

describe('UTF-8 binary boundary alignment, UTF-16 accounting, and terminal query validation', () => {
  it('splits incomplete trailing UTF-8 sequences in O(1) and counts UTF-16 code units accurately', () => {
    const text = 'Hi中文┌─┐😀!';
    const raw = Buffer.from(text, 'utf8');
    expect(utf8ToUtf16Length(raw)).toBe(text.length);

    // Complete ASCII and multibyte buffers return zero-copy complete with undefined carry.
    expect(splitCompleteUtf8(raw)).toEqual({ complete: raw, carry: undefined });

    // Split inside a 3-byte CJK character ("中" = E4 B8 AD) after 1 and 2 bytes.
    const cjk = Buffer.from('A中', 'utf8'); // [0x41, 0xE4, 0xB8, 0xAD]
    const cut1 = splitCompleteUtf8(cjk.subarray(0, 2));
    expect(cut1.complete.toString('utf8')).toBe('A');
    expect(cut1.carry).toEqual(Buffer.from([0xe4]));
    const cut2 = splitCompleteUtf8(cjk.subarray(0, 3));
    expect(cut2.complete.toString('utf8')).toBe('A');
    expect(cut2.carry).toEqual(Buffer.from([0xe4, 0xb8]));

    // Split inside a 4-byte emoji ("😀" = F0 9F 98 80) after 1, 2, 3 bytes.
    const emoji = Buffer.from('😀', 'utf8');
    for (const k of [1, 2, 3]) {
      const s = splitCompleteUtf8(emoji.subarray(0, k));
      expect(s.complete.length).toBe(0);
      expect(s.carry).toEqual(emoji.subarray(0, k));
    }
    expect(splitCompleteUtf8(emoji)).toEqual({ complete: emoji, carry: undefined });

    // Invalid continuation byte after lead flushes through without stalling.
    const invalid = Buffer.from([0xe4, 0x41]);
    expect(splitCompleteUtf8(invalid)).toEqual({ complete: invalid, carry: undefined });

    // Byte-by-byte streaming reassembly across CJK, box drawing, and 4-byte emoji yields zero U+FFFD.
    const strict = new TextDecoder('utf-8', { fatal: true });
    let carry: Buffer | undefined;
    let totalUnits = 0;
    let out = '';
    for (let i = 0; i < raw.length; i += 1) {
      const piece = carry ? Buffer.concat([carry, raw.subarray(i, i + 1)]) : raw.subarray(i, i + 1);
      const next = splitCompleteUtf8(piece);
      carry = next.carry;
      if (next.complete.length) {
        const decoded = strict.decode(next.complete);
        out += decoded;
        totalUnits += utf8ToUtf16Length(next.complete);
        expect(utf8ToUtf16Length(next.complete)).toBe(decoded.length);
      }
    }
    expect(carry).toBeUndefined();
    expect(out).toBe(text);
    expect(totalUnits).toBe(text.length);
  });

  it('rejects empty, negative, fractional, and unsafe integer query params on /scrollback, /search, and /commands with 400', async () => {
    const app = Fastify();
    await app.register(websocket);
    app.setErrorHandler((error, _req, reply) => {
      if (error instanceof AppError) {
        return reply.code(error.statusCode).send({ code: error.code, message: error.message });
      }
      throw error;
    });

    const readScrollbackRange = vi.fn(async () => ({
      screen: 'primary',
      startRow: 0,
      returnedRows: 0,
      totalScrollbackRows: 0,
      data: '',
    }));
    const search = vi.fn(async () => ({
      needle: 'ok',
      totalMatches: 0,
      activeScreen: 'primary',
      truncated: false,
      matches: [],
    }));
    const commandBlocks = vi.fn(async () => []);

    registerTerminalRoutes(app, {
      store: { terminalsRevision: 1 } as unknown as RouteDeps['store'],
      auth: {} as RouteDeps['auth'],
      terminal: { readScrollbackRange, search, commandBlocks } as unknown as RouteDeps['terminal'],
      nativeBackends: {} as RouteDeps['nativeBackends'],
      dispatch: {} as RouteDeps['dispatch'],
    } as RouteDeps);
    await app.ready();

    try {
      const badScrollbackUrls = [
        '/api/terminals/t1/scrollback?startRow=',
        '/api/terminals/t1/scrollback?startRow=%20%20',
        '/api/terminals/t1/scrollback?startRow=-1',
        '/api/terminals/t1/scrollback?startRow=1.5',
        '/api/terminals/t1/scrollback?startRow=9007199254740992',
        '/api/terminals/t1/scrollback?rowCount=',
        '/api/terminals/t1/scrollback?rowCount=-1',
        '/api/terminals/t1/scrollback?rowCount=abc',
        '/api/terminals/t1/scrollback?rowCount=9007199254740992',
      ];
      for (const url of badScrollbackUrls) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(400);
        expect(res.json(), url).toMatchObject({ code: 'INVALID_TERMINAL_QUERY' });
      }

      const badSearchUrls = [
        '/api/terminals/t1/search?q=hi&maxMatches=',
        '/api/terminals/t1/search?q=hi&maxMatches=%20',
        '/api/terminals/t1/search?q=hi&maxMatches=0',
        '/api/terminals/t1/search?q=hi&maxMatches=-5',
        '/api/terminals/t1/search?q=hi&maxMatches=2.5',
        '/api/terminals/t1/search?q=hi&maxMatches=9007199254740992',
      ];
      for (const url of badSearchUrls) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(400);
        expect(res.json(), url).toMatchObject({ code: 'INVALID_TERMINAL_QUERY' });
      }

      const badCommandUrls = [
        '/api/terminals/t1/commands?limit=',
        '/api/terminals/t1/commands?limit=%20',
        '/api/terminals/t1/commands?limit=0',
        '/api/terminals/t1/commands?limit=-1',
        '/api/terminals/t1/commands?limit=1.5',
        '/api/terminals/t1/commands?limit=abc',
        '/api/terminals/t1/commands?limit=9007199254740992',
      ];
      for (const url of badCommandUrls) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode, url).toBe(400);
        expect(res.json(), url).toMatchObject({ code: 'INVALID_TERMINAL_QUERY' });
      }

      expect(readScrollbackRange).not.toHaveBeenCalled();
      expect(search).not.toHaveBeenCalled();
      expect(commandBlocks).not.toHaveBeenCalled();

      const okScrollback = await app.inject({ method: 'GET', url: '/api/terminals/t1/scrollback?startRow=0&rowCount=0' });
      expect(okScrollback.statusCode).toBe(200);
      expect(readScrollbackRange).toHaveBeenCalledWith('t1', { startRow: 0, rowCount: 0 });

      const okSearch = await app.inject({ method: 'GET', url: '/api/terminals/t1/search?q=ok&maxMatches=10' });
      expect(okSearch.statusCode).toBe(200);
      expect(search).toHaveBeenCalledWith('t1', 'ok', 10);

      const okCommandsDefault = await app.inject({ method: 'GET', url: '/api/terminals/t1/commands' });
      expect(okCommandsDefault.statusCode).toBe(200);
      expect(okCommandsDefault.json()).toEqual({ blocks: [] });
      expect(commandBlocks).toHaveBeenCalledWith('t1', undefined);

      const okCommandsClamped = await app.inject({ method: 'GET', url: '/api/terminals/t1/commands?limit=999' });
      expect(okCommandsClamped.statusCode).toBe(200);
      expect(commandBlocks).toHaveBeenCalledWith('t1', 256);
    } finally {
      await app.close();
    }
  });

  it('preserves overscanBelowRows sorted ascending without leaking into viewportRows or overscanAboveRows', () => {
    const payload: MuxSurfaceFramePayload = {
      paneId: 'mux:overscan-below',
      cols: 20,
      rows: 3,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: true,
      alternateScreen: false,
      paneDead: false,
      overscanAbove: 2,
      overscanBelow: 2,
      rowsData: [
        { text: 'above -1', viewportY: -1, softWrapped: true, rowId: 'a-1' },
        { text: 'below +4', viewportY: 4, softWrapped: true, rowId: 'b-4' },
        { text: 'view 0', viewportY: 0 },
        { text: 'above -2', viewportY: -2, geometryUnknown: true, rowId: 'a-2' },
        { text: 'view 1', viewportY: 1 },
        { text: 'below +3', viewportY: 3, geometryUnknown: true, rowId: 'b-3', dirty: true },
        { text: 'view 2', viewportY: 2 },
      ],
    };

    const partitioned = partitionMuxRows(payload);
    expect(partitioned.viewportRows.map(r => r.text)).toEqual(['view 0', 'view 1', 'view 2']);
    expect(partitioned.overscanAboveRows).toEqual([
      { text: 'above -2', geometryUnknown: true, rowId: 'a-2' },
      { text: 'above -1', softWrapped: true, rowId: 'a-1' },
    ]);
    expect(partitioned.overscanBelowRows).toEqual([
      { text: 'below +3', geometryUnknown: true, rowId: 'b-3', dirty: true },
      { text: 'below +4', softWrapped: true, rowId: 'b-4' },
    ]);

    let frameId = 0;
    const built = buildMuxSurfaceFrame('term-ob', 1, payload, () => ++frameId)!;
    expect(built.raw).toEqual(['view 0', 'view 1', 'view 2']);
    expect(built.frame.grid.rows).toBe(3);
    expect(built.frame.overscanAboveRows).toEqual(partitioned.overscanAboveRows);
    expect(built.frame.overscanBelowRows).toEqual(partitioned.overscanBelowRows);

    const cache = new MuxSurfaceBaselineCache();
    const cached = cache.applyPayload('term-ob', 1, payload, () => ++frameId)!;
    expect(cached.frame.grid.rows).toBe(3);
    expect(cached.frame.overscanAboveRows).toEqual(partitioned.overscanAboveRows);
    expect(cached.frame.overscanBelowRows).toEqual(partitioned.overscanBelowRows);

    const noBelow = buildMuxSurfaceFrame('term-nb', 1, {
      ...payload,
      overscanBelow: 0,
      rowsData: payload.rowsData.filter(r => (r.viewportY ?? 0) < 3),
    }, () => ++frameId)!;
    expect(noBelow.frame.overscanBelowRows).toBeUndefined();
    expect(noBelow.frame.overscanAboveRows).toEqual(partitioned.overscanAboveRows);
  });
});
