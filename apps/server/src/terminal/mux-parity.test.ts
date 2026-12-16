import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { muxAvailable, repoRoot, Terminal, Unicode11Addon, assertGridMatchesXtermViewport, allBufferLines, attachHeadlessViewer, writeRawPainterScript, createMuxEnv } from '../../../../tests/helpers/mux-parity-harness.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

function createEnv(prefix: string, options: Parameters<typeof createMuxEnv>[2] = {}) {
  return createMuxEnv(cleanups, prefix, options);
}

describe.skipIf(!muxAvailable)('riffet-mux real-binary E2E parity & screen-reader suite', () => {
  // =========================================================================
  // TEST GROUP 1: Real riffet-mux Cell Grid Parity + Fixtures
  // =========================================================================
  describe('Group 1: real riffet-mux cell-by-cell parity & fixture streams', () => {
    it('1A: riffet-mux cell-by-cell parity across 16/256/RGB colors, styles, CJK, box-drawing, bg erase, >120 scrollback & protocol=5 delta', async () => {
      const cols = 100;
      const rows = 40;

      // Build identical deterministic PTY output stream:
      //  - 130 colored scrollback rows (16-color, 256-color, RGB, CJK)
      //  - Rich visible screen with styles, CJK, box-drawing, whole-row RGB bg erase
      //  - Interactive trigger ('d') appends 12 styled delta rows
      const buildInitialPayload = () => {
        const out: string[] = [];
        for (let i = 1; i <= 130; i += 1) {
          const idx = 16 + (i * 7) % 216;
          const r = (i * 3) % 256;
          const g = (i * 5) % 256;
          const b = (255 - i) % 256;
          out.push(
            `\x1b[3${(i % 7) + 1}mHIST_${String(i).padStart(3, '0')}\x1b[0m ` +
            `\x1b[38;5;${idx}mP256\x1b[0m ` +
            `\x1b[38;2;${r};${g};${b}m中文历史_${i}\x1b[0m\r\n`,
          );
        }
        out.push('\x1b[1;31mBOLD_RED\x1b[0m \x1b[2;37mDIM_WHITE\x1b[0m \x1b[7;36mINV_CYAN\x1b[0m \x1b[4;33mUL_YELLOW\x1b[0m\r\n');
        out.push('\x1b[38;5;208;48;5;236m256_ORANGE_ON_GRAY\x1b[0m \x1b[1;4;38;2;40;210;150;48;2;15;25;35mRGB_COMBO\x1b[0m\r\n');
        out.push('\x1b[38;2;255;180;60m中文宽字符测试｜全角符号（ＡＢＣ１２３）\x1b[0m\r\n');
        out.push('\x1b[38;5;244m┌──────────┬──────────┐\x1b[0m\r\n');
        out.push('\x1b[38;5;244m│\x1b[0m \x1b[38;5;231m❯\x1b[0m \x1b[38;5;214m⏺\x1b[0m \x1b[2m✻\x1b[0m    \x1b[38;5;244m│\x1b[0m \x1b[1;32mOK\x1b[0m       \x1b[38;5;244m│\x1b[0m\r\n');
        out.push('\x1b[38;5;244m└──────────┴──────────┘\x1b[0m\r\n');
        out.push('\x1b[48;2;30;40;50m\x1b[2K\x1b[38;2;230;240;250mFULL_ROW_RGB_BG_ERASE 中文\x1b[0m\r\n');
        // Wide CJK character hitting column cols-1 forces right-edge wrap (SPACER_HEAD).
        out.push('W'.repeat(cols - 1) + '中WRAP_AFTER_CJK\r\n');
        out.push('\x1b[2mDIM_PLACEHOLDER_SAMPLE\x1b[0m\r\n');
        out.push('PARITY_1A_READY');
        return out.join('');
      };

      const buildDeltaPayload = () => {
        const out: string[] = ['\r\n'];
        for (let i = 1; i <= 12; i += 1) {
          out.push(`\x1b[1;38;2;90;180;250mDELTA_${String(i).padStart(2, '0')} 增量中文\x1b[0m \x1b[2m(dim)\x1b[0m \x1b[4m(ul)\x1b[0m\r\n`);
        }
        out.push('\x1b[48;2;30;40;50m\x1b[2KDELTA_BG_ERASE\x1b[0m\r\n');
        out.push('PARITY_1A_DELTA_DONE');
        return out.join('');
      };

      const initialPayload = buildInitialPayload();
      const deltaPayload = buildDeltaPayload();

      const launchMuxHost = async () => {
        const env = createEnv('rmp-1a-mux-');
        const session = env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'codex' });
        const initFile = join(env.dir, 'init.bin');
        const deltaFile = join(env.dir, 'delta.bin');
        writeFileSync(initFile, initialPayload, 'utf8');
        writeFileSync(deltaFile, deltaPayload, 'utf8');
        const script = `
          const fs = require('node:fs');
          const { execFileSync } = require('node:child_process');
          try { execFileSync('/bin/stty', ['raw', '-echo', '-opost'], { stdio: [0, 1, 2] }); } catch {}
          process.stdin.setRawMode(true);
          process.stdin.resume();
          process.stdout.write(fs.readFileSync(${JSON.stringify(initFile)}));
          process.stdin.on('data', chunk => {
            if (chunk.toString('utf8').includes('d')) {
              process.stdout.write(fs.readFileSync(${JSON.stringify(deltaFile)}));
            }
          });
          setInterval(() => {}, 1000);
        `;
        const term = await env.service.create(env.project, {
          kind: 'native',
          sessionId: session.id,
          cols,
          rows,
          launchSpec: { command: process.execPath, args: ['-e', script], cwd: env.dir },
        });
        expect(term.host).toBe('mux');
        await vi.waitFor(
          async () => expect((await env.service.surfaceFrame(term.id, { fresh: true }))?.grid.plainText()).toContain('PARITY_1A_READY'),
          { timeout: 8_000, interval: 25 },
        );
        return { ...env, term };
      };

      const muxEnv = await launchMuxHost();
      const muxFrame = (await muxEnv.service.surfaceFrame(muxEnv.term.id, { fresh: true }))!;
      expect(muxFrame).toBeDefined();

      // Compare riffet-mux cell grid against a reference @xterm/headless fed the exact raw stream.
      const refEmulator = new Terminal({ cols, rows, scrollback: 10_000, allowProposedApi: true });
      refEmulator.loadAddon(new Unicode11Addon());
      refEmulator.unicode.activeVersion = '11';
      cleanups.push(() => { refEmulator.dispose(); });
      await new Promise<void>(done => refEmulator.write(initialPayload, done));
      assertGridMatchesXtermViewport('1A-vs-xterm', muxFrame, refEmulator);

      // Verify whole-line RGB background erase reaches the rightmost column (cols - 1).
      let eraseRow = -1;
      for (let y = 0; y < muxFrame.rows; y += 1) {
        if ((muxFrame.grid.rowText(y) ?? '').includes('FULL_ROW_RGB_BG_ERASE')) {
          eraseRow = y;
          break;
        }
      }
      expect(eraseRow).toBeGreaterThanOrEqual(0);
      expect(muxFrame.grid.cell(cols - 1, eraseRow)?.style.bg).toEqual({ kind: 'rgb', r: 30, g: 40, b: 50 });

      // Subscribe protocol=5 to riffet-mux, seed @xterm/headless, then stream incremental delta!
      const viewer = attachHeadlessViewer(muxEnv.service, muxEnv.term.id, cols, rows, cleanups, 5);
      await viewer.waitSnapshot();
      assertGridMatchesXtermViewport('1A-after-seed', muxFrame, viewer.emulator);

      const lease = await muxEnv.service.claim(muxEnv.term.id, 'viewer-1a', true);
      await muxEnv.service.input(muxEnv.term.id, 'viewer-1a', lease.epoch, 'd');
      await vi.waitFor(
        async () => {
          const f = await muxEnv.service.surfaceFrame(muxEnv.term.id, { fresh: true });
          expect(f?.grid.plainText()).toContain('PARITY_1A_DELTA_DONE');
        },
        { timeout: 5_000, interval: 20 },
      );
      await vi.waitFor(
        () => expect(viewer.messages.some(m => m.type === 'output' && m.data.includes('PARITY_1A_DELTA_DONE'))).toBe(true),
        { timeout: 5_000, interval: 20 },
      );
      await viewer.settled();

      const muxAfterDelta = (await muxEnv.service.surfaceFrame(muxEnv.term.id, { fresh: true }))!;
      assertGridMatchesXtermViewport('1A-after-delta', muxAfterDelta, viewer.emulator);

      // Verify all 130 scrollback lines + 12 delta lines exist in normal buffer with ZERO duplicates & ZERO drops!
      const lines = allBufferLines(viewer.emulator.buffer.normal);
      for (let i = 1; i <= 130; i += 1) {
        const tag = `HIST_${String(i).padStart(3, '0')}`;
        const matches = lines.filter(l => l.startsWith(tag));
        expect(matches.length, `scrollback ${tag} count`).toBe(1);
      }
      for (let i = 1; i <= 12; i += 1) {
        const tag = `DELTA_${String(i).padStart(2, '0')}`;
        const matches = lines.filter(l => l.startsWith(tag));
        expect(matches.length, `delta ${tag} count`).toBe(1);
      }
    }, 30_000);

    it('1B: alt screen (?1049h) mid-stream snapshot + exit (?1049l) full primary & scrollback parity', async () => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const cols = 100;
      const rows = 40;
      const env = createEnv('rmp-1b-');
      const session = env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'codex' });

      const primaryLines: string[] = [];
      for (let i = 1; i <= 65; i += 1) {
        primaryLines.push(`\x1b[38;5;${(i % 200) + 16}mPRI_HIST_${String(i).padStart(3, '0')} 主屏历史中文\x1b[0m\r\n`);
      }
      primaryLines.push('\x1b[48;2;25;45;65m\x1b[2KPRIMARY_SAVED_ROW_RGB\x1b[0m\r\n');
      primaryLines.push('\x1b[1;32mPRIMARY_BEFORE_ALT\x1b[0m');

      const altPaint =
        '\x1b[?1049h\x1b[2J\x1b[H' +
        '\x1b[1;38;2;255;210;90m┌─ ALT SCREEN TUI ─────────────────────┐\x1b[0m\r\n' +
        '\x1b[38;5;231m│ 中文全屏界面测试 · ALT_TUI_READY     │\x1b[0m\r\n' +
        '\x1b[1;38;2;255;210;90m└──────────────────────────────────────┘\x1b[0m' +
        '\x1b[6;13H'; // cursor at y=5, x=12

      const afterAltPaint =
        '\x1b[?1049l\r\n' +
        '\x1b[38;2;120;220;140mAFTER_ALT_LINE_1 退出恢复\x1b[0m\r\n' +
        '\x1b[2;37mAFTER_ALT_LINE_2 dim\x1b[0m\r\n' +
        'ALT_EXIT_DONE';

      const p1 = join(env.dir, 'p1.bin');
      const p2 = join(env.dir, 'p2.bin');
      writeFileSync(p1, primaryLines.join('') + altPaint, 'utf8');
      writeFileSync(p2, afterAltPaint, 'utf8');

      const script = `
        const fs = require('node:fs');
        const { execFileSync } = require('node:child_process');
        try { execFileSync('/bin/stty', ['raw', '-echo', '-opost'], { stdio: [0, 1, 2] }); } catch {}
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdout.write(fs.readFileSync(${JSON.stringify(p1)}));
        process.stdin.on('data', chunk => {
          if (chunk.toString('utf8').includes('x')) {
            process.stdout.write(fs.readFileSync(${JSON.stringify(p2)}));
          }
        });
        setInterval(() => {}, 1000);
      `;

      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: session.id,
        cols,
        rows,
        launchSpec: { command: process.execPath, args: ['-e', script], cwd: env.dir },
      });

      await vi.waitFor(
        async () => {
          const f = await env.service.surfaceFrame(term.id, { fresh: true });
          expect(f?.alternateScreen).toBe(true);
          expect(f?.grid.plainText()).toContain('ALT_TUI_READY');
        },
        { timeout: 8_000, interval: 25 },
      );

      // Attach a fresh viewer WHILE IN ALT SCREEN!
      const altFrameHost = (await env.service.surfaceFrame(term.id, { fresh: true }))!;
      expect(altFrameHost.cursorX).toBe(12);
      expect(altFrameHost.cursorY).toBe(5);
      const viewer = attachHeadlessViewer(env.service, term.id, cols, rows, cleanups, 5);
      await viewer.waitSnapshot();
      assertGridMatchesXtermViewport('1B-in-alt', altFrameHost, viewer.emulator);

      // Exit alt screen (?1049l) and append primary output!
      const lease = await env.service.claim(term.id, 'viewer-1b', true);
      await env.service.input(term.id, 'viewer-1b', lease.epoch, 'x');
      await vi.waitFor(
        async () => {
          const f = await env.service.surfaceFrame(term.id, { fresh: true });
          expect(f?.alternateScreen).toBe(false);
          expect(f?.grid.plainText()).toContain('ALT_EXIT_DONE');
        },
        { timeout: 5_000, interval: 20 },
      );
      await vi.waitFor(
        () => expect(viewer.messages.some(m => m.type === 'output' && m.data.includes('ALT_EXIT_DONE'))).toBe(true),
        { timeout: 5_000, interval: 20 },
      );
      await viewer.settled();

      const restoredFrameHost = (await env.service.surfaceFrame(term.id, { fresh: true }))!;
      assertGridMatchesXtermViewport('1B-after-alt-exit', restoredFrameHost, viewer.emulator);

      // Verify full primary scrollback + pre-alt rows + post-alt rows survived intact!
      const normalLines = allBufferLines(viewer.emulator.buffer.normal);
      for (let i = 1; i <= 65; i += 1) {
        const tag = `PRI_HIST_${String(i).padStart(3, '0')}`;
        expect(normalLines.filter(l => l.startsWith(tag)).length, `primary history ${tag}`).toBe(1);
      }
      expect(normalLines.filter(l => l.includes('PRIMARY_SAVED_ROW_RGB')).length).toBe(1);
      expect(normalLines.filter(l => l.includes('PRIMARY_BEFORE_ALT')).length).toBe(1);
      expect(normalLines.filter(l => l.includes('AFTER_ALT_LINE_1')).length).toBe(1);
      expect(normalLines.filter(l => l.includes('ALT_EXIT_DONE')).length).toBe(1);
    }, 25_000);

    const fixtureNames = [
      'claude-turn-100x40',
      'codex-turn-100x40',
      'vim',
      'less',
      'shell-basics',
      'redraw',
    ] as const;

    it.each(fixtureNames)('1C: real recorded fixture stream (%s) matches host surfaceFrame cell-by-cell through subscribe seed', async (name) => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const fixtureDir = join(repoRoot, 'apps/mobile/terminal/fixtures/tmux', name);
      const expected = JSON.parse(readFileSync(join(fixtureDir, 'expected.json'), 'utf8')) as {
        cols: number;
        rows: number;
        alternate: boolean;
        lines: string[];
      };
      const streamPath = join(fixtureDir, 'stream.bin');

      const env = createEnv(`rmp-1c-${name.slice(0, 6)}-`);
      const session = env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'codex' });
      const scriptPath = writeRawPainterScript(env.dir);
      const doneFile = join(env.dir, 'done.flag');

      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: session.id,
        cols: expected.cols,
        rows: expected.rows,
        launchSpec: {
          command: process.execPath,
          args: [scriptPath, streamPath, doneFile],
          cwd: env.dir,
        },
      });

      await vi.waitFor(() => expect(existsSync(doneFile)).toBe(true), { timeout: 10_000, interval: 20 });

      const hostFrame = (await env.service.surfaceFrame(term.id, { fresh: true }))!;
      expect(hostFrame).toBeDefined();
      expect(hostFrame.truncated).toBeFalsy();
      expect(hostFrame.cols).toBe(expected.cols);
      expect(hostFrame.rows).toBe(expected.rows);
      for (let y = 0; y < expected.rows; y += 1) {
        expect((hostFrame.grid.rowText(y) ?? '').trimEnd(), `1C-${name} expected row ${y}`).toBe((expected.lines[y] ?? '').trimEnd());
      }

      const viewer = attachHeadlessViewer(env.service, term.id, expected.cols, expected.rows, cleanups, 5);
      await viewer.waitSnapshot();
      assertGridMatchesXtermViewport(`1C-${name}`, hostFrame, viewer.emulator);
    }, 25_000);

    it('1D: mid-burst concurrent protocol=5 subscribers lose zero lines and duplicate zero lines across seed/delta seam', async () => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const cols = 100;
      const rows = 40;
      const totalLines = 300;
      const env = createEnv('rmp-1d-burst-');
      const session = env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'codex' });
      const gate = join(env.dir, 'start');

      const script = `
        const fs = require('node:fs');
        const { execFileSync } = require('node:child_process');
        try { execFileSync('/bin/stty', ['raw', '-echo', '-opost'], { stdio: [0, 1, 2] }); } catch {}
        process.stdout.write('BURST_READY\\r\\n');
        const waitGate = setInterval(() => {
          if (!fs.existsSync(${JSON.stringify(gate)})) return;
          clearInterval(waitGate);
          let i = 1;
          const emitBatch = () => {
            for (let k = 0; k < 3 && i <= ${totalLines}; k += 1, i += 1) {
              process.stdout.write('BURST_' + String(i).padStart(4, '0') + ' 并发流测试\\r\\n');
            }
            if (i <= ${totalLines}) setTimeout(emitBatch, 2);
            else process.stdout.write('BURST_ALL_DONE\\r\\n');
          };
          emitBatch();
        }, 10);
        setInterval(() => {}, 1000);
      `;

      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: session.id,
        cols,
        rows,
        launchSpec: { command: process.execPath, args: ['-e', script], cwd: env.dir },
      });

      await vi.waitFor(
        async () => expect((await env.service.surfaceFrame(term.id, { fresh: true }))?.grid.plainText()).toContain('BURST_READY'),
        { timeout: 8_000, interval: 20 },
      );

      // Start continuous burst and attach 4 viewers at staggered intervals mid-stream!
      writeFileSync(gate, '1');
      const viewers: Array<ReturnType<typeof attachHeadlessViewer>> = [];
      for (let v = 0; v < 4; v += 1) {
        await delay(25);
        viewers.push(attachHeadlessViewer(env.service, term.id, cols, rows, cleanups, 5));
      }

      await vi.waitFor(
        async () => expect((await env.service.surfaceFrame(term.id, { fresh: true }))?.grid.plainText()).toContain('BURST_ALL_DONE'),
        { timeout: 10_000, interval: 25 },
      );

      const finalHostFrame = (await env.service.surfaceFrame(term.id, { fresh: true }))!;
      for (const [idx, viewer] of viewers.entries()) {
        await viewer.waitSnapshot();
        await vi.waitFor(
          async () => {
            await viewer.settled();
            expect(allBufferLines(viewer.emulator.buffer.normal).some(l => l.includes('BURST_ALL_DONE'))).toBe(true);
          },
          { timeout: 8_000, interval: 25 },
        );
        await viewer.settled();
        assertGridMatchesXtermViewport(`1D-viewer-${idx}`, finalHostFrame, viewer.emulator);

        const lines = allBufferLines(viewer.emulator.buffer.normal);
        for (let i = 1; i <= totalLines; i += 1) {
          const tag = `BURST_${String(i).padStart(4, '0')}`;
          const count = lines.filter(l => l.startsWith(tag)).length;
          expect(count, `viewer ${idx} line ${tag} count`).toBe(1);
        }
      }
    }, 30_000);
  });
});
