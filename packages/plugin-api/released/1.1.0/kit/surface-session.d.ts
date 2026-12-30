import type { AwakeClock } from './awake-clock.js';
import type { TerminalSurfaceFrame, TerminalWriteReceipt } from './surface-grid.js';
import { SurfaceTracker, type SurfaceObservationContext, type SurfaceReading, type TuiSurfaceProfile } from './surface.js';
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
    surfaceFrame?(terminalId: string, options?: {
        fresh?: boolean;
        overscanAbove?: number;
        overscanBelow?: number;
    }): Promise<TerminalSurfaceFrame | undefined>;
    watchSurface?(terminalId: string, listener: (frame: TerminalSurfaceFrame, reason?: string) => void, options?: SurfaceWatchOptions): () => void;
    /** True when `watchSurface` for this terminal is backed by real host pushes. */
    supportsSurfaceWatch?(terminalId: string): boolean;
    screen?(terminalId: string, options?: {
        fresh?: boolean;
        styled?: boolean;
    }): Promise<string | undefined>;
}
/** Minimal lock-held terminal control port accepted by both core and plugin interaction callbacks. */
export interface SurfaceControlPort {
    surfaceFrame?(options?: {
        overscanAbove?: number;
        overscanBelow?: number;
    }): Promise<TerminalSurfaceFrame | undefined>;
    screen(options?: {
        styled?: boolean;
    }): Promise<string | undefined>;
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
    readonly resolveOptions?: SurfaceResolveOptions | ((frame: TerminalSurfaceFrame, binding: SurfaceBinding) => SurfaceResolveOptions);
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
/**
 * Per-binding surface coordinator owning a `SurfaceTracker`, monotonic fallback frame ids,
 * binding-safe captures, and optional `watchSurface` subscriptions / wake helpers.
 */
export declare class SurfaceSession {
    private readonly port;
    private readonly profile;
    private readonly options;
    /** The session's single observation history, also used by driver-specific frame parsers. */
    readonly tracker: SurfaceTracker;
    private readonly watchers;
    private readonly passiveResumers;
    private interactionDepth;
    private fallbackFrameId;
    private lastObserved?;
    constructor(port: SurfaceTerminalPort, profile: TuiSurfaceProfile, options?: SurfaceSessionOptions);
    /** True while an owned write transaction (`withInteraction`) is active on this session. */
    get isInteracting(): boolean;
    /**
     * Runs an owned terminal write transaction while suppressing passive `watch()` callbacks and
     * `observePushed()` consumption. Frames captured or pushed during the transaction advance the
     * monotonic observation barrier so stale mid-interaction frames cannot replay after exit.
     */
    withInteraction<T>(fn: () => Promise<T>): Promise<T>;
    private recordObserved;
    private staleError;
    private fallbackFrame;
    capture(binding: SurfaceBinding, options?: SurfaceCaptureOptions): Promise<TerminalSurfaceFrame | undefined>;
    resolve(frame: TerminalSurfaceFrame, binding: SurfaceBinding, options?: SurfaceResolveOptions): {
        frame: TerminalSurfaceFrame;
        reading: SurfaceReading;
    };
    /**
     * Observe a host-pushed `TerminalSurfaceFrame` directly without re-capturing.
     * Returns `undefined` when an owned interaction is active, the binding mismatches,
     * or `frame.frameId` is not newer than the last observed frame.
     */
    observePushed(frame: TerminalSurfaceFrame, binding: SurfaceBinding, options?: SurfaceResolveOptions): {
        frame: TerminalSurfaceFrame;
        reading: SurfaceReading;
    } | undefined;
    read(binding: SurfaceBinding, options?: SurfaceReadOptions): Promise<{
        frame?: TerminalSurfaceFrame;
        reading: SurfaceReading;
    }>;
    private canPushWatch;
    watch(terminalId: string, onFrame: (frame: TerminalSurfaceFrame, reason?: string) => void, options?: SurfaceWatchSubscriptionOptions): () => void;
    /**
     * Subscribe via `watch()` using `profile.watchRowsFromBottom` and `profile.overscanAbove` defaults
     * (unless explicitly overridden) and deliver resolved readings directly from pushed frames.
     */
    watchResolved(terminalId: string, getBinding: () => Promise<SurfaceBinding | undefined> | SurfaceBinding | undefined, onReading: (event: SurfaceWatchResolvedEvent) => void, options?: SurfaceWatchResolvedOptions): () => void;
    /** Returns a `waitFor`-compatible wake function backed by `port.watchSurface`, or `undefined` when unavailable. */
    createWake(terminalId: string, options?: SurfaceWatchOptions): ((notify: () => void) => () => void) | undefined;
    waitForFrame<T>(binding: SurfaceBinding, predicate: (frame: TerminalSurfaceFrame, reading: SurfaceReading) => T | false | undefined, options: SurfaceWaitForFrameOptions): Promise<{
        value: T;
        frame: TerminalSurfaceFrame;
        reading: SurfaceReading;
    } | undefined>;
    reset(): void;
    /** Unsubscribes all active `watch` / `createWake` registrations owned by this session. */
    dispose(): void;
}
