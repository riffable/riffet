import { memo } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { AgentMember, Session } from '@contracts';
import { ListRow } from '@/components/ui/list-row';
import { sessionsOfMember } from '@/lib/project-family';
import { sortSessionsByActivity } from '@/lib/session-order';
import { cn } from '@/lib/utils';
import { SessionIndicator } from '../Sidebar';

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
export const MemberSessionRow = memo(function MemberSessionRow({ session, main, selected, mobile, time, onSelect, onHover }: {
  session: Session;
  main: boolean;
  selected: boolean;
  mobile: boolean;
  time: string;
  onSelect: (session: Session) => void;
  onHover?: (node: HTMLElement | undefined, session: Session) => void;
}) {
  const { t } = useLingui();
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
      trailing={<span className={cn('shrink-0 text-2xs tabular-nums', waiting ? 'text-warning' : mobile ? 'text-fg-3 opacity-70' : 'text-fg-4')}>{waiting ? t({ message: '待确认', context: 'workbench-session-pending' }) : time}</span>}
    >
      {title}
    </ListRow>
  );
});
