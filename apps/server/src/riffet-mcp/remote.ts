import type { IncomingHttpHeaders } from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { toolObject as object, type ToolDefinition } from '../assistant-capability.js';
import type {
  RemoteExecResult,
  RemoteJobInputRequest,
  RemoteJobLogResult,
  RemoteJobStartRequest,
  RemoteJobStartResult,
  RemoteJobStatus,
  RemoteJobStopRequest,
  RemoteJobTtyOptions,
  RemoteJobWaitRequest,
  RemoteLogReadMode,
  RemoteLogStream,
  RemoteServerInfo,
  RemoteStopSignal,
  RemoteShellPreference,
  RemoteSyncApplyResult,
  RemoteSyncManifestEntry,
  RemoteSyncPlanResult,
  ServerInfo,
  Session,
} from '../../../../packages/contracts/src/index.js';
import { LINK_BUDGET } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { openRemoteFileDownload, receiveRemoteFileUpload, supportsZstd, type TransferEncoding } from '../links/remote-files.js';
import { applySyncArchive, computeManifestHashes, packSyncArchive, planRemoteSync, scanSyncManifest } from '../links/remote-sync.js';
import type { RemoteJobDelivery } from './remote-delivery.js';

/**
 * Entry-side MCP surface for remote execution 2.0 (docs/REMOTE-EXEC.md §5). This is a `features` module: it talks to
 * linked servers only through the injected `LinkedServersSource`, and the async completion watcher is injected too.
 */

/** Minimal structural subset of `LinkService`/`LinkStream` (`links/wire.ts`); no concrete link import. */
export interface RemoteLinkStream {
  status: number;
  headers: IncomingHttpHeaders;
  stream: Readable;
  destroy: () => void;
}

export interface LinkedServersSource {
  servers(): ServerInfo[];
  requestJson<T>(serverId: string, method: 'GET' | 'POST', path: string, body?: unknown, options?: { signal?: AbortSignal; timeoutMs?: number; origin?: string }): Promise<T>;
  requestStream?(serverId: string, method: 'GET' | 'POST' | 'PUT', path: string, options?: { headers?: Record<string, string>; body?: Readable | Buffer; signal?: AbortSignal; timeoutMs?: number; origin?: string }): Promise<RemoteLinkStream>;
}

export const REMOTE_TOOL_NAMES = new Set([
  'remote_list',
  'remote_exec',
  'remote_input',
  'remote_wait',
  'remote_read',
  'remote_stop',
  'remote_transfer',
  'remote_sync',
]);

const MAX_WAIT_SECONDS = Math.floor(LINK_BUDGET.execWaitMaxMs / 1000);
const DEFAULT_WAIT_SECONDS = Math.min(Math.floor(LINK_BUDGET.execWaitDefaultMs / 1000), MAX_WAIT_SECONDS);
const MAX_TIMEOUT_SECONDS = Math.floor(LINK_BUDGET.execTimeoutMaxMs / 1000);
const DEFAULT_TIMEOUT_SECONDS = Math.floor(LINK_BUDGET.execJobTimeoutDefaultMs / 1000);

const SHELL_CHOICES: readonly RemoteShellPreference[] = ['bash', 'sh', 'zsh', 'login'];
const STREAM_CHOICES: readonly RemoteLogStream[] = ['merged', 'stdout', 'stderr'];
const MODE_CHOICES: readonly RemoteLogReadMode[] = ['offset', 'tail', 'grep'];
const SIGNAL_CHOICES: readonly RemoteStopSignal[] = ['SIGINT', 'SIGTERM', 'SIGKILL'];

/**
 * Clamps one tool call's foreground wait so it finishes before the caller's MCP timeout. The 30 s margin covers
 * request serialization and the response; without a reported caller timeout the link budget's hard cap applies.
 */
export function maxRemoteWaitSeconds(callerMcpTimeoutSeconds?: number): number {
  if (!callerMcpTimeoutSeconds) return MAX_WAIT_SECONDS;
  const callerCap = Math.max(10, Math.floor(callerMcpTimeoutSeconds) - 30);
  return Math.min(MAX_WAIT_SECONDS, callerCap);
}

function serverArg(servers: readonly ServerInfo[]): Record<string, unknown> {
  return {
    server: {
      type: 'string',
      description: `Target server alias or id: ${servers.map(item => item.alias || item.id).join(', ')}.${servers.length === 1 ? ' May be omitted.' : ''}`,
    },
  };
}

