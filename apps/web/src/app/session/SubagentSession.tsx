import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { NativeActivity, WorkbenchEvent } from '@contracts';
import { IconArrowLeft, IconBot, IconChevronDown, IconChevronRight, IconColumns2, IconMaximize, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Spinner, StatusDot } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { useNow } from '@/lib/use-now';
import { cn, isRecord, str } from '@/lib/utils';
import { buildTimeline } from './buildTimeline';
import { activeToolStates, toolView } from './toolView';
import type { EarlierLoad } from './useEarlierHistory';
import { projectEvents } from './projectEvents';
import { formatDuration, promptFromTranscript, transcriptDuration } from './SessionWorkActions';
import { NativeJobStoreContext, SubagentContext, SubagentStoreContext, specificSubagentLabel, subagentList, subagentTitle, useSubagentTranscript, type SubagentBrief, type SubagentRenderer, type StoredSubagent, type SubagentStore, type SubagentTarget } from './subagents';
import { ToolContents, WorkingIndicator } from './Timeline';
import { TranscriptView } from './TranscriptView';
import { useTranscriptResources } from './transcriptResources';
import { showsRunningCompaction } from './Activities';
import { SessionAside } from './SessionAside';
import type { SessionOutput } from './sessionAsideModel';
import { useTimelineDigest } from './useSessionTranscript';
import { promptBefore, shareMessages, shareModelName, ShareSessionContext, type ShareSession } from '../marks/ShareImage';

/** Project the real spawning task before the current native window, without storing a fake event. */
export function subagentEvents(events: WorkbenchEvent[], toolCallId: string, prompt?: string, sessionId?: string): WorkbenchEvent[] {
  if (!prompt?.trim()) return events;
  const nativePrompt = events[0]?.type === 'user_message_chunk' ? events[0] : undefined;
  const content = nativePrompt && isRecord(nativePrompt.data.content) ? nativePrompt.data.content : undefined;
  if (nativePrompt && str(content?.text)?.trim() === prompt.trim()) return events;
  const first = events[0];
  return [{
    sequence: (first?.sequence ?? 1) - 1,
    sessionId: first?.sessionId ?? sessionId ?? toolCallId,
    ...(first?.runId ? { runId: first.runId } : {}),
    type: 'user_message_chunk',
    data: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: prompt } },
    createdAt: first?.createdAt ?? '',
    nativeId: `subagent-prompt:${toolCallId}`,
  } as WorkbenchEvent, ...events];
}

/** What the spawning call asked for: the Task/subagent call's own description and prompt. */
function subagentCall(event: WorkbenchEvent | undefined, root?: string) {
  if (!event) return undefined;
  const view = toolView(event, root);
  const subagent = isRecord(event.data.subagent) ? event.data.subagent : undefined;
  const input = isRecord(view.rawInput) ? view.rawInput : undefined;
  return {
    view,
    title: str(subagent?.description)?.trim() || str(input?.description)?.trim() || view.title,
    prompt: str(input?.prompt)?.trim() || str(subagent?.prompt)?.trim(),
    type: str(subagent?.type) ?? str(input?.subagent_type),
    model: str(subagent?.model) ?? str(input?.model),
    running: activeToolStates.has(view.status),
  };
}

/**
 * A subagent's transcript: the same transcript view as the main agent, read-only. It opens as a page
 * over the conversation, under a bar that leads back to it (or to the parent subagent), or as a column
 * beside it, whose bar switches among the conversation's subagents. The caller keeps it in one place
 * in the tree for both, so changing between them keeps the transcript where the reader was.
 *
 * `stack` holds subagents opened from inside one another; a nested child's spawning call lives in
 * its parent's transcript, so the target carries it when the parent's page opened it.
 */
