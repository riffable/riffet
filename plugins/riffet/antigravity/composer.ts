import { createHash } from 'node:crypto';
import { samePromptText } from '@contracts';
import type { AgentTerminalControl, AgentTerminals } from '@riffet/plugin-api/experimental/agent';
import {
  SurfaceTracker, surfaceFrameFromString,
  type CellGrid, type SurfaceComposer, type SurfaceReading, type SurfaceZone, type TerminalSurfaceFrame, type TuiSurfaceProfile,
} from '@riffet/plugin-api/kit';

export const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const RULE = /^[─━]{8,}[ \t]*$/;
const PROMPT = /^ *> ?/;
const HIDDEN_ROWS = /^↑ ([1-9]\d*) more lines?$/;
const MODE_HINT = /^[A-Z][A-Za-z-]* mode: .* \(shift\+tab to cycle\)$/;
const CHOICE = /^\s*>\s*(?:\[[ xX]\]|\d+\.\s+\S)/;
const SURVEY = /^\s*How's the CLI experience so far\?/i;
const MENU_KEYS = /↑\/↓|\benter Confirm\b|\benter Toggle\b/i;
const band = (grid: CellGrid, top: number, bottom: number): SurfaceZone => ({ left: 0, right: grid.cols, top, bottom });

function rules(grid: CellGrid): number[] {
  const rows: number[] = [];
  for (let y = 0; y < grid.rows; y++) if (RULE.test(grid.rowText(y) ?? '')) rows.push(y);
  return rows;
}

function taskBlock(grid: CellGrid, top: number, bottom: number): boolean {
  let task = false;
  for (let y = top; y < bottom; y++) {
    const line = grid.rowText(y) ?? '';
    if (!line.trim()) continue;
    if (!/^ /.test(line)) return false;
    if (/^ +● \[\d{2}:\d{2}:\d{2}\]/.test(line)) task = true;
  }
  return task;
}

/** agy draws its rule pairs at column zero. Only the background task block may follow the composer. */
function locateComposer(grid: CellGrid): SurfaceComposer | undefined {
  const borders = rules(grid);
  let top = borders.at(-2);
  let bottom = borders.at(-1);
  if (top === undefined || bottom === undefined) return;
  if (!PROMPT.test(grid.rowText(top + 1) ?? '') && taskBlock(grid, top + 1, bottom)) {
    bottom = top;
    top = borders.at(-3);
  }
  if (top === undefined || top + 1 >= bottom) return;
  const row = top + 1;
  const match = PROMPT.exec(grid.rowText(row) ?? '');
  if (!match) return;
  const promptX = match[0].indexOf('>');
  const afterPrompt = promptX + 1;
  // agy reserves one column between '>' and the draft, including when the frame omits trailing blanks.
  const inputLeft = afterPrompt + (grid.cell(afterPrompt, row)?.char.trim() ? 0 : 1);
  if (inputLeft >= grid.cols) return;
  const continuationLeft = promptX + 2;
  for (let y = row + 1; y < bottom; y++) {
    const line = grid.rowText(y) ?? '';
    if (line.trim() && !line.startsWith(' '.repeat(continuationLeft))) return;
  }
  return {
    ...band(grid, top, bottom + 1),
    input: { ...band(grid, row, bottom), left: inputLeft },
    continuationLeft,
    hint: { x: inputLeft, y: row },
    legacyFocus: true,
  };
}

function locateOverlay(grid: CellGrid, composer: SurfaceComposer | undefined): SurfaceZone | undefined {
  const onboarding = onboardingScreen(grid.plainText());
  const lastRule = rules(grid).at(-1) ?? -1;
  for (let y = 0; y < grid.rows; y++) {
    const line = grid.rowText(y) ?? '';
    const input = composer && y >= composer.input.top && y < composer.input.bottom;
    if ((onboarding && /^(?:Welcome to Antigravity CLI!|Terms of Service & Data Use) *$/.test(line))
      || (input && y === composer.input.top && CHOICE.test(line))
      || (y >= (composer?.bottom ?? lastRule + 1) && (CHOICE.test(line) || SURVEY.test(line) || MENU_KEYS.test(line)))) {
      return band(grid, y, y + 1);
    }
  }
}

