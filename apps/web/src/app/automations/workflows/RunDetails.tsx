import { rememberRun } from './sessionRuns';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { WORKFLOW_BUDGET as limits, type GitDeliveryPreview, type GitDeliveryPreviewFileRequest, type WorkflowAction, type WorkflowAttempt, type WorkflowMessage, type WorkflowPlan, type WorkflowRun, type WorkflowStep, type WorkflowWorktreeEntry } from '@contracts';
import { IconArrowUp, IconDownload, IconEllipsis, IconGitBranch, IconGitMerge, IconMessageSquareText, IconPause, IconPlay, IconPlus, IconRotateCcw, IconSquare, IconTrash2 } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, Segmented, Select, Textarea } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { WorkflowCanvas } from './WorkflowCanvas';
import { ensurePositions } from './graphOps';
import { exportPlan } from './portable';
import { Notice } from '@/components/ui/notice';
import { api, apiFor } from '@/lib/api';
import { confirmDialog, useDiscardGuard } from '@/lib/dialogs';
import { formatDuration } from '@/lib/format-duration';
import { serverOfObject } from '@/lib/server-routing';
import { toast } from '@/lib/toast';
import { errorMessage, formatDateTime, newId } from '@/lib/utils';
import { DeliveryDialog, type DeliverySelection } from './DeliveryDialog';
import { deliveryHistory } from './deliveryHistory';
import { MergePreviewFiles } from './MergePreviewFiles';
import { MergeDialog } from '../../panels/PublishSection';
import { EmbeddedConversation } from '../../session/EmbeddedConversation';
import { useLists, useSettings, useStores } from '../../state/stores';
import { active, current, progress, Status, useVerdicts, useWorkflowRead } from './shared';
import { Assignee, incomplete, newStep, StepForm, useEligibleTargets } from './StepForm';
import type { Draft } from './WorkflowEditor';

type Act = (action: WorkflowAction) => Promise<boolean>;
type Open = (id: string) => void;
const titleOf = (run: WorkflowRun, id: string) => run.plan.steps.find(s => s.id === id)?.title ?? id;

