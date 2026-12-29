import { createHash } from 'node:crypto';
import { awakeClock, type AwakeClock } from './awake-clock.js';
import {
  findBackgroundBands, rowStartsDim, sliceGrid,
  type BackgroundBand, type GridSlice,
} from './surface-geometry.js';
import { decodeSurfaceGrid, type Cell, type CellGrid, type TerminalSurfaceFrame, type TerminalSurfaceModes } from './surface-grid.js';
import { stripTerminalSequences } from './terminal-text.js';

export { findBackgroundBands, rowStartsDim, sliceGrid, type BackgroundBand, type GridSlice };

export type KeyboardOwner = 'main_composer' | 'subagent_composer' | 'footer' | 'dialog' | 'terminal_blocker' | 'unknown';
export type DraftKind = 'empty' | 'placeholder' | 'ownedDraft' | 'foreignDraft' | 'unknown';
export type SurfaceReason =
  | 'pane_dead' | 'terminal_blocker' | 'password_input' | 'alt_screen' | 'geometry_unknown' | 'stale_frame'
  | 'missing_composer' | 'focus_unknown' | 'focus_conflict' | 'footer' | 'dialog' | 'subagent_composer'
  | 'foreground_busy' | 'foreground_unknown' | 'ambiguous_status' | 'status_activity' | 'output_growth';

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
  readonly hint?: { readonly x: number; readonly y: number };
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
export function surfaceNeedsTerminalAction(reading: SurfaceReading): boolean {
  return reading.reason === 'password_input'
    || (reading.keyboard === 'dialog' && reading.overlayDisposition !== 'dismissible')
    || (reading.reason === 'terminal_blocker' && reading.escalationReady);
}

export type SurfaceOverlayRegion =
  | 'below_composer'
  | 'above_composer_card'
  | 'composer_head'
  | 'fullscreen_absent';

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
  detect(
    slice: GridSlice,
    context: { readonly composer?: SurfaceComposer; readonly footer?: GridSlice },
  ): SurfaceZone | SurfaceOverlayMatch | undefined;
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

const IDLE_CONTEXT: SurfaceObservationContext = { nativeTurnOpen: false };
export const UNKNOWN_ESCALATION_MS = 8_000;
const PROSE_SETTLE_MS = 2_000;
const TAIL_ROWS = 3;
const TAIL_ROW_UNITS = 2_048;
const DEFAULT_OVERLAY_MAX_ROWS = 16;
const DEFAULT_CARD_MAX_GAP = 2;
const STRING_FRAME = Symbol('string surface frame');

type Point = { x: number; y: number };
type StringFrame = TerminalSurfaceFrame & { readonly [STRING_FRAME]?: true };

function validZone(grid: CellGrid, zone: SurfaceZone): boolean {
  return [zone.left, zone.right, zone.top, zone.bottom].every(Number.isInteger)
    && zone.left >= 0 && zone.left < zone.right && zone.right <= grid.cols
    && zone.top >= 0 && zone.top < zone.bottom && zone.bottom <= grid.rows;
}

function knownGeometry(grid: CellGrid, zone: SurfaceZone): boolean {
  if (!validZone(grid, zone)) return false;
  for (let y = zone.top; y < zone.bottom; y++) {
    const row = grid.row(y);
    const first = grid.cell(zone.left, y);
    const last = grid.cell(zone.right - 1, y);
    if (!row || row.geometryUnknown || !first || first.continuation || !last || last.width === 2) return false;
  }
  return true;
}

function validComposer(grid: CellGrid, composer: SurfaceComposer): boolean {
  const { input, continuationLeft = input.left } = composer;
  return knownGeometry(grid, composer) && validZone(grid, input)
    && input.left >= composer.left && input.right <= composer.right
    && input.top >= composer.top && input.bottom <= composer.bottom
    && Number.isInteger(continuationLeft) && continuationLeft >= composer.left && continuationLeft < input.right;
}

/** A full-width zone over rows `[top, bottom)`; undefined when the range is empty. */
export function rowBand(grid: CellGrid, top: number, bottom: number): SurfaceZone | undefined {
  return top < bottom ? { left: 0, right: grid.cols, top, bottom } : undefined;
}

/**
 * The column where input text starts after a prompt glyph at `glyphX`. TUIs reserve one column
 * between the glyph and the text, also when a capture trims the trailing blank. Undefined when
 * that column is not left of `right` (the grid edge unless the composer ends earlier).
 */
export function promptInputLeft(grid: CellGrid, row: number, glyphX: number, right = grid.cols): number | undefined {
  const afterGlyph = glyphX + (grid.cell(glyphX, row)?.width === 2 ? 2 : 1);
  const left = afterGlyph + (grid.cell(afterGlyph, row)?.char.trim() ? 0 : 1);
  return left < right ? left : undefined;
}

/** The last row below `before` (default: the whole grid) whose text matches; -1 when none does. */
export function lastRowMatching(grid: CellGrid, pattern: RegExp, before = grid.rows): number {
  for (let y = Math.min(grid.rows, before) - 1; y >= 0; y--) {
    if (pattern.test(grid.rowText(y) ?? '')) return y;
  }
  return -1;
}

/** The first `leftChar` and the last `rightChar` on a box border row; undefined unless they enclose at least one cell. */
export function borderColumns(grid: CellGrid, y: number, leftChar: string, rightChar: string): { left: number; right: number } | undefined {
  let left = -1;
  let right = -1;
  for (let x = 0; x < grid.cols; x++) {
    const ch = grid.cell(x, y)?.char;
    if (left < 0 && ch === leftChar) left = x;
    if (ch === rightChar) right = x;
  }
  return left >= 0 && right > left + 1 ? { left, right } : undefined;
}

