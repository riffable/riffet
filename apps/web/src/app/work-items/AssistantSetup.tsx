import { useEffect, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { AgentMember, AssistantDelegation, AssistantDelegationTrigger, AssistantFile, AssistantInstructions, AssistantMemory, AssistantMemoryEntry, NativeBackendId } from '@contracts';
import { IconBrain, IconChevronRight, IconDownload, IconFileText, IconFolder, IconRepeat, IconSettings2, IconShieldCheck, IconSparkles, IconTrash2 } from '@/components/icons';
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

export type AssistantSetupState = ReturnType<typeof useAssistantSetup>;

/** A memory file's own words: without the title and comment Riffet seeds it with, which the section heading already says. */
function written(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '').trim().replace(/^# .*\n?/, '').trim();
}

/**
 * What the 个人助理 is made of: what it remembers (its directory's memory files), its rules (`AGENTS.md`)
 * and its abilities (the skills and MCP servers a launch there loads) (docs/ASSISTANT.md §3).
 * Shared by the page's cards and the main conversation's 会话信息, so both read and open the same
 * things. `enabled` false fetches nothing.
 */
export function useAssistantSetup({ projectId, backendId, profileId, memberId, memberName, onOpenConfig, enabled = true }: { projectId: string; backendId: NativeBackendId; profileId: string | undefined; memberId?: string; memberName?: string; onOpenConfig?: () => void; enabled?: boolean }) {
  const { t } = useLingui();
  const { nav, ui } = useStores();
  const [instructions, setInstructions] = useState<AssistantInstructions>();
  const [editing, setEditing] = useState(false);
  const [abilities, setAbilities] = useState<number>();
  const [memory, setMemory] = useState<AssistantMemory>();
  const [memoryFailed, setMemoryFailed] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [delegations, setDelegations] = useState<AssistantDelegation[]>();
  const [delegationsOpen, setDelegationsOpen] = useState(false);
  const [files, setFiles] = useState<AssistantFile[]>();
  const [filesOpen, setFilesOpen] = useState(false);

  const readInstructions = () => memberId ? api.teamMemberInstructions(memberId) : api.assistantInstructions();
  const readMemory = () => memberId ? api.teamMemberMemory(memberId) : api.assistantMemory();
  const readDelegations = () => memberId ? api.teamMemberDelegations(memberId) : api.assistantDelegations();
  const readFiles = () => memberId ? api.teamMemberFiles(memberId) : api.assistantFiles();

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    setInstructions(undefined);
    readInstructions().then((value) => { if (live) setInstructions(value); }, () => undefined);
    return () => { live = false; };
  }, [enabled, memberId]);
  // Read again each time it is opened: the 助理 writes its memory while it works.
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    readMemory().then((value) => { if (live) { setMemory(value); setMemoryFailed(false); } }, () => { if (live) setMemoryFailed(true); });
    return () => { live = false; };
  }, [enabled, memberId, memoryOpen]);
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
  const forgot = (name: string) => setMemory((current) => current && { ...current, entries: current.entries.filter((entry) => entry.name !== name) });
  const remembers = Boolean(memory && (memory.entries.length || written(memory.profile) || written(memory.index)));
  // Skills and MCP servers as a launch here loads them.
  useEffect(() => {
    if (!enabled) return;
    setAbilities(undefined);
    const controller = new AbortController();
    api.loadedExtensions(backendId, profileId, projectId, controller.signal)
      .then((loaded) => setAbilities(loaded.skills.length + loaded.mcp.length), () => undefined);
    return () => controller.abort();
  }, [enabled, backendId, profileId, projectId]);

  /** The rules were read when the page opened; a read that failed then is made again, and says so when it fails again. */
  const openRules = () => {
    if (instructions) { setEditing(true); return; }
    readInstructions().then((value) => { setInstructions(value); setEditing(true); }, (error: unknown) => toast.error(errorMessage(error)));
  };
  const openSettings = () => {
    if (onOpenConfig) { onOpenConfig(); return; }
    void nav.navigate(() => { nav.openSettings('assistant'); ui.setMobileSidebar(false); }, { keepUnderlying: true, history: 'push' });
  };
  const openAbilities = () => {
    void nav.navigate(() => {
      ui.set({ extensionsFocus: { projectId, backendId, kind: 'skill', at: Date.now() } });
      nav.openPage('extensions');
    }, { history: 'push' });
  };
  return {
    projectId,
    memberId,
    memberName,
    instructions,
    setInstructions,
    editing,
    setEditing,
    memory,
    memoryFailed,
    memoryOpen,
    setMemoryOpen,
    forgot,
    openAbilities,
    openRules,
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
    /** Each note is undefined until its count has loaded. */
    /** When it last wrote something down; nothing while it remembers nothing. */
    memoryNote: remembers && memory?.updatedAt ? timeAgo(memory.updatedAt) : undefined,
    instructionsNote: instructions ? instructions.custom ? t`已修改` : t`默认` : undefined,
    abilitiesNote: abilities === undefined ? undefined : t`${abilities} 项`,
  };
}

