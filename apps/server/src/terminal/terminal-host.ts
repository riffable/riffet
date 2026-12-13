import type {
  TerminalAppearance,
  TerminalGridDiagnostics,
  TerminalHostKind,
  TerminalInfo,
} from '../../../../packages/contracts/src/index.js';
import { terminalEnvironment } from '../environment.js';
import { AppError } from '../errors.js';
import { ExecError, exec } from '../exec.js';
import { terminalColorFgBg } from './appearance.js';
import { sendKeysLines, tmuxTooOld, TMUX_MIN_VERSION } from './control.js';
import { normalizeTerminalKeys } from './key-names.js';
import { tmuxArgument } from './launch-args.js';
import type { MuxHost, MuxPasteOptions, MuxReadTextMode, MuxSendKeysOptions } from './mux-host.js';
import { claimTmuxServerCommands } from './orphans.js';
import { OuterTerminalState } from './protocol-state.js';
import {
  appearanceCommands,
  HISTORY_CAPTURE_BYTES,
  HISTORY_LIMIT,
  HISTORY_TAIL_SLACK,
  HOST_TERMINAL_ENV,
  LAUNCH_MARKER,
  LAUNCH_MARKER_OPTION,
  LAUNCH_PID_OPTION,
  LAUNCH_RECORDS_FRESH_MS,
  PANE_EXIT_FORMAT,
  PANE_HANGUP_GRACE_MS,
  parsePaneExitCode,
  run,
  terminalName,
  tmuxTargetMissing,
  trimTrailingBlankLines,
  type PaneLaunchRecord,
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
  tmuxEnv?: Record<string, string>;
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
  sendKeys(id: string, keys: readonly string[], options?: MuxSendKeysOptions): Promise<void>;

  /** Stages (if needed) and pastes a pre-sanitized payload into the pane. */
  pastePayload(id: string, payload: string, hooks?: TerminalHostPasteHooks, options?: MuxPasteOptions): Promise<void>;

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

  /** Finalizes a pane that has already exited (`ack_destroy` for mux, `kill-session` for tmux). */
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

  /** Captures scrollback history with versioned incremental append support. */
  history(
    id: string,
    info: TerminalInfo,
    known?: string,
    tail?: boolean,
  ): Promise<{ version: string; cols: number; text?: string; append?: boolean }>;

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
}

/** `TerminalHost` adapter backed by per-terminal `riffet-mux` daemons. */
export class MuxTerminalHost implements TerminalHost {
  readonly kind = 'mux' as const;

  constructor(private readonly deps: MuxTerminalHostDeps) {}

  async prepareCreate(): Promise<void> {}