export function buildRemoteTools(servers: readonly ServerInfo[], options?: { maxWaitSeconds?: number }): ToolDefinition[] {
  if (!servers.length) return [];
  const maxWait = options?.maxWaitSeconds ?? MAX_WAIT_SECONDS;
  const listSummary = servers.map(item => `${item.alias || item.id} (${item.name}${item.note ? `: ${item.note}` : ''})`).join(', ');
  const aliases = servers.map(item => item.alias || item.id);
  const serverRequired = servers.length > 1 ? ['server'] : [];
  const waitDescription = `Seconds to wait for the command to finish in this call (0-${maxWait}, default ${Math.min(DEFAULT_WAIT_SECONDS, maxWait)}; 0 starts it in the background). A still-running job returns a jobId you can remote_wait or remote_read; completion is also delivered as a message unless notifyOnExit is false.`;
  return [
    {
      name: 'remote_list',
      description: 'List the linked servers explicitly granted to this conversation, with online/permission status, platform, project directories, shell/toolchain environment, protocol capabilities and running jobs.',
      inputSchema: object({
        ...serverArg(servers),
        refresh: { type: 'boolean', description: 'Skip the target\'s cached toolchain probe and rediscover it.' },
      }),
    },
    {
      name: 'remote_exec',
      description: `Run a command on one of the linked servers granted to this conversation (${listSummary}) over its Riffet tunnel. Give exactly one of command (shell string) or argv (direct exec, no shell parsing). Short commands return their output inline; long-running ones become a managed background job with a jobId, full spooled logs and an automatic completion notice.`,
      inputSchema: object({
        ...serverArg(servers),
        command: { type: 'string', description: 'Shell command to run (mutually exclusive with argv).' },
        argv: { type: 'array', items: { type: 'string' }, description: 'Executable plus arguments, run directly without a shell (mutually exclusive with command).' },
        cwd: { type: 'string', description: 'Working directory on the target (~ expands to its home directory). Defaults to home.' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra environment variables for the process.' },
        shell: { type: 'string', enum: [...SHELL_CHOICES], description: 'Shell for command strings. Defaults to bash -lc when available, else sh -lc (never zsh by default).' },
        stdin: { type: 'string', description: 'Optional text written to the process stdin, then closed.' },
        tty: {
          description: 'Run in an interactive PTY (requires the target to advertise pty-jobs-v1). true uses 120x40; an object sets cols (20-400, default 120) and rows (5-200, default 40). Keep the job alive and drive it with remote_input.',
          oneOf: [
            { type: 'boolean' },
            {
              type: 'object',
              properties: {
                cols: { type: 'integer', minimum: 20, maximum: 400 },
                rows: { type: 'integer', minimum: 5, maximum: 200 },
              },
              additionalProperties: false,
            },
          ],
        },
        label: { type: 'string', description: 'Short human label shown on the timeline and completion notice.' },
        waitSeconds: { type: 'integer', minimum: 0, maximum: maxWait, description: waitDescription },
        timeoutSeconds: { type: 'integer', minimum: 1, maximum: MAX_TIMEOUT_SECONDS, description: `Maximum remote process lifetime in seconds (1-${MAX_TIMEOUT_SECONDS}, default ${DEFAULT_TIMEOUT_SECONDS}).` },
        notifyOnExit: { type: 'boolean', description: 'Deliver a completion message when a background job finishes (default true).' },
      }, serverRequired),
    },
    {
      name: 'remote_input',
      description: 'Send input to an interactive PTY remote job started with remote_exec({ tty }). Write keystrokes with data (use escape sequences such as "\\x03" for Ctrl-C), resize the terminal with resize, or set eof true to close stdin. Combine remote_read/remote_wait to observe the screen.',
      inputSchema: object({
        ...serverArg(servers),
        jobId: { type: 'string', description: 'Job id returned by the tty remote_exec.' },
        data: { type: 'string', description: 'UTF-8 text or escape sequences to write to the PTY.' },
        eof: { type: 'boolean', description: 'Close the job stdin after this call.' },
        resize: {
          type: 'object',
          properties: {
            cols: { type: 'integer', minimum: 20, maximum: 400 },
            rows: { type: 'integer', minimum: 5, maximum: 200 },
          },
          required: ['cols', 'rows'],
          additionalProperties: false,
          description: 'New terminal size in columns/rows.',
        },
      }, [...serverRequired, 'jobId']),
    },
    {
      name: 'remote_wait',
      description: 'Wait up to waitSeconds for a remote job to finish or produce new output. Holding the foreground wait suppresses the automatic completion message for this job.',
      inputSchema: object({
        ...serverArg(servers),
        jobId: { type: 'string', description: 'Job id returned by remote_exec.' },
        waitSeconds: { type: 'integer', minimum: 0, maximum: maxWait, description: `Seconds to block (0-${maxWait}, default ${Math.min(DEFAULT_WAIT_SECONDS, maxWait)}).` },
        fromOffset: { type: 'integer', minimum: 0, description: 'Only return once merged output passes this byte offset.' },
      }, [...serverRequired, 'jobId']),
    },
    {
      name: 'remote_read',
      description: 'Read a remote job\'s spooled log directly on the target: page by byte offset, read the newest tail lines, or grep with regex and context. ANSI sequences are stripped by default.',
      inputSchema: object({
        ...serverArg(servers),
        jobId: { type: 'string', description: 'Job id returned by remote_exec.' },
        stream: { type: 'string', enum: [...STREAM_CHOICES], description: 'Which stream to read (default merged).' },
        mode: { type: 'string', enum: [...MODE_CHOICES], description: 'Read mode (inferred as grep when pattern is given, else tail).' },
        offset: { type: 'integer', minimum: 0, description: 'Byte offset for offset mode (use nextOffset from the previous page).' },
        limitBytes: { type: 'integer', minimum: 1, maximum: LINK_BUDGET.execReadMaxBytes, description: `Max bytes per offset/grep read (default ${LINK_BUDGET.execReadDefaultBytes}, max ${LINK_BUDGET.execReadMaxBytes}).` },
        tailLines: { type: 'integer', minimum: 1, maximum: 1000, description: 'Number of newest lines for tail mode (default 100).' },
        pattern: { type: 'string', maxLength: 4096, description: 'Regular expression for grep mode.' },
        contextLines: { type: 'integer', minimum: 0, maximum: 10, description: 'Context lines around each grep match (default 2).' },
        maxMatches: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum grep matches (default 50).' },
        stripAnsi: { type: 'boolean', description: 'Strip ANSI escape sequences (default true).' },
      }, [...serverRequired, 'jobId']),
    },
    {
      name: 'remote_stop',
      description: 'Stop a remote job with SIGINT/SIGTERM (default), escalating to SIGKILL for the whole process group after the grace period. The log stays readable during the retention window.',
      inputSchema: object({
        ...serverArg(servers),
        jobId: { type: 'string', description: 'Job id returned by remote_exec.' },
        signal: { type: 'string', enum: [...SIGNAL_CHOICES], description: 'Signal to send first (default SIGTERM).' },
      }, [...serverRequired, 'jobId']),
    },
    {
      name: 'remote_transfer',
      description: 'Stream a single file directly between this server and a granted linked server over the Riffet HTTP/2 tunnel (push or pull), with SHA-256 verification and atomic write. File bytes never enter model context.',
      inputSchema: object({
        ...serverArg(servers),
        direction: { type: 'string', enum: ['push', 'pull'], description: '"push" sends localPath to remotePath; "pull" downloads remotePath to localPath.' },
        localPath: { type: 'string', description: 'Path on this server (relative to the current project directory, or absolute / ~).' },
        remotePath: { type: 'string', description: 'Path on the target server (~ expands to its home directory).' },
        overwrite: { type: 'boolean', description: 'Replace an existing destination file (default true).' },
      }, [...serverRequired, 'direction', 'localPath', 'remotePath']),
    },
    {
      name: 'remote_sync',
      description: 'Incrementally synchronize a directory between this server and a granted linked server over the Riffet HTTP/2 tunnel (2-RTT manifest delta + streaming tar/zstd). Respects .gitignore and excludes .git/node_modules/build/.gradle/DerivedData by default.',
      inputSchema: object({
        ...serverArg(servers),
        direction: { type: 'string', enum: ['push', 'pull'], description: '"push" syncs localDir -> remoteDir; "pull" syncs remoteDir -> localDir.' },
        localDir: { type: 'string', description: 'Directory on this server (relative to current project directory, or absolute / ~).' },
        remoteDir: { type: 'string', description: 'Directory on the target server (~ expands to its home directory).' },
        exclude: { type: 'array', items: { type: 'string' }, description: 'Extra glob/segment exclude patterns.' },
        useGitignore: { type: 'boolean', description: 'Respect .gitignore rules when scanning the source directory (default true).' },
        delete: { type: 'boolean', description: 'Delete non-excluded files on the destination that are absent from source (default false).' },
        dryRun: { type: 'boolean', description: 'Only compute and return the sync plan without transferring or deleting files.' },
      }, [...serverRequired, 'direction', 'localDir', 'remoteDir']),
    },
  ];
}

export interface CallRemoteOptions {
  maxWaitSeconds?: number;
  delivery?: RemoteJobDelivery;
  projectCwd?: string;
}

export async function callRemoteTool(
  links: LinkedServersSource | undefined,
  allowed: readonly ServerInfo[],
  session: Session,
  name: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
  options?: CallRemoteOptions,
): Promise<Record<string, unknown>> {
  if (!links || !allowed.length) {
    throw new AppError('TOOL_NOT_AVAILABLE', `${name} is not available in this conversation; grant a linked server in Skills & Tools first`);
  }
  const origin = `session:${session.id.slice(0, 8)}`;
  const maxWait = options?.maxWaitSeconds ?? MAX_WAIT_SECONDS;
  const delivery = options?.delivery;

  if (name === 'remote_list') return remoteList(links, allowed, input, signal, origin);

  const target = resolveTarget(allowed, input);
  const serverRef = { id: target.id, alias: target.alias || target.id, name: target.name };

  if (name === 'remote_exec') return remoteExec(links, target, input, signal, origin, maxWait, delivery, session.id);
  if (name === 'remote_input') return remoteInput(links, target, input, signal, origin, serverRef);
  if (name === 'remote_wait') return remoteWait(links, target, input, signal, origin, maxWait, delivery, session.id, serverRef);
  if (name === 'remote_read') return remoteRead(links, target, input, signal, origin, delivery, session.id, serverRef);
  if (name === 'remote_stop') return remoteStop(links, target, input, signal, origin, delivery, session.id, serverRef);
  if (name === 'remote_transfer') return remoteTransfer(links, target, input, signal, origin, options?.projectCwd, serverRef);
  if (name === 'remote_sync') return remoteSync(links, target, input, signal, origin, options?.projectCwd, serverRef);
  throw new AppError('TOOL_NOT_AVAILABLE', `${name} is not a remote tool`);
}

// --------------------------------------------------------------------------- remote_list

async function remoteList(
  links: LinkedServersSource,
  allowed: readonly ServerInfo[],
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
  origin: string,
): Promise<Record<string, unknown>> {
  const refresh = input.refresh === true;
  const rawServer = typeof input.server === 'string' ? input.server.trim() : '';
  const selected = rawServer ? allowed.filter(item => matchesServer(item, rawServer)) : allowed;
  if (rawServer && !selected.length) {
    throw new AppError('REMOTE_NOT_ALLOWED', `Server "${rawServer}" is not granted to this conversation. Allowed: ${allowed.map(item => item.alias || item.id).join(', ')}`);
  }

  const servers = await Promise.all(selected.map(async (server) => {
    const healthy = server.online && server.outbound && server.compatible;
    let projects: Array<{ name: string; cwd: string }> | undefined;
    let info: RemoteServerInfo | undefined;
    let jobs: RemoteJobStartResult[] | undefined;
    if (healthy) {
      const [projectsRes, infoRes, jobsRes] = await Promise.all([
        links.requestJson<{ projects?: Array<{ name: string; cwd: string; archivedAt?: string; system?: string }> }>(
          server.id, 'GET', '/api/projects', undefined, { signal, timeoutMs: 5_000, origin },
        ).catch(() => undefined),
        links.requestJson<RemoteServerInfo>(
          server.id, 'GET', `/api/remote/info${refresh ? '?refresh=1' : ''}`, undefined, { signal, timeoutMs: LINK_BUDGET.controlMs, origin },
        ).catch(() => undefined),
        links.requestJson<{ jobs?: RemoteJobStartResult[] }>(
          server.id, 'GET', '/api/remote/jobs', undefined, { signal, timeoutMs: LINK_BUDGET.controlMs, origin },
        ).catch(() => undefined),
      ]);
      if (Array.isArray(projectsRes?.projects)) {
        projects = projectsRes.projects.filter(item => !item.archivedAt && !item.system).slice(0, 32).map(item => ({ name: item.name, cwd: item.cwd }));
      }
      info = infoRes;
      jobs = jobsRes?.jobs;
    }
    const activeJobs = (jobs ?? []).filter(job => job.status === 'running');
    return {
      id: server.id,
      alias: server.alias || server.id,
      name: server.name,
      online: server.online,
      outbound: server.outbound,
      compatible: server.compatible,
      ...(server.platform ? { platform: server.platform } : {}),
      ...(server.note ? { note: server.note } : {}),
      ...(projects ? { projects } : {}),
      ...(info ? {
        env: {
          os: info.platform.os,
          arch: info.platform.arch,
          ...(info.platform.release ? { release: info.platform.release } : {}),
          cpus: info.platform.cpus,
          memoryGiB: info.platform.memoryGiB,
          defaultShell: info.shell.default,
          shells: info.shell.available,
          homeDir: info.homeDir,
          tmpDir: info.tmpDir,
          ...(info.diskFreeGiB !== undefined ? { diskFreeGiB: info.diskFreeGiB } : {}),
        },
        capabilities: info.capabilities,
        toolchains: info.toolchains,
        activeJobs,
      } : {}),
    };
  }));
  return { servers };
}

// --------------------------------------------------------------------------- remote_exec

async function remoteExec(
  links: LinkedServersSource,
  target: ServerInfo,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
  origin: string,
  maxWait: number,
  delivery: RemoteJobDelivery | undefined,
  sessionId: string,
): Promise<Record<string, unknown>> {
  const hasCommand = typeof input.command === 'string' && input.command.length > 0;
  const hasArgv = Array.isArray(input.argv);
  if (hasCommand === hasArgv) throw new AppError('INVALID_ARGUMENT', 'Provide exactly one of command or argv');
  const command = hasCommand ? (input.command as string) : undefined;
  const argv = hasArgv ? (input.argv as unknown[]) : undefined;
  if (command !== undefined && !command.trim()) throw new AppError('INVALID_ARGUMENT', 'command must be a non-empty string');
  if (argv !== undefined && (!argv.length || argv.some(arg => typeof arg !== 'string' || !arg.length))) {
    throw new AppError('INVALID_ARGUMENT', 'argv must be a non-empty array of non-empty strings');
  }

  const cwd = optionalString(input.cwd, 'cwd');
  const label = optionalString(input.label, 'label');
  if (input.stdin !== undefined && input.stdin !== null && typeof input.stdin !== 'string') {
    throw new AppError('INVALID_ARGUMENT', 'stdin must be a string');
  }
  const stdin = typeof input.stdin === 'string' ? input.stdin : undefined;
  const shell = parseEnum(input.shell, SHELL_CHOICES, 'shell');
  const env = parseEnv(input.env);
  const tty = parseTtyParam(input.tty);
  const notifyOnExit = parseBoolean(input.notifyOnExit, 'notifyOnExit', true);

  const waitSeconds = parseBoundedNumber(input.waitSeconds, 0, maxWait, Math.min(DEFAULT_WAIT_SECONDS, maxWait), 'waitSeconds');
  const timeoutSeconds = parseBoundedNumber(input.timeoutSeconds, 1, MAX_TIMEOUT_SECONDS, DEFAULT_TIMEOUT_SECONDS, 'timeoutSeconds');

  const body: RemoteJobStartRequest = {
    ...(command !== undefined ? { command } : { argv: argv as string[] }),
    ...(cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
    ...(shell ? { shell } : {}),
    ...(stdin !== undefined ? { stdin } : {}),
    ...(tty !== undefined ? { tty } : {}),
    ...(label ? { label } : {}),
    waitMs: waitSeconds * 1000,
    timeoutMs: timeoutSeconds * 1000,
  };

  let result: RemoteJobStartResult;
  try {
    result = await links.requestJson<RemoteJobStartResult>(target.id, 'POST', '/api/remote/jobs', body, {
      signal, timeoutMs: waitSeconds * 1000 + 15_000, origin,
    });
  } catch (error) {
    // A 404 or 403 LINK_FORBIDDEN (unregistered route in an older peer's policy.ts; never LINK_INBOUND_DISABLED)
    // means the peer predates exec-jobs-v1: fall back to the legacy synchronous endpoint for shell commands.
    if (isUnsupportedEndpoint(error)) {
      if (tty !== undefined) {
        throw new AppError('REMOTE_CAPABILITY_UNSUPPORTED', 'The linked server does not support interactive PTY jobs (pty-jobs-v1); upgrade the peer server', 501);
      }
      if (command === undefined) throw new AppError('REMOTE_CAPABILITY_UNSUPPORTED', 'The linked server does not support argv jobs (exec-jobs-v1); use command instead');
      const legacyTimeoutMs = Math.min(timeoutSeconds * 1000, LINK_BUDGET.execLegacyTimeoutMaxMs);
      const legacy = await links.requestJson<RemoteExecResult>(target.id, 'POST', '/api/remote/exec', {
        command, ...(cwd ? { cwd } : {}), timeoutMs: legacyTimeoutMs,
      }, { signal, timeoutMs: legacyTimeoutMs + 10_000, origin });
      return {
        server: { id: target.id, alias: target.alias || target.id, name: target.name },
        legacyFallback: true,
        status: legacy.timedOut ? 'timed_out' : 'exited',
        ...legacy,
      };
    }
    throw error;
  }

  if (result.status === 'running' && notifyOnExit && delivery) {
    delivery.track({
      sessionId,
      serverId: target.id,
      serverLabel: target.name || target.alias || target.id,
      jobId: result.jobId,
      command: command ?? (argv as string[]).join(' '),
      ...(label ? { label } : {}),
    });
  }

  return { server: { id: target.id, alias: target.alias || target.id, name: target.name }, ...result };
}

// --------------------------------------------------------------------------- remote_wait

async function remoteWait(
  links: LinkedServersSource,
  target: ServerInfo,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
  origin: string,
  maxWait: number,
  delivery: RemoteJobDelivery | undefined,
  sessionId: string,
  serverRef: { id: string; alias: string; name: string },
): Promise<Record<string, unknown>> {
  const jobId = requireJobId(input);
  const waitSeconds = parseBoundedNumber(input.waitSeconds, 0, maxWait, Math.min(DEFAULT_WAIT_SECONDS, maxWait), 'waitSeconds');
  const fromOffset = input.fromOffset === undefined ? undefined : parseNonNegativeInt(input.fromOffset, 'fromOffset');
  const body: RemoteJobWaitRequest = {
    waitMs: waitSeconds * 1000,
    ...(fromOffset !== undefined ? { fromOffset } : {}),
  };

  const releaseLease = delivery?.acquireForeground(sessionId, target.id, jobId);
  try {
    const result = await links.requestJson<RemoteJobStartResult>(target.id, 'POST', `/api/remote/jobs/${encodeURIComponent(jobId)}/wait`, body, {
      signal, timeoutMs: waitSeconds * 1000 + 15_000, origin,
    });
    if (result.status !== 'running') delivery?.consume(sessionId, target.id, jobId);
    return { server: serverRef, ...result };
  } catch (error) {
    if (error instanceof AppError && error.code === 'REMOTE_JOB_NOT_FOUND') delivery?.consume(sessionId, target.id, jobId);
    throw error;
  } finally {
    releaseLease?.();
  }
}

// --------------------------------------------------------------------------- remote_read

async function remoteRead(
  links: LinkedServersSource,
  target: ServerInfo,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
  origin: string,
  delivery: RemoteJobDelivery | undefined,
  sessionId: string,
  serverRef: { id: string; alias: string; name: string },
): Promise<Record<string, unknown>> {
  const jobId = requireJobId(input);
  const params = new URLSearchParams();
  const stream = parseEnum(input.stream, STREAM_CHOICES, 'stream');
  const mode = parseEnum(input.mode, MODE_CHOICES, 'mode');
  if (stream) params.set('stream', stream);
  if (mode) params.set('mode', mode);
  if (input.offset !== undefined) params.set('offset', String(parseNonNegativeInt(input.offset, 'offset')));
  if (input.limitBytes !== undefined) params.set('limit', String(parseBoundedNumber(input.limitBytes, 1, LINK_BUDGET.execReadMaxBytes, LINK_BUDGET.execReadDefaultBytes, 'limitBytes')));
  if (input.tailLines !== undefined) params.set('tailLines', String(parseBoundedNumber(input.tailLines, 1, 1000, 100, 'tailLines')));
  if (typeof input.pattern === 'string' && input.pattern) params.set('pattern', input.pattern);
  if (input.contextLines !== undefined) params.set('contextLines', String(parseBoundedNumber(input.contextLines, 0, 10, 2, 'contextLines')));
  if (input.maxMatches !== undefined) params.set('maxMatches', String(parseBoundedNumber(input.maxMatches, 1, 200, 50, 'maxMatches')));
  if (input.stripAnsi === true || input.stripAnsi === false) params.set('stripAnsi', String(input.stripAnsi));

  const query = params.toString();
  const releaseLease = delivery?.acquireForeground(sessionId, target.id, jobId);
  try {
    const result = await links.requestJson<RemoteJobLogResult>(
      target.id, 'GET', `/api/remote/jobs/${encodeURIComponent(jobId)}/log${query ? `?${query}` : ''}`, undefined,
      { signal, timeoutMs: LINK_BUDGET.controlMs, origin },
    );
    if (result.status !== 'running') delivery?.consume(sessionId, target.id, jobId);
    return { server: serverRef, ...result };
  } catch (error) {
    if (error instanceof AppError && error.code === 'REMOTE_JOB_NOT_FOUND') delivery?.consume(sessionId, target.id, jobId);
    throw error;
  } finally {
    releaseLease?.();
  }
}

// --------------------------------------------------------------------------- remote_stop

async function remoteStop(
  links: LinkedServersSource,
  target: ServerInfo,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
  origin: string,
  delivery: RemoteJobDelivery | undefined,
  sessionId: string,
  serverRef: { id: string; alias: string; name: string },
): Promise<Record<string, unknown>> {
  const jobId = requireJobId(input);
  const stopSignal = parseEnum(input.signal, SIGNAL_CHOICES, 'signal');
  const body: RemoteJobStopRequest = { ...(stopSignal ? { signal: stopSignal } : {}) };
  const releaseLease = delivery?.acquireForeground(sessionId, target.id, jobId);
  try {
    const result = await links.requestJson<RemoteJobStartResult>(target.id, 'POST', `/api/remote/jobs/${encodeURIComponent(jobId)}/stop`, body, {
      signal, timeoutMs: LINK_BUDGET.controlMs + 10_000, origin,
    });
    if (result.status !== 'running') delivery?.consume(sessionId, target.id, jobId);
    return { server: serverRef, ...result };
  } catch (error) {
    if (error instanceof AppError && error.code === 'REMOTE_JOB_NOT_FOUND') delivery?.consume(sessionId, target.id, jobId);
    throw error;
  } finally {
    releaseLease?.();
  }
}

// --------------------------------------------------------------------------- remote_input

async function remoteInput(
  links: LinkedServersSource,
  target: ServerInfo,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
  origin: string,
  serverRef: { id: string; alias: string; name: string },
): Promise<Record<string, unknown>> {
  const jobId = requireJobId(input);
  const body: RemoteJobInputRequest = {};

  if (input.data !== undefined && input.data !== null) {
    if (typeof input.data !== 'string') throw new AppError('INVALID_ARGUMENT', 'data must be a string');
    body.data = input.data;
  }
  if (input.eof !== undefined && input.eof !== null) {
    if (typeof input.eof !== 'boolean') throw new AppError('INVALID_ARGUMENT', 'eof must be a boolean');
    body.eof = input.eof;
  }
  if (input.resize !== undefined && input.resize !== null) {
    if (typeof input.resize !== 'object' || Array.isArray(input.resize)) {
      throw new AppError('INVALID_ARGUMENT', 'resize must be an object with cols and rows');
    }
    const resize = input.resize as Record<string, unknown>;
    body.resize = {
      cols: parseBoundedNumber(resize.cols, 20, 400, 120, 'resize.cols'),
      rows: parseBoundedNumber(resize.rows, 5, 200, 40, 'resize.rows'),
    };
  }

  if (body.data === undefined && body.eof === undefined && body.resize === undefined) {
    throw new AppError('INVALID_ARGUMENT', 'Provide at least one of data, eof or resize');
  }

  let result: { jobId: string; status: RemoteJobStatus; writtenBytes: number };
  try {
    result = await links.requestJson<{ jobId: string; status: RemoteJobStatus; writtenBytes: number }>(
      target.id, 'POST', `/api/remote/jobs/${encodeURIComponent(jobId)}/input`, body,
      { signal, timeoutMs: LINK_BUDGET.controlMs, origin },
    );
  } catch (error) {
    // A 404 (route absent on a pre-pty peer) or LINK_FORBIDDEN (policy does not serve it) means the
    // peer predates pty-jobs-v1; map both to the capability error like the remote_exec fallback.
    if (isUnsupportedEndpoint(error)) {
      throw new AppError('REMOTE_CAPABILITY_UNSUPPORTED', 'The linked server does not support interactive PTY input (pty-jobs-v1); upgrade the peer server', 501);
    }
    throw error;
  }
  return { server: serverRef, ...result };
}

// --------------------------------------------------------------------------- remote_transfer & remote_sync

function isUnsupportedEndpoint(error: unknown): boolean {
  return error instanceof AppError && (error.statusCode === 404 || error.code === 'LINK_FORBIDDEN');
}

function resolveLocalPath(raw: unknown, projectCwd: string | undefined, name: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || trimmed.includes('\0')) throw new AppError('INVALID_ARGUMENT', `${name} must be a non-empty path`);
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return resolve(homedir(), trimmed.slice(2));
  if (isAbsolute(trimmed)) return resolve(trimmed);
  if (!projectCwd) throw new AppError('INVALID_ARGUMENT', `Specify an absolute ${name} or attach this session to a project`);
  return resolve(projectCwd, trimmed);
}

async function readStreamJson<T>(res: RemoteLinkStream): Promise<T> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of res.stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > LINK_BUDGET.controlResponseBytes) {
      res.destroy();
      throw new AppError('LINK_RESPONSE_TOO_LARGE', 'Linked server response exceeded JSON cap', 502);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let parsed: unknown = {};
  if (text) {
    try { parsed = JSON.parse(text); } catch {
      throw new AppError('LINK_FAILED', `Linked server returned invalid JSON (HTTP ${res.status})`, 502);
    }
  }
  if (res.status === 404 || (res.status === 403 && (parsed as { error?: { code?: string } })?.error?.code === 'LINK_FORBIDDEN')) {
    const errBody = (parsed as { error?: { code?: string; message?: string } })?.error;
    if (!errBody?.code || errBody.code === 'LINK_FORBIDDEN') {
      throw new AppError('REMOTE_CAPABILITY_UNSUPPORTED', 'The linked server does not support this Remote Exec 2.0 capability yet; upgrade the peer server', 501);
    }
    throw new AppError(errBody.code, errBody.message || 'Not found', 404);
  }
  if (res.status < 200 || res.status >= 300) {
    const errBody = (parsed as { error?: { code?: string; message?: string } })?.error;
    throw new AppError(errBody?.code || 'LINK_FAILED', errBody?.message || `Linked server answered HTTP ${res.status}`, res.status);
  }
  return parsed as T;
}

