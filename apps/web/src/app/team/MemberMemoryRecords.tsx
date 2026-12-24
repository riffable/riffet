import { useEffect, useId, useState, type ReactNode, type Ref } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import type { AssistantRunSummary, MemberMemoryChange, MemberMemoryChangeDetail, MemberMemorySource, MemberMemoryStatus } from '@contracts';
import { IconChevronRight, IconHistory, IconLink } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Spinner } from '@/components/ui/controls';
import { ListRow } from '@/components/ui/list-row';
import { Notice } from '@/components/ui/notice';
import { api } from '@/lib/api';
import { formatDateTime } from '@/lib/i18n/format';
import { cn } from '@/lib/utils';
import { runTimestamp } from '../session/MemberBackgroundRuns';
import { DiffView } from '../session/TimelineBlocks';
import { SettingsGroup, SettingsRow } from '../settings/SettingsLayout';

export function MemoryDisclosure({ label, meta, open, onToggle, children, ref }: {
  label: ReactNode;
  ref?: Ref<HTMLDivElement>;
  meta?: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const region = useId();
  return (
    <div className="py-1" ref={ref}>
      <ListRow
        leading={<IconChevronRight className={cn('transition-transform duration-[var(--duration-fast)]', open && 'rotate-90')} />}
        meta={meta}
        aria-expanded={open}
        aria-controls={open ? region : undefined}
        onClick={onToggle}
      >
        {label}
      </ListRow>
      <Collapse id={region} open={open}>
        <div className="flex min-w-0 flex-col gap-3 px-2.5 pb-3 pt-2">{children}</div>
      </Collapse>
    </div>
  );
}

export function MemberMemorySources({ sources, onOpenSource }: {
  sources: MemberMemorySource[];
  onOpenSource: (source: MemberMemorySource) => void;
}) {
  const { t } = useLingui();
  if (!sources.length) return null;
  return (
    <section>
      <h4 className="text-xs font-medium text-fg-3"><Trans>来源</Trans></h4>
      {sources.map((source) => {
        const key = `${source.sessionId}:${source.messageId}`;
        const label = source.title ?? t`原消息`;
        return source.available === false ? (
          <p key={key} className="py-1 text-xs text-fg-3">{label} · <Trans>原消息已不可用</Trans></p>
        ) : (
          <ListRow key={key} leading={<IconLink />} meta={formatDateTime(source.at)} onClick={() => onOpenSource(source)}>
            {label}
          </ListRow>
        );
      })}
    </section>
  );
}

function ChangeDetail({ memberId, change, onOpenSource, onUndo, busy }: {
  memberId: string;
  change: MemberMemoryChange;
  onOpenSource: (source: MemberMemorySource) => void;
  onUndo?: () => void;
  busy: boolean;
}) {
  const { t } = useLingui();
  const [detail, setDetail] = useState<MemberMemoryChangeDetail>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    api.teamMemberMemoryChange(memberId, change.id, controller.signal).then(
      (value) => { if (!controller.signal.aborted) setDetail(value); },
      () => { if (!controller.signal.aborted) setError(true); },
    );
    return () => controller.abort();
  }, [memberId, change.id, attempt]);
  if (error) return (
    <Notice tone="danger" action={<Button size="xs" onClick={() => setAttempt(attempt + 1)}><Trans>重试</Trans></Button>}>
      <Trans>无法读取变更详情</Trans>
    </Notice>
  );
  if (!detail) return <Spinner className="self-center" />;
  return (
    <>
      {detail.before !== undefined || detail.after !== undefined ? (
        <DiffView before={detail.before ?? ''} after={detail.after ?? ''} snapshot />
      ) : (
        <p className="text-xs text-fg-3"><Trans>变更正文已不可用</Trans></p>
      )}
      <MemberMemorySources sources={detail.sources} onOpenSource={onOpenSource} />
      {change.canUndo && onUndo && (
        <div className="flex justify-end">
          <Button variant="secondary" size="sm" busy={busy} onClick={onUndo}>{t`撤销变更`}</Button>
        </div>
      )}
    </>
  );
}

