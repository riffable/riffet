/** Opaque RGB colours, normalized as #rrggbb. Bound to the CLI process, not a viewer's theme. */
export interface TerminalAppearance { foreground: string; background: string; }
export const TERMINAL_APPEARANCE_HEADER = 'x-riffet-terminal-appearance';
export type TerminalHostKind = 'mux';
/** Terminal progress state reported via OSC 9;4 (ephemeral runtime state, cleared on remove/exit). */
export interface TerminalProgress {
  state: 'set' | 'error' | 'indeterminate' | 'pause';
  /** Percentage 0..100 when reported by the program. */
  value?: number;
}
/** Structured command lifecycle entry recorded from OSC 133 shell integration. */
export interface TerminalCommandBlock {
  id: number;
  command?: string;
  cwd: string;
  status: 'prompt' | 'input' | 'running' | 'completed' | 'failed';
  startedAtMs: number;
  finishedAtMs?: number;
  durationMs?: number;
  exitCode?: number;
}
/** Clipboard write payload reported via OSC 52. */
export interface TerminalClipboardWrite {
  location: 'standard' | 'selection' | 'primary';
  mime: string;
  text: string;
  byteLen: number;
  truncated?: boolean;
}
export interface TerminalListeningPort { port: number; pid: number; processName: string }
export interface TerminalProcessNode {
  pid: number; ppid: number; pgid: number; start: string; name: string;
  command?: string; rssBytes: number; elapsedSec: number; isForeground?: boolean;
}
export interface TerminalProcessSummary {
  terminalId: string; alive: boolean; rootPid?: number; foregroundCommand?: string; commandRunning?: boolean;
  totalRssBytes: number; processCount: number; processes: TerminalProcessNode[]; listeningPorts: TerminalListeningPort[];
  cgroupMemoryBytes?: number; cgroupOomKills?: number; complete: boolean; sampledAt: number;
}
export interface TerminalRecordingStatus {
  active: boolean; fileName?: string; startedAtMs?: number; bytesWritten?: number;
  eventsWritten?: number; truncated?: boolean; chapters?: TerminalCommandBlock[];
}
export interface TerminalSnapshotInfo {
  terminalId: string; savedAt: string; cwd?: string; cols: number; rows: number; lastCommand?: string; bytes: number;
}
export type TerminalSignalName = 'SIGINT' | 'SIGTERM' | 'SIGKILL';
export type TerminalSignalTarget = 'foreground' | 'tree';
export interface TerminalPatchInput { title?: string | null; agentWritable?: boolean }
export interface TerminalInfo {
  id: string; projectId: string; sessionId?: string; title: string;
  kind: 'shell' | 'cursor' | 'native' | 'login'; state: 'running' | 'exited' | 'detached';
  /** Backend terminal host (`riffet-mux`). */
  host?: TerminalHostKind;
  persistent: boolean; ownerId?: string; epoch: number; cols: number; rows: number;
  createdAt: string; exitCode?: number;
  appearance?: TerminalAppearance;
  /** Current working directory reported by `riffet-mux` or OSC 7 when known. */
  cwd?: string;
  /** Foreground process name reported by `riffet-mux` when known. */
  foregroundCommand?: string;
  /** Dynamic title set by the running program (OSC 0/2). */
  paneTitle?: string;
  /**
   * A shell's shell integration (OSC 133) reports a command started at the prompt that has not
   * finished. Absent until the shell reports a boundary, so a shell without integration stays unknown.
   */
  commandRunning?: boolean;
  /** Active OSC 9;4 progress indicator reported by the running program. */
  progress?: TerminalProgress;
  /** True while the PTY is in non-echo canonical mode (e.g. sudo/ssh password prompt). */
  passwordInput?: boolean;
  /** Exit code of the most recently finished OSC 133 command, when known. */
  lastExitCode?: number;
  customTitle?: string;
  listeningPorts?: TerminalListeningPort[];
  cgroupOomKills?: number;
  agentWritable?: boolean;
  recording?: boolean;
}
/**
 * Whether a terminal runs an Agent's CLI for a conversation. `native` is the current kind; `cursor`
 * is the legacy spelling Cursor's terminals carried before there were backends and still carry on the
 * wire and in stored rows, so it stays recognised. Classify by this contract concept rather than by
 * comparing a vendor id above the driver layer.
 */
export function isAgentTerminalKind(kind: TerminalInfo['kind'] | string | undefined | null): boolean {
  return kind === 'native' || kind === 'cursor';
}
/** The legacy Agent-terminal spelling a browser may not create directly; it must start via a native conversation. */
export const LEGACY_AGENT_TERMINAL_KIND = 'cursor' as const;
/** The live grid's dimensions and one-based row positions. Blank cells do not count as content. */
export interface TerminalGridDiagnostics {
  cols: number;
  rows: number;
  cursorRow: number;
  lastContentRow: number | null;
}
/**
 * Terminal socket protocol 3 (docs/TERMINAL.md): `output` is the pane's own output and a
 * `snapshot` seeds one emulator with the pane's scrollback, screen, cursor and modes, so a
 * client keeps its own scrollback.
 */
