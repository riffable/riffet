import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { LoadedExtensions, NativeContextCommandResult, Session } from '@contracts';
import { IconActivity, IconCompress, IconGauge, IconInfo, IconTerminal, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { EmptyState, Spinner } from '@/components/ui/controls';
import { CopyButton } from '@/components/ui/copy-button';
import { SearchField } from '@/components/ui/search-field';
import { Tip } from '@/components/ui/tooltip';
import { apiFor, HttpError } from '@/lib/api';
import { sessionBackend } from '@/lib/backends';
import { displayModelLabel } from '@/lib/models';
import { serverOfObject } from '@/lib/server-routing';
import { useListWindow } from '@/lib/use-list-window';
import { errorMessage } from '@/lib/utils';
import { ContextUsageGrid } from '../session/CommandResults';
import { compactTokens, ContextUsageDetails } from '../session/ComposerPickers';
import type { ContextUsage, SlashCommand } from '../session/model';
import type { useSlashCatalog } from '../session/useSlashCatalog';
import { formatFetchedLabel, ProviderUsage } from '../settings/ProviderUsage';

interface QueryProps {
  session: Session;
  menu: SlashCommand[];
  slash: ReturnType<typeof useSlashCatalog>;
  usage?: ContextUsage;
  compression?: Pick<ComponentProps<typeof ContextUsageDetails>, 'onCompact' | 'compacting' | 'compactDisabled'>;
  backendLabel?: string;
  cwd?: string;
  close: () => void;
}

function toContextCommandReport(usage: ContextUsage, model?: string): NativeContextCommandResult {
  const usedParts = (usage.breakdown ?? []).filter((item) => item.tokens > 0);
  const freeTokens = Math.max(0, usage.size - usage.used);
  const percent = Number(((usage.used / Math.max(1, usage.size)) * 100).toFixed(1));
  return {
    ...(model ? { model } : {}),
    used: usage.used,
    size: usage.size,
    percent,
    ...(usage.breakdownEstimated ? { estimated: true } : {}),
    ...(usage.limitKind === 'compaction' ? { autoCompact: { tokens: usage.size } } : {}),
    categories: [
      ...usedParts.map((item) => ({
        id: item.id,
        label: item.label,
        tokens: item.tokens,
        role: 'used' as const,
      })),
      ...(freeTokens > 0 ? [{ id: 'free_space', label: 'Free space', tokens: freeTokens, role: 'free' as const }] : []),
    ],
  };
}

function Context({ session, usage, compression, close }: QueryProps) {
  const { t } = useLingui();
  const [submitting, setSubmitting] = useState(false);
  if (!usage) return <EmptyState title={t`暂无上下文用量`} />;
  const hasBreakdown = (usage.breakdown?.filter((item) => item.tokens > 0).length ?? 0) > 0;
  if (!hasBreakdown) return <ContextUsageDetails usage={usage} {...compression} onCompacted={close} />;
  const report = toContextCommandReport(usage, session.model);
  const compactBusy = Boolean(compression?.compacting || submitting);
  const compactBlocked = Boolean(compression?.compactDisabled || usage.used <= 0);
  const handleCompact = async () => {
    if (!compression?.onCompact || compactBusy || compactBlocked) return;
    setSubmitting(true);
    try {
      const ok = await compression.onCompact();
      if (ok) close();
    } finally {
      setSubmitting(false);
    }
  };
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs tabular-nums text-fg-3">
        {session.model && <span className="font-medium text-fg-2">{displayModelLabel(session.model)}</span>}
        <span>
          {compactTokens(usage.used)} / {compactTokens(usage.size)} tokens ({report.percent}%)
        </span>
      </div>
      <ContextUsageGrid report={report} />
      {usage.limitKind === 'compaction' && (
        <div className="border-t border-line pt-2 text-fg-3">
          <Trans>自动压缩阈值：{compactTokens(usage.size)} tokens</Trans>
        </div>
      )}
      {compression?.onCompact && (
        <div className="border-t border-line pt-2">
          <Button
            size="xs"
            variant="ghost"
            busy={compactBusy}
            disabled={!compactBusy && compactBlocked}
            onClick={() => void handleCompact()}
          >
            <IconCompress className="size-3.5 text-fg-3" />
            <Trans>压缩上下文</Trans>
          </Button>
        </div>
      )}
    </div>
  );
}

function Usage({ session, close }: QueryProps) {
  const profileId = session.backendProfileId ?? session.nativeRuntime?.profileId;
  return (
    <ProviderUsage
      target={{ backendId: sessionBackend(session), serverId: serverOfObject(session.id), profileId, sessionId: profileId ? undefined : session.id }}
      onOpenDetails={close}
    />
  );
}

