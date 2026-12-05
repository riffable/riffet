import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { gunzipSync } from 'node:zlib';
import {
  CONNECT_END_STREAM,
  connectFrame,
  decodeBidiAppend,
  pb,
  pbAllBytes,
  pbBytes,
  pbDecode,
  pbMessage,
  pbNumber,
  pbPath,
  pbString,
  pbTryDecode,
  sha256,
  type PbField,
} from './cursor-agent-wire.js';
import {
  asString,
  chunkText,
  computeUsage,
  createAbortError,
  createResponseAbortController,
  extractLastUserText,
  flushAndDestroyResponse,
  isAbortError,
  isRecord,
  safeJsonParse,
  sleep,
  writeJson,
  type MockErrorSpec,
  type MockModelInfo,
  type MockReplySpec,
  type MockToolCallSpec,
  type NormalizedMessage,
  type NormalizedRequest,
  type NormalizedToolCall,
  type NormalizedToolResult,
  type ProtocolRuntimeContext,
} from '../types.js';

/**
 * Offline stand-in for Cursor CLI's private server (`--endpoint` control plane, `--agent-endpoint`
 * agent plane), for the HTTP/1 transport (`network.useHttp1ForAgent`).
 *
 * Wire facts, from a recorded session and the CLI's bundled schemas (field numbers; names are the CLI's):
 * - Server to client: `POST /agent.v1.AgentService/RunSSE`, Connect envelopes of `AgentServerMessage`
 *   (1 interaction_update, 2 exec_server_message, 3 conversation_checkpoint_update, 4 kv_server_message),
 *   ended by a flag-2 trailer. Client to server: unary `POST /aiserver.v1.BidiService/BidiAppend` calls
 *   carrying `AgentClientMessage`s (1 run_request, 2 exec_client_message, 3 kv_client_message), tied to
 *   the stream by `x-request-id` and ordered by `append_seqno`; either side may arrive first.
 * - The chat store is whatever this server writes: blobs (`kv set`) of AI-SDK style JSON messages plus a
 *   checkpoint (`ConversationStateStructure`) whose field 1 lists the message blob ids in order. The CLI
 *   sends that checkpoint back on resume, so history is rebuilt from the client's own blobs and nothing
 *   survives in this process between runs.
 * - The server is interactive: tools run in the CLI (`exec_server_message`) and the stream must stay
 *   open until their results and the CLI's blob acknowledgements are in, or the CLI fails with
 *   "WritableIterable is closed".
 *
 * - Hooks: with `hooks: 'server'` the server asks the CLI to run the backend-driven hooks through
 *   `ExecServerMessage.execute_hook_args` (`ExecuteHookRequest`: before_submit_prompt 7, after_agent_response 8,
 *   stop 11) and waits for `execute_hook_result`, as the CLI's bundled schemas describe. The order (prompt hook
 *   before the first model call, response hook after each text, stop after the turn ended) is an assumption: no
 *   recording of the official server's hook requests exists. With `hooks: 'none'` nothing is requested, which is
 *   what a gateway that only relays the model stream does.
 *
 * - `AskQuestion` is an interaction query (`AgentServerMessage.interaction_query` 7, answered by
 *   `AgentClientMessage.interaction_response` 6), not an exec: the CLI shows its own picker and answers when the user does.
 *
 * - `Task` is `exec_server_message.subagent_args` 28: the CLI starts the child as a run of its own against this server
 *   and answers with its final message.
 *
 * - Background work, from the bundled schemas: a `Shell` call with `block_until_ms: 0` is a `ShellArgs` with `is_background` 11
 *   set; the CLI answers the stream with `ShellStream.backgrounded` 7 (1 shell_id, 2 command, 3 working_directory, 4 pid,
 *   6 reason) instead of an exit, and keeps the job's log at `<terminals folder>/<shell id>.txt`. A `Task` call with
 *   `run_in_background` is a `SubagentArgs` with run_in_background 7 set; the CLI answers at once with a `SubagentSuccess`
 *   (1 agent_id, 4 background_reason) and runs the child in the background. When a background task ends the CLI opens a run of
 *   its own whose action is `ConversationAction.background_task_completion_action` 12 (`BackgroundTaskCompletion`: 1 task_id,
 *   2 kind 1 shell / 2 subagent, 3 status 1 success / 2 error / 3 aborted, 4 title, 5 detail, 6 output_path, 9 subagent_id).
 *   The server stores it as a `<system_notification>` user message followed by an internal `<user_query>` and answers it like
 *   any turn; the text of that message is this mock's reconstruction of what the transcript reader parses.
 *
 * Not modelled: HTTP/2 `Run`, MCP.
 */

export type CursorAgentHooks = 'server' | 'none';

export interface CursorAgentOptions {
  hooks?: CursorAgentHooks;
}

// ---- field numbers --------------------------------------------------------------------------

/** AgentServerMessage */
const S = { update: 1, exec: 2, checkpoint: 3, kv: 4, interaction: 7 } as const;
/** AgentClientMessage */
const C = { run: 1, exec: 2, kv: 3, action: 4, control: 5, interaction: 6, heartbeat: 7 } as const;
/** InteractionUpdate */
const U = {
  text: 1, toolStarted: 2, toolCompleted: 3, thinking: 4, thinkingDone: 5, heartbeat: 13, turnEnded: 14,
  stepCompleted: 17, toolRequests: 27, startedAt: 25,
} as const;
/** ExecServerMessage / ExecClientMessage share ids and the per-tool numbers. */
const X = { id: 1, shell: 2, write: 3, read: 7, context: 10, shellStream: 14, execId: 15, executeHook: 27, subagent: 28, localMs: 39 } as const;
/** ShellStream event cases. */
const SHELL_EVENT = { stdout: 1, stderr: 2, exit: 3, start: 4, rejected: 5, denied: 6, backgrounded: 7 } as const;
/** ConversationAction.background_task_completion_action and the task kinds / statuses it carries. */
const COMPLETION_ACTION = 12;
const RESUME_ACTION = 2;
const TASK_KIND: Record<number, string> = { 1: 'shell', 2: 'subagent' };
const TASK_STATUS: Record<number, string> = { 1: 'success', 2: 'error', 3: 'aborted' };
/** ExecuteHookRequest: the oneof case numbers. */
const HOOK = { beforeSubmitPrompt: 7, afterAgentResponse: 8, stop: 11 } as const;

/** The instruction the CLI appends to a task notification; routes match on it. */
export const CURSOR_NOTIFICATION_QUERY = 'Briefly inform the user about the task result and perform any follow-up actions (if needed).';
const NOTIFICATION_QUERY = CURSOR_NOTIFICATION_QUERY;
const CONTEXT_WINDOW = 1_000_000;
const CONTROL_PREFIXES = ['/aiserver.v1.', '/auth/', '/agent.v1.'];
const EXEC_TIMEOUT_MS = 120_000;
/** The CLI gathers repository context before answering the first environment request; 7 s was seen. */
const CONTEXT_TIMEOUT_MS = 60_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const SETTLE_TIMEOUT_MS = 5_000;
const HEARTBEAT_MS = 5_000;
/** The CLI runs the user's hook commands (Riffet's own gives up after 8 s). */
const HOOK_TIMEOUT_MS = 20_000;
const BLOB_CACHE_LIMIT = 4096;
/** Set to `1` for stderr, or to a file path, to trace the message sequence while developing against the CLI. */
const DEBUG = process.env.CURSOR_AGENT_MOCK_DEBUG ?? '';
const debug = (...args: unknown[]) => {
  if (!DEBUG) return;
  const line = `[cursor-mock] ${new Date().toISOString().slice(14, 23)} ${args.map(String).join(' ')}\n`;
  if (DEBUG.startsWith('/')) appendFileSync(DEBUG, line); else process.stderr.write(line);
};

