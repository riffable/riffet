import { createHash } from 'node:crypto';
import { samePromptText } from '@contracts';
import type { AgentTerminalControl, AgentTerminals } from '@riffet/plugin-api/experimental/agent';
import {
  SurfaceSession, lastRowMatching, promptInputLeft,
  rowBand, wipeOwnedComposer,
  type CellGrid, type GridSlice, type SurfaceBinding, type SurfaceComposer, type SurfaceControlPort,
  type SurfaceOverlayMatch, type SurfaceOverlayRule, type SurfaceReading, type SurfaceWatchOptions,
  type SurfaceWatchSubscriptionOptions, type TerminalSurfaceFrame, type TuiSurfaceProfile,
} from '@riffet/plugin-api/kit';

export const sha = (text: string) => createHash('sha256').update(text).digest('hex');

const RULE = /^[─━]{8,}[ \t]*$/;
const PROMPT = /^ *> ?/;
const ATTACHMENT_TRAY = /^  ▸ 📎 ([1-9]\d*) media attached \(.+\) +\(ctrl\+o to expand\) *$/;
const MODE_HINT = /^[A-Z][A-Za-z-]* mode: .* \(shift\+tab to cycle\)$/;
const CHECKBOX_CHOICE = /^\s*>\s*\[[ xX]\]\s*\S/;
const CHOICE = /^\s*>\s*(?:\[[ xX]\]|\d+\.\s+\S)/;
const SURVEY = /^\s*How's the CLI experience so far\?/i;
const MENU_KEYS = /↑\/↓|\benter Confirm\b|\benter Toggle\b/i;
const ONBOARDING_TITLE = /^(?:Welcome to Antigravity CLI!|Terms of Service & Data Use) *$/;
const TASK_ROW = /^ +(?:● \[\d{2}:\d{2}:\d{2}\]|(?:●|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒○✓✗]) (?:Agent|Swarm)\([^)\n]+\))/;
const TRANSCRIPT_BULLET = /^\s*[●▸⚙]\s+\S/;
const COMPOSER_FOOTER = /\b(?:auto|plan|default|accept-edits|bypass)\s+·\s+|\?\s+for shortcuts\b|\(shift\+tab\b/i;

function rules(grid: CellGrid): number[] {
  const rows: number[] = [];
  for (let y = 0; y < grid.rows; y++) if (RULE.test(grid.rowText(y) ?? '')) rows.push(y);
  return rows;
}

function ruleWidth(grid: CellGrid, y: number): number {
  return (grid.rowText(y) ?? '').trimEnd().length;
}

function hasComposerFooter(footer: GridSlice | undefined): boolean {
  if (!footer) return false;
  for (let y = footer.top; y < Math.min(footer.bottom, footer.top + 4); y++) {
    if (COMPOSER_FOOTER.test(footer.rowText(y) ?? '')) return true;
  }
  return false;
}

function taskBlock(grid: CellGrid, top: number, bottom: number): boolean {
  let task = false;
  for (let y = top; y < bottom; y++) {
    const line = grid.rowText(y) ?? '';
    if (!line.trim()) continue;
    if (!/^ /.test(line) || CHOICE.test(line) || SURVEY.test(line) || MENU_KEYS.test(line)) return false;
    if (TASK_ROW.test(line)) task = true;
  }
  return task;
}

/** agy draws its rule pairs at column zero. Only the background task block may follow the composer. */
function locateComposer(grid: CellGrid): SurfaceComposer | undefined {
  const borders = rules(grid);
  const lastBorder = borders.at(-1);
  let top = borders.at(-2);
  let bottom = lastBorder;
  if (top === undefined || bottom === undefined || lastBorder === undefined) return;
  // A real bottom border never sits above transcript turn output (e.g. a markdown rule pair
  // quoted in scrollback while the composer itself is off-screen).
  for (let y = lastBorder + 1; y < grid.rows; y++) {
    if (TRANSCRIPT_BULLET.test(grid.rowText(y) ?? '')) return;
  }
  if (!PROMPT.test(grid.rowText(top + 1) ?? '') && taskBlock(grid, top + 1, bottom)) {
    bottom = top;
    top = borders.at(-3);
  }
  if (top === undefined || top + 1 >= bottom) return;
  if (ruleWidth(grid, top) !== ruleWidth(grid, bottom)) return;
  const row = top + 1;
  const match = PROMPT.exec(grid.rowText(row) ?? '');
  if (!match) return;
  const promptX = match[0].indexOf('>');
  const inputLeft = promptInputLeft(grid, row, promptX);
  if (inputLeft === undefined) return;
  const continuationLeft = promptX + 2;
  for (let y = row + 1; y < bottom; y++) {
    const line = grid.rowText(y) ?? '';
    if (line.trim() && !line.startsWith(' '.repeat(continuationLeft))) return;
  }
  return {
    ...rowBand(grid, top, bottom + 1)!,
    input: { ...rowBand(grid, row, bottom)!, left: inputLeft },
    continuationLeft,
    hint: { x: inputLeft, y: row },
    legacyFocus: true,
  };
}

function detectMenuOverlay(
  slice: GridSlice,
  rows = slice.nonEmptyRows(),
  startY = slice.top,
): SurfaceOverlayMatch | undefined {
  for (const row of rows) {
    if (row.y < startY) continue;
    if (CHOICE.test(row.text) || SURVEY.test(row.text) || MENU_KEYS.test(row.text)) {
      return {
        zone: { left: 0, right: slice.cols, top: row.y, bottom: row.y + 1 },
        tag: CHOICE.test(row.text) ? 'choice' : 'menu',
      };
    }
  }
}

const ANTIGRAVITY_OVERLAY_REGIONS: readonly SurfaceOverlayRule[] = [
  // Onboarding screens replace the composer completely; `fullscreen_absent` guarantees transcript
  // prose quoting them above a live composer can never lock out input.
  {
    region: 'fullscreen_absent',
    maxRows: 60,
    detect(slice) {
      const rows = slice.nonEmptyRows();
      if (!onboardingScreen(rows.map(row => row.text).join('\n'))) return;
      const title = rows.find(row => ONBOARDING_TITLE.test(row.text));
      if (title) {
        return {
          zone: { left: 0, right: slice.cols, top: title.y, bottom: title.y + 1 },
          tag: 'onboarding',
        };
      }
    },
  },
  // Never mistake a user's numbered list draft (`> 1. Fix ...`) inside the composer for a choice menu.
  // A bare checkbox row inside rules (`> [x] Yes`) counts as a dialog only when no composer footer sits below.
  {
    region: 'composer_head',
    detect(slice, { footer }) {
      if (CHECKBOX_CHOICE.test(slice.rowText(slice.top) ?? '') && !hasComposerFooter(footer)) {
        return {
          zone: { left: 0, right: slice.cols, top: slice.top, bottom: slice.bottom },
          tag: 'choice',
        };
      }
    },
  },
  // Choice, survey, or menu hints rendered below a live composer.
  {
    region: 'below_composer',
    detect: slice => detectMenuOverlay(slice),
  },
  // Residual bottom choice, survey, or menu hints when no composer is present (after the last rule, if any).
  {
    region: 'fullscreen_absent',
    maxRows: 16,
    detect(slice) {
      const rows = slice.nonEmptyRows();
      let lastRuleY = -1;
      for (const row of rows) {
        if (RULE.test(row.text)) lastRuleY = row.y;
      }
      return detectMenuOverlay(slice, rows, lastRuleY >= 0 ? lastRuleY + 1 : slice.top);
    },
  },
];

export const ANTIGRAVITY_SURFACE_PROFILE: TuiSurfaceProfile = {
  supportedBuffers: ['normal', 'alternate'],
  locateComposer,
  overlayRegions: ANTIGRAVITY_OVERLAY_REGIONS,
  foreground: () => 'ready', // The local protocol and live trajectory also have to confirm foreground idle.
  background: (grid, { composer }) => {
    if (!composer) return 'unknown';
    const lastRule = lastRowMatching(grid, RULE);
    return lastRule >= 0 && taskBlock(grid, composer.bottom, lastRule) ? 'present' : 'none';
  },
  allowSoftwareCursor: true,
  placeholderStyles: ['dim', 'inverse_then_dim', 'muted_fg'],
  plainPlaceholder: text => MODE_HINT.test(text),
  unstyledPlaceholder: (text, _grid, zones, frame) => Boolean(frame.cursorVisible && zones.composer
    && frame.cursorX === zones.composer.input.left && frame.cursorY === zones.composer.input.top && MODE_HINT.test(text)),
  isOpaqueDraft: text => PASTE_CHIP.test(text) || hasImageMark(text),
};

export function choiceOpen(frame: TerminalSurfaceFrame, { zones, overlayTag }: SurfaceReading): boolean {
  return overlayTag === 'choice' || Boolean(zones.overlay && CHOICE.test(frame.grid.rowText(zones.overlay.top) ?? ''));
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

const MISSING_CONTROL: SurfaceControlPort = { screen: async () => undefined };
const MISSING_READING: SurfaceReading = {
  zones: {}, keyboard: 'unknown', foreground: 'unknown', background: 'unknown', draft: 'unknown',
  reason: 'missing_composer', escalationReady: false,
};

export interface AgySurface {
  readonly choiceOpen: boolean;
  readonly attachments: number;
}

export class AgySurfaceReader {
  private readonly session: SurfaceSession;

  constructor(private readonly terminals: AgentTerminals, private readonly terminalId: string) {
    this.session = new SurfaceSession(terminals, ANTIGRAVITY_SURFACE_PROFILE, {
      allowPlainPlaceholder: true,
    });
  }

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
    if (!terminal || terminal.id !== terminalId) {
      return { reading: MISSING_READING };
    }
    if (expectedEpoch !== undefined && terminal.epoch !== expectedEpoch) {
      return observe
        ? this.session.read({ id: terminalId, epoch: terminal.epoch }, { observe: true, control: MISSING_CONTROL })
        : { reading: MISSING_READING };
    }
    const binding: SurfaceBinding = {
      id: terminalId,
      epoch: terminal.epoch,
      ...(expectedPane ? {
        paneId: expectedPane.paneId,
        ...(expectedPane.streamId !== undefined ? { streamId: expectedPane.streamId } : {}),
      } : {}),
    };
    try {
      const result = await this.session.read(binding, {
        fresh: true,
        control,
        observe,
        expectedOwnedText,
        allowPlainPlaceholder: true,
      });
      if (result.frame && expectedPane && result.frame.streamId !== expectedPane.streamId) {
        return { reading: MISSING_READING };
      }
      return { ...result, reading: includeAttachment(result.frame, result.reading) };
    } catch {
      return observe
        ? this.session.read({ id: terminalId, epoch: terminal.epoch }, { observe: true, control: MISSING_CONTROL })
        : { reading: MISSING_READING };
    }
  }

  observePushed(
    frame: TerminalSurfaceFrame,
    binding: SurfaceBinding,
    options: { observe?: boolean; nativeTurnOpen?: boolean; expectedOwnedText?: string } = {},
  ): { frame: TerminalSurfaceFrame; reading: SurfaceReading } | undefined {
    if (binding.id !== this.terminalId) return undefined;
    const result = this.session.observePushed(frame, binding, {
      observe: options.observe ?? true,
      nativeTurnOpen: options.nativeTurnOpen ?? false,
      ...(options.expectedOwnedText !== undefined ? { expectedOwnedText: options.expectedOwnedText } : {}),
      allowPlainPlaceholder: true,
    });
    return result && { ...result, reading: includeAttachment(result.frame, result.reading) };
  }

  get isInteracting(): boolean { return this.session.isInteracting; }

  withInteraction<T>(fn: () => Promise<T>): Promise<T> {
    return this.session.withInteraction(fn);
  }

  createWake(options?: SurfaceWatchOptions): ((notify: () => void) => () => void) | undefined {
    return this.session.createWake(this.terminalId, options);
  }

  watch(
    onFrame: (frame: TerminalSurfaceFrame, reason?: string) => void,
    options?: SurfaceWatchSubscriptionOptions,
  ): () => void {
    return this.session.watch(this.terminalId, onFrame, options);
  }

  reset(): void { this.session.reset(); }

  dispose(): void { this.session.dispose(); }
}

type WipeControl = Pick<AgentTerminalControl, 'keys'>;
const MAX_WIPE_ROUNDS = 20;
const WIPE_KEY_PAUSE_MS = 40;

/** Under an existing interaction lock, clear the prompt without Ctrl-C (twice quits agy 1.5.18). */
export async function wipeComposer(
  control: WipeControl,
  read: () => Promise<SurfaceReading>,
  abortCheck?: () => Promise<boolean> | boolean,
  mayErase: (reading: SurfaceReading) => boolean = editableComposer,
  options?: { wake?: (notify: () => void) => () => void; afterKeyWaitMs?: number },
): Promise<{ cleared: boolean; aborted: boolean }> {
  return wipeOwnedComposer({
    control,
    read,
    isEmpty: emptyComposer,
    mayErase,
    abortCheck,
    maxRounds: MAX_WIPE_ROUNDS,
    keyPauseMs: WIPE_KEY_PAUSE_MS,
    forbidCtrlC: true,
    ...(options?.wake ? { wake: options.wake } : {}),
    ...(options?.afterKeyWaitMs !== undefined ? { afterKeyWaitMs: options.afterKeyWaitMs } : {}),
  });
}

/** agy 1.5.18 shows these before starting its local protocol. The footer can be below a short viewport. */
export function onboardingScreen(screen: string | undefined): boolean {
  if (!screen) return false;
  const theme = /^Welcome to Antigravity CLI![ \t\r]*$/m.test(screen) && /^Choose your color scheme:/m.test(screen)
    && /^[ \t]+(?:>[ \t]+)?terminal[ \t]*(?:[│╭┌]|\r?$)/m.test(screen);
  const terms = /^Terms of Service & Data Use[ \t\r]*$/m.test(screen)
    && /^[ \t]+(?:> )?\[[ x]\] Yes, I agree to help improve Antigravity CLI\b/m.test(screen);
  return theme || terms;
}

const compact = (value: string) => value.replace(/\s/g, '');
const INLINE_IMAGE = /\[Image #\d+\]/g;
const INLINE_MEDIA_COUNT = /^(\d+) media attached$/;
const PASTE_CHIP = /^\[Pasted text #\d+ (?:\+\d+ lines?|\d+ chars?)\]$/;
const hasImageMark = (text: string) => text.replace(INLINE_IMAGE, '') !== text || INLINE_MEDIA_COUNT.test(text);
const hasComposerDraft = (reading: SurfaceReading) =>
  editableComposer(reading) && (reading.draft === 'ownedDraft' || reading.draft === 'foreignDraft');
export const imageOnlyDraft = (reading: SurfaceReading) => hasComposerDraft(reading)
  && reading.draftText !== undefined
  && (!reading.draftText.replace(INLINE_IMAGE, '').trim() || INLINE_MEDIA_COUNT.test(reading.draftText));

/** agy 1.5.31 puts the attachment tray on the row immediately above the composer. */
function attachmentTrayCount(frame: TerminalSurfaceFrame | undefined, reading: SurfaceReading): number {
  const top = reading.zones.composer?.top;
  return frame && top !== undefined && top > 0
    ? Number(ATTACHMENT_TRAY.exec(frame.grid.rowText(top - 1) ?? '')?.[1] ?? 0)
    : 0;
}

export const hasAttachmentTray = (frame: TerminalSurfaceFrame | undefined, reading: SurfaceReading) =>
  attachmentTrayCount(frame, reading) > 0;

export function composerAttachmentCount(frame: TerminalSurfaceFrame | undefined, reading: SurfaceReading): number {
  const draft = reading.draftText ?? '';
  return attachmentTrayCount(frame, reading)
    || Number(INLINE_MEDIA_COUNT.exec(draft)?.[1] ?? 0)
    || (draft.match(INLINE_IMAGE)?.length ?? 0);
}

/** An empty text field can still carry a media attachment. */
function includeAttachment(frame: TerminalSurfaceFrame | undefined, reading: SurfaceReading): SurfaceReading {
  if (!hasAttachmentTray(frame, reading)) return reading;
  return {
    ...reading,
    // The native status and trajectory determine foreground work. The tray redraw
    // can look like transcript growth to the surface tracker.
    ...(reading.reason === 'output_growth' ? { foreground: 'ready', reason: undefined } : {}),
    ...(emptyComposer(reading) ? { draft: 'foreignDraft', draftText: '' } : {}),
  };
}

/** Accept a partial paste, then only the remainder after a wipe key has shortened it. */
export function eraseOwnedPaste(attempted: string, imagePath: boolean): (reading: SurfaceReading) => boolean {
  const expected = compact(attempted);
  let previous: string | undefined;
  return reading => {
    if (!hasComposerDraft(reading) || !reading.draftText) return false;
    const current = compact(reading.draftText);
    if (!current || (!imagePath && current === expected)) return false;
    if (!(previous === undefined ? expected.startsWith(current) : previous.includes(current))) return false;
    previous = current;
    return true;
  };
}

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
