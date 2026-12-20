import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { CHANGES_BUDGET, type FileHistory, type FileRevision, type RevisionDiff, type RevisionPaths, type UndoPreview } from '@contracts';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { EmptyState, Select, Spinner } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { RowActions, rowReveal } from '@/components/ui/list-row';
import { Notice } from '@/components/ui/notice';
import { IconArrowLeft, IconEllipsis, IconHistory, IconRefreshCw } from '@/components/icons';
import { Tip } from '@/components/ui/tooltip';
import { isExplicitFilePath } from '@/lib/files';
import { api, apiFor, HttpError, type ProjectRecord } from '@/lib/api';
import { serverOfObject } from '@/lib/server-routing';
import { useCollaborationNavigation } from '../automations/workflows/navigation';
import { useStores } from '../state/stores';
import { confirmDialog } from '@/lib/dialogs';
import { errorMessage, formatDateTime, newId } from '@/lib/utils';
import { RevisionFile, RevisionRow } from './RevisionFile';
import { UndoGroup } from './UndoGroup';
import { toast } from '@/lib/toast';
import { DiffView } from '../session/TimelineBlocks';

type Props = { projectId: string; path?: string; close: () => void; onChanged: () => void };

export function FileHistoryButton({ project, path, disabled, onChanged, git }: {
  project: ProjectRecord; path: string; disabled?: boolean; onChanged: () => void; git?: boolean;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  if (project.system || project.archivedAt || !path || isExplicitFilePath(path)) return null;
  const label = git ? t`File History` : t`文件历史`;
  return <>
    <Tip label={label}><Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={label} disabled={disabled}
      onClick={() => setOpen(true)}><IconHistory /></Button></Tip>
    {open && <FileHistoryDialog key={project.id + path} projectId={project.id} path={path} close={() => setOpen(false)} onChanged={onChanged} />}
  </>;
}

export function FileHistoryDialog({ path, ...props }: Props) {
  const [scope, setScope] = useState<{ path?: string; focus?: FileRevision }>({ path });
  return <HistoryScope key={props.projectId + ':' + (scope.path ?? '')} {...props} {...scope} origin={path}
    selectPath={(next, focus) => setScope({ path: next, focus })} />;
}

function HistoryScope({ projectId, close, onChanged, path, origin, focus, selectPath }: Props & {
  origin?: string; focus?: FileRevision; selectPath: (path?: string, focus?: FileRevision) => void;
}) {
  const { t } = useLingui();
  const { lists, nav, ui } = useStores();
  const localProject = serverOfObject(projectId) === undefined;
  const openCollaboration = useCollaborationNavigation();
  const copying = useRef<{ revisionId: string; key: string } | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [history, setHistory] = useState<FileHistory>();
  const [baseId, setBaseId] = useState('');
  const [revision, setRevision] = useState(focus?.id ?? '');
  const [cursor, setCursor] = useState<{ id: string; keep: string[] }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void api.fileHistory(projectId, cursor?.id, controller.signal, path).then(data => {
      if (controller.signal.aborted) return;
      setHistory(old => {
        // Preserve a selected older version when switching from a project row to that file.
        if (!old || !cursor) {
          if (!generation && focus && data.nextCursor && focus.sequence < (data.revisions.at(-1)?.sequence ?? 0)) {
            return { ...data, revisions: [...data.revisions, focus] };
          }
          return data;
        }
        const pinned = old.revisions.filter(item => cursor.keep.includes(item.id));
        const revisions = [...pinned, ...data.revisions.filter(item => !cursor.keep.includes(item.id))];
        return { ...old, nextCursor: data.nextCursor, revisions: revisions.sort((a, b) => b.sequence - a.sequence) };
      });
      setError('');
    }, cause => { if (!controller.signal.aborted) setError(errorMessage(cause, t`无法读取文件历史`)); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [projectId, path, cursor, generation, focus, t]);
  function refresh() {
    setHistory(undefined);
    setRevision('');
    setBaseId('');
    setCursor(undefined);
    setGeneration(n => n + 1);
  }
  async function change(action: () => Promise<unknown>) {
    setBusy(true);
    try { await action(); refresh(); }
    catch (cause) { setError(errorMessage(cause, t`无法保存版本`)); }
    finally { setBusy(false); }
  }
  async function forkProject(revisionId: string) {
    const server = serverOfObject(projectId);
    setBusy(true);
    try {
      const remote = apiFor(server);
      const location = await remote.taskWorkspaceLocation();
      if (!location.available) throw new Error(t`任务目录不可用`);
      if (!await confirmDialog({ title: t`从此版本新建协作项目？`, detail: location.path,
        description: t`副本保存在项目所在的服务器，只包含已记录的文件。`, confirmLabel: t`新建项目` })) return;
      if (copying.current?.revisionId !== revisionId) copying.current = { revisionId, key: newId() };
      const created = await remote.createHistoryProject(projectId, revisionId, copying.current.key);
      copying.current = undefined;
      lists.upsertProject(created, server);
      close();
      openCollaboration({ projectId: created.id });
    } catch (cause) { setError(errorMessage(cause, t`无法新建项目`)); }
    finally { setBusy(false); }
  }
  async function recover(checkpointId: string) {
    if (!await confirmDialog({ title: t`恢复中断的撤销？`, description: t`只恢复上次撤销时写入且之后没有变化的文件。`,
      confirmLabel: t`恢复`, destructive: true })) return;
    await change(async () => {
      const result = await api.recoverUndo(projectId, checkpointId);
      if (result.skipped.length) toast.error(t`以下文件保留了当前内容，原文在检查点中。` + ' ' + result.skipped.join(', '));
      onChanged();
    });
  }
  const selected = history?.revisions.find(r => r.id === revision) ?? history?.revisions[0];
  const currentId = history?.headId ?? history?.revisions[0]?.id;
  const canUndo = !busy && !loading && !history?.interruptedUndo && !baseId && !!selected?.parentId && selected.complete && !selected.meta?.gap;
  const changed = () => { refresh(); onChanged(); };
  const versions = useMemo(() => (history?.revisions ?? []).map(v => ({
    value: v.id, label: '#' + v.sequence, detail: formatDateTime(v.createdAt), sequence: v.sequence,
  })), [history]);
  const comparisons = useMemo(() => [
    { value: '', label: t`本次修改` },
    ...versions.filter(v => selected && v.sequence < selected.sequence && v.value !== selected.parentId)
      .map(v => ({ ...v, label: t`与 ${v.label} 比较` })),
  ], [versions, selected, t]);
  const canFork = !path && selected?.complete;
  const toolbar = (actions?: ReactNode) => history && selected && (
    <div className="-mx-1.5 flex shrink-0 flex-wrap items-center gap-1 edge-b pb-2">
      {versions.length > 1 ? <Select appearance="inline" className="text-fg-2" disabled={busy || loading} label={t`版本`}
        triggerLabel={'#' + selected.sequence + ' · ' + formatDateTime(selected.createdAt)}
        value={selected.id} onChange={id => { setRevision(id); setBaseId(''); }} options={versions} />
        : <span className="px-1.5 text-xs text-fg-3">#{selected.sequence} · {formatDateTime(selected.createdAt)}</span>}
      {comparisons.length > 1 && <Select appearance="inline" disabled={busy || loading}
        label={t`比较范围`} value={baseId} onChange={setBaseId} options={comparisons} />}
      {history.nextCursor && <Button size="xs" variant="quiet" disabled={busy} busy={loading && !!cursor}
        onClick={() => setCursor({ id: history.nextCursor!, keep: [selected.id, baseId] })}>{t`更早版本`}</Button>}
      {actions}
    </div>
  );
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent size="content" mobileFullscreen aria-describedby={undefined}>
      <DialogHeader className="flex-row items-center gap-1 pt-3">
        {path && <Tip label={t`项目历史`}><Button size="icon-sm" variant="quiet" className="-ml-1.5 no-hover:size-11"
          aria-label={t`项目历史`} onClick={() => selectPath(undefined, selected)}><IconArrowLeft /></Button></Tip>}
        <DialogTitle className="flex min-w-0 flex-1 items-baseline gap-2">
          <span className="shrink-0">{t`文件历史`}</span>
          {path && <Tip label={path}><span className="truncate font-mono text-xs font-normal text-fg-3 [direction:rtl]"><bdi>{path}</bdi></span></Tip>}
        </DialogTitle>
        {history && <>
          {!path && <Button size="xs" variant="ghost" disabled={loading} busy={busy}
            onClick={() => void change(() => api.captureFiles(projectId, newId()))}>{t`保存版本`}</Button>}
          <Tip label={t`刷新`}><Button size="icon-sm" variant="quiet" className="no-hover:size-11" aria-label={t`刷新`}
            disabled={busy || loading} onClick={refresh}><IconRefreshCw /></Button></Tip>
          {!path && (origin || canFork) && <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-sm" variant="quiet" className="no-hover:size-11" aria-label={t`更多`} disabled={busy || loading}><IconEllipsis /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {origin && <DropdownMenuItem onSelect={() => selectPath(origin)}>{t`仅此文件`}</DropdownMenuItem>}
              {canFork && selected && <DropdownMenuItem onSelect={() => void forkProject(selected.id)}>{t`从此版本协作`}</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>}
        </>}
      </DialogHeader>
      <DialogBody className="flex min-h-0 flex-col gap-3">
        {error && <Notice tone="danger">{error} {!history && <Button size="xs" variant="ghost" onClick={refresh}>{t`重试`}</Button>}</Notice>}
        {!history && !error && <Spinner />}
        {history && <>
          {history.interruptedUndo && <Notice tone="warning">
            <Button size="xs" variant="secondary" busy={busy} onClick={() => void recover(history.interruptedUndo!.checkpointId)}>
              {t`恢复中断的撤销`} · {history.interruptedUndo.count}
            </Button>
          </Notice>}
          {history.degraded && <Notice tone="warning">{t`自动记录可能不完整，可手动保存版本。`}</Notice>}
          {!selected && !loading && <EmptyState title={path ? t`没有这个文件的历史记录` : t`还没有保存的版本`}
            description={localProject ? undefined : t`可在项目所在服务器的「文件与编辑器」设置中开启自动记录。`}>
            {localProject && <Button size="sm" variant="secondary" className="no-hover:h-11" disabled={busy}
              onClick={() => void nav.navigate(() => {
                close();
                nav.openSettings('files');
                ui.setMobileSidebar(false);
              }, { keepUnderlying: true, history: 'push' })}>{t`文件与编辑器设置`}</Button>}
          </EmptyState>}
          {selected && currentId && <>
            {path && toolbar()}
            {path && !selected.complete && <Notice tone="warning">{t`部分文件缺少快照`}</Notice>}
            {selected.meta?.gap && <Notice tone="warning">{t`期间可能缺少中间版本`}</Notice>}
            {path ? <div className="min-h-0 overflow-auto">
              <HistoryDiff key={selected.id + ':' + baseId + ':' + currentId} projectId={projectId} revisionId={selected.id} baseId={baseId}
                path={path} currentId={currentId} canUndo={canUndo} changed={changed} />
            </div> : <HistoryFiles toolbar={toolbar} key={selected.id + ':' + baseId + ':' + currentId} projectId={projectId} revisionId={selected.id} baseId={baseId}
              currentId={currentId} canUndo={canUndo} changed={changed} selectPath={file => selectPath(file, baseId ? undefined : selected)} />}
          </>}
        </>}
      </DialogBody>
    </DialogContent>
  </Dialog>;
}

type Comparison = {
  projectId: string; revisionId: string; baseId: string; currentId: string; canUndo: boolean; changed: () => void;
};

function HistoryFiles({ selectPath, toolbar, ...scope }: Comparison & {
  selectPath: (path: string) => void; toolbar: (actions?: ReactNode) => ReactNode;
}) {
  const { t } = useLingui();
  const { projectId, revisionId, baseId } = scope;
  const [page, setPage] = useState<RevisionPaths>();
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const [chosen, setChosen] = useState<string[]>([]);
  const [path, setPath] = useState('');
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    setLoading(true);
    void api.revisionPaths(projectId, revisionId, cursor, controller.signal, baseId).then(data => {
      if (!controller.signal.aborted) setPage(data);
    }, cause => { if (!controller.signal.aborted) setError(errorMessage(cause, t`无法读取文件历史`)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [projectId, revisionId, cursor, baseId, t, retry]);
  function go(next?: string) {
    setPath('');
    setPage(undefined);
    setCursors(old => next ? [...old, next] : old.slice(0, -1));
  }
  if (error || !page) return <>{toolbar()}{error
    ? <Notice tone="danger">{error} <Button size="xs" variant="ghost" onClick={() => setRetry(n => n + 1)}>{t`重试`}</Button></Notice>
    : <Spinner />}</>;
  const selectable = scope.canUndo && page.complete;
  const undoAll = !cursor && !page.nextCursor && page.total <= CHANGES_BUDGET.undoFiles && page.total > 0 &&
    page.files.every(file => file.status === 'modified' && !file.binary && file.complete !== false);
  return <>
    {toolbar(selectable && (chosen.length > 0 || undoAll) && <div className="ml-auto flex items-center gap-1">
      <UndoGroup projectId={projectId} source={{ kind: 'revision', revisionId, currentId: scope.currentId,
        paths: chosen.length ? chosen : undefined }} onChanged={scope.changed} />
      {chosen.length > 0 && <Button size="xs" variant="ghost" onClick={() => setChosen([])}>{t`清空选择`}</Button>}
    </div>)}
    <div className="min-h-0 overflow-auto">
      {!page.complete && <Notice tone="warning">{t`比较范围内有文件缺少快照`}</Notice>}
      {page.complete && !page.total && <Notice>{t`没有文件改动`}</Notice>}
      {page.files.map(file => <div key={file.path}>
        <RevisionRow file={file} open={path === file.path} toggle={() => setPath(path === file.path ? '' : file.path)}
          actions={<>
            {selectable && page.total > 1 && file.status === 'modified' && !file.binary && file.complete !== false &&
              <Checkbox className={chosen.length ? undefined : rowReveal} aria-label={t`选择 ${file.path}`} checked={chosen.includes(file.path)}
                disabled={chosen.length >= CHANGES_BUDGET.undoFiles && !chosen.includes(file.path)}
                onCheckedChange={checked => setChosen(old => checked ? [...old, file.path] : old.filter(p => p !== file.path))} />}
            <RowActions><Tip label={t`仅此文件`}><Button size="icon-xs" variant="quiet" aria-label={t`仅此文件`}
            onClick={() => selectPath(file.path)}><IconHistory /></Button></Tip></RowActions></>} />
        {path === file.path && <HistoryDiff {...scope} path={file.path} />}
      </div>)}
      {(cursor || page.nextCursor) && <div className="flex items-center gap-2">
        {cursor && <Button size="sm" variant="ghost" disabled={loading} onClick={() => go()}>{t`上一页`}</Button>}
        <span className="text-xs tabular-nums text-fg-3">{cursors.length + 1} / {Math.ceil(page.total / CHANGES_BUDGET.pageSize)}</span>
        {page.nextCursor && <Button size="sm" variant="ghost" disabled={loading} onClick={() => go(page.nextCursor!)}>{t`下一页`}</Button>}
      </div>}
    </div>
  </>;
}

function HistoryDiff({ projectId, revisionId, baseId, path, currentId, canUndo, changed }: Comparison & { path: string }) {
  const { t } = useLingui();
  const [diff, setDiff] = useState<RevisionDiff>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [same, setSame] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api.revisionDiff(projectId, revisionId, path, controller.signal, baseId).then(data => {
      if (!controller.signal.aborted) setDiff(data);
    }, cause => {
      if (controller.signal.aborted) return;
      if (baseId && cause instanceof HttpError && cause.code === 'CHANGES_IDENTICAL') setSame(true);
      else setError(errorMessage(cause, t`无法读取文件历史`));
    });
    return () => controller.abort();
  }, [projectId, revisionId, path, baseId, retry, t]);
  if (error) return <Notice tone="danger">{error} <Button size="xs" variant="ghost" onClick={() => setRetry(n => n + 1)}>{t`重试`}</Button></Notice>;
  if (same) return <Notice>{t`没有文件改动`}</Notice>;
  if (!diff) return <Spinner />;
  return <RevisionFile file={diff}>
    {canUndo && diff.complete && !diff.gap && diff.status === 'modified' && diff.before !== diff.after &&
      [diff.before, diff.after].every(text => text != null && !text.startsWith('\uFEFF') && !text.includes('\r')) &&
      diff.beforeRef?.mode === diff.afterRef?.mode &&
      (diff.afterRef?.mode === '100644' || diff.afterRef?.mode === '100755') &&
      <UndoChange projectId={projectId} revisionId={revisionId} currentId={currentId} file={diff} changed={changed} />}
  </RevisionFile>;
}

function UndoChange({ projectId, revisionId, currentId, file, changed }: {
  projectId: string; revisionId: string; currentId: string; file: RevisionDiff; changed: () => void;
}) {
  const { t } = useLingui();
  const [selection, setSelection] = useState('');
  const [proposal, setProposal] = useState<UndoPreview & { requestId: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const hunk = selection === '' ? undefined : Number(selection);
  async function handleUndo() {
    setBusy(true);
    setError('');
    try {
      if (!proposal) {
        setProposal({ ...await api.previewFileUndo(projectId, revisionId, file.path, currentId, hunk), requestId: newId() });
        return;
      }
      if (!await confirmDialog({ title: t`撤销此版本对 ${file.path} 的修改？`,
        description: t`撤销前会创建检查点。文件已变化或已暂存时会停止。`, confirmLabel: t`撤销修改`, destructive: true })) return;
      const { recorded } = await api.undoFileRevision(projectId, revisionId, {
        path: file.path, currentId, hunk, expectedHash: proposal.expectedHash, resultHash: proposal.resultHash, requestId: proposal.requestId,
      });
      if (!recorded) toast.error(t`已撤销，但未能保存新版本。`);
      changed();
    } catch (cause) { setError(errorMessage(cause, t`无法撤销修改`)); }
    finally { setBusy(false); }
  }
  return <>
    <div className="flex items-center gap-2">
      {revisionId === currentId && file.hunks && file.hunks.length > 1 && <Select appearance="inline" label={t`撤销范围`} value={selection} disabled={busy}
        onChange={key => { setProposal(undefined); setSelection(key); }} options={[
          { value: '', label: t`整个文件` },
          ...file.hunks.map((h, i) => ({ value: String(i), label: '#' + (i + 1) + ' · +' + (h.afterEnd - h.afterStart) + ' −' + (h.beforeEnd - h.beforeStart) })),
        ]} />}
      <Button size="xs" variant={proposal ? 'danger' : 'quiet'} busy={busy} onClick={() => void handleUndo()}>{proposal ? t`撤销修改` : t`预览撤销`}</Button>
    </div>
    {proposal && <DiffView snapshot path={file.path} before={proposal.before} after={proposal.after} />}
    {error && <Notice tone="danger">{error}</Notice>}
  </>;
}