/** Tool names advertised to routes through `NormalizedRequest.toolNames`; they match `CURSOR_TCK_TOOLS`. */
export const CURSOR_AGENT_TOOL_NAMES = ['Read', 'Write', 'Shell', 'StrReplace', 'Task', 'AskQuestion'];

export function isCursorAgentPath(pathname: string): boolean {
  return CONTROL_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

// ---- inbound channel ------------------------------------------------------------------------

interface Waiter { predicate: (message: PbField[]) => boolean; resolve: (message: PbField[]) => void; reject: (err: Error) => void }

/** The client's half of one run: `BidiAppend` payloads put back in `append_seqno` order. */
class RunChannel {
  private nextSeq = 0;
  private readonly pending = new Map<number, PbField[]>();
  private readonly inbox: PbField[][] = [];
  private readonly waiters = new Set<Waiter>();
  attached = false;
  cancelled = false;
  /** Set by the run: called when the client sends a cancel action. */
  onCancel: (() => void) | undefined;

  constructor(readonly id: string) {}

  push(seqno: number, data: Buffer): void {
    debug('<<', seqno, pbTryDecode(data).map((f) => f.no + (Buffer.isBuffer(f.value) ? `{${pbTryDecode(f.value).map((g) => g.no).join(',')}}` : '')).join(' '));
    this.pending.set(seqno, pbTryDecode(data));
    for (let next = this.pending.get(this.nextSeq); next; next = this.pending.get(this.nextSeq)) {
      this.pending.delete(this.nextSeq);
      this.nextSeq += 1;
      this.deliver(next);
    }
  }

  private deliver(message: PbField[]): void {
    // Heartbeats and exec stream controls carry nothing the server acts on.
    const kind = message[0]?.no;
    if (kind === C.heartbeat || kind === C.control) return;
    // ConversationAction.cancel_action: the client asks to end the turn but keeps the stream.
    if (kind === C.action && pbMessage(pbMessage(message, C.action) ?? [], 3)) {
      this.cancelled = true;
      this.onCancel?.();
      return;
    }
    for (const waiter of this.waiters) {
      if (waiter.predicate(message)) {
        this.waiters.delete(waiter);
        waiter.resolve(message);
        return;
      }
    }
    this.inbox.push(message);
  }

  waitFor(predicate: (message: PbField[]) => boolean, signal: AbortSignal, timeoutMs: number): Promise<PbField[]> {
    const index = this.inbox.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.inbox.splice(index, 1)[0]!);
    if (signal.aborted) return Promise.reject(createAbortError('Operation aborted'));
    return new Promise((resolve, reject) => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', onAbort); this.waiters.delete(waiter); };
      const waiter: Waiter = {
        predicate,
        resolve: (message) => { finish(); resolve(message); },
        reject: (err) => { finish(); reject(err); },
      };
      const onAbort = () => waiter.reject(createAbortError('Operation aborted'));
      const timer = setTimeout(() => waiter.reject(new Error(`Timed out after ${timeoutMs}ms waiting for the Cursor client`)), timeoutMs);
      timer.unref?.();
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.add(waiter);
    });
  }

  dispose(): void {
    for (const waiter of [...this.waiters]) waiter.reject(createAbortError('Channel closed'));
  }
}

// ---- conversation history -------------------------------------------------------------------

interface JsonMessage { role: string; content: unknown; providerOptions?: unknown; id?: string }

interface Conversation {
  ids: Buffer[];
  messages: JsonMessage[];
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.flatMap((part) => (isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : [])).join('\n');
}

function userQueryOf(text: string): string {
  const match = /<user_query>\n?([\s\S]*?)\n?<\/user_query>/.exec(text);
  return match ? match[1]! : text;
}

function resultText(value: unknown): string {
  if (typeof value === 'string') return value;
  return value === undefined ? '' : JSON.stringify(value);
}

function normalizeHistory(conversation: Conversation): { system: string; messages: NormalizedMessage[]; toolResults: NormalizedToolResult[]; assistantTurns: number } {
  const system: string[] = [];
  const messages: NormalizedMessage[] = [];
  const allResults: NormalizedToolResult[] = [];
  const toolNames = new Map<string, string>();
  let assistantTurns = 0;
  for (const message of conversation.messages) {
    const parts = Array.isArray(message.content) ? message.content.filter(isRecord) : [];
    if (message.role === 'system') { system.push(textOf(message.content)); continue; }
    if (message.role === 'user') {
      const text = textOf(message.content);
      // The environment preamble is context, not something the user said.
      if (text.startsWith('<user_info>')) { system.push(text); continue; }
      messages.push({ role: 'user', text: userQueryOf(text), hasImage: false });
    } else if (message.role === 'assistant') {
      assistantTurns += 1;
      const toolCalls: NormalizedToolCall[] = parts.filter((p) => p.type === 'tool-call').map((p) => {
        const id = asString(p.toolCallId);
        toolNames.set(id, asString(p.toolName));
        return { id, name: asString(p.toolName), arguments: p.args ?? {}, rawArguments: JSON.stringify(p.args ?? {}) };
      });
      messages.push({ role: 'assistant', text: parts.filter((p) => p.type === 'text').map((p) => asString(p.text)).join(''), hasImage: false, ...(toolCalls.length ? { toolCalls } : {}) });
    } else if (message.role === 'tool') {
      const imageResult = parts.some((p) => Array.isArray(p.experimental_content) && p.experimental_content.some((c) => isRecord(c) && c.type === 'image'));
      const toolResults: NormalizedToolResult[] = parts.filter((p) => p.type === 'tool-result').map((p) => {
        const toolCallId = asString(p.toolCallId);
        const high = isRecord(message.providerOptions) && isRecord(message.providerOptions.cursor) ? message.providerOptions.cursor.highLevelToolCallResult : undefined;
        return { toolCallId, toolName: asString(p.toolName) || toolNames.get(toolCallId), content: resultText(p.result), isError: isRecord(high) && high.isError === true };
      });
      allResults.push(...toolResults);
      messages.push({ role: 'tool', text: toolResults.map((r) => r.content).join('\n'), hasImage: imageResult, toolResults });
    }
  }
  return { system: system.join('\n'), messages, toolResults: allResults, assistantTurns };
}

// ---- tools ----------------------------------------------------------------------------------

interface ToolOutcome {
  /** What the model sees. */
  text: string;
  isError: boolean;
  /** A file read that returned an image: the model gets it as an image block. */
  image?: Buffer;
  /** Stored as `providerOptions.cursor.highLevelToolCallResult`; the transcript reader renders from it. */
  high: Record<string, unknown>;
  /** The call as shown to a UI (`ToolCall`), completed with its result when there is one. */
  toolCall: (withResult: boolean) => Buffer;
}

type ToolKind = 'read' | 'write' | 'shell' | 'str_replace' | 'ask' | 'subagent';

function toolKindOf(name: string): ToolKind | undefined {
  switch (name.toLowerCase()) {
    case 'read': case 'readfile': case 'read_file': return 'read';
    case 'write': case 'write_file': return 'write';
    case 'shell': case 'bash': case 'run_shell': return 'shell';
    case 'strreplace': case 'str_replace': case 'edit': return 'str_replace';
    case 'askquestion': case 'ask_question': return 'ask';
    case 'task': case 'subagent': return 'subagent';
    default: return undefined;
  }
}

