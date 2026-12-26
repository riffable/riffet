import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useLingui } from '@lingui/react/macro';
import { SearchAddon } from '@xterm/addon-search';
import type { ITheme, Terminal } from '@xterm/xterm';
import { IconArrowDown, IconArrowUp, IconHistory, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Input, Spinner } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { api, HttpError, type TerminalSearchResult } from '@/lib/api';
import { cn } from '@/lib/utils';
import { isComposingKey } from '../session/composerKeyboard';

interface Props {
  terminalId: string;
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  resultIndex: number;
  resultCount: number;
  onQueryChange: (value: string) => void;
  onToggleCaseSensitive: () => void;
  onToggleWholeWord: () => void;
  onToggleRegex: () => void;
  onNext: () => void;
  onPrevious: () => void;
  onClose: () => void;
}

/** Search state stays with the emulator when its bar or shell tab is hidden. */
export function useTerminalSearch(palette: ITheme, terminal: RefObject<Terminal | null>) {
  const addon = useRef<SearchAddon | null>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [results, setResults] = useState({ index: -1, count: 0 });
  const attach = useCallback((term: Terminal) => {
    const search = new SearchAddon();
    term.loadAddon(search);
    addon.current = search;
    const subscription = search.onDidChangeResults(({ resultIndex, resultCount }) => setResults({ index: resultIndex, count: resultCount }));
    return () => { subscription.dispose(); addon.current = null; };
  }, []);
  const run = useCallback((direction: 'next' | 'previous') => {
    const search = addon.current;
    if (!search) return;
    if (!query) {
      search.clearDecorations();
      setResults({ index: -1, count: 0 });
      return;
    }
    const highlight = palette.yellow ?? palette.foreground ?? 'currentColor';
    const options = {
      caseSensitive, wholeWord, regex, decorations: {
        matchBackground: palette.selectionBackground,
        matchOverviewRuler: highlight,
        activeMatchBackground: highlight,
        activeMatchColorOverviewRuler: highlight,
      },
    };
    if (direction === 'next') search.findNext(query, options);
    else search.findPrevious(query, options);
  }, [caseSensitive, palette.foreground, palette.selectionBackground, palette.yellow, query, regex, wholeWord]);
  useEffect(() => { if (open) run('next'); }, [open, run]);
  const close = () => {
    setOpen(false);
    addon.current?.clearDecorations();
    setResults({ index: -1, count: 0 });
    terminal.current?.focus();
  };
  const bar: Omit<Props, 'terminalId'> = {
    query, caseSensitive, wholeWord, regex, resultIndex: results.index, resultCount: results.count,
    onQueryChange: setQuery,
    onToggleCaseSensitive: () => setCaseSensitive((value) => !value),
    onToggleWholeWord: () => setWholeWord((value) => !value),
    onToggleRegex: () => setRegex((value) => !value),
    onNext: () => run('next'),
    onPrevious: () => run('previous'),
    onClose: close,
  };
  return { open, setOpen, close, attach, bar };
}

type HistoryMatch = TerminalSearchResult['matches'][number];

async function searchHistory(terminalId: string, query: string, signal: AbortSignal) {
  const result = await api.searchTerminal(terminalId, query, undefined, signal);
  if (signal.aborted || result.activeScreen !== 'primary' || !result.truncated || !result.matches.length) return result;
  // The host returns newest matches first. Request the remainder up to the server's own cap.
  return api.searchTerminal(terminalId, query, result.totalMatches, signal).catch(() => result);
}

