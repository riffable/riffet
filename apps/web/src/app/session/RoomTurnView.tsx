import { createContext, memo, useContext, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { RoomParticipant, RoomTurn } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconArrowUpRight, IconChevronRight } from '@/components/icons';
import { Collapse } from '@/components/ui/collapse';
import { Spinner, StatusDot } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { displayModelLabel } from '@/lib/models';
import { cn } from '@/lib/utils';
import { useLists } from '../state/stores';
import { MemberAvatar } from '../team/MemberAvatar';
import { Markdown } from './Markdown';
import type { RoomEnvelopeSection } from './roomTimeline';
import { MessageFooter } from './Timeline';

export interface RoomActions {
  onOpenSeat?: (seatSessionId: string) => void;
  onCancelTurn?: (turnId: string) => void;
}

export const RoomActionsContext = createContext<RoomActions>({});

/**
 * Renders one guest participant's response inline inside the host conversation's transcript.
 * Clicking the speaker label (or the footer's open icon) opens the guest's underlying session in a
 * split pane on desktop to inspect tool calls, terminal, or approve waiting interactions.
 */
export const RoomTurnMessage = memo(function RoomTurnMessage({ turn }: { turn: RoomTurn }) {
  const { t } = useLingui();
  const { onOpenSeat, onCancelTurn } = useContext(RoomActionsContext);
  const member = useLists(state => turn.memberId ? state.teamMembers.find(item => item.id === turn.memberId) : undefined);

  const running = turn.status === 'running';
  const waiting = turn.status === 'waiting';
  const failed = turn.status === 'failed';
  const cancelled = turn.status === 'cancelled';
  const active = running || waiting;
  const body = turn.answerText ?? turn.draftText ?? '';
  const modelLabel = turn.model ? displayModelLabel(turn.model) : undefined;
  const changedCount = turn.changedFiles?.length ?? 0;

  const speakerButton = (
    <button
      type="button"
      onClick={() => onOpenSeat?.(turn.seatSessionId)}
      disabled={!onOpenSeat}
      className="group/speaker inline-flex min-w-0 items-center gap-1.5 rounded-md py-0.5 text-left text-xs text-fg-2 transition-colors hover:text-fg disabled:cursor-default"
    >
      {member
        ? <MemberAvatar member={member} size={16} />
        : <AgentLogo backend={turn.backendId} className="size-4 shrink-0" />}
      <span className="truncate font-medium text-fg">{turn.speakerLabel}</span>
      {modelLabel && <span className="truncate text-fg-3">{modelLabel}</span>}
      {onOpenSeat && <IconArrowUpRight aria-hidden className="size-3 shrink-0 text-fg-4 opacity-0 transition-opacity group-hover/speaker:opacity-100" />}
    </button>
  );

  const activeProgress = active ? (
    <div className="flex flex-wrap items-center gap-3 text-xs text-fg-3">
      {waiting ? (
        <button
          type="button"
          onClick={() => onOpenSeat?.(turn.seatSessionId)}
          className="inline-flex items-center gap-1.5 rounded-md bg-warning-soft px-2 py-0.5 font-medium text-warning transition-colors hover:opacity-90"
        >
          <StatusDot tone="warning" pulse />
          <span><Trans>等你确认</Trans></span>
        </button>
      ) : (
        <span className="inline-flex items-center gap-1.5">
          <Spinner className="size-3" />
          <span><Trans>正在处理</Trans></span>
        </span>
      )}
      {onCancelTurn && (
        <button
          type="button"
          onClick={() => onCancelTurn(turn.id)}
          className="text-fg-3 underline-offset-2 transition-colors hover:text-fg hover:underline"
        >
          <Trans>停止</Trans>
        </button>
      )}
    </div>
  ) : undefined;

  const openSeatAction = onOpenSeat ? (
    <Tip label={t`打开会话`}>
      <button
        type="button"
        aria-label={t`打开会话`}
        onClick={() => onOpenSeat(turn.seatSessionId)}
        className="inline-flex size-6 items-center justify-center rounded-md text-fg-3 transition-colors hover:bg-hover hover:text-fg"
      >
        <IconArrowUpRight className="size-3.5" />
      </button>
    </Tip>
  ) : undefined;

  return (
    <div
      className={cn(
        'group/message flex min-w-0 flex-col gap-2 border-l-2 pl-3.5 transition-colors',
        waiting ? 'border-warning' : failed ? 'border-danger' : running ? 'border-accent' : 'border-line-strong',
      )}
      data-room-turn={turn.id}
    >
      <div className="flex flex-wrap items-center gap-2">
        {onOpenSeat ? <Tip label={t`打开会话`}>{speakerButton}</Tip> : speakerButton}
        {waiting && onOpenSeat && (
          <button
            type="button"
            onClick={() => onOpenSeat(turn.seatSessionId)}
            className="inline-flex items-center gap-1 rounded-small bg-warning-soft px-1.5 py-0.5 text-2xs font-medium text-warning transition-opacity hover:opacity-90"
          >
            <Trans>去审批</Trans>
          </button>
        )}
        {!active && changedCount > 0 && (
          <span className="rounded-md bg-subtle px-1.5 py-0.5 text-2xs text-fg-3">
            {t`修改 ${changedCount} 个文件`}
          </span>
        )}
        {failed && <span className="text-2xs text-danger"><Trans>未完成</Trans></span>}
      </div>

      {body ? (
        <div className="min-w-0">
          <Markdown text={body} streaming={active} />
        </div>
      ) : failed ? (
        <p className="text-sm text-danger">{turn.error || t`回复失败`}</p>
      ) : null}

      <MessageFooter
        text={body || undefined}
        showActions={!active && Boolean(body)}
        stopped={cancelled}
        time={!active ? (turn.completedAt ?? turn.createdAt) : undefined}
        progress={activeProgress}
        extraActions={!active ? openSeatAction : undefined}
      />
    </div>
  );
});

