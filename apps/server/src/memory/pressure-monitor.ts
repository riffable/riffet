import { readFile } from 'node:fs/promises';
import { SERVER_RESOURCE_BUDGET } from '../../../../packages/contracts/src/budgets.js';

export type PressureLevel = 'normal' | 'warning' | 'critical';

export interface SystemPressureSnapshot {
  memory: PressureLevel;
  cpu: PressureLevel;
}

export interface SystemPressureMonitorOptions {
  /** Override poll interval (ms); defaults to `SERVER_RESOURCE_BUDGET.pressurePollMs`. */
  pollMs?: number;
  /** Cooldown between reactive cache pressure trims (ms). */
  trimCooldownMs?: number;
  /** Cooldown between reactive AgentReclaimer wake-ups (ms). */
  reclaimCooldownMs?: number;
  /** Override memory pressure probe (e.g., `memoryPressure` from `native/agent-processes.ts` or test stub). */
  probeMemory?: () => Promise<PressureLevel>;
  /** Override CPU pressure probe (defaults to Linux `/proc/pressure/cpu`). */
  probeCpu?: () => Promise<PressureLevel>;
  /** Called immediately when memory pressure rises to `warning` or `critical`, respecting `trimCooldownMs`. */
  onMemoryTrim?: (level: PressureLevel) => void;
  /** Called immediately when memory pressure rises to `warning` or `critical`, respecting `reclaimCooldownMs`. */
  onMemoryReclaim?: (level: PressureLevel) => void;
  /** Called whenever CPU pressure changes (`warning`/`critical` vs `normal`), e.g. to gate background backfill. */
  onCpuPressureChange?: (level: PressureLevel) => void;
  /** Monotonic/wall clock source for deterministic tests. */
  now?: () => number;
}

/** Parses Linux PSI `some avg10=<n>` / `full avg10=<n>` text. */
export function parsePsiAvg10(text: string, kind: 'some' | 'full'): number {
  const match = new RegExp(`^${kind}\\s+avg10=([\\d.]+)`, 'm').exec(text);
  const value = match ? Number(match[1]) : 0;
  return Number.isFinite(value) ? value : 0;
}

/** Reads Linux `/proc/pressure/cpu` (`some avg10`) and maps it onto `normal` / `warning` / `critical`. */
export async function linuxCpuPressure(readText: () => Promise<string> = () => readFile('/proc/pressure/cpu', 'utf8')): Promise<PressureLevel> {
  if (process.platform !== 'linux') return 'normal';
  const text = await readText().catch(() => '');
  if (!text) return 'normal';
  const some = parsePsiAvg10(text, 'some');
  if (some >= SERVER_RESOURCE_BUDGET.cpuPressureCriticalPercent) return 'critical';
  if (some >= SERVER_RESOURCE_BUDGET.cpuPressureWarnPercent) return 'warning';
  return 'normal';
}

/**
 * Lightweight 10-second host pressure observer (Linux PSI memory/CPU + macOS memory pressure).
 * Closes the up-to-5-minute blind spot between `AgentReclaimer` passes by triggering immediate
 * cooldown-gated cache trims, agent reclamation wake-ups, and background-work CPU backoff.
 */
export class SystemPressureMonitor {
  private readonly pollMs: number;
  private readonly trimCooldownMs: number;
  private readonly reclaimCooldownMs: number;
  private readonly probeMemory: () => Promise<PressureLevel>;
  private readonly probeCpu: () => Promise<PressureLevel>;
  private readonly now: () => number;

  private latest: SystemPressureSnapshot = { memory: 'normal', cpu: 'normal' };
  private lastTrimAt = -Infinity;
  private lastReclaimAt = -Infinity;
  private timer?: NodeJS.Timeout;
  private polling = false;
  private stopped = false;

  constructor(private readonly options: SystemPressureMonitorOptions = {}) {
    this.pollMs = Math.max(100, options.pollMs ?? SERVER_RESOURCE_BUDGET.pressurePollMs);
    this.trimCooldownMs = Math.max(0, options.trimCooldownMs ?? SERVER_RESOURCE_BUDGET.pressureTrimCooldownMs);
    this.reclaimCooldownMs = Math.max(0, options.reclaimCooldownMs ?? SERVER_RESOURCE_BUDGET.pressureReclaimCooldownMs);
    this.probeMemory = options.probeMemory ?? (async () => 'normal');
    this.probeCpu = options.probeCpu ?? (() => linuxCpuPressure());
    this.now = options.now ?? (() => Date.now());
  }

  snapshot(): SystemPressureSnapshot {
    return { ...this.latest };
  }

  isCpuPressured(): boolean {
    return this.latest.cpu !== 'normal';
  }

  start(): () => void {
    if (this.timer) return () => this.stop();
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.poll();
    }, this.pollMs);
    this.timer.unref?.();
    return () => this.stop();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.latest.cpu !== 'normal') {
      this.latest = { ...this.latest, cpu: 'normal' };
      this.options.onCpuPressureChange?.('normal');
    }
  }

  /** Runs one pressure sample and dispatches cooldown-gated reactive callbacks. */
  async poll(): Promise<SystemPressureSnapshot> {
    if (this.polling || this.stopped) return this.snapshot();
    this.polling = true;
    try {
      const [memory, cpu] = await Promise.all([
        this.probeMemory().catch((): PressureLevel => 'normal'),
        this.probeCpu().catch((): PressureLevel => 'normal'),
      ]);
      if (this.stopped) return this.snapshot();
      const prevCpu = this.latest.cpu;
      this.latest = { memory, cpu };

      if (cpu !== prevCpu) {
        this.options.onCpuPressureChange?.(cpu);
      }

      if (memory !== 'normal') {
        const current = this.now();
        if (current - this.lastTrimAt >= this.trimCooldownMs) {
          this.lastTrimAt = current;
          try { this.options.onMemoryTrim?.(memory); } catch { /* reactive trim must never break monitor */ }
        }
        if (current - this.lastReclaimAt >= this.reclaimCooldownMs) {
          this.lastReclaimAt = current;
          try { this.options.onMemoryReclaim?.(memory); } catch { /* reactive reclaim must never break monitor */ }
        }
      }
      return this.snapshot();
    } finally {
      this.polling = false;
    }
  }
}
