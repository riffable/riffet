import { useEffect, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { CHANGES_BUDGET, type GitDeliveryPreview, type GitDeliveryPreviewFile, type GitDeliveryPreviewFileRequest } from '@contracts';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { HttpError } from '@/lib/api';
import { errorMessage } from '@/lib/utils';
import { RevisionFile, RevisionRow } from '../../panels/RevisionFile';

type ReadPreview = (strategy: GitDeliveryPreview['strategy'], signal: AbortSignal, file: GitDeliveryPreviewFileRequest) => Promise<GitDeliveryPreview>;

export function MergePreviewFiles({ preview, read, invalidate }: {
  preview: GitDeliveryPreview;
  read: ReadPreview;
  invalidate: (message: string, retry?: boolean) => void;
}) {
  const { t } = useLingui();
  const [offset, setOffset] = useState(0);
  const [path, select] = useState('');
  const end = Math.min(offset + CHANGES_BUDGET.pageSize, preview.files.length);
  const page = (next: number) => { setOffset(next); select(''); };
  if (preview.filesTotal === 0) return <Notice>{t`没有文件改动`}</Notice>;
  return <>
    <div className="max-h-48 overflow-y-auto">
      {preview.files.slice(offset, end).map(file => <RevisionRow key={file.path}
        file={{ ...file, status: file.status === 'A' ? 'created' : file.status === 'D' ? 'deleted' : 'modified' }}
        open={path === file.path} toggle={() => select(path === file.path ? '' : file.path)} />)}
    </div>
    {preview.files.length > CHANGES_BUDGET.pageSize && <div className="flex items-center justify-between gap-2">
      <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => page(offset - CHANGES_BUDGET.pageSize)}>{t`上一页`}</Button>
      <span className="text-xs tabular-nums text-fg-3">{offset + 1}–{end} / {preview.filesTotal}</span>
      <Button size="sm" variant="ghost" disabled={end === preview.files.length} onClick={() => page(end)}>{t`下一页`}</Button>
    </div>}
    {preview.filesTotal > preview.files.length && <Notice tone="warning">
      {t`合并预览包含前 ${preview.files.length} 个文件，共 ${preview.filesTotal} 个。`}
    </Notice>}
    {path && <MergePreviewFile key={path} path={path} preview={preview} read={read} invalidate={invalidate} />}
  </>;
}

function MergePreviewFile({ path, preview, read, invalidate }: {
  path: string;
  preview: GitDeliveryPreview;
  read: ReadPreview;
  invalidate: (message: string, retry?: boolean) => void;
}) {
  const { t } = useLingui();
  const [diff, setDiff] = useState<GitDeliveryPreviewFile>();
  const [error, setError] = useState('');
  const { strategy, targetBranch, targetHead, resultTree } = preview;
  useEffect(() => {
    if (!resultTree) return;
    const controller = new AbortController();
    void read(strategy, controller.signal, { path, targetBranch, targetHead, resultTree }).then(value => {
      if (controller.signal.aborted) return;
      if (value.fileDiff?.path === path) setDiff(value.fileDiff);
      else setError(t`无法读取合并结果`);
    }, cause => {
      if (controller.signal.aborted) return;
      const message = errorMessage(cause, t`无法读取合并结果`);
      if (cause instanceof HttpError && ['DELIVERY_STALE', 'MERGE_TARGET_DIRTY'].includes(cause.code ?? '')) invalidate(message);
      else if (cause instanceof HttpError && [401, 403, 404].includes(cause.status)) invalidate(message, false);
      else setError(message);
    });
    return () => controller.abort();
  }, [path, read, invalidate, strategy, targetBranch, targetHead, resultTree, t]);
  if (error) return <Notice tone="danger">{error}</Notice>;
  if (!diff) return <Spinner />;
  return <>
    {diff.beforeMode !== '000000' && diff.afterMode !== '000000' && diff.beforeMode !== diff.afterMode && (
      <p className="text-sm text-fg-3">{t`文件模式 ${diff.beforeMode} → ${diff.afterMode}`}</p>
    )}
    {diff.kind === 'too-large' ? <Notice>{t`文件太大，无法预览内容`}</Notice>
      : diff.kind === 'binary' ? <Notice>{t`二进制文件`}</Notice>
      : diff.kind === 'text' && diff.before !== diff.after && <RevisionFile file={diff} />}
  </>;
}
