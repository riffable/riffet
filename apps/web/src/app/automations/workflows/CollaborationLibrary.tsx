import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { Session, WorkflowDefinition, WorkflowPlan, WorkflowRun } from '@contracts';
import { AgentLogo } from '@/components/AgentLogo';
import { IconAtSign, IconBot, IconChevronRight, IconCopy, IconDownload, IconEllipsis, IconUsers, IconPencilLine, IconSearch, IconTrash2 } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, EmptyState, Select, UnderlineTabs, underlineTabId } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ListRow, RowActions } from '@/components/ui/list-row';
import { SearchField } from '@/components/ui/search-field';
import { api, type ProjectRecord } from '@/lib/api';
import { matchCommands } from '@/lib/command-search';
import { confirmDialog } from '@/lib/dialogs';
import { serverOfObject } from '@/lib/server-routing';
import { toast } from '@/lib/toast';
import { useListWindow } from '@/lib/use-list-window';
import { errorMessage, formatDateTime } from '@/lib/utils';
import { useLists } from '../../state/stores';
import { MemberAvatar } from '../../team/MemberAvatar';
import { ServerTag } from '../../useServerLabel';
import { active, current, progress, Status } from './shared';
import type { Draft } from './WorkflowEditor';
import { exportPlan } from './portable';

export type LibraryTab = 'active' | 'plans' | 'history';
type Props = {
  records: Awaited<ReturnType<typeof api.workflowLibrary>>;
  projects: ProjectRecord[];
  target: string;
  selected: string;
  setSelected: (projectId: string) => void;
  tab?: LibraryTab;
  setTab: (tab: LibraryTab) => void;
  query: string;
  setQuery: (query: string) => void;
  scroller: RefObject<HTMLDivElement | null>;
  examples: Array<{ editorId: string; plan: WorkflowPlan }>;
  sessionId?: string;
  onEdit: (projectId: string, draft: Draft) => void;
  onShow: (projectId: string, id: string) => void;
  reload: () => void;
};

const byDate = (a: { createdAt: string }, b: { createdAt: string }) => b.createdAt.localeCompare(a.createdAt);
function search<T extends { plan: WorkflowPlan; projectId?: string; input?: string }>(items: T[], query: string, labels: Map<string, string>) {
  if (!query.trim()) return items;
  return matchCommands(items.map((item, index) => ({
    id: String(index), kind: 'command', label: item.plan.name,
    keywords: [labels.get(item.projectId ?? ''), item.input, ...item.plan.steps.flatMap(step => [step.title, step.agent, step.model])].join(' '),
  })), query).map(match => items[Number(match.id)]!);
}

function TeamMarks({ plan }: { plan: WorkflowPlan }) {
  const members = useLists(s => s.teamMembers);
  const agents = Array.from(new Set(plan.steps.map(step => step.agent).filter((a): a is string => Boolean(a))));
  if (!agents.length) return <IconUsers className="size-4 text-fg-3" />;
  return <span className="flex shrink-0 items-center -space-x-1.5" aria-hidden>
    {agents.slice(0, 3).map(agent => {
      const [id, rest] = agent.split('/');
      const member = id === 'member' && members.find(m => m.id === rest);
      return <span key={agent} className="grid size-6 place-items-center rounded-full border border-line bg-elevated text-fg-3">
        {member ? <MemberAvatar member={member} size={16} /> : id === '@mention' ? <IconAtSign className="size-4" />
          : id === '@current' || id === 'member' ? <IconBot className="size-4" /> : <AgentLogo backend={id} size={16} />}
      </span>;
    })}
  </span>;
}

function Entry({ plan, sub, trailing, actions, open }: {
  plan: WorkflowPlan; sub: ReactNode; trailing?: ReactNode; actions?: ReactNode; open: () => void;
}) {
  return <ListRow className="py-2.5" onClick={open} actions={actions}
    trailing={trailing ?? <IconChevronRight className="size-4 text-fg-4" />}>
    <span className="flex min-w-0 items-center gap-3">
      <TeamMarks plan={plan} />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-fg">{plan.name}</span>
        <span className="block truncate text-xs text-fg-3">{sub}</span>
      </span>
    </span>
  </ListRow>;
}

