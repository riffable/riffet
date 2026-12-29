import { useEffect, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { isModelChatBackendId, WORK_ITEM_LIMITS, workItemAgentChoice, type AgentMember, type NativeBackendCatalogEntry, type WorkItem, type WorkItemAssignee } from '@contracts';
import type { ProjectRecord } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Select, Textarea } from '@/components/ui/controls';
import { IconPlus } from '@/components/icons';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useDiscardGuard } from '@/lib/dialogs';
import { useCatalog, useSettings, useStores } from '../state/stores';
import { useAgentModelChoice } from '../session/agentModelChoice';
import { ModelPicker } from '../session/ModelPicker';
import { isComposingKey } from '../session/composerKeyboard';
import { serverOfObject } from '@/lib/server-routing';
import { useServerAvailability } from '../state/serverAvailability';
import type { WorkItemView } from './model';

export interface NewWorkItemDraft { projectId?: string; parentId?: string }

const NO_PROJECT = '';
const OWNER = 'owner';

/** The agents and team members an item can be given to, and the owner. Quick chat is no worker. */
export function assigneeChoices(backends: readonly NativeBackendCatalogEntry[], members: readonly AgentMember[] = []): WorkItemAssignee[] {
  return [
    ...backends.filter((entry) => !isModelChatBackendId(entry.backendId) && entry.available).map((entry): WorkItemAssignee => ({ kind: 'agent', backendId: entry.backendId })),
    ...members.filter((member) => !member.archivedAt).map((member): WorkItemAssignee => ({ kind: 'member', memberId: member.id })),
    { kind: 'owner' },
  ];
}
export const assigneeValue = (assignee: WorkItemAssignee) => assignee.kind === 'owner' ? OWNER : assignee.kind === 'member' ? `member:${assignee.memberId}` : assignee.backendId;

/** The first non-empty line is the title, the rest the description. A first line past the limit is cut and the whole text kept as the description. */
export function splitTaskText(text: string): { title: string; description?: string } {
  const lines = text.split('\n');
  const first = lines.findIndex((line) => line.trim());
  if (first < 0) return { title: '' };
  const line = lines[first]!.trim();
  const rest = lines.slice(first + 1).join('\n').trim();
  if (line.length > WORK_ITEM_LIMITS.title) return { title: line.slice(0, WORK_ITEM_LIMITS.title).trim(), description: text.trim().slice(0, WORK_ITEM_LIMITS.description) };
  return { title: line, ...(rest ? { description: rest.slice(0, WORK_ITEM_LIMITS.description) } : {}) };
}

/**
 * 新建任务: a form dialog (patterns §2.2). 加入待办 only files the item; 开始 also starts its first
 * conversation with the agent, provider and model chosen here (docs/TASK-BOARD.md §9).
 */