function headerStr(headers: IncomingHttpHeaders, key: string): string | undefined {
  const val = headers[key];
  return Array.isArray(val) ? val[0] : val;
}

async function remoteTransfer(
  links: LinkedServersSource,
  target: ServerInfo,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
  origin: string,
  projectCwd: string | undefined,
  serverRef: { id: string; alias: string; name: string },
): Promise<Record<string, unknown>> {
  if (!links.requestStream) throw new AppError('TOOL_NOT_AVAILABLE', 'Link streaming is unavailable on this server');
  const direction = parseEnum(input.direction, ['push', 'pull'] as const, 'direction');
  if (!direction) throw new AppError('INVALID_ARGUMENT', 'direction must be push or pull');
  const localPath = resolveLocalPath(input.localPath, projectCwd, 'localPath');
  const remotePath = typeof input.remotePath === 'string' && input.remotePath.trim() ? input.remotePath.trim() : '';
  if (!remotePath) throw new AppError('INVALID_ARGUMENT', 'remotePath is required');
  const overwrite = parseBoolean(input.overwrite, 'overwrite', true);
  const preferredEncoding: TransferEncoding = supportsZstd() ? 'zstd' : 'gzip';

  if (direction === 'push') {
    const dl = await openRemoteFileDownload(localPath, { encoding: preferredEncoding });
    const params = new URLSearchParams({
      path: remotePath,
      overwrite: String(overwrite),
      mode: String(dl.mode),
      encoding: dl.encoding,
      sha256: dl.sha256,
    });
    const res = await links.requestStream(target.id, 'PUT', `/api/remote/files?${params.toString()}`, {
      headers: { 'content-type': 'application/octet-stream' },
      body: dl.stream,
      signal,
      timeoutMs: LINK_BUDGET.controlMs * 6,
      origin,
    });
    const uploaded = await readStreamJson<{ path: string; bytes: number; sha256: string; durationMs: number }>(res);
    return {
      server: serverRef,
      direction: 'push',
      localPath: dl.path,
      remotePath: uploaded.path,
      bytes: uploaded.bytes,
      sha256: uploaded.sha256,
      durationMs: uploaded.durationMs,
    };
  }

  // direction === 'pull'
  const params = new URLSearchParams({ path: remotePath, encoding: preferredEncoding });
  const res = await links.requestStream(target.id, 'GET', `/api/remote/files?${params.toString()}`, {
    signal,
    timeoutMs: LINK_BUDGET.controlMs * 3,
    origin,
  });
  if (res.status < 200 || res.status >= 300) {
    await readStreamJson(res);
  }
  const encoding = (headerStr(res.headers, 'x-riffet-encoding') as TransferEncoding | undefined) ?? 'identity';
  const expectedSha256 = headerStr(res.headers, 'x-riffet-sha256');
  const rawMode = headerStr(res.headers, 'x-riffet-mode');
  const mode = rawMode && /^\d+$/.test(rawMode) ? Number(rawMode) : undefined;
  const saved = await receiveRemoteFileUpload(localPath, res.stream, {
    overwrite,
    ...(mode !== undefined ? { mode } : {}),
    ...(expectedSha256 ? { expectedSha256 } : {}),
    encoding,
    signal,
  });
  return {
    server: serverRef,
    direction: 'pull',
    localPath: saved.path,
    remotePath,
    bytes: saved.bytes,
    sha256: saved.sha256,
    durationMs: saved.durationMs,
  };
}

