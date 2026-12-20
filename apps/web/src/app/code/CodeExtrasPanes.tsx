import { useEffect, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  CodeIssueDetail,
  CodeIssueSummary,
  CodeSearchResult,
  CodeSnippetSummary,
} from '@contracts';
import { IconArrowLeft, IconExternalLink, IconPlus, IconSend } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Badge, EmptyState, Field, Input, Segmented, Spinner, Textarea } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { SearchField } from '@/components/ui/search-field';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { Markdown } from '../session/Markdown';
import { formatShortTime, safeHttpUrl } from './codeUtils';
import { HighlightedCodeBlock } from './HighlightedCodeBlock';

function isAbortError(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === 'AbortError';
}

export function CodeSearchPane({
  providerId,
  onOpenRepoFile,
}: {
  providerId: string;
  onOpenRepoFile?: (repoPath: string, path: string, line?: number) => void;
}) {
  const { t } = useLingui();
  const [query, setQuery] = useState('');
  const [repoFilter, setRepoFilter] = useState('');
  const [result, setResult] = useState<CodeSearchResult>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => { abortRef.current?.abort(); }, []);

  const runSearch = async () => {
    const q = query.trim();
    if (!q) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(undefined);
    try {
      const res = await api.codeHostingSearchCode({
        provider: providerId,
        q,
        repoFilter: repoFilter.trim() || undefined,
        limit: 30,
      }, controller.signal);
      if (!controller.signal.aborted) setResult(res);
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err)) {
        setError(errorMessage(err, t`代码搜索失败`));
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-bg">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-3">
        <SearchField
          value={query}
          onChange={setQuery}
          aria-label={t`搜索代码`}
          placeholder={t`跨仓搜索代码…`}
          className="min-w-52 flex-1"
          onKeyDown={(event) => { if (event.key === 'Enter') void runSearch(); }}
        />
        <Input
          value={repoFilter}
          onChange={(event) => setRepoFilter(event.target.value)}
          placeholder={t`仓库过滤（可选）`}
          className="w-48"
          onKeyDown={(event) => { if (event.key === 'Enter') void runSearch(); }}
        />
        <Button variant="primary" size="sm" busy={loading} disabled={!query.trim()} onClick={() => void runSearch()}>
          <Trans>搜索</Trans>
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {error && <Notice tone="danger" role="alert" className="mb-3">{error}</Notice>}
        {loading && result && (
          <div className="mb-2.5 flex items-center gap-2 text-xs text-fg-3">
            <Spinner className="size-3.5" />
            <Trans>正在搜索…</Trans>
          </div>
        )}
        {result?.hiddenRepos && result.hiddenRepos.length > 0 && (
          <Notice tone="warning" className="mb-3">
            <Trans>部分仓库因权限未显示：{result.hiddenRepos.map((r) => `${r.repoPath} (${r.hitCount})`).join(', ')}</Trans>
          </Notice>
        )}
        {result?.hint && <Notice tone="neutral" className="mb-3">{result.hint}</Notice>}
        {loading && !result ? (
          <div className="flex h-40 items-center justify-center"><Spinner /></div>
        ) : !result ? (
          <EmptyState title={t`输入关键词搜索跨仓代码`} />
        ) : result.hits.length === 0 ? (
          <EmptyState title={t`没有匹配的代码`} />
        ) : (
          <div className="flex flex-col gap-2.5">
            {result.hits.map((hit, idx) => (
              <div key={`${hit.repoPath}:${hit.path}:${hit.line ?? idx}`} className="overflow-hidden rounded-card border border-line bg-bg">
                <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-1.5 text-xs">
                  <div className="min-w-0 truncate font-mono text-fg-2">
                    {onOpenRepoFile ? (
                      <button
                        type="button"
                        onClick={() => onOpenRepoFile(hit.repoPath, hit.path, hit.line)}
                        className="text-left outline-none hover:underline focus-visible:underline"
                      >
                        <span className="text-fg-3">{hit.repoPath}</span>
                        <span> / </span>
                        <span className="text-fg">{hit.path}</span>
                        {hit.line ? <span className="text-fg-4">:{hit.line}</span> : null}
                      </button>
                    ) : (
                      <>
                        <span className="text-fg-3">{hit.repoPath}</span>
                        <span> / </span>
                        <span className="text-fg">{hit.path}</span>
                        {hit.line ? <span className="text-fg-4">:{hit.line}</span> : null}
                      </>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {hit.language && <Badge>{hit.language}</Badge>}
                    {(() => {
                      const safeHitUrl = safeHttpUrl(hit.webUrl);
                      return safeHitUrl ? (
                        <Tip label={t`在浏览器中打开`}>
                          <Button variant="ghost" size="icon-xs" aria-label={t`在浏览器中打开`} asChild>
                            <a href={safeHitUrl} target="_blank" rel="noreferrer noopener"><IconExternalLink /></a>
                          </Button>
                        </Tip>
                      ) : null;
                    })()}
                  </div>
                </div>
                <HighlightedCodeBlock
                  code={hit.snippet}
                  language={hit.language}
                  path={hit.path}
                />
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function CodeIssuePane({
  providerId,
  issue,
  loading,
  onBack,
  onCreated,
  onReload,
}: {
  providerId: string;
  issue?: CodeIssueDetail;
  loading: boolean;
  onBack?: () => void;
  onCreated: (created: CodeIssueSummary) => void;
  onReload: () => void;
}) {
  const { t } = useLingui();
  const [comment, setComment] = useState('');
  const [sending, setSending] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [repoPath, setRepoPath] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [creating, setCreating] = useState(false);

  const sendComment = async () => {
    if (!issue || !comment.trim()) return;
    setSending(true);
    try {
      await api.codeHostingCommentIssue({ providerId, repoPath: issue.repoPath, number: issue.number, body: comment.trim() });
      setComment('');
      toast.success(t`已发送评论`);
      onReload();
    } catch (err) {
      toast.error(errorMessage(err, t`发送评论失败`));
    } finally {
      setSending(false);
    }
  };

  const createIssue = async () => {
    if (!repoPath.trim() || !title.trim()) return;
    setCreating(true);
    try {
      const res = await api.codeHostingCreateIssue({
        providerId,
        repoPath: repoPath.trim(),
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
      });
      setCreateOpen(false);
      setTitle('');
      setDescription('');
      toast.success(t`已创建 Issue`);
      onCreated(res.issue);
    } catch (err) {
      toast.error(errorMessage(err, t`创建 Issue 失败`));
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-bg">
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-line px-4">
        <div className="flex min-w-0 items-center gap-2">
          {onBack && (
            <Button variant="ghost" size="icon-sm" className="md:hidden" aria-label={t`返回列表`} onClick={onBack}>
              <IconArrowLeft className="size-4" />
            </Button>
          )}
          <span className="truncate font-mono text-sm font-medium text-fg">
            {issue ? `${issue.repoPath} #${issue.number}` : t`Issues`}
          </span>
        </div>
        <Button variant="secondary" size="xs" onClick={() => setCreateOpen(true)}>
          <IconPlus /><Trans>新建 Issue</Trans>
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {loading ? (
          <div className="flex h-40 items-center justify-center"><Spinner /></div>
        ) : !issue ? (
          <EmptyState title={t`选择一个 Issue 查看详情`} />
        ) : (
          <div className="flex flex-col gap-3">
            <div>
              <div className="flex items-center gap-2">
                <Badge tone={/open/i.test(issue.state) ? 'success' : 'neutral'}>{issue.state}</Badge>
                {(() => {
                  const safeIssueUrl = safeHttpUrl(issue.webUrl);
                  return safeIssueUrl ? (
                    <Tip label={t`在浏览器中打开`}>
                      <Button variant="ghost" size="icon-xs" aria-label={t`在浏览器中打开`} asChild>
                        <a href={safeIssueUrl} target="_blank" rel="noreferrer noopener"><IconExternalLink /></a>
                      </Button>
                    </Tip>
                  ) : null;
                })()}
              </div>
              <h2 className="mt-1.5 text-base font-semibold text-fg">{issue.title}</h2>
              {issue.description && (
                <div className="mt-2 rounded-card border border-line bg-subtle p-3 text-sm text-fg-2">
                  <Markdown text={issue.description} />
                </div>
              )}
            </div>
            {issue.comments?.map((thread) => (
              <div key={thread.id} className="rounded-card border border-line bg-bg p-3">
                {thread.comments.map((c) => (
                  <div key={c.id} className="pt-2 first:pt-0">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-fg">{c.author.displayName || c.author.username}</span>
                      <span className="text-2xs tabular-nums text-fg-4">{formatShortTime(c.createdAt)}</span>
                    </div>
                    <div className="mt-1 text-sm text-fg-2">
                      <Markdown text={c.body} />
                    </div>
                  </div>
                ))}
              </div>
            ))}
            <div className="flex flex-col gap-2">
              <Textarea value={comment} onChange={(event) => setComment(event.target.value)} placeholder={t`添加评论…`} className="min-h-20" />
              <div className="flex justify-end">
                <Button variant="primary" size="sm" busy={sending} disabled={!comment.trim()} onClick={() => void sendComment()}>
                  <IconSend /><Trans>发送</Trans>
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle><Trans>新建 Issue</Trans></DialogTitle></DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            <Field label={t`仓库路径`}><Input value={repoPath} onChange={(e) => setRepoPath(e.target.value)} placeholder="group/repo" /></Field>
            <Field label={t`标题`}><Input value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
            <Field label={t`描述`}><Textarea value={description} onChange={(e) => setDescription(e.target.value)} className="min-h-24" /></Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}><Trans>取消</Trans></Button>
            <Button variant="primary" busy={creating} disabled={!repoPath.trim() || !title.trim()} onClick={() => void createIssue()}><Trans>创建</Trans></Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function CodeSnippetPane({
  providerId,
  snippetId,
  onBack,
}: {
  providerId: string;
  snippetId?: string;
  onBack?: () => void;
}) {
  const { t } = useLingui();
  const [snippet, setSnippet] = useState<CodeSnippetSummary>();
  const [loading, setLoading] = useState(false);
  const [mdModes, setMdModes] = useState<Record<string, 'preview' | 'source'>>({});

  useEffect(() => {
    setMdModes({});
    if (!snippetId) { setSnippet(undefined); setLoading(false); return; }
    const controller = new AbortController();
    setLoading(true);
    api.codeHostingSnippet({ provider: providerId, id: snippetId }, controller.signal)
      .then((res) => { if (!controller.signal.aborted) setSnippet(res.snippet); })
      .catch(() => { if (!controller.signal.aborted) setSnippet(undefined); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [providerId, snippetId]);

  const backButton = onBack ? (
    <Button variant="ghost" size="icon-sm" className="shrink-0 md:hidden" aria-label={t`返回列表`} onClick={onBack}>
      <IconArrowLeft className="size-4" />
    </Button>
  ) : null;

  if (!snippetId) return <EmptyState title={t`选择一个代码片段查看`} />;
  if (loading) {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col bg-bg">
        {backButton && <div className="flex h-11 shrink-0 items-center border-b border-line px-4">{backButton}</div>}
        <div className="flex flex-1 items-center justify-center"><Spinner /></div>
      </div>
    );
  }
  if (!snippet) {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col bg-bg">
        {backButton && <div className="flex h-11 shrink-0 items-center border-b border-line px-4">{backButton}</div>}
        <div className="flex flex-1 items-center justify-center"><EmptyState title={t`无法读取代码片段`} /></div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto bg-bg px-4 py-3">
      <div className="mb-3 flex items-start gap-2">
        {backButton}
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold text-fg">{snippet.title}</h2>
          {snippet.description && <p className="mt-0.5 text-xs text-fg-3">{snippet.description}</p>}
        </div>
        {(() => {
          const safeSnippetUrl = safeHttpUrl(snippet.webUrl);
          return safeSnippetUrl ? (
            <Tip label={t`在浏览器中打开`}>
              <Button variant="ghost" size="icon-xs" aria-label={t`在浏览器中打开`} asChild>
                <a href={safeSnippetUrl} target="_blank" rel="noreferrer noopener"><IconExternalLink /></a>
              </Button>
            </Tip>
          ) : null;
        })()}
      </div>
      <div className="flex flex-col gap-3">
        {snippet.files.map((file) => {
          const isMd = /\.mdx?$/i.test(file.path);
          const mode = mdModes[file.path] ?? 'preview';
          return (
            <div key={file.path} className="overflow-hidden rounded-card border border-line bg-bg">
              <div className="flex items-center justify-between gap-2 border-b border-line bg-subtle px-3 py-1.5 text-xs">
                <Tip label={file.path}>
                  <span className="truncate font-mono text-fg-2">{file.path}</span>
                </Tip>
                <div className="flex shrink-0 items-center gap-1.5">
                  {isMd && (
                    <Segmented
                      size="xs"
                      value={mode}
                      onChange={(next) => setMdModes((cur) => ({ ...cur, [file.path]: next }))}
                      ariaLabel={t`预览模式`}
                      options={[{ value: 'preview', label: t`预览` }, { value: 'source', label: t`源码` }]}
                    />
                  )}
                  {file.content !== undefined && <CopyButton text={file.content} label={t`复制`} />}
                </div>
              </div>
              {isMd && mode === 'preview' ? (
                <div className="p-4 text-sm"><Markdown text={file.content ?? ''} /></div>
              ) : (
                <HighlightedCodeBlock code={file.content ?? ''} path={file.path} lineNumbers />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
