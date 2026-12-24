import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { LIST_POLL_MS, type AgentMember, type AssistantMemory, type AssistantMemoryEntry, type MemberMemorySource } from '@contracts';
import { IconBrain } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { EmptyState, Field, Textarea } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { api, HttpError, type ProjectRecord } from '@/lib/api';
import { confirmDialog, useDiscardGuard } from '@/lib/dialogs';
import { timeAgo } from '@/lib/i18n/format';
import { toast } from '@/lib/toast';
import { useVisibleInterval } from '@/lib/use-visible-interval';
import { errorMessage } from '@/lib/utils';
import { Markdown } from '../session/Markdown';
import { SettingsGroup, SettingsRow } from '../settings/SettingsLayout';
import { MemberMemoryActivity, MemberMemoryChanges, MemberMemorySources, MemoryDisclosure, MemoryPageControls } from './MemberMemoryRecords';

/** Remove the headings and comments that the settings sections already supply. */
function written(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '').trim().replace(/^# .*\n?/, '').trim();
}

function describe(entry: AssistantMemoryEntry) {
  const frontMatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(entry.text);
  const text = entry.text.slice(frontMatter?.[0].length ?? 0).trim();
  const heading = /^# (.+)\n?/.exec(text);
  const label = /^name:\s*([^\r\n]+)/m.exec(frontMatter?.[1] ?? '')?.[1]?.trim().replace(/^["']|["']$/g, '');
  return {
    entry,
    title: label || heading?.[1]?.trim() || entry.name.replace(/\.md$/, ''),
    body: (heading ? text.slice(heading[0].length) : text).trim(),
    prefix: (frontMatter?.[0] ?? '') + (heading?.[0] ?? ''),
  };
}

export type MemberMemoryTarget = Pick<AssistantMemoryEntry, 'name' | 'projectId'>;

function topicKey({ name, projectId }: MemberMemoryTarget): string {
  return `${projectId ?? ''}:${name}`;
}

type Topic = ReturnType<typeof describe>;
type Editing = { topic: Topic; revision: string };
const TOPICS_PER_PAGE = 20;

function CorrectMemoryDialog({ editing, onClose, onSave }: {
  editing: Editing;
  onClose: () => void;
  onSave: (text: string) => Promise<void>;
}) {
  const { t } = useLingui();
  const { topic } = editing;
  const [text, setText] = useState(topic.body);
  const [failed, setFailed] = useState<string>();
  const [busy, setBusy] = useState(false);
  const changed = text.trim() !== topic.body;
  const discard = useDiscardGuard(changed, busy);
  const save = async () => {
    if (busy || !text.trim() || !changed) return;
    setFailed(undefined);
    setBusy(true);
    try {
      const prefix = topic.prefix.trimEnd();
      await onSave(prefix ? `${prefix}\n\n${text.trim()}\n` : `${text.trim()}\n`);
      onClose();
    } catch (error) {
      setFailed(error instanceof HttpError && error.status === 409
        ? t`记忆已有新版本。请复制你的修改，再重新打开更正。`
        : errorMessage(error, t`无法保存`));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) discard.close(onClose); }}>
      <DialogContent size="form" mobileSheet>
        <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
          <DialogHeader>
            <DialogTitle><Trans>更正记忆</Trans></DialogTitle>
            <DialogDescription>{topic.title}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <Field label={t`记忆内容`} error={failed}>
              <Textarea rows={7} value={text} onChange={(event) => setText(event.target.value)} />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => discard.close(onClose)}><Trans>取消</Trans></Button>
            <Button variant="primary" type="submit" busy={busy} disabled={!busy && (!changed || !text.trim())}><Trans>保存</Trans></Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function MemberMemory({ member, projects, target, onOpenSource }: {
  member: AgentMember;
  projects: readonly ProjectRecord[];
  target?: MemberMemoryTarget;
  onOpenSource: (source: MemberMemorySource, signal: AbortSignal) => Promise<void>;
}) {
  const { t } = useLingui();
  const [memory, setMemory] = useState<AssistantMemory>();
  const [failed, setFailed] = useState(false);
  const targetKey = target ? topicKey(target) : undefined;
  const [expanded, setExpanded] = useState(targetKey);
  const [topicPage, setTopicPage] = useState<number>();
  const [editing, setEditing] = useState<Editing>();
  const [operation, setOperation] = useState<'consolidate' | 'edit' | 'confirm' | 'forget' | 'undo'>();
  const read = useRef<AbortController | undefined>(undefined);
  const statusRead = useRef<AbortController | undefined>(undefined);
  const writing = useRef(false);
  const sourceOpen = useRef<AbortController | undefined>(undefined);
  const openSource = (source: MemberMemorySource) => {
    sourceOpen.current?.abort();
    const controller = new AbortController();
    sourceOpen.current = controller;
    void onOpenSource(source, controller.signal);
  };
  const refresh = useCallback(async () => {
    read.current?.abort();
    statusRead.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    setFailed(false);
    try {
      const memory = await api.teamMemberMemory(member.id, { managed: true, signal: controller.signal });
      if (!controller.signal.aborted) setMemory(memory);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (read.current === controller) read.current = undefined;
    }
  }, [member.id]);
  useEffect(() => {
    void refresh();
    return () => {
      read.current?.abort();
      statusRead.current?.abort();
      sourceOpen.current?.abort();
    };
  }, [refresh]);

  const status = memory?.status;
  const active = status?.state === 'queued' || status?.state === 'running';
  useVisibleInterval(() => {
    if (read.current || writing.current) return;
    statusRead.current?.abort();
    const controller = new AbortController();
    statusRead.current = controller;
    api.teamMemberMemoryStatus(member.id, controller.signal).then((next) => {
      if (controller.signal.aborted) return;
      const previous = status?.latest;
      const latest = next.latest;
      // The completed run can change the topics, their histories and the revision used for edits.
      if (latest?.state === 'done' && (latest.id !== previous?.id || previous.state !== 'done')) {
        void refresh();
      } else {
        setMemory((current) => current && { ...current, status: next });
      }
    }, () => undefined);
  }, active ? LIST_POLL_MS.fallback : LIST_POLL_MS.background, status !== undefined);

  const run = async (kind: NonNullable<typeof operation>, action: () => Promise<void>) => {
    if (writing.current) return;
    writing.current = true;
    read.current?.abort();
    statusRead.current?.abort();
    setOperation(kind);
    try {
      await action();
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) void refresh();
      throw error;
    } finally {
      writing.current = false;
      setOperation(undefined);
    }
  };

  const consolidate = () => run('consolidate', async () => {
    const next = await api.consolidateTeamMemberMemory(member.id);
    setMemory((current) => current && { ...current, status: next });
    if (next.latest?.memory?.result === 'updated') void refresh();
  }).catch((error) => toast.error(errorMessage(error, t`无法开始整理`)));

  const edit = async (topic: Topic, revision: string, text: string | null, confirm?: true) => {
    const { name, projectId } = topic.entry;
    const next = await api.editTeamMemberMemory(member.id, { name, projectId, revision, text, confirm });
    setMemory(next);
  };

  const forget = async (topic: Topic) => {
    if (!await confirmDialog({
      title: t`忘掉「${topic.title}」？`,
      description: t`原会话、已加载的上下文、Git 历史、备份和 Agent 单独保存的记忆仍可能保留原文。`,
      confirmLabel: t`忘掉`,
      destructive: true,
    })) return;
    await run('forget', async () => {
      if (memory?.revision) await edit(topic, memory.revision, null);
      else {
        await api.forgetTeamMemberMemory(member.id, topic.entry.name);
        await refresh();
      }
    }).catch((error) => toast.error(errorMessage(error, t`无法删除`)));
  };

  const undo = (revision: string, target: { changeId: string } | { runId: string }) => run('undo', async () => {
    const next = 'runId' in target
      ? await api.undoTeamMemberMemoryRun(member.id, target.runId, revision)
      : await api.undoTeamMemberMemoryChange(member.id, target.changeId, revision);
    setMemory(next);
    toast.success(t`已撤销`);
  }).catch((error) => toast.error(errorMessage(error, t`无法撤销`)));

  const profile = useMemo(() => written(memory?.profile ?? ''), [memory?.profile]);
  const entries = memory?.entries;
  const entryCount = entries?.length ?? 0;
  const targetIndex = targetKey ? (entries?.findIndex((entry) => topicKey(entry) === targetKey) ?? -1) : -1;
  const initialPage = Math.floor(Math.max(0, targetIndex) / TOPICS_PER_PAGE);
  const offset = Math.min(topicPage ?? initialPage, Math.max(0, Math.ceil(entryCount / TOPICS_PER_PAGE) - 1)) * TOPICS_PER_PAGE;
  const topics = useMemo(() => entries?.slice(offset, offset + TOPICS_PER_PAGE).map(describe) ?? [], [entries, offset]);
  const jump = useRef<string | undefined>(undefined);
  const revealTopic = useCallback((element: HTMLDivElement | null) => {
    if (!element || !targetKey || jump.current === targetKey) return;
    jump.current = targetKey;
    element.scrollIntoView({ block: 'start' });
  }, [targetKey]);
  const index = useMemo(() => entryCount ? '' : written(memory?.index ?? ''), [entryCount, memory?.index]);
  const projectName = (id: string) => projects.find((item) => item.id === id)?.name ?? t`原项目`;
  const scope = member.scope.kind === 'project'
    ? (member.scope.projectIds?.length ? member.scope.projectIds : [member.projectId]).map(projectName).join(' · ')
    : member.scope.kind === 'global' ? t`跨项目通用` : t`个人事务`;
  const history = memory?.history ?? [];
  const revision = memory?.revision;

  return (
    <>
      <SettingsGroup>
        <SettingsRow title={t`适用范围`}><span className="max-w-xs break-words text-right text-sm text-fg-3 max-md:text-left">{scope}</span></SettingsRow>
      </SettingsGroup>
      {status && (
        <MemberMemoryActivity
          memberId={member.id}
          status={status}
          changes={history}
          onConsolidate={() => void consolidate()}
          onUndo={revision ? (runId) => void undo(revision, { runId }) : undefined}
          submitting={operation === 'consolidate'}
          undoing={operation === 'undo'}
        />
      )}
      {profile && <SettingsGroup title={t`关于你`}><div className="py-3"><Markdown text={profile} /></div></SettingsGroup>}
      <SettingsGroup title={t`记下的事`} loading={!memory && !failed} note={memory && !revision ? t`要增加或更正，直接告诉「${member.name}」` : undefined}>
        {failed && <EmptyState icon={<IconBrain />} title={t`无法读取记忆`}>
          <Button variant="secondary" size="sm" onClick={() => void refresh()}><Trans>重试</Trans></Button>
        </EmptyState>}
        {memory && target && targetIndex < 0 && (
          <p className="py-3 text-sm text-fg-3"><Trans>这条记忆已不可用</Trans></p>
        )}
        {!failed && !target && !entryCount && !index && <EmptyState icon={<IconBrain />} title={t`还没有记忆`} />}
        {index && <div className="py-3"><Markdown text={index} /></div>}
        {topics.map((topic) => {
          const { entry, title, body } = topic;
          const key = topicKey(entry);
          return (
            <MemoryDisclosure
              key={key}
              ref={key === targetKey ? revealTopic : undefined}
              label={title}
              meta={entry.projectId ? <span className="block max-w-40 truncate">{projectName(entry.projectId)}</span> : timeAgo(entry.modifiedAt)}
              open={expanded === key}
              onToggle={() => setExpanded(expanded === key ? undefined : key)}
            >
              {entry.inferred && <p className="text-xs text-fg-3"><Trans>成员推断</Trans></p>}
              {body && <Markdown text={body} />}
              {entry.truncated && <p className="text-xs text-fg-3"><Trans>此处只显示部分内容。</Trans></p>}
              {entry.sources && <MemberMemorySources sources={entry.sources} onOpenSource={openSource} />}
              <div className="flex flex-wrap justify-end gap-2">
                {entry.inferred && revision && !entry.truncated && (
                  <Button variant="secondary" size="sm" busy={operation === 'confirm'} disabled={Boolean(operation) && operation !== 'confirm'} onClick={() => {
                    void run('confirm', () => edit(topic, revision, entry.text, true)).catch((error) => toast.error(errorMessage(error, t`无法确认记忆`)));
                  }}><Trans>确认记忆</Trans></Button>
                )}
                {revision && !entry.truncated && (
                  <Button variant="secondary" size="sm" disabled={Boolean(operation)} onClick={() => setEditing({ topic, revision })}><Trans>更正记忆</Trans></Button>
                )}
                <Button variant="danger-ghost" size="sm" disabled={Boolean(operation) && operation !== 'forget'} busy={operation === 'forget'} onClick={() => void forget(topic)}><Trans>忘掉</Trans></Button>
              </div>
            </MemoryDisclosure>
          );
        })}
        <MemoryPageControls offset={offset} pageSize={TOPICS_PER_PAGE} total={entryCount} onPage={setTopicPage} />
      </SettingsGroup>
      <MemberMemoryChanges
        memberId={member.id}
        changes={history}
        projectName={projectName}
        onOpenSource={openSource}
        onUndo={revision ? (change) => void undo(revision, { changeId: change.id }) : undefined}
        busy={operation === 'undo'}
      />
      {editing && (
        <CorrectMemoryDialog
          editing={editing}
          onClose={() => setEditing(undefined)}
          onSave={(text) => run('edit', () => edit(editing.topic, editing.revision, text))}
        />
      )}
    </>
  );
}
