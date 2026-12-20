import { memo, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { AssistantRunSummary, NativeActivity, NativeJob, Session, SessionGoal, SessionOutputsSummary, TurnOutlineV3 } from '@contracts';
import { IconCheck, IconInfo } from '@/components/icons';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Spinner, StatusDot } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { backendLabel, sessionBackend } from '@/lib/backends';
import { isActiveSession, sessionActivityAt } from '@/lib/session-order';
import { cn, relativeTime } from '@/lib/utils';
import { OutputTurnMenu } from './OutputTurnMenu';
import { FileDiffDialog } from '../panels/FileDiffDialog';
import { FileIcon } from '../panels/fileVisuals';
import { useLists } from '../state/stores';
import { BackgroundTaskItem } from './Activities';
import { CallSessionIcon, callSessionStatus, sortCalledSessions, useCallStatusLabel } from './agentCalls';
import { goalStatusLabel, todoEntries, todoSettled, type TodoEntry } from './ComposerDock';
import { AsideMemberRuns } from './MemberBackgroundRuns';
import type { TimelineItem } from './model';
import { formatDuration, subagentTitle, transcriptDuration, backgroundTaskSummary, type SubagentBrief } from './SessionWorkActions';
import { sessionOutputs, type EditCacheEntry, type SessionOutput } from './sessionAsideModel';
import { useSwitchedIn } from './sessionFrame';
import { subagentList, SubagentContext, type NativeJobStore, type SubagentStore } from './subagents';
import { shortFileLabels } from './toolView';

/** A titled group of the right aside; the model-collaboration page shares it. */
export function Section({ title, meta, hint, children }: { title: string; meta?: ReactNode; hint?: string; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-1.5 flex items-center px-2 text-2xs font-medium text-fg-4">
        <span>{title}</span>
        {hint && (
          <Tip label={hint} side="bottom">
            <button
              type="button"
              aria-label={hint}
              className="ml-1 inline-flex size-4 items-center justify-center rounded-piece text-fg-4 transition-colors hover:text-fg-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              <IconInfo className="size-3" />
            </button>
          </Tip>
        )}
        {meta !== undefined && <span className="ml-auto tabular-nums">{meta}</span>}
      </h2>
      {children}
    </section>
  );
}

function TodoMark({ status }: { status: TodoEntry['status'] }) {
  if (status === 'completed') return <span className="grid size-3.5 place-items-center rounded-full bg-fg-4 text-bg"><IconCheck className="size-2.5" strokeWidth={3} /></span>;
  if (status === 'in_progress') return <span className="grid size-3.5 place-items-center rounded-full border-[1.5px] border-accent"><span className="size-1.5 rounded-full bg-accent" /></span>;
  return <span className="size-3.5 rounded-full border-[1.5px] border-fg-4/70" />;
}

/** A list longer than this folds: settled items into one line, and the rest after this many. */
const PLAN_LIMIT = 6;

const foldButton = 'flex h-7 w-full items-center gap-2.5 rounded-control px-2 text-left text-2xs text-fg-4 transition-colors hover:bg-hover hover:text-fg-3';

