import {
  actKeys,
  actPaste,
  extractSurfaceScene,
  formatSurfaceSceneForAgent,
  redactSensitiveText,
  type TerminalSurfaceFrame,
  type TerminalWriteReceipt,
} from '@riffet/plugin-api/kit';
import { TERMINAL_BUDGET, type TerminalCommandBlock, type TerminalInfo, type TerminalListeningPort } from '../../../../packages/contracts/src/index.js';
import { toolObject as object, type ToolDefinition } from '../assistant-capability.js';
import { z } from 'zod/v4';
import { AppError, parseInput } from '../errors.js';
import type { TerminalService } from '../terminal/service.js';
import { intArg, stringArg } from './tool-catalog.js';

export type TerminalMcpHost = Pick<TerminalService, 'listSnapshot' | 'get' | 'surfaceFrame' | 'readScrollbackRange'
  | 'commandBlocks' | 'search' | 'inspectProcesses' | 'subscribeEvents' | 'watchSurface' | 'withInteraction'>;

const maxChars = TERMINAL_BUDGET.mcpReadMaxChars;
const maxSeconds = TERMINAL_BUDGET.mcpWaitMaxSeconds;
const maxCommandBytes = 16 * 1024;
const maxSearchMatches = 100;
const maxActSteps = 20;
const maxKeysPerStep = 20;
const maxKeyChars = 64;
const ACT_ACTIONS = ['keys', 'paste', 'wait_quiet', 'wait_text'] as const;
const terminalId = { type: 'string' };
const revision = z.int().nonnegative();
const expectedSurface = z.strictObject({ terminalId: z.string().min(1), epoch: revision, surfaceEpoch: revision, outputRevision: revision });
const seconds = { type: 'number', minimum: 0, maximum: maxSeconds };

export const TERMINAL_TOOLS: readonly ToolDefinition[] = [
  { name: 'terminal_list', description: "List live standalone shells in this conversation's project.", inputSchema: object() },
  {
    name: 'terminal_read',
    description: 'Read a shell viewport, structured surface scene, scrollback page, recent command blocks, or search scrollback. Password prompts require user handoff.',
    inputSchema: object({
      terminalId, mode: { type: 'string', enum: ['screen', 'surface', 'scrollback', 'commands', 'search'] },
      startRow: { type: 'integer', minimum: 0 }, rowCount: { type: 'integer', minimum: 1, maximum: 5000 },
      query: { type: 'string', maxLength: 512 }, limit: { type: 'integer', minimum: 1, maximum: 256 },
    }, ['terminalId']),
  },
  {
    name: 'terminal_wait',
    description: 'Wait for command completion, a listening port, visible literal text, or a quiet interval.',
    inputSchema: object({
      terminalId, condition: { type: 'string', enum: ['command_done', 'port_ready', 'text', 'quiet'] },
      port: { type: 'integer', minimum: 1, maximum: 65535 }, pattern: { type: 'string', maxLength: 512 },
      quietMs: { type: 'integer', minimum: 1, maximum: maxSeconds * 1000 }, timeoutSeconds: seconds,
    }, ['terminalId', 'condition']),
  },
  {
    name: 'terminal_run',
    description: 'Run one command or interrupt in a shell with Agent write access. Optionally wait for completion.',
    inputSchema: object({
      terminalId, command: { type: 'string', minLength: 1, maxLength: maxCommandBytes },
      interrupt: { type: 'boolean' }, waitSeconds: seconds,
    }, ['terminalId']),
  },
  {
    name: 'terminal_act',
    description: 'Perform keys, paste or wait steps in a writable shell. For a decision based on a screen or surface, copy its expected object to guard the first write. On a change, inspect the new surface before acting. Password prompts hand off to the user.',
    inputSchema: object({
      terminalId,
      expected: z.toJSONSchema(expectedSurface, { target: 'openapi-3.0' }),
      steps: {
        type: 'array',
        minItems: 1,
        maxItems: maxActSteps,
        items: object({
          action: { type: 'string', enum: [...ACT_ACTIONS] },
          keys: { type: 'array', items: { type: 'string', minLength: 1, maxLength: maxKeyChars }, minItems: 1, maxItems: maxKeysPerStep },
          text: { type: 'string', minLength: 1, maxLength: maxCommandBytes },
          submit: { type: 'boolean' },
          pattern: { type: 'string', minLength: 1, maxLength: 512 },
          quietMs: { type: 'integer', minimum: 1, maximum: maxSeconds * 1000 },
          timeoutSeconds: seconds,
        }, ['action']),
      },
      returnSurface: { type: 'boolean' },
    }, ['terminalId', 'steps']),
  },
];
export const TERMINAL_NAMES: ReadonlySet<string> = new Set(TERMINAL_TOOLS.map(tool => tool.name));