function HistoryPreview({ terminalId, query, match }: { terminalId: string; query: string; match: HistoryMatch }) {
  const { t } = useLingui();
  const [lines, setLines] = useState<{ before: string; hit: string; after: string } | null>();
  useEffect(() => {
    const request = new AbortController();
    const startRow = Math.max(0, match.startRow - 2);
    void api.readTerminalScrollback(terminalId, {
      screen: 'primary', startRow, rowCount: match.endRow - startRow + 3,
      // Spaces at a soft wrap can be part of the match.
      mode: 'plain', unwrap: false, trim: false,
    }, request.signal).then(page => {
      if (request.signal.aborted) return;
      const rows = page.data.split(/\r?\n/);
      const first = match.startRow - page.startRow;
      const end = match.endRow - page.startRow + 1;
      // Rows may have been evicted or reflowed since search. Never show an unrelated line.
      const hit = rows.slice(first, end).join('');
      if (first < 0 || end > page.returnedRows || !hit.toLowerCase().includes(query.toLowerCase())) {
        setLines(null);
        return;
      }
      setLines({ before: rows.slice(0, first).join('\n'), hit, after: rows.slice(end).join('\n') });
    }, () => { if (!request.signal.aborted) setLines(null); });
    return () => request.abort();
  }, [terminalId, query, match]);

  return (
    <div role="status" className="min-h-0 overflow-auto px-2 py-1 text-xs text-fg-2">
      {lines === undefined ? <Spinner className="size-4" /> : lines === null ? t`回看记录不可用` : (
        <pre className="select-text font-mono whitespace-pre-wrap break-all">
          {lines.before && lines.before + '\n'}<mark className="bg-warning-soft text-fg">{lines.hit}</mark>{lines.after && '\n' + lines.after}
        </pre>
      )}
    </div>
  );
}

