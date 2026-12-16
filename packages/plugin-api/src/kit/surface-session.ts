import type { AwakeClock } from './awake-clock.js';
import { AppError } from './errors.js';
import { isAfterWriteReceipt } from './surface-actuator.js';
import type { TerminalSurfaceFrame, TerminalWriteReceipt } from './surface-grid.js';
import {
  SurfaceTracker,
  surfaceFrameFromString,
  type SurfaceObservationContext,
  type SurfaceReading,
  type TuiSurfaceProfile,
} from './surface.js';
import { waitFor } from './wait-for.js';

export interface SurfaceWatchOptions {
  readonly mode?: 'sync_or_quiet' | 'sync_only' | 'quiet_only';
  readonly quietMs?: number;
  readonly maxIntervalMs?: number;
  readonly deltaOnly?: boolean;
  readonly overscanAbove?: number;
  readonly overscanBelow?: number;
  readonly watchRowsFromBottom?: number;
}

/** Minimal structural terminal port accepted by both core `TerminalService` and plugin `AgentTerminals`. */
export interface SurfaceTerminalPort {
  surfaceFrame?(
    terminalId: string,
    options?: { fresh?: boolean; overscanAbove?: number; overscanBelow?: number },
  ): Promise<TerminalSurfaceFrame | undefined>;
  watchSurface?(
    terminalId: string,
    listener: (frame: TerminalSurfaceFrame, reason?: string) => void,
    options?: SurfaceWatchOptions,
  ): () => void;
  /** True when `watchSurface` for this terminal is backed by real host pushes. */
  supportsSurfaceWatch?(terminalId: string): boolean;
  screen?(terminalId: string, options?: { fresh?: boolean; styled?: boolean }): Promise<string | undefined>;
}

/** Minimal lock-held terminal control port accepted by both core and plugin interaction callbacks. */
export interface SurfaceControlPort {
  surfaceFrame?(options?: { overscanAbove?: number; overscanBelow?: number }): Promise<TerminalSurfaceFrame | undefined>;
  screen(options?: { styled?: boolean }): Promise<string | undefined>;
}

export interface SurfaceBinding {
  readonly id: string;
  readonly epoch: number;
  readonly paneId?: string;
  readonly streamId?: string;
}

export interface SurfaceCaptureOptions {
  readonly fresh?: boolean;
  readonly overscanAbove?: number;
  readonly overscanBelow?: number;
  readonly control?: SurfaceControlPort;
  readonly throwOnStale?: boolean;
}

export interface SurfaceResolveOptions {
  readonly observe?: boolean;
  readonly nativeTurnOpen?: boolean;
  readonly expectedOwnedText?: string;
  readonly allowPlainPlaceholder?: boolean;
}

export type SurfaceReadOptions = SurfaceCaptureOptions & SurfaceResolveOptions;

export interface SurfaceWatchSubscriptionOptions extends SurfaceWatchOptions {
  readonly fallbackPollMs?: number;
  readonly getBinding?: () => Promise<SurfaceBinding | undefined> | SurfaceBinding | undefined;
  /** Invoked once after an owned `withInteraction` completes if passive frames were suppressed while it ran. */
  readonly onResume?: () => void;
}

export interface SurfaceWatchResolvedEvent {
  readonly frame: TerminalSurfaceFrame;
  readonly reading: SurfaceReading;
  readonly reason?: string;
}

export interface SurfaceWatchResolvedOptions extends Omit<SurfaceWatchSubscriptionOptions, 'getBinding'> {
  readonly resolveOptions?:
    | SurfaceResolveOptions
    | ((frame: TerminalSurfaceFrame, binding: SurfaceBinding) => SurfaceResolveOptions);
  /** Whether pushed frames advance `SurfaceTracker` temporal history (defaults to `true`). */
  readonly observe?: boolean;
}

export interface SurfaceWaitForFrameOptions {
  readonly control?: SurfaceControlPort;
  readonly timeoutMs: number;
  readonly fallbackIntervalMs?: number;
  readonly afterFrameId?: number;
  readonly afterRevision?: number;
  /** Require frames strictly newer than this host write receipt (`outputRevision` or `surfaceEpoch`). */
  readonly afterReceipt?: TerminalWriteReceipt;
  readonly stableMs?: number;
  readonly observe?: boolean;
  readonly context?: SurfaceObservationContext;
  readonly signal?: AbortSignal;
  readonly watchOptions?: SurfaceWatchOptions;
  readonly overscanAbove?: number;
  readonly overscanBelow?: number;
  readonly throwOnStale?: boolean;
}