export const ANTIGRAVITY_SURFACE_PROFILE: TuiSurfaceProfile = {
  supportedBuffers: ['normal', 'alternate'],
  locateComposer,
  locateOverlay,
  foreground: () => 'ready', // The local protocol and live trajectory also have to confirm foreground idle.
  background: (grid, { composer }) => {
    if (!composer) return 'unknown';
    const lastRule = rules(grid).at(-1);
    return lastRule !== undefined && taskBlock(grid, composer.bottom, lastRule) ? 'present' : 'none';
  },
  allowSoftwareCursor: true,
  placeholderStyles: ['dim', 'inverse_then_dim', 'muted_fg'],
  plainPlaceholder: text => MODE_HINT.test(text),
  unstyledPlaceholder: (text, _grid, zones, frame) => Boolean(frame.cursorVisible && zones.composer
    && frame.cursorX === zones.composer.input.left && frame.cursorY === zones.composer.input.top && MODE_HINT.test(text)),
  isOpaqueDraft: text => PASTE_CHIP.test(text) || hasImageMark(text),
};

export function choiceOpen(frame: TerminalSurfaceFrame, { zones }: SurfaceReading): boolean {
  return Boolean(zones.overlay && CHOICE.test(frame.grid.rowText(zones.overlay.top) ?? ''));
}

export function escapeClosesOverlay(frame: TerminalSurfaceFrame | undefined, { zones }: SurfaceReading): boolean {
  if (!frame) return false;
  for (const zone of [zones.overlay, zones.footer]) {
    if (!zone) continue;
    for (let y = zone.top; y < zone.bottom; y++) {
      if (/\besc to cancel\b/i.test(frame.grid.rowText(y) ?? '')) return true;
    }
  }
  return false;
}

export const editableComposer = (reading: SurfaceReading) => reading.keyboard === 'main_composer';
export const emptyComposer = (reading: SurfaceReading) =>
  editableComposer(reading) && (reading.draft === 'empty' || reading.draft === 'placeholder');

export const readyComposer = (reading: SurfaceReading) => reading.foreground === 'ready' && emptyComposer(reading);

export class AgySurfaceReader {
  private readonly tracker = new SurfaceTracker(ANTIGRAVITY_SURFACE_PROFILE);
  private fallbackFrameId = 0;

  constructor(private readonly terminals: AgentTerminals, private readonly terminalId: string) {}

