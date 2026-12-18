import { useLingui } from '@lingui/react/macro';
import { workflowDependencies as predecessors } from '@contracts';
import type { NativeBackendId, WorkflowPlan, WorkflowRun, WorkflowStep } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconArrowDown, IconAtSign, IconBot, IconCheck, IconRepeat, IconUser } from '@/components/icons';
import { ListRow } from '@/components/ui/list-row';
import { Notice } from '@/components/ui/notice';
import { useBackendLabel } from '@/lib/backends';
import { cn } from '@/lib/utils';
import { useLists } from '../../state/stores';
import { MemberAvatar } from '../../team/MemberAvatar';
import { current, Status, useVerdicts } from './shared';

/** Render independent steps side by side. Repeat edges are annotations, not blocking dependencies. */
function layout(plan: WorkflowPlan) {
  const placed = new Set<string>();
  const rows: WorkflowStep[][] = [];
  while (placed.size < plan.steps.length) {
    const next = plan.steps.filter(s => !placed.has(s.id) && predecessors(s).every(id => placed.has(id)));
    if (!next.length) {
      rows.push(plan.steps.filter(s => !placed.has(s.id)));
      return { rows, invalid: true };
    }
    rows.push(next);
    next.forEach(s => placed.add(s.id));
  }
  return { rows, invalid: false };
}

/** Each lane has an equal share of the width, including its gutters. On narrow screens use dependency labels. */
function Links({ above, below }: { above: WorkflowStep[]; below: WorkflowStep[] }) {
  const lanes = Math.max(above.length, below.length);
  if (lanes === 1 || lanes > 3) return <IconArrowDown aria-hidden className="mx-auto my-1 size-4 text-fg-4" />;
  return <>
    <IconArrowDown aria-hidden className={cn('mx-auto my-1 size-4 text-fg-4', lanes === 2 ? '@xs:hidden' : '@lg:hidden')} />
    <svg aria-hidden className={cn('hidden h-6 w-full text-fg-4', lanes === 2 ? '@xs:block' : '@lg:block')}
      viewBox="0 0 100 100" preserveAspectRatio="none" stroke="currentColor" fill="none">
      {below.map((step, index) => predecessors(step).map(id => {
        const from = above.findIndex(s => s.id === id);
        if (from < 0) return null;
        const x1 = 100 * (from + .5) / above.length;
        const x2 = 100 * (index + .5) / below.length;
        return <path key={JSON.stringify([step.id, id])} d={`M${x1} 0 C${x1} 65 ${x2} 35 ${x2} 100`} vectorEffect="non-scaling-stroke" />;
      }))}
    </svg>
  </>;
}

export function WorkflowGraph({ plan, selected, onSelect, run, unresolved }: {
  plan: WorkflowPlan; selected?: string; onSelect?: (id: string) => void; run?: WorkflowRun;
  unresolved?: (step: WorkflowStep) => boolean;
}) {
  const { t } = useLingui();
  const labelOf = useBackendLabel();
  const members = useLists(s => s.teamMembers);
  const { rows, invalid } = layout(plan);
  const verdicts = useVerdicts();
  const name = (id: string) => plan.steps.find(s => s.id === id)?.title || t`未命名步骤`;
  const render = (step: WorkflowStep, above: WorkflowStep[]) => {
    const [key, rest] = step.agent?.split('/') ?? [];
    const member = key === 'member' && members.find(m => m.id === rest);
    const identity = !step.agent ? t`由我决定` : key === '@current' ? t`当前 Agent` : key === '@mention'
      ? t`第 ${rest} 位提及的 Agent` : key === 'member' ? (member && member.name) || step.agent : labelOf(key as NativeBackendId);
    const mark = step.agent === undefined ? <IconUser /> : !key || key === '@current' ? <IconBot /> : key === '@mention' ? <IconAtSign /> :
      key === 'member' ? <MemberAvatar member={member || undefined} size={16} /> : <AgentLogo backend={key} size={16} />;
    const attempt = run && current(run, step);
    const waitFor = predecessors(step);
    const partial = waitFor.length && (waitFor.length !== above.length || above.some(s => !waitFor.includes(s.id)));
    const missing = unresolved?.(step);
    const content = <>
      <span className="block truncate font-medium text-fg">{name(step.id)}</span>
      <span className={cn('block truncate text-xs', missing ? 'text-warning' : 'text-fg-3')}>
        {step.agent === '' ? t`待指定执行者` : [identity, missing && t`待指定执行者`, step.model, step.mode === 'work' && t`修改文件`].filter(Boolean).join(' · ')}
      </span>
      {Boolean(partial) && <span className="block truncate text-xs text-fg-3">← {waitFor.map(name).join(', ')}</span>}
      {step.when && <span className="block truncate text-xs text-fg-3">
        {name(step.when.stepId)} · {verdicts.find(v => v.value === step.when?.verdict)?.label}
      </span>}
      {step.repeat && <span className="flex items-center gap-1 text-xs text-fg-3">
        <IconRepeat className="size-3.5" /><span className="truncate">{name(step.repeat.from)}</span> × {step.repeat.limit}
      </span>}
      {run && <Status status={attempt?.status} />}
    </>;
    const isSelected = selected === step.id;
    const classes = cn('rounded-card border bg-elevated py-2.5', isSelected
      ? 'border-fg-3 hover:bg-elevated' : 'border-line hover:border-line-strong hover:bg-elevated');
    return <div key={step.id} className="flex min-w-0 justify-center px-1">
      {onSelect ? <ListRow className={cn('w-full max-w-xs', classes)} leading={mark}
        aria-pressed={isSelected} trailing={isSelected && <IconCheck className="size-4 text-fg" />}
        onClick={() => onSelect(step.id)}>{content}</ListRow>
        : <div className={cn('flex w-full min-w-0 max-w-xs items-center gap-2 px-2.5 text-sm', classes)}>
          <span className="shrink-0 text-fg-3 [&_svg]:size-4">{mark}</span><span className="min-w-0">{content}</span>
        </div>}
    </div>;
  };
  return <div className="@container min-w-0">
    {invalid && <Notice tone="danger">{t`有步骤互相等待，或缺少前置步骤。`}</Notice>}
    {rows.map((row, i) => <div key={row[0]?.id ?? i}>
      {i > 0 && <Links above={rows[i - 1]} below={row} />}
      {row.length > 1 && <span className={cn('mb-1 block text-center text-xs text-fg-3', row.length === 2 ? '@xs:sr-only' : '@lg:sr-only')}>{t`并行`}</span>}
      <div className={cn('grid gap-y-2', row.length === 2 ? '@xs:grid-cols-2' : row.length > 2 && '@xs:grid-cols-2 @lg:grid-cols-3')}>
        {row.map(s => render(s, rows[i - 1] ?? []))}
      </div>
    </div>)}
  </div>;
}
