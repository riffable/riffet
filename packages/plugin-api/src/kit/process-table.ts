import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_PS_TIMEOUT_MS = 2_000;

export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly args: string;
}

export interface NativeProcessTableProvider {
  listProcesses(timeoutMs: number): Promise<ProcessEntry[] | undefined>;
  listChildren(ppid: number, timeoutMs: number): Promise<number[] | undefined>;
  isDescendant(pid: number, ancestorPid: number, timeoutMs: number): Promise<boolean | undefined>;
}

let nativeProvider: NativeProcessTableProvider | undefined;

/** Registers (or clears) a native process-table provider used before shelling out to `ps`/`pgrep`. */
export function setProcessTableProvider(provider: NativeProcessTableProvider | undefined): void {
  nativeProvider = provider;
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
 * Lists running processes via the registered native process-table provider when available,
 * falling back to `ps -axwwo pid=,ppid=,args=` on POSIX platforms.
 * Returns an empty list on Windows or if `ps` fails or times out.
 *
 * The `ps` fallback is not redundant: `setProcessTableProvider` is called only by the server
 * process (`apps/server/src/process/index.ts`) when its N-API addon loads. Isolated installed
 * plugins run in the `plugins-host` child runtime, where that registration never happens, and
 * servers without the addon also leave it unset; both still need process discovery for external
 * session matching.
 */
export async function listProcesses(timeoutMs = DEFAULT_PS_TIMEOUT_MS): Promise<ProcessEntry[]> {
  if (nativeProvider) {
    try {
      const native = await nativeProvider.listProcesses(timeoutMs);
      if (Array.isArray(native)) return native;
    } catch { /* fall back to ps */ }
  }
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

/** Lists direct child PIDs of `ppid` via the registered native provider, or `undefined` if unavailable. */
export async function listProcessChildren(ppid: number, timeoutMs = DEFAULT_PS_TIMEOUT_MS): Promise<number[] | undefined> {
  if (!nativeProvider) return undefined;
  try {
    return await nativeProvider.listChildren(ppid, timeoutMs);
  } catch {
    return undefined;
  }
}

/** Checks whether `pid` is a descendant of `ancestorPid` via the registered native provider, or `undefined` if unavailable. */
export async function isDescendantProcess(
  pid: number,
  ancestorPid: number,
  timeoutMs = DEFAULT_PS_TIMEOUT_MS,
): Promise<boolean | undefined> {
  if (!nativeProvider) return undefined;
  try {
    return await nativeProvider.isDescendant(pid, ancestorPid, timeoutMs);
  } catch {
    return undefined;
  }
}
