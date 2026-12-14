import { useLingui } from '@lingui/react/macro';
import { DEFAULT_AGENT_MEMBER_ID } from '@contracts';
import { IconFolderPlus, IconSquareTerminal } from '@/components/icons';
import { api } from '@/lib/api';
import { promptDialog } from '@/lib/dialogs';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { useLayoutEffect, useState, type ReactNode } from 'react';
import { mainSessionIdOf } from '@/lib/project-family';
import { ResumeInTerminalDialog } from './ResumeInTerminalDialog';
import { Header, type HeaderSlots } from './Header';
import type { UiStore } from './state/uiStore';
import { useLists, useNav, useStores, useUi } from './state/stores';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import { useSidebarViews } from './panels/useSidebarViews';
import { terminalOfTab } from './panels/panelTabs';
import { useDeletionLoading } from './SessionDeletion';
import { canToggleCallListed } from './useSidebarSessions';

/**
 * The panel toggles the header, the session info and the palette share. With [tab] (变更, 文件):
 * asking for the tab already showing closes the panel. Without: the panel button, which stands for
 * everything but the shells (those have the terminal button) — it closes a panel showing a view or
 * the start page, and otherwise shows the last of those.
 */
export function togglePanelTab(ui: UiStore, tab?: string) {
  const { panelOpen, panelTab, panelTabs } = ui.get();
  if (tab) {
    if (panelOpen && panelTab === tab) ui.setPanelOpen(false);
    else ui.openPanelTab(tab);
    return;
  }
  if (panelOpen && !terminalOfTab(panelTab)) { ui.setPanelOpen(false); return; }
  const last = panelTab && !terminalOfTab(panelTab) ? panelTab : [...panelTabs].reverse().find((key) => !terminalOfTab(key));
  if (last) ui.openPanelTab(last); else ui.openStartTab();
}

/**
 * The header of a conversation (or of the project home when `sessionId` is empty). It reads the
 * panel and dock state itself, so toggling them re-renders only this, not the page around it.
 * A stable component type: a parent that rebuilds its `renderHeader` callback does not remount it.
 */
