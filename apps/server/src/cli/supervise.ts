import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { SERVER_BUDGET } from '../../../../packages/contracts/src/index.js';
import { resolveServerProfile, serverProfileBudget, type ServerProfileInput } from '../memory/profile.js';
import { stampServerOutput } from '../server-log.js';
import { entry, pidExists } from './context.js';
import { argsFor, type LaunchOptions } from './launch.js';

/**
 * Lightweight restart supervisor for environments without launchd or systemd (Docker containers,
 * ephemeral devboxes, or ad-hoc background runs started with `riffet start --supervise`).
 *
 * Semantics mirror systemd's `Restart=on-failure` with `StartLimit*`:
 * - Clean exits (`code === 0`, or after the supervisor receives SIGTERM/SIGINT) stop without restarting.
 * - Crashes restart with exponential backoff (`superviseMinBackoffMs` .. `superviseMaxBackoffMs`).
 * - A child that stays up for `superviseStableMs` resets its backoff and crash window.
 * - Reaching `superviseMaxRestarts` crashes inside `crashLoopWindowMs` trips the circuit breaker and exits 1.
 */
export interface SupervisorState {
  consecutiveCrashes: number;
  crashTimestamps: number[];
}

export type SupervisorDecision =
  | { action: 'exit'; code: number; reason: string; nextState: SupervisorState }
  | { action: 'restart'; delayMs: number; nextState: SupervisorState };

/** Pure state transition for one child exit; shared by the supervisor loop and unit tests. */
export function nextSupervisorDecision(
  state: SupervisorState,
  exit: { code: number | null; signal: NodeJS.Signals | null; uptimeMs: number; stopping: boolean; now: number },
  budget = SERVER_BUDGET,
): SupervisorDecision {
  if (exit.stopping || (exit.code === 0 && !exit.signal)) {
    return { action: 'exit', code: 0, reason: exit.stopping ? 'stopped' : 'clean exit', nextState: { consecutiveCrashes: 0, crashTimestamps: [] } };
  }
  const stable = exit.uptimeMs >= budget.superviseStableMs;
  const consecutive = stable ? 1 : state.consecutiveCrashes + 1;
  const cutoff = exit.now - budget.crashLoopWindowMs;
  const timestamps = [...(stable ? [] : state.crashTimestamps).filter(at => at >= cutoff), exit.now];
  const nextState: SupervisorState = { consecutiveCrashes: consecutive, crashTimestamps: timestamps };
  if (timestamps.length >= budget.superviseMaxRestarts) {
    return {
      action: 'exit',
      code: 1,
      reason: `giving up after ${timestamps.length} crashes in ${Math.round(budget.crashLoopWindowMs / 60_000)}m`,
      nextState,
    };
  }
  const delayMs = Math.min(budget.superviseMaxBackoffMs, budget.superviseMinBackoffMs * (2 ** Math.max(0, consecutive - 1)));
  return { action: 'restart', delayMs, nextState };
}

/** Whether `pid` is still a Riffet supervisor process from this installation (guards against PID reuse). */
export function ownsSupervisorPid(pid: number): boolean {
  if (!pidExists(pid)) return false;
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  return ps.status === 0 && ps.stdout.includes(entry) && /\ssupervise(?:\s|$)/.test(ps.stdout);
}

const STOP_KILL_TIMEOUT_MS = 10_000;

export async function runSupervisor(options: LaunchOptions): Promise<void> {
  stampServerOutput();
  const execArgv = [...process.execArgv];
  const resolvedProfile = resolveServerProfile(options.profile as ServerProfileInput | undefined);
  if (resolvedProfile === 'lite' && !execArgv.some(arg => arg.startsWith('--max-old-space-size'))) {
    execArgv.push(`--max-old-space-size=${serverProfileBudget('lite').v8MaxOldSpaceMb}`);
  }
  const childArgs = [...execArgv, entry, ...argsFor(options)];
  let stopping = false;
  let current: ChildProcess | undefined;
  let cancelSleep: (() => void) | undefined;
  let killTimer: NodeJS.Timeout | undefined;

  const requestStop = (signal: NodeJS.Signals) => {
    if (stopping) {
      try { current?.kill('SIGKILL'); } catch { /* ignore */ }
      process.exit(1);
    }
    stopping = true;
    cancelSleep?.();
    try { current?.kill(signal); } catch { /* child may already be gone */ }
    if (current && !killTimer) {
      killTimer = setTimeout(() => {
        try { current?.kill('SIGKILL'); } catch { /* ignore */ }
        process.exit(1);
      }, STOP_KILL_TIMEOUT_MS);
      killTimer.unref();
    }
  };
  process.on('SIGTERM', () => requestStop('SIGTERM'));
  process.on('SIGINT', () => requestStop('SIGINT'));

  let state: SupervisorState = { consecutiveCrashes: 0, crashTimestamps: [] };
  while (!stopping) {
    const startedAt = Date.now();
    const child = spawn(process.execPath, childArgs, {
      cwd: process.cwd(),
      env: { ...process.env, RIFFET_MANAGED_BY: 'watchdog', RIFFET_SUPERVISOR_PID: String(process.pid) },
      stdio: 'inherit',
    });
    current = child;
    const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once('error', error => {
        console.error('[riffet] supervisor: failed to spawn server:', error instanceof Error ? error.message : String(error));
        resolve({ code: 1, signal: null });
      });
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    current = undefined;
    if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
    const decision = nextSupervisorDecision(state, {
      code: outcome.code,
      signal: outcome.signal,
      uptimeMs: Date.now() - startedAt,
      stopping,
      now: Date.now(),
    });
    state = decision.nextState;
    if (decision.action === 'exit') {
      if (decision.code !== 0) console.error(`[riffet] supervisor: ${decision.reason}; inspect diagnostics/crash-*.json`);
      process.exit(decision.code);
    }
    console.warn(`[riffet] supervisor: server exited (code=${outcome.code ?? 'null'}, signal=${outcome.signal ?? 'none'}); restarting in ${decision.delayMs}ms`);
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => { cancelSleep = undefined; resolve(); }, decision.delayMs);
      cancelSleep = () => { clearTimeout(timer); cancelSleep = undefined; resolve(); };
    });
  }
  process.exit(0);
}
