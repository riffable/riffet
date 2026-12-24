import { useCallback, useLayoutEffect, useRef } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { LinkedTeamMember, Session } from '@contracts';
import { apiFor } from '@/lib/api';
import { isDescendantWorktree } from '@/lib/project-family';
import { serverOfObject } from '@/lib/server-routing';
import { errorMessage, newId } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useStores } from '../state/stores';

export function useLinkedMember(serverFilter: string, select: (session: Session) => void) {
  const { lists, nav } = useStores();
  const { t } = useLingui();
  const requests = useRef(new Map<string, { id: string; busy: boolean }>());
  const intent = useRef(0);
  useLayoutEffect(() => () => { intent.current++; }, [serverFilter]);
  return useCallback(async (serverId: string, member: LinkedTeamMember, history: Session[] = [], project?: string) => {
    const key = `${serverId}:${member.id}`;
    const existing = history.find(item => item.id === nav.get().memberSessions[key]) ?? history[0];
    if (existing && serverOfObject(existing.id) === serverId) { intent.current++; select(existing); return; }
    const currentLink = lists.captureServer(serverId);
    const target = () => {
      const { projects, linkedTeams } = lists.get();
      const active = linkedTeams[serverId]?.find(item => item.id === member.id);
      if (!active) return;
      const selected = project && projects.find(item => item.id === project && !item.archivedAt);
      if (selected && active.scope.kind === 'project' && active.scope.projectIds?.some(id =>
        id === selected.id || isDescendantWorktree(selected, id, projects))) return selected.id;
      return active.projectId;
    };
    const projectId = target();
    if (!projectId) return;
    const requestKey = `${key}:${projectId}`;
    const request = requests.current.get(requestKey) ?? { id: newId(), busy: false };
    if (request.busy) return;
    const visit = ++intent.current;
    const valid = () => currentLink() && serverOfObject(projectId) === serverId && target() === projectId;
    if (!valid() || lists.get().linkedStatus[serverId] === 'offline' || !lists.get().servers.some(item => item.id === serverId && item.online && item.outbound && item.compatible)) {
      toast.error(t`服务器未连接`);
      return;
    }
    const revision = nav.getNavigationRevision();
    const current = () => visit === intent.current && revision === nav.getNavigationRevision();
    request.busy = true;
    requests.current.set(requestKey, request);
    try {
      const session = await apiFor(serverId).createSession({ kind: 'native', projectId, agentMemberId: member.id, clientSessionId: request.id });
      requests.current.delete(requestKey);
      if (!valid() || session.projectId !== projectId || session.agentMemberId !== member.id || session.id !== request.id) return;
      lists.upsertSession(session, serverId);
      if (current()) select(session);
    } catch (error) {
      if (current() && currentLink()) toast.error(errorMessage(error));
    } finally {
      request.busy = false;
    }
  }, [lists, nav, select, t]);
}
