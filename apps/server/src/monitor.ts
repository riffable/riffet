import { cpus, freemem, hostname, loadavg, totalmem, uptime } from 'node:os';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from './errors.js';
import { canTerminateInstance, details, mapProcesses, ProcessControls, snapshot, type ProcessRow } from './process/index.js';
import { appServerCredentialDirs, listWorkbenchAppServers } from './backends/shared/app-server-daemons.js';
import { appServerOwner } from './backends/shared/codex-app-server.js';
import { loopHealth } from './loop-health.js';
import { SERVER_VERSION } from './version.js';
import type { SystemPressureSnapshot } from './memory/pressure-monitor.js';
import type { Store } from './store.js';
import type { TerminalService } from './terminal/index.js';
import type { AgentProcessReport, ClientCacheSample, ClientMetrics, ClientMetricsPlatform, ClientMetricsSample, ServerHealthSummary, ServerResourceSummary, ServiceMonitorSample, ServiceMonitorSnapshot, ServiceProcess, ServiceRouteStat } from '../../../packages/contracts/src/index.js';

const SAMPLE_MS = 10_000;
/** 30 minutes of samples. */
const SERIES_LENGTH = 180;
/** Ten minutes of lightweight samples for cross-server health summaries. */
const SUMMARY_SERIES_LENGTH = 60;
const LATENCIES_KEPT = 1000;
const ROUTE_LATENCIES_KEPT = 100;
const TOP_ROUTES = 8;
const PROCESSES_SHOWN = 200;
const COMMAND_CHARS = 300;
/** Requests the router matched to no route share one key, so probes cannot grow the table. */
const UNMATCHED = '(unmatched)';

/** The most recent latencies; percentiles over them cost a sort of at most `size` numbers. */
class LatencyRing {
  private readonly values: Float64Array;
  private next = 0;
  private filled = 0;
  constructor(size: number) { this.values = new Float64Array(size); }
  push(ms: number) { this.values[this.next] = ms; this.next = (this.next + 1) % this.values.length; this.filled = Math.min(this.filled + 1, this.values.length); }
  p95(): number {
    if (!this.filled) return 0;
    const sorted = this.values.slice(0, this.filled).sort();
    return round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!);
  }
}

interface RouteTally { method: string; route: string; count: number; errors: number; totalMs: number; latencies: LatencyRing }
interface OwnedProcess { row: ProcessRow; info: ServiceProcess }

export interface ServiceMonitorDeps {
  store: Store; terminal: TerminalService; streams: ReadonlySet<unknown>;
  /** Active server memory profile (`full` or `lite`). */
  profile?: 'full' | 'lite';
  /** Resolved two-axis server resource governance summary (`docs/guide/performance.md` §3.9). */
  resources?: ServerResourceSummary;
  /** Live OS memory/CPU pressure observer (`SystemPressureMonitor`). */
  pressure?: () => SystemPressureSnapshot;
  /** The reclaimer's last pass (docs/guide/performance.md §3.10). */
  agentProcesses?: () => AgentProcessReport | undefined;
  /** Server-side registered caches (`ServerCacheRegistry`). */
  caches?: () => ClientCacheSample[];
}

/**
 * The running service's own load for the settings page: request accounting fed by app hooks, a
 * 30-minute ring of 10-second samples, and the process tree it owns, read on demand.
 */
