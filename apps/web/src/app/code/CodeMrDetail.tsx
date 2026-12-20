import { useCallback, useEffect, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  ChangeRequestCheck, ChangeRequestDetail, ChangeRequestFile, ChangeRequestThread,
  CodeAnalysisIssue, CodeHostingCapabilities, CodeHostingDiagnostic,
} from '@contracts';
import {
  IconArrowLeft, IconCheck, IconChevronRight, IconExternalLink,
  IconGitMerge, IconPanelLeft, IconRefreshCw, IconShieldCheck, IconX,
} from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Badge, Spinner, UnderlineTabs } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { toast } from '@/lib/toast';
import { cn, errorMessage } from '@/lib/utils';
import { Markdown } from '../session/Markdown';
import {
  getCachedMrChecks, getCachedMrFiles, getCachedMrThreads, mrDetailCacheKey,
  setCachedMrChecks, setCachedMrFiles, setCachedMrThreads,
} from './codeCache';
import { MrActionDialogs, type MergeDialogPayload } from './CodeMrActionDialogs';
import { MrChangesTab } from './CodeMrChangesTab';
import { MrChecksTab } from './CodeMrChecksTab';
import { MrCommentsTab } from './CodeMrCommentsTab';
import { crStateTone, extraItemTone, formatShortTime, reviewTone, safeHttpUrl } from './codeUtils';

type MrTab = 'changes' | 'checks' | 'comments';

