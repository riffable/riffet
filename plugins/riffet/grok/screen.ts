import type { AgentTerminalControl, AgentTerminals } from '@riffet/plugin-api/experimental/agent';
import {
  AppError, borderColumns, lastRowMatching, promptInputLeft, readSurface, redactSensitiveText, rowBand,
  stripTerminalSequences, surfaceFrameFromString, SurfaceSession,
  type CellGrid, type DraftCodec, type SurfaceComposer, type SurfaceControlPort, type SurfaceReading,
  type SurfaceTerminalPort, type SurfaceTracker, type SurfaceWatchOptions, type SurfaceWatchSubscriptionOptions,
  type SurfaceZone, type TerminalSurfaceFrame, type TuiSurfaceProfile,
} from '@riffet/plugin-api/kit';

/** What a Grok Build pane shows (docs/GROK.md §2 "TUI"). */
export interface GrokScreen {
  /** The framed composer and its footer are both on screen. Narrow panes omit the shortcuts hint. */
  ready: boolean;
  /** The text after the prompt glyph of the composer; undefined without a composer. */
  draft?: string;
  /** `Ctrl+c:cancel` in the footer, a spinner line ending in `[stop]`, or a connection retry banner. */
  busy: boolean;
  /** An approval card (`┃  ›`). */
  approval: boolean;
  /** `▾ Queued`: Grok holds a message of its own. */
  queued: boolean;
  /** The folder trust dialog, which `--trust` should have skipped. */
  trust: boolean;
}

export interface GrokSurface {
  readonly reading: SurfaceReading;
  readonly state: GrokScreen;
  /** The CLI is stuck retrying an unreachable model endpoint (`Connection failed | Retrying`). */
  readonly retrying: boolean;
}

const BOX_TOP = /^\s*╭─+╮\s*$/;
const BOX_BOTTOM = /^\s*╰─+.*─+╯\s*$/;
const COMPOSER = /^\s*│\s*❯(.*?)│?\s*$/;
const FOOTER = /Ctrl\+x:shortcuts|\bEnter:send\b/;
const BUSY_FOOTER = /Ctrl\+c:cancel/;
const BUSY_STATUS = /\[stop\]\s*$/;
const RETRYING = /Connection failed\s*\|\s*Retrying\b/i;
const QUEUED = /▾\s*Queued\b/;
const APPROVAL = /^\s*┃\s+›/;
const TRUST = 'Do you trust the contents of this directory?';
const PASTE_CHIP = /^\[Pasted:\s*(?:(\d+)\s+lines?|(\d+(?:\.\d+)?)\s*(B|KB|MB))\]$/i;
const SCROLLBAR = /^[▁▂▃▄▅▆▇█▀░▒▓]$/;

function locateBoxedComposer(grid: CellGrid, footerY: number): SurfaceComposer | undefined {
  const bottom = lastRowMatching(grid, BOX_BOTTOM, footerY);
  if (bottom < 2) return undefined;
  const top = lastRowMatching(grid, BOX_TOP, bottom);
  if (top < 0 || bottom - top < 2) return undefined;
  const topCols = borderColumns(grid, top, '╭', '╮');
  const bottomCols = borderColumns(grid, bottom, '╰', '╯');
  if (!topCols || !bottomCols || topCols.left !== bottomCols.left || topCols.right !== bottomCols.right) return undefined;

  const boxLeft = topCols.left;
  const boxRight = topCols.right;
  const promptRow = top + 1;
  if (grid.cell(boxLeft, promptRow)?.char !== '│') return undefined;
  let promptX = -1;
  for (let x = boxLeft + 1; x < boxRight; x++) {
    const ch = grid.cell(x, promptRow)?.char ?? '';
    if (!ch.trim()) continue;
    if (ch === '❯') promptX = x;
    break;
  }
  if (promptX < 0) return undefined;
  const inputLeft = promptInputLeft(grid, promptRow, promptX, boxRight);
  if (inputLeft === undefined) return undefined;

  let hasScrollbar = false;
  for (let y = promptRow; y < bottom; y++) {
    if (grid.cell(boxLeft, y)?.char !== '│') return undefined;
    const rightCell = grid.cell(boxRight, y)?.char;
    if (rightCell !== '│') return undefined;
    const bar = grid.cell(boxRight - 2, y)?.char ?? '';
    const pad = grid.cell(boxRight - 1, y)?.char ?? '';
    if (SCROLLBAR.test(bar) && !pad.trim()) hasScrollbar = true;
  }
  const inputRight = hasScrollbar && boxRight - 2 > inputLeft ? boxRight - 2 : boxRight;
  return {
    left: boxLeft, right: boxRight + 1, top, bottom: bottom + 1,
    input: { left: inputLeft, right: inputRight, top: promptRow, bottom },
    continuationLeft: inputLeft,
    hint: { x: inputLeft, y: promptRow },
    legacyFocus: true,
  };
}

