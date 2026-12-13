/** Minimal terminal record shape required for TOCTOU-safe input-release verification. */
export interface TerminalReleaseSnapshot {
  readonly state: string;
  readonly epoch: number;
  readonly ownerId?: string | null;
}

/** Structural terminal lookup port accepted by both core `TerminalService` and plugin `AgentTerminals`. */
export interface TerminalReleasePort<T extends TerminalReleaseSnapshot = TerminalReleaseSnapshot> {
  get(terminalId: string): Promise<T | undefined>;
}

export interface VerifyTerminalInputReleaseOptions<T extends TerminalReleaseSnapshot> {
  readonly terminals: TerminalReleasePort<T>;
  readonly terminalId: string;
  /** When true, reject if a client owns the terminal before or after verification. */
  readonly requireUnowned?: boolean;
  /** Optional binding check run against both pre-capture and post-capture terminal snapshots. */
  readonly matchesTerminal?: (terminal: T) => boolean;
  /** Runs screen capture, surface, transcript, or RPC checks against the pre-checked terminal snapshot. */
  readonly verify: (terminal: T) => Promise<boolean> | boolean;
  /** Optional re-check run after the post-capture terminal snapshot and epoch stability are confirmed. */
  readonly postVerify?: (terminal: T) => Promise<boolean> | boolean;
}

async function fetchTerminal<T extends TerminalReleaseSnapshot>(
  terminals: TerminalReleasePort<T>,
  terminalId: string,
): Promise<T | undefined> {
  try {
    return await terminals.get(terminalId);
  } catch {
    return undefined;
  }
}

function terminalAcceptable<T extends TerminalReleaseSnapshot>(
  terminal: T | undefined,
  requireUnowned: boolean,
  matchesTerminal?: (terminal: T) => boolean,
): terminal is T {
  if (!terminal || terminal.state === 'exited') return false;
  if (requireUnowned && terminal.ownerId) return false;
  if (matchesTerminal && !matchesTerminal(terminal)) return false;
  return true;
}

/**
 * TOCTOU-safe terminal input-release proof helper.
 *
 * Fetches the live terminal, runs `verify(terminal)` (screen capture / surface / transcript / RPC checks),
 * re-fetches the terminal to confirm `state`, `epoch`, optional ownership, and binding held steady across
 * verification, and finally runs optional `postVerify(checked)`.
 */
export async function verifyTerminalInputRelease<T extends TerminalReleaseSnapshot>(
  options: VerifyTerminalInputReleaseOptions<T>,
): Promise<boolean> {
  const { terminals, terminalId, requireUnowned = false, matchesTerminal, verify, postVerify } = options;
  const terminal = await fetchTerminal(terminals, terminalId);
  if (!terminalAcceptable(terminal, requireUnowned, matchesTerminal)) return false;
  if (!(await verify(terminal))) return false;
  const checked = await fetchTerminal(terminals, terminalId);
  if (!terminalAcceptable(checked, requireUnowned, matchesTerminal)) return false;
  if (checked.epoch !== terminal.epoch) return false;
  return postVerify ? Boolean(await postVerify(checked)) : true;
}