export function TerminalSearchBar({
  terminalId, query, caseSensitive, wholeWord, regex, resultIndex, resultCount,
  onQueryChange, onToggleCaseSensitive, onToggleWholeWord, onToggleRegex, onNext, onPrevious, onClose,
}: Props) {
  const { t } = useLingui();
  const inputRef = useRef<HTMLInputElement>(null);
  const [serverResult, setServerResult] = useState<{
    terminalId: string; query: string; count: number; matches: HistoryMatch[]; truncated: boolean; index: number; expanded: boolean;
  }>();
  const unsupportedRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    setServerResult(undefined);
    if (!query || query.length > 512 || regex || caseSensitive || wholeWord || unsupportedRef.current === terminalId) return;
    const request = new AbortController();
    const timer = window.setTimeout(() => {
      void searchHistory(terminalId, query, request.signal).then(result => {
        if (request.signal.aborted || result.activeScreen !== 'primary') return;
        // Only the host's history is readable by range. A preview highlights the whole matched line.
        const matches = result.matches.filter(hit => hit.viewportEndRow == null)
          .sort((a, b) => a.startRow - b.startRow || a.endRow - b.endRow)
          .filter((hit, i, all) => !i || hit.startRow !== all[i - 1]!.startRow || hit.endRow !== all[i - 1]!.endRow);
        setServerResult({ terminalId, query, count: result.totalMatches, matches, truncated: result.truncated, index: 0, expanded: false });
      }, (error: unknown) => {
        if (!request.signal.aborted && error instanceof HttpError && error.status === 404) unsupportedRef.current = terminalId;
      });
    }, 180);
    return () => { window.clearTimeout(timer); request.abort(); };
  }, [terminalId, query, regex, caseSensitive, wholeWord]);

  const history = !regex && !caseSensitive && !wholeWord && serverResult?.terminalId === terminalId
    && serverResult.query === query && serverResult.count > resultCount && serverResult.matches.length ? serverResult : undefined;
  const preview = history && (resultCount === 0 || history.expanded) ? history : undefined;
  const counter = preview ? `${preview.index + 1}/${preview.matches.length}${preview.truncated ? '+' : ''}`
    : !query ? '' : resultCount === 0 ? '0/0' : resultIndex >= 0 ? `${resultIndex + 1}/${resultCount}` : `${resultCount}+`;
  const move = (direction: number) => {
    if (!preview) return direction === 1 ? onNext() : onPrevious();
    setServerResult(current => current && current.matches === preview.matches
      ? { ...current, index: (current.index + direction + current.matches.length) % current.matches.length } : current);
  };
  const serverCount = history?.count ?? 0;
  const historyLabel = t`完整回看记录中有 ${serverCount} 个匹配`;

  return (
    <div
      role="search"
      aria-label={t`在终端中查找`}
      className="absolute top-2 right-3 left-3 z-20 ml-auto flex max-h-full w-fit max-w-full flex-col gap-1 rounded-lg border border-line bg-elevated/92 p-1 shadow-pop backdrop-blur-md"
    >
      <div className="flex shrink-0 flex-wrap items-center gap-1">
        <Input
          ref={inputRef}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (isComposingKey(event.nativeEvent)) return;
            if (event.key === 'Escape') { event.preventDefault(); onClose(); }
            else if (event.key === 'Enter') { event.preventDefault(); move(event.shiftKey ? -1 : 1); }
          }}
          placeholder={t`查找`}
          aria-label={t`查找内容`}
          className="h-7 w-44 min-w-24 flex-1 border-0 bg-transparent px-2 text-xs shadow-none focus-visible:ring-0"
        />
        {counter && (
          <span className={cn('shrink-0 px-1 text-xs tabular-nums', resultCount === 0 && !preview ? 'text-danger' : 'text-fg-3')}>
            {counter}
          </span>
        )}
        {history && (
          <Tip label={historyLabel}>
            {resultCount === 0 ? <span role="img" aria-label={historyLabel} className="px-1 text-fg-3"><IconHistory className="size-3.5" /></span> : (
              <Button size="icon-xs" variant={preview ? 'secondary' : 'quiet'} aria-label={historyLabel} aria-pressed={!!preview}
                onClick={() => setServerResult({ ...history, expanded: !history.expanded })}>
                <IconHistory />
              </Button>
            )}
          </Tip>
        )}
        <Tip label={t`区分大小写`}>
          <Button
            size="icon-xs"
            variant={caseSensitive ? 'secondary' : 'quiet'}
            aria-label={t`区分大小写`}
            aria-pressed={caseSensitive}
            onClick={onToggleCaseSensitive}
            className="font-mono text-xs"
          >Aa</Button>
        </Tip>
        <Tip label={t`全词匹配`}>
          <Button
            size="icon-xs"
            variant={wholeWord ? 'secondary' : 'quiet'}
            aria-label={t`全词匹配`}
            aria-pressed={wholeWord}
            onClick={onToggleWholeWord}
            className="font-mono text-xs"
          >ab</Button>
        </Tip>
        <Tip label={t`正则表达式`}>
          <Button
            size="icon-xs"
            variant={regex ? 'secondary' : 'quiet'}
            aria-label={t`正则表达式`}
            aria-pressed={regex}
            onClick={onToggleRegex}
            className="font-mono text-xs"
          >.*</Button>
        </Tip>
        <Tip label={t`上一个匹配`}>
          <Button size="icon-xs" variant="quiet" aria-label={t`上一个匹配`} disabled={!query} onClick={() => move(-1)}>
            <IconArrowUp />
          </Button>
        </Tip>
        <Tip label={t`下一个匹配`}>
          <Button size="icon-xs" variant="quiet" aria-label={t`下一个匹配`} disabled={!query} onClick={() => move(1)}>
            <IconArrowDown />
          </Button>
        </Tip>
        <Tip label={t({ message: '关闭查找', context: 'terminal-search' })}>
          <Button size="icon-xs" variant="quiet" aria-label={t({ message: '关闭查找', context: 'terminal-search' })} onClick={onClose}>
            <IconX />
          </Button>
        </Tip>
      </div>
      {preview && <HistoryPreview key={JSON.stringify([terminalId, query, preview.index])}
        terminalId={terminalId} query={query} match={preview.matches[preview.index]!} />}
    </div>
  );
}