function locateUnboxedComposer(grid: CellGrid, footerY: number): SurfaceComposer | undefined {
  const row = lastRowMatching(grid, COMPOSER, footerY);
  if (row < 0) return undefined;
  let left = -1;
  let promptX = -1;
  let right = grid.cols;
  for (let x = 0; x < grid.cols; x++) {
    const ch = grid.cell(x, row)?.char ?? '';
    if (left < 0 && ch === '│') { left = x; continue; }
    if (left >= 0 && promptX < 0 && ch === '❯') { promptX = x; continue; }
    if (promptX >= 0 && ch === '│') right = x;
  }
  if (left < 0 || promptX < 0) return undefined;
  const inputLeft = promptInputLeft(grid, row, promptX, right);
  if (inputLeft === undefined) return undefined;
  const zoneRight = Math.min(grid.cols, right + (right < grid.cols ? 1 : 0));
  return {
    left, right: zoneRight, top: row, bottom: row + 1,
    input: { left: inputLeft, right, top: row, bottom: row + 1 },
    continuationLeft: inputLeft,
    hint: { x: inputLeft, y: row },
    legacyFocus: true,
  };
}

function locateComposer(grid: CellGrid): SurfaceComposer | undefined {
  const lastContent = lastRowMatching(grid, /\S/);
  if (lastContent < 1) return undefined;
  const footerY = lastRowMatching(grid, FOOTER);
  if (footerY < 1 || footerY !== lastContent) return undefined;
  const boxed = locateBoxedComposer(grid, footerY);
  const composer = boxed ?? locateUnboxedComposer(grid, footerY);
  if (!composer) return undefined;
  // Only blank rows (plus a single closing box border when an unboxed fallback matched a
  // mismatched-width test frame) may sit between the composer and the bottom footer bar.
  let sawBottomBorder = Boolean(boxed);
  for (let y = composer.bottom; y < footerY; y++) {
    const line = grid.rowText(y) ?? '';
    if (!line.trim()) continue;
    if (!sawBottomBorder && y === composer.bottom && BOX_BOTTOM.test(line)) {
      sawBottomBorder = true;
      continue;
    }
    return undefined;
  }
  return composer;
}

const APPROVAL_CARD_ROW = /^\s*┃/;
const MAX_APPROVAL_CARD_ROWS = 16;

