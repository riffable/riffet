import type { NativeWorkbenchEvent } from '@contracts';
import type { JobLog } from './job-log.js';
import { JOB_LOG_MS, jobPayload, type JobWatch, type ParentTranscriptBatch, type Watch } from './watch.js';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === 'string' ? value : undefined);

/** Whether `batch` is still the watch's current reading of its parent chat. */
export function parentBatchCurrent(watch: Watch, batch: ParentTranscriptBatch): boolean {
  return !watch.closed && watch.chat?.chatId === batch.chatId && watch.chat.generation === batch.generation;
}

/**
 * Follows the background shell jobs of this conversation.
 *
 * Only an explicit `job` marker starts a background row: it comes from a non-blocking Shell call or
 * a CLI result that carries a shell id, background reason, or trusted log path. Ordinary Shell
 * results also have `jobResult` fields for their transcript row, but must not be promoted here.
 * A background job's own log is re-read about once a second until it reports an exit. Jobs started
 * inside a subagent are followed too, so their row is just as live wherever it is rendered.
 */
export async function followJobs(watch: Watch, events: NativeWorkbenchEvent[], readLog: (path: string) => Promise<JobLog | undefined>, batch?: ParentTranscriptBatch): Promise<void> {
  if (batch && !parentBatchCurrent(watch, batch)) return;
  recordJobEvents(watch, events);
  await refreshJobLogs(watch, readLog, batch);
  emitJobUpdates(watch, batch);
}

/** Apply canonical parent/child tool updates before any job-log I/O can yield. */
export function recordJobEvents(watch: Watch, events: NativeWorkbenchEvent[]): void {
  const byShellId = new Map<string, JobWatch>();
  for (const job of watch.jobs.values()) if (job.id) byShellId.set(job.id, job);
  let shellCalls: Map<string, NativeWorkbenchEvent> | undefined;
  const findShellCall = (toolCallId: string) => {
    if (!shellCalls) {
      shellCalls = new Map();
      const remember = (items: NativeWorkbenchEvent[]) => {
        for (const item of items) {
          if (item.type === 'tool_call' && item.data.toolName === 'Shell' && typeof item.data.toolCallId === 'string') {
            shellCalls!.set(item.data.toolCallId, item);
          }
        }
      };
      remember(watch.chat?.events ?? []);
      for (const item of watch.subagents.values()) remember(item.transcript.events);
      remember(events);
    }
    return shellCalls.get(toolCallId);
  };
  for (const event of events) {
    const data = event.data;
    const start = isRecord(data.job) ? data.job : undefined;
    const toolCallId = str(data.toolCallId);
    if (start && toolCallId) {
      const job = watch.jobs.get(toolCallId) ?? { toolCallId, title: '', command: '', status: 'running' as const, readAt: 0 };
      const call = event.type === 'tool_call' ? event : findShellCall(toolCallId);
      const input = isRecord(call?.data.rawInput) ? call.data.rawInput : undefined;
      if (!job.startedAt) job.startedAt = call?.createdAt || event.createdAt || undefined;
      job.title = str(start.title) ?? (job.title || str(call?.data.title) || '');
      job.command = str(start.command) ?? (job.command || str(input?.command) || '');
      job.id = str(start.id) ?? job.id;
      job.outputPath = str(start.outputPath) ?? job.outputPath;
      if (start.status === 'succeeded' || start.status === 'failed') job.status = start.status;
      watch.jobs.set(toolCallId, job);
      if (job.id) byShellId.set(job.id, job);
    }
    const result = isRecord(data.jobResult) ? data.jobResult : undefined;
    if (!result) continue;
    const job = (result.id ? byShellId.get(String(result.id)) : undefined) ?? (toolCallId ? watch.jobs.get(toolCallId) : undefined);
    if (!job) continue;
    if (str(result.id)) { job.id = str(result.id); byShellId.set(job.id!, job); }
    job.outputPath = str(result.outputPath) ?? job.outputPath;
    job.matched = str(result.matched) ?? job.matched;
    if (typeof result.runningMs === 'number') job.runningMs = result.runningMs;
    if (typeof result.exitCode === 'number') job.exitCode = result.exitCode;
    if (Array.isArray(data.content)) {
      const output = data.content.flatMap((part) => {
        if (!isRecord(part)) return [];
        const content = isRecord(part.content) ? part.content : part;
        return typeof content.text === 'string' ? [content.text] : [];
      }).join('\n');
      if (output) { job.output = output.slice(-64 * 1024); job.truncated = output.length > 64 * 1024; }
    }
    if (result.status === 'succeeded' || result.status === 'failed' || result.status === 'running') job.status = result.status;
  }
  while (watch.jobs.size > 512) {
    const settled = [...watch.jobs.values()].find((job) => job.status !== 'running');
    if (!settled) break;
    watch.jobs.delete(settled.toolCallId);
  }
}

/** Log reads are maintenance: transcript-derived job state is already registered synchronously. */
async function refreshJobLogs(watch: Watch, readLog: (path: string) => Promise<JobLog | undefined>, batch?: ParentTranscriptBatch): Promise<void> {
  for (const job of watch.jobs.values()) {
    if (batch && !parentBatchCurrent(watch, batch)) return;
    if (!job.outputPath) continue;
    const live = job.status === 'running';
    // Read a running job about once a second so its row looks live, and a finished one once more:
    // the CLI writes the exit block after the output, and a job the agent awaited is already
    // finished by the time its log is first seen.
    if (!live && job.finalRead) continue;
    if (live && job.readAt > 0 && Date.now() - job.readAt < JOB_LOG_MS) continue;
    job.readAt = Date.now();
    if (!live) job.finalRead = true;
    const log = await readLog(job.outputPath);
    if (watch.closed || (batch && !parentBatchCurrent(watch, batch))) return;
    if (watch.jobs.get(job.toolCallId) !== job) continue;
    if (!log) continue;
    // A transcript result can settle the job while a log snapshot is being read. Discard that
    // entire stale snapshot; the next maintenance pass will read the final log without blocking
    // parent transcript delivery in the meantime.
    if (live && job.status !== 'running') continue;
    if (log.title) job.title = log.title;
    if (log.command) job.command = job.command || log.command;
    // While it is running the log is the authority on whether it still is; once the transcript
    // has said it finished, that wins. A canonical result can arrive while this read is pending,
    // so inspect the current status rather than the value captured before awaiting the log.
    if (job.status === 'running' && log.status) job.status = log.status;
    if (log.runningMs) job.runningMs = log.runningMs;
    if (log.exitCode !== undefined) job.exitCode = log.exitCode;
    if (log.output !== undefined) { job.output = log.output; job.truncated = log.truncated; }
  }
}

export function emitJobUpdates(watch: Watch, batch?: ParentTranscriptBatch): void {
  if (batch && !parentBatchCurrent(watch, batch)) return;
  for (const job of watch.jobs.values()) {
    const payload = jobPayload(job);
    const signature = JSON.stringify(payload);
    if (signature === job.signature) continue;
    job.signature = signature;
    watch.emit({ type: 'job', job: payload });
  }
}
