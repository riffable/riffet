import { stat } from 'node:fs/promises';
import { SERVER_BUDGET } from '@contracts';
import type { AgentContext, AgentContextHistoryOptions, AgentHistory, AgentHistoryOptions, AgentHost } from '@riffet/plugin-api/experimental/agent';
import {
  AppError, captureTranscriptFile, contextTranscriptRows, type Projection,
  SHARE_MAX_CHILDREN as MAX_CHILDREN, shareChildReferences as childReferences, shareUnavailable as unavailable,
} from '@riffet/plugin-api/kit';
import { findDroidTranscript, parseDroidEntries, projectDroidChain, readDroidTranscript } from './history.js';
import { isDroidPrompt, isHiddenMessage, type DroidMessage } from './events.js';

/** Refuse a parse that raced a rewrite or append; retries use fresh parser instances. */
async function fileStamp(path: string): Promise<string> {
  const info = await stat(path);
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

async function stableFile<T>(path: string, read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    const before = await fileStamp(path);
    let result: T;
    try { result = await read(); } catch (error) {
      if (error instanceof AppError && error.code === 'NATIVE_HISTORY_CHANGED') continue;
      throw error;
    }
    signal?.throwIfAborted();
    const after = await fileStamp(path);
    signal?.throwIfAborted();
    if (before === after) return result;
  }
  throw new AppError('SHARE_HISTORY_CHANGED', 'The conversation is still being written; try sharing again shortly', 409);
}

export async function readDroidShare(host: AgentHost, { session, project }: AgentContext, options: AgentHistoryOptions = {}): Promise<AgentHistory> {
  const deadline = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  signal.throwIfAborted();
  if (!session.nativeSessionId) return { events: [], subagents: [] };
  const read = async (id: string, child = false) => {
    signal.throwIfAborted();
    const file = await findDroidTranscript(id, project.cwd, undefined, signal);
    signal.throwIfAborted();
    if (!file) throw unavailable('The Droid conversation history file does not exist');
    return await stableFile(file, async () => {
      const transcript = await readDroidTranscript(file, id, { share: true, messagesOnly: options.messagesOnly, signal });
      if (transcript.chain[0]?.parentId) throw unavailable('The Droid conversation history is missing a parent message');
      return projectDroidChain(transcript, { sessionId: session.id, unbounded: true }, child ? false : messageId => {
        const runId = host.view.runIdOfMessage?.(session.id, messageId);
        return runId ? { runId, commandId: '' } : undefined;
      });
    }, signal);
  };
  const events = await read(session.nativeSessionId);
  if (options.messagesOnly) return { events, subagents: [] };
  const subagents: AgentHistory['subagents'] = [], warnings: string[] = [];
  const sizeOf = (items: typeof events) => items.reduce((bytes, event) => bytes + Buffer.byteLength(JSON.stringify(event)), 0);
  let held = sizeOf(events);
  if (held > SERVER_BUDGET.parsedTranscriptBytes) throw new AppError('SHARE_HISTORY_TOO_LARGE', 'The Droid conversation history exceeds the read limit', 413);
  const pending = childReferences(events), visited = new Set([session.nativeSessionId]);
  for (let index = 0; index < pending.length && index < MAX_CHILDREN; index++) {
    signal.throwIfAborted();
    const child = pending[index]!;
    if (visited.has(child.agentId)) continue;
    visited.add(child.agentId);
    try {
      const childEvents = await read(child.agentId, true);
      const bytes = sizeOf(childEvents);
      if (bytes + held > SERVER_BUDGET.parsedTranscriptBytes) {
        warnings.push('部分子 Agent 的历史不可用');
        break;
      }
      held += bytes;
      subagents.push({ ...child, events: childEvents });
      pending.push(...childReferences(childEvents));
    } catch { signal.throwIfAborted(); warnings.push(`子 Agent ${child.agentId} 的历史不可用`); }
  }
  if (pending.length > MAX_CHILDREN) warnings.push('部分子 Agent 的历史不可用');
  signal.throwIfAborted();
  return { events, subagents, warnings };
}

const contextTree = {
  type: true, id: true, parentId: true, timestamp: true, seq: true,
  message: { role: true, visibility: true, content: { '*': { type: true } } },
} satisfies Record<string, Projection>;
const contextBodies = {
  message: { content: { '*': { type: true, text: true, mediaType: true, mimeType: true, source: { media_type: true } } } },
} satisfies Record<string, Projection>;

export async function readDroidContext(_host: AgentHost, { session, project }: AgentContext, options: AgentContextHistoryOptions) {
  if (!session.nativeSessionId) return [];
  const file = await findDroidTranscript(session.nativeSessionId, project.cwd, undefined, options.signal);
  if (!file) throw new AppError('SESSION_REFERENCE_UNAVAILABLE', 'The native history file is unavailable', 409);
  const readOptions = { ...options, stamp: await captureTranscriptFile(file), includeUnterminated: true };
  const budget = { bytes: 0, rows: 0 };
  const rows: Array<Record<string, unknown>> = [], lineOf = new Map<string, number>();
  for await (const { row, line } of contextTranscriptRows(file, contextTree, readOptions, budget, row => row.type === 'message')) {
    rows.push(row);
    if (typeof row.id === 'string') lineOf.set(row.id, line);
  }
  const transcript = parseDroidEntries(rows, file, session.nativeSessionId);
  const visible = new Map<number, DroidMessage>();
  for (const message of transcript.chain) {
    const line = lineOf.get(message.id);
    if (line !== undefined && (isDroidPrompt(message) || (message.role === 'assistant' && !isHiddenMessage(message)))) visible.set(line, message);
  }
  if (!visible.size) { options.signal.throwIfAborted(); return []; }
  for await (const { row, line } of contextTranscriptRows(file, index => visible.has(index) ? contextBodies : undefined, readOptions, budget)) {
    const content = (row.message as { content?: unknown } | undefined)?.content;
    if (Array.isArray(content)) visible.get(line)!.content = content;
  }
  options.signal.throwIfAborted();
  return projectDroidChain(transcript, { sessionId: session.id, unbounded: true }, false).flatMap(event => {
    if (event.type === 'agent_message_chunk') return [event];
    if (event.type !== 'user_message_chunk') return [];
    const id = (event.raw as { id?: unknown } | undefined)?.id;
    return typeof id === 'string' ? [{ ...event, nativeAliases: [id] }] : [event];
  });
}

