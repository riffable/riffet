import { readFileSync } from 'node:fs';
import os from 'node:os';
import {
  AGENT_PROCESS_BUDGET,
  CHANGES_BUDGET,
  CODE_INDEX_BUDGET,
  SERVER_RESOURCE_BUDGET,
} from '../../../../packages/contracts/src/budgets.js';
import type { ServerHostTier, ServerResourceSummary } from '../../../../packages/contracts/src/service-monitor.js';
import { serverProfileBudget, type ServerProfile, type ServerProfileBudget } from './profile.js';

export type HostTier = ServerHostTier;

export interface HostCapacity {
  cpuCount: number;
  totalMemBytes: number;
  effectiveMemBytes: number;
  cgroupMemLimitBytes?: number;
}

export interface ServerResourcePolicy {
  profile: ServerProfile;
  tier: HostTier;
  host: HostCapacity;
  server: ServerProfileBudget;
  index: {
    threads: number;
    maxWorkspaces: number;
    workspaceIdleMs: number;
    daemonIdleExitMs: number;
    maxWatches: number;
    maxCachedProjects: number;
  };
  legacySymbols: {
    workers: number;
    openIndexes: number;
    idleCloseMs: number;
  };
  changes: {
    objectSyncWorkers: number;
    idleExitMs: number;
    maxWatches: number;
    maxClients: number;
    maxPending: number;
    captureBytes: number;
    replayBytes: number;
  };
  mux: {
    scrollbackBytesAgent: number;
    scrollbackBytesShell: number;
    scrollbackLinesAgent: number;
    scrollbackLinesShell: number;
    deadRetentionMs: number;
  };
  preview: {
    maxConcurrent: number;
    workerHeapMb: number;
    cacheEntries: number;
    cacheBytes: number;
  };
  agents: {
    callConcurrency: number;
    defaultMemoryBytes: number;
    defaultIdleMinutes: number;
  };
}

const MIB = 1024 * 1024;
const CGROUP_MEMORY_FILES = ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes'] as const;

function readLinuxCgroupMemoryLimit(totalMemBytes: number): number | undefined {
  if (process.platform !== 'linux') return undefined;
  for (const path of CGROUP_MEMORY_FILES) {
    try {
      const raw = readFileSync(path, 'utf8').trim();
      if (!raw || raw === 'max') continue;
      if (!/^\d+$/.test(raw)) continue;
      const bytes = Number(raw);
      if (Number.isSafeInteger(bytes) && bytes > 0 && bytes < totalMemBytes) return bytes;
    } catch {
      /* cgroup file absent or unreadable */
    }
  }
  return undefined;
}

/** Probes logical CPU count (cgroup quota aware on Node 22+) and effective RAM (host RAM clamped by Linux cgroup). */
export function probeHostCapacity(): HostCapacity {
  const cpuCount = Math.max(1, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length);
  const totalMemBytes = Math.max(1, os.totalmem());
  const cgroupMemLimitBytes = readLinuxCgroupMemoryLimit(totalMemBytes);
  return {
    cpuCount,
    totalMemBytes,
    effectiveMemBytes: cgroupMemLimitBytes ?? totalMemBytes,
    ...(cgroupMemLimitBytes !== undefined ? { cgroupMemLimitBytes } : {}),
  };
}

export function isHostTier(value: string | undefined): value is HostTier {
  return value === 'constrained' || value === 'standard' || value === 'ample';
}

/** Classifies host hardware into `constrained`, `standard`, or `ample` using `SERVER_RESOURCE_BUDGET` thresholds. */
export function classifyHostTier(capacity: Pick<HostCapacity, 'cpuCount' | 'effectiveMemBytes'>): HostTier {
  if (
    capacity.cpuCount <= SERVER_RESOURCE_BUDGET.constrainedMaxCpus
    || capacity.effectiveMemBytes <= SERVER_RESOURCE_BUDGET.constrainedMaxRamBytes
  ) {
    return 'constrained';
  }
  if (
    capacity.cpuCount <= SERVER_RESOURCE_BUDGET.standardMaxCpus
    || capacity.effectiveMemBytes <= SERVER_RESOURCE_BUDGET.standardMaxRamBytes
  ) {
    return 'standard';
  }
  return 'ample';
}

/** Reserves at least one core on `<= 2`-CPU hosts and scales background parallelism conservatively on larger machines. */
export function backgroundWorkers(cpuCount: number, profile: ServerProfile, maxWorkers: number): number {
  const cap = Math.max(1, Math.floor(maxWorkers));
  if (profile === 'lite' || cpuCount <= 2) return 1;
  return Math.min(cap, Math.max(1, Math.floor(cpuCount / 2)));
}

