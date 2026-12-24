import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { AGENT_PROCESS_BUDGET, TERMINAL_BUDGET } from '../../../../packages/contracts/src/index.js';
import type { AgentProcessReport, AgentProcessUsage, AgentRetention, AppSettings, MuxDaemonHealthReport, Session, TerminalInfo } from '../../../../packages/contracts/src/index.js';
import type { Store } from '../store.js';
import { bucketOfRun } from '../store/run-lifecycle.js';
import { snapshot, type ProcessSnapshot } from '../process/index.js';
import type { TerminalService } from '../terminal/service.js';
import { isWarmupTerminal } from '../terminal/service.js';
import { isAgentTerminal } from '../terminal/kinds.js';
import { probeMux } from '../terminal/mux-bin.js';
import type { MuxPaneProcess } from '../terminal/mux-host.js';
import type { MuxDaemonProcess } from '../terminal/orphans.js';
import type { NativeBackendService } from '../backends/service.js';
import type { NativeAppServerRuntime } from '../backends/types.js';
import type { SessionLockHandle } from '../agent-host/session-lock.js';
import { appServerCredentialDirs, sweepWorkbenchAppServers, type WorkbenchAppServer } from '../backends/shared/app-server-daemons.js';
import { appServerOwner } from '../backends/shared/codex-app-server.js';
import { agentMemoryBreakdown, memoryPressure, type AgentProcessRoots, type MemoryPressure } from './agent-processes.js';

/** A `riffet-mux` host with no record behind it is this old before it counts as stray: creating one saves its record after. */
const ORPHAN_GRACE_MS = AGENT_PROCESS_BUDGET.orphanGraceMinutes * 60_000;
const TICK_MS = AGENT_PROCESS_BUDGET.passMinutes * 60_000;
const FIRST_TICK_MS = 2 * 60_000;
const MIN_LAUNCH_AGE_MS = AGENT_PROCESS_BUDGET.minLaunchAgeMinutes * 60_000;
const MEMORY_MIN_IDLE_MS = AGENT_PROCESS_BUDGET.memoryMinIdleMinutes * 60_000;
const MIB = 1024 * 1024;
const USAGE_FILE_VERSION = 1;

export interface AgentReclaimDeps {
  store: Store;
  terminal: TerminalService;
  nativeBackends: NativeBackendService;
  runtime: SessionLockHandle;
  settings(): Pick<AppSettings, 'idleReclaimMinutes' | 'maxAgentMemoryMb'>;
  /** Tier-derived default ceilings used only when the corresponding user setting is `undefined`. */
  defaults?: { idleMinutes: number; memoryBytes: number };
  log(message: string, fields: Record<string, unknown>): void;
  /** Where `lastUsedAt` and pane captures persist across restarts; in memory only when absent. */
  usageFile?: string;
  /** Resident memory per conversation; `agentMemory` when absent. */
  memory?: (roots: ReadonlyMap<string, AgentProcessRoots>) => Promise<Map<string, number>>;
  /** `memoryPressure` when absent. */
  pressure?: () => Promise<MemoryPressure>;
  /** Ends unreachable `riffet-mux` daemons of other instances; not run when absent. */
  sweepOrphans?: (table: ProcessSnapshot) => Promise<MuxDaemonProcess[]>;
  /** Expected `riffet-mux` build hash for stale-daemon detection; `probeMux()` when absent. */
  muxBuildHash?: () => Promise<string | undefined>;
}

const defaultMuxBuildHash = async (): Promise<string | undefined> => {
  const info = await probeMux();
  return info.status === 'ok' ? info.buildHash : undefined;
};

interface LiveAgent {
  session: Session; terminal?: TerminalInfo;
  appServer?: Pick<WorkbenchAppServer, 'address' | 'pgid'> & { lastUsedAt?: number };
  lastUsed: number; retainedBy: AgentRetention[]; rssBytes: number;
  /** True when the terminal host confirmed this terminal's pane no longer exists. */
  paneMissing?: boolean;
}

/** What persists per conversation: when it was last used, and its pane as last captured. */
interface UsageRecord {
  lastUsedAt: number;
  /** A digest of the settled pane text (`settledScreen`), the terminal it was read from, and when. */
  screen?: { terminalId: string; digest: string; checkedAt: number };
}

/** States a conversation can rest in. */
const RESTING = new Set<Session['state']>(['idle', 'interrupted']);
/** States in which it waits on its owner: a question, a permission, a failure to look at. */
const ATTENDED = new Set<Session['state']>(['waiting', 'failed']);

