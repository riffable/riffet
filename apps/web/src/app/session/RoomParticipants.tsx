import { memo, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { ROOM_BUDGET, type RoomParticipant, type RoomTurn } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconArrowUpRight, IconPlus } from '@/components/icons';
import { Spinner, StatusDot, StatusPill } from '@/components/ui/controls';
import { ListRow } from '@/components/ui/list-row';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { backendLabel } from '@/lib/backends';
import { displayModelLabel } from '@/lib/models';
import { cn, relativeTime } from '@/lib/utils';
import { InfoSection } from '../SessionInfo';
import { useLists } from '../state/stores';
import { MemberAvatar } from '../team/MemberAvatar';

const MAX_HEADER_AVATARS = 3;

export interface RoomParticipantsProps {
  participants: readonly RoomParticipant[];
  turns: readonly RoomTurn[];
  onOpenSeat?: (seatSessionId: string) => void;
  onCancelTurn?: (turnId: string) => void | Promise<unknown>;
  onMention?: (participant: RoomParticipant) => void;
  onAddParticipant?: () => void;
}

interface SeatStats {
  latest?: RoomTurn;
  turnCount: number;
  changedFileCount: number;
}

function buildSeatStats(turns: readonly RoomTurn[]): Map<string, SeatStats> {
  const map = new Map<string, { latest?: RoomTurn; turnCount: number; files: Set<string> }>();
  for (const turn of turns) {
    let entry = map.get(turn.seatSessionId);
    if (!entry) {
      entry = { turnCount: 0, files: new Set() };
      map.set(turn.seatSessionId, entry);
    }
    entry.latest = turn;
    entry.turnCount += 1;
    if (turn.changedFiles) {
      for (const file of turn.changedFiles) entry.files.add(file);
    }
  }
  const result = new Map<string, SeatStats>();
  for (const [seatId, entry] of map) {
    result.set(seatId, {
      latest: entry.latest,
      turnCount: entry.turnCount,
      changedFileCount: entry.files.size,
    });
  }
  return result;
}

function compactExcerpt(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed || undefined;
}

export function guestParticipantsOf(participants: readonly RoomParticipant[]): RoomParticipant[] {
  return participants.filter(item => item.role !== 'main');
}

export function activeRoomGuestState(participants: readonly RoomParticipant[], turns: readonly RoomTurn[]): {
  guests: RoomParticipant[];
  activeCount: number;
  waitingTurn: RoomTurn | undefined;
} {
  const guests = guestParticipantsOf(participants);
  if (!guests.length) return { guests, activeCount: 0, waitingTurn: undefined };
  const stats = buildSeatStats(turns);
  let activeCount = 0;
  let waitingTurn: RoomTurn | undefined;
  for (const guest of guests) {
    const turn = stats.get(guest.seatSessionId)?.latest;
    if (turn?.status === 'running' || turn?.status === 'waiting') activeCount += 1;
    if (!waitingTurn && turn?.status === 'waiting') waitingTurn = turn;
  }
  return { guests, activeCount, waitingTurn };
}

function useStopTracker(onCancelTurn?: (turnId: string) => void | Promise<unknown>) {
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set());
  const stopTurn = (turnId: string) => {
    if (!onCancelTurn || stoppingIds.has(turnId)) return;
    setStoppingIds(prev => new Set(prev).add(turnId));
    void Promise.resolve(onCancelTurn(turnId)).finally(() => {
      setStoppingIds(prev => {
        if (!prev.has(turnId)) return prev;
        const next = new Set(prev);
        next.delete(turnId);
        return next;
      });
    });
  };
  return { stoppingIds, stopTurn };
}

/**
 * Compact guest-avatar cluster sitting right after the main Agent icon in the single-pane desktop header.
 * Clicking opens a participant roster card showing room members, progress snapshots, and quick actions.
 */
