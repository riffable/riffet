import { useMemo, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { ChangedPath, RevisionSymbols } from '@contracts';
import { Tip } from '@/components/ui/tooltip';
import { DirectoryHint, FileIcon, splitPath } from './fileVisuals';
import { ListRow } from '@/components/ui/list-row';
import { Notice } from '@/components/ui/notice';
import { FileDiffView } from '../session/TimelineBlocks';

/** A saved path can outlive its working copy. Only the recorded bytes can be shown here. */
export function RevisionFile({ file, children }: {
  file: { path: string; status?: ChangedPath['status']; binary?: boolean; complete?: boolean; reason?: string | null;
    before: string | null; after: string | null; symbols?: RevisionSymbols };
  children?: ReactNode;
}) {
  const { t } = useLingui();
  const { path, before, after, status } = file;
  const saved = useMemo(() => ({
    path, binary: false, status: status ?? (before === null ? 'created' as const : after === null ? 'deleted' as const : 'modified' as const),
    hunks: [{ before: before ?? '', after: after ?? '' }],
  }), [path, before, after, status]);
  if (file.binary) return <Notice>{t`二进制文件`}</Notice>;
  if (file.reason === 'text_budget') return <Notice>{t`文件太大，无法预览内容`}</Notice>;
  if ((before == null && after == null) || (status === 'modified' && (before == null || after == null))) return <Notice>{t`部分文件缺少快照`}</Notice>;
  return <div className="space-y-2 py-2">
    {file.symbols && <div className="truncate font-mono text-xs text-fg-3">
      {[...new Set([...file.symbols.before, ...file.symbols.after].map(symbol => symbol.name))].join(' · ')}
      {file.symbols.truncated && ' …'}
    </div>}
    <FileDiffView snapshot file={saved} />
    {file.complete !== false && children}
  </div>;
}

export function RevisionRow({ file, open, toggle, actions }: {
  file: ChangedPath; open: boolean; toggle: () => void; actions?: ReactNode;
}) {
  const { t } = useLingui();
  const status = file.renamedFrom ? t`重命名` : file.status === 'created' ? t`新增` : file.status === 'deleted' ? t`已删除` : undefined;
  const { name, dir } = splitPath(file.path);
  const path = file.renamedFrom ? file.renamedFrom + ' → ' + file.path : file.path;
  const issue = file.binary ? t`二进制文件` : file.reason === 'text_budget' ? t`文件过大` : file.complete === false ? t`缺少快照` : undefined;
  return <ListRow aria-expanded={open} selected={open} onClick={toggle} actions={actions}
    leading={<FileIcon entry={{ kind: 'file', name }} className="size-3.5" />}
    meta={<span className="inline-flex items-baseline gap-1.5">
      {status && <span>{status}</span>}
      {issue ?? <>
        {!!file.added && <span className="font-mono text-[var(--diff-add-marker)]">+{file.added}</span>}
        {!!file.removed && <span className="font-mono text-[var(--diff-del-marker)]">−{file.removed}</span>}
      </>}
    </span>}>
    <Tip label={path}>
      <span className="flex min-w-0 items-baseline gap-2" aria-label={path}>
        <span className="truncate text-fg">{name}</span>
        {file.renamedFrom
          ? <DirectoryHint className="flex-1" dir={path} />
          : dir && <DirectoryHint className="flex-1" dir={dir} />}
      </span>
    </Tip>
  </ListRow>;
}