export interface SurfaceSessionOptions {
  readonly unknownEscalationMs?: number;
  readonly clock?: Pick<AwakeClock, 'elapsedSince'>;
  readonly allowPlainPlaceholder?: boolean;
  readonly staleError?: (binding: SurfaceBinding, frame: TerminalSurfaceFrame) => Error;
}

const ANSI_SGR = /\x1b\[[0-9:;]*m/;
const WAIT_ABORT = Symbol('surface wait abort');

function matchesBinding(frame: TerminalSurfaceFrame, binding: SurfaceBinding): boolean {
  if (frame.terminalId !== binding.id || frame.epoch !== binding.epoch) return false;
  if (binding.paneId !== undefined && frame.paneId !== binding.paneId) return false;
  if (binding.streamId !== undefined && frame.streamId !== binding.streamId) return false;
  return true;
}

function staleReading(): SurfaceReading {
  return {
    zones: {},
    keyboard: 'unknown',
    foreground: 'unknown',
    background: 'unknown',
    draft: 'unknown',
    reason: 'stale_frame',
    escalationReady: false,
  };
}

function missingReading(): SurfaceReading {
  return {
    zones: {},
    keyboard: 'unknown',
    foreground: 'unknown',
    background: 'unknown',
    draft: 'unknown',
    reason: 'missing_composer',
    escalationReady: false,
  };
}

function extractWatchOptions(options: SurfaceWatchOptions): SurfaceWatchOptions | undefined {
  const out: {
    mode?: SurfaceWatchOptions['mode'];
    quietMs?: number;
    maxIntervalMs?: number;
    deltaOnly?: boolean;
    overscanAbove?: number;
    overscanBelow?: number;
    watchRowsFromBottom?: number;
  } = {};
  if (options.mode !== undefined) out.mode = options.mode;
  if (options.quietMs !== undefined) out.quietMs = options.quietMs;
  if (options.maxIntervalMs !== undefined) out.maxIntervalMs = options.maxIntervalMs;
  if (options.deltaOnly !== undefined) out.deltaOnly = options.deltaOnly;
  if (options.overscanAbove !== undefined) out.overscanAbove = options.overscanAbove;
  if (options.overscanBelow !== undefined) out.overscanBelow = options.overscanBelow;
  if (options.watchRowsFromBottom !== undefined) out.watchRowsFromBottom = options.watchRowsFromBottom;
  return Object.keys(out).length > 0 ? out : undefined;
}

interface ObservedFrameMark {
  readonly terminalId: string;
  readonly epoch: number;
  readonly paneId: string;
  readonly streamId?: string;
  readonly frameId: number;
}

function sameObservedScope(mark: ObservedFrameMark, frame: TerminalSurfaceFrame): boolean {
  return mark.terminalId === frame.terminalId
    && mark.epoch === frame.epoch
    && mark.paneId === frame.paneId
    && mark.streamId === frame.streamId;
}

/**
 * Per-binding surface coordinator owning a `SurfaceTracker`, monotonic fallback frame ids,
 * binding-safe captures, and optional `watchSurface` subscriptions / wake helpers.
 */
export class SurfaceSession {
  /** The session's single observation history, also used by driver-specific frame parsers. */
  readonly tracker: SurfaceTracker;
  private readonly watchers = new Set<() => void>();
  private readonly passiveResumers = new Set<() => void>();
  private interactionDepth = 0;
  private fallbackFrameId = 0;
  private lastObserved?: ObservedFrameMark;

  constructor(
    private readonly port: SurfaceTerminalPort,
    private readonly profile: TuiSurfaceProfile,
    private readonly options: SurfaceSessionOptions = {},
  ) {
    this.tracker = new SurfaceTracker(profile, options.unknownEscalationMs, options.clock);
  }

  /** True while an owned write transaction (`withInteraction`) is active on this session. */
  get isInteracting(): boolean {
    return this.interactionDepth > 0;
  }

  /**
   * Runs an owned terminal write transaction while suppressing passive `watch()` callbacks and
   * `observePushed()` consumption. Frames captured or pushed during the transaction advance the
   * monotonic observation barrier so stale mid-interaction frames cannot replay after exit.
   */
  async withInteraction<T>(fn: () => Promise<T>): Promise<T> {
    this.interactionDepth += 1;
    try {
      return await fn();
    } finally {
      this.interactionDepth -= 1;
      if (this.interactionDepth === 0 && this.passiveResumers.size > 0) {
        const resumers = [...this.passiveResumers];
        this.passiveResumers.clear();
        for (const resume of resumers) resume();
      }
    }
  }

  private recordObserved(frame: TerminalSurfaceFrame): void {
    if (
      !this.lastObserved
      || !sameObservedScope(this.lastObserved, frame)
      || frame.frameId > this.lastObserved.frameId
    ) {
      this.lastObserved = {
        terminalId: frame.terminalId,
        epoch: frame.epoch,
        paneId: frame.paneId,
        ...(frame.streamId !== undefined ? { streamId: frame.streamId } : {}),
        frameId: frame.frameId,
      };
    }
  }

  private staleError(binding: SurfaceBinding, frame: TerminalSurfaceFrame): Error {
    return this.options.staleError?.(binding, frame)
      ?? new AppError('TERMINAL_INTERACTION_STALE', 'The terminal binding changed during surface capture', 409);
  }

  private fallbackFrame(raw: string, binding: SurfaceBinding): TerminalSurfaceFrame {
    const frame = surfaceFrameFromString(raw, {
      styleAvailable: ANSI_SGR.test(raw),
      terminalId: binding.id,
      paneId: binding.paneId ?? binding.id,
      epoch: binding.epoch,
      frameId: ++this.fallbackFrameId,
      capturedAt: Date.now(),
    });
    return binding.streamId !== undefined ? { ...frame, streamId: binding.streamId } : frame;
  }

  async capture(
    binding: SurfaceBinding,
    options: SurfaceCaptureOptions = {},
  ): Promise<TerminalSurfaceFrame | undefined> {
    const { fresh = true, overscanAbove, overscanBelow, control, throwOnStale = false } = options;
    const overscan = overscanAbove !== undefined || overscanBelow !== undefined
      ? {
          ...(overscanAbove !== undefined ? { overscanAbove } : {}),
          ...(overscanBelow !== undefined ? { overscanBelow } : {}),
        }
      : undefined;

    if (control?.surfaceFrame) {
      const frame = overscan ? await control.surfaceFrame(overscan) : await control.surfaceFrame();
      if (!frame) return undefined;
      if (!matchesBinding(frame, binding)) {
        if (throwOnStale) throw this.staleError(binding, frame);
        return undefined;
      }
      if (this.interactionDepth > 0) this.recordObserved(frame);
      return frame;
    }

    if (!control && this.port.surfaceFrame) {
      const frame = await this.port.surfaceFrame(binding.id, { fresh, ...overscan });
      if (!frame) return undefined;
      if (!matchesBinding(frame, binding)) {
        if (throwOnStale) throw this.staleError(binding, frame);
        return undefined;
      }
      if (this.interactionDepth > 0) this.recordObserved(frame);
      return frame;
    }

    const raw = control
      ? await control.screen({ styled: true })
      : await this.port.screen?.(binding.id, { fresh, styled: true });
    if (raw === undefined) return undefined;
    const fallback = this.fallbackFrame(raw, binding);
    if (this.interactionDepth > 0) this.recordObserved(fallback);
    return fallback;
  }

  resolve(
    frame: TerminalSurfaceFrame,
    binding: SurfaceBinding,
    options: SurfaceResolveOptions = {},
  ): { frame: TerminalSurfaceFrame; reading: SurfaceReading } {
    if (!matchesBinding(frame, binding)) {
      return { frame, reading: staleReading() };
    }
    const allowPlain = options.allowPlainPlaceholder ?? this.options.allowPlainPlaceholder;
    const context: SurfaceObservationContext = {
      nativeTurnOpen: options.nativeTurnOpen ?? false,
      ...(options.expectedOwnedText !== undefined ? { expectedOwnedText: options.expectedOwnedText } : {}),
      ...(allowPlain ? { allowPlainPlaceholder: true } : {}),
    };
    const reading = options.observe
      ? this.tracker.observe(frame, context)
      : this.tracker.readCurrent(frame, context);
    if (options.observe || this.interactionDepth > 0) this.recordObserved(frame);
    return { frame, reading };
  }

  /**
   * Observe a host-pushed `TerminalSurfaceFrame` directly without re-capturing.
   * Returns `undefined` when an owned interaction is active, the binding mismatches,
   * or `frame.frameId` is not newer than the last observed frame.
   */
  observePushed(
    frame: TerminalSurfaceFrame,
    binding: SurfaceBinding,
    options: SurfaceResolveOptions = {},
  ): { frame: TerminalSurfaceFrame; reading: SurfaceReading } | undefined {
    if (this.interactionDepth > 0) return undefined;
    if (!matchesBinding(frame, binding)) return undefined;
    if (this.lastObserved && sameObservedScope(this.lastObserved, frame) && frame.frameId <= this.lastObserved.frameId) {
      return undefined;
    }
    const allowPlain = options.allowPlainPlaceholder ?? this.options.allowPlainPlaceholder;
    const context: SurfaceObservationContext = {
      nativeTurnOpen: options.nativeTurnOpen ?? false,
      ...(options.expectedOwnedText !== undefined ? { expectedOwnedText: options.expectedOwnedText } : {}),
      ...(allowPlain ? { allowPlainPlaceholder: true } : {}),
    };
    const observe = options.observe ?? true;
    const reading = observe
      ? this.tracker.observe(frame, context)
      : this.tracker.readCurrent(frame, context);
    if (observe) this.recordObserved(frame);
    return { frame, reading };
  }

  async read(
    binding: SurfaceBinding,
    options: SurfaceReadOptions = {},
  ): Promise<{ frame?: TerminalSurfaceFrame; reading: SurfaceReading }> {
    const frame = await this.capture(binding, options);
    if (frame) return this.resolve(frame, binding, options);
    const reading = options.observe
      ? this.tracker.observeMissing(binding.id, binding.epoch, Date.now())
      : missingReading();
    return { reading };
  }

  private canPushWatch(terminalId: string): boolean {
    if (!this.port.watchSurface) return false;
    return this.port.supportsSurfaceWatch ? this.port.supportsSurfaceWatch(terminalId) : true;
  }

  watch(
    terminalId: string,
    onFrame: (frame: TerminalSurfaceFrame, reason?: string) => void,
    options: SurfaceWatchSubscriptionOptions = {},
  ): () => void {
    const watchOpts = extractWatchOptions({
      ...(options.watchRowsFromBottom === undefined && this.profile.watchRowsFromBottom !== undefined
        ? { watchRowsFromBottom: this.profile.watchRowsFromBottom }
        : {}),
      ...options,
    });
    if (this.canPushWatch(terminalId)) {
      let active = true;
      const resume = options.onResume ? () => { if (active) options.onResume!(); } : undefined;
      const unsubscribe = this.port.watchSurface!(terminalId, (frame, reason) => {
        if (!active) return;
        if (this.interactionDepth > 0) {
          this.recordObserved(frame);
          if (resume) this.passiveResumers.add(resume);
          return;
        }
        onFrame(frame, reason);
      }, watchOpts);
      const stop = () => {
        if (!active) return;
        active = false;
        if (resume) this.passiveResumers.delete(resume);
        this.watchers.delete(stop);
        unsubscribe();
      };
      this.watchers.add(stop);
      return stop;
    }

    const { fallbackPollMs, getBinding } = options;
    if (!fallbackPollMs || fallbackPollMs <= 0 || !getBinding) return () => {};

    let active = true;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const resume = options.onResume ? () => { if (active) options.onResume!(); } : undefined;
    const schedule = () => {
      if (!active) return;
      timer = setTimeout(() => {
        timer = undefined;
        void tick();
      }, fallbackPollMs);
      timer.unref?.();
    };
    const tick = async () => {
      if (!active || inFlight) return;
      if (this.interactionDepth > 0) {
        if (resume) this.passiveResumers.add(resume);
        schedule();
        return;
      }
      inFlight = true;
      try {
        const binding = await getBinding();
        if (!active || !binding || binding.id !== terminalId || this.interactionDepth > 0) return;
        const frame = await this.capture(binding, {
          fresh: true,
          overscanAbove: watchOpts?.overscanAbove,
          overscanBelow: watchOpts?.overscanBelow,
        });
        if (active && frame && this.interactionDepth === 0) onFrame(frame, 'poll');
      } catch {
        // Best-effort fallback poll; next tick retries unless disposed.
      } finally {
        inFlight = false;
        if (active) schedule();
      }
    };
    schedule();
    const stop = () => {
      if (!active) return;
      active = false;
      if (resume) this.passiveResumers.delete(resume);
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      this.watchers.delete(stop);
    };
    this.watchers.add(stop);
    return stop;
  }

  /**
   * Subscribe via `watch()` using `profile.watchRowsFromBottom` and `profile.overscanAbove` defaults
   * (unless explicitly overridden) and deliver resolved readings directly from pushed frames.
   */
  watchResolved(
    terminalId: string,
    getBinding: () => Promise<SurfaceBinding | undefined> | SurfaceBinding | undefined,
    onReading: (event: SurfaceWatchResolvedEvent) => void,
    options: SurfaceWatchResolvedOptions = {},
  ): () => void {
    const { resolveOptions, observe = true, ...watchRest } = options;
    const mergedWatchOptions: SurfaceWatchSubscriptionOptions = {
      ...watchRest,
      ...(watchRest.overscanAbove === undefined && this.profile.overscanAbove !== undefined
        ? { overscanAbove: this.profile.overscanAbove }
        : {}),
      ...(watchRest.watchRowsFromBottom === undefined && this.profile.watchRowsFromBottom !== undefined
        ? { watchRowsFromBottom: this.profile.watchRowsFromBottom }
        : {}),
      getBinding,
    };
    let active = true;
    const deliver = (frame: TerminalSurfaceFrame, binding: SurfaceBinding | undefined, reason?: string) => {
      if (!active || !binding || binding.id !== terminalId) return;
      const perFrameOpts = typeof resolveOptions === 'function'
        ? resolveOptions(frame, binding)
        : resolveOptions;
      const mergedResolve: SurfaceResolveOptions = {
        ...perFrameOpts,
        observe: perFrameOpts?.observe ?? observe,
      };
      const resolved = mergedResolve.observe
        ? this.observePushed(frame, binding, mergedResolve)
        : (matchesBinding(frame, binding) ? this.resolve(frame, binding, mergedResolve) : undefined);
      if (resolved) {
        onReading({ ...resolved, ...(reason !== undefined ? { reason } : {}) });
      }
    };
    const stop = this.watch(terminalId, (frame, reason) => {
      const maybeBinding = getBinding();
      if (maybeBinding && typeof (maybeBinding as PromiseLike<SurfaceBinding | undefined>).then === 'function') {
        void Promise.resolve(maybeBinding).then(binding => deliver(frame, binding, reason)).catch(() => {});
      } else {
        deliver(frame, maybeBinding as SurfaceBinding | undefined, reason);
      }
    }, mergedWatchOptions);
    return () => {
      active = false;
      stop();
    };
  }

  /** Returns a `waitFor`-compatible wake function backed by `port.watchSurface`, or `undefined` when unavailable. */
  createWake(terminalId: string, options?: SurfaceWatchOptions): ((notify: () => void) => () => void) | undefined {
    if (!this.canPushWatch(terminalId)) return undefined;
    const watchOpts = options ? extractWatchOptions(options) : undefined;
    return notify => {
      let active = true;
      const unsubscribe = this.port.watchSurface!(terminalId, () => {
        if (active) notify();
      }, watchOpts);
      const stop = () => {
        if (!active) return;
        active = false;
        this.watchers.delete(stop);
        unsubscribe();
      };
      this.watchers.add(stop);
      return stop;
    };
  }

  async waitForFrame<T>(
    binding: SurfaceBinding,
    predicate: (frame: TerminalSurfaceFrame, reading: SurfaceReading) => T | false | undefined,
    options: SurfaceWaitForFrameOptions,
  ): Promise<{ value: T; frame: TerminalSurfaceFrame; reading: SurfaceReading } | undefined> {
    const {
      control,
      timeoutMs,
      afterFrameId,
      afterRevision,
      afterReceipt,
      stableMs,
      observe = false,
      context,
      signal,
      watchOptions,
      overscanAbove,
      overscanBelow,
      throwOnStale = false,
    } = options;
    const pushSupported = this.canPushWatch(binding.id);
    const fallbackIntervalMs = options.fallbackIntervalMs ?? (pushSupported ? 250 : 80);

    let pushedFrame: TerminalSurfaceFrame | undefined;
    let fatalError: unknown;
    let stableSinceWall: number | undefined;
    let stableSinceFrame: number | undefined;
    const disposeController = new AbortController();
    const cancelOnDispose = () => disposeController.abort();
    this.watchers.add(cancelOnDispose);
    const combinedSignal = signal
      ? AbortSignal.any([signal, disposeController.signal])
      : disposeController.signal;

    const mergedWatchOpts = extractWatchOptions({
      ...watchOptions,
      ...(overscanAbove !== undefined ? { overscanAbove } : {}),
      ...(overscanBelow !== undefined ? { overscanBelow } : {}),
    });
    const wantedAbove = overscanAbove ?? watchOptions?.overscanAbove ?? 0;
    const wantedBelow = overscanBelow ?? watchOptions?.overscanBelow ?? 0;

    const wake = pushSupported
      ? (notify: () => void) => {
          let active = true;
          const unsubscribe = this.port.watchSurface!(binding.id, frame => {
            if (!active) return;
            if (!control) {
              if (!matchesBinding(frame, binding)) {
                if (throwOnStale) fatalError = this.staleError(binding, frame);
              } else if ((frame.overscanAbove ?? 0) >= wantedAbove && (frame.overscanBelow ?? 0) >= wantedBelow) {
                pushedFrame = frame;
              }
            }
            notify();
          }, mergedWatchOpts);
          const stop = () => {
            if (!active) return;
            active = false;
            this.watchers.delete(stop);
            unsubscribe();
          };
          this.watchers.add(stop);
          return stop;
        }
      : undefined;

    try {
      const result = await waitFor<{ value: T; frame: TerminalSurfaceFrame; reading: SurfaceReading } | typeof WAIT_ABORT>(
        async () => {
          if (fatalError !== undefined || disposeController.signal.aborted) return WAIT_ABORT;
          let frame: TerminalSurfaceFrame | undefined;
          if (pushedFrame !== undefined) {
            frame = pushedFrame;
            pushedFrame = undefined;
          } else {
            try {
              frame = await this.capture(binding, {
                fresh: true,
                control,
                overscanAbove,
                overscanBelow,
                throwOnStale,
              });
            } catch (error) {
              fatalError = error;
              return WAIT_ABORT;
            }
          }
          if (!frame) return false;
          if (afterFrameId !== undefined && frame.frameId <= afterFrameId) return false;
          if (afterRevision !== undefined && (frame.outputRevision === undefined || frame.outputRevision <= afterRevision)) {
            return false;
          }
          if (afterReceipt !== undefined && !isAfterWriteReceipt(frame, afterReceipt)) {
            return false;
          }
          if (frame.syncActive === true) return false;

          const resolvedContext: SurfaceObservationContext = context ?? {
            nativeTurnOpen: false,
            ...(this.options.allowPlainPlaceholder ? { allowPlainPlaceholder: true } : {}),
          };
          const reading = observe
            ? this.tracker.observe(frame, resolvedContext)
            : this.tracker.readCurrent(frame, resolvedContext);
          if (observe) this.recordObserved(frame);
          const value = predicate(frame, reading);
          if (value === false || value === undefined) {
            stableSinceWall = undefined;
            stableSinceFrame = undefined;
            return false;
          }
          if (!stableMs || stableMs <= 0) return { value, frame, reading };
          if (frame.coverage === 'continuous' && frame.quietMs !== undefined && frame.quietMs >= stableMs) {
            return { value, frame, reading };
          }
          const now = Date.now();
          stableSinceWall ??= now;
          stableSinceFrame ??= frame.capturedAt;
          if (Math.max(now - stableSinceWall, frame.capturedAt - stableSinceFrame) >= stableMs) {
            return { value, frame, reading };
          }
          return false;
        },
        { timeoutMs, intervalMs: fallbackIntervalMs, wake, signal: combinedSignal },
      );

      if (fatalError !== undefined) throw fatalError;
      return result === WAIT_ABORT ? undefined : result;
    } finally {
      this.watchers.delete(cancelOnDispose);
    }
  }

  reset(): void {
    this.tracker.reset();
    this.lastObserved = undefined;
  }

  /** Unsubscribes all active `watch` / `createWake` registrations owned by this session. */
  dispose(): void {
    this.passiveResumers.clear();
    for (const stop of [...this.watchers]) stop();
    this.watchers.clear();
  }
}
