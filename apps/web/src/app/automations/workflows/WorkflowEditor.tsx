import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useLingui } from '@lingui/react/macro';
import { WORKFLOW_BUDGET as limits, workflowDependencies, type Session, type WorkflowParticipant, type WorkflowDefinition, type WorkflowPlan, type WorkflowSave, type WorkflowStep } from '@contracts';
import { IconArrowLeft, IconCheck, IconCopy, IconDownload, IconEllipsis, IconExternalLink, IconGitMerge, IconHistory, IconMessageCirclePlus, IconPlay, IconPlus, IconRedo2, IconSettings, IconSparkles, IconTrash2, IconUndo2, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Field, Input, Select, Switch } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Notice } from '@/components/ui/notice';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { serverOfObject } from '@/lib/server-routing';
import { toast } from '@/lib/toast';
import { cn, errorMessage, formatDateTime, newId } from '@/lib/utils';
import { PageScaffold } from '../../PageScaffold';
import { ServerTag } from '../../useServerLabel';
import { refreshCollaborations } from './sessionRuns';
import { exportPlan } from './portable';
import { useFlowChat } from './useFlowChat';
import { AiEditPanel } from './AiEditPanel';
import { StartCollaboration } from './StartCollaboration';
import { StepPalette } from './StepPalette';
import { EdgeInspector, DeleteSelection } from './GraphInspectors';
import { useGraphHistory } from './graphHistory';
import { copySteps, deleteItems, ensurePositions, graphEdges, graphIssue, insertStep, layoutPlan, COLUMN, NODE_WIDTH, NODE_HEIGHT, type Point } from './graphOps';
import { atCenter, emptySelection, fitOptions, WorkflowCanvas, type FlowInstance, type Insertion } from './WorkflowCanvas';
import { incomplete, isRole, StepForm, useEligibleTargets, useTargets } from './StepForm';
import { useWorkflowRead } from './shared';

export interface Draft { editorId?: string; openChat?: boolean; plan: WorkflowPlan; input?: string; definition?: WorkflowDefinition; sourceDraft?: WorkflowSave['sourceDraft']; imported?: boolean }

export function useExamples(projectId: string): { blank: WorkflowPlan; plans: Array<{ editorId: string; plan: WorkflowPlan }> } {
  const { t } = useLingui();
  const agents = useTargets(projectId).filter(b => b.capabilities.consultPermission);
  const first = agents[0]?.backendId ?? '';
  const second = agents[1]?.backendId ?? first;
  return {
    blank: { name: '', steps: [] },
    plans: [
      { editorId: 'preset:research', plan: { name: t`并行调研`, steps: [
        { id: 'code', title: t`现有实现`, prompt: t`查阅本项目的实现和约束，列出相关源码与证据。`, agent: first },
        { id: 'alternatives', title: t`可选方案`, prompt: t`独立查找可选方案，说明依据、代价和适用条件。`, agent: second },
        { id: 'summary', title: t`汇总结论`, prompt: t`对照两份报告，给出建议、分歧和待核实项。`, agent: first, dependsOn: ['code', 'alternatives'] },
      ] } },
      { editorId: 'preset:review', plan: { name: t`独立审查`, steps: [
        { id: 'requirements', title: t`需求核对`, prompt: t`独立对照需求与当前改动，列出遗漏和证据。`, agent: first },
        { id: 'risks', title: t`回归风险`, prompt: t`独立检查当前改动的回归风险，列出复现条件。`, agent: second },
        { id: 'accept', title: t`验收`, prompt: t`审查结果是否通过？`, dependsOn: ['requirements', 'risks'] },
      ] } },
    ],
  };
}

function Versions({ definition, onPick }: { definition: WorkflowDefinition; onPick: (item: WorkflowDefinition) => void }) {
  const { t } = useLingui();
  const read = useCallback((signal: AbortSignal) => api.workflowVersions(definition.projectId, definition.id, signal), [definition.id, definition.projectId, definition.version]);
  const { data, feedback } = useWorkflowRead(read);
  return <>{feedback}{data && <Select label={t`版本`} value={String(definition.version)}
    options={data.versions.map(item => ({ value: String(item.version), label: `v${item.version} · ${formatDateTime(item.createdAt)}` }))}
    onChange={key => { const item = data.versions.find(v => v.version === Number(key)); if (item) onPick(item); }} />}</>;
}