function aboveComposerCardSlice(grid: CellGrid, composer: SurfaceComposer, rule: SurfaceOverlayRule): GridSlice | undefined {
  let y = composer.top - 1;
  if (y >= 0 && rule.skipAboveComposer?.(grid.rowText(y) ?? '')) y -= 1;
  const maxGap = rule.maxGap ?? DEFAULT_CARD_MAX_GAP;
  let gap = 0;
  while (y >= 0 && gap < maxGap && !(grid.rowText(y) ?? '').trim()) {
    y -= 1;
    gap += 1;
  }
  const cardBottom = y + 1;
  const maxRows = rule.maxRows ?? DEFAULT_OVERLAY_MAX_ROWS;
  const maxInternalBlanks = rule.maxInternalBlanks ?? 1;
  let cardTop = cardBottom;
  let hasNonBlank = false;
  let consecutiveBlanks = 0;
  for (let walked = 0; y >= 0 && walked < maxRows; y -= 1, walked += 1) {
    const text = grid.rowText(y) ?? '';
    if (!text.trim()) {
      if (!hasNonBlank) break;
      consecutiveBlanks += 1;
      if (consecutiveBlanks > maxInternalBlanks) break;
      continue;
    }
    if (rule.cardRow && !rule.cardRow(text, grid, y)) break;
    consecutiveBlanks = 0;
    hasNonBlank = true;
    cardTop = y;
  }
  return hasNonBlank ? sliceGrid(grid, cardTop, cardBottom) : undefined;
}

function fullscreenAbsentSlice(grid: CellGrid, rule: SurfaceOverlayRule): GridSlice {
  const maxRows = rule.maxRows ?? DEFAULT_OVERLAY_MAX_ROWS;
  if (maxRows <= 0) return sliceGrid(grid, grid.rows, grid.rows);
  let sliceTop = 0;
  let count = 0;
  for (let y = grid.rows - 1; y >= 0 && count < maxRows; y -= 1) {
    if ((grid.rowText(y) ?? '').trim()) {
      sliceTop = y;
      count += 1;
    }
  }
  return sliceGrid(grid, sliceTop, grid.rows);
}

function evaluateOverlay(
  grid: CellGrid,
  profile: TuiSurfaceProfile,
  composer: SurfaceComposer | undefined,
): { readonly zone?: SurfaceZone; readonly tag?: string; readonly disposition?: SurfaceOverlayDisposition; readonly invalid?: boolean } {
  if (profile.overlayRegions === undefined) {
    return { zone: profile.locateOverlay?.(grid, composer) };
  }
  for (const rule of profile.overlayRegions) {
    let slice: GridSlice | undefined;
    let footer: GridSlice | undefined;
    if (rule.region === 'below_composer') {
      if (!composer) continue;
      slice = sliceGrid(grid, composer.bottom, grid.rows);
    } else if (rule.region === 'composer_head') {
      if (!composer) continue;
      slice = sliceGrid(grid, composer.input.top, composer.input.top + 1);
      footer = sliceGrid(grid, composer.bottom, grid.rows);
    } else if (rule.region === 'above_composer_card') {
      if (!composer) continue;
      slice = aboveComposerCardSlice(grid, composer, rule);
      if (!slice) continue;
    } else {
      if (composer) continue;
      slice = fullscreenAbsentSlice(grid, rule);
    }
    const raw = rule.detect(slice, {
      ...(composer ? { composer } : {}),
      ...(footer ? { footer } : {}),
    });
    if (!raw) continue;
    const zone = 'zone' in raw ? raw.zone : raw;
    const tag = 'zone' in raw ? raw.tag : undefined;
    const disposition = 'zone' in raw ? raw.disposition : undefined;
    if (zone.top < slice.top || zone.bottom > slice.bottom || !knownGeometry(grid, zone)) {
      return { invalid: true };
    }
    return { zone, tag, disposition };
  }
  return {};
}

function findZones(grid: CellGrid, profile: TuiSurfaceProfile, composer?: SurfaceComposer, overlay?: SurfaceZone): SurfaceZones {
  const status = composer && profile.locateStatus?.(grid, composer);
  return {
    composer,
    status,
    footer: composer && rowBand(grid, composer.bottom, grid.rows),
    overlay,
    transcript: rowBand(grid, 0, status?.top ?? composer?.top ?? overlay?.top ?? grid.rows),
  };
}

function editableLeft(composer: SurfaceComposer, y: number): number {
  return y === composer.input.top ? composer.input.left : composer.continuationLeft ?? composer.input.left;
}

function cursorInInput(frame: TerminalSurfaceFrame, composer: SurfaceComposer): boolean {
  const { cursorX, cursorY, cols } = frame;
  const { top, bottom, right } = composer.input;
  return Number.isInteger(cursorX) && Number.isInteger(cursorY)
    && cursorY >= top && cursorY < bottom && cursorX >= editableLeft(composer, cursorY)
    && (cursorX < right || (cursorX === cols && right === cols));
}

/** Find a single one-cell inverse mark. A selection or several marks do not identify an insertion point. */
function softwareCursor(grid: CellGrid, composer: SurfaceComposer): Point | 'conflict' | undefined {
  let cursor: Point | undefined;
  const { input } = composer;
  for (let y = input.top; y < input.bottom; y++) {
    for (const run of grid.styledRuns(y)) {
      if (!run.style.inverse || run.end <= editableLeft(composer, y) || run.start >= input.right) continue;
      if (cursor || run.end - run.start !== 1 || grid.cell(run.start, y)?.width !== 1) return 'conflict';
      cursor = { x: run.start, y };
    }
  }
  return cursor;
}