/**
 * Compact active-participant strip shown when a conversation has guest room participants.
 * Supports quick `@mention` insertion and direct jump to waiting approvals.
 */
export const RoomParticipantStrip = memo(function RoomParticipantStrip({
  participants,
  turns,
  onOpenSeat,
  onMention,
}: {
  participants: readonly RoomParticipant[];
  turns: readonly RoomTurn[];
  onOpenSeat?: (seatSessionId: string) => void;
  onMention?: (participant: RoomParticipant) => void;
}) {
  const { t } = useLingui();
  const teamMembers = useLists(state => state.teamMembers);
  if (!participants.length) return null;
  const latestBySeat = new Map<string, RoomTurn>();
  for (const turn of turns) latestBySeat.set(turn.seatSessionId, turn);
  return (
    <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto px-4 py-1.5 edge-b bg-bg-subtle/60 text-xs">
      <span className="shrink-0 text-fg-3"><Trans>参与者</Trans></span>
      {participants.map(participant => {
        const latest = latestBySeat.get(participant.seatSessionId);
        const waiting = latest?.status === 'waiting';
        const running = latest?.status === 'running';
        const member = participant.memberId ? teamMembers.find(item => item.id === participant.memberId) : undefined;
        return (
          <div key={participant.seatSessionId} className={cn(
            'inline-flex shrink-0 items-center gap-1 rounded-control border px-2 py-0.5',
            waiting ? 'border-warning/60 bg-warning-soft text-warning' : 'border-line bg-elevated text-fg-2',
          )}>
            <button
              type="button"
              onClick={() => onOpenSeat?.(participant.seatSessionId)}
              disabled={!onOpenSeat}
              className="inline-flex items-center gap-1.5 text-left transition-colors hover:text-fg disabled:cursor-default"
            >
              {running ? <Spinner className="size-3" /> : waiting ? <StatusDot tone="warning" pulse /> : member ? <MemberAvatar member={member} size={14} /> : <AgentLogo backend={participant.backendId} size={14} />}
              <span className="max-w-28 truncate font-medium">{participant.label}</span>
              {waiting && <span>{t`待确认`}</span>}
            </button>
            {onMention && (
              <Tip label={t`回复 @${participant.label}`}>
                <button
                  type="button"
                  aria-label={t`回复 @${participant.label}`}
                  onClick={() => onMention(participant)}
                  className="ml-0.5 rounded-small px-1 text-fg-3 transition-colors hover:bg-hover hover:text-fg"
                >
                  @
                </button>
              </Tip>
            )}
          </div>
        );
      })}
    </div>
  );
});

/**
 * Collapsible disclosure attached to a user turn in a guest seat conversation (or main conversation
 * receiving room updates) so the reader can inspect the exact context injected for this turn.
 */
export const RoomContextDisclosure = memo(function RoomContextDisclosure({ sections }: { sections: readonly RoomEnvelopeSection[] }) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  if (!sections.length) return null;

  const labelOf = (kind: RoomEnvelopeSection['kind']) => {
    if (kind === 'brief') return t`规则`;
    if (kind === 'history') return t`历史`;
    if (kind === 'updates') return t`增量`;
    return t`提示`;
  };
  const totalChars = sections.reduce((sum, section) => sum + section.content.length, 0);

  return (
    <div className="flex w-full flex-col items-end gap-1.5">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
        className="inline-flex max-w-[min(82%,560px)] items-center gap-1.5 rounded-control bg-subtle px-2.5 py-1 text-xs text-fg-3 transition-colors hover:bg-hover hover:text-fg-2"
      >
        <IconChevronRight aria-hidden className={cn('size-3 shrink-0 transition-transform duration-[var(--duration-fast)] motion-reduce:transition-none', open && 'rotate-90')} />
        <span><Trans>上下文</Trans></span>
        <span className="shrink-0 tabular-nums text-fg-4">{t`${totalChars} 字`}</span>
      </button>
      <Collapse open={open} className="w-full max-w-[min(88%,640px)]">
        <div className="flex flex-col gap-3 rounded-container border border-line bg-subtle p-3.5 text-left text-xs text-fg-2">
          {sections.map((section, index) => (
            <div key={`${section.kind}:${index}`} className="flex flex-col gap-1">
              <div className="font-medium text-fg-3">{labelOf(section.kind)}</div>
              <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-fg-2">{section.content}</pre>
            </div>
          ))}
        </div>
      </Collapse>
    </div>
  );
});
