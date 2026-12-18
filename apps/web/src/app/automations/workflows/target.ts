import type { Session } from '@contracts';

/** A worktree participant's workflow belongs to the project that created it. */
export function workflowTarget(projectId: string, session?: Session) {
  const origin = session?.origin;
  if (origin?.kind === 'call' && origin.groupId) {
    return { projectId: origin.workflowProjectId ?? projectId, runId: origin.groupId };
  }
  if (!session || session.projectId !== projectId || session.archivedAt || origin?.kind === 'call' || origin?.channel?.audience === 'public') return { projectId };
  return { projectId, sessionId: session.id };
}
