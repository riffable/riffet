import { useEffect, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { AssistantDelegation, AssistantDelegationTrigger, AssistantFile } from '@contracts';
import { IconBrain, IconDownload, IconFileText, IconFolder, IconRepeat, IconSettings2, IconShieldCheck } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { EmptyState, Spinner, Textarea } from '@/components/ui/controls';
import { ListRow, RowActions } from '@/components/ui/list-row';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { confirmDialog, useDiscardGuard } from '@/lib/dialogs';
import { timeAgo } from '@/lib/i18n/format';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { QuickAction } from '../QuickAction';
import { Markdown } from '../session/Markdown';
import { useStores } from '../state/stores';
import { useStatusLabel } from './parts';
import { useRevealInFinder } from '../panels/useRevealInFinder';
import type { MemberConfigTab } from '../team/MemberConfigDialog';

export type AssistantSetupState = ReturnType<typeof useAssistantSetup>;

/**
 * What a member's conversation shows of it besides its settings (docs/ASSISTANT.md §3): the files it made and what it
 * follows over time. Its memory, duties and abilities are in its settings (`MemberConfigDialog`). `enabled` false
 * fetches nothing.
 */
export function useAssistantSetup({ projectId, memberId, onOpenConfig, enabled = true }: { projectId: string; memberId?: string; onOpenConfig?: () => void; enabled?: boolean }) {
  const { t } = useLingui();
  const { nav, ui } = useStores();
  const [delegations, setDelegations] = useState<AssistantDelegation[]>();
  const [delegationsOpen, setDelegationsOpen] = useState(false);
  const [files, setFiles] = useState<AssistantFile[]>();
  const [filesOpen, setFilesOpen] = useState(false);

  const readDelegations = () => memberId ? api.teamMemberDelegations(memberId) : api.assistantDelegations();
  const readFiles = () => memberId ? api.teamMemberFiles(memberId) : api.assistantFiles();

  // What it follows over time (docs/ASSISTANT.md §7.3); read again each time the list is opened.
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    readDelegations().then((value) => { if (live) setDelegations(value.delegations); }, () => undefined);
    return () => { live = false; };
  }, [enabled, memberId, delegationsOpen]);
  // What it made for the owner; read again each time the list is opened.
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    readFiles().then((value) => { if (live) setFiles(value.files); }, () => undefined);
    return () => { live = false; };
  }, [enabled, memberId, filesOpen]);
  const openDelegations = delegations?.filter((item) => item.state === 'active').length ?? 0;

  const openSettings = () => {
    if (onOpenConfig) { onOpenConfig(); return; }
    void nav.navigate(() => { nav.openSettings('assistant'); ui.setMobileSidebar(false); }, { keepUnderlying: true, history: 'push' });
  };
  return {
    projectId,
    memberId,
    openSettings,
    delegations,
    setDelegations,
    delegationsOpen,
    setDelegationsOpen,
    /** Shown only once it has followed something. */
    hasDelegations: Boolean(delegations?.length),
    delegationsNote: delegations?.length ? t`${openDelegations} 项进行中` : undefined,
    files,
    filesOpen,
    setFilesOpen,
    /** Shown only once it has made something. */
    hasFiles: Boolean(files?.length),
    filesNote: files?.[0] ? timeAgo(files[0].modifiedAt) : undefined,
  };
}

/** The dialogs the setup opens; render them outside any surface that closes on navigation. */
export function AssistantDialogs({ setup }: { setup: AssistantSetupState }) {
  return <>
    <FilesDialog open={setup.filesOpen} projectId={setup.projectId} memberId={setup.memberId} files={setup.files} onClose={() => setup.setFilesOpen(false)} />
    <DelegationsDialog open={setup.delegationsOpen} delegations={setup.delegations} onClose={() => setup.setDelegationsOpen(false)} onEnded={(ended) => setup.setDelegations((current) => current?.map((item) => item.id === ended.id ? ended : item))} />
  </>;
}

/** A team member's page, under its composer: one card per page of its settings (docs/TEAM.md §5.2). */
export function AssistantSetup({ onOpenConfig }: { onOpenConfig?: (tab?: MemberConfigTab) => void }) {
  const { t } = useLingui();
  if (!onOpenConfig) return null;
  return (
    <div className="mt-4 grid gap-2 md:mt-8 sm:grid-cols-4">
      <QuickAction icon={<IconBrain />} title={t({ message: '记忆', context: 'team-member-tab' })} onClick={() => onOpenConfig('memory')} />
      <QuickAction icon={<IconFileText />} title={t({ message: '职责', context: 'team-member-tab' })} onClick={() => onOpenConfig('rules')} />
      <QuickAction icon={<IconShieldCheck />} title={t({ message: '能力', context: 'team-member-tab' })} onClick={() => onOpenConfig('capabilities')} />
      <QuickAction icon={<IconSettings2 />} title={t`设置`} onClick={() => onOpenConfig('general')} />
    </div>
  );
}