const Plan = memo(function Plan({ goal, todos }: { goal?: SessionGoal; todos: TodoEntry[] }) {
  const { t } = useLingui();
  const [expanded, setExpanded] = useState(false);
  const done = todos.filter((todo) => todo.status === 'completed').length;
  const settled = todos.filter(todoSettled);
  const open = todos.filter((todo) => !todoSettled(todo));
  const folds = todos.length > PLAN_LIMIT && !expanded;
  // Folded, the list leads with the work still ahead, the current item first among it.
  const visible = folds ? open.slice(0, PLAN_LIMIT - (settled.length ? 1 : 0)) : todos;
  const hiddenOpen = folds ? open.length - visible.length : 0;
  return (
    <Section title={t`计划`} meta={todos.length ? `${done} / ${todos.length}` : goal ? goalStatusLabel(goal) : undefined}>
      {goal?.objective && <Tip label={goal.objective}><p className={cn('mb-2 line-clamp-4 px-2 text-sm text-fg-2 wrap-anywhere', goal.status === 'blocked' && 'text-warning')}>{goal.objective}</p></Tip>}
      {goal?.status === 'blocked' && goal.reason && <p className="mb-2 line-clamp-3 px-2 text-2xs text-warning">{goal.reason}</p>}
      {todos.length > 0 && (
        <ul className="flex flex-col gap-1">
          {folds && settled.length > 0 && (
            <li><button type="button" onClick={() => setExpanded(true)} className={foldButton}><span className="flex h-5 shrink-0 items-center"><TodoMark status="completed" /></span><Trans>已完成 {settled.length} 项</Trans></button></li>
          )}
          {visible.map((todo, index) => (
            <Tip key={`${todo.content}:${index}`} label={todo.content}>
              <li className="flex min-w-0 items-start gap-2.5 px-2 py-1 text-sm">
                <span className="flex h-5 shrink-0 items-center"><TodoMark status={todo.status} /></span>
                <span className={cn('line-clamp-2 min-w-0 flex-1 wrap-anywhere', todo.status === 'in_progress' ? 'text-fg' : todo.status === 'pending' ? 'text-fg-3' : 'text-fg-4', todo.status === 'cancelled' && 'line-through')}>{todo.content}</span>
              </li>
            </Tip>
          ))}
          {hiddenOpen > 0 && <li><button type="button" onClick={() => setExpanded(true)} className={cn(foldButton, 'pl-8')}><Trans>还有 {hiddenOpen} 项</Trans></button></li>}
          {expanded && todos.length > PLAN_LIMIT && <li><button type="button" onClick={() => setExpanded(false)} className={cn(foldButton, 'pl-8')}><Trans>收起</Trans></button></li>}
        </ul>
      )}
    </Section>
  );
});

function jobElapsed(job: NativeJob): string | undefined {
  const started = Date.parse(job.startedAt ?? '');
  if (!Number.isFinite(started) || job.status !== 'running') return undefined;
  return formatDuration(Date.now() - started) || undefined;
}

const WORK_LIMIT = 5;