function belongsToProject(info: TerminalInfo | undefined, projectId: string): info is TerminalInfo {
  return info?.projectId === projectId && info.kind === 'shell' && !info.sessionId;
}

function requireShell(info: TerminalInfo | undefined, projectId: string): TerminalInfo {
  if (!belongsToProject(info, projectId)) throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found', 404);
  return info;
}

function listEntry(info: TerminalInfo) {
  const { id, title, customTitle, cwd, foregroundCommand, commandRunning, lastExitCode, listeningPorts, passwordInput, agentWritable, recording } = info;
  return { id, title, customTitle, cwd, foregroundCommand, commandRunning, lastExitCode, listeningPorts, passwordInput, agentWritable, recording };
}

function handoff(id: string) {
  return { terminalId: id, passwordInput: true, handoffRequired: true, message: 'Terminal is waiting for password input; ask the user to enter it.' };
}

function viewportText(frame: TerminalSurfaceFrame): string {
  const lines: string[] = [];
  let line = '';
  for (let y = 0; y < frame.rows; y++) {
    const row = frame.grid.row(y);
    line += row?.text ?? '';
    if (row?.softWrapped) continue;
    lines.push(line.trimEnd());
    line = '';
  }
  if (line) lines.push(line.trimEnd());
  return lines.join('\n').trimEnd();
}

function safeBlock(block: TerminalCommandBlock): TerminalCommandBlock {
  return { ...block, cwd: redactSensitiveText(block.cwd), command: block.command === undefined ? undefined : redactSensitiveText(block.command) };
}

function boundedItems<T>(items: readonly T[]): T[] {
  let remaining = maxChars - 2;
  const result: T[] = [];
  for (const item of items) {
    remaining -= JSON.stringify(item).length + 1;
    if (remaining < 0) break;
    result.push(item);
  }
  return result;
}

async function readTerminal(terminal: TerminalMcpHost, info: TerminalInfo, args: Record<string, unknown>) {
  const id = info.id;
  if (info.passwordInput) return handoff(id);
  if (info.state === 'exited') throw new AppError('TERMINAL_NOT_RUNNING', 'This terminal is not running', 409);
  let passwordInput = false;
  const unsubscribe = terminal.subscribeEvents(id, event => {
    if (event.type === 'state' && event.terminal.passwordInput) passwordInput = true;
  });
  try {
    const result = await readContent(terminal, info, args);
    return (await terminal.get(id)).passwordInput || passwordInput ? handoff(id) : result;
  } finally {
    unsubscribe();
  }
}

function observation({ terminalId, epoch, surfaceEpoch, outputRevision }: TerminalSurfaceFrame) {
  return surfaceEpoch === undefined || outputRevision === undefined ? {} :
    { expected: { terminalId, epoch, surfaceEpoch, outputRevision } };
}

async function readContent(terminal: TerminalMcpHost, info: TerminalInfo, args: Record<string, unknown>) {
  const terminalId = info.id;
  const mode = args.mode ?? 'screen';
  switch (mode) {
    case 'screen': {
      // The viewport frame carries native soft-wrap flags and the password state from the same capture.
      const frame = await terminal.surfaceFrame(terminalId, { fresh: true });
      if (frame?.passwordInput) return handoff(terminalId);
      if (!frame || frame.paneDead) throw new AppError('TERMINAL_NOT_RUNNING', 'Terminal viewport is unavailable', 409);
      const text = viewportText(frame);
      return { terminalId, mode, ...observation(frame), text: text.slice(-maxChars), truncated: text.length > maxChars };
    }
    case 'surface': {
      const frame = await terminal.surfaceFrame(terminalId, { fresh: true });
      if (frame?.passwordInput) return handoff(terminalId);
      if (!frame || frame.paneDead) throw new AppError('TERMINAL_NOT_RUNNING', 'Terminal viewport is unavailable', 409);
      const scene = extractSurfaceScene(frame);
      const snapshot = formatSurfaceSceneForAgent(scene, frame, { maxChars });
      return { terminalId, mode, ...snapshot, ...observation(frame) };
    }
    case 'scrollback': {
      const { data, ...page } = await terminal.readScrollbackRange(terminalId, {
        startRow: intArg(args, 'startRow', 0, Number.MAX_SAFE_INTEGER) ?? 0,
        rowCount: intArg(args, 'rowCount', 1, 5000) ?? 100,
        mode: 'plain', unwrap: true, trim: true,
      });
      return { terminalId, mode, ...page, data: data.slice(0, maxChars), truncated: data.length > maxChars };
    }
    case 'commands': {
      const blocks = await terminal.commandBlocks(terminalId, intArg(args, 'limit', 1, 256));
      const commands = boundedItems(blocks.map(safeBlock).reverse()).reverse();
      return { terminalId, mode, commands, truncated: commands.length < blocks.length };
    }
    case 'search': {
      const query = stringArg(args, 'query', 512, true)!;
      const limit = Math.min(intArg(args, 'limit', 1, 256) ?? maxSearchMatches, maxSearchMatches);
      const result = await terminal.search(terminalId, query, limit);
      const matches = boundedItems(result.matches.slice(0, limit));
      return { terminalId, mode, ...result, matches, truncated: result.truncated || matches.length < result.matches.length };
    }
    default: throw new AppError('INVALID_ARGUMENT', 'Choose screen, surface, scrollback, commands, or search');
  }
}