export function NewWorkItemDialog({ draft, projects, backends, parents, onClose, onCreated }: {
  draft: NewWorkItemDraft | undefined;
  projects: ProjectRecord[];
  backends: NativeBackendCatalogEntry[];
  parents: WorkItemView[];
  onClose: () => void;
  onCreated: (item: WorkItem, startNow: boolean) => void;
}) {
  const { t } = useLingui();
  const { workItems, catalog } = useStores();
  const saved = useSettings((settings) => settings.workItems);
  const defaultBackendId = useSettings((settings) => settings.defaultBackendId);
  const [text, setText] = useState('');
  const [criteria, setCriteria] = useState('');
  const [criteriaOpen, setCriteriaOpen] = useState(false);
  const [projectId, setProjectId] = useState(NO_PROJECT);
  const [busy, setBusy] = useState(false);
  const open = draft !== undefined;
  const parent = draft?.parentId ? parents.find(({ item }) => item.id === draft.parentId) : undefined;
  const serverId = serverOfObject(draft?.parentId ?? projectId);
  const server = useServerAvailability({ serverId });
  const remoteBackends = useCatalog((state) => serverId ? state.remoteBackends[serverId] : undefined);
  const remoteSettings = useCatalog((state) => serverId ? state.remoteSettings[serverId] : undefined);
  const availableBackends = serverId ? remoteBackends ?? [] : backends;
  const initialChoice = workItemAgentChoice(serverId ? remoteSettings ?? {} : { workItems: saved, defaultBackendId }, availableBackends);
  const [picked, setChoice] = useState<{ serverId?: string; choice: NonNullable<typeof initialChoice> }>();
  const choice = picked && picked.serverId === serverId ? picked.choice : initialChoice;
  const { picker, pick } = useAgentModelChoice({ projectId, serverId, backends: availableBackends, choice, agents: true });

  useEffect(() => {
    if (open && serverId && !server.offline) void catalog.loadRemote(serverId);
  }, [catalog, open, serverId, server.offline]);
  useEffect(() => {
    if (!draft) return;
    setText(''); setCriteria(''); setCriteriaOpen(false); setChoice(undefined); setProjectId(draft.projectId ?? NO_PROJECT); setBusy(false);
  }, [draft]);

  const { title, description } = splitTaskText(text);
  const dirty = Boolean(text.trim() || criteria.trim());
  const criteriaLines = criteria.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, WORK_ITEM_LIMITS.criteria).map((line) => line.slice(0, WORK_ITEM_LIMITS.criterion));
  const discard = useDiscardGuard(dirty, busy);
  const guard = () => discard.close(onClose);
  const submit = async (startNow: boolean) => {
    if (!title || busy || server.offline || (draft?.parentId && !parent) || (startNow && !choice)) return;
    setBusy(true);
    const assignee: WorkItemAssignee = choice ? { kind: 'agent', backendId: choice.backendId, ...(choice.profileId ? { profileId: choice.profileId } : {}), ...(choice.model ? { model: choice.model } : {}) } : { kind: 'owner' };
    const item = await workItems.create({
      title,
      ...(description ? { description } : {}),
      ...(criteriaLines.length ? { criteria: criteriaLines } : {}),
      assignee,
      ...(projectId ? { projectId } : {}),
      ...(draft?.parentId ? { parentId: draft.parentId } : {}),
    });
    setBusy(false);
    if (!item) return;
    onClose();
    onCreated(item, startNow && assignee.kind === 'agent');
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) guard(); }}>
      <DialogContent size="form" mobileSheet aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{parent ? t`新建子任务` : t`新建任务`}</DialogTitle></DialogHeader>
        <form id="new-work-item" className="contents" onSubmit={(event) => { event.preventDefault(); void submit(true); }}>
          <DialogBody className="flex flex-col gap-4">
            <Textarea autoFocus rows={5} aria-label={t`要做什么`} placeholder={t`要做什么`} value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !isComposingKey(event.nativeEvent)) { event.preventDefault(); event.currentTarget.form?.requestSubmit(); } }} />
            {criteriaOpen ? <div className="flex flex-col gap-1.5">
              <Textarea autoFocus rows={3} aria-label={t`完成标准`} placeholder={t`完成标准，一条一行`} value={criteria} onChange={(event) => setCriteria(event.target.value)} />
              <p className="text-xs text-fg-3"><Trans>Agent 交付时逐条说明，由你验收</Trans></p>
            </div> : <Button type="button" variant="quiet" size="sm" className="-mt-2 self-start" onClick={() => setCriteriaOpen(true)}><IconPlus aria-hidden /><Trans>完成标准</Trans></Button>}
            <div className="flex items-center gap-3 max-md:flex-col max-md:items-stretch">
              <ModelPicker side="bottom" align="start" className="h-8 min-w-0 rounded-md border border-line-strong bg-elevated px-3 text-fg-2 max-md:w-full" placeholder={t`默认模型`} {...picker}
                onChange={(id) => { const picked = pick(id); if (picked) setChoice({ serverId, choice: picked }); }} />
              <Select
                className="min-w-0 flex-1 max-md:w-full"
                label={t`项目`}
                value={projectId}
                onChange={setProjectId}
                options={[...projects.filter((project) => !draft?.parentId || serverOfObject(project.id) === serverId).map((project) => ({ value: project.id, label: project.name })), { value: NO_PROJECT, label: t`无项目` }]}
              />
            </div>
          </DialogBody>
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={guard}><Trans>取消</Trans></Button>
          <Button variant="secondary" disabled={!title || busy || server.offline} onClick={() => void submit(false)}><Trans>加入待办</Trans></Button>
          <Button variant="primary" type="submit" form="new-work-item" disabled={!title || busy || server.offline || !choice}><Trans>开始</Trans></Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
