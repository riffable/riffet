import { useEffect, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { AGENT_CALL_BUDGET, type WorkflowDefinition } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconArrowUpRight, IconCheck, IconChevronDown, IconColumns2, IconUsers, IconMessagesSquare, IconPin, IconPinFilled, IconPlus, IconSettings2, IconShieldCheck, IconSparkles, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { ListRow } from '@/components/ui/list-row';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { api, type AgentContextReference } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useCollaborationNavigation } from '../automations/workflows/navigation';
import { MemberAvatar } from '../team/MemberAvatar';
import { AgentMentionPicker, mentionLabel, type AgentMentionSource } from './agentMentions';
import { type CollaborationHost, useCollaborationLabels, type useComposerCollaboration } from './composerCollaboration';

const modes = {
  auto: IconSparkles, discussion: IconMessagesSquare, parallel: IconColumns2, review: IconShieldCheck, swarm: IconUsers,
};
type Mode = keyof typeof modes;
type Props = {
  state: ReturnType<typeof useComposerCollaboration>;
  host: CollaborationHost;
  source: AgentMentionSource;
  disabled: boolean;
  /** True when the draft starts with `@`, matching server-side leading-mention Room routing. */
  leadingMention?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onAdd: () => void;
  onEdit: (index: number, ref: AgentContextReference) => void;
};

