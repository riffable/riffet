import { isDeepStrictEqual } from 'node:util';
import { CURSOR_CHAT_CACHE_BUDGET, type NativeTurnTarget } from '@contracts';
import { samePathSync } from '@riffet/plugin-api/kit';
import { ChatReader, dynamicArguments, localShellCommand, taskNotification, userQuery, type ChatMessage, type ChatPart } from '../native/chat-store.js';

/** How far back from the end of the chat a call is looked for: the one a hook reports is the newest the CLI is running. */
const LOOKBACK = 64;
const ATTEMPTS = 3;
const RETRY_MS = 100;

const parts = (message: ChatMessage) => (Array.isArray(message.content) ? message.content : []);

/**
 * The hooks name a call by an id of their own, which is not the `toolCallId` its chat store files it under, and the
 * transcript can only be merged by the latter. At the time `postToolUse` runs the store holds the call but not yet
 * its result (the CLI writes the result after the hook returns), so the call of the same command that has no result
 * is the one the hook is about. More than one such call (the same command run in parallel) cannot be told apart:
 * `undefined`, so that nothing is attached rather than something to the wrong call.
 */
export function unresolvedShellCall(reader: ChatReader, command: string): string | undefined {
  const snapshot = reader.snapshot();
  if (!snapshot) return undefined;
  const messages: ChatMessage[] = [];
  for (const id of snapshot.messageIds.slice(-LOOKBACK)) {
    const message = reader.message(id);
    if (message) messages.push(message);
  }
  if (snapshot.pending) messages.push(snapshot.pending);
  // Only the current turn: an earlier call of the same command that was cut off has no result either.
  const turn = messages.slice(messages.findLastIndex(message => message.role === 'user') + 1);
  const answered = new Set<string>();
  for (const message of turn) for (const part of parts(message)) if (part.type === 'tool-result' && typeof part.toolCallId === 'string') answered.add(part.toolCallId);
  const open: string[] = [];
  for (const message of turn) {
    for (const part of parts(message)) {
      if (part.type !== 'tool-call' || part.toolName !== 'Shell' || typeof part.toolCallId !== 'string' || answered.has(part.toolCallId)) continue;
      const args = part.args as { command?: unknown } | undefined;
      if (args?.command === command && !open.includes(part.toolCallId)) open.push(part.toolCallId);
    }
  }
  return open.length === 1 ? open[0] : undefined;
}

/** `unresolvedShellCall` over the chat store at `path`, retried briefly in case the store is a step behind the hook. */
export async function resolveShellCall(path: string, command: string): Promise<string | undefined> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const reader = new ChatReader(path);
    try {
      if (reader.available()) {
        const found = unresolvedShellCall(reader, command);
        if (found) return found;
      }
    } finally { reader.close(); }
    if (attempt + 1 < ATTEMPTS) await new Promise(resolve => setTimeout(resolve, RETRY_MS));
  }
  return undefined;
}

type ModelCall = Extract<ChatPart, { type: 'tool-call' }>;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const callPart = (part: ChatPart): part is ModelCall =>
  part?.type === 'tool-call' && typeof part.toolCallId === 'string' && Boolean(part.toolCallId) && typeof part.toolName === 'string';
const GENERATED_TOOL_ID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const LEAF_TOOLS = new Set(['Read', 'Grep', 'Glob', 'Write', 'Delete', 'List', 'ReadLints', 'Shell']);

function nativeToolName(name: string): string {
  if (name === 'ReadFile') return 'Read';
  if (name === 'rg') return 'Grep';
  if (name === 'StrReplace') return 'Write';
  return name;
}

function mcpCall(call: ModelCall): boolean {
  const args = record(call.args);
  return call.toolName === 'CallDynamicTool' && typeof args?.toolName === 'string'
    && typeof args.namespace === 'string' && Boolean(args.namespace) && args.namespace !== 'cursor';
}

function matchesToolName(call: ModelCall, hookName: string): boolean {
  if (nativeToolName(call.toolName) === nativeToolName(hookName)) return true;
  if (call.toolName !== 'CallDynamicTool') return false;
  const args = record(call.args);
  if (typeof args?.toolName !== 'string') return false;
  return args.namespace === 'cursor' ? args.toolName === hookName : mcpCall(call) && `MCP:${args.toolName}` === hookName;
}