/** Other Agents called from this conversation (`agent_call`, docs/AGENT-CALLS.md §6). */
const Calls = memo(function Calls({ calls, activeCallId, onOpenSession }: { calls: readonly Session[]; activeCallId?: string; onOpenSession?: (sessionId: string) => void }) {
  const { t } = useLingui();
  const statusLabel = useCallStatusLabel();
  const teamMembers = useLists((state) => state.teamMembers);
  const [expanded, setExpanded] = useState(false);
  const ordered = useMemo(() => sortCalledSessions(calls), [calls]);
  if (ordered.length === 0) return null;
  const active = ordered.filter(isActiveSession).length;
  const shown = expanded ? ordered : ordered.slice(0, Math.max(active, WORK_LIMIT));
  const hidden = ordered.length - shown.length;
  return (
    <Section title={t({ message: '调用', context: 'session-origin' })} meta={active > 0 ? t`${active} 进行中` : ordered.length}>
      <ul className="flex flex-col">
        {shown.map((call) => {
          const status = callSessionStatus(call);
          const isActive = isActiveSession(call);
          const isCurrent = Boolean(activeCallId && call.id === activeCallId);
          const member = call.agentMemberId ? teamMembers.find((item) => item.id === call.agentMemberId) : undefined;
          const actorName = member?.name ?? backendLabel(sessionBackend(call));
          const title = (call.displayTitle ?? call.title) || actorName;
          const label = statusLabel(status);
          const time = relativeTime(sessionActivityAt(call));
          const body = (
            <>
              <span className="flex h-5 shrink-0 items-center">
                <span className="grid size-3.5 place-items-center">
                  <CallSessionIcon call={call} member={member} />
                </span>
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className={cn('min-w-0 flex-1 truncate text-sm', isActive || isCurrent ? 'text-fg' : 'text-fg-2')}>{title}</span>
                  <span className="shrink-0 text-2xs tabular-nums text-fg-4">{time}</span>
                </span>
                <span className="flex items-center gap-1.5 text-2xs text-fg-4">
                  {label && (
                    <span className={cn('shrink-0', status === 'waiting' && 'text-warning', status === 'failed' && 'text-danger')}>
                      {label}
                    </span>
                  )}
                  <span className="min-w-0 truncate">{label ? `· ${actorName}` : actorName}</span>
                </span>
              </span>
            </>
          );
          return (
            <li key={call.id}>
              {onOpenSession ? (
                <button
                  type="button"
                  aria-current={isCurrent || undefined}
                  onClick={() => onOpenSession(call.id)}
                  className={cn('flex w-full min-w-0 items-start gap-2.5 rounded-control px-2 py-1 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus', isCurrent && 'bg-active')}
                >
                  {body}
                </button>
              ) : (
                <div className="flex w-full min-w-0 items-start gap-2.5 px-2 py-1">{body}</div>
              )}
            </li>
          );
        })}
        {hidden > 0 && (
          <li>
            <button type="button" onClick={() => setExpanded(true)} className={cn(foldButton, 'pl-8')}>
              <Trans>还有 {hidden} 个调用</Trans>
            </button>
          </li>
        )}
        {expanded && ordered.length > WORK_LIMIT && (
          <li>
            <button type="button" onClick={() => setExpanded(false)} className={cn(foldButton, 'pl-8')}>
              <Trans>收起</Trans>
            </button>
          </li>
        )}
      </ul>
    </Section>
  );
});

