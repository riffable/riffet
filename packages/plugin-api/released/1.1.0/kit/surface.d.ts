import { type AwakeClock } from './awake-clock.js';
import { findBackgroundBands, rowStartsDim, sliceGrid, type BackgroundBand, type GridSlice } from './surface-geometry.js';
import { type CellGrid, type TerminalSurfaceFrame, type TerminalSurfaceModes } from './surface-grid.js';
export { findBackgroundBands, rowStartsDim, sliceGrid, type BackgroundBand, type GridSlice };
export type KeyboardOwner = 'main_composer' | 'subagent_composer' | 'footer' | 'dialog' | 'terminal_blocker' | 'unknown';
export type DraftKind = 'empty' | 'placeholder' | 'ownedDraft' | 'foreignDraft' | 'unknown';
export type SurfaceReason = 'pane_dead' | 'terminal_blocker' | 'password_input' | 'alt_screen' | 'geometry_unknown' | 'stale_frame' | 'missing_composer' | 'focus_unknown' | 'focus_conflict' | 'footer' | 'dialog' | 'subagent_composer' | 'foreground_busy' | 'foreground_unknown' | 'ambiguous_status' | 'status_activity' | 'output_growth';
export interface SurfaceObservationContext {
    readonly nativeTurnOpen: boolean;
    readonly expectedOwnedText?: string;
    /** Allows the profile's explicit compatibility rule for an unstyled capture. */
    readonly allowPlainPlaceholder?: boolean;
}
/** Zero-based terminal cell boundaries, with exclusive right and bottom edges. */
export interface SurfaceZone {
    readonly left: number;
    readonly right: number;
    readonly top: number;
    readonly bottom: number;
}
export interface SurfaceComposer extends SurfaceZone {
    readonly input: SurfaceZone;
    /** Physical start column for wrapped rows after the first input row. */
    readonly continuationLeft?: number;
    readonly hint?: {
        readonly x: number;
        readonly y: number;
    };
    readonly kind?: 'main_composer' | 'subagent_composer';
    /** Only string-only captures without cursor metadata can assume focus from layout alone. */
    readonly legacyFocus?: boolean;
}
export interface SurfaceZones {
    readonly composer?: SurfaceComposer;
    readonly status?: SurfaceZone;
    readonly footer?: SurfaceZone;
    readonly overlay?: SurfaceZone;
    readonly transcript?: SurfaceZone;
}
type Foreground = 'busy' | 'ready' | 'unknown';
type Background = 'present' | 'none' | 'unknown';
export interface SurfaceReading {
    readonly zones: SurfaceZones;
    readonly keyboard: KeyboardOwner;
    readonly foreground: Foreground;
    readonly background: Background;
    readonly draft: DraftKind;
    /** User draft text in the composer; empty string for `empty` and `placeholder`, omitted for `unknown`. */
    readonly draftText?: string;
    readonly statusDigest?: string;
    readonly overlayTag?: string;
    /** Semantic disposition of an active overlay; absent defaults fail-closed (never auto-dismissed). */
    readonly overlayDisposition?: SurfaceOverlayDisposition;
    readonly reason?: SurfaceReason;
    readonly unknownSince?: number;
    readonly escalationReady: boolean;
}
/**
 * Positive evidence that the terminal owns a user action. Unknown layout or focus can
 * hold a send and warrant diagnostics, but elapsed time alone cannot create a prompt.
 * Drivers still resolve their own protocol requests and known dialogs first.
 */
export declare function surfaceNeedsTerminalAction(reading: SurfaceReading): boolean;
export type SurfaceOverlayRegion = 'below_composer' | 'above_composer_card' | 'composer_head' | 'fullscreen_absent';
/**
 * Semantic disposition of a matched overlay:
 * - `dismissible`: zero-side-effect inspection/navigation/settings viewer that `Escape` safely closes back to `main_composer`.
 * - `actionable`: decision dialog that Riffet lifts into a structured interaction card for explicit user choice.
 * - `blocking`: terminal-only gate (`setup`, `login`, `trust`, complex wizard, unknown modal) requiring human terminal action.
 * Omitting `disposition` fails closed (never auto-dismissed).
 */
