import { useCollaborationNavigation } from './automations/workflows/navigation';
import { workflowTarget } from './automations/workflows/target';
import { useLingui } from '@lingui/react/macro';
import { WORKSPACE_PANE_BUDGET, type Session } from '@contracts';
import { BrandMark } from '@/components/BrandMark';
import { IconArchive, IconSquareKanban, IconBookmark, IconBrain, IconCalendarClock, IconChartColumn, IconColumns2, IconFolder, IconGitCompare, IconGitPullRequest, IconInbox, IconUsers, IconMessagesSquare, IconPuzzle, IconMessageCirclePlus, IconMoon, IconPanelLeft, IconPencilLine, IconRows2, IconSettings, IconSquare, IconTerminal, IconWrench } from '@/components/icons';
import { runnerFits } from '@/components/runner/RunnerDock';
import { openRunner } from '@/components/runner/store';
import { api, type ProjectRecord } from '@/lib/api';
import { isAssistantProject } from '@/lib/project-family';
import { sendSessionCommand } from '@/lib/session-commands';
import { setThemeMode } from '@/lib/theme';
import { errorMessage } from '@/lib/utils';
import type { ViewEntry } from '@/plugins/catalog';
import { viewIcon } from '@/plugins/viewIcons';
import type { PaletteAction } from './CommandPalette';
import { terminalOfTab } from './panels/panelTabs';
import type { SessionAction } from './Sidebar';
import { settingsSections, type SettingsSection } from './settings/settingsSections';
import type { NavPage } from './state/navStore';
import { useStores } from './state/stores';
import { togglePanelTab } from './WorkbenchHeader';
import { resolveSplitOrientation } from './workspace/workspaceStore';
import { focusNewSessionComposer } from './use-global-shortcuts';

export interface WorkbenchPaletteContext {
  desktop: boolean;
  sidebarCollapsed: boolean;
  project: ProjectRecord | undefined;
  session: Session | undefined;
  quickChat: boolean;
  pageOpen: boolean;
  anyPageOpen: boolean;
  attemptsGroupId: string;
  workItemsSupported: boolean;
  workspaceMultiPane: boolean;
  activeSessionPaneId: string | undefined;
  mainViews: ViewEntry[];
  sidebarViews: ViewEntry[];
  pluginActions: () => PaletteAction[];
  newSession: () => Promise<boolean>;
  openPage: (page: NavPage) => void;
  openMainView: (viewId: string) => void;
  openSettingsAt: (section?: SettingsSection) => void;
  sessionAction: (target: Session, action: SessionAction) => unknown;
  onError: (message: string) => void;
}

