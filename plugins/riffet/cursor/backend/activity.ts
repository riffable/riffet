import type { NativeActivity, NativeJob, NativeStatus, NativeWorkbenchEvent } from '@contracts';
import { activityId, activityOfEvent, activityTitle, ActivityLedger, clipDetail, withActivity } from '@riffet/plugin-api/kit';
import type { WatchMessage } from '../native/watch.js';

/** The activity of one Cursor job. A running one carries `stop`: the CLI's own task list ends it (`native/task-stop.ts`). */
export function cursorJobActivity(job: NativeJob): NativeActivity {
  const status = job.status === 'succeeded' ? 'completed' : job.status === 'failed' ? 'failed' : job.status;
  return {
    id: activityId('cursor', job.toolCallId || job.id || ''),
    kind: 'background_task',
    status,
    title: activityTitle(job.title || job.command, '后台任务'),
    ...(job.output ? { detail: clipDetail(job.output) } : {}),
    toolCallId: job.toolCallId,
    ...(job.startedAt ? { startedAt: job.startedAt } : {}),
    ...(status !== 'running' && status !== 'unknown' && job.runningMs ? { durationMs: job.runningMs } : {}),
    ...(status === 'running' ? { stop: { via: 'protocol' as const } } : {}),
    task: { kind: 'shell', ...(job.command ? { command: job.command } : {}), ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}) },
  };
}

/** A `Task` call that asked for a background subagent, kept until the subagent's store says it is working or done. */
interface BackgroundTask { title: string; prompt: string; startedAt: string }

/** The activity of one background subagent; its id is the launching call's, as a Cursor subagent has no other. */
export function cursorAgentActivity(toolCallId: string, task: BackgroundTask, running: boolean): NativeActivity {
  return {
    id: activityId('cursor', `agent:${toolCallId}`),
    kind: 'background_task',
    status: running ? 'running' : 'completed',
    title: activityTitle(task.title, '子代理'),
    toolCallId,
    startedAt: task.startedAt,
    ...(running ? { stop: { via: 'protocol' as const } } : {}),
    task: { kind: 'agent' },
  };
}

/**
 * What one conversation's status says of its activities (`NativeStatus.activity`): the background jobs
 * and subagents the native service follows, and a compaction from the `preCompact` hook until the chat
 * store archives it. A compaction reaches clients through the journal (`transcript-source.ts`); a
 * background task is filed on the lane by the backend (`onTask`), as only the lane's ledger keeps a stop.
 */
export class CursorActivities {
  private readonly ledger = new ActivityLedger((activity) => {
    this.onChange?.();
    if (activity.kind === 'background_task') this.onTask?.(activity);
  });
  /** What each background `Task` call asked for, by its tool call id. */
  private readonly tasks = new Map<string, BackgroundTask>();
  /** Whether each subagent's store is open, as last reported: a store can open before the parent transcript names the call. */
  private readonly working = new Map<string, boolean>();
  /** The compaction the `preCompact` hook reported and no archive has completed yet. */
  private liveCompactionId: string | undefined;
  private compactionStarts = 0;
  /** A changed activity changes the status summary; the owner of a live stream sets this. */
  onChange?: () => void;
  /** A background task changed state: the owner of the conversation's journal lane files it, so clients see it and can stop it. */
  onTask?: (activity: NativeActivity) => void;

  /**
   * The `preCompact` hook fired: the CLI is compacting now. There is no end hook, so this stays
   * running until the store archives it (see {@link observe}) or the turn ends without one.
   */
  compactionStarted(info: { generationId?: string; trigger?: 'manual' | 'auto'; preTokens?: number }): void {
    this.compactionStarts += 1;
    // A generation can compact twice; the ended first activity cannot come back to life.
    const base = activityId('cursor', `compaction:${info.generationId ?? 'live'}`);
    const known = this.ledger.get(base);
    const id = known && known.status !== 'running' && known.status !== 'stopping' ? `${base}:${this.compactionStarts}` : base;
    this.liveCompactionId = id;
    this.ledger.apply({
      id, kind: 'compaction', status: 'running', title: '上下文压缩', startedAt: new Date().toISOString(),
      compaction: { trigger: info.trigger ?? 'auto', ...(info.preTokens !== undefined ? { preTokens: info.preTokens } : {}) },
    });
  }