function detectGrokOverlay(grid: CellGrid, composer: SurfaceComposer | undefined): { zone: SurfaceZone; kind: 'approval' | 'trust' } | undefined {
  if (composer) {
    // Grok renders approval cards directly above the live composer box, with every card row
    // carrying the `┃` border. Stop immediately at the first non-card prose row so transcript
    // quotes of `┃  ›` or folder trust text above the composer never lock out input.
    let y = composer.top - 1;
    if (y >= 0 && BOX_TOP.test(grid.rowText(y) ?? '')) y -= 1;
    let blanks = 0;
    while (y >= 0 && !(grid.rowText(y) ?? '').trim() && blanks < 2) { y -= 1; blanks += 1; }
    let inspected = 0;
    let found = -1;
    let consecutiveBlanks = 0;
    while (y >= 0 && inspected < MAX_APPROVAL_CARD_ROWS) {
      const line = grid.rowText(y) ?? '';
      if (!line.trim()) {
        if (inspected === 0 || ++consecutiveBlanks > 1) break;
        y -= 1;
        inspected += 1;
        continue;
      }
      consecutiveBlanks = 0;
      if (!APPROVAL_CARD_ROW.test(line)) break;
      if (APPROVAL.test(line)) found = y;
      y -= 1;
      inspected += 1;
    }
    return found >= 0 ? { zone: rowBand(grid, found, found + 1)!, kind: 'approval' } : undefined;
  }
  // Without a composer, inspect only the bottom foreground region (up to 16 non-empty rows).
  let seen = 0;
  for (let y = grid.rows - 1; y >= 0 && seen < MAX_APPROVAL_CARD_ROWS; y--) {
    const line = grid.rowText(y) ?? '';
    if (!line.trim()) continue;
    seen += 1;
    if (APPROVAL.test(line)) return { zone: rowBand(grid, y, y + 1)!, kind: 'approval' };
    if (line.includes(TRUST)) return { zone: rowBand(grid, y, y + 1)!, kind: 'trust' };
  }
  return undefined;
}

function locateOverlay(grid: CellGrid, composer: SurfaceComposer | undefined): SurfaceZone | undefined {
  return detectGrokOverlay(grid, composer)?.zone;
}

function locateStatus(grid: CellGrid, composer: SurfaceComposer): SurfaceZone | undefined {
  const start = Math.max(0, composer.top - 4);
  for (let y = composer.top - 1; y >= start; y--) {
    const line = grid.rowText(y) ?? '';
    if (BUSY_STATUS.test(line) || QUEUED.test(line) || RETRYING.test(line)) {
      return rowBand(grid, y, y + 1);
    }
  }
  return undefined;
}

function rowLines(grid: CellGrid, top: number, bottom: number): string[] {
  const lines: string[] = [];
  for (let y = Math.max(0, top); y < Math.min(grid.rows, bottom); y++) {
    lines.push(grid.rowText(y) ?? '');
  }
  return lines;
}

function tailNonEmptyLines(grid: CellGrid, count = 6): string[] {
  const lines: string[] = [];
  for (let y = grid.rows - 1; y >= 0 && lines.length < count; y--) {
    const text = grid.rowText(y) ?? '';
    if (text.trim()) lines.push(text);
  }
  return lines;
}

function zoneBusySignals(grid: CellGrid, zones: Pick<SurfaceReading['zones'], 'composer' | 'footer'>) {
  const { composer, footer } = zones;
  const statusLines = composer ? rowLines(grid, composer.top - 4, composer.top) : tailNonEmptyLines(grid);
  const footerLines = composer
    ? (footer ? rowLines(grid, footer.top, footer.bottom) : [])
    : statusLines;
  return {
    busyFooter: footerLines.some(line => BUSY_FOOTER.test(line)),
    busyStatus: statusLines.some(line => BUSY_STATUS.test(line)),
    queued: statusLines.some(line => QUEUED.test(line)),
    retrying: statusLines.some(line => RETRYING.test(line)),
  };
}

export const GROK_SURFACE_PROFILE: TuiSurfaceProfile = {
  supportedBuffers: ['normal', 'alternate'],
  locateComposer,
  locateStatus,
  locateOverlay,
  foreground(grid, { composer, footer }) {
    if (!composer) return 'unknown';
    const { busyFooter, busyStatus, queued, retrying } = zoneBusySignals(grid, { composer, footer });
    return busyFooter || busyStatus || queued || retrying ? 'busy' : 'ready';
  },
  background: (_grid, { composer }) => (composer ? 'none' : 'unknown'),
  allowSoftwareCursor: true,
  focusWithoutCursor: true,
  placeholderStyles: ['dim', 'inverse_then_dim', 'muted_fg'],
  isOpaqueDraft: text => PASTE_CHIP.test(text.trim()),
};

