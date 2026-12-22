import type {
  TerminalAppearance,
  TerminalGridDiagnostics,
  TerminalHostKind,
  TerminalInfo,
} from '../../../../packages/contracts/src/index.js';
import { terminalEnvironment } from '../environment.js';
import { AppError } from '../errors.js';
import { ensureBrowserHandoffShim } from './browser-handoff.js';
import { terminalColorFgBg } from './appearance.js';
import { muxExecutable } from './mux-bin.js';
import type { MuxInputLease } from './mux-client.js';
import type { MuxHost, MuxPasteOptions, MuxReadTextMode, MuxSendKeysOptions, MuxWriteReceipt } from './mux-host.js';
import {
  HOST_TERMINAL_ENV,
  LAUNCH_MARKER,
  PANE_HANGUP_GRACE_MS,
  type TerminalRuntime,
} from './shared.js';

export interface TerminalHostCreateOptions {
  terminalId: string;
  kind: TerminalInfo['kind'];
  command: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  commandEnv?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
  secretEnv: Record<string, string>;
  appearance?: TerminalAppearance;
  launchMarker?: string;
}

export interface TerminalHostPasteHooks {
  /** Called right before writing to the pane (after any staging/retry). */
  beforeWrite?: () => void;
  /** Called to re-verify interaction validity before a staging retry. */
  assertCurrent?: () => void;
}

export interface TerminalHost {
  readonly kind: TerminalHostKind;

  /** Pre-flight host verification before resolving profiles or creating a session. */
  prepareCreate(): Promise<void>;

  /** Creates the underlying terminal session/process. */
  create(options: TerminalHostCreateOptions): Promise<void>;

  /** Resizes the terminal window/pane. */
  resize(id: string, cols: number, rows: number): Promise<void>;

  /** Writes raw input bytes directly to an attached runtime transport. */
  writeInput(runtime: TerminalRuntime, bytes: Buffer): void;

  /** Sends normalized terminal keys (e.g. `['Enter']`, `['C-c']`). */
  sendKeys(id: string, keys: readonly string[], options?: MuxSendKeysOptions, lease?: MuxInputLease): Promise<MuxWriteReceipt | void>;

  /** Stages (if needed) and pastes a pre-sanitized payload into the pane. */
  pastePayload(id: string, payload: string, hooks?: TerminalHostPasteHooks, options?: MuxPasteOptions, lease?: MuxInputLease): Promise<MuxWriteReceipt | void>;

  /** Reads visible or scrollback text from the pane without attaching. */
  captureText(
    id: string,
    mode: MuxReadTextMode,
    options?: { scrollback?: number; timeoutMs?: number },
  ): Promise<string | undefined>;

  /** Updates pane foreground/background appearance colors. */
  setAppearance(id: string, appearance: TerminalAppearance): Promise<void>;

  /** Whether the underlying session still exists (false when confirmed missing; throws on unexpected error). */
  hasSession(id: string): Promise<boolean>;

  /** Terminates the session (force = immediate SIGKILL where supported). Ignores already-missing targets. */
  kill(id: string, force?: boolean): Promise<void>;

  /** Finalizes a pane that has already exited (`ack_destroy`). */
  finalizeDead(id: string): Promise<void>;

  /** Reads the exit code of a retained dead pane (`undefined` if still alive or unreadable). */
  paneExitCode(id: string): Promise<number | null | undefined>;

  /** Reads the root PID of a live pane (swallows errors and returns `undefined`). */
  livePanePid(id: string, timeoutMs?: number): Promise<number | undefined>;

  /**
   * Reads the root PID (`> 1`) of a live pane for forced shutdown.
   * Returns `undefined` when confirmed dead/missing; throws on unexpected host errors.
   */
  livePanePidStrict(id: string, timeoutMs: number): Promise<number | undefined>;

  /** Captures geometry + physical rows for diagnostics. */
  gridDiagnostics(id: string): Promise<TerminalGridDiagnostics>;

