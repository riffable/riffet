import { readLegacyCursorSurface } from './native/screen.js';
import { homedir } from 'os';
import { join } from 'path';
import type { ApprovalMode } from '@contracts';
import { stripTerminalSequences, type CliVersionRange } from '@riffet/plugin-api/kit';
import { approvalArgs } from './cli-driver.js';

/** Verified with the native login, a gateway, shell approval, same-turn steering and history recovery. */
export const CURSOR_CLI_VERSIONS: CliVersionRange = { testedThrough: '2026.12.02-5c6ebdc' };

/** How the terminal driver launches cursor-agent and finds the file an accepted turn is appended to. */
export interface CursorAgentAdapter {
  readonly id: string;
  /** Composer-ready regex, printed once the input box accepts text. */
  readonly readyPattern: RegExp;
  /** The CLI's own working marker, present while a turn is executing. */
  readonly busyPattern: RegExp;
  /** The launch argv for the flags the caller owns; `hasStoredSession` says the caller already resumes the session explicitly. */
  buildArgs(input: {
    readonly resumePicker?: boolean;
    readonly hasStoredSession?: boolean;
    readonly mode?: string;
    readonly approval?: string;
    readonly model?: string;
    readonly initialPrompt?: string;
  }): string[];
  readonly initialPrompt: { readonly passesInitialPromptViaArgs: boolean; readonly requiredArgs: readonly string[] };
  readonly transcript: {
    transcriptPath(cwd: string, cursorSessionId: string): string;
    /** Substrings that must appear in a newly appended JSONL slice to count as a submit. */
    readonly submitMarkers: readonly string[];
    readonly turnEndMarker: string;
  };
}

/**
 * Translate an absolute cwd into the slug that cursor-agent uses inside `~/.cursor/projects/…`.
 * The CLI replaces slashes with dashes and drops the leading separator, so
 * `/srv/home/alice/project` becomes `srv-home-alice-project`. The slug is stable because
 * it only depends on the directory path, not on the OS user or shell.
 */
