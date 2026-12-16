import { isDoneUnseen, type AgentMember, type Session } from '@contracts';
import type { ProjectRecord } from './api';
import { isActiveSession, isWaitingSession, sessionActivityAt, sortSessionsByActivity } from './session-order';
import { serverOfObject } from './server-routing';
import { createTitleMatcher } from './title-search';

export interface ProjectGroupSummary {
  waitingCount: number;
  runningCount: number;
  unreadCount: number;
  waitingSince: number;
  activeSince: number;
  latestActivity: number;
}

function instant(value: string | undefined): number {
  const at = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : 0;
}

function compareDesc(a: number, b: number): number {
  return a === b ? 0 : b > a ? 1 : -1;
}

/** Aggregates attention counts and ordering timestamps for one sidebar project group. */
export function summarizeProjectGroup(sessions: readonly Session[], selectedSessionId?: string): ProjectGroupSummary {
  let waitingCount = 0;
  let runningCount = 0;
  let unreadCount = 0;
  let waitingSince = -Infinity;
  let activeSince = -Infinity;
  let latestActivity = -Infinity;
  for (const session of sessions) {
    const activeAt = instant(session.activeSince ?? session.createdAt);
    if (isWaitingSession(session)) {
      waitingCount += 1;
      if (activeAt > waitingSince) waitingSince = activeAt;
      if (activeAt > activeSince) activeSince = activeAt;
    } else if (isActiveSession(session)) {
      runningCount += 1;
      if (activeAt > activeSince) activeSince = activeAt;
    }
    if (session.id !== selectedSessionId && isDoneUnseen(session)) unreadCount += 1;
    const activityAt = instant(sessionActivityAt(session));
    if (activityAt > latestActivity) latestActivity = activityAt;
  }
  return { waitingCount, runningCount, unreadCount, waitingSince, activeSince, latestActivity };
}

function projectGroupTier(project: ProjectRecord, sessionsCount: number, summary: ProjectGroupSummary): number {
  const pinned = Boolean(project.pinnedAt);
  if (pinned) {
    if (summary.waitingCount > 0) return 0;
    if (summary.runningCount > 0) return 1;
    return 2;
  }
  if (summary.waitingCount > 0) return 3;
  if (summary.runningCount > 0) return 4;
  if (sessionsCount > 0) return project.system ? 6 : 5;
  return 7;
}

/**
 * Orders sidebar project groups with pinned projects first, then unpinned groups by attention tier
 * (waiting → running → regular projects with sessions → system projects with sessions → empty).
 * Callers that already computed `summary` can attach it on each group to avoid scanning twice.
 */
export function sortSidebarProjectGroups<T extends { project: ProjectRecord; sessions: Session[]; summary?: ProjectGroupSummary }>(
  groups: readonly T[],
  selectedSessionId?: string,
): T[] {
  return groups
    .map((group, index) => {
      const summary = group.summary ?? summarizeProjectGroup(group.sessions, selectedSessionId);
      return {
        group,
        index,
        tier: projectGroupTier(group.project, group.sessions.length, summary),
        pinnedAt: instant(group.project.pinnedAt),
        updatedAt: instant(group.project.updatedAt),
        createdAt: instant(group.project.createdAt),
        summary,
      };
    })
    .sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      switch (a.tier) {
        case 0:
          return compareDesc(a.summary.waitingSince, b.summary.waitingSince)
            || compareDesc(a.pinnedAt, b.pinnedAt)
            || compareDesc(a.summary.latestActivity, b.summary.latestActivity)
            || compareDesc(a.updatedAt, b.updatedAt)
            || a.index - b.index;
        case 1:
          return compareDesc(a.summary.activeSince, b.summary.activeSince)
            || compareDesc(a.pinnedAt, b.pinnedAt)
            || compareDesc(a.summary.latestActivity, b.summary.latestActivity)
            || compareDesc(a.updatedAt, b.updatedAt)
            || a.index - b.index;
        case 2:
          return compareDesc(a.pinnedAt, b.pinnedAt)
            || compareDesc(a.summary.latestActivity, b.summary.latestActivity)
            || compareDesc(a.updatedAt, b.updatedAt)
            || compareDesc(a.createdAt, b.createdAt)
            || a.index - b.index;
        case 3:
          return compareDesc(a.summary.waitingSince, b.summary.waitingSince)
            || compareDesc(a.summary.latestActivity, b.summary.latestActivity)
            || compareDesc(a.updatedAt, b.updatedAt)
            || a.index - b.index;
        case 4:
          return compareDesc(a.summary.activeSince, b.summary.activeSince)
            || compareDesc(a.summary.latestActivity, b.summary.latestActivity)
            || compareDesc(a.updatedAt, b.updatedAt)
            || a.index - b.index;
        case 5:
        case 6:
          return compareDesc(a.summary.latestActivity, b.summary.latestActivity)
            || compareDesc(a.updatedAt, b.updatedAt)
            || a.index - b.index;
        default:
          return compareDesc(a.updatedAt, b.updatedAt)
            || compareDesc(a.createdAt, b.createdAt)
            || a.index - b.index;
      }
    })
    .map(({ group }) => group);
}