function composerFocus(frame: TerminalSurfaceFrame, composer: SurfaceComposer, software: Point | 'conflict' | undefined, profile: TuiSurfaceProfile): SurfaceReason | undefined {
  if (software === 'conflict') return 'focus_conflict';
  if (frame.cursorVisible) {
    const hardware = { x: frame.cursorX, y: frame.cursorY };
    if (software && (software.x !== hardware.x || software.y !== hardware.y)) return 'focus_conflict';
    if (!cursorInInput(frame, composer) || frame.grid.cell(hardware.x, hardware.y)?.continuation) return 'focus_unknown';
    if (frame.cursorVisualStyle === 'block_hollow' && !software) return 'focus_unknown';
    return undefined;
  }
  if (software || profile.focusWithoutCursor || (composer.legacyFocus && STRING_FRAME in frame)) return undefined;
  return 'focus_unknown';
}

function dimHint(cells: readonly Cell[], profile: TuiSurfaceProfile): boolean {
  const first = cells[0];
  if (!first || /^\s$/u.test(first.char)) return false;
  // Differential TUI renderers (e.g. Ink) skip over already-blank spaces with CSI C instead of repainting dim spaces.
  const unstyledSpace = (cell: Cell) => /^\s$/u.test(cell.char)
    && cell.style.fg === 'default' && cell.style.bg === 'default'
    && !cell.style.inverse && !cell.style.bold && !cell.style.underline;
  const dim = (cell: Cell) => (cell.style.dim && !cell.style.inverse && !cell.style.bold && !cell.style.underline)
    || unstyledSpace(cell);
  const mutedFg = (cell: Cell) => !cell.style.inverse && !cell.style.bold && !cell.style.underline && cell.style.bg === 'default'
    && (cell.style.fg === 'default' ? /^\s$/u.test(cell.char)
      : cell.style.fg.kind === 'indexed' && (cell.style.fg.value === 8 || (cell.style.fg.value >= 240 && cell.style.fg.value <= 250)));
  if (profile.placeholderStyles?.includes('dim') && cells.every(dim)) return true;
  if (profile.placeholderStyles?.includes('muted_fg') && cells.every(mutedFg)) return true;
  return Boolean(profile.placeholderStyles?.includes('inverse_then_dim') && first.width === 1
    && first.style.inverse && !first.style.bold && !first.style.underline
    && cells.length > 1 && cells.slice(1).every(dim));
}

function readDraft(frame: TerminalSurfaceFrame, zones: SurfaceZones, profile: TuiSurfaceProfile, context: SurfaceObservationContext, cursor?: Point):
  Pick<SurfaceReading, 'draft' | 'draftText'> {
  const { grid } = frame;
  const composer = zones.composer;
  if (!composer) return { draft: 'unknown' };
  const { input, hint } = composer;
  const lines: string[] = [];
  let styledHint = false;
  for (let y = input.top; y < input.bottom; y++) {
    const cells: Cell[] = [];
    const left = editableLeft(composer, y);
    for (let x = left; x < input.right; x++) {
      const cell = grid.cell(x, y);
      if (!cell || (x === left && cell.continuation) || (x === input.right - 1 && cell.width === 2)) return { draft: 'unknown' };
      if (!cell.continuation) cells.push(cell);
    }
    while (cells.length && /^\s*$/u.test(cells.at(-1)!.char)) cells.pop();
    lines.push(cells.map(cell => cell.char).join(''));
    if (grid.styleAvailable && hint?.y === y && hint.x === input.left) styledHint = dimHint(cells, profile);
  }
  const draftText = lines.join('\n');
  const cursorAtStart = !cursor || (cursor.x === input.left && cursor.y === input.top);
  if (!draftText.trim() && lines.length === 1 && cursorAtStart) return { draft: 'empty', draftText: '' };
  const opaque = profile.isOpaqueDraft?.(draftText);
  if (!opaque && cursorAtStart && lines.length === 1 && hint?.y === input.top && hint.x === input.left
      && (styledHint
        || profile.unstyledPlaceholder?.(draftText, grid, zones, frame)
        || (!grid.styleAvailable && context.allowPlainPlaceholder
          && profile.plainPlaceholder?.(draftText, grid, zones)))) return { draft: 'placeholder', draftText: '' };
  if (!opaque && draftText.length && draftText === context.expectedOwnedText?.replace(/\r\n/g, '\n')) {
    return { draft: 'ownedDraft', draftText };
  }
  return { draft: 'foreignDraft', draftText };
}

function unresolved(
  reason: SurfaceReason,
  keyboard: KeyboardOwner = 'unknown',
  zones: SurfaceZones = {},
  overlayTag?: string,
  overlayDisposition?: SurfaceOverlayDisposition,
): SurfaceReading {
  return {
    keyboard, foreground: 'unknown', background: 'unknown', draft: 'unknown', reason, zones, escalationReady: false,
    ...(overlayTag !== undefined ? { overlayTag } : {}),
    ...(overlayDisposition !== undefined ? { overlayDisposition } : {}),
  };
}

