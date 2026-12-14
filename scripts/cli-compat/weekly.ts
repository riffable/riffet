import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readCompatSignals, type CompatSignalRow } from '../../apps/server/src/compat-signals.js';
import { summarizeSurfaceDriftSamples, type SurfaceDriftGroup } from '../../apps/server/src/surface-drift.js';
import { getBackendCompatSpec } from './backends/index.js';
import { checkUpstreamVersions, formatUpstreamTable, UPSTREAM_CHANNELS, UPSTREAM_EXIT_AHEAD, upstreamExitCode, type UpstreamCheckResult } from './upstream.js';
import type { BuiltinCliBackendId } from './manifest.js';

/**
 * The local half of the compatibility loop (docs/guide/cli-compat.md §5.2): what CI cannot see is the CLI
 * installed on this machine and the signals this server counted. Only the latest report is kept, under the
 * state directory, never in the repository.
 */
export interface WeeklyRun {
  backendId: BuiltinCliBackendId;
  version: string;
  /** `skipped` when the backend has no offline suite yet (tier C) or `--run` was not given. */
  outcome: 'pass' | 'fail' | 'skipped';
  reason?: string;
  report?: string;
}

export interface WeeklyReport {
  at: string;
  upstream: UpstreamCheckResult[];
  runs: WeeklyRun[];
  signals: CompatSignalRow[];
  drift: SurfaceDriftGroup[];
}

export interface WeeklyOptions {
  stateDir: string;
  run: boolean;
  /** `cli:compat run`, passed in so this module does not import the CLI entry point. */
  runSuite: (args: string[]) => Promise<number>;
}

export function parseWeeklyArgs(args: string[]): Pick<WeeklyOptions, 'stateDir' | 'run'> {
  let stateDir = process.env.RIFFET_STATE_DIR?.trim() || join(homedir(), '.local/share/riffet');
  let run = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--run') run = true;
    else if (args[i] === '--state-dir' && args[i + 1]) stateDir = args[++i]!;
    else throw new Error(`Unknown weekly option "${args[i]}"`);
  }
  return { stateDir: resolve(stateDir), run };
}

export async function runWeekly(options: WeeklyOptions): Promise<{ report: WeeklyReport; exitCode: number }> {
  const dir = join(options.stateDir, 'diagnostics', 'cli-compat-weekly');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const upstream = await checkUpstreamVersions();
  console.log(formatUpstreamTable(upstream));

  const runs: WeeklyRun[] = [];
  for (const result of upstream) {
    if (result.installedStatus !== 'untested' || !result.installedVersion) continue;
    const base = { backendId: result.backendId, version: result.installedVersion };
    if (getBackendCompatSpec(result.backendId).tier !== 'A') {
      runs.push({ ...base, outcome: 'skipped', reason: 'no offline suite yet; verify with --live' });
      continue;
    }
    if (!options.run) {
      runs.push({ ...base, outcome: 'skipped', reason: 'pass --run to verify the installed version' });
      continue;
    }
    const report = join(dir, `${result.backendId}.json`);
    const override = process.env[UPSTREAM_CHANNELS[result.backendId].envVar]?.trim();
    console.log(`\n=== ${result.backendId} ${result.installedVersion} ===`);
    const code = await options.runSuite([result.backendId, ...override ? ['--bin', override] : [], '--out', report, '--export-drift', join(dir, 'drift')]);
    runs.push({ ...base, outcome: code === 0 ? 'pass' : 'fail', report });
  }

  const signals = readCompatSignals(options.stateDir);
  const drift = summarizeSurfaceDriftSamples(options.stateDir);
  const report: WeeklyReport = { at: new Date().toISOString(), upstream, runs, signals, drift };
  const file = join(dir, 'report.json');
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });

  console.log('\n=== Installed versions newer than testedThrough ===');
  if (!runs.length) console.log('none');
  for (const run of runs) console.log(`${run.backendId} ${run.version}: ${run.outcome}${run.reason ? ` (${run.reason})` : ''}`);
  console.log(`\n=== Compatibility signals on this machine (${options.stateDir}) ===`);
  if (!signals.length) console.log('none');
  for (const row of signals) console.log(`${row.day}  ${row.backendId}${row.cliVersion ? ` ${row.cliVersion}` : ''}  ${row.kind} ×${row.count}`);
  console.log(`\n=== Surface drift groups on this machine (${options.stateDir}) ===`);
  if (!drift.length) console.log('none');
  for (const group of drift) {
    const tag = [group.reason && `reason=${group.reason}`, group.stage && `stage=${group.stage}`].filter(Boolean).join(' ') || 'unknown';
    console.log(`${group.latestAt.slice(0, 10)}  ${group.backendId}${group.cliVersion ? ` ${group.cliVersion}` : ''}  ${tag} ×${group.count}  [${group.sampleIds.slice(0, 3).join(', ')}]`);
  }
  console.log(`\nWrote ${file}`);
  for (const run of runs) {
    if (run.outcome === 'pass') console.log(`${run.backendId} ${run.version} passed; record it from a checkout with: pnpm cli:compat record ${run.report}`);
  }

  const attention = upstreamExitCode(upstream) === UPSTREAM_EXIT_AHEAD || runs.some(run => run.outcome !== 'pass') || signals.some(row => row.kind !== 'untested-version') || drift.length > 0;
  return { report, exitCode: runs.some(run => run.outcome === 'fail') ? 1 : attention ? UPSTREAM_EXIT_AHEAD : 0 };
}