export class ServiceMonitor {
  private readonly controls = new ProcessControls();
  // Only the last visible list, replaced on refresh and cleared on shutdown.
  private processCpu = new Map<number, Pick<ProcessRow, 'start' | 'cpuSeconds' | 'elapsedSec'>>();
  private readonly startedAt = Date.now() - process.uptime() * 1000;
  private total = 0;
  private totalMs = 0;
  private inFlight = 0;
  private readonly byStatus = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };
  private readonly latencies = new LatencyRing(LATENCIES_KEPT);
  private readonly routes = new Map<string, RouteTally>();
  private bucket = { requests: 0, errors: 0, totalMs: 0, since: Date.now() };
  private readonly series: ServiceMonitorSample[] = [];
  private cpuAt = performance.now();
  private cpu = process.cpuUsage();
  private timer: NodeJS.Timeout | undefined;
  /** What clients report about themselves (`POST /api/system/client-metrics`). */
  readonly clients = new ClientMetricsStore();

  constructor(private readonly deps: ServiceMonitorDeps) {}

  get inFlightRequests(): number { return this.inFlight; }

  /** Before the auth hook, so refused requests are counted too. */
  observe(app: FastifyInstance): void {
    app.addHook('onRequest', async (request, reply) => {
      if (longLived(request)) return;
      this.inFlight++;
      // `close` also fires for a client that went away mid-response, which `onResponse` never sees.
      reply.raw.once('close', () => { this.inFlight--; });
    });
    app.addHook('onResponse', async (request, reply) => {
      if (longLived(request)) return;
      const ms = reply.elapsedTime, status = reply.statusCode, error = status >= 500;
      this.total++; this.totalMs += ms; this.latencies.push(ms);
      const statusClass = status >= 500 ? '5xx' : status >= 400 ? '4xx' : status >= 300 ? '3xx' : '2xx';
      this.byStatus[statusClass]++;
      this.bucket.requests++; this.bucket.totalMs += ms; if (error) this.bucket.errors++;
      // The route template, never the URL, so ids do not multiply the keys.
      const route = request.routeOptions.url, method = route ? request.method : '*', key = `${method} ${route ?? UNMATCHED}`;
      let tally = this.routes.get(key);
      if (!tally) this.routes.set(key, tally = { method, route: route ?? UNMATCHED, count: 0, errors: 0, totalMs: 0, latencies: new LatencyRing(ROUTE_LATENCIES_KEPT) });
      tally.count++; tally.totalMs += ms; tally.latencies.push(ms); if (error) tally.errors++;
    });
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sample(), SAMPLE_MS);
    this.timer.unref();
  }

  stop(): void { this.processCpu.clear(); this.controls.close(); clearInterval(this.timer); this.timer = undefined; }

  private sample(): void {
    const at = performance.now(), used = process.cpuUsage(this.cpu);
    const cpuPercent = round((used.user + used.system) / 1000 / Math.max(1, at - this.cpuAt) * 100);
    this.cpuAt = at; this.cpu = process.cpuUsage();
    const memory = process.memoryUsage(), { requests, errors, totalMs } = this.bucket;
    this.series.push({ at: Date.now(), cpuPercent, rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, requests, errors,
      avgMs: requests ? round(totalMs / requests) : 0, loopLagMs: loopHealth().recentLagMs, load1: round(loadavg()[0]!) });
    if (this.series.length > SERIES_LENGTH) this.series.shift();
    this.bucket = { requests: 0, errors: 0, totalMs: 0, since: Date.now() };
  }

  /** Shared core readings used by both the full local snapshot and the link-safe health summary. */
  private coreReadings(now: number) {
    const memory = process.memoryUsage(), cores = cpus();
    // Before the first sample, the share since start-up.
    const last = this.series.at(-1);
    const cpuPercent = last?.cpuPercent ?? (() => { const used = process.cpuUsage(this.cpu); return round((used.user + used.system) / 1000 / Math.max(1, performance.now() - this.cpuAt) * 100); })();
    const counts = this.deps.store.stateCounts();
    const sessions = (...states: string[]) => states.reduce((sum, state) => sum + (counts.sessions[state] ?? 0), 0);
    const terminalsTotal = Object.values(counts.terminals).reduce((sum, n) => sum + n, 0);
    const [load1, load5, load15] = loadavg() as [number, number, number];
    const loop = loopHealth();
    return {
      generatedAt: new Date(now).toISOString(),
      memory,
      cpuPercent,
      host: {
        hostname: hostname(), cpuModel: cores[0]?.model.trim() ?? '', cpuCount: cores.length,
        loadAvg: [round(load1), round(load5), round(load15)] as [number, number, number],
        totalMemBytes: totalmem(), freeMemBytes: freemem(), uptimeSec: Math.round(uptime()),
      },
      eventLoop: loop,
      connections: { eventStreams: this.deps.streams.size, terminalSockets: this.deps.terminal.viewerCount() },
      // A detached terminal still has its tmux session; only an exited one is gone.
      terminals: { total: terminalsTotal, live: terminalsTotal - (counts.terminals.exited ?? 0) },
      // "Running" as the web title counts it: a turn in flight, including its start and cancellation.
      sessions: { total: Object.values(counts.sessions).reduce((sum, n) => sum + n, 0), running: sessions('starting', 'running', 'cancelling'), waiting: sessions('waiting') },
    };
  }

  /** Lightweight read-only summary safe to serve over a server link (no process command lines, clients or routes). */
  summary(): ServerHealthSummary {
    const core = this.coreReadings(Date.now());
    const pressure = this.deps.pressure?.();
    return {
      generatedAt: core.generatedAt,
      process: {
        version: SERVER_VERSION, nodeVersion: process.version, platform: process.platform, arch: process.arch,
        uptimeSec: Math.round(process.uptime()), cpuPercent: core.cpuPercent,
        rssBytes: core.memory.rss, heapUsedBytes: core.memory.heapUsed, heapTotalBytes: core.memory.heapTotal,
        ...(this.deps.profile ? { profile: this.deps.profile } : {}),
      },
      host: core.host,
      ...(pressure ? { pressure } : {}),
      eventLoop: {
        recentLagMs: core.eventLoop.recentLagMs, p99Ms: core.eventLoop.p99Ms,
        utilization: core.eventLoop.utilization, stalls: core.eventLoop.stalls,
      },
      connections: core.connections,
      terminals: core.terminals,
      sessions: core.sessions,
      series: this.series.slice(-SUMMARY_SERIES_LENGTH).map(({ at, cpuPercent, rssBytes, loopLagMs, load1 }) => ({
        at, cpuPercent, rssBytes, loopLagMs, load1,
      })),
    };
  }

  async snapshot(): Promise<ServiceMonitorSnapshot> {
    const now = Date.now();
    const core = this.coreReadings(now);
    const recent = this.series.slice(-6);
    const perMinute = recent.length
      ? Math.round(recent.reduce((sum, sample) => sum + sample.requests, 0) / recent.length * (60_000 / SAMPLE_MS))
      : Math.round(this.bucket.requests * 60_000 / Math.max(1_000, now - this.bucket.since));
    const topRoutes: ServiceRouteStat[] = [...this.routes.values()].sort((a, b) => b.count - a.count).slice(0, TOP_ROUTES)
      .map(tally => ({ method: tally.method, route: tally.route, count: tally.count, errors: tally.errors, avgMs: round(tally.totalMs / tally.count), p95Ms: tally.latencies.p95() }));
    const agentProcesses = this.deps.agentProcesses?.();
    const caches = this.deps.caches?.();
    return {
      generatedAt: core.generatedAt,
      process: {
        pid: process.pid, version: SERVER_VERSION, nodeVersion: process.version, platform: process.platform, arch: process.arch,
        startedAt: new Date(this.startedAt).toISOString(), uptimeSec: Math.round(process.uptime()),
        cpuPercent: core.cpuPercent, rssBytes: core.memory.rss, heapUsedBytes: core.memory.heapUsed, heapTotalBytes: core.memory.heapTotal, externalBytes: core.memory.external,
        ...(this.deps.profile ? { profile: this.deps.profile } : {}),
      },
      host: core.host,
      eventLoop: core.eventLoop,
      requests: { total: this.total, inFlight: this.inFlight, perMinute, avgMs: this.total ? round(this.totalMs / this.total) : 0, p95Ms: this.latencies.p95(),
        byStatus: { ...this.byStatus }, topRoutes },
      connections: core.connections,
      terminals: core.terminals,
      sessions: core.sessions,
      series: [...this.series],
      processes: await this.processes(),
      ...(this.deps.resources ? {
        resources: {
          ...this.deps.resources,
          ...(this.deps.pressure ? { pressure: this.deps.pressure() } : {}),
        },
      } : {}),
      ...(agentProcesses ? { agentProcesses } : {}),
      ...(caches?.length ? { caches } : {}),
      clients: this.clients.list(now),
    };
  }

  /** Re-reads the tree at call time: a pid from the client is only a request, never a permission. */
  async terminate(raw: string, instance?: string): Promise<void> {
    const pid = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(pid) || pid < 1) throw new AppError('INVALID_PID', 'Process id must be a positive integer');
    const owned = await this.ownedProcesses(true);
    if (!owned) throw new AppError('PROCESS_UNVERIFIED', 'Could not verify the process tree', 409);
    const target = owned.get(pid);
    if (!target) throw new AppError('PROCESS_NOT_FOUND', 'This process is not one the service started', 404);
    if (!target.info.canTerminate) throw new AppError('PROCESS_PROTECTED', 'This process cannot be stopped from here', 403);
    if (!instance || !await this.controls.terminate(target.row, instance)) {
      throw new AppError('PROCESS_CHANGED', 'Refresh the process list before stopping this process', 409);
    }
  }

  private async processes(): Promise<ServiceProcess[]> {
    const owned = await this.ownedProcesses();
    if (!owned) return [];
    for (const { row, info } of owned.values()) {
      const previous = this.processCpu.get(row.pid);
      if (previous?.start !== row.start || previous.elapsedSec >= row.elapsedSec || previous.cpuSeconds > row.cpuSeconds) continue;
      info.cpuPercent = round(100 * (row.cpuSeconds - previous.cpuSeconds) / (row.elapsedSec - previous.elapsedSec));
    }
    const rank = { server: 0, mux: 1, agent: 2, child: 3 };
    const visible = [...owned.values()].sort(({ info: a }, { info: b }) => rank[a.kind] - rank[b.kind] || b.cpuPercent - a.cpuPercent)
      .slice(0, PROCESSES_SHOWN);
    this.processCpu = new Map(visible.map(({ row }) => [row.pid, row]));
    return mapProcesses(visible, async ({ row, info }) => {
      const argv = (await details(row, ['argv']))?.argv;
      const instance = info.canTerminate ? await this.controls.pin(row) : undefined;
      return { ...info, command: maskCommand(argv?.join(' ') || row.name), canTerminate: Boolean(instance), ...(instance ? { instance } : {}) };
    });
  }

  /** Use a single sample for daemon discovery, the terminal subtree and the service's children. */
  private async ownedProcesses(requireComplete = false): Promise<Map<number, OwnedProcess> | undefined> {
    const muxPanes = await this.deps.terminal.paneProcesses();
    const table = await snapshot();
    if (!table || (requireComplete && !table.complete)) return undefined;
    const { rows, children } = table;
    const daemons = await listWorkbenchAppServers(appServerCredentialDirs(), table).catch(() => []);
    const panes = new Map<number, string>();
    const owned = new Map<number, OwnedProcess>();
    const muxParents = new Set<number>();
    const daemonTerminals = new Map<number, string>();
    for (const pane of muxPanes.panes) {
      const { pid, daemonPid, terminalId, childStart, daemonStart } = pane;
      const paneRow = rows.get(pid);
      if (childStart && paneRow && paneRow.start !== childStart) continue;
      panes.set(pid, terminalId);
      const daemonRow = daemonPid ? rows.get(daemonPid) : undefined;
      if (daemonStart && daemonRow && daemonRow.start !== daemonStart) continue;
      if (daemonPid && daemonRow && paneRow?.ppid === daemonPid) {
        muxParents.add(daemonPid);
        daemonTerminals.set(daemonPid, terminalId);
      }
    }
    const visit = (root: number, rootKind: ServiceProcess['kind'], session?: Pick<ServiceProcess, 'sessionId' | 'sessionTitle' | 'backendId'>) => {
      const pending: Array<[number, string | undefined]> = [[root, undefined]];
      while (pending.length) {
        const [pid, inheritedTerminal] = pending.pop()!;
        const row = rows.get(pid);
        if (!row || owned.has(pid)) continue;
        const terminalId = panes.get(pid) ?? daemonTerminals.get(pid) ?? inheritedTerminal;
        const kind: ServiceProcess['kind'] = pid === process.pid ? 'server' : muxParents.has(pid) ? 'mux' : panes.has(pid) ? 'agent' : pid === root ? rootKind : 'child';
        const canTerminate = canTerminateInstance && table.complete && pid > 1 && kind !== 'server' && kind !== 'mux' && !row.name.startsWith('riffet-task');
        const info: ServiceProcess = {
          pid, ppid: row.ppid, kind, name: row.name, command: row.name, canTerminate,
          cpuPercent: row.elapsedSec > 0 ? round(row.cpuSeconds / row.elapsedSec * 100) : 0,
          rssBytes: row.rssBytes, elapsedSec: Math.floor(row.elapsedSec),
          ...(terminalId ? this.terminalOf(terminalId) : session ?? {}),
        };
        owned.set(pid, { row, info });
        for (const child of children.get(pid) ?? []) pending.push([child, terminalId]);
      }
    };
    // Daemons first: one this server spawned is still its child, and would otherwise be claimed by the
    // server's tree without the conversation it belongs to.
    if (daemons.length) {
      const owners = new Map<string, Pick<ServiceProcess, 'sessionId' | 'sessionTitle' | 'backendId'>>();
      for (const session of this.deps.store.listSessions()) {
        if (session.nativeRuntime?.address) owners.set(session.nativeRuntime.address, { sessionId: session.id, sessionTitle: session.displayTitle ?? session.title, ...(session.backendId ? { backendId: session.backendId } : {}) });
      }
      // Another workbench instance's daemons are its own business.
      const ownTag = appServerOwner();
      for (const daemon of daemons) {
        const session = daemon.address ? owners.get(daemon.address) : undefined;
        // The group leader (a wrapper) may have exited while the native child still serves.
        if (session || (ownTag && daemon.owner === ownTag)) visit(rows.get(daemon.pgid)?.pgid === daemon.pgid ? daemon.pgid : daemon.pid, 'child', session);
      }
    }
    visit(process.pid, 'server');
    // A `riffet-mux` daemon can outlive the server that started it.
    for (const pane of muxPanes.panes) {
      const { pid, daemonPid, childStart, daemonStart } = pane;
      const paneRow = rows.get(pid);
      if (childStart && paneRow && paneRow.start !== childStart) continue;
      const daemonRow = daemonPid ? rows.get(daemonPid) : undefined;
      if (daemonStart && daemonRow && daemonRow.start !== daemonStart) continue;
      if (daemonPid && muxParents.has(daemonPid) && paneRow?.ppid === daemonPid) {
        if (!owned.has(daemonPid)) visit(daemonPid, 'mux');
        if (!owned.has(pid)) visit(pid, 'agent');
      }
    }
    return owned;
  }

  private terminalOf(terminalId: string): Pick<ServiceProcess, 'terminalId' | 'sessionId' | 'sessionTitle' | 'backendId'> {
    const sessionId = this.deps.store.findTerminal(terminalId)?.sessionId;
    if (!sessionId) return { terminalId };
    try {
      const session = this.deps.store.getSession(sessionId);
      return { terminalId, sessionId, sessionTitle: session.displayTitle ?? session.title, ...(session.backendId ? { backendId: session.backendId } : {}) };
    } catch { return { terminalId, sessionId }; }
  }
}

