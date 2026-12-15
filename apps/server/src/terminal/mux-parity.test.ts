import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  TerminalAppearance,
  TerminalServerMessage,
} from '../../../../packages/contracts/src/index.js';
import type {
  CellColor,
  CellGrid,
  CellStyle,
  TerminalSurfaceFrame,
} from '../../../../packages/plugin-api/src/kit/surface-grid.js';
import {
  readSurface,
  surfaceFrameFromString,
  SurfaceTracker,
  type SurfaceObservationContext,
  type SurfaceReading,
  type TuiSurfaceProfile,
} from '../../../../packages/plugin-api/src/kit/surface.js';
import { CLAUDE_SURFACE_PROFILE } from '../adapters/cli/claude-code.js';
import {
  readSurfaceRecording,
  replaySurfaceFrame,
  type RecordedSurfaceFrame,
} from '../backends/claude/fixtures/surface-recording.js';
import { inspectClaudeScreen } from '../backends/claude/launch.js';
import { Store } from '../store.js';
import { muxExecutable } from './mux-bin.js';
import { muxRequestOnce, muxSocketPath } from './mux-client.js';
import type { MuxStatus } from './mux-host.js';
import { TerminalService, type TerminalBehaviour } from './service.js';

const { Terminal } = createRequire(import.meta.url)('@xterm/headless') as typeof import('@xterm/headless');
type HeadlessTerminal = InstanceType<typeof Terminal>;
type HeadlessBuffer = HeadlessTerminal['buffer']['active'];

const repoRoot = resolve(import.meta.dirname, '../../../..');
const { Unicode11Addon } = createRequire(join(repoRoot, 'apps/web/package.json'))('@xterm/addon-unicode11') as {
  Unicode11Addon: new () => Parameters<HeadlessTerminal['loadAddon']>[0];
};

const muxAvailable = Boolean(muxExecutable());

/** Dynamically loads a plugin TS module without introducing static core -> plugins/ imports. */
async function loadPluginModule<T>(...segments: string[]): Promise<T> {
  const url = pathToFileURL(join(repoRoot, ...segments)).href;
  return (await import(/* @vite-ignore */ url)) as T;
}

function sameColor(a: CellColor, b: CellColor): boolean {
  if (a === b) return true;
  if (a === 'default' || b === 'default') return false;
  if (a.kind === 'indexed') return b.kind === 'indexed' && a.value === b.value;
  return b.kind === 'rgb' && a.r === b.r && a.g === b.g && a.b === b.b;
}

function formatColor(c: CellColor): string {
  if (c === 'default') return 'def';
  if (c.kind === 'indexed') return `idx:${c.value}`;
  return `rgb:${c.r},${c.g},${c.b}`;
}

function formatStyle(s: CellStyle): string {
  return `fg=${formatColor(s.fg)} bg=${formatColor(s.bg)} b=${+s.bold} d=${+s.dim} i=${+s.inverse} u=${+s.underline}`;
}

function xtermColor(isDefault: boolean, isPalette: boolean, isRgb: boolean, value: number): CellColor {
  if (isDefault) return 'default';
  if (isPalette) return { kind: 'indexed', value };
  if (isRgb) {
    return {
      kind: 'rgb',
      r: (value >>> 16) & 0xff,
      g: (value >>> 8) & 0xff,
      b: value & 0xff,
    };
  }
  return 'default';
}

function assertCellVisualParity(
  label: string,
  x: number,
  y: number,
  got: { char: string; width: number; continuation: boolean; style: CellStyle },
  want: { char: string; width: number; continuation: boolean; style: CellStyle },
): void {
  const loc = `${label} @(${x},${y})`;
  expect(got.continuation, `${loc} continuation`).toBe(want.continuation);
  expect(got.width, `${loc} width`).toBe(want.width);
  if (got.continuation) return;
  const gotChar = got.char === '' ? ' ' : got.char;
  const wantChar = want.char === '' ? ' ' : want.char;
  expect(gotChar, `${loc} char`).toBe(wantChar);
  expect(sameColor(got.style.bg, want.style.bg), `${loc} bg: got ${formatStyle(got.style)} want ${formatStyle(want.style)}`).toBe(true);
  expect(got.style.inverse, `${loc} inverse: got ${formatStyle(got.style)} want ${formatStyle(want.style)}`).toBe(want.style.inverse);
  expect(got.style.underline, `${loc} underline: got ${formatStyle(got.style)} want ${formatStyle(want.style)}`).toBe(want.style.underline);
  // Visible glyph or inverted space carries visible foreground and weight styling.
  if (gotChar !== ' ' || got.style.inverse) {
    expect(sameColor(got.style.fg, want.style.fg), `${loc} fg: got ${formatStyle(got.style)} want ${formatStyle(want.style)}`).toBe(true);
    expect(got.style.bold, `${loc} bold: got ${formatStyle(got.style)} want ${formatStyle(want.style)}`).toBe(want.style.bold);
    expect(got.style.dim, `${loc} dim: got ${formatStyle(got.style)} want ${formatStyle(want.style)}`).toBe(want.style.dim);
  }
}

function assertGridsParity(label: string, a: CellGrid, b: CellGrid): void {
  expect(a.cols, `${label} cols`).toBe(b.cols);
  expect(a.rows, `${label} rows`).toBe(b.rows);
  for (let y = 0; y < a.rows; y += 1) {
    expect((a.rowText(y) ?? '').trimEnd(), `${label} rowText(${y})`).toBe((b.rowText(y) ?? '').trimEnd());
    for (let x = 0; x < a.cols; x += 1) {
      const ca = a.cell(x, y);
      const cb = b.cell(x, y);
      expect(ca, `${label} a.cell(${x},${y})`).toBeDefined();
      expect(cb, `${label} b.cell(${x},${y})`).toBeDefined();
      assertCellVisualParity(label, x, y, ca!, cb!);
    }
  }
}

function assertGridMatchesXtermViewport(
  label: string,
  frame: TerminalSurfaceFrame,
  emulator: HeadlessTerminal,
  options: { checkCursor?: boolean } = {},
): void {
  const buf: HeadlessBuffer = emulator.buffer.active;
  expect(buf.type, `${label} buffer type`).toBe(frame.alternateScreen ? 'alternate' : 'normal');
  const viewportStart = buf.baseY;
  for (let y = 0; y < frame.rows; y += 1) {
    const line = buf.getLine(viewportStart + y);
    expect(line, `${label} xterm line ${y}`).toBeDefined();
    expect(line!.translateToString(true).trimEnd(), `${label} viewport text row ${y}`).toBe((frame.grid.rowText(y) ?? '').trimEnd());
    for (let x = 0; x < frame.cols; x += 1) {
      const hostCell = frame.grid.cell(x, y)!;
      const xCell = line!.getCell(x)!;
      const xWidth = xCell.getWidth();
      const xCont = xWidth === 0;
      const xChar = xCont ? '' : (xCell.getChars() || ' ');
      const xStyle: CellStyle = {
        fg: xtermColor(xCell.isFgDefault(), xCell.isFgPalette(), xCell.isFgRGB(), xCell.getFgColor()),
        bg: xtermColor(xCell.isBgDefault(), xCell.isBgPalette(), xCell.isBgRGB(), xCell.getBgColor()),
        bold: Boolean(xCell.isBold()),
        dim: Boolean(xCell.isDim()),
        inverse: Boolean(xCell.isInverse()),
        underline: Boolean(xCell.isUnderline()),
      };
      assertCellVisualParity(label, x, y, { char: xChar, width: xWidth, continuation: xCont, style: xStyle }, hostCell);
    }
  }
  if (options.checkCursor !== false) {
    expect(buf.cursorY, `${label} cursorY`).toBe(frame.cursorY);
    // xterm clamps pending-wrap cursorX to cols - 1 while ghostty/tmux can report cols.
    const expectedX = frame.cursorX === frame.cols ? frame.cols - 1 : frame.cursorX;
    expect(buf.cursorX === frame.cursorX || buf.cursorX === expectedX, `${label} cursorX: xterm=${buf.cursorX} host=${frame.cursorX}`).toBe(true);
  }
}