/** Read one capture without drawing conclusions that require a second observation. */
export function readSurface(
  frame: TerminalSurfaceFrame,
  profile: TuiSurfaceProfile,
  context = IDLE_CONTEXT,
  anchor?: SurfaceAnchor,
): SurfaceReading {
  if (frame.paneDead) return unresolved('pane_dead', 'terminal_blocker');
  if (frame.paneInMode) return unresolved('terminal_blocker', 'terminal_blocker');
  if (frame.passwordInput) return unresolved('password_input', 'terminal_blocker');
  if (!profile.supportedBuffers.includes(frame.alternateScreen ? 'alternate' : 'normal')) return unresolved('alt_screen');
  const { grid } = frame;
  if (frame.truncated || grid.truncated || grid.cols !== frame.cols || grid.rows !== frame.rows) return unresolved('geometry_unknown');
  const matchingAnchor = anchor && anchor.cols === grid.cols && anchor.rows === grid.rows ? anchor : undefined;
  let composer = profile.locateComposer(grid, matchingAnchor);
  if (composer && matchingAnchor?.transcriptRows?.length) {
    const inputTopRowId = grid.row(composer.input.top)?.rowId;
    if (typeof inputTopRowId === 'string' && inputTopRowId.length > 0) {
      const currentText = (grid.rowText(composer.input.top) ?? '').trimEnd();
      // Native VT physical rowIds stay stable across in-place overwrites (e.g. when a multiline
      // composer expands upward into a prior status/blank slot). Only reject when BOTH the rowId
      // and the non-empty historical transcript text are untouched.
      if (matchingAnchor.transcriptRows.some(row => row.rowId === inputTopRowId && row.text === currentText)) {
        composer = undefined;
      }
    }
  }
  if (composer && !validComposer(grid, composer)) return unresolved('geometry_unknown');
  const overlayResult = evaluateOverlay(grid, profile, composer);
  if (overlayResult.invalid) return unresolved('geometry_unknown');
  const zones = findZones(grid, profile, composer, overlayResult.zone);
  if ((zones.status && (!composer || !knownGeometry(grid, zones.status) || zones.status.bottom > composer.top))
      || (zones.overlay && !knownGeometry(grid, zones.overlay))) return unresolved('geometry_unknown');
  const namedKeyboard = zones.overlay ? 'dialog' : profile.keyboard?.(grid, zones, context);
  if (namedKeyboard === 'dialog' || namedKeyboard === 'terminal_blocker') {
    return unresolved(
      namedKeyboard,
      namedKeyboard,
      zones,
      zones.overlay ? overlayResult.tag : undefined,
      zones.overlay ? overlayResult.disposition : undefined,
    );
  }

  const background = profile.background?.(grid, zones) ?? 'unknown';
  const software = composer && profile.allowSoftwareCursor && grid.styleAvailable ? softwareCursor(grid, composer) : undefined;
  const hardware = composer && frame.cursorVisible && cursorInInput(frame, composer) ? { x: frame.cursorX, y: frame.cursorY } : undefined;
  const cursor = frame.cursorVisible ? hardware : software === 'conflict' ? undefined : software;
  const draft = readDraft(frame, zones, profile, context, cursor);
  if (composer && draft.draft === 'unknown') return unresolved('geometry_unknown', 'unknown', zones);
  let keyboard: KeyboardOwner = 'unknown';
  let reason: SurfaceReason | undefined;
  if (namedKeyboard === 'footer') {
    if (hardware) reason = 'focus_conflict';
    else keyboard = reason = 'footer';
  } else if (namedKeyboard === 'unknown') reason = 'focus_conflict';
  else if (!composer) reason = 'missing_composer';
  else {
    reason = composerFocus(frame, composer, software, profile);
    if (!reason) {
      keyboard = namedKeyboard ?? composer.kind ?? 'main_composer';
      if (keyboard === 'subagent_composer') reason = keyboard;
    }
  }

  const status = keyboard === 'main_composer' ? profile.foreground?.(grid, zones) : undefined;
  const foreground = status === 'ready' || status === 'busy' ? status : 'unknown';
  reason ??= status === 'ambiguous' ? 'ambiguous_status' : status === 'busy'
    ? 'foreground_busy' : status === 'ready' ? undefined : 'foreground_unknown';
  return { zones, keyboard, foreground, background, ...draft, reason, escalationReady: false };
}

type FrameEvidence = Pick<TerminalSurfaceFrame,
  'terminalId' | 'paneId' | 'epoch' | 'streamId' | 'frameId' | 'outputRevision' | 'capturedAt'
  | 'coverage' | 'cols' | 'rows' | 'alternateScreen'>;

interface SurfaceSample extends FrameEvidence {
  readonly reading: Pick<SurfaceReading, 'zones' | 'keyboard' | 'foreground' | 'reason'>;
  readonly statusTextDigest?: string;
  readonly statusStyleDigest?: string;
  readonly statusTail: readonly string[];
  readonly statusRowIds?: readonly string[];
  readonly statusClean?: boolean;
  readonly frameUnchanged?: boolean;
  readonly tailRowIds?: readonly string[];
  readonly transcriptTailText: string;
  readonly transcriptTailRow: string;
  readonly tailDigest: string;
  readonly tailText: string;
  readonly tailRow: string;
  readonly ambiguousSince?: number;
}

/** Whether every physical row inside `zone` (or the full grid when omitted) carries a non-empty native `rowId`. */
export function hasRowIdentity(grid: CellGrid, zone?: SurfaceZone): boolean {
  const top = zone ? Math.max(0, zone.top) : 0;
  const bottom = zone ? Math.min(grid.rows, zone.bottom) : grid.rows;
  if (top >= bottom) return false;
  for (let y = top; y < bottom; y++) {
    const id = grid.row(y)?.rowId;
    if (typeof id !== 'string' || id.length === 0) return false;
  }
  return true;
}