export function SubagentSession({ stack, presentation, aside, projectId, outputs, onOpenOutputDiff, onPresentationChange, onBack, onClose, onOpen, onSwitch, briefs, findEvent, sessionId, sessionTitle, pendingConfirmation, root, onOpenPath, onRevealPath }: {
  stack: readonly SubagentTarget[];
  presentation: 'page' | 'split';
  /**
   * The side column beside the page, decided the way the conversation's is (`useSessionLayout`). It
   * holds this subagent's own plan, outline, work and outputs, never the conversation's.
   */
  aside: boolean;
  projectId: string;
  /** 产出, as the conversation's column shows it. */
  outputs: boolean;
  onOpenOutputDiff?: ((output: SessionOutput) => void) | undefined;
  /** Into the other presentation; absent while the session has no room for the column. */
  onPresentationChange?: (() => void) | undefined;
  /** One level up: the parent subagent, or the main conversation. */
  onBack: () => void;
  /** Straight back to the main conversation. */
  onClose: () => void;
  /** Opens a nested subagent on top of this one. */
  onOpen: (target: SubagentTarget) => void;
  /** Shows another of the conversation's subagents in this one's place. */
  onSwitch: (target: SubagentTarget) => void;
  briefs?: ReadonlyMap<string, SubagentBrief> | undefined;
  findEvent: (toolCallId: string) => WorkbenchEvent | undefined;
  sessionId: string;
  sessionTitle: string;
  /** The main conversation needs a response; its form stays on that conversation's page. */
  pendingConfirmation?: boolean;
  root?: string;
  onOpenPath?: ((path: string, line?: number) => void) | undefined;
  onRevealPath?: (path: string) => void;
}) {
  const { t } = useLingui();
  const resources = useTranscriptResources();
  const target = stack.at(-1)!;
  const parent = stack.length > 1 ? stack.at(-2) : undefined;
  const transcript = useSubagentTranscript(target.toolCallId);
  const parentTranscript = useSubagentTranscript(parent?.toolCallId ?? '');
  const store = useContext(SubagentStoreContext);
  const call = subagentCall(target.event ?? findEvent(target.toolCallId), root);
  const parentCall = parent ? subagentCall(parent.event ?? findEvent(parent.toolCallId), root) : undefined;
  const live = resources ? false : transcript?.running ?? call?.running ?? target.running;
  const type = specificSubagentLabel(transcript?.subagentType ?? call?.type);
  const title = specificSubagentLabel(call?.title) || specificSubagentLabel(transcript?.title) || (transcript ? specificSubagentLabel(promptFromTranscript(transcript.events)) : undefined) || type || t`子 Agent`;
  const parentTitle = parent ? parentCall?.title || (parentTranscript ? promptFromTranscript(parentTranscript.events) : '') || t`上一级子 Agent` : undefined;

  // A live conversation streams the child's lane only while this page shows it, its rows already folded;
  // a shared transcript carries the child's events, folded here.
  const lanes = store?.lanes;
  useEffect(() => lanes?.watch(target.toolCallId), [lanes, target.toolCallId]);
  const events = useMemo(() => (lanes ? transcript?.events ?? [] : subagentEvents(transcript?.events ?? [], target.toolCallId, call?.prompt || transcript?.prompt, sessionId)),
    [lanes, transcript, call?.prompt, sessionId, target.toolCallId]);
  const timeline = useMemo(() => transcript?.timeline ?? buildTimeline(projectEvents(events), []), [transcript?.timeline, events]);
  // Read the way the conversation's timeline is: its todo list, its calls' titles and the calls it made.
  const digest = useTimelineDigest(timeline, events.length);
  // The plan moves into the column as the conversation's does; with no column (and no composer dock) it stays in the transcript.
  const visibleTimeline = useMemo(() => (aside && digest.todos ? timeline.filter((item) => item.kind !== 'plan') : timeline), [aside, digest.todos, timeline]);
  const [outlineSlot, setOutlineSlot] = useState<HTMLDivElement | null>(null);
  // A picture of one of its answers is titled with the subagent and asked by its own prompt, on its own model.
  const conversationShare = useContext(ShareSessionContext);
  const model = transcript?.model || call?.model;
  const latestTimeline = useRef(timeline);
  latestTimeline.current = timeline;
  const share = useMemo<ShareSession | undefined>(() => conversationShare && {
    ...conversationShare, title,
    messages: () => shareMessages(latestTimeline.current),
    turnBefore: (at) => {
      const prompt = promptBefore(latestTimeline.current, at)?.text;
      const name = shareModelName(model);
      return { ...(prompt ? { prompt } : {}), ...(name ? { model: name } : {}) };
    },
  }, [conversationShare, title, model]);
  const jobStore = useContext(NativeJobStoreContext);
  const loadEarlier = useCallback(async (): Promise<EarlierLoad> => (lanes && !resources ? lanes.loadEarlier(target.toolCallId) : 'none'), [lanes, resources, target.toolCallId]);

  const now = useNow(live === true);
  const started = transcript?.events.map((event) => Date.parse(event.createdAt)).find((at) => Number.isFinite(at));
  const duration = live === true && started ? formatDuration(now - started) : transcript ? transcriptDuration(transcript.events) : undefined;

  /*
   * The page takes focus when it opens and gives it back when it closes. The opener is read during
   * the first render, before this commit hides the transcript it sits in; the return waits for the
   * passive cleanup, by which point that transcript is shown again. Focus the reader has since put
   * somewhere real is left there.
   */
  const backRef = useRef<HTMLButtonElement>(null);
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  useEffect(() => {
    backRef.current?.focus({ preventScroll: true });
    return () => {
      const active = document.activeElement;
      if (opener?.isConnected && (!active || active === document.body)) opener.focus({ preventScroll: true });
    };
  }, [opener]);

  const nested = useMemo<SubagentRenderer>(() => ({ open: onOpen }), [onOpen]);
  const fallback = call && call.view.contents.length ? <ToolContents view={call.view} onOpenPath={onOpenPath} onRevealPath={onRevealPath} root={root} /> : null;
  const tone = live === true ? 'accent' : transcript?.status === 'failed' ? 'danger' : live === false ? 'success' : 'idle';
  const statusLabel = live === true ? t`运行中` : transcript?.status === 'failed' ? t`失败` : live === false ? t`已结束` : t`同步中`;
  const backLabel = parent ? t`返回上一级子 Agent` : t`返回主会话`;
  // Each button names and draws what it turns into.
  const pageLabel = t`整页显示`;
  const splitLabel = t`并排显示`;
  const header = presentation === 'split' ? (
    <div className="flex h-11 shrink-0 items-center gap-1 edge-b px-1.5">
      {parent && (
        <Tip label={backLabel}>
          <Button ref={backRef} size="icon-sm" variant="quiet" aria-label={backLabel} className="shrink-0" onClick={onBack}><IconArrowLeft className="size-4" /></Button>
        </Tip>
      )}
      <SubagentSwitcher store={parent ? null : store} current={target.toolCallId} briefs={briefs} onSwitch={onSwitch}
        lead={live === true ? <Spinner className="size-3.5 text-fg-3" /> : <StatusDot tone={tone} />} title={title} statusLabel={statusLabel} />
      {duration && <span className="shrink-0 px-1 text-xs tabular-nums text-fg-3">{duration}</span>}
      {onPresentationChange && (
        <Tip label={pageLabel}>
          <Button size="icon-sm" variant="quiet" aria-label={pageLabel} className="shrink-0" onClick={onPresentationChange}><IconMaximize className="size-3.5" /></Button>
        </Tip>
      )}
      <Tip label={t`关闭`}>
        <Button ref={parent ? undefined : backRef} size="icon-sm" variant="quiet" aria-label={t`关闭`} className="shrink-0" onClick={onClose}><IconX className="size-4" /></Button>
      </Tip>
    </div>
  ) : (
    <div className="flex h-11 shrink-0 items-center gap-1 edge-b max-md:bg-bg md:bg-transparent px-1.5 md:px-3">
      <Tip label={backLabel}>
        <Button ref={backRef} size="icon-sm" variant="quiet" aria-label={backLabel} className="shrink-0 max-md:size-11" onClick={onBack}><IconArrowLeft className="size-4" /></Button>
      </Tip>
      <button type="button" onClick={onClose} className="hidden min-w-0 max-w-[30%] shrink truncate rounded-md px-1 text-sm text-fg-3 hover:text-fg-2 sm:block">{sessionTitle}</button>
      {stack.length > 2 && <><IconChevronRight className="hidden size-3.5 shrink-0 text-fg-4 sm:block" /><span className="hidden text-sm text-fg-4 sm:block">…</span></>}
      {parentTitle && <><IconChevronRight className="hidden size-3.5 shrink-0 text-fg-4 sm:block" /><button type="button" onClick={onBack} className="hidden min-w-0 max-w-[25%] shrink truncate rounded-md px-1 text-sm text-fg-3 hover:text-fg-2 sm:block">{parentTitle}</button></>}
      <IconChevronRight className="hidden size-3.5 shrink-0 text-fg-4 sm:block" />
      <SubagentSwitcher store={parent ? null : store} current={target.toolCallId} briefs={briefs} onSwitch={onSwitch}
        lead={<IconBot className="size-4 text-fg-3" />} title={title} />
      <span className="flex shrink-0 items-center gap-2 pl-2 text-xs text-fg-3">
        {type && <span className="hidden md:inline">{type}</span>}
        {(transcript?.model || call?.model) && <span className="hidden lg:inline">{transcript?.model || call?.model}</span>}
        {duration && <span className="tabular-nums">{duration}</span>}
        <span className="flex items-center gap-1.5"><StatusDot tone={tone} pulse={live === true} />{statusLabel}</span>
      </span>
      {onPresentationChange && (
        <Tip label={splitLabel}>
          <Button size="icon-sm" variant="quiet" aria-label={splitLabel} className="ml-1 shrink-0" onClick={onPresentationChange}><IconColumns2 className="size-3.5" /></Button>
        </Tip>
      )}
      {pendingConfirmation && <Tip label={t`返回主会话`}>
        <Button size="xs" variant="quiet" className="shrink-0 gap-1.5 text-warning" onClick={onClose}>
          <StatusDot tone="warning" /><Trans context="terminal-awaiting-confirmation">等待确认</Trans>
        </Button>
      </Tip>}
    </div>
  );
  return (
    <div className="flex min-h-0 flex-1">
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {header}
      <SubagentContext.Provider value={nested}>
      <ShareSessionContext.Provider value={share}>
        <TranscriptView
          sessionId={`${sessionId}:subagent:${target.toolCallId}`}
          timeline={visibleTimeline}
          timelineVersion={events.length}
          outlineTarget={aside ? outlineSlot : null}
          resetVersion={transcript?.resetVersion ?? 0}
          loaded={lanes ? Boolean(transcript?.synced) : Boolean(transcript) || live === false}
          running={live === true}
          progress={live === true && timeline.length > 0 && !showsRunningCompaction(timeline) ? <WorkingIndicator /> : undefined}
          activeTurnId={transcript?.activeTurnId}
          root={root}
          onOpenPath={onOpenPath}
          onRevealPath={onRevealPath}
          hasMoreHistory={Boolean(lanes && transcript?.history?.hasMore)}
          completedProcessesOpen
          loadingEarlier={Boolean(transcript?.loadingEarlier)}
          onLoadEarlier={loadEarlier}
          empty={(
            <div className="flex flex-col gap-3 py-16">
              <p className="text-sm text-fg-3">{transcript?.loadingEarlier && transcript.history?.hasMore ? <Trans>正在补充子 Agent 历史…</Trans> : transcript ? (live === true ? <Trans>子 Agent 正在启动…</Trans> : <Trans>这个子 Agent 没有记录。</Trans>) : <Trans>没有读到这个子 Agent 的执行记录。</Trans>}</p>
              {!transcript && fallback}
            </div>
          )}
        />
      </ShareSessionContext.Provider>
      </SubagentContext.Provider>
    </div>
    {aside && store && jobStore && (
      // Inside this subagent's opener, so a child listed there opens on top of it, as from its transcript.
      <SubagentContext.Provider value={nested}>
      <SessionAside
        projectId={projectId}
        sessionId={sessionId}
        outlineRef={setOutlineSlot}
        todos={digest.todos}
        subagentStore={store}
        jobStore={jobStore}
        backgroundTasks={NO_TASKS}
        reportedBackground={0}
        subagentBriefs={digest.briefs}
        calls={digest.calls}
        timeline={timeline}
        timelineVersion={events.length}
        {...(root ? { root } : {})}
        {...(onOpenPath ? { onOpenPath } : {})}
        {...(onOpenOutputDiff ? { onOpenOutputDiff } : {})}
        outputs={outputs}
      />
      </SubagentContext.Provider>
    )}
    </div>
  );
}