  async create(options: TerminalHostCreateOptions): Promise<void> {
    const colorFgBg = terminalColorFgBg(options.appearance);
    const muxEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.deps.processEnv(options.commandEnv))) {
      if (v !== undefined) muxEnv[k] = v;
    }
    for (const name of HOST_TERMINAL_ENV) delete muxEnv[name];
    delete muxEnv.TMUX;
    delete muxEnv.TMUX_PANE;
    for (const [k, v] of Object.entries({ ...terminalEnvironment(), ...(colorFgBg ? { COLORFGBG: colorFgBg } : {}), ...(options.tmuxEnv ?? {}) })) {
      muxEnv[k] = v;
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
    runtime.mux?.writeInput(bytes);
  }

  async sendKeys(id: string, keys: readonly string[], options?: MuxSendKeysOptions): Promise<void> {
    if (!keys.length) return;
    await this.deps.muxHost.sendKeys(id, keys, options);
  }

  async pastePayload(id: string, payload: string, hooks?: TerminalHostPasteHooks, options?: MuxPasteOptions): Promise<void> {
    hooks?.beforeWrite?.();
    await this.deps.muxHost.paste(id, payload, options);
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

  async history(
    id: string,
    info: TerminalInfo,
    known?: string,
    tail = false,
  ): Promise<{ version: string; cols: number; text?: string; append?: boolean }> {
    const stats = await this.deps.muxHost.scrollbackStats(id);
    const cols = stats?.cols ?? info.cols;
    const scrollbackRows = stats?.scrollbackRows ?? 0;
    if (scrollbackRows === 0) {
      const version = `0:0:${cols}:cells-v1`;
      return version === known ? { version, cols } : { version, cols, text: '' };
    }
    const raw = (await this.deps.muxHost.readText(id, 'styled', scrollbackRows)) ?? '';
    const allLines = raw.split(/\r?\n/);
    const historyLines = allLines.slice(0, Math.min(scrollbackRows, allLines.length));
    const fullText = historyLines.length ? `${historyLines.join('\n')}\n` : '';
    const version = `${historyLines.length}:${Buffer.byteLength(fullText)}:${cols}:cells-v1`;
    if (version === known) return { version, cols };
    const knownParts = known?.split(':');
    const knownSize = Number(knownParts?.[0]);
    const sameGrid = knownParts?.slice(2).join(':') === `${cols}:cells-v1`;
    if (tail && sameGrid && Number.isInteger(knownSize) && knownSize > 0 && historyLines.length > knownSize && historyLines.length < HISTORY_LIMIT) {
      const lead = new OuterTerminalState();
      lead.accept(historyLines.slice(0, knownSize).join('\n'));
      const added = `${lead.style()}${historyLines.slice(knownSize).join('\n')}\n`;
      return { version, cols, append: true, text: added };
    }
    return { version, cols, text: fullText };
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

export interface TmuxTerminalHostDeps {
  stateDir: string;
  socketPath: string;
  runtime: Map<string, TerminalRuntime>;
  isShuttingDown(): boolean;
  launchEnv(): { managed: string[]; secrets: string[] };
  runTmux(args: string[], timeout?: number, extraEnv?: NodeJS.ProcessEnv, maxBuffer?: number): Promise<string>;
}

/** `TerminalHost` adapter backed by Riffet's private `tmux` server. */
export class TmuxTerminalHost implements TerminalHost {
  readonly kind = 'tmux' as const;

  private tmuxPaneFeatures?: Promise<boolean>;
  private tmuxVersion?: Promise<string>;
  private modernServerOptions?: Promise<void>;
  private paneLaunches = Promise.resolve();
  private launchRecordRead?: { at: number; read: Promise<Map<string, PaneLaunchRecord> | undefined> };

  constructor(private readonly deps: TmuxTerminalHostDeps) {}

  runTmux(args: string[], timeout = 5000, extraEnv?: NodeJS.ProcessEnv, maxBuffer?: number): Promise<string> {
    return this.deps.runTmux(args, timeout, extraEnv, maxBuffer);
  }

  tmux(args: string[]): Promise<string> {
    return this.runTmux(args);
  }

  async prepareCreate(): Promise<void> {
    await this.assertVersion();
  }

  async assertVersion(): Promise<void> {
    const version = await (this.tmuxVersion ??= run('tmux', ['-V']).then(text => text.trim()).catch(error => { this.tmuxVersion = undefined; throw error; }));
    if (tmuxTooOld(version)) {
      this.tmuxVersion = undefined;
      throw new AppError('TMUX_TOO_OLD', `${version} is too old: Riffet terminals need tmux ${TMUX_MIN_VERSION} or newer`, 503);
    }
  }

  paneFeatures(): Promise<boolean> {
    return this.tmuxPaneFeatures ??= this.tmux(['start-server', ';', 'list-commands'])
      .then(commands => /^capture-pane\b[^\n]*\[-[^\]]*N[^\]]*\]/m.test(commands))
      .catch(error => { this.tmuxPaneFeatures = undefined; throw error; });
  }

  ensureModernServerOptions(): Promise<void> {
    return this.modernServerOptions ??= (async () => {
      try {
        await this.tmux([
          'set-option', '-s', 'escape-time', '10',
          ';', 'set-option', '-g', 'focus-events', 'on',
          ';', 'set-option', '-s', 'extended-keys', 'on',
          ';', 'set-option', '-s', 'extended-keys-format', 'csi-u',
          ';', 'set-option', '-s', 'terminal-features[90]', 'xterm*:RGB:strikethrough:usstyle:overline:sync:extkeys:hyperlinks',
        ]);
      } catch {
        await this.tmux(['set-option', '-s', 'escape-time', '10']).catch(() => undefined);
        await this.tmux(['set-option', '-g', 'focus-events', 'on']).catch(() => undefined);
        await this.tmux(['set-option', '-s', 'extended-keys', 'on']).catch(() => undefined);
        await this.tmux(['set-option', '-s', 'extended-keys-format', 'csi-u']).catch(() => undefined);
        await this.tmux(['set-option', '-s', 'terminal-features[90]', 'xterm*:RGB:strikethrough:usstyle:overline:sync']).catch(() => undefined);
      }
    })();
  }

  drainLaunches(): Promise<void> {
    return this.paneLaunches;
  }

  invalidateLaunchRecords(): void {
    this.launchRecordRead = undefined;
  }

  async claimServer(): Promise<void> {
    await this.runTmux(claimTmuxServerCommands(this.deps.stateDir), 2000).catch(() => undefined);
  }

  async create(options: TerminalHostCreateOptions): Promise<void> {
    const colorFgBg = terminalColorFgBg(options.appearance);
    const launchEnv = this.deps.launchEnv();
    const secretNames = Object.keys(options.secretEnv);
    const env = secretNames.length ? { ...options.commandEnv, ...options.secretEnv } : options.commandEnv;
    const sessionEnv = { ...terminalEnvironment(), ...(colorFgBg ? { COLORFGBG: colorFgBg } : {}), ...(options.tmuxEnv ?? {}) };
    const updateEnvironment = [...new Set([...launchEnv.managed, ...secretNames])].flatMap(name => [
      ';', 'if-shell', '-F', `#{m/r:(^| )${name}( |$),#{update-environment}}`, '', `set-option -ga update-environment ${name}`,
    ]);
    const clearGlobalEnv = [...new Set([...launchEnv.secrets, ...HOST_TERMINAL_ENV])].flatMap(name => [';', 'set-environment', '-gu', name]);
    const name = terminalName(options.terminalId);
    await this.launchPane(async () => [
      ...claimTmuxServerCommands(this.deps.stateDir), ...clearGlobalEnv, ...updateEnvironment,
      ';', 'set-option', '-s', 'escape-time', '10', ';', 'set-option', '-g', 'focus-events', 'on',
      ';', 'set-option', '-g', 'history-limit', String(HISTORY_LIMIT), ';', 'set-option', '-g', 'remain-on-exit', 'on', ';', 'new-session',
      ...Object.entries(sessionEnv).flatMap(([key, value]) => ['-e', tmuxArgument(`${key}=${value}`)]), '-d', '-P', '-F', '#{session_id}',
      '-x', String(options.cols), '-y', String(options.rows), '-s', name, '-c', tmuxArgument(options.cwd), tmuxArgument(options.command), ...options.args.map(tmuxArgument),
      ';', 'set-option', '-w', '-t', name, 'window-size', 'manual',
      ...(options.launchMarker ? [';', 'set-option', '-t', name, LAUNCH_MARKER_OPTION, options.launchMarker, ';', 'set-option', '-F', '-t', name, LAUNCH_PID_OPTION, '#{pane_pid}'] : []),
      ...(await this.paneFeatures().catch(() => false) ? appearanceCommands(options.terminalId, options.appearance) : []),
    ], env);
    await this.ensureModernServerOptions();
    if (options.launchMarker) this.invalidateLaunchRecords();
    await this.runTmux(['set-hook', '-t', name, 'pane-died', `detach-client -s ${name}`]);
  }

  private launchPane(commands: () => Promise<string[]>, env?: NodeJS.ProcessEnv): Promise<void> {
    const launch = this.paneLaunches.then(async () => {
      if (this.deps.isShuttingDown()) throw new AppError('TERMINAL_SERVICE_CLOSED', 'Terminal service is shutting down', 503);
      // Startup configuration runs before tmux applies update-environment to a session. Boot
      // with a clean client, then use -N so the client carrying secrets cannot boot a server.
      const exitEmpty = await this.runTmux(['start-server', ';', 'show-options', '-sv', 'exit-empty', ';', 'set-option', '-s', 'exit-empty', 'off']);
      try {
        await this.runTmux(['-N', ...await commands()], 5000, env);
      } finally {
        if (exitEmpty.trim() !== 'off') await this.runTmux(['-N', 'set-option', '-s', 'exit-empty', 'on']).catch(() => undefined);
      }
    });
    this.paneLaunches = launch.catch(() => undefined);
    return launch;
  }

  async resize(id: string, cols: number, rows: number): Promise<void> {
    await this.tmux(['resize-window', '-t', terminalName(id), '-x', String(cols), '-y', String(rows)]);
  }

  writeInput(runtime: TerminalRuntime, bytes: Buffer): void {
    if (!runtime.control) return;
    for (const line of sendKeysLines(runtime.pane, bytes)) void runtime.control.request(line).catch(() => undefined);
  }

  async sendKeys(id: string, keys: readonly string[]): Promise<void> {
    if (!keys.length) return;
    await this.tmux(['send-keys', '-t', terminalName(id), ...normalizeTerminalKeys(keys)]);
  }

  async pastePayload(id: string, payload: string, hooks?: TerminalHostPasteHooks): Promise<void> {
    const buffer = `${terminalName(id)}-paste`;
    let loaded = false;
    try {
      loaded = true; // A failed tmux reply can still have created the buffer.
      const load = () => exec('tmux', ['-S', this.deps.socketPath, 'load-buffer', '-b', buffer, '-'], { timeout: 5000, input: payload });
      try {
        await load();
      } catch (error) {
        // This operation only stages a private buffer. A retry replaces that buffer before any pane write.
        if (!(error instanceof ExecError) || (!error.killed && error.code !== 'EAGAIN')) {
          throw new AppError('TMUX_COMMAND_FAILED', 'tmux could not complete the terminal operation', 503);
        }
        hooks?.assertCurrent?.();
        await load().catch(() => { throw new AppError('TMUX_COMMAND_FAILED', 'tmux could not complete the terminal operation', 503); });
      }
      hooks?.beforeWrite?.();
      await this.tmux(['paste-buffer', '-p', '-d', '-b', buffer, '-t', terminalName(id)]);
      loaded = false;
    } finally {
      if (loaded) await this.tmux(['delete-buffer', '-b', buffer]).catch(() => undefined);
    }
  }

  captureText(
    id: string,
    mode: MuxReadTextMode,
    options: { scrollback?: number; timeoutMs?: number } = {},
  ): Promise<string | undefined> {
    const name = terminalName(id);
    const timeout = options.timeoutMs ?? 5000;
    if (mode === 'plain_trimmed') {
      return this.runTmux(['capture-pane', '-p', '-t', name], timeout).then(trimTrailingBlankLines, () => undefined);
    }
    if (mode === 'tail') {
      return this.runTmux(['capture-pane', '-p', '-S', `-${options.scrollback ?? 0}`, '-t', name], timeout).then(trimTrailingBlankLines, () => undefined);
    }
    if (mode === 'styled') {
      return this.runTmux(
        ['capture-pane', '-p', '-e', ...(options.scrollback !== undefined ? ['-S', `-${options.scrollback}`] : []), '-t', name],
        timeout,
      ).then(trimTrailingBlankLines, () => undefined);
    }
    return this.runTmux(
      ['capture-pane', '-p', '-J', ...(options.scrollback !== undefined ? ['-S', `-${options.scrollback}`] : []), '-t', name],
      timeout,
    ).catch(() => undefined);
  }

  async setAppearance(id: string, appearance: TerminalAppearance): Promise<void> {
    if (await this.paneFeatures()) {
      await this.tmux(appearanceCommands(id, appearance).slice(1));
    }
  }

  async hasSession(id: string): Promise<boolean> {
    try {
      await this.tmux(['has-session', '-t', terminalName(id)]);
      return true;
    } catch (error) {
      if (tmuxTargetMissing(error)) return false;
      throw error;
    }
  }

  async kill(id: string): Promise<void> {
    try {
      await this.tmux(['kill-session', '-t', terminalName(id)]);
    } catch (error) {
      if (tmuxTargetMissing(error)) return;
      throw error;
    }
  }

  finalizeDead(id: string): Promise<void> {
    return this.kill(id);
  }

  async paneExitCode(id: string): Promise<number | null | undefined> {
    const result = await this.tmux(['display-message', '-p', '-t', terminalName(id), PANE_EXIT_FORMAT]);
    return parsePaneExitCode(result);
  }

  async livePanePid(id: string, timeoutMs = 3000): Promise<number | undefined> {
    try {
      const pid = Number((await this.runTmux(['list-panes', '-t', terminalName(id), '-F', '#{pane_pid}'], timeoutMs)).trim());
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch { return undefined; }
  }

  async livePanePidStrict(id: string, timeoutMs: number): Promise<number | undefined> {
    try {
      const [pid, dead] = (await this.runTmux(['list-panes', '-t', terminalName(id), '-F', '#{pane_pid} #{pane_dead}'], timeoutMs)).trim().split(' ');
      return dead === '0' && Number(pid) > 1 ? Number(pid) : undefined;
    } catch (error) {
      if (tmuxTargetMissing(error)) return undefined;
      throw error;
    }
  }

  async gridDiagnostics(id: string): Promise<TerminalGridDiagnostics> {
    const name = terminalName(id);
    const output = await this.runTmux([
      'display-message', '-p', '-t', name, '#{pane_width} #{pane_height} #{cursor_y}',
      ';', 'capture-pane', '-p', '-t', name,
    ], 5000, undefined, HISTORY_CAPTURE_BYTES);
    const [geometry = '', ...screenRows] = output.replace(/\n$/, '').split('\n');
    const [cols, rows, cursorY] = geometry.trim().split(' ').map(Number);
    if (cols === undefined || !Number.isInteger(cols) || cols < 1 || !rows || screenRows.length !== rows
      || cursorY === undefined || !Number.isInteger(cursorY) || cursorY < 0 || cursorY >= rows) {
      throw new AppError('TMUX_COMMAND_FAILED', 'tmux could not complete the terminal operation', 503);
    }
    const lastContentRow = screenRows.findLastIndex(line => line.trim()) + 1;
    return { cols, rows, cursorRow: cursorY + 1, lastContentRow: lastContentRow || null };
  }

  async history(
    id: string,
    _info: TerminalInfo,
    known?: string,
    tail = false,
  ): Promise<{ version: string; cols: number; text?: string; append?: boolean }> {
    const name = terminalName(id);
    const preservesCells = await this.paneFeatures();
    // Line count alone stops changing once history is at its limit; the byte count still moves.
    const [stamp, limitText] = (await this.tmux(['display-message', '-p', '-t', name, '#{history_size}:#{history_bytes}:#{pane_width} #{history_limit}'])).trim().split(' ');
    const version = `${stamp}:${preservesCells ? 'cells-v1' : 'text-v1'}`;
    const cols = Number(stamp.split(':')[2]);
    if (version === known) return { version, cols };
    // With no history, `-E -1` would still return the first screen line.
    if (version.startsWith('0:')) return { version, cols, text: '' };
    const size = Number(version.split(':')[0]);
    const knownSize = Number(known?.split(':')[0]);
    const sameGrid = known?.split(':').slice(2).join(':') === version.split(':').slice(2).join(':');
    let append = Boolean(tail && sameGrid && Number.isInteger(knownSize) && knownSize > 0 && size > knownSize && size < Number(limitText));
    const marker = '\u0001';
    const metadata = `${marker}#{history_size}:#{history_bytes}:#{pane_width}`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const slack = append && preservesCells ? HISTORY_TAIL_SLACK : 0;
      const output = await this.runTmux([
        'display-message', '-p', '-t', name, metadata,
        ';', 'capture-pane', '-p', '-e', preservesCells ? '-N' : '-J', '-S', append ? `-${size - knownSize + slack}` : '-', '-E', '-1', '-t', name,
        ';', 'display-message', '-p', '-t', name, metadata,
      ], 5000, undefined, HISTORY_CAPTURE_BYTES);
      const firstLine = output.indexOf('\n');
      const lastMarker = output.lastIndexOf(marker);
      const before = output.slice(1, firstLine).trim();
      const after = output.slice(lastMarker + 1).trim();
      const consistent = output.startsWith(marker) && lastMarker > firstLine && before === after;
      const text = output.slice(firstLine + 1, lastMarker);
      const result = (body: string, appended: boolean) => ({
        version: `${before}:${preservesCells ? 'cells-v1' : 'text-v1'}`,
        cols: Number(before.split(':')[2]),
        ...(appended ? { append: true } : {}),
        text: before.startsWith('0:') ? '' : body,
      });
      if (consistent && !append) return result(text, false);
      if (consistent && slack) {
        const [moved, , width] = before.split(':');
        const wanted = Number(moved) - knownSize;
        const rows = text.split('\n');
        if (rows.at(-1) === '') rows.pop();
        if (width === stamp.split(':')[2] && wanted > 0 && Number(moved) < Number(limitText) && rows.length >= wanted) {
          // tmux writes a style once and lets it run across rows, so the cut-off rows still decide
          // how the first kept row is drawn.
          const lead = new OuterTerminalState();
          lead.accept(rows.slice(0, rows.length - wanted).join('\n'));
          return result(lead.style() + rows.slice(rows.length - wanted).join('\n') + '\n', true);
        }
      } else if (consistent && before === stamp) return result(text, true);
      append = false;
    }
    throw new AppError('TERMINAL_HISTORY_CHANGED', 'Terminal history changed during capture; retry', 409);
  }

  async tail(
    id: string,
    _info: TerminalInfo | undefined,
    rows: number,
  ): Promise<{ text: string; cols: number } | undefined> {
    const read = async (): Promise<[string, string]> => {
      const runtime = this.deps.runtime.get(id);
      if (runtime?.control) {
        const blocks = await runtime.control.request(`display-message -p -t ${runtime.pane} '#{pane_width}' ; capture-pane -p -S -${rows} -t ${runtime.pane}`, 2);
        const [width = '', screen = ''] = blocks.map(block => block.map(line => line.toString('utf8')).join('\n'));
        return [width, screen];
      }
      const name = terminalName(id);
      const output = await this.runTmux(['display-message', '-p', '-t', name, '#{pane_width}', ';', 'capture-pane', '-p', '-S', `-${rows}`, '-t', name], 5000, undefined, HISTORY_CAPTURE_BYTES);
      const newline = output.indexOf('\n');
      return [output.slice(0, newline), output.slice(newline + 1)];
    };
    try {
      const [width, screen] = await read();
      const cols = Number(width);
      return Number.isInteger(cols) && cols > 0 ? { text: trimTrailingBlankLines(screen), cols } : undefined;
    } catch { return undefined; }
  }

  async inspectLaunchTarget(id: string, timeoutMs: number): Promise<{ panePid: number; marker?: string } | undefined> {
    // Sample the target and its launch marker together. Under reconnect load three separate
    // tmux clients could time out individually before using the caller's lookup budget.
    const pane = await this.runTmux(
      ['list-panes', '-t', terminalName(id), '-F', `#{pane_pid} #{pane_dead} #{${LAUNCH_MARKER_OPTION}}`],
      timeoutMs,
    ).catch(() => undefined);
    if (!pane || pane.trim().includes('\n')) return undefined;
    const [pidValue, dead, value] = pane.trim().split(' ');
    const panePid = Number(pidValue);
    if (!Number.isSafeInteger(panePid) || panePid < 1 || dead !== '0') return undefined;
    const marker = value && LAUNCH_MARKER.test(value) ? value : undefined;
    return { panePid, ...(marker ? { marker } : {}) };
  }

  async paneLaunchMarker(id: string): Promise<string | undefined> {
    const record = (await this.launchRecords())?.get(terminalName(id));
    if (!record || record.dead || !record.marker || record.launchPid !== record.panePid) return undefined;
    return record.marker;
  }

  async adoptPaneLaunch(id: string, marker: string, pid: number, timeoutMs: number): Promise<void> {
    const name = terminalName(id);
    await this.runTmux(['set-option', '-t', name, LAUNCH_MARKER_OPTION, marker, ';', 'set-option', '-t', name, LAUNCH_PID_OPTION, String(pid)], timeoutMs)
      .catch(() => undefined);
    this.invalidateLaunchRecords();
  }

  async killAll(): Promise<void> {
    await this.runTmux(['kill-server'], 3000);
  }

  /** Every pane's launch record from one tmux read, shared by the callers that ask while it is fresh. */
  private async launchRecords(): Promise<Map<string, PaneLaunchRecord> | undefined> {
    const current = this.launchRecordRead;
    if (current && Date.now() - current.at < LAUNCH_RECORDS_FRESH_MS) return await current.read;
    const read = this.runTmux(['list-panes', '-a', '-F', `#{session_name}\t#{pane_pid}\t#{pane_dead}\t#{${LAUNCH_MARKER_OPTION}}\t#{${LAUNCH_PID_OPTION}}`], 3000)
      .then(output => {
        const records = new Map<string, PaneLaunchRecord>();
        for (const line of output.split('\n')) {
          const [name, pane, dead, marker, launch] = line.trim().split('\t');
          const panePid = Number(pane), launchPid = Number(launch);
          if (!name || !Number.isSafeInteger(panePid) || panePid < 1) continue;
          if (records.has(name)) { records.set(name, { panePid, dead: true }); continue; }
          records.set(name, {
            panePid,
            dead: dead === '1',
            ...(marker && LAUNCH_MARKER.test(marker) ? { marker } : {}),
            ...(Number.isSafeInteger(launchPid) && launchPid > 0 ? { launchPid } : {}),
          });
        }
        return records;
      })
      .catch(() => undefined);
    const entry = { at: Date.now(), read };
    this.launchRecordRead = entry;
    const records = await read;
    if (!records && this.launchRecordRead === entry) this.launchRecordRead = undefined;
    return records;
  }
}