/** Subagents and background tasks, the work running beside the conversation rather than in it, each in its own section. */
const Work = memo(function Work({ subagentStore, jobStore, tasks, reportedBackground, briefs, calls, root }: { subagentStore: SubagentStore; jobStore: NativeJobStore; tasks: readonly NativeActivity[]; reportedBackground: number; briefs?: ReadonlyMap<string, SubagentBrief>; calls?: ReadonlySet<string> | undefined; root?: string }) {
  const { t } = useLingui();
  const allSubagents = useSyncExternalStore(subagentStore.subscribeAll, subagentStore.getSnapshot, subagentStore.getSnapshot);
  const allJobs = useSyncExternalStore(jobStore.subscribeAll, jobStore.getSnapshot, jobStore.getSnapshot);
  // The stores are the session's; a subagent's column lists only what its own transcript started.
  const subagents = useMemo(() => (calls ? allSubagents.filter((entry) => calls.has(entry.toolCallId)) : allSubagents), [allSubagents, calls]);
  const jobs = useMemo(() => (calls ? allJobs.filter((job) => calls.has(job.toolCallId)) : allJobs), [allJobs, calls]);
  const opener = useContext(SubagentContext);
  const [expanded, setExpanded] = useState(false);
  const runningJobs = jobs.filter((job) => job.status === 'running');
  const summary = backgroundTaskSummary(reportedBackground, tasks, subagents, runningJobs);
  const { shown, running, hidden } = useMemo(() => subagentList(subagents, expanded ? Infinity : WORK_LIMIT), [subagents, expanded]);
  if (!subagents.length && !summary.count) return null;
  const background = summary.count;
  return (
    <>
      {subagents.length > 0 && (
        <Section title={t`子 Agent`} meta={running ? t`${running} 进行中` : undefined}>
          <ul className="flex flex-col">
            {shown.map((entry) => {
              const running = entry.transcript.running === true;
              const title = subagentTitle(entry, briefs?.get(entry.toolCallId));
              const duration = entry.transcript.history?.hasMore ? undefined : transcriptDuration(entry.transcript.events);
              return (
                <li key={entry.toolCallId}>
                  <button
                    type="button"
                    disabled={!opener}
                    onClick={() => opener?.open({ toolCallId: entry.toolCallId, ...(entry.transcript.running !== undefined ? { running: entry.transcript.running } : {}) })}
                    className="flex h-7 w-full min-w-0 items-center gap-2.5 rounded-control px-2 text-left text-sm transition-colors hover:bg-hover"
                  >
                    <span className="grid size-3.5 shrink-0 place-items-center">{running ? <Spinner className="size-3.5 text-fg-3" /> : <StatusDot tone={entry.transcript.status === 'failed' ? 'danger' : entry.transcript.running === false ? 'success' : 'idle'} />}</span>
                    <span className={cn('min-w-0 flex-1 truncate', running ? 'text-fg' : 'text-fg-3')}>{title}</span>
                    {duration && <span className="shrink-0 text-2xs tabular-nums text-fg-4">{duration}</span>}
                  </button>
                </li>
              );
            })}
            {hidden > 0 && <li><button type="button" onClick={() => setExpanded(true)} className={cn(foldButton, 'pl-8')}><Trans>还有 {hidden} 个已结束</Trans></button></li>}
            {expanded && subagents.length > WORK_LIMIT && <li><button type="button" onClick={() => setExpanded(false)} className={cn(foldButton, 'pl-8')}><Trans>收起</Trans></button></li>}
          </ul>
        </Section>
      )}
      {background > 0 && (
        <Section title={t`后台任务`} meta={t`${background} 进行中`}>
          <ul className="flex flex-col">
            {summary.tasks.map((task) => <BackgroundTaskItem key={task.id} activity={task} root={root} />)}
            {runningJobs.map((job) => (
              <Tip key={job.toolCallId} label={job.command}>
                <li className="flex h-7 min-w-0 items-center gap-2.5 px-2 text-sm">
                  <span className="grid size-3.5 shrink-0 place-items-center"><Spinner className="size-3.5" /></span>
                  <span className="min-w-0 flex-1 truncate text-fg-2">{job.title}</span>
                  <span className="shrink-0 text-2xs tabular-nums text-fg-4">{jobElapsed(job) ?? t`后台`}</span>
                </li>
              </Tip>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
});

const OUTPUT_LIMIT = 8;

function Outputs({ projectId, sessionId, syncOutputs, outputTurns, timeline, timelineVersion, root, onOpenPath, onOpenOutputDiff }: {
  projectId: string;
  sessionId?: string;
  syncOutputs?: SessionOutputsSummary;
  outputTurns?: readonly TurnOutlineV3[];
  timeline: readonly TimelineItem[];
  timelineVersion: number;
  root?: string;
  onOpenPath?: (path: string) => void;
  onOpenOutputDiff?: (output: SessionOutput) => void;
}) {
  const { t } = useLingui();
  const cache = useRef(new WeakMap<object, EditCacheEntry>());
  const all = useMemo<readonly SessionOutput[]>(() => (
    syncOutputs !== undefined ? syncOutputs.items : sessionOutputs(timeline, root, cache.current)
  ), [syncOutputs, timeline, timelineVersion, root]);
  const [turnKey, setTurnKey] = useState('');
  const turn = outputTurns?.find(item => item.turn === turnKey);
  const [scoped, setScoped] = useState<Awaited<ReturnType<typeof api.sessionOutputs>>>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState<SessionOutput>();
  const turnId = turn?.turn;
  useEffect(() => {
    if (!turnId || !sessionId) return;
    const controller = new AbortController();
    setScoped(undefined);
    setFailed(false);
    void api.sessionOutputs(sessionId, { lane: 'main', turn: turnId }, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      if (data.scope?.turn === turnId && data.scope.lane === 'main') setScoped(data);
      else setFailed(true);
    }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [sessionId, turnId, turn?.status, retry]);
  const current = turnId && scoped?.scope?.turn === turnId ? scoped : undefined;
  const outputs = turnId ? current?.items ?? [] : all;
  const totalCount = turnId ? current?.total ?? 0 : syncOutputs?.total ?? all.length;
  const labels = useMemo(() => shortFileLabels(outputs.map(item => item.path)), [outputs]);
  const canSelect = sessionId && outputTurns && outputTurns.length > 1;
  if (!all.length && !turnId && !(canSelect && syncOutputs?.netZeroFiles)) return null;
  const shown = expanded ? outputs : outputs.slice(0, OUTPUT_LIMIT);
  return (
    <Section
      title={t`产出`}
      hint={t`按本会话编辑工具与命令观测统计净改动；同工作区并行改动可能影响准确度，完整变更请看工作区 Git。`}
      meta={canSelect
        ? <OutputTurnMenu turns={outputTurns} value={turnId ?? ''} count={turnId && !current ? null : totalCount}
            onChange={value => { setTurnKey(value); setFailed(false); setExpanded(false); setSelected(undefined); }} />
        : totalCount > 1 ? t`${totalCount} 个文件` : undefined}
    >
      {turnId && !current ? (failed ? <Button size="xs" variant="ghost" onClick={() => setRetry(n => n + 1)}>{t`重试`}</Button> : <Spinner />)
        : !outputs.length && <p className="px-2 text-xs text-fg-3">{t`没有净改动`}</p>}
      <ul className="flex flex-col">
        {shown.map((output, index) => {
          const name = output.path.split('/').at(-1) ?? output.path;
          const label = labels[index] ?? name;
          const status = output.status ?? (output.created ? 'created' : 'modified');
          return (
            <li key={output.path}>
              <Tip label={output.path}>
                <button type="button" onClick={() => { if (onOpenOutputDiff && !turnId) onOpenOutputDiff(output); else setSelected(output); }} className="flex h-7 w-full min-w-0 items-center gap-2 rounded-control px-2 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
                  <span className="grid w-4 shrink-0 place-items-center"><FileIcon entry={{ kind: 'file', name }} className="size-3.5 text-fg-4" /></span>
                  <span className={cn('min-w-0 flex-1 truncate font-mono text-xs text-fg-2', status === 'deleted' && 'line-through text-fg-4')}>{label}</span>
                  <span className="flex shrink-0 items-center gap-1.5 font-mono text-2xs tabular-nums">
                    {status === 'created' ? <span className="font-sans text-fg-4"><Trans>新建</Trans></span> : null}
                    {status === 'deleted' ? <span className="font-sans text-fg-4"><Trans>已删除</Trans></span> : null}
                    {output.binary ? <span className="font-sans text-fg-4"><Trans>二进制</Trans></span> : null}
                    {!output.binary && output.added > 0 && <span className="text-[var(--diff-add-marker)]">+{output.added}</span>}
                    {!output.binary && output.removed > 0 && <span className="text-[var(--diff-del-marker)]">−{output.removed}</span>}
                  </span>
                </button>
              </Tip>
            </li>
          );
        })}
      </ul>
      {outputs.length > OUTPUT_LIMIT && <button type="button" onClick={() => setExpanded((value) => !value)} className={cn(foldButton, 'pl-8')}>{expanded ? <Trans>收起</Trans> : <Trans>还有 {outputs.length - OUTPUT_LIMIT} 个文件</Trans>}</button>}
      {selected && (!onOpenOutputDiff || turnId) && (
        <FileDiffDialog
          projectId={projectId}
          sessionId={sessionId}
          path={selected?.path}
          sessionScope={turnId ? { lane: 'main', turn: turnId } : undefined}
          preferSession={!!turnId || selected?.hasSnapshotDiff === true}
          outsideProject={selected?.outsideProject === true}
          onClose={() => setSelected(undefined)}
          onOpenPath={onOpenPath}
        />
      )}
    </Section>
  );
}

/**
 * The wide layout's side column: what the agent set out to do, where the conversation has been,
 * what is running beside it and what it has produced. None of it repeats the composer's model or
 * permission controls; narrower sessions keep the plan above the composer instead. Whether it is
 * on screen is `useSessionLayout`'s call, never its contents': an empty column stays a column.
 */
/** Streamed frames only reach `Outputs`: the plan and the work list keep their memo while the timeline moves. */
export const SessionAside = memo(function SessionAside({ projectId, sessionId, outlineRef, goal, todos, subagentStore, jobStore, backgroundTasks, reportedBackground, subagentBriefs, calls, calledSessions, activeCallId, memberRuns, onOpenSession, onOpenCall, onInspectRun, syncOutputs, outputTurns, timeline, timelineVersion, root, onOpenPath, onOpenOutputDiff, outputs = true }: {
  projectId: string;
  sessionId?: string;
  outlineRef: Ref<HTMLDivElement>;
  goal?: SessionGoal;
  todos?: Record<string, unknown>[];
  subagentStore: SubagentStore;
  jobStore: NativeJobStore;
  backgroundTasks: readonly NativeActivity[];
  reportedBackground: number;
  subagentBriefs?: ReadonlyMap<string, SubagentBrief>;
  /** The calls this transcript made, for a subagent's column: the work list keeps to them. A session lists all of its own. */
  calls?: ReadonlySet<string> | undefined;
  calledSessions?: readonly Session[];
  activeCallId?: string;
  memberRuns?: readonly AssistantRunSummary[];
  onOpenSession?: (sessionId: string) => void;
  onOpenCall?: (sessionId: string) => void;
  onInspectRun?: (run: AssistantRunSummary) => void;
  syncOutputs?: SessionOutputsSummary;
  outputTurns?: readonly TurnOutlineV3[];
  timeline: readonly TimelineItem[];
  timelineVersion: number;
  root?: string;
  onOpenPath?: (path: string) => void;
  onOpenOutputDiff?: (output: SessionOutput) => void;
  /** 产出 lists a project's changed files with their diffs; off where the directory is not a project (the 个人助理's). */
  outputs?: boolean;
}) {
  const { t } = useLingui();
  const entries = useMemo(() => todoEntries(todos ?? []), [todos]);
  // It arrives with the page or with a widened window; another conversation's column takes its place as it is.
  const switchedIn = useSwitchedIn();
  return (
    // 14px + half the 16px heading line centres the first heading on the subagent page's 44px header.
    <aside aria-label={t`会话概览`} className={cn('flex w-[248px] shrink-0 flex-col gap-7 overflow-y-auto pt-3.5 pr-4 pb-6 pl-1 scrollbar-none', !switchedIn && 'animate-in fade-in-0 duration-[var(--duration-slow)] ease-[var(--ease-decelerate)]')}>
      {(goal || entries.length > 0) && <Plan goal={goal} todos={entries} />}
      <div ref={outlineRef} className="contents" />
      {calledSessions && calledSessions.length > 0 && <Calls calls={calledSessions} activeCallId={activeCallId} onOpenSession={onOpenCall ?? onOpenSession} />}
      {memberRuns && memberRuns.length > 0 && <AsideMemberRuns runs={memberRuns} onOpenSession={onOpenSession} onInspectRun={onInspectRun} />}
      <Work subagentStore={subagentStore} jobStore={jobStore} tasks={backgroundTasks} reportedBackground={reportedBackground} briefs={subagentBriefs} calls={calls} root={root} />
      {outputs && <Outputs key={sessionId ?? projectId} projectId={projectId} sessionId={sessionId} syncOutputs={syncOutputs} outputTurns={outputTurns} timeline={timeline} timelineVersion={timelineVersion} root={root} onOpenPath={onOpenPath} onOpenOutputDiff={onOpenOutputDiff} />}
    </aside>
  );
});
