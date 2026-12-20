import { useCallback, useMemo } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { AgentMember, Session } from '@contracts';
import { sessionsOfMember } from '@/lib/project-family';
import { sortSessionsByActivity } from '@/lib/session-order';
import { NO_PAGE } from '../state/navStore';
import { useLists, useNav, useStores } from '../state/stores';

export interface SessionReturnAction {
  label: string;
  onBack: () => void;
}

function sessionTitle(
  target: Session,
  sessionFallback: string,
): string {
  return (target.displayTitle ?? target.title) || sessionFallback;
}

function resolveStructuralParentId(
  session: Session,
  sessions: readonly Session[],
  teamMembers: readonly AgentMember[],
): string | undefined {
  const origin = session.origin;
  if (!origin) return undefined;
  if ((origin.kind === 'call' || origin.kind === 'room' || origin.kind === 'fork' || origin.kind === 'handoff') && origin.sessionId) {
    const parent = sessions.find((item) => item.id === origin.sessionId);
    return parent && !parent.archivedAt && parent.id !== session.id ? parent.id : undefined;
  }
  if (origin.kind === 'assistant') {
    const member = session.agentMemberId
      ? teamMembers.find((item) => item.id === session.agentMemberId)
      : teamMembers.find((item) => !item.archivedAt && item.projectId === session.projectId);
    if (!member) return undefined;
    const latest = sortSessionsByActivity(sessionsOfMember(member, sessions)).find((item) => item.id !== session.id);
    return latest?.id;
  }
  return undefined;
}

/**
 * Resolves where Back should lead from a conversation: first the pushed visit that brought the
 * reader here (via browser history, preserving scroll & pane), falling back to a structural parent
 * (`call`, `fork`, `handoff`, `assistant`) when opened directly.
 */
export function useSessionReturn({
  session,
  paneActive = true,
  siblingSessionId,
  onOpenSession,
}: {
  session: Session;
  paneActive?: boolean;
  /** The conversation currently visible in the adjacent split pane, if any. */
  siblingSessionId?: string;
  onOpenSession?: (id: string, options?: { recordReturn?: boolean }) => void;
}): SessionReturnAction | undefined {
  const { t } = useLingui();
  const stores = useStores();
  const activeVisitReturn = useNav((state) => {
    if (!paneActive) return undefined;
    const { visit } = state;
    if (visit.route.kind !== 'session' || visit.route.sessionId !== session.id) return undefined;
    const target = visit.returnTo;
    if (!target) return undefined;
    if (!target.fromSearch && target.route.kind === 'session' && target.route.sessionId === session.id) return undefined;
    return target;
  });

  // Select primitive strings so unrelated session activity updates never re-render the header.
  const structuralParentId = useLists((state) => resolveStructuralParentId(session, state.sessions, state.teamMembers));

  const sessionFallback = t`上一会话`;
  const memberFallback = t`成员`;
  const newSessionFallback = t`新会话`;

  const resolvedLabel = useLists((state) => {
    if (activeVisitReturn) {
      if (activeVisitReturn.fromSearch) return undefined;
      const { route } = activeVisitReturn;
      if (route.kind === 'session') {
        const source = state.sessions.find((item) => item.id === route.sessionId);
        return source ? sessionTitle(source, sessionFallback) : sessionFallback;
      }
      if (route.kind === 'member') {
        return state.teamMembers.find((item) => item.id === route.memberId)?.name ?? memberFallback;
      }
      if (route.kind === 'project') {
        return state.projects.find((item) => item.id === route.projectId)?.name ?? newSessionFallback;
      }
      return undefined;
    }
    if (!structuralParentId) return undefined;
    const parent = state.sessions.find((item) => item.id === structuralParentId);
    return parent ? sessionTitle(parent, sessionFallback) : undefined;
  });

  const label = (() => {
    if (!activeVisitReturn) return resolvedLabel;
    if (activeVisitReturn.fromSearch) return t`搜索`;
    switch (activeVisitReturn.route.kind) {
      case 'inbox': return t`收件箱`;
      case 'tasks': return t({ message: '任务', context: 'nav-page' });
      case 'marks': return t`收藏`;
      case 'mail': return t`邮箱`;
      case 'code': return t`代码`;
      case 'stats': return t`统计`;
      case 'automations': return t`自动化`;
      case 'council': return t`模型协作`;
      case 'attempts': return t`并行尝试`;
      case 'home': return newSessionFallback;
      case 'extensions': return t`扩展`;
      case 'plugins': return t`插件`;
      case 'settings': return t`设置`;
      case 'design': return t`设计规范`;
      case 'view': return t`视图`;
      default: return resolvedLabel;
    }
  })();

  const openParent = useCallback((id: string) => {
    if (onOpenSession) {
      onOpenSession(id, { recordReturn: false });
      return;
    }
    const target = stores.lists.get().sessions.find((item) => item.id === id);
    if (!target) return;
    void stores.nav.navigate(() => {
      stores.nav.set({ ...stores.nav.resolveSelection(target), ...NO_PAGE });
    }, { history: 'push', recordReturn: false });
  }, [onOpenSession, stores.lists, stores.nav]);

  const returnSessionId = activeVisitReturn
    ? (!activeVisitReturn.fromSearch && activeVisitReturn.route.kind === 'session' ? activeVisitReturn.route.sessionId : undefined)
    : structuralParentId;

  return useMemo<SessionReturnAction | undefined>(() => {
    if (!label || (!activeVisitReturn && !structuralParentId)) return undefined;
    // The session Back would lead to is already open beside this one.
    if (siblingSessionId && returnSessionId === siblingSessionId) return undefined;
    return {
      label,
      onBack: () => {
        if (activeVisitReturn) {
          if (stores.nav.back()) return;
          if (activeVisitReturn.route.kind === 'session') openParent(activeVisitReturn.route.sessionId);
          else if (structuralParentId) openParent(structuralParentId);
          return;
        }
        if (structuralParentId) openParent(structuralParentId);
      },
    };
  }, [label, activeVisitReturn, structuralParentId, siblingSessionId, returnSessionId, openParent, stores.nav]);
}
