import { useStore } from '@/lib/store';
import { useStores } from '../state/stores';
import type { TabEntry, TabsState } from './tabsStore';
import { activeSessionIdOf } from '../workspace/workspaceStore';
import type { WorkspaceState } from '../workspace/types';

function projectTabsState(state: WorkspaceState): TabsState {
  const tabs: TabEntry[] = [];
  for (const pane of state.panes) {
    for (const tab of pane.tabs) {
      if (tab.kind === 'session') tabs.push({ sessionId: tab.sessionId, preview: tab.preview });
    }
  }
  return {
    style: state.tabStyle,
    openMode: state.openMode,
    newMode: state.newMode,
    tabs,
    anchor: activeSessionIdOf(state),
  };
}

let lastSource: WorkspaceState | undefined;
let lastProjected: TabsState | undefined;

function toTabsState(state: WorkspaceState): TabsState {
  if (state === lastSource && lastProjected) return lastProjected;
  lastSource = state;
  lastProjected = projectTabsState(state);
  return lastProjected;
}

export const useTabs = <S,>(selector: (state: TabsState) => S, isEqual?: (a: S, b: S) => boolean): S =>
  useStore(useStores().workspace, (state) => selector(toTabsState(state)), isEqual);