/** The command palette's workbench actions, built when the palette opens so the labels describe the workbench as it is then. */
export function useWorkbenchPalette(ctx: WorkbenchPaletteContext): () => PaletteAction[] {
  const { t } = useLingui();
  const { ui, nav, workspace, handlers } = useStores();
  const openCollaboration = useCollaborationNavigation();
  return () => {
    const { desktop, sidebarCollapsed, project, session, quickChat, pageOpen, anyPageOpen, attemptsGroupId, workItemsSupported, workspaceMultiPane, activeSessionPaneId, mainViews, sidebarViews, newSession, openPage, openMainView, openSettingsAt, sessionAction } = ctx;
    const panelShows = (tab: string) => ui.get().panelOpen && ui.get().panelTab === tab;
    const composerShown = !attemptsGroupId && !pageOpen && Boolean(project) && !session?.archivedAt;
    const memberSession = isAssistantProject(project) || Boolean(session?.agentMemberId);
    return [
      ...(project && !project.system && !quickChat ? [{ id: 'workflows', label: t`Agent 协作`, keywords: 'agent workflow', icon: <IconUsers className="size-4 shrink-0 text-fg-3" />, run: () => openCollaboration(workflowTarget(project.id, session)) }] : []),
      { id: 'new-session', label: t`新建会话`, keywords: 'new conversation', icon: <IconMessageCirclePlus className="size-4 shrink-0 text-fg-3" />, takesFocus: true, run: () => focusNewSessionComposer(newSession()) },
      // i18n-ignore: search keywords in both languages, not interface text
      { id: 'open-stats', label: t`打开统计`, keywords: 'stats statistics 统计 用量', icon: <IconChartColumn className="size-4 shrink-0 text-fg-3" />, run: () => openPage('stats') },
      // i18n-ignore: search keywords in both languages, not interface text
      ...(workItemsSupported ? [{ id: 'open-work-items', label: t`打开任务看板`, keywords: 'tasks board kanban inbox 任务 看板 收件箱', icon: <IconSquareKanban className="size-4 shrink-0 text-fg-3" />, run: () => openPage('tasks') }] : []),
      // i18n-ignore: search keywords in both languages, not interface text
      { id: 'open-automations', label: t`打开自动化`, keywords: 'automations templates schedules cron 模板 定时', icon: <IconCalendarClock className="size-4 shrink-0 text-fg-3" />, run: () => openPage('automations') },
      // i18n-ignore: search keywords in both languages, not interface text
      { id: 'open-council', label: t`打开模型协作`, keywords: 'council debate prism insight 模型协作 讨论 辩论 审阅', icon: <IconMessagesSquare className="size-4 shrink-0 text-fg-3" />, run: () => openPage('council') },
      // i18n-ignore: search keywords in both languages, not interface text
      { id: 'open-marks', label: t`打开收藏夹`, keywords: 'marks bookmarks highlights saved 收藏 收藏夹 高亮 书签', icon: <IconBookmark className="size-4 shrink-0 text-fg-3" />, run: () => openPage('marks') },
      // i18n-ignore: search keywords in both languages, not interface text
      { id: 'open-mail', label: t`打开邮箱`, keywords: 'mail email inbox feishu gmail 飞书邮箱 邮箱 邮件 收件箱', icon: <IconInbox className="size-4 shrink-0 text-fg-3" />, run: () => openPage('mail') },
      // i18n-ignore: search keywords in both languages, not interface text
      { id: 'open-code', label: t`打开代码工作台`, keywords: 'code repo mr pr codebase github gitlab 代码 仓库 合并请求', icon: <IconGitPullRequest className="size-4 shrink-0 text-fg-3" />, run: () => openPage('code') },
      // i18n-ignore: search keywords in both languages, not interface text
      { id: 'open-plugins', label: t`打开插件中心`, keywords: 'plugins install packages market 插件 管理 市场', icon: <IconPuzzle className="size-4 shrink-0 text-fg-3" />, run: () => openPage('plugins') },
      ...mainViews.map((view) => {
        const Icon = viewIcon(view);
        return { id: `open-view:${view.id}`, label: view.title, keywords: `plugin view ${view.id} ${view.title}`, icon: <Icon className="size-4 shrink-0 text-fg-3" />, run: () => openMainView(view.id) };
      }),
      // i18n-ignore: search keywords in both languages, not interface text
      { id: 'open-extensions', label: t`打开扩展管理`, keywords: 'extensions skills mcp plugins hooks rules commands 拓展 扩展 管理', icon: <IconWrench className="size-4 shrink-0 text-fg-3" />, run: () => openPage('extensions') },
      // i18n-ignore: search keywords in both languages, not interface text
      { id: 'toggle-sidebar', label: desktop ? (sidebarCollapsed ? t`展开侧栏` : t`收起侧栏`) : t`打开侧栏`, keywords: 'sidebar 侧栏', icon: <IconPanelLeft className="size-4 shrink-0 text-fg-3" />, run: () => { if (desktop) ui.setSidebarCollapsed((value) => !value); else ui.setMobileSidebar((value) => !value); } },
      // i18n-ignore: search keywords in both languages, not interface text
      ...(quickChat || isAssistantProject(project) ? [] : [{ id: 'toggle-terminal', label: ui.get().panelOpen && terminalOfTab(ui.get().panelTab) !== undefined ? t`隐藏终端` : t`显示终端`, keywords: 'terminal 终端', icon: <IconTerminal className="size-4 shrink-0 text-fg-3" />, run: () => { void nav.navigate(() => handlers.toggleTerminal()); } }]),
      ...(project && !quickChat && !pageOpen ? [
        // i18n-ignore: search keywords in both languages, not interface text
        ...(sidebarViews.some((view) => view.id === 'changes') ? [{ id: 'toggle-changes', label: panelShows('changes') ? t`收起变更面板` : t`打开变更面板`, keywords: 'git diff changes panel 变更 改动 差异', icon: <IconGitCompare className="size-4 shrink-0 text-fg-3" />, run: () => togglePanelTab(ui, 'changes') }] : []),
        // i18n-ignore: search keywords in both languages, not interface text
        ...(sidebarViews.some((view) => view.id === 'files') ? [{ id: 'toggle-files', label: panelShows('files') ? t`收起文件面板` : t`打开文件面板`, keywords: 'files explorer panel 文件 目录', icon: <IconFolder className="size-4 shrink-0 text-fg-3" />, run: () => togglePanelTab(ui, 'files') }] : []),
      ] : []),
      // i18n-ignore: search keywords in both languages, not interface text
      ...(!pageOpen && !attemptsGroupId && !session?.archivedAt && runnerFits() ? [{ id: 'open-runner', label: t`黑马跑酷`, keywords: 'game runner horse dino 游戏 小游戏 跑酷 黑马', icon: <BrandMark forceDefault className="size-4 shrink-0 text-fg-3" />, takesFocus: true, run: () => openRunner() }] : []),
      // i18n-ignore: search keywords in both languages, not interface text
      { id: 'toggle-color-mode', label: t`切换浅色 / 深色`, keywords: 'theme dark light appearance 主题 明暗 深色 浅色', icon: <IconMoon className="size-4 shrink-0 text-fg-3" />, run: () => setThemeMode(document.documentElement.classList.contains('dark') ? 'light' : 'dark') },
      ...(desktop && !anyPageOpen && !memberSession && Boolean(session) ? [
        // i18n-ignore: search keywords in both languages, not interface text
        { id: 'pane-split', label: t`分屏打开当前标签`, keywords: 'split pane right bottom 分屏 拆分 窗格 上下 左右', icon: <IconColumns2 className="size-4 shrink-0 text-fg-3" />, run: () => workspace.splitCurrent() },
        ...(workspaceMultiPane ? (() => {
          const mainEl = document.querySelector<HTMLElement>('[data-workspace-orientation]');
          const width = mainEl?.clientWidth ?? window.innerWidth;
          const height = mainEl?.clientHeight ?? window.innerHeight;
          const currentOrientation = resolveSplitOrientation(workspace.get().splitOrientation, width, height);
          const isVertical = currentOrientation === 'vertical';
          const canToggle = isVertical
            ? width >= WORKSPACE_PANE_BUDGET.minPaneWidthPx * 2
            : height >= WORKSPACE_PANE_BUDGET.minPaneHeightPx * 2;
          return [
            ...(canToggle ? [
              // i18n-ignore: search keywords in both languages, not interface text
              { id: 'pane-toggle-orientation', label: isVertical ? t`切换为左右分屏` : t`切换为上下分屏`, keywords: 'split orientation vertical horizontal portrait landscape 分屏 方向 上下 左右 竖屏 横屏', icon: isVertical ? <IconColumns2 className="size-4 shrink-0 text-fg-3" /> : <IconRows2 className="size-4 shrink-0 text-fg-3" />, run: () => workspace.toggleSplitOrientation(currentOrientation) },
            ] : []),
            ...(workspace.get().splitOrientation !== 'auto' ? [
              // i18n-ignore: search keywords in both languages, not interface text
              { id: 'pane-reset-orientation', label: t`分屏方向：跟随窗口`, keywords: 'split orientation auto reset portrait landscape 分屏 自动 方向 竖屏', icon: <IconColumns2 className="size-4 shrink-0 text-fg-3" />, run: () => workspace.setSplitOrientation('auto') },
            ] : []),
          ];
        })() : []),
        // i18n-ignore: search keywords in both languages, not interface text
        { id: 'open-follow-diff', label: t`并排跟随会话改动`, keywords: 'follow diff review outputs 联动 审阅 产出 差异 跟随', icon: <IconGitCompare className="size-4 shrink-0 text-fg-3" />, run: () => workspace.openFollowDiff({ split: true }) },
      ] : []),
      // i18n-ignore: search keywords in both languages, not interface text
      ...(session && !session.archivedAt ? [{ id: 'focus-composer', label: t`聚焦输入框`, keywords: 'composer input focus 输入 消息', icon: <IconPencilLine className="size-4 shrink-0 text-fg-3" />, takesFocus: true, run: () => {
        const scope = (activeSessionPaneId ? document.querySelector(`[data-pane-id="${activeSessionPaneId}"]`) : null) ?? document;
        scope.querySelector<HTMLTextAreaElement>('textarea[data-composer-input]')?.focus();
      } }] : []),
      // Opens the composer's model list; `ModelPicker` has no handle on it other than its trigger.
      // i18n-ignore: search keywords in both languages, not interface text
      ...(composerShown ? [{ id: 'choose-model', label: t({ message: '选择模型', context: 'workbench-choose-model-action' }), keywords: 'model 模型 切换', icon: <IconBrain className="size-4 shrink-0 text-fg-3" />, takesFocus: true, run: () => {
        const scope = (activeSessionPaneId ? document.querySelector(`[data-pane-id="${activeSessionPaneId}"]`) : null) ?? document.querySelector('main') ?? document;
        const trigger = scope.querySelector<HTMLButtonElement>('button[data-model-picker]:not(:disabled)');
        trigger?.focus();
        trigger?.click();
      } }] : []),
      // i18n-ignore: search keywords in both languages, not interface text
      ...(session && ['starting', 'running', 'waiting'].includes(session.state) ? [{ id: 'stop-run', label: t`停止当前运行`, keywords: 'stop cancel interrupt 停止 中断', icon: <IconSquare className="size-4 shrink-0 text-fg-3" />, run: () => { if (!sendSessionCommand(session.id, 'stop')) void api.cancelSession(session.id).catch((error) => ctx.onError(errorMessage(error, t({ message: '无法停止', context: 'workbench-stop-failed' })))); } }] : []),
      // i18n-ignore: search keywords in both languages, not interface text
      ...(session ? [{ id: 'archive-session', label: session.archivedAt ? t`恢复当前会话` : t`归档当前会话`, keywords: 'archive restore 归档 恢复', icon: <IconArchive className="size-4 shrink-0 text-fg-3" />, run: () => void sessionAction(session, 'archive') }] : []),
      ...ctx.pluginActions(),
      { id: 'open-settings', label: t`打开设置`, keywords: 'settings preferences', icon: <IconSettings className="size-4 shrink-0 text-fg-3" />, run: () => openSettingsAt() },
      // The palette and the settings navigation list the same pages, matching section keywords too.
      // i18n-ignore: search keywords in both languages, not interface text
      ...settingsSections.map(({ id, label, keywords, icon: Icon }) => ({ id: `settings:${id}`, label: t`设置：${label}`, keywords: `settings 设置 ${label} ${keywords}`, icon: <Icon className="size-4 shrink-0 text-fg-3" />, run: () => openSettingsAt(id) })),
    ];
  };
}
