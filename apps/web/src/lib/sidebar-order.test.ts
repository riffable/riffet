import { describe, expect, it } from 'vitest';
import type { Session } from '@contracts';
import { canToggleCallListed, selectSidebarSessions } from '@/app/useSidebarSessions';
import type { ProjectRecord } from './api';
import {
  groupDirectoryProjects,
  matchesSidebarProject,
  matchesSidebarSession,
  sidebarProjectMap,
  sortSidebarProjectGroups,
  summarizeProjectGroup,
} from './project-family';
import { isWaitingSession, sortSessionsByActivity } from './session-order';
import { forgetServer, locate } from './server-routing';

const T0 = '2026-11-30T08:00:00.000Z';
const T1 = '2026-11-30T08:01:00.000Z';
const T2 = '2026-11-30T08:02:00.000Z';
const T3 = '2026-11-30T08:03:00.000Z';
const T4 = '2026-11-30T08:04:00.000Z';
const T5 = '2026-11-30T08:05:00.000Z';

function makeProject(overrides: Partial<ProjectRecord> & { id: string }): ProjectRecord {
  return {
    name: overrides.id,
    cwd: `/workspace/${overrides.id}`,
    createdAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

function makeSession(overrides: Partial<Session> & { id: string }): Session {
  return {
    projectId: 'p1',
    kind: 'native',
    title: overrides.id,
    tags: [],
    mode: 'agent',
    state: 'idle',
    createdAt: T0,
    lastActivityAt: T0,
    seenActivityAt: T0,
    updatedAt: T0,
    ...overrides,
  };
}

describe('sortSessionsByActivity', () => {
  it('orders pinned first, then waiting ahead of running/starting, without jitter from streaming activity', () => {
    const pinnedIdle = makeSession({ id: 'pinned-idle', pinnedAt: T1, lastActivityAt: T0 });
    const waitingOlder = makeSession({ id: 'waiting-older', state: 'waiting', activeSince: T1, lastActivityAt: T1 });
    const waitingNewer = makeSession({ id: 'waiting-newer', state: 'waiting', activeSince: T2, lastActivityAt: T1 });
    const runningOlderStartNewerOutput = makeSession({ id: 'running-old', state: 'running', activeSince: T1, lastActivityAt: T5 });
    const runningNewerStartOlderOutput = makeSession({ id: 'running-new', state: 'running', activeSince: T4, lastActivityAt: T2 });
    const starting = makeSession({ id: 'starting', state: 'starting', activeSince: T3, lastActivityAt: T5 });
    const idleRecent = makeSession({ id: 'idle-recent', state: 'idle', lastActivityAt: T5 });

    expect(isWaitingSession(waitingOlder)).toBe(true);
    expect(isWaitingSession(runningNewerStartOlderOutput)).toBe(false);

    const ordered = sortSessionsByActivity([
      idleRecent,
      runningOlderStartNewerOutput,
      starting,
      waitingOlder,
      runningNewerStartOlderOutput,
      pinnedIdle,
      waitingNewer,
    ]);

    expect(ordered.map((session) => session.id)).toEqual([
      'pinned-idle',
      'waiting-newer',
      'waiting-older',
      'running-new',
      'starting',
      'running-old',
      'idle-recent',
    ]);
  });
});

describe('summarizeProjectGroup', () => {
  it('aggregates waiting, running and unread counts while excluding the selected session from unread', () => {
    const sessions: Session[] = [
      makeSession({ id: 'w1', state: 'waiting', activeSince: T2, lastActivityAt: T2 }),
      makeSession({ id: 'r1', state: 'running', activeSince: T3, lastActivityAt: T3 }),
      makeSession({ id: 's1', state: 'starting', activeSince: T1, lastActivityAt: T1 }),
      makeSession({ id: 'c1', state: 'cancelling', activeSince: T4, lastActivityAt: T4 }),
      makeSession({ id: 'u-selected', state: 'idle', lastActivityAt: T5, seenActivityAt: T0 }),
      makeSession({ id: 'u-other', state: 'idle', lastActivityAt: T3, seenActivityAt: T0 }),
      makeSession({ id: 'read', state: 'idle', lastActivityAt: T2, seenActivityAt: T2 }),
    ];

    const summary = summarizeProjectGroup(sessions, 'u-selected');
    expect(summary).toEqual({
      waitingCount: 1,
      runningCount: 3,
      unreadCount: 1,
      waitingSince: Date.parse(T2),
      activeSince: Date.parse(T4),
      latestActivity: Date.parse(T5),
    });

    const empty = summarizeProjectGroup([]);
    expect(empty).toEqual({
      waitingCount: 0,
      runningCount: 0,
      unreadCount: 0,
      waitingSince: -Infinity,
      activeSince: -Infinity,
      latestActivity: -Infinity,
    });
  });
});

describe('sortSidebarProjectGroups', () => {
  it('places pinned projects first and orders unpinned projects by attention tier, regular vs system, then empty', () => {
    const pinnedIdleOld = makeProject({ id: 'pinned-idle-old', pinnedAt: T1 });
    const pinnedIdleNew = makeProject({ id: 'pinned-idle-new', pinnedAt: T3 });
    const pinnedRunning = makeProject({ id: 'pinned-running', pinnedAt: T0 });
    const pinnedWaiting = makeProject({ id: 'pinned-waiting', pinnedAt: T0 });

    const unpinnedWaitingSys = makeProject({ id: 'sys-waiting', system: 'task-workspace' });
    const unpinnedWaitingReg = makeProject({ id: 'reg-waiting' });
    const unpinnedRunningSys = makeProject({ id: 'sys-running', system: 'quick-chat' });
    const unpinnedRunningReg = makeProject({ id: 'reg-running' });
    const regActiveNew = makeProject({ id: 'reg-idle-new' });
    const regActiveOld = makeProject({ id: 'reg-idle-old' });
    const sysIdle = makeProject({ id: 'sys-idle', system: 'quick-chat' });
    const emptyNew = makeProject({ id: 'empty-new', updatedAt: T4, createdAt: T0 });
    const emptyOld = makeProject({ id: 'empty-old', updatedAt: T1, createdAt: T1 });

    const groups = [
      { project: emptyOld, sessions: [] },
      { project: sysIdle, sessions: [makeSession({ id: 's-sys-idle', projectId: sysIdle.id, lastActivityAt: T5 })] },
      { project: regActiveOld, sessions: [makeSession({ id: 's-reg-old', projectId: regActiveOld.id, lastActivityAt: T2 })] },
      { project: unpinnedRunningReg, sessions: [makeSession({ id: 's-run-reg', projectId: unpinnedRunningReg.id, state: 'running', activeSince: T2 })] },
      { project: unpinnedWaitingReg, sessions: [makeSession({ id: 's-wait-reg', projectId: unpinnedWaitingReg.id, state: 'waiting', activeSince: T1 })] },
      { project: pinnedIdleOld, sessions: [makeSession({ id: 's-pin-old', projectId: pinnedIdleOld.id, lastActivityAt: T5 })] },
      { project: emptyNew, sessions: [] },
      { project: unpinnedRunningSys, sessions: [makeSession({ id: 's-run-sys', projectId: unpinnedRunningSys.id, state: 'starting', activeSince: T4 })] },
      { project: pinnedRunning, sessions: [makeSession({ id: 's-pin-run', projectId: pinnedRunning.id, state: 'running', activeSince: T2 })] },
      { project: regActiveNew, sessions: [makeSession({ id: 's-reg-new', projectId: regActiveNew.id, lastActivityAt: T4 })] },
      { project: unpinnedWaitingSys, sessions: [makeSession({ id: 's-wait-sys', projectId: unpinnedWaitingSys.id, state: 'waiting', activeSince: T3 })] },
      { project: pinnedIdleNew, sessions: [] },
      { project: pinnedWaiting, sessions: [makeSession({ id: 's-pin-wait', projectId: pinnedWaiting.id, state: 'waiting', activeSince: T1 })] },
    ];

    const sorted = sortSidebarProjectGroups(groups);
    expect(sorted.map((entry) => entry.project.id)).toEqual([
      'pinned-waiting',
      'pinned-running',
      'pinned-idle-new',
      'pinned-idle-old',
      'sys-waiting',
      'reg-waiting',
      'sys-running',
      'reg-running',
      'reg-idle-new',
      'reg-idle-old',
      'sys-idle',
      'empty-new',
      'empty-old',
    ]);
  });

  it('breaks ties between two pinned waiting projects by pinnedAt rather than running sessions', () => {
    const olderPinWithRunning = makeProject({ id: 'older-pin', pinnedAt: T1 });
    const newerPinWaitingOnly = makeProject({ id: 'newer-pin', pinnedAt: T4 });
    const sorted = sortSidebarProjectGroups([
      {
        project: olderPinWithRunning,
        sessions: [
          makeSession({ id: 'w1', projectId: olderPinWithRunning.id, state: 'waiting', activeSince: T2 }),
          makeSession({ id: 'r1', projectId: olderPinWithRunning.id, state: 'running', activeSince: T5 }),
        ],
      },
      {
        project: newerPinWaitingOnly,
        sessions: [
          makeSession({ id: 'w2', projectId: newerPinWaitingOnly.id, state: 'waiting', activeSince: T2 }),
        ],
      },
    ]);
    expect(sorted.map((entry) => entry.project.id)).toEqual(['newer-pin', 'older-pin']);
  });
});

describe('sidebar local filter matchers', () => {
  it('matches projects by name and cwd across case and languages', () => {
    const project = makeProject({ id: 'p1', name: 'Riffet 工作台', cwd: '/Users/dev/Code/Riffet-App' });
    expect(matchesSidebarProject(project, '')).toBe(true);
    expect(matchesSidebarProject(project, '   ')).toBe(true);
    expect(matchesSidebarProject(project, 'riffet')).toBe(true);
    expect(matchesSidebarProject(project, '工作台')).toBe(true);
    expect(matchesSidebarProject(project, 'code riffet')).toBe(true);
    expect(matchesSidebarProject(project, '/users/dev/code')).toBe(true);
    expect(matchesSidebarProject(project, 'unrelated')).toBe(false);
  });

  it('matches sessions by title, tags and optional project name', () => {
    const session = makeSession({ id: 's1', title: '修复侧栏排序 Bug', tags: ['sidebar', '前端'] });
    expect(matchesSidebarSession(session, 'BUG')).toBe(true);
    expect(matchesSidebarSession(session, '侧栏 排序')).toBe(true);
    expect(matchesSidebarSession(session, '前端')).toBe(true);
    expect(matchesSidebarSession(session, 'SIDEBAR bug')).toBe(true);
    expect(matchesSidebarSession(session, 'MyRepo bug', 'MyRepo')).toBe(true);
    expect(matchesSidebarSession(session, 'MyRepo')).toBe(false);
  });
});

describe('selectSidebarSessions activeOnly and unreadCount isolation', () => {
  it.each([
    { projectId: 'p1', agentMemberId: 'member' },
    { projectId: 'assistant' },
  ])('hides member calls from rows, tags and unread counts (caller in $projectId)', (callerFields) => {
    const project = makeProject({ id: 'p1' });
    const assistantProject = makeProject({ id: 'assistant', system: 'assistant' });
    const visibleProjects = sidebarProjectMap([project], false);
    const assistantProjectIds = new Set([assistantProject.id]);
    const caller = makeSession({ id: 'caller', ...callerFields });
    const call = makeSession({
      id: 'call', origin: { kind: 'call', sessionId: caller.id }, tags: ['member-call'], lastActivityAt: T1,
    });
    const ordinary = makeSession({ id: 'ordinary', tags: ['ordinary'], lastActivityAt: T1 });
    const base = { serverFilter: 'all', selectedSessionId: '', showArchived: false, filterTag: '', unreadOnly: false };
    const expected = { rows: [ordinary], tags: ['ordinary'], unreadCount: 1 };

    expect(selectSidebarSessions([caller, call, ordinary], visibleProjects, { ...base, selectedSessionId: call.id }, assistantProjectIds)).toEqual(expected);
    expect(selectSidebarSessions([{ ...caller, archivedAt: T2 }, call, ordinary], visibleProjects, base, assistantProjectIds)).toEqual(expected);
  });

  it.each([undefined, 'caller'])('lists a Flow step only while selected or explicitly kept (caller %s)', sessionId => {
    const project = makeProject({ id: 'p1' });
    const projects = sidebarProjectMap([project], false);
    const step = makeSession({ id: 'step', origin: { kind: 'call', groupId: 'run', sessionId } });
    const caller = makeSession({ id: 'caller' });
    const rows = (item: Session, selectedSessionId: string) => selectSidebarSessions([caller, item], projects,
      { serverFilter: 'all', selectedSessionId, showArchived: false, filterTag: '', unreadOnly: false }).rows;
    expect(rows(step, '')).toEqual([caller]);
    expect(rows(step, step.id)).toEqual([caller, step]);
    expect(rows(step, caller.id)).toEqual([caller]);
    expect(canToggleCallListed(step, [caller, step], [project])).toBe(true);
    expect(rows({ ...step, listed: true }, caller.id)).toHaveLength(2);
    expect(rows({ ...step, pinnedAt: T1 }, caller.id)).toHaveLength(2);
  });

  it('hides an ordinary call while its caller is live unless listed or pinned, and lists it when its caller is archived', () => {
    const project = makeProject({ id: 'p1' });
    const projects = sidebarProjectMap([project], false);
    const caller = makeSession({ id: 'caller' });
    const call = makeSession({ id: 'call', origin: { kind: 'call', sessionId: caller.id } });
    const listedCall = makeSession({ id: 'listed-call', origin: { kind: 'call', sessionId: caller.id }, listed: true });
    const pinnedCall = makeSession({ id: 'pinned-call', origin: { kind: 'call', sessionId: caller.id }, pinnedAt: T1 });
    const filters = { serverFilter: 'all', selectedSessionId: '', showArchived: false, filterTag: '', unreadOnly: false };

    // Selecting an unlisted call never bubbles it into the sidebar.
    expect(selectSidebarSessions([caller, call], projects, filters).rows).toEqual([caller]);
    expect(selectSidebarSessions([caller, call], projects, { ...filters, selectedSessionId: call.id }).rows).toEqual([caller]);
    // Explicitly listed or pinned calls remain stably listed regardless of selection.
    expect(selectSidebarSessions([caller, call, listedCall, pinnedCall], projects, filters).rows).toEqual([caller, listedCall, pinnedCall]);
    // Once the caller is archived, the call becomes listed on its own.
    expect(selectSidebarSessions([{ ...caller, archivedAt: T2 }, call], projects, filters).rows).toEqual([call]);

    expect(canToggleCallListed(call, [caller, call], [project])).toBe(true);
    expect(canToggleCallListed(listedCall, [caller, listedCall], [project])).toBe(true);
    expect(canToggleCallListed(pinnedCall, [caller, pinnedCall], [project])).toBe(false);
    expect(canToggleCallListed(call, [{ ...caller, archivedAt: T2 }, call], [project])).toBe(false);
    expect(canToggleCallListed(caller, [caller, call], [project])).toBe(false);
  });

  it('filters to active sessions while keeping the selected session visible and unreadCount unaffected', () => {
    const project = makeProject({ id: 'p1' });
    const visibleProjects = sidebarProjectMap([project], false);
    const active = makeSession({ id: 'active', projectId: 'p1', state: 'running', lastActivityAt: T2, seenActivityAt: T2 });
    const waiting = makeSession({ id: 'waiting', projectId: 'p1', state: 'waiting', lastActivityAt: T2, seenActivityAt: T2 });
    const unreadIdle = makeSession({ id: 'unread-idle', projectId: 'p1', state: 'idle', lastActivityAt: T3, seenActivityAt: T0 });
    const selectedIdle = makeSession({ id: 'selected-idle', projectId: 'p1', state: 'idle', lastActivityAt: T1, seenActivityAt: T1 });
    const sessions = [active, waiting, unreadIdle, selectedIdle];
    const base = {
      serverFilter: 'relevant',
      selfServerId: 'local',
      selectedSessionId: selectedIdle.id,
      showArchived: false,
      filterTag: '',
      unreadOnly: false,
    };

    const onlyActive = selectSidebarSessions(sessions, visibleProjects, { ...base, activeOnly: true });
    expect(onlyActive.rows.map((session) => session.id)).toEqual(['active', 'waiting', 'selected-idle']);
    expect(onlyActive.unreadCount).toBe(1);

    const both = selectSidebarSessions(sessions, visibleProjects, { ...base, activeOnly: true, unreadOnly: true });
    expect(both.rows.map((session) => session.id)).toEqual(['selected-idle']);
    expect(both.unreadCount).toBe(1);
  });
});

describe('groupDirectoryProjects', () => {
  it('folds worktrees (including nested ones) under their root project, floats the root to its newest worktree, and keeps orphans/cross-server rows separate', () => {
    const wtNewest = makeProject({ id: 'wt-new', name: 'riffet · new', worktree: { originProjectId: 'root-a', branch: 'riffet/new' } });
    const nestedWt = makeProject({ id: 'wt-nested', name: 'riffet · nested', worktree: { originProjectId: 'wt-new', branch: 'riffet/nested' } });
    const rootB = makeProject({ id: 'root-b', name: 'byted-relay' });
    const rootA = makeProject({ id: 'root-a', name: 'riffet' });
    const archivedWt = makeProject({ id: 'wt-archived', name: 'riffet · old', archivedAt: T1, worktree: { originProjectId: 'root-a', branch: 'riffet/old' } });
    const orphanWt = makeProject({ id: 'wt-orphan', name: 'gone · orphan', worktree: { originProjectId: 'archived-origin', branch: 'gone/orphan' } });
    const archivedOrigin = makeProject({ id: 'archived-origin', name: 'gone', archivedAt: T1 });
    const crossServerWt = makeProject({ id: 'wt-remote', name: 'remote · wt', worktree: { originProjectId: 'root-a', branch: 'remote/wt' } });

    locate([crossServerWt.id], 's2');
    try {
      const grouped = groupDirectoryProjects([wtNewest, rootB, nestedWt, rootA, archivedWt, orphanWt, archivedOrigin, crossServerWt]);

      expect(grouped.map((g) => ({ id: g.project.id, worktrees: g.worktrees.map((w) => w.id) }))).toEqual([
        { id: 'root-a', worktrees: ['wt-new', 'wt-nested'] },
        { id: 'root-b', worktrees: [] },
        { id: 'wt-orphan', worktrees: [] },
        { id: 'wt-remote', worktrees: [] },
      ]);
    } finally {
      forgetServer('s2');
    }
  });
});
