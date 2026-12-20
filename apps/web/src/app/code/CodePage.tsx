import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  CODE_HOSTING_BUDGET, type ChangeRequestDetail, type ChangeRequestScope, type ChangeRequestSummary,
  type CodeHostingAccount, type CodeHostingProviderInfo, type CodeIssueDetail, type CodeIssueSummary,
  type CodeRepoSummary, type CodeSnippetSummary,
} from '@contracts';
import {
  IconFileCode2, IconFolderCode, IconGitMerge, IconGitPullRequest,
  IconListTodo, IconRefreshCw, IconSearch, IconX,
} from '@/components/icons';
import { PageHeader } from '@/app/PageScaffold';
import { Button } from '@/components/ui/button';
import { EmptyState, Select, Spinner, StatusDot } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { useVisibleInterval } from '@/lib/use-visible-interval';
import { cn, errorMessage } from '@/lib/utils';
import {
  clearCodeCache, crListCacheKey, getCachedIssuesList, getCachedMrDetail, getCachedReposList,
  getCachedSnippetsList, invalidateMrCaches, loadCodeSnapshot, mrDetailCacheKey, saveCodeSnapshot,
  setCachedIssuesList, setCachedMrDetail, setCachedReposList, setCachedSnippetsList,
} from './codeCache';
import { CodeIssuePane, CodeSearchPane, CodeSnippetPane } from './CodeExtrasPanes';
import { CodeListColumn, type CodeSection } from './CodeListColumn';
import { CodeMrDetail } from './CodeMrDetail';
import { CodeRepoBrowser } from './CodeRepoBrowser';
import { CodeRepoDirectory } from './CodeRepoDirectory';
import { resolveTitle } from './codeUtils';

export interface CodePageProps {
  title?: string; sidebarCollapsed?: boolean; onClose?: () => void;
  onOpenSidebar?: () => void; onExpandSidebar?: () => void; onOpenPlugins?: () => void;
}

const MR_SCOPES: ChangeRequestScope[] = ['your_turn', 'mine', 'incoming_review', 'recently_merged'];

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable;
}