function Status({ session, backendLabel, usage, cwd }: QueryProps) {
  const { t } = useLingui();
  const model = session.model ? displayModelLabel(session.model) : undefined;
  const rows: Array<{ label: string; value: string; mono?: boolean; copy?: string }> = [
    ...(backendLabel ? [{ label: t`Agent`, value: backendLabel }] : []),
    ...(model ? [{ label: t`模型`, value: model }] : []),
    ...(session.mode ? [{ label: t`模式`, value: session.mode }] : []),
    ...(session.approval ? [{ label: t`权限`, value: session.approval }] : []),
    ...(cwd ? [{ label: t`工作目录`, value: cwd, mono: true, copy: cwd }] : []),
    { label: t`会话 ID`, value: session.nativeSessionId ?? session.id, mono: true, copy: session.nativeSessionId ?? session.id },
  ];
  return (
    <div className="flex flex-col gap-3">
      <dl className="flex flex-col gap-1.5 text-xs">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center gap-3">
            <dt className="w-20 shrink-0 text-fg-3">{row.label}</dt>
            <dd className={`min-w-0 flex-1 truncate text-fg-2 ${row.mono ? 'font-mono' : ''}`}>
              <Tip label={row.value}><span>{row.value}</span></Tip>
            </dd>
            {row.copy && <CopyButton text={row.copy} label={t`复制 ${row.label}`} />}
          </div>
        ))}
      </dl>
      {usage && (
        <div className="border-t border-line pt-2.5">
          <ContextUsageDetails usage={usage} />
        </div>
      )}
    </div>
  );
}

interface Entry { name: string; detail?: string; meta?: string; copy?: string }
const rowHeight = (kind: string) => kind === 'detail' ? 44 : 34;

