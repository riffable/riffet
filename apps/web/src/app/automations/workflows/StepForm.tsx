import { useEffect, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { AGENT_CALL_BUDGET, WORKFLOW_BUDGET as limits, type NativeBackendCatalogEntry, type WorkflowStep } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconAtSign, IconBot, IconChevronRight } from '@/components/icons';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapse } from '@/components/ui/collapse';
import { Field, Input, Select, Segmented, Textarea, fieldClass } from '@/components/ui/controls';
import { serverOfObject } from '@/lib/server-routing';
import { cn, newId } from '@/lib/utils';
import { ModelPicker } from '../../session/ModelPicker';
import { useAgentModelChoice } from '../../session/agentModelChoice';
import { useCatalog, useLists, useStores } from '../../state/stores';
import { isModelChatBackendId, workflowDependencies as predecessors } from '@contracts';
import { useVerdicts } from './shared';
import { messageChoices } from './graphOps';

const empty: NativeBackendCatalogEntry[] = [];
export function useTargets(projectId: string) {
  const serverId = serverOfObject(projectId);
  const { catalog } = useStores();
  useEffect(() => { if (serverId) void catalog.loadRemote(serverId); }, [catalog, serverId]);
  const backends = useCatalog(state => serverId ? state.remoteBackends[serverId] ?? empty : state.backends);
  return backends.filter(entry => entry.available && !isModelChatBackendId(entry.backendId));
}

export const newStep = (agent = ''): WorkflowStep => ({ id: newId(), title: '', prompt: '', agent, mode: 'consult' });
export const incomplete = (step: WorkflowStep) => !step.title.trim() || !step.prompt.trim() || step.agent === '';

export function isRole(agent?: string) {
  return agent === '@current' || agent?.startsWith('@mention/');
}

type Assignment = Pick<WorkflowStep, 'agent' | 'model' | 'mode'>;

export function useEligibleTargets(projectId: string) {
  const serverId = serverOfObject(projectId);
  const members = useLists(s => s.teamMembers);
  const backends = useTargets(projectId);
  const origin = useLists(state => state.projects.find(p => p.id === projectId)?.worktree?.originProjectId);
  const targets = serverId ? [] : members.filter(m => !m.archivedAt && (m.scope.kind === 'project'
    ? m.scope.projectIds?.some(id => id === projectId || id === origin)
    : m.projectId === projectId));
  const canRun = (step: Assignment & Pick<WorkflowStep, 'group' | 'dynamic'>) => {
    if (step.agent === undefined || isRole(step.agent)) return true;
    const [id, ...parts] = step.agent.split('/');
    const profile = parts.join('/');
    if (id === 'member') return targets.some(m => m.id === profile && (step.mode !== 'work' || m.capabilities.workspace));
    return backends.some(b => b.backendId === id && (!(step.group || step.dynamic) || b.capabilities.supportsRiffetTools) && (step.mode === 'work' || b.capabilities.consultPermission)
      && (!profile || b.profiles.some(p => p.id === profile)));
  };
  return { targets, backends, serverId, canRun };
}

export function Assignee({ projectId, step, patch, roles }: {
  projectId: string; step: Assignment; patch: (fields: Assignment) => void; roles?: boolean;
}) {
  const { t } = useLingui();
  const { serverId, targets, backends } = useEligibleTargets(projectId);
  const agents = backends.filter(b => step.mode === 'work' || b.capabilities.consultPermission);
  const [id, ...parts] = step.agent?.split('/') ?? [];
  const profileId = parts.join('/') || undefined;
  const backend = agents.find(b => b.backendId === id);
  const { picker, pick, params, withParam } = useAgentModelChoice({
    projectId, serverId, backends: agents, allowDefault: true,
    choice: backend ? { backendId: backend.backendId, profileId, model: step.model } : undefined,
  });
  const member = id === 'member';
  const role = isRole(step.agent);
  const portable = roles ? [
    { value: '@current', label: t`当前 Agent`, icon: <IconBot /> },
    ...Array.from({ length: AGENT_CALL_BUDGET.mentions }, (_, i) => {
      const n = i + 1;
      return { value: `@mention/${n}`, label: t`第 ${n} 位提及的 Agent`, icon: <IconAtSign /> };
    }),
  ] : [];
  return <div className="flex min-w-0 flex-wrap items-end gap-2">
    <Field className="min-w-0 flex-1" label={t`执行者`}>
      <Select disabled={!roles && !agents.length && !targets.length} label={t`执行者`} value={member || role ? step.agent! : id ?? ''} placeholder={step.agent || (agents.length || targets.length ? t`选择 Agent` : t`无可用的执行者`)}
        options={[...portable, ...agents.map(entry => ({ value: entry.backendId as string, label: entry.label, icon: <AgentLogo backend={entry.backendId} /> })),
          ...targets.map(m => ({ value: `member/${m.id}`, label: m.name, disabled: step.mode === 'work' && !m.capabilities.workspace }))]}
        onChange={agent => patch({ agent, model: undefined })} />
    </Field>
    {!member && backend && <Field label={t`模型`} className="min-w-0 flex-1">
      <ModelPicker {...picker} placeholder={t`默认模型`} side="bottom" align="start"
        className={cn(fieldClass, 'h-8 justify-start text-fg hover:bg-elevated max-md:h-11')} labelClassName="min-w-0 flex-1 truncate text-left"
        params={params} onParamChange={(key, value) => patch({ model: withParam(key, value)?.model })}
        onChange={key => {
          const result = pick(key);
          if (result) patch({ agent: [id, result.profileId].filter(Boolean).join('/'), model: result.model });
        }} />
    </Field>}
  </div>;
}

