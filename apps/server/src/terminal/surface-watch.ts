import type { TerminalSurfaceFrame } from '../../../../packages/plugin-api/src/kit/surface-grid.js';
import type { Store } from '../store.js';
import type { MuxHost, MuxSurfaceFramePayload, MuxSurfaceWatchOptions } from './mux-host.js';
import { aggregateMuxWatchOptions } from './mux-surface.js';
import { surfaceBaseKey, type PaneInspector } from './pane-inspection.js';
import type { TerminalRuntime, TerminalSurfaceListener } from './shared.js';
import { surfaceOptionsKey } from './surface-frame.js';
import type { TerminalLock } from './terminal-lock.js';

const MAX_WATCH_RETRIES = 3;
const WATCH_RETRY_BASE_MS = 500;

interface SurfaceWatcherEntry {
  listeners: Set<{ fn: TerminalSurfaceListener; options?: MuxSurfaceWatchOptions }>;
  appliedKey?: string;
  appliedRuntime?: TerminalRuntime;
  confirmedRuntime?: TerminalRuntime;
  retryTimer?: NodeJS.Timeout;
  retryCount: number;
  rebuildingBaseline?: boolean;
  rebuildQueued?: boolean;
}

export interface SurfaceWatchHubDeps {
  store: Store;
  runtime: Map<string, TerminalRuntime>;
  muxHost: MuxHost;
  inspector: PaneInspector;
  locks: TerminalLock;
  isShuttingDown(): boolean;
  ensureRestored(id: string): Promise<void>;
  cancelIdleDetach(id: string): void;
  scheduleIdleDetach(id: string): void;
  readFreshSurfaceFrame(id: string): Promise<TerminalSurfaceFrame | undefined>;
}

/**
 * Owns reference-counted `watchSurface` subscriptions per terminal, aggregates options across
 * concurrent watchers, keeps `riffet-mux` synchronized, and seeds `SurfaceFrameCache`.
 */
export class SurfaceWatchHub {
  private readonly watchers = new Map<string, SurfaceWatcherEntry>();

  constructor(private readonly deps: SurfaceWatchHubDeps) {}

  hasWatchers(id: string): boolean {
    return Boolean(this.watchers.get(id)?.listeners.size);
  }

  delete(id: string): void {
    const entry = this.watchers.get(id);
    if (entry?.retryTimer) clearTimeout(entry.retryTimer);
    this.watchers.delete(id);
  }

  clear(): void {
    for (const entry of this.watchers.values()) {
      if (entry.retryTimer) clearTimeout(entry.retryTimer);
    }
    this.watchers.clear();
  }

