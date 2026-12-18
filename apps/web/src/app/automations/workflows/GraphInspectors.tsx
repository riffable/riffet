import { useLingui } from '@lingui/react/macro';
import type { WorkflowPlan } from '@contracts';
import { IconLink, IconPlus, IconTrash2 } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Field, Select } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { connect, deleteItems, graphEdges, type GraphEdge } from './graphOps';
import { useVerdicts } from './shared';

export function EdgeInspector({ plan, edge, replace, insert, remove }: {
  plan: WorkflowPlan; edge: GraphEdge; replace: (next: WorkflowPlan) => void; insert: () => void; remove: () => void;
}) {
  const { t } = useLingui();
  const verdicts = useVerdicts();
  const { source, target, kind } = edge;
  const repeat = kind === 'repeat';
  const current = plan.steps.find(s => s.id === target)!;
  const endpoint = (from: boolean) => {
    const label = from ? t`来源步骤` : t`目标步骤`;
    const change = (id: string) => connect(plan, from ? id : source, from ? target : id, edge);
    return <Field label={label}><Select label={label} value={from ? source : target}
      options={plan.steps.map(s => ({ value: s.id, label: s.title || t`未命名步骤`, disabled: !change(s.id) }))}
      onChange={id => { const next = change(id); if (next) replace(next); }} /></Field>;
  };
  return <div className="space-y-4">
    {endpoint(true)}
    {endpoint(false)}
    {repeat ? <Notice>{t`重复条件和次数在来源步骤中调整。`}</Notice> : <>
      <Field label={t`执行条件`} hint={t`目标步骤会收到来源步骤的结果。`}>
        <Select label={t`执行条件`} value={kind === 'condition' ? current.when!.verdict : ''} disabled={Boolean(current.when && kind === 'dependency')}
          options={[{ value: '', label: t`无条件` }, ...verdicts]}
          onChange={value => {
            const verdict = verdicts.find(v => v.value === value)?.value;
            const dependsOn = (current.dependsOn ?? []).filter(id => id !== source);
            if (!verdict) dependsOn.push(source);
            const step = { ...current, dependsOn, when: verdict ? { stepId: source, verdict } : undefined };
            replace({ ...plan, steps: plan.steps.map(s => s === current ? step : s) });
          }} />
      </Field>
      {kind === 'dependency' && <Button className="w-full" onClick={insert}><IconPlus />{t`插入步骤`}</Button>}
    </>}
    <Button variant="danger-ghost" className="w-full" onClick={remove}><IconTrash2 />{t`删除连线`}</Button>
  </div>;
}

export function DeleteSelection({ plan, nodes, edges, apply, close }: {
  plan: WorkflowPlan; nodes: string[]; edges: GraphEdge[]; apply: (next: WorkflowPlan) => void; close: () => void;
}) {
  const { t } = useLingui();
  const affected = graphEdges(plan).filter(e => nodes.includes(e.source) || nodes.includes(e.target) || edges.some(s => s.id === e.id));
  const plain = deleteItems(plan, nodes, edges, false);
  const bridge = deleteItems(plan, nodes, edges, true);
  const name = (id: string) => plan.steps.find(s => s.id === id)?.title || t`未命名步骤`;
  const n = nodes.length;
  const cut = affected.some(e => e.kind === 'condition' && !nodes.includes(e.target));
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent size="confirm" aria-describedby={undefined}>
      <DialogHeader><DialogTitle>{n === 1 ? t`删除「${name(nodes[0]!)}」？` : n ? t`删除 ${n} 个步骤？` : t`删除连线？`}</DialogTitle></DialogHeader>
      <DialogBody className="space-y-3">
        <div className="max-h-52 space-y-1.5 overflow-y-auto text-sm text-fg-2">
          {affected.map(e => <p key={e.id} className="break-words">{[name(e.source), e.label, name(e.target)].filter(Boolean).join(' → ')}</p>)}
        </div>
        {cut && <Notice tone="warning">{t`移除条件后，目标步骤将不再检查这项结论。`}</Notice>}
        {!plain && !bridge && <Notice tone="warning">{t`请先调整受影响的重复条件。`}</Notice>}
      </DialogBody>
      <DialogFooter className="flex-wrap">
        <Button variant="ghost" onClick={close}>{t`取消`}</Button>
        {plain && <Button variant={bridge ? 'danger-ghost' : 'danger'} onClick={() => apply(plain)}>{bridge ? t`仅删除` : t`删除`}</Button>}
        {bridge && <Button variant="primary" onClick={() => apply(bridge)}><IconLink />{t`删除并连接前后步骤`}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
