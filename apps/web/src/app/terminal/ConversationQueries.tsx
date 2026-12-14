import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { LoadedExtensions, Session } from '@contracts';
import { Button } from '@/components/ui/button';
import { EmptyState, Spinner } from '@/components/ui/controls';
import { CopyButton } from '@/components/ui/copy-button';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { SearchField } from '@/components/ui/search-field';
import { Tip } from '@/components/ui/tooltip';
import { apiFor, HttpError } from '@/lib/api';
import { sessionBackend } from '@/lib/backends';
import { serverOfObject } from '@/lib/server-routing';
import { useListWindow } from '@/lib/use-list-window';
import { errorMessage } from '@/lib/utils';
import { ContextUsageDetails } from '../session/ComposerPickers';
import type { ContextUsage, SlashCommand } from '../session/model';
import type { useSlashCatalog } from '../session/useSlashCatalog';
import { formatFetchedLabel, ProviderUsage } from '../settings/ProviderUsage';

interface QueryProps {
  session: Session;
  menu: SlashCommand[];
  slash: ReturnType<typeof useSlashCatalog>;
  usage?: ContextUsage;
  compression?: Pick<ComponentProps<typeof ContextUsageDetails>, 'onCompact' | 'compacting' | 'compactDisabled'>;
  close: () => void;
}

function Context({ usage, compression, close }: QueryProps) {
  const { t } = useLingui();
  return <DialogBody className="pb-5">
    {usage ? <ContextUsageDetails usage={usage} {...compression} onCompacted={close} />
      : <EmptyState title={t`暂无上下文用量`} />}
  </DialogBody>;
}

function Usage({ session, close }: QueryProps) {
  const profileId = session.backendProfileId ?? session.nativeRuntime?.profileId;
  return <DialogBody>
    <ProviderUsage target={{ backendId: sessionBackend(session), serverId: serverOfObject(session.id), profileId, sessionId: profileId ? undefined : session.id }} onOpenDetails={close} />
  </DialogBody>;
}

interface Entry { name: string; detail?: string; meta?: string; copy?: string }
const rowHeight = (kind: string) => kind === 'detail' ? 48 : 36;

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
  return <>
    {note && <div className="px-5 pb-2 text-xs text-fg-3">{note}</div>}
    {error && <div role="alert" className="flex items-center justify-between gap-2 px-5 pb-3">
      <span className="break-words text-sm text-danger">{error}</span>
      <Button variant="secondary" size="xs" onClick={retry}><Trans>重试</Trans></Button>
    </div>}
    {pending && <div role="status" className="flex justify-center pb-4"><Spinner /></div>}
    {entries.length > 0 && <div className="px-5 pb-2">
      <SearchField value={query} onChange={value => { setQuery(value); scroller.current?.scrollTo(0, 0); }}
        placeholder={t`搜索`} aria-label={t`搜索`} />
    </div>}
    <DialogBody ref={scroller} className="pb-4">
      {!visible.length && !pending && !error && <EmptyState title={entries.length ? t`没有匹配项` : empty} />}
      <ul ref={list} style={{ paddingTop: rows.padTop, paddingBottom: rows.padBottom }}>
        {visible.slice(rows.from, rows.to).map(({ name, detail, meta, copy }, offset) => (
          <li key={name} ref={rows.measure(rows.from + offset)} className="flex items-center gap-3 py-1.5">
            <div className="min-w-0 flex-1">
              <Tip label={name}><div className="truncate text-sm font-medium">{name}</div></Tip>
              {detail && <Tip label={detail}><div className="truncate text-xs text-fg-3">{detail}</div></Tip>}
            </div>
            {meta && <Tip label={meta}><span className="max-w-1/3 truncate text-xs tabular-nums text-fg-3">{meta}</span></Tip>}
            {copy && <CopyButton text={copy} label={t`复制 ${copy}`} />}
          </li>
        ))}
      </ul>
    </DialogBody>
  </>;
}

function SlashDirectory({ menu, slash, session, skills }: QueryProps & { skills: boolean }) {
  const { t } = useLingui();
  const entries = useMemo(() => menu.filter(item => (item.kind === 'skill') === skills)
    .map(item => ({ name: `/${item.name}`, copy: `/${item.name}`, detail: item.description,
      meta: skills && session.extensionsOff?.includes(`skill:${item.name}`) ? t`已停用` : item.hint })), [menu, skills, session.extensionsOff, t]);
  return <Directory entries={entries} empty={skills ? t`当前会话没有可用技能` : t`没有可用命令`}
    error={slash.failed ? t`命令目录未完整加载` : undefined} pending={!slash.catalog && !slash.failed} retry={slash.retry} />;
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
  // The dialog is keyed by the session and profile. Live status never enters the project-level tools cache.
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
  return <Directory entries={entries} empty={t`没有 MCP 服务`} pending={!result && !error} error={error}
    retry={() => { setFailure(undefined); setAttempt(n => n + 1); }}
    note={result && <>{result.runtimeMcp ? t`当前会话` : t`启动配置`} · {formatFetchedLabel(result.checkedAt)}</>} />;
}

const views = {
  context: Context,
  usage: Usage,
  mcp: Mcp,
  skills: (props: QueryProps) => <SlashDirectory {...props} skills />,
  help: (props: QueryProps) => <SlashDirectory {...props} skills={false} />,
};
export type QueryName = keyof typeof views;

export function ConversationQueryDialog({ name, runNative, ...props }: QueryProps & {
  name: QueryName;
  runNative?: () => Promise<boolean>;
}) {
  const View = views[name];
  const [sending, setSending] = useState(false);
  const command = `/${name}`;
  const run = async () => {
    if (!runNative || sending) return;
    setSending(true);
    try { if (await runNative()) props.close(); }
    finally { setSending(false); }
  };
  return <Dialog open onOpenChange={open => { if (!open) props.close(); }}>
    <DialogContent size="form" mobileSheet aria-describedby={undefined}>
      <DialogHeader><DialogTitle>{props.menu.find(item => item.name === name)?.description ?? command}</DialogTitle></DialogHeader>
      <View {...props} />
      {runNative && <DialogFooter><Button variant="secondary" busy={sending} onClick={() => void run()}>
        <Trans>运行原生命令 {command}</Trans>
      </Button></DialogFooter>}
    </DialogContent>
  </Dialog>;
}