type WaitCondition =
  | { kind: 'command_done' }
  | { kind: 'port_ready'; port?: number }
  | { kind: 'text'; pattern: string }
  | { kind: 'quiet'; quietMs: number };

function waitCondition(args: Record<string, unknown>): WaitCondition {
  switch (args.condition) {
    case 'command_done': return { kind: 'command_done' };
    case 'port_ready': return { kind: 'port_ready', port: intArg(args, 'port', 1, 65535) };
    case 'text': return { kind: 'text', pattern: stringArg(args, 'pattern', 512, true)! };
    case 'quiet': return { kind: 'quiet', quietMs: intArg(args, 'quietMs', 1, maxSeconds * 1000) ?? 1000 };
    default: throw new AppError('INVALID_ARGUMENT', 'Choose command_done, port_ready, text, or quiet');
  }
}

function waitDuration(value: unknown, defaultSeconds: number, callerSeconds?: number): number {
  const seconds = value === undefined ? defaultSeconds : value;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    throw new AppError('INVALID_ARGUMENT', 'Wait duration must be a non-negative number of seconds');
  }
  return Math.min(seconds, maxSeconds, callerSeconds ?? maxSeconds) * 1000;
}

type WaitResult =
  | { settled: true; reason: 'command_done'; exitCode?: number; block?: Omit<TerminalCommandBlock, 'command' | 'cwd'> }
  | { settled: true; reason: 'port_ready'; listeningPorts: TerminalListeningPort[] }
  | { settled: true; reason: 'text' | 'quiet' }
  | { settled: false; reason: 'password_handoff'; passwordInput: true }
  | { settled: false; reason: 'timeout' | 'aborted' | 'exited'; exitCode?: number };

const passwordWait = { settled: false, reason: 'password_handoff', passwordInput: true } as const;

function commandDone(exitCode?: number, block?: TerminalCommandBlock): WaitResult {
  if (!block) return { settled: true, reason: 'command_done', exitCode };
  const { id, status, startedAtMs, finishedAtMs, durationMs } = block;
  return { settled: true, reason: 'command_done', exitCode, block: { id, status, startedAtMs, finishedAtMs, durationMs, exitCode } };
}