interface EditorProps {
  onOpenSession: (id: string) => void;
  onBack: () => void;
  onToggleSidebar: () => void;
  sidebarCollapsed: boolean;
  projectName?: string;
  projectId: string;
  session?: Session;
  draft: Draft;
  busy: boolean;
  participants?: WorkflowParticipant[];
  setDirty: (flag: boolean) => void;
  setBusy: (flag: boolean) => void;
  onRun: (id: string) => void;
  onUse?: (plan: WorkflowPlan) => void;
}

type Panel = 'inspect' | 'settings' | 'ai';
export function WorkflowEditor({ projectId, projectName, session, draft, busy, setDirty, setBusy, onRun, onUse, participants = [],
  onBack, onOpenSession, onToggleSidebar, sidebarCollapsed }: EditorProps) {
  const { t } = useLingui();
  const [base, setBase] = useState(() => ({ ...draft, plan: ensurePositions(draft.plan) }));
  const { plan, commit, reset, undo, redo, endGroup, canUndo, canRedo } = useGraphHistory(base.plan);
  const [selection, select] = useState(emptySelection);
  const [draftId] = useState(() => draft.editorId ?? 'draft:' + (draft.sourceDraft?.sessionId ?? newId()));
  const editorId = base.definition ? 'saved:' + base.definition.id : draftId;
  const chat = useFlowChat(projectId, editorId, plan, selection.nodes, participants);
  const [panel, setPanel] = useState<Panel | undefined>(() => draft.openChat || chat.session ? 'ai' : undefined);
  const [starting, setStarting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [palette, setPalette] = useState<{ anchor: Point; options: Insertion }>();
  const flow = useRef<FlowInstance | undefined>(undefined);
  const init = useCallback((instance: FlowInstance) => { flow.current = instance; }, []);
  const surface = useRef<HTMLDivElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const { canRun } = useEligibleTargets(projectId);
  const ai = panel === 'ai';
  const preview = ai ? chat.preview : undefined;
  const locked = busy || !!preview || starting || deleting;
  const definition = base.definition;
  const changed = useMemo(() => plan !== base.plan && JSON.stringify(plan) !== JSON.stringify(base.plan), [plan, base]);
  useEffect(() => setDirty(changed), [changed, setDirty]);
  const topologyError = graphIssue(plan);
  const steps = plan.steps.filter(s => selection.nodes.includes(s.id));
  const relations = graphEdges(plan);
  const selectedEdges = relations.filter(e => selection.edges.includes(e.id));
  const step = steps.length === 1 ? steps[0] : undefined;
  const edge = !steps.length && selectedEdges.length === 1 ? selectedEdges[0] : undefined;
  const count = steps.length || selectedEdges.length;
  const inspecting = panel === 'inspect' && count > 0;
  const showPanel = inspecting || ai || panel === 'settings';
  const missing = (item: WorkflowStep) => {
    if (!isRole(item.agent)) return !canRun(item);
    if (!onUse) return false;
    const slot = item.agent === '@current' ? 0 : Number(item.agent!.split('/')[1]);
    return !participants[slot]?.agent || !canRun({ ...item, ...participants[slot] });
  };
  const fit = () => requestAnimationFrame(() => { void flow.current?.fitView(fitOptions); });
  const reveal = (point?: Point) => {
    if (!point) return;
    requestAnimationFrame(() => {
      const canvas = flow.current, bounds = surface.current?.getBoundingClientRect();
      if (!canvas || !bounds) return;
      const x = point.x + NODE_WIDTH / 2, y = point.y + NODE_HEIGHT / 2;
      const center = canvas.flowToScreenPosition({ x, y });
      const zoom = canvas.getZoom();
      if (Math.abs(center.x - bounds.left - bounds.width / 2) + NODE_WIDTH * zoom / 2 >= bounds.width / 2 ||
        Math.abs(center.y - bounds.top - bounds.height / 2) + NODE_HEIGHT * zoom / 2 + 60 >= bounds.height / 2) {
        const graph = canvas.getNodesBounds(canvas.getNodes());
        const { padding } = fitOptions;
        const scale = Math.min((bounds.width - 2 * padding.x) / graph.width,
          (bounds.height - padding.top - padding.bottom) / graph.height);
        // Show neighboring steps when a small zoom adjustment is enough. In a large plan
        // keep the current reading scale and follow just the new card.
        if (scale >= zoom * 0.75) void canvas.fitView({ ...fitOptions, maxZoom: zoom });
        else void canvas.setCenter(x, y, { zoom });
      }
    });
  };
  const clear = () => { select(emptySelection); setPanel(undefined); };
  const close = () => {
    if (busy) return;
    if (ai) setPanel(count ? 'inspect' : undefined);
    else clear();
  };
  useEffect(() => { if (preview) fit(); }, [preview]);
  const invalid = () => toast.error(t`无法连接这两个步骤，请检查依赖和重复条件。`);
  const add = (options: Insertion, anchor?: Point) => {
    if (plan.steps.length >= limits.steps) { toast.info(t`最多添加 ${limits.steps} 个步骤`); return; }
    const bounds = surface.current!.getBoundingClientRect();
    const center = { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
    if (!options.edge && !options.after && !options.before && !options.at && flow.current) {
      options = { at: atCenter(flow.current.screenToFlowPosition(center)) };
    }
    setPalette({ options, anchor: anchor ?? center });
  };
  const create = (item: WorkflowStep) => {
    const next = insertStep(plan, item, palette?.options);
    setPalette(undefined);
    if (!next) return invalid();
    commit(next); select({ nodes: [item.id], edges: [] }); setPanel('inspect');
    reveal(next.steps.find(s => s.id === item.id)?.position);
  };
  const applyDelete = (next: WorkflowPlan) => {
    commit(next); clear(); setDeleting(false);
  };
  const remove = () => {
    if (!count) return;
    const affected = relations.filter(e => selection.nodes.includes(e.source) || selection.nodes.includes(e.target) || selection.edges.includes(e.id));
    // A single independent card or plain wire can be removed immediately and undone.
    if ((steps.length === 0 && affected.length === 1 && edge?.kind === 'dependency') || !affected.length) {
      const next = deleteItems(plan, selection.nodes, selectedEdges, false);
      if (next) { applyDelete(next); return; }
    }
    setDeleting(true);
  };
  const duplicate = () => {
    const next = copySteps(plan, selection.nodes);
    if (!next) { toast.info(t`无法复制所选步骤，请检查数量上限和依赖。`); return; }
    const copies = next.steps.slice(plan.steps.length);
    commit(next); select({ nodes: copies.map(s => s.id), edges: [] }); setPanel('inspect');
    reveal(copies[0]?.position);
  };
  const update = (item: WorkflowStep) => {
    const next = { ...plan, steps: plan.steps.map(s => s.id === item.id ? item : s) };
    const key = step?.id === item.id ? (['title', 'prompt'] as const).find(k => step[k] !== item[k]) : undefined;
    commit(next, key && item.id + '/' + key);
  };
  const validate = () => {
    if (!plan.name.trim()) { name.current?.focus(); toast.info(t`请填写协作名称。`); return false; }
    if (!plan.steps.length) { add({}); return false; }
    const problem = plan.steps.find(incomplete);
    if (problem) {
      select({ nodes: [problem.id], edges: [] }); setPanel('inspect'); reveal(problem.position);
      toast.info(t`请补全步骤名称、执行者和指令。`); return false;
    }
    return !topologyError;
  };
  const switchVersion = async (item: WorkflowDefinition) => {
    if (changed && !await confirmDialog({ title: t`放弃未保存的修改？`, confirmLabel: t`放弃修改`, destructive: true })) return;
    const next = ensurePositions(item.plan);
    setBase({ plan: next, definition: item }); reset(next); clear(); fit();
  };
  const save = async (asNew = false) => {
    if (locked || (ai && !complete) || (!asNew && definition && !changed) || !validate()) return;
    setBusy(true);
    try {
      const sourceDraft = (!definition && draft.sourceDraft) || chat.sourceDraft;
      const saved = await api.saveWorkflow({ projectId, plan, sourceDraft,
        editorSessionId: !definition ? chat.history[0]?.id : undefined,
        ...(definition && !asNew ? { id: definition.id, version: definition.version } : {}) });
      if (sourceDraft) refreshCollaborations(sourceDraft.sessionId);
      chat.saved();
      if (asNew) chat.reset();
      endGroup(); setBase({ plan, definition: saved });
      toast.success(t`已保存`);
    } catch (err) { toast.error(errorMessage(err, t`无法保存协作方式`)); }
    finally { setBusy(false); }
  };
  const start = async () => {
    if (locked || !validate()) return;
    if (!onUse) { setStarting(true); return; }
    const unavailable = plan.steps.find(missing);
    if (unavailable) {
      select({ nodes: [unavailable.id], edges: [] }); setPanel('inspect'); reveal(unavailable.position);
      toast.info(t`当前会话缺少匹配的参与者，仍可保存协作方式。`); return;
    }
    if (draft.imported && !await confirmDialog({ title: t`使用导入的协作方式？`, description: t`请先核对各步骤的指令、执行者和写入范围。`, confirmLabel: t`使用` })) return;
    onUse(plan);
  };
  const history = (action: () => void) => {
    action();
    if (!ai && (!step || !inspecting)) clear();
  };
  useEffect(() => {
    if (selection.nodes.some(id => !plan.steps.some(s => s.id === id))) {
      if (ai) select(emptySelection);
      else clear();
    }
  }, [ai, plan, selection.nodes]);
  const keys = (event: KeyboardEvent) => {
    if (locked || palette || event.defaultPrevented || event.nativeEvent.isComposing || (ai && event.target instanceof Element && event.target.closest('aside'))) return;
    if (event.key === 'Escape' && (count || showPanel)) {
      event.preventDefault();
      event.stopPropagation();
      clear();
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (mod && key === 's') { event.preventDefault(); event.stopPropagation(); void save(); return; }
    if (!(event.target instanceof HTMLElement || event.target instanceof SVGElement) ||
      event.target.closest('input,textarea,select,[contenteditable=true],[role=dialog],[role=menu],[role=combobox]')) return;
    if (mod && key === 'z') history(event.shiftKey ? redo : undo);
    else if (mod && key === 'y') history(redo);
    else if (mod && key === 'd' && steps.length) duplicate();
    else if (mod && key === 'a') { select({ nodes: plan.steps.map(s => s.id), edges: [] }); setPanel('inspect'); }
    else if (count && (key === 'delete' || key === 'backspace')) remove();
    else return;
    event.preventDefault(); event.stopPropagation();
  };
  const complete = !!plan.name.trim() && !!plan.steps.length && !plan.steps.some(incomplete) && !topologyError;
  const canSave = !locked && (!ai || complete) && (!definition || changed);
  const aiLabel = t`AI 编辑`, settings = t`协作设置`, runLabel = onUse ? t`本次使用` : t`发起协作`;
  const action = (label: string, icon: React.ReactNode, onClick: () => void, disabled = false, active = false) =>
    <Tip label={label}><Button size="icon-sm" variant={active ? 'secondary' : 'quiet'} aria-label={label}
      className="no-hover:size-11" disabled={disabled} onClick={onClick}>{icon}</Button></Tip>;
  const selectedCount = steps.length;
  return <div className="h-full min-h-0" onKeyDown={keys}
    onBlur={event => { if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) endGroup(); }}>
    <PageScaffold divided column="none" onClose={showPanel || count ? () => void close() : onBack} sidebarCollapsed={sidebarCollapsed}
      onOpenSidebar={onToggleSidebar} onExpandSidebar={onToggleSidebar} mobileBack={{ label: t`返回`, onBack }}
      title={<span className="flex min-w-0 items-center gap-1">
        <Button className="max-md:hidden" size="icon-sm" variant="quiet" onClick={onBack} aria-label={t`返回`}><IconArrowLeft /></Button>
        <Input ref={name} aria-label={t`协作名称`} placeholder={t`未命名协作`} maxLength={limits.historyPreviewChars} disabled={locked}
          className="field-sizing-content w-auto min-w-16 max-w-56 truncate border-transparent bg-transparent px-1.5 font-semibold hover:border-line focus:bg-elevated max-md:max-w-28"
          value={plan.name} onChange={e => commit({ ...plan, name: e.target.value }, 'name')} />
      </span>}
      meta={<span className="hidden min-w-0 items-center gap-1 truncate text-xs text-fg-3 xl:flex">
        <span className="me-1 h-3 w-px bg-line-strong" /><span className="truncate">{projectName}</span><ServerTag objectId={projectId} />
      </span>}
      actions={<>
        <span className="hidden items-center md:flex">
          {action(t`撤销`, <IconUndo2 />, () => history(undo), locked || !canUndo)}
          {action(t`重做`, <IconRedo2 />, () => history(redo), locked || !canRedo)}
          <span className="mx-2 h-4 w-px bg-line" />
        </span>
        <Tip label={aiLabel}><Button variant={ai ? 'secondary' : 'ghost'} size="sm" aria-label={aiLabel} disabled={busy}
          className="max-md:px-1.5 no-hover:min-h-11" onClick={() => ai ? void close() : setPanel('ai')}>
          <IconSparkles /><span className="max-md:hidden">{aiLabel}</span>
        </Button></Tip>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon-sm" variant="quiet" className="no-hover:size-11" aria-label={t`更多操作`} disabled={busy}><IconEllipsis /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={locked} onSelect={() => setPanel('settings')}><IconSettings />{settings}</DropdownMenuItem>
            {definition && <DropdownMenuItem disabled={locked} onSelect={() => void save(true)}><IconCopy />{t`另存为`}</DropdownMenuItem>}
            <DropdownMenuItem disabled={!!preview || !complete}
              onSelect={() => exportPlan(plan)}><IconDownload />{t`导出`}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button size="sm" variant="secondary" disabled={!canSave} onClick={() => void save()}>{t`保存`}</Button>
        <Tip label={runLabel}><Button size="sm" variant="primary" aria-label={runLabel} disabled={locked || (ai && !complete)} onClick={start}>
          {onUse ? runLabel : <><IconPlay /><span className="max-md:hidden">{runLabel}</span></>}
        </Button></Tip>
      </>}>
      <div className="@container flex size-full min-h-0 flex-col overflow-hidden">
        {topologyError && <Notice tone="danger">{topologyError}</Notice>}
        <div className="flex min-h-0 flex-1 flex-col @3xl:flex-row">
          <div className="relative min-h-0 min-w-0 flex-1" ref={surface}>
            <WorkflowCanvas plan={preview ?? plan} original={preview ? plan : undefined} selection={selection} onInit={init} missing={missing}
              edit={locked ? undefined : {
                mobileHistory: <div className="flex items-center md:hidden">
                  {action(t`撤销`, <IconUndo2 />, () => history(undo), !canUndo)}
                  {action(t`重做`, <IconRedo2 />, () => history(redo), !canRedo)}
                  <span className="mx-1 h-4 w-px bg-line" />
                </div>,
                add, onSelect: select, commit, clear: ai ? () => select(emptySelection) : clear, inspect: () => setPanel('inspect'), invalid,
                arrange: () => { commit(layoutPlan(plan)); fit(); } }}>
              {!plan.steps.length && !ai && !locked && <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3">
                <div className="pointer-events-auto flex flex-wrap justify-center gap-2 rounded-floating border border-line bg-elevated p-2 shadow-soft">
                  <Button variant="primary" onClick={() => add({})}><IconPlus />{t`添加第一步`}</Button>
                  <Button variant="ghost" onClick={() => setPanel('ai')}><IconSparkles />{aiLabel}</Button>
                </div>
              </div>}
              {!locked && selectedCount > 1 && <div className="absolute inset-x-0 top-3 mx-auto flex w-fit items-center gap-1 rounded-control border border-line bg-elevated p-1 shadow-soft">
                <Button size="sm" variant="ghost" onClick={() => add({ after: selection.nodes })}><IconGitMerge />{t`汇合 ${selectedCount} 个步骤`}</Button>
                {action(t`复制步骤`, <IconCopy />, duplicate)}
                {action(t`删除`, <IconTrash2 />, remove)}
              </div>}
            </WorkflowCanvas>
          </div>
          {showPanel && <aside className={cn('flex min-h-0 min-w-0 shrink-0 flex-col border-t border-line bg-elevated animate-in fade-in-0 duration-[var(--duration-base)] ease-[var(--ease-decelerate)] motion-reduce:animate-none @3xl:h-full @3xl:border-l @3xl:border-t-0 @3xl:slide-in-from-right-2',
            ai ? 'h-2/3 @3xl:w-96 @6xl:w-112' : 'h-1/2 @3xl:w-80 @6xl:w-96')}>
            <div className="flex min-h-12 shrink-0 items-center gap-1 border-b border-line px-4">
              <h2 className="mr-auto truncate text-sm font-semibold">{ai ? aiLabel : panel === 'settings' ? settings : step ? t`步骤设置` : edge ? t`连线设置` : t`已选 ${count} 项`}</h2>
              {ai && chat.history.length > 0 && <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="icon-sm" variant="quiet" className="no-hover:size-11" aria-label={t`编辑记录`} disabled={chat.creating || chat.uncertain}><IconHistory /></Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-72">
                  {chat.history.map(item => <DropdownMenuItem key={item.id} onSelect={() => chat.open(item)}>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{item.title}</span>
                      <span className="block truncate text-xs text-fg-3">{formatDateTime(item.lastActivityAt ?? item.createdAt)}</span>
                    </span>
                    {item.id === chat.session?.id && <IconCheck aria-label={t`当前会话`} />}
                  </DropdownMenuItem>)}
                </DropdownMenuContent>
              </DropdownMenu>}
              {ai && chat.session && <>
                {action(t`打开会话`, <IconExternalLink />, () => onOpenSession(chat.session!.id))}
                {action(t`新建会话`, <IconMessageCirclePlus />, chat.reset)}
              </>}
              {inspecting && steps.length > 0 && action(t`复制步骤`, <IconCopy />, duplicate, locked)}
              {inspecting && !edge && action(t`删除`, <IconTrash2 />, remove, locked)}
              {action(t`关闭`, <IconX />, () => void close(), busy)}
            </div>
            <div className={cn('min-h-0 flex-1', ai ? 'flex flex-col overflow-hidden' : 'overflow-y-auto overscroll-contain p-4')} key={panel === 'inspect' ? step?.id ?? edge?.id : panel}>
              {ai ? <AiEditPanel projectId={projectId} plan={plan} count={selection.nodes.length} chat={chat}
                draftKey={`flow:${projectId}:${editorId}`}
                onOpenSession={onOpenSession} onApply={next => { commit(next); chat.apply(); fit(); }} />
                : <fieldset disabled={busy} className="min-w-0 space-y-4">
                  {panel === 'settings' ? <>
                    {definition && <Field label={t`版本`}><Versions definition={definition} onPick={switchVersion} /></Field>}
                    <PlanOptions projectId={projectId} plan={plan} setPlan={next => commit(next, next.allowedPlugins !== plan.allowedPlugins || next.deliveryPlugins !== plan.deliveryPlugins ? 'plugins' : undefined)} />
                  </> : step ? <>
                    <StepForm projectId={projectId} step={step} steps={plan.steps} onChange={update} roles />
                    <Button variant="secondary" className="w-full" onClick={() => {
                      const after = workflowDependencies(step);
                      add({ after, at: { x: step.position!.x + COLUMN, y: step.position!.y } });
                    }}><IconPlus />{t`添加并行步骤`}</Button>
                  </> : edge ? <EdgeInspector plan={plan} edge={edge} replace={next => { commit(next); clear(); }}
                    insert={() => add({ edge })} remove={remove} /> : <>
                    {steps.map(item => <p key={item.id} className="truncate text-sm">{item.title || t`未命名步骤`}</p>)}
                    {steps.length > 1 && <Button onClick={() => add({ after: selection.nodes })}><IconGitMerge />{t`添加共同的后续步骤`}</Button>}
                  </>}
                </fieldset>}
            </div>
          </aside>}
        </div>
      </div>
      {palette && <StepPalette projectId={projectId} anchor={palette.anchor} create={create} close={() => setPalette(undefined)} />}
      {deleting && <DeleteSelection plan={plan} nodes={selection.nodes} edges={selectedEdges} apply={applyDelete} close={() => setDeleting(false)} />}
      {starting && <StartCollaboration projectId={projectId} plan={plan} definition={changed ? undefined : definition} session={session}
        participants={participants} initialInput={draft.input} imported={draft.imported} onBusy={setBusy} onRun={onRun} onClose={() => setStarting(false)} />}
    </PageScaffold>
  </div>;
}

function PlanOptions({ projectId, plan, setPlan }: {
  projectId: string; plan: WorkflowPlan; setPlan: (plan: WorkflowPlan) => void;
}) {
  const { t } = useLingui();
  const [plugins, setPlugins] = useState(() => plan.allowedPlugins?.join(', ') ?? '');
  const idsOf = (v: string) => [...new Set(v.split(',').map(id => id.trim()).filter(Boolean))];
  useEffect(() => {
    if (JSON.stringify(idsOf(plugins)) !== JSON.stringify(plan.allowedPlugins ?? [])) setPlugins(plan.allowedPlugins?.join(', ') ?? '');
  }, [plan.allowedPlugins, plugins]);
  const granted = Boolean(plan.allowedPlugins?.length);
  const global = plan.scope === 'global';
  return <div className="grid gap-4">
      <Field label={t`保存范围`}>
        <Select label={t`保存范围`} value={plan.scope ?? 'project'} options={[
          { value: 'project', label: t`当前项目` },
          { value: 'global', label: t`这台服务器的所有项目`, disabled: granted },
        ]} onChange={scope => setPlan({ ...plan, scope })} />
      </Field>
      <Field label={t`并行上限`}><Select label={t`并行上限`} value={String(plan.parallel ?? '')}
        options={[{ value: '', label: t`默认` }, ...Array.from({ length: limits.parallel }, (_, i) => ({ label: String(i + 1), value: String(i + 1) }))]}
        onChange={value => setPlan({ ...plan, parallel: Number(value) || undefined })} /></Field>
      {!serverOfObject(projectId) && !global && <Field label={t`允许启动的插件 ID`} hint={t`逗号分隔。受信任的进程内插件可启动此版本并读取自己发起的运行结果。`}>
        <Input value={plugins} onChange={e => {
          setPlugins(e.target.value);
          const ids = idsOf(e.target.value);
          const readers = plan.deliveryPlugins?.filter(id => ids.includes(id));
          setPlan({ ...plan, allowedPlugins: ids.length ? ids : undefined, deliveryPlugins: readers?.length ? readers : undefined });
        }} />
      </Field>}
      {!serverOfObject(projectId) && !global && granted && plan.steps.some(step => step.worktree) &&
        <Field label={t`允许读取交付文件`} hint={t`插件可读取自己发起的工作流中自动保存的文件原文和修改结果。`}>
          {plan.allowedPlugins?.map(id => <label key={id} className="flex items-center justify-between gap-2 text-sm">
            <span className="truncate">{id}</span>
            <Switch checked={!!plan.deliveryPlugins?.includes(id)} onCheckedChange={enabled => {
              const readers = new Set(plan.deliveryPlugins);
              if (enabled) readers.add(id);
              else readers.delete(id);
              setPlan({ ...plan, deliveryPlugins: readers.size ? [...readers] : undefined });
            }} />
          </label>)}
        </Field>}
  </div>;
}
