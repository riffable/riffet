import { memo } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentMember, Session } from '@contracts';
import { IconArchive, IconArchiveRestore, IconPencilLine, IconTrash2 } from '@/components/icons';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { ListRow, rowConceal, rowReveal } from '@/components/ui/list-row';
import { sessionsOfMember } from '@/lib/project-family';
import { sortSessionsByActivity } from '@/lib/session-order';
import { cn } from '@/lib/utils';
import { useDeletionLoading } from '../SessionDeletion';
import { RowMenu, SessionIndicator, type SessionAction } from '../Sidebar';
import { useServerAvailability } from '../state/serverAvailability';
import { useLists } from '../state/stores';

/**
 * A member's conversations as its sidebar row lists them: a continuous member's main conversation
 * first, then topics and calls together by activity.
 */
export function orderMemberSessions(member: AgentMember, sessions: readonly Session[]): Session[] {
  const ordered = sortSessionsByActivity(sessionsOfMember(member, sessions));
  if (member.sessionMode !== 'continuous') return ordered;
  const main = (member.mainSessionId ? ordered.find((item) => item.id === member.mainSessionId) : undefined)
    ?? ordered.find((item) => item.origin?.kind !== 'call');
  return main ? [main, ...ordered.filter((item) => item.id !== main.id)] : ordered;
}

/** One conversation under an expanded member row; its title sits on the sidebar's title axis. */
export const MemberSessionRow = memo(function MemberSessionRow({ session, main, selected, mobile, time, onSelect, onAction, onHover }: {
  session: Session;
  main: boolean;
  selected: boolean;
  mobile: boolean;
  time: string;
  onSelect: (session: Session) => void;
  onAction: (session: Session, action: SessionAction) => void;
  onHover?: (node: HTMLElement | undefined, session: Session) => void;
}) {
  const { t } = useLingui();
  const deletable = useLists((state) => state.sessionDelete);
  const deleting = useDeletionLoading(session.id);
  const serverOffline = useServerAvailability({ objectId: session.id }).offline;
  const title = main ? t`主对话` : (session.displayTitle ?? session.title) || t`未命名会话`;
  const waiting = !mobile && session.state === 'waiting';
  return (
    <ListRow
      selected={selected}
      aria-current={selected ? 'page' : undefined}
      onClick={() => onSelect(session)}
      onPointerEnter={!mobile && onHover ? (event) => onHover(event.currentTarget, session) : undefined}
      onPointerLeave={!mobile && onHover ? () => onHover(undefined, session) : undefined}
      onPointerDown={!mobile && onHover ? () => onHover(undefined, session) : undefined}
      leading={<SessionIndicator session={session} mobile={mobile} selected={selected} suppressTip={!mobile} />}
      // A step quieter than the member rows, so the list reads as theirs without indenting off the title axis.
      className={cn('cursor-default', mobile ? 'text-fg hover:text-fg' : 'px-2', !selected && 'text-fg-3')}
      actions={
        <span className="grid shrink-0 items-center justify-items-end">
          <span className={cn('col-start-1 row-start-1 text-2xs tabular-nums', rowConceal, waiting ? 'text-warning' : mobile ? 'text-fg-3 opacity-70' : 'text-fg-4')}>{waiting ? t({ message: '待确认', context: 'workbench-session-pending' }) : time}</span>
          <span className={cn('col-start-1 row-start-1 z-10 flex shrink-0', rowReveal)}>
            <RowMenu label={t`会话操作`}>
              {!main && (
                <>
                  <DropdownMenuItem disabled={serverOffline} onSelect={() => onAction(session, 'rename')}><IconPencilLine /><Trans>重命名</Trans></DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuItem disabled={serverOffline} onSelect={() => onAction(session, 'archive')}>{session.archivedAt ? <><IconArchiveRestore /><Trans context="workbench-restore-session">恢复会话</Trans></> : <><IconArchive /><Trans>归档会话</Trans></>}</DropdownMenuItem>
              {deletable && <DropdownMenuItem variant="danger" disabled={deleting || serverOffline} onSelect={() => onAction(session, 'delete')}><IconTrash2 /><Trans>删除…</Trans></DropdownMenuItem>}
            </RowMenu>
          </span>
        </span>
      }
    >
      {title}
    </ListRow>
  );
});
