import type { TerminalHostKind } from '../../../../packages/contracts/src/index.js';
import { TERMINAL_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { decodeSurfaceGrid, type TerminalSurfaceFrame } from '../../../../packages/plugin-api/src/kit/surface-grid.js';
import { unescapeOctal } from './control.js';
import { SCREEN_CACHE_MS, surfaceFrameTiming, terminalName, type TerminalRuntime } from './shared.js';

const FRAME_FORMAT = '#{pane_id} #{pane_width} #{pane_height} #{cursor_x} #{cursor_y} #{cursor_flag} #{alternate_on} #{pane_in_mode} #{pane_dead}';
const CAPTURE_BYTES = TERMINAL_BUDGET.surfaceCaptureBytes;
const CONCURRENT_CAPTURES = TERMINAL_BUDGET.surfaceConcurrentCaptures;
const MAX_PENDING_PANES = TERMINAL_BUDGET.surfaceMaxPendingPanes;
const CACHED_FRAMES = TERMINAL_BUDGET.surfaceCachedFrames;
const CACHE_BYTES = TERMINAL_BUDGET.surfaceCacheBytes;

export interface SurfaceSource {
  epoch: number;
  host?: TerminalHostKind;
  runtime?: TerminalRuntime;
  /** Scoped to one terminal. Includes stream, received output, coverage and local mutation generations. */
  key: string;
  /** When true, Node is not tracking live output revisions so cached frames must never be reused. */
  bypassCache?: boolean;
}

export interface SurfaceReadOptions {
  overscanAbove?: number;
  overscanBelow?: number;
}

type RunTmux = (args: string[], timeout: number, env: undefined, maxBuffer: number) => Promise<string>;
export type MuxSurfaceCapture = (
  id: string,
  source: SurfaceSource,
  nextId: () => number,
  options?: SurfaceReadOptions,
) => Promise<{ frame: TerminalSurfaceFrame; raw: readonly string[] } | undefined>;

export function surfaceOptionsKey(baseKey: string, options?: SurfaceReadOptions): string {
  const above = options?.overscanAbove && options.overscanAbove > 0 ? options.overscanAbove : 0;
  const below = options?.overscanBelow && options.overscanBelow > 0 ? options.overscanBelow : 0;
  if (above === 0 && below === 0) return baseKey;
  return `${baseKey}/os:${above}:${below}`;
}

async function captureSurfaceFrame(
  id: string,
  source: SurfaceSource,
  runTmux: RunTmux,
  nextId: () => number,
  captureMux?: MuxSurfaceCapture,
  options?: SurfaceReadOptions,
): Promise<{ frame: TerminalSurfaceFrame; raw: readonly string[] } | undefined> {
  if (source.host === 'mux') {
    return captureMux ? await captureMux(id, source, nextId, options) : undefined;
  }
  const { runtime, epoch } = source;
  const target = runtime?.pane ?? terminalName(id);
  const capture = ['capture-pane', '-p', '-e', '-C', '-N', '-t', target];
  let timing: ReturnType<typeof surfaceFrameTiming> | undefined;
  let header: string;
  let lines: Buffer[] | string[];
  if (runtime?.control) {
    const command = `display-message -p -t ${target} '${FRAME_FORMAT}' ; ${capture.join(' ')}`;
    const [meta, contents] = await runtime.control.request(command, 2, () => { timing = surfaceFrameTiming(runtime); }, CAPTURE_BYTES);
    if (meta?.length !== 1 || !contents || !timing) return undefined;
    header = meta[0]!.toString('ascii');
    lines = contents;
  } else {
    const output = await runTmux(['display-message', '-p', '-t', target, FRAME_FORMAT, ';', ...capture], 5000, undefined, CAPTURE_BYTES);
    timing = surfaceFrameTiming();
    const split = output.indexOf('\n');
    if (split < 0 || !output.endsWith('\n')) return undefined;
    header = output.slice(0, split);
    lines = output.slice(split + 1, -1).split('\n');
  }

  const fields = /^(%\d+) (\d+) (\d+) (\d+) (\d+) ([01]) ([01]) (\d+) ([01])$/.exec(header);
  if (!fields) return undefined;
  const [, paneId, width, height, x, y, visible, alternate, mode, dead] = fields;
  const cols = Number(width), rows = Number(height), cursorX = Number(x), cursorY = Number(y);
  // At the right margin tmux can report x == width while a wrap is pending.
  if (!paneId || (runtime && paneId !== runtime.pane) || !Number.isSafeInteger(cols) || !Number.isSafeInteger(rows)
    || cols < 1 || rows < 1 || cursorX > cols || cursorY >= rows || lines.length > rows) return undefined;
  const raw = lines.map(line => unescapeOctal(typeof line === 'string' ? Buffer.from(line) : line).toString('utf8'));
  const grid = decodeSurfaceGrid(raw, { cols, rows, styled: true });
  const frame: TerminalSurfaceFrame = Object.freeze({
    terminalId: id, paneId, epoch, ...(runtime ? { streamId: runtime.streamId } : {}), frameId: nextId(), ...timing,
    cols, rows, cursorX, cursorY, cursorVisible: visible === '1', alternateScreen: alternate === '1',
    paneInMode: mode !== '0', paneDead: dead === '1', ...(grid.truncated ? { truncated: true } : {}), grid,
  });
  return { frame, raw };
}

/** Cache accounting includes UTF-16 text, a full column map and a style/color allowance per run. */
function cacheCharge(frame: TerminalSurfaceFrame): number {
  let bytes = 256;
  for (let y = 0; y < frame.rows; y++) {
    const text = frame.grid.rowText(y);
    if (text === undefined) break;
    bytes += 128 + text.length * 2 + (frame.cols + 1) * 4 + frame.grid.styledRuns(y).length * 192;
  }
  if (frame.overscanAboveRows?.length) {
    for (const row of frame.overscanAboveRows) {
      bytes += 64 + row.text.length * 2;
    }
  }
  return bytes;
}

/** Owns only short-lived captures. A queued read resolves its source again before it samples tmux. */
export class SurfaceFrameCache {
  private readonly cached = new Map<string, { key: string; at: number; bytes: number; frame: TerminalSurfaceFrame }>();
  private readonly pending = new Map<string, { key: string; task: Promise<TerminalSurfaceFrame | undefined> }>();
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private lastId = 0;

  constructor(
    private readonly source: (id: string) => SurfaceSource | undefined,
    private readonly runTmux: RunTmux,
    private readonly captureMux?: MuxSurfaceCapture,
  ) {}

  readonly registration = {
    name: 'terminal-surface-frames',
    stats: () => ({ count: this.cached.size, bytes: this.cachedBytes(), limitBytes: CACHE_BYTES }),
    trim: () => this.cached.clear(),
  };

  private cachedBytes(): number {
    let bytes = 0;
    for (const entry of this.cached.values()) bytes += entry.bytes;
    return bytes;
  }

  /** Allocates the next monotonic frame id shared by pull captures and pushed `watch_surface` frames. */
  nextFrameId(): number {
    return ++this.lastId;
  }

  /** Seeds the short-lived cache directly from a host-pushed `watch_surface` frame within cache budgets. */
  inject(id: string, key: string, frame: TerminalSurfaceFrame): void {
    if (Number.isSafeInteger(frame.frameId) && frame.frameId > this.lastId) this.lastId = frame.frameId;
    this.remember(id, key, performance.now(), frame);
  }

  async read(
    id: string,
    fresh: boolean,
    onRawLines?: (lines: readonly string[]) => void,
    options?: SurfaceReadOptions,
  ): Promise<TerminalSurfaceFrame | undefined> {
    const initial = this.source(id);
    if (!initial) return undefined;
    let source: SurfaceSource | undefined = initial;
    for (;;) {
      if (!source || source.epoch !== initial.epoch || source.runtime !== initial.runtime) return undefined;
      const mustFetch = fresh || source.bypassCache === true;
      const key = surfaceOptionsKey(source.key, options);
      const entry = this.cached.get(id);
      if (!mustFetch && entry?.key === key && performance.now() - entry.at < SCREEN_CACHE_MS) return entry.frame;
      const pending = this.pending.get(id);
      if (pending) {
        if (!mustFetch && pending.key === key) return pending.task;
        await pending.task;
        source = this.source(id);
        continue;
      }
      if (this.pending.size >= MAX_PENDING_PANES) return undefined;
      const task = this.capture(id, source, onRawLines, options).finally(() => this.pending.delete(id));
      this.pending.set(id, { key, task });
      return task;
    }
  }

  private remember(id: string, key: string, at: number, frame: TerminalSurfaceFrame): void {
    this.cached.delete(id);
    const bytes = cacheCharge(frame);
    if (bytes > CACHE_BYTES) return;
    let used = this.cachedBytes();
    for (const [oldId, entry] of this.cached) {
      if (this.cached.size < CACHED_FRAMES && used + bytes <= CACHE_BYTES) break;
      this.cached.delete(oldId);
      used -= entry.bytes;
    }
    this.cached.set(id, { key, at, bytes, frame });
  }

  private async capture(
    id: string,
    source: SurfaceSource,
    onRawLines?: (lines: readonly string[]) => void,
    options?: SurfaceReadOptions,
  ): Promise<TerminalSurfaceFrame | undefined> {
    if (this.active === CONCURRENT_CAPTURES) await new Promise<void>(resolve => this.waiters.push(resolve));
    else this.active++;
    try {
      const current = this.source(id);
      if (!current || current.runtime !== source.runtime || current.epoch !== source.epoch) return undefined;
      const at = performance.now();
      const captured = await captureSurfaceFrame(id, current, this.runTmux, () => this.nextFrameId(), this.captureMux, options);
      const after = this.source(id);
      if (!captured || !after || after.epoch !== current.epoch || after.runtime !== current.runtime) return undefined;
      const { frame, raw } = captured;
      onRawLines?.(raw);
      if (!current.bypassCache && !after.bypassCache && current.key === after.key) {
        this.remember(id, surfaceOptionsKey(after.key, options), at, frame);
      }
      return frame;
    } catch {
      // A missing pane, unsupported capture flags or a failed/oversized detached reply supplies no evidence.
      return undefined;
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }
}