function firstString(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) if (typeof args[key] === 'string') return args[key] as string;
  return undefined;
}

/** First word of each simple command in a pipeline, for the CLI's allowlist matching. */
function simpleCommands(command: string): string[] {
  return command.split(/&&|\|\||;|\|/).map((part) => part.trim().split(/\s+/)[0] ?? '').filter(Boolean);
}

interface RunContext { workspace: string; terminalsFolder: string }

const now = () => Date.now();

// ---- per-run state --------------------------------------------------------------------------

interface TaskCompletion { taskId: string; kind: string; status: string; title: string; detail?: string; outputPath?: string }

interface RunRequest {
  conversationId: string; runId: string; text: string | undefined; model: string; state: PbField[] | undefined;
  /** Set when the CLI opened this run itself because background tasks ended. */
  completions: TaskCompletion[] | undefined;
  /** `ConversationAction.resume_action` 2: the CLI retries a run whose stream it lost, with the client's last checkpoint as state. */
  resume: boolean;
}

function parseRunRequest(fields: PbField[]): RunRequest {
  const run = pbMessage(fields, C.run) ?? [];
  const user = pbPath(run, 2, 1, 1);
  const model = pbMessage(run, 9);
  const completionAction = pbPath(run, 2, COMPLETION_ACTION);
  debug('run action', pbMessage(run, 2)?.map((f) => f.no + (Buffer.isBuffer(f.value) ? `{${pbTryDecode(f.value).map((g) => g.no).join(',')}}` : '')).join(' ') ?? '-', completionAction ? `completion=${JSON.stringify(pbAllBytes(completionAction, 1).map((raw) => pbTryDecode(raw).map((f) => `${f.no}:${Buffer.isBuffer(f.value) ? f.value.toString('utf8').slice(0, 60) : f.value}`)))}` : '');
  return {
    conversationId: pbString(run, 5) ?? '',
    runId: pbString(run, 25) ?? '',
    text: user ? (pbString(user, 1) ?? '') : undefined,
    model: model ? (pbString(model, 1) ?? '') : '',
    state: pbMessage(run, 1),
    resume: pbMessage(run, 2)?.some((f) => f.no === RESUME_ACTION) ?? false,
    completions: completionAction ? pbAllBytes(completionAction, 1).map((raw) => {
      const task = pbTryDecode(raw);
      return {
        taskId: pbString(task, 1) ?? '', kind: TASK_KIND[pbNumber(task, 2) ?? 0] ?? 'unknown', status: TASK_STATUS[pbNumber(task, 3) ?? 0] ?? 'unknown',
        title: pbString(task, 4) ?? '', detail: pbString(task, 5), outputPath: pbString(task, 6),
      };
    }) : undefined,
  };
}

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The user message the server stores for a finished background task: what the transcript reader maps to a task notification. */
function notificationMessage(completions: TaskCompletion[], at: number): string {
  const tasks = completions.map((task) => [
    '<task>', `kind: ${task.kind}`, `status: ${task.status}`, `task_id: ${task.taskId}`, `title: ${escapeXml(task.title)}`,
    ...(task.detail ? [`detail: ${escapeXml(task.detail)}`] : []), ...(task.outputPath ? [`output_path: ${task.outputPath}`] : []), '</task>',
  ].join('\n')).join('\n');
  return [
    `<timestamp>${timestampText(at)}</timestamp>`,
    `<system_notification>The following task has finished. If you were already aware, ignore this notification and do not restate prior responses. ${tasks}</system_notification>`,
    `<user_query>${NOTIFICATION_QUERY}</user_query>`,
  ].join('\n');
}

function connectErrorCode(status: number): string {
  if (status === 400) return 'invalid_argument';
  if (status === 401) return 'unauthenticated';
  if (status === 403) return 'permission_denied';
  if (status === 404) return 'not_found';
  if (status === 417) return 'failed_precondition';
  if (status === 429) return 'resource_exhausted';
  if (status === 501) return 'unimplemented';
  if (status === 503) return 'unavailable';
  if (status === 504) return 'deadline_exceeded';
  return status >= 500 ? 'internal' : 'unknown';
}

/** "Friday, Dec 4, 2026, 11:23 PM (UTC+0)": the form the CLI writes and the transcript reader parses. */
function timestampText(at: number): string {
  const date = new Date(at);
  const day = date.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
  return `${day}, ${time} (UTC+0)`;
}

function settleWithin(promises: Promise<unknown>[], ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    void Promise.allSettled(promises).then(() => { clearTimeout(timer); resolve(); });
  });
}

