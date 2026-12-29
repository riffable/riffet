import type { KeyboardEvent, ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { WorkItem, WorkItemAssignee, WorkItemCommand, WorkItemStatus, WorkItemVerification } from '@contracts';
import { IconCheck, IconMinus, IconX } from '@/components/icons';
import { AgentLogo } from '@/components/AgentLogo';
import { OwnerAvatar } from '@/components/OwnerAvatar';
import { Spinner, StatusDot, spinnerRef } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { useBackendLabel } from '@/lib/backends';
import { cn } from '@/lib/utils';
import { serverOfObject } from '@/lib/server-routing';
import { MemberAvatar } from '../team/MemberAvatar';
import { useLists } from '../state/stores';
import { useServerAvailability } from '../state/serverAvailability';
import type { WorkItemLive } from './model';

export function useStatusLabel(): (status: WorkItemStatus) => string {
  const { t } = useLingui();
  return (status) => ({
    todo: t({ message: '待办', context: 'work-item-status' }),
    doing: t({ message: '进行中', context: 'work-item-status' }),
    watching: t({ message: '暂缓', context: 'work-item-status' }),
    review: t({ message: '待验收', context: 'work-item-status' }),
    done: t({ message: '完成', context: 'work-item-status' }),
    cancelled: t({ message: '已取消', context: 'work-item-status' }),
  })[status];
}

/**
 * A ring that fills as the work advances, each status in its own colour: blue while an agent works,
 * neutral ink while on hold, amber while the owner is to review, green once done, grey slash once cancelled.
 */
export const STATUS_TONE: Record<WorkItemStatus, string> = {
  todo: 'var(--fg-4)',
  doing: 'var(--accent)',
  watching: 'var(--fg-3)',
  review: 'var(--warning)',
  done: 'var(--success)',
  cancelled: 'var(--fg-4)',
};

/**
 * `running`: a conversation of the task is running, and the ring itself is the spinner, an open arc
 * turning around the still fill, so a list row needs no second mark beside it.
 */
export function StatusIcon({ status, running, className }: { status: WorkItemStatus; running?: boolean; className?: string }) {
  const { t } = useLingui();
  const statusLabel = useStatusLabel()(status);
  const tone = STATUS_TONE[status];
  const ring = (dashArray?: string) => <circle cx="7" cy="7" r="5.5" fill="none" stroke={tone} strokeWidth="1.25" strokeLinecap={running ? 'round' : undefined} strokeDasharray={dashArray} />;
  const check = 'M4.5 7.2 6.2 8.9 9.6 5.4';
  const label = running ? `${statusLabel} · ${t`运行中`}` : statusLabel;
  const marks = (
    <>
      {status === 'doing' && <path d="M7 7V3.6A3.4 3.4 0 0 1 7 10.4Z" fill={tone} />}
      {status === 'watching' && <circle cx="7" cy="7" r="2" fill={tone} />}
      {status === 'review' && <path d="M7 7V3.6A3.4 3.4 0 1 1 3.6 7Z" fill={tone} />}
      {status === 'done' && (running
        ? <path d={check} fill="none" stroke={tone} strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        : <><circle cx="7" cy="7" r="6.1" fill={tone} /><path d={check} fill="none" stroke="var(--bg)" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></>)}
      {status === 'cancelled' && <path d="M4.6 9.4 9.4 4.6" stroke={tone} strokeWidth="1.25" strokeLinecap="round" />}
    </>
  );
  if (!running) {
    return (
      <svg viewBox="0 0 14 14" role="img" aria-label={label} className={cn('size-3.5 shrink-0', className)}>
        {status !== 'done' && ring(status === 'todo' ? '1.4 2' : undefined)}
        {marks}
      </svg>
    );
  }
  // Rotate the ring's HTML layer so the SVG stays still in its own coordinate space.
  return (
    <span role="img" aria-label={label} className={cn('inline-grid size-3.5 shrink-0 *:col-start-1 *:row-start-1 *:size-full', className)}>
      <span ref={spinnerRef} aria-hidden className="ui-spinner">
        <svg viewBox="0 0 14 14" className="size-full">{ring('24 10.6')}</svg>
      </span>
      <svg viewBox="0 0 14 14" aria-hidden>{marks}</svg>
    </span>
  );
}

export function useLiveLabel(): (live: WorkItemLive) => string {
  const { t } = useLingui();
  return (live) => ({
    waiting: t({ message: '待确认', context: 'workbench-session-pending' }),
    failed: t`失败`,
    running: t`运行中`,
    unseen: t`有新结果`,
  })[live];
}

/**
 * The sidebar's marks (`SessionIndicator`), so one state looks the same on both. Waiting and failed
 * also say their word, as the sidebar's 待确认 does; running is a spinner, a new result a dot.
 */
export function LiveMark({ live, words = true, className }: { live: WorkItemLive | undefined; words?: boolean; className?: string }) {
  const label = useLiveLabel();
  if (!live) return null;
  const tone = live === 'waiting' ? 'warning' : live === 'failed' ? 'danger' : 'accent';
  const spoken = words && (live === 'waiting' || live === 'failed');
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1.5 text-2xs', live === 'waiting' ? 'text-warning' : 'text-danger', className)}>
      {live === 'running'
        ? <Tip label={label(live)}><span role="img" aria-label={label(live)} className="inline-flex"><Spinner className="size-3 text-fg-3" /></span></Tip>
        : <StatusDot tone={tone} label={spoken ? undefined : label(live)} />}
      {spoken && label(live)}
    </span>
  );
}

