import { captureTranscriptFile } from '../shared/transcript-file.js';
import type { NativeWorkbenchEvent, Session } from '../../../../../packages/contracts/src/index.js';
import { contextTranscriptRows } from '../shared/context-transcript.js';
import { AppError } from '../../errors.js';
import type { UsageTranscript } from '../../../../../packages/plugin-api/src/kit/stats.js';
import type { NativeBackendHost, NativeBackendProfileConfig, NativeShareReadOptions } from '../types.js';
import type { CodexFlavor } from './flavors.js';
import { findCodexRollout, readRolloutUsage } from './rollout-usage.js';
import { projectShareRollout, readCodexShare } from './share-read.js';
import { codexContextProjection, codexContextRowIdentity } from './context-transcript.js';
import { asRecord } from './util.js';

/** How long a rollout must sit unwritten before its last turn is taken as finished. */
const ROLLOUT_QUIET_MS = 60_000;

/** Reads the thread's rollout file directly; the app-server is not involved. */
export async function usageTranscript(flavor: CodexFlavor, session: Session, profile: NativeBackendProfileConfig, known?: string, signal?: AbortSignal): Promise<UsageTranscript | undefined> {
  signal?.throwIfAborted();
  const threadId = session.nativeSessionId;
  const file = threadId ? await findCodexRollout(flavor.stateHome(profile.config), threadId, signal) : undefined;
  if (!threadId || !file) return known === 'none' ? undefined : { generation: 'none', entries: [] };
  const info = await captureTranscriptFile(file);
  signal?.throwIfAborted();
  const quiet = Date.now() - info.mtimeMs >= ROLLOUT_QUIET_MS;
  const generation = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${quiet ? 'quiet' : 'busy'}`;
  if (generation === known) return undefined;
  const entries = (await readRolloutUsage(file, threadId, info, quiet, signal)).map(usage => ({ usage }));
  return { generation, entries };
}

export async function readContextTranscript(flavor: CodexFlavor, session: Session, profile: NativeBackendProfileConfig, options: { maxBytes: number; signal: AbortSignal }): Promise<NativeWorkbenchEvent[]> {
  options.signal.throwIfAborted();
  if (!session.nativeSessionId) return [];
  // Earlier topics are other threads' rollouts; the journal holds them all in order.
  if (session.previousNativeSessionIds?.length) throw new AppError('SESSION_REFERENCE_UNAVAILABLE', 'Use the saved journal for a conversation over several threads', 409);
  const file = await findCodexRollout(flavor.stateHome(profile.config), session.nativeSessionId, options.signal);
  if (!file) throw new AppError('SESSION_REFERENCE_UNAVAILABLE', 'The native history file is unavailable', 409);
  const rows: Array<Record<string, unknown>> = [];
  const read = { ...options, allowAppend: true, overflowProjection: codexContextRowIdentity };
  for await (const { row } of contextTranscriptRows(file, codexContextProjection, read, undefined, contextRolloutRow)) {
    if (row.type === 'session_meta') {
      const metadata = asRecord(row.payload);
      const id = metadata?.id ?? metadata?.session_id;
      if (id && id !== session.nativeSessionId) throw new AppError('SESSION_REFERENCE_UNAVAILABLE', 'The native history belongs to another thread', 409);
      if (metadata?.history_base) {
        throw new AppError('SESSION_REFERENCE_UNAVAILABLE', 'Use the saved journal for inherited native history', 409);
      }
    } else rows.push(row);
  }
  options.signal.throwIfAborted();
  return projectShareRollout(rows, session.id, session.nativeSessionId, true).events;
}

function contextRolloutRow(row: Record<string, unknown>): boolean {
  if (row.type === 'session_meta' || row.type === 'turn_context' || row.type === 'history_mutation') return true;
  const payload = asRecord(row.payload);
  if (!payload) return false;
  if (row.type === 'event_msg') {
    if (payload.type === 'item_completed') return String(asRecord(payload.item)?.type).toLowerCase() !== 'reasoning';
    return ['task_started', 'task_complete', 'turn_aborted', 'entered_review_mode', 'exited_review_mode'].includes(String(payload.type));
  }
  if (row.type !== 'response_item') return false;
  if (payload.type === 'message') {
    if (payload.role !== 'user') return payload.role === 'assistant';
    const kinds = asRecord(payload.internal_chat_message_metadata_passthrough)?.content_item_kinds;
    return !Array.isArray(kinds) || kinds.some(kind => typeof kind === 'string' && kind.startsWith('user.'));
  }
  return payload.type === 'function_call' || payload.type === 'custom_tool_call';
}

export function readShareTranscript(flavor: CodexFlavor, host: NativeBackendHost, session: Session, profile: NativeBackendProfileConfig, options?: NativeShareReadOptions) {
  return readCodexShare(host, session, flavor.stateHome(profile.config), options);
}
