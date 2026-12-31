import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { CodeLocation, FilePreview } from '@contracts';
import { usePluginHost } from '@riffet/plugin-web';
import { cn } from './cn';
import { dirName, fileName, type CodeApi } from './data';
import type { Messages } from './messages';
import type { Place } from './SearchDialog';
import { readFilePreview } from './SymbolHoverCard';

const VIEWPORT_MARGIN = 12;
const CONTEXT_BEFORE = 6;
const CONTEXT_AFTER = 10;

export interface DefinitionPeekProps {
  api: CodeApi;
  projectId?: string;
  word: string;
  locations: readonly CodeLocation[];
  point: { x: number; y: number };
  messages: Messages;
  onPick(place: Place): void;
  onOpenInFind(): void;
  onClose(): void;
}

/**
 * Inline multi-definition peek popup near the caret (IntelliJ / VS Code style): lists all candidate
 * declarations alongside a live surrounding code preview, with full keyboard navigation (↑/↓/Enter/Esc)
 * and a button to move results into the Find tool window.
 */
export function DefinitionPeek({ api, projectId, word, locations, point, messages: m, onPick, onOpenInFind, onClose }: DefinitionPeekProps) {
  const { ui } = usePluginHost();
  const X = ui.icon('x');
  const Search = ui.icon('search');
  const ArrowUpRight = ui.icon('arrow-up-right');

  const panelRef = useRef<HTMLDivElement>(null);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [preview, setPreview] = useState<{ path: string; file?: FilePreview; loading: boolean }>({ path: '', loading: false });
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: point.x, top: point.y + 18 });

  const boundedIdx = locations.length ? Math.min(selectedIdx, locations.length - 1) : -1;
  const current = boundedIdx >= 0 ? locations[boundedIdx] : undefined;

  useEffect(() => { setSelectedIdx(0); }, [locations]);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [onClose]);

  useEffect(() => {
    if (!current) return;
    const controller = new AbortController();
    setPreview({ path: current.path, loading: true });
    readFilePreview(api, current.path, controller.signal, projectId).then(
      (file) => { if (!controller.signal.aborted) setPreview({ path: current.path, file, loading: false }); },
      () => { if (!controller.signal.aborted) setPreview({ path: current.path, loading: false }); },
    );
    return () => controller.abort();
  }, [api, projectId, current?.path]);

  useLayoutEffect(() => {
    const element = panelRef.current;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = point.x;
    if (left + rect.width > vw - VIEWPORT_MARGIN) left = Math.max(VIEWPORT_MARGIN, vw - rect.width - VIEWPORT_MARGIN);
    if (left < VIEWPORT_MARGIN) left = VIEWPORT_MARGIN;
    let top = point.y + 18;
    if (top + rect.height > vh - VIEWPORT_MARGIN) {
      const above = point.y - rect.height - 10;
      top = above >= VIEWPORT_MARGIN ? above : Math.max(VIEWPORT_MARGIN, vh - rect.height - VIEWPORT_MARGIN);
    }
    setPos({ left, top });
  }, [point.x, point.y, locations.length]);

  const pick = (location: CodeLocation | undefined) => {
    if (!location) return;
    onPick({ path: location.path, line: location.line, column: location.column });
    onClose();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (!locations.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSelectedIdx((idx) => (idx + 1) % locations.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSelectedIdx((idx) => (idx - 1 + locations.length) % locations.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      pick(current);
    }
  };

  const codeSlice = (() => {
    if (!current || !preview.file || preview.path !== current.path || preview.file.binary) return undefined;
    const allLines = preview.file.content.split(/\r?\n/);
    const startLine = Math.max(1, current.line - CONTEXT_BEFORE);
    const endLine = Math.min(allLines.length, current.line + CONTEXT_AFTER);
    return { startLine, lines: allLines.slice(startLine - 1, endLine) };
  })();

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={m.peek.title(word, locations.length)}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      style={{ left: pos.left, top: pos.top }}
      className="fixed z-(--z-dialog) flex w-[min(44rem,calc(100vw-24px))] max-h-[min(28rem,calc(100dvh-24px))] flex-col overflow-hidden rounded-floating bg-elevated text-fg shadow-peek outline-none"
    >
      <div className="flex h-8 shrink-0 items-center gap-2 edge-b bg-sidebar px-3 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium text-fg">{m.peek.title(word, locations.length)}</span>
        <ui.Button
          size="xs"
          variant="quiet"
          onClick={() => { onOpenInFind(); onClose(); }}
        >
          <Search />
          <span>{m.peek.openInFind}</span>
        </ui.Button>
        <ui.Button size="icon-xs" variant="quiet" aria-label={m.peek.close} onClick={onClose}>
          <X />
        </ui.Button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <div role="listbox" aria-label={m.peek.title(word, locations.length)} className="max-h-44 shrink-0 overflow-auto edge-b p-1 sm:max-h-none sm:w-64 sm:border-b-0 sm:edge-r">
          {locations.map((loc, index) => {
            const selected = index === boundedIdx;
            const name = fileName(loc.path);
            const dir = dirName(loc.path);
            return (
              <button
                key={`${loc.path}:${loc.line}:${loc.column}:${index}`}
                type="button"
                role="option"
                aria-selected={selected}
                onClick={() => setSelectedIdx(index)}
                onDoubleClick={() => pick(loc)}
                className={cn(
                  'flex w-full cursor-default flex-col gap-0.5 rounded-md px-2 py-1.5 text-left outline-none transition-colors',
                  selected ? 'bg-active text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg',
                )}
              >
                <div className="flex min-w-0 items-center gap-1.5 text-xs">
                  {ui.FileIcon && <ui.FileIcon name={name} className="size-3.5 shrink-0" />}
                  <span className="truncate font-medium">{name}</span>
                  <span className="ml-auto shrink-0 font-mono text-2xs tabular-nums text-fg-4">:{loc.line}</span>
                </div>
                {dir && <div className="truncate pl-5 text-2xs text-fg-4">{dir}</div>}
                {loc.text && <div className="truncate pl-5 font-mono text-2xs text-fg-3">{loc.text.trim()}</div>}
              </button>
            );
          })}
        </div>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {current && (
            <button
              type="button"
              onClick={() => pick(current)}
              className="flex h-7 shrink-0 items-center gap-1.5 edge-b px-3 text-left text-xs text-fg-2 transition-colors hover:bg-hover hover:text-fg"
            >
              <span className="min-w-0 flex-1 truncate font-mono text-2xs">{current.path}:{current.line}</span>
              <ArrowUpRight className="size-3.5 shrink-0 text-fg-3" />
            </button>
          )}
          <div className="min-h-0 flex-1 overflow-auto bg-subtle/40 px-2 py-1.5 font-mono text-2xs leading-relaxed">
            {preview.loading ? (
              <div className="flex items-center gap-2 px-2 py-3 text-xs text-fg-3">
                <ui.Spinner className="size-3" />
                <span>{m.peek.loading}</span>
              </div>
            ) : codeSlice ? (
              codeSlice.lines.map((lineText, offset) => {
                const lineNo = codeSlice.startLine + offset;
                const isTarget = current?.line === lineNo;
                return (
                  <div
                    key={lineNo}
                    onDoubleClick={() => pick(current)}
                    className={cn('flex gap-2 rounded px-1', isTarget && 'bg-accent-soft text-fg')}
                  >
                    <span className="w-9 shrink-0 select-none text-right tabular-nums text-fg-4">{lineNo}</span>
                    <span className="min-w-0 whitespace-pre text-fg-2">{lineText}</span>
                  </div>
                );
              })
            ) : current?.text ? (
              <div className="flex gap-2 rounded bg-accent-soft px-1 text-fg">
                <span className="w-9 shrink-0 select-none text-right tabular-nums text-fg-4">{current.line}</span>
                <span className="min-w-0 whitespace-pre">{current.text}</span>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
