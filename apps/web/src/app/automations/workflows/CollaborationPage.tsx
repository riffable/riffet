import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { WORKFLOW_BUDGET as limits, type WorkflowParticipant, type WorkflowPlan } from '@contracts';
import { IconArrowLeft, IconMessageSquareText, IconPlus, IconUpload } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/controls';
import { api, apiFor } from '@/lib/api';
import { useDiscardGuard } from '@/lib/dialogs';
import { serverOfObject } from '@/lib/server-routing';
import { toast } from '@/lib/toast';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import { errorMessage } from '@/lib/utils';
import { PageScaffold } from '../../PageScaffold';
import { useLists, useNav, useStores, useUi } from '../../state/stores';
import { ServerTag } from '../../useServerLabel';
import { active, useWorkflowRead } from './shared';
import { useExamples, WorkflowEditor, type Draft } from './WorkflowEditor';
import { CollaborationLibrary, type LibraryTab } from './CollaborationLibrary';
import { RunDetails } from './RunDetails';
import { readPlan } from './portable';

type View = { kind: 'list' } | { kind: 'edit'; projectId: string; draft: Draft } | { kind: 'run'; projectId: string; id: string };

interface Props {
  projectId?: string;
  sessionId?: string;
  runId?: string;
  definitionId?: string;
  create?: boolean;
  draft?: Draft;
  participants?: WorkflowParticipant[];
  onUse?: (plan: WorkflowPlan) => void;
  onOpenSession: (id: string) => void;
  onClose: () => void;
  onToggleSidebar: () => void;
}