function allBufferLines(buffer: HeadlessBuffer): string[] {
  const out: string[] = [];
  for (let i = 0; i < buffer.length; i += 1) {
    out.push(buffer.getLine(i)?.translateToString(true).trimEnd() ?? '');
  }
  return out;
}

/**
 * Helper running a real protocol-5 (or custom protocol) viewer wired into `@xterm/headless`.
 */
function attachHeadlessViewer(
  service: TerminalService,
  terminalId: string,
  cols: number,
  rows: number,
  cleanups: Array<() => Promise<void> | void>,
  protocol = 5,
) {
  const emulator = new Terminal({ cols, rows, scrollback: 10_000, allowProposedApi: true });
  emulator.loadAddon(new Unicode11Addon());
  emulator.unicode.activeVersion = '11';
  const messages: TerminalServerMessage[] = [];
  let chain = Promise.resolve();
  const write = (data: string) => new Promise<void>(done => emulator.write(data, done));
  const sub = service.subscribe(
    terminalId,
    message => {
      messages.push(message);
      if (message.type === 'snapshot') {
        chain = chain.then(async () => {
          emulator.reset();
          emulator.resize(message.cols, message.rows);
          await write(message.data);
          sub.ack(message.data.length);
        });
      } else if (message.type === 'output') {
        chain = chain.then(async () => {
          await write(message.data);
          sub.ack(message.data.length);
        });
      }
    },
    { protocol },
  );
  cleanups.push(() => {
    sub();
    emulator.dispose();
  });
  return {
    emulator,
    messages,
    sub,
    waitSnapshot: async (timeout = 8_000) => {
      await vi.waitFor(() => expect(messages.some(m => m.type === 'snapshot')).toBe(true), { timeout });
      await chain;
      await write('');
      return messages.find(m => m.type === 'snapshot')!;
    },
    settled: async () => {
      await chain;
      await write('');
    },
  };
}

/**
 * Node child script that puts its TTY into raw / -opost / -echo mode, replays raw bytes from
 * a payload file on stdout, performs a deterministic DSR (`CSI 5n` -> `CSI 0n`) barrier so the
 * host VT has strictly ingested every byte, touches a ready file, and stays alive for commands.
 */