export function WorkbenchHeader({ sessionId, projectId: explicitProjectId, hidePanelToggle = false, slots, center }: { sessionId?: string; projectId?: string; hidePanelToggle?: boolean; slots?: HeaderSlots; center?: ReactNode }) {
  const { t } = useLingui();
  const { ui, handlers, lists, nav } = useStores();
  const desktop = !useMediaQuery(MOBILE_LAYOUT_QUERY);
  const navProjectId = useNav((state) => state.projectId);
  const session = useLists((state) => sessionId ? state.sessions.find((item) => item.id === sessionId) : undefined);
  const projectId = explicitProjectId ?? session?.projectId ?? navProjectId;
  const project = useLists((state) => state.projects.find((item) => item.id === projectId));
  const quickChat = project?.system === 'quick-chat';
  const originProject = useLists((state) => state.projects.find((item) => item.id === project?.worktree?.originProjectId));
  // Resumed in a terminal it would start without the 助理's own prompt and isolation (docs/ASSISTANT.md §4).
  // None of the 个人助理's or team members' conversations is listed, tabbed or resumed outside its launch.
  const assistantOwned = project?.system === 'assistant' || Boolean(session?.agentMemberId);
  const canToggleListed = useLists((state) => canToggleCallListed(session, state.sessions, state.projects));
  const deletable = useLists((state) => state.sessionDelete);
  const deleting = useDeletionLoading(sessionId ?? '');
  const sidebarCollapsed = useUi((state) => state.sidebarCollapsed);
  const panelOpen = useUi((state) => state.panelOpen);
  const panelTab = useUi((state) => state.panelTab);
  const sidebarViews = useSidebarViews(project, sessionId);
  const terminalShown = panelOpen && terminalOfTab(panelTab) !== undefined;
  const infoSessionId = useUi((state) => state.sessionInfoSessionId);
  const infoOpen = Boolean(sessionId && infoSessionId === sessionId);
  const selectedMemberId = useNav((state) => state.memberId);
  const teamMembers = useLists((state) => state.teamMembers);
  const activeMember = session?.agentMemberId
    ? teamMembers.find((item) => item.id === session.agentMemberId)
    : selectedMemberId
      ? teamMembers.find((item) => item.id === selectedMemberId)
      : project?.agentMemberId
        ? teamMembers.find((item) => item.id === project.agentMemberId)
        : project?.system === 'assistant'
          ? (teamMembers.find((item) => !item.archivedAt && item.projectId === project.id)
            ?? teamMembers.find((item) => item.id === DEFAULT_AGENT_MEMBER_ID))
          : undefined;
  const isAssistantMain = Boolean(
    (project && session && mainSessionIdOf(project) === session.id)
    || (activeMember && activeMember.sessionMode === 'continuous' && session && activeMember.mainSessionId === session.id),
  );
  // The popover describes one session; close it when switching away from that session.
  useLayoutEffect(() => {
    if (sessionId && ui.get().sessionInfoSessionId === sessionId) {
      ui.setSessionInfoOpen(undefined, false);
    }
  }, [ui, sessionId]);
  const [resumeOpen, setResumeOpen] = useState(false);
  return (
    <>
    <Header
      center={center}
      project={quickChat ? undefined : project}
      originProject={quickChat ? undefined : originProject}
      quickChat={quickChat}
      session={session}
      sidebarCollapsed={desktop && sidebarCollapsed}
      onExpandSidebar={() => ui.setSidebarCollapsed(false)}
      onOpenMobileSidebar={() => ui.setMobileSidebar(true)}
      panelTab={panelOpen && !terminalShown ? (quickChat ? 'model-chat' : panelTab) : undefined}
      panelOffered={!hidePanelToggle && (quickChat ? Boolean(session || center) : (project?.system !== 'assistant' || sidebarViews.length > 0))}
      onTogglePanel={(tab) => {
        if (quickChat) { ui.setPanelOpen(!ui.get().panelOpen); return; }
        togglePanelTab(ui, tab);
      }}
      terminalOpen={terminalShown}
      infoOpen={infoOpen}
      onInfoOpenChange={(open) => ui.setSessionInfoOpen(sessionId, open)}
      onToggleTerminal={() => handlers.toggleTerminal()}
      onOpenMemberConfig={(memberId) => handlers.openMemberConfig(memberId)}
      {...(session ? {
        // Member topics and fresh runs can be renamed; tags and pins only apply to global sidebar lists.
        ...(isAssistantMain ? {} : { onRename: () => handlers.sessionAction(session, 'rename') }),
        ...(assistantOwned ? {} : {
          onEditTags: () => handlers.sessionAction(session, 'tags'),
          onTogglePin: () => handlers.sessionAction(session, 'pin'),
          ...(canToggleListed ? { onToggleListed: () => handlers.sessionAction(session, 'listed') } : {}),
        }),
        onToggleArchive: () => handlers.sessionAction(session, 'archive'),
        ...(deletable ? { onDelete: () => handlers.sessionAction(session, 'delete'), deleteDisabled: deleting } : {}),
      } : {})}
      {...slots}
      menu={[
        ...(slots?.menu ?? []),
        ...(session && session.kind === 'native' && !session.archivedAt && !quickChat && !assistantOwned && session.nativeSessionId && !session.terminalHold ? [{ id: 'resume-in-terminal', icon: <IconSquareTerminal />, label: t`在终端恢复…`, onSelect: () => setResumeOpen(true) }] : []),
        ...(project?.system === 'task-workspace' && session ? [{
          id: 'promote-project', icon: <IconFolderPlus />, label: t`保存为项目`, onSelect: () => {
            void (async () => {
              const name = await promptDialog({ title: t`保存为项目`, initial: session.title, confirmLabel: t`保存` });
              if (!name?.trim()) return;
              try {
                const saved = await api.promoteProject(project.id, name.trim());
                lists.upsertProject(saved);
                nav.rememberTaskProject(saved.id);
              } catch (error) { toast.error(errorMessage(error, t`无法保存项目`)); }
            })();
          },
        }] : []),
      ]}
    />
    {session && <ResumeInTerminalDialog open={resumeOpen} onOpenChange={setResumeOpen} session={session} />}
    </>
  );
}