export default function CollaborationPage({ projectId, sessionId, runId, definitionId, create, draft, participants, onUse, onOpenSession, onClose, onToggleSidebar }: Props) {
  const { t } = useLingui();
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY);
  const { nav } = useStores();
  const activeProject = useNav(s => s.projectId);
  const collapsed = useUi(s => s.sidebarCollapsed);
  const list = useLists(s => s.projects);
  const projects = useMemo(() => list.filter(p => !p.system && !p.archivedAt), [list]);
  const session = useLists(s => s.sessions.find(s => s.id === sessionId && s.projectId === projectId));
  const [filter, setFilter] = useState(projectId ?? '');
  const [tab, setTab] = useState<LibraryTab>();
  const [query, setQuery] = useState('');
  const preferred = projects.find(p => p.id === (filter || projectId || activeProject)) ?? projects[0];
  const examples = useExamples(preferred?.id ?? '');
  const [page, setPage] = useState<View>(() => {
    if (runId && projectId) return { kind: 'run', id: runId, projectId };
    if (draft && projectId) return { kind: 'edit', projectId, draft };
    if (create && preferred) return { kind: 'edit', projectId: preferred.id, draft: { plan: examples.blank } };
    return { kind: 'list' };
  });
  const [restoringDef, setRestoringDef] = useState(Boolean(definitionId && projectId && !draft && !runId));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const navTupleKey = (p?: string, r?: string, d?: string) => JSON.stringify([p ?? '', r ?? '', d ?? '']);
  const propKey = navTupleKey(projectId, runId, definitionId);
  const lastSyncedRef = useRef(propKey);
  const lastEmittedRef = useRef<string | undefined>(undefined);
  const [restoreTarget, setRestoreTarget] = useState<{ projectId: string; definitionId: string } | undefined>(() =>
    definitionId && projectId && !draft && !runId ? { projectId, definitionId } : undefined,
  );
  useEffect(() => {
    if (!restoreTarget) return;
    const controller = new AbortController();
    setRestoringDef(true);
    void api.workflowVersions(restoreTarget.projectId, restoreTarget.definitionId, controller.signal)
      .then(({ versions }) => {
        if (controller.signal.aborted) return;
        const latest = versions.at(-1);
        if (latest) setPage({ kind: 'edit', projectId: restoreTarget.projectId, draft: { plan: latest.plan, definition: latest } });
        else setPage({ kind: 'list' });
      })
      .catch(() => {
        if (!controller.signal.aborted) setPage({ kind: 'list' });
      })
      .finally(() => { if (!controller.signal.aborted) setRestoringDef(false); });
    return () => controller.abort();
  }, [restoreTarget]);
  useEffect(() => {
    if (propKey === lastSyncedRef.current) return;
    if (propKey === lastEmittedRef.current) {
      lastSyncedRef.current = propKey;
      return;
    }
    if (dirtyRef.current) return;
    lastSyncedRef.current = propKey;
    if (runId && projectId) {
      setRestoreTarget(undefined);
      setRestoringDef(false);
      setPage({ kind: 'run', projectId, id: runId });
    } else if (definitionId && projectId && !draft) {
      setRestoreTarget({ projectId, definitionId });
    } else if (!runId && !definitionId && !draft) {
      setRestoreTarget(undefined);
      setRestoringDef(false);
      setFilter(projectId ?? '');
      setPage({ kind: 'list' });
    }
  }, [propKey, projectId, runId, definitionId, draft]);
  useEffect(() => {
    if (restoringDef) return;
    const next = page.kind === 'run'
      ? { collaborationProjectId: page.projectId, collaborationRunId: page.id, collaborationDefId: undefined }
      : page.kind === 'edit' && page.draft.definition?.id
        ? { collaborationProjectId: page.projectId, collaborationRunId: undefined, collaborationDefId: page.draft.definition.id }
        : { collaborationProjectId: filter || undefined, collaborationRunId: undefined, collaborationDefId: undefined };
    lastEmittedRef.current = navTupleKey(next.collaborationProjectId, next.collaborationRunId, next.collaborationDefId);
    nav.set(next);
  }, [page, filter, restoringDef, nav]);
  const guard = useDiscardGuard(dirty, busy);
  const applied = useRef(false);
  useEffect(() => nav.registerCollaborationBeforeLeave(guard.confirm, () => !applied.current && (dirty || busy)),
    [nav, guard.confirm, dirty, busy]);
  const scroller = useRef<HTMLDivElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => { scroller.current?.scrollTo({ top: 0 }); }, [page, filter, tab, query]);
  const home = () => guard.close(() => {
    if (page.kind === 'list') return onClose();
    setDirty(false);
    setPage({ kind: 'list' });
  });
  const edit = (id: string, draft: Draft) => {
    pending.current?.abort();
    setPage({ kind: 'edit', projectId: id, draft });
  };
  const show = (id: string, runId: string) => {
    pending.current?.abort();
    setDirty(false);
    setPage({ kind: 'run', projectId: id, id: runId });
  };
  const currentProject = page.kind === 'list' ? preferred : projects.find(p => p.id === page.projectId);

  async function importFile(file: File) {
    if (!preferred || busy) return;
    if (file.size > limits.importBytes) { toast.error(t`协作文件过大`); return; }
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    try {
      const raw = readPlan(JSON.parse(await file.text()));
      if (!raw) { toast.error(t`无法识别这个协作文件`); return; }
      const plan = await api.validateWorkflow(preferred.id, raw, request.signal);
      if (!request.signal.aborted) edit(preferred.id, { plan, imported: true });
    } catch (error) {
      if (!request.signal.aborted) toast.error(error instanceof SyntaxError ? t`无法识别这个协作文件` : errorMessage(error, t`无法导入协作方式`));
    } finally {
      if (pending.current === request) { setBusy(false); pending.current = null; }
    }
  }

  if (page.kind === 'edit') return <WorkflowEditor projectId={page.projectId} onOpenSession={onOpenSession}
    session={session?.projectId === page.projectId ? session : undefined}
    projectName={currentProject?.name} sidebarCollapsed={!mobile && collapsed} onToggleSidebar={onToggleSidebar} onBack={home}
    draft={page.draft} busy={busy} setDirty={setDirty} setBusy={setBusy} onRun={id => show(page.projectId, id)}
    participants={page.projectId === projectId ? participants : undefined}
    onUse={page.projectId === projectId && onUse ? plan => { applied.current = true; onUse(plan); } : undefined} />;
  const title = page.kind === 'list' ? t`Agent 协作` : t`协作详情`;
  return <PageScaffold
    title={page.kind === 'list' ? title : <span className="flex min-w-0 items-center gap-2">
      <Button className="max-md:hidden" size="icon-sm" variant="quiet" onClick={home} aria-label={t`返回`}><IconArrowLeft /></Button>
      <span className="truncate">{title}</span>
    </span>}
    meta={page.kind !== 'list' && currentProject && <span className="flex min-w-0 items-center gap-1.5 text-xs text-fg-3">
      <span className="truncate">{currentProject.name}</span><ServerTag objectId={currentProject.id} />
    </span>}
    mobileBack={page.kind !== 'list' ? { label: t`返回`, onBack: home } : undefined}
    sidebarCollapsed={!mobile && collapsed} onOpenSidebar={onToggleSidebar} onExpandSidebar={onToggleSidebar} onClose={home}
    column={page.kind === 'list' ? 'document' : 'board'} scrollRef={scroller}
    actions={page.kind === 'list' && preferred && <>
      <input type="file" hidden ref={upload} accept=".json,application/json" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void importFile(file);
      }} />
      {!serverOfObject(preferred.id) && <Button size="sm" variant="ghost" disabled={busy} aria-label={t`在会话中设计`} onClick={() => edit(preferred.id, { plan: examples.blank, openChat: true })}>
        <IconMessageSquareText /><span className="max-md:hidden">{t`在会话中设计`}</span>
      </Button>}
      <Button size="sm" variant="quiet" busy={busy} aria-label={t`导入`} onClick={() => upload.current?.click()}><IconUpload /><span className="max-md:hidden">{t`导入`}</span></Button>
      <Button size="sm" variant="primary" disabled={busy} onClick={() => edit(preferred.id, { plan: examples.blank })}><IconPlus />{t({ message: '新建协作', context: 'flows' })}</Button>
    </>}>
    {page.kind === 'list' ? preferred
      ? <Library projects={projects} selected={filter} setSelected={setFilter} tab={tab} setTab={setTab} query={query} setQuery={setQuery}
          sessionId={sessionId} target={preferred.id} examples={examples.plans} scroller={scroller} onEdit={edit} onShow={show} />
      : <EmptyState title={t`还没有可用的项目`} description={t`添加项目后可以发起协作。`} />
      : <RunDetails key={page.id} projectId={page.projectId} runId={page.id} onRun={id => show(page.projectId, id)}
            onSave={draft => edit(page.projectId, draft)} busy={busy} setBusy={setBusy} onOpenSession={onOpenSession} />}
  </PageScaffold>;
}

