import { useEffect, useRef } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { EditorSelection, type EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import {
  SearchQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery, replaceAll, replaceNext, selectMatches,
  setSearchQuery,
} from '@codemirror/search';
import {
  IconArrowDown, IconArrowUp, IconCaseSensitive, IconChevronRight, IconRegex, IconWholeWord, IconX,
} from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { isApplePlatform } from '@/lib/platform';
import { cn } from '@/lib/utils';
import { isComposingKey } from '../session/composerKeyboard';

export const SEARCH_SCROLL_MARGIN = 72;
const MAX_MATCH_COUNT = 999;

/** Hides the empty sentinel panel container and replaces `@codemirror/search`'s neon highlights with theme tokens. */
export const codeSearchTheme = EditorView.theme({
  '.cm-panels-top:has(> .cm-search-sentinel:only-child)': { display: 'none' },
  '.cm-search-sentinel': { display: 'none' },
  '&.cm-editor .cm-searchMatch': { backgroundColor: 'var(--warning-soft)', borderRadius: '2px' },
  '&.cm-editor .cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in srgb, var(--warning) 32%, transparent)',
    outline: '1px solid var(--warning)',
    borderRadius: '2px',
  },
});

export interface SearchMatchSummary {
  total: number;
  /** 0-based index of the match equal to the editor's main selection, or -1 if none. */
  current: number;
  capped: boolean;
  error?: string | undefined;
}

/** Counts matches for `query` in `state` up to `limit`, recording which match the main selection sits on. */
export function countSearchMatches(state: EditorState, query: SearchQuery, limit = MAX_MATCH_COUNT): SearchMatchSummary {
  if (!query.search) return { total: 0, current: -1, capped: false };
  if (!query.valid) {
    let error: string | undefined;
    if (query.regexp) {
      try {
        new RegExp(query.search, query.caseSensitive ? 'u' : 'iu');
      } catch (caught) {
        error = caught instanceof Error ? caught.message : undefined;
      }
    }
    return { total: 0, current: -1, capped: false, error };
  }
  const main = state.selection.main;
  const cursor = query.getCursor(state);
  let total = 0;
  let current = -1;
  let prevFrom = -1;
  let prevTo = -1;
  for (let step = cursor.next(); !step.done; step = cursor.next()) {
    const { from, to } = step.value;
    if (from === prevFrom && to === prevTo) break;
    prevFrom = from;
    prevTo = to;
    if (total >= limit) return { total: limit, current, capped: true };
    if (current < 0 && from === main.from && to === main.to) current = total;
    total++;
  }
  return { total, current, capped: false };
}

/** Scrolls to the nearest match starting at or after the current selection start, wrapping around the document. */
function jumpToNearestMatch(view: EditorView, query: SearchQuery): void {
  if (!query.valid) return;
  const { state } = view;
  const anchor = state.selection.main.from;
  let step = query.getCursor(state, anchor).next();
  if (step.done && anchor > 0) step = query.getCursor(state, 0).next();
  if (step.done || !step.value) return;
  const { from, to } = step.value;
  if (state.selection.main.from === from && state.selection.main.to === to) return;
  view.dispatch({
    selection: EditorSelection.single(from, to),
    effects: EditorView.scrollIntoView(EditorSelection.range(from, to), { y: 'nearest', yMargin: SEARCH_SCROLL_MARGIN }),
    userEvent: 'select.search',
  });
}

export interface CodeSearchSnapshot {
  query: SearchQuery;
  summary: SearchMatchSummary;
}

interface Props {
  view: EditorView;
  editable: boolean;
  snapshot: CodeSearchSnapshot;
  replaceOpen: boolean;
  onReplaceOpenChange: (open: boolean) => void;
  focusRequest: { target: 'find' | 'replace'; token: number };
}

const REPLACE_KBD = isApplePlatform ? '⌥⌘F' : 'Ctrl+H';
const REPLACE_ALL_KBD = isApplePlatform ? '⌘↵' : 'Ctrl+↵';

/**
 * Floating find & replace bar for `CodeView`, driven by `@codemirror/search`'s state and commands
 * while matching the workbench's floating search surfaces (`TerminalSearchBar`, `TranscriptFindBar`).
 */
