import { useId, useMemo, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { IconChevronDown, IconFolder } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { EmptyState } from '@/components/ui/controls';
import { listRowClass } from '@/components/ui/list-row';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SearchField } from '@/components/ui/search-field';
import type { ProjectRecord } from '@/lib/api';
import { matchCommands, type CommandCandidate } from '@/lib/command-search';

const PAGE_SIZE = 8;

export function FileHistoryProjectPicker({ label, projects, selected, disabled, onChange }: {
  label: string;
  projects: ProjectRecord[];
  selected: string[];
  disabled: boolean;
  onChange: (ids: string[]) => void;
}) {
  const { t } = useLingui();
  const summaryId = useId();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [selectedOnOpen, setSelectedOnOpen] = useState<string[]>([]);
  const selectedIds = useMemo(() => new Set(selected), [selected]);
  const options = useMemo(() => {
    const initiallySelected = new Set(selectedOnOpen);
    const candidates: CommandCandidate[] = projects.map(project => ({
      id: project.id, label: project.name, kind: 'project', keywords: project.cwd, detail: project.cwd,
    }));
    // Keep checked projects easy to find without moving rows as the user checks them.
    return candidates.sort((a, b) => Number(initiallySelected.has(b.id)) - Number(initiallySelected.has(a.id)) || a.label.localeCompare(b.label));
  }, [projects, selectedOnOpen]);
  const results = useMemo(() => matchCommands(options, query), [options, query]);
  const pages = Math.ceil(results.length / PAGE_SIZE);
  const currentPage = Math.max(0, Math.min(page, pages - 1));
  const search = t`搜索项目`;
  const single = selected.length === 1 ? options.find(option => option.id === selected[0]) : undefined;

  return <Popover onOpenChange={open => {
    if (open) {
      setSelectedOnOpen(selected);
      setQuery('');
      setPage(0);
    }
  }}>
    <PopoverTrigger asChild>
      <Button size="sm" variant="secondary" className="w-44 justify-between max-md:w-full no-hover:h-11" aria-label={label} aria-describedby={summaryId} disabled={disabled}>
        <span className="min-w-0 truncate" id={summaryId}>{single?.label ?? (selected.length ? t`已选 ${selected.length} 个` : t`选择项目…`)}</span><IconChevronDown aria-hidden />
      </Button>
    </PopoverTrigger>
    <PopoverContent align="end" mobileSheet aria-label={label} className="w-80 p-2">
      <SearchField aria-label={search} placeholder={search} value={query} onChange={text => { setQuery(text); setPage(0); }} />
      <div className="mt-1 max-h-64 overflow-y-auto" key={`${query}:${currentPage}`}>
        {results.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE).map(option => (
          <label key={option.id} className={listRowClass}>
            <Checkbox checked={selectedIds.has(option.id)} disabled={disabled}
              onCheckedChange={checked => onChange(checked === true ? [...selected, option.id] : selected.filter(id => id !== option.id))} />
            <IconFolder aria-hidden className="size-4 text-fg-3" />
            <span className="min-w-0 flex-1 py-1">
              <span className="block truncate">{option.label}</span>
              <span className="block truncate text-xs text-fg-3">{option.detail}</span>
            </span>
          </label>
        ))}
        {results.length === 0 && <EmptyState title={options.length ? t`没有匹配的项目` : t`还没有项目`} className="py-4" />}
      </div>
      {pages > 1 && <div className="mt-1 flex items-center justify-between gap-2 edge-t pt-1">
        <Button size="xs" variant="quiet" className="no-hover:h-11" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{t`上一页`}</Button>
        <span className="text-xs tabular-nums text-fg-3" role="status">{currentPage + 1} / {pages}</span>
        <Button size="xs" variant="quiet" className="no-hover:h-11" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>{t`下一页`}</Button>
      </div>}
    </PopoverContent>
  </Popover>;
}
