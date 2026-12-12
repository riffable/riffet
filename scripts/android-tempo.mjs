// Perfetto returns a CSV with numeric times and fixed task labels. A wait can
// intentionally last as long as a gesture and is never compared to a run budget.
import { ANDROID_TEMPO } from '../packages/contracts/src/budgets.ts';

const limits = ANDROID_TEMPO.runMs;
const startup = ['RESTORE', 'THEME_CACHE', 'THEME_SYNC', 'SHORTCUTS', 'INDEX_REPAIR'];

export function tempoCheck(args) {
  const options = args.filter(arg => arg === '--check-tempo' || arg.startsWith('--check-tempo='));
  if (!options.length) return null;
  if (options.length > 1) throw new Error('Specify --check-tempo only once');
  const names = options[0] === '--check-tempo' ? startup : options[0].slice('--check-tempo='.length).split(',');
  if (names.some(name => !Object.hasOwn(limits, name))) throw new Error('Expected Tempo tasks from ' + Object.keys(limits).join(', '));
  return new Set(names);
}

export function tempoReport(csv, required) {
  const rows = new Map();
  for (const line of csv.trim().split('\n').slice(1)) {
    const [process, , label, elapsed] = line.replaceAll('"', '').split(',');
    const [name, phase] = label.split('.');
    if (!Object.hasOwn(limits, name)) continue;
    const key = process + '/' + name;
    if (!rows.has(key)) rows.set(key, { process, name, runs: [], waits: [], incomplete: 0, failed: 0 });
    const row = rows.get(key);
    if (phase === 'cancel' || phase === 'failure') row.failed++;
    if (phase !== 'run' && phase !== 'wait' && label !== 'RESTORE') continue;
    if (elapsed === '' || !Number.isFinite(Number(elapsed)) || Number(elapsed) < 0) row.incomplete++;
    else (phase === 'wait' ? row.waits : row.runs).push(Number(elapsed));
  }

  const problems = [];
  const summary = [];
  const processes = new Set();
  for (const { process, name, runs, waits, incomplete, failed } of rows.values()) {
    processes.add(process);
    runs.sort((a, b) => a - b);
    const budget = limits[name];
    const over = runs.filter(ms => ms > budget).length;
    const p95 = runs[Math.ceil(runs.length * 0.95) - 1];
    summary.push({ process, name, count: runs.length, p95, max: runs.at(-1), budget, over,
      maxWait: waits.length ? waits.reduce((a, b) => Math.max(a, b)) : undefined, failed, incomplete });
    if (required?.has(name) && (over || incomplete || failed)) {
      problems.push(process + '/' + name + ' over=' + over + ' incomplete=' + incomplete + ' failed/cancelled=' + failed);
    }
  }
  if (required) {
    if (!processes.size) problems.push('No Tempo samples');
    for (const process of processes) {
      for (const name of required) {
        if (!rows.get(process + '/' + name)?.runs.length) problems.push(process + '/' + name + ' has no complete run');
      }
    }
  }
  return { summary, problems };
}