/** What the 助理 follows over time; the owner can end one, and the 助理 makes them (docs/ASSISTANT.md §7.3). */
export function DelegationsDialog({ open, delegations, onClose, onEnded }: { open: boolean; delegations: AssistantDelegation[] | undefined; onClose: () => void; onEnded: (ended: AssistantDelegation) => void }) {
  const { t } = useLingui();
  const statusLabel = useStatusLabel();
  const [busy, setBusy] = useState<string>();
  const triggerLabel = (trigger: AssistantDelegationTrigger) => {
    if (trigger.kind === 'schedule') return t`定时 ${trigger.cron}`;
    if (trigger.kind === 'task-status') return `#${trigger.taskNumber} · ${statusLabel(trigger.status)}`;
    if (trigger.kind === 'plugin-event') return trigger.topic;
    if (trigger.kind === 'webhook') return 'Webhook';
    const source = trigger.kind === 'github-release' ? trigger.repo : trigger.url;
    return trigger.kind === 'github-release' ? t`${source} 发版` : t`${source} 有变化`;
  };
  const end = async (item: AssistantDelegation) => {
    if (!await confirmDialog({ title: t`结束这项委托？`, detail: item.goal, confirmLabel: t`结束`, destructive: true })) return;
    setBusy(item.id);
    try { onEnded(await api.endAssistantDelegation(item.id)); }
    catch (error) { toast.error(errorMessage(error, t`无法结束`)); }
    finally { setBusy(undefined); }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent size="content" mobileFullscreen>
        <DialogHeader>
          <DialogTitle><Trans>委托</Trans></DialogTitle>
          <DialogDescription><Trans>要新增或修改，直接告诉个人助理</Trans></DialogDescription>
        </DialogHeader>
        <DialogBody className="min-h-48 pt-2">
          {!delegations ? <div className="grid min-h-48 place-items-center"><Spinner /></div>
            : !delegations.length ? <EmptyState icon={<IconRepeat />} title={t`还没有委托`} />
            : <div className="flex flex-col">
              {delegations.map((item) => (
                <ListRow
                  key={item.id}
                  leading={<IconRepeat />}
                  meta={item.state !== 'active' ? t({ message: '已结束', context: 'delegation' }) : item.until ? t`到 ${new Date(item.until).toLocaleDateString()}` : undefined}
                  actions={item.state === 'active' ? <Button size="xs" variant="secondary" disabled={busy === item.id} onClick={() => void end(item)}><Trans>结束</Trans></Button> : undefined}
                >
                  <span className={item.state === 'active' ? 'text-fg' : 'text-fg-3'}>{item.goal}</span>
                  <span className="ml-2 text-fg-3">{triggerLabel(item.trigger)}</span>
                </ListRow>
              ))}
            </div>}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/** What the 助理 made for the owner, newest first; each row downloads its file (docs/ASSISTANT.md §3.2). */
function FilesDialog({ open, projectId, memberId, files, onClose }: { open: boolean; projectId: string; memberId?: string; files: AssistantFile[] | undefined; onClose: () => void }) {
  const { t } = useLingui();
  // Without a member id the files sit in the 助理's own project, under `files/`.
  const reveal = useRevealInFinder(projectId, toast.error, (path) => memberId ? api.revealTeamMemberFile(memberId, path) : api.revealInFinder(projectId, `files/${path}`));
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent size="content" mobileFullscreen>
        <DialogHeader>
          <DialogTitle><Trans>文件</Trans></DialogTitle>
        </DialogHeader>
        <DialogBody className="min-h-48 pt-2">
          {!files ? <div className="grid min-h-48 place-items-center"><Spinner /></div>
            : !files.length ? <EmptyState icon={<IconFileText />} title={t`还没有文件`} />
            : <div className="flex flex-col">
              {files.map((file) => (
                <ListRow key={file.path} leading={<IconFileText />} meta={timeAgo(file.modifiedAt)}
                  actions={<>
                    {reveal && <Tip label={t`在 Finder 中显示`}><Button variant="ghost" size="icon-sm" aria-label={t`在 Finder 中显示 ${file.path}`} onClick={() => reveal(file.path)}><IconFolder /></Button></Tip>}
                    <Button asChild variant="ghost" size="icon-sm"><a href={memberId ? api.teamMemberFileUrl(memberId, file.path) : api.assistantFileUrl(file.path)} download aria-label={t`下载 ${file.path}`}><IconDownload /></a></Button>
                  </>}>
                  <span className="select-text break-all">{file.path}</span>
                </ListRow>
              ))}
            </div>}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
