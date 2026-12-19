import { useCallback, useMemo, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconArrowRightLeft, IconGitBranch } from '@/components/icons';
import type { Session } from '@contracts';
import type { ProjectRecord } from '@/lib/api';
import { isDescendantWorktree, sessionsOfMember } from '@/lib/project-family';
import { sortSessionsByActivity } from '@/lib/session-order';
import { sessionBackend, useBackendLabel } from '@/lib/backends';
import type { CallSenderInfo } from '../session/Timeline';
import { useLists } from '../state/stores';

/**
 * Who this conversation is with: where it came from (a fork, a hand-off, a background task) as its
 * first line, where it went as its last, and who sent each delegated call.
 */
export function useSessionLineage({ session, findSession, referenceProjects, onOpenSession }: {
  session: Session;
  findSession?: ((id: string) => Session | undefined) | undefined;
  referenceProjects?: ProjectRecord[] | undefined;
  onOpenSession?: ((id: string, options?: { recordReturn?: boolean }) => void) | undefined;
}): { callSender: CallSenderInfo | undefined; resolveCallSender: (callId: string, agentName: string) => CallSenderInfo; lineage: ReactNode; handedOff: ReactNode } {
  const { t } = useLingui();
  const labelOf = useBackendLabel();
  const teamMembers = useLists((state) => state.teamMembers);
  const allSessions = useLists((state) => state.sessions);
  // Where this conversation came from reads as its first line, the way a branched chat names its
  // parent, and where it went as its last line: both are part of the transcript, not fixed bars,
  // since a handed-off conversation can still be continued here.
  const parentId = session.origin?.kind === 'fork' || session.origin?.kind === 'handoff' || session.origin?.kind === 'call' || session.origin?.kind === 'room' ? session.origin.sessionId : undefined;
  const parent = parentId ? findSession?.(parentId) : undefined;
  const parentMember = parent
    ? (parent.agentMemberId
      ? teamMembers.find((item) => item.id === parent.agentMemberId)
      : teamMembers.find((item) => item.scope.kind !== 'project' && item.projectId === parent.projectId))
    : undefined;
  const parentAgentLabel = parentMember ? parentMember.name : parent ? labelOf(sessionBackend(parent)) : t`其他 Agent`;
  const callSender = useMemo<CallSenderInfo | undefined>(() => {
    if (session.origin?.kind !== 'call') return undefined;
    if (parentMember) {
      return { kind: 'member', name: parentMember.name, member: parentMember, ...(parent ? { sessionId: parent.id } : {}) };
    }
    return {
      kind: 'agent',
      name: parent ? (parent.displayTitle ?? parent.title ?? labelOf(sessionBackend(parent))) : t`其他 Agent`,
      ...(parent ? { backendId: sessionBackend(parent), sessionId: parent.id } : {}),
    };
  }, [session.origin?.kind, parentMember, parent, labelOf, t]);
  const resolveCallSender = useCallback((callId: string, agentName: string): CallSenderInfo => {
    const called = findSession?.(callId);
    const checkout = called?.origin?.kind === 'call' && called.origin.sessionId === session.id
      ? referenceProjects?.find((project) => project.id === called.projectId) : undefined;
    const origin = checkout?.worktree && referenceProjects
      && (checkout.id === session.projectId || isDescendantWorktree(checkout, session.projectId, referenceProjects))
      ? { worktreeRoot: checkout.cwd } : {};
    const member = called?.agentMemberId
      ? teamMembers.find((item) => item.id === called.agentMemberId)
      : teamMembers.find((item) => item.name === agentName);
    if (member) {
      return { kind: 'member', name: member.name, member, sessionId: callId, ...origin };
    }
    return {
      kind: 'agent',
      name: agentName || (called ? (called.displayTitle ?? called.title ?? labelOf(sessionBackend(called))) : t`其他 Agent`),
      ...(called ? { backendId: sessionBackend(called) } : {}),
      sessionId: callId,
      ...origin,
    };
  }, [findSession, referenceProjects, session.id, session.projectId, teamMembers, labelOf, t]);
  // Call sessions already attribute each message bubble to the calling member/Agent (`callSender`),
  // so only fork and handoff sessions need a top lineage banner.
  const runOwnerMember = session.origin?.kind === 'assistant'
    ? (session.agentMemberId
      ? teamMembers.find((item) => item.id === session.agentMemberId)
      : teamMembers.find((item) => !item.archivedAt && item.projectId === session.projectId))
    : undefined;
  const runOwnerMainId = runOwnerMember
    ? sortSessionsByActivity(sessionsOfMember(runOwnerMember, allSessions)).find((item) => item.id !== session.id)?.id
    : undefined;
  const lineage = parentId && session.origin?.kind !== 'call' ? (
    <div className="mb-6 flex items-center justify-center gap-1.5 text-xs text-fg-3">
      {session.origin?.kind === 'fork' ? <IconGitBranch className="size-3.5" /> : <IconArrowRightLeft className="size-3.5" />}
      <span>{session.origin?.kind === 'fork' ? <Trans>来源会话</Trans> : session.origin?.kind === 'room' ? <Trans>参与会话</Trans> : <Trans>由 {parentAgentLabel} 交接自</Trans>}</span>
      {parent && onOpenSession
        ? <button type="button" className="max-w-64 truncate rounded px-0.5 text-fg-2 underline-offset-2 hover:text-fg hover:underline" onClick={() => onOpenSession(parent.id)}>{parent.title}</button>
        : <span className="text-fg-4"><Trans>已删除的会话</Trans></span>}
    </div>
  ) : session.origin?.kind === 'assistant' && runOwnerMainId && onOpenSession ? (
    <div className="mb-6 flex items-center justify-center gap-1.5 text-xs text-fg-3">
      <span><Trans>后台任务</Trans></span>
      <span>·</span>
      <button type="button" className="max-w-64 truncate rounded px-0.5 text-fg-2 underline-offset-2 hover:text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus" onClick={() => onOpenSession(runOwnerMainId)}>
        <Trans>返回 {runOwnerMember?.name}</Trans>
      </button>
    </div>
  ) : undefined;
  const successor = session.handedOffTo ? findSession?.(session.handedOffTo) : undefined;
  const successorAgentLabel = successor ? labelOf(sessionBackend(successor)) : t`其他 Agent`;
  const handedOff = session.handedOffTo ? (
    <div className="mt-6 flex items-center justify-center gap-1.5 text-xs text-fg-3">
      <IconArrowRightLeft className="size-3.5" />
      <span><Trans>已交接给 {successorAgentLabel}，在新会话中继续。</Trans></span>
      {successor && onOpenSession && <button type="button" className="rounded px-0.5 text-fg-2 underline-offset-2 hover:text-fg hover:underline" onClick={() => onOpenSession(successor.id)}><Trans>打开</Trans></button>}
    </div>
  ) : null;
  return { callSender, resolveCallSender, lineage, handedOff };
}