export function CodeSearchBar({
  view, editable, snapshot, replaceOpen, onReplaceOpenChange, focusRequest,
}: Props) {
  const { t } = useLingui();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const handledFocus = useRef(0);
  const { query, summary } = snapshot;

  useEffect(() => {
    if (!editable && replaceOpen) onReplaceOpenChange(false);
  }, [editable, replaceOpen, onReplaceOpenChange]);

  useEffect(() => {
    if (focusRequest.token === handledFocus.current) return;
    handledFocus.current = focusRequest.token;
    const target = focusRequest.target === 'replace' && editable && replaceOpen && query.search
      ? replaceInputRef.current
      : searchInputRef.current;
    target?.focus();
    target?.select();
  }, [focusRequest, editable, replaceOpen, query.search]);

  const commitQuery = (patch: Partial<ConstructorParameters<typeof SearchQuery>[0]>, incremental: boolean) => {
    const current = getSearchQuery(view.state);
    const next = new SearchQuery({
      search: patch.search ?? current.search,
      replace: patch.replace ?? current.replace,
      caseSensitive: patch.caseSensitive ?? current.caseSensitive,
      wholeWord: patch.wholeWord ?? current.wholeWord,
      regexp: patch.regexp ?? current.regexp,
      literal: true,
    });
    view.dispatch({ effects: setSearchQuery.of(next) });
    if (incremental) jumpToNearestMatch(view, next);
  };

  const toggleOption = (key: 'caseSensitive' | 'wholeWord' | 'regexp') => {
    const current = getSearchQuery(view.state);
    commitQuery({ [key]: !current[key] }, true);
    searchInputRef.current?.focus();
  };

  const close = () => {
    closeSearchPanel(view);
    view.focus();
  };

  const goNext = () => { findNext(view); };
  const goPrevious = () => { findPrevious(view); };
  const selectAll = () => {
    if (selectMatches(view)) view.focus();
  };
  const runReplaceNext = () => {
    if (!editable) return;
    replaceNext(view);
  };
  const runReplaceAll = () => {
    if (!editable) return;
    replaceAll(view);
  };

  const onBarKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isComposingKey(event.nativeEvent)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    const mod = isApplePlatform ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (mod && !event.shiftKey && !event.altKey && event.code === 'KeyF') {
      event.preventDefault();
      event.stopPropagation();
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
      return;
    }
    const isReplaceShortcut = isApplePlatform
      ? event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && event.code === 'KeyF'
      : event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.code === 'KeyH';
    if (isReplaceShortcut) {
      event.preventDefault();
      event.stopPropagation();
      if (editable) {
        onReplaceOpenChange(true);
        requestAnimationFrame(() => {
          const field = query.search ? replaceInputRef.current : searchInputRef.current;
          field?.focus();
          field?.select();
        });
      }
      return;
    }
    if ((mod && !event.altKey && event.code === 'KeyG') || (!event.metaKey && !event.ctrlKey && !event.altKey && event.key === 'F3')) {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) goPrevious(); else goNext();
      return;
    }
    // ⌥C, ⌥W, ⌥X toggle options by physical key (matching SearchDialog), since ⌥ alters `event.key` on macOS.
    if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      const option = event.code === 'KeyC' ? 'caseSensitive'
        : event.code === 'KeyW' ? 'wholeWord'
        : event.code === 'KeyX' ? 'regexp'
        : undefined;
      if (option) {
        event.preventDefault();
        event.stopPropagation();
        toggleOption(option);
      }
    }
  };

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isComposingKey(event.nativeEvent) || event.key !== 'Enter') return;
    event.preventDefault();
    if (event.altKey && !event.metaKey && !event.ctrlKey) selectAll();
    else if (event.shiftKey) goPrevious();
    else goNext();
  };

  const onReplaceKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isComposingKey(event.nativeEvent) || event.key !== 'Enter') return;
    event.preventDefault();
    const mod = isApplePlatform ? event.metaKey : event.ctrlKey;
    if (mod || event.altKey) runReplaceAll();
    else if (!event.shiftKey) runReplaceNext();
  };

  const hasError = Boolean(summary.error);
  const hasMatches = Boolean(query.search && !hasError && summary.total > 0);
  const totalLabel = summary.capped ? `${summary.total}+` : String(summary.total);
  const counterText = !query.search
    ? ''
    : hasError || summary.total === 0
      ? '0/0'
      : summary.current >= 0
        ? `${summary.current + 1}/${totalLabel}`
        : totalLabel;

  return (
    <div
      role="search"
      aria-label={t`在文件中查找`}
      onKeyDown={onBarKeyDown}
      className="absolute top-2 right-3 z-20 flex max-w-[calc(100%-1.5rem)] flex-col gap-1 rounded-lg border border-line bg-elevated/92 p-1 shadow-pop backdrop-blur-md max-md:left-3"
    >
      <div className="flex items-center gap-1">
        {editable && (
          <Tip label={replaceOpen ? t`收起替换` : t`展开替换`} kbd={REPLACE_KBD}>
            <Button
              size="icon-xs"
              variant="quiet"
              aria-label={replaceOpen ? t`收起替换` : t`展开替换`}
              aria-expanded={replaceOpen}
              onClick={() => onReplaceOpenChange(!replaceOpen)}
            >
              <IconChevronRight
                className={cn(
                  'transition-transform duration-[var(--duration-fast)] ease-[var(--ease-standard)]',
                  replaceOpen && 'rotate-90',
                )}
              />
            </Button>
          </Tip>
        )}
        <div
          className={cn(
            'flex h-7 min-w-0 flex-1 items-center gap-0.5 rounded-control border bg-bg/70 pl-2 pr-0.5 transition-[border-color,box-shadow]',
            hasError
              ? 'border-danger focus-within:border-danger focus-within:ring-2 focus-within:ring-danger/20'
              : 'border-line-strong focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/15',
          )}
        >
          <input
            ref={searchInputRef}
            type="text"
            value={query.search}
            onChange={(event) => commitQuery({ search: event.target.value }, true)}
            onKeyDown={onSearchKeyDown}
            placeholder={t`查找`}
            aria-label={t`查找`}
            aria-invalid={hasError || undefined}
            spellCheck={false}
            autoComplete="off"
            className="h-full w-44 min-w-0 flex-1 bg-transparent font-mono text-xs text-fg outline-none placeholder:font-sans placeholder:text-fg-4 max-md:w-28"
          />
          <Tip label={t`区分大小写`} kbd="⌥C">
            <Button
              size="icon-xs"
              variant={query.caseSensitive ? 'secondary' : 'quiet'}
              aria-label={t`区分大小写`}
              aria-pressed={query.caseSensitive}
              onClick={() => toggleOption('caseSensitive')}
            >
              <IconCaseSensitive />
            </Button>
          </Tip>
          <Tip label={t`全词匹配`} kbd="⌥W">
            <Button
              size="icon-xs"
              variant={query.wholeWord ? 'secondary' : 'quiet'}
              aria-label={t`全词匹配`}
              aria-pressed={query.wholeWord}
              onClick={() => toggleOption('wholeWord')}
            >
              <IconWholeWord />
            </Button>
          </Tip>
          <Tip label={summary.error ? `${t`正则表达式`} · ${summary.error}` : t`正则表达式`} kbd="⌥X">
            <Button
              size="icon-xs"
              variant={query.regexp ? 'secondary' : 'quiet'}
              aria-label={t`正则表达式`}
              aria-pressed={query.regexp}
              onClick={() => toggleOption('regexp')}
              className={cn(hasError && 'text-danger hover:text-danger')}
            >
              <IconRegex />
            </Button>
          </Tip>
        </div>
        {counterText && (
          <span
            role="status"
            aria-live="polite"
            className={cn(
              'shrink-0 px-1 text-xs tabular-nums',
              hasError || summary.total === 0 ? 'text-danger' : 'text-fg-3',
            )}
          >
            {counterText}
          </span>
        )}
        <Tip label={t`上一个匹配`} kbd="⇧↵">
          <Button
            size="icon-xs"
            variant="quiet"
            aria-label={t`上一个匹配`}
            disabled={!hasMatches}
            onClick={goPrevious}
          >
            <IconArrowUp />
          </Button>
        </Tip>
        <Tip label={t`下一个匹配`} kbd="↵">
          <Button
            size="icon-xs"
            variant="quiet"
            aria-label={t`下一个匹配`}
            disabled={!hasMatches}
            onClick={goNext}
          >
            <IconArrowDown />
          </Button>
        </Tip>
        <Tip label={t`关闭查找`} kbd="Esc">
          <Button
            size="icon-xs"
            variant="quiet"
            aria-label={t`关闭查找`}
            onClick={close}
          >
            <IconX />
          </Button>
        </Tip>
      </div>
      {editable && replaceOpen && (
        <div className="flex items-center gap-1 pl-7">
          <div className="flex h-7 min-w-0 flex-1 items-center rounded-control border border-line-strong bg-bg/70 px-2 transition-[border-color,box-shadow] focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/15">
            <input
              ref={replaceInputRef}
              type="text"
              value={query.replace}
              onChange={(event) => commitQuery({ replace: event.target.value }, false)}
              onKeyDown={onReplaceKeyDown}
              placeholder={t`替换为`}
              aria-label={t`替换为`}
              spellCheck={false}
              autoComplete="off"
              className="h-full w-44 min-w-0 flex-1 bg-transparent font-mono text-xs text-fg outline-none placeholder:font-sans placeholder:text-fg-4 max-md:w-28"
            />
          </div>
          <Tip label={t`替换当前匹配`} kbd="↵">
            <Button
              size="xs"
              variant="secondary"
              disabled={!hasMatches}
              onClick={runReplaceNext}
            >
              <Trans>替换</Trans>
            </Button>
          </Tip>
          <Tip label={t`替换全部匹配`} kbd={REPLACE_ALL_KBD}>
            <Button
              size="xs"
              variant="ghost"
              disabled={!hasMatches}
              onClick={runReplaceAll}
            >
              <Trans>全部</Trans>
            </Button>
          </Tip>
        </div>
      )}
    </div>
  );
}