const NO_TASKS: readonly NativeActivity[] = [];

/** The menu stops here; older subagents are still reached from their rows in the conversation. */
const SWITCHER_LIMIT = 20;
const NO_ENTRIES: readonly StoredSubagent[] = [];
const noSubscribe = () => () => undefined;
const noEntries = () => NO_ENTRIES;

/**
 * The column's title. With more than one subagent in the conversation it is a menu of them, newest
 * first, so the reader moves among a batch without going back to the conversation for each.
 */
function SubagentSwitcher({ store, current, briefs, onSwitch, lead, title, statusLabel }: {
  /** Absent for a nested subagent: its siblings are its parent's, not the conversation's. */
  store: SubagentStore | null;
  current: string;
  briefs?: ReadonlyMap<string, SubagentBrief> | undefined;
  onSwitch: (target: SubagentTarget) => void;
  lead: ReactNode;
  title: string;
  /** Said to a screen reader when the lead is only a status mark. */
  statusLabel?: string;
}) {
  const entries = useSyncExternalStore(store?.subscribeAll ?? noSubscribe, store?.getSnapshot ?? noEntries, store?.getSnapshot ?? noEntries);
  const { shown } = useMemo(() => subagentList(entries, SWITCHER_LIMIT), [entries]);
  const label = (
    <>
      <span className="grid size-4 shrink-0 place-items-center">{lead}</span>
      {statusLabel && <span className="sr-only">{statusLabel}</span>}
      <span className="min-w-0 truncate text-sm font-medium text-fg">{title}</span>
    </>
  );
  if (shown.length < 2) return <span className="flex min-w-0 flex-1 items-center gap-2 px-1.5">{label}</span>;
  return (
    <span className="flex min-w-0 flex-1">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className="flex h-8 min-w-0 max-w-full items-center gap-2 rounded-control px-1.5 text-left transition-colors hover:bg-hover">
            {label}
            <IconChevronDown className="size-3.5 shrink-0 text-fg-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-72 max-w-[calc(100vw-16px)]">
          <DropdownMenuRadioGroup value={current} onValueChange={(id) => {
            const entry = shown.find((item) => item.toolCallId === id);
            if (entry) onSwitch({ toolCallId: id, ...(entry.transcript.running !== undefined ? { running: entry.transcript.running } : {}) });
          }}>
            {shown.map((entry) => {
              const running = entry.transcript.running === true;
              return (
                <DropdownMenuRadioItem key={entry.toolCallId} value={entry.toolCallId}>
                  <span className="grid size-4 shrink-0 place-items-center">{running ? <Spinner className="size-3.5 text-fg-3" /> : <StatusDot tone={entry.transcript.status === 'failed' ? 'danger' : entry.transcript.running === false ? 'success' : 'idle'} />}</span>
                  <span className={cn('min-w-0 flex-1 truncate', running ? 'text-fg' : 'text-fg-2')}>{subagentTitle(entry, briefs?.get(entry.toolCallId))}</span>
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  );
}