function SavedPlan({ item, project, target, edit, reload }: {
  item: WorkflowDefinition; project: string; target: string; edit: Props['onEdit']; reload: () => void;
}) {
  const { t } = useLingui();
  const { id, projectId, plan, version } = item;
  const separate = projectId !== target;
  const copy = () => edit(target, { plan: { ...plan, scope: 'project', allowedPlugins: undefined, deliveryPlugins: undefined } });
  const change = () => edit(projectId, { definition: item, plan });
  const remove = async () => {
    const name = plan.name;
    if (!await confirmDialog({ title: t`删除协作方式「${name}」？`, description: t`所有版本将被删除，运行记录会保留。`, confirmLabel: t`删除协作方式`, destructive: true })) return;
    try { await api.deleteWorkflow(projectId, id); reload(); }
    catch (error) { toast.error(errorMessage(error, t`无法删除协作方式`)); }
  };
  return <Entry plan={plan} open={separate ? copy : change}
    sub={<>{project} <ServerTag objectId={projectId} /> · {plan.steps.map(s => s.title).join(' / ')}</>}
    trailing={<span className="flex shrink-0 items-center gap-2 text-xs tabular-nums text-fg-3">
      {plan.scope === 'global' && <Badge>{t`全局`}</Badge>}v{version}
    </span>}
    actions={<RowActions>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button size="icon-sm" variant="quiet" aria-label={t`更多操作`}><IconEllipsis /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={change}><IconPencilLine />{separate ? t`在原项目中编辑` : t`编辑`}</DropdownMenuItem>
          <DropdownMenuItem onSelect={copy}><IconCopy />{t`创建副本`}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => exportPlan(plan)}><IconDownload />{t`导出`}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="danger" onSelect={() => void remove()}><IconTrash2 />{t`删除`}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </RowActions>} />;
}

function RunEntry({ run, project, show }: { run: WorkflowRun; project: string; show: Props['onShow'] }) {
  const { t } = useLingui();
  const attempts = run.plan.steps.map(s => ({ name: s.title, attempt: current(run, s) }));
  const blocked = attempts.find(({ attempt: a }) => a && (a.status === 'waiting' || a.inputRequired || a.pendingStop));
  const running = attempts.find(({ attempt: a }) => a?.status === 'running');
  const hint = blocked?.name ?? running?.name ?? run.input;
  return <Entry plan={run.plan} open={() => show(run.projectId, run.id)}
    sub={<>{project} <ServerTag objectId={run.projectId} /> · {formatDateTime(run.createdAt)}{hint && <> · {hint}</>}</>}
    trailing={<span className="flex shrink-0 items-center gap-2 text-xs tabular-nums text-fg-3">
      <span className="max-sm:hidden">{progress(run)}</span>
      {blocked?.attempt?.inputRequired ? t`等你确认` : <Status status={run.status} />}
    </span>} />;
}

