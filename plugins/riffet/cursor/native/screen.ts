import type { NativeStatus } from '@contracts';
import {
  AppError, promptInputLeft, readSurface, rowBand, surfaceFrameFromString, SurfaceSession, type CellGrid,
  type SurfaceBinding, type SurfaceComposer, type SurfaceReading, type SurfaceTracker, type SurfaceWatchOptions,
  type TerminalSurfaceFrame, type TuiSurfaceProfile,
} from '@riffet/plugin-api/kit';
import type { AgentTerminalControl, AgentTerminals } from '@riffet/plugin-api/experimental/agent';
import { readCursorFollowUpTray, summarizeCursorFollowUps, type CursorFollowUpTray, type FollowUps } from './follow-ups.js';

export type { FollowUps } from './follow-ups.js';

export interface ScreenState extends Omit<NativeStatus, 'phase'> {
  phase: 'busy' | 'idle' | 'attention';
  /** Whether the status/workspace footer is on screen; it is absent while the CLI is still booting. */
  footer: boolean;
  /**
   * The pane shows a subagent's own transcript (opened from the TUI) instead of the conversation.
   * Its footer hides the prompt bar and the busy hint, so the phase is only `working` or unknown.
   */
  subview?: { working: boolean };
  /** The error the CLI printed under the footer when a turn failed on Cursor's side; see [cliError]. */
  error?: string;
}

/**
 * The subagent view's last line, wrapped or not:
 *
 *     ⠠⠛ Working
 *     Subagent · <first words of its prompt>  ·  esc to go back
 *
 * and, once the subagent is done:
 *
 *     This subagent's live transcript is no longer available.
 *     esc to go back
 */
const SUBVIEW_TITLE = /^\s*Subagent\s+·/;
const SUBVIEW_BACK = /(?:·|^)\s*esc to go back\s*$/i;
const SUBVIEW_GONE = /^\s*This subagent's live transcript is no longer available\b/;
const SUBVIEW_WORKING = /^\s*[\u2800-\u28ff]+\s+Working\b/;

function parseSubview(tail: readonly string[]): ScreenState['subview'] {
  if (!SUBVIEW_BACK.test(tail.at(-1) ?? '')) return undefined;
  if (SUBVIEW_GONE.test(tail.at(-2) ?? '')) return { working: false };
  // A long prompt in a narrow pane wraps the title over several lines.
  const title = tail.findLastIndex(line => SUBVIEW_TITLE.test(line));
  if (title < 0) return undefined;
  return { working: tail.slice(Math.max(0, title - 3), title).some(line => SUBVIEW_WORKING.test(line)) };
}

/**
 * A turn that fails on Cursor's side (a gateway timeout, a dropped stream) ends with the prompt bar
 * back and the reason printed under the workspace line, wrapped over a few lines:
 *
 *     /path/to/project · main
 *     Error: Something went wrong. Please try again.
 *     [deadline_exceeded] bidi_append_deadline_exceeded: append seqno=0 (33932 bytes) exceeded 60518ms
 *     deadline
 *
 * Without it the turn just looks finished, with the answer missing.
 *
 * Some errors (a model outside the plan) are followed by the dialog options the CLI leaks as
 * `hideIcon: true` / `hideKeybindings: true`; the reason ends before them.
 */
const CLI_ERROR = /^\s*Error:\s/;
const CLI_ERROR_LINES = 4;
const CLI_OPTION_LINE = /^\s*[a-z]+[A-Z]\w*:\s/;

