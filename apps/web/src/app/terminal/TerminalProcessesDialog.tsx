import { useEffect, useMemo, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { plural } from '@lingui/core/macro';
import type { TerminalInfo, TerminalProcessNode, TerminalProcessSummary, TerminalSignalName, TerminalSignalTarget } from '@contracts';
import { IconRefreshCw } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, EmptyState, Segmented, Spinner } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { Tip } from '@/components/ui/tooltip';
import { api, HttpError } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { toast } from '@/lib/toast';
import { useListWindow } from '@/lib/use-list-window';
import { errorMessage, formatBytes } from '@/lib/utils';

function processRows(processes: readonly TerminalProcessNode[]) {
  const children = new Map<number, TerminalProcessNode[]>();
  const byPid = new Set(processes.map(({ pid }) => pid));
  for (const process of processes) {
    const siblings = children.get(process.ppid);
    if (siblings) siblings.push(process);
    else children.set(process.ppid, [process]);
  }
  const ordered: Array<{ process: TerminalProcessNode; depth: number }> = [];
  const seen = new Set<number>();
  const walk = (root: TerminalProcessNode) => {
    const pending = [{ process: root, depth: 0 }];
    while (pending.length > 0) {
      const row = pending.pop()!;
      if (seen.has(row.process.pid)) continue;
      seen.add(row.process.pid);
      ordered.push(row);
      const descendants = children.get(row.process.pid) ?? [];
      for (let index = descendants.length - 1; index >= 0; index -= 1) {
        pending.push({ process: descendants[index]!, depth: row.depth + 1 });
      }
    }
  };
  for (const process of processes) if (!byPid.has(process.ppid)) walk(process);
  for (const process of processes) if (!seen.has(process.pid)) walk(process);
  return ordered;
}

const signalNames: TerminalSignalName[] = ['SIGINT', 'SIGTERM', 'SIGKILL'];
const rowKind = () => 'process';
const estimateRowHeight = () => 48;

