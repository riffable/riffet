import { readStatsSearch, writeStatsSearch, type StatsUiState } from '@/lib/stats-query';

/** The design page's platforms: the shared system and the web's components, or how the Mac or Android draws them. */
export const DESIGN_PLATFORMS = ['web', 'macos', 'android'] as const;
export type DesignPlatform = (typeof DESIGN_PLATFORMS)[number];

/**
 * The pages with an address of their own. A page covers the conversation, so its address does not
 * name one: a reload restores the conversation underneath from the stored selection.
 */
const PAGES = ['inbox', 'tasks', 'collaborations', 'automations', 'council', 'marks', 'mail', 'code', 'stats', 'extensions', 'plugins', 'design', 'settings', 'view', 'attempts'] as const;
export type AddressPage = (typeof PAGES)[number];

export type SettingsDetail =
  | { kind: 'add-channel'; providerKind: string }
  | { kind: 'channel'; accountId: string; card?: boolean; chat?: string }
  | { kind: 'provider'; backendId: string; profileId: string };
export type PluginSubpage =
  | { kind: 'all-providers' }
  | { kind: 'models'; backendId: string; profileId: string; from?: 'all-providers' }
  | { kind: 'page'; path?: string };

/**
 * The shareable part of a workbench location:
 *
 * - `/c/<sessionId>`: a conversation; its project comes with it. `?mark=<markId>` locates a 收藏.
 * - `/p/<projectId>`: a project's new-conversation page.
 * - `/tasks` (任务), `/automations` (自动化), `/marks`, `/extensions`, `/stats?range=…`, `/plugins?id=<pluginId>`, `/view?id=<viewId>`.
 * - `/design/<chapter>?platform=macos`: a chapter of the design system; no chapter is its overview.
 * - `/settings/<sectionId>`: the settings page at that section; `/settings` opens the default section.
 *
 * Plugin ids always contain a dot, and the server answers a path with an extension as a file, so
 * the id is a query parameter rather than a path segment.
 */
export interface PageAddress {
  page?: AddressPage;
  sessionId?: string;
  projectId?: string;
  memberId?: string;
  /** Open once on entry. The dialog is not part of the saved page visit. */
  memberDialog?: { kind: 'create' } | { kind: 'settings'; id: string };
  markId?: string;
  taskId?: string;
  attemptsGroupId?: string;
  /** Collaboration deep-link query params (`/collaborations?project=...&run=...` or `&def=...`). */
  collaborationProjectId?: string;
  collaborationRunId?: string;
  collaborationDefId?: string;
  pluginId?: string;
  pluginSubpage?: PluginSubpage;
  /** The `main` plugin view id (`/view?id=<pluginId>/<name>`). */
  mainViewId?: string;
  /** Which platform the design page shows; absent is the web. */
  designPlatform?: DesignPlatform;
  /** The design page's chapter; absent is the overview. */
  designChapter?: string;
  /** The settings section after `/settings/`; absent when `/settings` has no section segment. */
  settingsSection?: string;
  settingsDetail?: SettingsDetail;
  stats: StatsUiState;
}

export function readPageAddress(location: Pick<Location, 'pathname' | 'search'>): PageAddress {
  const [head, id, ...rest] = location.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const search = new URLSearchParams(location.search);
  const address: PageAddress = { stats: readStatsSearch(location.search) };
  if (head === 'c' && id) {
    address.sessionId = id;
    const markId = search.get('mark');
    if (markId) address.markId = markId;
  } else if (head === 'p' && id) address.projectId = id;
  else if (head === 'member') {
    address.memberId = search.get('id') ?? undefined;
    const dialog = search.get('dialog');
    if (dialog === 'settings' && address.memberId) address.memberDialog = { kind: 'settings', id: address.memberId };
    if (dialog === 'create' && !address.memberId) address.memberDialog = { kind: 'create' };
  } else if ((PAGES as readonly string[]).includes(head ?? '')) {
    address.page = head as AddressPage;
    if (head === 'tasks' && id) address.taskId = id;
    if (head === 'attempts' && id) address.attemptsGroupId = id;
    if (head === 'collaborations') {
      const colProject = search.get('project');
      const colRun = search.get('run');
      const colDef = search.get('def');
      if (colProject) address.collaborationProjectId = colProject;
      if (colRun) address.collaborationRunId = colRun;
      if (colDef) address.collaborationDefId = colDef;
    }
    const backendId = search.get('backend');
    const profileId = search.get('profile');
    if (head === 'settings' && id) {
      address.settingsSection = id;
      const accountId = search.get('account');
      const providerKind = search.get('add');
      if (id === 'channels' && accountId) address.settingsDetail = { kind: 'channel', accountId, ...(search.has('card') ? { card: true } : {}), ...(search.get('chat') ? { chat: search.get('chat')! } : {}) };
      else if (id === 'channels' && providerKind) address.settingsDetail = { kind: 'add-channel', providerKind };
      if (id === 'providers' && backendId && profileId) address.settingsDetail = { kind: 'provider', backendId, profileId };
    }
    const pluginId = head === 'plugins' ? search.get('id') : undefined;
    if (pluginId) {
      address.pluginId = pluginId;
      const path = search.get('page');
      if (path !== null) address.pluginSubpage = { kind: 'page', path: path || undefined };
      else if (backendId && profileId) address.pluginSubpage = { kind: 'models', backendId, profileId, ...(search.has('all') ? { from: 'all-providers' } : {}) };
      else if (search.has('all')) address.pluginSubpage = { kind: 'all-providers' };
    }
    const mainViewId = head === 'view' ? search.get('id') : undefined;
    if (mainViewId) address.mainViewId = mainViewId;
    const platform = head === 'design' ? search.get('platform') : undefined;
    if (platform && platform !== 'web' && (DESIGN_PLATFORMS as readonly string[]).includes(platform)) address.designPlatform = platform as DesignPlatform;
    // A chapter is `<group>/<slug>`.
    if (head === 'design' && id) address.designChapter = [id, ...rest].join('/');
  }
  return address;
}