  /** The turn ended (or the CLI went away) with the live compaction still running and no archive landed: it will not finish. */
  settleLiveCompaction(): void {
    const current = this.liveCompactionId ? this.ledger.get(this.liveCompactionId) : undefined;
    if (current && (current.status === 'running' || current.status === 'stopping')) this.ledger.apply({ ...current, status: 'unknown' });
  }

  /** Takes in what the watch read: an archive that lands while the hook's compaction runs completes it, and a job changes its activity. */
  observe(message: WatchMessage): void {
    if (message.type === 'status' && message.status.phase === 'offline') this.settleTasks();
    if (message.type === 'append' || message.type === 'reset' || message.type === 'subagent') this.noteTasks(message.events);
    if (message.type === 'append' && this.liveCompactionId) {
      const live = this.ledger.get(this.liveCompactionId);
      const archived = message.events.some(event => activityOfEvent(event)?.kind === 'compaction');
      if (archived && live && (live.status === 'running' || live.status === 'stopping' || live.status === 'unknown')) {
        this.ledger.apply({ ...live, status: 'completed' });
        this.liveCompactionId = undefined;
      }
    } else if (message.type === 'job') this.ledger.apply(cursorJobActivity(message.job));
    else if (message.type === 'subagent' && message.running !== undefined) {
      this.working.delete(message.toolCallId);
      this.working.set(message.toolCallId, message.running);
      while (this.working.size > 512) this.working.delete(this.working.keys().next().value!);
      this.applyTask(message.toolCallId);
    }
  }

  private applyTask(toolCallId: string): void {
    const task = this.tasks.get(toolCallId), running = this.working.get(toolCallId);
    // A store the CLI has not opened yet reads as not working; that is not an end, and an ended task cannot start again.
    if (task && running !== undefined && (running || this.ledger.get(activityId('cursor', `agent:${toolCallId}`)))) this.ledger.apply(cursorAgentActivity(toolCallId, task, running));
  }

  private noteTasks(events: NativeWorkbenchEvent[]): void {
    for (const event of events) {
      const subagent = event.type === 'tool_call' && event.data.kind === 'agent' && typeof event.data.subagent === 'object' ? event.data.subagent as { background?: unknown; description?: unknown; prompt?: unknown } : undefined;
      const toolCallId = typeof event.data.toolCallId === 'string' ? event.data.toolCallId : undefined;
      if (!subagent || subagent.background !== true || !toolCallId || this.tasks.has(toolCallId)) continue;
      this.tasks.set(toolCallId, { title: typeof subagent.description === 'string' ? subagent.description : '', prompt: typeof subagent.prompt === 'string' ? subagent.prompt : '', startedAt: event.createdAt || new Date().toISOString() });
      while (this.tasks.size > 512) this.tasks.delete(this.tasks.keys().next().value!);
      this.applyTask(toolCallId);
    }
  }

  /** The CLI that held the background tasks is gone or no longer followed: they read as unknown until a CLI reports them again. */
  settleTasks(): void { this.ledger.settleWhere(activity => activity.kind === 'background_task', 'unknown'); }

  /** What the CLI's task list may call `activity`: a shell by its description or command, a subagent by the first line of its prompt. */
  listedTitles(activity: NativeActivity): string[] {
    const task = activity.toolCallId ? this.tasks.get(activity.toolCallId) : undefined;
    const prompt = task?.prompt.trim();
    const titles = activity.task?.kind === 'agent'
      ? [prompt?.split('\n').find(line => line.trim()), prompt, task?.title, activity.title]
      : [activity.title, activity.task?.command];
    return [...new Set(titles.filter((title): title is string => Boolean(title?.trim())))];
  }

  status(status: NativeStatus): NativeStatus { return withActivity(status, this.ledger.list()); }
}