function Group<T>({ title, items, scroller, itemKey, children }: {
  title?: string; items: T[]; scroller: Props['scroller']; itemKey: (row: T) => string; children: (row: T) => ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const win = useListWindow({ count: items.length, kindOf: () => 'row', estimate: () => 56, scroller, list });
  if (!items.length) return null;
  return <section className="min-w-0">
    {title && <h2 className="mb-2 px-1 text-xs font-medium text-fg-3">{title}</h2>}
    <div ref={list} className="overflow-hidden rounded-card border border-line bg-elevated [&>*+*]:edge-t"
      style={{ paddingTop: win.padTop, paddingBottom: win.padBottom }}>
      {items.slice(win.from, win.to).map((item, idx) => <div key={itemKey(item)} ref={win.measure(idx + win.from)}>{children(item)}</div>)}
    </div>
  </section>;
}

export function CollaborationLibrary({ records, projects, target, selected, setSelected, tab, setTab, query, setQuery, sessionId, examples, onEdit, onShow, scroller, reload }: Props) {
  const { t } = useLingui();
  const servers = useLists(s => s.servers);
  const sessions = useLists(s => s.sessions);
  const panelId = useId();
  const [searching, setSearching] = useState(Boolean(query));
  const labels = useMemo(() => new Map(projects.map(p => [p.id, p.name])), [projects]);
  const visible = (id: string) => labels.has(id) && (!selected || selected === id);
  const runs = records.runs.filter(r => visible(r.projectId)).sort(byDate);
  const live = runs.filter(active);
  const page = tab ?? (live.length ? 'active' : 'plans');
  useEffect(() => { if (!tab) setTab(page); }, [tab, page, setTab]);
  const plans = search(records.definitions.filter(d => visible(d.projectId) || (d.plan.scope === 'global' &&
    labels.has(d.projectId) && serverOfObject(d.projectId) === serverOfObject(target))).sort(byDate), query, labels);
  const editors = sessions.filter(s => s.origin?.workflowEditorId && visible(s.projectId));
  const editorIds = new Set(editors.map(s => s.id));
  const drafts = search(records.drafts.filter(d => !editorIds.has(d.sessionId) && visible(d.projectId) && (!sessionId || sessionId === d.sessionId)).sort(byDate), query, labels);
  // Keep a discussion reachable even if the Agent has only asked questions and has no proposal yet.
  const latest = new Map<string, Session>();
  for (const session of editors) {
    const owner = session.origin!.workflowEditorId!;
    if (session.archivedAt || !owner.startsWith('draft:')) continue;
    const key = session.projectId + '/' + owner;
    const previous = latest.get(key);
    if (!previous || (session.lastActivityAt ?? session.createdAt) > (previous.lastActivityAt ?? previous.createdAt)) latest.set(key, session);
  }
  const editing = search([...latest.values()].map(session => ({
    projectId: session.projectId, editorId: session.origin!.workflowEditorId!, createdAt: session.lastActivityAt ?? session.createdAt,
    plan: records.drafts.find(d => d.sessionId === session.id)?.plan ?? { name: session.title, steps: [] },
  })).sort(byDate), query, labels);
  const presets = search(examples, query, labels);
  const recent = search(page === 'active' ? live : runs.filter(r => !active(r)), query, labels);
  const options = useMemo(() => [
    { value: '', label: t`全部项目` },
    ...projects.map(p => ({ value: p.id, label: p.name, detail: servers.find(s => s.id === serverOfObject(p.id))?.name, description: p.cwd })),
  ], [projects, servers, t]);

  return <div className="min-w-0 space-y-4">
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 edge-b">
      <UnderlineTabs<LibraryTab> value={page} ariaLabel={t`Agent 协作`} className="h-10" options={[
        { value: 'active', label: live.length ? t`运行中 ${live.length}` : t`运行中`, panelId },
        { value: 'plans', label: t({ message: '协作方式', context: 'flows' }), panelId },
        { value: 'history', label: t`历史`, panelId },
      ]} onChange={setTab} />
      <div className="flex min-w-0 items-center gap-1 max-sm:ml-auto max-sm:pb-1">
        <Select label={t`项目`} appearance="heading" value={selected} options={options} className="mx-0 max-w-44 text-sm" onChange={setSelected} />
        <Button size="icon-sm" variant="quiet" aria-label={t`搜索`} aria-pressed={searching}
          onClick={() => { setSearching(!searching); if (searching) setQuery(''); }}><IconSearch /></Button>
      </div>
    </div>
    {searching && <SearchField autoFocus value={query} onChange={setQuery} placeholder={t`搜索协作`} aria-label={t`搜索协作`} />}
    <div role="tabpanel" id={panelId} aria-labelledby={underlineTabId(panelId, page)} className="min-w-0 space-y-6">
      {page === 'plans' ? <>
        <Group title={t`未保存`} items={editing} itemKey={item => item.projectId + '/' + item.editorId} scroller={scroller}>
          {item => <Entry plan={item.plan} sub={labels.get(item.projectId)} open={() => onEdit(item.projectId, {
            editorId: item.editorId, plan: { name: '', steps: [] }, openChat: true,
          })} />}
        </Group>
        <Group title={t`Agent 草稿`} items={drafts} itemKey={d => d.sessionId} scroller={scroller}>
          {d => <Entry plan={d.plan} sub={d.input || labels.get(d.projectId)} open={() => onEdit(d.projectId, { plan: d.plan, input: d.input, sourceDraft: { sessionId: d.sessionId, createdAt: d.createdAt } })} />}
        </Group>
        <Group title={t`我的协作`} items={plans} itemKey={p => p.id} scroller={scroller}>
          {item => <SavedPlan item={item} project={labels.get(item.projectId)!} target={selected || item.projectId} edit={onEdit} reload={reload} />}
        </Group>
        <Group title={t`内置`} items={presets} itemKey={p => p.plan.name} scroller={scroller}>
          {({ plan, editorId }) => <Entry plan={plan} open={() => onEdit(target, { plan, editorId })} sub={plan.steps.map(step => step.title).join(' / ')} />}
        </Group>
        {!presets.length && !drafts.length && !editing.length && !plans.length && <EmptyState title={t`没有匹配的协作方式`} />}
      </> : <>
        <Group items={recent} itemKey={r => r.id} scroller={scroller}>
          {run => <RunEntry run={run} project={labels.get(run.projectId)!} show={onShow} />}
        </Group>
        {!recent.length && <EmptyState title={query ? t`没有匹配的协作` : page === 'active' ? t`没有正在运行的协作` : t`还没有协作记录`}>
          {!query && <Button size="sm" onClick={() => setTab('plans')}>{t`查看协作方式`}</Button>}
        </EmptyState>}
      </>}
    </div>
  </div>;
}
