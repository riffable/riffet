import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearNavigationVisits, createNavStore, NO_PAGE, STORAGE_KEYS } from './navStore';
import { resolveMemberLandingSession } from '@/lib/project-family';
import { forgetServer, locate } from '@/lib/server-routing';
import type { PageHistoryEntry } from '@/lib/overlay-navigation';
import type { AgentMember, Session } from '@contracts';
import { pageAddressUrl, readPageAddress } from './page-url';

const history = vi.hoisted(() => ({
  installHistory: vi.fn(),
  commitPageUrl: vi.fn(),
  currentPageEntry: vi.fn(),
  backToPreviousPage: vi.fn(),
  isPageHistoryRestoring: () => false,
}));

vi.mock('@/lib/overlay-navigation', () => history);

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('window', { location: { pathname: '/', search: '', hash: '' } });
});
afterEach(() => vi.unstubAllGlobals());

describe('automatic navigation receipt', () => {
  it('records a fresh opening intent when the same plugin configuration link is repeated', async () => {
    const nav = createNavStore();
    await nav.navigate(() => nav.openPlugins('riffet.cursor', 'riffet.cursor/providers'));
    const first = nav.get();
    const revision = nav.getNavigationRevision();
    await nav.navigate(() => nav.openPlugins('riffet.cursor', 'riffet.cursor/providers'));
    expect(nav.get()).toMatchObject({ pluginId: first.pluginId, pluginViewId: first.pluginViewId });
    expect(nav.get().pluginOpenRevision).toBeGreaterThan(first.pluginOpenRevision!);
    expect(nav.getNavigationRevision()).toBeGreaterThan(revision);
    nav.registerPluginBeforeLeave(async () => false);
    const refused = nav.get().pluginOpenRevision;
    expect(await nav.navigate(() => nav.openPlugins('riffet.cursor', 'riffet.cursor/providers'))).toBe(false);
    expect(nav.get().pluginOpenRevision).toBe(refused);
  });

  it('restores a declarative plugin page with its exact target after reload', () => {
    const pathname = '/plugins';
    const search = '?id=riffet.account&page=profile%2Fabc';
    vi.stubGlobal('window', { location: { pathname, search, hash: '' } });
    expect(createNavStore().get()).toMatchObject({
      pluginsOpen: true,
      pluginId: 'riffet.account',
      pluginDetailTab: 'page',
      pluginSubpage: { kind: 'page', path: 'profile/abc' },
    });
    expect(pageAddressUrl(readPageAddress({ pathname, search }))).toBe(pathname + search);
  });

  it('restores an explicit projectless choice independently from the selected conversation project', () => {
    const values = new Map<string, string>([[STORAGE_KEYS.project, 'conversation-project']]);
    vi.stubGlobal('window', { location: { pathname: '/', search: '', hash: '' }, localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    } });
    const nav = createNavStore();
    expect(nav.get().taskProjectId).toBeUndefined();
    nav.rememberTaskProject('chosen-project');
    expect(createNavStore().get().taskProjectId).toBe('chosen-project');
    nav.rememberTaskProject(null);
    expect(createNavStore().get()).toMatchObject({ taskProjectId: null, projectId: 'conversation-project' });
  });

  it('keeps the discussion and reading state through page changes and clears them for new collaboration', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('window', { location: { pathname: '/council', search: '', hash: '' }, localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    } });
    const nav = createNavStore();
    nav.selectCouncilDiscussion('debate');
    nav.setCouncilAsideOpen(false);
    nav.setCouncilSpeechExpanded('debate', 'opening', true);
    nav.rememberCouncilReadingPosition('debate', { top: 320, following: false });
    nav.openPage('stats');
    nav.openPage('council');
    expect(nav.get()).toMatchObject({ councilOpen: true, councilDiscussionId: 'debate', councilAsideOpen: false });
    expect(nav.getCouncilReadingPosition()).toEqual({ top: 320, following: false });
    expect(nav.get().councilExpandedSpeeches).toEqual(new Set(['opening']));
    expect(createNavStore().get()).toMatchObject({ councilDiscussionId: 'debate', councilAsideOpen: false, councilExpandedSpeeches: new Set() });

    nav.selectCouncilDiscussion(null);
    nav.rememberCouncilReadingPosition('debate', { top: 400, following: true });
    nav.setCouncilSpeechExpanded('debate', 'rebuttal', true);
    expect(nav.getCouncilReadingPosition()).toBeUndefined();
    expect(nav.get().councilExpandedSpeeches.size).toBe(0);
    expect(createNavStore().get().councilDiscussionId).toBeNull();
  });

  it('cannot supersede a round trip through another page even when conversation IDs are unchanged', async () => {
    const nav = createNavStore();
    const started = nav.getNavigationRevision();
    const origin = { projectId: nav.get().projectId, sessionId: nav.get().sessionId };
    await nav.navigate(() => nav.openPage('stats'));
    nav.set(NO_PAGE);
    expect({ projectId: nav.get().projectId, sessionId: nav.get().sessionId }).toEqual(origin);
    expect(nav.getNavigationRevision()).toBeGreaterThan(started);
  });

  it('records newer intent while an editor declines leaving, without treating metadata as navigation', async () => {
    const nav = createNavStore();
    const baseline = nav.getNavigationRevision();
    nav.set({ projectVisits: { project: 1 } });
    expect(nav.getNavigationRevision()).toBe(baseline);
    nav.openPage('extensions');
    nav.registerBeforeLeave(async () => false);
    const started = nav.getNavigationRevision();
    const destination = vi.fn();
    expect(await nav.navigate(destination)).toBe(false);
    expect(destination).not.toHaveBeenCalled();
    expect(nav.get().extensionsOpen).toBe(true);
    expect(nav.getNavigationRevision()).toBeGreaterThan(started);
  });

  it.each([
    ['?account=bot-1', { kind: 'channel', accountId: 'bot-1' }],
    ['?add=acme.bot%2Fchat', { kind: 'add-channel', providerKind: 'acme.bot/chat' }],
  ] as const)('restores the bot target from a shared settings link %s', (search, detail) => {
    const pathname = '/settings/channels';
    vi.stubGlobal('window', { location: { pathname, search, hash: '' } });
    const nav = createNavStore();
    expect(nav.get()).toMatchObject({ settingsSection: 'channels', settingsDetail: detail });
    expect(pageAddressUrl(readPageAddress({ pathname, search }))).toBe(pathname + search);
    nav.setSettingsSection('providers');
    expect(nav.get().settingsDetail).toBeUndefined();
    nav.openSettings('channels', detail);
    expect(nav.get().settingsDetail).toEqual(detail);
  });

  it('opens settings from /settings/<section>, keeps underlying page on close, and respects leave guards', async () => {
    vi.stubGlobal('window', { location: { pathname: '/settings/providers', search: '', hash: '' } });
    const nav = createNavStore();
    expect(nav.get()).toMatchObject({ settingsOpen: true, settingsSection: 'providers', settingsMobileDetail: true });
    nav.registerSettingsBeforeLeave(async () => false);
    expect(await nav.navigate(() => nav.closeSettings(), { keepUnderlying: true })).toBe(false);
    expect(nav.get().settingsOpen).toBe(true);
    nav.registerSettingsBeforeLeave(undefined);
    expect(await nav.navigate(() => nav.closeSettings(), { keepUnderlying: true })).toBe(true);
    expect(nav.get().settingsOpen).toBe(false);

    await nav.navigate(() => nav.openPage('plugins'));
    await nav.navigate(() => nav.openSettings('appearance'), { keepUnderlying: true });
    expect(nav.get()).toMatchObject({ settingsOpen: true, settingsSection: 'appearance', pluginsOpen: true });
    nav.closeSettings();
    expect(nav.get()).toMatchObject({ settingsOpen: false, pluginsOpen: true });
  });

  it('opens /design as its own page while preserving platform, chapter, and settings section state', () => {
    vi.stubGlobal('window', { location: { pathname: '/design/patterns/navigation', search: '?platform=macos', hash: '' } });
    const nav = createNavStore();
    expect(nav.get()).toMatchObject({
      designOpen: true,
      settingsOpen: false,
      designPlatform: 'macos',
      designChapter: 'patterns/navigation',
    });
    nav.openSettings('appearance');
    expect(nav.get()).toMatchObject({ designOpen: true, settingsOpen: true, settingsSection: 'appearance', designPlatform: 'macos', designChapter: 'patterns/navigation' });
    nav.closeSettings();
    expect(nav.get()).toMatchObject({ designOpen: true, settingsOpen: false, designPlatform: 'macos', designChapter: 'patterns/navigation' });
  });

  it('defaults settings to the first section and remembers the last visited section across visits and reloads', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('window', {
      location: { pathname: '/', search: '', hash: '' },
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
    const nav = createNavStore();
    nav.openSettings();
    expect(nav.get()).toMatchObject({ settingsOpen: true, settingsSection: 'profile', settingsMobileDetail: false });

    nav.setSettingsSection('service');
    nav.closeSettings();
    nav.openSettings();
    expect(nav.get()).toMatchObject({ settingsOpen: true, settingsSection: 'service', settingsMobileDetail: false });

    const reloaded = createNavStore();
    reloaded.openSettings();
    expect(reloaded.get()).toMatchObject({ settingsOpen: true, settingsSection: 'service', settingsMobileDetail: false });
  });

  it('remembers and forgets the last opened interactive conversation per team member across reloads', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('window', {
      location: { pathname: '/', search: '', hash: '' },
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
    });
    const nav = createNavStore();
    const baseline = nav.getNavigationRevision();
    nav.rememberMemberSession('arch', 'topic-1');
    nav.rememberMemberSession('qa', 'run-old');
    expect(nav.getNavigationRevision()).toBe(baseline);
    expect(createNavStore().get().memberSessions).toEqual({ arch: 'topic-1', qa: 'run-old' });

    const archMember = { id: 'arch', projectId: 'proj-arch', scope: { kind: 'project', projectIds: ['proj-arch'] } } as AgentMember;
    const qaMember = { id: 'qa', projectId: 'proj-qa', scope: { kind: 'project', projectIds: ['proj-qa'] } } as AgentMember;
    const makeSession = (id: string, extra: Partial<Session>): Session => ({
      id,
      projectId: 'proj-arch',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      ...extra,
    } as Session);
    const sessions = [
      makeSession('main-1', { agentMemberId: 'arch', lastActivityAt: '2026-12-01T01:00:00.000Z' }),
      makeSession('topic-1', { agentMemberId: 'arch', lastActivityAt: '2026-12-01T02:00:00.000Z' }),
      makeSession('bg-1', { agentMemberId: 'arch', origin: { kind: 'assistant' }, lastActivityAt: '2026-12-01T03:00:00.000Z' }),
      makeSession('run-old', { projectId: 'proj-qa', agentMemberId: 'qa', lastActivityAt: '2026-12-01T01:00:00.000Z' }),
      makeSession('run-new', { projectId: 'proj-qa', agentMemberId: 'qa', lastActivityAt: '2026-12-01T03:00:00.000Z' }),
    ];

    expect(resolveMemberLandingSession(archMember, sessions, { rememberedSessionId: nav.get().memberSessions.arch })?.id).toBe('topic-1');
    expect(resolveMemberLandingSession(qaMember, sessions, { rememberedSessionId: nav.get().memberSessions.qa })?.id).toBe('run-old');
    // Archived, deleted, or background sessions fall back to the member's most recently active session.
    expect(resolveMemberLandingSession(archMember, sessions, { rememberedSessionId: 'bg-1' })?.id).toBe('topic-1');
    expect(resolveMemberLandingSession(archMember, sessions.map((item) => item.id === 'topic-1' ? { ...item, archivedAt: '2026-12-01T04:00:00.000Z' } : item), { rememberedSessionId: 'topic-1' })?.id).toBe('main-1');
    expect(resolveMemberLandingSession(qaMember, sessions, { rememberedSessionId: 'deleted-run' })?.id).toBe('run-new');
    const personalMember = { id: 'default', projectId: 'proj-personal', scope: { kind: 'personal' } } as AgentMember;
    const legacySessions = [
      makeSession('legacy-main', { projectId: 'proj-personal', lastActivityAt: '2026-12-01T01:00:00.000Z' }),
      makeSession('personal-topic', { projectId: 'proj-personal', agentMemberId: 'default', lastActivityAt: '2026-12-01T02:00:00.000Z' }),
    ];
    expect(resolveMemberLandingSession(personalMember, legacySessions)?.id).toBe('personal-topic');
    expect(resolveMemberLandingSession(personalMember, legacySessions, { rememberedSessionId: 'legacy-main' })?.id).toBe('legacy-main');

    nav.forgetMemberSessionsBySessionIds(['topic-1']);
    expect(createNavStore().get().memberSessions).toEqual({ qa: 'run-old' });
    nav.forgetMemberSession('qa');
    expect(createNavStore().get().memberSessions).toEqual({});
  });

  it('opens remote member conversations by session ID without adopting the local member identity', () => {
    const remote = { id: 'remote-session', projectId: 'peer-project', agentMemberId: 'default' } as Session;
    const local = { id: 'local-session', projectId: 'local-project', agentMemberId: 'default' } as Session;
    locate([remote.id, remote.projectId], 'peer');
    try {
      const nav = createNavStore({ projects: [], sessions: [remote, local] });
      nav.set({ sessionId: local.id });
      expect(nav.get().memberId).toBe('default');
      nav.rememberMemberSession('default', local.id);
      nav.set({ sessionId: remote.id, memberId: 'default' });
      expect(nav.get()).toMatchObject({ projectId: remote.projectId, sessionId: remote.id, memberId: '', visit: { route: { kind: 'session', sessionId: remote.id } } });
      nav.rememberMemberSession('default', remote.id);
      expect(nav.get().memberSessions).toEqual({ default: local.id });
      nav.rememberMemberSession('default', remote.id, 'peer');
      expect(nav.get().memberSessions).toEqual({ default: local.id, 'peer:default': remote.id });
    } finally {
      forgetServer('peer');
    }
  });
});