/** SSE streams and websockets live as long as the page that opened them; they are counted as connections instead. */
function longLived(request: FastifyRequest): boolean {
  return (request as FastifyRequest & { ws?: boolean }).ws === true || /\/(stream|ws)$/.test(request.routeOptions.url ?? '');
}

const SECRET_NAME = 'key|token|secret|passw(?:or)?d|auth|credential|cookie';
const SECRET_FLAG = new RegExp(`(?<![\\w-])(--?[\\w-]*(?:${SECRET_NAME})[\\w-]*)(=|\\s+)(?!-)("[^"]*"|'[^']*'|\\S+)`, 'gi');
const SECRET_ENV = new RegExp(`\\b((?:[A-Za-z_]\\w*)?(?:${SECRET_NAME})\\w*)=("[^"]*"|'[^']*'|\\S+)`, 'gi');
/**
 * A long word outside a path whose dash-separated parts include a 20+ character mix of letters and
 * digits reads as a key or token; UUIDs and model names (short parts) stay readable.
 */
const BLOB = /(?<![\w/.-])[A-Za-z0-9+_-]{20,}={0,2}(?![\w/.+-])/g;
const tokenLike = (part: string) => part.length >= 20 && /\d/.test(part) && /[A-Za-z]/.test(part);

/** Argument values that look like credentials are replaced before the command line leaves the server. */
function maskCommand(command: string): string {
  const masked = command
    .replace(SECRET_FLAG, (_all, flag: string, separator: string) => `${flag}${separator}***`)
    .replace(SECRET_ENV, (_all, name: string) => `${name}=***`)
    .replace(BLOB, blob => blob.split(/[-_]/).some(tokenLike) ? '***' : blob);
  return masked.length > COMMAND_CHARS ? `${masked.slice(0, COMMAND_CHARS - 1)}…` : masked;
}

