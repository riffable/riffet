// Shared helpers and fixtures for the mux-parity split suites.
//
// This file is intentionally NOT named *.test.ts: vitest only collects *.test.ts (see
// vitest.config.ts include), and the production checks (check:layers / check:modules /
// check:perf) scan apps/server/src and packages rather than tests/. Every mux-parity*.test.ts
// owns its own cleanups array and afterEach teardown; createMuxEnv registers cleanup into the
// array the calling file owns, so nothing mutable is shared across files.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, vi } from 'vitest';
import type { TerminalServerMessage } from '../../packages/contracts/src/index.js';
import type { CellColor, CellGrid, CellStyle, TerminalSurfaceFrame } from '../../packages/plugin-api/src/kit/surface-grid.js';
import { muxExecutable } from '../../apps/server/src/terminal/mux-bin.js';
import { Store } from '../../apps/server/src/store.js';
import { TerminalService } from '../../apps/server/src/terminal/service.js';

const { Terminal } = createRequire(import.meta.url)('@xterm/headless') as typeof import('@xterm/headless');
type HeadlessTerminal = InstanceType<typeof Terminal>;
type HeadlessBuffer = HeadlessTerminal['buffer']['active'];

export { Terminal };
export type { HeadlessTerminal };

export const repoRoot = resolve(import.meta.dirname, '../..');
const { Unicode11Addon } = createRequire(join(repoRoot, 'apps/web/package.json'))('@xterm/addon-unicode11') as {
  Unicode11Addon: new () => Parameters<HeadlessTerminal['loadAddon']>[0];
};
export { Unicode11Addon };

export const muxAvailable = Boolean(muxExecutable());

/** Dynamically loads a plugin TS module without introducing static core -> plugins/ imports. */
export async function loadPluginModule<T>(...segments: string[]): Promise<T> {
  const url = pathToFileURL(join(repoRoot, ...segments)).href;
  return (await import(/* @vite-ignore */ url)) as T;
}

export function sameColor(a: CellColor, b: CellColor): boolean {
  if (a === b) return true;
  if (a === 'default' || b === 'default') return false;
  if (a.kind === 'indexed') return b.kind === 'indexed' && a.value === b.value;
  return b.kind === 'rgb' && a.r === b.r && a.g === b.g && a.b === b.b;
}

export function formatColor(c: CellColor): string {
  if (c === 'default') return 'def';
  if (c.kind === 'indexed') return `idx:${c.value}`;
  return `rgb:${c.r},${c.g},${c.b}`;
}

export function formatStyle(s: CellStyle): string {
  return `fg=${formatColor(s.fg)} bg=${formatColor(s.bg)} b=${+s.bold} d=${+s.dim} i=${+s.inverse} u=${+s.underline}`;
}

export function xtermColor(isDefault: boolean, isPalette: boolean, isRgb: boolean, value: number): CellColor {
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

export function assertCellVisualParity(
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

export function assertGridsParity(label: string, a: CellGrid, b: CellGrid): void {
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

export function assertGridMatchesXtermViewport(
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

export function allBufferLines(buffer: HeadlessBuffer): string[] {
  const out: string[] = [];
  for (let i = 0; i < buffer.length; i += 1) {
    out.push(buffer.getLine(i)?.translateToString(true).trimEnd() ?? '');
  }
  return out;
}

/**
 * Helper running a real protocol-5 (or custom protocol) viewer wired into `@xterm/headless`.
 */
export function attachHeadlessViewer(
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
export function writeRawPainterScript(dir: string): string {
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
export function buildFramePaintPayload(sample: {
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

export type MuxEnvOptions = { ephemeral?: boolean; behaviour?: TerminalService['options']['behaviour'] };

/** Builds the store/service/project triple for one isolated mux test environment. */
export function createMuxEnv(
  cleanups: Array<() => Promise<void> | void>,
  prefix: string,
  options: MuxEnvOptions = {},
) {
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