export function CodePage({ title, sidebarCollapsed, onClose, onOpenSidebar, onExpandSidebar, onOpenPlugins }: CodePageProps) {
  const { t, i18n } = useLingui();
  const initialSnap = useMemo(() => loadCodeSnapshot(), []);
  const initialProviderId = initialSnap?.activeProviderId
    ?? initialSnap?.accounts.find((a) => a.status === 'ready')?.providerId
    ?? initialSnap?.providers[0]?.id ?? '';

  const [providers, setProviders] = useState<CodeHostingProviderInfo[]>(() => initialSnap?.providers ?? []);
  const [accounts, setAccounts] = useState<CodeHostingAccount[]>(() => initialSnap?.accounts ?? []);
  const [providerId, setProviderId] = useState(initialProviderId);
  const [loadingState, setLoadingState] = useState(() => !(initialSnap && initialSnap.providers.length > 0));
  const [refreshingState, setRefreshingState] = useState(false);
  const [loadError, setLoadError] = useState<string>();
  const [section, setSection] = useState<CodeSection>({ kind: 'mrs', scope: 'your_turn' });
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [loadingList, setLoadingList] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string>();
  const [mrListCollapsed, setMrListCollapsed] = useState(false);

  const [mrs, setMrs] = useState<ChangeRequestSummary[]>([]);
  const [mrNextToken, setMrNextToken] = useState<string>();
  const [mrHasMore, setMrHasMore] = useState(false);
  const [selectedMrKey, setSelectedMrKey] = useState<string>();
  const [activeMr, setActiveMr] = useState<ChangeRequestDetail>();
  const [loadingMr, setLoadingMr] = useState(false);
  const [loadingMrDetail, setLoadingMrDetail] = useState(false);
  const [mrError, setMrError] = useState<string>();

  const [repos, setRepos] = useState<CodeRepoSummary[]>([]);
  const [selectedRepo, setSelectedRepo] = useState<string>();
  const [repoTarget, setRepoTarget] = useState<{ path: string; line?: number }>();
  const [issues, setIssues] = useState<CodeIssueSummary[]>([]);
  const [selectedIssue, setSelectedIssue] = useState<CodeIssueSummary>();
  const [activeIssue, setActiveIssue] = useState<CodeIssueDetail>();
  const [loadingIssue, setLoadingIssue] = useState(false);
  const [snippets, setSnippets] = useState<CodeSnippetSummary[]>([]);
  const [selectedSnippetId, setSelectedSnippetId] = useState<string>();

  const listGenRef = useRef(0);
  const detailGenRef = useRef(0);
  const issueGenRef = useRef(0); const providerIdRef = useRef(providerId); providerIdRef.current = providerId;
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const trimmed = queryInput.trim();
    if (trimmed === query) return;
    const timer = window.setTimeout(() => setQuery(trimmed), 280);
    return () => window.clearTimeout(timer);
  }, [query, queryInput]);

  const debouncing = section.kind !== 'search' && queryInput.trim() !== query;
  const activeProvider = useMemo(() => providers.find((p) => p.id === providerId) ?? providers[0], [providers, providerId]);
  const activeAccount = useMemo(
    () => accounts.find((a) => a.providerId === activeProvider?.id && a.status === 'ready') ?? accounts.find((a) => a.providerId === activeProvider?.id),
    [accounts, activeProvider?.id],
  );
  const capabilities = activeAccount?.capabilities ?? activeProvider?.capabilities ?? {};

  const scopeLabel = useCallback((scope: ChangeRequestScope) => (
    scope === 'your_turn' ? t`待我处理`
      : scope === 'mine' ? t`我发起的`
        : scope === 'incoming_review' ? t`待我评审`
          : scope === 'recently_merged' ? t`近期合入` : t`合并请求`
  ), [t]);

  const listTitle = section.kind === 'mrs' ? scopeLabel(section.scope)
    : section.kind === 'repos' ? t`仓库` : section.kind === 'search' ? t`搜代码` : section.kind === 'issues' ? 'Issues' : t`代码片段`;

  const switchSection = useCallback((next: CodeSection) => {
    setSection(next);
    if (next.kind === 'repos') { setSelectedRepo(undefined); setRepoTarget(undefined); }
    else if (next.kind === 'mrs') { setSelectedMrKey(undefined); setActiveMr(undefined); }
  }, []);

  const loadState = useCallback(async (refresh = false, signal?: AbortSignal) => {
    setLoadError(undefined);
    if (refresh) setRefreshingState(true);
    try {
      const state = await api.codeHostingState(refresh, signal);
      if (signal?.aborted) return;
      setProviders(state.providers); setAccounts(state.accounts);
      const cur = providerIdRef.current;
      const resolved = cur && state.providers.some((p) => p.id === cur) ? cur
        : (state.accounts.find((a) => a.status === 'ready')?.providerId ?? state.providers[0]?.id ?? '');
      setProviderId(resolved);
      if (!state.providers.length) clearCodeCache();
      else saveCodeSnapshot((prev) => ({ ...prev, providers: state.providers, accounts: state.accounts, activeProviderId: resolved || prev.activeProviderId }));
    } catch (err) {
      if (!signal?.aborted && (err as Error).name !== 'AbortError') {
        if ((err as { status?: number }).status === 401) clearCodeCache();
        setProviders((prev) => { if (!prev.length) setLoadError(errorMessage(err, t`无法读取代码托管状态`)); return prev; });
      }
    } finally {
      if (!signal?.aborted) { setLoadingState(false); setRefreshingState(false); }
    }
  }, [t]);

  useEffect(() => {
    const controller = new AbortController();
    void loadState(false, controller.signal);
    return () => controller.abort();
  }, [loadState]);

  const loadList = useCallback(async (opts: { append?: boolean; token?: string; silent?: boolean; signal?: AbortSignal } = {}) => {
    if (!activeProvider || activeAccount?.status !== 'ready' || section.kind === 'search') return;
    const gen = ++listGenRef.current;
    if (opts.append) setLoadingMore(true);
    else if (opts.silent) setRefreshing(true);
    else setLoadingList(true);
    setListError(undefined);
    try {
      if (section.kind === 'mrs') {
        const res = await api.codeHostingChangeRequests({
          provider: activeProvider.id, scope: section.scope, ...(query ? { q: query } : {}),
          limit: CODE_HOSTING_BUDGET.pageDefault, ...(opts.append && opts.token ? { pageToken: opts.token } : {}),
        }, opts.signal);
        if (opts.signal?.aborted || gen !== listGenRef.current) return;
        setMrs((cur) => opts.append ? [...cur, ...res.items.filter((m) => !cur.some((x) => x.id === m.id))] : res.items);
        setMrNextToken(res.nextPageToken); setMrHasMore(res.hasMore);
        if (!opts.append) {
          const key = crListCacheKey(activeProvider.id, section.scope, query);
          saveCodeSnapshot((prev) => ({ ...prev, lists: { ...prev.lists, [key]: { items: res.items, nextPageToken: res.nextPageToken, hasMore: res.hasMore, updatedAt: Date.now() } } }));
        }
      } else if (section.kind === 'repos') {
        const res = await api.codeHostingRepos({ provider: activeProvider.id, ...(query ? { q: query } : {}), limit: CODE_HOSTING_BUDGET.pageDefault }, opts.signal);
        if (opts.signal?.aborted || gen !== listGenRef.current) return;
        setRepos(res.repos); setCachedReposList(`${activeProvider.id}|${query}`, res.repos);
      } else if (section.kind === 'issues') {
        const res = await api.codeHostingIssues({ provider: activeProvider.id, ...(query ? { q: query } : {}), limit: CODE_HOSTING_BUDGET.pageDefault }, opts.signal);
        if (opts.signal?.aborted || gen !== listGenRef.current) return;
        setIssues(res.issues); setCachedIssuesList(`${activeProvider.id}|${query}`, res.issues);
      } else if (section.kind === 'snippets') {
        const res = await api.codeHostingSnippets({ provider: activeProvider.id, ...(query ? { q: query } : {}), limit: CODE_HOSTING_BUDGET.pageDefault }, opts.signal);
        if (opts.signal?.aborted || gen !== listGenRef.current) return;
        setSnippets(res.snippets); setCachedSnippetsList(`${activeProvider.id}|${query}`, res.snippets);
      }
    } catch (err) {
      if (!opts.signal?.aborted && gen === listGenRef.current && (err as Error).name !== 'AbortError') setListError(errorMessage(err, t`加载列表失败`));
    } finally {
      if (!opts.signal?.aborted && gen === listGenRef.current) { setLoadingList(false); setRefreshing(false); setLoadingMore(false); }
    }
  }, [activeAccount?.status, activeProvider, query, section, t]);

  useEffect(() => {
    if (!activeProvider || activeAccount?.status !== 'ready' || section.kind === 'search') return;
    const controller = new AbortController();
    let hasCached = false;
    if (section.kind === 'mrs') {
      const cached = loadCodeSnapshot()?.lists[crListCacheKey(activeProvider.id, section.scope, query)];
      hasCached = Boolean(cached);
      if (cached) { setMrs(cached.items); setMrNextToken(cached.nextPageToken); setMrHasMore(cached.hasMore); }
      else { setMrs([]); setMrNextToken(undefined); setMrHasMore(false); }
    } else if (section.kind === 'repos') {
      const cached = getCachedReposList(`${activeProvider.id}|${query}`); hasCached = Boolean(cached); setRepos(cached ?? []);
    } else if (section.kind === 'issues') {
      const cached = getCachedIssuesList(`${activeProvider.id}|${query}`); hasCached = Boolean(cached); setIssues(cached ?? []);
    } else if (section.kind === 'snippets') {
      const cached = getCachedSnippetsList(`${activeProvider.id}|${query}`); hasCached = Boolean(cached); setSnippets(cached ?? []);
    }
    void loadList({ signal: controller.signal, silent: hasCached });
    return () => controller.abort();
  }, [activeAccount?.status, activeProvider, loadList, query, section]);

  useVisibleInterval(() => {
    if (activeAccount?.status === 'ready' && section.kind === 'mrs') void loadList({ silent: true });
  }, CODE_HOSTING_BUDGET.pollIntervalMs, activeAccount?.status === 'ready' && section.kind === 'mrs');

  const openMr = useCallback(async (summary: ChangeRequestSummary, force = false) => {
    const key = mrDetailCacheKey(summary.providerId, summary.repoPath, summary.number);
    setSelectedMrKey(key); setMrError(undefined);
    if (force) invalidateMrCaches(key);
    const cached = force ? undefined : getCachedMrDetail(key);
    setActiveMr(cached ?? { ...summary, checks: [] });
    setLoadingMr(false); setLoadingMrDetail(true);
    const gen = ++detailGenRef.current;
    try {
      const res = await api.codeHostingChangeRequest({ provider: summary.providerId, repo: summary.repoPath, selector: String(summary.number) });
      if (gen !== detailGenRef.current) return;
      if (res.changeRequest) { setActiveMr(res.changeRequest); setCachedMrDetail(key, res.changeRequest); }
      else if (!cached) setMrError(t`未找到合并请求`);
    } catch (err) {
      if (gen === detailGenRef.current && !cached) setMrError(errorMessage(err, t`无法读取合并请求详情`));
    } finally {
      if (gen === detailGenRef.current) { setLoadingMr(false); setLoadingMrDetail(false); }
    }
  }, [t]);

  const openIssue = useCallback(async (summary: CodeIssueSummary) => {
    setSelectedIssue(summary); setActiveIssue(undefined); setLoadingIssue(true);
    const gen = ++issueGenRef.current;
    try {
      const res = await api.codeHostingIssue({ provider: summary.providerId, repo: summary.repoPath, number: summary.number });
      if (gen === issueGenRef.current) setActiveIssue(res.issue);
    } catch {
      if (gen === issueGenRef.current) setActiveIssue(undefined);
    } finally {
      if (gen === issueGenRef.current) setLoadingIssue(false);
    }
  }, []);

  const refreshActiveMr = useCallback(() => {
    if (activeMr) void openMr(activeMr, true);
    void loadList({ silent: true });
  }, [activeMr, loadList, openMr]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || document.querySelector('[role="dialog"]')) return;
      if (isEditable(event.target)) return;
      if (event.key === '/' && searchInputRef.current) { event.preventDefault(); searchInputRef.current.focus(); }
      else if (event.key === 'Escape') {
        if (section.kind === 'repos' && selectedRepo) { setSelectedRepo(undefined); setRepoTarget(undefined); }
        else if (section.kind === 'mrs' && selectedMrKey) { setSelectedMrKey(undefined); setActiveMr(undefined); }
        else if (section.kind === 'issues' && selectedIssue) { setSelectedIssue(undefined); setActiveIssue(undefined); }
        else if (section.kind === 'snippets' && selectedSnippetId) setSelectedSnippetId(undefined);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [section.kind, selectedIssue, selectedMrKey, selectedRepo, selectedSnippetId]);

  const pageTitle = title || (providers.length === 1 ? resolveTitle(providers[0]?.title, i18n.locale) : '') || t`代码`;
  const headerSpinning = refreshing || loadingList || refreshingState;
  const header = (
    <PageHeader
      title={pageTitle} sidebarCollapsed={Boolean(sidebarCollapsed)}
      onOpenSidebar={onOpenSidebar ?? (() => {})} onExpandSidebar={onExpandSidebar ?? (() => {})}
      actions={
        <div className="flex items-center gap-1">
          {activeAccount?.status === 'ready' && section.kind !== 'search' && (
            <Tip label={t`刷新`}>
              <Button variant="ghost" size="icon-sm" aria-label={t`刷新`} onClick={() => { void loadState(true); void loadList({ silent: true }); }}>
                {/* motion-loop: background code hosting refresh indicator */}
                <IconRefreshCw className={cn('size-4', headerSpinning && 'motion-safe:animate-spin')} />
              </Button>
            </Tip>
          )}
          {onOpenPlugins && <Button variant="ghost" size="sm" onClick={onOpenPlugins}><Trans>管理插件</Trans></Button>}
          {onClose && <Tip label={t`关闭`}><Button variant="ghost" size="icon-sm" aria-label={t`关闭`} onClick={onClose}><IconX className="size-4" /></Button></Tip>}
        </div>
      }
    />
  );

  if (loadingState) return <div className="flex h-full min-h-0 flex-col bg-bg">{header}<div className="flex flex-1 items-center justify-center"><Spinner /></div></div>;
  if (loadError) return <div className="flex h-full min-h-0 flex-col bg-bg">{header}<div className="p-6"><Notice tone="danger" role="alert">{loadError}</Notice></div></div>;
  if (!providers.length) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-bg">{header}
        <div className="flex flex-1 items-center justify-center p-6">
          <EmptyState title={t`尚未启用代码托管插件`} description={t`在插件中心启用代码托管提供商插件后即可在此查看 MR、仓库与流水线。`}>
            {onOpenPlugins && <Button variant="primary" onClick={onOpenPlugins}><Trans>打开插件中心</Trans></Button>}
          </EmptyState>
        </div>
      </div>
    );
  }
  if (!activeAccount || activeAccount.status !== 'ready') {
    const loginCmd = activeAccount?.hints?.loginCommand ?? activeProvider?.hints?.loginCommand;
    return (
      <div className="flex h-full min-h-0 flex-col bg-bg">{header}
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-6">
          <Notice tone="warning">
            <div className="flex flex-col gap-2">
              <div className="font-medium text-fg">{activeAccount?.displayName || activeAccount?.username || resolveTitle(activeProvider?.title, i18n.locale)}</div>
              <div className="text-sm text-fg-2">{activeAccount?.statusMessage ?? t`请先完成登录授权。`}</div>
              {loginCmd && <code className="rounded-control bg-subtle px-2 py-1 font-mono text-xs text-fg">{loginCmd}</code>}
            </div>
          </Notice>
          <div className="flex gap-2">
            <Button variant="primary" onClick={() => void loadState(true)}><Trans>重新检查</Trans></Button>
            {onOpenPlugins && <Button variant="secondary" onClick={onOpenPlugins}><Trans>前往插件设置</Trans></Button>}
          </div>
        </div>
      </div>
    );
  }

  const secondaryItems = [
    capabilities.repositories !== false ? { kind: 'repos' as const, label: t`仓库`, Icon: IconFolderCode } : null,
    capabilities.codeSearch ? { kind: 'search' as const, label: t`搜代码`, Icon: IconSearch } : null,
    capabilities.issues ? { kind: 'issues' as const, label: 'Issues', Icon: IconListTodo } : null,
    capabilities.snippets ? { kind: 'snippets' as const, label: t`代码片段`, Icon: IconFileCode2 } : null,
  ].filter((x): x is NonNullable<typeof x> => x !== null);

  const handleProviderChange = (val: string) => {
    providerIdRef.current = val;
    const np = providers.find((p) => p.id === val);
    const na = accounts.find((a) => a.providerId === val && a.status === 'ready') ?? accounts.find((a) => a.providerId === val);
    const nc = na?.capabilities ?? np?.capabilities ?? {};
    const ok = section.kind === 'mrs' || (section.kind === 'repos' ? nc.repositories !== false : section.kind === 'search' ? nc.codeSearch : section.kind === 'issues' ? nc.issues : nc.snippets);
    setProviderId(val); setQueryInput(''); setQuery(''); setListError(undefined);
    if (!ok) setSection({ kind: 'mrs', scope: 'your_turn' });
    setSelectedMrKey(undefined); setActiveMr(undefined); setSelectedRepo(undefined); setRepoTarget(undefined);
    setSelectedIssue(undefined); setActiveIssue(undefined); setSelectedSnippetId(undefined);
    saveCodeSnapshot((prev) => ({ ...prev, activeProviderId: val }));
  };
  const showListColumn = section.kind !== 'search' && section.kind !== 'repos' && !(section.kind === 'mrs' && mrListCollapsed);
  const showingDetailMobile = Boolean(
    (section.kind === 'mrs' && selectedMrKey) || section.kind === 'repos' || section.kind === 'search'
    || (section.kind === 'issues' && selectedIssue) || (section.kind === 'snippets' && selectedSnippetId),
  );
  const navCls = (active: boolean) => cn(
    'flex h-8 w-full items-center gap-2 rounded-control px-2.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus',
    active ? 'bg-active font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg',
  );
  const pillCls = (active: boolean) => cn(
    'inline-flex h-7 shrink-0 items-center gap-1 rounded-control px-2.5 text-xs transition-colors',
    active ? 'bg-active font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg',
  );
  const providerOptions = providers.map((p) => ({ value: p.id, label: resolveTitle(p.title, i18n.locale) || p.id }));

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-bg">
      {header}
      <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-t border-line bg-sidebar px-3 py-1.5 md:hidden">
        {providers.length > 1 && <Select label={t`代码平台`} value={providerId} onChange={handleProviderChange} className="w-28 shrink-0" options={providerOptions} />}
        {MR_SCOPES.map((scope) => (
          <button key={scope} type="button" onClick={() => switchSection({ kind: 'mrs', scope })} className={pillCls(section.kind === 'mrs' && section.scope === scope)}>{scopeLabel(scope)}</button>
        ))}
        {secondaryItems.map((item) => (
          <button key={item.kind} type="button" onClick={() => switchSection({ kind: item.kind })} className={pillCls(section.kind === item.kind)}>{item.label}</button>
        ))}
      </div>

      <div className="flex min-h-0 flex-1 overflow-hidden border-t border-line">
        <aside className="hidden w-52 shrink-0 flex-col gap-3 overflow-y-auto border-r border-line bg-sidebar p-3 md:flex">
          {providers.length > 1 && <Select label={t`代码平台`} value={providerId} onChange={handleProviderChange} options={providerOptions} />}
          <div className="flex flex-col gap-0.5">
            <div className="px-2.5 pb-1 text-2xs font-medium text-fg-4"><Trans>合并请求</Trans></div>
            {MR_SCOPES.map((scope) => {
              const active = section.kind === 'mrs' && section.scope === scope;
              const Icon = scope === 'recently_merged' ? IconGitMerge : IconGitPullRequest;
              return (
                <button key={scope} type="button" onClick={() => switchSection({ kind: 'mrs', scope })} className={navCls(active)}>
                  <Icon className={cn('size-4 shrink-0', active ? 'text-fg' : 'text-fg-3')} /><span className="truncate">{scopeLabel(scope)}</span>
                </button>
              );
            })}
          </div>
          <div className="flex flex-col gap-0.5">
            <div className="px-2.5 pb-1 text-2xs font-medium text-fg-4"><Trans>代码库</Trans></div>
            {secondaryItems.map(({ kind, label, Icon }) => (
              <button key={kind} type="button" onClick={() => switchSection({ kind })} className={navCls(section.kind === kind)}>
                <Icon className={cn('size-4 shrink-0', section.kind === kind ? 'text-fg' : 'text-fg-3')} /><span className="truncate">{label}</span>
              </button>
            ))}
          </div>
          <div className="mt-auto flex items-center gap-2 px-2 pt-3 text-xs text-fg-4">
            <StatusDot tone="success" />
            <span className="min-w-0 truncate">{activeAccount.displayName || activeAccount.username}</span>
          </div>
        </aside>

        {showListColumn && (
          <CodeListColumn
            section={section} listTitle={listTitle} queryInput={queryInput} onQueryInputChange={setQueryInput}
            onQuerySubmit={setQuery} onRefresh={() => void loadList({ silent: true })} loadingList={loadingList}
            refreshing={refreshing} debouncing={debouncing} loadingMore={loadingMore} listError={listError}
            onRetry={() => void loadList()} searchInputRef={searchInputRef} mrs={mrs} mrHasMore={mrHasMore}
            mrNextToken={mrNextToken} selectedMrKey={selectedMrKey} onSelectMr={(mr) => void openMr(mr)}
            onLoadMoreMrs={(token) => void loadList({ append: true, token })} issues={issues}
            selectedIssueId={selectedIssue?.id} onSelectIssue={(i) => void openIssue(i)}
            snippets={snippets} selectedSnippetId={selectedSnippetId} onSelectSnippet={setSelectedSnippetId}
            hiddenMobile={showingDetailMobile}
          />
        )}

        <main className={cn('flex min-h-0 min-w-0 flex-1 flex-col bg-bg', !showingDetailMobile && 'max-md:hidden')}>
          {section.kind === 'search' ? (
            <CodeSearchPane providerId={activeProvider!.id} onOpenRepoFile={(repoPath, path, line) => { setSection({ kind: 'repos' }); setSelectedRepo(repoPath); setRepoTarget({ path, line }); }} />
          ) : section.kind === 'repos' ? (
            selectedRepo ? (
              <CodeRepoBrowser providerId={activeProvider!.id} repoPath={selectedRepo} repoSummary={repos.find((r) => r.path === selectedRepo)}
                initialFile={repoTarget?.path} initialLine={repoTarget?.line} capabilities={capabilities}
                onBack={() => { setSelectedRepo(undefined); setRepoTarget(undefined); }} />
            ) : (
              <CodeRepoDirectory repos={repos} loading={loadingList} refreshing={refreshing} error={listError}
                queryInput={queryInput} onQueryInputChange={setQueryInput} onQuerySubmit={setQuery}
                onRefresh={() => void loadList({ silent: true })} onRetry={() => void loadList()}
                onSelectRepo={(path) => { setSelectedRepo(path); setRepoTarget(undefined); }} />
            )
          ) : section.kind === 'issues' ? (
            <CodeIssuePane providerId={activeProvider!.id} issue={activeIssue} loading={loadingIssue}
              onBack={() => { setSelectedIssue(undefined); setActiveIssue(undefined); }}
              onCreated={(created) => { void loadList({ silent: true }); void openIssue(created); }}
              onReload={() => { if (selectedIssue) void openIssue(selectedIssue); }} />
          ) : section.kind === 'snippets' ? (
            <CodeSnippetPane providerId={activeProvider!.id} snippetId={selectedSnippetId} onBack={() => setSelectedSnippetId(undefined)} />
          ) : selectedMrKey ? (
            <CodeMrDetail detail={activeMr} capabilities={capabilities} loading={loadingMr} loadingDetail={loadingMrDetail}
              error={mrError} listCollapsed={mrListCollapsed} onToggleList={() => setMrListCollapsed((v) => !v)}
              onBack={() => { setSelectedMrKey(undefined); setActiveMr(undefined); }} onRefresh={refreshActiveMr} />
          ) : (
            <div className="flex flex-1 items-center justify-center"><EmptyState title={t`选择一个合并请求查看详情`} /></div>
          )}
        </main>
      </div>
    </div>
  );
}