export const RoomHeaderParticipants = memo(function RoomHeaderParticipants({
  participants,
  turns,
  onOpenSeat,
  onCancelTurn,
  onMention,
  onAddParticipant,
}: RoomParticipantsProps) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const skipAutoFocusRef = useRef(false);
  const teamMembers = useLists(state => state.teamMembers);
  const main = useMemo(() => participants.find(item => item.role === 'main'), [participants]);
  const guests = useMemo(() => guestParticipantsOf(participants), [participants]);
  const statsBySeat = useMemo(() => buildSeatStats(turns), [turns]);
  const { stoppingIds, stopTurn } = useStopTracker(onCancelTurn);

  if (!guests.length) return null;

  const visible = guests.slice(0, MAX_HEADER_AVATARS);
  const overflow = guests.length - visible.length;
  const tipLabel = guests.map(item => item.label).join(' · ');
  const totalCount = (main ? 1 : 0) + guests.length;
  const mainMember = main?.memberId ? teamMembers.find(item => item.id === main.memberId) : undefined;
  const mainModel = main?.model ? displayModelLabel(main.model) : undefined;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip label={tipLabel} disabled={open}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t`参与者`}
            aria-pressed={open}
            className={cn(
              'inline-flex shrink-0 items-center gap-1 rounded-control px-1 py-0.5 text-fg-3 transition-colors hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-focus',
              open && 'bg-active text-fg',
            )}
          >
            {visible.map(participant => {
              const latest = statsBySeat.get(participant.seatSessionId)?.latest;
              const waiting = latest?.status === 'waiting';
              const running = latest?.status === 'running';
              const member = participant.memberId ? teamMembers.find(item => item.id === participant.memberId) : undefined;
              return (
                <span key={participant.seatSessionId} className="relative inline-flex shrink-0 items-center justify-center">
                  {member
                    ? <MemberAvatar member={member} size={14} />
                    : <AgentLogo backend={participant.backendId} size={14} />}
                  {(waiting || running) && (
                    <span
                      aria-hidden
                      className={cn(
                        'absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-bg',
                        waiting ? 'bg-warning' : 'bg-accent',
                      )}
                    />
                  )}
                </span>
              );
            })}
            {overflow > 0 && <span className="text-2xs tabular-nums text-fg-3">+{overflow}</span>}
          </button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent
        align="start"
        className="w-[348px] p-0"
        aria-label={t`参与者`}
        onCloseAutoFocus={(event) => {
          if (!skipAutoFocusRef.current) return;
          skipAutoFocusRef.current = false;
          event.preventDefault();
        }}
      >
        <div className="flex items-center justify-between px-3.5 py-2.5 edge-b">
          <span className="text-xs font-medium text-fg-2"><Trans>参与者</Trans></span>
          <span className="text-xs tabular-nums text-fg-4">{totalCount}</span>
        </div>
        <div className="max-h-[min(65vh,28rem)] overflow-y-auto">
          {main && (
            <div className="flex flex-col gap-0.5 px-3.5 py-2.5">
              <div className="flex items-center gap-2">
                {mainMember
                  ? <MemberAvatar member={mainMember} size={18} />
                  : <AgentLogo backend={main.backendId} size={18} />}
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{main.label}</span>
                <span className="shrink-0 rounded-small bg-subtle px-1.5 py-0.5 text-2xs text-fg-3">
                  <Trans>当前会话</Trans>
                </span>
              </div>
              <div className="truncate pl-[26px] text-xs text-fg-3">
                {mainModel ?? backendLabel(main.backendId)}
              </div>
            </div>
          )}

          {guests.map((participant, index) => {
            const stats = statsBySeat.get(participant.seatSessionId);
            const latest = stats?.latest;
            const waiting = latest?.status === 'waiting';
            const running = latest?.status === 'running';
            const failed = latest?.status === 'failed';
            const cancelled = latest?.status === 'cancelled';
            const active = running || waiting;
            const stopping = Boolean(latest && stoppingIds.has(latest.id));
            const member = participant.memberId ? teamMembers.find(item => item.id === participant.memberId) : undefined;
            const modelLabel = participant.model ? displayModelLabel(participant.model) : undefined;
            const lastAt = latest?.completedAt ?? latest?.createdAt ?? participant.updatedAt;
            const excerpt = failed
              ? compactExcerpt(latest?.error)
              : active
                ? compactExcerpt(latest?.draftText) ?? compactExcerpt(latest?.userPrompt)
                : compactExcerpt(latest?.answerText) ?? compactExcerpt(latest?.userPrompt);

            const metaParts: string[] = [];
            if (modelLabel) metaParts.push(modelLabel);
            else metaParts.push(backendLabel(participant.backendId));
            if (stats && stats.turnCount > 0) metaParts.push(t`${stats.turnCount} 轮`);
            if (stats && stats.changedFileCount > 0) metaParts.push(t`${stats.changedFileCount} 个文件`);

            return (
              <div
                key={participant.seatSessionId}
                className={cn('flex flex-col gap-2 px-3.5 py-3', (main || index > 0) && 'edge-t')}
              >
                <div className="flex flex-col gap-0.5">
                  <div className="flex items-center gap-2">
                    {member
                      ? <MemberAvatar member={member} size={18} />
                      : <AgentLogo backend={participant.backendId} size={18} />}
                    <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{participant.label}</span>
                    {waiting ? (
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-small bg-warning-soft px-1.5 py-0.5 text-2xs font-medium text-warning">
                        <StatusDot tone="warning" pulse />
                        <Trans>待确认</Trans>
                      </span>
                    ) : running ? (
                      <span className="inline-flex shrink-0 items-center gap-1 text-xs text-accent">
                        <Spinner className="size-3 text-accent" />
                        <Trans>运行中</Trans>
                      </span>
                    ) : failed ? (
                      <span className="shrink-0 text-xs text-danger"><Trans>未完成</Trans></span>
                    ) : cancelled ? (
                      <span className="shrink-0 text-xs text-fg-3"><Trans>已停止</Trans></span>
                    ) : lastAt ? (
                      <span className="shrink-0 text-xs tabular-nums text-fg-4">{relativeTime(lastAt)}</span>
                    ) : null}
                  </div>
                  <div className="truncate pl-[26px] text-xs text-fg-3">
                    {metaParts.join(' · ')}
                  </div>
                </div>

                {excerpt && (
                  <p className={cn(
                    'line-clamp-2 pl-[26px] text-xs leading-relaxed',
                    failed ? 'text-danger' : active ? 'text-fg-2' : 'text-fg-3',
                  )}>
                    {excerpt}
                  </p>
                )}

                {(onOpenSeat || onMention || (active && latest && onCancelTurn)) && (
                  <div className="flex items-center gap-1.5 pl-[26px] pt-0.5">
                    {waiting && onOpenSeat ? (
                      <button
                        type="button"
                        onClick={() => { setOpen(false); onOpenSeat(participant.seatSessionId); }}
                        className="inline-flex items-center gap-1 rounded-control bg-warning-soft px-2 py-1 text-xs font-medium text-warning transition-opacity hover:opacity-90"
                      >
                        <span><Trans>去审批</Trans></span>
                        <IconArrowUpRight className="size-3" />
                      </button>
                    ) : onOpenSeat ? (
                      <button
                        type="button"
                        onClick={() => { setOpen(false); onOpenSeat(participant.seatSessionId); }}
                        className="inline-flex items-center gap-1 rounded-control bg-subtle px-2 py-1 text-xs text-fg-2 transition-colors hover:bg-hover hover:text-fg"
                      >
                        <span><Trans>打开会话</Trans></span>
                        <IconArrowUpRight className="size-3 text-fg-3" />
                      </button>
                    ) : null}

                    {onMention && (
                      <button
                        type="button"
                        onClick={() => {
                          skipAutoFocusRef.current = true;
                          setOpen(false);
                          requestAnimationFrame(() => onMention(participant));
                        }}
                        className="inline-flex items-center gap-1 rounded-control px-2 py-1 text-xs text-fg-2 transition-colors hover:bg-hover hover:text-fg"
                      >
                        <span className="text-fg-3">@</span>
                        <span><Trans>回复</Trans></span>
                      </button>
                    )}

                    {active && latest && onCancelTurn && (
                      <button
                        type="button"
                        disabled={stopping}
                        onClick={() => stopTurn(latest.id)}
                        className="ml-auto rounded-control px-2 py-1 text-xs text-fg-3 transition-colors hover:bg-hover hover:text-fg disabled:cursor-default disabled:opacity-60"
                      >
                        {stopping ? <Trans>停止中</Trans> : <Trans>停止</Trans>}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {onAddParticipant && guests.length < ROOM_BUDGET.maxParticipants && (
          <div className="edge-t p-1.5">
            <ListRow
              leading={<IconPlus className="size-3.5" />}
              className="text-fg-3 hover:text-fg"
              onClick={() => {
                skipAutoFocusRef.current = true;
                setOpen(false);
                requestAnimationFrame(onAddParticipant);
              }}
            >
              <Trans>添加参与者</Trans>
            </ListRow>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
});

/**
 * Guest participants section rendered inside the 会话信息 popover/sheet so split-pane,
 * tabbed, and mobile views always keep full visibility and seat navigation.
 */
export const SessionRoomParticipants = memo(function SessionRoomParticipants({
  participants,
  turns,
  onOpenSeat,
  onCancelTurn,
}: RoomParticipantsProps) {
  const { t } = useLingui();
  const teamMembers = useLists(state => state.teamMembers);
  const { guests, activeCount } = useMemo(() => activeRoomGuestState(participants, turns), [participants, turns]);
  const statsBySeat = useMemo(() => buildSeatStats(turns), [turns]);
  const { stoppingIds, stopTurn } = useStopTracker(onCancelTurn);

  if (!guests.length) return null;

  return (
    <InfoSection title={t`参与者`} summary={activeCount > 0 ? `${activeCount}/${guests.length}` : guests.length}>
      <ul>
        {guests.map(participant => {
          const stats = statsBySeat.get(participant.seatSessionId);
          const latest = stats?.latest;
          const waiting = latest?.status === 'waiting';
          const running = latest?.status === 'running';
          const active = running || waiting;
          const stopping = Boolean(latest && stoppingIds.has(latest.id));
          const member = participant.memberId ? teamMembers.find(item => item.id === participant.memberId) : undefined;
          const modelLabel = participant.model ? displayModelLabel(participant.model) : undefined;
          const lastAt = latest?.completedAt ?? latest?.createdAt;
          const subParts: string[] = [];
          if (modelLabel) subParts.push(modelLabel);
          if (stats && stats.turnCount > 0) subParts.push(t`${stats.turnCount} 轮`);
          if (stats && stats.changedFileCount > 0) subParts.push(t`${stats.changedFileCount} 个文件`);

          const leading = member
            ? <MemberAvatar member={member} size={16} />
            : <AgentLogo backend={participant.backendId} size={16} />;

          const meta = waiting ? (
            <span className="inline-flex items-center gap-1 text-warning">
              <StatusDot tone="warning" pulse />
              <span><Trans>待确认</Trans></span>
            </span>
          ) : running ? (
            <span className="inline-flex items-center gap-1 text-fg-3">
              <Spinner className="size-3" />
              <span><Trans>运行中</Trans></span>
            </span>
          ) : lastAt ? (
            relativeTime(lastAt)
          ) : undefined;

          const actions = active && latest && onCancelTurn ? (
            <span className="flex shrink-0 items-center pr-1.5">
              <button
                type="button"
                disabled={stopping}
                onClick={() => stopTurn(latest.id)}
                className="rounded-small px-1.5 py-0.5 text-xs text-fg-3 transition-colors hover:bg-active hover:text-fg disabled:cursor-default disabled:opacity-60"
              >
                {stopping ? <Trans>停止中</Trans> : <Trans>停止</Trans>}
              </button>
            </span>
          ) : undefined;

          return (
            <li key={participant.seatSessionId}>
              <ListRow
                data-closes-overlay={onOpenSeat ? '' : undefined}
                disabled={!onOpenSeat}
                onClick={onOpenSeat ? () => onOpenSeat(participant.seatSessionId) : undefined}
                className={cn('text-fg', subParts.length > 0 && 'py-1.5')}
                leading={leading}
                meta={meta}
                actions={actions}
              >
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{participant.label}</span>
                  {subParts.length > 0 && (
                    <span className="truncate text-xs font-normal text-fg-3">{subParts.join(' · ')}</span>
                  )}
                </span>
              </ListRow>
            </li>
          );
        })}
      </ul>
    </InfoSection>
  );
});

/** Transient header warning pill shown only while a guest participant is waiting for user approval. */
export const RoomWaitingAlert = memo(function RoomWaitingAlert({
  turn,
  onOpenSeat,
}: {
  turn: RoomTurn;
  onOpenSeat: (seatSessionId: string) => void;
}) {
  const { t } = useLingui();
  return (
    <StatusPill
      tone="warning"
      label={turn.speakerLabel}
      actionLabel={t`去审批`}
      onAction={() => onOpenSeat(turn.seatSessionId)}
    />
  );
});