export const normalizeGrokDraft = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').trimEnd();

function compact(text: string): string {
  return text.replace(/\s+/g, '');
}

function matchGrokPasteChip(draftText: string, expectedText: string): boolean {
  if (!normalizeGrokDraft(expectedText)) return false;
  const chip = PASTE_CHIP.exec(draftText.trim());
  if (!chip) return false;
  if (chip[1]) {
    const lines = expectedText.replace(/\r\n?/g, '\n').split('\n').length;
    return Number(chip[1]) === lines;
  }
  const shownValue = Number(chip[2]);
  const unit = (chip[3] ?? '').toUpperCase();
  const bytes = Buffer.byteLength(expectedText, 'utf8');
  if (unit === 'B') return Math.abs(shownValue - bytes) <= 1;
  const div1024 = unit === 'MB' ? 1024 * 1024 : 1024;
  const div1000 = unit === 'MB' ? 1000 * 1000 : 1000;
  const lo = Math.min(bytes / div1024, bytes / div1000);
  const hi = Math.max(bytes / div1024, bytes / div1000);
  return shownValue >= Math.floor(lo) - 1 && shownValue <= Math.ceil(hi) + 1;
}

function matchGrokScrolledOrCompact(draftText: string, expectedText: string): boolean {
  const shown = draftText.trimEnd();
  const expected = normalizeGrokDraft(expectedText);
  if (!expected) return false;
  if (shown === expected) return true;
  if (PASTE_CHIP.test(shown.trim())) return false;
  const flatShown = compact(shown);
  const flatExpected = compact(expected);
  if (!flatShown) return false;
  if (flatShown === flatExpected) return true;
  // Long single-line or multi-line pastes scroll inside Grok's fixed-height composer box:
  // match when the visible scrolled rows form a substantial suffix of the expected text.
  const lines = shown.split('\n');
  return lines.length >= 2 && flatShown.length >= 32 && flatExpected.endsWith(flatShown);
}

function isGrokOwnedPrefix(reading: SurfaceReading, draftText: string, expectedText: string): boolean {
  if (reading.keyboard !== 'main_composer') return false;
  if (reading.draft === 'empty' || reading.draft === 'placeholder') return true;
  if (reading.draft === 'ownedDraft') return true;
  if (reading.draft !== 'foreignDraft') return false;
  const shown = draftText.trim();
  if (!shown) return false;
  if (PASTE_CHIP.test(shown)) return matchGrokPasteChip(shown, expectedText);
  const flatShown = compact(shown);
  const flatExpected = compact(normalizeGrokDraft(expectedText));
  return Boolean(flatShown) && (flatExpected.startsWith(flatShown) || flatExpected.endsWith(flatShown));
}

export const GROK_DRAFT_CODEC: DraftCodec = {
  normalize: normalizeGrokDraft,
  matchChip: (draftText, expectedText) => matchGrokPasteChip(draftText, expectedText),
  matchCustom: (_frame, reading, expectedText) =>
    reading.draftText !== undefined && matchGrokScrolledOrCompact(reading.draftText, expectedText),
  isOwnedPrefix: (draftText, attemptedText, _frame, reading) => isGrokOwnedPrefix(reading, draftText, attemptedText),
};

/** Whether the visible composer draft proves `expectedText` was pasted completely. */
export function grokPasteMatches(surface: GrokSurface, expectedText: string): boolean {
  const { reading } = surface;
  if (reading.keyboard !== 'main_composer') return false;
  if (reading.draft === 'ownedDraft') return true;
  if (reading.draft !== 'foreignDraft' || !reading.draftText) return false;
  return matchGrokPasteChip(reading.draftText, expectedText)
    || matchGrokScrolledOrCompact(reading.draftText, expectedText);
}

