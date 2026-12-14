import { realpath } from 'node:fs/promises';
import type { Session, TerminalGridDiagnostics, TerminalHostKind } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { details, mapProcesses, snapshot, type ProcessSnapshot } from '../process/index.js';
import type { Store } from '../store.js';
import type { MuxHost, MuxPaneProcess } from './mux-host.js';
export type { MuxPaneProcess };
import { SurfaceFrameCache } from './surface-frame.js';
import type { TerminalHost } from './terminal-host.js';
import {
  isWarmupTerminal, LAUNCH_MARKER, LOOKUP_STEP_MS, MAX_PANE_PROCESSES,
  type PaneProcess, type TerminalRuntime,
} from './shared.js';

export interface PaneInspectorDeps {
  store: Store;
  runtime: Map<string, TerminalRuntime>;
  muxHost: MuxHost;
  host: TerminalHost;
  ready: Promise<void>;
  surfaceGeneration(id: string): number | undefined;
  ensureRestored(id: string): Promise<void>;
}

export function surfaceBaseKey(
  epoch: number,
  _host: TerminalHostKind,
  runtime: TerminalRuntime | undefined,
  generation: number,
): { key: string; bypassCache: boolean } {
  const muxWatching = Boolean(runtime && (runtime.muxSurfaceWatchers ?? 0) > 0);
  const muxUnsubscribed = !runtime || (runtime.muxSubscribed === false && !muxWatching);
  const revisionSegment = muxUnsubscribed
    ? 'unsubscribed'
    : (runtime?.muxSubscribed === false && muxWatching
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
  readonly surfaceFrames: SurfaceFrameCache;

  constructor(private readonly deps: PaneInspectorDeps) {
    this.surfaceFrames = new SurfaceFrameCache(
      id => {
        const generation = deps.surfaceGeneration(id);
        const info = deps.store.findTerminal(id);
        if (generation === undefined || !info || info.state === 'exited') return undefined;
        const runtime = deps.runtime.get(id);
        const { key, bypassCache } = surfaceBaseKey(info.epoch, 'mux', runtime, generation);
        return { epoch: info.epoch, host: 'mux', runtime, key, ...(bypassCache ? { bypassCache: true } : {}) };
      },
      (id, source, nextId, options) => deps.muxHost.surfaceFrame(id, source.epoch, nextId, source.runtime, options),
    );
  }

  /** Sample geometry and physical screen rows together without attaching a viewer or changing the pane. */
  async gridDiagnostics(id: string): Promise<TerminalGridDiagnostics> {
    const info = this.deps.store.getTerminal(id);
    if (isWarmupTerminal(info)) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found', 404);
    if (info.state === 'exited') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
    return this.deps.host.gridDiagnostics(id);
  }

  /** The pane's own process, so callers can look at what the CLI inside it is doing. */
  async panePid(id: string): Promise<number | undefined> {
    await this.deps.ensureRestored(id);
    return await this.livePanePid(id);
  }

  livePanePid(id: string, timeoutMs = 3000): Promise<number | undefined> {
    return this.deps.host.livePanePid(id, timeoutMs);
  }

  /**
   * When each terminal last drew anything, from `riffet-mux`'s own record. It is kept whether or not this
   * service is attached, so after a restart it still tells a CLI working on its own from one resting at its prompt.
   */
  async paneActivity(timeoutMs = 2000): Promise<Map<string, number>> {
    return this.deps.muxHost.paneActivity(timeoutMs).catch(() => new Map<string, number>());
  }

  /**
   * The pane's last `rows` rows, scrollback included, as plain text, and the width they were drawn at. Read-only, for a
   * reader that follows what a TUI draws (Claude's answer in flight); a pane that is gone reads as undefined.
   */
  tail(id: string, rows: number): Promise<{ text: string; cols: number } | undefined> {
    const info = this.deps.store.findTerminal?.(id);
    return this.deps.host.tail(id, info, rows);
  }

  /** The pane's visible text, read-only: unlike `screen` it never attaches a terminal that is not. */
  paneText(id: string, timeoutMs = 2000): Promise<string | undefined> {
    return this.deps.host.captureText(id, 'plain_trimmed', { timeoutMs });
  }

  /**
   * Ends `riffet-mux` daemons no terminal record can reach: one whose record is gone
   * or says it exited (a stop that failed half way, a create that died before saving it). Younger than
   * [minAgeMs] is left alone, since a session is created before its record is saved.
   */
  async reapStraySessions(minAgeMs: number, now = Date.now(), timeoutMs = 2000): Promise<string[]> {
    return this.deps.muxHost.reapStraySessions(minAgeMs, now, timeoutMs).catch(() => []);
  }

  /**
   * Each live `riffet-mux` pane's own process (and daemon PID/start), for the
   * service monitor, reclaimer, and external CLI ownership attribution.
   */
  async paneProcesses(timeoutMs = 2000): Promise<{ panes: MuxPaneProcess[]; muxMissingIds?: string[] }> {
    const muxSnapshot = await this.deps.muxHost
      .paneProcessSnapshot(timeoutMs)
      .catch(() => ({ panes: [] as MuxPaneProcess[], missingIds: [] as string[] }));
    return {
      panes: muxSnapshot.panes,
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
    const target = await this.deps.host.inspectLaunchTarget(terminalId, Math.max(1, deadline - Date.now()));
    if (!target || Date.now() >= deadline) return undefined;
    const { panePid, marker } = target;

    const table = await snapshot(deadline);
    if (!table?.complete || Date.now() >= deadline) return undefined;
    const pids = collectDescendantPids(panePid, table);
    if (!pids) return undefined;
    const rows = pids.map(pid => table.rows.get(pid)!);
    const matches = await mapProcesses(rows, async (row): Promise<PaneProcess | null | undefined> => {
      if (Date.now() >= deadline) return undefined;
      const argv = (await details(row, ['argv']))?.argv;
      if (!argv?.length || Date.now() >= deadline) return undefined;
      if (!select(argv, marker)) return null;
      const cwd = (await details(row, ['cwd']))?.cwd;
      if (!cwd || Date.now() >= deadline) return undefined;
      const canonical = await realpath(cwd).catch(() => undefined);
      if (!canonical) return undefined;
      if (canonical !== expectedCwd) return null;
      return { pid: row.pid, start: row.start, argv, ...(row.pid === panePid ? { root: true } : {}) };
    });
    if (matches.includes(undefined) || Date.now() >= deadline || !linked()
      || this.deps.store.getTerminal(terminalId).epoch !== terminal.epoch) return undefined;
    return matches.filter((match): match is PaneProcess => Boolean(match));
  }

  /**
   * The launch marker of a session's linked native terminal, while the pane still runs the very
   * process the marker was written for.
   */
  async paneLaunchMarker(terminalId: string, sessionId: string): Promise<string | undefined> {
    await this.deps.ready;
    if (!this.linkedNativeSession(terminalId, sessionId)) return undefined;
    const marker = await this.deps.host.paneLaunchMarker(terminalId);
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
    await this.deps.host.adoptPaneLaunch(terminalId, marker, pid, LOOKUP_STEP_MS);
  }

  private linkedNativeSession(terminalId: string, sessionId: string): Session | undefined {
    const terminal = this.deps.store.getTerminal(terminalId);
    const session = this.deps.store.getSession(sessionId);
    return terminal.kind === 'native' && terminal.state !== 'exited' && terminal.sessionId === sessionId
      && session.kind === 'native' && session.terminalId === terminalId ? session : undefined;
  }
}

/**
 * BFS descendant walk starting from `rootPid` (included). Returns `undefined` if `rootPid` is
 * absent from the snapshot or the tree exceeds `maxProcesses` (never returns a partial tree).
 */
export function collectDescendantPids(
  rootPid: number,
  table: ProcessSnapshot,
  maxProcesses = MAX_PANE_PROCESSES,
): number[] | undefined {
  if (!Number.isSafeInteger(rootPid) || rootPid < 1 || !table.rows.has(rootPid)) return undefined;
  const visited = new Set<number>();
  const queue = [rootPid];
  for (let index = 0; index < queue.length; index += 1) {
    const pid = queue[index]!;
    if (!Number.isSafeInteger(pid) || pid < 1 || visited.has(pid)) continue;
    if (visited.size >= maxProcesses) return undefined;
    visited.add(pid);
    for (const child of table.children.get(pid) ?? []) {
      if (Number.isSafeInteger(child) && child > 0 && !visited.has(child)) queue.push(child);
    }
  }
  return [...visited];
}
