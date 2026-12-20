import { useEffect, useMemo, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { WorkflowDelivery, WorkflowDeliveryDiff, WorkflowDeliveryList, WorkflowWorktreeEntry } from '@contracts';
import { Button } from '@/components/ui/button';
import { Select, Spinner } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { api } from '@/lib/api';
import { errorMessage, formatDateTime } from '@/lib/utils';
import { RevisionFile, RevisionRow } from '../../panels/RevisionFile';

type Props = { projectId: string; runId: string; entry: WorkflowWorktreeEntry; prior?: WorkflowDelivery; close: () => void };
type Selection = { complete: boolean; projectId: string; runId: string; attemptId: string; versionId: string; baseId?: string };

export function DeliveryDialog({ projectId, runId, entry, prior, close }: Props) {
  const { t } = useLingui();
  const versions = useMemo(() => [entry.delivery, ...(entry.deliveries ?? [])].filter((d): d is WorkflowDelivery => Boolean(d)), [entry]);
  const options = useMemo(() => versions.map((v, i) => ({
    value: String(i), label: formatDateTime(v.createdAt), detail: v.versionId.slice(0, 8),
  })), [versions]);
  const [selected, setSelected] = useState(0);
  const [compare, setCompare] = useState<'start' | 'previous'>('start');
  const version = versions[selected];
  if (!version) return null;
  const previous = versions.slice(selected + 1).find(v => v.base === version.base) ?? (prior?.base === version.base ? prior : undefined);
  const baseId = compare === 'previous' ? previous?.versionId : undefined;
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent size="content" mobileFullscreen aria-describedby={undefined}>
      <DialogHeader><DialogTitle className="flex items-baseline gap-2">
        <span className="shrink-0">{t`Worktree 交付`}</span>
        <span className="truncate font-mono text-xs font-normal text-fg-3">{version.branch}</span>
      </DialogTitle></DialogHeader>
      <DialogBody className="flex min-h-0 flex-col gap-3">
        <div className="-mx-1.5 flex shrink-0 flex-wrap items-center gap-1 edge-b pb-2">
          {options.length > 1 ? <Select appearance="inline" className="text-fg-2" label={t`交付版本`}
            value={String(selected)} onChange={key => setSelected(Number(key))} options={options} />
            : <span className="px-1.5 text-xs text-fg-3">{formatDateTime(version.createdAt)}</span>}
          {previous && <Select appearance="inline" value={compare} onChange={setCompare} label={t`比较范围`} options={[
            { value: 'start', label: t`从起点` }, { value: 'previous', label: t`与上一版比较` },
          ]} />}
          <span className="ml-auto px-1.5 font-mono text-xs text-fg-3 select-text">{version.versionId.slice(0, 8)}</span>
        </div>
        <DeliveryFiles complete={version.complete && (!baseId || !!previous?.complete)} key={version.versionId + (baseId ?? '')} projectId={projectId} runId={runId} attemptId={entry.attemptId} versionId={version.versionId} baseId={baseId} />
      </DialogBody>
    </DialogContent>
  </Dialog>;
}

function DeliveryFiles(selection: Selection) {
  const { t } = useLingui();
  const { projectId, runId, attemptId, versionId, baseId } = selection;
  const [page, setPage] = useState<WorkflowDeliveryList>();
  const [error, setError] = useState('');
  const [offset, setOffset] = useState(0);
  const [path, setPath] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api.workflowDelivery(projectId, runId, attemptId, versionId, offset, baseId, controller.signal).then(data => {
      if (!controller.signal.aborted) setPage(prior => offset && prior ? { ...data, files: [...prior.files.slice(0, offset), ...data.files] } : data);
    }, cause => { if (!controller.signal.aborted) setError(errorMessage(cause, t`无法读取交付版本`)); });
    return () => controller.abort();
  }, [projectId, runId, attemptId, versionId, offset, baseId, t]);
  if (error) return <Notice tone="danger">{error}</Notice>;
  if (!page) return <Spinner />;
  const complete = selection.complete && page.complete !== false;
  return <div className="min-h-0 overflow-auto">
    {!complete && <Notice tone="warning">{t`比较范围内有文件缺少快照`}</Notice>}
    {complete && !page.total && <Notice>{t`没有文件改动`}</Notice>}
    {page.files.map(file => <div key={file.path}>
      <RevisionRow file={file} open={path === file.path} toggle={() => setPath(file.path === path ? '' : file.path)} />
      {path === file.path && <DeliveryFile {...selection} file={file} />}
    </div>)}
    {page.files.length < page.total && <Button size="sm" variant="ghost" busy={offset >= page.files.length} onClick={() => setOffset(page.files.length)}>{t`加载更多`}</Button>}
  </div>;
}

function DeliveryFile({ projectId, runId, attemptId, versionId, file, baseId }: Selection & { file: WorkflowDeliveryList['files'][number] }) {
  const { path } = file;
  const { t } = useLingui();
  const [result, setResult] = useState<WorkflowDeliveryDiff>();
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api.workflowDeliveryDiff(projectId, runId, attemptId, versionId, path, baseId, controller.signal).then(data => {
      if (!controller.signal.aborted) setResult(data);
    }, cause => { if (!controller.signal.aborted) setError(errorMessage(cause, t`无法读取交付版本`)); });
    return () => controller.abort();
  }, [projectId, runId, attemptId, versionId, path, baseId, t]);
  if (error) return <Notice tone="danger">{error}</Notice>;
  if (!result) return <Spinner />;
  return <RevisionFile file={{ ...file, ...result }} />;
}