function parsePositiveInt(raw: string | undefined, min: number, max: number): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return undefined;
  return parsed;
}

function pickLimit(tierValue: number, liteValue: number, profile: ServerProfile): number {
  return profile === 'lite' ? Math.min(tierValue, liteValue) : tierValue;
}

/**
 * Resolves the unified server resource policy by composing host hardware capacity (`HostTier`) with
 * the deployment profile (`full` vs `lite`) and optional ops/test environment overrides.
 */
export function resolveServerResourcePolicy(options: {
  profile?: ServerProfile;
  capacity?: HostCapacity;
  env?: NodeJS.ProcessEnv;
} = {}): ServerResourcePolicy {
  const profile: ServerProfile = options.profile ?? 'full';
  const env = options.env ?? process.env;
  const rawCapacity = options.capacity ?? probeHostCapacity();
  const host: HostCapacity = {
    cpuCount: Math.max(1, Math.floor(rawCapacity.cpuCount)),
    totalMemBytes: Math.max(1, Math.floor(rawCapacity.totalMemBytes)),
    effectiveMemBytes: Math.max(1, Math.floor(rawCapacity.effectiveMemBytes)),
    ...(rawCapacity.cgroupMemLimitBytes !== undefined ? { cgroupMemLimitBytes: Math.floor(rawCapacity.cgroupMemLimitBytes) } : {}),
  };

  const envTier = env.RIFFET_HOST_TIER?.trim().toLowerCase();
  const tier: HostTier = isHostTier(envTier) ? envTier : classifyHostTier(host);
  const tierLimits = SERVER_RESOURCE_BUDGET[tier];
  const liteLimits = SERVER_RESOURCE_BUDGET.lite;

  const envIndexThreads = parsePositiveInt(env.RIFFET_INDEX_THREADS, 1, 64);
  const indexThreads = envIndexThreads ?? backgroundWorkers(host.cpuCount, profile, SERVER_RESOURCE_BUDGET.indexThreadsMax);

  const sharePercent = SERVER_RESOURCE_BUDGET.agentMemorySharePercent[tier];
  const maxAgentBytes = profile === 'lite'
    ? SERVER_RESOURCE_BUDGET.agentMemoryLiteMaxBytes
    : AGENT_PROCESS_BUDGET.memoryBytes;
  const rawAgentBytes = Math.floor((host.effectiveMemBytes * sharePercent) / 100);
  const clampedAgentBytes = Math.max(SERVER_RESOURCE_BUDGET.agentMemoryMinBytes, Math.min(maxAgentBytes, rawAgentBytes));
  const roundedAgentBytes = Math.max(SERVER_RESOURCE_BUDGET.agentMemoryMinBytes, Math.floor(clampedAgentBytes / MIB) * MIB);
  const envAgentMemoryMb = parsePositiveInt(env.RIFFET_AGENT_MEMORY_MB, 64, 1_048_576);
  const defaultMemoryBytes = envAgentMemoryMb !== undefined ? envAgentMemoryMb * MIB : roundedAgentBytes;

  return {
    profile,
    tier,
    host,
    server: serverProfileBudget(profile),
    index: {
      threads: indexThreads,
      maxWorkspaces: pickLimit(tierLimits.indexMaxWorkspaces, liteLimits.indexMaxWorkspaces, profile),
      workspaceIdleMs: pickLimit(tierLimits.indexWorkspaceIdleMs, liteLimits.indexWorkspaceIdleMs, profile),
      daemonIdleExitMs: pickLimit(tierLimits.indexDaemonIdleExitMs, liteLimits.indexDaemonIdleExitMs, profile),
      maxWatches: pickLimit(tierLimits.indexMaxWatches, liteLimits.indexMaxWatches, profile),
      maxCachedProjects: pickLimit(tierLimits.indexMaxCachedProjects, liteLimits.indexMaxCachedProjects, profile),
    },
    legacySymbols: {
      workers: backgroundWorkers(host.cpuCount, profile, CODE_INDEX_BUDGET.workers),
      openIndexes: pickLimit(tierLimits.legacySymbolsOpenIndexes, liteLimits.legacySymbolsOpenIndexes, profile),
      idleCloseMs: pickLimit(tierLimits.legacySymbolsIdleCloseMs, liteLimits.legacySymbolsIdleCloseMs, profile),
    },
    changes: {
      objectSyncWorkers: backgroundWorkers(host.cpuCount, profile, CHANGES_BUDGET.objectSyncWorkers),
      idleExitMs: pickLimit(tierLimits.changesIdleExitMs, liteLimits.changesIdleExitMs, profile),
      maxWatches: pickLimit(tierLimits.changesMaxWatches, liteLimits.changesMaxWatches, profile),
      maxClients: pickLimit(tierLimits.changesMaxClients, liteLimits.changesMaxClients, profile),
      maxPending: pickLimit(tierLimits.changesMaxPending, liteLimits.changesMaxPending, profile),
      captureBytes: pickLimit(tierLimits.changesCaptureBytes, liteLimits.changesCaptureBytes, profile),
      replayBytes: pickLimit(tierLimits.changesReplayBytes, liteLimits.changesReplayBytes, profile),
    },
    mux: {
      scrollbackBytesAgent: pickLimit(tierLimits.muxScrollbackBytesAgent, liteLimits.muxScrollbackBytesAgent, profile),
      scrollbackBytesShell: pickLimit(tierLimits.muxScrollbackBytesShell, liteLimits.muxScrollbackBytesShell, profile),
      scrollbackLinesAgent: pickLimit(tierLimits.muxScrollbackLinesAgent, liteLimits.muxScrollbackLinesAgent, profile),
      scrollbackLinesShell: pickLimit(tierLimits.muxScrollbackLinesShell, liteLimits.muxScrollbackLinesShell, profile),
      deadRetentionMs: pickLimit(tierLimits.muxDeadRetentionMs, liteLimits.muxDeadRetentionMs, profile),
    },
    preview: {
      maxConcurrent: host.cpuCount <= 2 || profile === 'lite'
        ? 1
        : pickLimit(tierLimits.previewMaxConcurrent, liteLimits.previewMaxConcurrent, profile),
      workerHeapMb: pickLimit(tierLimits.previewWorkerHeapMb, liteLimits.previewWorkerHeapMb, profile),
      cacheEntries: pickLimit(tierLimits.previewCacheEntries, liteLimits.previewCacheEntries, profile),
      cacheBytes: pickLimit(tierLimits.previewCacheBytes, liteLimits.previewCacheBytes, profile),
    },
    agents: {
      callConcurrency: backgroundWorkers(host.cpuCount, profile, Math.floor(rawAgentBytes / SERVER_RESOURCE_BUDGET.callWorkingSetBytes)),
      defaultMemoryBytes,
      defaultIdleMinutes: pickLimit(tierLimits.agentIdleMinutes, liteLimits.agentIdleMinutes, profile),
    },
  };
}