export function CollaborationRun({ projectId, runId, onRun, onOpenSession, onSave }: {
  projectId: string; runId: string; onRun: Open; onOpenSession: Open; onSave?: (plan: WorkflowPlan, input: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  return <div className="h-full min-h-0 overflow-y-auto p-4">
    <RunDetails key={runId} projectId={projectId} runId={runId} onRun={onRun} onOpenSession={onOpenSession}
      onSave={onSave && (draft => onSave(draft.plan, draft.input ?? ''))} busy={busy} setBusy={setBusy} />
  </div>;
}

export function RunDetails({ projectId, runId, onRun, onOpenSession, onSave, busy, setBusy }: {
  projectId: string; runId: string; onRun: Open; onOpenSession: Open; onSave?: (draft: Draft) => void;
  busy: boolean; setBusy: (busy: boolean) => void;
}) {
  const { t } = useLingui();
  const read = useCallback((signal: AbortSignal) => api.workflowRun(projectId, runId, signal), [projectId, runId]);
  const matchEvent = useCallback((event: { projectId: string; runId?: string }) =>
    event.projectId === projectId && (!event.runId || event.runId === runId), [projectId, runId]);
  const { data, feedback, reload } = useWorkflowRead(read, ({ run }) => active(run) || run.attempts.some(a => a.pendingStop), matchEvent, projectId);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState<string>();
  const replies = useRef(new Map<string, string>());
  const mutate = async (execute: () => Promise<void>) => {
    if (busy) return false;
    setBusy(true); setError('');
    try { await execute(); return true; }
    catch (err) { setError(errorMessage(err, t`无法更新协作`)); return false; }
    finally { reload(); setBusy(false); }
  };
  const act: Act = async action => {
    if ((action.kind === 'stop' || action.kind === 'cancel') && !await confirmDialog({
      title: action.kind === 'stop' ? t`停止这个步骤？` : t`停止整个协作？`,
      description: t`已写入的改动会保留。`, destructive: true, confirmLabel: t`停止`,
    })) return false;
    return mutate(async () => {
      const result = await api.workflowAction(projectId, runId, action);
      rememberRun(result);
      if (action.kind === 'fork') onRun(result.id);
      if (action.kind === 'decide') setSelected(undefined);
    });
  };
  if (!data) return feedback;
  const { run, messages } = data;
  const paused = run.status === 'paused';
  const latest = run.attempts.filter(a => !a.supersededAt);
  const focus = selected ?? latest.find(a => a.status === 'waiting' || a.inputRequired || a.pendingStop)?.stepId
    ?? latest.find(a => a.status === 'failed')?.stepId ?? latest.find(a => a.status === 'running')?.stepId
    ?? latest.findLast(a => a.status === 'completed')?.stepId;
  const focused = run.plan.steps.find(s => s.id === focus) ?? run.plan.steps[0]!;
  const canMessage = messages.length > 0 || run.plan.steps.some(s => s.group && current(run, s)?.status === 'running');
  const elapsed = (active(run) ? Date.now() : Date.parse(run.updatedAt)) - Date.parse(run.createdAt);
  const samples = run.attempts.filter(a => !a.reusedFrom && a.agent && a.status !== 'skipped');
  const measured = samples.filter(a => a.tokens !== undefined);
  const tokens = measured.reduce((count, a) => count + a.tokens!, 0).toLocaleString();
  const hasWorktrees = run.attempts.some(a => a.worktreeProjectId);
  return <>
    <div className="@container min-w-0 space-y-4">
      {feedback}
      {error && !adding && <Notice tone="danger">{error}</Notice>}
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="min-w-0 truncate text-base font-semibold">{run.plan.name}</h3>
        {run.version && <Badge>v{run.version}</Badge>}
        <Status status={run.status} />
        <span className="text-xs tabular-nums text-fg-3">{progress(run)} · {formatDuration(elapsed)}
          {measured.length > 0 && <> · {measured.length === samples.length ? t`${tokens} tokens` : t`${tokens} tokens（部分）`}</>}
        </span>
      </div>
      {run.input && <p className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-sm text-fg-2">{run.input}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {run.sessionId && <Button size="sm" variant="ghost" onClick={() => onOpenSession(run.sessionId!)}>{t`发起会话`}</Button>}
        {run.forkedFrom && <Button size="sm" variant="ghost" onClick={() => onRun(run.forkedFrom!)}>{t`来源运行`}</Button>}
        {onSave && <Button size="sm" variant="secondary" disabled={busy}
          onClick={() => onSave({ plan: { ...run.plan, allowedPlugins: undefined, deliveryPlugins: undefined, scope: 'project' }, input: run.input })}>{t`保存为协作方式`}</Button>}
        <Button size="sm" variant="ghost" onClick={() => exportPlan(run.plan)}><IconDownload />{t`导出`}</Button>
        {active(run) && <>
          <Button size="sm" disabled={busy || run.plan.steps.length >= limits.steps} onClick={() => { setError(''); setAdding(true); }}><IconPlus />{t`追加步骤`}</Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act({ kind: paused ? 'resume' : 'pause' })}>
            {paused ? <><IconPlay />{t`继续`}</> : <><IconPause />{t`暂停`}</>}
          </Button>
          <Button size="sm" variant="danger-ghost" disabled={busy} onClick={() => void act({ kind: 'cancel' })}><IconSquare />{t`停止`}</Button>
        </>}
      </div>
      {paused && <Notice>{t`已暂停派发，正在执行的步骤会继续。`}</Notice>}
      <div className="grid min-w-0 gap-5 @3xl:grid-cols-2">
        <div className="h-80 min-w-0 overflow-hidden rounded-card border border-line @3xl:h-112">
          <WorkflowCanvas plan={ensurePositions(run.plan)} selection={{ nodes: [focused.id], edges: [] }} onVisit={setSelected} run={run} />
        </div>
        <div className="min-w-0 space-y-5">
          <StepDetails key={current(run, focused)?.id ?? focused.id} run={run} step={focused} act={act} busy={busy} open={onOpenSession} replies={replies.current} />
          {hasWorktrees && <WorktreePanel key={runId} projectId={projectId} runId={runId} run={run} onOpenSession={onOpenSession} />}
          <StepMetricsBreakdown run={run} selectedId={focused.id} onSelect={setSelected} />
          {canMessage && <Mailbox run={run} messages={messages} busy={busy}
            send={(text, to) => mutate(async () => { await api.workflowMessage(projectId, runId, { text, to }); })} />}
        </div>
      </div>
    </div>
    {adding && <AppendStep run={run} busy={busy} act={act} onClose={() => { setAdding(false); setError(''); }} error={error} />}
  </>;
}

function AppendStep({ run, busy, onClose, act, error }: { run: WorkflowRun; busy: boolean; onClose: () => void; act: Act; error: string }) {
  const { t } = useLingui();
  const { canRun } = useEligibleTargets(run.projectId);
  const [draft, setDraft] = useState(() => newStep(run.plan.steps.find(s => s.agent)?.agent));
  const guard = useDiscardGuard(Boolean(draft.prompt || draft.title), busy);
  return <Dialog open onOpenChange={open => { if (!open) guard.close(onClose); }}>
    <DialogContent size="content" mobileFullscreen aria-describedby={undefined}>
      <DialogHeader><DialogTitle>{t`追加步骤`}</DialogTitle></DialogHeader>
      <DialogBody>
        <StepForm projectId={run.projectId} steps={[...run.plan.steps, draft]} step={draft} onChange={setDraft} appending />
        {error && <Notice tone="danger">{error}</Notice>}
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={() => guard.close(onClose)}>{t`取消`}</Button>
        <Button variant="primary" busy={busy} disabled={incomplete(draft) || !canRun(draft)} onClick={async () => { if (await act({ kind: 'append', steps: [draft] })) onClose(); }}>{t`追加步骤`}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

function attemptDurationMs(attempt: WorkflowAttempt): number {
  const start = Date.parse(attempt.createdAt);
  const end = attempt.finishedAt ? Date.parse(attempt.finishedAt) : Date.now();
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0;
}

function StepDetails({ run, step, act, busy, open, replies }: {
  run: WorkflowRun; step: WorkflowStep; act: Act; busy: boolean; open: Open; replies: Map<string, string>;
}) {
  const { t } = useLingui();
  const { lists } = useStores();
  const enterBehavior = useSettings(s => s.composerEnterBehavior);
  const last = current(run, step);
  const liveSession = useLists(s => last?.sessionId ? s.sessions.find(item => item.id === last.sessionId) : undefined);
  const defaultLive = Boolean(liveSession && last && (last.status === 'running' || last.status === 'waiting' || last.inputRequired));
  const [viewMode, setViewMode] = useState<'live' | 'summary'>(() => defaultLive ? 'live' : 'summary');
  const [answer, setAnswer] = useState(() => last && replies.get(last.id) || '');
  const [replacement, setReplacement] = useState<WorkflowStep>();
  const forkKey = useRef<string>(undefined);
  const verdicts = useVerdicts();
  const attempts = run.attempts.filter(a => a.stepId === step.id);
  const canRetry = run.status !== 'cancelled' && last && !last.pendingStop && ['failed', 'completed', 'cancelled'].includes(last.status);
  const showLive = Boolean(liveSession && viewMode === 'live');
  const fork = async () => {
    if (!await confirmDialog({ title: t`从这一步开始新运行？`, description: t`原运行会保留，新运行将复用其他有效结果，文件不会回退。`, confirmLabel: t`开始新运行` })) return;
    forkKey.current ??= newId();
    await act({ kind: 'fork', stepId: step.id, requestId: forkKey.current });
  };
  return <section className="min-w-0 space-y-3 rounded-card border border-line p-4">
    <div className="flex items-center justify-between gap-2">
      <h3 className="min-w-0 truncate text-sm font-medium">{step.title}</h3>
      <div className="flex shrink-0 items-center gap-2">
        {liveSession && (
          <Segmented<'live' | 'summary'>
            ariaLabel={t`视图`}
            value={viewMode}
            options={[{ value: 'live', label: t`实时对话` }, { value: 'summary', label: t`摘要` }]}
            onChange={setViewMode}
          />
        )}
        <Status status={last?.status} />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="icon-sm" variant="quiet" className="no-hover:size-11" aria-label={t`更多操作`} disabled={busy}><IconEllipsis /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => void fork()}>{t`从这一步开始新运行…`}</DropdownMenuItem>
            {last && ['running', 'waiting'].includes(last.status) && <DropdownMenuItem variant="danger"
              onSelect={() => void act({ kind: 'stop', stepId: step.id, attemptId: last.id })}>{t`停止步骤`}</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
    <div className="flex flex-wrap gap-2 text-xs text-fg-3">
      {!step.agent && <span>{t`由我决定`}</span>}
      {step.group && <Badge>{t`允许互发消息`}</Badge>}
      {step.worktree && <Badge>Worktree</Badge>}
      {step.mode === 'work' && <Badge>{t`修改文件`}</Badge>}
      {step.timeoutMs !== undefined && <Badge>{formatDuration(step.timeoutMs)}</Badge>}
      {step.dependsOn?.map(id => <span key={id}>← {titleOf(run, id)}</span>)}
    </div>
    {showLive && liveSession ? (
      <div className="flex h-96 min-h-0 flex-col overflow-hidden rounded-container border border-line bg-card">
        <EmbeddedConversation
          key={liveSession.id}
          session={liveSession}
          enterBehavior={enterBehavior}
          allowInteract
          compact
          onSessionChanged={lists.upsertSession}
          onOpenSession={() => open(liveSession.id)}
        />
      </div>
    ) : (
      <>
        <p className="whitespace-pre-wrap break-words text-sm text-fg-2">{step.prompt}</p>
        {attempts.slice().reverse().map(a => <Attempt key={a.id} attempt={a} open={open} />)}
      </>
    )}
    {last?.status === 'waiting' && !step.agent && <>
      <Textarea value={answer} maxLength={limits.answerChars} onChange={e => { replies.set(last.id, e.target.value); setAnswer(e.target.value); }} placeholder={t`补充意见（可选）`} aria-label={t`补充意见`} />
      <div className="flex flex-wrap gap-2">{verdicts.map(v =>
        <Button key={v.value} variant={v.value === 'pass' ? 'primary' : 'secondary'} size="sm" disabled={busy}
          onClick={async () => {
            if (await act({ kind: 'decide', stepId: step.id, attemptId: last.id, verdict: v.value, output: answer.trim() || undefined })) replies.delete(last.id);
          }}>{v.label}</Button>)}</div>
    </>}
    {canRetry && replacement && <Assignee projectId={run.projectId} step={replacement} patch={patch => setReplacement({ ...replacement, ...patch })} />}
    <div className="flex flex-wrap items-center gap-2">
      {canRetry && step.agent && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setReplacement(replacement ? undefined : step)}>{replacement ? t`取消更换` : t`更换执行者`}</Button>}
      {canRetry && <Button size="sm" disabled={busy} onClick={async () => {
        if (!await confirmDialog({ title: t`重试这个步骤？`, description: t`依赖该步骤的结果也将重新生成。`, confirmLabel: t`重试` })) return;
        if (await act({ kind: 'retry', stepId: step.id, attemptId: last.id, agent: replacement?.agent, model: replacement?.model })) setReplacement(undefined);
      }}><IconRotateCcw />{t`重试`}</Button>}
    </div>
  </section>;
}

function Attempt({ attempt: a, open }: { attempt: WorkflowAttempt; open: Open }) {
  const { t } = useLingui();
  const verdicts = useVerdicts();
  const duration = attemptDurationMs(a);
  const verdict = a.status === 'completed' ? a.verdict : undefined;
  return <div className="space-y-1.5 edge-t pt-2">
    <div className="flex flex-wrap items-center gap-2 text-xs text-fg-3">
      <Status status={a.status} />
      {a.supersededAt && <Badge>{t`已替代`}</Badge>}
      {a.reusedFrom && <Badge>{t`已复用`}</Badge>}
      {a.pendingStop && <Badge>{t`停止待确认`}</Badge>}
      {a.inputRequired && <Badge>{t`等你确认`}</Badge>}
      {a.timedOut && <Badge tone="danger">{t`已超时`}</Badge>}
      {a.worktreeBranch && <Badge>{a.worktreeBranch}</Badge>}
      {verdict && <span>{verdicts.find(v => v.value === verdict)?.label}</span>}
      <span>{[a.agent, a.model].filter(Boolean).join(' · ')}</span>
      {duration > 0 && <span className="tabular-nums">{formatDuration(duration)}</span>}
      {a.tokens !== undefined && <span className="tabular-nums">{t`${a.tokens.toLocaleString()} tokens`}</span>}
      {(a.sessionId || a.sourceSessionId) && <Button size="xs" variant="ghost" onClick={() => open(a.sessionId || a.sourceSessionId!)}><IconMessageSquareText />{t`打开会话`}</Button>}
    </div>
    {a.reportedSummary && <p className="text-xs text-fg-2 select-text">{a.reportedSummary}</p>}
    {a.error && <Notice tone="danger">{a.error}</Notice>}
    {a.output && <p className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-sm select-text">{a.output}</p>}
    {a.outputTruncated && <p className="text-xs text-fg-3">{t`回答已截断，全文在原会话中。`}</p>}
  </div>;
}

function StepMetricsBreakdown({ run, selectedId, onSelect }: { run: WorkflowRun; selectedId: string; onSelect: Open }) {
  const { t } = useLingui();
  const rows = useMemo(() => run.plan.steps.map(step => {
    const attempt = current(run, step);
    const ms = attempt && attempt.status !== 'skipped' ? attemptDurationMs(attempt) : 0;
    return { step, attempt, ms, tokens: attempt?.tokens };
  }), [run]);
  const maxMs = Math.max(1, ...rows.map(r => r.ms));
  if (!rows.some(r => r.ms > 0 || (r.tokens ?? 0) > 0)) return null;
  return <section className="min-w-0 space-y-2 rounded-card border border-line p-4">
    <h3 className="text-sm font-medium">{t`步骤耗时与用量`}</h3>
    <div className="space-y-1.5">
      {rows.map(({ step, attempt, ms, tokens }) => {
        const pct = ms > 0 ? Math.max(4, Math.round((ms / maxMs) * 100)) : 0;
        const activeRow = step.id === selectedId;
        const barTone = attempt?.status === 'failed' || attempt?.timedOut ? 'bg-danger' : attempt?.status === 'running' ? 'bg-accent' : 'bg-fg-3/50';
        return <button key={step.id} type="button" onClick={() => onSelect(step.id)}
          className={`flex w-full min-w-0 items-center gap-2 rounded-control px-2 py-1 text-left text-xs transition-colors hover:bg-hover ${activeRow ? 'bg-active text-fg' : 'text-fg-2'}`}>
          <span className="w-28 shrink-0 truncate">{step.title}</span>
          <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-subtle">
            {pct > 0 && <span className={`block h-full rounded-full transition-[width] duration-[var(--duration-base)] ${barTone}`} style={{ width: `${pct}%` }} />}
          </span>
          <span className="w-16 shrink-0 text-right tabular-nums text-fg-3">{ms > 0 ? formatDuration(ms) : '—'}</span>
          <span className="w-20 shrink-0 text-right tabular-nums text-fg-3">{tokens !== undefined ? tokens.toLocaleString() : '—'}</span>
        </button>;
      })}
    </div>
  </section>;
}

function WorktreePanel({ projectId, runId, run, onOpenSession }: {
  projectId: string; runId: string; run: WorkflowRun; onOpenSession: Open;
}) {
  const { t } = useLingui();
  const { workspace } = useStores();
  const [entries, setEntries] = useState<WorkflowWorktreeEntry[]>();
  const [error, setError] = useState('');
  const [cleaning, setCleaning] = useState(false);
  const [mergeTarget, setMergeTarget] = useState<WorkflowWorktreeEntry>();
  const [review, setReview] = useState<DeliverySelection>();
  const history = useMemo(() => deliveryHistory(run, entries ?? []), [run, entries]);
  const mergeRecord = mergeTarget && history.get(mergeTarget.attemptId)?.find(item => item.version.versionId === mergeTarget.delivery?.versionId);
  const [saving, setSaving] = useState('');
  const delivery = useMemo(() => {
    const version = mergeTarget?.delivery;
    if (!version || !mergeTarget) return undefined;
    const { attemptId } = mergeTarget;
    const preview = (strategy: GitDeliveryPreview['strategy'], signal: AbortSignal, file?: GitDeliveryPreviewFileRequest) =>
      api.workflowMergePreview(projectId, runId, attemptId, version.versionId, strategy, version.pending, signal, file);
    return { runId, attemptId, versionId: version.versionId, preview,
      files: (checked: GitDeliveryPreview, invalidate: (message: string, retry?: boolean) => void) => <MergePreviewFiles preview={checked} read={preview} invalidate={invalidate} />,
    };
  }, [projectId, runId, mergeTarget]);
  async function capture(entry: WorkflowWorktreeEntry) {
    setSaving(entry.attemptId);
    try {
      await api.freezeWorkflowDelivery(projectId, runId, entry.attemptId);
      setRevision(n => n + 1);
    } catch (cause) { toast.error(errorMessage(cause, t`无法保存交付版本`)); }
    finally { setSaving(''); }
  }
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void api.workflowWorktrees(projectId, runId, controller.signal)
      .then(data => { if (!controller.signal.aborted) { setEntries(data.worktrees); setError(''); } })
      .catch(cause => { if (!controller.signal.aborted) setError(errorMessage(cause, t`无法读取 Worktree`)); });
    return () => controller.abort();
  }, [projectId, runId, run.updatedAt, revision, t]);
  const cleanup = async () => {
    if (!await confirmDialog({
      title: t`清理未使用 Worktree？`,
      description: t`未合并且有未提交改动的 Worktree 会保留。`,
      confirmLabel: t`清理`,
      destructive: true,
    })) return;
    setCleaning(true);
    try {
      const result = await api.cleanupWorkflowWorktrees(projectId, runId);
      const removed = result.removed.length;
      const skipped = result.skipped.length;
      toast.success(skipped > 0 ? t`已清理 ${removed} 个，跳过 ${skipped} 个` : t`已清理 ${removed} 个 Worktree`);
      setRevision(v => v + 1);
    } catch (cause) {
      toast.error(errorMessage(cause, t`无法清理 Worktree`));
    } finally {
      setCleaning(false);
    }
  };
  if (error) return <Notice tone="danger">{error}</Notice>;
  if (!entries || !entries.length) return null;
  return <section className="min-w-0 space-y-2.5 rounded-card border border-line p-4">
    <div className="flex items-center justify-between gap-2">
      <h3 className="flex items-center gap-1.5 text-sm font-medium"><IconGitBranch className="size-4 text-fg-3" />{t`Worktree 交付`}</h3>
      <Button size="xs" variant="ghost" busy={cleaning} onClick={() => void cleanup()}><IconTrash2 />{t`清理未使用 Worktree`}</Button>
    </div>
    <div className="divide-y divide-line">
      {entries.map(entry => {
        const attempt = run.attempts.find(a => a.id === entry.attemptId);
        const record = history.get(entry.attemptId)?.[0];
        const baseId = record?.lastRead?.version.versionId;
        const canSave = entry.active && entry.worktreeBase && !entry.archived && ['completed', 'failed'].includes(entry.status);
        return <div key={entry.attemptId} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2 text-xs">
          <span className="min-w-0 truncate font-mono text-fg">{entry.branch || entry.path}</span>
          {record && <span className="font-mono text-fg-3">{record.version.versionId.slice(0, 8)}</span>}
          {record?.readers.length ? <Badge>{t`有读取记录`}</Badge> : record?.olderReadOnly && <Badge tone="warning">{t`仅旧版有读取记录`}</Badge>}
          {entry.dirty && <Badge tone="warning">{t`未提交改动`}</Badge>}
          {typeof entry.commits === 'number' && entry.commits > 0 && <span className="text-fg-3">{t`${entry.commits} 个提交`}</span>}
          {entry.deliveryError && <span className="text-danger">{entry.deliveryError}</span>}
          {entry.error && <span className="text-danger">{entry.error}</span>}
          <span className="ml-auto flex flex-wrap items-center justify-end gap-1">
            {record && baseId && <Button size="xs" variant="ghost" onClick={() => setReview({
              attemptId: entry.attemptId, versionId: record.version.versionId, baseId,
            })}>{t`对比已读版本`}</Button>}
            {record && <Button size="xs" variant="ghost" onClick={() => setReview({
              attemptId: entry.attemptId, versionId: record.version.versionId,
            })}>{t`查看改动`}</Button>}
            {!entry.archived && entry.active && entry.status === 'completed' && entry.worktreeBase && entry.delivery?.complete &&
              <Button size="xs" variant="secondary" onClick={() => setMergeTarget(entry)}><IconGitMerge />{t`合并`}</Button>}
            {(attempt?.sessionId || canSave) && <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon-xs" variant="quiet" className="no-hover:size-11" busy={saving === entry.attemptId} aria-label={t`更多`}><IconEllipsis /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {attempt?.sessionId && <DropdownMenuItem onSelect={() => {
                  if (!workspace.openSession(attempt.sessionId, { split: true, keep: true })) onOpenSession(attempt.sessionId);
                }}>{t`打开会话`}</DropdownMenuItem>}
                {canSave && <DropdownMenuItem disabled={!!saving} onSelect={() => void capture(entry)}>{t`保存交付版本`}</DropdownMenuItem>}
              </DropdownMenuContent>
            </DropdownMenu>}
          </span>
        </div>;
      })}
    </div>
    {review && <DeliveryDialog projectId={projectId} runId={runId} selection={review} select={setReview}
      versions={history.get(review.attemptId)} titleOf={id => titleOf(run, id)}
      openSession={id => { setReview(undefined); onOpenSession(id); }} close={() => setReview(undefined)} />}
    {mergeTarget && delivery && (
      <MergeDialog
        open
        onOpenChange={open => { if (!open) setMergeTarget(undefined); }}
        branch={mergeTarget.branch ?? mergeTarget.path}
        delivery={delivery}
        description={[mergeTarget.branch, delivery.versionId.slice(0, 8),
          mergeRecord?.olderReadOnly && t`仅旧版有读取记录`].filter(Boolean).join(' · ')}
        dirty={mergeTarget.delivery?.pending ?? Boolean(mergeTarget.dirty)}
        merge={options => apiFor(serverOfObject(projectId)).mergeWorktree(mergeTarget.worktreeProjectId, options)}
        onMerged={() => { setMergeTarget(undefined); setRevision(v => v + 1); }}
        onError={message => toast.error(message)}
      />
    )}
  </section>;
}