export function ComposerCollaborationMenu({ state, host, source, disabled, leadingMention, open: controlledOpen, onOpenChange, onAdd, onEdit }: Props) {
  const { t } = useLingui();
  const labels = useCollaborationLabels();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  const setOpen = (next: boolean) => {
    setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const [picker, setPicker] = useState<number>();
  const [definitions, setDefinitions] = useState<WorkflowDefinition[]>([]);
  const manage = useCollaborationNavigation();
  const { choice, guests, pinned, participants } = state;
  const routeHint = !choice && guests.length > 0
    ? (leadingMention ? labels.discussion : t`主 Agent 委派`)
    : undefined;
  const label = choice?.mode === 'custom' ? choice.plan.name : choice ? labels[choice.mode] : (routeHint ?? t({ message: '协作', context: 'flows' }));
  const { projectId } = source;
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setDefinitions([]);
    void api.workflowChoices(projectId, controller.signal)
      .then(data => { if (!controller.signal.aborted) setDefinitions(data.definitions); })
      .catch(() => { /* Built-in modes stay available when the server doesn't expose saved plans. */ });
    return () => controller.abort();
  }, [open, projectId]);

  const navigate = (create = false) => {
    setOpen(false);
    manage({ projectId, sessionId: host.session?.id, participants, create,
      onUse: plan => state.choose({ mode: 'custom', plan }) });
  };
  const person = (ref: AgentContextReference) => {
    const member = ref.memberId && source.members?.find(m => m.id === ref.memberId);
    return member ? <MemberAvatar member={member} size={16} /> : <AgentLogo backend={ref.backendId} size={16} />;
  };
  const canIsolate = choice && (choice.mode === 'parallel' || choice.mode === 'swarm');
  const editsFiles = choice?.mode === 'custom' ? choice.plan.steps.some(step => step.mode === 'work') : canIsolate && choice?.worktree;
  const pinLabel = pinned ? t`取消固定` : t`固定到本会话`;
  return <div className={cn('flex min-w-0 shrink-0 items-center', (choice || routeHint) && 'rounded-control bg-subtle')}>
    <Popover open={open} onOpenChange={value => { setOpen(value); if (!value) setPicker(undefined); }}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" disabled={disabled} aria-label={choice ? t`Agent 协作 · ${label}` : t`Agent 协作`}
          className={cn('gap-1 px-1.5 no-hover:min-h-11', choice && 'pe-1 text-fg')}>
          {pinned ? <IconPinFilled /> : <IconUsers className="size-4" />}
          <span className="max-w-24 truncate max-md:max-w-16">{label}</span>
          {editsFiles && <span className="text-xs text-warning">{t`可写`}</span>}
          <IconChevronDown className="size-3.5 text-fg-3" />
        </Button>
      </PopoverTrigger>
      <PopoverContent mobileSheet side="top" align="end" className="w-72 p-1" aria-label={t`Agent 协作`}>
        <div className="flex items-center justify-between px-2 py-1">
          <span className="text-xs text-fg-3">{t`参与者`}</span>
          {guests.length < AGENT_CALL_BUDGET.mentions && <Tip label={t`添加参与者`}>
            <Button size="icon-xs" variant="quiet" aria-label={t`添加参与者`} className="no-hover:size-11" onClick={() => {
              setOpen(false);
              requestAnimationFrame(onAdd);
            }}><IconPlus /></Button>
          </Tip>}
        </div>
        <div className="flex items-center gap-2 px-2 py-1.5 text-sm">
          <AgentLogo backend={host.main.backendId} size={16} />
          <span className="min-w-0 flex-1 truncate">{mentionLabel(host.main)}</span>
          <span className="text-xs text-fg-3">{t`当前会话`}</span>
        </div>
        {guests.map((ref, index) =>
          <div key={index + ':' + (ref.memberId ?? ref.backendId)} className="flex min-h-8 items-center gap-2 px-2 text-sm">
            {person(ref)}
            <span className="min-w-0 flex-1 truncate">{mentionLabel(ref)}</span>
            {!ref.memberId && <AgentMentionPicker visible reference={ref} source={source} open={picker === index}
              onOpenChange={value => setPicker(value ? index : undefined)} onChange={next => onEdit(index, next)} />}
          </div>)}
        <div className="mt-1 border-t border-line pt-1">
          {(Object.keys(modes) as Mode[]).map(mode => {
            const Icon = modes[mode];
            const selected = mode === (choice?.mode ?? 'auto');
            return <ListRow key={mode} leading={<Icon />} aria-pressed={selected} trailing={selected && <IconCheck className="size-4" />}
              onClick={() => {
                if (!selected) state.choose(mode === 'auto' ? undefined : { mode });
                if (selected || mode === 'auto') setOpen(false);
              }}>{labels[mode]}</ListRow>;
          })}
        </div>
        {canIsolate && <div className="mt-1 border-t border-line px-2 py-1.5">
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={Boolean(choice.worktree)}
              onCheckedChange={value => state.choose({ ...choice, worktree: value === true })} />
            {t`允许在各自的 Worktree 中写入`}
          </label>
          {choice.worktree && <p className="mt-1 text-xs text-fg-3">{t`从 Git HEAD 开始，不含未提交的改动。`}</p>}
        </div>}
        {definitions.length > 0 && <div className="mt-1 border-t border-line pt-1">
          <div className="px-2 py-1 text-xs text-fg-3">{t`已保存`}</div>
          {definitions.map(def => {
            const selected = choice?.mode === 'custom' && choice.definitionId === def.id && choice.version === def.version;
            return <ListRow key={def.id} aria-pressed={selected} trailing={selected && <IconCheck className="size-4" />}
              meta={def.plan.steps.some(step => step.mode === 'work') ? t`可写` : undefined}
              onClick={() => {
                state.choose({ mode: 'custom', plan: def.plan, definitionId: def.id, version: def.version });
                setOpen(false);
              }}>{def.plan.name}</ListRow>;
          })}
        </div>}
        <div className="mt-1 border-t border-line pt-1">
          {choice && <ListRow leading={<IconPin />} aria-pressed={pinned} trailing={pinned && <IconCheck className="size-4" />} onClick={state.pin}>{pinLabel}</ListRow>}
          <ListRow leading={<IconPlus />} onClick={() => navigate(true)}>{t({ message: '新建协作', context: 'flows' })}</ListRow>
          <ListRow leading={<IconSettings2 />} trailing={<IconArrowUpRight className="size-3.5" />} onClick={() => navigate()}>{t`管理协作`}</ListRow>
        </div>
      </PopoverContent>
    </Popover>
    {choice && <Tip label={t`退出协作`}><Button variant="quiet" size="icon-xs" className="no-hover:size-11" disabled={disabled}
      aria-label={t`退出协作`} onClick={() => state.choose(undefined)}><IconX /></Button></Tip>}
  </div>;
}
