import { useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { UndoGroupPreview, UndoSource } from '@contracts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ListRow } from '@/components/ui/list-row';
import { Notice } from '@/components/ui/notice';
import { api } from '@/lib/api';
import { toast } from '@/lib/toast';
import { errorMessage, newId } from '@/lib/utils';
import { refreshGitStatus } from '../state/gitStatusStore';
import { DiffView } from '../session/TimelineBlocks';

interface Props { projectId: string; source: UndoSource; onChanged?: () => void }

/** A preview belongs to one project and one immutable selection, including the selected turn. */
export function UndoGroup(props: Props) {
  return <UndoButton key={JSON.stringify([props.projectId, props.source])} {...props} />;
}

function UndoButton({ projectId, source, onChanged }: Props) {
  const { t } = useLingui();
  const [preview, setPreview] = useState<UndoGroupPreview & { requestId: string }>();
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const label = source.kind === 'revision'
    ? (source.paths?.length ? t`撤销所选修改（${source.paths.length}）` : t`撤销此版本`)
    : source.kind === 'turn' ? t`撤销本轮修改` : t`撤销交付修改`;
  async function load() {
    setBusy(true);
    setError('');
    try {
      const result = await api.previewUndoGroup(projectId, source);
      setPath(result.files[0]?.path ?? '');
      setPreview({ ...result, requestId: newId() });
    } catch (cause) { toast.error(errorMessage(cause, t`无法撤销修改`)); }
    finally { setBusy(false); }
  }
  async function apply() {
    if (!preview) return;
    setBusy(true);
    try {
      const result = await api.undoGroup(projectId, source, preview.fingerprint, preview.requestId);
      if (result.recorded === false) toast.error(t`已撤销，但未能保存新版本。`);
      setPreview(undefined);
      void refreshGitStatus(projectId, true);
      onChanged?.();
    } catch (cause) { setError(errorMessage(cause, t`无法撤销修改`)); }
    finally { setBusy(false); }
  }
  return <>
    <Button variant="quiet" size="xs" className="no-hover:h-11" busy={busy && !preview} onClick={() => void load()}>{label}</Button>
    {preview && <Dialog open onOpenChange={open => { if (!open && !busy) setPreview(undefined); }}>
      <DialogContent size="content" mobileFullscreen>
        <DialogHeader>
          <DialogTitle>{label} · {preview.files.length}</DialogTitle>
          <DialogDescription>{t`只撤销以下文件的改动，执行前会创建检查点。命令产生的其他影响仍会保留。`}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          {error && <Notice tone="danger">{error}</Notice>}
          {preview.files.map(file => <div key={file.path}>
            <ListRow aria-expanded={path === file.path} onClick={() => setPath(path === file.path ? '' : file.path)}>{file.path}</ListRow>
            {path === file.path && <DiffView snapshot path={path} before={file.before} after={file.after} />}
          </div>)}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={() => setPreview(undefined)}>{t`Cancel`}</Button>
          <Button variant="danger" busy={busy} onClick={() => void apply()}>{t`撤销修改`}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}
  </>;
}
