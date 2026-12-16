import { useEffect } from 'react';
import { runTakenHostCommand } from '@/plugins/hostCommands';
import { useStores } from './state/stores';
import { matchIndex, matches } from './shortcuts';
import { isPageOpen } from './tabs/tabsStore';
import { activeSessionIdOf, shouldShowPaneTabs } from './workspace/workspaceStore';

/**
 * ⌘N and the palette's 新建会话 are requests to write: once [navigation] has reached the new-session page
 * (a leave guard can hold it, or turn it down), its composer takes focus as soon as it is on the page.
 * No other way onto the page moves focus there.
 */
export function focusNewSessionComposer(navigation: Promise<boolean>) {
  void navigation.then((arrived) => {
    if (!arrived) return;
    let frames = 0;
    const step = () => {
      const field = document.querySelector<HTMLTextAreaElement>('textarea[data-composer-input][data-composer-variant="hero"]');
      field?.focus({ preventScroll: true });
      if ((!field || document.activeElement !== field) && ++frames < 30) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

/**
 * Answers the workbench's shortcuts. Which keys they are is the table's (`shortcuts/`, rebindable in
 * settings); this only says what each does. Tab & pane shortcuts act on the active workspace pane.
 */
export function useGlobalShortcuts(desktop: boolean, newSession: () => Promise<boolean>) {
  const { nav, ui, workspace, handlers } = useStores();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const once = (run: () => void) => { event.preventDefault(); if (!event.repeat) run(); };
      const inTerminal = document.activeElement instanceof Element && Boolean(document.activeElement.closest('[data-terminal]'));
      if (matches(event, 'toggleTerminal')) return once(() => { if (!runTakenHostCommand('toggleTerminal')) void nav.navigate(() => handlers.toggleTerminal()); });
      if (matches(event, 'commandPalette')) return once(() => ui.openPalette());
      // When the terminal owns focus, pass control/alt chords (Ctrl+K, Ctrl+B, Alt+W, etc.)
      // through to the shell/TUI instead of hijacking them for workbench navigation.
      if (inTerminal) return;
      if (matches(event, 'search')) return once(() => ui.openSearch());
      if (matches(event, 'toggleSidebar')) return once(() => { if (desktop) ui.setSidebarCollapsed((value) => !value); else ui.setMobileSidebar((value) => !value); });
      if (!desktop) return;
      if (matches(event, 'sessionInfo')) {
        event.preventDefault();
        const currentSessionId = nav.get().sessionId;
        const targetId = currentSessionId ? (activeSessionIdOf(workspace.get()) || currentSessionId) : '';
        if (!event.repeat && targetId && !isPageOpen(nav.get())) {
          ui.setSessionInfoOpen(targetId, ui.get().sessionInfoSessionId !== targetId);
        }
        return;
      }
      if (matches(event, 'newSession')) return once(() => focusNewSessionComposer(newSession()));
      const pageOpen = isPageOpen(nav.get());
      const onSession = Boolean(nav.get().sessionId);
      if (!pageOpen && onSession && matches(event, 'paneSplit')) return once(() => workspace.splitCurrent());
      if (!pageOpen && onSession && matches(event, 'paneFocusPrev')) return once(() => workspace.stepPane(-1));
      if (!pageOpen && onSession && matches(event, 'paneFocusNext')) return once(() => workspace.stepPane(1));
      const state = workspace.get();
      const activePane = state.panes.find((pane) => pane.id === state.activePaneId) ?? state.panes[0];
      const tabsVisible = Boolean(activePane && shouldShowPaneTabs(state, activePane));
      if (!tabsVisible && state.tabStyle === 'off') return;
      const goTo = matchIndex(event, 'tabGoTo');
      if (goTo >= 0) { event.preventDefault(); workspace.goTo(goTo + 1); return; }
      if (matches(event, 'tabLast')) { event.preventDefault(); workspace.goTo(9); return; }
      if (matches(event, 'tabPrevious')) { event.preventDefault(); workspace.step(-1); return; }
      if (matches(event, 'tabNext')) { event.preventDefault(); workspace.step(1); return; }
      if (matches(event, 'tabClose')) return once(() => {
        if (pageOpen || !onSession || !activePane) return;
        if (activePane.activeTabId) workspace.closeTab(activePane.id, activePane.activeTabId);
        else if (nav.get().sessionId) workspace.close(nav.get().sessionId);
      });
      if (matches(event, 'tabReopen')) return once(() => workspace.reopenClosedTab(activePane?.id));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [desktop, nav, ui, workspace, newSession]);
}