/** Who works on it: the agent's mark, a member's avatar, or the owner's. */
export function AssigneeMark({ assignee, itemId, size = 14 }: { assignee: WorkItemAssignee; itemId?: string; size?: number }) {
  const serverId = serverOfObject(itemId);
  const label = useAssigneeLabel()(assignee, itemId);
  const owner = useLists((state) => serverId ? undefined : state.owner);
  const member = useLists((state) => assignee.kind === 'member' ? (serverId ? state.linkedTeams[serverId] : state.teamMembers)?.find((entry) => entry.id === assignee.memberId) : undefined);
  return (
    <Tip label={label}>
      <span role="img" aria-label={label} className="inline-flex shrink-0">
        {assignee.kind === 'owner' ? <OwnerAvatar owner={owner} size={size} />
          : assignee.kind === 'member' ? <MemberAvatar member={member ?? { id: assignee.memberId, name: label }} serverId={serverId} size={size} />
          : <AgentLogo backend={assignee.backendId} size={size} />}
      </span>
    </Tip>
  );
}

export function useAssigneeLabel(): (assignee: WorkItemAssignee, itemId?: string) => string {
  const { t } = useLingui();
  const label = useBackendLabel();
  const members = useLists((state) => state.teamMembers);
  const linkedTeams = useLists((state) => state.linkedTeams);
  return (assignee, itemId) => {
    if (assignee.kind === 'owner') return t({ message: '我', context: 'work-item-assignee' });
    if (assignee.kind === 'agent') return label(assignee.backendId);
    const serverId = serverOfObject(itemId);
    const roster = serverId ? linkedTeams[serverId] : members;
    return roster?.find((member) => member.id === assignee.memberId)?.name ?? t({ message: '成员', context: 'work-item-assignee' });
  };
}

export function WorkItemNumber({ item, className }: { item: Pick<WorkItem, 'id' | 'number'>; className?: string }) {
  const serverId = serverOfObject(item.id);
  const name = useLists((state) => state.servers.find((server) =>
    serverId ? server.id === serverId : server.self && Object.keys(state.linkedStatus).length > 0,
  )?.name);
  const availability = useServerAvailability({ objectId: item.id });
  const label = availability.entryOffline && name ? `${name} · ${availability.label}` : availability.offline ? availability.label : name;
  return <>
    <span className={cn('shrink-0 font-mono text-2xs tabular-nums text-fg-4', className)}>#{item.number}</span>
    {label && <Tip label={label}><span className={cn('max-w-24 truncate text-2xs', availability.offline ? 'text-warning' : 'text-fg-4')}>{label}</span></Tip>}
  </>;
}

/** A section heading inside the page or the panel: text-xs medium, 28 high, a count after it. */
export function SectionHeading({ icon, children, count, className }: { icon?: ReactNode; children: ReactNode; count?: ReactNode; className?: string }) {
  return (
    <h2 className={cn('flex h-7 items-center gap-1.5 px-0.5 text-xs font-medium text-fg-3 [&_svg]:size-3.5', className)}>
      {icon}{children}{count !== undefined && <span className="font-normal tabular-nums text-fg-4">{count}</span>}
    </h2>
  );
}

/** Enter and Space open a row that is a `div` (it holds its own buttons). */
export const activateWorkItem = (open: () => void) => (event: KeyboardEvent<HTMLElement>) => {
  if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
  event.preventDefault();
  open();
};

export function useSubmissionClue(item: WorkItem): string | undefined {
  const { t } = useLingui();
  const submission = item.submission;
  if (item.status !== 'review' || !submission) return undefined;
  const parts: string[] = [];
  const total = submission.criteria.length;
  const count = submission.evidence.files.length;
  if (total) {
    const met = submission.criteria.filter((entry) => entry.met === true).length;
    parts.push(t`标准 ${met}/${total}`);
  }
  if (count) parts.push(t`改动 ${count} 个文件`);
  if (parts.length) return parts.join(' · ');
  const summaryLine = submission.summary.split('\n').map((line) => line.trim()).find(Boolean);
  return summaryLine;
}

/** The check of the latest submission, when there is one: an older submission's is not about what is being reviewed. */
export const currentVerification = (item: WorkItem): WorkItemVerification | undefined =>
  item.verification && item.submission && item.verification.submittedAt === item.submission.at ? item.verification : undefined;

/** 核验's outcome in a word, with whether it argues against the delivery. */
export function useVerificationLabel(): (verification: WorkItemVerification) => { label: string; against: boolean } {
  const { t } = useLingui();
  return (verification) => {
    if (verification.state === 'running') return { label: t`核验中`, against: false };
    if (verification.state === 'failed') return { label: t`核验失败`, against: false };
    if (verification.verdict === 'pass') return { label: t`核验通过`, against: false };
    if (verification.verdict === 'fail') return { label: t`核验不通过`, against: true };
    return { label: t`无法判断`, against: false };
  };
}

export function CommandLine({ command }: { command: WorkItemCommand }) {
  const { t } = useLingui();
  const failed = command.result === 'failed';
  return (
    <div className="flex items-start gap-2 px-1 py-0.5">
      <span className="mt-0.5 grid size-4 shrink-0 place-items-center">
        {command.result === 'ok' ? <IconCheck aria-label={t`成功`} className="size-3.5 text-fg-3" /> : failed ? <IconX aria-label={t`失败`} className="size-3.5 text-danger" /> : <IconMinus aria-label={t`结果未知`} className="size-3.5 text-fg-4" />}
      </span>
      <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg-2 select-text">{command.command}</code>
      {failed && command.exitCode !== undefined && <span className="shrink-0 text-2xs tabular-nums text-danger">{t`退出码 ${command.exitCode}`}</span>}
    </div>
  );
}