function Mailbox({ run, messages, busy, send }: {
  run: WorkflowRun; messages: WorkflowMessage[]; busy: boolean;
  send: (text: string, to?: string) => Promise<boolean>;
}) {
  const { t } = useLingui();
  const [text, setText] = useState('');
  const [to, setTo] = useState('');
  const recipients = run.plan.steps.filter(s => s.group && s.agent && current(run, s)?.status === 'running');
  const stale = to && !recipients.some(s => s.id === to);
  return <section className="flex min-w-0 flex-col gap-3 edge-t pt-4">
    <h3 className="text-sm font-medium">{t`协作消息`}</h3>
    {run.status === 'running' && recipients.length > 0 && <>
      <Select label={t`接收者`} value={to} placeholder={t`接收者已停止`} options={[{ value: '', label: t`所有启用通信的 Agent` }, ...recipients.map(s => ({ value: s.id, label: s.title }))]} onChange={setTo} />
      <Textarea value={text} maxLength={limits.messageChars} onChange={e => setText(e.target.value)} placeholder={t`给参与者留言`} aria-label={t`给参与者留言`} />
      <Button className="self-end" size="sm" disabled={busy || !text.trim() || Boolean(stale)}
        onClick={async () => { if (await send(text.trim(), to || undefined)) setText(previous => previous === text ? '' : previous); }}><IconArrowUp />{t`发送`}</Button>
    </>}
    {messages.length === 0 && <span className="text-xs text-fg-3">{t`还没有消息`}</span>}
    {messages.slice().reverse().map(message => <article key={message.id} className="space-y-1 edge-t pt-2">
      <div className="text-xs text-fg-3">{message.from === 'owner' ? t`我` : titleOf(run, message.from)} {message.to && <>→ {titleOf(run, message.to)}</>} · {formatDateTime(message.createdAt)}</div>
      <p className="whitespace-pre-wrap break-words text-sm select-text">{message.text}</p>
    </article>)}
  </section>;
}
