import { mapProcesses, probe } from '../../process/index.js';

/** A missing or recycled PID is conclusive. Access errors alone cannot release a writer. */
export function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

/** Claude's procStart is UTC in the C locale, with insignificant spaces. */
export function formatStart(seconds: number): string {
  const [weekday, day, month, year, time] = new Date(seconds * 1000).toUTCString().split(' ');
  return `${weekday!.slice(0, 3)} ${month} ${Number(day)} ${time} ${year}`;
}

export async function processStarts(pids: readonly number[]): Promise<Map<number, string> | undefined> {
  const wanted = [...new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0))];
  const results = await mapProcesses(wanted, probe);
  const starts = new Map<number, string>();
  for (const row of results) {
    if (row.kind === 'unknown') return undefined;
    if (row.kind === 'found') starts.set(row.pid, formatStart(row.startSec));
  }
  return starts;
}

export function sameStart(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b) && a!.replace(/\s+/g, ' ').trim() === b!.replace(/\s+/g, ' ').trim();
}