function zoneTailRowIds(grid: CellGrid, zone: SurfaceZone | undefined): readonly string[] | undefined {
  if (!zone) return undefined;
  const ids: string[] = [];
  for (let y = Math.max(zone.top, zone.bottom - TAIL_ROWS); y < zone.bottom; y++) {
    const id = grid.row(y)?.rowId;
    if (typeof id !== 'string' || id.length === 0) return undefined;
    ids.push(id);
  }
  return ids.length > 0 ? ids : undefined;
}

function zoneAllRowsClean(grid: CellGrid, zone: SurfaceZone): boolean {
  if (zone.top >= zone.bottom) return false;
  for (let y = zone.top; y < zone.bottom; y++) {
    if (grid.row(y)?.dirty !== false) return false;
  }
  return true;
}

function sample(frame: TerminalSurfaceFrame, reading: SurfaceReading, previous?: SurfaceSample): SurfaceSample {
  const { terminalId, paneId, epoch, streamId, frameId, outputRevision, capturedAt, coverage, cols, rows, alternateScreen, grid } = frame;
  const { status, transcript } = reading.zones;
  const transcriptTail = zoneTail(grid, transcript);
  const statusTail = zoneTail(grid, status);
  const tail = [...transcriptTail, ...statusTail];
  const transcriptTailText = transcriptTail.map(row => row.slice(0, TAIL_ROW_UNITS));
  const tailText = tail.map(row => row.slice(0, TAIL_ROW_UNITS));
  const transcriptRowIds = zoneTailRowIds(grid, transcript);
  const statusRowIds = zoneTailRowIds(grid, status);
  const tailRowIds = (!transcript || transcriptRowIds !== undefined) && (!status || statusRowIds !== undefined)
    && (transcriptRowIds || statusRowIds)
    ? [...(transcriptRowIds ?? []), ...(statusRowIds ?? [])]
    : undefined;
  const frameUnchanged = Boolean(
    previous
    && frame.dirty === 'none'
    && previous.outputRevision !== undefined
    && outputRevision === previous.outputRevision
    && sameZone(previous.reading.zones.composer, reading.zones.composer)
    && sameZone(previous.reading.zones.status, status),
  );
  const statusClean = Boolean(
    status
    && previous
    && sameZone(previous.reading.zones.status, status)
    && (
      frameUnchanged
      || (
        zoneAllRowsClean(grid, status)
        && (
          (previous.statusRowIds && statusRowIds && sameRowIds(previous.statusRowIds, statusRowIds))
          || ((frame.dirty === 'partial' || frame.dirty === 'none')
            && (!previous.statusRowIds || !statusRowIds || sameRowIds(previous.statusRowIds, statusRowIds)))
        )
      )
    ),
  );
  const statusDigests = status
    ? (statusClean
        ? {
            ...(previous?.statusTextDigest !== undefined ? { statusTextDigest: previous.statusTextDigest } : {}),
            ...(previous?.statusStyleDigest !== undefined ? { statusStyleDigest: previous.statusStyleDigest } : {}),
          }
        : zoneDigests(grid, status))
    : undefined;
  return {
    terminalId, paneId, epoch, streamId, frameId, outputRevision, capturedAt, coverage, cols, rows, alternateScreen,
    reading: sampleReading(reading),
    ...statusDigests,
    statusTail: statusTail.map(row => row.slice(0, TAIL_ROW_UNITS)),
    ...(statusRowIds ? { statusRowIds } : {}),
    ...(statusClean ? { statusClean: true } : {}),
    ...(frameUnchanged ? { frameUnchanged: true } : {}),
    ...(tailRowIds ? { tailRowIds } : {}),
    transcriptTailText: transcriptTailText.join('\n'),
    transcriptTailRow: transcriptTailText.findLast(row => Boolean(row.trim())) ?? '',
    tailDigest: frameUnchanged && previous ? previous.tailDigest : createHash('sha256').update(tail.join('\n')).digest('hex'),
    tailText: tailText.join('\n'),
    tailRow: tailText.findLast(row => Boolean(row.trim())) ?? '',
  };
}

function sampleReading({ zones, keyboard, foreground, reason }: SurfaceReading): SurfaceSample['reading'] {
  return { zones, keyboard, foreground, reason };
}

function zoneText(grid: CellGrid, zone: SurfaceZone, y: number): string {
  if (zone.left === 0 && zone.right === grid.cols) return (grid.rowText(y) ?? '').trimEnd();
  let text = '';
  for (let x = zone.left; x < zone.right; x++) text += grid.cell(x, y)?.char ?? '';
  return text.trimEnd();
}

function zoneTail(grid: CellGrid, zone: SurfaceZone | undefined): string[] {
  if (!zone) return [];
  const lines: string[] = [];
  for (let y = Math.max(zone.top, zone.bottom - TAIL_ROWS); y < zone.bottom; y++) lines.push(zoneText(grid, zone, y));
  return lines;
}

/** SHA-256 hex digest of the trimmed text lines inside `zone`. */
export function hashSurfaceZone(grid: CellGrid, zone: SurfaceZone): string {
  const digest = createHash('sha256');
  for (let y = zone.top; y < zone.bottom; y++) digest.update(zoneText(grid, zone, y)).update('\n');
  return digest.digest('hex');
}

