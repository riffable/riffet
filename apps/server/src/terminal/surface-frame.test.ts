import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { muxExecutable } from './mux-bin.js';
import { Store } from '../store.js';
import { buildMuxSurfaceFrame } from './mux-host.js';
import { TerminalService } from './service.js';
import { SurfaceFrameCache, type SurfaceSource } from './surface-frame.js';

it.skipIf(!muxExecutable())('samples an active riffet-mux pane directly into a read-only CellGrid without VT reparsing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'riffet-surface-mux-'));
  const store = new Store(join(dir, 'db.sqlite'));
  const service = new TerminalService(store, { stateDir: dir, ephemeral: true });
  const cols = 100, rows = 40;
  const paint = '\x1b[?1049h\x1b[2J\x1b[H\x1b[?25l\x1b[1;31m' + 'A'.repeat(cols) + '\r\n中文 B\x1b[0m';
  try {
    const project = store.createProject(dir, 'frame-mux');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
    // PTY reads can coalesce the cache-invalidating 'z' and the subsequent 'x'.
    const script = `process.stdin.setRawMode(true); process.stdin.on('data', b => {
      for (const key of b.toString()) {
        if (key === 'p') process.stdout.write(${JSON.stringify(paint)});
        if (key === 'x') process.stdout.write('X');
      }
    }); process.stdout.write('ready');`;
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
    // CI runners are heavily loaded; the input -> PTY -> mux frame round trip can exceed
    // vi.waitFor's 1s default even though the output arrives shortly after.
    const waitFrame = (row: number, text: string) =>
      vi.waitFor(async () => expect((await fresh())?.grid.rowText(row)?.trimEnd()).toBe(text), { timeout: 10_000 });
    await waitFrame(0, 'ready');
    await service.input(created.id, 'viewer', lease.epoch, 'p');
    await waitFrame(1, '中文 B');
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

    // Cached read returns the same frame until a write or new output arrives.
    expect(await service.surfaceFrame(created.id)).toBe(frame);
    await service.sendKeys(created.id, ['z']);
    const afterWrite = (await service.surfaceFrame(created.id))!;
    expect(afterWrite.frameId).toBeGreaterThan(frame.frameId);

    // Output invalidates cache and advances outputRevision.
    await service.input(created.id, 'viewer', lease.epoch, 'x');
    await waitFrame(1, '中文 BX');
    const afterOutput = (await service.surfaceFrame(created.id))!;
    expect(afterOutput.outputRevision).toBeGreaterThan(afterWrite.outputRevision!);

    await service.resize(created.id, 'viewer', lease.epoch, 110, 42);
    const resized = (await service.surfaceFrame(created.id))!;
    expect(resized).toMatchObject({ cols: 110, rows: 42 });
    expect(resized.frameId).toBeGreaterThan(afterOutput.frameId);

    const detachedService = new TerminalService(store, { stateDir: dir });
    const detached = await detachedService.surfaceFrame(created.id);
    expect(detached).toMatchObject({ paneId: frame.paneId, coverage: 'continuous', paneInMode: false });
    expect(detached?.streamId).toBeUndefined();
    expect(detached?.grid.rowText(1)).toBe(resized.grid.rowText(1));
  } finally {
    await service.closeAll();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 15_000);

it('coalesces matching reads and waits for an older pane capture before reading the new generation', async () => {
  let key = 'before', epoch = 1;
  const source = (): SurfaceSource => ({ epoch, host: 'mux', key });
  const releases: Array<() => void> = [];
  const capture = vi.fn(async (id: string, src: SurfaceSource, nextId: () => number) => {
    const text = key;
    await new Promise<void>(resolve => releases.push(resolve));
    return buildMuxSurfaceFrame(id, src.epoch, {
      cols: 30,
      rows: 1,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: true,
      alternateScreen: false,
      paneDead: false,
      rowsData: [{ text, viewportY: 0 }],
    }, nextId);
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
  const rowsData = Array.from({ length: 40 }, (_, y) => ({ text: 'a'.repeat(100), viewportY: y }));
  const cache = new SurfaceFrameCache(() => ({ epoch: 1, host: 'mux', key: 'same' }), async (id, src, nextId) => {
    peak = Math.max(++active, peak);
    await delay(0);
    active--;
    return buildMuxSurfaceFrame(id, src.epoch, {
      cols: 100,
      rows: 40,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: true,
      alternateScreen: false,
      paneDead: false,
      rowsData,
    }, nextId);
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
  const cache = new SurfaceFrameCache(() => source, captureMux);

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