export function TerminalProcessesDialog({ terminal, open, onOpenChange }: {
  terminal: TerminalInfo;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useLingui();
  const { id } = terminal;
  const [summary, setSummary] = useState<TerminalProcessSummary>();
  const [error, setError] = useState<unknown>();
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [target, setTarget] = useState<TerminalSignalTarget>('foreground');
  const [sending, setSending] = useState<TerminalSignalName>();
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const rows = useMemo(() => processRows(summary?.processes ?? []), [summary]);
  const windowed = useListWindow({ count: rows.length, kindOf: rowKind, estimate: estimateRowHeight, scroller, list });
  const requestScope = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) return;
    const request = new AbortController();
    requestScope.current = request;
    setError(undefined);
    setLoading(true);
    void api.getTerminalProcesses(id, request.signal).then((result) => {
      if (!request.signal.aborted) setSummary(result);
    }, (failure: unknown) => {
      if (!request.signal.aborted) setError(failure);
    }).finally(() => {
      if (!request.signal.aborted) setLoading(false);
    });
    return () => { request.abort(); requestScope.current = null; };
  }, [id, open, refresh]);

  const send = async (signal: TerminalSignalName) => {
    const scope = requestScope.current;
    if (!scope || sending) return;
    setSending(signal);
    try {
      if (signal === 'SIGKILL' && !await confirmDialog({
        title: t`强制结束进程？`,
        description: target === 'foreground'
          ? t`前台进程会立即退出，未保存的数据可能丢失。`
          : t`所有子进程会立即退出，未保存的数据可能丢失。`,
        confirmLabel: t`强制结束`,
        destructive: true,
      })) return;
      if (scope.signal.aborted) return;
      const result = await api.signalTerminal(id, { signal, target });
      if (result.signaled === 0 && result.failed === 0) toast.info(t`没有可发送信号的进程`);
      else if (result.failed) toast.error(plural(result.failed, { other: '未能向 # 个进程发送信号' }));
      setRefresh((value) => value + 1);
    } catch (failure) {
      toast.error(errorMessage(failure, t`无法发送进程信号`));
      setRefresh((value) => value + 1);
    } finally { setSending(undefined); }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="content" mobileFullscreen aria-describedby={undefined}>
        <DialogHeader>
          <div className="flex items-center gap-2">
            <DialogTitle>{t`进程与端口`}</DialogTitle>
            <Tip label={t`刷新进程`}>
              <Button variant="quiet" size="icon-sm" className="no-hover:size-11" aria-label={t`刷新进程`} busy={loading}
                onClick={() => setRefresh((value) => value + 1)}><IconRefreshCw /></Button>
            </Tip>
          </div>
        </DialogHeader>
        <DialogBody ref={scroller} className="flex flex-col gap-3">
          {error !== undefined && <Notice tone="warning">
            {error instanceof HttpError && error.status === 404 ? t`此服务器没有提供终端进程信息` : errorMessage(error, t`无法读取终端进程`)}
          </Notice>}
          {loading && !summary && <div className="flex justify-center py-6" role="status" aria-label={t`正在读取进程`}><Spinner /></div>}
          {summary && <>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-sm text-fg-2 tabular-nums">
              <span>{plural(summary.processCount, { other: '# 个进程' })}</span>
              <span>{t`常驻内存 ${formatBytes(summary.totalRssBytes)}`}</span>
              {summary.cgroupMemoryBytes !== undefined && <span>{t`控制组内存 ${formatBytes(summary.cgroupMemoryBytes)}`}</span>}
            </div>
            {!!summary.cgroupOomKills && <Notice tone="warning">{t`因内存不足终止进程 ${summary.cgroupOomKills} 次`}</Notice>}
            {summary.listeningPorts.length > 0 && (
              <ul aria-label={t`监听端口`} className="flex flex-wrap gap-2">
                {summary.listeningPorts.map(({ port, pid, processName }) => (
                  <li key={`${port}:${pid}`}><Badge><span className="font-mono">:{port}</span>{processName}</Badge></li>
                ))}
              </ul>
            )}
            {rows.length === 0
              ? <EmptyState title={summary.alive ? t`未读取到终端进程` : t`终端已退出`} />
              : <ul ref={list} aria-label={t`进程树`} style={{ paddingTop: windowed.padTop, paddingBottom: windowed.padBottom }}>
                  {rows.slice(windowed.from, windowed.to).map(({ process, depth }, index) => (
                    <li key={`${process.pid}:${process.start}`} ref={windowed.measure(windowed.from + index)}
                      className="flex h-12 items-center gap-2 border-b border-line pr-2 last:border-b-0"
                      style={{ paddingInlineStart: `calc(var(--spacing) * ${2 + Math.min(depth, 4) * 3})` }}>
                      <span className="shrink-0 font-mono text-xs text-fg-3">{process.pid}</span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-sm text-fg">{process.name}</span>
                          {process.isForeground && <Badge tone="accent">{t`前台`}</Badge>}
                        </div>
                        {process.command && <Tip label={process.command}><div className="truncate font-mono text-xs text-fg-3">{process.command}</div></Tip>}
                      </div>
                      <span className="shrink-0 text-xs tabular-nums text-fg-3">{formatBytes(process.rssBytes)}</span>
                    </li>
                  ))}
                </ul>}
          </>}
        </DialogBody>
        {summary?.alive && (
          <DialogFooter>
            <Segmented<TerminalSignalTarget> ariaLabel={t`信号目标`} value={target} onChange={setTarget}
              options={[{ value: 'foreground', label: t`前台进程` }, { value: 'tree', label: t`子进程树` }]} />
            {signalNames.map((signal) => (
              <Button key={signal} variant={signal === 'SIGKILL' ? 'danger' : 'secondary'} busy={sending === signal}
                disabled={sending !== signal && (loading || Boolean(sending) || error !== undefined)}
                onClick={() => void send(signal)}>{signal}</Button>
            ))}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