/** Whether the composer only holds empty space or a prefix/fragment of our own attempted paste (never foreign text). */
export function grokDraftOwnedPrefix(surface: GrokSurface, expectedText: string): boolean {
  return isGrokOwnedPrefix(surface.reading, surface.reading.draftText ?? '', expectedText);
}

export function grokComposerEmpty(surface: GrokSurface): boolean {
  return surface.reading.keyboard === 'main_composer'
    && (surface.reading.draft === 'empty' || surface.reading.draft === 'placeholder');
}

function buildGrokSurface(frame: TerminalSurfaceFrame, reading: SurfaceReading): GrokSurface {
  const unusable = frame.paneDead || frame.paneInMode || frame.truncated || frame.grid.truncated;
  // Derive approval/trust from the exact same zone-scoped detector as `locateOverlay` so
  // transcript quotes never diverge from `reading.keyboard`.
  const overlay = unusable ? undefined : detectGrokOverlay(frame.grid, reading.zones.composer);
  const approval = overlay?.kind === 'approval';
  const trust = overlay?.kind === 'trust';
  const signals = unusable
    ? { busyFooter: false, busyStatus: false, queued: false, retrying: false }
    : zoneBusySignals(frame.grid, reading.zones);
  const { queued, retrying } = signals;
  const busy = reading.foreground === 'busy' || signals.busyFooter || signals.busyStatus || signals.retrying;
  const hasComposer = reading.zones.composer !== undefined;
  const ready = hasComposer && reading.keyboard === 'main_composer';
  const draft = hasComposer
    ? (reading.draft === 'empty' || reading.draft === 'placeholder' ? '' : (reading.draftText ?? '').trim())
    : undefined;
  return {
    reading,
    retrying,
    state: { ready, ...(draft !== undefined ? { draft } : {}), busy, approval, queued, trust },
  };
}

export function inspectGrokSurface(
  frame: TerminalSurfaceFrame,
  tracker?: SurfaceTracker,
  observe = false,
  options: { nativeTurnOpen?: boolean; expectedOwnedText?: string } = {},
): GrokSurface {
  const context = {
    nativeTurnOpen: options.nativeTurnOpen ?? false,
    expectedOwnedText: options.expectedOwnedText !== undefined ? normalizeGrokDraft(options.expectedOwnedText) : undefined,
    allowPlainPlaceholder: true,
  };
  const reading = tracker
    ? (observe ? tracker.observe(frame, context) : tracker.readCurrent(frame, context))
    : readSurface(frame, GROK_SURFACE_PROFILE, context);
  return buildGrokSurface(frame, reading);
}

type Binding = { id: string; epoch: number };

const EMPTY_PORT: SurfaceTerminalPort = {};
const MISSING_CONTROL: SurfaceControlPort = { screen: async () => undefined };
const MISSING_READING: SurfaceReading = {
  zones: {}, keyboard: 'unknown', foreground: 'unknown', background: 'unknown',
  draft: 'unknown', reason: 'missing_composer', escalationReady: false,
};
const MISSING_STATE: GrokScreen = { ready: false, busy: false, approval: false, queued: false, trust: false };

/** Reads one Grok Build pane with atomic TerminalSurfaceFrame captures, watchSurface events, and SurfaceSession holds. */
export class GrokSurfaceReader {
  private port: SurfaceTerminalPort;
  private readonly session: SurfaceSession;

  constructor(terminals?: AgentTerminals) {
    this.port = terminals ?? EMPTY_PORT;
    const reader = this;
    const delegatingPort: SurfaceTerminalPort = {
      get surfaceFrame() {
        return reader.port.surfaceFrame?.bind(reader.port);
      },
      get watchSurface() {
        return reader.port.watchSurface?.bind(reader.port);
      },
      get supportsSurfaceWatch() {
        return reader.port.supportsSurfaceWatch?.bind(reader.port);
      },
      get screen() {
        return reader.port.screen?.bind(reader.port);
      },
    };
    this.session = new SurfaceSession(delegatingPort, GROK_SURFACE_PROFILE, {
      allowPlainPlaceholder: true,
      staleError: () => new AppError('TERMINAL_INTERACTION_STALE', 'The Grok Build terminal changed during the interaction', 409),
    });
  }