  watch(
    id: string,
    listener: TerminalSurfaceListener,
    options?: MuxSurfaceWatchOptions,
  ): () => void {
    let entry = this.watchers.get(id);
    if (!entry) {
      entry = { listeners: new Set(), retryCount: 0 };
      this.watchers.set(id, entry);
    }
    const handle = { fn: listener, ...(options ? { options } : {}) };
    entry.listeners.add(handle);
    this.deps.cancelIdleDetach(id);

    const runtime = this.deps.runtime.get(id);
    if (runtime?.host === 'mux' && runtime.mux && !runtime.mux.isClosed) {
      this.applyAggregated(id, runtime, entry);
    } else if (!runtime) {
      void this.deps.ensureRestored(id).catch(() => undefined);
    }

    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      const current = this.watchers.get(id);
      if (!current) return;
      current.listeners.delete(handle);
      const liveRuntime = this.deps.runtime.get(id);
      if (current.listeners.size === 0) {
        if (current.retryTimer) clearTimeout(current.retryTimer);
        this.watchers.delete(id);
        if (liveRuntime?.host === 'mux') {
          liveRuntime.muxSurfaceWatchers = 0;
          if (liveRuntime.mux && !liveRuntime.mux.isClosed) {
            void this.deps.muxHost.unwatchSurface(liveRuntime.mux);
          }
        }
        this.deps.scheduleIdleDetach(id);
      } else if (liveRuntime?.host === 'mux' && liveRuntime.mux && !liveRuntime.mux.isClosed) {
        if (current.confirmedRuntime === liveRuntime) {
          liveRuntime.muxSurfaceWatchers = current.listeners.size;
        }
        this.applyAggregated(id, liveRuntime, current);
      }
    };
  }

  syncAttached(id: string, runtime: TerminalRuntime): void {
    if (runtime.host !== 'mux' || !runtime.mux || runtime.mux.isClosed) return;
    const entry = this.watchers.get(id);
    if (!entry?.listeners.size) {
      runtime.muxSurfaceWatchers = 0;
      return;
    }
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = undefined;
    }
    entry.retryCount = 0;
    this.applyAggregated(id, runtime, entry, true);
  }

  handleFrame(
    id: string,
    runtime: TerminalRuntime,
    payload: MuxSurfaceFramePayload,
    reason?: string,
  ): void {
    if (this.deps.isShuttingDown() || this.deps.runtime.get(id) !== runtime) return;
    const info = this.deps.store.findTerminal(id);
    if (!info || info.state === 'exited') return;
    const isCurrentRevision = payload.outputRevision === undefined
      || (Number.isFinite(payload.outputRevision) && payload.outputRevision >= runtime.outputRevision);
    if (typeof payload.outputRevision === 'number' && Number.isFinite(payload.outputRevision)) {
      runtime.outputRevision = Math.max(runtime.outputRevision, payload.outputRevision);
    }
    const built = this.muxApplyOrRebuild(id, info.epoch, runtime, payload);
    if (!built) return;
    const { frame } = built;
    this.injectAndDispatch(id, info.epoch, runtime, frame, isCurrentRevision, reason);
  }

  private muxApplyOrRebuild(
    id: string,
    epoch: number,
    runtime: TerminalRuntime,
    payload: MuxSurfaceFramePayload,
  ): { frame: TerminalSurfaceFrame; raw: readonly string[] } | undefined {
    const built = this.deps.muxHost.applySurfacePayload(
      id,
      epoch,
      payload,
      () => this.deps.inspector.surfaceFrames.nextFrameId(),
      runtime,
    );
    if (built) return built;
    if (payload.delta === true) {
      const entry = this.watchers.get(id);
      if (entry) {
        if (entry.rebuildingBaseline) {
          entry.rebuildQueued = true;
        } else {
          this.rebuildBaselineAndNotify(id, runtime, entry);
        }
      }
    }
    return undefined;
  }

  private rebuildBaselineAndNotify(
    id: string,
    runtime: TerminalRuntime,
    entry: SurfaceWatcherEntry,
  ): void {
    entry.rebuildingBaseline = true;
    entry.rebuildQueued = false;
    this.deps.muxHost.invalidateSurfaceCache(id);
    void this.deps.readFreshSurfaceFrame(id)
      .then(frame => {
        if (!frame || this.deps.isShuttingDown() || this.deps.runtime.get(id) !== runtime || this.watchers.get(id) !== entry) return;
        const info = this.deps.store.findTerminal(id);
        if (!info || info.state === 'exited' || frame.epoch !== info.epoch) return;
        // A newer push may have arrived while the full-frame request was in flight.
        if (frame.outputRevision !== undefined) {
          if (!Number.isFinite(frame.outputRevision) || frame.outputRevision < runtime.outputRevision) return;
          runtime.outputRevision = frame.outputRevision;
        }
        this.injectAndDispatch(id, info.epoch, runtime, frame, true, 'baseline_rebuilt');
      })
      .catch(() => undefined)
      .finally(() => {
        entry.rebuildingBaseline = false;
        if (entry.rebuildQueued && this.watchers.get(id) === entry && entry.listeners.size > 0
          && !this.deps.isShuttingDown() && this.deps.runtime.get(id) === runtime) {
          this.rebuildBaselineAndNotify(id, runtime, entry);
        }
      });
  }

  private injectAndDispatch(
    id: string,
    epoch: number,
    runtime: TerminalRuntime,
    frame: TerminalSurfaceFrame,
    isCurrentRevision: boolean,
    reason?: string,
  ): void {
    const entry = this.watchers.get(id);
    const generation = this.deps.locks.surfaceGeneration(id);
    if (isCurrentRevision && generation !== undefined) {
      const { key: baseKey, bypassCache } = surfaceBaseKey(epoch, 'mux', runtime, generation);
      if (!bypassCache) {
        // Key by the actual overscan carried on this frame so a 0-overscan frame never poisons an overscan cache key.
        const actualOverscan = (frame.overscanAbove ?? 0) > 0 || (frame.overscanBelow ?? 0) > 0
          ? { overscanAbove: frame.overscanAbove, overscanBelow: frame.overscanBelow }
          : undefined;
        const key = surfaceOptionsKey(baseKey, actualOverscan);
        this.deps.inspector.surfaceFrames.inject(id, key, frame);
      }
    }
    if (!entry?.listeners.size) return;
    for (const handle of [...entry.listeners]) {
      try {
        handle.fn(frame, reason);
      } catch {
        // Surface listeners are advisory; one throwing listener must not interrupt the rest.
      }
    }
  }

  private applyAggregated(
    id: string,
    runtime: TerminalRuntime,
    entry: SurfaceWatcherEntry,
    force = false,
  ): void {
    if (runtime.host !== 'mux' || !runtime.mux || runtime.mux.isClosed) return;
    const merged = aggregateMuxWatchOptions(entry.listeners);
    const key = JSON.stringify(merged ?? null);
    if (!force && entry.appliedKey === key && entry.appliedRuntime === runtime) return;
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = undefined;
    }
    entry.appliedKey = key;
    entry.appliedRuntime = runtime;
    void this.deps.muxHost.watchSurface(runtime.mux, merged).then(
      () => {
        const latest = this.watchers.get(id);
        if (latest === entry && latest.appliedKey === key && latest.appliedRuntime === runtime && this.deps.runtime.get(id) === runtime) {
          latest.confirmedRuntime = runtime;
          latest.retryCount = 0;
          runtime.muxSurfaceWatchers = latest.listeners.size;
        }
      },
      () => {
        const latest = this.watchers.get(id);
        if (latest !== entry || latest.appliedKey !== key || latest.appliedRuntime !== runtime) return;
        latest.appliedKey = undefined;
        latest.appliedRuntime = undefined;
        if (latest.confirmedRuntime !== runtime && this.deps.runtime.get(id) === runtime) {
          runtime.muxSurfaceWatchers = 0;
        }
        if (latest.listeners.size > 0 && latest.retryCount < MAX_WATCH_RETRIES
          && !this.deps.isShuttingDown() && this.deps.runtime.get(id) === runtime
          && runtime.mux && !runtime.mux.isClosed) {
          latest.retryCount += 1;
          const delayMs = WATCH_RETRY_BASE_MS * latest.retryCount;
          latest.retryTimer = setTimeout(() => {
            latest.retryTimer = undefined;
            if (this.watchers.get(id) === latest && latest.listeners.size > 0
              && !this.deps.isShuttingDown() && this.deps.runtime.get(id) === runtime) {
              this.applyAggregated(id, runtime, latest, true);
            }
          }, delayMs);
          latest.retryTimer.unref?.();
        }
      },
    );
  }
}