/** Projects a resolved `ServerResourcePolicy` into the wire summary exposed by `GET /api/system/monitor`. */
export function toResourcePolicySummary(policy: ServerResourcePolicy): ServerResourceSummary {
  return {
    profile: policy.profile,
    tier: policy.tier,
    host: {
      cpuCount: policy.host.cpuCount,
      totalMemBytes: policy.host.totalMemBytes,
      effectiveMemBytes: policy.host.effectiveMemBytes,
      ...(policy.host.cgroupMemLimitBytes !== undefined ? { cgroupMemLimitBytes: policy.host.cgroupMemLimitBytes } : {}),
    },
    limits: {
      managedSoftLimitBytes: policy.server.managedSoftLimitBytes,
      indexThreads: policy.index.threads,
      indexMaxWorkspaces: policy.index.maxWorkspaces,
      indexWorkspaceIdleMs: policy.index.workspaceIdleMs,
      indexDaemonIdleExitMs: policy.index.daemonIdleExitMs,
      indexMaxWatches: policy.index.maxWatches,
      changesObjectSyncWorkers: policy.changes.objectSyncWorkers,
      changesMaxWatches: policy.changes.maxWatches,
      changesIdleExitMs: policy.changes.idleExitMs,
      legacySymbolWorkers: policy.legacySymbols.workers,
      previewMaxConcurrent: policy.preview.maxConcurrent,
      previewWorkerHeapMb: policy.preview.workerHeapMb,
      muxScrollbackBytesAgent: policy.mux.scrollbackBytesAgent,
      muxScrollbackBytesShell: policy.mux.scrollbackBytesShell,
      agentDefaultMemoryBytes: policy.agents.defaultMemoryBytes,
      agentDefaultIdleMinutes: policy.agents.defaultIdleMinutes,
    },
  };
}
