import { readFile, readlink, realpath } from 'node:fs/promises';
import type { Session, TerminalGridDiagnostics } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { exec } from '../exec.js';
import type { Store } from '../store.js';
import { stopProcessGroup } from '../backends/shared/codex-app-server.js';
import type { MuxHost } from './mux-host.js';
import { parsePsCommandLine } from './ps-argv.js';
import { SurfaceFrameCache } from './surface-frame.js';
import { OuterTerminalState } from './protocol-state.js';
import {
  HISTORY_CAPTURE_BYTES, HISTORY_LIMIT, HISTORY_TAIL_SLACK, hostOf, isWarmupTerminal, LAUNCH_MARKER,
  LAUNCH_MARKER_OPTION, LAUNCH_PID_OPTION, LAUNCH_RECORDS_FRESH_MS, LOOKUP_STEP_MS,
  MAX_PANE_PROCESSES, MIB, PANE_HANGUP_GRACE_MS, terminalName, tmuxTargetMissing,
  trimTrailingBlankLines, type PaneLaunchRecord, type PaneProcess, type TerminalRuntime,
} from './shared.js';

// perf-rules: allow a one-off read of `ps`'s full command lines, not a resident buffer
const PS_SNAPSHOT_MAX_BYTES = 32 * MIB;

export interface PaneInspectorDeps {
  store: Store;
  runtime: Map<string, TerminalRuntime>;
  muxHost?: MuxHost;
  ready: Promise<void>;
  surfaceGeneration(id: string): number | undefined;
  ensureRestored(id: string): Promise<void>;
  paneFeatures(): Promise<boolean>;
  tmux(args: string[]): Promise<string>;
  runTmux(args: string[], timeout?: number, extraEnv?: NodeJS.ProcessEnv, maxBuffer?: number): Promise<string>;
}

export class PaneInspector {
  private launchRecordRead?: { at: number; read: Promise<Map<string, PaneLaunchRecord> | undefined> };

  readonly surfaceFrames: SurfaceFrameCache;

  constructor(private readonly deps: PaneInspectorDeps) {
    this.surfaceFrames = new SurfaceFrameCache(
      id => {
        const generation = deps.surfaceGeneration(id);
        const info = deps.store.findTerminal(id);
        if (generation === undefined || !info || info.state === 'exited') return undefined;
        const runtime = deps.runtime.get(id);
        const host = hostOf(info);
        const muxUnsubscribed = host === 'mux' && (!runtime || runtime.muxSubscribed === false);
        const key = [
          info.epoch,
          runtime?.streamId,
          muxUnsubscribed ? 'unsubscribed' : runtime?.outputRevision,
          runtime?.coverageRevision,
          generation,
        ].join('/');
        return { epoch: info.epoch, host, runtime, key, ...(muxUnsubscribed ? { bypassCache: true } : {}) };
      },
      deps.runTmux,
      (id, source, nextId) => deps.muxHost
        ? deps.muxHost.surfaceFrame(id, source.epoch, nextId, source.runtime)
        : Promise.resolve(undefined),
    );
  }

  invalidateLaunchRecords(): void {
    this.launchRecordRead = undefined;
  }

