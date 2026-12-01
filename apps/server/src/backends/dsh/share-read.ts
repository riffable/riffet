import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SERVER_BUDGET, type NativeWorkbenchEvent, type Session } from '../../../../../packages/contracts/src/index.js';
import { AppError } from '../../errors.js';
import type { NativeBackendHost, NativeBackendProfileConfig, NativeShareReadOptions, NativeShareTranscript } from '../types.js';
import { projectDshEvent } from './events.js';
import { dshInstallRequire, storageCompression } from './log-store.js';
import { runtimeSettings } from './settings.js';

interface ColdLog { header: { id: string; cwd?: string }; events: unknown[] }
interface ReadContext {
  fiber: { dispose(): Promise<void> };
  sessionPersistence: unknown;
}

/** Load only DSH's official persistence reader. No profile, agents, tools, hooks or LLM services are mounted. */
export async function readDshShare(host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, options: NativeShareReadOptions = {}): Promise<NativeShareTranscript> {
  const deadline = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  signal.throwIfAborted();
  if (!session.nativeSessionId) return { events: [], subagents: [] };
  const settings = runtimeSettings(profile);
  const require = await dshInstallRequire(settings);
  signal.throwIfAborted();
  if (!require) throw new AppError('SHARE_HISTORY_UNAVAILABLE', 'The DSH read-only history parser is unavailable', 409);
  let modules: unknown[];
  try {
    modules = await Promise.all(['@deepseek-ai/cordis', '@deepseek-ai/dsh-session-persistence-jsonl', '@deepseek-ai/dsh-session-query'].map(async name => await import(pathToFileURL(require.resolve(name)).href)));
  } catch { signal.throwIfAborted(); throw new AppError('SHARE_HISTORY_UNAVAILABLE', 'This DSH installation lacks the official read-only history parser', 409); }
  signal.throwIfAborted();
  const { Context } = modules[0] as { Context: new () => ReadContext };
  const { apply } = modules[1] as { apply(context: ReadContext, config: { root: string; compression: 'none' | 'zstd' }): Promise<void> };
  const { readColdSessionLog } = modules[2] as { readColdSessionLog(persistence: unknown, id: string, signal?: AbortSignal): Promise<ColdLog> };
  const context = new Context(), root = join(settings.profileHome, 'sessions');
  const cwd = resolve(host.getProject(session.projectId).cwd);
  try {
    // The default DSH profile owns this root; sniff only the released physical encoding, leaving decoding to DSH.
    const compression = await storageCompression(root, signal);
    signal.throwIfAborted();
    await apply(context, { root, compression });
    signal.throwIfAborted();
    let retainedBytes = 0, retainedEvents = 0;
    const read = async (id: string) => {
      signal.throwIfAborted();
      // This public reader preserves fork inheritance and synthesizes the official interrupted turn closer.
      const log = await readColdSessionLog(context.sessionPersistence, id, signal);
      signal.throwIfAborted();
      if (log.header.id !== id || !log.header.cwd || resolve(log.header.cwd) !== cwd) throw new AppError('SHARE_HISTORY_SCOPE_MISMATCH', 'The DSH conversation history belongs to another workspace', 409);
      const events: NativeWorkbenchEvent[] = [];
      let bytes = 0;
      for (const [index, record] of log.events.entries()) {
        if (index % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
        signal.throwIfAborted();
        const projected = projectDshEvent(record, { sessionId: session.id, unbounded: true, messagesOnly: options.messagesOnly, omitRaw: true });
        for (const event of projected) {
          bytes += Buffer.byteLength(JSON.stringify(event));
          if (retainedBytes + bytes > SERVER_BUDGET.shareTranscriptBytes || retainedEvents + events.length >= SERVER_BUDGET.transcriptIndexEntries) {
            throw new AppError('SHARE_HISTORY_TOO_LARGE', 'The DSH conversation history exceeds the share read limit', 413);
          }
          events.push(event);
        }
      }
      retainedBytes += bytes;
      retainedEvents += events.length;
      return events;
    };
    const events = await read(session.nativeSessionId), warnings: string[] = [], subagents: NativeShareTranscript['subagents'] = [];
    if (options.messagesOnly) return { events, subagents };
    const pending = [...events], visited = new Set([session.nativeSessionId]);
    for (let index = 0; index < pending.length; index++) {
      signal.throwIfAborted();
      const event = pending[index]!;
      const result = event.data.subagentResult as { agentId?: unknown } | undefined;
      const agentId = result?.agentId, toolCallId = event.data.toolCallId;
      if (typeof agentId !== 'string' || typeof toolCallId !== 'string' || visited.has(agentId)) continue;
      if (visited.size > 128) { warnings.push('部分子 Agent 的历史不可用'); break; }
      visited.add(agentId);
      try {
        const childEvents = await read(agentId);
        subagents.push({ toolCallId, agentId, events: childEvents });
        for (const child of childEvents) pending.push(child);
      } catch { signal.throwIfAborted(); warnings.push(`子 Agent ${agentId} 的历史不可用`); }
    }
    return { events, subagents, warnings };
  } finally { await context.fiber.dispose(); }
}