/** Some local executors generate a fresh hook id even for model calls. Match only their documented input shape. */
function matchesGeneratedId(call: ModelCall, hookName: string, input: Record<string, unknown> | undefined): boolean {
  const args = record(call.args);
  if (!args || !input) return false;
  if (hookName === 'Shell') {
    const cwd = args.working_directory ?? args.cwd;
    return typeof input.command === 'string' && Boolean(input.command) && input.command === args.command
      && (!cwd || (typeof cwd === 'string' && typeof input.cwd === 'string' && Boolean(input.cwd) && samePathSync(cwd, input.cwd)));
  }
  if (!hookName.startsWith('MCP:') || !mcpCall(call)) return false;
  const modelInput = args.arguments;
  const parsed = dynamicArguments(modelInput);
  // The parser uses an empty object for malformed arguments as well as for a no-argument call.
  return (record(modelInput) !== undefined || Object.keys(parsed).length > 0 || typeof modelInput === 'string' && /^\{\s*\}$/.test(modelInput.trim()))
    && isDeepStrictEqual(parsed, input);
}

function matchingModelCall(message: ChatMessage, answered: Set<string>, id: string, name: string, input: Record<string, unknown> | undefined): string | undefined {
  const open = parts(message).filter(callPart).filter(part => !answered.has(part.toolCallId));
  const exact = open.filter(part => part.toolCallId === id);
  if (exact.length) return exact.length === 1 && matchesToolName(exact[0]!, name) ? id : undefined;
  if (answered.has(id) || !GENERATED_TOOL_ID.test(id)) return undefined;
  // The local Shell and MCP executors can generate separate ids. A sibling such as Task or
  // AwaitShell can fire its own hooks, so only use unique inputs alongside known independent calls.
  if (!open.every(part => LEAF_TOOLS.has(nativeToolName(part.toolName)) || mcpCall(part))) return undefined;
  const matches = open.filter(part => matchesToolName(part, name) && matchesGeneratedId(part, name, input));
  return matches.length === 1 ? matches[0]!.toolCallId : undefined;
}

/** The latest assistant step must own the hook, and its preceding user message must own the generation. */
export function resolveSteerToolCall(path: string, target: NativeTurnTarget, payload: Record<string, unknown>): string | undefined {
  const { conversation_id, generation_id, tool_use_id, tool_name } = payload;
  if (conversation_id !== target.nativeSessionId || generation_id !== target.turnId
    || typeof tool_use_id !== 'string' || !tool_use_id || typeof tool_name !== 'string' || !tool_name) return undefined;

  const reader = new ChatReader(path);
  try {
    const snapshot = reader.snapshot();
    if (!snapshot?.rootAvailable || snapshot.contextIncomplete || snapshot.meta.agentId !== target.nativeSessionId || snapshot.meta.subagentInfo) return undefined;
    const input = record(payload.tool_input);
    const answered = new Set<string>();
    let match: string | undefined;
    let readTail = true;
    if (snapshot.pending) {
      match = matchingModelCall(snapshot.pending, answered, tool_use_id, tool_name, input);
      if (!match) return undefined;
    }
    // An in-flight call is inline in the root or is in the newest committed assistant step. Once
    // it matches, look back only to prove turn ownership. Reads use the store's indexed blob ids.
    let remaining = CURSOR_CHAT_CACHE_BUDGET.maxBytes;
    for (let index = snapshot.messageIds.length - 1; index >= 0; index -= 1) {
      const blob = reader.readMessage(snapshot.messageIds[index]!);
      if (blob.status !== 'ok' || (remaining -= blob.bytes) < 0) return undefined;
      const { message } = blob;
      if (message.role === 'user') {
        const requestId = message.providerOptions?.cursor?.requestId;
        if (requestId || taskNotification(message) || localShellCommand(message) || userQuery(message)) {
          return requestId === target.turnId ? match : undefined;
        }
      } else if (message.role === 'assistant') {
        if (!match) {
          match = matchingModelCall(message, answered, tool_use_id, tool_name, input);
          if (!match) return undefined;
        }
        readTail = false;
      } else if (readTail) {
        for (const part of parts(message)) {
          if (part?.type !== 'tool-result' || typeof part.toolCallId !== 'string') continue;
          if (part.toolCallId === match) return undefined;
          answered.add(part.toolCallId);
        }
      }
    }
    return undefined;
  } finally {
    reader.close();
  }
}
