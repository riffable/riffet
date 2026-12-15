import { readLegacyCursorSurface } from './native/screen.js';
import { homedir } from 'os';
import { join } from 'path';
import type { ApprovalMode } from '@contracts';
import { matchWrappedRows, stripTerminalSequences, type CliVersionRange } from '@riffet/plugin-api/kit';
import { approvalArgs } from './cli-driver.js';

/** Verified with the native login, a gateway, shell approval, same-turn steering and history recovery. */
export const CURSOR_CLI_VERSIONS: CliVersionRange = { testedThrough: '2026.12.10-bbb5732' };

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
const CURSOR_PASTED_TEXT_CHIP_GLOBAL = /\[Pasted text #\d+\s+\+(\d+)\s+lines?\]/gi;
const ESC_PASTE_MARKER = /\x1b\[20[01]~/g;
const CURSOR_BARE_PASTE_MARKER = /\[20[01]~/g;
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
export const cursorPasteText = (text: string) => text.replace(ESC_PASTE_MARKER, '').replace(/\r\n|\r/g, '\n').replace(/\t/g, '  ');

/**
 * cursor-agent's text input hook (`use-text-input`) matches bare `[200~` and `[201~` (without a
 * leading ESC) as bracketed-paste boundaries. Splitting right after `[` keeps every pasted chunk
 * free of those tokens while preserving the exact prompt when Cursor concatenates the chunks.
 */
export function splitCursorPasteChunks(text: string): string[] {
  const sanitized = text.replace(ESC_PASTE_MARKER, '');
  const chunks: string[] = [];
  let start = 0;
  for (const match of sanitized.matchAll(CURSOR_BARE_PASTE_MARKER)) {
    const splitAt = match.index + 1;
    chunks.push(sanitized.slice(start, splitAt));
    start = splitAt;
  }
  if (start < sanitized.length || !chunks.length) chunks.push(sanitized.slice(start));
  return chunks;
}

function chunkLineCounts(chunk: string): number[] {
  const crlf = chunk.split(/\r\n|\r|\n/).length;
  const raw = chunk.split(/\r|\n/).length;
  return crlf === raw ? [crlf] : [crlf, raw];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cursorDraftRows(bar: readonly string[]): string[] {
  return [bar[0]!.replace(/^ *→ ?/, ''), ...bar.slice(1).map(line => line.replace(/^ {0,4}/, ''))];
}

function canPrecedingWhitespaceMakeBlankRows(expected: string, offset: number, count: number): boolean {
  let pos = offset - 1;
  let newlines = 0;
  let hasSpace = false;
  while (pos >= 0 && (expected[pos] === ' ' || expected[pos] === '\n')) {
    if (expected[pos] === '\n') newlines += 1;
    else hasSpace = true;
    pos -= 1;
  }
  const blankNewlines = pos < 0 ? newlines : Math.max(0, newlines - 1);
  return blankNewlines + (hasSpace ? 1 : 0) >= count;
}

function matchesScrolledTail(bar: readonly string[], visible: readonly string[], expected: string, allowShort = false): boolean {
  if (!allowShort ? bar.length !== 6 : bar.length < 1 || bar.length >= 6) return false;
  if (allowShort && !visible.some(line => line.length > 0)) return false;
  const normalized = expected.split('\n').map(line => line.trimEnd());
  if (allowShort) while (normalized.length > 0 && !normalized.at(-1)) normalized.pop();
  if (normalized.length > bar.length && normalized.slice(-bar.length).join('\n') === visible.join('\n')) return true;
  const leadingEmpty = visible.findIndex(line => line.length > 0);
  if (leadingEmpty < 0) return false;
  const tail = leadingEmpty > 0 ? visible.slice(leadingEmpty) : visible;
  if (tail[0] && tail.join('').length >= PROMPT_BAR_PROMPT_CHARS) {
    for (let offset = expected.indexOf(tail[0], 1); offset >= 0; offset = expected.indexOf(tail[0], offset + 1)) {
      if (leadingEmpty > 0 && !canPrecedingWhitespaceMakeBlankRows(expected, offset, leadingEmpty)) continue;
      if (matchWrappedRows(tail, expected.slice(offset).trimEnd())) return true;
    }
  }
  return false;
}

function singleChunkMatchesBar(bar: readonly string[], text: string): boolean {
  const expected = cursorPasteText(text);
  const visible = cursorDraftRows(bar);
  const normalized = expected.split('\n').map(line => line.trimEnd());
  const lines = [...visible];
  while (lines.length > 1 && !lines[0]) lines.shift(); // Cursor can retain unused viewport rows above a short paste.
  if (lines.join('\n') === normalized.join('\n')) return true;
  if (matchWrappedRows(lines, expected.trimEnd())) return true;
  if (matchesScrolledTail(bar, visible, expected)) return true;
  const chip = /^\[Pasted text #\d+ \+(\d+) lines?\]$/i.exec(lines.join('\n'));
  if (chip && (normalized.length > 1 || expected.length > CURSOR_PASTE_FOLD_CHARS)) {
    return chunkLineCounts(text).includes(Number(chip[1]));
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

function composerMatchesChunks(bar: readonly string[], chunks: readonly string[]): boolean {
  if (!bar.length || !chunks.length || CURSOR_PROMPT_EMPTY_LINE.test(bar[0]!)) return false;
  if (chunks.length === 1) return singleChunkMatchesBar(bar, chunks[0]!);
  if (!chunks.some(chunk => cursorPasteText(chunk).length > CURSOR_PASTE_FOLD_CHARS)
    && singleChunkMatchesBar(bar, chunks.join(''))) return true;
  const visible = cursorDraftRows(bar);
  const lines = [...visible];
  while (lines.length > 1 && !lines[0]) lines.shift();
  const hasImages = CURSOR_IMAGE_PLACEHOLDER_PATTERN.test(lines.join('\n'))
    && chunks.some(chunk => cursorPasteText(chunk).split('\n').some(line => ATTACHMENT_PATH_LINE.test(line)));
  const compact = (hasImages ? lines.join('').replace(/\[Image#\d+\]/g, '') : lines.join('')).replace(/\s+/g, '');
  const parts: Array<{ kind: 'chip'; lines: number[] } | { kind: 'text'; value: string; lines: number[] }> = [];
  for (const chunk of chunks) {
    const value = cursorPasteText(chunk);
    const counts = chunkLineCounts(chunk);
    if (value.length > CURSOR_PASTE_FOLD_CHARS) parts.push({ kind: 'chip', lines: counts });
    else if (value) parts.push({ kind: 'text', value, lines: counts });
  }
  if (!parts.length) return false;
  const fragments = parts.map(part => {
    const chip = `\\[Pastedtext#\\d+\\+(?:${part.lines.join('|')})lines?\\]`;
    if (part.kind === 'chip') return chip;
    const text = hasImages
      ? part.value.split('\n').filter(line => !ATTACHMENT_PATH_LINE.test(line)).join('\n')
      : part.value;
    const literal = escapeRegExp(text.replace(/\s+/g, ''));
    return part.value.includes('\n') ? `(?:${literal}|${chip})` : literal;
  });
  if (new RegExp(`^${fragments.join('')}$`, 'i').test(compact)) return true;
  const last = parts.at(-1);
  return last?.kind === 'text' ? matchesScrolledTail(bar, visible, last.value) : false;
}

/** Verify the composer holds an ordered prefix of segmented paste chunks. */
export function cursorComposerHoldsChunks(screen: string | readonly string[], chunks: readonly string[]): boolean {
  const bar = typeof screen === 'string' ? readLegacyCursorSurface(screen).barLines : screen;
  if (!bar?.length || !chunks.some(chunk => chunk.trim()) || CURSOR_PROMPT_EMPTY_LINE.test(bar[0]!)) return false;
  if (chunks.length === 1 && composerWriteBroken(bar, chunks[0]!)) return false;
  return composerMatchesChunks(bar, chunks);
}

/** Verify the full visible paste or every physical row of a six-row composer scrolled to its end. */
export function cursorComposerHoldsPrompt(screen: string | readonly string[], text: string): boolean {
  const bar = typeof screen === 'string' ? readLegacyCursorSurface(screen).barLines : screen;
  if (!bar?.length || !text.trim() || CURSOR_PROMPT_EMPTY_LINE.test(bar[0]!)) return false;
  const chunks = splitCursorPasteChunks(text);
  // For multi-chunk pastes, composerWriteBroken returns false whenever composerMatchesChunks matches;
  // only single-chunk pastes have additional broken-write checks beyond composerMatchesChunks.
  if (chunks.length === 1 && composerWriteBroken(bar, text, chunks)) return false;
  return composerMatchesChunks(bar, chunks);
}

function matchesSubmittedScroll(bar: readonly string[], visible: readonly string[], expected: string): boolean {
  if (matchesScrolledTail(bar, visible, expected, true)) return true;
  if (!CURSOR_IMAGE_PLACEHOLDER_PATTERN.test(visible.join('\n'))) return false;
  const lines = expected.split('\n');
  if (!lines.some(line => ATTACHMENT_PATH_LINE.test(line))) return false;
  const textOnly = lines.filter(line => !ATTACHMENT_PATH_LINE.test(line)).join('\n');
  const stripped = visible.map(line => line.replace(/\[Image #\d+\]/g, '').trimEnd());
  while (stripped.length > 0 && !stripped.at(-1)) stripped.pop();
  return stripped.length > 0 && matchesScrolledTail(bar.slice(0, stripped.length), stripped, textOnly, true);
}

/**
 * After `cursorComposerHoldsPrompt` already verified a paste and Enter was pressed under the
 * terminal lock, also recognize the same prompt scrolled by trailing newlines (when `cursor-agent`
 * turns a coalesced or rapid Enter into `\n`, its trailing blank rows are omitted from `barLines`,
 * shrinking the visible suffix below six rows).
 */
export function cursorComposerHoldsSubmittedDraft(screen: string | readonly string[], text: string): boolean {
  const bar = typeof screen === 'string' ? readLegacyCursorSurface(screen).barLines : screen;
  if (!bar?.length || !text.trim() || CURSOR_PROMPT_EMPTY_LINE.test(bar[0]!)) return false;
  if (cursorComposerHoldsPrompt(bar, text)) return true;
  const chunks = splitCursorPasteChunks(text);
  const visible = cursorDraftRows(bar);
  if (!chunks.some(chunk => cursorPasteText(chunk).length > CURSOR_PASTE_FOLD_CHARS)) {
    return matchesSubmittedScroll(bar, visible, cursorPasteText(chunks.join('')));
  }
  const tail = cursorPasteText(chunks.at(-1)!);
  return tail.length > 0 && tail.length <= CURSOR_PASTE_FOLD_CHARS && matchesSubmittedScroll(bar, visible, tail);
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

function composerWriteBroken(barLines: readonly string[], text: string, chunks = splitCursorPasteChunks(text)): boolean {
  const bar = barLines.join('\n');
  if (CURSOR_PROMPT_EMPTY_LINE.test(barLines[0]!)) return false;
  if (chunks.length > 1) {
    if (composerMatchesChunks(barLines, chunks)) return false;
    if ([...bar.matchAll(CURSOR_PASTED_TEXT_CHIP_GLOBAL)].length > 0) return true;
    if (!chunks.some(chunk => cursorPasteText(chunk).length > CURSOR_PASTE_FOLD_CHARS)) return false;
    const shown = [barLines[0]!.replace(/^\s*→/, ''), ...barLines.slice(1)].join('').replace(/\s+/g, '');
    return !shown.includes(cursorPasteText(chunks.at(-1)!).replace(/\s+/g, '').slice(-PROMPT_BAR_PROMPT_CHARS));
  }
  const folded = /\[Pasted text #\d+\s+\+(\d+)\s+lines?\]/i.exec(bar);
  if (folded) {
    // tmux sends line feeds as carriage returns; a CRLF pair may reach the CLI as one break or two.
    return !chunkLineCounts(chunks[0]!).includes(Number(folded[1]));
  }
  if (CURSOR_PASTED_TEXT_PLACEHOLDER_PATTERN.test(bar) || CURSOR_IMAGE_PLACEHOLDER_PATTERN.test(bar)) return false;
  const expected = cursorPasteText(chunks[0]!);
  if (expected.length <= CURSOR_PASTE_FOLD_CHARS) return false;
  const shown = [barLines[0]!.replace(/^\s*→/, ''), ...barLines.slice(1)].join('').replace(/\s+/g, '');
  return !shown.includes(expected.replace(/\s+/g, '').slice(-PROMPT_BAR_PROMPT_CHARS));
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
