import { useMemo, useState } from 'react';
import { isDoneUnseen, isUnlistedPluginSession, type Session } from '@contracts';
import type { ProjectRecord } from '@/lib/api';
import { isAssistantProject, sidebarProjectMap } from '@/lib/project-family';
import { isActiveSession } from '@/lib/session-order';
import { serverOfObject } from '@/lib/server-routing';
import { readStored, writeStored } from '@/lib/utils';
import { useLists } from './state/stores';

const SERVER_FILTER_KEY = 'riffet.sidebarServerFilter';

export function inSidebarServerScope(session: Session, serverFilter: string, selfServerId?: string): boolean {
  if (serverFilter === 'all') return true;
  const owner = serverOfObject(session.id) ?? serverOfObject(session.projectId);
  if (serverFilter === 'local') return !owner;
  if (serverFilter === 'relevant') return !owner || (selfServerId !== undefined && session.origin?.kind === 'link' && session.origin.serverId === selfServerId);
  return owner === serverFilter;
}

interface Filters {
  serverFilter: string;
  selfServerId?: string;
  selectedSessionId: string;
  showArchived: boolean;
  filterTag: string;
  unreadOnly: boolean;
  activeOnly?: boolean;
}

/** Whether an `agent_call` session currently depends on `listed` to appear in the main sidebar list. */
export function canToggleCallListed(
  session: Session | undefined,
  sessions: readonly Session[],
  projects: readonly ProjectRecord[],
): boolean {
  if (!session || session.archivedAt || session.pinnedAt || session.agentMemberId) return false;
  const origin = session.origin;
  if (origin?.kind !== 'call') return false;
  const caller = origin.sessionId ? sessions.find(item => item.id === origin.sessionId) : undefined;
  if (!origin.groupId && (!caller || caller.archivedAt)) return false;
  if (caller && (caller.agentMemberId || projects.some(project => project.id === caller.projectId && isAssistantProject(project)))) return false;
  return !projects.some((project) => project.id === session.projectId && isAssistantProject(project));
}

/** The timeline and project groups show these same rows. Count unread before either layout folds its rows. */
export function selectSidebarSessions(sessions: readonly Session[], visibleProjects: ReadonlyMap<string, ProjectRecord>, filters: Filters, assistantProjectIds?: ReadonlySet<string>) {
  const sessionsById = new Map(sessions.map((session) => [session.id, session]));
  const rows: Session[] = [];
  const tags = new Set<string>();
  let unreadCount = 0;
  for (const session of sessions) {
    if (!visibleProjects.has(session.projectId)) continue;
    // Standing team member conversations live under the 团队 section, like the 个人助理's (docs/TEAM.md).
    if (session.agentMemberId || isUnlistedPluginSession(session)) continue;
    const origin = session.origin;
    if (origin?.workflowEditorId || origin?.kind === 'assistant' || origin?.kind === 'council' || origin?.kind === 'discussion' || origin?.kind === 'room') continue;
    const selected = session.id === filters.selectedSessionId;
    if (origin?.kind === 'call') {
      const caller = origin.sessionId ? sessionsById.get(origin.sessionId) : undefined;
      if (caller && (caller.agentMemberId || assistantProjectIds?.has(caller.projectId))) continue;
      // Flows can start without a caller. Their step stays reachable from the run after leaving the workspace.
      if (!session.listed && !session.pinnedAt && (origin.groupId ? !selected : caller && !caller.archivedAt)) continue;
    }
    const inScope = inSidebarServerScope(session, filters.serverFilter, filters.selfServerId);
    // Only the default mixed list makes an exception for the open conversation.
    if (!inScope && !(selected && filters.serverFilter === 'relevant')) continue;
    if (!session.archivedAt) {
      for (const tag of session.tags ?? []) tags.add(tag);
    }
    if ((!filters.showArchived && session.archivedAt) || (filters.filterTag && !session.tags?.includes(filters.filterTag))) continue;
    const unread = isDoneUnseen(session);
    if (inScope && unread) unreadCount++;
    if (filters.activeOnly && !selected && !isActiveSession(session)) continue;
    if (filters.unreadOnly && !selected && !unread) continue;
    rows.push(session);
  }
  return { rows, tags: [...tags].sort(), unreadCount };
}

export function useSidebarSessions(projects: readonly ProjectRecord[], sessions: readonly Session[], selectedSessionId: string, projectlessName: string, modelChatName = '') {
  const [showArchived, setShowArchived] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [activeOnly, setActiveOnly] = useState(false);
  const [filterTag, setFilterTag] = useState('');
  const [storedFilter, setStoredFilter] = useState(() => readStored(SERVER_FILTER_KEY) || 'relevant');
  const servers = useLists((state) => state.servers);
  const selfServerId = servers.find((item) => item.self)?.id;
  const peerServers = useMemo(() => servers.filter((item) => !item.self && item.outbound && item.compatible), [servers]);
  const serverFilter = peerServers.length > 0 && (storedFilter === 'all' || storedFilter === 'local' || peerServers.some((item) => item.id === storedFilter))
    ? storedFilter : 'relevant';
  const includesEntry = serverFilter === 'all' || serverFilter === 'local' || serverFilter === 'relevant';
  const setServerFilter = (value: string) => {
    writeStored(SERVER_FILTER_KEY, value === 'relevant' ? undefined : value);
    setStoredFilter(value);
  };
  const assistantProjectIds = useMemo(() => new Set(projects.filter(isAssistantProject).map((project) => project.id)), [projects]);
  const visibleProjects = useMemo(() => sidebarProjectMap(projects.filter((project) => !assistantProjectIds.has(project.id)), showArchived, projectlessName, modelChatName), [projects, assistantProjectIds, showArchived, projectlessName, modelChatName]);
  const result = useMemo(() => selectSidebarSessions(sessions, visibleProjects, {
    selectedSessionId, serverFilter, selfServerId, showArchived, filterTag, unreadOnly, activeOnly,
  }, assistantProjectIds), [sessions, visibleProjects, selectedSessionId, serverFilter, selfServerId, showArchived, filterTag, unreadOnly, activeOnly, assistantProjectIds]);
  return { ...result, includesEntry, visibleProjects, peerServers, selfServerId, serverFilter, setServerFilter, showArchived, setShowArchived, filterTag, setFilterTag, unreadOnly, setUnreadOnly, activeOnly, setActiveOnly };
}