function Library(props: Omit<React.ComponentProps<typeof CollaborationLibrary>, 'records' | 'reload'>) {
  const { t } = useLingui();
  const servers = useLists(s => s.servers);
  const linked = useLists(s => s.linkedStatus);
  const { projects, selected } = props;
  const targets = useMemo(() => {
    const ids = new Set(projects.filter(p => !selected || selected === p.id).map(p => serverOfObject(p.id)));
    return Array.from(ids).filter(id => !id || (linked[id] !== 'offline' && servers.some(s => s.id === id && s.online !== false)));
  }, [projects, selected, servers, linked]);
  const read = useCallback(async (signal: AbortSignal) => {
    if (selected && targets.length) {
      const data = await api.workflows(selected, signal);
      return { ...data, drafts: (data.drafts ?? []).map(d => ({ ...d, projectId: selected })) };
    }
    const results = await Promise.allSettled(targets.map(id => apiFor(id).workflowLibrary(signal)));
    const available = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : []);
    if (!available.length) {
      const failed = results.find(r => r.status === 'rejected');
      throw failed?.reason ?? new Error(t`服务器已离线`);
    }
    return {
      definitions: available.flatMap(r => r.definitions),
      runs: available.flatMap(r => r.runs),
      drafts: available.flatMap(r => r.drafts ?? []),
    };
  }, [selected, targets, t]);
  const { data, feedback, reload } = useWorkflowRead(
    read,
    d => props.tab === 'active' || d.runs.some(active),
    useCallback((event: { projectId: string }) => !selected || event.projectId === selected, [selected]),
    selected || undefined,
  );
  if (!data) return <div className="space-y-4">
    {selected && <Button size="sm" variant="ghost" onClick={() => props.setSelected('')}><IconArrowLeft />{t`全部项目`}</Button>}
    {feedback}
  </div>;
  return <>
    {feedback}
    <CollaborationLibrary {...props} records={data} reload={reload} />
  </>;
}