function browserHistory() {
  const browser = new URL('https://riffet.test/');
  const values = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: browser, history: {} }));
  const records: { entry: PageHistoryEntry; url: string }[] = [{ entry: { id: 'initial', index: 0 }, url: '/' }];
  let index = 0;
  let sequence = 0;
  let callbacks: Parameters<typeof import('@/lib/overlay-navigation').installHistory>[0];
  history.installHistory.mockImplementation((listener) => { callbacks = listener; return () => {}; });
  history.currentPageEntry.mockImplementation(() => records[index]!.entry);
  history.commitPageUrl.mockImplementation((mode, url: string, payload: unknown, options) => {
    const previous = records[index]!.entry;
    if (mode === 'push') records.splice(++index);
    const entry = { id: options?.preserveEntry ? previous.id : `visit-${++sequence}`, index, payload };
    records[index] = { entry, url };
    browser.pathname = new URL(url, browser).pathname;
    browser.search = new URL(url, browser).search;
    return entry;
  });
  const go = (offset: number) => {
    const target = records[index + offset];
    if (!target) return false;
    callbacks.onBeforeTraverse?.();
    index += offset;
    browser.pathname = new URL(target.url, browser).pathname;
    browser.search = new URL(target.url, browser).search;
    callbacks.onTraverse(target.entry, browser.href);
    return true;
  };
  history.backToPreviousPage.mockImplementation(() => go(-1));
  return { go, browser, blocks: (offset: number) => callbacks.blockTraverse?.(records[index + offset]!.entry) };
}