  async read(
    options: {
      control?: AgentTerminalControl;
      observe?: boolean;
      expectedEpoch?: number;
      expectedOwnedText?: string;
      expectedPane?: Pick<TerminalSurfaceFrame, 'paneId' | 'streamId'>;
    } = {},
  ): Promise<{ frame?: TerminalSurfaceFrame; reading: SurfaceReading }> {
    const { terminals, terminalId } = this;
    const { control, observe, expectedEpoch, expectedOwnedText, expectedPane } = options;
    const terminal = await terminals.get(terminalId).catch(() => undefined);
    let frame: TerminalSurfaceFrame | undefined;
    if (terminal && terminal.id === terminalId && (expectedEpoch === undefined || terminal.epoch === expectedEpoch)) {
      const atomic = control ? control.surfaceFrame?.() : terminals.surfaceFrame?.(terminalId, { fresh: true });
      if (atomic) frame = await atomic.catch(() => undefined);
      else {
        const capture = { fresh: true, styled: true };
        const raw = await (control ? control.screen(capture) : terminals.screen?.(terminalId, capture))?.catch(() => undefined);
        if (raw !== undefined) frame = surfaceFrameFromString(raw, {
          styleAvailable: /\x1b\[[0-9;:]*m/.test(raw), terminalId, paneId: terminalId, epoch: terminal.epoch,
          frameId: ++this.fallbackFrameId, capturedAt: Date.now(),
        });
      }
      if (frame?.terminalId !== terminalId || frame?.epoch !== terminal.epoch
        || (expectedPane && (expectedPane.paneId !== frame.paneId || expectedPane.streamId !== frame.streamId))) frame = undefined;
    }
    const context = { nativeTurnOpen: false, expectedOwnedText, allowPlainPlaceholder: true };
    if (frame) return { frame, reading: observe ? this.tracker.observe(frame, context) : this.tracker.readCurrent(frame, context) };
    return {
      reading: observe && terminal
        ? this.tracker.observeMissing(terminalId, terminal.epoch, Date.now())
        : { zones: {}, keyboard: 'unknown', foreground: 'unknown', background: 'unknown', draft: 'unknown',
            reason: 'missing_composer', escalationReady: false },
    };
  }

  reset(): void { this.tracker.reset(); }
}

type WipeControl = Pick<AgentTerminalControl, 'keys'>;
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const MAX_WIPE_ROUNDS = 20;
const WIPE_KEY_PAUSE_MS = 40;

/** Under an existing interaction lock, clear the prompt without Ctrl-C (twice quits agy 1.5.18). */
export async function wipeComposer(
  control: WipeControl,
  read: () => Promise<SurfaceReading>,
  abortCheck?: () => Promise<boolean> | boolean,
  mayErase: (reading: SurfaceReading) => boolean = editableComposer,
): Promise<{ cleared: boolean; aborted: boolean }> {
  let reading = await read();
  let stalled = 0;
  for (let round = 0; round < MAX_WIPE_ROUNDS; round++) {
    const before = reading.draftText;
    for (const key of ['C-u', 'C-k', 'BSpace']) {
      if (abortCheck && (await abortCheck())) return { cleared: false, aborted: true };
      if (emptyComposer(reading)) return { cleared: true, aborted: false };
      if (!mayErase(reading)) return { cleared: false, aborted: false };
      await control.keys([key]);
      await pause(WIPE_KEY_PAUSE_MS);
      reading = await read();
    }
    if (reading.draftText !== before) stalled = 0;
    else if (++stalled >= 2) break;
  }
  if (abortCheck && (await abortCheck())) return { cleared: false, aborted: true };
  return { cleared: emptyComposer(reading), aborted: false };
}

/** agy 1.5.18 shows these before starting its local protocol. The footer can be below a short viewport. */
export function onboardingScreen(screen: string | undefined): boolean {
  if (!screen) return false;
  const theme = /^Welcome to Antigravity CLI![ \t\r]*$/m.test(screen) && /^Choose your color scheme:/m.test(screen)
    && /^[ \t]+(?:>[ \t]+)?terminal[ \t]*(?:│|\r?$)/m.test(screen);
  const terms = /^Terms of Service & Data Use[ \t\r]*$/m.test(screen)
    && /^[ \t]+(?:> )?\[[ x]\] Yes, I agree to help improve Antigravity CLI\b/m.test(screen);
  return theme || terms;
}

const compact = (value: string) => value.replace(/\s/g, '');
const IMAGE_MARK = /\[Image[^\]\n]*\]|\d+\s*media attached/gi;
const PASTE_CHIP = /^\[Pasted text #\d+ (?:\+(\d+) lines?|(\d+) chars?)\]$/;
const withoutImageMarks = (value: string) => value.replace(IMAGE_MARK, '').trim();
const hasImageMark = (value: string) => withoutImageMarks(value) !== value.trim();
export const imageOnlyDraft = (reading: SurfaceReading) => editableComposer(reading)
  && reading.draftText !== undefined && !withoutImageMarks(reading.draftText);

/** Accept a partial paste, then only the remainder after a wipe key has shortened it. */
export function eraseOwnedPaste(attempted: string, imagePath: boolean): (reading: SurfaceReading) => boolean {
  const expected = compact(attempted);
  let previous: string | undefined;
  return reading => {
    if (!editableComposer(reading) || !reading.draftText) return false;
    const current = compact(reading.draftText);
    if (!current || (!imagePath && current === expected)) return false;
    if (!(previous === undefined ? expected.startsWith(current) : previous.includes(current))) return false;
    previous = current;
    return true;
  };
}

/** Each captured row omits blank cells at its right edge, including a word-wrap separator. */
function matchesVisibleRows(rows: readonly string[], text: string): boolean {
  let offset = 0;
  for (const [index, line] of rows.entries()) {
    if (!text.startsWith(line, offset)) return false;
    offset += line.length;
    if (index === rows.length - 1) return offset === text.length;
    let afterSpaces = offset;
    while (text[afterSpaces] === ' ') afterSpaces++;
    if (text[afterSpaces] === '\n') offset = afterSpaces + 1;
    else if (!text.startsWith(rows[index + 1]!, offset)) offset = afterSpaces;
  }
  return false;
}

/**
 * Match the visible scrolled tail backward from the end of `text` and return the start offset of `rows[0]`.
 * Each captured row omits trailing spaces (before `\n` or at a word-wrap break).
 */
function scrolledTailOffset(rows: readonly string[], text: string): number | undefined {
  let end = text.length;
  for (let i = rows.length - 1; i >= 0; i--) {
    const line = rows[i]!;
    const start = end - line.length;
    if (start < 0 || text.slice(start, end) !== line) return undefined;
    if (i === 0) return !line && text[start - 1] !== '\n' ? undefined : start;
    if (start === 0) return undefined;
    if (text[start - 1] === '\n') {
      end = start - 1;
      while (end > 0 && text[end - 1] === ' ') end--;
    } else {
      if (!line) return undefined;
      end = start;
      while (end > 0 && text[end - 1] === ' ') end--;
    }
  }
  return undefined;
}

/**
 * Whether the composer holds `text`. agy collapses a multi-line or long paste into one
 * `[Pasted text #N +L lines]` / `[Pasted text #N C chars]` chip (1.5.7); its USER_INPUT record
 * still carries the full text, which `receipts` matches afterwards.
 */
export const composerHolds = (composer: string, text: string, hasImages = false,
  binding?: { frame?: TerminalSurfaceFrame; reading: SurfaceReading }): boolean => {
  const rendered = hasImages ? withoutImageMarks(composer) : composer;
  const chip = PASTE_CHIP.exec(rendered);
  if (chip) {
    const lines = text.split(/\r?\n/).length;
    return chip[1] ? Number(chip[1]) === lines : [text.length, [...text].length].includes(Number(chip[2]));
  }
  const expected = text.replace(/\r\n/g, '\n').replace(/\n+$/, '').replace(/\t/g, '    ');
  const trimmed = expected.trimEnd();
  const visible = rendered.split('\n');
  if (matchesVisibleRows(visible, trimmed)) return true;
  const hidden = HIDDEN_ROWS.exec(visible[0] ?? '');
  if (hidden && binding) {
    const { frame, reading: { zones: { composer: zone } } } = binding;
    if (!frame?.cursorVisible || !zone || frame.cursorY !== zone.input.bottom - 1) return false;
    for (let x = frame.cursorX; x < zone.input.right; x++) {
      const cell = frame.grid.cell(x, frame.cursorY);
      if (cell?.continuation || cell?.char.trim()) return false;
    }
    // Agy renders the count above a tail viewport whose height is half the pane.
    const tail = visible.slice(1);
    const skipped = Number(hidden[1]);
    if (tail.length !== Math.floor(frame.rows / 2) || tail.join('').trim().length < 16) return false;
    const offset = scrolledTailOffset(tail, trimmed);
    if (offset !== undefined && offset >= skipped) return true;
  }
  return false;
};

/**
 * Whether a USER_INPUT body is the text Riffet typed. In plan mode agy records it as `/plan <text>` (1.5.7);
 * Riffet itself never sends a leading slash command (`send` refuses one), so that prefix is agy's own.
 */
export const sameInput = (body: unknown, rendered: string | undefined): boolean => {
  if (typeof body !== 'string' || rendered === undefined) return false;
  if (samePromptText(rendered, body)) return true;
  const prefix = /^\/[a-z][a-z-]* /.exec(body);
  return Boolean(prefix && samePromptText(rendered, body.slice(prefix[0].length)));
};
