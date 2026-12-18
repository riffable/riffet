import { useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { WORKFLOW_BUDGET, type Session, type WorkflowDefinition, type WorkflowParticipant, type WorkflowPlan } from '@contracts';
import { IconPlay } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, Textarea } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { api } from '@/lib/api';
import { useDiscardGuard } from '@/lib/dialogs';
import { errorMessage, newId } from '@/lib/utils';
import { useLists } from '../../state/stores';
import { ServerTag } from '../../useServerLabel';
import { Assignee, isRole, useEligibleTargets } from './StepForm';
import { bindRoles } from './bindings';
import { rememberRun } from './sessionRuns';

interface StartProps {
  projectId: string;
  plan: WorkflowPlan;
  definition?: WorkflowDefinition;
  session?: Session;
  participants: WorkflowParticipant[];
  initialInput?: string;
  imported?: boolean;
  onRun: (id: string) => void;
  onClose: () => void;
  onBusy: (busy: boolean) => void;
}

export function StartCollaboration({ projectId, plan, definition, session, participants, initialInput = '', imported, onRun, onClose, onBusy }: StartProps) {
  const { t } = useLingui();
  const project = useLists(s => s.projects.find(p => p.id === projectId));
  const { canRun } = useEligibleTargets(projectId);
  const [input, setInput] = useState(initialInput);
  const [busy, setBusy] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [error, setError] = useState('');
  const [bindings, setBindings] = useState(() => {
    if (participants.length || !session?.backendId) return participants;
    const agent = session.agentMemberId ? 'member/' + session.agentMemberId
      : [session.backendId, session.backendProfileId].filter(Boolean).join('/');
    return [{ agent, model: session.model }];
  });
  const request = useRef<{ fingerprint: string; id: string }>(undefined);
  const guard = useDiscardGuard(input !== initialInput, busy);
  const roles = Array.from(new Set(plan.steps.flatMap(step => step.agent && isRole(step.agent) ? [step.agent] : [])));
  const indexOf = (role: string) => role === '@current' ? 0 : Number(role.slice('@mention/'.length));
  const invalidRole = roles.some(role => role !== '@current' &&
    (!/^@mention\/[1-9]\d*$/.test(role) || indexOf(role) > WORKFLOW_BUDGET.steps));
  const missing = invalidRole || roles.some(role => !bindings[indexOf(role)]?.agent);
  const resolved = !missing && roles.length ? bindRoles(plan, bindings) : plan;
  const unavailable = resolved.steps.find(step => !canRun(step));
  const direct = plan.steps.filter(step => step.mode === 'work' && !step.worktree).map(step => step.title).join(', ');
  const isolated = plan.steps.filter(step => step.worktree).map(step => step.title).join(', ');
  const start = async () => {
    if (busy || missing || unavailable || (imported && !reviewed)) return;
    const body = {
      projectId, input,
      ...(session ? { sessionId: session.id, workItemId: session.workItemId } : {}),
      ...(definition && !roles.length ? { definitionId: definition.id, version: definition.version } : { plan: resolved }),
    };
    const fingerprint = JSON.stringify(body);
    if (request.current?.fingerprint !== fingerprint) request.current = { fingerprint, id: newId() };
    setBusy(true);
    onBusy(true);
    setError('');
    try {
      const run = await api.startWorkflow({ ...body, requestId: request.current.id });
      rememberRun(run);
      onRun(run.id);
    } catch (err) {
      setError(errorMessage(err, t`无法启动协作`));
    } finally {
      setBusy(false);
      onBusy(false);
    }
  };
  return <Dialog open onOpenChange={open => { if (!open) guard.close(onClose); }}>
    <DialogContent size="form" mobileSheet>
      <DialogHeader>
        <DialogTitle>{t`发起协作`}</DialogTitle>
        <DialogDescription className="flex min-w-0 items-center gap-1.5">
          <span className="truncate">{plan.name} · {project?.name}</span>
          <ServerTag objectId={projectId} />
        </DialogDescription>
      </DialogHeader>
      <DialogBody>
        <fieldset disabled={busy} className="min-w-0 space-y-4">
          <Field label={t`任务内容`} hint={t`所有参与者都会收到，仅用于本次运行。`}>
            <Textarea autoFocus rows={4} value={input} maxLength={WORKFLOW_BUDGET.promptChars}
              placeholder={t`这次要做什么？`} onChange={event => setInput(event.target.value)} />
          </Field>
          {invalidRole && <Notice tone="danger">{t`请先修正步骤中的参与者编号。`}</Notice>}
          {!invalidRole && roles.map(role => {
            const n = indexOf(role);
            const steps = plan.steps.filter(step => step.agent === role);
            const mode = steps.some(step => step.mode === 'work') ? 'work' : 'consult';
            const target = bindings[n] ?? { agent: '' };
            return <div key={role} className="space-y-2 edge-t pt-3">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="text-sm font-medium">{n ? t`第 ${n} 位提及的 Agent` : t`当前 Agent`}</span>
                <span className="break-words text-xs text-fg-3">{steps.map(s => s.title).join(' · ')}</span>
              </div>
              <Assignee projectId={projectId} step={{ ...target, mode }} patch={patch => {
                const next = bindings.slice();
                next[n] = { ...target, ...patch };
                setBindings(next);
              }} />
            </div>;
          })}
          {direct && <Notice tone="warning">{t`可直接修改项目文件的步骤：${direct}`}</Notice>}
          {isolated && <Notice>{t`以下步骤使用独立的 Worktree，从 Git HEAD 开始：${isolated}`}</Notice>}
          {imported && <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={reviewed} onCheckedChange={value => setReviewed(value === true)} />
            {t`已核对导入的指令、执行者和权限`}
          </label>}
          {unavailable && <Notice tone="warning">{t`「${unavailable.title}」的执行者不可用或权限不足。`}</Notice>}
          {error && <Notice tone="danger">{error}</Notice>}
        </fieldset>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" disabled={busy} onClick={() => guard.close(onClose)}>{t`取消`}</Button>
        <Button variant="primary" disabled={missing || Boolean(unavailable) || (imported && !reviewed)} busy={busy} onClick={start}>
          <IconPlay />{t`开始运行`}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
