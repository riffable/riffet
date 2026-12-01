import { SERVER_BUDGET } from '../../../../../packages/contracts/src/budgets.js';
import { projectTranscript } from '../shared/context-transcript.js';
import { transcriptChunks, transcriptLines, type TranscriptFileStamp } from '../shared/transcript-file.js';
import { rolloutRows, type RolloutRows } from './rollout-records.js';

/**
 * The latest successful `update_plan` call persisted in a Codex rollout — or, for TRAE CLI's
 * Claude-style harness, the task list its `TaskCreate` / `TaskUpdate` calls built up.
 * App-server turn history keeps plan prose, but not this structured todo state.
 */
export interface RolloutPlanSnapshot {
  entries: Array<Record<string, unknown>>;
  timestamp: string;
  ordinal?: number;
  /** Native call identity when history exposes the successful update as an item. */
  callId?: string;
  turnId?: string;
}

/** Normalize the structured plan shape used by both app-server and rollout records. */
export function normalizePlanEntries(value: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: Array<Record<string, unknown>> = [];
  for (const valueEntry of value) {
    const entry = record(valueEntry);
    const step = string(entry?.step);
    if (!entry || !step?.trim() || !isKnownPlanStatus(entry.status)) return undefined;
    entries.push({ content: step, status: planStatus(entry.status) });
  }
  return entries;
}

const TASK_TOOLS = new Set(['TaskCreate', 'TaskUpdate']);

interface PendingTaskCall {
  name: string;
  subject?: string;
  taskId?: string;
  status?: string;
  timestamp: string;
  turnId?: string;
}

type Pending = { plan: RolloutPlanSnapshot } | { task: PendingTaskCall };

/** Folds only the turn boundaries and plan calls needed to recover the latest structured plan. */
class RolloutPlanReader {
  private activeTurnId: string | undefined;
  private readonly pending = new Map<string, { value: Pending; bytes: number }>();
  private pendingBytes = 0;
  private taskBytes = 0;
  private readonly tasks = new Map<string, { content: string; status: 'pending' | 'in_progress' | 'completed' }>();
  private last?: RolloutPlanSnapshot | Omit<RolloutPlanSnapshot, 'entries'>;

  get latest(): RolloutPlanSnapshot | undefined {
    const last = this.last;
    return last && ('entries' in last ? last : { ...last, entries: taskEntries(this.tasks) });
  }

  constructor(previous?: RolloutPlanReader) {
    if (!previous) return;
    this.activeTurnId = previous.activeTurnId;
    this.pending = new Map(previous.pending);
    this.pendingBytes = previous.pendingBytes;
    this.tasks = new Map(previous.tasks);
    this.taskBytes = previous.taskBytes;
    this.last = previous.last;
  }

  row(row: Record<string, unknown>): void {
    const payload = record(row.payload);
    if (!payload) return;

    if (row.type === 'event_msg') {
      if (payload.type === 'task_started') this.activeTurnId = string(payload.turn_id);
      else if (payload.type === 'task_complete' || payload.type === 'turn_aborted') {
        const completedTurnId = string(payload.turn_id);
        if (!completedTurnId || completedTurnId === this.activeTurnId) this.activeTurnId = undefined;
      }
      return;
    }

    if (row.type !== 'response_item') return;
    if (payload.type === 'function_call' && payload.name === 'update_plan') {
      const callId = string(payload.call_id);
      const timestamp = string(row.timestamp);
      if (!callId || !timestamp || !Number.isFinite(Date.parse(timestamp))) return;
      const args = typeof payload.arguments === 'string' ? parseJson(payload.arguments) : record(payload.arguments);
      const entries = normalizePlanEntries(record(args)?.plan);
      if (!entries) return;
      this.addPending(callId, { plan: {
        entries,
        timestamp,
        callId,
        ...(typeof row.ordinal === 'number' && Number.isFinite(row.ordinal) ? { ordinal: row.ordinal } : {}),
        ...(this.activeTurnId ? { turnId: this.activeTurnId } : {}),
      } });
      return;
    }

    if (payload.type === 'function_call' && TASK_TOOLS.has(String(payload.name))) {
      const callId = string(payload.call_id);
      const timestamp = string(row.timestamp);
      const args = record(typeof payload.arguments === 'string' ? parseJson(payload.arguments) : payload.arguments);
      if (callId && timestamp && args) this.addPending(callId, { task: {
        name: String(payload.name), subject: string(args.subject) ?? (payload.name === 'TaskCreate' ? string(args.description) : undefined),
        taskId: typeof args.taskId === 'string' || typeof args.taskId === 'number' ? String(args.taskId) : undefined,
        status: string(args.status), timestamp, turnId: this.activeTurnId,
      } });
      return;
    }

    if (payload.type === 'function_call_output') {
      const callId = string(payload.call_id);
      if (!callId) return;
      const pending = this.takePending(callId);
      if (!pending) return;
      if ('plan' in pending) {
        if (planOutputSucceeded(payload.output)) this.last = pending.plan;
        return;
      }
      const call = pending.task;
      if (this.applyTaskCall(call, payload.output)) {
        this.last = { timestamp: call.timestamp, callId, ...(call.turnId ? { turnId: call.turnId } : {}) };
      }
    }
  }

  private addPending(id: string, value: Pending): void {
    const bytes = Buffer.byteLength(id) + Buffer.byteLength(JSON.stringify(value));
    if (bytes > SERVER_BUDGET.rolloutPlanBytes) return;
    this.takePending(id);
    while (this.pendingBytes + bytes > SERVER_BUDGET.rolloutPlanBytes) this.takePending(this.pending.keys().next().value!);
    this.pending.set(id, { value, bytes });
    this.pendingBytes += bytes;
  }

