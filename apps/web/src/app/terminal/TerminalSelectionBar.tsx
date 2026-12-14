import type { Terminal } from '@xterm/xterm';
import { useLingui } from '@lingui/react/macro';
import { IconCopy, IconTextQuote } from '@/components/icons';
import { Button } from '@/components/ui/button';

export interface SelectionAnchor {
  top: number;
  left: number;
}

/**
 * Compute an unobtrusive anchor just above (or below when near the top) the active xterm selection,
 * clamped inside `container` bounds so the floating bar never clips off-screen.
 */
export function computeSelectionAnchor(term: Terminal, container: HTMLElement | null): SelectionAnchor | null {
  if (!container || !term.hasSelection()) return null;
  const pos = term.getSelectionPosition();
  const screen = term.element?.querySelector<HTMLElement>('.xterm-screen');
  if (!pos || !screen || term.cols <= 0 || term.rows <= 0) return null;

  const containerRect = container.getBoundingClientRect();
  const screenRect = screen.getBoundingClientRect();
  const cellW = screenRect.width / term.cols;
  const cellH = screenRect.height / term.rows;
  if (!(cellW > 0) || !(cellH > 0)) return null;

  const viewportTop = term.buffer.active.viewportY;
  const startRow = pos.start.y - viewportTop;
  const endRow = pos.end.y - viewportTop;
  // Selection scrolled completely out of the visible viewport: fall back to bottom-right corner.
  if (endRow < 0 || startRow >= term.rows) {
    return {
      top: Math.max(8, containerRect.height - 44),
      left: Math.max(8, containerRect.width - 140),
    };
  }
  const visibleRow = Math.max(0, Math.min(term.rows - 1, startRow));
  const anchorCol = Math.max(0, Math.min(term.cols - 1, pos.start.y === pos.end.y ? Math.round((pos.start.x + pos.end.x) / 2) : pos.start.x));
  const rowTopPx = (screenRect.top - containerRect.top) + visibleRow * cellH;
  const colLeftPx = (screenRect.left - containerRect.left) + anchorCol * cellW;

  const barHeight = 32;
  const barWidth = 136;
  const preferAbove = rowTopPx - barHeight - 6;
  const top = preferAbove >= 8
    ? preferAbove
    : Math.min(containerRect.height - barHeight - 8, rowTopPx + cellH + 6);
  const left = Math.max(8, Math.min(containerRect.width - barWidth - 8, colLeftPx - barWidth / 2));
  return { top: Math.round(top), left: Math.round(left) };
}

/** Selection-anchored floating bar mirroring `surfaces.md` §3.4 file preview quote action. */
export function TerminalSelectionBar({
  anchor,
  onCopy,
  onQuote,
}: {
  anchor: SelectionAnchor;
  onCopy: () => void;
  onQuote?: () => void;
}) {
  const { t } = useLingui();
  return (
    <div
      role="toolbar"
      aria-label={t`选区操作`}
      style={{ top: anchor.top, left: anchor.left }}
      onMouseDown={(event) => event.preventDefault()}
      className="absolute z-20 inline-flex items-center gap-0.5 rounded-lg border border-line bg-elevated/95 p-0.5 shadow-pop backdrop-blur-md"
    >
      <Button size="xs" variant="quiet" className="no-hover:min-h-10" onClick={onCopy}>
        <IconCopy />
        {t`复制`}
      </Button>
      {onQuote && (
        <Button size="xs" variant="quiet" className="no-hover:min-h-10" onClick={onQuote}>
          <IconTextQuote />
          {t({ message: '引用', context: 'session-quote-action' })}
        </Button>
      )}
    </div>
  );
}