const round = (value: number) => Math.round(value * 10) / 10;

/** Six hours at the clients' five-minute cadence (docs/guide/performance.md §4). */
const CLIENT_KEPT_MS = 6 * 60 * 60_000;
const CLIENT_SERIES_LENGTH = 80;
const MAX_CLIENTS = 32;
const MAX_CACHES = 32;
/** A client may not report more often than this; a faster one is answered and dropped. */
const MIN_INTERVAL_MS = 30_000;
const PLATFORMS: readonly ClientMetricsPlatform[] = ['mac', 'windows', 'web', 'ios', 'android'];

interface Entry extends Omit<ClientMetrics, 'series'> { series: Omit<ClientMetricsSample, 'caches'>[]; seenAt: number }

const bytes = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(Math.min(value, 2 ** 50)) : undefined;
const text = (value: unknown, max: number) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
const defined = <T extends object>(value: T) => Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;

function cache(value: unknown): ClientCacheSample | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const item = value as Record<string, unknown>, name = text(item.name, 64);
  return name ? defined({ name, bytes: bytes(item.bytes), limitBytes: bytes(item.limitBytes), count: bytes(item.count) }) : undefined;
}

/**
 * The figures clients report about themselves, held in memory only: a client's newest sample and a
 * bounded series, dropped six hours after it last reported. Numbers and cache names only.
 */