/**
 * A pane's text without what animates on its own: spinner glyphs, elapsed times and clocks, the
 * rotating verb of a busy line and the tips under it. What is left changes only when the CLI makes
 * progress — a new line, a token count, another prompt.
 */
export function settledScreen(text: string): string {
  return text.split('\n')
    .filter(line => !/^[\s│└⎿]*Tip:/.test(line))
    .map(line => line.includes('esc to interrupt') ? line.replace(/^[^(]*\(/, '(') : line)
    .join('\n')
    .replace(/(?<![\w.])\d+(?:\.\d+)?\s?(?:ms|[hms])(?:\s?\d+(?:\.\d+)?\s?(?:ms|[hms]))*\b/g, '#')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '#')
    .replace(/[\u00b7*\u2022\u23e9-\u23fa\u25a0-\u25ff\u2700-\u27bf\u2800-\u28ff]/g, '~')
    // A right-aligned timer shifts its padding as it grows.
    .replace(/[ \t]+/g, ' ');
}


/**
 * Stops the CLIs of conversations nobody is using, and the app-servers they own, so that a workbench
 * with hundreds of conversations does not keep a process for each one (docs/guide/performance.md §3.10).
 *
 * A conversation's CLI is stopped when nothing retains it (`AgentRetention`) and either it has gone
 * unused past the idle threshold, or the CLIs together hold more memory than the budget and it is
 * among the least recently used. Use is when a turn starts or ends, when a client is subscribed, and
 * when its pane shows something new; it persists across restarts. A stopped conversation keeps its
 * provider session id, so the next message relaunches the CLI on the same thread. Only CLIs that can
 * resume are touched; Droid and DSH stop their own idle processes.
 *
 * Each pass also sweeps what no conversation can reach any more: app-servers an earlier service
 * instance left, tmux sessions without a live terminal record, tmux servers of temp instances that
 * are gone, and CLIs of archived conversations.
 */
export class AgentReclaimer {
  private timer: NodeJS.Timeout | undefined;
  private pass: Promise<unknown> | undefined;
  private readonly usage = new Map<string, UsageRecord>();
  private dirty = false;
  private stopping = false;
  private last: AgentProcessReport | undefined;
  private readonly lastMuxWarnedRss = new Map<number, { severity: 'warning' | 'critical'; rssBytes: number }>();
  private lastStaleMuxKey = '';

  constructor(private readonly deps: AgentReclaimDeps) {
    if (deps.usageFile) this.load(deps.usageFile);
  }

  start(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = setInterval(() => void this.tick(), TICK_MS);
      this.timer.unref();
      void this.tick();
    }, FIRST_TICK_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer); clearInterval(this.timer); this.timer = undefined;
    // A pass in progress stops between CLIs, so shutdown does not wait for every stop it planned.
    this.stopping = true;
    for (const id of [...this.restarts.keys()]) this.finishRestart(id);
    await this.pass?.catch(() => undefined);
    await this.save();
  }

  /** The last pass's findings, for the service monitor. */
  report(): AgentProcessReport | undefined { return this.last; }

  /** One pass; overlapping calls share the pass in progress. */
  tick(now = Date.now()): Promise<{ reclaimed: string[]; swept: number }> {
    if (this.pass) return this.pass as Promise<{ reclaimed: string[]; swept: number }>;
    const pass = this.run(now).catch(error => {
      this.deps.log('agent reclaim pass failed', { error: error instanceof Error ? error.message : String(error) });
      return { reclaimed: [], swept: 0 };
    }).finally(() => { if (this.pass === pass) this.pass = undefined; });
    this.pass = pass;
    return pass;
  }

  private async run(now: number): Promise<{ reclaimed: string[]; swept: number }> {
    const all = this.deps.store.listSessions(), archived = (session: Session) => Boolean(session.archivedAt) || session.state === 'archived';
    const sessions = all.filter(session => !archived(session));
    const bindings = (list: Session[]) => new Set(list.flatMap(session => session.nativeRuntime?.address ? [session.nativeRuntime.address] : []));
    const bound = bindings(sessions);
    for (const session of sessions) {
      const address = this.deps.nativeBackends.appServerRuntime(session)?.process?.address;
      if (address) bound.add(address);
    }
    const owner = appServerOwner();
    const table = await snapshot();
    const sweep = table ? await sweepWorkbenchAppServers({ ...(owner ? { owner } : {}), bound, archived: bindings(all.filter(archived)) }, appServerCredentialDirs(), table)
      : { stopped: [], live: [], removedArtifacts: 0 };
    if (sweep.stopped.length || sweep.removedArtifacts) this.deps.log('swept unreachable app-servers', { stopped: sweep.stopped.map(server => server.pgid), removedArtifacts: sweep.removedArtifacts });
    const strays = await this.deps.terminal.reapStraySessions(ORPHAN_GRACE_MS, now);
    if (strays.length) this.deps.log('reaped stray terminal sessions', { sessions: strays });
    const orphans = table?.complete ? await this.deps.sweepOrphans?.(table).catch(() => []) ?? [] : [];
    if (orphans.length) this.deps.log('ended unreachable riffet-mux daemons', { daemons: orphans.map(daemon => ({ pid: daemon.pid, socket: daemon.socket })) });
    // Archiving through the API stops the CLI; any other path (an attempt discarded, say) leaves it to this.
    // Detached app-servers from before a restart are swept above against the real process table, so only
    // in-memory/live processes are checked here to avoid re-releasing stale `nativeRuntime.address` rows.
    const stale: string[] = [];
    for (const session of all) {
      if (archived(session) && this.hasLiveProcess(session, undefined, { includePersisted: false }) && await this.release(session.id)) stale.push(session.id);
    }
    if (stale.length) this.deps.log('stopped CLIs of archived conversations', { sessions: stale });
    for (const entry of [...this.restarts.values()]) entry.trigger();

    const daemons = new Map(sweep.live.flatMap(server => server.address ? [[server.address, server] as const] : []));
    // A CLI working on its own leaves no trace in the conversation, and its runtime may not even be loaded;
    // its screen is the one witness that it is busy.
    const [drawn, panes] = await Promise.all([this.deps.terminal.paneActivity(), this.deps.terminal.paneProcesses()]);
    const paneList: ReadonlyArray<MuxPaneProcess> = panes.panes;
    const panePids = new Map(paneList.map(pane => [pane.terminalId, pane.pid]));
    const daemonPids = new Map(paneList.flatMap(pane => pane.daemonPid ? [[pane.terminalId, pane.daemonPid] as const] : []));
    const paneMeta = new Map(paneList.map(pane => [pane.terminalId, pane]));
    const muxMissing = new Set(panes.muxMissingIds ?? []);
    const live: LiveAgent[] = [];
    for (const session of sessions) {
      const terminal = this.liveTerminal(session);
      const runtime = this.deps.nativeBackends.appServerRuntime(session);
      // A historical reader may have an app-server without a TUI or a current saved binding.
      // The process table and saved addresses recover listeners from before this service started.
      const saved = session.nativeRuntime?.address;
      const appServer: LiveAgent['appServer'] = runtime?.process ?? (saved ? daemons.get(saved) : undefined);
      if (!terminal && !appServer) continue;
      const record = this.record(session.id);
      if (this.subscribed(session, terminal, runtime)) this.touch(record, now);
      const paneMissing = Boolean(terminal && muxMissing.has(terminal.id) && !panePids.has(terminal.id));
      const screen = terminal ? (paneMissing ? 'same' : await this.observe(record, terminal.id, drawn.get(terminal.id), now)) : 'same';
      const lastUsed = Math.max(Date.parse(session.lastActivityAt ?? session.createdAt) || 0, record.lastUsedAt, terminal ? Date.parse(terminal.createdAt) || 0 : 0, appServer?.lastUsedAt ?? 0);
      live.push({ session, ...(terminal ? { terminal } : {}), ...(appServer ? { appServer } : {}), lastUsed, retainedBy: this.retention(session, terminal, screen, now, runtime), rssBytes: 0, ...(paneMissing ? { paneMissing: true } : {}) });
    }
    const liveIds = new Set(live.map(entry => entry.session.id));
    for (const id of [...this.usage.keys()]) if (!liveIds.has(id)) { this.usage.delete(id); this.dirty = true; }

    const verifiedDaemonPid = (terminalId: string): number | undefined => {
      const pane = paneMeta.get(terminalId);
      const pid = pane?.daemonPid;
      if (!pid) return undefined;
      const row = table?.rows.get(pid);
      if (pane.daemonStart && row && row.start !== pane.daemonStart) return undefined;
      return pid;
    };
    const roots = new Map(live.map(entry => {
      const daemonPid = entry.terminal ? verifiedDaemonPid(entry.terminal.id) : undefined;
      return [entry.session.id, {
        ...(entry.terminal && panePids.has(entry.terminal.id) ? { panePid: panePids.get(entry.terminal.id)! } : {}),
        ...(daemonPid ? { daemonPid } : {}),
        ...(entry.appServer ? { appServerPgid: entry.appServer.pgid } : {}),
      }];
    }));
    const [memoryResult, pressure, expectedBuildHashRaw] = await Promise.all([
      this.deps.memory
        ? this.deps.memory(roots).catch(() => new Map<string, number>()).then(exclusive => ({
            exclusive,
            sharedBytes: 0,
            totalBytes: undefined as number | undefined,
          }))
        : Promise.resolve(agentMemoryBreakdown(roots, table)),
      (this.deps.pressure ?? memoryPressure)().catch((): MemoryPressure => 'normal'),
      daemonPids.size > 0
        ? (this.deps.muxBuildHash ?? defaultMuxBuildHash)().catch(() => undefined)
        : Promise.resolve(undefined),
    ]);
    for (const entry of live) entry.rssBytes = memoryResult.exclusive.get(entry.session.id) ?? 0;

    const expectedBuildHash = expectedBuildHashRaw?.trim().toLowerCase() || undefined;
    interface ObservedMuxDaemon {
      pid: number;
      terminalId: string;
      sessionId?: string;
      rssBytes: number;
      vtMemoryUsageBytes?: number;
      stale: boolean;
      severity?: 'warning' | 'critical';
    }
    const liveSessionByTerminal = new Map(live.flatMap(entry => entry.terminal ? [[entry.terminal.id, entry.session.id] as const] : []));
    const observedMux: ObservedMuxDaemon[] = [];
    const muxByTerminal = new Map<string, ObservedMuxDaemon>();
    const seenDaemonPids = new Set<number>();
    for (const pane of paneMeta.values()) {
      const pid = pane.daemonPid;
      if (!pid || seenDaemonPids.has(pid)) continue;
      const row = table?.rows.get(pid);
      if (pane.daemonStart && row && row.start !== pane.daemonStart) continue;
      const rssBytes = row?.rssBytes ?? pane.processRssBytes;
      if (rssBytes === undefined) continue;
      seenDaemonPids.add(pid);
      const paneBuildHash = pane.buildHash?.trim().toLowerCase() || undefined;
      const stale = Boolean(expectedBuildHash && paneBuildHash !== expectedBuildHash);
      const severity = rssBytes >= TERMINAL_BUDGET.muxRssCriticalBytes
        ? 'critical'
        : rssBytes >= TERMINAL_BUDGET.muxRssWarnBytes
          ? 'warning'
          : undefined;
      const sessionId = liveSessionByTerminal.get(pane.terminalId) ?? this.deps.store.findTerminal?.(pane.terminalId)?.sessionId;
      const item: ObservedMuxDaemon = {
        pid,
        terminalId: pane.terminalId,
        ...(sessionId ? { sessionId } : {}),
        rssBytes,
        ...(pane.vtMemoryUsageBytes !== undefined ? { vtMemoryUsageBytes: pane.vtMemoryUsageBytes } : {}),
        stale,
        ...(severity ? { severity } : {}),
      };
      observedMux.push(item);
      muxByTerminal.set(pane.terminalId, item);
    }
    for (const daemon of observedMux) {
      if (!daemon.severity) continue;
      const prev = this.lastMuxWarnedRss.get(daemon.pid);
      const escalated = prev !== undefined && prev.severity === 'warning' && daemon.severity === 'critical';
      const grew = prev !== undefined && daemon.rssBytes - prev.rssBytes >= TERMINAL_BUDGET.muxRssLogStepBytes;
      if (!prev || escalated || grew) {
        this.deps.log('riffet-mux memory anomaly', {
          pid: daemon.pid,
          terminalId: daemon.terminalId,
          ...(daemon.sessionId ? { sessionId: daemon.sessionId } : {}),
          rssBytes: daemon.rssBytes,
          ...(daemon.vtMemoryUsageBytes !== undefined ? { vtMemoryUsageBytes: daemon.vtMemoryUsageBytes } : {}),
          stale: daemon.stale,
          severity: daemon.severity,
        });
        this.lastMuxWarnedRss.set(daemon.pid, { severity: daemon.severity, rssBytes: daemon.rssBytes });
      }
    }

    const { idleMs, memoryLimit } = this.limits(pressure);
    const picked = new Set<LiveAgent>();
    const runawayMux = new Map<LiveAgent, { pid: number; terminalId: string; rssBytes: number }>();
    for (const entry of live) {
      if (!entry.terminal) continue;
      const daemon = muxByTerminal.get(entry.terminal.id);
      if (daemon && daemon.rssBytes >= TERMINAL_BUDGET.muxRssCriticalBytes
        && this.work(entry.session).length === 0 && this.resumable(entry.session)) {
        runawayMux.set(entry, { pid: daemon.pid, terminalId: entry.terminal.id, rssBytes: daemon.rssBytes });
        picked.add(entry);
      }
    }
    if (idleMs) for (const entry of live) if (!entry.retainedBy.length && now - entry.lastUsed >= idleMs) picked.add(entry);
    const total = memoryResult.totalBytes ?? live.reduce((sum, entry) => sum + entry.rssBytes, 0);
    if (memoryLimit) {
      let remaining = total - [...picked].reduce((sum, entry) => sum + entry.rssBytes, 0);
      for (const entry of [...live].sort((a, b) => a.lastUsed - b.lastUsed)) {
        if (remaining <= memoryLimit) break;
        // Stopping a CLI whose memory could not be read frees nothing that can be counted.
        if (picked.has(entry) || !entry.rssBytes || entry.retainedBy.length || now - entry.lastUsed < MEMORY_MIN_IDLE_MS) continue;
        picked.add(entry); remaining -= entry.rssBytes;
      }
    }
    const reclaimed: string[] = [];
    const idleReclaimed: string[] = [];
    const stoppedTerminals = new Set<string>();
    for (const entry of picked) {
      if (this.stopping) break;
      const runaway = runawayMux.get(entry);
      if (await this.reclaim(entry, now, runaway)) {
        reclaimed.push(entry.session.id);
        if (!runaway) idleReclaimed.push(entry.session.id);
        if (entry.terminal) stoppedTerminals.add(entry.terminal.id);
      }
    }
    const stopped = new Set(reclaimed);
    const kept = live.filter(entry => !stopped.has(entry.session.id)).sort((a, b) => a.lastUsed - b.lastUsed);
    if (idleReclaimed.length) this.deps.log('reclaimed idle agent CLIs', { sessions: idleReclaimed, live: kept.length, memoryBytes: total, pressure });

    const survivingMux = observedMux.filter(daemon => !stoppedTerminals.has(daemon.terminalId));
    const activeAnomalousPids = new Set(survivingMux.filter(daemon => daemon.severity !== undefined).map(daemon => daemon.pid));
    for (const pid of [...this.lastMuxWarnedRss.keys()]) {
      if (!activeAnomalousPids.has(pid)) this.lastMuxWarnedRss.delete(pid);
    }
    const stalePids = survivingMux.filter(daemon => daemon.stale).map(daemon => daemon.pid).sort((a, b) => a - b);
    const staleKey = stalePids.join(',');
    if (stalePids.length > 0 && staleKey !== this.lastStaleMuxKey) {
      this.deps.log('stale riffet-mux daemons running', {
        count: stalePids.length,
        pids: stalePids,
        ...(expectedBuildHash ? { expectedBuildHash } : {}),
      });
    }
    this.lastStaleMuxKey = staleKey;
    const muxDaemons: MuxDaemonHealthReport | undefined = survivingMux.length > 0
      ? {
          count: survivingMux.length,
          totalRssBytes: survivingMux.reduce((sum, daemon) => sum + daemon.rssBytes, 0),
          staleCount: stalePids.length,
          anomalous: survivingMux
            .filter((daemon): daemon is ObservedMuxDaemon & { severity: 'warning' | 'critical' } => daemon.severity !== undefined)
            .sort((a, b) => b.rssBytes - a.rssBytes)
            .map(daemon => ({
              pid: daemon.pid,
              terminalId: daemon.terminalId,
              ...(daemon.sessionId ? { sessionId: daemon.sessionId } : {}),
              rssBytes: daemon.rssBytes,
              ...(daemon.vtMemoryUsageBytes !== undefined ? { vtMemoryUsageBytes: daemon.vtMemoryUsageBytes } : {}),
              stale: daemon.stale,
              severity: daemon.severity,
            })),
        }
      : undefined;

    this.last = {
      checkedAt: new Date(now).toISOString(), idleMinutes: Math.round(idleMs / 60_000), memoryLimitBytes: memoryLimit, pressure,
      memoryBytes: kept.reduce((sum, entry) => sum + entry.rssBytes, 0) + (kept.length > 0 ? memoryResult.sharedBytes : 0),
      agents: kept.map((entry): AgentProcessUsage => ({
        sessionId: entry.session.id, ...(entry.terminal ? { terminalId: entry.terminal.id } : {}), rssBytes: entry.rssBytes,
        lastUsedAt: new Date(entry.lastUsed).toISOString(), retainedBy: entry.retainedBy,
        ...(!entry.retainedBy.length && idleMs ? { reclaimAt: new Date(entry.lastUsed + idleMs).toISOString() } : {}),
      })),
      ...(muxDaemons ? { muxDaemons } : {}),
    };
    await this.save();
    return { reclaimed, swept: sweep.stopped.length + orphans.length };
  }

  private async reclaim(entry: LiveAgent, now: number, runawayMux?: { pid: number; terminalId: string; rssBytes: number }): Promise<boolean> {
    const { session: picked } = entry;
    const sessionId = picked.id;
    return await this.deps.runtime.withDetachedSession(sessionId, async () => {
      // Re-read under the lock: a message may have arrived, and even finished, since the pass looked.
      let session: Session;
      try { session = this.deps.store.getSession(sessionId); } catch { return false; }
      if (session.archivedAt || session.state === 'archived') return false;
      const terminal = this.liveTerminal(session);
      if (terminal?.id !== entry.terminal?.id || terminal?.epoch !== entry.terminal?.epoch) return false;
      if (runawayMux) {
        if (this.work(session).length || !this.resumable(session)) return false;
        await this.stopAgent(session, terminal);
        this.deps.log('reclaimed runaway riffet-mux daemon', {
          sessionId,
          terminalId: runawayMux.terminalId,
          pid: runawayMux.pid,
          rssBytes: runawayMux.rssBytes,
        });
        return true;
      }
      if (session.lastActivityAt !== picked.lastActivityAt) return false;
      // Nor may its screen have moved on since, or be unreadable: the CLI may have taken up a turn of its
      // own while the pass was deciding. If the live tmux server already confirmed this exact pane is gone,
      // skip the pane read so the stale `detached` record can transition to `exited`.
      const paneMissing = Boolean(entry.paneMissing && terminal && terminal.id === entry.terminal?.id);
      const screen = terminal && !paneMissing ? await this.observe(this.record(sessionId), terminal.id, Number.MAX_SAFE_INTEGER, now) : 'same';
      const runtime = this.deps.nativeBackends.appServerRuntime(session);
      const process = runtime?.process;
      if (process && (process.address !== entry.appServer?.address || process.pgid !== entry.appServer.pgid
        || process.lastUsedAt > entry.lastUsed)) return false;
      if (screen !== 'same' || this.retention(session, terminal, screen, now, runtime).length) return false;
      // The same order as closing a native terminal by hand: the provider runtime (and its app-server)
      // first, then the CLI itself.
      await this.stopAgent(session, terminal);
      return true;
    }).catch(error => {
      this.deps.log('agent reclaim failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
      return false;
    });
  }

  /**
   * Stops [sessionId]'s live runtime (terminal, app-server, or headless CLI) as soon as it rests, watched or not,
   * so its next message starts it again with what changed in its launch (tool groups, extensions, or a pack added
   * to the 助理). One that is working is stopped when that work ends.
   */
  restartWhenRested(sessionId: string): void {
    const existing = this.restarts.get(sessionId);
    if (existing) { existing.trigger(); return; }
    const attempt = async (): Promise<boolean> => await this.deps.runtime.withDetachedSession(sessionId, async () => {
      let session: Session;
      try { session = this.deps.store.getSession(sessionId); } catch { return true; }
      if (session.archivedAt) return true;
      const terminal = this.liveTerminal(session);
      if (!this.hasLiveProcess(session, terminal)) return true;
      if (this.work(session).length || !this.resumable(session)) return false;
      await this.stopAgent(session, terminal);
      return true;
    }).catch(() => false);
    let running = false;
    let queued = false;
    const trigger = () => {
      // A deferred callback can outlive this request and a new one can reuse the same session id.
      if (this.restarts.get(sessionId)?.trigger !== trigger) return;
      if (running) { queued = true; return; }
      running = true;
      void (async () => {
        try {
          do {
            queued = false;
            if (!this.restarts.has(sessionId)) return;
            if (await attempt()) { this.finishRestart(sessionId); return; }
          } while (queued && this.restarts.has(sessionId));
        } finally {
          running = false;
        }
      })();
    };
    // Either signal can arrive last. Recheck both under the session lock before stopping the CLI.
    const offState = this.deps.store.onSessionState((session) => {
      if (session.id !== sessionId || !RESTING.has(session.state)) return;
      setImmediate(trigger);
    });
    const offRun = this.deps.store.onRunChanged(run => {
      if (run.sessionId === sessionId && bucketOfRun(run) !== 'active') setImmediate(trigger);
    });
    this.restarts.set(sessionId, { off: () => { offState(); offRun(); }, trigger });
    trigger();
  }

  private readonly restarts = new Map<string, { off: () => void; trigger: () => void }>();
  private finishRestart(sessionId: string): void { this.restarts.get(sessionId)?.off(); this.restarts.delete(sessionId); }

  private hasLiveProcess(
    session: Session,
    terminal: TerminalInfo | undefined = this.liveTerminal(session),
    options: { includePersisted?: boolean } = {},
  ): boolean {
    if (terminal) return true;
    if (this.deps.nativeBackends.hasLiveRuntime) return this.deps.nativeBackends.hasLiveRuntime(session, options);
    const runtime = this.deps.nativeBackends.appServerRuntime(session);
    return Boolean(runtime?.process || runtime?.starting || (options.includePersisted !== false && session.nativeRuntime?.address));
  }

  /** Stops an archived conversation's CLI that is still running; whatever it was doing, nobody can reach it. */
  private async release(sessionId: string): Promise<boolean> {
    return await this.deps.runtime.withDetachedSession(sessionId, async () => {
      let session: Session;
      try { session = this.deps.store.getSession(sessionId); } catch { return false; }
      if (!session.archivedAt && session.state !== 'archived') return false;
      await this.stopAgent(session, this.liveTerminal(session));
      return true;
    }).catch(error => {
      this.deps.log('stopping an archived CLI failed', { sessionId, error: error instanceof Error ? error.message : String(error) });
      return false;
    });
  }

  private async stopAgent(session: Session, terminal: TerminalInfo | undefined): Promise<void> {
    await this.deps.nativeBackends.dispose(session.id);
    if (terminal && this.deps.store.getTerminal(terminal.id).state !== 'exited') await this.deps.terminal.stop(terminal.id);
    if (this.usage.delete(session.id)) this.dirty = true;
  }

  /**
   * Compares the pane with its last capture. tmux's draw time only says whether reading it again is
   * worth it: tmux marks every window drawn every few minutes, and a spinner draws every second.
   * `unobserved` when there is no earlier capture of this terminal to compare with, or none could be
   * taken now that one was due; a change counts as use.
   */
  private async observe(record: UsageRecord, terminalId: string, drawnAt: number | undefined, now: number): Promise<'changed' | 'same' | 'unobserved'> {
    const seen = record.screen?.terminalId === terminalId ? record.screen : undefined;
    if (drawnAt === undefined) return seen ? 'same' : 'unobserved';
    if (seen && drawnAt <= seen.checkedAt) return 'same';
    const text = await this.deps.terminal.paneText(terminalId);
    if (text === undefined) return 'unobserved';
    const digest = createHash('sha256').update(settledScreen(text)).digest('base64url');
    record.screen = { terminalId, digest, checkedAt: now };
    this.dirty = true;
    if (!seen) return 'unobserved';
    if (seen.digest === digest) return 'same';
    this.touch(record, now);
    return 'changed';
  }

  /** Everything that keeps this conversation's CLI running now; empty when it may be stopped. */
  private retention(session: Session, terminal: TerminalInfo | undefined, screen: 'changed' | 'same' | 'unobserved', now: number, runtime: NativeAppServerRuntime | undefined): AgentRetention[] {
    const reasons = this.work(session);
    if (this.subscribed(session, terminal, runtime)) reasons.push('subscribed');
    if (runtime?.starting || terminal && now - (Date.parse(terminal.createdAt) || now) < MIN_LAUNCH_AGE_MS) reasons.push('launching');
    if (screen === 'unobserved') reasons.push('unobserved');
    if (!this.resumable(session)) reasons.push('not-resumable');
    return [...new Set(reasons)];
  }

  /** What the conversation is doing: a turn, something it waits on its owner for, background work. */
  private work(session: Session): AgentRetention[] {
    const reasons: AgentRetention[] = [];
    if (ATTENDED.has(session.state)) reasons.push('interaction');
    else if (!RESTING.has(session.state)) reasons.push('turn');
    if (this.deps.store.listActiveRuns(session.id).length > 0) reasons.push('turn');
    // A terminal holds it: for Codex that terminal is joined to the very app-server this would stop.
    if (session.terminalHold) reasons.push('terminal-held');
    if (this.deps.nativeBackends.appServerRuntime(session)?.starting) reasons.push('turn');
    // Only known while the provider runtime is loaded; an unloaded one reports `offline`.
    let status;
    try { status = this.deps.nativeBackends.status(session.id); } catch { reasons.push('turn'); return reasons; }
    if (status.phase === 'starting' || status.phase === 'busy') reasons.push('turn');
    if (status.phase === 'attention' || status.interaction) reasons.push('interaction');
    if (status.activity?.background || status.activity?.compacting) reasons.push('background');
    return reasons;
  }

  /** Whether relaunching continues the same provider thread rather than starting over or asking; a backend that is not installed does not. */
  private resumable(session: Session): boolean {
    if (!session.nativeSessionId || !session.backendId) return false;
    const traits = this.deps.nativeBackends.catalog.traits(session.backendId);
    if (!traits.resumesByNativeId) return false;
    // A provider that stores a conversation with its first message cannot resume an unused id.
    return !(traits.resumeNeedsActivity && !session.lastActivityAt && !this.deps.store.listRecentNativeRuns(session.id, 1).length);
  }

  private subscribed(session: Session, terminal: TerminalInfo | undefined, runtime: NativeAppServerRuntime | undefined): boolean {
    return Boolean(runtime?.subscribed) || this.deps.nativeBackends.hasListeners(session.id) || Boolean(terminal && this.deps.terminal.hasViewer(terminal.id));
  }

  /** The conversation's own CLI terminal while it runs; never a shell, a login or an unclaimed warm-up. */
  private liveTerminal(session: Session): TerminalInfo | undefined {
    if (!session.terminalId) return undefined;
    try {
      const terminal = this.deps.store.getTerminal(session.terminalId);
      if (terminal.sessionId !== session.id || !isAgentTerminal(terminal)) return undefined;
      return terminal.state === 'exited' || isWarmupTerminal(terminal) ? undefined : terminal;
    } catch { return undefined; }
  }

  private limits(pressure: MemoryPressure): { idleMs: number; memoryLimit: number } {
    const settings = this.deps.settings();
    const defaultIdleMinutes = this.deps.defaults?.idleMinutes ?? AGENT_PROCESS_BUDGET.idleMinutes;
    const defaultMemoryBytes = this.deps.defaults?.memoryBytes ?? AGENT_PROCESS_BUDGET.memoryBytes;
    const idleMs = (settings.idleReclaimMinutes ?? defaultIdleMinutes) * 60_000;
    const memoryLimit = settings.maxAgentMemoryMb !== undefined ? settings.maxAgentMemoryMb * MIB : defaultMemoryBytes;
    return { idleMs: pressure === 'normal' ? idleMs : Math.round(idleMs / AGENT_PROCESS_BUDGET.pressureIdleDivisor), memoryLimit };
  }

  private record(sessionId: string): UsageRecord {
    let record = this.usage.get(sessionId);
    if (!record) { record = { lastUsedAt: 0 }; this.usage.set(sessionId, record); this.dirty = true; }
    return record;
  }

  private touch(record: UsageRecord, now: number): void {
    if (record.lastUsedAt >= now) return;
    record.lastUsedAt = now;
    this.dirty = true;
  }

  private load(path: string): void {
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as { version?: number; sessions?: Record<string, UsageRecord> };
      if (value.version !== USAGE_FILE_VERSION || !value.sessions || typeof value.sessions !== 'object') return;
      // A time ahead of the clock (it was set back) would hold a CLI, or skip reading its pane, until then.
      const now = Date.now();
      for (const [id, record] of Object.entries(value.sessions)) {
        if (!record || typeof record.lastUsedAt !== 'number') continue;
        const screen = record.screen;
        const valid = screen && typeof screen.digest === 'string' && typeof screen.terminalId === 'string' && typeof screen.checkedAt === 'number';
        this.usage.set(id, { lastUsedAt: Math.min(record.lastUsedAt, now), ...(valid ? { screen: { terminalId: screen.terminalId, digest: screen.digest, checkedAt: Math.min(screen.checkedAt, now) } } : {}) });
      }
    } catch { /* absent or unreadable: every CLI starts unobserved */ }
  }

  private async save(): Promise<void> {
    const path = this.deps.usageFile;
    if (!path || !this.dirty) return;
    this.dirty = false;
    const temp = `${path}.${process.pid}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ version: USAGE_FILE_VERSION, sessions: Object.fromEntries(this.usage) }), { mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      this.dirty = true;
      this.deps.log('saving agent usage failed', { error: error instanceof Error ? error.message : String(error) });
    }
  }
}
