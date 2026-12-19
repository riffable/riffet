import { useCallback } from 'react';
import type { WorkflowParticipant, WorkflowPlan } from '@contracts';
import { newId } from '@/lib/utils';
import type { Draft } from './WorkflowEditor';
import { useStores } from '../../state/stores';

export interface CollaborationTarget {
  visitId?: string;
  draft?: Draft;
  projectId?: string;
  sessionId?: string;
  runId?: string;
  participants?: WorkflowParticipant[];
  create?: boolean;
  onUse?: (plan: WorkflowPlan) => void;
}

/** Callbacks belong to the current visit only, never the URL, the history snapshot or persistent preferences. */
export function useCollaborationNavigation() {
  const { ui, nav } = useStores();
  return useCallback((target: CollaborationTarget) => {
    void nav.navigate(() => {
      nav.openPage('collaborations');
      nav.set({
        collaborationProjectId: target.projectId,
        collaborationRunId: target.runId,
        collaborationDefId: target.draft?.definition?.id,
      });
      ui.set({ collaboration: { ...target, visitId: newId() } });
      ui.setMobileSidebar(false);
    });
  }, [nav, ui]);
}
