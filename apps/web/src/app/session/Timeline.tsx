import { createContext, memo, useCallback, useContext, useMemo, type ReactNode } from 'react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconBot, IconBrain, IconChevronRight, IconCopy, IconCornerUpRight, IconEllipsis, IconGitBranch, IconImageDown, IconRotateCcw, IconTriangleAlert } from '@/components/icons';
import type { AgentMember, CapturedSessionReference, NativeBackendId, NativeRunRecovery, Run, RunMetrics } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { OwnerAvatar } from '@/components/OwnerAvatar';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { ShimmerText } from '@/components/ui/controls';
import { CopyButton } from '@/components/ui/copy-button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { textOf } from '@/lib/errors';
import { copyWithToast } from '@/lib/files';
import { cn, formatDateTime } from '@/lib/utils';
import { reasoningPreview } from '../../../../../packages/timeline/src/findText';
import { useAnswerShare } from '../marks/ShareImage';
import { MemberAvatar } from '../team/MemberAvatar';
import { MessageWithMentions, unwrittenMentions } from './agentMentions';
import { nativeDeliveryStatus, nativeTaskOutcome, sendPhase, type NativeDeliveryStatus } from './delivery';
import { canContinueFrom, hasDeliveryError, isDispatched, isInFlight, isSteerRun, runAllows, runStatusIn } from '../../../../../packages/timeline/src/standing';
import { FailureDetails } from './FailureDetails';
import { presentSendFailure, type FailureNavigation } from './failurePresentation';
import { FileAccessContext, resolveCallFilePath, useFileAccess } from './fileAccess';
import { Markdown } from './Markdown';
import { MarkedIndicator, MarkMenuItem, markBodies, type MarkTarget } from './marks';
import { MessageAttachments } from './MessageAttachments';
import { commandIcon, MessageCommandResults, useMessageCommandItems } from './messageCommands';
import { canRestoreUnsentRun, type ReasoningChannel, type UserAttachment } from './model';
import { splitQuotes } from './quotes';
import { useRemembered } from './rememberedState';
import { revealOnOwnHover, useRestReveal } from './sessionLayout';
import { MentionedAgents, SessionReferences } from './SessionReferences';
import { tokensPerSecond, formatTokensPerSecond } from './speed';
import { Disclosure, FailureNotice, TurnTokens } from './TimelineBlocks';
import { useSessionViewShows } from './sessionViewPrefs';
import { ToolVerbLabel } from './TimelineTools';
import { useTranscriptResources } from './transcriptResources';
import { CollapsibleUserBubble, UserMessageQuotes } from './UserMessageParts';

export { BackgroundWorkIndicator, CodeBlock, compactDuration, DiffView, Disclosure, FileDiffView, ImageBlock, PlanBlock, PlanList, StatusRow, WorkingIndicator } from './TimelineBlocks';
export { MergedToolRow, TaskNotificationRow, ToolContents, toolIcons, ToolMetaSlot, ToolRow, ToolTargetSlot, ToolVerbLabel, TurnTriggerBlock, useItemsDiffStats, JobRow } from './TimelineTools';

function nativeDeliveryLabel(status: NativeDeliveryStatus): string {
  switch (status) {
    case '': return '';
    case 'sending': return i18n._(msg`发送中`);
    case 'waiting_boundary': return i18n._(msg`工具完成后补充`);
    case 'awaiting_receipt': return i18n._(msg`等待接收确认`);
    case 'steer_fallback': return i18n._(msg`已排队，本轮后发送`);
    case 'resuming': return i18n._(msg`恢复中`);
    case 'outcome_unknown': return i18n._(msg`暂时无法获取任务状态`);
    case 'unconfirmed': return i18n._(msg`暂时无法确认是否已发送`);
    case 'task_failed': return i18n._(msg`任务失败`);
    case 'send_failed': return i18n._(msg`发送失败`);
    case 'stopped': return i18n._(msg`已停止`);
    case 'cancelled': return i18n._(msg`已取消`);
  }
}

/** What a finished turn can be taken back to: its code before it ran, or a new conversation from it. */
export type TurnAction = 'rewind' | 'fork';