async function remoteSync(
  links: LinkedServersSource,
  target: ServerInfo,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
  origin: string,
  projectCwd: string | undefined,
  serverRef: { id: string; alias: string; name: string },
): Promise<Record<string, unknown>> {
  if (!links.requestStream) throw new AppError('TOOL_NOT_AVAILABLE', 'Link streaming is unavailable on this server');
  const startedAt = Date.now();
  const direction = parseEnum(input.direction, ['push', 'pull'] as const, 'direction');
  if (!direction) throw new AppError('INVALID_ARGUMENT', 'direction must be push or pull');
  const localDir = resolveLocalPath(input.localDir, projectCwd, 'localDir');
  const remoteDir = typeof input.remoteDir === 'string' && input.remoteDir.trim() ? input.remoteDir.trim() : '';
  if (!remoteDir) throw new AppError('INVALID_ARGUMENT', 'remoteDir is required');
  const useGitignore = parseBoolean(input.useGitignore, 'useGitignore', true);
  const del = parseBoolean(input.delete, 'delete', false);
  const dryRun = parseBoolean(input.dryRun, 'dryRun', false);
  let exclude: string[] | undefined;
  if (input.exclude !== undefined && input.exclude !== null) {
    if (!Array.isArray(input.exclude) || input.exclude.some(v => typeof v !== 'string')) {
      throw new AppError('INVALID_ARGUMENT', 'exclude must be an array of strings');
    }
    exclude = input.exclude as string[];
  }
  const preferredEncoding: TransferEncoding = supportsZstd() ? 'zstd' : 'gzip';

  if (direction === 'push') {
    const scan = await scanSyncManifest(localDir, { exclude, useGitignore, signal });
    let plan: RemoteSyncPlanResult;
    try {
      plan = await links.requestJson<RemoteSyncPlanResult>(target.id, 'POST', '/api/remote/sync/plan', {
        remoteDir,
        entries: scan.entries,
        ...(exclude ? { exclude } : {}),
        delete: del,
      }, { signal, timeoutMs: 60_000, origin });
    } catch (error) {
      if (isUnsupportedEndpoint(error)) {
        throw new AppError('REMOTE_CAPABILITY_UNSUPPORTED', 'The linked server does not support dir-sync-v1 yet; upgrade the peer server', 501);
      }
      throw error;
    }

    let sendPaths = [...plan.send];
    if (plan.hashCheck.length) {
      const [localHashes, remoteHashesRes] = await Promise.all([
        computeManifestHashes(scan.root, plan.hashCheck),
        links.requestJson<{ hashes: Record<string, string> }>(target.id, 'POST', '/api/remote/sync/hashes', {
          remoteDir,
          paths: plan.hashCheck,
        }, { signal, timeoutMs: 60_000, origin }),
      ]);
      for (const rel of plan.hashCheck) {
        if (!localHashes[rel] || localHashes[rel] !== remoteHashesRes.hashes[rel]) sendPaths.push(rel);
      }
    }

    if (dryRun) {
      return {
        server: serverRef,
        direction: 'push',
        dryRun: true,
        localDir: scan.root,
        remoteDir,
        filesScanned: scan.entries.length,
        filesToTransfer: sendPaths.length,
        filesToDelete: plan.delete.length,
        unchanged: scan.entries.length - sendPaths.length,
        sampleChanged: sendPaths.slice(0, 30),
        sampleDeleted: plan.delete.slice(0, 30),
        ...(scan.skippedSymlinks.length ? { skippedSymlinks: scan.skippedSymlinks } : {}),
        durationMs: Date.now() - startedAt,
      };
    }

    let applied: RemoteSyncApplyResult = { filesTransferred: 0, filesDeleted: 0, rawBytes: 0, wireBytes: 0, durationMs: 0 };
    if (sendPaths.length) {
      const packed = packSyncArchive(scan.root, sendPaths, { encoding: preferredEncoding, signal });
      const params = new URLSearchParams({ remoteDir, encoding: packed.encoding });
      const res = await links.requestStream(target.id, 'POST', `/api/remote/sync/apply?${params.toString()}`, {
        headers: { 'content-type': 'application/x-tar' },
        body: packed.stream,
        signal,
        timeoutMs: 60_000,
        origin,
      });
      applied = await readStreamJson<RemoteSyncApplyResult>(res);
      await packed.stats.catch(() => undefined);
    }

    let filesDeleted = applied.filesDeleted;
    if (del && plan.delete.length) {
      const delRes = await links.requestJson<{ filesDeleted: number }>(target.id, 'POST', '/api/remote/sync/delete', {
        remoteDir,
        paths: plan.delete,
      }, { signal, timeoutMs: 30_000, origin });
      filesDeleted += delRes.filesDeleted;
    }

    return {
      server: serverRef,
      direction: 'push',
      dryRun: false,
      localDir: scan.root,
      remoteDir,
      filesScanned: scan.entries.length,
      filesTransferred: applied.filesTransferred,
      filesDeleted,
      rawBytes: applied.rawBytes,
      wireBytes: applied.wireBytes,
      sampleChanged: sendPaths.slice(0, 30),
      ...(scan.skippedSymlinks.length || applied.skippedSymlinks?.length
        ? { skippedSymlinks: [...new Set([...scan.skippedSymlinks, ...(applied.skippedSymlinks ?? [])])] }
        : {}),
      durationMs: Date.now() - startedAt,
    };
  }

  // direction === 'pull'
  let remoteManifest: { entries: RemoteSyncManifestEntry[]; skippedSymlinks?: string[] };
  try {
    remoteManifest = await links.requestJson<{ entries: RemoteSyncManifestEntry[]; skippedSymlinks?: string[] }>(
      target.id, 'POST', '/api/remote/sync/manifest', {
        remoteDir,
        ...(exclude ? { exclude } : {}),
        useGitignore,
      }, { signal, timeoutMs: 60_000, origin },
    );
  } catch (error) {
    if (isUnsupportedEndpoint(error)) {
      throw new AppError('REMOTE_CAPABILITY_UNSUPPORTED', 'The linked server does not support dir-sync-v1 yet; upgrade the peer server', 501);
    }
    throw error;
  }

  const plan = await planRemoteSync({
    remoteDir: localDir,
    entries: remoteManifest.entries,
    ...(exclude ? { exclude } : {}),
    delete: del,
  });

  let pullPaths = [...plan.send];
  if (plan.hashCheck.length) {
    const [localHashes, remoteHashesRes] = await Promise.all([
      computeManifestHashes(localDir, plan.hashCheck),
      links.requestJson<{ hashes: Record<string, string> }>(target.id, 'POST', '/api/remote/sync/hashes', {
        remoteDir,
        paths: plan.hashCheck,
      }, { signal, timeoutMs: 60_000, origin }),
    ]);
    for (const rel of plan.hashCheck) {
      if (!remoteHashesRes.hashes[rel] || localHashes[rel] !== remoteHashesRes.hashes[rel]) pullPaths.push(rel);
    }
  }

  if (dryRun) {
    return {
      server: serverRef,
      direction: 'pull',
      dryRun: true,
      localDir,
      remoteDir,
      filesScanned: remoteManifest.entries.length,
      filesToTransfer: pullPaths.length,
      filesToDelete: plan.delete.length,
      unchanged: remoteManifest.entries.length - pullPaths.length,
      sampleChanged: pullPaths.slice(0, 30),
      sampleDeleted: plan.delete.slice(0, 30),
      ...(remoteManifest.skippedSymlinks?.length ? { skippedSymlinks: remoteManifest.skippedSymlinks } : {}),
      durationMs: Date.now() - startedAt,
    };
  }

  let applied: RemoteSyncApplyResult = { filesTransferred: 0, filesDeleted: 0, rawBytes: 0, wireBytes: 0, durationMs: 0 };
  if (pullPaths.length || (del && plan.delete.length)) {
    if (pullPaths.length) {
      const payload = Buffer.from(JSON.stringify({ remoteDir, paths: pullPaths, encoding: preferredEncoding }), 'utf8');
      const res = await links.requestStream(target.id, 'POST', '/api/remote/sync/pack', {
        headers: { 'content-type': 'application/json' },
        body: payload,
        signal,
        timeoutMs: 60_000,
        origin,
      });
      if (res.status < 200 || res.status >= 300) {
        await readStreamJson(res);
      }
      const encoding = (headerStr(res.headers, 'x-riffet-encoding') as TransferEncoding | undefined) ?? preferredEncoding;
      applied = await applySyncArchive(localDir, res.stream, {
        ...(del && plan.delete.length ? { deletePaths: plan.delete } : {}),
        encoding,
        signal,
      });
    } else if (del && plan.delete.length) {
      const { deleteSyncPaths } = await import('../links/remote-sync.js');
      const delRes = await deleteSyncPaths(localDir, plan.delete);
      applied.filesDeleted = delRes.filesDeleted;
    }
  }

  return {
    server: serverRef,
    direction: 'pull',
    dryRun: false,
    localDir,
    remoteDir,
    filesScanned: remoteManifest.entries.length,
    filesTransferred: applied.filesTransferred,
    filesDeleted: applied.filesDeleted,
    rawBytes: applied.rawBytes,
    wireBytes: applied.wireBytes,
    sampleChanged: pullPaths.slice(0, 30),
    ...(remoteManifest.skippedSymlinks?.length || applied.skippedSymlinks?.length
      ? { skippedSymlinks: [...new Set([...(remoteManifest.skippedSymlinks ?? []), ...(applied.skippedSymlinks ?? [])])] }
      : {}),
    durationMs: Date.now() - startedAt,
  };
}

