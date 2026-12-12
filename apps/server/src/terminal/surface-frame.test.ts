import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { ControlClient, tmuxTooOld } from './control.js';
import { muxExecutable } from './mux-bin.js';
import { Store } from '../store.js';
import { buildMuxSurfaceFrame } from './mux-host.js';
import { TerminalService } from './service.js';
import { SurfaceFrameCache, type SurfaceSource } from './surface-frame.js';

const { Terminal } = createRequire(import.meta.url)('@xterm/headless') as typeof import('@xterm/headless');

const tmuxAvailable = (() => {
  try { return !tmuxTooOld(execFileSync('tmux', ['-V'], { encoding: 'utf8' }).trim()); }
  catch { return false; }
})();

it.skipIf(!tmuxAvailable)('samples the active tmux pane and its cursor on the same control boundary', async () => {
  vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'tmux');
  const dir = mkdtempSync(join(tmpdir(), 'riffet-surface-'));
  const store = new Store(join(dir, 'db.sqlite'));
  const service = new TerminalService(store, { stateDir: dir, ephemeral: true });
  const cols = 100, rows = 40;
  const emulator = new Terminal({ cols, rows, allowProposedApi: true });
  const paint = '\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l\x1b[1;31m' + 'A'.repeat(cols) + '\r\n中文 B\x1b[0m';
  try {
    const project = store.createProject(dir, 'frame');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
    const script = `process.stdin.setRawMode(true); process.stdin.on('data', b => { if (b.toString() === 'p') process.stdout.write(${JSON.stringify(paint)}); if (b.toString() === 'x') process.stdout.write('X'); }); process.stdout.write('ready');`;
    const { id } = await service.create(project, { kind: 'native', sessionId: session.id, cols, rows,
      launchSpec: { command: process.execPath, args: ['-e', script], cwd: dir } });
    const tmux = (...args: string[]) => execFileSync('tmux', ['-S', service.socket, ...args]);
    const lease = await service.claim(id, 'viewer');
    const fresh = () => service.surfaceFrame(id, { fresh: true });
    await vi.waitFor(async () => expect((await fresh())?.grid.rowText(0)?.trimEnd()).toBe('ready'));
    await service.input(id, 'viewer', lease.epoch, 'p');
    await new Promise<void>(done => emulator.write(paint, done));
    await vi.waitFor(async () => expect((await fresh())?.grid.rowText(1)?.trimEnd()).toBe('中文 B'));
    await delay(30);
    const frame = (await fresh())!;
    const buffer = emulator.buffer.active;
    expect(buffer.type).toBe('alternate');
    expect(frame).toMatchObject({ terminalId: id, epoch: lease.epoch, cols, rows, cursorX: buffer.cursorX,
      cursorY: buffer.cursorY, cursorVisible: false, alternateScreen: true, paneInMode: false, paneDead: false, coverage: 'continuous' });
    expect(frame.lastOutputAt).toBeLessThanOrEqual(frame.capturedAt);
    expect(frame.quietMs).toBeGreaterThanOrEqual(20);
    for (const [x, y] of [[99, 0], [0, 1], [1, 1], [2, 1], [5, 1]]) {
      const expected = buffer.getLine(y)!.getCell(x)!;
      expect(frame.grid.cell(x, y)).toMatchObject({ char: expected.getChars(), width: expected.getWidth(),
        style: { fg: { kind: 'indexed', value: expected.getFgColor() }, bold: Boolean(expected.isBold()) } });
    }
    expect(await service.surfaceFrame(id)).toBe(frame);
    // The program ignores this key, so only the write generation changes.
    await service.sendKeys(id, ['z']);
    const afterWrite = (await service.surfaceFrame(id))!;
    expect(afterWrite.frameId).toBeGreaterThan(frame.frameId);
    expect(afterWrite.outputRevision).toBe(frame.outputRevision);
    // tmux sends this independently of TerminalService. Only the pane output can invalidate the cache.
    const output = new Promise<void>(done => {
      const stop = service.observe(id, e => { if (e.type === 'output' && e.data.includes('X')) { stop(); done(); } });
    });
    // Hold the actual two-block reply after the control drain has stamped it. Send new output
    // before letting the decoder see the old bytes, just as a later notification in one read can do.
    const original = ControlClient.prototype.request;
    let captured!: () => void, release!: () => void;
    const atBoundary = new Promise<void>(resolve => { captured = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    const request = vi.spyOn(ControlClient.prototype, 'request').mockImplementationOnce(async function (this: ControlClient, ...args) {
      const blocks = await original.apply(this, args);
      captured();
      await hold;
      return blocks;
    });
    const stamped = fresh();
    await atBoundary;
    try {
      expect(request).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(' ; capture-pane '), 2, expect.any(Function), expect.any(Number));
      tmux('send-keys', '-t', frame.paneId, 'x');
      await output;
    } finally {
      request.mockRestore();
      release();
    }
    const newer = service.surfaceFrame(id);
    const oldOutput = (await stamped)!;
    expect(oldOutput.outputRevision).toBe(afterWrite.outputRevision);
    expect(oldOutput.grid.rowText(1)).toBe(afterWrite.grid.rowText(1));
    const afterOutput = (await newer)!;
    expect(afterOutput.outputRevision).toBeGreaterThan(afterWrite.outputRevision!);
    expect(afterOutput.grid.rowText(1)?.trimEnd()).toBe('中文 BX');
    await service.resize(id, 'viewer', lease.epoch, 110, 42);
    const resized = (await service.surfaceFrame(id))!;
    expect(resized).toMatchObject({ cols: 110, rows: 42 });
    expect(resized.frameId).toBeGreaterThan(afterOutput.frameId);

    tmux('copy-mode', '-t', frame.paneId);
    await service.withInteraction(id, async control => {
      const inMode = await control.surfaceFrame!();
      expect(inMode).toMatchObject({ paneId: frame.paneId, epoch: lease.epoch, paneInMode: true });
      expect(inMode!.frameId).toBeGreaterThan(resized.frameId);
    });
    // A second service observes the existing pane without attaching a control stream.
    const detachedService = new TerminalService(store, { stateDir: dir });
    const detached = await detachedService.surfaceFrame(id);
    expect(detached).toMatchObject({ paneId: frame.paneId, coverage: 'detached', paneInMode: true });
    expect(detached?.quietMs).toBeUndefined();
    expect(detached?.outputRevision).toBeUndefined();
    expect(detached?.lastOutputAt).toBeUndefined();
    expect(detached?.streamId).toBeUndefined();
    expect(detached?.grid.rowText(1)).toBe(resized.grid.rowText(1));
  } finally {
    vi.unstubAllEnvs();
    emulator.dispose();
    await service.closeAll();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

it.skipIf(!muxExecutable())('samples an active riffet-mux pane directly into a read-only CellGrid without VT reparsing', async () => {
  vi.stubEnv('RIFFET_TERMINAL_BACKEND', 'mux');
  const dir = mkdtempSync(join(tmpdir(), 'riffet-surface-mux-'));
  const store = new Store(join(dir, 'db.sqlite'));
  const service = new TerminalService(store, { stateDir: dir, ephemeral: true });
  const cols = 100, rows = 40;
  const paint = '\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l\x1b[1;31m' + 'A'.repeat(cols) + '\r\n中文 B\x1b[0m';
  try {
    const project = store.createProject(dir, 'frame-mux');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
    const script = `process.stdin.setRawMode(true); process.stdin.on('data', b => { if (b.toString() === 'p') process.stdout.write(${JSON.stringify(paint)}); }); process.stdout.write('ready');`;
    const created = await service.create(project, {
      kind: 'native',
      sessionId: session.id,
      cols,
      rows,
      launchSpec: { command: process.execPath, args: ['-e', script], cwd: dir },
    });
    expect(created.host).toBe('mux');
    const lease = await service.claim(created.id, 'viewer');
    const fresh = () => service.surfaceFrame(created.id, { fresh: true });
    await vi.waitFor(async () => expect((await fresh())?.grid.rowText(0)?.trimEnd()).toBe('ready'));
    await service.input(created.id, 'viewer', lease.epoch, 'p');
    await vi.waitFor(async () => expect((await fresh())?.grid.rowText(1)?.trimEnd()).toBe('中文 B'));
    await delay(30);
    const frame = (await fresh())!;
    expect(frame).toMatchObject({
      terminalId: created.id,
      epoch: lease.epoch,
      cols,
      rows,
      cursorVisible: false,
      alternateScreen: true,
      paneInMode: false,
      paneDead: false,
      coverage: 'continuous',
    });
    expect(frame.lastOutputAt).toBeLessThanOrEqual(frame.capturedAt);
    expect(frame.quietMs).toBeGreaterThanOrEqual(20);
    expect(frame.grid.cell(0, 1)).toMatchObject({ char: '中', width: 2, continuation: false, style: { fg: { kind: 'indexed', value: 1 }, bold: true } });
    expect(frame.grid.cell(1, 1)).toMatchObject({ char: '', width: 0, continuation: true });
    expect(frame.grid.cell(5, 1)).toMatchObject({ char: 'B', width: 1, continuation: false });

    await service.resize(created.id, 'viewer', lease.epoch, 110, 42);
    const resized = (await service.surfaceFrame(created.id))!;
    expect(resized).toMatchObject({ cols: 110, rows: 42 });
    expect(resized.frameId).toBeGreaterThan(frame.frameId);

    const detachedService = new TerminalService(store, { stateDir: dir });
    const detached = await detachedService.surfaceFrame(created.id);
    expect(detached).toMatchObject({ paneId: frame.paneId, coverage: 'continuous', paneInMode: false });
    expect(detached?.streamId).toBeUndefined();
    expect(detached?.grid.rowText(1)).toBe(resized.grid.rowText(1));
  } finally {
    vi.unstubAllEnvs();
    await service.closeAll();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

it('coalesces matching reads and waits for an older pane capture before reading the new generation', async () => {
  let key = 'before', epoch = 1;
  const source = (): SurfaceSource => ({ epoch, key });
  const releases: Array<() => void> = [];
  const capture = vi.fn(async () => {
    const text = key;
    await new Promise<void>(resolve => releases.push(resolve));
    return `%0 30 1 0 0 1 0 0 0\n${text}\n`;
  });
  const cache = new SurfaceFrameCache(source, capture);
  const before = cache.read('pane', false);
  const same = cache.read('pane', false);
  key = 'after';
  const after = cache.read('pane', false);
  expect(capture).toHaveBeenCalledTimes(1);
  releases.shift()!();
  const previous = await before;
  expect(await same).toBe(previous);
  expect(previous?.grid.rowText(0)).toBe('before');
  expect(capture).toHaveBeenCalledTimes(2);
  releases.shift()!();
  const next = await after;
  expect(next?.grid.rowText(0)).toBe('after');
  expect(next!.frameId).toBeGreaterThan(previous!.frameId);
  expect(await cache.read('pane', false)).toBe(next);
  const stale = cache.read('pane', true);
  epoch++;
  releases.shift()!();
  expect(await stale).toBeUndefined();
  cache.registration.trim();
  expect(cache.registration.stats().count).toBe(0);
});

it('bounds concurrent capture and yields between a burst of 64 independent frames', async () => {
  let active = 0, peak = 0;
  const row = '\\033[31m' + 'a'.repeat(100);
  const reply = '%1 100 40 0 0 1 0 0 0\n' + (row + '\n').repeat(40);
  const cache = new SurfaceFrameCache(() => ({ epoch: 1, key: 'same' }), async () => {
    peak = Math.max(++active, peak);
    await delay(0);
    active--;
    return reply;
  });
  const start = performance.now();
  const frames = await Promise.all(Array.from({ length: 64 }, (_, i) => cache.read(String(i), false)));
  expect(new Set(frames.map(f => f?.frameId)).size).toBe(64);
  expect(frames.every(f => f?.grid.cell(99, 39)?.char === 'a')).toBe(true);
  expect(peak).toBe(4);
  expect(performance.now() - start).toBeLessThan(5_000);
});

it('serves injected frames from hot cache without capturing and isolates overscan cache keys', async () => {
  const source: SurfaceSource = { epoch: 1, host: 'mux', key: '1/s1/5/0/1' };
  const captureMux = vi.fn(async (_id, _src, nextId, options?: { overscanAbove?: number; overscanBelow?: number }) =>
    buildMuxSurfaceFrame('pane-1', 1, {
      cols: 20,
      rows: 2,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: true,
      alternateScreen: false,
      paneDead: false,
      ...(options?.overscanAbove ? { overscanAbove: options.overscanAbove } : {}),
      rowsData: [
        ...(options?.overscanAbove ? [{ text: 'above', viewportY: -1 }] : []),
        { text: options?.overscanAbove ? 'with-overscan' : 'viewport-only', viewportY: 0 },
        { text: 'row-1', viewportY: 1 },
      ],
    }, nextId),
  );
  const cache = new SurfaceFrameCache(() => source, vi.fn(async () => ''), captureMux);

  const injected = buildMuxSurfaceFrame('pane-1', 1, {
    cols: 20,
    rows: 2,
    cursorX: 1,
    cursorY: 0,
    cursorVisible: true,
    alternateScreen: false,
    paneDead: false,
    rowsData: [{ text: 'pushed-frame', viewportY: 0 }, { text: 'row-1', viewportY: 1 }],
  }, () => 42)!.frame;

  cache.inject('pane-1', source.key, injected);
  expect(await cache.read('pane-1', false)).toBe(injected);
  expect(captureMux).not.toHaveBeenCalled();

  // Requesting overscan does not hit the regular viewport entry and forwards options to captureMux.
  const withOverscan = await cache.read('pane-1', false, undefined, { overscanAbove: 1 });
  expect(captureMux).toHaveBeenCalledTimes(1);
  expect(captureMux).toHaveBeenLastCalledWith('pane-1', source, expect.any(Function), { overscanAbove: 1 });
  expect(withOverscan?.frameId).toBeGreaterThan(42);
  expect(withOverscan?.overscanAboveRows).toEqual([{ text: 'above' }]);

  // Subsequent regular read must not reuse the overscan entry.
  const regular = await cache.read('pane-1', false);
  expect(captureMux).toHaveBeenCalledTimes(2);
  expect(regular?.overscanAboveRows).toBeUndefined();
  expect(regular?.grid.rowText(0)).toBe('viewport-only');
});
