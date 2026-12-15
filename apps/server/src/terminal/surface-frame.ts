import type { TerminalHostKind } from '../../../../packages/contracts/src/index.js';
import { TERMINAL_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { TerminalSurfaceFrame } from '../../../../packages/plugin-api/src/kit/surface-grid.js';
import { SCREEN_CACHE_MS, type TerminalRuntime } from './shared.js';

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
  if (frame.overscanBelowRows?.length) {
    for (const row of frame.overscanBelowRows) {
      bytes += 64 + row.text.length * 2;
    }
  }
  return bytes;
}

/** Owns only short-lived captures. A queued read resolves its source again before sampling `riffet-mux`. */
export class SurfaceFrameCache {
  private readonly cached = new Map<string, { key: string; at: number; bytes: number; frame: TerminalSurfaceFrame }>();
  private readonly pending = new Map<string, { key: string; task: Promise<TerminalSurfaceFrame | undefined> }>();
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  private lastId = 0;

  constructor(
    private readonly source: (id: string) => SurfaceSource | undefined,
    private readonly captureMux: MuxSurfaceCapture,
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
      const captured = await this.captureMux(id, current, () => this.nextFrameId(), options);
      const after = this.source(id);
      if (!captured || !after || after.epoch !== current.epoch || after.runtime !== current.runtime) return undefined;
      const { frame, raw } = captured;
      onRawLines?.(raw);
      if (!current.bypassCache && !after.bypassCache && current.key === after.key) {
        this.remember(id, surfaceOptionsKey(after.key, options), at, frame);
      }
      return frame;
    } catch {
      return undefined;
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }
}
