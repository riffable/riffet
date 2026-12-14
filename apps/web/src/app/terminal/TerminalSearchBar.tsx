import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { useLingui } from '@lingui/react/macro';
import { SearchAddon } from '@xterm/addon-search';
import type { ITheme, Terminal } from '@xterm/xterm';
import { IconArrowDown, IconArrowUp, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { api, HttpError } from '@/lib/api';
import { cn } from '@/lib/utils';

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

export function TerminalSearchBar({
  terminalId, query, caseSensitive, wholeWord, regex, resultIndex, resultCount,
  onQueryChange, onToggleCaseSensitive, onToggleWholeWord, onToggleRegex, onNext, onPrevious, onClose,
}: Props) {
  const { t } = useLingui();
  const inputRef = useRef<HTMLInputElement>(null);
  const [serverResult, setServerResult] = useState<{ terminalId: string; query: string; count: number }>();
  const unsupportedRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  useEffect(() => {
    if (!query || query.length > 512 || regex || caseSensitive || wholeWord || unsupportedRef.current === terminalId) return;
    const request = new AbortController();
    const timer = window.setTimeout(() => {
      // The server counts all hits independently of the number of positions it returns.
      void api.searchTerminal(terminalId, query, 1, request.signal).then((result) => {
        if (!request.signal.aborted) setServerResult({ terminalId, query, count: result.totalMatches });
      }, (error: unknown) => {
        if (!request.signal.aborted && error instanceof HttpError && error.status === 404) unsupportedRef.current = terminalId;
      });
    }, 180);
    return () => { window.clearTimeout(timer); request.abort(); };
  }, [terminalId, query, regex, caseSensitive, wholeWord]);

  const counter = !query ? '' : resultCount === 0 ? '0/0' : resultIndex >= 0 ? `${resultIndex + 1}/${resultCount}` : `${resultCount}+`;
  const serverCount = !regex && !caseSensitive && !wholeWord && serverResult?.terminalId === terminalId && serverResult.query === query
    ? serverResult.count : 0;

  return (
    <div
      role="search"
      aria-label={t`在终端中查找`}
      className="absolute top-2 right-3 left-3 z-20 ml-auto flex w-fit max-w-full items-center gap-1 rounded-lg border border-line bg-elevated/92 p-1 shadow-pop backdrop-blur-md"
    >
      <Input
        ref={inputRef}
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') { event.preventDefault(); onClose(); }
          else if (event.key === 'Enter') { event.preventDefault(); if (event.shiftKey) onPrevious(); else onNext(); }
        }}
        placeholder={t`查找`}
        aria-label={t`查找内容`}
        className="h-7 w-44 min-w-0 border-0 bg-transparent px-2 text-xs shadow-none focus-visible:ring-0"
      />
      {counter && (
        <span className={cn('shrink-0 px-1 text-xs tabular-nums', resultCount === 0 && !serverCount ? 'text-danger' : 'text-fg-3')}>
          {counter}
        </span>
      )}
      {serverCount > resultCount && (
        <Tip label={t`完整回看记录中有 ${serverCount} 个匹配`}>
          <span role="status" aria-label={t`完整回看记录中有 ${serverCount} 个匹配`} className="shrink-0 text-xs tabular-nums text-fg-3">
            {t`共 ${serverCount} 个`}
          </span>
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
        <Button size="icon-xs" variant="quiet" aria-label={t`上一个匹配`} disabled={!query} onClick={onPrevious}>
          <IconArrowUp />
        </Button>
      </Tip>
      <Tip label={t`下一个匹配`}>
        <Button size="icon-xs" variant="quiet" aria-label={t`下一个匹配`} disabled={!query} onClick={onNext}>
          <IconArrowDown />
        </Button>
      </Tip>
      <Tip label={t({ message: '关闭查找', context: 'terminal-search' })}>
        <Button size="icon-xs" variant="quiet" aria-label={t({ message: '关闭查找', context: 'terminal-search' })} onClick={onClose}>
          <IconX />
        </Button>
      </Tip>
    </div>
  );
}