async function waitForTerminal(
  terminal: TerminalMcpHost,
  info: TerminalInfo,
  condition: WaitCondition,
  durationMs: number,
  signal?: AbortSignal,
  submit?: (arm: (current: TerminalInfo, interrupt: boolean) => void) => Promise<void>,
): Promise<WaitResult> {
  if (info.passwordInput) return passwordWait;
  if (signal?.aborted) return { settled: false, reason: 'aborted' };
  if (info.state === 'exited') return { settled: false, reason: 'exited', exitCode: info.exitCode };

  const id = info.id;
  let resolve!: (result: WaitResult) => void;
  let reject!: (error: unknown) => void;
  const outcome = new Promise<WaitResult>((done, fail) => { resolve = done; reject = fail; });
  const startedAt = Date.now();
  let finished = false;
  let commandArmed = !submit;
  let running = info.commandRunning === true;
  let blockId: number | undefined;
  let mayFinishExisting = !submit;
  let ignoreRunningState = false;
  let checkingCommand = false;
  let portProbePending = condition.kind === 'port_ready';
  let portProbeRequested = false;
  let portProbeRetried = false;
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let quietCheckAt = 0;
  let offEvents: (() => void) | undefined;
  let offSurface: (() => void) | undefined;

  const settle = (result: WaitResult) => { if (!finished) { finished = true; resolve(result); } };
  const onAbort = () => settle({ settled: false, reason: 'aborted' });
  const deadline = setTimeout(() => settle({ settled: false, reason: 'timeout' }), durationMs);

  const checkPorts = (ports: TerminalListeningPort[] | undefined) => {
    if (condition.kind !== 'port_ready') return;
    const matched = ports?.filter(port => condition.port === undefined || port.port === condition.port);
    if (matched?.length) settle({ settled: true, reason: 'port_ready', listeningPorts: matched });
  };
  const probePorts = async (initial: boolean) => {
    if (finished || condition.kind !== 'port_ready') return;
    if (!initial) {
      if (portProbeRetried) return;
      if (portProbePending) { portProbeRequested = true; return; }
      portProbeRetried = true;
    }
    portProbePending = true;
    try {
      const processes = await terminal.inspectProcesses(id);
      if (!finished) checkPorts(processes.listeningPorts);
    } catch { /* Runtime state can still report ports when inspection fails. */ }
    finally {
      portProbePending = false;
      if (portProbeRequested && !portProbeRetried) void probePorts(false);
    }
  };

  const checkState = (current: TerminalInfo, initial = false) => {
    if (current.passwordInput) { settle(passwordWait); return; }
    if (current.state === 'exited') { settle({ settled: false, reason: 'exited', exitCode: current.exitCode }); return; }
    checkPorts(current.listeningPorts);
    if (condition.kind !== 'command_done' || !commandArmed) return;
    if (current.commandRunning === true && !ignoreRunningState) running = true;
    if (current.commandRunning !== false) return;
    ignoreRunningState = false;
    if (initial && !running && !submit) {
      settle(commandDone(current.lastExitCode));
    } else if (running && !checkingCommand) {
      checkingCommand = true;
      // The command mark arrives before its block. Read the summary after the edge if the block event loses the race.
      void terminal.commandBlocks(id, 2).then(blocks => {
        if (finished) return;
        const block = blocks.findLast(block => block.id === blockId || (blockId === undefined && mayFinishExisting && isFinished(block)));
        if (block && isFinished(block)) settle(commandDone(block.exitCode, block));
        else settle(commandDone(current.lastExitCode));
      }, () => settle(commandDone(current.lastExitCode)));
    }
  };

  const checkSurface = (frame: TerminalSurfaceFrame): void => {
    if (finished) return;
    if (frame.passwordInput) { settle(passwordWait); return; }
    if (frame.paneDead) { settle({ settled: false, reason: 'exited' }); return; }
    if (frame.coverage !== 'continuous') return;
    if (condition.kind === 'text' && viewportText(frame).includes(condition.pattern)) {
      settle({ settled: true, reason: 'text' });
    }
    if (condition.kind === 'quiet') {
      const quietMs = frame.quietMs || Math.max(0, frame.capturedAt - (frame.lastOutputAt ?? startedAt));
      if (quietMs >= condition.quietMs) { settle({ settled: true, reason: 'quiet' }); return; }
      const checkAt = frame.capturedAt + condition.quietMs - quietMs;
      if (checkAt <= quietCheckAt) return;
      quietCheckAt = checkAt;
      clearTimeout(quietTimer);
      // Other subscribers may make mux push earlier. Verify the quiet edge against a fresh frame.
      quietTimer = setTimeout(() => { void captureSurface(); }, Math.max(1, checkAt - Date.now() + 1));
    }
  };
  const captureSurface = async () => {
    try {
      const frame = await terminal.surfaceFrame(id, { fresh: true });
      if (frame) checkSurface(frame);
    } catch (error) {
      if (!finished) { finished = true; reject(error); }
    }
  };

  try {
    signal?.addEventListener('abort', onAbort, { once: true });
    offEvents = terminal.subscribeEvents(id, event => {
      if (finished) return;
      if (event.type === 'exit') settle({ settled: false, reason: 'exited', exitCode: event.exitCode });
      if (event.type === 'state') checkState(event.terminal);
      if (event.type === 'commandBlock' && condition.kind === 'command_done' && commandArmed) {
        const block = event.block;
        if (block.status === 'running') {
          running = true;
          blockId ??= block.id;
        }
        if (isFinished(block) && (blockId === block.id || (blockId === undefined && mayFinishExisting))) {
          settle(commandDone(block.exitCode, block));
        }
      }
      if (event.type !== 'exit') void probePorts(false);
    });
    if (submit) {
      await submit((current, interrupt) => {
        commandArmed = true;
        mayFinishExisting = interrupt;
        running = interrupt && current.commandRunning === true;
        ignoreRunningState = !interrupt && current.commandRunning === true;
      });
    } else if (!finished) {
      // Subscribe before initial reads so changes during process or surface capture cannot be missed.
      void (async () => {
        if (condition.kind === 'port_ready') {
          // A state event during the initial inspection may request one more inspection.
          void probePorts(true);
        } else if (condition.kind === 'text' || condition.kind === 'quiet') {
          offSurface = terminal.watchSurface(id, checkSurface, condition.kind === 'quiet' ? { quietMs: condition.quietMs } : undefined);
          void captureSurface();
        }
        const current = await terminal.get(id);
        if (!finished) checkState(current, true);
      })().catch(error => {
        if (!finished) { finished = true; reject(error); }
      });
    }
    return await outcome;
  } finally {
    finished = true;
    clearTimeout(deadline);
    clearTimeout(quietTimer);
    signal?.removeEventListener('abort', onAbort);
    offSurface?.();
    offEvents?.();
  }
}

function isFinished(block: TerminalCommandBlock): boolean {
  return block.status === 'completed' || block.status === 'failed';
}

