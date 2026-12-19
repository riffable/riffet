import { useRef, type RefObject } from 'react';
import { useLingui } from '@lingui/react/macro';
import { WORKFLOW_BUDGET, type AgentMention, type RoomSendRequest, type Session, type WorkflowParticipant, type WorkflowPlan } from '@contracts';
import { api, isAgentReference, isFileReference, isSessionReference, type AgentContextReference } from '@/lib/api';
import { isSessionDeleted, onSessionsDeleted } from '@/lib/session-deletion';
import { createStore, useStore } from '@/lib/store';
import { errorMessage, newId } from '@/lib/utils';
import { bindRoles } from '../automations/workflows/bindings';
import { rememberRun } from '../automations/workflows/sessionRuns';
import { mentionLabel } from './agentMentions';
import type { ComposerProps } from './composerTypes';

export interface CollaborationHost {
  main: AgentMention;
  session?: Pick<Session, 'id' | 'workItemId'>;
  create?: (clientSessionId: string, title: string) => Promise<Session>;
  room?: (body: RoomSendRequest) => Promise<unknown>;
}

export type CollaborationChoice = { mode: 'discussion' | 'parallel' | 'review' | 'swarm'; worktree?: boolean } | { mode: 'custom'; plan: WorkflowPlan; definitionId?: string; version?: number };
type Selection = { key: string; choice: CollaborationChoice; pinned: boolean; guests?: AgentContextReference[] };

// An editor round-trip unmounts the composer. Keep selections for this workbench only,
// scoped to the originating session (or the project while composing a first message).
const selections = createStore<{ recent: Selection[] }>({ recent: [] });
onSessionsDeleted(ids => selections.set(state => ({
  recent: state.recent.filter(item => !ids.includes(item.key)),
})));
function select(key: string, next?: Omit<Selection, 'key'>) {
  selections.set(state => {
    const recent = state.recent.filter(item => item.key !== key);
    if (next && !isSessionDeleted(key)) recent.unshift({ ...next, key });
    return { recent: recent.slice(0, WORKFLOW_BUDGET.keptRuns) };
  });
}

function participant(ref: AgentMention): WorkflowParticipant {
  return {
    agent: ref.memberId ? 'member/' + ref.memberId : [ref.backendId, ref.backendProfileId].filter(Boolean).join('/'),
    ...(ref.model && !ref.memberId ? { model: ref.model } : {}),
  };
}

export function useCollaborationLabels() {
  const { t } = useLingui();
  return { auto: t`自动`, discussion: t`自由讨论`, parallel: t`并行工作`, review: t`交叉审查`, swarm: t`自主协作` };
}

