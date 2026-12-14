import type { AwakeClock } from './awake-clock.js';
import type { TerminalSurfaceFrame } from './surface-grid.js';
import { type SurfaceObservationContext, type SurfaceReading, type TuiSurfaceProfile } from './surface.js';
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
}
export interface SurfaceWaitForFrameOptions {
    readonly control?: SurfaceControlPort;
    readonly timeoutMs: number;
    readonly fallbackIntervalMs?: number;
    readonly afterFrameId?: number;
    readonly afterRevision?: number;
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
    private readonly options;
    private readonly tracker;
    private readonly watchers;
    private fallbackFrameId;
    constructor(port: SurfaceTerminalPort, profile: TuiSurfaceProfile, options?: SurfaceSessionOptions);
    private staleError;
    private fallbackFrame;
    capture(binding: SurfaceBinding, options?: SurfaceCaptureOptions): Promise<TerminalSurfaceFrame | undefined>;
    resolve(frame: TerminalSurfaceFrame, binding: SurfaceBinding, options?: SurfaceResolveOptions): {
        frame: TerminalSurfaceFrame;
        reading: SurfaceReading;
    };
    read(binding: SurfaceBinding, options?: SurfaceReadOptions): Promise<{
        frame?: TerminalSurfaceFrame;
        reading: SurfaceReading;
    }>;
    private canPushWatch;
    watch(terminalId: string, onFrame: (frame: TerminalSurfaceFrame, reason?: string) => void, options?: SurfaceWatchSubscriptionOptions): () => void;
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