// --------------------------------------------------------------------------- helpers

function matchesServer(item: ServerInfo, raw: string): boolean {
  const lower = raw.toLowerCase();
  return item.alias?.toLowerCase() === lower || item.id.toLowerCase() === lower || item.name.toLowerCase() === lower;
}

/** Hard whitelist: `server` must match one of the servers explicitly granted in `session.toolGroups`. */
function resolveTarget(allowed: readonly ServerInfo[], input: Record<string, unknown>): ServerInfo {
  const rawServer = typeof input.server === 'string' ? input.server.trim() : '';
  let target: ServerInfo | undefined;
  if (!rawServer) {
    if (allowed.length === 1) target = allowed[0];
    else throw new AppError('INVALID_ARGUMENT', `Specify which linked server: ${allowed.map(item => item.alias || item.id).join(', ')}`);
  } else {
    target = allowed.find(item => matchesServer(item, rawServer));
  }
  if (!target) {
    throw new AppError('REMOTE_NOT_ALLOWED', `Server "${rawServer}" is not granted to this conversation. Allowed: ${allowed.map(item => item.alias || item.id).join(', ')}`);
  }
  if (!target.online) throw new AppError('LINK_OFFLINE', `${target.name} (${target.alias || target.id}) is offline`);
  if (!target.compatible) throw new AppError('LINK_INCOMPATIBLE', `${target.name} runs an incompatible Riffet protocol version`);
  if (!target.outbound) throw new AppError('LINK_NOT_ALLOWED', `${target.name} does not allow this server to operate it`);
  return target;
}

