import { describe, expect, it, vi } from 'vitest';
import { SERVER_PROFILE_AUTO_RAM_BYTES } from '../../../../packages/contracts/src/index.js';
import { ServerCacheRegistry } from './cache-registry.js';
import { parsePsiAvg10, SystemPressureMonitor } from './pressure-monitor.js';
import { isServerProfileInput, parseIdleExitMs, resolveServerProfile } from './profile.js';
import {
  backgroundWorkers,
  classifyHostTier,
  resolveServerResourcePolicy,
  toResourcePolicySummary,
} from './resource-policy.js';

describe('server memory profile and idle-exit parsing', () => {
  it('resolves explicit and auto profiles based on host RAM threshold', () => {
    expect(isServerProfileInput('full')).toBe(true);
    expect(isServerProfileInput('lite')).toBe(true);
    expect(isServerProfileInput('auto')).toBe(true);
    expect(isServerProfileInput('tiny')).toBe(false);

    expect(resolveServerProfile('full', 512 * 1024 * 1024)).toBe('full');
    expect(resolveServerProfile('lite', 64 * 1024 * 1024 * 1024)).toBe('lite');
    expect(resolveServerProfile('auto', SERVER_PROFILE_AUTO_RAM_BYTES)).toBe('lite');
    expect(resolveServerProfile('auto', SERVER_PROFILE_AUTO_RAM_BYTES + 1)).toBe('full');
  });

  it('parses human duration strings for --idle-exit and rejects invalid ones', () => {
    expect(parseIdleExitMs(undefined)).toBeUndefined();
    expect(parseIdleExitMs('')).toBeUndefined();
    expect(parseIdleExitMs('0')).toBe(0);
    expect(parseIdleExitMs('off')).toBe(0);
    expect(parseIdleExitMs('30s')).toBe(30_000);
    expect(parseIdleExitMs('15m')).toBe(900_000);
    expect(parseIdleExitMs('2h')).toBe(7_200_000);
    expect(parseIdleExitMs('1d')).toBe(86_400_000);
    expect(() => parseIdleExitMs('5s')).toThrow('--idle-exit');
    expect(() => parseIdleExitMs('-5m')).toThrow('--idle-exit');
    expect(() => parseIdleExitMs('abc')).toThrow('--idle-exit');
  });
});

