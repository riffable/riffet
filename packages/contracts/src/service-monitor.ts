import type { NativeBackendId } from './agent-ids.js';

/** One process the service started or hosts: the server itself, `riffet-mux` terminal hosts, and the CLIs in their panes. */
export interface ServiceProcess {
  pid: number; ppid: number;
  /** `server` is this Node process, `mux` a `riffet-mux` terminal host, `agent` a CLI in a pane, `child` anything else under them or a conversation's app-server daemon. */
  kind: 'server' | 'mux' | 'agent' | 'child';
  /** Executable name, e.g. `node`, `riffet-mux`, `claude`. */
  name: string;
  /** The full command line, truncated; arguments that look like secrets are masked. */
  command: string;
  /** Share of one core in percent. */
  cpuPercent: number;
  rssBytes: number;
  elapsedSec: number;
  /** The terminal and Riffet session this pane process belongs to, when known. */
  terminalId?: string; sessionId?: string; sessionTitle?: string; backendId?: NativeBackendId;
  /** Only processes in the service's own tree that are not the server itself may be stopped. */
  canTerminate: boolean;
  /** Short-lived reference to the instance displayed when the user requested a stop. */
  instance?: string;
}
/**
 * What keeps a conversation's CLI running (docs/guide/performance.md §3.10): `turn` an unfinished turn
 * or run, `interaction` a pending permission or question, `background` background work or compaction,
 * `subscribed` an open conversation stream or terminal socket, `terminal-held` a terminal handed to an
 * external terminal program, `launching` started too recently, `unobserved` its pane not yet compared
 * against an earlier capture, `not-resumable` a backend or conversation that cannot resume by its native id.
 */