function readBuffer(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

class TurnRun {
  private readonly started = now();
  private kvSeq = 0;
  private readonly acks: Promise<unknown>[] = [];
  private conversation: Conversation = { ids: [], messages: [] };
  private context: RunContext = { workspace: process.cwd(), terminalsFolder: '' };
  private request!: RunRequest;
  private step = 0;
  /** The server names a turn's generation by the id of the request that started it, and a re-sent request keeps the original's. */
  private readonly generationId: string;
  private modelCallSeq = 0;
  private execSeq = 0;
  private finalGate: string | undefined;
  private emitted = 0;
  private usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
  private heartbeat: NodeJS.Timeout | undefined;

  constructor(
    private readonly server: CursorAgentServer,
    private readonly channel: RunChannel,
    private readonly res: ServerResponse,
    private readonly signal: AbortSignal,
    private readonly ctx: ProtocolRuntimeContext,
    private readonly requestHeaders: IncomingMessage['headers'],
    private readonly hooks: CursorAgentHooks,
  ) {
    const original = requestHeaders['x-original-request-id'];
    this.generationId = (Array.isArray(original) ? original[0] : original) || channel.id;
  }

  // ---- output ----

  private get open(): boolean {
    return !this.res.writableEnded && !this.res.destroyed && !this.signal.aborted;
  }

  private send(message: Buffer): boolean {
    if (!this.open) return false;
    debug('>>', pbDecode(message).map((f) => f.no + (Buffer.isBuffer(f.value) ? `{${pbTryDecode(f.value).map((g) => g.no).join(',')}}` : '')).join(' '));
    this.res.write(connectFrame(0, message));
    return true;
  }

  private update(...fields: Buffer[]): boolean {
    return this.send(pb.msg(S.update, ...fields));
  }

  endStream(error?: { code: string; message: string }): void {
    if (this.res.writableEnded || this.res.destroyed) return;
    this.res.write(connectFrame(CONNECT_END_STREAM, Buffer.from(JSON.stringify(error ? { error } : {}))));
    this.res.end();
  }

  // ---- blobs and checkpoints ----

  private setBlob(data: Buffer): Buffer {
    const id = sha256(data);
    this.server.rememberBlob(id, data);
    const kvId = ++this.kvSeq;
    this.send(pb.msg(S.kv, pb.varint(1, kvId), pb.msg(3, pb.bytes(1, id), pb.bytes(2, data))));
    this.acks.push(this.channel.waitFor((m) => m[0]?.no === C.kv && pbNumber(pbMessage(m, C.kv) ?? [], 1) === kvId, this.signal, SETTLE_TIMEOUT_MS).catch(() => undefined));
    return id;
  }

  private async getBlob(id: Buffer): Promise<Buffer | undefined> {
    const cached = this.server.blob(id);
    if (cached) return cached;
    const kvId = ++this.kvSeq;
    this.send(pb.msg(S.kv, pb.varint(1, kvId), pb.msg(2, pb.bytes(1, id))));
    try {
      const reply = await this.channel.waitFor((m) => m[0]?.no === C.kv && pbNumber(pbMessage(m, C.kv) ?? [], 1) === kvId, this.signal, HANDSHAKE_TIMEOUT_MS);
      const data = pbBytes(pbPath(reply, C.kv, 2) ?? [], 1);
      if (data) this.server.rememberBlob(id, data);
      return data;
    } catch (err) {
      if (isAbortError(err)) throw err;
      return undefined;
    }
  }

  private appendMessage(message: JsonMessage): void {
    const id = this.setBlob(Buffer.from(JSON.stringify(message)));
    this.conversation.ids.push(id);
    this.conversation.messages.push(message);
  }

  private sendCheckpoint(pending?: JsonMessage): void {
    const used = Math.max(1, this.usage.input + this.usage.output);
    this.send(pb.msg(
      S.checkpoint,
      ...this.conversation.ids.map((id) => pb.bytes(1, id)),
      pending && pb.bytes(4, JSON.stringify(pending)),
      pb.msg(5, pb.varint(1, used), pb.varint(2, CONTEXT_WINDOW)),
      pb.bytes(9, `file://${this.context.workspace}`),
      pb.varint(10, 1),
      pb.bytes(22, 'cli'),
      pb.varint(26, this.started),
      pb.bytes(27, 'UTC'),
    ));
  }

  // ---- exec ----

  private async exec(kind: number, args: Buffer): Promise<{ fields: PbField[]; messages: PbField[][] }> {
    return this.execWithTimeout(kind, args, EXEC_TIMEOUT_MS);
  }

  private async execWithTimeout(kind: number, args: Buffer, timeoutMs: number): Promise<{ fields: PbField[]; messages: PbField[][] }> {
    const id = ++this.execSeq;
    this.send(pb.msg(S.exec, pb.varint(X.id, id), pb.msg(kind, args), pb.bytes(X.execId, randomUUID()),
      pb.msg(19, pb.bytes(1, randomUUID().replaceAll('-', '')), pb.bytes(2, randomUUID().slice(0, 16).replaceAll('-', '')), pb.varint(3, 1)), pb.bool(55, true), pb.bool(58, true)));
    const matches = (m: PbField[]) => m[0]?.no === C.exec && pbNumber(pbMessage(m, C.exec) ?? [], X.id) === id;
    const first = await this.channel.waitFor(matches, this.signal, timeoutMs);
    const messages = [pbMessage(first, C.exec) ?? []];
    // A shell streams start / stdout / stderr / exit as separate client messages; exit (or a refusal) ends it.
    if (kind === X.shellStream) {
      const terminal = (m: PbField[]) => { const stream = pbMessage(m, X.shellStream) ?? []; return [SHELL_EVENT.exit, SHELL_EVENT.rejected, SHELL_EVENT.denied, SHELL_EVENT.backgrounded].some((no) => pbBytes(stream, no) !== undefined); };
      while (!messages.some(terminal)) {
        messages.push(pbMessage(await this.channel.waitFor(matches, this.signal, EXEC_TIMEOUT_MS), C.exec) ?? []);
      }
    }
    return { fields: messages[0] ?? [], messages };
  }

  /** Asks the CLI to run a backend-driven hook; the answer is not acted on, and a CLI that does not answer is not an error. */
  private async runHook(caseNo: number, fields: Buffer[]): Promise<void> {
    if (this.hooks !== 'server' || !this.open) return;
    try {
      await this.execWithTimeout(X.executeHook, pb.msg(1, pb.msg(caseNo, ...fields)), HOOK_TIMEOUT_MS);
    } catch (err) {
      if (isAbortError(err)) throw err;
      debug('hook', caseNo, 'not answered', String(err));
    }
  }

  private async runRead(path: string, callId: string): Promise<{ ok: boolean; content: string; lines: number; size: number; error?: string; image?: Buffer }> {
    const { fields } = await this.exec(X.read, pb.concat(pb.bytes(1, path), pb.bytes(2, callId), pb.varint(8, 100_000)));
    const result = pbMessage(fields, X.read) ?? [];
    const success = pbMessage(result, 1);
    if (success) {
      // A binary file (an image) comes back as bytes in `data` rather than text.
      const data = pbBytes(success, 5);
      if (data?.length && !pbString(success, 2)) return { ok: true, content: '', lines: 0, size: pbNumber(success, 4) ?? data.length, image: data };
      return { ok: true, content: pbString(success, 2) ?? '', lines: pbNumber(success, 3) ?? 0, size: pbNumber(success, 4) ?? 0 };
    }
    const failure = pbMessage(result, 2) ?? pbMessage(result, 3) ?? pbMessage(result, 5) ?? pbMessage(result, 6);
    const notFound = pbMessage(result, 4);
    return { ok: false, content: '', lines: 0, size: 0, error: notFound ? `File not found: ${path}` : (pbString(failure ?? [], 2) ?? 'Read failed') };
  }

  private async runTool(call: MockToolCallSpec, callId: string, malformed: boolean): Promise<ToolOutcome> {
    const kind = toolKindOf(call.name);
    const parsed = malformed ? undefined : (call.rawArguments !== undefined ? safeJsonParse(call.rawArguments) : { ok: true as const, value: call.arguments ?? {} });
    const args = parsed?.ok && isRecord(parsed.value) ? parsed.value : undefined;
    const fail = (text: string): ToolOutcome => ({ text, isError: true, high: { output: { error: { error: text } }, isError: true }, toolCall: () => Buffer.alloc(0) });
    if (!args) return fail(`Invalid arguments for ${call.name}`);
    const absolute = (path: string) => (path.startsWith('/') ? path : `${this.context.workspace.replace(/\/$/, '')}/${path}`);

    if (kind === 'read') {
      const path = absolute(firstString(args, 'path', 'file_path', 'target_file') ?? '');
      const read = await this.runRead(path, callId);
      const toolCall = (done: boolean) => pb.concat(
        pb.msg(8, pb.msg(1, pb.bytes(1, path)), done && pb.msg(2, read.ok
          ? pb.msg(1, pb.bytes(1, read.content), pb.varint(4, read.lines), pb.varint(5, read.size), pb.bytes(7, path))
          : pb.msg(2, pb.bytes(1, read.error ?? '')))),
        pb.bytes(57, callId), pb.varint(59, now()), done && pb.varint(60, now()),
      );
      if (!read.ok) return { text: read.error ?? 'Read failed', isError: true, high: { output: { error: { path, error: read.error } }, isError: true }, toolCall };
      if (read.image) {
        return { text: `Image file ${path} (${read.size} bytes)`, isError: false, image: read.image, high: { output: { success: { path, fileSize: read.size } }, isError: false }, toolCall };
      }
      return {
        text: read.content,
        isError: false,
        high: { output: { success: { content: read.content, totalLines: read.lines, fileSize: read.size, path, readRange: { startLine: 1, endLine: read.lines } } }, isError: false },
        toolCall,
      };
    }

    if (kind === 'write' || kind === 'str_replace') {
      const path = absolute(firstString(args, 'path', 'file_path', 'target_file') ?? '');
      // The diff the transcript shows needs the file as it was, so read it first; a missing file is a creation.
      const before = await this.runRead(path, callId);
      let contents: string;
      if (kind === 'write') {
        contents = firstString(args, 'contents', 'content', 'file_text') ?? '';
      } else {
        const oldText = firstString(args, 'old_string') ?? '';
        const newText = firstString(args, 'new_string') ?? '';
        if (!before.ok || !oldText || !before.content.includes(oldText)) {
          return fail(before.ok ? 'old_string was not found in the file' : (before.error ?? 'Read failed'));
        }
        contents = args.replace_all === true ? before.content.split(oldText).join(newText) : before.content.replace(oldText, () => newText);
      }
      const { fields } = await this.exec(X.write, pb.concat(pb.bytes(1, path), pb.bytes(2, contents), pb.bytes(3, callId), pb.bool(4, true)));
      const result = pbMessage(fields, X.write) ?? [];
      const success = pbMessage(result, 1);
      const toolCall = (done: boolean) => pb.concat(
        pb.msg(12, pb.msg(1, pb.bytes(1, path)), done && pb.msg(2, success ? pb.msg(1, pb.bytes(1, path), pb.bytes(7, contents)) : pb.msg(7, pb.bytes(1, 'Write failed')))),
        pb.bytes(57, callId), pb.varint(59, now()), done && pb.varint(60, now()),
      );
      if (!success) {
        const error = pbString(pbMessage(result, 5) ?? pbMessage(result, 6) ?? pbMessage(result, 3) ?? [], 2) ?? 'Write failed';
        return { text: error, isError: true, high: { output: { error: { path, error } }, isError: true }, toolCall };
      }
      const lines = pbNumber(success, 2) ?? contents.split('\n').length;
      return {
        text: kind === 'write' ? `Wrote contents to ${path}` : `The file ${path} has been updated.`,
        isError: false,
        high: {
          output: { success: { path, linesCreated: lines, fileSize: pbNumber(success, 3) ?? Buffer.byteLength(contents), ...(before.ok ? { beforeFullFileContent: before.content } : {}), afterFullFileContent: contents } },
          isError: false,
        },
        toolCall,
      };
    }

    if (kind === 'ask') return this.runAsk(args, callId);

    if (kind === 'subagent') {
      // The CLI runs the child itself: it opens a run of its own against this server, then answers with the child's last message.
      const prompt = firstString(args, 'prompt') ?? '';
      const background = args.run_in_background === true;
      const { fields } = await this.exec(X.subagent, pb.concat(pb.bytes(1, callId), pb.bytes(2, firstString(args, 'subagent_type') ?? 'generalPurpose'), pb.bytes(4, prompt), background ? pb.bool(7, true) : undefined));
      const result = pbMessage(fields, X.subagent) ?? [];
      const success = pbMessage(result, 1);
      if (!success) {
        const text = pbString(pbMessage(result, 2) ?? [], 2) ?? 'The subagent failed';
        return { text, isError: true, high: { output: { error: { error: text } }, isError: true }, toolCall: () => Buffer.alloc(0) };
      }
      const agentId = pbString(success, 1) ?? '';
      // A background child has no final message yet: the CLI answers as soon as it has started it.
      const started = background || pbNumber(success, 4) !== undefined && pbNumber(success, 4) !== 0;
      const text = started ? `Started background subagent ${agentId}. Its result arrives in a later message.` : (pbString(success, 2) ?? '');
      return { text, isError: false, high: { output: { success: { agentId, finalMessage: text, ...(started ? { isBackground: true } : {}) } }, isError: false }, toolCall: () => Buffer.alloc(0) };
    }

    if (kind === 'shell') {
      const command = firstString(args, 'command', 'cmd') ?? '';
      const description = firstString(args, 'description');
      const cwd = firstString(args, 'working_directory');
      // `block_until_ms: 0` is how the model says "do not wait".
      const detached = args.block_until_ms === 0 || args.run_in_background === true;
      const blockMs = typeof args.block_until_ms === 'number' ? args.block_until_ms : 30_000;
      const shellArgs = pb.concat(
        pb.bytes(1, command), cwd ? pb.bytes(2, cwd) : undefined, pb.varint(3, blockMs), pb.bytes(4, callId),
        ...simpleCommands(command).map((word) => pb.bytes(5, word)),
        pb.varint(10, 40_000), detached ? pb.bool(11, true) : undefined, pb.varint(13, 2), pb.varint(14, 86_400_000), description ? pb.bytes(15, description) : undefined, pb.bool(17, true),
        pb.bytes(21, this.request.conversationId), pb.bytes(23, this.channel.id),
      );
      const startedAt = now();
      const { messages } = await this.exec(X.shellStream, shellArgs);
      let stdout = '';
      let stderr = '';
      let code = 0;
      let localMs: number | undefined;
      let rejected: string | undefined;
      let backgrounded: PbField[] | undefined;
      for (const message of messages) {
        const stream = pbMessage(message, X.shellStream) ?? [];
        stdout += pbString(pbMessage(stream, 1) ?? [], 1) ?? '';
        stderr += pbString(pbMessage(stream, 2) ?? [], 1) ?? '';
        const exit = pbMessage(stream, 3);
        if (exit) { code = pbNumber(exit, 1) ?? 0; localMs = pbNumber(exit, 6); }
        backgrounded ??= pbMessage(stream, SHELL_EVENT.backgrounded);
        const denied = pbMessage(stream, SHELL_EVENT.rejected) ?? pbMessage(stream, SHELL_EVENT.denied);
        if (denied) rejected = pbString(denied, 2) ?? pbString(denied, 1) ?? 'Command was not run';
      }
      const elapsed = localMs ?? now() - startedAt;
      const output = stdout + stderr;
      const shellId = backgrounded ? pbNumber(backgrounded, 1) : undefined;
      const pid = backgrounded ? pbNumber(backgrounded, 4) : undefined;
      const reason = backgrounded ? pbNumber(backgrounded, 6) : undefined;
      const toolCall = (done: boolean) => pb.concat(
        pb.msg(1, pb.msg(1, shellArgs), done && pb.msg(2, code === 0 && !rejected
          ? pb.msg(1, pb.bytes(1, command), pb.bytes(5, stdout), pb.varint(7, elapsed), shellId !== undefined ? pb.varint(9, shellId) : undefined, pb.bytes(10, output), pb.varint(13, elapsed), reason ? pb.varint(14, reason) : undefined)
          : pb.msg(2, pb.bytes(1, command), pb.varint(3, code), pb.bytes(5, stdout), pb.bytes(6, stderr), pb.varint(7, elapsed), pb.bytes(9, output), pb.varint(12, elapsed))), description ? pb.bytes(3, description) : undefined),
        pb.bytes(57, callId), pb.varint(59, startedAt), done && pb.varint(60, now()),
      );
      if (rejected) return { text: rejected, isError: true, high: { output: { error: { error: rejected } }, isError: true }, toolCall };
      if (backgrounded) {
        // The CLI keeps the job's log in the terminals folder; the server's result only names the job.
        const log = `${this.context.terminalsFolder.replace(/\/$/, '')}/${shellId}.txt`;
        const text = `${detached ? 'The command is running in the background.' : `The command did not complete in ${blockMs}ms and was sent to the background.`}\nShell ID: ${shellId}\nThe output is being written to ${log}. Don't mention Shell ID to the user.`;
        return {
          text,
          isError: false,
          high: {
            output: {
              success: { command, shellId, ...(pid ? { pid } : {}), backgroundReason: detached ? 'SHELL_BACKGROUND_REASON_USER_REQUEST' : 'SHELL_BACKGROUND_REASON_TIMEOUT', executionTime: elapsed },
              sandboxPolicy: { type: 'TYPE_INSECURE_NONE' }, isBackground: true, terminalsFolder: this.context.terminalsFolder,
            },
            isError: false,
          },
          toolCall,
        };
      }
      const text = `Exit code: ${code}\n\nCommand output:\n\n\`\`\`\n${output}\n\`\`\`\n\nCommand completed in ${elapsed} ms.\n\nShell state (cwd, env vars) persists for subsequent calls.`;
      const detail = { command, stdout, stderr, executionTime: elapsed, interleavedOutput: output, localExecutionTimeMs: elapsed };
      return {
        text,
        isError: false,
        high: {
          output: {
            ...(code === 0 ? { success: detail } : { failure: { ...detail, exitCode: code } }),
            sandboxPolicy: { type: 'TYPE_INSECURE_NONE' }, isBackground: false, terminalsFolder: this.context.terminalsFolder,
          },
          isError: false,
        },
        toolCall,
      };
    }

    return fail(`Tool ${call.name} is not available in this mock`);
  }

  // ---- model steps ----

  private normalized(): NormalizedRequest {
    const history = normalizeHistory(this.conversation);
    return {
      id: this.ctx.nextRequestId(),
      receivedAt: now(),
      protocol: 'cursor-agent',
      method: 'POST',
      path: '/agent.v1.AgentService/RunSSE',
      model: this.request.model,
      stream: true,
      system: history.system,
      messages: history.messages,
      lastUserText: extractLastUserText(history.messages),
      toolNames: [...CURSOR_AGENT_TOOL_NAMES],
      toolResults: history.toolResults,
      hasImage: history.messages.some((message) => message.hasImage),
      assistantTurns: history.assistantTurns,
      headers: this.requestHeaders,
      raw: { conversationId: this.request.conversationId, runId: this.request.runId, requestId: this.channel.id },
    };
  }

  private async fault(reply: MockReplySpec): Promise<void> {
    const fault = reply.streamFault;
    if (!fault) return;
    if (fault.mode === 'tcp-disconnect') {
      await flushAndDestroyResponse(this.res);
    } else if (fault.mode === 'sse-error') {
      this.endStream({ code: 'unavailable', message: fault.message ?? 'Simulated Cursor stream error' });
    } else if (!this.res.writableEnded && !this.res.destroyed) {
      // A frame that claims more bytes than follow, then silence.
      this.res.write(Buffer.from([0, 0, 0, 0, 200, 0xff, 0xfe]));
      this.res.end();
    }
  }

  /** Streams thinking and text; false when the fault ended the stream or the client left. */
  private async streamContent(reply: MockReplySpec): Promise<boolean> {
    const gates = reply.gates;
    if (gates?.beforeFirstToken) await this.ctx.arriveGate(gates.beforeFirstToken, this.signal);
    if (reply.streamFault?.afterChunks === 0) { await this.fault(reply); return false; }
    if (gates?.afterChunk?.index === 0) await this.ctx.arriveGate(gates.afterChunk.gate, this.signal);

    const afterChunk = async (): Promise<boolean> => {
      this.emitted += 1;
      if (reply.streamFault && this.emitted === reply.streamFault.afterChunks) { await this.fault(reply); return false; }
      if (gates?.afterChunk && this.emitted === gates.afterChunk.index) await this.ctx.arriveGate(gates.afterChunk.gate, this.signal);
      if (reply.chunkDelayMs && reply.chunkDelayMs > 0) await sleep(reply.chunkDelayMs, this.signal);
      return this.open;
    };

    if (reply.thinking) {
      const startedAt = now();
      for (const piece of chunkText(reply.thinking.text, reply.chunkSize)) {
        if (!this.update(pb.msg(U.thinking, pb.bytes(1, piece)), pb.varint(U.startedAt, now()))) return false;
        if (!(await afterChunk())) return false;
      }
      this.update(pb.msg(U.thinkingDone, pb.varint(1, now() - startedAt)));
    }
    if (reply.text) {
      for (const piece of chunkText(reply.text, reply.chunkSize)) {
        if (!this.update(pb.msg(U.text, pb.bytes(1, piece)), pb.varint(U.startedAt, now()))) return false;
        if (!(await afterChunk())) return false;
      }
    }
    return this.open;
  }

  private assistantMessage(reply: MockReplySpec, toolParts: unknown[]): JsonMessage {
    const content: unknown[] = [];
    if (reply.thinking) content.push({ type: 'reasoning', text: reply.thinking.text });
    if (reply.text) content.push({ type: 'text', text: reply.text });
    content.push(...toolParts);
    return { role: 'assistant', content, id: String(this.step) };
  }

  /** One model call and whatever tools it asks for; true when the model wants another call. */
  private async runStep(): Promise<boolean> {
    this.step += 1;
    const stepStart = now();
    const normalized = this.normalized();
    const reply = await this.ctx.dispatch(normalized);
    if (reply.delayMs && reply.delayMs > 0) await sleep(reply.delayMs, this.signal);

    if (reply.error) {
      this.failWith(reply.error);
      throw createAbortError('Mock error reply sent');
    }

    this.finalGate = reply.gates?.afterComplete;
    const usage = computeUsage(normalized, reply);
    this.usage.input += usage.inputTokens;
    this.usage.output += usage.outputTokens;
    this.usage.cacheRead += usage.cacheReadTokens;
    this.usage.cacheWrite += usage.cacheCreationTokens;
    this.usage.reasoning += usage.reasoningTokens;

    if (!(await this.streamContent(reply))) throw createAbortError('Stream ended by fault');
    if (reply.text) {
      await this.runHook(HOOK.afterAgentResponse, [
        pb.bytes(1, reply.text), pb.bytes(2, this.request.conversationId), pb.bytes(3, this.generationId), pb.bytes(4, this.request.model),
        pb.varint(7, usage.inputTokens), pb.varint(8, usage.outputTokens),
      ]);
    }

    const calls = reply.toolCalls ?? [];
    const callIds = calls.map((call, index) => call.id ?? `${index}_tool_${randomUUID()}`);
    const toolParts = calls.map((call, index) => {
      const parsed = call.rawArguments !== undefined ? safeJsonParse(call.rawArguments) : { ok: true as const, value: call.arguments ?? {} };
      return {
        type: 'tool-call', toolCallId: callIds[index], toolName: call.name,
        args: parsed.ok && isRecord(parsed.value) ? parsed.value : {},
      };
    });
    const assistant = this.assistantMessage(reply, toolParts);

    if (!calls.length) {
      this.sendCheckpoint(assistant);
      this.appendMessage(assistant);
      this.sendCheckpoint();
      this.update(pb.msg(U.stepCompleted, pb.varint(1, this.step), pb.varint(2, now() - stepStart)));
      return false;
    }

    if (reply.gates?.beforeToolUse) await this.ctx.arriveGate(reply.gates.beforeToolUse, this.signal);
    this.sendCheckpoint(assistant);
    const outcomes: ToolOutcome[] = [];
    this.update(pb.msg(U.toolRequests, pb.varint(1, calls.length)));
    for (const [index, call] of calls.entries()) {
      const callId = callIds[index]!;
      const modelCallId = `${this.request.conversationId}-${this.modelCallSeq++}`;
      const malformed = call.rawArguments !== undefined && !safeJsonParse(call.rawArguments).ok;
      // The call is shown as started before the CLI runs it, as the real server does.
      this.previewCall(call, callId, modelCallId);
      const outcome = await this.runTool(call, callId, malformed);
      outcomes.push(outcome);
      const shown = outcome.toolCall(true);
      if (shown.length) this.update(pb.msg(U.toolCompleted, pb.bytes(1, callId), pb.msg(2, shown), pb.bytes(3, modelCallId)), pb.varint(U.startedAt, now()));
    }
    this.storeStep(assistant, calls, callIds, outcomes);
    this.sendCheckpoint();
    this.update(pb.msg(U.stepCompleted, pb.varint(1, this.step), pb.varint(2, now() - stepStart)));
    return true;
  }

  private storeStep(assistant: JsonMessage, calls: MockToolCallSpec[], callIds: string[], outcomes: ToolOutcome[]): void {
    this.appendMessage(assistant);
    for (const [index, call] of calls.entries()) {
      const callId = callIds[index]!;
      const outcome = outcomes[index]!;
      this.appendMessage({
        role: 'tool',
        content: [{ type: 'tool-result', toolCallId: callId, toolName: call.name, result: outcome.text, experimental_content: [{ type: 'text', text: outcome.text }, ...(outcome.image ? [{ type: 'image', data: outcome.image.toString('base64'), mimeType: 'image/png' }] : [])] }],
        id: callId,
        providerOptions: { cursor: { highLevelToolCallResult: outcome.high } },
      });
    }
  }

  /** `AskQuestion`: args are `{ title, questions: [{ id, prompt, options: [{ id, label }], allowMultiple }] }`. */
  private async runAsk(args: Record<string, unknown>, callId: string): Promise<ToolOutcome> {
    const questions = (Array.isArray(args.questions) ? args.questions : []).filter(isRecord);
    const labels = new Map<string, string>();
    const encoded = questions.map((question) => {
      const options = (Array.isArray(question.options) ? question.options : []).filter(isRecord);
      for (const option of options) labels.set(`${asString(question.id)}/${asString(option.id)}`, asString(option.label));
      return pb.msg(2,
        pb.bytes(1, asString(question.id)), pb.bytes(2, asString(question.prompt)),
        ...options.map((option) => pb.msg(3, pb.bytes(1, asString(option.id)), pb.bytes(2, asString(option.label)))),
        question.allowMultiple === true && pb.bool(4, true));
    });
    const queryId = ++this.execSeq;
    this.send(pb.msg(S.interaction, pb.varint(1, queryId), pb.msg(3, pb.msg(1, pb.bytes(1, asString(args.title)), ...encoded), pb.bytes(2, callId))));
    const reply = await this.channel.waitFor((m) => m[0]?.no === C.interaction && pbNumber(pbMessage(m, C.interaction) ?? [], 1) === queryId, this.signal, EXEC_TIMEOUT_MS);
    const result = pbPath(reply, C.interaction, 3, 1) ?? [];
    const success = pbMessage(result, 1);
    const rejected = pbMessage(result, 3);
    const error = pbMessage(result, 2);
    if (!success) {
      const text = rejected ? 'The user skipped the questions' : (pbString(error ?? [], 1) ?? 'AskQuestion failed');
      return { text, isError: true, high: { output: { error: { error: text } }, isError: true }, toolCall: () => Buffer.alloc(0) };
    }
    const answers = pbAllBytes(success, 1).map((raw) => pbTryDecode(raw)).map((fields) => {
      const questionId = pbString(fields, 1) ?? '';
      const picked = fields.filter((field) => field.no === 2 && Buffer.isBuffer(field.value)).map((field) => (field.value as Buffer).toString('utf8'));
      return `${questionId}: ${[...picked.map((id) => labels.get(`${questionId}/${id}`) ?? id), pbString(fields, 3) ?? ''].filter(Boolean).join(', ')}`;
    });
    const text = `User answered: ${answers.join('; ')}`;
    return { text, isError: false, high: { output: { success: { answers: answers.map((answer) => ({ answer })) } }, isError: false }, toolCall: () => Buffer.alloc(0) };
  }

  private previewCall(call: MockToolCallSpec, callId: string, modelCallId: string): void {
    const kind = toolKindOf(call.name);
    const raw = call.rawArguments !== undefined ? safeJsonParse(call.rawArguments) : { ok: true as const, value: call.arguments ?? {} };
    const args = raw.ok && isRecord(raw.value) ? raw.value : {};
    const path = firstString(args, 'path', 'file_path', 'target_file') ?? '';
    const command = firstString(args, 'command', 'cmd') ?? '';
    const tool = kind === 'read' ? pb.msg(8, pb.msg(1, pb.bytes(1, path)))
      : kind === 'write' || kind === 'str_replace' ? pb.msg(12, pb.msg(1, pb.bytes(1, path)))
        : kind === 'shell' ? pb.msg(1, pb.msg(1, pb.bytes(1, command), pb.bytes(4, callId)))
          : undefined;
    if (!tool) return;
    this.update(pb.msg(U.toolStarted, pb.bytes(1, callId), pb.msg(2, tool, pb.bytes(57, callId), pb.varint(59, now())), pb.bytes(3, modelCallId)), pb.varint(U.startedAt, now()));
  }

  private failWith(error: MockErrorSpec): void {
    this.endStream({ code: connectErrorCode(error.status), message: error.message });
  }

  private turnEnded(): Buffer {
    return pb.msg(S.update, pb.msg(U.turnEnded,
      pb.varint(1, this.usage.input), pb.varint(2, this.usage.output), pb.varint(3, this.usage.cacheRead),
      pb.varint(4, this.usage.cacheWrite), pb.varint(5, this.usage.reasoning), pb.varint(6, now())));
  }

  // ---- the run ----

  async execute(): Promise<void> {
    const first = await this.channel.waitFor((m) => m[0]?.no === C.run, this.signal, HANDSHAKE_TIMEOUT_MS);
    this.request = parseRunRequest(first);
    this.send(pb.msg(S.update, pb.bytes(U.heartbeat, '')));
    this.heartbeat = setInterval(() => { this.send(pb.msg(S.update, pb.bytes(U.heartbeat, ''))); }, HEARTBEAT_MS);
    this.heartbeat.unref?.();

    // Environment: the CLI answers with its workspace and folders, which the preamble below repeats.
    this.send(pb.msg(S.exec, pb.msg(X.context, pb.bytes(2, this.request.conversationId))));
    try {
      const reply = await this.channel.waitFor((m) => m[0]?.no === C.exec && Boolean(pbMessage(pbMessage(m, C.exec) ?? [], X.context)), this.signal, CONTEXT_TIMEOUT_MS);
      const env = pbPath(reply, C.exec, X.context, 1, 1, 4);
      this.context = { workspace: pbString(env ?? [], 2) ?? this.context.workspace, terminalsFolder: pbString(env ?? [], 7) ?? '' };
    } catch (err) {
      if (isAbortError(err)) throw err;
    }

    await this.loadHistory();
    if (!this.conversation.ids.length) {
      this.appendMessage({ role: 'system', content: 'You are the offline mock model of the Riffet CLI compatibility suite. Follow the scripted replies.' });
      this.appendMessage({
        role: 'user',
        content: `<user_info>\nOS Version: mock\n\nShell: sh\n\nWorkspace Path: ${this.context.workspace}\n\nIs directory a git repo: No\n</user_info>`,
      });
    }
    if (this.request.text !== undefined) {
      this.appendMessage({
        role: 'user',
        content: [{ type: 'text', text: `<timestamp>${timestampText(now())}</timestamp>\n<user_query>\n${this.request.text}\n</user_query>` }],
        providerOptions: { cursor: { requestId: this.channel.id } },
      });
    }
    if (this.request.completions?.length) {
      this.appendMessage({ role: 'user', content: notificationMessage(this.request.completions, now()) });
    }
    this.sendCheckpoint();

    if (this.request.text !== undefined) {
      await this.runHook(HOOK.beforeSubmitPrompt, [
        pb.bytes(1, this.request.text), pb.bytes(4, this.request.conversationId), pb.bytes(5, this.generationId), pb.bytes(6, this.request.model),
      ]);
    }

    // The CLI resumes a run when an exec it still had in flight (a slow hook) fails to write after the stream ended. The turn
    // it resumes is finished, so a resume that finds the model's final message answers nothing; asking the model again would
    // store the same reply twice, which the real server does not do for a resume of a completed turn.
    const last = this.conversation.messages.at(-1);
    const finished = this.request.resume && last?.role === 'assistant'
      && !(Array.isArray(last.content) && last.content.some((part) => isRecord(part) && part.type === 'tool-call'));
    for (let guard = 0; !finished && guard < 64; guard++) {
      if (!(await this.runStep())) break;
    }

    // The turn is over: end it the way the server does, then wait for what the client still owes.
    this.send(this.turnEnded());
    await this.runHook(HOOK.stop, [
      pb.bytes(1, 'completed'), pb.varint(2, 0), pb.bytes(3, this.request.conversationId), pb.bytes(4, this.generationId), pb.bytes(5, this.request.model),
      pb.varint(8, this.usage.input), pb.varint(9, this.usage.output), pb.varint(10, this.usage.cacheRead), pb.varint(11, this.usage.cacheWrite),
    ]);
    if (this.finalGate) await this.ctx.arriveGate(this.finalGate, this.signal);
    await settleWithin(this.acks, SETTLE_TIMEOUT_MS);
    this.endStream();
  }

  private async loadHistory(): Promise<void> {
    const ids = pbAllBytes(this.request.state ?? [], 1).filter((id) => id.length === 32);
    for (const id of ids) {
      const data = await this.getBlob(id);
      if (!data || data[0] !== 0x7b) continue;
      const parsed = safeJsonParse(data.toString('utf8'));
      if (!parsed.ok || !isRecord(parsed.value) || typeof parsed.value.role !== 'string') continue;
      this.conversation.ids.push(id);
      this.conversation.messages.push(parsed.value as unknown as JsonMessage);
    }
  }

  finishCancelled(): void {
    if (this.res.writableEnded || this.res.destroyed) return;
    this.res.write(connectFrame(0, this.turnEnded()));
    this.endStream();
  }

  dispose(): void {
    clearInterval(this.heartbeat);
  }
}

// ---- server ---------------------------------------------------------------------------------

function fakeJwt(): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: 'mock-user', exp: Math.floor(Date.now() / 1000) + 86_400 })}.${Buffer.from('mock').toString('base64url')}`;
}

function modelEntry(model: MockModelInfo): Buffer {
  const name = model.displayName ?? model.id;
  return pb.msg(1, pb.bytes(1, model.id), pb.bytes(3, model.id), pb.bytes(4, name), pb.bytes(5, name), pb.varint(7, 0));
}

export class CursorAgentServer {
  private readonly channels = new Map<string, RunChannel>();
  private readonly blobs = new Map<string, Buffer>();
  private readonly active = new Set<AbortController>();

  constructor(private readonly ctx: ProtocolRuntimeContext, private readonly options: CursorAgentOptions = {}) {}

  rememberBlob(id: Buffer, data: Buffer): void {
    const key = id.toString('hex');
    this.blobs.delete(key);
    this.blobs.set(key, data);
    if (this.blobs.size > BLOB_CACHE_LIMIT) this.blobs.delete(this.blobs.keys().next().value!);
  }

  blob(id: Buffer): Buffer | undefined {
    return this.blobs.get(id.toString('hex'));
  }

  private channel(id: string): RunChannel {
    let channel = this.channels.get(id);
    if (!channel) {
      channel = new RunChannel(id);
      this.channels.set(id, channel);
      // A channel nobody attached to (a request id that never opened a stream) must not live forever.
      setTimeout(() => { if (!channel!.attached) this.channels.delete(id); }, 60_000).unref?.();
    }
    return channel;
  }

  async close(): Promise<void> {
    for (const controller of this.active) controller.abort();
    for (const channel of this.channels.values()) channel.dispose();
    this.channels.clear();
  }

  async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    let raw = await readBuffer(req);
    if (req.headers['content-encoding'] === 'gzip' && raw.length) raw = gunzipSync(raw);
    if (pathname === '/auth/exchange_user_api_key') {
      writeJson(res, 200, { accessToken: fakeJwt(), refreshToken: fakeJwt(), authId: 'mock-auth' });
      return;
    }
    if (pathname === '/aiserver.v1.BidiService/BidiAppend') {
      const decoded = decodeBidiAppend(raw);
      const requestId = String(req.headers['x-request-id'] ?? decoded.requestId);
      this.channel(requestId).push(decoded.seqno, decoded.data);
      res.writeHead(200, { 'content-type': 'application/proto' });
      res.end();
      return;
    }
    if (pathname === '/agent.v1.AgentService/RunSSE') {
      await this.runStream(req, res);
      return;
    }
    debug('control', pathname);
    this.control(res, pathname);
  }

  private control(res: ServerResponse, pathname: string): void {
    const models = this.ctx.getModels();
    if (pathname.endsWith('/GetUsableModels')) {
      this.proto(res, Buffer.concat(models.map(modelEntry)));
    } else if (pathname.endsWith('/GetDefaultModelForCli')) {
      this.proto(res, models[0] ? modelEntry(models[0]) : Buffer.alloc(0));
    } else if (pathname.startsWith('/aiserver.v1.AnalyticsService/')) {
      writeJson(res, 200, {});
    } else {
      // An empty message is a valid answer for every other call the CLI makes at startup.
      this.proto(res, Buffer.alloc(0));
    }
  }

  private proto(res: ServerResponse, body: Buffer): void {
    res.writeHead(200, { 'content-type': 'application/proto', 'content-length': String(body.length) });
    res.end(body);
  }

  private async runStream(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestId = String(req.headers['x-request-id'] ?? '') || randomUUID();
    const channel = this.channel(requestId);
    channel.attached = true;
    debug('RunSSE', requestId, 'original', req.headers['x-original-request-id'], 'resend', req.headers['x-cursor-resend'], Object.keys(req.headers).filter((k) => k.startsWith('x-')).join(','));
    res.writeHead(200, { 'content-type': 'application/connect+proto', 'connect-content-encoding': 'identity', 'cache-control': 'no-cache' });
    res.flushHeaders?.();
    const { signal, cleanup } = createResponseAbortController(req, res);
    const controller = new AbortController();
    this.active.add(controller);
    const link = () => controller.abort();
    channel.onCancel = link;
    signal.addEventListener('abort', link, { once: true });
    const run = new TurnRun(this, channel, res, controller.signal, this.ctx, req.headers, this.options.hooks ?? 'none');
    try {
      await run.execute();
    } catch (err) {
      if (channel.cancelled && !res.writableEnded && !res.destroyed) {
        // A cancelled turn still ends the way a finished one does, so the client can start the next.
        run.finishCancelled();
      } else if (!isAbortError(err) && !res.writableEnded && !res.destroyed) {
        run.endStream({ code: 'internal', message: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      debug('stream closed', requestId, 'ended', res.writableEnded);
      run.dispose();
      cleanup();
      signal.removeEventListener('abort', link);
      this.active.delete(controller);
      this.channels.delete(requestId);
      channel.dispose();
      if (!res.writableEnded && !res.destroyed) res.end();
    }
  }
}
