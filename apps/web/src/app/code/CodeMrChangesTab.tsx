import { useEffect, useMemo, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { ChangeRequestDetail, ChangeRequestDiff, ChangeRequestFile } from '@contracts';
import { Button } from '@/components/ui/button';
import { EmptyState, Segmented, Spinner } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { boundedCache } from '@/lib/bounded-cache';
import { registerBounded } from '@/lib/cache-registry';
import { codeLanguage } from '@/lib/code-tokens';
import { highlightLines, languageForPath } from '@/lib/highlight';
import { cn, errorMessage } from '@/lib/utils';
import { CodeDiff } from '../panels/CodeDiff';
import { getCachedMrDiffs, mrDetailCacheKey, setCachedMrDiffs } from './codeCache';
import { parsePatchLines, splitFilePath, type PatchLine } from './codeUtils';

const PATCH_HIGHLIGHT_MAX_CHARS = 100_000;
const PATCH_CACHE_LIMIT = 64;
const PATCH_CACHE_MAX_WEIGHT = 512_000;

const patchHighlightCache = boundedCache<string, Array<string | null>>({
  limit: PATCH_CACHE_LIMIT,
  maxWeight: PATCH_CACHE_MAX_WEIGHT,
  weigh: (key, lines) => key.length + lines.reduce((sum, item) => sum + (item?.length ?? 0), 0),
});
registerBounded('mr-patch-highlight', patchHighlightCache, PATCH_CACHE_LIMIT, PATCH_CACHE_MAX_WEIGHT);

async function highlightPatchLines(lines: PatchLine[], language: string): Promise<Array<string | null> | undefined> {
  const newIndices: number[] = [];
  const newTexts: string[] = [];
  const oldIndices: number[] = [];
  const oldTexts: string[] = [];
  let totalChars = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.kind === 'hunk' || line.kind === 'meta') continue;
    totalChars += line.text.length + 1;
    if (totalChars > PATCH_HIGHLIGHT_MAX_CHARS) return undefined;
    if (line.kind === 'del') {
      oldIndices.push(i);
      oldTexts.push(line.text);
    } else if (line.kind === 'add') {
      newIndices.push(i);
      newTexts.push(line.text);
    } else {
      newIndices.push(i);
      newTexts.push(line.text);
      oldIndices.push(i);
      oldTexts.push(line.text);
    }
  }

  const [newHtml, oldHtml] = await Promise.all([
    newTexts.length > 0 ? highlightLines(newTexts.join('\n'), language) : Promise.resolve(undefined),
    oldTexts.length > 0 ? highlightLines(oldTexts.join('\n'), language) : Promise.resolve(undefined),
  ]);
  if (!newHtml && !oldHtml) return undefined;

  const result: Array<string | null> = Array.from({ length: lines.length }, () => null);
  if (oldHtml && oldHtml.length === oldIndices.length) {
    for (let i = 0; i < oldIndices.length; i++) result[oldIndices[i]!] = oldHtml[i] ?? null;
  }
  if (newHtml && newHtml.length === newIndices.length) {
    for (let i = 0; i < newIndices.length; i++) result[newIndices[i]!] = newHtml[i] ?? null;
  }
  return result;
}

function fileStatusTag(status: ChangeRequestFile['status']): { letter: string; cls: string } {
  switch (status) {
    case 'added': return { letter: 'A', cls: 'text-success' };
    case 'deleted': return { letter: 'D', cls: 'text-danger' };
    case 'renamed': return { letter: 'R', cls: 'text-accent' };
    default: return { letter: 'M', cls: 'text-fg-4' };
  }
}