function requireJobId(input: Record<string, unknown>): string {
  const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : '';
  if (!jobId) throw new AppError('INVALID_ARGUMENT', 'jobId is required');
  return jobId;
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new AppError('INVALID_ARGUMENT', `${name} must be a string`);
  const trimmed = value.trim();
  return trimmed ? value : undefined;
}

function parseEnum<T extends string>(value: unknown, choices: readonly T[], name: string): T | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !choices.includes(value as T)) {
    throw new AppError('INVALID_ARGUMENT', `${name} must be one of ${choices.join(', ')}`);
  }
  return value as T;
}

function parseEnv(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new AppError('INVALID_ARGUMENT', 'env must be an object of string values');
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== 'string') throw new AppError('INVALID_ARGUMENT', `env.${key} must be a string`);
    env[key] = entry;
  }
  return env;
}

function parseBoolean(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new AppError('INVALID_ARGUMENT', `${name} must be a boolean`);
  return value;
}

/** Normalizes the MCP `tty` argument; absent/false -> undefined (pipe mode), true/object -> pass-through. */
function parseTtyParam(value: unknown): RemoteJobStartRequest['tty'] | undefined {
  if (value === undefined || value === null || value === false) return undefined;
  if (value === true) return true;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('INVALID_ARGUMENT', 'tty must be a boolean or an object with cols and rows');
  }
  const tty = value as Record<string, unknown>;
  const options: RemoteJobTtyOptions = {};
  if (tty.cols !== undefined && tty.cols !== null) {
    if (typeof tty.cols !== 'number' || !Number.isFinite(tty.cols)) throw new AppError('INVALID_ARGUMENT', 'tty.cols must be a number');
    options.cols = tty.cols;
  }
  if (tty.rows !== undefined && tty.rows !== null) {
    if (typeof tty.rows !== 'number' || !Number.isFinite(tty.rows)) throw new AppError('INVALID_ARGUMENT', 'tty.rows must be a number');
    options.rows = tty.rows;
  }
  return options;
}

function parseBoundedNumber(value: unknown, min: number, max: number, fallback: number, name: string): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < min || value > max) {
    throw new AppError('INVALID_ARGUMENT', `${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function parseNonNegativeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new AppError('INVALID_ARGUMENT', `${name} must be a non-negative integer`);
  }
  return value;
}