export function cursorAgentProjectSlug(cwd: string): string {
  return cwd.replace(/^\/+/, '').replace(/\//g, '-');
}

/**
 * Resolve the per-session JSONL that cursor-agent appends every accepted user turn to. The
 * dispatcher polls this file size + tail content for a Phase-2 submit confirmation that is
 * stronger than the TUI screen echo: the CLI only writes here after the agent has accepted the
 * prompt, so a size growth plus a user-text marker is proof that the message is in flight.
 */
export function cursorAgentTranscriptPath(cwd: string, cursorSessionId: string): string {
  return join(homedir(), '.cursor', 'projects', cursorAgentProjectSlug(cwd), 'agent-transcripts', cursorSessionId, `${cursorSessionId}.jsonl`);
}

export const CURSOR_AGENT_READY_PATTERN = /→\s+(?:Add a follow-up|Plan, search, build anything)/;
// The prompt bar itself while empty: cursor-agent replaces the placeholder completely once any
// character is entered, whereas status hints (e.g. `ctrl+r to review changed files`) can sit on
// separate rows below it without making the composer non-empty.
const CURSOR_PROMPT_EMPTY_LINE = /^\s*→\s+(?:Add a follow-up(?:\s+—\s+\/plan to review and build)?|Plan, search, build anything)(?:\s+ctrl\+c to stop)?\s*$/;
const CURSOR_IMAGE_PLACEHOLDER_PATTERN = /\[Image #\d+\]/;
const CURSOR_PASTED_TEXT_PLACEHOLDER_PATTERN = /\[Pasted text #\d+(?:\s+\+\d+\s+lines?)?\]/i;
const ATTACHMENT_PATH_LINE = /^\s*\/[^\s/]+\/\S+\s*$/;
// The footer prints the active model and a running percentage while a turn is in flight. The
// `ctrl+c to stop` hint is appended on busy frames and is a stable marker across versions.
export const CURSOR_AGENT_BUSY_PATTERN = /ctrl\+c\s+to\s+stop/i;

/** Only explicit CLI failures before its first prompt belong to the startup error notice. */
export function cursorAgentStartupError(output: string): string | undefined {
  // OSC/DCS strings must go before lines are matched, not after: tmux's client brackets pane text
  // with `ESC P … ESC \`, and `stripVTControlCharacters` keeps the payload while dropping the
  // introducer, gluing it to the front of the line so the anchored match below never fires.
  const text = stripTerminalSequences(output);
  if (CURSOR_AGENT_READY_PATTERN.test(text) || CURSOR_AGENT_BUSY_PATTERN.test(text)) return undefined;
  const line = text.split('\n').map(line => line.trim()).find(line =>
    /^(?:Cannot\b|Unable to\b|Failed\b|(?:\w*Error)(?:\s*\[[^\]]+\])?:|error:|Unauthorized\b|Forbidden\b|Not authenticated\b|Authentication (?:failed|required)\b)/i.test(line));
  if (!line) return undefined;
  // The model error appends the entire catalog. Keep the actual rejection, not pages of ids.
  const reason = line.split(/\s+Available models:/i)[0]!.slice(0, 800);
  return `Cursor 启动失败：${reason}${/^Cannot use this model:/i.test(reason) ? ' 请在模型菜单中重新选择可用模型后重试。' : ''}`;
}

/**
 * How much of a prompt is compared against the prompt bar. Long enough that a match cannot be a
 * coincidence, short enough that a narrow pane's wrap still shows it.
 */
const PROMPT_BAR_PROMPT_CHARS = 16;

/**
 * The prompt bar: the `→` line the CLI keeps just above its model/permission footer.
 *
 * It carries the placeholder while empty and the reader's own draft while one is pending. A prompt
 * the CLI has taken leaves it immediately — measured at +50 ms on 2026.09.28 — so the bar is the
 * honest answer to "did that write land?", the same question Claude Code's composer answers.
 */
export function cursorPromptBar(screen: string): string | undefined {
  return readLegacyCursorSurface(screen).barLines?.[0];
}

/** Whether the prompt bar itself currently shows cursor-agent's empty placeholder. */
export function cursorPromptBarEmpty(screen: string): boolean {
  const bar = cursorPromptBar(screen);
  return bar !== undefined && CURSOR_PROMPT_EMPTY_LINE.test(bar);
}

/** Cursor's visible text after its bracketed-paste Tab expansion and line-ending conversion. */
const cursorPasteText = (text: string) => text.replace(/\r\n|\r/g, '\n').replace(/\t/g, '  ');

function cursorDraftRows(bar: readonly string[]): string[] {
  return [bar[0]!.replace(/^ *→ ?/, ''), ...bar.slice(1).map(line => line.replace(/^ {0,4}/, ''))];
}

function matchesCursorRows(rows: readonly string[], text: string): boolean {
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

/** Verify the full visible paste or every physical row of a six-row composer scrolled to its end. */
export function cursorComposerHoldsPrompt(screen: string | readonly string[], text: string): boolean {
  const bar = typeof screen === 'string' ? readLegacyCursorSurface(screen).barLines : screen;
  if (!bar?.length || !text.trim() || CURSOR_PROMPT_EMPTY_LINE.test(bar[0]!) || composerWriteBroken(bar, text)) return false;
  const expected = cursorPasteText(text);
  const visible = cursorDraftRows(bar);
  const normalized = expected.split('\n').map(line => line.trimEnd());
  const lines = [...visible];
  while (lines.length > 1 && !lines[0]) lines.shift(); // Cursor can retain unused viewport rows above a short paste.
  if (lines.join('\n') === normalized.join('\n')) return true;
  if (matchesCursorRows(lines, expected.trimEnd())) return true;
  if (bar.length === 6) {
    if (normalized.length > bar.length && normalized.slice(-bar.length).join('\n') === visible.join('\n')) return true;
    if (visible[0] && visible.join('').length >= PROMPT_BAR_PROMPT_CHARS) {
      for (let offset = expected.indexOf(visible[0], 1); offset >= 0; offset = expected.indexOf(visible[0], offset + 1)) {
        if (matchesCursorRows(visible, expected.slice(offset).trimEnd())) return true;
      }
    }
  }
  const chip = /^\[Pasted text #\d+ \+(\d+) lines?\]$/i.exec(lines.join('\n'));
  if (chip && (normalized.length > 1 || expected.length > CURSOR_PASTE_FOLD_CHARS)) {
    return Number(chip[1]) === normalized.length;
  }
  if (CURSOR_IMAGE_PLACEHOLDER_PATTERN.test(lines.join('\n'))) {
    if (normalized.some(line => ATTACHMENT_PATH_LINE.test(line))) {
      const own = normalized.filter(line => !ATTACHMENT_PATH_LINE.test(line)).join('').replace(/\s+/g, '');
      return lines.join('').replace(/\s+/g, '').replace(/\[Image#\d+\]/g, '') === own;
    }
  }
  // Older Cursor versions omit empty continuation rows next to rendered paths.
  return normalized.some(line => ATTACHMENT_PATH_LINE.test(line))
    && lines.join('') === normalized.join('');
}

/**
 * Whether the prompt bar shows a mangled copy of a pasted prompt — something Enter must never submit.
 *
 * cursor-agent (2026.11.22, `onPaste`) folds a bracketed paste longer than 800 characters into
 * `[Pasted text #N +L lines]`, L being its line count. Right after a cold `--resume` the CLI can stall
 * long enough to lose the start of a large paste, bracket marker included; the bytes that do arrive
 * are then typed into the bar as plain text, a stretch from the middle of the prompt. Two shapes give
 * that away: a placeholder whose line count is not the prompt's, and a long prompt shown as plain text
 * without its own ending (the bar keeps the end of a draft in view, so a whole one always shows it).
 */
export function cursorComposerWriteBroken(screen: string | readonly string[], text: string): boolean {
  const barLines = typeof screen === 'string' ? readLegacyCursorSurface(screen).barLines : screen;
  return Boolean(barLines && text.trim()) && composerWriteBroken(barLines!, text);
}

/** cursor-agent's fold threshold, after it widens tabs to two spaces. */
const CURSOR_PASTE_FOLD_CHARS = 800;

function composerWriteBroken(barLines: readonly string[], text: string): boolean {
  const bar = barLines.join('\n');
  if (CURSOR_PROMPT_EMPTY_LINE.test(barLines[0]!)) return false;
  const folded = /\[Pasted text #\d+\s+\+(\d+)\s+lines?\]/i.exec(bar);
  if (folded) {
    // tmux sends line feeds as carriage returns; a CRLF pair may reach the CLI as one break or two.
    const shown = Number(folded[1]);
    return shown !== text.split(/\r\n|\r|\n/).length && shown !== text.split(/\r|\n/).length;
  }
  if (CURSOR_PASTED_TEXT_PLACEHOLDER_PATTERN.test(bar) || CURSOR_IMAGE_PLACEHOLDER_PATTERN.test(bar)) return false;
  if (text.replace(/\t/g, '  ').length <= CURSOR_PASTE_FOLD_CHARS) return false;
  const shown = [barLines[0]!.replace(/^\s*→/, ''), ...barLines.slice(1)].join('').replace(/\s+/g, '');
  return !shown.includes(text.replace(/\s+/g, '').slice(-PROMPT_BAR_PROMPT_CHARS));
}

/** The single source of truth for how the Cursor plugin launches cursor-agent. */
export const cursorAgentAdapter: CursorAgentAdapter = {
  id: 'cursor-agent',
  readyPattern: CURSOR_AGENT_READY_PATTERN,
  busyPattern: CURSOR_AGENT_BUSY_PATTERN,
  initialPrompt: {
    passesInitialPromptViaArgs: true,
    // `--trust` lets the CLI read the positional argv without first prompting for a Yes/No; the
    // runtime adds it unconditionally today.
    requiredArgs: ['--trust'],
  },
  buildArgs({ resumePicker, hasStoredSession, mode, approval, model, initialPrompt }) {
    return [
      // A bare `--resume` opens the CLI's own picker. It is only useful when no stored id
      // exists; with one, TerminalService has already emitted `--resume <id>`.
      ...(resumePicker && !hasStoredSession ? ['--resume'] : []),
      '--trust',
      ...(mode === 'plan' || mode === 'ask' ? ['--mode', mode] : []),
      ...approvalArgs(approval as ApprovalMode | undefined),
      // The picker lets the user choose a session whose model is already recorded; forcing one
      // here would override it.
      ...(model && !resumePicker ? ['--model', model] : []),
      // cursor-agent treats everything after flags as the positional [prompt...]; one token
      // keeps the full composer text (including newlines) intact. `--` is a defence against any
      // future flag with the same leading dash as the user's content.
      ...(initialPrompt ? ['--', initialPrompt] : []),
    ];
  },
  transcript: {
    transcriptPath: cursorAgentTranscriptPath,
    // Each accepted turn appends a user-role JSON line whose content wraps the prompt in a
    // `<user_query>` sentinel after the timestamp. Matching the sentinel is the cheapest way to
    // distinguish a user turn from the agent's own JSON lines.
    // Match only the user-authored JSONL line prefix — avoids false positives on agent lines
    // that quote the user's query back in their response. The exact prefix is cursor-agent's
    // transcript writer contract (see `plans/replicated-gathering-hammock.md` fact-check).
    submitMarkers: ['"role":"user","message":{"content":[{"type":"text","text":"'],
    turnEndMarker: '"type":"turn_ended"',
  },
};