  private takePending(id: string): Pending | undefined {
    const found = this.pending.get(id);
    if (!found) return undefined;
    this.pending.delete(id);
    this.pendingBytes -= found.bytes;
    return found.value;
  }

  private applyTaskCall(call: PendingTaskCall, output: unknown): boolean {
    const text = typeof output === 'string' ? output : safeStringify(output);
    const create = call.name === 'TaskCreate';
    const id = create ? /\btask\s+#?([\w-]+)\s+created\b/i.exec(text)?.[1] : call.taskId;
    if (!id || (!create && !/\bupdated\b/i.test(text))) return false;
    const existing = this.tasks.get(id);
    const idBytes = Buffer.byteLength(id);
    const previous = existing ? idBytes + Buffer.byteLength(existing.content) : 0;
    if (!create && call.status === 'deleted') {
      if (!this.tasks.delete(id)) return false;
      this.taskBytes -= previous;
      return true;
    }
    const content = call.subject ?? (!create ? existing?.content : undefined);
    if (!content || (create && !content.trim())) return false;
    const next = this.taskBytes - previous + idBytes + Buffer.byteLength(content);
    if (next > SERVER_BUDGET.rolloutPlanBytes || (!existing && this.tasks.size >= SERVER_BUDGET.transcriptIndexEntries)) return false;
    this.tasks.set(id, { content, status: create ? 'pending' : isKnownPlanStatus(call.status) ? planStatus(call.status) : existing?.status ?? 'pending' });
    this.taskBytes = next;
    return true;
  }
}

const PLAN_MARKERS = ['"task_started"', '"task_complete"', '"turn_aborted"', '"update_plan"', '"TaskCreate"', '"TaskUpdate"', '"function_call_output"'];
const planCall = {
  type: true, name: true, call_id: true,
  arguments: { '': true, plan: { '*': { step: true, status: true } }, subject: true, description: true, taskId: true, status: true },
  output: { '': true, '*': { type: true, text: true }, text: true, message: true },
} as const;
const PLAN_PROJECTION = {
  type: true, timestamp: true, ordinal: true,
  payload: { ...planCall, turn_id: true, items: { '*': planCall } },
} as const;

export interface RolloutPlanRead {
  stamp: TranscriptFileStamp;
  offset: number;
  reader: RolloutPlanReader;
  snapshot?: RolloutPlanSnapshot;
}

/** Folds only a pinned rollout's new committed records and publishes its cursor after validation. */
export async function readRolloutPlan(path: string, stamp: TranscriptFileStamp, previous?: RolloutPlanRead): Promise<RolloutPlanRead> {
  const append = previous && stamp.dev === previous.stamp.dev && stamp.ino === previous.stamp.ino && stamp.size > previous.stamp.size;
  const reader = new RolloutPlanReader(append ? previous.reader : undefined);
  const signal = AbortSignal.timeout(SERVER_BUDGET.transcriptReadMs);
  let offset = append ? previous.offset : 0;
  let snapshot: RolloutPlanSnapshot | undefined;
  for await (const { text, start, end, terminated } of transcriptLines(path, { stamp, start: offset, signal, includeUnterminated: true, allowAppend: true })) {
    if (terminated) offset = end;
    // A closed transcript can end without LF. Preview it without advancing the append cursor.
    const target = terminated ? reader : new RolloutPlanReader(reader);
    if (text !== undefined) {
      if (!PLAN_MARKERS.some(marker => text.includes(marker))) continue;
      for (const row of rolloutRows(text)) target.row(row);
    } else {
      const chunks = transcriptChunks(path, { stamp, signal, start, end, allowAppend: true });
      for await (const result of projectTranscript(chunks, PLAN_PROJECTION, { includeUnterminated: true, maxRowBytes: SERVER_BUDGET.rolloutPlanBytes })) {
        if (result.row) for (const row of rolloutRows([result.row])) target.row(row);
      }
    }
    if (!terminated) snapshot = target.latest;
  }
  return { stamp, offset, reader, snapshot: snapshot ?? reader.latest };
}

/** Parse the latest completed plan update, keeping its source turn and position in the rollout. */
export function parseRolloutPlan(content: RolloutRows): RolloutPlanSnapshot | undefined {
  const reader = new RolloutPlanReader();
  for (const row of rolloutRows(content)) reader.row(row);
  return reader.latest;
}

/** Tasks in their numeric order when every id is a number, which is how the CLI numbers them. */
function taskEntries(tasks: Map<string, { content: string; status: string }>): Array<Record<string, unknown>> {
  const entries = [...tasks];
  if (entries.every(([id]) => /^\d+$/.test(id))) entries.sort(([left], [right]) => Number(left) - Number(right));
  return entries.map(([, task]) => ({ content: task.content, status: task.status }));
}

function planStatus(value: unknown): 'pending' | 'in_progress' | 'completed' {
  if (value === 'completed') return 'completed';
  if (value === 'inProgress' || value === 'in_progress') return 'in_progress';
  return 'pending';
}

function isKnownPlanStatus(value: unknown): boolean {
  return value === 'pending' || value === 'inProgress' || value === 'in_progress'
    || value === 'completed';
}

function planOutputSucceeded(value: unknown): boolean {
  const output = typeof value === 'string' ? value : safeStringify(value);
  if (!output || /^\s*(error|failed|failure|rejected|invalid)\b/i.test(output)) return false;
  return /\bplan updated\b/i.test(output);
}

function parseJson(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}

function safeStringify(value: unknown): string {
  try { return JSON.stringify(value) ?? ''; } catch { return ''; }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length ? value : undefined;
}