/** The dialogs the setup opens; render them outside any surface that closes on navigation. */
export function AssistantInstructions({ setup }: { setup: AssistantSetupState }) {
  return <>
    {setup.instructions && <InstructionsDialog open={setup.editing} memberId={setup.memberId} value={setup.instructions} onClose={() => setup.setEditing(false)} onSaved={setup.setInstructions} />}
    <MemoryDialog open={setup.memoryOpen} memberId={setup.memberId} memberName={setup.memberName} memory={setup.memory} failed={setup.memoryFailed} onClose={() => setup.setMemoryOpen(false)} onForgot={setup.forgot} />
    <FilesDialog open={setup.filesOpen} projectId={setup.projectId} memberId={setup.memberId} files={setup.files} onClose={() => setup.setFilesOpen(false)} />
    <DelegationsDialog open={setup.delegationsOpen} delegations={setup.delegations} onClose={() => setup.setDelegationsOpen(false)} onEnded={(ended) => setup.setDelegations((current) => current?.map((item) => item.id === ended.id ? ended : item))} />
  </>;
}

/** The 个人助理 or team member page's cards, under its composer. */
export function AssistantSetup(props: { projectId: string; backendId: NativeBackendId; profileId: string | undefined; member?: AgentMember; onOpenConfig?: () => void }) {
  const { t } = useLingui();
  const setup = useAssistantSetup({
    projectId: props.projectId,
    backendId: props.backendId,
    profileId: props.profileId,
    memberId: props.member?.id,
    memberName: props.member?.name,
    onOpenConfig: props.onOpenConfig,
  });
  const hasConfig = Boolean(props.member && props.onOpenConfig);
  return (
    <div className={hasConfig ? 'mt-4 grid gap-2 md:mt-8 sm:grid-cols-4' : 'mt-4 grid gap-2 md:mt-8 sm:grid-cols-3'}>
      <QuickAction icon={<IconBrain />} title={t`记忆`} note={setup.memoryNote} onClick={() => setup.setMemoryOpen(true)} />
      <QuickAction icon={<IconShieldCheck />} title={t`规则`} note={setup.instructionsNote} onClick={setup.openRules} />
      <QuickAction icon={<IconSparkles />} title={t`能力`} note={setup.abilitiesNote} onClick={setup.openAbilities} />
      {hasConfig && <QuickAction icon={<IconSettings2 />} title={t`设置`} onClick={props.onOpenConfig!} />}
      <AssistantInstructions setup={setup} />
    </div>
  );
}

function InstructionsDialog({ open, memberId, value, onClose, onSaved }: { open: boolean; memberId?: string; value: AssistantInstructions; onClose: () => void; onSaved: (next: AssistantInstructions) => void }) {
  const { t } = useLingui();
  const [text, setText] = useState(value.text);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) setText(value.text); }, [open, value.text]);
  const dirty = open && text !== value.text;
  const discard = useDiscardGuard(dirty, busy);
  const save = async (next: string | null) => {
    setBusy(true);
    try {
      const saved = memberId ? await api.saveTeamMemberInstructions(memberId, next) : await api.saveAssistantInstructions(next);
      onSaved(saved);
      onClose();
    }
    catch (error) { toast.error(errorMessage(error, t`无法保存`)); }
    finally { setBusy(false); }
  };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) discard.close(onClose); }}>
      <DialogContent size="content" mobileFullscreen>
        <DialogHeader>
          <DialogTitle><Trans>规则</Trans></DialogTitle>
          <DialogDescription><Trans>保存为 AGENTS.md，下次启动时生效</Trans></DialogDescription>
        </DialogHeader>
        <DialogBody>
          <Textarea aria-label="AGENTS.md" value={text} rows={20} spellCheck={false} onChange={(event) => setText(event.target.value)} className="font-mono text-xs leading-relaxed" />
        </DialogBody>
        <DialogFooter>
          {value.custom && <Button variant="ghost" className="mr-auto" disabled={busy} onClick={() => void save(null)}><Trans>恢复默认</Trans></Button>}
          <Button variant="ghost" onClick={() => discard.close(onClose)}><Trans>取消</Trans></Button>
          <Button variant="primary" disabled={!dirty || busy} onClick={() => void save(text)}><Trans>保存</Trans></Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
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

