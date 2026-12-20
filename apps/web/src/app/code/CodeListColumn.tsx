import type { Ref } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  ChangeRequestScope,
  ChangeRequestSummary,
  CodeIssueSummary,
  CodeSnippetSummary,
} from '@contracts';
import { IconMessageSquareText, IconRefreshCw } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, EmptyState, Spinner, StatusDot } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { SearchField } from '@/components/ui/search-field';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { mrDetailCacheKey } from './codeCache';
import { checkTone, formatShortTime, reviewTone, shortBranch, shortRepo } from './codeUtils';

export type CodeSection =
  | { kind: 'mrs'; scope: ChangeRequestScope }
  | { kind: 'repos' }
  | { kind: 'search' }
  | { kind: 'issues' }
  | { kind: 'snippets' };

export function CodeListColumn({
  section,
  listTitle,
  queryInput,
  onQueryInputChange,
  onQuerySubmit,
  onRefresh,
  loadingList,
  refreshing,
  debouncing,
  loadingMore,
  listError,
  onRetry,
  searchInputRef,
  mrs,
  mrHasMore,
  mrNextToken,
  selectedMrKey,
  onSelectMr,
  onLoadMoreMrs,
  issues,
  selectedIssueId,
  onSelectIssue,
  snippets,
  selectedSnippetId,
  onSelectSnippet,
  hiddenMobile,
}: {
  section: CodeSection;
  listTitle: string;
  queryInput: string;
  onQueryInputChange: (val: string) => void;
  onQuerySubmit: (val: string) => void;
  onRefresh: () => void;
  loadingList: boolean;
  refreshing?: boolean;
  debouncing?: boolean;
  loadingMore?: boolean;
  listError?: string;
  onRetry: () => void;
  searchInputRef?: Ref<HTMLInputElement>;
  mrs: ChangeRequestSummary[];
  mrHasMore: boolean;
  mrNextToken?: string;
  selectedMrKey?: string;
  onSelectMr: (mr: ChangeRequestSummary) => void;
  onLoadMoreMrs: (token: string) => void;
  issues: CodeIssueSummary[];
  selectedIssueId?: string;
  onSelectIssue: (issue: CodeIssueSummary) => void;
  snippets: CodeSnippetSummary[];
  selectedSnippetId?: string;
  onSelectSnippet: (id: string) => void;
  hiddenMobile: boolean;
}) {
  const { t } = useLingui();
  const hasQuery = Boolean(queryInput.trim());
  const isEmptyLoading = loadingList && (
    (section.kind === 'mrs' && !mrs.length)
    || (section.kind === 'issues' && !issues.length)
    || (section.kind === 'snippets' && !snippets.length)
  );
  const spinning = Boolean(refreshing || loadingList || debouncing);

  return (
    <section className={cn('flex min-h-0 w-full flex-col border-r border-line bg-bg md:w-80 md:shrink-0 xl:w-96', hiddenMobile && 'max-md:hidden')}>
      <div className="flex shrink-0 flex-col gap-2 border-b border-line p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-sm font-medium text-fg">{listTitle}</span>
          <Tip label={t`刷新`}>
            <Button variant="ghost" size="icon-xs" aria-label={t`刷新`} onClick={onRefresh}>
              {/* motion-loop: background code hosting list refresh indicator */}
              <IconRefreshCw className={cn('size-3.5', spinning && 'motion-safe:animate-spin')} />
            </Button>
          </Tip>
        </div>
        <SearchField
          ref={searchInputRef}
          value={queryInput}
          onChange={(val) => {
            onQueryInputChange(val);
            if (!val) onQuerySubmit('');
          }}
          aria-label={t`筛选`}
          placeholder={t`搜索…`}
          onKeyDown={(event) => {
            if (event.key === 'Enter') onQuerySubmit(queryInput.trim());
            if (event.key === 'Escape') { onQueryInputChange(''); onQuerySubmit(''); }
          }}
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {listError && (
          <div className="flex flex-col gap-2 p-3">
            <Notice tone="danger" role="alert">{listError}</Notice>
            <Button variant="secondary" size="xs" onClick={onRetry}><Trans>重试</Trans></Button>
          </div>
        )}
        {isEmptyLoading ? (
          <div className="flex h-40 items-center justify-center"><Spinner /></div>
        ) : section.kind === 'mrs' ? (
          mrs.length ? (
            <>
              {mrs.map((mr) => {
                const key = mrDetailCacheKey(mr.providerId, mr.repoPath, mr.number);
                const selected = selectedMrKey === key;
                return (
                  <button
                    key={mr.id}
                    type="button"
                    onClick={() => onSelectMr(mr)}
                    className={cn(
                      'flex w-full flex-col gap-1 border-b border-line px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus',
                      selected ? 'bg-active text-fg' : 'hover:bg-hover',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 text-2xs text-fg-3">
                      <span className="truncate font-mono">{shortRepo(mr.repoPath)} !{mr.number}</span>
                      <span className="shrink-0 tabular-nums text-fg-4">{formatShortTime(mr.updatedAt)}</span>
                    </div>
                    <div className="line-clamp-2 text-sm font-medium text-fg">{mr.title}</div>
                    <div className="flex flex-wrap items-center gap-1.5 text-2xs text-fg-3">
                      <span className="truncate font-mono">{shortBranch(mr.sourceBranch, 20)}</span>
                      <StatusDot tone={checkTone(mr.checksState)} pulse={mr.checksState === 'pending'} />
                      {mr.reviewDecision !== 'none' && (
                        <Badge tone={reviewTone(mr.reviewDecision)}>
                          {mr.reviewDecision === 'approved' ? <Trans>已批准</Trans> : mr.reviewDecision === 'changes_requested' ? <Trans>需修改</Trans> : <Trans>待评审</Trans>}
                        </Badge>
                      )}
                      {mr.unresolvedThreads !== undefined && mr.unresolvedThreads > 0 && (
                        <span className="inline-flex items-center gap-0.5 tabular-nums text-warning">
                          <IconMessageSquareText className="size-3" />{mr.unresolvedThreads}
                        </span>
                      )}
                      {mr.attentionReason && <span className="ml-auto truncate text-accent">{mr.attentionReason}</span>}
                    </div>
                  </button>
                );
              })}
              {mrHasMore && mrNextToken && (
                <div className="flex justify-center p-3">
                  <Button variant="secondary" size="sm" busy={loadingMore} onClick={() => onLoadMoreMrs(mrNextToken)}>
                    <Trans>加载更多</Trans>
                  </Button>
                </div>
              )}
            </>
          ) : (
            <EmptyState title={hasQuery ? t`没有匹配的合并请求` : t`暂无合并请求`} />
          )
        ) : section.kind === 'issues' ? (
          issues.length ? issues.map((issue) => {
            const selected = selectedIssueId === issue.id;
            return (
              <button
                key={issue.id}
                type="button"
                onClick={() => onSelectIssue(issue)}
                className={cn(
                  'flex w-full flex-col gap-1 border-b border-line px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus',
                  selected ? 'bg-active text-fg' : 'hover:bg-hover',
                )}
              >
                <div className="flex items-center justify-between gap-2 text-2xs text-fg-3">
                  <span className="truncate font-mono">{shortRepo(issue.repoPath)} #{issue.number}</span>
                  <Badge tone={/open/i.test(issue.state) ? 'success' : 'neutral'}>{/open/i.test(issue.state) ? t`开放` : t`已关闭`}</Badge>
                </div>
                <div className="line-clamp-2 text-sm font-medium text-fg">{issue.title}</div>
              </button>
            );
          }) : <EmptyState title={hasQuery ? t`没有匹配的 Issue` : t`暂无 Issue`} />
        ) : (
          snippets.length ? snippets.map((snippet) => {
            const selected = selectedSnippetId === snippet.id;
            return (
              <button
                key={snippet.id}
                type="button"
                onClick={() => onSelectSnippet(snippet.id)}
                className={cn(
                  'flex w-full flex-col gap-0.5 border-b border-line px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus',
                  selected ? 'bg-active text-fg' : 'hover:bg-hover',
                )}
              >
                <div className="truncate text-sm font-medium text-fg">{snippet.title}</div>
                <div className="text-2xs text-fg-4">
                  <Trans>{snippet.files.length} 个文件</Trans>
                  {snippet.updatedAt ? ` · ${formatShortTime(snippet.updatedAt)}` : ''}
                </div>
              </button>
            );
          }) : <EmptyState title={hasQuery ? t`没有匹配的代码片段` : t`暂无代码片段`} />
        )}
      </div>
    </section>
  );
}