export class ClientMetricsStore {
  private readonly entries = new Map<string, Entry>();

  /** `credential` is the paired device id, or `cookie` for a browser signed in with the access token. */
  record(credential: string, body: unknown, name?: string, now = Date.now()): void {
    if (!body || typeof body !== 'object') throw new AppError('INVALID_METRICS', 'Metrics must be an object', 400);
    const report = body as Record<string, unknown>;
    const clientId = text(report.clientId, 64), platform = report.platform as ClientMetricsPlatform;
    if (!clientId || !PLATFORMS.includes(platform)) throw new AppError('INVALID_METRICS', 'Metrics need a clientId and a platform', 400);
    const raw = report.sample && typeof report.sample === 'object' ? report.sample as Record<string, unknown> : {};
    const caches = Array.isArray(raw.caches) ? raw.caches.slice(0, MAX_CACHES).map(cache).filter((item) => item !== undefined) : undefined;
    const sample: ClientMetricsSample = defined({
      at: now, footprintBytes: bytes(raw.footprintBytes), managedHeapBytes: bytes(raw.managedHeapBytes),
      streams: bytes(raw.streams), hitches: bytes(raw.hitches), caches,
    });
    const key = `${credential}:${clientId}`;
    const entry = this.entries.get(key);
    if (entry && now - entry.latest.at < MIN_INTERVAL_MS) return;
    const { caches: _caches, ...point } = sample;
    const next: Entry = entry ?? { key, platform, latest: sample, series: [], seenAt: now };
    next.platform = platform;
    next.latest = sample;
    next.seenAt = now;
    const version = text(report.appVersion, 40);
    if (version) next.appVersion = version;
    if (name) next.name = name.slice(0, 80);
    if (sample.footprintBytes !== undefined) next.peakFootprintBytes = Math.max(next.peakFootprintBytes ?? 0, sample.footprintBytes);
    next.series.push(point);
    while (next.series.length > CLIENT_SERIES_LENGTH || (next.series[0] && now - next.series[0].at > CLIENT_KEPT_MS)) next.series.shift();
    this.entries.delete(key);
    this.entries.set(key, next);
    this.prune(now);
  }

  /** Most recent first. */
  list(now = Date.now()): ClientMetrics[] {
    this.prune(now);
    return [...this.entries.values()].reverse().map(({ seenAt: _seen, ...entry }) => ({ ...entry, series: [...entry.series] }));
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) if (now - entry.seenAt > CLIENT_KEPT_MS) this.entries.delete(key);
    // Insertion order is report order: the first entries are the longest silent.
    while (this.entries.size > MAX_CLIENTS) this.entries.delete(this.entries.keys().next().value!);
  }
}
