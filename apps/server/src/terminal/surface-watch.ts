import type { Store } from '../store.js';
import type { MuxHost, MuxSurfaceFramePayload, MuxSurfaceWatchOptions } from './mux-host.js';
import { aggregateMuxWatchOptions } from './mux-surface.js';
import { surfaceBaseKey, type PaneInspector } from './pane-inspection.js';
import type { TerminalRuntime, TerminalSurfaceListener } from './shared.js';
import { surfaceOptionsKey } from './surface-frame.js';
import type { TerminalLock } from './terminal-lock.js';

interface SurfaceWatcherEntry {
  listeners: Set<{ fn: TerminalSurfaceListener; options?: MuxSurfaceWatchOptions }>;
  appliedKey?: string;
  rebuildingBaseline?: boolean;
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
  readFreshSurfaceFrame(id: string): Promise<unknown>;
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
    this.watchers.delete(id);
  }

  clear(): void {
    this.watchers.clear();
  }

  watch(
    id: string,
    listener: TerminalSurfaceListener,
    options?: MuxSurfaceWatchOptions,
  ): () => void {
    let entry = this.watchers.get(id);
    if (!entry) {
      entry = { listeners: new Set() };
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
      if (liveRuntime?.host === 'mux') {
        liveRuntime.muxSurfaceWatchers = current.listeners.size;
      }
      if (current.listeners.size === 0) {
        this.watchers.delete(id);
        if (liveRuntime?.host === 'mux' && liveRuntime.mux && !liveRuntime.mux.isClosed) {
          void this.deps.muxHost.unwatchSurface(liveRuntime.mux);
        }
        this.deps.scheduleIdleDetach(id);
      } else if (liveRuntime?.host === 'mux' && liveRuntime.mux && !liveRuntime.mux.isClosed) {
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
    const built = this.deps.muxHost.applySurfacePayload(
      id,
      info.epoch,
      payload,
      () => this.deps.inspector.surfaceFrames.nextFrameId(),
      runtime,
    );
    if (!built) {
      if (payload.delta === true) {
        const entry = this.watchers.get(id);
        if (entry && !entry.rebuildingBaseline) {
          entry.rebuildingBaseline = true;
          this.deps.muxHost.invalidateSurfaceCache(id);
          void this.deps.readFreshSurfaceFrame(id)
            .catch(() => undefined)
            .finally(() => { entry.rebuildingBaseline = false; });
        }
      }
      return;
    }
    const { frame } = built;
    const entry = this.watchers.get(id);
    const generation = this.deps.locks.surfaceGeneration(id);
    if (isCurrentRevision && generation !== undefined) {
      const { key: baseKey, bypassCache } = surfaceBaseKey(info.epoch, 'mux', runtime, generation);
      if (!bypassCache) {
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
    runtime.muxSurfaceWatchers = entry.listeners.size;
    const merged = aggregateMuxWatchOptions(entry.listeners);
    const key = JSON.stringify(merged ?? null);
    if (!force && entry.appliedKey === key) return;
    entry.appliedKey = key;
    void this.deps.muxHost.watchSurface(runtime.mux, merged).catch(() => {
      const latest = this.watchers.get(id);
      if (latest === entry && latest.appliedKey === key) latest.appliedKey = undefined;
    });
  }
}