export type SidebarMatcher = (text: string) => number | undefined;

/** Compile once per query so filtering large sidebar lists does not rebuild matchers per row. */
export function createSidebarMatcher(query: string): SidebarMatcher | undefined {
  const needle = query.trim();
  return needle ? createTitleMatcher(needle) : undefined;
}

/** Case-insensitive multi-term filter over a project's name and directory path. */
export function matchesSidebarProject(project: Pick<ProjectRecord, 'name' | 'cwd'>, query: string | SidebarMatcher | undefined): boolean {
  const match = typeof query === 'function' ? query : query ? createSidebarMatcher(query) : undefined;
  if (!match) return true;
  return match(`${project.name} ${project.cwd}`) !== undefined;
}

/** Case-insensitive multi-term filter over a session's title, tags and optional project name. */
export function matchesSidebarSession(session: Pick<Session, 'title' | 'tags'>, query: string | SidebarMatcher | undefined, projectName?: string): boolean {
  const match = typeof query === 'function' ? query : query ? createSidebarMatcher(query) : undefined;
  if (!match) return true;
  const haystack = [session.title, ...(session.tags ?? []), projectName ?? ''].filter(Boolean).join(' ');
  return match(haystack) !== undefined;
}

/** The workbench's own project: quick chats live here, but it is never a directory to pick or list. */
export const isQuickChatProject = (project?: Pick<ProjectRecord, 'system'>): boolean => project?.system === 'quick-chat';

/** Where the 助理's conversations live (docs/ASSISTANT.md): a project of the workbench's own, like quick chat's. */
export const isAssistantProject = (project?: Pick<ProjectRecord, 'system'>): boolean => project?.system === 'assistant';

/** The 助理's one long-running conversation, once it has been started; it may name one since archived or deleted. */
export const mainSessionIdOf = (project?: Pick<ProjectRecord, 'mainSessionId'>): string | undefined => project?.mainSessionId;

/** Checks the project link on the server that owns it. IDs from other servers do not establish ancestry. */
export function isDescendantWorktree(project: ProjectRecord, originId: string, projects: readonly ProjectRecord[]): boolean {
  if (!project.worktree || serverOfObject(project.id) !== serverOfObject(originId)) return false;
  const visited = new Set([project.id]);
  let parentId: string | undefined = project.worktree.originProjectId;
  while (parentId && !visited.has(parentId)) {
    if (serverOfObject(parentId) !== serverOfObject(originId)) return false;
    if (parentId === originId) return true;
    visited.add(parentId);
    parentId = projects.find((parent) => parent.id === parentId)?.worktree?.originProjectId;
  }
  return false;
}

/** Finds the checkout whose Git status describes an absolute path named by another checkout. */
export function descendantWorktreeFile(projectId: string, path: string, projects: readonly ProjectRecord[]): { projectId: string; path: string } | undefined {
  if (!path.startsWith('/') || path.split('/').includes('..')) return undefined;
  const file = `/${path.split('/').filter((part) => part && part !== '.').join('/')}`;
  let match: { projectId: string; path: string } | undefined;
  for (const project of projects) {
    const root = project.cwd.replace(/\/+$/, '');
    if (!file.startsWith(`${root}/`) || !isDescendantWorktree(project, projectId, projects)) continue;
    const relative = file.slice(root.length + 1);
    if (relative && (!match || relative.length < match.path.length)) match = { projectId: project.id, path: relative };
  }
  return match;
}

/** Whether a session belongs to a team member's interactive conversation list (excluding archived sessions and background runs). */
export function isMemberSession(member: AgentMember, item: Session): boolean {
  return !item.archivedAt
    && item.origin?.kind !== 'assistant'
    && item.origin?.kind !== 'council'
    && item.origin?.kind !== 'discussion'
    && item.origin?.kind !== 'room'
    && (
      item.agentMemberId === member.id
      || (member.scope.kind !== 'project' && !item.agentMemberId && item.origin?.kind !== 'call' && item.projectId === member.projectId)
    );
}

/** Interactive conversations belonging to a team member (mirrors server `team.listSessions`, excluding background runs). */
export function sessionsOfMember(member: AgentMember, sessions: readonly Session[]): Session[] {
  return sessions.filter((item) => isMemberSession(member, item));
}

/**
 * Picks the conversation to show when opening a team member: the last opened interactive session
 * if still active, otherwise the mode default (`mainSessionId` for `continuous`, latest for `fresh`).
 */
