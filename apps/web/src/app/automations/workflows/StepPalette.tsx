import { useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { WorkflowStep } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconBot, IconUser } from '@/components/icons';
import { ListRow } from '@/components/ui/list-row';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { SearchField } from '@/components/ui/search-field';
import { MemberAvatar } from '../../team/MemberAvatar';
import { newStep, useEligibleTargets } from './StepForm';
import type { Point } from './graphOps';

/** Anchor in screen coordinates. The pending insertion point remains in graph coordinates. */
export function StepPalette({ projectId, anchor, create, close }: {
  projectId: string; anchor: Point; create: (step: WorkflowStep) => void; close: () => void;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const { backends, targets } = useEligibleTargets(projectId);
  const options = [
    ...backends.filter(b => b.capabilities.consultPermission).map(b => ({
      label: b.label, id: b.backendId as string, icon: <AgentLogo backend={b.backendId} size={16} />,
    })),
    ...targets.map(m => ({ label: m.name, id: 'member/' + m.id, icon: <MemberAvatar member={m} size={16} /> })),
    { label: t`当前 Agent`, id: '@current', icon: <IconBot /> },
    { label: t`由我决定`, id: '', icon: <IconUser /> },
  ].filter(o => (o.label + ' ' + o.id).toLowerCase().includes(query.trim().toLowerCase()));
  const choose = (id: string) => create(id ? newStep(id) : { ...newStep(), mode: undefined, agent: undefined, title: t`由我决定` });
  return <Popover open onOpenChange={open => { if (!open) close(); }}>
    <PopoverAnchor virtualRef={{ current: { getBoundingClientRect: () => new DOMRect(anchor.x, anchor.y, 1, 1) } }} />
    <PopoverContent mobileSheet align="center" className="w-64 p-1" aria-label={t`添加步骤`}>
      <SearchField className="m-1" placeholder={t`搜索执行者`} aria-label={t`搜索执行者`} value={query}
        onChange={value => { setQuery(value); setIndex(0); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || !options.length) return;
          if (event.key === 'Enter' && options[index]) { event.preventDefault(); choose(options[index].id); }
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
          setIndex(next);
          event.currentTarget.closest('[role="dialog"]')?.querySelectorAll('[data-candidate]')[next]?.scrollIntoView({ block: 'nearest' });
        }} />
      <div className="max-h-64 overflow-y-auto">
        {options.map((o, i) => <ListRow key={o.id} data-candidate="" selected={i === index} leading={o.icon}
          onMouseMove={() => setIndex(i)} onClick={() => choose(o.id)}>{o.label}</ListRow>)}
        {!options.length && <p className="p-3 text-center text-sm text-fg-3">{t`没有匹配的执行者`}</p>}
      </div>
    </PopoverContent>
  </Popover>;
}