  async capture(
    terminals: AgentTerminals,
    binding: Binding,
    options: { fresh?: boolean; control?: AgentTerminalControl } = {},
  ): Promise<TerminalSurfaceFrame | undefined> {
    this.port = terminals;
    return this.session.capture(binding, {
      fresh: options.fresh ?? true,
      control: options.control,
      throwOnStale: Boolean(options.control),
    });
  }

  inspect(
    frame: TerminalSurfaceFrame | undefined,
    binding: Binding,
    options: { observe?: boolean; nativeTurnOpen?: boolean; expectedOwnedText?: string } = {},
  ): GrokSurface {
    if (!frame) {
      return { reading: MISSING_READING, retrying: false, state: MISSING_STATE };
    }
    const expectedOwnedText = options.expectedOwnedText !== undefined
      ? normalizeGrokDraft(options.expectedOwnedText)
      : undefined;
    const { reading } = this.session.resolve(frame, binding, {
      observe: options.observe ?? false,
      nativeTurnOpen: options.nativeTurnOpen ?? false,
      ...(expectedOwnedText !== undefined ? { expectedOwnedText } : {}),
      allowPlainPlaceholder: true,
    });
    return buildGrokSurface(frame, reading);
  }

  /** Records a missing capture on the underlying SurfaceSession tracker so unknown holds escalate on schedule. */
  async observeMissing(binding: Binding): Promise<GrokSurface> {
    const { reading } = await this.session.read(binding, { observe: true, control: MISSING_CONTROL });
    return { reading, retrying: false, state: MISSING_STATE };
  }

  createWake(
    terminals: AgentTerminals,
    terminalId: string,
    options?: SurfaceWatchOptions,
  ): ((notify: () => void) => () => void) | undefined {
    this.port = terminals;
    return this.session.createWake(terminalId, options);
  }

  watch(
    terminals: AgentTerminals,
    terminalId: string,
    listener: (frame: TerminalSurfaceFrame, reason?: string) => void,
    options?: SurfaceWatchSubscriptionOptions,
  ): () => void {
    this.port = terminals;
    return this.session.watch(terminalId, listener, options);
  }

  reset(): void {
    this.session.reset();
  }

  dispose(): void {
    this.session.dispose();
  }
}

export function readGrokScreen(raw: string | undefined): GrokScreen {
  if (!raw) return { ready: false, busy: false, approval: false, queued: false, trust: false };
  const frame = surfaceFrameFromString(raw, { styleAvailable: /\x1b\[[0-9:;]*m/.test(raw) });
  return inspectGrokSurface(frame).state;
}

/** Composer at rest: ready, nothing typed, nothing running or waiting. */
export const idleScreen = (screen: GrokScreen) => screen.ready && screen.draft === '' && !screen.busy && !screen.approval && !screen.queued;

export const grokReady = (raw: string) => readGrokScreen(raw).ready;

const ERROR_LINE = /^(?:Cannot\b|Unable to\b|Failed\b|\w*Error:|error:|Unauthorized\b|Not authenticated\b|Invalid API key\b)/i;

/** Why Grok did not come up, from its output; undefined while it just has not drawn yet. */
export function grokStartupError(raw: string): string | undefined {
  const screen = readGrokScreen(raw);
  if (screen.ready) return undefined;
  if (screen.trust) return 'Grok Build is asking to trust this folder';
  const line = stripTerminalSequences(raw).split('\n').map(entry => entry.trim()).find(entry => ERROR_LINE.test(entry));
  return line ? `Grok Build failed to start: ${redactSensitiveText(line).slice(0, 300)}` : undefined;
}
