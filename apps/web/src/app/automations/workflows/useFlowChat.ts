import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { Session, WorkflowParticipant, WorkflowPlan } from '@contracts';
import { api, type NativeSessionCreateInput, type NativeSessionCreateResult } from '@/lib/api';
import { errorMessage, newId } from '@/lib/utils';
import type { AgentModelValue } from '../../session/agentModelChoice';
import { isUncertainRequest } from '../../session/nativeOutbox';
import { useLists, useStores } from '../../state/stores';
import { flowCanvas, flowEditContext, flowEditPrompt, mergeFlowEdit, type EditScope, type FlowEditContext } from './flowEdit';
import { ensurePositions } from './graphOps';

interface Proposal { plan: WorkflowPlan; original: WorkflowPlan; createdAt: string }

/** The editor keeps the conversation across panel visits. Closing the panel detaches only the transcript. */
export function useFlowChat(projectId: string, editorId: string, plan: WorkflowPlan, selectedIds: string[], participants: WorkflowParticipant[]) {
  const { t } = useLingui();
  const { lists } = useStores();
  const sessions = useLists(s => s.sessions);
  const history = useMemo(() => sessions.filter(item => !item.archivedAt && item.projectId === projectId &&
    item.origin?.workflowEditorId === editorId).sort((a, b) => (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt)),
    [sessions, projectId, editorId]);
  type Thread = Pick<NativeSessionCreateResult, 'session'> & Partial<Pick<NativeSessionCreateResult, 'run'>>;
  const [thread, setThread] = useState<Thread | undefined>(() => history[0] && { session: history[0] });
  const sessionId = thread?.session.id;
  const session = sessionId ? sessions.find(item => item.id === sessionId && !item.archivedAt) : undefined;
  // An old proposal is available on demand. It may predate manual edits or have been discarded.
  const restoring = useRef(Boolean(thread));
  const [offered, setOffered] = useState(false);
  const [choice, setChoice] = useState<AgentModelValue>();
  const [scoped, setScoped] = useState(true);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);
  const [proposal, setProposal] = useState<Proposal>();
  const [applied, setApplied] = useState<Proposal>();
  const proposalFresh = Boolean(proposal && flowCanvas(proposal.original) === flowCanvas(plan));
  const mergePositions = useCallback((candidate: WorkflowPlan) => {
    const positions = new Map(plan.steps.filter(s => s.position).map(s => [s.id, s.position]));
    return ensurePositions({
      ...candidate,
      steps: candidate.steps.map(step => ({ ...step, position: positions.get(step.id) ?? step.position })),
    });
  }, [plan.steps]);
  const preview = useMemo(
    () => (!offered && proposalFresh && proposal ? mergePositions(proposal.plan) : undefined),
    [offered, proposalFresh, proposal, mergePositions],
  );
  const scope: EditScope = { original: plan, base: preview ?? plan, selection: scoped && selectedIds.length ? selectedIds : undefined };
  const context = useMemo(() => flowEditContext(scope.base, scope.selection, participants), [scope.base, scope.selection, participants]);
  const submitted = useRef<EditScope & { context?: FlowEditContext }>(scope);
  const seen = useRef<string | undefined>(undefined);
  const pending = useRef<NativeSessionCreateInput | undefined>(undefined);
  const reading = useRef<AbortController | undefined>(undefined);
  const [uncertain, setUncertain] = useState(false);
  useEffect(() => () => reading.current?.abort(), []);

  const composePrompt = (text: string) => flowEditPrompt(text, context, t`协作画布`, sessionId ? submitted.current.context ?? null : undefined);
  const recordScope = () => {
    reading.current?.abort();
    restoring.current = false;
    if (offered || !proposalFresh) setProposal(undefined);
    setOffered(false);
    submitted.current = { ...scope, context };
    setError('');
  };
  const start = async (text: string, target: AgentModelValue, approval: string) => {
    if (creating) return false;
    if (!pending.current) {
      recordScope();
      pending.current = {
        projectId, workflowEditorId: editorId, clientSessionId: newId(), backendId: target.backendId, backendProfileId: target.profileId,
        title: text.trim().split('\n')[0]?.slice(0, 100) || t`AI 编辑`, model: target.model || undefined, approval,
        initialMessage: { commandId: newId(), text: composePrompt(text) },
      };
    }
    setCreating(true);
    setError('');
    try {
      const result = await api.createNativeSession(pending.current);
      pending.current = undefined;
      lists.upsertSession(result.session);
      setThread(result);
      setUncertain(false);
      return true;
    } catch (failure) {
      const unknown = isUncertainRequest(failure);
      if (!unknown) pending.current = undefined;
      setUncertain(unknown);
      setError(unknown ? t`暂时无法确认是否已发送，请先检查状态` : errorMessage(failure, t`无法创建会话`));
      return false;
    } finally { setCreating(false); }
  };

  const settled = useCallback(async () => {
    if (!sessionId) return;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;
    const { signal } = controller;
    const source = submitted.current;
    try {
      const { draft } = await api.sessionWorkflows(sessionId, signal);
      if (signal.aborted || !draft || draft.projectId !== projectId || draft.sessionId !== sessionId || seen.current === draft.createdAt) return;
      // The Agent already knows its own proposal. Discarding it or masking changes will sync the actual canvas.
      if (source.context) submitted.current = { ...source, context: { ...source.context, canvas: flowCanvas(draft.plan) } };
      const merged = mergeFlowEdit(source, draft.plan);
      if (!merged) throw new Error(t`选中的步骤发生了增删，请改用整张画布编辑。`);
      if (source.selection) await api.validateWorkflow(projectId, { ...merged, allowedPlugins: undefined, deliveryPlugins: undefined }, signal);
      if (signal.aborted) return;
      seen.current = draft.createdAt;
      setOffered(restoring.current);
      setProposal({ original: source.original, plan: ensurePositions(merged), createdAt: draft.createdAt });
      setError('');
    } catch (failure) {
      if (!signal.aborted) setError(errorMessage(failure, t`无法读取协作`));
    }
  }, [projectId, sessionId, t]);

  const discard = () => { setProposal(undefined); setOffered(false); };
  const apply = () => {
    setApplied(proposal);
    discard();
  };
  const sourceDraft = sessionId && applied && flowCanvas(applied.plan) === flowCanvas(plan) && applied.createdAt === seen.current
    ? { sessionId, createdAt: applied.createdAt } : undefined;
  const open = (item?: Session) => {
    if (item && (item.id === sessionId || !history.includes(item))) return;
    reading.current?.abort();
    seen.current = undefined;
    restoring.current = !!item;
    submitted.current = { original: plan, base: plan };
    setThread(item ? { session: item } : undefined);
    setApplied(undefined);
    setError('');
    discard();
  };
  return {
    session, initialRun: thread?.run, choice, setChoice, start, creating, uncertain,
    history, open, reset: () => open(), offered: offered && proposalFresh, show: () => setOffered(false),
    scoped, setScoped, preview, discard, apply, settled, recordScope, composePrompt,
    sourceDraft, saved: () => setApplied(undefined),
    error: error || (proposal && !proposalFresh ? t`画布已变化，请让 Agent 根据最新画布调整。` : ''),
    setError, onSessionChanged: lists.upsertSession,
  };
}