function zoneDigests(grid: CellGrid, zone: SurfaceZone): Pick<SurfaceSample, 'statusTextDigest' | 'statusStyleDigest'> {
  const statusTextDigest = hashSurfaceZone(grid, zone);
  if (!grid.styleAvailable) return { statusTextDigest };
  const styles = createHash('sha256');
  for (let y = zone.top; y < zone.bottom; y++) {
    for (const { start, end, style } of grid.styledRuns(y)) {
      if (end <= zone.left || start >= zone.right) continue;
      const { fg, bg, dim, bold, inverse, underline } = style;
      styles.update(JSON.stringify([Math.max(start, zone.left), Math.min(end, zone.right), fg, bg, dim, bold, inverse, underline]));
    }
    styles.update('\n');
  }
  return { statusTextDigest, statusStyleDigest: styles.digest('hex') };
}

function withStatusDigest(reading: SurfaceReading, statusDigest: string | undefined): SurfaceReading {
  return statusDigest === undefined ? reading : { ...reading, statusDigest };
}

function sameBinding(a: FrameEvidence, b: FrameEvidence): boolean {
  return a.terminalId === b.terminalId && a.paneId === b.paneId && a.epoch === b.epoch;
}

function comparable(a: FrameEvidence, b: FrameEvidence): boolean {
  return sameBinding(a, b) && a.streamId === b.streamId && a.cols === b.cols && a.rows === b.rows
    && a.alternateScreen === b.alternateScreen && a.coverage === b.coverage && a.coverage !== 'gap'
    && b.capturedAt >= a.capturedAt
    && (a.outputRevision === undefined || b.outputRevision === undefined || b.outputRevision >= a.outputRevision);
}

function sameZone(a?: SurfaceZone, b?: SurfaceZone): boolean {
  return a === b || (a !== undefined && b !== undefined
    && a.left === b.left && a.right === b.right && a.top === b.top && a.bottom === b.bottom);
}

function sameOutput(a: SurfaceSample, b: SurfaceSample): boolean {
  return sameZone(a.reading.zones.composer, b.reading.zones.composer)
    && sameZone(a.reading.zones.status, b.reading.zones.status)
    && a.statusTextDigest === b.statusTextDigest && a.statusStyleDigest === b.statusStyleDigest && a.tailDigest === b.tailDigest;
}

function outputGrowthText(aText: string, aRow: string, bText: string, bRow: string): boolean {
  if (!bRow || aText === bText) return false;
  if (!aRow) return true;
  return (aRow !== bRow && bRow.startsWith(aRow))
    || bText.startsWith(aText + '\n')
    || (aRow !== bRow && bText.split('\n').slice(0, -1).includes(aRow));
}

function outputGrowth(a: SurfaceSample, b: SurfaceSample): boolean {
  return outputGrowthText(a.tailText, a.tailRow, b.tailText, b.tailRow);
}

function sameRowIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

const STATUS_SYMBOL = /^([^\p{Letter}\p{Number}\p{White_Space}])(\s+\S.*)$/u;
const STATUS_METRICS = /\s+\([^()]*\)$/;
const STATUS_NUMBER = /\b\d+(?:\.\d+)?(?=(?:ms|[smh])\b|[kKmM]?\s+(?:tokens?|steps?|tasks?|items?|files?)\b|\/\d)|(?<=\/)\d+\b/g;

/** A changing leading glyph can accompany advancing timers and counters in the same status line. */
function animatesSymbol(before: readonly string[], after: readonly string[]): boolean {
  let changed = false;
  for (let row = 0; row < before.length; row++) {
    if (before[row] === after[row]) continue;
    if (changed) return false;
    const a = STATUS_SYMBOL.exec(before[row]);
    const b = STATUS_SYMBOL.exec(after[row]);
    if (!a || !b || a[1] === b[1]) return false;
    const normalize = (line: string) => line.replace(STATUS_METRICS, metrics => metrics.replace(STATUS_NUMBER, '#'));
    if (normalize(a[2]) !== normalize(b[2])) return false;
    changed = true;
  }
  return changed;
}

function rowIdAppended(before: readonly string[], after: readonly string[]): boolean {
  if (!before.length || !after.length) return false;
  const prior = new Set(before);
  let preserved = false;
  let appendedAfterPreserved = false;
  for (const id of after) {
    if (prior.has(id)) preserved = true;
    else if (preserved) appendedAfterPreserved = true;
  }
  return appendedAfterPreserved;
}

function motion(a: SurfaceSample, b: SurfaceSample): SurfaceReason | undefined {
  if (b.frameUnchanged) return undefined;
  if (a.reading.keyboard !== 'main_composer' || b.reading.keyboard !== 'main_composer') return undefined;
  const hasTailIdentity = Boolean(a.tailRowIds && b.tailRowIds);
  if (hasTailIdentity && a.tailRowIds && b.tailRowIds
      && rowIdAppended(a.tailRowIds, b.tailRowIds) && Boolean(b.tailRow) && a.tailText !== b.tailText) {
    return 'output_growth';
  }
  if (outputGrowth(a, b)) return 'output_growth';
  if (hasTailIdentity && outputGrowthText(a.transcriptTailText, a.transcriptTailRow, b.transcriptTailText, b.transcriptTailRow)) {
    return 'output_growth';
  }
  if (b.statusClean) return undefined;
  if (!a.reading.zones.status || !sameZone(a.reading.zones.status, b.reading.zones.status)) return undefined;
  if (a.statusTextDigest === b.statusTextDigest) {
    if (a.statusStyleDigest && b.statusStyleDigest && a.statusStyleDigest !== b.statusStyleDigest) return 'status_activity';
  } else if (animatesSymbol(a.statusTail, b.statusTail)) {
    return 'status_activity';
  }
}

