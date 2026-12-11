import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_PS_TIMEOUT_MS = 2_000;

export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly args: string;
}

/** Splits a `ps` argument string into tokens while respecting simple single/double quotes. */
export function tokenizeArgs(args: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const ch = args[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

/**
 * Returns whether `pid` (or one of its ancestors in `parentByPid`) is in `ancestors`.
 * Caps traversal depth and stops on self-parenting so cyclic tables always terminate.
 */
export function isDescendantOf(
  pid: number,
  ancestors: ReadonlySet<number>,
  parentByPid: ReadonlyMap<number, number>,
): boolean {
  let current: number | undefined = pid;
  for (let depth = 0; depth < 32 && current !== undefined && current > 1; depth += 1) {
    if (ancestors.has(current)) return true;
    const parent = parentByPid.get(current);
    if (parent === undefined || parent === current) break;
    current = parent;
  }
  return false;
}

/** Parses `ps -axwwo pid=,ppid=,args=` output into process entries. */
export function parsePsOutput(stdout: string): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    entries.push({ pid, ppid, args: match[3]!.trim() });
  }
  return entries;
}

/**
 * Lists running processes on POSIX platforms via `ps -axwwo pid=,ppid=,args=`.
 * Returns an empty list on Windows or if `ps` fails or times out.
 */
export async function listProcesses(timeoutMs = DEFAULT_PS_TIMEOUT_MS): Promise<ProcessEntry[]> {
  if (process.platform === 'win32') return [];
  try {
    const { stdout } = await execFileAsync('ps', ['-axwwo', 'pid=,ppid=,args='], {
      timeout: timeoutMs,
      encoding: 'utf8',
    });
    return parsePsOutput(stdout);
  } catch {
    return [];
  }
}