export function CodeMrDetail({
  detail, capabilities, loading, loadingDetail, error, listCollapsed, onToggleList, onBack, onRefresh,
}: {
  detail?: ChangeRequestDetail;
  capabilities: CodeHostingCapabilities;
  loading: boolean;
  loadingDetail?: boolean;
  error?: string;
  listCollapsed?: boolean;
  onToggleList?: () => void;
  onBack?: () => void;
  onRefresh: () => void;
}) {
  const { t } = useLingui();
  const [tab, setTab] = useState<MrTab>('changes');
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const lastForcedSeqRef = useRef(0);

  const [files, setFiles] = useState<ChangeRequestFile[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [checks, setChecks] = useState<ChangeRequestCheck[]>([]);
  const [loadingChecks, setLoadingChecks] = useState(false);
  const [diagnostic, setDiagnostic] = useState<CodeHostingDiagnostic | null>(null);
  const [analysis, setAnalysis] = useState<CodeAnalysisIssue[]>([]);
  const [threads, setThreads] = useState<ChangeRequestThread[]>([]);
  const [loadingThreads, setLoadingThreads] = useState(false);
  const [loadedThreadsKey, setLoadedThreadsKey] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [bypassOpen, setBypassOpen] = useState(false);

  const mrKey = detail ? mrDetailCacheKey(detail.providerId, detail.repoPath, detail.number) : '';

  const loadFiles = useCallback(async (mr: ChangeRequestDetail, signal?: AbortSignal, force = false) => {
    const key = mrDetailCacheKey(mr.providerId, mr.repoPath, mr.number);
    const cached = force ? undefined : getCachedMrFiles(key);
    if (cached) { setFiles(cached); setLoadingFiles(false); return; }
    setLoadingFiles(true);
    try {
      const res = await api.codeHostingChangeRequestFiles({ provider: mr.providerId, repo: mr.repoPath, number: mr.number }, signal);
      if (!signal?.aborted) { setFiles(res.files); setCachedMrFiles(key, res.files); }
    } catch {
      if (!signal?.aborted) setFiles([]);
    } finally {
      if (!signal?.aborted) setLoadingFiles(false);
    }
  }, []);

  const loadChecks = useCallback(async (mr: ChangeRequestDetail, signal?: AbortSignal, force = false) => {
    const key = mrDetailCacheKey(mr.providerId, mr.repoPath, mr.number);
    const cached = force ? undefined : getCachedMrChecks(key);
    if (cached) {
      setChecks(cached.checks); setDiagnostic(cached.diagnostic); setAnalysis(cached.analysis); setLoadingChecks(false); return;
    }
    setLoadingChecks(true);
    let nextChecks = mr.checks ?? [];
    let nextDiagnostic: CodeHostingDiagnostic | null = null;
    let nextAnalysis: CodeAnalysisIssue[] = [];
    const tasks: Promise<unknown>[] = [
      api.codeHostingChangeRequestChecks({ provider: mr.providerId, repo: mr.repoPath, number: mr.number }, signal)
        .then((res) => { nextChecks = res.checks; if (!signal?.aborted) setChecks(res.checks); })
        .catch(() => undefined),
    ];
    if (capabilities.diagnostics) {
      tasks.push(
        api.codeHostingChangeRequestDiagnostics({ provider: mr.providerId, repo: mr.repoPath, number: mr.number }, signal)
          .then((res) => { nextDiagnostic = res.diagnostic; if (!signal?.aborted) setDiagnostic(res.diagnostic); })
          .catch(() => { if (!signal?.aborted) setDiagnostic(null); }),
      );
    }
    if (capabilities.codeAnalysis) {
      tasks.push(
        api.codeHostingChangeRequestAnalysis({ provider: mr.providerId, repo: mr.repoPath, number: mr.number }, signal)
          .then((res) => { nextAnalysis = res.issues; if (!signal?.aborted) setAnalysis(res.issues); })
          .catch(() => { if (!signal?.aborted) setAnalysis([]); }),
      );
    }
    try {
      await Promise.all(tasks);
      if (!signal?.aborted) setCachedMrChecks(key, { checks: nextChecks, diagnostic: nextDiagnostic, analysis: nextAnalysis });
    } finally {
      if (!signal?.aborted) setLoadingChecks(false);
    }
  }, [capabilities.codeAnalysis, capabilities.diagnostics]);

  const loadThreads = useCallback(async (mr: ChangeRequestDetail, signal?: AbortSignal, force = false) => {
    const key = mrDetailCacheKey(mr.providerId, mr.repoPath, mr.number);
    const cached = force ? undefined : getCachedMrThreads(key);
    if (cached) { setThreads(cached); setLoadedThreadsKey(key); setLoadingThreads(false); return; }
    setLoadingThreads(true);
    try {
      const res = await api.codeHostingChangeRequestComments({ provider: mr.providerId, repo: mr.repoPath, number: mr.number }, signal);
      if (!signal?.aborted) { setThreads(res.threads); setCachedMrThreads(key, res.threads); setLoadedThreadsKey(key); }
    } catch {
      if (!signal?.aborted) { setThreads([]); setLoadedThreadsKey(key); }
    } finally {
      if (!signal?.aborted) setLoadingThreads(false);
    }
  }, []);

  useEffect(() => {
    if (!detail) return;
    const key = mrDetailCacheKey(detail.providerId, detail.repoPath, detail.number);
    const cf = getCachedMrFiles(key);
    const cc = getCachedMrChecks(key);
    const ct = getCachedMrThreads(key);
    setFiles(cf ?? []); setChecks(cc?.checks ?? detail.checks ?? []);
    setDiagnostic(cc?.diagnostic ?? null); setAnalysis(cc?.analysis ?? []);
    setThreads(ct ?? []); setLoadedThreadsKey(ct ? key : undefined);
    setLoadingChecks(false); setLoadingFiles(false); setLoadingThreads(false);
  }, [detail?.providerId, detail?.repoPath, detail?.number]);

  useEffect(() => {
    if (!detail) return;
    const force = refreshSeq !== lastForcedSeqRef.current;
    if (force) lastForcedSeqRef.current = refreshSeq;
    const controller = new AbortController();
    if (tab === 'changes') void loadFiles(detail, controller.signal, force);
    else if (tab === 'checks') void loadChecks(detail, controller.signal, force);
    else if (tab === 'comments') void loadThreads(detail, controller.signal, force);
    return () => controller.abort();
  }, [detail?.providerId, detail?.repoPath, detail?.number, loadChecks, loadFiles, loadThreads, refreshSeq, tab]);

  if (loading && !detail) return <div className="flex flex-1 items-center justify-center"><Spinner /></div>;
  if (error) return <div className="p-6"><Notice tone="danger" role="alert">{error}</Notice></div>;
  if (!detail) return null;

  const handleRefresh = () => { setRefreshSeq((n) => n + 1); onRefresh(); };

  const submitReview = async (action: 'approve' | 'request_changes' | 'withdraw', body?: string): Promise<boolean> => {
    if (action === 'approve') {
      const ok = await confirmDialog({ title: t`批准此合并请求？`, description: `${detail.repoPath} !${detail.number}`, confirmLabel: t`批准` });
      if (!ok) return false;
    }
    setBusy(`review:${action}`);
    try {
      await api.codeHostingReviewChangeRequest({
        providerId: detail.providerId, repoPath: detail.repoPath, number: detail.number, action, confirmed: true,
        ...(body?.trim() ? { body: body.trim() } : {}),
      });
      toast.success(action === 'approve' ? t`已批准` : action === 'request_changes' ? t`已提交修改意见` : t`已撤回评审`);
      setReviewOpen(false); handleRefresh(); return true;
    } catch (err) {
      toast.error(errorMessage(err, t`评审操作失败`)); return false;
    } finally { setBusy(undefined); }
  };

  const submitMerge = async (payload: MergeDialogPayload): Promise<boolean> => {
    setBusy('merge');
    try {
      const res = await api.codeHostingMergeChangeRequest({
        providerId: detail.providerId, repoPath: detail.repoPath, number: detail.number,
        squash: payload.squash, removeSourceBranch: payload.removeSourceBranch, confirmed: true,
        ...(payload.enqueue ? { enqueue: true } : {}),
        ...(payload.commitMessage.trim() ? { commitMessage: payload.commitMessage.trim() } : {}),
      });
      toast.success(res.message || (res.merged ? t`已合并` : t`已提交合并`));
      setMergeOpen(false); handleRefresh(); return true;
    } catch (err) {
      toast.error(errorMessage(err, t`合并失败`)); return false;
    } finally { setBusy(undefined); }
  };

  const submitBypass = async (reason: string): Promise<boolean> => {
    if (!detail.sourceCommitId) { toast.error(t`缺少提交 SHA`); return false; }
    setBusy('bypass');
    try {
      await api.codeHostingBypassChangeRequest({
        providerId: detail.providerId, repoPath: detail.repoPath, number: detail.number,
        commitId: detail.sourceCommitId, confirmed: true, ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      toast.success(t`已提交跳过门禁`); setBypassOpen(false); handleRefresh(); return true;
    } catch (err) {
      toast.error(errorMessage(err, t`跳过门禁失败`)); return false;
    } finally { setBusy(undefined); }
  };

  const open = detail.state === 'open';
  const failedGates = detail.failedGates ?? [];
  const pendingGates = detail.pendingGates ?? [];
  const reviewRules = detail.reviewRules ?? [];
  const extras = detail.extras ?? [];
  const hasSummary = Boolean(detail.description || failedGates.length || pendingGates.length || reviewRules.length || extras.length);
  const stateText = detail.draft ? t`草稿` : detail.state === 'merged' ? t`已合并` : detail.state === 'closed' ? t`已关闭` : t`开放`;
  const commentsTabLabel = loadedThreadsKey === mrKey
    ? t`评论 (${threads.length})`
    : detail.unresolvedThreads && detail.unresolvedThreads > 0
      ? t`评论 (${detail.unresolvedThreads} 未解决)`
      : t`评论`;
  const branchText = `${detail.sourceBranch} → ${detail.targetBranch}`;

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      <div className="flex shrink-0 flex-col gap-2 border-b border-line px-4 py-3">
        <div className="flex items-start gap-2">
          {onBack && (
            <Tip label={t`返回列表`}>
              <Button variant="ghost" size="icon-sm" className="mt-0.5 md:hidden" aria-label={t`返回列表`} onClick={onBack}>
                <IconArrowLeft className="size-4" />
              </Button>
            </Tip>
          )}
          {onToggleList && (
            <Tip label={listCollapsed ? t`展开列表` : t`收起列表`}>
              <Button variant="ghost" size="icon-sm" className="mt-0.5 hidden md:inline-flex" aria-label={listCollapsed ? t`展开列表` : t`收起列表`} aria-pressed={Boolean(listCollapsed)} onClick={onToggleList}>
                <IconPanelLeft className={cn('size-4', listCollapsed ? 'text-fg' : 'text-fg-3')} />
              </Button>
            </Tip>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-fg-3">
              <span className="truncate font-mono">{detail.repoPath}</span>
              <span className="font-mono text-fg-2">!{detail.number}</span>
              <Badge tone={detail.draft ? 'neutral' : crStateTone(detail.state)}>{stateText}</Badge>
              {detail.reviewDecision !== 'none' && (
                <Badge tone={reviewTone(detail.reviewDecision)}>
                  {detail.reviewDecision === 'approved' ? <Trans>已批准</Trans> : detail.reviewDecision === 'changes_requested' ? <Trans>需修改</Trans> : <Trans>待评审</Trans>}
                </Badge>
              )}
              {detail.updatedAt && <span className="text-2xs text-fg-4">{formatShortTime(detail.updatedAt)}</span>}
            </div>
            <h2 className="mt-1 break-words text-base font-semibold text-fg">{detail.title}</h2>
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-xs text-fg-3">
              <Tip label={branchText}>
                <span className="max-w-full truncate font-mono text-fg-2 max-md:break-all max-md:whitespace-normal">{branchText}</span>
              </Tip>
              <span className="shrink-0">{detail.author.displayName || detail.author.username}</span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Tip label={t`刷新`}>
              <Button variant="ghost" size="icon-sm" aria-label={t`刷新`} busy={Boolean(loadingDetail)} onClick={handleRefresh}>
                <IconRefreshCw className="size-4" />
              </Button>
            </Tip>
            {detail.webUrl && (() => {
              const safeUrl = safeHttpUrl(detail.webUrl);
              return safeUrl ? (
                <Tip label={t`打开外部链接`}>
                  <Button variant="ghost" size="icon-xs" aria-label={t`打开外部链接`} asChild>
                    <a href={safeUrl} target="_blank" rel="noreferrer noopener"><IconExternalLink /></a>
                  </Button>
                </Tip>
              ) : null;
            })()}
          </div>
        </div>

        {open && (
          <div className="flex flex-wrap items-center gap-1.5">
            {capabilities.reviewActions && (
              <>
                <Button variant="secondary" size="xs" busy={busy === 'review:approve'} onClick={() => void submitReview('approve')}><IconCheck /><Trans>批准</Trans></Button>
                <Button variant="ghost" size="xs" busy={busy === 'review:request_changes'} onClick={() => setReviewOpen(true)}><IconX /><Trans>需修改</Trans></Button>
              </>
            )}
            {capabilities.mergeActions && (
              <Button variant="primary" size="xs" busy={busy === 'merge'} onClick={() => setMergeOpen(true)}><IconGitMerge /><Trans>合并</Trans></Button>
            )}
            {capabilities.reviewBypass && detail.sourceCommitId && (
              <Button variant="danger-ghost" size="xs" busy={busy === 'bypass'} onClick={() => setBypassOpen(true)}><IconShieldCheck /><Trans>跳过门禁</Trans></Button>
            )}
          </div>
        )}
      </div>

      {hasSummary && (
        <div className="shrink-0 border-b border-line bg-subtle/50">
          <button
            type="button" onClick={() => setSummaryOpen((v) => !v)} aria-expanded={summaryOpen}
            className="flex w-full items-center gap-2 px-4 py-1.5 text-left text-xs text-fg-2 transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
          >
            <IconChevronRight className={cn('size-3.5 shrink-0 text-fg-4 transition-transform', summaryOpen && 'rotate-90')} />
            <span className="font-medium text-fg-2"><Trans>摘要</Trans></span>
            {failedGates.length > 0 && <Badge tone="danger">{t`${failedGates.length} 项阻塞`}</Badge>}
            {pendingGates.length > 0 && <Badge tone="warning">{t`${pendingGates.length} 项待完成`}</Badge>}
            {reviewRules.length > 0 && (
              <span className="text-2xs text-fg-4">{t`${reviewRules.filter((r) => r.satisfied).length}/${reviewRules.length} 条评审规则`}</span>
            )}
            {!summaryOpen && failedGates.length > 0 && <span className="min-w-0 flex-1 truncate text-danger">{failedGates[0]!.name}</span>}
          </button>
          <Collapse open={summaryOpen}>
            <div className="flex max-h-64 flex-col gap-2.5 overflow-y-auto px-4 pb-3 pt-1">
              {(failedGates.length > 0 || pendingGates.length > 0) && (
                <div className="flex flex-col gap-1.5">
                  {failedGates.map((g, i) => <Notice key={`fg:${g.name}:${i}`} tone="danger"><span className="font-medium text-fg">{g.name}</span>{g.reason && <span className="ml-2 text-xs text-fg-3">{g.reason}</span>}</Notice>)}
                  {pendingGates.map((g, i) => <Notice key={`pg:${g.name}:${i}`} tone="warning"><span className="font-medium text-fg">{g.name}</span>{g.reason && <span className="ml-2 text-xs text-fg-3">{g.reason}</span>}</Notice>)}
                </div>
              )}
              {detail.description && <div className="rounded-card border border-line bg-bg px-3.5 py-2.5 text-sm"><Markdown text={detail.description} /></div>}
              {reviewRules.length > 0 && (
                <div className="rounded-card border border-line bg-bg">
                  <div className="border-b border-line px-3 py-1.5 text-xs font-medium text-fg-3"><Trans>评审规则</Trans></div>
                  <div className="divide-y divide-line">
                    {reviewRules.map((rule, idx) => (
                      <div key={rule.id ?? `${rule.name}:${idx}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                        <div className="flex items-center gap-2">
                          <Badge tone={rule.satisfied ? 'success' : 'warning'}>{rule.satisfied ? <Trans>已满足</Trans> : <Trans>待评审</Trans>}</Badge>
                          <span className="font-medium text-fg">{rule.name}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-fg-3">
                          {rule.approvedBy.length > 0 && <span className="text-success">✓ {rule.approvedBy.join(', ')}</span>}
                          {rule.pendingReviewers.length > 0 && <span>{rule.pendingReviewers.join(', ')}</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {extras.length > 0 && (
                <div className="grid gap-2 md:grid-cols-2">
                  {extras.map((sec) => (
                    <div key={sec.id} className="rounded-card border border-line bg-bg px-3 py-2">
                      <div className="mb-1.5 text-xs font-medium text-fg-3">{sec.title}</div>
                      <div className="flex flex-col gap-1">
                        {sec.items.map((item, idx) => (
                          <div key={`${item.label}:${idx}`} className="flex items-center justify-between gap-2 text-xs">
                            <span className="text-fg-3">{item.label}</span>
                            {(() => {
                              const safeUrl = safeHttpUrl(item.url);
                              return safeUrl ? <a href={safeUrl} target="_blank" rel="noreferrer noopener" className="truncate text-accent hover:underline">{item.value}</a> : <Badge tone={extraItemTone(item.tone)}>{item.value}</Badge>;
                            })()}
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </Collapse>
        </div>
      )}

      <div className="h-9 shrink-0 border-b border-line px-4">
        <UnderlineTabs
          value={tab} onChange={setTab} ariaLabel={t`合并请求详情`}
          options={[
            { value: 'changes', label: t`变更 (${files.length || detail.changedFiles || 0})` },
            { value: 'checks', label: t`检查 (${checks.length || detail.checks.length || 0})` },
            { value: 'comments', label: commentsTabLabel },
          ]}
        />
      </div>

      <div className={cn('flex min-h-0 flex-1 flex-col', tab === 'changes' ? 'overflow-hidden p-3' : 'overflow-y-auto px-4 py-3')}>
        {tab === 'changes' && <MrChangesTab key={mrKey} detail={detail} files={files} loadingFiles={loadingFiles} refreshSeq={refreshSeq} />}
        {tab === 'checks' && (
          <MrChecksTab key={mrKey} detail={detail} checks={checks} diagnostic={diagnostic} analysis={analysis} capabilities={capabilities} loading={loadingChecks}
            onReload={() => { void loadChecks(detail, undefined, true); onRefresh(); }} />
        )}
        {tab === 'comments' && (
          <MrCommentsTab key={mrKey} detail={detail} threads={threads} loading={loadingThreads} capabilities={capabilities}
            onReload={() => { void loadThreads(detail, undefined, true); onRefresh(); }} />
        )}
      </div>

      <MrActionDialogs
        detail={detail} capabilities={capabilities} busy={busy}
        reviewOpen={reviewOpen} onReviewOpenChange={setReviewOpen} onSubmitRequestChanges={(body) => submitReview('request_changes', body)}
        mergeOpen={mergeOpen} onMergeOpenChange={setMergeOpen} onSubmitMerge={submitMerge}
        bypassOpen={bypassOpen} onBypassOpenChange={setBypassOpen} onSubmitBypass={submitBypass}
      />
    </div>
  );
}
