import { stat } from 'node:fs/promises';
import type { Session } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { findDroidTranscript, readDroidTranscript, projectDroidChain } from '../droid/history.js';
import type { NativeBackendHost, NativeShareReadOptions, NativeShareTranscript } from '../types.js';
import { SHARE_MAX_CHILDREN as MAX_CHILDREN, shareChildReferences as childReferences, shareUnavailable as unavailable } from '../../../../../packages/plugin-api/src/kit/share-read.js';

// The generic part of a share read lives in the kit; the old names stay for the readers that use them.
export { MAX_CHILDREN, childReferences, unavailable };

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

export async function readDroidShare(host: NativeBackendHost, session: Session, options: NativeShareReadOptions = {}): Promise<NativeShareTranscript> {
  const deadline = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  signal.throwIfAborted();
  if (!session.nativeSessionId) return { events: [], subagents: [] };
  const cwd = host.getProject(session.projectId).cwd;
  const read = async (id: string, child = false) => {
    signal.throwIfAborted();
    const file = await findDroidTranscript(id, cwd, undefined, signal);
    signal.throwIfAborted();
    if (!file) throw unavailable('The Droid conversation history file does not exist');
    return await stableFile(file, async () => {
      const transcript = await readDroidTranscript(file, id, { share: true, messagesOnly: options.messagesOnly, signal });
      if (transcript.chain[0]?.parentId) throw unavailable('The Droid conversation history is missing a parent message');
      return projectDroidChain(transcript, { sessionId: session.id, unbounded: true }, child ? false : messageId => {
        const runId = host.findRunIdByNativeMessage(session.id, messageId);
        return runId ? { runId, commandId: '' } : undefined;
      });
    }, signal);
  };
  const events = await read(session.nativeSessionId);
  if (options.messagesOnly) return { events, subagents: [] };
  const subagents: NativeShareTranscript['subagents'] = [], warnings: string[] = [];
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