function requireWritable(info: TerminalInfo): TerminalInfo {
  if (info.state === 'exited') throw new AppError('TERMINAL_NOT_FOUND', 'Terminal not found', 404);
  if (info.agentWritable !== true) throw new AppError('TERMINAL_NOT_WRITABLE', 'Enable Agent write access on this terminal before running commands in it.', 403);
  if (info.passwordInput) throw new AppError('PASSWORD_INPUT_ACTIVE', 'Terminal is waiting for password input; hand off to the user.', 409);
  return info;
}

type TerminalCallContext = {
  projectId: string;
  findTerminal(id: string): TerminalInfo | undefined;
  signal?: AbortSignal;
  callerSeconds?: number;
};

async function runTerminal(terminal: TerminalMcpHost, info: TerminalInfo, args: Record<string, unknown>, context: TerminalCallContext) {
  requireWritable(info);
  const id = info.id;
  const interrupt = args.interrupt === true;
  const command = args.command;
  if ((args.interrupt !== undefined && typeof args.interrupt !== 'boolean')
    || (interrupt ? command !== undefined : typeof command !== 'string' || !command.trim()
      || Buffer.byteLength(command, 'utf8') > maxCommandBytes || command.includes('\0'))) {
    throw new AppError('INVALID_ARGUMENT', 'Give one non-empty command of at most 16 KiB without NUL, or interrupt: true');
  }
  const multiline = typeof command === 'string' && /[\r\n]/.test(command);
  const duration = waitDuration(args.waitSeconds, 0, context.callerSeconds);
  const authorize = () => {
    if (context.signal?.aborted) throw new AppError('TERMINAL_CALL_ABORTED', 'Terminal call was cancelled', 409);
    requireWritable(requireShell(context.findTerminal(id), context.projectId));
  };
  const submit = async (arm?: (current: TerminalInfo, interrupt: boolean) => void) => {
    try {
      await terminal.withInteraction(id, async control => {
        const current = requireWritable(requireShell(await terminal.get(id), context.projectId));
        const safeFrame = async () => {
          const frame = await control.surfaceFrame?.();
          if (frame?.passwordInput) requireWritable({ ...current, passwordInput: true });
          if (!frame || frame.paneDead || frame.surfaceEpoch === undefined) {
            throw new AppError('TERMINAL_NOT_RUNNING', 'Terminal viewport is unavailable', 409);
          }
          return frame;
        };
        const frame = await safeFrame();
        if (interrupt) {
          arm?.(current, true);
          await control.keys(['C-c'], { expectSurfaceEpoch: frame.surfaceEpoch });
          return;
        }
        if (multiline && !frame.modes?.bracketedPaste) {
          throw new AppError('PASTE_MODE_INACTIVE', 'Multi-line commands require bracketed paste', 409);
        }
        await control.paste(command as string, false, { requireBracketedPaste: multiline, expectSurfaceEpoch: frame.surfaceEpoch });
        // Paste and Enter are separate writes. A fresh frame binds Enter to the current password state.
        const afterPaste = await safeFrame();
        arm?.(current, false);
        await control.keys(['Enter'], { expectSurfaceEpoch: afterPaste.surfaceEpoch });
      }, { authorize });
    } catch (error) {
      if ((await terminal.get(id).catch(() => undefined))?.passwordInput) requireWritable({ ...info, passwordInput: true });
      if (error instanceof AppError && (error.code === 'SURFACE_EPOCH_MISMATCH' || error.code === 'PASTE_MODE_INACTIVE')) {
        throw new AppError(error.code, error.message, 409);
      }
      throw error;
    }
  };

  if (duration <= 0) {
    await submit();
    return { executed: true };
  }
  if (context.signal?.aborted) authorize();
  const result = await waitForTerminal(terminal, info, { kind: 'command_done' }, duration, context.signal, submit);
  const response = { executed: true, completed: result.settled, exitCode: 'exitCode' in result ? result.exitCode : undefined };
  if (result.reason === 'password_handoff') return { ...response, handoffRequired: true };
  if (!result.settled) return response;
  const read = await readTerminal(terminal, await terminal.get(id), {}).catch(() => undefined);
  if (read && 'handoffRequired' in read) return { ...response, handoffRequired: true };
  return { ...response, ...(read && 'text' in read ? { tail: read.text } : {}) };
}

type ActAction = typeof ACT_ACTIONS[number];
type ActStep =
  | { action: 'keys'; keys: string[] }
  | { action: 'paste'; text: string; submit: boolean }
  | { action: 'wait_quiet'; quietMs: number; timeoutSeconds?: number }
  | { action: 'wait_text'; pattern: string; timeoutSeconds?: number };

interface ActStepResult {
  index: number;
  action: ActAction;
  ok: boolean;
  reason?: string;
  receipt?: TerminalWriteReceipt;
}