function Directory({ entries, empty, pending, error, retry, note }: {
  entries: Entry[]; empty: string; pending?: boolean; error?: string; retry: () => void; note?: ReactNode;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const visible = useMemo(() => {
    const term = query.trim().toLowerCase();
    return term ? entries.filter(row => [row.name, row.detail, row.meta].some(text => text?.toLowerCase().includes(term))) : entries;
  }, [entries, query]);
  const rowKind = useCallback((index: number) => visible[index]?.detail ? 'detail' : 'entry', [visible]);
  const rows = useListWindow({ count: visible.length, kindOf: rowKind, estimate: rowHeight, scroller, list });
  return (
    <div className="flex flex-col gap-2">
      {note && <div className="text-2xs text-fg-3">{note}</div>}
      {error && (
        <div role="alert" className="flex items-center justify-between gap-2">
          <span className="break-words text-xs text-danger">{error}</span>
          <Button variant="secondary" size="xs" onClick={retry}><Trans>重试</Trans></Button>
        </div>
      )}
      {pending && <div role="status" className="flex justify-center py-3"><Spinner /></div>}
      {entries.length > 0 && (
        <SearchField
          value={query}
          onChange={value => { setQuery(value); scroller.current?.scrollTo(0, 0); }}
          placeholder={t`搜索`}
          aria-label={t`搜索`}
        />
      )}
      <div ref={scroller} className="max-h-72 overflow-y-auto">
        {!visible.length && !pending && !error && <EmptyState title={entries.length ? t`没有匹配项` : empty} />}
        <ul ref={list} style={{ paddingTop: rows.padTop, paddingBottom: rows.padBottom }}>
          {visible.slice(rows.from, rows.to).map(({ name, detail, meta, copy }, offset) => (
            <li key={name} ref={rows.measure(rows.from + offset)} className="flex items-center gap-3 py-1">
              <div className="min-w-0 flex-1">
                <Tip label={name}><div className="truncate font-mono text-xs font-medium text-fg">{name}</div></Tip>
                {detail && <Tip label={detail}><div className="truncate text-2xs text-fg-3">{detail}</div></Tip>}
              </div>
              {meta && <Tip label={meta}><span className="max-w-1/3 truncate text-2xs tabular-nums text-fg-3">{meta}</span></Tip>}
              {copy && <CopyButton text={copy} label={t`复制 ${copy}`} />}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function SlashDirectory({ menu, slash, session, skills }: QueryProps & { skills: boolean }) {
  const { t } = useLingui();
  const entries = useMemo(() => menu.filter(item => (item.kind === 'skill') === skills)
    .map(item => ({ name: `/${item.name}`, copy: `/${item.name}`, detail: item.description,
      meta: skills && session.extensionsOff?.includes(`skill:${item.name}`) ? t`已停用` : item.hint })), [menu, skills, session.extensionsOff, t]);
  return (
    <Directory
      entries={entries}
      empty={skills ? t`当前会话没有可用技能` : t`没有可用命令`}
      error={slash.failed ? t`命令目录未完整加载` : undefined}
      pending={!slash.catalog && !slash.failed}
      retry={slash.retry}
    />
  );
}

function Mcp({ session }: QueryProps) {
  const { t } = useLingui();
  const [result, setResult] = useState<LoadedExtensions>();
  const [failure, setFailure] = useState<unknown>();
  const error = failure instanceof HttpError && failure.code === 'MCP_QUERY_UNAVAILABLE'
    ? t`暂时无法读取当前会话的 MCP 状态` : failure === undefined ? undefined : errorMessage(failure);
  const [attempt, setAttempt] = useState(0);
  const backendId = sessionBackend(session);
  const serverId = serverOfObject(session.id);
  // The card is keyed by the session and profile. Live status never enters the project-level tools cache.
  useEffect(() => {
    const controller = new AbortController();
    apiFor(serverId).loadedExtensions(backendId, session.backendProfileId, { sessionId: session.id }, controller.signal)
      .then(data => { if (!controller.signal.aborted) setResult(data); })
      .catch(reason => { if (!controller.signal.aborted) setFailure(reason ?? null); });
    return () => controller.abort();
  }, [serverId, backendId, session.id, session.backendProfileId, attempt]);
  const entries = useMemo(() => {
    const states = { loaded: t`已连接`, error: t`连接异常`, pending: t`待连接`, unknown: t`状态未知` };
    const toolsLabel = (count?: number) => count == null ? undefined : t`${count} 个工具`;
    return result?.runtimeMcp?.map(item => ({
      name: item.name, meta: toolsLabel(item.tools), detail: item.enabled === false ? t`已停用` : states[item.state],
    })) ?? result?.mcp.map(item => ({
      name: item.name, meta: toolsLabel(item.tools), detail: session.extensionsOff?.includes(`mcp:${item.name}`) ? t`已停用` : undefined,
    })) ?? [];
  }, [result, session.extensionsOff, t]);
  return (
    <Directory
      entries={entries}
      empty={t`没有 MCP 服务`}
      pending={!result && !error}
      error={error}
      retry={() => { setFailure(undefined); setAttempt(n => n + 1); }}
      note={result && <>{result.runtimeMcp ? t`当前会话` : t`启动配置`} · {formatFetchedLabel(result.checkedAt)}</>}
    />
  );
}

const views = {
  context: Context,
  usage: Usage,
  mcp: Mcp,
  skills: (props: QueryProps) => <SlashDirectory {...props} skills />,
  help: (props: QueryProps) => <SlashDirectory {...props} skills={false} />,
  status: Status,
};
export type QueryName = keyof typeof views;

function QueryIcon({ name }: { name: QueryName }) {
  if (name === 'context') return <IconGauge className="size-3.5 shrink-0 text-fg-3" />;
  if (name === 'usage') return <IconActivity className="size-3.5 shrink-0 text-fg-3" />;
  if (name === 'status') return <IconInfo className="size-3.5 shrink-0 text-fg-3" />;
  return <IconTerminal className="size-3.5 shrink-0 text-fg-3" />;
}

/** Inline non-blocking command card rendered inside the conversation transcript. */
export function ConversationQueryCard({ name, runNative, ...props }: QueryProps & {
  name: QueryName;
  runNative?: () => Promise<boolean>;
}) {
  const { t } = useLingui();
  const View = views[name];
  const [sending, setSending] = useState(false);
  const command = `/${name}`;
  const title = props.menu.find(item => item.name === name)?.description ?? command;
  const run = async () => {
    if (!runNative || sending) return;
    setSending(true);
    try { if (await runNative()) props.close(); }
    finally { setSending(false); }
  };
  return (
    <section
      aria-label={title}
      className="my-2 flex min-w-0 flex-col gap-3 rounded-card border border-line bg-subtle/50 px-4 py-3.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <QueryIcon name={name} />
          <span className="truncate text-sm font-medium text-fg">{title}</span>
          <span className="font-mono text-2xs text-fg-3">{command}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {runNative && (
            <Button size="xs" variant="quiet" busy={sending} onClick={() => void run()}>
              <Trans>在终端运行 {command}</Trans>
            </Button>
          )}
          <Button size="icon-xs" variant="quiet" aria-label={t`关闭`} onClick={props.close}>
            <IconX />
          </Button>
        </div>
      </div>
      <View {...props} />
    </section>
  );
}