export type AgentRetention = 'turn' | 'interaction' | 'background' | 'subscribed' | 'terminal-held' | 'launching' | 'unobserved' | 'not-resumable';
/** One conversation's running CLI as the reclaimer's last pass saw it. */
export interface AgentProcessUsage {
  sessionId: string;
  terminalId?: string;
  /** RSS of the CLI's process tree and of its app-server, if any. */
  rssBytes: number;
  lastUsedAt: string;
  /** Empty when nothing retains it. */
  retainedBy: AgentRetention[];
  /** When the idle rule stops it, if nothing retains it by then. Absent while retained or when idle reclaim is off. */
  reclaimAt?: string;
}
/** One `riffet-mux` daemon whose resident memory crossed the warning or critical ceiling. */
export interface MuxDaemonAnomaly {
  pid: number;
  terminalId: string;
  sessionId?: string;
  rssBytes: number;
  vtMemoryUsageBytes?: number;
  stale: boolean;
  severity: 'warning' | 'critical';
}
/** Aggregate health of running `riffet-mux` daemons observed during the reclaimer's last pass. */
export interface MuxDaemonHealthReport {
  count: number;
  totalRssBytes: number;
  staleCount: number;
  anomalous: MuxDaemonAnomaly[];
}
/** The reclaimer's last pass: the limits it applied and every conversation CLI it found running. */
export interface AgentProcessReport {
  checkedAt: string;
  /** The idle threshold in effect, after any memory-pressure reduction; 0 when idle reclaim is off. */
  idleMinutes: number;
  /** 0 when there is no memory limit. */
  memoryLimitBytes: number;
  /** RSS of all `agents` together. */
  memoryBytes: number;
  pressure: 'normal' | 'warning' | 'critical';
  /** Least recently used first. */
  agents: AgentProcessUsage[];
  /** Present when at least one `riffet-mux` daemon is running. */
  muxDaemons?: MuxDaemonHealthReport;
}
/** A 10-second bucket of the service's own load. */
export interface ServiceMonitorSample {
  at: number;
  cpuPercent: number; rssBytes: number; heapUsedBytes: number;
  /** Requests that finished in the bucket, and those of them with a 5xx status. */
  requests: number; errors: number;
  /** Mean latency of the bucket's requests, 0 when there were none. */
  avgMs: number;
  loopLagMs: number; load1: number;
}
export interface ServiceRouteStat { method: string; route: string; count: number; errors: number; avgMs: number; p95Ms: number; }
/** Where a client's figures come from (docs/guide/performance.md §4). */
export type ClientMetricsPlatform = 'mac' | 'windows' | 'web' | 'ios' | 'android';
/** One registered cache: its name in the client's cache registry, what it holds now, and its ceiling. */
export interface ClientCacheSample { name: string; bytes?: number; limitBytes?: number; count?: number }
/** A client's own figures at one moment. `footprintBytes` is the platform's footprint (§2); `hitches` counts main-thread stalls over 100 ms since the previous sample. */
export interface ClientMetricsSample {
  at: number;
  footprintBytes?: number; managedHeapBytes?: number; streams?: number; hitches?: number;
  caches?: ClientCacheSample[];
}
/** `POST /api/system/client-metrics`: one sample. `clientId` tells apart the tabs or apps signed in with one credential. */
export interface ClientMetricsReport {
  clientId: string; platform: ClientMetricsPlatform; appVersion?: string;
  sample: Omit<ClientMetricsSample, 'at'>;
}
/** A client as the monitor shows it: the newest sample with its caches, and the last six hours of the rest. */
export interface ClientMetrics {
  key: string; platform: ClientMetricsPlatform; name?: string; appVersion?: string;
  latest: ClientMetricsSample; peakFootprintBytes?: number;
  /** Oldest first, without `caches`. */
  series: Omit<ClientMetricsSample, 'caches'>[];
}
/** Host hardware capacity tier derived from CPU count and effective RAM (`docs/guide/performance.md` §3.9). */
export type ServerHostTier = 'constrained' | 'standard' | 'ample';
/** Effective server resource governance summary reported by `GET /api/system/monitor`. */
export interface ServerResourceSummary {
  profile: 'full' | 'lite';
  tier: ServerHostTier;
  host: {
    cpuCount: number;
    totalMemBytes: number;
    effectiveMemBytes: number;
    cgroupMemLimitBytes?: number;
  };
  /** Live host pressure observed by `SystemPressureMonitor` (`normal` where unsupported). */
  pressure?: {
    memory: 'normal' | 'warning' | 'critical';
    cpu: 'normal' | 'warning' | 'critical';
  };
  limits: {
    managedSoftLimitBytes: number;
    indexThreads: number;
    indexMaxWorkspaces: number;
    indexWorkspaceIdleMs: number;
    indexDaemonIdleExitMs: number;
    indexMaxWatches: number;
    changesObjectSyncWorkers: number;
    changesMaxWatches: number;
    changesIdleExitMs: number;
    legacySymbolWorkers: number;
    previewMaxConcurrent: number;
    previewWorkerHeapMb: number;
    muxScrollbackBytesAgent: number;
    muxScrollbackBytesShell: number;
    agentDefaultMemoryBytes: number;
    agentDefaultIdleMinutes: number;
  };
}
/** `GET /api/system/monitor`: the running service at a glance, for the settings page. */
export interface ServiceMonitorSnapshot {
  generatedAt: string;
  process: {
    pid: number; version: string; nodeVersion: string; platform: string; arch: string;
    startedAt: string; uptimeSec: number;
    cpuPercent: number; rssBytes: number; heapUsedBytes: number; heapTotalBytes: number; externalBytes: number;
    /** Active server memory profile (`full` hub or `lite` low-footprint node). */
    profile?: 'full' | 'lite';
  };
  host: { hostname: string; cpuModel: string; cpuCount: number; loadAvg: [number, number, number]; totalMemBytes: number; freeMemBytes: number; uptimeSec: number };
  /** Resolved two-axis resource governance policy (`HostTier` × `ServerProfile`). */
  resources?: ServerResourceSummary;
  eventLoop: { p50Ms: number; p99Ms: number; maxMs: number; utilization: number; stalls: number; lastStallAt?: string; recentLagMs: number };
  /** Since the service started. Long-lived streams (SSE, WebSocket) are counted as connections, not requests. */
  requests: {
    total: number; inFlight: number; perMinute: number; avgMs: number; p95Ms: number;
    byStatus: { '2xx': number; '3xx': number; '4xx': number; '5xx': number };
    topRoutes: ServiceRouteStat[];
  };
  connections: { eventStreams: number; terminalSockets: number };
  terminals: { total: number; live: number };
  sessions: { total: number; running: number; waiting: number };
  /** Oldest first, at most the last 30 minutes. */
  series: ServiceMonitorSample[];
  processes: ServiceProcess[];
  /** Absent until the reclaimer's first pass, a couple of minutes after the service starts. */
  agentProcesses?: AgentProcessReport;
  /** Server-side caches registered in `ServerCacheRegistry` (docs/guide/performance.md §3.1). */
  caches?: ClientCacheSample[];
  /** Clients that reported in the last six hours (§4), most recent first. */
  clients?: ClientMetrics[];
}
/** A lightweight 10-second sample returned by `GET /api/system/summary` for cross-server sparklines. */
export interface ServerHealthSample {
  at: number;
  cpuPercent: number;
  rssBytes: number;
  loopLagMs: number;
  load1: number;
}
/**
 * `GET /api/system/summary`: read-only health and workload summary of a server.
 * Safe to forward over a server link (`links/policy.ts`: `serve`), deliberately omitting
 * process command lines, connected clients, route rankings and cache internals.
 */
export interface ServerHealthSummary {
  generatedAt: string;
  process: {
    version: string;
    nodeVersion: string;
    platform: string;
    arch: string;
    uptimeSec: number;
    cpuPercent: number;
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
    profile?: 'full' | 'lite';
  };
  host: {
    hostname: string;
    cpuModel: string;
    cpuCount: number;
    loadAvg: [number, number, number];
    totalMemBytes: number;
    freeMemBytes: number;
    uptimeSec: number;
  };
  pressure?: {
    memory: 'normal' | 'warning' | 'critical';
    cpu: 'normal' | 'warning' | 'critical';
  };
  eventLoop: {
    recentLagMs: number;
    p99Ms: number;
    utilization: number;
    stalls: number;
  };
  connections: { eventStreams: number; terminalSockets: number };
  terminals: { total: number; live: number };
  sessions: { total: number; running: number; waiting: number };
  /** Oldest first, at most the last 10 minutes. */
  series: ServerHealthSample[];
}
