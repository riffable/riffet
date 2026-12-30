import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TerminalServerMessage } from '../../../../packages/contracts/src/index.js';
import type { TerminalSurfaceFrame } from '../../../../packages/plugin-api/src/kit/surface-grid.js';
import {
  SurfaceSession,
  formatSurfaceTrace,
  readSurface,
  replaySurfaceFrames,
  stageAndSubmitComposer,
  type TuiSurfaceProfile,
} from '../../../../packages/plugin-api/src/kit/index.js';
import { AppError } from '../errors.js';
import { registerTerminalRoutes } from '../routes/terminals.js';
import type { RouteDeps } from '../routes/deps.js';
import { muxRequestOnce, muxSocketPath } from './mux-client.js';
import { muxExecutable } from './mux-bin.js';
import { MuxHost, buildMuxSurfaceFrame, type MuxSurfaceFramePayload } from './mux-host.js';
import { createMuxFixture, hasMuxBinary } from '../../../../tests/helpers/mux-sota-harness.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.skipIf(!hasMuxBinary)('riffet-mux SOTA end-to-end regressions', () => {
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

  it('keeps DECSET ?1004 focus on agent terminals across viewer blur/release while preserving shell focus-out', async () => {
    const profile: TuiSurfaceProfile = {
      supportedBuffers: ['normal'],
      allowSoftwareCursor: true,
      locateComposer(grid) {
        for (let y = 1; y < grid.rows - 1; y++) {
          if (/^❯/.test(grid.rowText(y) ?? '') && /^─{10,}/.test(grid.rowText(y - 1) ?? '') && /^─{10,}/.test(grid.rowText(y + 1) ?? '')) {
            return { left: 0, right: 40, top: y - 1, bottom: y + 2, input: { left: 2, right: 40, top: y, bottom: y + 1 } };
          }
        }
        return undefined;
      },
      foreground: () => 'ready',
      background: () => 'none',
    };
    const script = [
      'process.stdin.setRawMode(true);',
      'let focused = true, blurs = 0, focuses = 0;',
      'const rule = "─".repeat(40);',
      'const draw = () => {',
      '  const cursor = focused ? "\\x1b[7m \\x1b[0m" : " ";',
      '  process.stdout.write(`\\x1b[2J\\x1b[Hstate=${focused ? "focused" : "blurred"} blurs=${blurs} focuses=${focuses}\\r\\n${rule}\\r\\n❯\\u00a0${cursor}\\r\\n${rule}\\r\\n  auto mode on`);',
      '};',
      'process.stdout.write("\\x1b[?25l\\x1b[?1004h");',
      'draw();',
      'process.stdin.on("data", chunk => {',
      '  const s = chunk.toString("utf8");',
      '  if (s.includes("\\x1b[O")) { focused = false; blurs += 1; draw(); }',
      '  if (s.includes("\\x1b[I")) { focused = true; focuses += 1; draw(); }',
      '});',
    ].join(' ');

    const { dir, store, service, terminal, cleanup } = await createMuxFixture(script, 60, 10);
    try {
      const lease = await service.claim(terminal.id, 'viewer-1');
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(frame?.modes?.focusReporting).toBe(true);
        expect(frame?.cursorVisible).toBe(false);
        expect(readSurface(frame!, profile).keyboard).toBe('main_composer');
      }, { timeout: 5_000 });

      // Viewer blur on an agent terminal must be dropped so software-cursor TUIs stay readable.
      await service.input(terminal.id, 'viewer-1', lease.epoch, '\x1b[O');
      await delay(150);
      const afterDrop = await service.surfaceFrame(terminal.id, { fresh: true });
      expect(afterDrop?.grid.plainText()).toContain('state=focused blurs=0');
      expect(readSurface(afterDrop!, profile).keyboard).toBe('main_composer');

      // Simulate a pane blurred outside TerminalService.input (e.g. legacy client or external mux attach).
      const runtime = (service as unknown as { runtime: Map<string, { mux?: { writeInput(b: Uint8Array): void } }> }).runtime.get(terminal.id);
      runtime?.mux?.writeInput(Buffer.from('\x1b[O', 'utf8'));
      await vi.waitFor(async () => {
        const blurred = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(blurred?.grid.plainText()).toContain('state=blurred blurs=1');
        expect(readSurface(blurred!, profile)).toMatchObject({ keyboard: 'unknown', reason: 'focus_unknown' });
      }, { timeout: 5_000 });

      // Releasing viewer control restores focus-in when ?1004 is active, healing the software cursor.
      await service.release(terminal.id, 'viewer-1', lease.epoch);
      await vi.waitFor(async () => {
        const healed = await service.surfaceFrame(terminal.id, { fresh: true });
        expect(healed?.grid.plainText()).toContain('state=focused blurs=1 focuses=1');
        expect(readSurface(healed!, profile).keyboard).toBe('main_composer');
      }, { timeout: 5_000 });

      // Ordinary shell terminals continue forwarding ?1004 focus-out unchanged.
      const scriptPath = join(dir, 'focus-tui.cjs');
      writeFileSync(scriptPath, script, 'utf8');
      const project = store.listProjects()[0]!;
      const shell = await service.create(project, {
        kind: 'shell',
        cols: 60,
        rows: 10,
        args: ['-c', `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)}`],
        cwd: dir,
      });
      const shellLease = await service.claim(shell.id, 'viewer-shell');
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(shell.id, { fresh: true });
        expect(frame?.modes?.focusReporting).toBe(true);
        expect(frame?.grid.plainText()).toContain('state=focused blurs=0');
      }, { timeout: 5_000 });
      await service.input(shell.id, 'viewer-shell', shellLease.epoch, '\x1b[O');
      await vi.waitFor(async () => {
        const frame = await service.surfaceFrame(shell.id, { fresh: true });
        expect(frame?.grid.plainText()).toContain('state=blurred blurs=1');
      }, { timeout: 5_000 });
    } finally {
      await cleanup();
    }
  }, 15_000);
});
