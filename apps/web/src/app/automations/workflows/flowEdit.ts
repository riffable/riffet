import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { WorkflowParticipant, WorkflowPlan } from '@contracts';
import { joinQuotes } from '../../session/quotes';

export interface EditScope {
  original: WorkflowPlan;
  base: WorkflowPlan;
  selection?: string[];
}

/** Layout, grants and execution input are local to the editor. */
export function flowCanvas(base: WorkflowPlan) {
  return JSON.stringify({
    name: base.name,
    parallel: base.parallel,
    steps: base.steps.map(({ position, ...step }) => step),
  });
}

export function flowEditContext(base: WorkflowPlan, selection: string[] | undefined, participants: WorkflowParticipant[]) {
  return {
    canvas: flowCanvas(base),
    selection: selection?.length ? JSON.stringify([...selection].sort()) : '',
    participants: participants.length ? JSON.stringify(participants.map((participant, index) => ({
      ...participant, role: index ? '@mention/' + index : '@current',
    }))) : '',
  };
}

export type FlowEditContext = ReturnType<typeof flowEditContext>;

/** A new thread needs instructions. A restored thread (null) only needs a fresh snapshot. */
export function flowEditPrompt(text: string, current: FlowEditContext, label: string, previous?: FlowEditContext | null) {
  const parts = previous === undefined ? [
    i18n._(msg`只设计流程，不执行步骤、修改文件或调用其他 Agent。讨论时用用户的语言简答。`),
    i18n._(msg`修改时以当前画布为准，只改必要部分。沿用已有分工，无需查询 agent_list。直接用 workflow_draft 提交完整方案，再用一句话说明改动。`),
  ] : [];
  const ids = current.selection;
  if (previous === null || ids !== (previous?.selection ?? '')) {
    parts.push(ids ? i18n._(msg`只修改 ${ids}，保留原 ID。`) : i18n._(msg`编辑范围恢复为整张画布。`));
  }
  if (current.canvas !== previous?.canvas) parts.push(current.canvas);
  if (previous === null || current.participants !== (previous?.participants ?? '')) {
    parts.push(`{"participants":${current.participants || '[]'}}`);
  }
  return parts.length ? joinQuotes([[label, ...parts].join('\n')], text) : text;
}

/** The editor, not the Agent, owns scope, plugin access, positions and the unselected part of the graph. */
export function mergeFlowEdit({ base, original, selection }: EditScope, draft: WorkflowPlan): WorkflowPlan | undefined {
  const updates = new Map(draft.steps.map(step => [step.id, step]));
  if (selection?.some(id => !updates.has(id))) return;
  const steps = selection ? base.steps.map(step => selection.includes(step.id) ? updates.get(step.id)! : step) : draft.steps;
  return {
    ...(selection ? base : draft), scope: original.scope, allowedPlugins: original.allowedPlugins, deliveryPlugins: original.deliveryPlugins,
    steps: steps.map(step => ({ ...step, position: base.steps.find(old => old.id === step.id)?.position })),
  };
}