export const TERMINAL_PROTOCOL = 3;
/**
 * Terminal socket protocol 4 (docs/TERMINAL-SOTA.md): binary data frames for output, optionally
 * deflate-raw compressed snapshots, raw input, and application-level ping/pong heartbeats.
 * Control messages (`claim`, `release`, `resize`, `paste`, `ack`, `state`, `error`, `exit`) stay JSON.
 */
export const TERMINAL_BINARY_PROTOCOL = 4;
/**
 * Terminal socket protocol 5 (docs/RIFFET-MUX.md): same binary framing as protocol 4, plus the
 * client guarantees it does not emit automatic emulator query replies (DA/DSR/OSC color/etc.) back
 * to the PTY, allowing the server to bypass outbound query stripping with zero filtering.
 */
export const TERMINAL_NO_REPLIES_PROTOCOL = 5;
/** Leading type byte for protocol 4/5 binary WebSocket frames. */
export const TERMINAL_WIRE_FRAME = {
  OUTPUT: 0x01,
  SNAPSHOT_RAW: 0x02,
  SNAPSHOT_DEFLATE: 0x03,
  INPUT: 0x04,
  PING: 0x05,
  PONG: 0x06,
} as const;
/** Scrollback rows a seed carries and a client emulator keeps. */
export const TERMINAL_SCROLLBACK_ROWS = 10_000;
/** A client acks written output in steps of this many characters. */
export const TERMINAL_ACK_CHARS = 5_000;
export type TerminalClientMessage =
  /** Both dimensions can accompany the first claim on an `initialClaim=1` socket. */
  | { type: 'claim'; clientId: string; takeover?: boolean; cols?: number; rows?: number }
  | { type: 'input'; clientId: string; epoch: number; data: string }
  | { type: 'resize'; clientId: string; epoch: number; cols: number; rows: number }
  | { type: 'release'; clientId: string; epoch: number }
  /** Protocol 3: characters of `output`/`snapshot` data the emulator has finished writing. */
  | { type: 'ack'; chars: number }
  /** Protocol 3+: pasted text; `riffet-mux` applies bracketed paste when active. */
  | { type: 'paste'; clientId: string; epoch: number; data: string };
export type TerminalServerMessage =
  | { type: 'output'; data: string; sequence: number; streamId?: string }
  /** Replaces everything the client shows: reset, resize to `cols`×`rows`, then write `data`. */
  | { type: 'snapshot'; data: string; sequence: number; cols: number; rows: number; streamId: string }
  | { type: 'state'; terminal: TerminalInfo }
  /**
   * `request` names the client message this answers; absent for a failure the server met on its own
   * (opening the stream). Clients show only the failures of what the user did (docs/design/system/patterns.md §5.1).
   */
  | { type: 'error'; code: string; message: string; request?: TerminalClientMessage['type'] }
  | { type: 'exit'; exitCode?: number }
  | { type: 'commandBlock'; block: TerminalCommandBlock }
  | { type: 'clipboard'; location: 'standard' | 'selection' | 'primary'; mime: string; text: string; byteLen: number; truncated?: boolean }
  /**
   * A shell process asked to open an http(s) URL (via the Riffet BROWSER/xdg-open
   * shim). The viewing client offers to open it on the user's device; the server
   * never opens host-side browsers for these. `truncated` means the OSC payload
   * hit the mux sequence cap and the URL may be incomplete.
   */
  | { type: 'urlHandoff'; url: string; truncated?: boolean }
  /**
   * A CLI printed an OAuth device-authorization code (e.g. `gh auth refresh`).
   * The client offers copy/open actions. The code is ephemeral and must not be
   * persisted or logged by the server.
   */
  | { type: 'deviceAuth'; code: string; verificationUri?: string; provider?: 'github' | 'microsoft' | 'google' | 'generic' };
/** A user paste into an existing terminal; preparation never submits a new conversation turn. */
export interface TerminalAttachmentPaste {
  clientId: string; epoch: number; requestId: string; attachmentIds: string[]; text?: string;
}
export interface TerminalPasteResult { requestId: string; status: 'completed' | 'unknown'; }
/** A server-configured shell launch preset (B-class setting, docs/TERMINAL-SOTA.md §3.3). */
export interface TerminalProfile {
  id: string;
  name: string;
  /** Executable path or shell binary; unset falls back to the server's default shell. */
  command?: string;
  args?: string[];
  /** Optional starting working directory; unset uses the project's workspace directory. */
  cwd?: string;
  env?: Record<string, string>;
}
/** Server-local terminal launch configuration (B-class setting). */
export interface TerminalServerSettings {
  /** Default interactive shell executable path; unset uses `$SHELL` or `/bin/sh`. */
  defaultShell?: string;
  /** Inject lightweight OSC 133/7 shell integration for zsh/bash/fish. Defaults to true when unset. */
  shellIntegration?: boolean;
  /** Named shell launch presets available when creating a new shell terminal. */
  profiles?: TerminalProfile[];
}