export function MrChangesTab({
  detail,
  files,
  loadingFiles,
  refreshSeq = 0,
}: {
  detail: ChangeRequestDetail;
  files: ChangeRequestFile[];
  loadingFiles: boolean;
  refreshSeq?: number;
}) {
  const { t } = useLingui();
  const mrKey = mrDetailCacheKey(detail.providerId, detail.repoPath, detail.number);
  const [selectedPath, setSelectedPath] = useState<string>();
  const [diffs, setDiffs] = useState<ChangeRequestDiff[] | undefined>(() => getCachedMrDiffs(mrKey));
  const [singleDiff, setSingleDiff] = useState<ChangeRequestDiff>();
  const [loadingBulk, setLoadingBulk] = useState(false);
  const [loadingSingle, setLoadingSingle] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [diffError, setDiffError] = useState<string>();
  const [layout, setLayout] = useState<'unified' | 'split'>('unified');
  const [highlighted, setHighlighted] = useState<{ key: string; lines: Array<string | null> }>();
  const diffScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSelectedPath((cur) => (cur && files.some((f) => f.path === cur) ? cur : files[0]?.path));
  }, [files, mrKey]);

  useEffect(() => {
    setSingleDiff(undefined);
    setDiffError(undefined);
    const cached = (refreshSeq > 0 || retrySeq > 0) ? undefined : getCachedMrDiffs(mrKey);
    if (cached) {
      setDiffs(cached);
      setLoadingBulk(false);
      return;
    }
    setDiffs(undefined);
    if (!files.length) {
      setLoadingBulk(false);
      return;
    }
    const controller = new AbortController();
    setLoadingBulk(true);
    api.codeHostingChangeRequestDiff(
      { provider: detail.providerId, repo: detail.repoPath, number: detail.number },
      controller.signal,
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setDiffs(res.diffs);
        setCachedMrDiffs(mrKey, res.diffs);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setDiffError(errorMessage(error, t`无法读取差异`));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingBulk(false);
      });
    return () => controller.abort();
  }, [detail.number, detail.providerId, detail.repoPath, files.length, mrKey, refreshSeq, retrySeq, t]);

  const matchedFromAll = useMemo(
    () => (selectedPath && diffs ? diffs.find((d) => d.path === selectedPath && (Boolean(d.patch) || Boolean(d.binary))) : undefined),
    [diffs, selectedPath],
  );

  useEffect(() => {
    if (diffScrollRef.current) {
      diffScrollRef.current.scrollLeft = 0;
      diffScrollRef.current.scrollTop = 0;
    }
    setSingleDiff(undefined);
    setLoadingSingle(false);
    if (!selectedPath || !diffs || matchedFromAll) return;
    const controller = new AbortController();
    setLoadingSingle(true);
    setDiffError(undefined);
    api.codeHostingChangeRequestDiff(
      { provider: detail.providerId, repo: detail.repoPath, number: detail.number, path: selectedPath },
      controller.signal,
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setSingleDiff(res.diffs.find((d) => d.path === selectedPath) ?? res.diffs[0]);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setDiffError(errorMessage(error, t`无法读取差异`));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingSingle(false);
      });
    return () => controller.abort();
  }, [detail.number, detail.providerId, detail.repoPath, diffs, matchedFromAll, retrySeq, selectedPath, t]);

  const diff = matchedFromAll ?? singleDiff;
  const loadingDiff = loadingBulk || loadingSingle;
  const parsedLines = useMemo(() => (diff?.patch ? parsePatchLines(diff.patch) : []), [diff?.patch]);
  const patchLang = useMemo(
    () => (diff?.path ? (codeLanguage(diff.path) ?? languageForPath(diff.path)) : undefined),
    [diff?.path],
  );
  const highlightKey = diff?.patch && patchLang ? `${patchLang}\u0000${diff.patch}` : undefined;

  useEffect(() => {
    if (!highlightKey || !patchLang || !parsedLines.length) return;
    const cached = patchHighlightCache.get(highlightKey);
    if (cached) {
      setHighlighted({ key: highlightKey, lines: cached });
      return;
    }
    let alive = true;
    void highlightPatchLines(parsedLines, patchLang).then((lines) => {
      if (!alive || !lines) return;
      patchHighlightCache.set(highlightKey, lines);
      setHighlighted({ key: highlightKey, lines });
    });
    return () => { alive = false; };
  }, [highlightKey, parsedLines, patchLang]);

  const activeHighlights = highlightKey && highlighted?.key === highlightKey ? highlighted.lines : undefined;

  if (loadingFiles && !files.length) {
    return <div className="flex h-full min-h-40 flex-1 items-center justify-center"><Spinner /></div>;
  }
  if (!files.length) {
    return <div className="flex h-full flex-1 items-center justify-center"><EmptyState title={t`暂无变更文件`} /></div>;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden md:flex-row">
      <div className="flex max-h-56 shrink-0 flex-col overflow-y-auto rounded-card border border-line bg-bg md:h-full md:max-h-none md:w-64 lg:w-72">
        {files.map((file) => {
          const active = selectedPath === file.path;
          const { name, dir } = splitFilePath(file.path);
          const tag = fileStatusTag(file.status);
          return (
            <Tip key={file.path} label={file.path} side="right">
              <button
                type="button"
                onClick={() => setSelectedPath(file.path)}
                className={cn(
                  'flex w-full shrink-0 flex-col gap-0.5 border-b border-line px-3 py-2 text-left transition-colors last:border-b-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus',
                  active ? 'bg-active text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg',
                )}
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className={cn('w-3 shrink-0 font-mono text-2xs font-semibold', tag.cls)}>{tag.letter}</span>
                  <span className={cn('min-w-0 flex-1 truncate font-mono text-xs', active ? 'font-semibold text-fg' : 'font-medium text-fg')}>{name}</span>
                  <span className="flex shrink-0 items-center gap-1 tabular-nums text-2xs">
                    {file.added !== undefined && file.added > 0 && <span className="text-success">+{file.added}</span>}
                    {file.removed !== undefined && file.removed > 0 && <span className="text-danger">−{file.removed}</span>}
                  </span>
                </div>
                {dir && <span className="truncate pl-[18px] font-mono text-2xs text-fg-4">{dir}</span>}
              </button>
            </Tip>
          );
        })}
      </div>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-card border border-line bg-bg">
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line bg-subtle px-3 py-1.5 text-xs">
          <div className="flex min-w-0 items-center gap-2">
            {loadingDiff && <Spinner className="size-3 shrink-0 text-fg-3" />}
            {selectedPath && (
              <Tip label={selectedPath}>
                <span className="min-w-0 truncate font-mono text-fg-2">{selectedPath}</span>
              </Tip>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {diff?.before !== undefined && diff?.after !== undefined && (
              <Segmented
                size="xs"
                value={layout}
                onChange={setLayout}
                ariaLabel={t`差异视图`}
                options={[{ value: 'unified', label: t`单栏` }, { value: 'split', label: t`并排` }]}
              />
            )}
            {diffError && (
              <Button variant="ghost" size="xs" onClick={() => setRetrySeq((n) => n + 1)}>
                {t`重试`}
              </Button>
            )}
          </div>
        </div>
        <div ref={diffScrollRef} className="min-h-0 flex-1 overflow-auto">
          {loadingDiff && !diff ? (
            <div className="flex h-full min-h-36 items-center justify-center"><Spinner /></div>
          ) : diffError ? (
            <div className="p-3"><Notice tone="danger" role="alert">{diffError}</Notice></div>
          ) : !diff ? (
            <div className="flex h-full min-h-36 items-center justify-center"><EmptyState title={t`选择文件查看差异`} /></div>
          ) : diff.binary ? (
            <div className="flex h-full min-h-36 items-center justify-center"><EmptyState title={t`二进制文件，无文本差异`} /></div>
          ) : diff.before !== undefined && diff.after !== undefined ? (
            <CodeDiff path={diff.path} before={diff.before} after={diff.after} layout={layout} className="min-h-48" />
          ) : parsedLines.length > 0 ? (
            <div className="w-max min-w-full py-1 font-mono text-xs leading-5">
              {parsedLines.map((line, index) => {
                const html = activeHighlights?.[index];
                return (
                  <div
                    key={index}
                    className={cn(
                      'flex min-w-full items-stretch',
                      line.kind === 'add' && 'bg-success-soft',
                      line.kind === 'del' && 'bg-danger-soft',
                      line.kind === 'hunk' && 'bg-accent-soft text-accent',
                      line.kind === 'meta' && 'bg-subtle text-fg-4',
                    )}
                  >
                    {line.kind === 'hunk' || line.kind === 'meta' ? (
                      <span className="whitespace-pre px-3 py-0.5 text-2xs">{line.text || ' '}</span>
                    ) : (
                      <>
                        <span className="w-10 shrink-0 select-none border-r border-line/60 px-1.5 text-right text-2xs tabular-nums text-fg-4">
                          {line.oldLine ?? ''}
                        </span>
                        <span className="w-10 shrink-0 select-none border-r border-line/60 px-1.5 text-right text-2xs tabular-nums text-fg-4">
                          {line.newLine ?? ''}
                        </span>
                        <span
                          className={cn(
                            'w-5 shrink-0 select-none text-center',
                            line.kind === 'add' ? 'text-success' : line.kind === 'del' ? 'text-danger' : 'text-fg-4',
                          )}
                        >
                          {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}
                        </span>
                        {html !== null && html !== undefined ? (
                          <span
                            className="whitespace-pre pr-4 text-fg"
                            dangerouslySetInnerHTML={{ __html: html || ' ' }}
                          />
                        ) : (
                          <span
                            className={cn(
                              'whitespace-pre pr-4',
                              line.kind === 'add' || line.kind === 'del' ? 'text-fg' : 'text-fg-2',
                            )}
                          >
                            {line.text || ' '}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex h-full min-h-36 items-center justify-center"><EmptyState title={t`无文本差异`} /></div>
          )}
        </div>
      </div>
    </div>
  );
}
