import { homedir } from 'os';
import { join } from 'path';
import type { ApprovalMode } from '@contracts';
import { stripTerminalSequences, type CliVersionRange } from '@riffet/plugin-api/kit';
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
const ESC_PASTE_MARKER = /\x1b\[20[01]~/g;
const CURSOR_BARE_PASTE_MARKER = /\[20[01]~/g;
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