  /** Reads the last `rows` rows (plain text) and current column width. */
  tail(
    id: string,
    info: TerminalInfo | undefined,
    rows: number,
  ): Promise<{ text: string; cols: number } | undefined>;

  /** Reads `(panePid, launchMarker)` together for `inspectPane`, within `timeoutMs`. */
  inspectLaunchTarget(id: string, timeoutMs: number): Promise<{ panePid: number; marker?: string } | undefined>;

  /** Reads the launch marker if the pane is still running the originally recorded process. */
  paneLaunchMarker(id: string): Promise<string | undefined>;

  /** Records a verified launch marker and PID onto the pane. */
  adoptPaneLaunch(id: string, marker: string, pid: number, timeoutMs: number): Promise<void>;

  /** Terminates all sessions belonging to an ephemeral service instance. */
  killAll(): Promise<void>;
}

export interface MuxTerminalHostDeps {
  muxHost: MuxHost;
  processEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  /** Server state dir; when set, shell URL-open calls are handed to the viewer. */
  stateDir?: string;
}

/** `TerminalHost` adapter backed by per-terminal `riffet-mux` daemons. */
export class MuxTerminalHost implements TerminalHost {
  readonly kind = 'mux' as const;

  constructor(private readonly deps: MuxTerminalHostDeps) {}

  async prepareCreate(): Promise<void> {
    if (!muxExecutable()) {
      throw new AppError('MUX_UNAVAILABLE', 'riffet-mux binary is not installed; run `pnpm build:mux` or reinstall Riffet', 503);
    }
  }