  /** Sample geometry and physical screen rows together without attaching a viewer or changing the pane. */
  async gridDiagnostics(id: string): Promise<TerminalGridDiagnostics> {
    const info = this.deps.store.getTerminal(id);
    if (isWarmupTerminal(info)) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found', 404);
    if (info.state === 'exited') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
    if (hostOf(info) === 'mux') {
      if (!this.deps.muxHost) throw new AppError('MUX_UNAVAILABLE', 'riffet-mux host is not configured', 503);
      return this.deps.muxHost.gridDiagnostics(id);
    }
    const name = terminalName(id);
    const output = await this.deps.runTmux([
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

  /**
   * The physical rows that scrolled off the pane, including their trailing background cells. The browser
   * terminal shows a tmux client, which keeps history to itself, so the browser renders this
   * above the live screen and scrolls it natively instead of driving tmux.
   */
  async history(id: string, known?: string, tail = false): Promise<{ version: string; cols: number; text?: string; append?: boolean }> {
    await this.deps.ensureRestored(id);
    const info = this.deps.store.getTerminal(id);
    if (info.state === 'exited') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
    if (hostOf(info) === 'mux') {
      const stats = await this.deps.muxHost?.scrollbackStats(id);
      const cols = stats?.cols ?? info.cols;
      const scrollbackRows = stats?.scrollbackRows ?? 0;
      if (scrollbackRows === 0) {
        const version = `0:0:${cols}:cells-v1`;
        return version === known ? { version, cols } : { version, cols, text: '' };
      }
      const raw = (await this.deps.muxHost?.readText(id, 'styled', scrollbackRows)) ?? '';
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
    const name = terminalName(id);
    const preservesCells = await this.deps.paneFeatures();
    // Line count alone stops changing once history is at its limit; the byte count still moves.
    const [stamp, limitText] = (await this.deps.tmux(['display-message', '-p', '-t', name, '#{history_size}:#{history_bytes}:#{pane_width} #{history_limit}'])).trim().split(' ');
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
      const output = await this.deps.runTmux([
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

  /** The pane's own process, so callers can look at what the CLI inside it is doing. */
  async panePid(id: string): Promise<number | undefined> {
    await this.deps.ensureRestored(id);
    return await this.livePanePid(id);
  }

  async livePanePid(id: string, timeoutMs = 3000): Promise<number | undefined> {
    const info = this.deps.store.findTerminal?.(id);
    if (hostOf(info) === 'mux') {
      return await this.deps.muxHost?.livePanePid(id, timeoutMs);
    }
    try {
      const pid = Number((await this.deps.runTmux(['list-panes', '-t', terminalName(id), '-F', '#{pane_pid}'], timeoutMs)).trim());
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch { return undefined; }
  }

  /**
   * When each terminal last drew anything, from the host's own record. It is kept whether or not this service
   * is attached, so after a restart it still tells a CLI working on its own (its spinner redraws) from one
   * resting at its prompt (which draws nothing). Read-only; no server reads as no activity.
   */
  async paneActivity(timeoutMs = 2000): Promise<Map<string, number>> {
    const activity = new Map<string, number>();
    const [tmuxOutput, muxActivity] = await Promise.all([
      this.deps.runTmux(['list-windows', '-a', '-F', '#{session_name} #{window_activity}'], timeoutMs).catch(() => undefined),
      this.deps.muxHost ? this.deps.muxHost.paneActivity(timeoutMs).catch(() => new Map<string, number>()) : Promise.resolve(new Map<string, number>()),
    ]);
    for (const [id, at] of muxActivity) activity.set(id, at);
    if (!tmuxOutput) return activity;
    const ids = new Map(this.deps.store.listTerminals().map(terminal => [terminalName(terminal.id), terminal.id]));
    for (const line of tmuxOutput.split('\n')) {
      const [name, seconds] = line.trim().split(' ');
      const terminalId = ids.get(name ?? ''), at = Number(seconds) * 1000;
      if (terminalId && Number.isSafeInteger(at) && at > 0) activity.set(terminalId, Math.max(activity.get(terminalId) ?? 0, at));
    }
    return activity;
  }

  /**
   * The pane's last `rows` rows, scrollback included, as plain text, and the width they were drawn at. Read-only, for a
   * reader that follows what a TUI draws (Claude's answer in flight); a pane that is gone reads as undefined.
   */
  async tail(id: string, rows: number): Promise<{ text: string; cols: number } | undefined> {
    const info = this.deps.store.findTerminal?.(id);
    if (hostOf(info) === 'mux') {
      if (!this.deps.muxHost) return undefined;
      const [text, status] = await Promise.all([
        this.deps.muxHost.readText(id, 'tail', rows),
        this.deps.muxHost.status(id),
      ]);
      const cols = status?.cols ?? info?.cols;
      return text !== undefined && cols && Number.isInteger(cols) && cols > 0 ? { text, cols } : undefined;
    }
    const read = async (): Promise<[string, string]> => {
      const runtime = this.deps.runtime.get(id);
      if (runtime?.control) {
        const blocks = await runtime.control.request(`display-message -p -t ${runtime.pane} '#{pane_width}' ; capture-pane -p -S -${rows} -t ${runtime.pane}`, 2);
        const [width = '', screen = ''] = blocks.map(block => block.map(line => line.toString('utf8')).join('\n'));
        return [width, screen];
      }
      const name = terminalName(id);
      const output = await this.deps.runTmux(['display-message', '-p', '-t', name, '#{pane_width}', ';', 'capture-pane', '-p', '-S', `-${rows}`, '-t', name], 5000, undefined, HISTORY_CAPTURE_BYTES);
      const newline = output.indexOf('\n');
      return [output.slice(0, newline), output.slice(newline + 1)];
    };
    try {
      const [width, screen] = await read();
      const cols = Number(width);
      return Number.isInteger(cols) && cols > 0 ? { text: trimTrailingBlankLines(screen), cols } : undefined;
    } catch { return undefined; }
  }

  /** The pane's visible text, read-only: unlike `screen` it never attaches a terminal that is not. */
  async paneText(id: string, timeoutMs = 2000): Promise<string | undefined> {
    const info = this.deps.store.findTerminal?.(id);
    if (hostOf(info) === 'mux') {
      return await this.deps.muxHost?.readText(id, 'plain_trimmed', undefined, timeoutMs);
    }
    try { return trimTrailingBlankLines(await this.deps.runTmux(['capture-pane', '-p', '-t', terminalName(id)], timeoutMs)); }
    catch { return undefined; }
  }

  /**
   * Ends tmux sessions and `riffet-mux` daemons no terminal record can reach: one whose record is gone
   * or says it exited (a stop that failed half way, a create that died before saving it). Younger than
   * [minAgeMs] is left alone, since a session is created before its record is saved.
   */
  async reapStraySessions(minAgeMs: number, now = Date.now(), timeoutMs = 2000): Promise<string[]> {
    const [tmuxReaped, muxReaped] = await Promise.all([
      this.reapStrayTmuxSessions(minAgeMs, now, timeoutMs),
      this.deps.muxHost ? this.deps.muxHost.reapStraySessions(minAgeMs, now, timeoutMs).catch(() => []) : Promise.resolve([]),
    ]);
    return [...tmuxReaped, ...muxReaped];
  }

  private async reapStrayTmuxSessions(minAgeMs: number, now: number, timeoutMs: number): Promise<string[]> {
    let output: string;
    try { output = await this.deps.runTmux(['list-panes', '-a', '-F', '#{session_name} #{session_created} #{pane_pid}'], timeoutMs); }
    catch { return []; }
    const records = new Map(this.deps.store.listTerminals().map(terminal => [terminalName(terminal.id), terminal]));
    const reaped: string[] = [];
    for (const line of output.split('\n')) {
      const [name, created, pane] = line.trim().split(' ');
      if (!name?.startsWith('cw-') || reaped.includes(name)) continue;
      const record = records.get(name), createdAt = Number(created) * 1000;
      if ((record && record.state !== 'exited') || !(createdAt > 0) || now - createdAt < minAgeMs) continue;
      try { await this.deps.runTmux(['kill-session', '-t', name], timeoutMs); }
      catch (error) { if (!tmuxTargetMissing(error)) continue; }
      const pid = Number(pane);
      if (Number.isSafeInteger(pid) && pid > 0) await stopProcessGroup(pid, PANE_HANGUP_GRACE_MS).catch(() => undefined);
      reaped.push(name);
    }
    return reaped;
  }

  /**
   * The private tmux server and each pane's own process (across both tmux and `riffet-mux`), for the
   * service monitor, reclaimer, and external CLI ownership attribution.
   */
  async paneProcesses(timeoutMs = 2000): Promise<{ serverPid?: number; panes: Array<{ terminalId: string; pid: number }>; muxMissingIds?: string[] }> {
    const [tmuxOutput, muxSnapshot] = await Promise.all([
      this.deps.runTmux(['list-panes', '-a', '-F', '#{pid} #{session_name} #{pane_pid}'], timeoutMs).catch(() => undefined),
      this.deps.muxHost
        ? this.deps.muxHost.paneProcessSnapshot(timeoutMs).catch(() => ({ panes: [], missingIds: [] }))
        : Promise.resolve({ panes: [], missingIds: [] }),
    ]);
    const panes: Array<{ terminalId: string; pid: number }> = [...muxSnapshot.panes];
    const seen = new Set(panes.map(pane => pane.terminalId));
    let serverPid: number | undefined;
    if (tmuxOutput) {
      const ids = new Map(this.deps.store.listTerminals().map(terminal => [terminalName(terminal.id), terminal.id]));
      for (const line of tmuxOutput.split('\n')) {
        const [server, name, pane] = line.trim().split(' ');
        if (Number(server) > 0) serverPid = Number(server);
        const terminalId = ids.get(name ?? ''), pid = Number(pane);
        if (terminalId && !seen.has(terminalId) && Number.isSafeInteger(pid) && pid > 0) {
          seen.add(terminalId);
          panes.push({ terminalId, pid });
        }
      }
    }
    return {
      ...(serverPid ? { serverPid } : {}),
      panes,
      ...(muxSnapshot.missingIds.length ? { muxMissingIds: muxSnapshot.missingIds } : {}),
    };
  }

  /**
   * The processes running in a live native terminal's pane, for a driver that has to recognise its
   * own CLI there. Only the session's own linked terminal is read, and only processes whose working
   * directory is its project. `select` sees each argv with the launch marker the driver left
   * (`launchMarker`) and picks those worth a directory lookup. Read-only: it never attaches a client,
   * starts or signals anything. Answers undefined when the link does not hold or the complete
   * tree, argv and working directories could not be verified before `deadline`.
   */
  async inspectPane(terminalId: string, sessionId: string, options: { deadline: number; select: (argv: string[], launchMarker: string | undefined) => boolean }): Promise<PaneProcess[] | undefined> {
    const { deadline, select } = options;
    await this.deps.ready;
    if (Date.now() >= deadline) return undefined;
    const linked = () => this.linkedNativeSession(terminalId, sessionId);
    const session = linked();
    if (!session) return undefined;
    const expectedCwd = await realpath(this.deps.store.getProject(session.projectId).cwd);
    if (!linked() || Date.now() >= deadline) return undefined;

    let panePid: number;
    let marker: string | undefined;
    const terminal = this.deps.store.getTerminal(terminalId);
    if (hostOf(terminal) === 'mux') {
      if (!this.deps.muxHost) return undefined;
      const remaining = Math.max(1, deadline - Date.now());
      const [status, meta] = await Promise.all([
        this.deps.muxHost.status(terminalId, remaining),
        this.deps.muxHost.getMeta(terminalId, ['launchMarker'], remaining).catch(() => ({} as Record<string, string>)),
      ]);
      if (!status) return undefined;
      const dead = status.paneDead ?? status.dead ?? (status.alive === false);
      if (dead || !status.childPid || !Number.isSafeInteger(status.childPid) || status.childPid < 1 || Date.now() >= deadline) {
        return undefined;
      }
      panePid = status.childPid;
      const rawMarker = meta.launchMarker;
      marker = rawMarker && LAUNCH_MARKER.test(rawMarker) ? rawMarker : undefined;
    } else {
      // Sample the target and its launch marker together. Under reconnect load the three separate
      // tmux clients could time out individually before using the caller's lookup budget.
      const pane = await this.deps.runTmux(['list-panes', '-t', terminalName(terminalId), '-F',
        `#{pane_pid} #{pane_dead} #{${LAUNCH_MARKER_OPTION}}`], Math.max(1, deadline - Date.now())).catch(() => undefined);
      if (!pane || Date.now() >= deadline || pane.trim().includes('\n')) return undefined;
      const [pidValue, dead, value] = pane.trim().split(' ');
      panePid = Number(pidValue);
      if (!Number.isSafeInteger(panePid) || panePid < 1 || dead !== '0') return undefined;
      marker = value && LAUNCH_MARKER.test(value) ? value : undefined;
    }
    const snapshot = await snapshotProcesses(deadline);
    if (!snapshot || Date.now() >= deadline) return undefined;
    const pids = collectDescendantPids(panePid, snapshot, MAX_PANE_PROCESSES);
    if (!pids?.length) return undefined;

    const argvs = process.platform === 'linux'
      ? await Promise.all(pids.map(readLinuxArgv))
      : pids.map(pid => parsePsCommandLine(snapshot.commands.get(pid) ?? ''));
    if (Date.now() >= deadline) return undefined;

    const selected: Array<{ pid: number; argv: string[] }> = [];
    for (let index = 0; index < pids.length; index += 1) {
      const argv = argvs[index];
      if (!argv) return undefined;
      if (select(argv, marker)) selected.push({ pid: pids[index]!, argv });
    }
    if (!selected.length) return Date.now() < deadline && linked() ? [] : undefined;

    const cwds = await processWorkingDirectories(selected.map(item => item.pid), deadline);
    if (!cwds || Date.now() >= deadline) return undefined;

    const found: PaneProcess[] = [];
    for (const { pid, argv } of selected) {
      if (Date.now() >= deadline) return undefined;
      const processCwd = cwds.get(pid);
      if (!processCwd) return undefined;
      const canonicalProcessCwd = await realpath(processCwd).catch(() => undefined);
      if (!canonicalProcessCwd) return undefined;
      if (canonicalProcessCwd !== expectedCwd) continue;
      found.push({ pid, argv, ...(pid === panePid ? { root: true } : {}) });
    }
    return Date.now() < deadline && linked() ? found : undefined;
  }

  /**
   * The launch marker of a session's linked native terminal, while the pane still runs the very
   * process the marker was written for.
   */
  async paneLaunchMarker(terminalId: string, sessionId: string): Promise<string | undefined> {
    await this.deps.ready;
    if (!this.linkedNativeSession(terminalId, sessionId)) return undefined;
    const terminal = this.deps.store.getTerminal(terminalId);
    if (hostOf(terminal) === 'mux') {
      if (!this.deps.muxHost) return undefined;
      const [status, meta] = await Promise.all([
        this.deps.muxHost.status(terminalId, 2000),
        this.deps.muxHost.getMeta(terminalId, ['launchMarker', 'launchPid'], 2000).catch(() => ({} as Record<string, string>)),
      ]);
      if (!status) return undefined;
      const dead = status.paneDead ?? status.dead ?? (status.alive === false);
      if (dead || !status.childPid) return undefined;
      const marker = meta.launchMarker;
      const launchPid = Number(meta.launchPid);
      if (!marker || !LAUNCH_MARKER.test(marker) || launchPid !== status.childPid) return undefined;
      return this.linkedNativeSession(terminalId, sessionId) ? marker : undefined;
    }
    const record = (await this.launchRecords())?.get(terminalName(terminalId));
    if (!record || record.dead || !record.marker || record.launchPid !== record.panePid) return undefined;
    return this.linkedNativeSession(terminalId, sessionId) ? record.marker : undefined;
  }

  /**
   * Records [marker] for a pane whose own process [pid] a full `inspectPane` lookup just matched to
   * it, so later checks of a terminal launched without a record can use `paneLaunchMarker`.
   */
  async adoptPaneLaunch(terminalId: string, sessionId: string, marker: string, pid: number): Promise<void> {
    await this.deps.ready;
    if (!LAUNCH_MARKER.test(marker) || !this.linkedNativeSession(terminalId, sessionId)) return;
    if (await this.livePanePid(terminalId, LOOKUP_STEP_MS) !== pid || !this.linkedNativeSession(terminalId, sessionId)) return;
    const terminal = this.deps.store.getTerminal(terminalId);
    if (hostOf(terminal) === 'mux') {
      await this.deps.muxHost?.setMeta(terminalId, { launchMarker: marker, launchPid: String(pid) }, LOOKUP_STEP_MS).catch(() => undefined);
      return;
    }
    const name = terminalName(terminalId);
    await this.deps.runTmux(['set-option', '-t', name, LAUNCH_MARKER_OPTION, marker, ';', 'set-option', '-t', name, LAUNCH_PID_OPTION, String(pid)], LOOKUP_STEP_MS)
      .catch(() => undefined);
    this.launchRecordRead = undefined;
  }

  private linkedNativeSession(terminalId: string, sessionId: string): Session | undefined {
    const terminal = this.deps.store.getTerminal(terminalId);
    const session = this.deps.store.getSession(sessionId);
    return terminal.kind === 'native' && terminal.state !== 'exited' && terminal.sessionId === sessionId
      && session.kind === 'native' && session.terminalId === terminalId ? session : undefined;
  }

  /** Every pane's launch record from one tmux read, shared by the callers that ask while it is fresh. */
  private async launchRecords(): Promise<Map<string, PaneLaunchRecord> | undefined> {
    const current = this.launchRecordRead;
    if (current && Date.now() - current.at < LAUNCH_RECORDS_FRESH_MS) return await current.read;
    const read = this.deps.runTmux(['list-panes', '-a', '-F', `#{session_name}\t#{pane_pid}\t#{pane_dead}\t#{${LAUNCH_MARKER_OPTION}}\t#{${LAUNCH_PID_OPTION}}`], 3000)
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

interface ProcessSnapshot {
  commands: Map<number, string>;
  children: Map<number, number[]>;
}

/** Parses `ps -ww -eo pid=,ppid=,command=` into a process map and parent->children adjacency list. */
export function parsePsSnapshot(output: string): ProcessSnapshot {
  const commands = new Map<number, string>();
  const children = new Map<number, number[]>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)(?:\s+(.*))?$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(ppid) || ppid < 0) continue;
    commands.set(pid, match[3] ?? '');
    if (ppid > 0 && pid !== ppid) {
      let siblings = children.get(ppid);
      if (!siblings) {
        siblings = [];
        children.set(ppid, siblings);
      }
      siblings.push(pid);
    }
  }
  return { commands, children };
}

/**
 * BFS descendant walk starting from `rootPid` (included). Returns `undefined` if `rootPid` is
 * absent from the snapshot or the tree exceeds `maxProcesses` (never returns a partial tree).
 */
export function collectDescendantPids(
  rootPid: number,
  snapshot: ProcessSnapshot,
  maxProcesses = MAX_PANE_PROCESSES,
): number[] | undefined {
  if (!Number.isSafeInteger(rootPid) || rootPid < 1 || !snapshot.commands.has(rootPid)) return undefined;
  const visited = new Set<number>();
  const queue = [rootPid];
  for (let index = 0; index < queue.length; index += 1) {
    const pid = queue[index]!;
    if (!Number.isSafeInteger(pid) || pid < 1 || visited.has(pid)) continue;
    if (visited.size >= maxProcesses) return undefined;
    visited.add(pid);
    for (const child of snapshot.children.get(pid) ?? []) {
      if (Number.isSafeInteger(child) && child > 0 && !visited.has(child)) queue.push(child);
    }
  }
  return [...visited];
}

/** Parses `lsof -a -p <pids> -d cwd -Fpn` records (`p<pid>`, optional `f<fd>`, `n<path>`). */
export function parseLsofCwdOutput(output: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let currentPid: number | undefined;
  let currentFd: string | undefined;
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const field = line[0];
    const value = line.slice(1);
    if (field === 'p') {
      const pid = Number(value);
      currentPid = Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
      currentFd = undefined;
    } else if (field === 'f') {
      currentFd = value;
    } else if (field === 'n') {
      if (currentPid !== undefined && value && (!currentFd || currentFd === 'cwd') && !cwds.has(currentPid)) {
        cwds.set(currentPid, value);
      }
    }
  }
  return cwds;
}

async function snapshotProcesses(deadline: number): Promise<ProcessSnapshot | undefined> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return undefined;
  try {
    const { stdout } = await exec('ps', ['-ww', '-eo', 'pid=,ppid=,command='], {
      timeout: remaining,
      maxBuffer: PS_SNAPSHOT_MAX_BYTES,
    });
    return parsePsSnapshot(stdout);
  } catch {
    return undefined;
  }
}

/** argv is read directly on Linux so whitespace and quoting are never ambiguous. */
async function readLinuxArgv(pid: number): Promise<string[] | undefined> {
  if (!Number.isSafeInteger(pid) || pid < 1) return undefined;
  try {
    const bytes = await readFile(`/proc/${pid}/cmdline`);
    const argv = bytes.toString('utf8').split('\0').filter(Boolean);
    return argv.length ? argv : undefined;
  } catch {
    return undefined;
  }
}

async function processWorkingDirectories(pids: readonly number[], deadline: number): Promise<Map<number, string> | undefined> {
  if (!pids.length) return new Map();
  if (Date.now() >= deadline) return undefined;
  if (process.platform === 'linux') {
    const cwds = new Map<number, string>();
    const resolved = await Promise.all(pids.map(async pid => {
      try { return [pid, await readlink(`/proc/${pid}/cwd`)] as const; }
      catch { return undefined; }
    }));
    for (const entry of resolved) {
      if (!entry) return undefined;
      cwds.set(entry[0], entry[1]);
    }
    return cwds;
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) return undefined;
  try {
    const { stdout } = await exec('lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fpn'], {
      timeout: remaining,
      maxBuffer: MIB,
    });
    return parseLsofCwdOutput(stdout);
  } catch {
    return undefined;
  }
}