describe('ServerCacheRegistry', () => {
  it('reports cache stats and auto-trims once per idle window or under pressure', () => {
    vi.useFakeTimers();
    try {
      const registry = new ServerCacheRegistry();
      let items = 10;
      const trim = vi.fn(() => { items = 0; });
      registry.register({ name: 'test-cache', stats: () => ({ count: items, maxEntries: 50 }), trim });

      expect(registry.report()).toEqual([{ name: 'test-cache', count: 10, maxEntries: 50 }]);

      let busy = true;
      let pressure: 'normal' | 'warning' | 'critical' = 'normal';
      let managed = 100 * 1024 * 1024;
      const stop = registry.startAutoTrim({
        isBusy: () => busy,
        idleMs: 10_000,
        checkIntervalMs: 5_000,
        pressureCooldownMs: 5_000,
        pressure: () => pressure,
        managedSoftLimitBytes: 256 * 1024 * 1024,
        managedBytes: () => managed,
      });

      // Busy & below managed limit -> never trims.
      vi.advanceTimersByTime(30_000);
      expect(trim).not.toHaveBeenCalled();

      // Idle for >= idleMs -> trims once, not repeatedly while staying idle.
      busy = false;
      vi.advanceTimersByTime(15_000);
      expect(trim).toHaveBeenCalledTimes(1);
      expect(trim).toHaveBeenLastCalledWith('idle');
      expect(registry.report()[0]?.count).toBe(0);

      vi.advanceTimersByTime(30_000);
      expect(trim).toHaveBeenCalledTimes(1);

      // Become busy then idle again -> trims again on next idle window.
      busy = true;
      items = 5;
      vi.advanceTimersByTime(5_000);
      busy = false;
      vi.advanceTimersByTime(15_000);
      expect(trim).toHaveBeenCalledTimes(2);

      // Under OS memory pressure -> trims even when busy.
      busy = true;
      items = 8;
      pressure = 'warning';
      vi.advanceTimersByTime(5_000);
      expect(trim).toHaveBeenCalledTimes(3);
      expect(trim).toHaveBeenLastCalledWith('pressure');

      // Managed heap + external exceeding soft limit -> trims even when OS pressure is normal.
      pressure = 'normal';
      managed = 300 * 1024 * 1024;
      vi.advanceTimersByTime(5_000);
      expect(trim).toHaveBeenCalledTimes(4);
      expect(trim).toHaveBeenLastCalledWith('pressure');

      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

describe('ServerResourcePolicy (two-axis HostTier x ServerProfile)', () => {
  it('classifies host tiers from CPU count and effective RAM and reserves foreground cores', () => {
    expect(classifyHostTier({ cpuCount: 2, effectiveMemBytes: 8 * GIB })).toBe('constrained');
    expect(classifyHostTier({ cpuCount: 2, effectiveMemBytes: 32 * GIB })).toBe('constrained');
    expect(classifyHostTier({ cpuCount: 8, effectiveMemBytes: 8 * GIB })).toBe('constrained');
    expect(classifyHostTier({ cpuCount: 4, effectiveMemBytes: 16 * GIB })).toBe('standard');
    expect(classifyHostTier({ cpuCount: 8, effectiveMemBytes: 16 * GIB })).toBe('standard');
    expect(classifyHostTier({ cpuCount: 8, effectiveMemBytes: 32 * GIB })).toBe('ample');

    expect(backgroundWorkers(1, 'full', 8)).toBe(1);
    expect(backgroundWorkers(2, 'full', 8)).toBe(1);
    expect(backgroundWorkers(4, 'full', 8)).toBe(2);
    expect(backgroundWorkers(8, 'full', 8)).toBe(4);
    expect(backgroundWorkers(16, 'full', 8)).toBe(8);
    expect(backgroundWorkers(16, 'lite', 8)).toBe(1);
  });

  it('derives constrained full-profile budgets for a 2-CPU 8 GiB machine without disabling full mode', () => {
    const policy = resolveServerResourcePolicy({
      profile: 'full',
      capacity: { cpuCount: 2, totalMemBytes: 8 * GIB, effectiveMemBytes: 8 * GIB },
      env: {},
    });

    expect(policy.profile).toBe('full');
    expect(policy.tier).toBe('constrained');
    expect(policy.index.threads).toBe(1);
    expect(policy.index.maxWorkspaces).toBe(2);
    expect(policy.index.workspaceIdleMs).toBe(3 * 60_000);
    expect(policy.index.daemonIdleExitMs).toBe(5 * 60_000);
    expect(policy.index.maxWatches).toBe(16_384);
    expect(policy.changes.objectSyncWorkers).toBe(1);
    expect(policy.changes.maxWatches).toBe(4);
    expect(policy.legacySymbols.workers).toBe(1);
    expect(policy.preview.maxConcurrent).toBe(1);
    expect(policy.preview.workerHeapMb).toBe(256);
    expect(policy.mux.scrollbackBytesAgent).toBe(4 * MIB);
    expect(policy.agents.defaultMemoryBytes).toBe(Math.floor((8 * 1024 * 35) / 100) * MIB);
    expect(policy.agents.defaultIdleMinutes).toBe(120);
  });

  it('clamps ceilings further under lite profile and respects cgroup effective RAM', () => {
    const policy = resolveServerResourcePolicy({
      profile: 'lite',
      capacity: {
        cpuCount: 8,
        totalMemBytes: 32 * GIB,
        effectiveMemBytes: 2 * GIB,
        cgroupMemLimitBytes: 2 * GIB,
      },
      env: {},
    });

    expect(policy.tier).toBe('constrained');
    expect(policy.index.threads).toBe(1);
    expect(policy.index.maxWorkspaces).toBe(1);
    expect(policy.index.workspaceIdleMs).toBe(2 * 60_000);
    expect(policy.index.daemonIdleExitMs).toBe(3 * 60_000);
    expect(policy.index.maxWatches).toBe(8_192);
    expect(policy.changes.maxWatches).toBe(2);
    expect(policy.changes.captureBytes).toBe(64 * MIB);
    expect(policy.mux.scrollbackBytesAgent).toBe(2 * MIB);
    expect(policy.agents.defaultMemoryBytes).toBe(Math.floor((2 * 1024 * 35) / 100) * MIB);
    expect(policy.agents.defaultIdleMinutes).toBe(60);

    const summary = toResourcePolicySummary(policy);
    expect(summary.host.cgroupMemLimitBytes).toBe(2 * GIB);
    expect(summary.limits.indexThreads).toBe(1);
    expect(summary.limits.changesMaxWatches).toBe(2);
  });

  it('preserves full ample ceilings on 12-CPU 32 GiB hosts and supports validated env overrides', () => {
    const ample = resolveServerResourcePolicy({
      profile: 'full',
      capacity: { cpuCount: 12, totalMemBytes: 32 * GIB, effectiveMemBytes: 32 * GIB },
      env: {},
    });
    expect(ample.tier).toBe('ample');
    expect(ample.index.threads).toBe(6);
    expect(ample.index.maxWorkspaces).toBe(4);
    expect(ample.changes.objectSyncWorkers).toBe(4);
    expect(ample.agents.defaultMemoryBytes).toBe(4 * GIB);
    expect(ample.agents.defaultIdleMinutes).toBe(360);

    const overridden = resolveServerResourcePolicy({
      profile: 'full',
      capacity: { cpuCount: 12, totalMemBytes: 32 * GIB, effectiveMemBytes: 32 * GIB },
      env: {
        RIFFET_HOST_TIER: 'constrained',
        RIFFET_INDEX_THREADS: '3',
        RIFFET_AGENT_MEMORY_MB: '1536',
      },
    });
    expect(overridden.tier).toBe('constrained');
    expect(overridden.index.threads).toBe(3);
    expect(overridden.agents.defaultMemoryBytes).toBe(1536 * MIB);

    const invalidEnv = resolveServerResourcePolicy({
      profile: 'full',
      capacity: { cpuCount: 12, totalMemBytes: 32 * GIB, effectiveMemBytes: 32 * GIB },
      env: {
        RIFFET_HOST_TIER: 'unknown',
        RIFFET_INDEX_THREADS: '999',
        RIFFET_AGENT_MEMORY_MB: 'abc',
      },
    });
    expect(invalidEnv.tier).toBe('ample');
    expect(invalidEnv.index.threads).toBe(6);
    expect(invalidEnv.agents.defaultMemoryBytes).toBe(4 * GIB);
  });
});

describe('SystemPressureMonitor (reactive PSI trim, reclaim wake, and CPU backoff)', () => {
  it('parses Linux PSI avg10 lines accurately', () => {
    const sample = 'some avg10=28.50 avg60=12.00 avg300=4.20 total=12345\nfull avg10=6.25 avg60=1.00 avg300=0.10 total=999\n';
    expect(parsePsiAvg10(sample, 'some')).toBe(28.5);
    expect(parsePsiAvg10(sample, 'full')).toBe(6.25);
    expect(parsePsiAvg10('', 'some')).toBe(0);
  });

  it('triggers cooldown-gated memory trim & reclaim wake and toggles CPU pressure transitions', async () => {
    let mem: 'normal' | 'warning' | 'critical' = 'normal';
    let cpu: 'normal' | 'warning' | 'critical' = 'normal';
    let clock = 100_000;
    const trims: string[] = [];
    const reclaims: string[] = [];
    const cpuChanges: string[] = [];

    const mon = new SystemPressureMonitor({
      trimCooldownMs: 30_000,
      reclaimCooldownMs: 60_000,
      probeMemory: async () => mem,
      probeCpu: async () => cpu,
      onMemoryTrim: level => trims.push(level),
      onMemoryReclaim: level => reclaims.push(level),
      onCpuPressureChange: level => cpuChanges.push(level),
      now: () => clock,
    });

    expect(await mon.poll()).toEqual({ memory: 'normal', cpu: 'normal' });
    expect(trims).toEqual([]);
    expect(reclaims).toEqual([]);
    expect(cpuChanges).toEqual([]);

    // Rising memory + CPU pressure fires immediately.
    mem = 'warning';
    cpu = 'warning';
    expect(await mon.poll()).toEqual({ memory: 'warning', cpu: 'warning' });
    expect(trims).toEqual(['warning']);
    expect(reclaims).toEqual(['warning']);
    expect(cpuChanges).toEqual(['warning']);
    expect(mon.isCpuPressured()).toBe(true);

    // Within cooldowns -> suppressed.
    clock += 15_000;
    await mon.poll();
    expect(trims).toEqual(['warning']);
    expect(reclaims).toEqual(['warning']);
    expect(cpuChanges).toEqual(['warning']);

    // Past trim cooldown (30s) but still inside reclaim cooldown (60s) -> trims again, reclaim still cooled down.
    clock += 20_000;
    mem = 'critical';
    await mon.poll();
    expect(trims).toEqual(['warning', 'critical']);
    expect(reclaims).toEqual(['warning']);

    // Past reclaim cooldown -> wakes reclaimer; CPU returning to normal fires transition.
    clock += 30_000;
    cpu = 'normal';
    await mon.poll();
    expect(trims).toEqual(['warning', 'critical', 'critical']);
    expect(reclaims).toEqual(['warning', 'critical']);
    expect(cpuChanges).toEqual(['warning', 'normal']);
    expect(mon.isCpuPressured()).toBe(false);
  });
});