  async create(options: TerminalHostCreateOptions): Promise<void> {
    const colorFgBg = terminalColorFgBg(options.appearance);
    const muxEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.deps.processEnv(options.commandEnv))) {
      if (v !== undefined) muxEnv[k] = v;
    }
    for (const name of HOST_TERMINAL_ENV) delete muxEnv[name];
    delete muxEnv.TMUX;
    delete muxEnv.TMUX_PANE;
    for (const [k, v] of Object.entries({ ...terminalEnvironment(), ...(colorFgBg ? { COLORFGBG: colorFgBg } : {}), ...(options.extraEnv ?? {}) })) {
      muxEnv[k] = v;
    }
    if (this.deps.stateDir) {
      // Point BROWSER/xdg-open at the Riffet handoff shim so URL opens in a
      // headless terminal reach the viewing client instead of a text browser.
      // Best-effort: a shim write failure must never block terminal creation.
      try {
        const shim = ensureBrowserHandoffShim(this.deps.stateDir, muxEnv.PATH);
        for (const [k, v] of Object.entries(shim.env)) muxEnv[k] = v;
      } catch { /* handoff unavailable; shells keep their normal opener */ }
    }
    const secretNames = Object.keys(options.secretEnv);
    await this.deps.muxHost.create({
      terminalId: options.terminalId,
      kind: options.kind,
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      cols: options.cols,
      rows: options.rows,
      env: muxEnv,
      ...(secretNames.length ? { secretEnv: options.secretEnv } : {}),
      ...(options.appearance ? { appearance: options.appearance } : {}),
      ...(options.launchMarker ? { launchMarker: options.launchMarker } : {}),
    });
  }

  async resize(id: string, cols: number, rows: number): Promise<void> {
    await this.deps.muxHost.resize(id, cols, rows);
  }

  writeInput(runtime: TerminalRuntime, bytes: Buffer): void {
    runtime.mux.writeInput(bytes);
  }

  async sendKeys(id: string, keys: readonly string[], options?: MuxSendKeysOptions, lease?: MuxInputLease): Promise<MuxWriteReceipt | void> {
    if (!keys.length) return undefined;
    return await this.deps.muxHost.sendKeys(id, keys, options, lease);
  }

  async pastePayload(id: string, payload: string, hooks?: TerminalHostPasteHooks, options?: MuxPasteOptions, lease?: MuxInputLease): Promise<MuxWriteReceipt | void> {
    hooks?.beforeWrite?.();
    return await this.deps.muxHost.paste(id, payload, options, lease);
  }

  captureText(
    id: string,
    mode: MuxReadTextMode,
    options: { scrollback?: number; timeoutMs?: number } = {},
  ): Promise<string | undefined> {
    return this.deps.muxHost.readText(id, mode, options.scrollback, options.timeoutMs);
  }

  async setAppearance(id: string, appearance: TerminalAppearance): Promise<void> {
    await this.deps.muxHost.setAppearance(id, appearance);
  }

  hasSession(id: string): Promise<boolean> {
    return this.deps.muxHost.hasSession(id);
  }

  async kill(id: string, force = false): Promise<void> {
    await this.deps.muxHost.kill(id, force ? 'SIGKILL' : 'SIGTERM', force ? 0 : PANE_HANGUP_GRACE_MS);
  }

  async finalizeDead(id: string): Promise<void> {
    await this.deps.muxHost.ackDestroy(id);
  }

  paneExitCode(id: string): Promise<number | null | undefined> {
    return this.deps.muxHost.paneExitCode(id);
  }

  livePanePid(id: string, timeoutMs?: number): Promise<number | undefined> {
    return this.deps.muxHost.livePanePid(id, timeoutMs);
  }

  async livePanePidStrict(id: string, timeoutMs: number): Promise<number | undefined> {
    const pid = await this.deps.muxHost.livePanePid(id, timeoutMs);
    return pid && pid > 1 ? pid : undefined;
  }

  gridDiagnostics(id: string): Promise<TerminalGridDiagnostics> {
    return this.deps.muxHost.gridDiagnostics(id);
  }

  async tail(
    id: string,
    info: TerminalInfo | undefined,
    rows: number,
  ): Promise<{ text: string; cols: number } | undefined> {
    const [text, status] = await Promise.all([
      this.deps.muxHost.readText(id, 'tail', rows),
      this.deps.muxHost.status(id),
    ]);
    const cols = status?.cols ?? info?.cols;
    return text !== undefined && cols && Number.isInteger(cols) && cols > 0 ? { text, cols } : undefined;
  }

  async inspectLaunchTarget(id: string, timeoutMs: number): Promise<{ panePid: number; marker?: string } | undefined> {
    const [status, meta] = await Promise.all([
      this.deps.muxHost.status(id, timeoutMs),
      this.deps.muxHost.getMeta(id, ['launchMarker'], timeoutMs).catch(() => ({} as Record<string, string>)),
    ]);
    if (!status) return undefined;
    const dead = status.paneDead ?? status.dead ?? (status.alive === false);
    if (dead || !status.childPid || !Number.isSafeInteger(status.childPid) || status.childPid < 1) return undefined;
    const rawMarker = meta.launchMarker;
    const marker = rawMarker && LAUNCH_MARKER.test(rawMarker) ? rawMarker : undefined;
    return { panePid: status.childPid, ...(marker ? { marker } : {}) };
  }

  async paneLaunchMarker(id: string): Promise<string | undefined> {
    const [status, meta] = await Promise.all([
      this.deps.muxHost.status(id, 2000),
      this.deps.muxHost.getMeta(id, ['launchMarker', 'launchPid'], 2000).catch(() => ({} as Record<string, string>)),
    ]);
    if (!status) return undefined;
    const dead = status.paneDead ?? status.dead ?? (status.alive === false);
    if (dead || !status.childPid) return undefined;
    const marker = meta.launchMarker;
    const launchPid = Number(meta.launchPid);
    if (!marker || !LAUNCH_MARKER.test(marker) || launchPid !== status.childPid) return undefined;
    return marker;
  }

  async adoptPaneLaunch(id: string, marker: string, pid: number, timeoutMs: number): Promise<void> {
    await this.deps.muxHost.setMeta(id, { launchMarker: marker, launchPid: String(pid) }, timeoutMs).catch(() => undefined);
  }

  killAll(): Promise<void> {
    return this.deps.muxHost.killAllInSocketDir();
  }
}