const ALLOWED_ACT_FIELDS: Record<ActAction, ReadonlySet<string>> = {
  keys: new Set(['action', 'keys']),
  paste: new Set(['action', 'text', 'submit']),
  wait_quiet: new Set(['action', 'quietMs', 'timeoutSeconds']),
  wait_text: new Set(['action', 'pattern', 'timeoutSeconds']),
};

function parseActSteps(value: unknown): ActStep[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > maxActSteps) {
    throw new AppError('INVALID_ARGUMENT', `steps must list 1 to ${maxActSteps} steps`);
  }
  return value.map((raw, index): ActStep => {
    const fail = (message: string) => new AppError('INVALID_ARGUMENT', `steps[${index}]: ${message}`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('must be an object');
    const step = raw as Record<string, unknown>;
    const action = step.action;
    if (typeof action !== 'string' || !ACT_ACTIONS.includes(action as ActAction)) {
      throw fail(`action must be one of ${ACT_ACTIONS.join(', ')}`);
    }
    const allowed = ALLOWED_ACT_FIELDS[action as ActAction];
    const extra = Object.keys(step).find(key => !allowed.has(key));
    if (extra) throw fail(`${action} does not take ${extra}`);

    switch (action as ActAction) {
      case 'keys': {
        const keys = step.keys;
        if (!Array.isArray(keys) || keys.length < 1 || keys.length > maxKeysPerStep) {
          throw fail(`keys must list 1 to ${maxKeysPerStep} key strings`);
        }
        for (const key of keys) {
          if (typeof key !== 'string' || key.length < 1 || key.length > maxKeyChars || key.includes('\0')) {
            throw fail(`each key must be a non-empty string of at most ${maxKeyChars} characters without NUL`);
          }
        }
        return { action: 'keys', keys: [...keys] };
      }
      case 'paste': {
        const text = step.text;
        if (typeof text !== 'string' || !text.length || Buffer.byteLength(text, 'utf8') > maxCommandBytes || text.includes('\0')) {
          throw fail('text must be a non-empty string of at most 16 KiB without NUL');
        }
        if (step.submit !== undefined && typeof step.submit !== 'boolean') {
          throw fail('submit must be a boolean');
        }
        return { action: 'paste', text, submit: step.submit === true };
      }
      case 'wait_quiet': {
        const quietMs = intArg(step, 'quietMs', 1, maxSeconds * 1000) ?? 1000;
        waitDuration(step.timeoutSeconds, 30);
        return {
          action: 'wait_quiet',
          quietMs,
          ...(typeof step.timeoutSeconds === 'number' ? { timeoutSeconds: step.timeoutSeconds } : {}),
        };
      }
      case 'wait_text': {
        const pattern = stringArg(step, 'pattern', 512, true)!;
        waitDuration(step.timeoutSeconds, 30);
        return {
          action: 'wait_text',
          pattern,
          ...(typeof step.timeoutSeconds === 'number' ? { timeoutSeconds: step.timeoutSeconds } : {}),
        };
      }
    }
  });
}

async function captureSurfaceSnapshot(
  terminal: TerminalMcpHost,
  id: string,
  previousFrame?: TerminalSurfaceFrame,
): Promise<{ surface?: Record<string, unknown>; passwordHandoff?: boolean }> {
  const latest = await terminal.get(id).catch(() => undefined);
  if (!latest || latest.state === 'exited') return {};
  if (latest.passwordInput) return { passwordHandoff: true };
  let sawPassword = false;
  const unsubscribe = terminal.subscribeEvents(id, event => {
    if (event.type === 'state' && event.terminal.passwordInput) sawPassword = true;
  });
  try {
    const frame = await terminal.surfaceFrame(id, { fresh: true }).catch(() => undefined);
    if (sawPassword || frame?.passwordInput || (await terminal.get(id).catch(() => undefined))?.passwordInput) {
      return { passwordHandoff: true };
    }
    if (!frame || frame.paneDead) return {};
    const scene = extractSurfaceScene(frame, previousFrame);
    return { surface: { ...formatSurfaceSceneForAgent(scene, frame, { maxChars }), ...observation(frame) } };
  } finally {
    unsubscribe();
  }
}

