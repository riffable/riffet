import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  CodeBranch,
  CodeCommitSummary,
  CodeFileContent,
  CodeHostingCapabilities,
  CodePipeline,
  CodePipelineRun,
  CodeRepoDetail,
  CodeRepoSummary,
  CodeTreeEntry,
  FilePreview,
} from '@contracts';
import { IconArrowLeft, IconExternalLink, IconFile, IconFolder, IconGitCommitHorizontal, IconPlay, IconRefreshCw } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Badge, EmptyState, Segmented, Spinner, UnderlineTabs } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { SearchField } from '@/components/ui/search-field';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { confirmDialog } from '@/lib/dialogs';
import { toast } from '@/lib/toast';
import { cn, errorMessage } from '@/lib/utils';
import { CodeView, type CodeTarget } from '../panels/CodeView';
import { Markdown } from '../session/Markdown';
import { formatFileSize, formatShortTime, joinRepoPath, safeHttpUrl } from './codeUtils';
import { RepoBranchPicker } from './RepoBranchPicker';

type RepoTab = 'files' | 'commits' | 'pipelines';

const parentDirOf = (filePath: string) => {
  const clean = filePath.replace(/^\/+/, '');
  const idx = clean.lastIndexOf('/');
  return idx < 0 ? '' : clean.slice(0, idx);
};
const isAbortError = (err: unknown) => (err as { name?: string } | null)?.name === 'AbortError';
const runTone = (status: string) => (/success|pass/i.test(status) ? 'success' : /fail|error/i.test(status) ? 'danger' : /run|pend/i.test(status) ? 'warning' : 'neutral');

function ExternalLinkBtn({ href, label }: { href: string; label: string }) {
  const safeHref = safeHttpUrl(href);
  if (!safeHref) return null;
  return (
    <Tip label={label}>
      <Button variant="ghost" size="icon-xs" aria-label={label} asChild>
        <a href={safeHref} target="_blank" rel="noreferrer noopener"><IconExternalLink /></a>
      </Button>
    </Tip>
  );
}