function writeRawPainterScript(dir: string): string {
  const scriptPath = join(dir, 'raw-painter.mjs');
  const script = `
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const [payloadFile, doneFile, cmdFile] = process.argv.slice(2);
try { execFileSync('/bin/stty', ['raw', '-echo', '-opost'], { stdio: [0, 1, 2] }); } catch {}
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();

let stdinBuf = '';
let barrierResolve = null;
process.stdin.on('data', chunk => {
  stdinBuf += chunk.toString('latin1');
  if (barrierResolve && stdinBuf.includes('\\x1b[0n')) {
    const idx = stdinBuf.indexOf('\\x1b[0n');
    stdinBuf = stdinBuf.slice(idx + 4);
    const r = barrierResolve;
    barrierResolve = null;
    r();
  }
});

async function paintAndBarrier(file, readyPath) {
  const bytes = readFileSync(file);
  if (bytes.length > 0) {
    await new Promise((resolve, reject) => process.stdout.write(bytes, err => err ? reject(err) : resolve()));
  }
  const waited = new Promise(resolve => { barrierResolve = resolve; });
  process.stdout.write('\\x1b[5n');
  await waited;
  writeFileSync(readyPath, 'ok');
}

await paintAndBarrier(payloadFile, doneFile);

if (cmdFile) {
  let seq = 0;
  setInterval(async () => {
    try {
      const next = JSON.parse(readFileSync(cmdFile, 'utf8'));
      if (next.seq > seq) {
        seq = next.seq;
        await paintAndBarrier(next.payloadFile, next.doneFile);
      }
    } catch {}
  }, 15);
}

setInterval(() => {}, 1000);
`;
  writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

/** Builds the exact VT byte stream that paints a recorded frame (`rawLines`, cursor, alt screen). */
function buildFramePaintPayload(sample: {
  cols: number;
  rows: number;
  cursorX: number;
  cursorY: number;
  cursorVisible: boolean;
  alternateScreen: boolean;
  rawLines: readonly string[];
}): Buffer {
  const parts: string[] = [];
  parts.push(sample.alternateScreen ? '\x1b[?1049h' : '\x1b[?1049l');
  parts.push('\x1b[0m\x1b[2J\x1b[H\x1b[?25l');
  for (let y = 0; y < sample.rows; y += 1) {
    parts.push(`\x1b[${y + 1};1H`);
    parts.push(sample.rawLines[y] ?? '');
  }
  const cx = Math.min(sample.cols, Math.max(0, sample.cursorX));
  const cy = Math.min(sample.rows - 1, Math.max(0, sample.cursorY));
  parts.push(sample.cursorVisible ? '\x1b[?25h' : '\x1b[?25l');
  if (cx < sample.cols) {
    parts.push(`\x1b[${cy + 1};${cx + 1}H`);
  } else {
    parts.push(`\x1b[${cy + 1};${sample.cols}H`);
  }
  return Buffer.from(parts.join(''), 'utf8');
}

describe.skipIf(!muxAvailable)('riffet-mux real-binary E2E parity & screen-reader suite', () => {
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

  function createEnv(prefix: string, options: { ephemeral?: boolean; behaviour?: TerminalService['options']['behaviour'] } = {}) {
    const dir = mkdtempSync(join('/tmp', prefix));
    const store = new Store(join(dir, 'db.sqlite'));
    const service = new TerminalService(store, {
      stateDir: join(dir, 's'),
      ephemeral: options.ephemeral ?? true,
      ...(options.behaviour ? { behaviour: options.behaviour } : {}),
    });
    const project = store.createProject(dir, prefix);
    cleanups.push(async () => {
      await service.closeAll().catch(() => undefined);
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return { dir, store, service, project };
  }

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

  // =========================================================================
  // TEST GROUP 2: Glasspane + 4 TUI Screen Readers E2E on Real riffet-mux
  // =========================================================================
  describe('Group 2: Glasspane + 4 TUI screen readers E2E on real riffet-mux host', () => {
    const claudeScenarios: Array<{ scenario: string; nativeTurnOpen?: boolean; settleWait?: boolean }> = [
      { scenario: 'composer-empty' },
      { scenario: 'composer-suggestion' },
      { scenario: 'composer-width-100-diff', nativeTurnOpen: true },
      { scenario: 'stream', nativeTurnOpen: true },
      { scenario: 'stream-finish', settleWait: true },
      { scenario: 'wrapped-answer-settle', settleWait: true },
      { scenario: 'active-compact', nativeTurnOpen: true },
    ];

    it.each(claudeScenarios)('2A: Claude 2.1.332 fixture (%s) read via real riffet-mux surfaceFrame matches reference 100%', async ({ scenario, nativeTurnOpen, settleWait }) => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const recordingPath = join(repoRoot, 'apps/server/src/backends/claude/fixtures/frames/2.1.332', `${scenario}.json`);
      const recording = readSurfaceRecording(recordingPath);
      expect(recording.frames.length).toBeGreaterThan(0);

      const first = recording.frames[0]!;
      const env = createEnv(`rmp-2a-${scenario.slice(0, 8)}-`);
      const session = env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'claude' });
      const scriptPath = writeRawPainterScript(env.dir);
      const cmdFile = join(env.dir, 'cmd.json');

      const writePayload = (index: number, sample: RecordedSurfaceFrame) => {
        const pFile = join(env.dir, `frame-${index}.bin`);
        const dFile = join(env.dir, `frame-${index}.done`);
        writeFileSync(pFile, buildFramePaintPayload(sample));
        return { pFile, dFile };
      };

      const firstFiles = writePayload(0, first);
      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: session.id,
        cols: first.cols,
        rows: first.rows,
        launchSpec: {
          command: process.execPath,
          args: [scriptPath, firstFiles.pFile, firstFiles.dFile, cmdFile],
          cwd: env.dir,
        },
      });

      const refTracker = new SurfaceTracker(CLAUDE_SURFACE_PROFILE);
      const muxTracker = new SurfaceTracker(CLAUDE_SURFACE_PROFILE);

      for (const [index, sample] of recording.frames.entries()) {
        if (index === 0) {
          await vi.waitFor(() => expect(existsSync(firstFiles.dFile)).toBe(true), { timeout: 8_000, interval: 15 });
        } else {
          // For settled frames (e.g. stream-finish frame 4, wrapped-answer-settle frame 3),
          // wait real PROSE_SETTLE_MS (2000ms) when the recorded frame advances elapsedMs >= 2000 with identical screen!
          const prev = recording.frames[index - 1]!;
          const deltaMs = sample.elapsedMs - prev.elapsedMs;
          const sameLines = sample.rawLines.join('\n') === prev.rawLines.join('\n');
          if (settleWait && sameLines && (sample.quietMs ?? 0) >= 2_000) {
            await delay(2_150);
          } else if (deltaMs > 0 && sameLines && deltaMs < 1_500) {
            await delay(Math.min(deltaMs, 100));
          } else {
            const files = writePayload(index, sample);
            writeFileSync(cmdFile, JSON.stringify({ seq: index, payloadFile: files.pFile, doneFile: files.dFile }));
            await vi.waitFor(() => expect(existsSync(files.dFile)).toBe(true), { timeout: 8_000, interval: 15 });
          }
        }

        const muxFrame = (await env.service.surfaceFrame(term.id, { fresh: true }))!;
        expect(muxFrame, `${scenario} frame ${index + 1} muxFrame`).toBeDefined();
        expect(muxFrame.cols).toBe(sample.cols);
        expect(muxFrame.rows).toBe(sample.rows);
        expect(muxFrame.cursorX).toBe(sample.cursorX);
        expect(muxFrame.cursorY).toBe(sample.cursorY);
        expect(muxFrame.cursorVisible).toBe(sample.cursorVisible);
        expect(muxFrame.alternateScreen).toBe(sample.alternateScreen);
        expect(muxFrame.paneInMode).toBe(false);
        expect(muxFrame.paneDead).toBe(false);
        expect(muxFrame.coverage).toBe('continuous');
        expect(muxFrame.quietMs).toBeGreaterThanOrEqual(0);
        expect(muxFrame.outputRevision).toBeGreaterThan(0);

        const refFrame = replaySurfaceFrame(recording, sample);
        const context: SurfaceObservationContext = {
          nativeTurnOpen: nativeTurnOpen ?? (scenario === 'stream-finish' && index === 0),
        };

        const refReading = readSurface(refFrame, CLAUDE_SURFACE_PROFILE, context);
        const muxReading = readSurface(muxFrame, CLAUDE_SURFACE_PROFILE, context);

        const label = `${scenario} frame ${index + 1}`;
        expect(muxReading.keyboard, `${label} keyboard`).toBe(refReading.keyboard);
        expect(muxReading.foreground, `${label} foreground`).toBe(refReading.foreground);
        expect(muxReading.background, `${label} background`).toBe(refReading.background);
        expect(muxReading.draft, `${label} draft`).toBe(refReading.draft);
        expect(muxReading.draftText, `${label} draftText`).toBe(refReading.draftText);
        expect(muxReading.reason, `${label} reason`).toBe(refReading.reason);
        expect(muxReading.zones.composer, `${label} composer bounds`).toEqual(refReading.zones.composer);

        // Compare SurfaceTracker readings!
        const refTracked = refTracker.observe(refFrame, context);
        const muxTracked = muxTracker.observe(muxFrame, context);
        expect(muxTracked.keyboard, `${label} tracked.keyboard`).toBe(refTracked.keyboard);
        expect(muxTracked.foreground, `${label} tracked.foreground`).toBe(refTracked.foreground);
        expect(muxTracked.background, `${label} tracked.background`).toBe(refTracked.background);
        expect(muxTracked.draft, `${label} tracked.draft`).toBe(refTracked.draft);
        expect(muxTracked.reason, `${label} tracked.reason`).toBe(refTracked.reason);

        // Compare inspectClaudeScreen!
        const refScreen = inspectClaudeScreen(refFrame, { id: refFrame.terminalId, epoch: refFrame.epoch }, () => false, false, refReading);
        const muxScreen = inspectClaudeScreen(muxFrame, { id: muxFrame.terminalId, epoch: muxFrame.epoch }, () => false, false, muxReading);
        expect({
          kind: muxScreen.kind,
          keyboard: muxScreen.keyboard,
          foreground: muxScreen.foreground,
          background: muxScreen.background,
          draft: muxScreen.draft,
          draftKind: muxScreen.draftKind,
          draftText: muxScreen.draftText,
          reason: muxScreen.reason,
        }, `${label} inspectClaudeScreen`).toEqual({
          kind: refScreen.kind,
          keyboard: refScreen.keyboard,
          foreground: refScreen.foreground,
          background: refScreen.background,
          draft: refScreen.draft,
          draftKind: refScreen.draftKind,
          draftText: refScreen.draftText,
          reason: refScreen.reason,
        });
      }
    }, 30_000);

    // The parity gate. Each cell paints one byte stream into real tmux and real riffet-mux, reads both
    // through `service.surfaceFrame` and the backend's own profile, and requires identical SurfaceReadings.
    // A missing backend or frame class is a type error. The five classes cover what 2A and the old 2B
    // scenarios exercised: idle = empty prompt (composer-empty, cursor/agy empty prompt), placeholder =
    // dimmed CLI suggestion (composer-suggestion, cursor/agy/grok placeholder), draft = user text in the
    // composer (paste/multiline draft), busy = a turn or background work on screen (stream, cursor busy,
    // agy background task), dialog = an approval or question owning the keyboard (permission-dialog).
    type Backend = 'claude' | 'cursor' | 'antigravity' | 'grok';
    type FrameClass = 'idle' | 'placeholder' | 'draft' | 'busy' | 'dialog';
    const BACKENDS: readonly Backend[] = ['claude', 'cursor', 'antigravity', 'grok'];
    const FRAME_CLASSES: readonly FrameClass[] = ['idle', 'placeholder', 'draft', 'busy', 'dialog'];

    interface PaintFrame {
      cols: number;
      rows: number;
      cursorX: number;
      cursorY: number;
      cursorVisible: boolean;
      alternateScreen: boolean;
      rawLines: readonly string[];
    }
    type Axes = Pick<SurfaceReading, 'keyboard' | 'foreground' | 'background' | 'draft'>
      & Partial<Pick<SurfaceReading, 'draftText' | 'reason'>>;
    interface Case {
      profile: TuiSurfaceProfile;
      frame: PaintFrame;
      context?: SurfaceObservationContext;
      axes: Axes;
      check?: (muxFrame: TerminalSurfaceFrame, reading: SurfaceReading) => void;
    }
    type Matrix = Record<Backend, Record<FrameClass, Case>>;

    const paintFrame = (page: string[], size: Partial<Pick<PaintFrame, 'cols' | 'rows'>>, cursor: Pick<PaintFrame, 'cursorX' | 'cursorY'>, alternateScreen = false): PaintFrame =>
      ({ cols: size.cols ?? 100, rows: size.rows ?? 40, ...cursor, cursorVisible: true, alternateScreen, rawLines: page });

    const claudeCell = (scenario: string, axes: Axes, nativeTurnOpen = false): Case => {
      const recording = readSurfaceRecording(join(repoRoot, 'apps/server/src/backends/claude/fixtures/frames/2.1.332', `${scenario}.json`));
      return { profile: CLAUDE_SURFACE_PROFILE, frame: recording.frames[0]!, context: { nativeTurnOpen }, axes };
    };

    const loadMatrix = async (): Promise<Matrix> => {
      const cursorMod = await loadPluginModule<{
        CURSOR_SURFACE_PROFILE: TuiSurfaceProfile;
        inspectCursorSurface: (frame: TerminalSurfaceFrame) => { reading: SurfaceReading; state: unknown; controls: unknown };
      }>('plugins', 'riffet', 'cursor', 'native', 'screen.ts');
      const agyMod = await loadPluginModule<{
        ANTIGRAVITY_SURFACE_PROFILE: TuiSurfaceProfile;
        composerHolds: (composer: string, text: string, hasImages?: boolean, binding?: { frame?: TerminalSurfaceFrame; reading: SurfaceReading }) => boolean;
      }>('plugins', 'riffet', 'antigravity', 'composer.ts');
      const grokMod = await loadPluginModule<{ GROK_SURFACE_PROFILE: TuiSurfaceProfile }>('plugins', 'riffet', 'grok', 'screen.ts');

      const main = { keyboard: 'main_composer', foreground: 'ready', background: 'none' } as const;
      const cursorFooter = [
        '  Claude Opus 5.5 300K High Fast · MAX · 7.4%                          Run Everything',
        '  /private/tmp/probe · master',
      ];
      const cursorStateCheck: Case['check'] = (muxFrame) => {
        const inspected = cursorMod.inspectCursorSurface(muxFrame);
        expect(inspected.state).toBeDefined();
        expect(inspected.controls).toBeDefined();
      };

      const rule = (color: number) => `\x1b[38;5;${color}m${'─'.repeat(100)}\x1b[0m`;
      const agy = (page: string[], cursorPos: Pick<PaintFrame, 'cursorX' | 'cursorY'>, alternateScreen = false) =>
        paintFrame(page, {}, cursorPos, alternateScreen);
      const agyFooter = '? for shortcuts                                      accept-edits · Gemini 4 Hydrogen · high';

      const grokTop = `╭${'─'.repeat(78)}╮`;
      const grokBottom = `╰${'─'.repeat(78)}╯`;
      const grokPrompt = (styled: string, width: number) => `│ ❯ ${styled}${' '.repeat(75 - width)}│`;
      const grok = (page: string[], cursorX: number) => paintFrame(page, {}, { cursorX, cursorY: 2 });
      const grokFooter = '  Enter:send  Ctrl+x:shortcuts';

      return {
        claude: {
          idle: claudeCell('composer-empty', { ...main, draft: 'empty' }),
          placeholder: claudeCell('composer-suggestion', { ...main, draft: 'placeholder' }),
          draft: claudeCell('composer-paste-single', { ...main, draft: 'foreignDraft' }),
          busy: claudeCell('stream', { ...main, foreground: 'busy', draft: 'empty', reason: 'foreground_busy' }, true),
          dialog: claudeCell('permission-dialog', { keyboard: 'dialog', foreground: 'unknown', background: 'unknown', draft: 'unknown', reason: 'dialog' }),
        },
        cursor: {
          idle: {
            profile: cursorMod.CURSOR_SURFACE_PROFILE,
            frame: paintFrame(['  Cursor Agent', '', '  → ', '', ...cursorFooter], {}, { cursorX: 4, cursorY: 2 }),
            axes: { ...main, draft: 'empty' },
          },
          placeholder: {
            profile: cursorMod.CURSOR_SURFACE_PROFILE,
            frame: paintFrame([
              '  Cursor Agent', '', '  → \x1b[2mAdd a follow-up\x1b[0m', '    ctrl+r to review changed files', '', ...cursorFooter,
            ], {}, { cursorX: 4, cursorY: 2 }),
            axes: { ...main, draft: 'placeholder' },
            check: cursorStateCheck,
          },
          draft: {
            profile: cursorMod.CURSOR_SURFACE_PROFILE,
            frame: paintFrame(['  Cursor Agent', '', '  → fix 中文 bug', '', ...cursorFooter], {}, { cursorX: 16, cursorY: 2 }),
            axes: { ...main, draft: 'foreignDraft' },
          },
          busy: {
            profile: cursorMod.CURSOR_SURFACE_PROFILE,
            frame: paintFrame([
              '  Cursor Agent', '', ' ⠘⠆ Working',
              '  → \x1b[2mAdd a follow-up\x1b[0m                           \x1b[2mctrl+c to stop\x1b[0m',
              '    2 tasks · Enter to view jobs', ...cursorFooter,
            ], {}, { cursorX: 4, cursorY: 3 }),
            axes: { ...main, foreground: 'busy', background: 'present', draft: 'placeholder', reason: 'foreground_busy' },
            check: cursorStateCheck,
          },
          dialog: {
            profile: cursorMod.CURSOR_SURFACE_PROFILE,
            frame: paintFrame([
              '  Cursor Agent', '', '  Run this command?', '  $ rm -rf build',
              '  → Proceed (y)', '    Reject & propose changes (esc or n)', '', ...cursorFooter,
            ], {}, { cursorX: 4, cursorY: 4 }),
            axes: { keyboard: 'dialog', foreground: 'unknown', background: 'unknown', draft: 'unknown', reason: 'dialog' },
          },
        },
        antigravity: {
          idle: {
            profile: agyMod.ANTIGRAVITY_SURFACE_PROFILE,
            frame: agy(['', rule(8), '\x1b[38;5;12m>\x1b[0m ', rule(8), agyFooter], { cursorX: 2, cursorY: 2 }, true),
            axes: { ...main, draft: 'empty' },
          },
          placeholder: {
            profile: agyMod.ANTIGRAVITY_SURFACE_PROFILE,
            frame: agy([
              rule(244), '> \x1b[2mPlan mode: research & plan only (shift+tab to cycle)\x1b[0m', rule(244),
              '                  auto · Gemini 3.8 Flash · high',
            ], { cursorX: 2, cursorY: 1 }),
            axes: { ...main, draft: 'placeholder' },
          },
          draft: {
            profile: agyMod.ANTIGRAVITY_SURFACE_PROFILE,
            frame: agy([rule(244), '> 第一行中文草稿', '  第二行续行', rule(244)], { cursorX: 12, cursorY: 2 }),
            axes: { ...main, draft: 'foreignDraft', draftText: '第一行中文草稿\n第二行续行' },
            check: (_mux, reading) => {
              expect(agyMod.composerHolds(reading.draftText ?? '', '第一行中文草稿\n第二行续行')).toBe(true);
            },
          },
          // agy's profile fixes foreground to 'ready'; the running background task is the busy evidence on screen.
          busy: {
            profile: agyMod.ANTIGRAVITY_SURFACE_PROFILE,
            frame: agy([
              '● ! sleep 120 && echo done (run in background)', rule(244),
              '> \x1b[2mPlan mode: research & plan only (shift+tab to cycle)\x1b[0m', rule(244),
              '  ● [23:22:10] ! sleep 120 && echo done running', rule(244),
              '                  auto · Gemini 3.8 Flash · high · 1 task(s) · /tasks',
            ], { cursorX: 2, cursorY: 2 }),
            axes: { ...main, background: 'present', draft: 'placeholder' },
          },
          dialog: {
            profile: agyMod.ANTIGRAVITY_SURFACE_PROFILE,
            frame: agy([
              rule(244), '> ', rule(244), '> 1. Allow once', '  2. Reject', '  enter Confirm · esc to cancel',
            ], { cursorX: 2, cursorY: 1 }),
            axes: { keyboard: 'dialog', foreground: 'unknown', background: 'unknown', draft: 'unknown', reason: 'dialog' },
          },
        },
        grok: {
          idle: {
            profile: grokMod.GROK_SURFACE_PROFILE,
            frame: grok(['  Grok Build', grokTop, grokPrompt('', 0), grokBottom, grokFooter], 4),
            axes: { ...main, draft: 'empty' },
          },
          placeholder: {
            profile: grokMod.GROK_SURFACE_PROFILE,
            frame: grok(['  Grok Build', grokTop, grokPrompt('\x1b[2mAsk anything...\x1b[0m', 15), grokBottom, grokFooter], 4),
            axes: { ...main, draft: 'placeholder' },
          },
          draft: {
            profile: grokMod.GROK_SURFACE_PROFILE,
            frame: grok(['  Grok Build', grokTop, grokPrompt('fix 中文 bug', 12), grokBottom, grokFooter], 16),
            axes: { ...main, draft: 'foreignDraft', draftText: 'fix 中文 bug' },
          },
          busy: {
            profile: grokMod.GROK_SURFACE_PROFILE,
            frame: paintFrame([
              '  Grok Build', ' ⠋ Working 3s [stop]', grokTop, grokPrompt('\x1b[2mAsk anything...\x1b[0m', 15), grokBottom,
              '  Ctrl+c:cancel  Enter:send',
            ], {}, { cursorX: 4, cursorY: 3 }),
            axes: { ...main, foreground: 'busy', draft: 'placeholder', reason: 'foreground_busy' },
          },
          dialog: {
            profile: grokMod.GROK_SURFACE_PROFILE,
            frame: grok(['  Grok Build', '┃  › Allow once', grokTop, grokPrompt('', 0), grokBottom, grokFooter], 4),
            axes: { keyboard: 'dialog', foreground: 'unknown', background: 'unknown', draft: 'unknown', reason: 'dialog' },
          },
        },
      };
    };

    /** Paints one frame into a fresh `riffet-mux` pane and returns what `surfaceFrame` captures. */
    async function paintOnMux(label: string, frame: PaintFrame): Promise<TerminalSurfaceFrame> {
      const env = createEnv('rmp-2m-mux-');
      const session = env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'codex' });
      const scriptPath = writeRawPainterScript(env.dir);
      const payload = join(env.dir, 'frame.bin');
      const done = join(env.dir, 'frame.done');
      writeFileSync(payload, buildFramePaintPayload(frame));
      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: session.id,
        cols: frame.cols,
        rows: frame.rows,
        launchSpec: { command: process.execPath, args: [scriptPath, payload, done], cwd: env.dir },
      });
      expect(term.host, `${label} host`).toBe('mux');
      await vi.waitFor(() => expect(existsSync(done)).toBe(true), { timeout: 8_000, interval: 15 });
      const captured = await env.service.surfaceFrame(term.id, { fresh: true });
      expect(captured, `${label} mux frame`).toBeDefined();
      return captured!;
    }

    /** Captures and reads one painted frame through real `riffet-mux`. */
    async function readOnMux(label: string, cell: Pick<Case, 'profile' | 'frame' | 'context'>) {
      const context = cell.context ?? { nativeTurnOpen: false };
      const muxFrame = await paintOnMux(label, cell.frame);
      expect(muxFrame.cursorX, `${label} cursorX`).toBe(cell.frame.cursorX);
      expect(muxFrame.cursorY, `${label} cursorY`).toBe(cell.frame.cursorY);
      expect(muxFrame.cursorVisible, `${label} cursorVisible`).toBe(cell.frame.cursorVisible);
      expect(muxFrame.alternateScreen, `${label} alternateScreen`).toBe(cell.frame.alternateScreen);
      expect(muxFrame.paneInMode, `${label} paneInMode`).toBe(false);
      expect(muxFrame.paneDead, `${label} paneDead`).toBe(false);
      expect(muxFrame.coverage, `${label} coverage`).toBe('continuous');
      expect(muxFrame.outputRevision, `${label} outputRevision`).toBeGreaterThan(0);
      const reading = readSurface(muxFrame, cell.profile, context);
      return { muxFrame, reading };
    }

    it('2B: the matrix covers every backend and frame class', async () => {
      const matrix = await loadMatrix();
      expect(Object.keys(matrix).sort()).toEqual([...BACKENDS].sort());
      for (const backend of BACKENDS) expect(Object.keys(matrix[backend]).sort(), backend).toEqual([...FRAME_CLASSES].sort());
    });

    it('2D: dynamic multi-word dim suggestion and recap notice read as placeholder/ready through real riffet-mux', async () => {
      const claudeRule = `\x1b[38;5;244m${'─'.repeat(100)}\x1b[0m`;
      const { muxFrame, reading } = await readOnMux('claude/dynamic-dim-suggestion', {
        profile: CLAUDE_SURFACE_PROFILE,
        frame: paintFrame([
          '\x1b[38;5;246m✻ Cooked for 4m 46s · done 12:57 AM\x1b[0m',
          '',
          '\x1b[38;5;246m※ recap: 已完成浏览器插件修复，所有测试通过。 (disable\x1b[0m',
          '\x1b[38;5;246m  recaps in /config)\x1b[0m',
          '',
          claudeRule,
          // Ink's differential renderer skips over blank spaces with CSI C, leaving inter-word spaces unstyled.
          '❯ \x1b[2m帮我跑一下\x1b[0m\x1b[1C\x1b[2mpnpm\x1b[0m\x1b[1C\x1b[2mbuild\x1b[0m',
          claudeRule,
          '  \x1b[38;5;211m⏵⏵ bypass permissions on\x1b[0m',
        ], {}, { cursorX: 2, cursorY: 6 }),
      });
      // Confirm the inter-word space skipped by CSI C stays unstyled in riffet-mux, exercising dimHint directly.
      expect(muxFrame.grid.rowText(6)?.trimEnd()).toBe('❯\u00a0帮我跑一下 pnpm build');
      expect(muxFrame.grid.cell(12, 6)?.char).toBe(' ');
      expect(muxFrame.grid.cell(12, 6)?.style.dim).toBe(false);
      expect(reading).toMatchObject({
        keyboard: 'main_composer',
        foreground: 'ready',
        background: 'none',
        draft: 'placeholder',
        draftText: '',
      });

      const cursorMod = await loadPluginModule<{ CURSOR_SURFACE_PROFILE: TuiSurfaceProfile }>('plugins', 'riffet', 'cursor', 'native', 'screen.ts');
      const agyMod = await loadPluginModule<{ ANTIGRAVITY_SURFACE_PROFILE: TuiSurfaceProfile }>('plugins', 'riffet', 'antigravity', 'composer.ts');
      const csiHint = '\x1b[2m帮我跑一下\x1b[0m\x1b[1C\x1b[2mpnpm\x1b[0m\x1b[1C\x1b[2mbuild\x1b[0m';
      const cursorRes = await readOnMux('cursor/dynamic-dim-suggestion', {
        profile: cursorMod.CURSOR_SURFACE_PROFILE,
        frame: paintFrame([
          '  Cursor Agent', '', `  → ${csiHint}`, '    ctrl+r to review changed files', '',
          '  Claude Opus 5.5 300K High Fast · MAX · 7.4%                          Run Everything',
          '  /private/tmp/probe · master',
        ], {}, { cursorX: 4, cursorY: 2 }),
      });
      expect(cursorRes.reading).toMatchObject({ keyboard: 'main_composer', foreground: 'ready', draft: 'placeholder' });

      const agyRes = await readOnMux('antigravity/dynamic-dim-suggestion', {
        profile: agyMod.ANTIGRAVITY_SURFACE_PROFILE,
        frame: paintFrame([
          claudeRule, `> ${csiHint}`, claudeRule,
          '                  auto · Gemini 3.8 Flash · high',
        ], {}, { cursorX: 2, cursorY: 1 }),
      });
      expect(agyRes.reading).toMatchObject({ keyboard: 'main_composer', foreground: 'ready', draft: 'placeholder' });
    }, 30_000);

    const cells = BACKENDS.flatMap(backend => FRAME_CLASSES.map(frameClass => [backend, frameClass] as const));
    it.each(cells)('2B: %s / %s frame reads accurately on real riffet-mux', async (backend, frameClass) => {
      const cell = (await loadMatrix())[backend][frameClass];
      const label = `${backend}/${frameClass}`;
      const { muxFrame, reading } = await readOnMux(label, cell);
      expect({
        keyboard: reading.keyboard, foreground: reading.foreground, background: reading.background, draft: reading.draft,
        draftText: cell.axes.draftText === undefined ? undefined : reading.draftText,
        reason: reading.reason,
      }, `${label} axes`).toEqual(cell.axes);
      cell.check?.(muxFrame, reading);
    }, 30_000);

    it('2C: recorded Antigravity 1.5.25 alt-screen paste-scroll frame reads identically on riffet-mux and replay', async () => {
      const { ANTIGRAVITY_SURFACE_PROFILE } = await loadPluginModule<{ ANTIGRAVITY_SURFACE_PROFILE: TuiSurfaceProfile }>(
        'plugins', 'riffet', 'antigravity', 'composer.ts');
      const recording = readSurfaceRecording(join(repoRoot, 'plugins/riffet/antigravity/fixtures/frames/paste-scroll.json'));
      const sample = recording.frames[0]!;
      const { reading } = await readOnMux('antigravity/paste-scroll', { profile: ANTIGRAVITY_SURFACE_PROFILE, frame: sample });
      const replayed = readSurface(replaySurfaceFrame(recording, sample), ANTIGRAVITY_SURFACE_PROFILE);
      expect({ ...reading, unknownSince: undefined }).toEqual({ ...replayed, unknownSince: undefined });
    }, 30_000);
  });

  // =========================================================================
  // TEST GROUP 3: survivesRestart Takeover + protocol=4/5 Mixed Query Reply
  // =========================================================================
  describe('Group 3: survivesRestart daemon takeover & protocol=4/5 mixed unique query replies', () => {
    it('3A: survivesRestart keeps riffet-mux daemon & child PID alive across closeAll() and seamlessly reattaches', async () => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const dir = mkdtempSync(join('/tmp', 'rmp-3a-'));
      const stateDir = join(dir, 's');
      const store = new Store(join(dir, 'db.sqlite'));
      let serviceB: TerminalService | undefined;
      let termId: string | undefined;

      const serviceA = new TerminalService(store, { stateDir, ephemeral: false });
      cleanups.push(async () => {
        if (termId) {
          if (serviceB) {
            await serviceB.stop(termId).catch(() => undefined);
          } else {
            const sock = muxSocketPath(serviceA.socketDir, termId);
            await muxRequestOnce(sock, 'kill', { signal: 'SIGKILL', graceMs: 0 }, 2_000).catch(() => undefined);
            await muxRequestOnce(sock, 'ack_destroy', {}, 2_000).catch(() => undefined);
          }
        }
        await serviceB?.closeAll().catch(() => undefined);
        await serviceA.closeAll().catch(() => undefined);
        store.close();
        rmSync(dir, { recursive: true, force: true });
      });

      const project = store.createProject(dir, 'restart-test');
      const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });

      const script = `
        const readline = require('node:readline');
        console.log('BEFORE_RESTART_MARKER');
        const rl = readline.createInterface({ input: process.stdin });
        rl.on('line', line => { console.log('ECHO:' + line.trim()); });
        setInterval(() => {}, 1000);
      `;

      const created = await serviceA.create(project, {
        kind: 'native',
        sessionId: session.id,
        cols: 100,
        rows: 40,
        launchSpec: { command: process.execPath, args: ['-e', script], cwd: dir },
      });
      termId = created.id;
      expect(created.host).toBe('mux');

      await vi.waitFor(
        async () => expect((await serviceA.surfaceFrame(created.id, { fresh: true }))?.grid.plainText()).toContain('BEFORE_RESTART_MARKER'),
        { timeout: 8_000, interval: 25 },
      );

      const pidBefore = await serviceA.panePid(created.id);
      expect(pidBefore).toBeGreaterThan(0);

      // Shut down TerminalService A (non-ephemeral -> daemon and child MUST survive!).
      await serviceA.closeAll();

      // Verify child process and riffet-mux daemon are still alive!
      expect(() => process.kill(pidBefore!, 0)).not.toThrow();
      const sockPath = muxSocketPath(serviceA.socketDir, created.id);
      const statusWhileDetached = await muxRequestOnce<MuxStatus>(sockPath, 'status', {}, 3_000);
      expect(statusWhileDetached.alive).toBe(true);
      expect(statusWhileDetached.childPid).toBe(pidBefore);

      // Boot TerminalService B pointing at the SAME store & stateDir -> seamless takeover!
      serviceB = new TerminalService(store, { stateDir, ephemeral: false });
      const reattached = await serviceB.get(created.id);
      expect(reattached.state).toBe('running');
      expect(reattached.host).toBe('mux');
      expect(await serviceB.panePid(created.id)).toBe(pidBefore);

      const frameAfterRestart = (await serviceB.surfaceFrame(created.id, { fresh: true }))!;
      expect(frameAfterRestart.grid.plainText()).toContain('BEFORE_RESTART_MARKER');

      const viewer = attachHeadlessViewer(serviceB, created.id, 100, 40, cleanups, 5);
      const snap = await viewer.waitSnapshot();
      expect(snap.type === 'snapshot' && snap.data).toContain('BEFORE_RESTART_MARKER');

      await serviceB.paste(created.id, 'AFTER_RESTART_PING', true);
      await vi.waitFor(
        async () => expect((await serviceB!.surfaceFrame(created.id, { fresh: true }))?.grid.plainText()).toContain('ECHO:AFTER_RESTART_PING'),
        { timeout: 5_000, interval: 25 },
      );
      await vi.waitFor(
        () => expect(viewer.messages.some(m => m.type === 'output' && m.data.includes('ECHO:AFTER_RESTART_PING'))).toBe(true),
        { timeout: 5_000, interval: 25 },
      );

      // Explicit stop() must terminate BOTH child and riffet-mux daemon (no 5-minute dead-retention leak).
      const daemonPid = statusWhileDetached.daemonPid;
      expect(daemonPid).toBeGreaterThan(0);
      await serviceB.stop(created.id);
      termId = undefined;
      await vi.waitFor(() => {
        let alive = true;
        try { process.kill(daemonPid!, 0); } catch { alive = false; }
        expect(alive, `riffet-mux daemon ${daemonPid} should exit on stop()`).toBe(false);
      }, { timeout: 3_000, interval: 25 });
    }, 25_000);

    it('3B: simultaneous protocol=4 (QueryStripper) and protocol=5 (passthrough) viewers + exactly-once host query replies matching appearance', async () => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const env = createEnv('rmp-3b-');
      const appearance: TerminalAppearance = { foreground: '#123456', background: '#fedcba' };
      const session = env.store.createSession({
        projectId: env.project.id,
        kind: 'native',
        backendId: 'codex',
        terminalAppearance: appearance,
      });

      const repliesFile = join(env.dir, 'replies.json');
      const osc8 = '\x1b]8;;https://example.com\x07link\x1b]8;;\x07';
      const osc133A = '\x1b]133;A\x07';
      const osc133C = '\x1b]133;C\x07';
      const osc7 = '\x1b]7;file://localhost/tmp/test-dir\x1b\\';

      const payload =
        osc8 +
        osc133A +
        osc7 +
        '\x1b[6n' +        // CPR query
        '\x1b[c' +         // DA1 query
        '\x1b]10;?\x07' +  // OSC 10 fg color query
        '\x1b]11;?\x07' +  // OSC 11 bg color query
        osc133C +
        'QUERY_EMIT_DONE';

      const script = `
        const fs = require('node:fs');
        const { execFileSync } = require('node:child_process');
        try { execFileSync('/bin/stty', ['raw', '-echo', '-opost'], { stdio: [0, 1, 2] }); } catch {}
        process.stdin.setRawMode(true);
        process.stdin.resume();
        let triggered = false;
        let replies = '';
        process.stdin.on('data', chunk => {
          const text = chunk.toString('latin1');
          if (!triggered && text.includes('q')) {
            triggered = true;
            const after = text.slice(text.indexOf('q') + 1);
            if (after) replies += after;
            process.stdout.write(${JSON.stringify(payload)});
            setTimeout(() => {
              fs.writeFileSync(${JSON.stringify(repliesFile)}, JSON.stringify({ replies }));
            }, 350);
          } else if (triggered) {
            replies += text;
          }
        });
        process.stdout.write('QUERY_READY');
        setInterval(() => {}, 1000);
      `;

      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: session.id,
        cols: 100,
        rows: 40,
        appearance,
        launchSpec: { command: process.execPath, args: ['-e', script], cwd: env.dir },
      });

      await vi.waitFor(
        async () => expect((await env.service.surfaceFrame(term.id, { fresh: true }))?.grid.plainText()).toContain('QUERY_READY'),
        { timeout: 8_000, interval: 20 },
      );

      // Attach BOTH protocol=4 (stripped) and protocol=5 (raw passthrough) simultaneously!
      const p4Outputs: string[] = [];
      const p5Outputs: string[] = [];
      let p4Snap = false;
      let p5Snap = false;

      const sub4 = env.service.subscribe(term.id, msg => {
        if (msg.type === 'snapshot') { p4Snap = true; sub4.ack(msg.data.length); }
        else if (msg.type === 'output') { p4Outputs.push(msg.data); sub4.ack(msg.data.length); }
      }, { protocol: 4 });
      cleanups.push(sub4);

      const sub5 = env.service.subscribe(term.id, msg => {
        if (msg.type === 'snapshot') { p5Snap = true; sub5.ack(msg.data.length); }
        else if (msg.type === 'output') { p5Outputs.push(msg.data); sub5.ack(msg.data.length); }
      }, { protocol: 5 });
      cleanups.push(sub5);

      await vi.waitFor(() => expect(p4Snap && p5Snap).toBe(true), { timeout: 5_000 });

      const lease = await env.service.claim(term.id, 'trigger', true);
      await env.service.input(term.id, 'trigger', lease.epoch, 'q');

      await vi.waitFor(() => {
        expect(p4Outputs.join('')).toContain('QUERY_EMIT_DONE');
        expect(p5Outputs.join('')).toContain('QUERY_EMIT_DONE');
        expect(existsSync(repliesFile)).toBe(true);
      }, { timeout: 5_000, interval: 20 });

      const stream4 = p4Outputs.join('');
      const stream5 = p5Outputs.join('');

      // Protocol 4: queries stripped, OSC 8 / 133 / 7 preserved verbatim!
      expect(stream4).not.toContain('\x1b[6n');
      expect(stream4).not.toContain('\x1b[c');
      expect(stream4).not.toContain('\x1b]10;?');
      expect(stream4).not.toContain('\x1b]11;?');
      expect(stream4).toContain(osc8);
      expect(stream4).toContain(osc133A);
      expect(stream4).toContain(osc133C);
      expect(stream4).toContain(osc7);

      // Protocol 5: zero filtering passthrough (queries AND OSC 8/133/7 all present)!
      expect(stream5).toContain('\x1b[6n');
      expect(stream5).toContain('\x1b[c');
      expect(stream5).toContain('\x1b]10;?\x07');
      expect(stream5).toContain('\x1b]11;?\x07');
      expect(stream5).toContain(osc8);
      expect(stream5).toContain(osc133A);
      expect(stream5).toContain(osc133C);
      expect(stream5).toContain(osc7);

      // PTY child received EXACTLY 1 valid reply per query, matching appearance RGB!
      const { replies } = JSON.parse(readFileSync(repliesFile, 'utf8')) as { replies: string };
      const cprReplies = replies.match(/\x1b\[\d+;\d+R/g) ?? [];
      const da1Replies = replies.match(/\x1b\[\?[\d;]+c/g) ?? [];
      const osc10Replies = replies.match(/\x1b\]10;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}(?:\x07|\x1b\\)/gi) ?? [];
      const osc11Replies = replies.match(/\x1b\]11;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}(?:\x07|\x1b\\)/gi) ?? [];

      expect(cprReplies, `CPR replies in ${JSON.stringify(replies)}`).toHaveLength(1);
      expect(da1Replies, `DA1 replies in ${JSON.stringify(replies)}`).toHaveLength(1);
      expect(osc10Replies, `OSC 10 replies in ${JSON.stringify(replies)}`).toHaveLength(1);
      expect(osc11Replies, `OSC 11 replies in ${JSON.stringify(replies)}`).toHaveLength(1);
      expect(osc10Replies[0]!.toLowerCase()).toContain('rgb:1212/3434/5656');
      expect(osc11Replies[0]!.toLowerCase()).toContain('rgb:fefe/dcdc/baba');
    }, 20_000);

    it('3C: OSC 133 command_mark events update TerminalInfo.commandRunning even without active viewers', async () => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const env = createEnv('rmp-3c-');
      const gateDone = join(env.dir, 'done');
      const script = `
        const fs = require('node:fs');
        const { execFileSync } = require('node:child_process');
        try { execFileSync('/bin/stty', ['raw', '-echo', '-opost'], { stdio: [0, 1, 2] }); } catch {}
        // Wait briefly for detached/unsubscribed state, then emit OSC 133;C (command start)
        setTimeout(() => {
          process.stdout.write('\\x1b]133;A\\x07$ cmd\\r\\n\\x1b]133;C\\x07RUNNING_CMD\\r\\n');
        }, 120);
        const poll = setInterval(() => {
          if (fs.existsSync(${JSON.stringify(gateDone)})) {
            clearInterval(poll);
            process.stdout.write('\\x1b]133;D;0\\x07\\x1b]133;A\\x07$ ');
          }
        }, 15);
        setInterval(() => {}, 1000);
      `;

      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'codex' }).id,
        cols: 100,
        rows: 40,
        launchSpec: { command: process.execPath, args: ['-e', script], cwd: env.dir },
      });
      // Immediately attach and unsubscribe a viewer so maybePauseMuxOutput pauses raw EVT_OUTPUT
      // while the persistent mux client still receives EVT_JSON command_mark events!
      const unsub = env.service.subscribe(term.id, () => {}, { protocol: 5 });
      unsub();

      await vi.waitFor(
        () => expect(env.store.getTerminal(term.id).commandRunning).toBe(true),
        { timeout: 6_000, interval: 25 },
      );

      writeFileSync(gateDone, '1');
      await vi.waitFor(
        () => expect(env.store.getTerminal(term.id).commandRunning).toBe(false),
        { timeout: 6_000, interval: 25 },
      );
    }, 20_000);
  });

  // =========================================================================
  // TEST GROUP 4: Real PTY Atomic Paste, Strong Key Names, and Exit Retention
  // =========================================================================
  describe('Group 4: real PTY bracketed paste, DECCKM strong keys & exit 17 retention', () => {
    it('4A: bracketed paste (?2004h) strips embedded ESC/markers & maps LF->CR, and sendKeys honors DECCKM (?1h)', async () => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const env = createEnv('rmp-4a-');
      const session = env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'codex' });
      const rxFile = join(env.dir, 'stdin-hex.log');

      const script = `
        const fs = require('node:fs');
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on('data', chunk => {
          fs.appendFileSync(${JSON.stringify(rxFile)}, chunk.toString('hex'));
        });
        process.stdout.write('\\x1b[?2004h\\x1b[?1hMODES_READY');
        setInterval(() => {}, 1000);
      `;

      const term = await env.service.create(env.project, {
        kind: 'native',
        sessionId: session.id,
        cols: 100,
        rows: 40,
        launchSpec: { command: process.execPath, args: ['-e', script], cwd: env.dir },
      });

      await vi.waitFor(
        async () => expect((await env.service.surfaceFrame(term.id, { fresh: true }))?.grid.plainText()).toContain('MODES_READY'),
        { timeout: 8_000, interval: 20 },
      );

      const readStdin = () => (existsSync(rxFile) ? Buffer.from(readFileSync(rxFile, 'utf8'), 'hex').toString('latin1') : '');

      // 1. Atomic paste with multiline LF, malicious embedded ESC[201~/ESC[200~, and stray ESC!
      await env.service.paste(term.id, 'line1\nline2\x1b[201~evil\x1b[200~raw\x1bXend', false);
      const expectedPaste = '\x1b[200~line1\rline2evilrawXend\x1b[201~';
      await vi.waitFor(() => expect(readStdin()).toBe(expectedPaste), { timeout: 5_000, interval: 20 });

      // 2. Strong key enumeration under DECCKM (?1h) application cursor mode!
      const offsetAfterPaste = readStdin().length;
      await env.service.sendKeys(term.id, ['Up', 'Down', 'BTab', 'S-Tab', 'Enter', 'Escape', 'C-c']);
      const expectedKeys = '\x1bOA\x1bOB\x1b[Z\x1b[Z\r\x1b\x03';
      await vi.waitFor(
        () => expect(readStdin().slice(offsetAfterPaste)).toBe(expectedKeys),
        { timeout: 5_000, interval: 20 },
      );
    }, 20_000);

    it('4B: captures exitCode === 17, preserves tail screen & startup error on both live exit and detached dead pane', async () => {
      vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
      const behaviour: TerminalBehaviour = {
        title: 'Test Agent',
        ready: text => /AGENT_READY_PROMPT/.test(text),
        startupError: text => {
          const line = text.split('\n').map(l => l.trim()).find(l => /^Error:/.test(l));
          return line ? `启动失败：${line}` : undefined;
        },
      };

      // Subcase 1: live terminal with subscribed viewer exits with code 17 after printing startup error
      {
        const env = createEnv('rmp-4b-live-', {
          behaviour: { resolve: () => behaviour, launchEnv: () => ({ managed: [], secrets: [] }) },
        });
        const session = env.store.createSession({ projectId: env.project.id, kind: 'native', backendId: 'codex' });
        const gate = join(env.dir, 'go');
        const script = `
          const fs = require('node:fs');
          const t = setInterval(() => {
            if (fs.existsSync(${JSON.stringify(gate)})) {
              clearInterval(t);
              process.stdout.write('\\x1b[31mError: missing runtime token\\x1b[0m\\r\\nTAIL_DIAGNOSTIC_LINE_17\\r\\n');
              setTimeout(() => process.exit(17), 30);
            }
          }, 15);
        `;

        const term = await env.service.create(env.project, {
          kind: 'native',
          sessionId: session.id,
          cols: 100,
          rows: 40,
          launchSpec: { command: process.execPath, args: ['-e', script], cwd: env.dir },
        });

        const messages: TerminalServerMessage[] = [];
        const sub = env.service.subscribe(term.id, msg => {
          messages.push(msg);
          if (msg.type === 'snapshot' || msg.type === 'output') sub.ack(msg.data.length);
        }, { protocol: 5 });
        cleanups.push(sub);
        await vi.waitFor(() => expect(messages.some(m => m.type === 'snapshot')).toBe(true), { timeout: 5_000 });

        writeFileSync(gate, '1');

        await vi.waitFor(() => expect(messages.some(m => m.type === 'exit')).toBe(true), { timeout: 8_000, interval: 25 });
        const exitIdx = messages.findIndex(m => m.type === 'exit');
        expect(messages[exitIdx]).toMatchObject({ type: 'exit', exitCode: 17 });

        // Viewer received final snapshot containing tail screen BEFORE the exit message!
        const finalSnapIdx = messages.findLastIndex(m => m.type === 'snapshot' && m.data.includes('TAIL_DIAGNOSTIC_LINE_17'));
        expect(finalSnapIdx).toBeGreaterThanOrEqual(0);
        expect(finalSnapIdx).toBeLessThan(exitIdx);

        expect((await env.service.get(term.id)).exitCode).toBe(17);
        expect(env.store.getTerminal(term.id).state).toBe('exited');
        const savedSession = env.store.getSession(session.id);
        expect(savedSession.state).toBe('failed');
        expect(savedSession.error).toContain('Error: missing runtime token');
      }

      // Subcase 2: child exits with 17 while detached -> dead pane retains tail screen for surfaceFrame & restart takeover!
      {
        const dir = mkdtempSync(join('/tmp', 'rmp-4b-dead-'));
        const stateDir = join(dir, 's');
        const store = new Store(join(dir, 'db.sqlite'));
        const behaviourSource = { resolve: () => behaviour, launchEnv: () => ({ managed: [], secrets: [] }) };
        const serviceA = new TerminalService(store, { stateDir, ephemeral: false, behaviour: behaviourSource });
        let serviceB: TerminalService | undefined;
        let termId: string | undefined;

        cleanups.push(async () => {
          if (termId) {
            const sock = muxSocketPath(serviceA.socketDir, termId);
            await muxRequestOnce(sock, 'ack_destroy', {}, 2_000).catch(() => undefined);
          }
          await serviceB?.closeAll().catch(() => undefined);
          await serviceA.closeAll().catch(() => undefined);
          store.close();
          rmSync(dir, { recursive: true, force: true });
        });

        const project = store.createProject(dir, 'dead-retain');
        const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
        const gate = join(dir, 'exit-now');
        const script = `
          const fs = require('node:fs');
          process.stdout.write('BOOTING_DETACHED\\r\\n');
          const t = setInterval(() => {
            if (fs.existsSync(${JSON.stringify(gate)})) {
              clearInterval(t);
              process.stdout.write('\\x1b[31mError: detached crash detail\\x1b[0m\\r\\nRETAINED_DEAD_TAIL_17\\r\\n');
              setTimeout(() => process.exit(17), 30);
            }
          }, 15);
        `;

        const term = await serviceA.create(project, {
          kind: 'native',
          sessionId: session.id,
          cols: 100,
          rows: 40,
          launchSpec: { command: process.execPath, args: ['-e', script], cwd: dir },
        });
        termId = term.id;

        await vi.waitFor(
          async () => expect((await serviceA.surfaceFrame(term.id, { fresh: true }))?.grid.plainText()).toContain('BOOTING_DETACHED'),
          { timeout: 8_000, interval: 20 },
        );

        // Detach service A before child exits.
        await serviceA.closeAll();
        writeFileSync(gate, '1');

        const sock = muxSocketPath(serviceA.socketDir, term.id);
        await vi.waitFor(async () => {
          const st = await muxRequestOnce<MuxStatus>(sock, 'status', {}, 2_000);
          expect(st.paneDead).toBe(true);
          expect(st.exitCode).toBe(17);
        }, { timeout: 8_000, interval: 25 });

        // Read retained surfaceFrame directly while dead before ack_destroy!
        serviceB = new TerminalService(store, { stateDir, ephemeral: false, behaviour: behaviourSource });
        const deadFrame = await serviceB.surfaceFrame(term.id, { fresh: true });
        expect(deadFrame?.paneDead).toBe(true);
        expect(deadFrame?.grid.plainText()).toContain('RETAINED_DEAD_TAIL_17');

        // Restoring via get() reads retained startup error, records exitCode 17, and marks session failed!
        const finalInfo = await serviceB.get(term.id);
        expect(finalInfo.state).toBe('exited');
        expect(finalInfo.exitCode).toBe(17);
        expect(store.getSession(session.id).state).toBe('failed');
        expect(store.getSession(session.id).error).toContain('Error: detached crash detail');
      }
    }, 25_000);
  });
});