function quietEnough(frame: TerminalSurfaceFrame): boolean {
  return frame.coverage === 'detached' || (frame.coverage === 'continuous' && (frame.quietMs ?? 0) >= PROSE_SETTLE_MS);
}

interface ObservedBinding {
  readonly terminalId: string;
  readonly epoch: number;
  readonly paneId?: string;
  readonly capturedAt: number;
}

interface UnknownHold extends Omit<ObservedBinding, 'capturedAt'> {
  readonly since: number;
  readonly gapAt?: number;
}

function sameAnchorScope(a: FrameEvidence, b: FrameEvidence): boolean {
  return sameBinding(a, b) && a.streamId === b.streamId
    && a.cols === b.cols && a.rows === b.rows && a.alternateScreen === b.alternateScreen;
}

function collectTranscriptRows(grid: CellGrid, top: number, bottom: number): readonly SurfaceAnchorRow[] | undefined {
  const rows: SurfaceAnchorRow[] = [];
  for (let y = Math.max(0, top), end = Math.min(grid.rows, bottom); y < end; y++) {
    const id = grid.row(y)?.rowId;
    if (typeof id !== 'string' || id.length === 0) continue;
    const text = (grid.rowText(y) ?? '').trimEnd();
    if (!text.trim()) continue;
    rows.push({ rowId: id, text });
  }
  return rows.length > 0 ? rows : undefined;
}

function collectRowIds(grid: CellGrid, top: number, bottom: number): readonly string[] | undefined {
  const ids: string[] = [];
  for (let y = Math.max(0, top), end = Math.min(grid.rows, bottom); y < end; y++) {
    const id = grid.row(y)?.rowId;
    if (typeof id === 'string' && id.length > 0) ids.push(id);
  }
  return ids.length > 0 ? ids : undefined;
}

/** One per binding. Retains two capture samples and the start timestamps of the current holds. */
export class SurfaceTracker {
  private last?: SurfaceSample;
  private baseline?: SurfaceSample;
  private unknown?: UnknownHold;
  private anchor?: SurfaceAnchor;

  constructor(
    private readonly profile: TuiSurfaceProfile,
    private readonly unknownEscalationMs = UNKNOWN_ESCALATION_MS,
    private readonly clock: Pick<AwakeClock, 'elapsedSince'> = awakeClock(),
  ) {}

  reset(): void {
    this.last = undefined;
    this.baseline = undefined;
    this.unknown = undefined;
    this.anchor = undefined;
  }

  /** A failed capture interrupts comparison without discarding a waiting terminal's deadline. */
  observeMissing(terminalId: string, epoch: number, capturedAt: number): SurfaceReading {
    this.last = undefined;
    this.baseline = undefined;
    this.anchor = undefined;
    return this.rememberUnknown(unresolved('missing_composer'), { terminalId, epoch, capturedAt }, capturedAt);
  }

  observe(frame: TerminalSurfaceFrame, context = IDLE_CONTEXT): SurfaceReading {
    const gapAt = this.unknownFor(frame)?.gapAt;
    if (gapAt !== undefined && frame.capturedAt < gapAt) return this.withUnknown(unresolved('stale_frame'), frame, gapAt);
    const prior = this.last;
    if (prior && sameBinding(prior, frame) && prior.streamId === frame.streamId && frame.frameId <= prior.frameId) {
      return this.readCurrent(frame, context);
    }
    const reading = readSurface(frame, this.profile, context, this.usableAnchorFor(frame));
    const previous = prior && comparable(prior, frame) ? prior : undefined;
    const current = sample(frame, reading, previous);
    const moving = previous && motion(previous, current);
    const ambiguousSince = reading.reason === 'ambiguous_status'
      ? (previous && !moving && sameOutput(previous, current) ? previous.ambiguousSince : undefined) ?? frame.capturedAt
      : undefined;

    let resolved = reading;
    if (moving && reading.foreground !== 'busy') resolved = { ...reading, foreground: 'busy', reason: moving };
    else if (ambiguousSince !== undefined && !context.nativeTurnOpen
      && this.clock.elapsedSince(ambiguousSince, frame.capturedAt) >= PROSE_SETTLE_MS
      && quietEnough(frame)) {
      resolved = { ...reading, foreground: 'ready', reason: undefined };
    }

    resolved = this.rememberUnknown(resolved, frame);
    this.baseline = previous;
    this.last = { ...current, reading: sampleReading(resolved), ambiguousSince };
    if (resolved.keyboard === 'main_composer' && resolved.zones.composer) {
      const composer = resolved.zones.composer;
      const transcriptRows = collectTranscriptRows(frame.grid, 0, composer.top);
      const composerRowIds = collectRowIds(frame.grid, composer.top, composer.bottom);
      this.anchor = {
        composer,
        ...(transcriptRows ? { transcriptRows } : {}),
        ...(composerRowIds ? { composerRowIds } : {}),
        cols: frame.cols,
        rows: frame.rows,
      };
    } else if (
      resolved.keyboard === 'dialog'
      || resolved.keyboard === 'terminal_blocker'
      || resolved.reason === 'alt_screen'
      || resolved.reason === 'pane_dead'
      || (resolved.reason === 'missing_composer' && prior?.reading.reason === 'missing_composer')
      || (prior !== undefined && !sameAnchorScope(prior, frame))
      || (this.anchor !== undefined && (this.anchor.cols !== frame.cols || this.anchor.rows !== frame.rows))
    ) {
      this.anchor = undefined;
    }
    return withStatusDigest(resolved, current.statusTextDigest);
  }

