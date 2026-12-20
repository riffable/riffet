import { Trans, useLingui } from '@lingui/react/macro';
import type { CodeRepoSummary } from '@contracts';
import {
  IconExternalLink,
  IconFolderCode,
  IconGitBranch,
  IconRefreshCw,
} from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, EmptyState, Spinner } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { SearchField } from '@/components/ui/search-field';
import { Tip } from '@/components/ui/tooltip';
import { formatShortTime, safeHttpUrl } from './codeUtils';

export interface CodeRepoDirectoryProps {
  repos: CodeRepoSummary[];
  loading: boolean;
  refreshing?: boolean;
  error?: string;
  queryInput: string;
  onQueryInputChange: (val: string) => void;
  onQuerySubmit: (val: string) => void;
  onRefresh: () => void;
  onRetry: () => void;
  onSelectRepo: (path: string) => void;
}

export function CodeRepoDirectory({
  repos,
  loading,
  refreshing = false,
  error,
  queryInput,
  onQueryInputChange,
  onQuerySubmit,
  onRefresh,
  onRetry,
  onSelectRepo,
}: CodeRepoDirectoryProps) {
  const { t } = useLingui();
  const isBusy = refreshing || loading;
  const hasQuery = Boolean(queryInput.trim());

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-bg">
      <div className="shrink-0 border-b border-line px-4 py-3 sm:px-6">
        <div className="mx-auto flex w-full max-w-5xl items-center gap-2">
          <SearchField
            value={queryInput}
            onChange={(val) => {
              onQueryInputChange(val);
              if (!val) onQuerySubmit('');
            }}
            aria-label={t`搜索仓库`}
            placeholder={t`仓库名、ns/repo 或链接…`}
            className="flex-1"
            onKeyDown={(event) => {
              if (event.key === 'Enter') onQuerySubmit(queryInput.trim());
            }}
          />
          <Tip label={t`刷新`}>
            <Button
              variant="ghost"
              size="icon-sm"
              busy={isBusy && repos.length > 0}
              aria-label={t`刷新`}
              onClick={onRefresh}
            >
              <IconRefreshCw className="size-4" />
            </Button>
          </Tip>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-6">
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-3">
          {error && (
            <div className="flex flex-col items-start gap-2">
              <Notice tone="danger" role="alert" className="w-full">{error}</Notice>
              <Button variant="secondary" size="xs" onClick={onRetry}><Trans>重试</Trans></Button>
            </div>
          )}

          {loading && repos.length === 0 ? (
            <div className="flex h-48 items-center justify-center"><Spinner /></div>
          ) : repos.length === 0 ? (
            <EmptyState title={hasQuery ? t`没有匹配的仓库` : t`没有仓库`} />
          ) : (
            <div className="divide-y divide-line overflow-hidden rounded-card border border-line bg-bg">
              {repos.map((repo) => {
                const safeRepoUrl = safeHttpUrl(repo.webUrl);
                return (
                <div
                  key={repo.id}
                  className="flex items-center gap-2 pr-3 transition-colors hover:bg-hover"
                >
                  <button
                    type="button"
                    onClick={() => onSelectRepo(repo.path)}
                    className="flex min-w-0 flex-1 flex-col gap-1.5 px-4 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-2">
                        <IconFolderCode className="size-4 shrink-0 text-fg-3" />
                        <span className="truncate font-mono text-sm font-medium text-fg">{repo.path}</span>
                        {repo.archived && <Badge tone="neutral"><Trans>已归档</Trans></Badge>}
                      </div>
                      {repo.description && (
                        <p className="mt-1 line-clamp-1 pl-6 text-xs text-fg-3">{repo.description}</p>
                      )}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 pl-6 text-xs text-fg-3 sm:pl-0">
                      {repo.language && <Badge>{repo.language}</Badge>}
                      {repo.defaultBranch && (
                        <span className="inline-flex max-w-36 items-center gap-1 truncate font-mono text-fg-3">
                          <IconGitBranch className="size-3 shrink-0 text-fg-4" />
                          <span className="truncate">{repo.defaultBranch}</span>
                        </span>
                      )}
                      {repo.updatedAt && (
                        <span className="tabular-nums text-fg-4">{formatShortTime(repo.updatedAt)}</span>
                      )}
                    </div>
                  </button>
                  {safeRepoUrl && (
                    <Tip label={t`在浏览器中打开`}>
                      <Button variant="ghost" size="icon-xs" aria-label={t`在浏览器中打开`} asChild>
                        <a href={safeRepoUrl} target="_blank" rel="noreferrer noopener">
                          <IconExternalLink />
                        </a>
                      </Button>
                    </Tip>
                  )}
                </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