function cliError(below: readonly string[]): string | undefined {
  const start = below.findIndex(line => CLI_ERROR.test(line));
  if (start < 0) return undefined;
  const lines = below.slice(start, start + CLI_ERROR_LINES);
  const end = lines.findIndex(line => CLI_OPTION_LINE.test(line));
  const text = (end < 0 ? lines : lines.slice(0, end)).map(line => line.trim()).filter(Boolean).join(' ').replace(/^Error:\s*/, '');
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

const WORKSPACE_LINE = /^\s{1,4}(?:~(?=$|\s|\/)|\/(?![/*])\S)/;
const PROMPT_BAR = /^\s*→(\s|$)/;

/**
 * The spinner the CLI keeps right above the prompt bar while a turn is on, a tip line at most
 * between them:
 *
 *      ⠘⠆ Working
 *      ⠰⠳ Running  66 tokens
 *     → Add a follow-up                      ctrl+c to stop
 *
 * `ctrl+c to stop` alone does not say a turn is on: it is the prompt bar's placeholder, so it is
 * gone whenever the bar holds a draft, and it only appears once the request is in flight, a second
 * or more after the spinner. That earlier moment is a turn too: the CLI takes no prompt in it.
 */
const SPINNER_LINE = /^\s*[\u2800-\u28ff]{1,3}\s+\S/;
const BUSY_STATUS = /^\s*(?:Working|Running|Thinking)\b.*\s+ctrl\+c\s+to\s+stop\s*$/i;

/**
 * For about two seconds after a Ctrl+C the CLI prints this in place of the model and workspace
 * lines, while the prompt bar and the busy hint above it stay as they were:
 *
 *     → Add a follow-up                      ctrl+c to stop
 *     Press Ctrl+C again to exit
 *
 * Another Ctrl+C while it shows quits the CLI.
 */
const EXIT_HINT = /^\s*Press Ctrl\+C again to exit\s*$/i;

/**
 * The status line's index in [tail]: the line above the workspace line. A failed turn's error sits
 * below the footer and can wrap onto a path, which looks like a workspace line too, so a footer
 * right above an `Error:` line (with the prompt bar over it) wins over a lower look-alike.
 */
function statusLine(tail: readonly string[]): number {
  const error = tail.findLastIndex(line => CLI_ERROR.test(line));
  if (error >= 2 && WORKSPACE_LINE.test(tail[error - 1]!) && !/^\s*→/.test(tail[error - 2]!)
    && tail.slice(Math.max(0, error - 8), error - 2).some(line => PROMPT_BAR.test(line))) return error - 2;
  for (let index = tail.length - 2; index >= 0; index -= 1) {
    // A real workspace footer never sits above the live `→` prompt bar (e.g. a wrapped `/compact`
    // or `/path` line in the transcript above a slash command menu).
    if (WORKSPACE_LINE.test(tail[index + 1]!) && !/^\s*→/.test(tail[index]!)
      && !tail.slice(index + 2).some(line => PROMPT_BAR.test(line))) return index;
  }
  return -1;
}

/**
 * The splash a cursor-agent without credentials stops at, under its name and version:
 *
 *     Press any key to log in...
 */
const LOGIN_PROMPT = /^\s*Press any key to log in/im;

/** What a key would do to the CLI right now, read from the bottom of the screen like [parseScreen]. */
export interface TurnControls {
  /**
   * `ctrl+c to stop` is on the prompt bar: the CLI is processing and a Ctrl+C cancels the turn.
   * Before that hint (the moment after a submit) a Ctrl+C cancels nothing and only arms the exit.
   */
  stoppable: boolean;
  /** The CLI waits for a second Ctrl+C to quit; one now would close it. */
  exitArmed: boolean;
  followUps?: FollowUps;
}

/**
 * Skipping a shell approval (the option "Skip & tell the agent what to do instead", or Esc on the
 * approval) swaps the dialog for a one-line feedback box in the prompt bar's place, with no footer:
 *
 *     → Tell the agent what to do instead (Enter to send, empty to skip, Esc to       ctrl+c to stop
 *       cancel)
 *
 * Enter on it sends the feedback (empty skips), Esc cancels back out.
 */
const FEEDBACK_PROMPT = /^\s*→\s*Tell the agent what to do instead\b/;

const EMPTY_PROMPT = /^(?:Add a follow-up(?:\s+—\s+\/plan to review and build)?|Plan, search, build anything)$/;
const BELOW_COMPOSER = /^\s*(?:ctrl\+r to review changed files|\d+ tasks?(?: · Enter to view jobs)?)\s*$/i;
const STOP_HINT = /\s{2,}ctrl\+c\s+to\s+stop\s*$/i;
const APPROVAL_CHOICE = /^\s*→\s+(?:Proceed \(y\)|Reject & propose changes\b|Add .+ to allowlist\?|Run Everything \(shift\+tab\))/;
const OVERLAY = /^\s*(?:│\s*)?(?:Question \d+ of \d+\b|Run this command(?: outside the sandbox)?\?|Write to this file\?|Do you want to run\b|Allow (?:this |command\b)|Type to filter\s+•\s+Enter to select|Tasks \(\d+ tasks?\))|[↑↓]\/[^\s]*[↑↓] options? · Esc to skip\b/i;

interface PaneRow { y: number; text: string }

function tailRows(grid: CellGrid, end = grid.rows, count = 14): PaneRow[] {
  const tail: PaneRow[] = [];
  for (let y = end - 1; y >= 0 && tail.length < count; y--) {
    const text = grid.rowText(y)?.trimEnd();
    if (text?.trim()) tail.push({ y, text });
  }
  return tail.reverse();
}

/**
 * A draft that starts with `/` swaps the footer for the CLI's command menu, the match the next
 * Enter runs marked with an arrow:
 *
 *     → /summarize
 *
 *      → /summarize                Summarize the conversation to reduce context
 *        /sdk                      Guide users building apps, scripts, CI pipelines, …
 *
 * The prompt bar is still the composer; without the footer the menu is what ends it.
 */
const SELECTED_COMMAND_ROW = /^ +→ +\/([\w:.-]+)(?: {2,}\S.*)?$/;
const COMMAND_DRAFT = /^ *→ +(\/[\w:.-]+)(?: +.*)?$/;

/** Find the highlighted command below its draft, including menus with only one result. */
function commandMenu(tail: readonly string[]): number {
  const selected = tail.findLastIndex(line => SELECTED_COMMAND_ROW.test(line));
  if (selected < 1 || tail.slice(selected + 1).some(line => !/^ {4,}\//.test(line))) return -1;
  const draft = COMMAND_DRAFT.exec(tail[selected - 1]!);
  const item = SELECTED_COMMAND_ROW.exec(tail[selected]!);
  return draft && item && `/${item[1]}`.startsWith(draft[1]!) ? selected : -1;
}

interface CursorLayout {
  readonly tail: readonly PaneRow[];
  readonly lines: readonly string[];
  readonly status: number;
  readonly afterComposer: number;
  readonly prompt: PaneRow | undefined;
  readonly exitArmed: boolean;
  readonly subview: ScreenState['subview'];
  readonly selectedCommand: string | undefined;
}

const layoutCache = new WeakMap<CellGrid, CursorLayout>();

function layout(grid: CellGrid): CursorLayout {
  const cached = layoutCache.get(grid);
  if (cached) return cached;
  const tail = tailRows(grid);
  const lines = tail.map(row => row.text);
  const exitArmed = EXIT_HINT.test(lines.at(-1) ?? '');
  const menu = !exitArmed ? commandMenu(lines) : -1;
  const status = menu >= 0 ? -1 : statusLine(lines);
  const afterComposer = exitArmed ? tail.length - 1 : menu >= 0 ? menu : status;
  const floor = Math.max(0, afterComposer - 6);
  const bar = afterComposer < 0 ? -1 : tail.slice(floor, afterComposer).findLastIndex(row => PROMPT_BAR.test(row.text));
  const prompt = bar < 0 ? undefined : tail[floor + bar];
  const subview = status < 0 && !exitArmed ? parseSubview(lines) : undefined;
  const selectedCommand = menu >= 0 ? SELECTED_COMMAND_ROW.exec(lines[menu]!)?.[1] : undefined;
  const result: CursorLayout = { tail, lines, status, afterComposer, prompt, exitArmed, subview, selectedCommand };
  layoutCache.set(grid, result);
  return result;
}

function hintOffset(text: string): number | undefined {
  const suffix = STOP_HINT.exec(text);
  if (suffix && EMPTY_PROMPT.test(text.slice(0, suffix.index).replace(PROMPT_BAR, '').trim())) return suffix.index;
}

function locateComposer(grid: CellGrid): SurfaceComposer | undefined {
  const { tail, afterComposer, prompt } = layout(grid);
  if (!prompt) return undefined;
  const match = PROMPT_BAR.exec(prompt.text)!;
  const left = promptInputLeft(grid, prompt.y, match[0].indexOf('→'));
  if (left === undefined) return undefined;
  const top = prompt.y;
  const reviewHint = tail.findIndex((row, index) => row.y > top && index < afterComposer && BELOW_COMPOSER.test(row.text));
  const bottom = tail[(reviewHint < 0 ? afterComposer : reviewHint) - 1]!.y + 1;
  const right = bottom === top + 1 ? hintOffset(prompt.text) ?? grid.cols : grid.cols;
  if (left >= right) return undefined;
  const bounds = rowBand(grid, top, bottom)!;
  return {
    ...bounds, input: { left, right, top, bottom },
    continuationLeft: 0, hint: { x: left, y: top }, legacyFocus: true,
  };
}

export const CURSOR_SURFACE_PROFILE: TuiSurfaceProfile = {
  supportedBuffers: ['normal'],
  locateComposer,
  locateStatus(grid, composer) {
    const status = tailRows(grid, composer.top, 3)
      .findLast(row => SPINNER_LINE.test(row.text) || BUSY_STATUS.test(row.text));
    return status && rowBand(grid, status.y, status.y + 1);
  },
  locateOverlay(grid, composer) {
    const { tail, subview } = layout(grid);
    if (subview) return rowBand(grid, tail.at(-1)!.y, grid.rows);
    const candidates = tail.slice(-10);
    const selection = composer && APPROVAL_CHOICE.test(grid.rowText(composer.top) ?? '');
    const overlay = candidates.find(row => {
      if (composer && row.y <= composer.top && !selection) return false;
      return OVERLAY.test(row.text) || FEEDBACK_PROMPT.test(row.text) || LOGIN_PROMPT.test(row.text);
    });
    // Feedback replaces the composer, so a stale footer must not confer focus.
    if (composer && FEEDBACK_PROMPT.test(grid.rowText(composer.top) ?? '')) return composer;
    if (overlay) return rowBand(grid, overlay.y, grid.rows);
  },
  foreground(grid, { composer }) {
    if (!composer) return 'unknown';
    const prompt = grid.rowText(composer.top) ?? '';
    const above = tailRows(grid, composer.top, 3);
    return hintOffset(prompt) !== undefined || above.some(row => SPINNER_LINE.test(row.text) || BUSY_STATUS.test(row.text)) ? 'busy' : 'ready';
  },
  background(grid, { footer }) {
    if (!footer) return 'unknown';
    return tailRows(grid).some(row => row.y >= footer.top && /^\s*\d+ tasks?\b/.test(row.text)) ? 'present' : 'none';
  },
  allowSoftwareCursor: true,
  focusWithoutCursor: true,
  placeholderStyles: ['dim', 'inverse_then_dim'],
  plainPlaceholder: text => EMPTY_PROMPT.test(text),
  unstyledPlaceholder: text => EMPTY_PROMPT.test(text),
  isOpaqueDraft: text => /\[(?:Pasted text|Image) #\d+\b/i.test(text),
};

export interface CursorSurface {
  readonly reading: SurfaceReading;
  readonly state: ScreenState;
  readonly controls: TurnControls;
  readonly login: boolean;
  readonly feedback: boolean;
  readonly followUpTray: CursorFollowUpTray;
  readonly selectedCommand?: string;
  /** Physical composer rows, used by Cursor's paste and attachment receipt checks. */
  readonly barLines?: string[];
}

const legacyContext = { nativeTurnOpen: false, allowPlainPlaceholder: true };

export function inspectCursorSurface(frame: TerminalSurfaceFrame, tracker?: SurfaceTracker, observe = false, nativeTurnOpen = false): CursorSurface {
  const context = { ...legacyContext, nativeTurnOpen };
  const reading = tracker
    ? observe ? tracker.observe(frame, context) : tracker.readCurrent(frame, context)
    : readSurface(frame, CURSOR_SURFACE_PROFILE, context);
  const phase = reading.foreground === 'ready' ? 'idle' : reading.foreground === 'busy' ? 'busy' : 'attention';
  const { grid } = frame;
  if (frame.truncated || grid.truncated || frame.paneInMode || frame.paneDead || frame.passwordInput || frame.alternateScreen
    || reading.reason === 'geometry_unknown' || reading.reason === 'stale_frame') {
    return { reading, state: { phase: 'attention', footer: false }, controls: { exitArmed: false, stoppable: false }, login: false, feedback: false, followUpTray: { kind: 'unknown' } };
  }
  const { lines, status, exitArmed, subview, prompt, selectedCommand } = layout(grid);
  const { composer } = reading.zones;
  const feedback = lines.slice(-3).some(line => FEEDBACK_PROMPT.test(line));
  const login = status < 0 && lines.some(line => LOGIN_PROMPT.test(line));
  const atComposer = reading.keyboard === 'main_composer' && composer !== undefined;
  const barLines = atComposer ? Array.from({ length: composer.bottom - composer.top },
    (_, index) => (grid.rowText(composer.top + index) ?? '').trimEnd()) : undefined;
  const abovePrompt = prompt && tailRows(grid, prompt.y, 40).map(row => row.text);
  const queue = atComposer && abovePrompt ? summarizeCursorFollowUps(abovePrompt) : undefined;
  const followUpTray = abovePrompt ? readCursorFollowUpTray(abovePrompt) : { kind: 'unknown' } as const;
  const controls: TurnControls = {
    exitArmed,
    stoppable: !exitArmed && barLines !== undefined && hintOffset(barLines[0]!) !== undefined,
    ...(queue ? { followUps: queue } : {}),
  };
  const state: ScreenState = { phase, footer: status >= 0 && !exitArmed, ...(subview ? { subview } : {}) };
  if (state.footer) {
    const [left, right] = lines[status]!.trim().split(/\s{3,}/);
    const model = left?.replace(/\s·\s\d+(?:\.\d+)?%(?:\s·.*)?$/, '').trim();
    const permission = right?.trim();
    const error = cliError(lines.slice(status + 2));
    if (model) state.model = model;
    if (permission) state.permission = permission;
    if (error) state.error = error;
  }
  return { reading, state, controls, login, feedback, followUpTray, ...(barLines ? { barLines } : {}),
    ...(atComposer && selectedCommand ? { selectedCommand: `/${selectedCommand}` } : {}) };
}

export function cursorComposerEmpty(surface: CursorSurface): boolean {
  return surface.reading.keyboard === 'main_composer'
    && (surface.reading.draft === 'empty' || surface.reading.draft === 'placeholder');
}

const SURFACE_SESSION_OPTIONS = {
  allowPlainPlaceholder: true,
  staleError: () => new AppError('TERMINAL_INTERACTION_STALE', 'The terminal changed during the interaction', 409),
} as const;

const terminalSessions = new WeakMap<AgentTerminals, SurfaceSession>();
const controlSession = new SurfaceSession({}, CURSOR_SURFACE_PROFILE, SURFACE_SESSION_OPTIONS);

function cursorSurfaceSession(terminals: AgentTerminals): SurfaceSession {
  let session = terminalSessions.get(terminals);
  if (!session) {
    session = new SurfaceSession(terminals, CURSOR_SURFACE_PROFILE, SURFACE_SESSION_OPTIONS);
    terminalSessions.set(terminals, session);
  }
  return session;
}

let legacyFrameId = 0;

function legacyFrame(text: string): TerminalSurfaceFrame {
  return surfaceFrameFromString(text, {
    styleAvailable: /\x1b\[[0-9;:]*m/.test(text),
    capturedAt: Date.now(), frameId: ++legacyFrameId,
  });
}

/** Returns a `waitFor`-compatible wake callback backed by `watchSurface` when the host exposes it. */
export function createCursorSurfaceWake(
  terminals: AgentTerminals,
  terminalId: string,
  options?: SurfaceWatchOptions,
): ((notify: () => void) => () => void) | undefined {
  return cursorSurfaceSession(terminals).createWake(terminalId, options);
}

/** Legacy hosts may omit atomic capture. A failed atomic capture carries no usable input evidence. */
export async function captureCursorPane(terminals: AgentTerminals, binding: SurfaceBinding, fresh = false): Promise<TerminalSurfaceFrame | undefined> {
  return cursorSurfaceSession(terminals).capture(binding, { fresh });
}

export async function captureCursorControl(control: AgentTerminalControl, binding: SurfaceBinding): Promise<TerminalSurfaceFrame | undefined> {
  return controlSession.capture(binding, { control, throwOnStale: true });
}

export async function readCursorControl(control: AgentTerminalControl, binding: SurfaceBinding, tracker?: SurfaceTracker): Promise<CursorSurface | undefined> {
  const frame = await captureCursorControl(control, binding);
  return frame && inspectCursorSurface(frame, tracker);
}

/** String-only entry points used by warmup and the host's dialog settle check. */
export function readLegacyCursorSurface(text: string): CursorSurface {
  return inspectCursorSurface(legacyFrame(text));
}

export function parseScreen(text: string): ScreenState {
  return readLegacyCursorSurface(text).state;
}

export function promptSettled(text: string): boolean {
  const { footer, phase } = parseScreen(text);
  return footer && (phase === 'idle' || phase === 'busy');
}

export function cursorLoginPrompt(text: string): boolean {
  return LOGIN_PROMPT.test(text);
}

export function cursorFeedbackPrompt(text: string): boolean {
  return text.split('\n').filter(line => line.trim()).slice(-3).some(line => FEEDBACK_PROMPT.test(line));
}

export function turnControls(text: string): TurnControls {
  return readLegacyCursorSurface(text).controls;
}