export function pageAddressUrl(address: PageAddress): string {
  const { page, sessionId, projectId, memberId, markId, taskId, attemptsGroupId, pluginId, pluginSubpage, mainViewId, stats, designPlatform, designChapter, settingsSection, settingsDetail } = address;
  if (page === 'view') return mainViewId ? `/view?${new URLSearchParams({ id: mainViewId })}` : '/';
  if (page === 'plugins') {
    if (!pluginId) return '/plugins';
    const query = new URLSearchParams({ id: pluginId });
    if (pluginSubpage?.kind === 'models') {
      query.set('backend', pluginSubpage.backendId);
      query.set('profile', pluginSubpage.profileId);
      if (pluginSubpage.from) query.set('all', '1');
    } else if (pluginSubpage?.kind === 'all-providers') query.set('all', '1');
    else if (pluginSubpage?.kind === 'page') query.set('page', pluginSubpage.path ?? '');
    return `/plugins?${query}`;
  }
  if (page === 'design') {
    const path = designChapter ? `/design/${designChapter.split('/').map(encodeURIComponent).join('/')}` : '/design';
    return designPlatform && designPlatform !== 'web' ? `${path}?${new URLSearchParams({ platform: designPlatform })}` : path;
  }
  if (page === 'settings') {
    const path = settingsSection ? `/settings/${encodeURIComponent(settingsSection)}` : '/settings';
    if (settingsDetail?.kind === 'add-channel') return `${path}?${new URLSearchParams({ add: settingsDetail.providerKind })}`;
    if (settingsDetail?.kind === 'channel') return `${path}?${new URLSearchParams({ account: settingsDetail.accountId, ...(settingsDetail.card ? { card: '1' } : {}), ...(settingsDetail.chat ? { chat: settingsDetail.chat } : {}) })}`;
    if (settingsDetail?.kind === 'provider') return `${path}?${new URLSearchParams({ backend: settingsDetail.backendId, profile: settingsDetail.profileId })}`;
    return path;
  }
  if (page === 'stats') return `/stats${writeStatsSearch(stats)}`;
  if (page === 'tasks' && taskId) return `/tasks/${encodeURIComponent(taskId)}`;
  if (page === 'attempts' && attemptsGroupId) return `/attempts/${encodeURIComponent(attemptsGroupId)}`;
  if (page === 'collaborations') {
    const query = new URLSearchParams();
    if (address.collaborationProjectId) query.set('project', address.collaborationProjectId);
    if (address.collaborationRunId) query.set('run', address.collaborationRunId);
    else if (address.collaborationDefId) query.set('def', address.collaborationDefId);
    const qs = query.toString();
    return qs ? `/collaborations?${qs}` : '/collaborations';
  }
  if (page) return `/${page}`;
  if (sessionId) return `/c/${encodeURIComponent(sessionId)}${markId ? `?${new URLSearchParams({ mark: markId })}` : ''}`;
  if (memberId) return `/member?${new URLSearchParams({ id: memberId })}`;
  if (projectId) return `/p/${encodeURIComponent(projectId)}`;
  return '/';
}