export function CodeRepoBrowser({
  providerId, repoPath, repoSummary, initialFile, initialLine, capabilities, onBack,
}: {
  providerId: string; repoPath: string; repoSummary?: CodeRepoSummary; initialFile?: string; initialLine?: number; capabilities: CodeHostingCapabilities; onBack?: () => void;
}) {
  const { t } = useLingui();
  const repoKey = `${providerId}\0${repoPath}`;
  const [tab, setTab] = useState<RepoTab>('files');
  const [repo, setRepo] = useState<CodeRepoDetail | undefined>(repoSummary);
  const [branches, setBranches] = useState<CodeBranch[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(true);
  const [revisionState, setRevisionState] = useState<{ key: string; value: string }>(() => ({ key: repoKey, value: repoSummary?.defaultBranch ?? '' }));
  const revision = revisionState.key === repoKey ? revisionState.value : (repoSummary?.defaultBranch ?? '');
  const setRevision = useCallback((next: string | ((cur: string) => string)) => {
    setRevisionState((prev) => ({ key: repoKey, value: typeof next === 'function' ? next(prev.key === repoKey ? prev.value : (repoSummaryRef.current?.defaultBranch ?? '')) : next }));
  }, [repoKey]);

  const [currentPath, setCurrentPath] = useState(() => (initialFile ? parentDirOf(initialFile) : ''));
  const [treeFilter, setTreeFilter] = useState('');
  const [entries, setEntries] = useState<CodeTreeEntry[]>([]);
  const [treeNextToken, setTreeNextToken] = useState<string>();
  const [treeHasMore, setTreeHasMore] = useState(false);
  const [loadingTree, setLoadingTree] = useState(false);
  const [loadingMoreTree, setLoadingMoreTree] = useState(false);
  const [file, setFile] = useState<CodeFileContent>();
  const [loadingFilePath, setLoadingFilePath] = useState<string>();
  const [codeTarget, setCodeTarget] = useState<CodeTarget>();
  const [mdMode, setMdMode] = useState<'preview' | 'source'>('preview');
  const [commits, setCommits] = useState<CodeCommitSummary[]>([]);
  const [loadingCommits, setLoadingCommits] = useState(false);
  const [pipelines, setPipelines] = useState<CodePipeline[]>([]);
  const [runs, setRuns] = useState<CodePipelineRun[]>([]);
  const [loadingPipelines, setLoadingPipelines] = useState(false);
  const [refreshingPipelines, setRefreshingPipelines] = useState(false);
  const [loading, setLoading] = useState(!repoSummary);
  const [error, setError] = useState<string>();
  const [busyPipe, setBusyPipe] = useState<string>();

  const repoSummaryRef = useRef(repoSummary); repoSummaryRef.current = repoSummary;
  const fileAbortRef = useRef<AbortController | null>(null);
  const targetTokenRef = useRef(0);
  const revisionStateRef = useRef(revisionState); revisionStateRef.current = revisionState;

  useEffect(() => () => { fileAbortRef.current?.abort(); }, []);

  useEffect(() => {
    const controller = new AbortController();
    const summary = repoSummaryRef.current;
    fileAbortRef.current?.abort();
    setRepo(summary); setBranches([]); setLoadingBranches(true); setLoading(!summary); setError(undefined);
    setTab('files'); setCurrentPath(initialFile ? parentDirOf(initialFile) : ''); setTreeFilter('');
    setEntries([]); setTreeNextToken(undefined); setTreeHasMore(false);
    setFile(undefined); setLoadingFilePath(undefined); setCodeTarget(undefined);
    setCommits([]); setPipelines([]); setRuns([]);
    setRevisionState({ key: repoKey, value: summary?.defaultBranch ?? '' });

    api.codeHostingRepo({ provider: providerId, repo: repoPath }, controller.signal)
      .then((res) => { if (!controller.signal.aborted) { setRepo(res.repo); setRevision((cur) => cur || res.repo.defaultBranch || 'HEAD'); } })
      .catch((err) => { if (!controller.signal.aborted && !isAbortError(err) && !summary) setError(errorMessage(err, t`无法读取仓库信息`)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    api.codeHostingRepoBranches({ provider: providerId, repo: repoPath, limit: 50 }, controller.signal)
      .then((res) => { if (!controller.signal.aborted) { setBranches(res.branches); setRevision((cur) => cur || res.branches.find((b) => b.isDefault)?.name || res.branches[0]?.name || 'HEAD'); } })
      .catch(() => undefined)
      .finally(() => { if (!controller.signal.aborted) setLoadingBranches(false); });
    return () => controller.abort();
  }, [providerId, repoKey, repoPath, setRevision, t]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!initialFile) return;
    fileAbortRef.current?.abort();
    const controller = new AbortController();
    fileAbortRef.current = controller;
    const reqRevision = revisionStateRef.current.key === repoKey ? revisionStateRef.current.value : repoSummaryRef.current?.defaultBranch;
    setTab('files'); setCurrentPath(parentDirOf(initialFile)); setLoadingFilePath(initialFile);
    api.codeHostingRepoFile({ provider: providerId, repo: repoPath, path: initialFile, revision: reqRevision || undefined }, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setFile(res.file);
        setMdMode(/\.mdx?$/i.test(res.file.path) && !initialLine ? 'preview' : 'source');
        setCodeTarget(initialLine ? { line: initialLine, token: ++targetTokenRef.current } : undefined);
      })
      .catch((err) => { if (!controller.signal.aborted && !isAbortError(err)) toast.error(errorMessage(err, t`无法读取文件`)); })
      .finally(() => { if (!controller.signal.aborted) setLoadingFilePath(undefined); });
    return () => controller.abort();
  }, [providerId, repoKey, repoPath, initialFile, initialLine, t]);

  const loadTree = useCallback(async (opts: { append?: boolean; token?: string; signal?: AbortSignal } = {}) => {
    if (tab !== 'files' || file) return;
    if (opts.append) setLoadingMoreTree(true); else setLoadingTree(true);
    try {
      const res = await api.codeHostingRepoTree({
        provider: providerId, repo: repoPath, path: currentPath || undefined,
        revision: revision || undefined, limit: 100, ...(opts.append && opts.token ? { pageToken: opts.token } : {}),
      }, opts.signal);
      if (opts.signal?.aborted) return;
      setEntries((cur) => (opts.append ? [...cur, ...res.entries.filter((e) => !cur.some((x) => x.path === e.path))] : res.entries));
      setTreeNextToken(res.nextPageToken);
      setTreeHasMore(res.hasMore);
    } catch (err) {
      if (!opts.signal?.aborted && !isAbortError(err)) toast.error(errorMessage(err, t`无法读取目录`));
    } finally {
      if (!opts.signal?.aborted) { if (opts.append) setLoadingMoreTree(false); else setLoadingTree(false); }
    }
  }, [currentPath, file, providerId, repoPath, revision, tab, t]);

  useEffect(() => {
    if (tab !== 'files' || file) return;
    const controller = new AbortController();
    void loadTree({ signal: controller.signal });
    return () => controller.abort();
  }, [loadTree, tab, file]);

  const loadCommits = useCallback(async (signal?: AbortSignal) => {
    setLoadingCommits(true);
    try {
      const res = await api.codeHostingRepoCommits({ provider: providerId, repo: repoPath, revision: revision || undefined, limit: 30 }, signal);
      if (!signal?.aborted) setCommits(res.commits);
    } catch (err) {
      if (!signal?.aborted && !isAbortError(err)) toast.error(errorMessage(err, t`无法读取提交历史`));
    } finally {
      if (!signal?.aborted) setLoadingCommits(false);
    }
  }, [providerId, repoPath, revision, t]);

  const loadPipelines = useCallback(async (opts: { refresh?: boolean; signal?: AbortSignal } = {}) => {
    if (opts.refresh) setRefreshingPipelines(true); else setLoadingPipelines(true);
    try {
      const [pRes, rRes] = await Promise.all([
        api.codeHostingRepoPipelines({ provider: providerId, repo: repoPath, branch: revision || undefined }, opts.signal),
        api.codeHostingRepoPipelineRuns({ provider: providerId, repo: repoPath, branch: revision || undefined, limit: 20 }, opts.signal),
      ]);
      if (!opts.signal?.aborted) { setPipelines(pRes.pipelines); setRuns(rRes.runs); }
    } catch (err) {
      if (!opts.signal?.aborted && !isAbortError(err)) toast.error(errorMessage(err, t`无法读取流水线`));
    } finally {
      if (!opts.signal?.aborted) { if (opts.refresh) setRefreshingPipelines(false); else setLoadingPipelines(false); }
    }
  }, [providerId, repoPath, revision, t]);

  useEffect(() => {
    const controller = new AbortController();
    if (tab === 'commits') void loadCommits(controller.signal);
    if (tab === 'pipelines' && capabilities.pipelines) void loadPipelines({ signal: controller.signal });
    return () => controller.abort();
  }, [tab, revision, capabilities.pipelines, loadCommits, loadPipelines]);

  const resetFileState = () => {
    fileAbortRef.current?.abort();
    setLoadingFilePath(undefined);
    setFile(undefined);
    setCodeTarget(undefined);
  };

  const navigateDirectory = (nextPath: string) => { resetFileState(); setTreeFilter(''); setCurrentPath(nextPath); };

  const openEntry = async (entry: CodeTreeEntry) => {
    if (entry.type === 'dir') { navigateDirectory(entry.path || joinRepoPath(currentPath, entry.name)); return; }
    fileAbortRef.current?.abort();
    const controller = new AbortController();
    fileAbortRef.current = controller;
    setLoadingFilePath(entry.path);
    try {
      const res = await api.codeHostingRepoFile({ provider: providerId, repo: repoPath, path: entry.path, revision: revision || undefined }, controller.signal);
      if (controller.signal.aborted) return;
      setFile(res.file);
      setCodeTarget(undefined);
      setMdMode(/\.mdx?$/i.test(entry.path) ? 'preview' : 'source');
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err)) toast.error(errorMessage(err, t`无法读取文件`));
    } finally {
      if (!controller.signal.aborted) setLoadingFilePath(undefined);
    }
  };

  const handleBranchChange = (val: string) => {
    if (val === revision) return;
    resetFileState(); setRevision(val); setTreeFilter('');
    setEntries([]); setTreeNextToken(undefined); setTreeHasMore(false);
    setCommits([]); setPipelines([]); setRuns([]);
  };

  const triggerPipeline = async (pipeline: CodePipeline) => {
    const branch = revision || repo?.defaultBranch || 'main';
    if (!(await confirmDialog({ title: t`触发此流水线？`, description: `${pipeline.name} @ ${branch}`, confirmLabel: t`运行流水线` }))) return;
    setBusyPipe(pipeline.name);
    try {
      await api.codeHostingTriggerPipeline({ providerId, repoPath, branch, pipeline: pipeline.name, confirmed: true });
      toast.success(t`已触发流水线`);
      void loadPipelines({ refresh: true });
    } catch (err) { toast.error(errorMessage(err, t`触发流水线失败`)); } finally { setBusyPipe(undefined); }
  };

  const visibleEntries = useMemo(() => {
    const q = treeFilter.trim().toLowerCase();
    return q ? entries.filter((e) => e.name.toLowerCase().includes(q) || e.path.toLowerCase().includes(q)) : entries;
  }, [entries, treeFilter]);

  const filePreview = useMemo<FilePreview | undefined>(() => (
    !file || file.binary || file.text === undefined ? undefined : {
      path: file.path, content: file.text, hash: `${file.revision}:${file.path}`,
      size: file.size ?? file.text.length, binary: Boolean(file.binary), truncated: Boolean(file.truncated),
    }
  ), [file]);

  const openExternalLabel = t`在浏览器中打开`;
  if (loading && !repo) return <div className="flex flex-1 items-center justify-center"><Spinner /></div>;
  if (error || !repo) {
    return (
      <div className="flex flex-col gap-3 p-6">
        {onBack && <div><Button variant="ghost" size="sm" onClick={onBack} className="-ml-2 text-fg-2"><IconArrowLeft className="size-4" /><Trans>仓库列表</Trans></Button></div>}
        <Notice tone="danger" role="alert">{error || t`未找到仓库`}</Notice>
      </div>
    );
  }

  const breadcrumbs = currentPath ? currentPath.split('/').filter(Boolean) : [];
  const isMarkdown = Boolean(file && /\.mdx?$/i.test(file.path) && !file.binary && file.text !== undefined);
  const showingCodeSource = Boolean(tab === 'files' && file && !file.binary && (!isMarkdown || mdMode === 'source'));

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-bg">
      <div className="flex shrink-0 flex-col gap-2 border-b border-line px-4 py-3">
        <div className="flex items-start gap-2">
          {onBack && (
            <Button variant="ghost" size="sm" onClick={onBack} className="-ml-2 shrink-0 text-fg-2">
              <IconArrowLeft className="size-4" /><Trans>仓库列表</Trans>
            </Button>
          )}
          <div className="min-w-0 flex-1 pt-0.5">
            <Tip label={repo.path}><h2 className="truncate font-mono text-base font-semibold text-fg">{repo.path}</h2></Tip>
            {repo.description && <p className="mt-0.5 line-clamp-2 text-xs text-fg-3">{repo.description}</p>}
          </div>
          {repo.webUrl && <ExternalLinkBtn href={repo.webUrl} label={openExternalLabel} />}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <RepoBranchPicker providerId={providerId} repoPath={repoPath} value={revision || repo.defaultBranch || 'HEAD'} branches={branches} loadingBranches={loadingBranches} onChange={handleBranchChange} />
          {repo.language && <Badge>{repo.language}</Badge>}
        </div>
      </div>

      <div className="h-9 shrink-0 border-b border-line px-4">
        <UnderlineTabs
          value={tab}
          onChange={setTab}
          ariaLabel={t`仓库浏览`}
          options={[
            { value: 'files', label: t`文件` },
            { value: 'commits', label: t`提交` },
            ...(capabilities.pipelines ? [{ value: 'pipelines' as const, label: t`流水线` }] : []),
          ]}
        />
      </div>

      <div className={cn('min-h-0 flex-1 px-4 py-3', showingCodeSource ? 'flex flex-col overflow-hidden' : 'overflow-y-auto')}>
        {tab === 'files' && (
          <div className={cn('flex flex-col gap-2.5', showingCodeSource && 'min-h-0 flex-1 overflow-hidden')}>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1 text-xs text-fg-3">
                <button type="button" onClick={() => navigateDirectory('')} className="font-mono hover:text-fg">{repo.name}</button>
                {breadcrumbs.map((segment, idx) => {
                  const targetPath = breadcrumbs.slice(0, idx + 1).join('/');
                  return <span key={targetPath} className="inline-flex items-center gap-1"><span>/</span><button type="button" onClick={() => navigateDirectory(targetPath)} className="font-mono hover:text-fg">{segment}</button></span>;
                })}
                {file && <span className="inline-flex items-center gap-1 text-fg"><span>/</span><span className="font-mono font-medium">{file.path.split('/').pop()}</span></span>}
                {loadingTree && entries.length > 0 && <Spinner className="ml-1 size-3.5" />}
              </div>
              {!file && entries.length > 0 && (
                <div className="w-52"><SearchField value={treeFilter} onChange={setTreeFilter} aria-label={t`筛选文件`} placeholder={t`筛选当前目录…`} /></div>
              )}
            </div>

            {!file && (loadingTree || loadingFilePath) && !entries.length ? (
              <div className="flex h-36 items-center justify-center"><Spinner /></div>
            ) : file ? (
              <div className={cn('overflow-hidden rounded-card border border-line bg-bg', showingCodeSource && 'flex min-h-0 flex-1 flex-col')}>
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-subtle px-3 py-1.5 text-xs">
                  <div className="flex min-w-0 items-center gap-2">
                    <Tip label={file.path}><span className="truncate font-mono text-fg-2">{file.path}</span></Tip>
                    {file.size !== undefined && <span className="shrink-0 text-fg-4">{formatFileSize(file.size)}</span>}
                    {file.truncated && <Badge tone="warning"><Trans>已截断</Trans></Badge>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {isMarkdown && <Segmented size="xs" value={mdMode} onChange={setMdMode} ariaLabel={t`预览模式`} options={[{ value: 'preview', label: t`预览` }, { value: 'source', label: t`源码` }]} />}
                    {file.text !== undefined && <CopyButton text={file.text} label={t`复制`} />}
                    {file.webUrl && <ExternalLinkBtn href={file.webUrl} label={openExternalLabel} />}
                    <Button variant="ghost" size="xs" onClick={resetFileState}><Trans>返回目录</Trans></Button>
                  </div>
                </div>
                {file.binary ? <EmptyState title={t`二进制文件`} /> : isMarkdown && mdMode === 'preview' ? (
                  <div className="p-4 text-sm"><Markdown text={file.text ?? ''} /></div>
                ) : filePreview ? (
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden"><CodeView preview={filePreview} caret folding target={codeTarget} /></div>
                ) : null}
              </div>
            ) : visibleEntries.length === 0 ? (
              <EmptyState title={treeFilter.trim() ? t`没有匹配的文件` : t`目录为空`} />
            ) : (
              <>
                <div className={cn('divide-y divide-line overflow-hidden rounded-card border border-line bg-bg transition-opacity', loadingTree && 'opacity-60')}>
                  {visibleEntries.map((entry) => (
                    <button
                      key={entry.path} type="button" onClick={() => void openEntry(entry)}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
                    >
                      {entry.type === 'dir' ? <IconFolder className="size-4 shrink-0 text-fg-3" /> : <IconFile className="size-4 shrink-0 text-fg-4" />}
                      <span className="min-w-0 flex-1 truncate font-mono text-fg">{entry.name}</span>
                      {loadingFilePath === entry.path ? <Spinner className="size-3.5 shrink-0" /> : entry.size !== undefined && entry.type === 'file' ? <span className="shrink-0 tabular-nums text-fg-4">{formatFileSize(entry.size)}</span> : null}
                    </button>
                  ))}
                </div>
                {treeHasMore && treeNextToken && (
                  <div className="flex justify-center pt-1">
                    <Button variant="secondary" size="xs" busy={loadingMoreTree} onClick={() => void loadTree({ append: true, token: treeNextToken })}><Trans>加载更多</Trans></Button>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {tab === 'commits' && (loadingCommits && !commits.length ? (
          <div className="flex h-36 items-center justify-center"><Spinner /></div>
        ) : commits.length === 0 ? <EmptyState title={t`暂无提交`} /> : (
          <div className="divide-y divide-line overflow-hidden rounded-card border border-line bg-bg">
            {commits.map((commit) => (
              <div key={commit.hash} className="flex items-start gap-2.5 px-3 py-2.5 text-xs">
                <IconGitCommitHorizontal className="mt-0.5 size-4 shrink-0 text-fg-4" />
                <div className="min-w-0 flex-1">
                  <Tip label={commit.title}><div className="truncate font-medium text-fg">{commit.title}</div></Tip>
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 text-fg-3">
                    <span className="font-mono text-2xs">{commit.shortHash || commit.hash.slice(0, 8)}</span>
                    {commit.author && <span>{commit.author}</span>}
                    {commit.date && <span className="text-fg-4">{formatShortTime(commit.date)}</span>}
                  </div>
                </div>
                {commit.webUrl && <ExternalLinkBtn href={commit.webUrl} label={openExternalLabel} />}
              </div>
            ))}
          </div>
        ))}

        {tab === 'pipelines' && (loadingPipelines && !pipelines.length && !runs.length ? (
          <div className="flex h-36 items-center justify-center"><Spinner /></div>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-fg-3"><Trans>流水线</Trans></span>
              <Button variant="ghost" size="xs" busy={refreshingPipelines} onClick={() => void loadPipelines({ refresh: true })}><IconRefreshCw /><Trans>刷新</Trans></Button>
            </div>
            {pipelines.length === 0 ? <EmptyState title={t`暂无流水线`} /> : (
              <div className="divide-y divide-line overflow-hidden rounded-card border border-line bg-bg">
                {pipelines.map((pipe) => (
                  <div key={pipe.name} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-fg">{pipe.name}</div>
                      {pipe.file && <div className="truncate font-mono text-2xs text-fg-4">{pipe.file}</div>}
                    </div>
                    <Button variant="secondary" size="xs" busy={busyPipe === pipe.name} onClick={() => void triggerPipeline(pipe)}><IconPlay /><Trans>运行</Trans></Button>
                  </div>
                ))}
              </div>
            )}
            {runs.length > 0 && (
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-fg-3"><Trans>运行记录</Trans></span>
                <div className="divide-y divide-line overflow-hidden rounded-card border border-line bg-bg">
                  {runs.map((run) => (
                    <div key={run.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-medium text-fg">{run.pipeline}</span>
                          <Badge tone={runTone(run.status)}>{run.status}</Badge>
                        </div>
                        <div className="mt-0.5 flex flex-wrap gap-2 text-2xs text-fg-4">
                          {run.branch && <span className="font-mono">{run.branch}</span>}
                          {run.triggerBy && <span>{run.triggerBy}</span>}
                          {run.createdAt && <span>{formatShortTime(run.createdAt)}</span>}
                        </div>
                        {run.failReason && <p className="mt-0.5 text-danger">{run.failReason}</p>}
                      </div>
                      {run.webUrl && <ExternalLinkBtn href={run.webUrl} label={openExternalLabel} />}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
