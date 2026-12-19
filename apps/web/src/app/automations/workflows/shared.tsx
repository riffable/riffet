import { useCallback, useEffect, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { WORKFLOW_BUDGET, type WorkflowAttempt, type WorkflowEvent, type WorkflowRun, type WorkflowStep, type WorkflowVerdict } from '@contracts';
import { IconRefreshCw } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Spinner, StatusDot } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { HttpError } from '@/lib/api';
import { useVisibleInterval } from '@/lib/use-visible-interval';
import { errorMessage } from '@/lib/utils';
import { useOptionalStores } from '../../state/stores';

/** Safety-net poll cadence while `/api/lists/stream` push events are active. */
export const WORKFLOW_PUSH_FALLBACK_MS = 30_000;
const PUSH_DEBOUNCE_MS = 120;

export const active = (run: WorkflowRun) => ['running', 'waiting', 'paused'].includes(run.status);
export const current = (run: WorkflowRun, step: WorkflowStep) => run.attempts.findLast(a => a.stepId === step.id && !a.supersededAt);
export const progress = (run: WorkflowRun) => {
  const done = run.plan.steps.filter(step => ['completed', 'skipped'].includes(current(run, step)?.status ?? ''));
  return `${done.length} / ${run.plan.steps.length}`;
};

export function useVerdicts(): Array<{ value: WorkflowVerdict; label: string }> {
  const { t } = useLingui();
  return [{ value: 'pass', label: t`通过` }, { value: 'fail', label: t`不通过` }, { value: 'unclear', label: t`无法判断` }];
}

export function Status({ status = 'pending' }: { status?: WorkflowAttempt['status'] | WorkflowRun['status'] | 'pending' }) {
  const { t } = useLingui();
  const labels = { running: t`运行中`, paused: t`已暂停`, waiting: t`等待中`, completed: t`已完成`, cancelled: t`已停止`, failed: t`失败`, skipped: t`已跳过`, pending: t`未开始` };
  const tone = status === 'failed' ? 'danger' : status === 'completed' ? 'success' : status === 'waiting' ? 'warning' : 'idle';
  return <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-fg-3">
    {status === 'running' ? <Spinner className="size-3" /> : <StatusDot tone={tone} />}
    {labels[status]}
  </span>;
}

/** One active read per mounted project or run. Push events trigger debounced reloads; polling is a slow fallback. */
export function useWorkflowRead<T>(
  read: (signal: AbortSignal) => Promise<T>,
  live?: (data: T) => boolean,
  matchEvent?: (event: WorkflowEvent) => boolean,
  streamObjectId?: string,
) {
  const { t } = useLingui();
  const lists = useOptionalStores()?.lists;
  const [data, setData] = useState<T>();
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const lastReadAt = useRef(0);
  const matchRef = useRef(matchEvent);
  matchRef.current = matchEvent;
  const reload = useCallback((replace = true) => {
    if (pending.current && !replace) return;
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    lastReadAt.current = Date.now();
    void read(request.signal).then(value => {
      if (!request.signal.aborted) { setData(value); setError(''); }
    }, cause => {
      if (!request.signal.aborted) setError(cause instanceof HttpError && cause.status === 404
        ? t`找不到协作，或服务器版本过旧` : errorMessage(cause, t`无法读取协作`));
    }).finally(() => { if (pending.current === request) pending.current = null; });
  }, [read, t]);
  useEffect(() => {
    reload();
    return () => pending.current?.abort();
  }, [reload]);
  useEffect(() => {
    if (!lists?.onWorkflowEvent) return;
    let timer: number | undefined;
    const unsubscribe = lists.onWorkflowEvent(event => {
      if (event && matchRef.current && !matchRef.current(event)) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => reload(true), PUSH_DEBOUNCE_MS);
    });
    return () => { window.clearTimeout(timer); unsubscribe(); };
  }, [lists, reload]);
  useVisibleInterval(() => {
    if (lists?.isStreamOpen(streamObjectId) && Date.now() - lastReadAt.current < WORKFLOW_PUSH_FALLBACK_MS) return;
    reload(false);
  }, WORKFLOW_BUDGET.pollMs, Boolean(data && live?.(data) && !error));
  const feedback = error
    ? <Notice tone="danger" action={<Button size="xs" variant="ghost" onClick={() => reload()}><IconRefreshCw />{t`重试`}</Button>}>{error}</Notice>
    : data ? null : <Spinner className="mx-auto my-6 size-4" />;
  return { data, feedback, reload };
}