/** An embedded discussion can return any finished reply to its parent's draft. */
export const AnswerBringBackContext = createContext<((text: string) => void) | undefined>(undefined);

/**
 * The actions under a finished answer. Copying is the common case; forking and rewinding are rare
 * and consequential, so instead of buttons of their own they share one quiet menu with copy, the
 * way ChatGPT keeps "branch in new chat" behind an answer's overflow. They belong to the answer
 * because that is where a turn ends: forking from it carries the turn along, rewinding returns the code to before it.
 * A turn Riffet did not send — a CLI-initiated follow-up such as a background task's completion,
 * another backend, or an archived conversation — has no Run to fork or rewind, but keeps the same
 * menu for the actions it does have: one transcript must not show two footer styles.
 */
export function AnswerActions({ text, runId, onTurnAction, mark, at, readable = false, pluginItems: offerPlugins = false }: { text?: string; runId?: string; onTurnAction?: (action: TurnAction, runId: string) => void; mark?: MarkTarget; at?: string; readable?: boolean; /** Plugin commands of the message menu: only where their result is drawn under the answer (`MessageCommandResults`). */ pluginItems?: boolean }) {
  const { t } = useLingui();
  const bringBack = useContext(AnswerBringBackContext);
  const share = useAnswerShare(text, at ?? mark?.at);
  const pluginItems = useMessageCommandItems(offerPlugins ? text : undefined, runId, readable);
  const resources = useTranscriptResources();
  if (resources) return text ? <CopyButton text={text} label={t`复制回答`} className="no-hover:h-11 no-hover:px-3" /> : null;
  const turn = runId && onTurnAction ? { runId, onTurnAction } : undefined;
  // Nothing to offer an empty, unmarkable follow-up: the timestamp keeps the footer on its own.
  if (!text && !mark && !turn) return null;
  return (<>
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={t`回答操作`} title={t`更多`} className="inline-flex h-6 items-center rounded-small px-1.5 text-fg-3 outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus data-[state=open]:bg-hover data-[state=open]:text-fg no-hover:h-11 no-hover:px-3">
        <IconEllipsis className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-48">
        {text && <DropdownMenuItem onSelect={() => void copyWithToast(text)}><IconCopy /><Trans>复制</Trans></DropdownMenuItem>}
        {text && bringBack && <DropdownMenuItem onSelect={() => bringBack(text)}><IconCornerUpRight /><Trans>带回主会话</Trans></DropdownMenuItem>}
        <MarkMenuItem target={mark} />
        {share.available && <DropdownMenuItem onSelect={share.open}><IconImageDown /><Trans>导出为图片</Trans></DropdownMenuItem>}
        {pluginItems.map(({ command, run }) => { const Icon = commandIcon(command.icon); return <DropdownMenuItem key={command.id} onSelect={run}><Icon />{command.title}</DropdownMenuItem>; })}
        {turn && (text || mark) && <DropdownMenuSeparator />}
        {turn && <DropdownMenuItem onSelect={() => turn.onTurnAction('fork', turn.runId)}><IconGitBranch /><Trans>从此处另开会话</Trans></DropdownMenuItem>}
        {turn && <DropdownMenuItem onSelect={() => turn.onTurnAction('rewind', turn.runId)}><IconRotateCcw /><Trans>回退代码到本轮开始前</Trans></DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
    {share.dialog}
  </>);
}

/**
 * The meta row is always one text line tall, or a finger's height where the pointer is a finger
 * (the copy button there is already that tall), so a message gaining 取消 and
 * losing it once it is sent changes what the row says, never its height. The actions stay inside
 * that height: a target reaching past it would overlap the next action when the row wraps.
 */
const statusRow = 'min-h-lh no-hover:min-h-11';
const statusAction = 'no-hover:min-h-11';

export const TopicDivider = memo(function TopicDivider({ time, collapsible, collapsed, onToggle }: {
  time?: string;
  collapsible?: boolean;
  collapsed?: boolean;
  onToggle?: () => void;
}) {
  const { t } = useLingui();
  return (
    <div className="flex items-center gap-3 py-1 select-none" role="separator" aria-label={t`新话题`}>
      <span aria-hidden className="h-px flex-1 bg-line" />
      <div className="flex shrink-0 items-center gap-2 text-2xs text-fg-3">
        <span><Trans>新话题</Trans></span>
        {time && <time dateTime={time} className="tabular-nums text-fg-4">{formatDateTime(time)}</time>}
        {collapsible && onToggle && (
          <Button size="xs" variant="quiet" aria-expanded={!collapsed} className="max-md:min-h-11 no-hover:min-h-11 text-2xs text-fg-3 hover:text-fg-2" onClick={onToggle}>
            <IconChevronRight className={cn('size-3 transition-transform duration-[var(--duration-fast)] motion-reduce:transition-none', !collapsed && 'rotate-90')} />
            {collapsed ? <Trans>显示更早话题</Trans> : <Trans>收起更早话题</Trans>}
          </Button>
        )}
      </div>
      <span aria-hidden className="h-px flex-1 bg-line" />
    </div>
  );
});

export interface CallSenderInfo {
  kind: 'member' | 'agent';
  name: string;
  member?: AgentMember;
  backendId?: NativeBackendId;
  sessionId?: string;
  worktreeRoot?: string;
}

export type MessageSender =
  | { kind: 'owner'; owner?: { name?: string; avatar?: { url: string } } }
  | CallSenderInfo;

function CallResultMarkdown({ text, worktreeRoot }: { text: string; worktreeRoot?: string }) {
  const files = useFileAccess();
  const worktreeFiles = useMemo(() => files && {
    ...files,
    sourcePath: (path: string) => resolveCallFilePath(path, worktreeRoot),
  }, [files, worktreeRoot]);
  return <FileAccessContext.Provider value={worktreeFiles}><Markdown text={text} /></FileAccessContext.Provider>;
}

export const UserMessage = memo(function UserMessage({ rememberKey, stopShown = true, hasTurnOutput = false, progressShown = false, from, sender, branch, markdown = false, text, attachments, references, recipientSessionId, onOpenSession, more, time, footerPinned, metaSlot, dimmed, run, failureShown = false, outcomeInNotice = false, runActionPending, onOpenTerminal, failureNavigation, onRetryNativeRun, onCancelNativeRun, onCheckNativeRun, onContinueNativeRun, nativeRecoveries, onRestoreNativeRun }: {
  /** Stable key used to remember local long-message fold state within the session. */
  rememberKey?: string;
  /** The turn stopped with nothing after this prompt, so the prompt is where 已停止 is told. */
  stopShown?: boolean;
  /** The notice above the composer states this run's unknown outcome and offers the check. */
  outcomeInNotice?: boolean;
  /** Same-turn agent output already follows this prompt, proving the CLI received it. */
  hasTurnOutput?: boolean;
  /** The transcript's bottom `WorkingIndicator` is already showing this prompt's sending/resuming state. */
  progressShown?: boolean;
  /** Written by another agent, not the reader: the conversation leading a subagent, or a peer agent. */
  from?: 'coordinator' | 'peer';
  /** Identifies who sent this turn in multi-party/called conversations (avatar + restrained low-saturation bubble tint). */
  sender?: MessageSender;
  /** Optional git branch reported alongside an agent call result. */
  branch?: string;
  /** Renders the bubble body as Markdown (used for async call-result deliveries from another Agent). */
  markdown?: boolean;
  text: string;
  attachments: UserAttachment[];
  references?: CapturedSessionReference[];
  recipientSessionId?: string;
  onOpenSession?: (id: string) => void;
  /** Control for a prompt the server sent cut to a preview; sits at the end of the bubble it continues. */
  more?: ReactNode;
  time?: string;
  footerPinned?: boolean;
  metaSlot?: ReactNode;
  dimmed?: boolean;
  run?: Run;
  failureShown?: boolean;
  runActionPending?: boolean;
  onOpenTerminal?: () => void;
  failureNavigation?: FailureNavigation;
  onRetryNativeRun?: (run: Run) => void;
  onCancelNativeRun?: (run: Run) => void;
  onCheckNativeRun?: (run: Run) => void;
  onContinueNativeRun?: (run: Run) => void;
  nativeRecoveries?: Record<string, NativeRunRecovery>;
  onRestoreNativeRun?: (run: Run) => void;
}) {
  const { t } = useLingui();
  const resources = useTranscriptResources();
  const taskOutcome = run ? nativeTaskOutcome(run) : undefined;
  const status = run ? nativeDeliveryStatus(run, stopShown, hasTurnOutput) : '';
  const steer = isSteerRun(run);
  const indicatorOwnsSend = progressShown && status !== 'steer_fallback' && !steer && isInFlight(run);
  const delivery = !taskOutcome && !failureShown && !indicatorOwnsSend ? nativeDeliveryLabel(status) : '';
  const steerDelivery = steer && status === 'waiting_boundary' ? delivery : '';
  const cancelLabel = runAllows(run, 'cancel') && (steer ? t`取消补充` : t`取消发送`);
  const rest = useRestReveal();
  // A message that is nothing but a quote stays as it was written: there would be no bubble to hang the chip from.
  const quoted = useMemo(() => {
    if (markdown) return { quotes: [], body: text };
    const split = splitQuotes(text);
    return split.body.trim() ? split : { quotes: [], body: text };
  }, [markdown, text]);
  const [errorOpen, setErrorOpen] = useRemembered(`delivery-error:${run?.id ?? ''}`, false);
  // While it is on its way the status says enough; the time returns once it has arrived or settled.
  const sending = Boolean(delivery && run && ['submitting', 'queued', 'starting', 'sent'].includes(sendPhase(run) ?? '')
    && !(status === 'steer_fallback' && runStatusIn(run, 'received', 'running', 'completed')));
  const recovery = run ? nativeRecoveries?.[run.id] : undefined;
  const diagnostic = run?.native?.diagnostic;
  const sendFailure = delivery && status === 'send_failed' && run ? presentSendFailure(run) : undefined;
  const failedTask = !failureShown && taskOutcome === 'failed' && run
    ? presentSendFailure(run.error || run.errorRef ? { error: run.error, errorRef: run.errorRef } : run) : undefined;
  const deliveryError = !sendFailure && !failedTask && !failureShown && run && hasDeliveryError(run)
    ? diagnostic ? [diagnostic.message, diagnostic.code, diagnostic.stage, diagnostic.at].filter(Boolean).join('\n') : (run.errorRef && textOf(run.errorRef, run.error)) ?? run.error
    : undefined;
  const recoveryButton = sendFailure ? { variant: 'secondary', className: statusAction } as const
    : { variant: 'link', className: cn(statusAction, 'p-0 text-2xs font-normal text-fg-3 underline underline-offset-2 hover:text-fg') } as const;
  const retry = run && runAllows(run, 'retry') && onRetryNativeRun && (
    <Button size="xs" {...recoveryButton} disabled={runActionPending} onClick={() => onRetryNativeRun(run)}><Trans>重试发送</Trans></Button>
  );
  const restore = run && canRestoreUnsentRun(run) && onRestoreNativeRun && (
    <Button size="xs" {...recoveryButton} disabled={runActionPending} onClick={() => onRestoreNativeRun(run)}><Trans>恢复到输入框</Trans></Button>
  );
  const needsCheck = runAllows(run, 'check');
  const openTerminal = needsCheck && isDispatched(run) && onOpenTerminal && <button type="button" onClick={onOpenTerminal} className={cn(statusAction, 'text-fg underline underline-offset-2')}><Trans>打开终端</Trans></button>;
  const continueAction = run && recovery && canContinueFrom(recovery.canContinue, run) && onContinueNativeRun
    ? <button type="button" disabled={runActionPending} onClick={() => onContinueNativeRun(run)} className={cn(statusAction, 'text-fg-3 underline underline-offset-2 hover:text-fg disabled:opacity-50')}>{recovery.queuedRunIds.length ? <Trans>继续发送 {recovery.queuedRunIds.length} 条消息</Trans> : <Trans>继续对话</Trans>}</button>
    : null;
  const peerSender = sender && sender.kind !== 'owner' ? sender : undefined;
  const worktreeRoot = peerSender?.worktreeRoot;
  const senderAvatar = !sender ? null
    : sender.kind === 'owner'
      ? <OwnerAvatar owner={sender.owner} size={16} className="shrink-0" />
      : sender.kind === 'member' && sender.member
        ? <MemberAvatar member={sender.member} size={16} className="shrink-0" />
        : (
          <span className="grid size-4 shrink-0 place-items-center rounded-full bg-accent-soft text-accent">
            {sender.backendId ? <AgentLogo backend={sender.backendId} size={11} /> : <IconBot aria-hidden className="size-3" />}
          </span>
        );
  const hasBody = quoted.body.trim().length > 0 || Boolean(more);
  const multilineBody = quoted.body.includes('\n') || quoted.body.length > 36;
  const effectiveRememberKey = rememberKey ?? run?.id ?? (time ? `${time}:${text.slice(0, 24)}` : undefined);

  return (
    <div className={cn('flex flex-col items-end gap-2', dimmed && 'opacity-45 transition-opacity')}>
      {/* 1. Context layer: leading block quotes, session references, and legacy unwritten mentions (§2.1, §5.4). */}
      <UserMessageQuotes quotes={quoted.quotes} />
      {recipientSessionId && !resources && <SessionReferences references={references ?? run?.native?.contextSnapshots} recipientSessionId={recipientSessionId} onOpenSession={onOpenSession} />}
      {!resources && <MentionedAgents agents={unwrittenMentions(quoted.body, run?.native?.input.agents)} />}
      {/* 2. Media & files layer: image gallery row then structured file card row (§5.1, §5.2). */}
      <MessageAttachments attachments={attachments} />
      {/* 3. Prompt body bubble: omitted for attachment-only or quote-only messages (§2.1, §3). */}
      {hasBody && (
        <div className={cn(
          'min-w-11 break-words rounded-bubble px-4 text-base leading-[1.65] text-fg',
          multilineBody ? 'py-3' : 'py-2.5',
          markdown ? 'max-w-[min(88%,640px)]' : 'max-w-[min(80%,600px)] max-sm:max-w-[84%] whitespace-pre-wrap',
          peerSender ? 'bg-accent-soft ring-[0.5px] ring-inset ring-accent/20' : 'bg-bubble',
          dimmed && 'line-through decoration-fg-4',
        )}>
          <CollapsibleUserBubble rememberKey={effectiveRememberKey} disabled={Boolean(more)}>
            {markdown ? (worktreeRoot || branch
              ? <CallResultMarkdown text={quoted.body} worktreeRoot={worktreeRoot} />
              : <Markdown text={quoted.body} />
            ) : (
              <MessageWithMentions
                text={quoted.body}
                agents={run?.native?.input.agents}
                files={run?.native?.input.context}
                sessions={references ?? run?.native?.contextSnapshots}
              />
            )}
          </CollapsibleUserBubble>
          {more && <div className="mt-1 flex whitespace-normal">{more}</div>}
        </div>
      )}
      {/* 4. Meta & quick-action row: sits 4px below the bubble (§6). */}
      {(text || time || delivery || sender || metaSlot) && (
        <div data-slot="message-meta" {...rest} className={cn('message-meta-band -mt-1 flex max-w-[min(80%,600px)] max-sm:max-w-[84%] cursor-default select-none flex-wrap items-center justify-end gap-x-2 gap-y-1 px-1 text-2xs text-fg-3 transition-opacity', statusRow, !footerPinned && !delivery && !from && !sender && !resources && revealOnOwnHover)}>
          {peerSender && (
            peerSender.sessionId && onOpenSession
              ? <button type="button" onClick={() => onOpenSession(peerSender.sessionId!)} className="inline-flex items-center gap-1.5 text-fg-2 underline-offset-2 hover:text-fg hover:underline">{senderAvatar}{peerSender.name}</button>
              : <span className="inline-flex items-center gap-1.5 text-fg-2">{senderAvatar}{peerSender.name}</span>
          )}
          {!peerSender && sender?.kind === 'owner' && (
            <span className="inline-flex items-center gap-1.5 text-fg-2">{senderAvatar}{sender.owner?.name}</span>
          )}
          {branch && <span className="font-mono text-fg-4">{branch}</span>}
          {!peerSender && from && <span className="inline-flex items-center gap-1"><IconBot aria-hidden className="size-3" />{from === 'coordinator' ? <Trans>主对话</Trans> : <Trans>另一个 Agent</Trans>}</span>}
          {steer && <span className="inline-flex min-w-0 items-center gap-1">
            <IconCornerUpRight aria-hidden className="size-3 shrink-0" />
            {steerDelivery ? <span role="status" className="[overflow-wrap:anywhere]">{steerDelivery}</span> : <Trans>补充</Trans>}
          </span>}
          {delivery && !steerDelivery && !sendFailure && (deliveryError ? <button type="button" aria-expanded={errorOpen} onClick={() => setErrorOpen(!errorOpen)} className={cn(statusAction, 'inline-flex items-center gap-0.5 text-fg-3 hover:text-fg')}>{delivery}<IconChevronRight aria-hidden className={cn('size-3 transition-transform', errorOpen && 'rotate-90')} /></button> : <span role="status" className="min-w-0 [overflow-wrap:anywhere]">{delivery}</span>)}
          {!taskOutcome && openTerminal}
          {!sendFailure && retry}
          {!taskOutcome && needsCheck && run && onCheckNativeRun && <button type="button" disabled={runActionPending} onClick={() => onCheckNativeRun(run)} className={cn(statusAction, 'text-fg-3 underline underline-offset-2 hover:text-fg disabled:opacity-50')}><Trans>检查状态</Trans></button>}
          {!taskOutcome && continueAction}
          {run && cancelLabel && onCancelNativeRun && (
            <button
              type="button"
              aria-label={cancelLabel}
              disabled={runActionPending}
              onClick={() => onCancelNativeRun(run)}
              className={cn(statusAction, 'text-fg-3 underline underline-offset-2 hover:text-fg disabled:opacity-50')}
            >
              <Trans>取消</Trans>
            </button>
          )}
          {!sendFailure && restore}
          {metaSlot}
          {time && !sending && <time dateTime={time} className="shrink-0 tabular-nums">{formatDateTime(time)}</time>}
          {text && <CopyButton text={text} label={t`复制消息`} size="xs" />}
        </div>
      )}
      {sendFailure && (
        <div className="@container w-full max-w-[min(80%,600px)] max-sm:max-w-full">
          <FailureNotice navigation={failureNavigation} title={delivery} {...sendFailure} actions={(retry || restore) && (
            <div className="flex flex-wrap justify-end gap-1.5">
              {retry}
              {restore}
            </div>
          )} />
        </div>
      )}
      {!taskOutcome && deliveryError && <Collapse open={errorOpen} className="w-full max-w-[min(80%,600px)] max-sm:max-w-full"><FailureDetails text={deliveryError} className="rounded-container bg-subtle p-3 text-xs text-fg-3" /></Collapse>}
      {failedTask && <div className="w-full"><FailureNotice title={t`任务失败`} {...failedTask} navigation={failureNavigation} /></div>}
      {taskOutcome === 'unknown' && run && (outcomeInNotice ? Boolean(continueAction || deliveryError) : !failureShown || continueAction) && <div className="flex max-w-full flex-col gap-2 self-start text-xs text-fg-3">
        <div className="flex flex-wrap items-center gap-3">
          {!failureShown && !outcomeInNotice && <span role="status"><Trans>暂时无法获取任务状态</Trans></span>}
          {!outcomeInNotice && openTerminal}
          {!outcomeInNotice && onCheckNativeRun && <button type="button" disabled={runActionPending} onClick={() => onCheckNativeRun(run)} className={cn(statusAction, 'underline underline-offset-2 hover:text-fg disabled:opacity-50')}><Trans>检查状态</Trans></button>}
          {continueAction}
          {deliveryError && <button type="button" aria-expanded={errorOpen} onClick={() => setErrorOpen(!errorOpen)} className={cn(statusAction, 'underline underline-offset-2 hover:text-fg')}><Trans>查看详情</Trans></button>}
        </div>
        {deliveryError && <Collapse open={errorOpen}><FailureDetails text={deliveryError} className="rounded-container bg-subtle p-3 text-xs text-fg-3" /></Collapse>}
      </div>}

    </div>
  );
});

/**
 * [mark] makes an answer markable: its body carries the ids a highlight is resolved against
 * (see `MarkLayer`), and its actions offer 收藏回复.
 */
export const AssistantMessage = memo(function AssistantMessage({ text, showActions, streaming, readable = false, time, modelLabel, modelWarning, modelWarningTip, footerPinned, metrics, runId, onTurnAction, mark, progress, chapters = false, stopped = false, leadingSlot, extraActions, metricsExtra }: {
  text: string; showActions: boolean; stopped?: boolean; streaming?: boolean; readable?: boolean; time?: string; modelLabel?: string; modelWarning?: boolean; modelWarningTip?: string; metrics?: RunMetrics; runId?: string; onTurnAction?: (action: TurnAction, runId: string) => void; mark?: MarkTarget;
  footerPinned?: boolean;
  chapters?: boolean;
  /**
   * The latest answer of a turn still running: the footer's place is held, showing this (the working
   * line, or nothing) until the actions take it, so the turn ending does not move the answer. Left
   * out, an answer that is not settled has no footer.
   */
  progress?: ReactNode;
  leadingSlot?: ReactNode;
  extraActions?: ReactNode;
  metricsExtra?: ReactNode;
}) {
  const resources = useTranscriptResources();
  const markBody = useCallback((element: HTMLDivElement | null) => { if (element && mark) markBodies.set(element, mark); }, [mark]);
  return (
    // The 36px slot stays reserved while the turn runs; its transparent hover padding borrows
    // the surrounding whitespace without moving the prose or the next row.
    <div className="group/message flex flex-col gap-2.5">
      {/* Always wrapped, so the body does not remount (and lose its open blocks) when the turn settles. */}
      <div ref={markBody} data-mark-ids={mark?.ids.join(' ')} data-chapter-body={chapters ? '' : undefined} className="min-w-0"><Markdown text={text} streaming={streaming} chapters={chapters} /></div>
      <MessageFooter text={text} showActions={showActions} time={time} modelLabel={modelLabel} modelWarning={modelWarning} modelWarningTip={modelWarningTip} stopped={stopped} footerPinned={footerPinned} metrics={metrics} runId={runId} onTurnAction={onTurnAction} mark={mark} progress={progress} leadingSlot={leadingSlot} extraActions={extraActions} metricsExtra={metricsExtra} pluginItems={!resources} readable={readable && !streaming && !stopped} />
      {showActions && !resources && <MessageCommandResults text={text} {...(runId ? { runId } : {})} />}
    </div>
  );
});

/** The same turn actions and timestamp belong under an answer or the result that ended it. */
export function MessageFooter({ text, showActions, time, modelLabel, modelWarning, modelWarningTip, footerPinned, metrics, runId, onTurnAction, mark, progress, stopped = false, pluginItems = false, readable = false, leadingSlot, extraActions, metricsExtra }: {
  text?: string; showActions: boolean; time?: string; modelLabel?: string; modelWarning?: boolean; modelWarningTip?: string; footerPinned?: boolean; pluginItems?: boolean; readable?: boolean;
  /** The answer ends a stopped turn: 已停止 leads the time and keeps the line on screen. */
  stopped?: boolean; metrics?: RunMetrics;
  runId?: string; onTurnAction?: (action: TurnAction, runId: string) => void; mark?: MarkTarget; progress?: ReactNode;
  leadingSlot?: ReactNode;
  extraActions?: ReactNode;
  metricsExtra?: ReactNode;
}) {
  const { t } = useLingui();
  const resources = useTranscriptResources();
  const shows = useSessionViewShows();
  const rate = shows('footerRate') ? tokensPerSecond(metrics) : undefined;
  const rest = useRestReveal();
  if (!showActions && !time && progress === undefined && !leadingSlot && !extraActions && !metricsExtra) return null;
  const hasSettledFooter = showActions || Boolean(time) || (!progress && Boolean(leadingSlot || extraActions || metricsExtra));
  return <div data-slot="message-meta" {...rest} className={cn('turn-footer -ml-1.5 flex min-h-7 cursor-default select-none flex-wrap items-center gap-1 transition-opacity can-hover:-ml-5.5 no-hover:min-h-11', hasSettledFooter && !footerPinned && !stopped && !resources && revealOnOwnHover)}>
    {!showActions && !time && progress && <div className="ml-1.5 min-w-0">{progress}</div>}
    {leadingSlot}
    {showActions && <AnswerActions text={text} runId={runId} onTurnAction={onTurnAction} mark={mark} pluginItems={pluginItems} readable={readable} {...(time ? { at: time } : {})} />}
    {extraActions}
    <MarkedIndicator target={mark} />
    {stopped && <span role="status" className="shrink-0 px-1 text-2xs text-fg-3">{t`已停止`}</span>}
    {time && shows('footerTime') && <time dateTime={time} className="shrink-0 px-1 text-2xs tabular-nums text-fg-3">{formatDateTime(time)}</time>}
    {modelLabel && (modelWarning || shows('footerModel')) && (
      modelWarning ? (
        <Tip label={modelWarningTip ?? t`该回复由降级模型生成`}>
          <span className="inline-flex shrink-0 items-center gap-1 px-1 text-2xs text-warning">
            <IconTriangleAlert aria-hidden className="size-3 shrink-0" />
            <span>{modelLabel}</span>
          </span>
        </Tip>
      ) : <span className="shrink-0 px-1 text-2xs text-fg-3">{modelLabel}</span>
    )}
    {time && metrics && metrics.outputTokens > 0 && shows('footerTokens') && <TurnTokens metrics={metrics} className="shrink-0 px-1 text-2xs" />}
    {time && metrics && rate !== undefined && (
      <span className={cn('shrink-0 px-1 text-2xs tabular-nums', metrics.tokens === 'provider' ? 'text-fg-3' : 'text-fg-4')}>
        {metrics.tokens === 'provider' ? '' : '~'}{formatTokensPerSecond(rate)} tok/s
      </span>
    )}
    {metricsExtra}
  </div>;
}

/**
 * Narration — the short summary the CLI shows in the user's language — is rendered as plain
 * content with no icon/label row above it; the muted typography (`md-muted`) is what marks it as
 * reasoning rather than the answer, and folding a finished turn away is `TurnProcess`'s job.
 *
 * Raw thinking is long, English, and rarely what anyone came to read, so it collapses to a single
 * row like a tool call. It stays expandable because for models that never narrate it is the only
 * reasoning there is.
 */
export const ThoughtRow = memo(function ThoughtRow({ text, channel, running }: { text: string; channel: ReasoningChannel; running?: boolean }) {
  const [open, setOpen] = useRemembered('thought', false);
  // `data-narration` lets the selection toolbar act on it (MarkLayer); it has no anchor for highlights.
  if (channel === 'narration') return <div data-narration className="min-w-0"><Markdown text={text} className="md-muted" streaming={running} /></div>;
  return (
    // Uses the same fixed-width verb column (`Think`) and `text-xs` height as tool rows so
    // thought rows inside a `ToolRun` or `TurnProcess` share one visual rhythm with actions.
    <Disclosure
      touchCompact
      icon={<IconBrain />}
      title={<ToolVerbLabel verb="Think" />}
      detail={open ? undefined : <ShimmerText active={running} className="min-w-0 truncate font-sans text-xs text-fg-3">{reasoningPreview(text, running)}</ShimmerText>}
      open={open}
      onToggle={() => setOpen(!open)}
    >
      <Markdown text={text} className="md-muted md-thought" streaming={running} />
    </Disclosure>
  );
});