describe('workbench visits', () => {
  it('restores an Agent conversation’s actual source, workspace, and reading position', async () => {
    const { go, browser } = browserHistory();
    const session = (id: string, agentMemberId: string) => ({ id, projectId: 'project', agentMemberId }) as Session;
    const caller = session('caller-topic', 'caller');
    const agent = session('agent-conversation', 'agent');
    const nav = createNavStore({ projects: [], sessions: [caller, agent] });
    nav.attachHistory();
    const open = (target: Session, mode: 'push' | 'replace') => nav.navigate(() => nav.set({ ...NO_PAGE, ...nav.resolveSelection(target) }), { history: mode });
    await open(caller, 'replace');
    const origin = nav.getVisit().id;
    const source = { transcript: { sessionId: caller.id, messageId: 'call-row', following: false }, workspace: { paneId: 'second' } };
    let visiblePosition = source;
    const stop = nav.captureVisit(() => visiblePosition);
    await nav.navigate(() => {
      visiblePosition = { ...source, workspace: { paneId: 'overlay' } };
      nav.set({ ...NO_PAGE, ...nav.resolveSelection(agent) });
    }, { history: 'push' });
    stop();
    expect(browser.pathname).toBe('/c/agent-conversation');
    expect(nav.get().memberId).toBe('agent');
    expect(nav.getVisit().returnTo).toEqual({ route: { kind: 'session', sessionId: caller.id } });
    expect(nav.back()).toBe(true);
    expect(nav.get().memberId).toBe('caller');
    expect(nav.getVisit()).toMatchObject({ id: origin, route: { kind: 'session', sessionId: caller.id }, state: source });
    expect(nav.getVisit().returnTo).toBeUndefined();
    expect(nav.back()).toBe(false);
    expect(go(1)).toBe(true);
    expect(nav.get().sessionId).toBe(agent.id);
    expect(nav.getVisit().returnTo).toEqual({ route: { kind: 'session', sessionId: caller.id } });

    // Sibling replace clears the return target; recordReturn: false suppresses it on push.
    await open(caller, 'replace');
    expect(nav.getVisit().returnTo).toBeUndefined();
    await nav.navigate(() => nav.set({ ...NO_PAGE, ...nav.resolveSelection(agent) }), { history: 'push', recordReturn: false });
    expect(nav.getVisit().returnTo).toBeUndefined();

    await nav.navigate(() => nav.openPage('inbox'), { history: 'push' });
    await open(agent, 'push');
    expect(nav.getVisit().returnTo).toEqual({ route: { kind: 'inbox' } });
    nav.back();
    expect(nav.get().inboxOpen).toBe(true);
    expect(browser.pathname).toBe('/inbox');
  });

  it('checks the underlying editor when jumping between settings visits with different backgrounds', async () => {
    const { blocks } = browserHistory();
    const nav = createNavStore();
    nav.attachHistory();
    const settings = (section: 'files' | 'profile') => nav.navigate(() => nav.openSettings(section), { history: 'push', keepUnderlying: true });
    await settings('profile');
    await nav.navigate(() => nav.openPlugins('example'), { history: 'push' });
    nav.registerPluginBeforeLeave(async () => false, () => true);
    await settings('files');
    await settings('profile');
    expect(blocks(-1)).toBe(false);
    expect(blocks(-2)).toBe(false);
    expect(blocks(-3)).toBe(true);
  });

  it('keeps separate state for search results at the same URL and restores a guarded page background after reload', async () => {
    const { go } = browserHistory();
    const nav = createNavStore();
    const detach = nav.attachHistory();
    await nav.navigate(() => nav.set({ sessionId: 'conversation' }));
    const search = { mode: 'title', query: 'open conversation' } as const;
    nav.updateVisit({ search });
    const source = nav.getVisit().id;
    await nav.navigate(() => nav.set({ sessionId: 'conversation' }), { history: 'push' });
    const result = nav.getVisit().id;
    expect(result).not.toBe(source);
    expect(nav.getVisit().state.search).toBeUndefined();
    expect(nav.getVisit().returnTo).toEqual({ route: { kind: 'session', sessionId: 'conversation' }, fromSearch: true });
    nav.back();
    expect(nav.getVisit()).toMatchObject({ id: source, state: { search } });
    go(1);
    expect(nav.getVisit().id).toBe(result);

    await nav.navigate(() => nav.openTaskDetail('task-42'), { history: 'push' });
    nav.updateVisit({ taskBoard: { query: 'internal search', projectId: '', filters: [], view: 'board', scrollTop: 30, expanded: [] } });
    await nav.navigate(() => nav.openSettings('channels'), { keepUnderlying: true, history: 'push' });
    detach();
    const reloaded = createNavStore();
    const stop = reloaded.attachHistory();
    expect(reloaded.get()).toMatchObject({ settingsOpen: true, tasksOpen: true, taskId: 'task-42' });
    reloaded.back();
    expect(reloaded.get()).toMatchObject({ settingsOpen: false, tasksOpen: true, taskId: 'task-42' });
    stop();
    go(1);
    clearNavigationVisits();
    const signedInAgain = createNavStore();
    expect(signedInAgain.get()).toMatchObject({ settingsOpen: true, settingsSection: 'channels', tasksOpen: false });
    signedInAgain.attachHistory();
    signedInAgain.back();
    expect(signedInAgain.get()).toMatchObject({ settingsOpen: false, tasksOpen: true, taskId: 'task-42' });
    expect(signedInAgain.getVisit().state.taskBoard).toBeUndefined();
  });

  it('resolves the project after a linked session arrives without recording a visit', () => {
    const { browser } = browserHistory();
    browser.pathname = '/c/linked-session';
    const nav = createNavStore();
    nav.attachHistory();
    const visitId = nav.getVisit().id;
    let sessions: Session[] = [];
    nav.setSelectionSource(() => ({ projects: [], sessions }));
    expect(nav.get()).toMatchObject({ projectId: '', sessionId: 'linked-session', memberId: '' });
    const writes = history.commitPageUrl.mock.calls.length;

    sessions = [{ id: 'linked-session', projectId: 'linked-project', agentMemberId: 'member' } as Session];
    locate(['linked-session', 'linked-project'], 'peer');
    try {
      nav.reconcileSelection();
      expect(nav.get()).toMatchObject({ projectId: 'linked-project', sessionId: 'linked-session', memberId: '' });
      expect(nav.getVisit().id).toBe(visitId);
      expect(history.commitPageUrl).toHaveBeenCalledTimes(writes);
    } finally {
      forgetServer('peer');
    }
  });
});