export type SurfaceOverlayDisposition = 'dismissible' | 'actionable' | 'blocking';
export interface SurfaceOverlayMatch {
    readonly zone: SurfaceZone;
    readonly tag?: string;
    readonly disposition?: SurfaceOverlayDisposition;
}
export interface SurfaceOverlayRule {
    readonly region: SurfaceOverlayRegion;
    /** Default 16 for `above_composer_card` and `fullscreen_absent`. */
    readonly maxRows?: number;
    /** For `above_composer_card`: max blank rows between `composer.top` and card bottom (default 2). */
    readonly maxGap?: number;
    /** For `above_composer_card`: max consecutive blank rows allowed inside the card (default 1). */
    readonly maxInternalBlanks?: number;
    /** For `above_composer_card`: optional single row skipped directly above `composer.top` (e.g. unboxed BOX_TOP). */
    readonly skipAboveComposer?: (text: string) => boolean;
    /** For `above_composer_card`: every non-blank row inside the card must satisfy this predicate; first failure stops upward walk. */
    readonly cardRow?: (text: string, grid: CellGrid, y: number) => boolean;
    /** Detector receives ONLY the engine-authorized `GridSlice`. */
    detect(slice: GridSlice, context: {
        readonly composer?: SurfaceComposer;
        readonly footer?: GridSlice;
    }): SurfaceZone | SurfaceOverlayMatch | undefined;
}
/** Snapshot of one non-empty historical row above a settled composer, pairing native rowId with its text. */
export interface SurfaceAnchorRow {
    readonly rowId: string;
    readonly text: string;
}
/** Last settled `main_composer` location and native row identity carried across same-size frames. */
export interface SurfaceAnchor {
    readonly composer: SurfaceComposer;
    /** Non-empty historical transcript rows strictly above the anchored composer (`rowId` + trimmed text). */
    readonly transcriptRows?: readonly SurfaceAnchorRow[];
    readonly composerRowIds?: readonly string[];
    readonly cols: number;
    readonly rows: number;
}
export interface TuiSurfaceProfile {
    readonly supportedBuffers: readonly ('normal' | 'alternate')[];
    locateComposer(grid: CellGrid, anchor?: SurfaceAnchor): SurfaceComposer | undefined;
    locateStatus?(grid: CellGrid, composer: SurfaceComposer): SurfaceZone | undefined;
    locateOverlay?(grid: CellGrid, composer: SurfaceComposer | undefined): SurfaceZone | undefined;
    readonly overlayRegions?: readonly SurfaceOverlayRule[];
    keyboard?(grid: CellGrid, zones: SurfaceZones, context?: SurfaceObservationContext): Exclude<KeyboardOwner, 'main_composer'> | undefined;
    foreground?(grid: CellGrid, zones: SurfaceZones): Foreground | 'ambiguous';
    background?(grid: CellGrid, zones: SurfaceZones): Background;
    readonly allowSoftwareCursor?: boolean;
    /** Profile whose TUI hides the hardware cursor and may omit SGR inverse on an empty/initial composer. */
    readonly focusWithoutCursor?: boolean;
    readonly placeholderStyles?: readonly ('dim' | 'inverse_then_dim' | 'muted_fg')[];
    plainPlaceholder?(text: string, grid: CellGrid, zones: SurfaceZones): boolean;
    /** Exact CLI placeholder text that may be rendered in unstyled cells even on styled captures. */
    unstyledPlaceholder?(text: string, grid: CellGrid, zones: SurfaceZones, frame: TerminalSurfaceFrame): boolean;
    /** A UI token such as a collapsed paste chip that may be styled but represents existing input. */
    isOpaqueDraft?(text: string): boolean;
    /** Default bottom-window row count passed to `watchSurface` when the caller omits `watchRowsFromBottom`. */
    readonly watchRowsFromBottom?: number;
    /** Default rows captured above the viewport when `watchResolved` subscribes without an explicit `overscanAbove`. */
    readonly overscanAbove?: number;
}
export declare const UNKNOWN_ESCALATION_MS = 8000;
/** A full-width zone over rows `[top, bottom)`; undefined when the range is empty. */
export declare function rowBand(grid: CellGrid, top: number, bottom: number): SurfaceZone | undefined;
/**
 * The column where input text starts after a prompt glyph at `glyphX`. TUIs reserve one column
 * between the glyph and the text, also when a capture trims the trailing blank. Undefined when
 * that column is not left of `right` (the grid edge unless the composer ends earlier).
 */
