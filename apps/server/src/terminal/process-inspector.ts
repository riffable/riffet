import { basename } from 'node:path';
import {
  TERMINAL_BUDGET,
  type TerminalInfo, type TerminalListeningPort, type TerminalProcessSummary, type TerminalSignalName, type TerminalSignalTarget,
} from '../../../../packages/contracts/src/index.js';
import { redactSensitiveText } from '@riffet/plugin-api/kit';
import { details, loopbackPorts, mapProcesses, ProcessControls, snapshot, type ProcessRow } from '../process/index.js';
import type { MuxHost, MuxStatus } from './mux-host.js';
import { detectShellKind } from './shell-integration.js';

async function terminalTree(status: MuxStatus) {
  const rows: ProcessRow[] = [];
  if (!status.alive || !status.childPid || !status.childStart) return { rows };
  const table = await snapshot();
  const root = table?.rows.get(status.childPid);
  if (!table || !root || root.start !== status.childStart || root.pid === status.daemonPid) return { rows, table };

  rows.push(root);
  const seen = new Set([root.pid]);
  for (let index = 0; index < rows.length; index += 1) {
    for (const pid of table.children.get(rows[index]!.pid) ?? []) {
      const row = table.rows.get(pid);
      if (!row || seen.has(pid) || pid === status.daemonPid) continue;
      seen.add(pid);
      rows.push(row);
    }
  }
  return { rows, table };
}

async function collectPorts(rows: ProcessRow[]) {
  const samples = await mapProcesses(rows, row => loopbackPorts(row.pid, row.start));
  const byPort = new Map<number, TerminalListeningPort>();
  for (const [index, sample] of samples.entries()) {
    const row = rows[index]!;
    for (const port of sample ?? []) {
      if (row.pid < (byPort.get(port)?.pid ?? Infinity)) byPort.set(port, { port, pid: row.pid, processName: row.name });
    }
  }
  return {
    ports: [...byPort.values()].sort((a, b) => a.port - b.port).slice(0, TERMINAL_BUDGET.listeningPortMaxCount),
    complete: samples.every(sample => sample !== undefined),
    available: samples.some(sample => sample !== undefined),
  };
}

export async function probeTerminalListeningPorts(status: MuxStatus, previous: TerminalListeningPort[] = []): Promise<TerminalListeningPort[]> {
  const { rows } = await terminalTree(status);
  const { ports, available } = await collectPorts(rows);
  return available ? ports : previous;
}

function foregroundRows(rows: ProcessRow[], status: MuxStatus, commandRunning?: boolean): ProcessRow[] {
  const [root, ...descendants] = rows;
  if (!root) return [];
  const pgid = status.foregroundPgid;
  if (pgid !== undefined && pgid !== root.pgid) return descendants.filter(row => row.pgid === pgid);
  if (pgid === undefined) {
    // Older hosts report the foreground name but omit the PTY process group.
    const name = status.foregroundCommand || status.fgCommand;
    if (name && name !== root.name) {
      const groups = new Set(descendants.filter(row => row.name === name && row.pgid !== root.pgid).map(row => row.pgid));
      if (groups.size === 1) return descendants.filter(row => groups.has(row.pgid));
    }
  }
  if (!commandRunning) return [];
  const parents = new Set(descendants.map(row => row.ppid));
  return descendants.filter(row => row.pgid === root.pgid && !parents.has(row.pid));
}

function displayCommand(argv: string[] | undefined): string | undefined {
  if (!argv?.length) return undefined;
  const [executable, ...args] = argv;
  const visible = [basename(executable!)];
  let length = visible[0]!.length;
  let maskNext = false;
  for (const arg of args) {
    const sensitive = /^--?[^=]*(?:password|passwd|token|secret|credential|api[-_]?key|authorization)/i.test(arg);
    const text = maskNext || (sensitive && arg.includes('=')) || arg.length > TERMINAL_BUDGET.processCommandMaxChars
      ? '[REDACTED]'
      : arg;
    if (length + text.length >= TERMINAL_BUDGET.processCommandMaxChars) {
      visible.push('…');
      break;
    }
    visible.push(text);
    length += text.length + 1;
    maskNext = (sensitive && !arg.includes('=')) || /^-(?:c|e)$/.test(arg);
  }
  return redactSensitiveText(visible.join(' ')).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').slice(0, TERMINAL_BUDGET.processCommandMaxChars);
}

export async function inspectTerminalProcesses(
  info: TerminalInfo, status: MuxStatus, mux: Pick<MuxHost, 'readGridState'>,
): Promise<TerminalProcessSummary> {
  let commandRunning = status.commandRunning ?? info.commandRunning;
  const { rows, table } = await terminalTree(status);
  const foreground = new Set(foregroundRows(rows, status, commandRunning).map(row => row.pid));
  const [argv, { ports, complete: portsComplete }] = await Promise.all([
    status.passwordInput ? [] : mapProcesses(rows.slice(0, TERMINAL_BUDGET.processDetailMaxRows), async row => (await details(row, ['argv']))?.argv),
    collectPorts(rows),
  ]);
  const foregroundCommand = status.foregroundCommand || status.fgCommand || undefined;
  // Older hosts omit the PTY group. Only match by name when the root is the entire tree.
  const root = rows[0];
  const rootForeground = status.foregroundPgid !== undefined
    ? status.foregroundPgid === root?.pgid
    : table?.complete === true && rows.length === 1 && foregroundCommand === root?.name;
  const complete = status.alive === false || Boolean(table?.complete && root && portsComplete);
  // A startup file can exec another shell before the OSC 133 hooks load. A builtin
  // like read also leaves a lone shell, so require evidence of line editing too.
  if (info.kind === 'shell' && commandRunning === undefined && complete && rootForeground
    && root && rows.length === 1 && detectShellKind(root.name) && !ports.length && status.passwordInput === false) {
    const grid = await mux.readGridState(info.id).catch(() => undefined);
    if (grid?.activeScreen === 'primary' && grid.bracketedPaste === true) commandRunning = false;
  }
  return {
    terminalId: info.id, alive: status.alive === true, rootPid: root?.pid,
    foregroundCommand, commandRunning,
    totalRssBytes: rows.reduce((total, row) => total + row.rssBytes, 0), processCount: rows.length,
    processes: rows.map(({ pid, ppid, pgid, start, name, rssBytes, elapsedSec }, index) => ({
      pid, ppid, pgid, start, name, rssBytes, elapsedSec, command: displayCommand(argv[index]),
      isForeground: foreground.has(pid) || (index === 0 && foreground.size === 0 && rootForeground),
    })),
    listeningPorts: ports, cgroupMemoryBytes: status.cgroupMemoryBytes, cgroupOomKills: status.cgroupOomKills,
    complete,
    sampledAt: table?.sampledAt ?? Date.now(),
  };
}

export async function signalTerminalProcesses(status: MuxStatus, { signal, target }: {
  signal: TerminalSignalName; target: TerminalSignalTarget;
}) {
  const { rows } = await terminalTree(status);
  const targets = (target === 'tree' ? rows.slice(1) : foregroundRows(rows, status, status.commandRunning))
    .filter(row => row.pid > 1 && row.pid !== process.pid);
  const controls = new ProcessControls();
  try {
    await mapProcesses(targets, row => controls.pin(row));
    const results = await mapProcesses(targets, row => controls.signal(row, signal));
    const signaled = results.filter(Boolean).length;
    return { signaled, failed: targets.length - signaled, targetPids: targets.map(row => row.pid) };
  } finally {
    controls.close();
  }
}