export function MemoryPageControls({ offset, pageSize, total, onPage }: {
  offset: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
}) {
  if (total <= pageSize) return null;
  return (
    <div className="flex justify-end gap-2 py-1">
      <Button variant="ghost" size="sm" disabled={offset === 0} onClick={() => onPage(offset / pageSize - 1)}><Trans>上一页</Trans></Button>
      <Button variant="ghost" size="sm" disabled={offset + pageSize >= total} onClick={() => onPage(offset / pageSize + 1)}><Trans>下一页</Trans></Button>
    </div>
  );
}

const CHANGES_PER_PAGE = 10;

export function MemberMemoryChanges({ memberId, changes, projectName, onOpenSource, onUndo, busy }: {
  memberId: string;
  changes: MemberMemoryChange[];
  projectName: (projectId: string) => string;
  onOpenSource: (source: MemberMemorySource) => void;
  onUndo?: (change: MemberMemoryChange) => void;
  busy: boolean;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<string>();
  const [page, setPage] = useState(0);
  if (!changes.length) return null;
  const offset = Math.min(page, Math.ceil(changes.length / CHANGES_PER_PAGE) - 1) * CHANGES_PER_PAGE;
  const actionLabels = {
    create: t({ message: '新增', context: 'member-memory-change-action' }),
    update: t({ message: '更正', context: 'member-memory-change-action' }),
    forget: t({ message: '忘掉', context: 'member-memory-change-action' }),
    undo: t({ message: '撤销', context: 'member-memory-change-action' }),
  };
  const originLabels = { owner: t`手动修改`, conversation: t`成员会话`, consolidation: t`后台整理` };
  return (
    <SettingsGroup>
      <MemoryDisclosure label={t`近期变更`} open={open} onToggle={() => setOpen(!open)}>
        {changes.slice(offset, offset + CHANGES_PER_PAGE).map((change) => {
          const name = change.name.replace(/\.md$/, '');
          const label = t`${actionLabels[change.action]} · ${name}`;
          return (
            <MemoryDisclosure
              key={change.id}
              label={label}
              meta={formatDateTime(change.at)}
              open={expanded === change.id}
              onToggle={() => setExpanded(expanded === change.id ? undefined : change.id)}
            >
              <p className="text-xs text-fg-3">{originLabels[change.origin]}{change.projectId && ` · ${projectName(change.projectId)}`}</p>
              <ChangeDetail memberId={memberId} change={change} onOpenSource={onOpenSource} onUndo={onUndo && (() => onUndo(change))} busy={busy} />
            </MemoryDisclosure>
          );
        })}
        <MemoryPageControls offset={offset} pageSize={CHANGES_PER_PAGE} total={changes.length} onPage={setPage} />
      </MemoryDisclosure>
    </SettingsGroup>
  );
}

function Runs({ memberId, latest, changes, onUndo, busy }: {
  memberId: string;
  latest?: AssistantRunSummary;
  changes: MemberMemoryChange[];
  onUndo?: (runId: string) => void;
  busy: boolean;
}) {
  const { t } = useLingui();
  const [runs, setRuns] = useState<AssistantRunSummary[]>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    api.teamMemberRuns(memberId, undefined, controller.signal).then(
      ({ runs }) => { if (!controller.signal.aborted) setRuns(runs.filter((run) => run.job === 'consolidate')); },
      () => { if (!controller.signal.aborted) setError(true); },
    );
    return () => controller.abort();
  }, [memberId, latest?.id, latest?.state, latest?.endedAt, attempt]);
  if (error) return (
    <Notice tone="danger" action={<Button size="xs" onClick={() => setAttempt(attempt + 1)}><Trans>重试</Trans></Button>}>
      <Trans>无法读取整理记录</Trans>
    </Notice>
  );
  if (!runs) return <Spinner className="self-center" />;
  const records = latest ? [latest, ...runs.filter((run) => run.id !== latest.id)] : runs;
  if (!records.length) return <p className="text-xs text-fg-3"><Trans>还没有整理记录</Trans></p>;
  const runLabels = { queued: t`排队中`, running: t`运行中`, failed: t`失败`, done: t`运行已完成` };
  const resultLabels = { updated: t`已更新记忆`, unchanged: t`无变化` };
  return records.map((run) => {
    const info = run.memory;
    const label = run.state === 'done' && info?.result ? resultLabels[info.result] : runLabels[run.state];
    const relatedChanges = changes.filter((change) => change.runId === run.id && change.origin === 'consolidation');
    const canUndo = onUndo && relatedChanges.some((change) => change.canUndoRun);
    return (
      <MemoryDisclosure key={run.id} label={label} meta={formatDateTime(runTimestamp(run))} open={expanded === run.id} onToggle={() => setExpanded(expanded === run.id ? undefined : run.id)}>
        {run.error && <Notice tone="danger"><p className="whitespace-pre-wrap break-words">{run.error}</p></Notice>}
        {info && (
          <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-fg-3">
            <span>{plural(info.messages, { other: '# 条消息' })} · {plural(info.sessions, { other: '# 个会话' })}</span>
            {info.model && <span>{info.model}</span>}
            {info.tokens !== undefined && <span>{plural(info.tokens, { other: '# token' })}</span>}
          </p>
        )}
        {relatedChanges.length > 0 && (
          <p className="break-words text-xs text-fg-3">{relatedChanges.map((change) => change.name.replace(/\.md$/, '')).join(' · ')}</p>
        )}
        {!run.error && !info && relatedChanges.length === 0 && <p className="text-xs text-fg-3">{run.title}</p>}
        {canUndo && (
          <div className="flex justify-end">
            <Button variant="secondary" size="sm" busy={busy} onClick={() => onUndo(run.id)}><Trans>撤销整理</Trans></Button>
          </div>
        )}
      </MemoryDisclosure>
    );
  });
}

