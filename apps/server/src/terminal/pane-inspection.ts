import { readFile, readlink, realpath } from 'node:fs/promises';
import type { Session, TerminalGridDiagnostics, TerminalHostKind, TerminalInfo } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { exec } from '../exec.js';
import type { Store } from '../store.js';
import { stopProcessGroup } from '../backends/shared/codex-app-server.js';
import type { MuxHost } from './mux-host.js';
import { parsePsCommandLine } from './ps-argv.js';
import { SurfaceFrameCache } from './surface-frame.js';
import { TmuxTerminalHost, type TerminalHost } from './terminal-host.js';
import {
  hostOf, isWarmupTerminal, LAUNCH_MARKER, LOOKUP_STEP_MS, MAX_PANE_PROCESSES, MIB,
  PANE_HANGUP_GRACE_MS, terminalName, tmuxTargetMissing,
  type PaneProcess, type TerminalRuntime,
} from './shared.js';

// perf-rules: allow a one-off read of `ps`'s full command lines, not a resident buffer
const PS_SNAPSHOT_MAX_BYTES = 32 * MIB;

export interface PaneInspectorDeps {
  store: Store;
  runtime: Map<string, TerminalRuntime>;
  muxHost?: MuxHost;
  hostFor?(info?: Pick<TerminalInfo, 'host'>): TerminalHost;
  ready: Promise<void>;
  surfaceGeneration(id: string): number | undefined;
  ensureRestored(id: string): Promise<void>;
  runTmux(args: string[], timeout?: number, extraEnv?: NodeJS.ProcessEnv, maxBuffer?: number): Promise<string>;
}

export function surfaceBaseKey(
  epoch: number,
  host: TerminalHostKind,
  runtime: TerminalRuntime | undefined,
  generation: number,
): { key: string; bypassCache: boolean } {
  const muxWatching = host === 'mux' && Boolean(runtime && (runtime.muxSurfaceWatchers ?? 0) > 0);
  const muxUnsubscribed = host === 'mux' && (!runtime || (runtime.muxSubscribed === false && !muxWatching));
  const revisionSegment = muxUnsubscribed
    ? 'unsubscribed'
    : (host === 'mux' && runtime?.muxSubscribed === false && muxWatching
      ? `watch:${runtime.outputRevision}`
      : runtime?.outputRevision);
  const key = [
    epoch,
    runtime?.streamId,
    revisionSegment,
    runtime?.coverageRevision,
    generation,
  ].join('/');
  return { key, bypassCache: muxUnsubscribed };
}

export class PaneInspector {
  private fallbackHost?: TmuxTerminalHost;

  readonly surfaceFrames: SurfaceFrameCache;

  constructor(private readonly deps: PaneInspectorDeps) {
    this.surfaceFrames = new SurfaceFrameCache(
      id => {
        const generation = deps.surfaceGeneration(id);
        const info = deps.store.findTerminal(id);
        if (generation === undefined || !info || info.state === 'exited') return undefined;
        const runtime = deps.runtime.get(id);
        const host = hostOf(info);
        const { key, bypassCache } = surfaceBaseKey(info.epoch, host, runtime, generation);
        return { epoch: info.epoch, host, runtime, key, ...(bypassCache ? { bypassCache: true } : {}) };
      },
      deps.runTmux,
      (id, source, nextId, options) => deps.muxHost
        ? deps.muxHost.surfaceFrame(id, source.epoch, nextId, source.runtime, options)
        : Promise.resolve(undefined),
    );
  }

  private hostFor(info?: Pick<TerminalInfo, 'host'>): TerminalHost {
    if (this.deps.hostFor) return this.deps.hostFor(info);
    return this.fallbackHost ??= new TmuxTerminalHost({
      stateDir: '',
      socketPath: '',
      runtime: this.deps.runtime,
      isShuttingDown: () => false,
      launchEnv: () => ({ managed: [], secrets: [] }),
      runTmux: (args, timeout, extraEnv, maxBuffer) => this.deps.runTmux(args, timeout, extraEnv, maxBuffer),
    });
  }

  /** Sample geometry and physical screen rows together without attaching a viewer or changing the pane. */
  async gridDiagnostics(id: string): Promise<TerminalGridDiagnostics> {
    const info = this.deps.store.getTerminal(id);
    if (isWarmupTerminal(info)) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found', 404);
    if (info.state === 'exited') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
    return this.hostFor(info).gridDiagnostics(id);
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
    return this.hostFor(info).history(id, info, known, tail);
  }

  /** The pane's own process, so callers can look at what the CLI inside it is doing. */
  async panePid(id: string): Promise<number | undefined> {
    await this.deps.ensureRestored(id);
    return await this.livePanePid(id);
  }

  livePanePid(id: string, timeoutMs = 3000): Promise<number | undefined> {
    return this.hostFor(this.deps.store.findTerminal?.(id)).livePanePid(id, timeoutMs);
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
  tail(id: string, rows: number): Promise<{ text: string; cols: number } | undefined> {
    const info = this.deps.store.findTerminal?.(id);
    return this.hostFor(info).tail(id, info, rows);
  }

  /** The pane's visible text, read-only: unlike `screen` it never attaches a terminal that is not. */
  paneText(id: string, timeoutMs = 2000): Promise<string | undefined> {
    return this.hostFor(this.deps.store.findTerminal?.(id)).captureText(id, 'plain_trimmed', { timeoutMs });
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

    const terminal = this.deps.store.getTerminal(terminalId);
    const target = await this.hostFor(terminal).inspectLaunchTarget(terminalId, Math.max(1, deadline - Date.now()));
    if (!target || Date.now() >= deadline) return undefined;
    const { panePid, marker } = target;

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
    const marker = await this.hostFor(terminal).paneLaunchMarker(terminalId);
    if (!marker) return undefined;
    return this.linkedNativeSession(terminalId, sessionId) ? marker : undefined;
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
    await this.hostFor(terminal).adoptPaneLaunch(terminalId, marker, pid, LOOKUP_STEP_MS);
  }

  private linkedNativeSession(terminalId: string, sessionId: string): Session | undefined {
    const terminal = this.deps.store.getTerminal(terminalId);
    const session = this.deps.store.getSession(sessionId);
    return terminal.kind === 'native' && terminal.state !== 'exited' && terminal.sessionId === sessionId
      && session.kind === 'native' && session.terminalId === terminalId ? session : undefined;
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