async function actTerminal(terminal: TerminalMcpHost, info: TerminalInfo, args: Record<string, unknown>, context: TerminalCallContext) {
  requireWritable(info);
  if (args.returnSurface !== undefined && typeof args.returnSurface !== 'boolean') {
    throw new AppError('INVALID_ARGUMENT', 'returnSurface must be a boolean');
  }
  const steps = parseActSteps(args.steps);
  const expected = parseInput(expectedSurface.optional(), args.expected, 'INVALID_ARGUMENT');
  const returnSurface = args.returnSurface !== false;
  const id = info.id;
  const startedAt = Date.now();
  const remainingCallerSeconds = (): number | undefined => {
    if (context.callerSeconds === undefined) return undefined;
    return Math.max(0, context.callerSeconds - (Date.now() - startedAt) / 1000);
  };
  const authorize = () => {
    if (context.signal?.aborted) throw new AppError('TERMINAL_CALL_ABORTED', 'Terminal call was cancelled', 409);
    requireWritable(requireShell(context.findTerminal(id), context.projectId));
  };
  if (context.signal?.aborted) authorize();

  const results: ActStepResult[] = [];
  let stoppedAt: number | undefined;
  let stopReason: string | undefined;
  let handoffRequired = false;
  let baselineFrame: TerminalSurfaceFrame | undefined;

  for (const [index, step] of steps.entries()) {
    if (context.signal?.aborted) {
      results.push({ index, action: step.action, ok: false, reason: 'aborted' });
      stoppedAt = index;
      stopReason = 'aborted';
      break;
    }

    const currentInfo = index === 0 ? info : requireShell(await terminal.get(id), context.projectId);
    if (step.action === 'wait_quiet' || step.action === 'wait_text') {
      const condition: WaitCondition = step.action === 'wait_quiet'
        ? { kind: 'quiet', quietMs: step.quietMs }
        : { kind: 'text', pattern: step.pattern };
      const timeoutMs = waitDuration(step.timeoutSeconds, 30, remainingCallerSeconds());
      const waited = await waitForTerminal(terminal, currentInfo, condition, timeoutMs, context.signal);
      if (waited.settled) {
        results.push({ index, action: step.action, ok: true });
        continue;
      }
      results.push({ index, action: step.action, ok: false, reason: waited.reason });
      stoppedAt = index;
      stopReason = waited.reason;
      handoffRequired = waited.reason === 'password_handoff';
      break;
    }

    if (currentInfo.state === 'exited') {
      results.push({ index, action: step.action, ok: false, reason: 'pane_dead' });
      stoppedAt = index;
      stopReason = 'pane_dead';
      break;
    }
    if (currentInfo.agentWritable !== true) {
      throw new AppError('TERMINAL_NOT_WRITABLE', 'Enable Agent write access on this terminal before running commands in it.', 403);
    }
    if (currentInfo.passwordInput) {
      results.push({ index, action: step.action, ok: false, reason: 'password_input' });
      stoppedAt = index;
      stopReason = 'password_input';
      handoffRequired = true;
      break;
    }

    let outcome: { ok: boolean; reason?: string; receipt?: TerminalWriteReceipt };
    try {
      outcome = await terminal.withInteraction(id, async control => {
        const live = requireShell(await terminal.get(id), context.projectId);
        if (live.state === 'exited') return { ok: false, reason: 'pane_dead' };
        if (live.agentWritable !== true) {
          throw new AppError('TERMINAL_NOT_WRITABLE', 'Enable Agent write access on this terminal before running commands in it.', 403);
        }
        if (live.passwordInput) return { ok: false, reason: 'password_input' };
        const frame = await control.surfaceFrame?.();
        if (!frame) return { ok: false, reason: 'frame_unavailable' };
        if (frame.passwordInput) return { ok: false, reason: 'password_input' };
        if (!baselineFrame && expected && (expected.terminalId !== id || expected.epoch !== frame.epoch
            || expected.surfaceEpoch !== frame.surfaceEpoch || expected.outputRevision !== frame.outputRevision)) {
          return { ok: false, reason: 'surface_epoch_changed' };
        }
        baselineFrame ??= frame;
        if (step.action === 'keys') {
          const acted = await actKeys({
            control,
            keys: step.keys,
            expectSurfaceEpoch: frame.surfaceEpoch,
            expectOutputRevision: frame.outputRevision,
            readFrame: async () => frame,
            signal: context.signal,
          });
          return acted.ok
            ? { ok: true, ...(acted.receipt ? { receipt: acted.receipt } : {}) }
            : { ok: false, reason: acted.reason, ...(acted.receipt ? { receipt: acted.receipt } : {}) };
        }
        if (frame.paneDead) return { ok: false, reason: 'pane_dead' };
        if (frame.syncActive === true) return { ok: false, reason: 'sync_active' };
        const multiline = /[\r\n]/.test(step.text);
        if (multiline && !frame.modes?.bracketedPaste) {
          return { ok: false, reason: 'bracketed_paste_disabled' };
        }
        const pasted = await actPaste({
          control,
          text: step.text,
          submit: false,
          requireBracketedPaste: multiline,
          expectSurfaceEpoch: frame.surfaceEpoch,
          expectOutputRevision: frame.outputRevision,
          readFrame: async () => frame,
          signal: context.signal,
        });
        if (!pasted.ok) {
          return { ok: false, reason: pasted.reason, ...(pasted.receipt ? { receipt: pasted.receipt } : {}) };
        }
        if (!step.submit) {
          return { ok: true, ...(pasted.receipt ? { receipt: pasted.receipt } : {}) };
        }
        // Paste and Enter are separate writes. A fresh frame binds Enter to the post-paste password & epoch state.
        const afterPaste = await control.surfaceFrame?.();
        if (!afterPaste) {
          return { ok: false, reason: 'frame_unavailable', ...(pasted.receipt ? { receipt: pasted.receipt } : {}) };
        }
        const entered = await actKeys({
          control,
          keys: ['Enter'],
          expectSurfaceEpoch: afterPaste.surfaceEpoch,
          expectOutputRevision: afterPaste.outputRevision,
          readFrame: async () => afterPaste,
          signal: context.signal,
        });
        const receipt = entered.receipt ?? pasted.receipt;
        return entered.ok
          ? { ok: true, ...(receipt ? { receipt } : {}) }
          : { ok: false, reason: entered.reason, ...(receipt ? { receipt } : {}) };
      }, { authorize });
    } catch (error) {
      if (error instanceof AppError) {
        if (error.code === 'PASSWORD_INPUT_ACTIVE') {
          outcome = { ok: false, reason: 'password_input' };
        } else if (error.code === 'TERMINAL_CALL_ABORTED') {
          outcome = { ok: false, reason: 'aborted' };
        } else if (error.code === 'SURFACE_EPOCH_MISMATCH') {
          outcome = { ok: false, reason: 'surface_epoch_changed' };
        } else if (error.code === 'PASTE_MODE_INACTIVE') {
          outcome = { ok: false, reason: 'bracketed_paste_disabled' };
        } else if (error.code === 'TERMINAL_NOT_WRITABLE') {
          throw error;
        } else if (index > 0) {
          outcome = { ok: false, reason: error.code === 'TERMINAL_NOT_RUNNING' || error.code === 'TERMINAL_NOT_FOUND' ? 'pane_dead' : 'write_failed' };
        } else {
          throw error;
        }
      } else {
        throw error;
      }
    }

    if (outcome.ok) {
      results.push({ index, action: step.action, ok: true, ...(outcome.receipt ? { receipt: outcome.receipt } : {}) });
      continue;
    }

    let reason = outcome.reason ?? 'write_failed';
    if (reason !== 'password_input' && (await terminal.get(id).catch(() => undefined))?.passwordInput) {
      reason = 'password_input';
    }
    results.push({ index, action: step.action, ok: false, reason, ...(outcome.receipt ? { receipt: outcome.receipt } : {}) });
    stoppedAt = index;
    stopReason = reason;
    handoffRequired = reason === 'password_input';
    break;
  }

  if (handoffRequired) {
    return {
      terminalId: id,
      ok: false,
      steps: results,
      stoppedAt,
      reason: stopReason,
      passwordInput: true,
      handoffRequired: true,
      message: 'Terminal is waiting for password input; ask the user to enter it.',
    };
  }

  const base: Record<string, unknown> = {
    terminalId: id,
    ok: stoppedAt === undefined,
    steps: results,
    ...(stoppedAt !== undefined ? { stoppedAt, reason: stopReason } : {}),
  };
  if (!returnSurface || stopReason === 'exited' || stopReason === 'pane_dead') return base;

  const captured = await captureSurfaceSnapshot(terminal, id, baselineFrame);
  if (captured.passwordHandoff) {
    return {
      ...base,
      passwordInput: true,
      handoffRequired: true,
      message: 'Terminal is waiting for password input; ask the user to enter it.',
    };
  }
  return { ...base, ...(captured.surface ? { surface: captured.surface } : {}) };
}

export async function callTerminalTool(terminal: TerminalMcpHost, name: string, args: Record<string, unknown>, context: TerminalCallContext): Promise<Record<string, unknown>> {
  if (name === 'terminal_list') {
    return { terminals: terminal.listSnapshot().filter(info => belongsToProject(info, context.projectId) && info.state !== 'exited').map(listEntry) };
  }
  const id = stringArg(args, 'terminalId', 200, true)!;
  // Check ownership before get(), which can restore a detached terminal.
  requireShell(context.findTerminal(id), context.projectId);
  const info = requireShell(await terminal.get(id), context.projectId);
  switch (name) {
    case 'terminal_read': return readTerminal(terminal, info, args);
    case 'terminal_wait':
      if (info.passwordInput) return passwordWait;
      return waitForTerminal(terminal, info, waitCondition(args), waitDuration(args.timeoutSeconds, 30, context.callerSeconds), context.signal);
    case 'terminal_run': return runTerminal(terminal, info, args, context);
    case 'terminal_act': return actTerminal(terminal, info, args, context);
    default: throw new AppError('TOOL_NOT_AVAILABLE', 'Unknown terminal tool', 404);
  }
}
