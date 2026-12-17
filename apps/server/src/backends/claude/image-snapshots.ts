import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { NativeWorkbenchEvent, Session } from '../../../../../packages/contracts/src/index.js';
import type { SyncLane } from '../../../../../packages/contracts/src/sync.js';
import { servingKey } from '../../journal/ingest.js';
import type { Journal } from '../../journal/journal.js';
import { findClaudeTranscript } from './transcript-files.js';
import { readRange } from './lane-read.js';
import { IMAGE_AGENT_ID, MAX_IMAGE_SNAPSHOT_ROW_BYTES, parseRow, record, recordedImageBytes, toolResultImages, toolResultsOf, type ClaudeRow } from './rows.js';

/** Seeks into a transcript belonging to this conversation and checks the exact tool result identity. */
export async function readClaudeImage(journal: Journal | undefined, session: Session, configDir: string, snapshot: string, maxBytes: number, cwd?: string): Promise<Buffer | undefined> {
  if (!journal || snapshot.length > 2048) return undefined;
  let values: unknown;
  try { values = JSON.parse(Buffer.from(snapshot, 'base64url').toString('utf8')); } catch { return undefined; }
  if (!Array.isArray(values) || values.length !== 9) return undefined;
  const [sessionId, agentId, offset, length, rowId, toolUseId, index, lane, eventId] = values as unknown[];
  if (typeof sessionId !== 'string' || (sessionId !== session.nativeSessionId && !session.previousNativeSessionIds?.includes(sessionId))) return undefined;
  if (agentId !== null && (typeof agentId !== 'string' || !IMAGE_AGENT_ID.test(agentId))) return undefined;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0
    || typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1 || length > MAX_IMAGE_SNAPSHOT_ROW_BYTES || !Number.isSafeInteger(offset + length)
    || typeof rowId !== 'string' || typeof toolUseId !== 'string' || typeof eventId !== 'string'
    || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= 4) return undefined;
  if (lane !== 'main' && (typeof lane !== 'string' || !lane.startsWith('sub:'))) return undefined;
  const event = journal.entity(servingKey(journal, session.id, lane as SyncLane).key, eventId)?.payload as NativeWorkbenchEvent | undefined;
  if (event?.type !== 'tool_call_update' || event.data.toolCallId !== toolUseId || event.data.status !== 'completed'
    || !Array.isArray(event.data.content) || !event.data.content.some(item => {
      const image = record(record(item)?.content);
      return image?.type === 'image' && image.snapshot === snapshot;
    })) return undefined;
  const main = await findClaudeTranscript(configDir, sessionId, cwd);
  if (!main) return undefined;
  const root = await realpath(join(configDir, 'projects')).catch(() => undefined);
  if (!root) return undefined;
  const project = basename(dirname(main));
  const path = agentId
    ? join(root, project, sessionId, 'subagents', `agent-${agentId}.jsonl`)
    : join(root, project, `${sessionId}.jsonl`);
  if (await realpath(path).catch(() => undefined) !== path) return undefined;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
  if (!handle) return undefined;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || offset + length > stat.size) return undefined;
    const start = Math.max(0, offset - 1);
    const bytes = await readRange(handle, start, offset + length);
    if (bytes.length !== offset + length - start || bytes.at(-1) !== 0x0a || offset > 0 && bytes[0] !== 0x0a) return undefined;
    let row: ClaudeRow | undefined;
    try { row = parseRow(bytes.toString('utf8', offset - start), true); } catch { return undefined; }
    if (!row || (row.uuid ?? `line-${offset}`) !== rowId
      || (row.sessionId !== undefined && row.sessionId !== sessionId)
      || (agentId ? row.agentId !== undefined && row.agentId !== agentId : row.isSidechain === true || row.agentId !== undefined)) return undefined;
    const result = toolResultsOf(row).find(part => part.tool_use_id === toolUseId && part.is_error !== true);
    const source = record(toolResultImages(result?.content)[index]?.source);
    const size = recordedImageBytes(source);
    return size && size <= maxBytes && typeof source?.data === 'string' ? Buffer.from(source.data, 'base64') : undefined;
  } finally { await handle.close(); }
}