/** No selection keeps the original send path (including leading @ room routing) completely intact. */
export function useComposerCollaboration(props: ComposerProps, mounted: RefObject<boolean>) {
  const { t } = useLingui();
  const labels = useCollaborationLabels();
  const { collaboration: host, projectId, agentMentions: source } = props;
  const key = host?.session?.id ?? 'home:' + projectId;
  const current = useRef(key);
  current.current = key;
  const selected = useStore(selections, state => host && source ? state.recent.find(item => item.key === key) : undefined);
  const refs = props.references.filter(isAgentReference);
  const guests = refs.length ? refs : selected?.guests ?? [];
  const participants = host ? [host.main, ...guests].map(participant) : [];
  const pending = useRef<{ fingerprint: string; requestId: string; sessionId: string } | undefined>(undefined);
  const choice = selected?.choice;
  const choose = (next?: CollaborationChoice) => select(key, next && { choice: next, pinned: selected?.pinned ?? false, guests: selected?.guests });
  const pin = () => selected && select(key, { ...selected, pinned: !selected.pinned });
  const setGuest = (index: number, next: AgentContextReference) => {
    if (selected) select(key, { ...selected, guests: guests.map((ref, i) => i === index ? next : ref) });
  };

  const planFor = (mode: Exclude<CollaborationChoice['mode'], 'discussion' | 'custom'>): WorkflowPlan => {
    const group = mode === 'swarm' ? 'team' : undefined;
    const write = (choice?.mode === 'swarm' || choice?.mode === 'parallel') && choice.worktree;
    const first = participants[0]!;
    const review = mode === 'review';
    const steps = participants.map((target, index) => {
      const title = mentionLabel(index ? guests[index - 1]! : host!.main);
      const slot = index + 1;
      const count = participants.length;
      const prompt = review
        ? index === 0 ? t`独立核对需求与实现，给出可验证的缺陷和缺失的证据。` : t`从第 ${slot} 个独立视角查找遗漏和回归风险，给出具体位置和复现条件。`
        : group ? t`与同组成员分工调查。用 workflow_message 交换关键发现，必要时等待同伴回复。提交你负责部分的证据。`
          : t`并行处理任务中第 ${slot} / ${count} 份工作。按用户指定的分工执行，未指定时独立分析，说明结论和证据。`;
      return { ...target, title, id: 'participant-' + slot, prompt,
        ...(write ? { mode: 'work' as const, worktree: true } : { mode: 'consult' as const }),
        ...(group ? { group, dynamic: index === 0 } : {}) };
    });
    return { name: labels[mode], steps: [...steps, {
      ...first, id: 'summary', mode: 'consult', title: t`汇总`, dependsOn: steps.map(s => s.id),
      prompt: review ? t`交叉核对审查意见，去重并按严重程度排列，分开列出已验证的问题和仍需确认的内容。`
        : t`根据各方提供的证据回答用户的问题，说明分歧与未完成的部分。`,
    }] };
  };

  const submit: ComposerProps['onSubmit'] = async (input, files, context, onStored) => {
    if (!host || !selected || !choice || !source) return props.onSubmit(input, files, context, onStored);
    if (choice.mode === 'discussion' && (files.length || context.some(ref => !isAgentReference(ref)))) {
      props.onError(t`自由讨论仅接收文字和 Agent 提及，请改用协作流程或移除附件和其他引用。`);
      return false;
    }
    if (choice.mode !== 'custom' && !guests.length) {
      props.onError(t`请先添加参与者`);
      return false;
    }
    const attachments = files.length ? files.map(file => ({ id: file.id })) : undefined;
    const fileContext = context.filter(isFileReference).map(({ path, line }) => ({ path, ...(line !== undefined ? { line } : {}) }));
    const sessionReferences = context.filter(isSessionReference).map(({ sessionId, fromRunId }) => ({
      kind: 'session' as const,
      sessionId,
      ...(fromRunId ? { fromRunId } : {}),
    }));
    try {
      const plan = choice.mode === 'discussion' ? undefined
        : choice.mode === 'custom' ? bindRoles(choice.plan, participants) : planFor(choice.mode);
      if (plan) {
        if (input.length > WORKFLOW_BUDGET.promptChars) {
          const max = WORKFLOW_BUDGET.promptChars;
          throw new Error(t`本次输入最多 ${max} 个字符`);
        }
        for (const step of plan.steps) {
          if (!step.agent) continue;
          const title = step.title;
          if (step.agent.startsWith('member/')) {
            const member = source.members?.find(item => item.id === step.agent?.slice('member/'.length));
            if (!member || member.archivedAt || source.serverId || (step.mode === 'work' && !member.capabilities.workspace)) {
              throw new Error(t`${title} 的成员不可用或没有相应权限`);
            }
            continue;
          }
          const entry = source.backends.find(b => b.backendId === step.agent?.split('/')[0]);
          if (!entry?.available) throw new Error(t`${title} 的 Agent 当前不可用`);
          if (step.mode !== 'work' && !entry.capabilities.consultPermission) throw new Error(t`${title} 的 Agent 缺少只读模式`);
          if ((step.group || step.dynamic) && !entry.capabilities.supportsRiffetTools) throw new Error(t`${title} 的 Agent 缺少协作工具`);
        }
      }
      const fingerprint = JSON.stringify([key, host.main, input, plan, guests, attachments, fileContext, sessionReferences]);
      if (pending.current?.fingerprint !== fingerprint) pending.current = { fingerprint, requestId: newId(), sessionId: newId() };
      const { requestId, sessionId } = pending.current;
      const session = host.session ?? await host.create!(sessionId, input.trim().split('\n')[0]!.slice(0, WORKFLOW_BUDGET.historyPreviewChars));
      if (plan) {
        const run = await api.startWorkflow({
          projectId,
          sessionId: session.id,
          workItemId: session.workItemId,
          requestId,
          input,
          plan,
          ...(attachments ? { attachments } : {}),
          ...(fileContext.length ? { context: fileContext } : {}),
          ...(sessionReferences.length ? { references: sessionReferences } : {}),
        });
        rememberRun(run);
      } else {
        const targets = guests.map(({ kind: _kind, ...mention }) => mention);
        const request = { commandId: requestId, text: input, targets, includeMain: true };
        if (host.room) await host.room(request);
        else await api.sendRoomMessage(session.id, request);
      }
      pending.current = undefined;
      onStored?.();
      if (selections.get().recent.find(item => item.key === key) === selected) {
        if (!host.session || !selected.pinned) select(key);
        if (selected.pinned) select(session.id, { choice, pinned: true, guests });
      }
      if (!host.session && mounted.current && current.current === key) props.onOpenReferenceSession?.(session.id);
      return true;
    } catch (error) {
      if (mounted.current && current.current === key) props.onError(errorMessage(error, t`无法发起协作`));
      return false;
    }
  };
  return { submit, choice, choose, pin, pinned: Boolean(selected?.pinned), guests, participants, setGuest };
}