export function StepForm({ projectId, steps, step, onChange, roles = false, appending = false }: {
  projectId: string; steps: WorkflowStep[]; step: WorkflowStep; onChange: (step: WorkflowStep) => void; roles?: boolean; appending?: boolean;
}) {
  const { t } = useLingui();
  const agents = useTargets(projectId);
  const verdicts = useVerdicts();
  const patch = (values: Partial<WorkflowStep>) => onChange({ ...step, ...values });
  const other = steps.filter(s => s.id !== step.id);
  const choices = step.group ? messageChoices(steps, step, appending) : [];
  const name = (item: WorkflowStep) => item.title.trim() || t`步骤 ${steps.indexOf(item) + 1}`;
  const list = other.map(item => ({ value: item.id, label: name(item) }));
  const mode = step.agent === undefined ? 'owner' : step.mode ?? 'consult';
  const when = step.when;
  const repeat = step.repeat;
  const [advancedOpen, setAdvancedOpen] = useState(() => Boolean(when || repeat || step.group || step.dynamic || step.timeoutMs));
  const prior = new Set<string>();
  function collect(item: WorkflowStep) {
    for (const key of predecessors(item)) {
      const next = other.find(s => s.id === key);
      if (next && !prior.has(next.id)) { prior.add(next.id); collect(next); }
    }
  }
  collect(step);
  const blocked = new Set([step.id]);
  for (const id of blocked) {
    for (const candidate of other) if (predecessors(candidate).includes(id)) blocked.add(candidate.id);
  }
  return <div className="flex min-w-0 flex-col gap-4">
    <Field label={t`步骤名称`}><Input value={step.title} maxLength={limits.historyPreviewChars} onChange={e => patch({ title: e.target.value })} /></Field>
    <Segmented<'consult' | 'work' | 'owner'> ariaLabel={t`执行方式`} fill value={mode}
      options={[{ value: 'consult', label: t`只读` }, { value: 'work', label: t`修改文件` }, { value: 'owner', label: t`由我决定` }]}
      onChange={value => {
        const compatible = isRole(step.agent) || step.agent?.startsWith('member/') || agents.some(b =>
          b.backendId === step.agent?.split('/')[0] && (value === 'work' || b.capabilities.consultPermission));
        const fallback = roles ? '@current' : agents.find(b => value === 'work' || b.capabilities.consultPermission)?.backendId ?? '';
        const agent = value === 'owner' ? undefined : compatible ? step.agent : fallback;
        patch({ agent, mode: value === 'owner' ? undefined : value, model: agent === step.agent ? step.model : undefined,
          worktree: undefined, ...(value === 'owner' ? { dynamic: undefined, group: undefined } : {}) });
      }} />
    {mode !== 'owner' && <Assignee roles={roles} projectId={projectId} step={step} patch={patch} />}
    {mode === 'work' && <label className="flex items-center gap-2 text-sm">
      <Checkbox checked={Boolean(step.worktree)} onCheckedChange={checked => patch({ worktree: checked === true })} />
      {t`独立 Worktree（不含未提交改动）`}
    </label>}
    <Field label={mode === 'owner' ? t`待决定的问题` : t`任务说明`}>
      <Textarea rows={4} maxLength={limits.promptChars} value={step.prompt} onChange={e => patch({ prompt: e.target.value })} />
    </Field>
    {other.length > 0 && <fieldset className="flex flex-wrap gap-x-4 gap-y-2">
      <legend className="mb-2 text-sm font-medium">{t`等待这些步骤完成`}</legend>
      {other.map(item => {
        const deps = step.dependsOn ?? [];
        return <label className="flex min-w-0 items-center gap-2 text-sm" key={item.id}>
          <Checkbox disabled={when?.stepId === item.id || (!deps.includes(item.id) && blocked.has(item.id))} checked={when?.stepId === item.id || deps.includes(item.id)} onCheckedChange={checked => patch({ dependsOn: checked ? [...deps, item.id] : deps.filter(id => id !== item.id) })} />
          <span className="truncate">{name(item)}</span>
        </label>;
      })}
    </fieldset>}
    <div className="edge-t pt-2">
      <button
        type="button"
        aria-expanded={advancedOpen}
        onClick={() => setAdvancedOpen(v => !v)}
        className="flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-control text-left text-sm text-fg-2 outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-focus no-hover:min-h-11"
      >
        <IconChevronRight aria-hidden className={cn('size-3.5 transition-transform duration-[var(--duration-fast)] motion-reduce:transition-none', advancedOpen && 'rotate-90')} />
        {mode === 'owner' ? t`条件、重复与超时` : t`条件、重复与通信`}
      </button>
      <Collapse open={advancedOpen}>
      <div className="mt-2 flex flex-col gap-3">
        <Field label={t`超时（分钟）`}>
          <Input
            type="number"
            min={1}
            max={Math.round(limits.stepTimeoutMaxMs / 60_000)}
            step={1}
            placeholder={t`默认 30`}
            value={step.timeoutMs !== undefined ? String(Math.max(1, Math.round(step.timeoutMs / 60_000))) : ''}
            onChange={e => {
              const raw = e.target.value.trim();
              const minutes = raw ? Number(raw) : undefined;
              const maxMinutes = Math.round(limits.stepTimeoutMaxMs / 60_000);
              const clamped = minutes !== undefined && Number.isFinite(minutes) && minutes > 0
                ? Math.min(maxMinutes, Math.max(1, Math.round(minutes)))
                : undefined;
              patch({ timeoutMs: clamped !== undefined ? clamped * 60_000 : undefined });
            }}
          />
        </Field>
        {other.length > 0 && <div className="flex items-end gap-2">
          <Field label={t`执行条件`} className="min-w-0 flex-1">
            <Select label={t`执行条件`} value={when?.stepId ?? ''} options={[{ value: '', label: t`无条件` }, ...list.map(row => ({ ...row, disabled: blocked.has(row.value) }))]}
              onChange={id => patch({ when: id ? { stepId: id, verdict: when?.verdict ?? 'pass' } : undefined })} />
          </Field>
          {when && <Field label={t`结论`} className="min-w-0 flex-1"><Select label={t`结论`} options={verdicts} value={when.verdict} onChange={verdict => patch({ when: { ...when, verdict } })} /></Field>}
        </div>}
        <div className="flex flex-wrap items-end gap-2">
          <Field label={t`重复起点`} className="min-w-0 flex-1">
            <Select label={t`重复起点`} value={repeat?.from ?? ''} options={[{ value: '', label: t`不重复` }, { value: step.id, label: t`本步骤` }, ...list.filter(i => prior.has(i.value))]}
              onChange={from => patch({ repeat: from ? { from, limit: repeat?.limit ?? 1, verdict: repeat?.verdict ?? 'fail' } : undefined })} />
          </Field>
          {repeat && <>
            <Field label={t`重复条件`} className="min-w-0 flex-1"><Select label={t`重复条件`} options={verdicts} value={repeat.verdict} onChange={verdict => patch({ repeat: { ...repeat, verdict } })} /></Field>
            <Field label={t`最多重复`} className="w-24"><Select label={t`最多重复`} value={String(repeat.limit)}
              options={Array.from({ length: limits.rounds }, (_, i) => ({ label: String(i + 1), value: String(i + 1) }))}
              onChange={value => patch({ repeat: { ...repeat, limit: Number(value) } })} /></Field>
          </>}
        </div>
        {mode !== 'owner' && <>
          <fieldset className="min-w-0 space-y-2">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={!!step.group} onCheckedChange={checked => patch({ group: checked ? newId() : undefined })} />
              {t`允许互发消息`}
            </label>
            {step.group && <div className="space-y-2 pl-6">
              {choices.map(({ members, checked, disabled, change }) => <label key={members[0]!.id} className="flex min-w-0 items-center gap-2 text-sm">
                <Checkbox checked={checked} disabled={disabled || (!checked && members.every(s => prior.has(s.id) || blocked.has(s.id)))}
                  onCheckedChange={() => onChange(change)} />
                <span className="min-w-0 break-words">{members.map(name).join(' / ')}</span>
              </label>)}
              <p className="text-xs text-fg-3">{choices.length ? t`只有同时运行的步骤能互发消息。` : t`目前只有你可以给这一步发消息。`}</p>
            </div>}
          </fieldset>
          <label className="flex items-center gap-2 text-sm"><Checkbox checked={Boolean(step.dynamic)} onCheckedChange={checked => patch({ dynamic: checked === true })} />{t`允许追加只读步骤`}</label>
        </>}
      </div>
      </Collapse>
    </div>
  </div>;
}