export declare function promptInputLeft(grid: CellGrid, row: number, glyphX: number, right?: number): number | undefined;
/** The last row below `before` (default: the whole grid) whose text matches; -1 when none does. */
export declare function lastRowMatching(grid: CellGrid, pattern: RegExp, before?: number): number;
/** The first `leftChar` and the last `rightChar` on a box border row; undefined unless they enclose at least one cell. */
export declare function borderColumns(grid: CellGrid, y: number, leftChar: string, rightChar: string): {
    left: number;
    right: number;
} | undefined;
/** Read one capture without drawing conclusions that require a second observation. */
export declare function readSurface(frame: TerminalSurfaceFrame, profile: TuiSurfaceProfile, context?: SurfaceObservationContext, anchor?: SurfaceAnchor): SurfaceReading;
/** Whether every physical row inside `zone` (or the full grid when omitted) carries a non-empty native `rowId`. */
export declare function hasRowIdentity(grid: CellGrid, zone?: SurfaceZone): boolean;
/** SHA-256 hex digest of the trimmed text lines inside `zone`. */
export declare function hashSurfaceZone(grid: CellGrid, zone: SurfaceZone): string;
/** One per binding. Retains two capture samples and the start timestamps of the current holds. */
export declare class SurfaceTracker {
    private readonly profile;
    private readonly unknownEscalationMs;
    private readonly clock;
    private last?;
    private baseline?;
    private unknown?;
    private anchor?;
    constructor(profile: TuiSurfaceProfile, unknownEscalationMs?: number, clock?: Pick<AwakeClock, 'elapsedSince'>);
    reset(): void;
    /** A failed capture interrupts comparison without discarding a waiting terminal's deadline. */
    observeMissing(terminalId: string, epoch: number, capturedAt: number): SurfaceReading;
    observe(frame: TerminalSurfaceFrame, context?: SurfaceObservationContext): SurfaceReading;
    /** Check a lock-held capture against the last settled observation without changing the observation window. */
    readCurrent(frame: TerminalSurfaceFrame, context?: SurfaceObservationContext): SurfaceReading;
    private usableAnchorFor;
    private unknownFor;
    private withUnknown;
    private rememberUnknown;
}
export interface SurfaceStringOptions {
    readonly styleAvailable: boolean;
    readonly terminalId?: string;
    readonly paneId?: string;
    readonly epoch?: number;
    readonly frameId?: number;
    readonly capturedAt?: number;
    readonly cols?: number;
    readonly rows?: number;
    readonly cursorX?: number;
    readonly cursorY?: number;
    readonly cursorVisible?: boolean;
    readonly cursorVisualStyle?: TerminalSurfaceFrame['cursorVisualStyle'];
    readonly alternateScreen?: boolean;
    readonly paneInMode?: boolean;
    readonly paneDead?: boolean;
    readonly passwordInput?: boolean;
    readonly modes?: TerminalSurfaceModes;
}
/** Adapt a string-only capture or fixture. Its dimensions can be supplied where they are known. */
export declare function surfaceFrameFromString(raw: string, options: SurfaceStringOptions): TerminalSurfaceFrame;
