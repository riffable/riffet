import { useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { WorkflowPlan, WorkflowStep } from '@contracts';
import { IconCheck, IconChevronRight, IconMinus, IconPencilLine, IconPlus } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Notice } from '@/components/ui/notice';
import { cn } from '@/lib/utils';
import { useVerdicts } from './shared';

type Values = Record<string, string | undefined>;
function changes(before: Values, after: Values) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(key => before[key] !== after[key])
    .map(key => ({ key, before: before[key], after: after[key] }));
}

export function ProposalChanges({ original, proposed, discard, apply }: {
  original: WorkflowPlan; proposed: WorkflowPlan; discard: () => void; apply: () => void;
}) {
  const { t } = useLingui();
  const verdicts = useVerdicts();
  const verdict = (value: string) => verdicts.find(option => option.value === value)?.label;
  const title = (plan: WorkflowPlan, id: string) => plan.steps.find(s => s.id === id)?.title || id;
  const fields = (plan: WorkflowPlan, step?: WorkflowStep): Values => {
    if (!step) return {};
    const { agent, model, when, repeat, group, prompt, dynamic } = step;
    const n = agent?.slice('@mention/'.length);
    const target = agent === '@current' ? t`当前 Agent` : agent?.startsWith('@mention/')
      ? t`第 ${n} 位提及的 Agent` : agent ?? t`由我决定`;
    const source = (id: string) => title(proposed.steps.some(s => s.id === id) ? proposed : original, id);
    return {
      [t`执行者`]: [target, model].filter(Boolean).join(' · '),
      [t`权限`]: !agent ? undefined : step.mode !== 'work' ? t`只读` : step.worktree ? t`修改独立 Worktree` : t`修改项目文件`,
      [t`等待`]: step.dependsOn?.map(source).join(', ') || undefined,
      [t`执行条件`]: when && [source(when.stepId), verdict(when.verdict)].join(' · '),
      [t`重复`]: repeat && [source(repeat.from), verdict(repeat.verdict), '× ' + repeat.limit].join(' · '),
      [t`允许互发消息`]: group ? plan.steps.filter(s => s.id !== step.id && s.group === group).map(s => s.title).join(' / ') || t`仅我` : undefined,
      [t`追加只读检查`]: dynamic ? t`允许` : undefined,
      [t`指令`]: prompt,
    };
  };
  const overview = (plan: WorkflowPlan): Values => ({
    [t`协作名称`]: plan.name,
    [t`并发上限`]: plan.parallel?.toString() ?? t`默认`,
  });
  const summary = changes(overview(original), overview(proposed));
  const oldIds = original.steps.map(s => s.id);
  const newIds = proposed.steps.map(s => s.id);
  const retained = oldIds.filter(id => newIds.includes(id));
  const reordered = newIds.filter(id => oldIds.includes(id));
  if (retained.some((id, i) => reordered[i] !== id)) {
    summary.push({ key: t`步骤顺序`, before: retained.map(id => title(original, id)).join(' / '),
      after: reordered.map(id => title(proposed, id)).join(' / ') });
  }
  const rows = [...new Set([...newIds, ...oldIds])].flatMap(id => {
    const old = original.steps.find(s => s.id === id);
    const next = proposed.steps.find(s => s.id === id);
    const diff = changes(fields(original, old), fields(proposed, next));
    if (old && next && old.title !== next.title) diff.unshift({ key: t`步骤名称`, before: old.title, after: next.title });
    return diff.length ? [{ id, old, next, diff }] : [];
  });
  const values = (diff: ReturnType<typeof changes>) => <dl className="space-y-2 text-sm">
    {diff.map(({ key, before, after }) => <div key={key} className="break-words">
      <dt className="mb-0.5 text-xs text-fg-3">{key}</dt>
      {before && <dd className="whitespace-pre-wrap text-fg-3 line-through">{before}</dd>}
      {after && <dd className="whitespace-pre-wrap text-fg">{after}</dd>}
    </div>)}
  </dl>;
  const [openRows, setOpenRows] = useState<ReadonlySet<string>>(() => new Set(rows.length === 1 ? [rows[0]!.id] : []));
  const cancel = <Button variant="ghost" onClick={discard}>{t`放弃`}</Button>;
  if (!summary.length && !rows.length) return <Notice action={cancel}>{t`方案没有变化。`}</Notice>;
  const writes = proposed.steps.filter(step => step.mode === 'work').map(step => step.title).join(', ');
  const toggleRow = (id: string) => setOpenRows(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  return <div className="flex min-h-0 flex-col gap-2">
    <div className="flex shrink-0 items-center gap-1">
      <span className="mr-auto truncate text-sm font-medium">{t`修改预览`}</span>
      {cancel}
      <Button size="sm" variant="primary" onClick={apply}><IconCheck />{t`应用修改`}</Button>
    </div>
    <div className="min-h-0 space-y-2 overflow-y-auto overscroll-contain">
      {writes && <Notice tone="warning">{t`可修改文件的步骤：${writes}`}</Notice>}
      {summary.length > 0 && values(summary)}
      {rows.map(({ id, old, next, diff }) => {
        const Icon = !old ? IconPlus : !next ? IconMinus : IconPencilLine;
        const expanded = openRows.has(id);
        return <div key={id} className="rounded-card border border-line bg-elevated">
          <button type="button" aria-expanded={expanded} onClick={() => toggleRow(id)}
            className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-card px-2.5 py-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-focus no-hover:min-h-11">
            <Icon aria-label={!old ? t`新增` : !next ? t`移除` : t`修改`} className="size-3.5 shrink-0 text-fg-3" />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{next?.title ?? old?.title}</span>
              {next && old && !expanded && <span className="block truncate text-xs text-fg-3">
                {diff.map(field => field.key).join(' · ')}
              </span>}
            </span>
            <IconChevronRight aria-hidden className={cn('size-3.5 shrink-0 text-fg-3 transition-transform duration-[var(--duration-fast)] motion-reduce:transition-none', expanded && 'rotate-90')} />
          </button>
          <Collapse open={expanded}>
            <div className="px-3 pb-3">{values(diff)}</div>
          </Collapse>
        </div>;
      })}
    </div>
  </div>;
}
