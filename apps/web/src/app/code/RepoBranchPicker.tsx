import { useEffect, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { CodeBranch } from '@contracts';
import { IconCheck, IconChevronDown, IconGitBranch } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, Spinner } from '@/components/ui/controls';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SearchField } from '@/components/ui/search-field';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { cn } from '@/lib/utils';

export function RepoBranchPicker({
  providerId,
  repoPath,
  value,
  branches,
  loadingBranches = false,
  onChange,
}: {
  providerId: string;
  repoPath: string;
  value: string;
  branches: CodeBranch[];
  loadingBranches?: boolean;
  onChange: (branch: string) => void;
}) {
  const { t } = useLingui();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [remote, setRemote] = useState<CodeBranch[]>();
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!open) {
      setFilter('');
      setRemote(undefined);
      setSearching(false);
      return;
    }
    const q = filter.trim();
    if (!q) {
      setRemote(undefined);
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setSearching(true);
      api.codeHostingRepoBranches({ provider: providerId, repo: repoPath, q, limit: 50 }, controller.signal)
        .then((res) => { if (!controller.signal.aborted) setRemote(res.branches); })
        .catch(() => undefined)
        .finally(() => { if (!controller.signal.aborted) setSearching(false); });
    }, 240);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [filter, open, providerId, repoPath]);

  const items = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const base = remote ?? branches;
    const seen = new Set<string>();
    const out: CodeBranch[] = [];
    for (const item of base) {
      if (!item.name || seen.has(item.name)) continue;
      if (!remote && q && !item.name.toLowerCase().includes(q)) continue;
      seen.add(item.name);
      out.push(item);
    }
    return out;
  }, [branches, filter, remote]);

  const label = value || 'HEAD';

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip label={label} disabled={open}>
        <PopoverTrigger asChild>
          <Button
            variant="secondary"
            size="sm"
            aria-label={t`分支`}
            className="max-w-72 justify-between gap-2 font-mono text-xs sm:max-w-96"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <IconGitBranch className="size-3.5 shrink-0 text-fg-3" />
              <span className="truncate">{label}</span>
            </span>
            <IconChevronDown className="size-3.5 shrink-0 text-fg-4" />
          </Button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent className="w-80 p-0 sm:w-[440px]" align="start">
        <div className="flex items-center gap-2 border-b border-line p-2">
          <SearchField
            value={filter}
            onChange={setFilter}
            aria-label={t`搜索分支`}
            placeholder={t`搜索分支…`}
            className="flex-1"
            autoFocus
          />
          {searching && <Spinner className="size-3.5 shrink-0" />}
        </div>
        <div className="max-h-80 overflow-y-auto py-1">
          {(loadingBranches || searching) && !items.length ? (
            <div className="flex h-20 items-center justify-center"><Spinner /></div>
          ) : items.length === 0 ? (
            <div className="px-3 py-6 text-center text-xs text-fg-4"><Trans>未找到匹配分支</Trans></div>
          ) : (
            items.map((branch) => {
              const selected = branch.name === value;
              return (
                <button
                  key={branch.name}
                  type="button"
                  onClick={() => { onChange(branch.name); setOpen(false); }}
                  className={cn(
                    'flex w-full items-start gap-2 px-3 py-1.5 text-left text-xs transition-colors',
                    selected ? 'bg-active text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg',
                  )}
                >
                  <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center">
                    {selected && <IconCheck className="size-3.5 text-accent" />}
                  </span>
                  <span className="min-w-0 flex-1 break-all font-mono leading-snug">{branch.name}</span>
                  {branch.isDefault && <Badge className="shrink-0"><Trans>默认</Trans></Badge>}
                </button>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