export function MemberMemoryActivity({ memberId, status, changes, onConsolidate, onUndo, submitting, undoing }: {
  memberId: string;
  status: MemberMemoryStatus;
  changes: MemberMemoryChange[];
  onConsolidate: () => void;
  onUndo?: (runId: string) => void;
  submitting: boolean;
  undoing: boolean;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const stateLabels = {
    disabled: t`后台整理已关闭`, idle: t`无待整理内容`, pending: t`待整理`,
    queued: t`排队中`, running: t`运行中`, failed: t`整理失败`, budget: t`已达每日上限`,
  };
  const result = status.latest?.memory?.result;
  const latestLabel = status.latest?.state === 'failed'
    ? t`上次整理失败`
    : status.latest?.state === 'done' && (result === 'updated' ? t`上次已更新记忆` : result === 'unchanged' ? t`上次无变化` : t`上次运行已完成`);
  const failed = status.state === 'failed' || status.latest?.state === 'failed';
  const unavailable = !status.enabled || !status.pending || status.state === 'queued' || status.state === 'running' || status.state === 'budget';
  return (
    <SettingsGroup>
      <SettingsRow
        title={<span role="status">{stateLabels[status.state]}{status.pending > 0 && ` · ${plural(status.pending, { other: '# 条消息' })}`}</span>}
        description={status.latest && latestLabel ? <span className={cn(failed && 'text-danger')}>{latestLabel} · {formatDateTime(runTimestamp(status.latest))}</span> : undefined}
      >
        <Button variant="secondary" size="sm" busy={submitting} disabled={unavailable && !submitting} onClick={onConsolidate}>
          {failed ? t`重试整理` : t({ message: '立即整理', context: 'member-memory-action' })}
        </Button>
      </SettingsRow>
      <MemoryDisclosure label={<><IconHistory className="mr-1 inline size-3.5 text-fg-3" /><Trans>整理记录</Trans></>} open={open} onToggle={() => setOpen(!open)}>
        <Runs memberId={memberId} latest={status.latest} changes={changes} onUndo={onUndo} busy={undoing} />
      </MemoryDisclosure>
    </SettingsGroup>
  );
}