  /** Check a lock-held capture against the last settled observation without changing the observation window. */
  readCurrent(frame: TerminalSurfaceFrame, context = IDLE_CONTEXT): SurfaceReading {
    const gapAt = this.unknownFor(frame)?.gapAt;
    if (gapAt !== undefined && frame.capturedAt < gapAt) return this.withUnknown(unresolved('stale_frame'), frame, gapAt);
    const prior = this.last;
    if (prior && sameBinding(prior, frame) && prior.streamId === frame.streamId && frame.frameId < prior.frameId) {
      return this.withUnknown(unresolved('stale_frame'), frame, prior.capturedAt);
    }
    const reading = readSurface(frame, this.profile, context, this.usableAnchorFor(frame));
    if (!prior || !comparable(prior, frame)) {
      const digest = reading.zones.status ? hashSurfaceZone(frame.grid, reading.zones.status) : undefined;
      return withStatusDigest(this.withUnknown(reading, frame), digest);
    }
    const current = sample(frame, reading, prior);
    const moving = frame.frameId !== prior.frameId ? motion(prior, current) : undefined;
    if (moving && reading.foreground !== 'busy') {
      return withStatusDigest({ ...reading, foreground: 'busy', reason: moving }, current.statusTextDigest);
    }
    if (reading.keyboard === 'main_composer' && sameOutput(prior, current)) {
      if (prior.reading.reason === 'status_activity' || prior.reading.reason === 'output_growth') {
        return withStatusDigest({ ...reading, foreground: 'busy', reason: prior.reading.reason }, current.statusTextDigest);
      }
      if (reading.reason === 'ambiguous_status' && prior.reading.foreground === 'ready'
          && prior.ambiguousSince !== undefined && this.baseline && sameOutput(this.baseline, prior)
          && !context.nativeTurnOpen && quietEnough(frame) && prior.outputRevision === frame.outputRevision) {
        return withStatusDigest({ ...reading, foreground: 'ready', reason: undefined }, current.statusTextDigest);
      }
    }
    return withStatusDigest(this.withUnknown(reading, frame), current.statusTextDigest);
  }

  private usableAnchorFor(frame: TerminalSurfaceFrame): SurfaceAnchor | undefined {
    const prior = this.last;
    const anchor = this.anchor;
    if (!prior || !anchor || !sameAnchorScope(prior, frame)) return undefined;
    return anchor.cols === frame.cols && anchor.rows === frame.rows ? anchor : undefined;
  }

  private unknownFor(binding: ObservedBinding): UnknownHold | undefined {
    const hold = this.unknown;
    if (hold && hold.terminalId === binding.terminalId && hold.epoch === binding.epoch
      && (hold.paneId === undefined || binding.paneId === undefined || hold.paneId === binding.paneId)) return hold;
  }

  private withUnknown(reading: SurfaceReading, binding: ObservedBinding, capturedAt = binding.capturedAt): SurfaceReading {
    if (reading.foreground !== 'unknown') return reading;
    const unknownSince = this.unknownFor(binding)?.since ?? capturedAt;
    return { ...reading, unknownSince, escalationReady: this.clock.elapsedSince(unknownSince, capturedAt) >= this.unknownEscalationMs };
  }

  private rememberUnknown(reading: SurfaceReading, binding: ObservedBinding, gapAt?: number): SurfaceReading {
    const resolved = this.withUnknown(reading, binding);
    this.unknown = resolved.unknownSince === undefined ? undefined : {
      terminalId: binding.terminalId, epoch: binding.epoch,
      paneId: binding.paneId ?? this.unknownFor(binding)?.paneId,
      since: resolved.unknownSince, gapAt,
    };
    return resolved;
  }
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
export function surfaceFrameFromString(raw: string, options: SurfaceStringOptions): TerminalSurfaceFrame {
  const lines = raw.split(/\r?\n/);
  // This upper bound only sizes synthetic frames. All subsequent positions come from the decoded cells.
  const cols = options.cols ?? Math.max(4, stripTerminalSequences(raw).split('\n')
    .reduce((max, line) => Math.max(max, /^[\x00-\x7f]*$/.test(line) ? line.length : line.length * 2), 0));
  const rows = options.rows ?? lines.length;
  const grid = decodeSurfaceGrid(lines, { cols, rows, styled: options.styleAvailable });
  const hasCursor = options.cursorVisible !== undefined || options.cursorX !== undefined || options.cursorY !== undefined;
  const frame: StringFrame = {
    ...(!hasCursor && { [STRING_FRAME]: true as const }),
    terminalId: options.terminalId ?? '',
    paneId: options.paneId ?? '',
    epoch: options.epoch ?? 0,
    frameId: options.frameId ?? 0,
    capturedAt: options.capturedAt ?? 0,
    coverage: 'detached',
    cols: grid.cols,
    rows: grid.rows,
    cursorX: options.cursorX ?? 0,
    cursorY: options.cursorY ?? 0,
    cursorVisible: options.cursorVisible ?? false,
    alternateScreen: options.alternateScreen ?? false,
    paneInMode: options.paneInMode ?? false,
    paneDead: options.paneDead ?? false,
    ...(options.passwordInput !== undefined ? { passwordInput: options.passwordInput } : {}),
    ...(options.modes !== undefined ? { modes: options.modes } : {}),
    ...(options.cursorVisualStyle !== undefined ? { cursorVisualStyle: options.cursorVisualStyle } : {}),
    grid,
  };
  return frame;
}