/** A topic file's front matter names it and says what it holds; without one its first heading does, else the file name. */
function describe(entry: AssistantMemoryEntry): { title: string; note: string; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(entry.text);
  const field = (name: string) => match ? new RegExp(`^${name}:\\s*(.+)$`, 'm').exec(match[1]!)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '' : '';
  const text = (match ? entry.text.slice(match[0].length) : entry.text).trim();
  // Its own first heading is its title too, and is not repeated under the row.
  const heading = /^# (.+)\n?/.exec(text);
  return { title: field('name') || heading?.[1]?.trim() || entry.name.replace(/\.md$/, ''), note: field('description'), body: heading ? text.slice(heading[0].length).trim() : text };
}

const memoryHeading = 'mb-1 px-2.5 text-xs font-medium text-fg-3';

/** What the 助理 remembers, read-only: its profile of the owner, then one row per thing it wrote down (docs/ASSISTANT.md §3.2). */
function MemoryDialog({ open, memberId, memberName, memory, failed, onClose, onForgot }: { open: boolean; memberId?: string; memberName?: string; memory: AssistantMemory | undefined; failed: boolean; onClose: () => void; onForgot: (name: string) => void }) {
  const { t } = useLingui();
  const [expanded, setExpanded] = useState<string>();
  const forget = async (name: string, title: string) => {
    if (!await confirmDialog({ title: t`忘掉「${title}」？`, confirmLabel: t`忘掉`, destructive: true })) return;
    try {
      if (memberId) await api.forgetTeamMemberMemory(memberId, name);
      else await api.forgetAssistantMemory(name);
      onForgot(name);
    }
    catch (error) { toast.error(errorMessage(error, t`无法删除`)); }
  };
  useEffect(() => { if (!open) setExpanded(undefined); }, [open]);
  const profile = useMemo(() => written(memory?.profile ?? ''), [memory?.profile]);
  const entries = useMemo(() => (memory?.entries ?? []).map((entry) => ({ entry, ...describe(entry) })), [memory?.entries]);
  // With no topic files yet, what it remembers is the lines of its index.
  const index = useMemo(() => entries.length ? '' : written(memory?.index ?? ''), [entries.length, memory?.index]);
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent size="content" mobileFullscreen>
        <DialogHeader>
          <DialogTitle><Trans>记忆</Trans></DialogTitle>
          <DialogDescription>{memberName ? t`要增加或更正，直接告诉「${memberName}」` : <Trans>要增加或更正，直接告诉个人助理</Trans>}</DialogDescription>
        </DialogHeader>
        <DialogBody className="min-h-48 pt-2">
          {!memory ? failed ? <EmptyState icon={<IconBrain />} title={t`无法读取记忆`} /> : <div className="grid min-h-48 place-items-center"><Spinner /></div>
            : !profile && !entries.length && !index ? <EmptyState icon={<IconBrain />} title={t`还没有记忆`} />
            : <div className="flex flex-col gap-6">
              {profile && <section>
                <h3 className={memoryHeading}><Trans>关于你</Trans></h3>
                <div className="px-2.5"><Markdown text={profile} /></div>
              </section>}
              {(entries.length > 0 || index) && <section>
                <h3 className={memoryHeading}><Trans>记下的事</Trans></h3>
                {index && <div className="px-2.5"><Markdown text={index} /></div>}
                <div className="flex flex-col">
                  {entries.map(({ entry, title, note, body }) => {
                    const shown = expanded === entry.name;
                    return (
                      <div key={entry.name}>
                        <ListRow
                          aria-expanded={shown}
                          leading={<IconChevronRight className={shown ? 'rotate-90 transition-transform duration-[var(--duration-fast)]' : 'transition-transform duration-[var(--duration-fast)]'} />}
                          meta={timeAgo(entry.modifiedAt)}
                          actions={<RowActions><Button variant="ghost" size="icon-xs" aria-label={t`忘掉「${title}」`} onClick={() => void forget(entry.name, title)}><IconTrash2 /></Button></RowActions>}
                          onClick={() => setExpanded(shown ? undefined : entry.name)}
                        >
                          {title}{note && <span className="ml-2 text-fg-3">{note}</span>}
                        </ListRow>
                        <Collapse open={shown}><div className="px-2.5 pb-3 pl-9 pt-1"><Markdown text={body} /></div></Collapse>
                      </div>
                    );
                  })}
                </div>
              </section>}
            </div>}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
