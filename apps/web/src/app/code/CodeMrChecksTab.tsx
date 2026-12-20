import { useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  ChangeRequestCheck,
  ChangeRequestDetail,
  CodeAnalysisIssue,
  CodeHostingCapabilities,
  CodeHostingDiagnostic,
} from '@contracts';
import {
  IconCheck,
  IconChevronRight,
  IconCircleDashed,
  IconExternalLink,
  IconRefreshCw,
  IconX,
} from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, EmptyState, Spinner } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { toast } from '@/lib/toast';
import { cn, errorMessage } from '@/lib/utils';
import { safeHttpUrl } from './codeUtils';

function CheckStateGlyph({ state }: { state: ChangeRequestCheck['state'] }) {
  if (state === 'success') return <IconCheck className="size-3.5 shrink-0 text-success" />;
  if (state === 'failure') return <IconX className="size-3.5 shrink-0 text-danger" />;
  if (state === 'pending') return <Spinner className="size-3.5 shrink-0 text-warning" />;
  return <IconCircleDashed className="size-3.5 shrink-0 text-fg-4" />;
}

interface LogCacheEntry {
  loading: boolean;
  text?: string;
  truncated?: boolean;
  url?: string;
  error?: string;
}

export function MrChecksTab({
  detail,
  checks,
  diagnostic,
  analysis,
  capabilities,
  loading,
  onReload,
}: {
  detail: ChangeRequestDetail;
  checks: ChangeRequestCheck[];
  diagnostic: CodeHostingDiagnostic | null;
  analysis: CodeAnalysisIssue[];
  capabilities: CodeHostingCapabilities;
  loading: boolean;
  onReload: () => void;
}) {
  const { t } = useLingui();
  const [expandedLogKey, setExpandedLogKey] = useState<string>();
  const [logCache, setLogCache] = useState<Record<string, LogCacheEntry>>({});
  const [busyOp, setBusyOp] = useState<string>();

  const toggleLog = async (check: ChangeRequestCheck, key: string) => {
    if (expandedLogKey === key) { setExpandedLogKey(undefined); return; }
    setExpandedLogKey(key);
    const checkRunId = check.id ?? check.externalId;
    if (!checkRunId || logCache[key]?.text !== undefined || logCache[key]?.loading) return;
    setLogCache((prev) => ({ ...prev, [key]: { loading: true } }));
    try {
      const res = await api.codeHostingChangeRequestCheckLog({
        provider: detail.providerId,
        repo: detail.repoPath,
        checkRunId,
      });
      setLogCache((prev) => ({
        ...prev,
        [key]: { loading: false, text: res.text, truncated: res.truncated, url: res.url },
      }));
    } catch (error) {
      setLogCache((prev) => ({
        ...prev,
        [key]: { loading: false, error: errorMessage(error, t`读取日志失败`) },
      }));
    }
  };

  const operate = async (check: ChangeRequestCheck, opId: string, opLabel: string) => {
    const checkRunId = check.id ?? check.externalId;
    if (!checkRunId) return;
    const ok = await confirmDialog({
      title: t`执行检查操作？`,
      description: t`对「${check.name}」执行「${opLabel}」`,
      confirmLabel: opLabel,
    });
    if (!ok) return;
    const key = `${checkRunId}:${opId}`;
    setBusyOp(key);
    try {
      const res = await api.codeHostingOperateCheck({
        providerId: detail.providerId,
        repoPath: detail.repoPath,
        number: detail.number,
        checkRunId,
        operationId: opId,
        operationLabel: opLabel,
        checkName: check.name,
        confirmed: true,
      });
      toast.success(res.message || t`已提交操作`);
      onReload();
    } catch (error) {
      toast.error(errorMessage(error, t`操作未完成`));
    } finally {
      setBusyOp(undefined);
    }
  };

  const retryDiag = async (ref: string, title: string) => {
    const ok = await confirmDialog({
      title: t`重试阻塞项？`,
      description: t`重新触发「${title}」`,
      confirmLabel: t`重试`,
    });
    if (!ok) return;
    setBusyOp(`diag:${ref}`);
    try {
      const res = await api.codeHostingRetryDiagnostic({
        providerId: detail.providerId,
        repoPath: detail.repoPath,
        number: detail.number,
        ref,
        confirmed: true,
      });
      toast.success(res.message || t`已提交重试`);
      onReload();
    } catch (error) {
      toast.error(errorMessage(error, t`重试失败`));
    } finally {
      setBusyOp(undefined);
    }
  };

  if (loading && !checks.length && !diagnostic) {
    return <div className="flex h-40 items-center justify-center"><Spinner /></div>;
  }

  return (
    <div className="flex flex-col gap-4">
      {loading && (
        <div className="flex items-center gap-2 text-xs text-fg-3">
          <Spinner className="size-3" />
          <span><Trans>正在刷新检查…</Trans></span>
        </div>
      )}

      {diagnostic && (
        <Notice tone={diagnostic.status === 'blocked' ? 'danger' : diagnostic.status === 'ok' ? 'accent' : 'warning'}>
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-fg">{diagnostic.summary}</span>
              {safeHttpUrl(diagnostic.webUrl) && (
                <Tip label={t`打开诊断详情`}>
                  <Button variant="ghost" size="icon-xs" aria-label={t`打开诊断详情`} asChild>
                    <a href={safeHttpUrl(diagnostic.webUrl)} target="_blank" rel="noreferrer noopener">
                      <IconExternalLink />
                    </a>
                  </Button>
                </Tip>
              )}
            </div>
            {diagnostic.blockingItems.length > 0 && (
              <div className="flex flex-col gap-1.5">
                {diagnostic.blockingItems.map((item) => {
                  const safeItemUrl = safeHttpUrl(item.url);
                  return (
                  <div key={item.ref} className="flex flex-wrap items-center justify-between gap-2 rounded-control bg-bg/70 px-2.5 py-1.5 text-xs">
                    <div className="min-w-0 flex-1">
                      <span className="font-medium text-fg">{item.title}</span>
                      {item.reason && <span className="ml-2 text-fg-3">{item.reason}</span>}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {safeItemUrl && (
                        <Tip label={t`打开外部链接`}>
                          <Button variant="ghost" size="icon-xs" aria-label={t`打开外部链接`} asChild>
                            <a href={safeItemUrl} target="_blank" rel="noreferrer noopener">
                              <IconExternalLink />
                            </a>
                          </Button>
                        </Tip>
                      )}
                      {item.retryable && (
                        <Button variant="secondary" size="xs" busy={busyOp === `diag:${item.ref}`} onClick={() => void retryDiag(item.ref, item.title)}>
                          <IconRefreshCw />
                          <Trans>重试</Trans>
                        </Button>
                      )}
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </div>
        </Notice>
      )}

      {!checks.length ? (
        <EmptyState title={t`暂无检查项`} />
      ) : (
        <div className="flex flex-col divide-y divide-line rounded-card border border-line bg-bg">
          {checks.map((check, index) => {
            const key = check.id ?? check.externalId ?? `${check.name}:${index}`;
            const logState = logCache[key];
            const logOpen = expandedLogKey === key;
            const canLog = Boolean(capabilities.checkLogs && check.logAvailable && (check.id || check.externalId));
            const safeCheckUrl = safeHttpUrl(check.url);
            const safeLogUrl = safeHttpUrl(logState?.url);
            return (
              <div key={key} className="flex flex-col gap-2 px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <CheckStateGlyph state={check.state} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium text-fg">{check.name}</span>
                      {check.conclusion && (
                        <Badge tone={check.state === 'failure' ? 'danger' : check.state === 'success' ? 'success' : 'neutral'}>
                          {check.conclusion}
                        </Badge>
                      )}
                    </div>
                    {check.summary && <p className="mt-0.5 line-clamp-2 text-xs text-fg-3">{check.summary}</p>}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1">
                    {capabilities.checkOperations && check.operations?.map((op) => (
                      <Button
                        key={op.id}
                        variant="secondary"
                        size="xs"
                        busy={busyOp === `${check.id ?? check.externalId}:${op.id}`}
                        onClick={() => void operate(check, op.id, op.label)}
                      >
                        {op.label}
                      </Button>
                    ))}
                    {canLog && (
                      <Button variant="ghost" size="xs" busy={logOpen && logState?.loading} onClick={() => void toggleLog(check, key)}>
                        <IconChevronRight className={cn('size-3.5 transition-transform', logOpen && 'rotate-90')} />
                        <Trans>日志</Trans>
                      </Button>
                    )}
                    {safeCheckUrl && (
                      <Tip label={t`打开外部链接`}>
                        <Button variant="ghost" size="icon-xs" aria-label={t`打开外部链接`} asChild>
                          <a href={safeCheckUrl} target="_blank" rel="noreferrer noopener">
                            <IconExternalLink />
                          </a>
                        </Button>
                      </Tip>
                    )}
                  </div>
                </div>
                {logOpen && (
                  <div className="rounded-control border border-line bg-subtle p-2.5">
                    {logState?.loading ? (
                      <div className="flex h-16 items-center justify-center"><Spinner /></div>
                    ) : logState?.error ? (
                      <Notice tone="danger" role="alert">{logState.error}</Notice>
                    ) : (
                      <>
                        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all font-mono text-xs text-fg-2">
                          {logState?.text || t`（空日志）`}
                        </pre>
                        {logState?.truncated && (
                          <div className="mt-1.5 flex items-center justify-between text-2xs text-fg-4">
                            <span><Trans>日志已截断</Trans></span>
                            {safeLogUrl && (
                              <a href={safeLogUrl} target="_blank" rel="noreferrer noopener" className="text-accent hover:underline">
                                <Trans>查看完整日志</Trans>
                              </a>
                            )}
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {analysis.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="text-xs font-medium text-fg-3">
            <Trans>静态分析 ({analysis.length})</Trans>
          </div>
          <div className="flex flex-col divide-y divide-line rounded-card border border-line bg-bg">
            {analysis.map((issue) => (
              <div key={issue.id} className="flex items-start gap-2 px-3 py-2 text-xs">
                <Badge tone={issue.severity.toLowerCase().includes('err') || issue.severity.toLowerCase().includes('crit') ? 'danger' : 'warning'}>
                  {issue.severity}
                </Badge>
                <div className="min-w-0 flex-1">
                  <div className="text-fg">{issue.message}</div>
                  <div className="mt-0.5 flex flex-wrap gap-2 font-mono text-2xs text-fg-4">
                    {issue.rule && <span>{issue.rule}</span>}
                    {issue.path && <span>{issue.path}{issue.line ? `:${issue.line}` : ''}</span>}
                    <span>{issue.status}</span>
                  </div>
                </div>
                {safeHttpUrl(issue.webUrl) && (
                  <Tip label={t`打开外部链接`}>
                    <Button variant="ghost" size="icon-xs" aria-label={t`打开外部链接`} asChild>
                      <a href={safeHttpUrl(issue.webUrl)} target="_blank" rel="noreferrer noopener">
                        <IconExternalLink />
                      </a>
                    </Button>
                  </Tip>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