export function resolveMemberLandingSession(
  member: AgentMember,
  sessions: readonly Session[],
  options?: { rememberedSessionId?: string; fallbackMainSessionId?: string },
): Session | undefined {
  const owned = sessionsOfMember(member, sessions);
  if (options?.rememberedSessionId) {
    const remembered = owned.find((item) => item.id === options.rememberedSessionId);
    if (remembered) return remembered;
  }
  if (member.sessionMode === 'continuous') {
    const mainId = member.mainSessionId ?? options?.fallbackMainSessionId;
    if (!mainId) return undefined;
    return owned.find((item) => item.id === mainId)
      ?? sessions.find((item) => item.id === mainId && !item.archivedAt);
  }
  return sortSessionsByActivity(owned)[0];
}

/** Everything a project picker, directory list or project group may show. */
export const regularProjects = (projects: readonly ProjectRecord[]): ProjectRecord[] => projects.filter((project) => !project.system);

/** Directory recency includes local visits and conversation activity, never metadata edits or pins. */
export function sortProjectsByRecentUse(projects: readonly ProjectRecord[], sessions: readonly Session[], visits: Readonly<Record<string, number>>): ProjectRecord[] {
  const activity = new Map(projects.map((project) => [project.id, Math.max(visits[project.id] ?? 0, Date.parse(project.createdAt) || 0)]));
  for (const session of sessions) {
    const previous = activity.get(session.projectId);
    if (previous !== undefined) activity.set(session.projectId, Math.max(previous, Date.parse(sessionActivityAt(session)) || 0));
  }
  return [...projects].sort((a, b) => activity.get(b.id)! - activity.get(a.id)!);
}

/** Keep each checkout's execution identity while listing its conversations under the original project. */
export function sidebarProjectMap(projects: readonly ProjectRecord[], showArchived: boolean, projectlessName = '', modelChatName = ''): Map<string, ProjectRecord> {
  const byId = new Map(projects.map((project) => [project.id, project]));
  const result = new Map<string, ProjectRecord>();
  const managed = projects.find((project) => project.system === 'task-workspace' && (showArchived || !project.archivedAt));
  const projectless = managed && { ...managed, id: 'riffet:projectless', name: projectlessName, cwd: '', archivedAt: undefined };
  for (const project of projects) {
    if (project.system === 'quick-chat') {
      if (showArchived || !project.archivedAt) result.set(project.id, modelChatName ? { ...project, name: modelChatName } : project);
      continue;
    }
    if (project.system === 'assistant') { result.set(project.id, project); continue; }
    if (project.system === 'task-workspace') {
      if (projectless && (showArchived || !project.archivedAt)) result.set(project.id, projectless);
      continue;
    }
    let current = project;
    const visited = new Set<string>();
    let hidden = false;
    while (true) {
      if (!showArchived && current.archivedAt) { hidden = true; break; }
      visited.add(current.id);
      const origin = current.worktree && byId.get(current.worktree.originProjectId);
      if (!origin) break;
      // Malformed peer data must not make the checkout inaccessible or loop forever.
      if (visited.has(origin.id)) { current = project; break; }
      current = origin;
    }
    if (!hidden) result.set(project.id, current);
  }
  return result;
}

export interface DirectoryProjectGroup {
  /** Top-level directory row (a root project, or an orphan worktree whose origin is archived/missing). */
  project: ProjectRecord;
  /** Active worktrees cut from `project` (including nested descendants), preserving caller order. */
  worktrees: ProjectRecord[];
}

/**
 * Groups active worktrees under their root project for directory pickers so worktrees do not flood
 * the top-level list. Caller order (e.g. recent use) is preserved: a root project floats to the
 * earliest position held by itself or any of its worktrees, and orphan worktrees remain top-level.
 */
export function groupDirectoryProjects(projects: readonly ProjectRecord[]): DirectoryProjectGroup[] {
  const active = projects.filter((project) => !project.archivedAt);
  const byId = new Map(active.map((project) => [project.id, project]));
  const rootOf = (project: ProjectRecord): ProjectRecord => {
    let current = project;
    const visited = new Set<string>([current.id]);
    const server = serverOfObject(project.id);
    while (current.worktree) {
      const parent = byId.get(current.worktree.originProjectId);
      if (!parent || serverOfObject(parent.id) !== server || visited.has(parent.id)) break;
      visited.add(parent.id);
      current = parent;
    }
    return current;
  };

  const groups = new Map<string, DirectoryProjectGroup>();
  for (const project of active) {
    const root = rootOf(project);
    let group = groups.get(root.id);
    if (!group) {
      group = { project: root, worktrees: [] };
      groups.set(root.id, group);
    }
    if (project.id !== root.id) group.worktrees.push(project);
  }
  return [...groups.values()];
}
