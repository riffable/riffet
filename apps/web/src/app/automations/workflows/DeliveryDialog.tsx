import { useEffect, useMemo, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { WorkflowDeliveryDiff, WorkflowDeliveryList } from '@contracts';
import { IconMessageSquareText } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, Select, Spinner } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ListRow } from '@/components/ui/list-row';
import { Notice } from '@/components/ui/notice';
import { api } from '@/lib/api';
import { errorMessage, formatDateTime } from '@/lib/utils';
import { CommandLine } from '../../work-items/parts';
import { RevisionFile, RevisionRow } from '../../panels/RevisionFile';
import { comparisonBases, type DeliveryRecord } from './deliveryHistory';
import { Status, useVerdicts } from './shared';

export type DeliverySelection = { attemptId: string; versionId: string; baseId?: string };
type Selection = DeliverySelection & { complete: boolean; projectId: string; runId: string };
type Props = {
  projectId: string; runId: string; versions?: DeliveryRecord[];
  selection: DeliverySelection; select: (next: DeliverySelection) => void; close: () => void;
  titleOf: (stepId: string) => string; openSession: (id: string) => void;
};

export function DeliveryDialog({ projectId, runId, versions, selection, select, titleOf, openSession, close }: Props) {
  const { t } = useLingui();
  const { attemptId, versionId, baseId } = selection;
  const record = versions?.find(item => item.version.versionId === versionId);
  const version = record?.version;
  const options = useMemo(() => (versions ?? []).map(({ version, readers }) => ({
    value: version.versionId, label: formatDateTime(version.createdAt),
    detail: [version.versionId.slice(0, 8), readers.length ? t`有读取记录` : ''].filter(Boolean).join(' · '),
  })), [versions, t]);
  const bases = useMemo(() => comparisonBases(record), [record]);
  const ranges = useMemo(() => [
    { value: '', label: t`从起点`, description: version?.base.slice(0, 8) },
    ...bases.map(item => ({
      value: item.version.versionId,
      label: item === record?.previous ? t`与上一版比较` : t`对比已读版本`,
      description: [item.version.versionId.slice(0, 8), ...item.readers.map(reader => titleOf(reader.stepId))].join(' · '),
    })),
  ], [bases, record, version, titleOf, t]);
  // Never substitute a newer read or a different target when the live run refreshes.
  const base = bases.find(item => item.version.versionId === baseId);
  const visible = base ? [base, record] : [record];
  const verdicts = useVerdicts();
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent size="content" mobileFullscreen aria-describedby={undefined}>
      <DialogHeader><DialogTitle className="flex items-baseline gap-2">
        <span className="shrink-0">{t`Worktree 交付`}</span>
        <span className="truncate font-mono text-xs font-normal text-fg-3">{version?.branch}</span>
      </DialogTitle></DialogHeader>
      <DialogBody className="flex min-h-0 flex-col gap-3">
        <div className="-mx-1.5 flex shrink-0 flex-wrap items-center gap-1 edge-b pb-2">
          {options.length > 1 ? <Select appearance="inline" className="text-fg-2" label={t`交付版本`}
            value={versionId} onChange={id => select({ attemptId, versionId: id })} options={options} />
            : version && <span className="px-1.5 text-xs text-fg-3">{formatDateTime(version.createdAt)}</span>}
          {(bases.length > 0 || baseId) && <Select appearance="inline" value={baseId ?? ''}
            onChange={id => select({ attemptId, versionId, baseId: id || undefined })} label={t`比较范围`} options={ranges} />}
          <span className="ml-auto px-1.5 font-mono text-xs text-fg-3 select-text" dir="ltr">
            {baseId && <>{baseId.slice(0, 8)} → </>}{versionId.slice(0, 8)}
          </span>
        </div>
        {record && (!baseId || base) ? <>
          {visible.some(item => item?.readers.length) && <div className="max-h-28 shrink-0 overflow-y-auto">
            {visible.map(item => item?.readers.map(reader => {
              const session = reader.sessionId || reader.sourceSessionId;
              const verdict = reader.status === 'completed' && verdicts.find(v => v.value === reader.verdict);
              return <ListRow key={item.version.versionId + reader.id} leading={<IconMessageSquareText />}
                className="text-xs" disabled={!session} onClick={() => session && openSession(session)}
                meta={<span className="inline-flex items-center gap-1.5">
                  {reader.supersededAt && <Badge>{t`已替代`}</Badge>}
                  {reader.reusedFrom && <Badge>{t`已复用`}</Badge>}
                  {verdict ? verdict.label : <Status status={reader.status} />}
                </span>}>
                {t`已读取`} <span className="font-mono">{item.version.versionId.slice(0, 8)}</span>
                {' · '}{[titleOf(reader.stepId), reader.agent, reader.model].filter(Boolean).join(' · ')}
              </ListRow>;
            }))}
          </div>}
          <DeliveryFiles complete={record.version.complete && (!base || base.version.complete)} key={JSON.stringify([attemptId, versionId, baseId])}
            projectId={projectId} runId={runId} {...selection} />
        </> : <Notice tone="warning">{t`无法读取交付版本`}</Notice>}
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
    {page.commands?.length ? <div className="mb-3">
      <h3 className="px-1 pb-1 text-xs text-fg-3">{t`交付回合执行的命令`}</h3>
      {page.commands.map(command => <CommandLine key={command.command} command={command} />)}
    </div> : null}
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
