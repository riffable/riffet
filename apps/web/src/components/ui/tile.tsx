import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** Compact cards keep actions beside the title. The default layout has room for a footer with facts. */
export type TileLayout = 'card' | 'compact';

/**
 * One thing in a grid to pick from (components/navigation.md「Tile」), a mark, a title that opens
 * the thing, a line or two about it, and its own controls. The title's button is stretched over the tile, so the whole tile
 * opens it; the controls sit above that layer.
 */
export function Tile({ layout = 'card', media, title, badge, meta, description, facts, actions, onOpen, disabled, inactive, className }: {
  layout?: TileLayout;
  /** 40 square before the title. */
  media?: ReactNode;
  title: ReactNode;
  /** A short label after the title. */
  badge?: ReactNode;
  /** One line under the title: who made it, the version, where it is from. */
  meta?: ReactNode;
  /** Clamped to two lines. */
  description?: ReactNode;
  /** Small icons or words at the start of the footer; give each its own tooltip. */
  facts?: ReactNode;
  /** Header actions on compact cards can use rowReveal. Other actions sit in the footer. */
  actions?: ReactNode;
  onOpen(): void;
  disabled?: boolean;
  /** The thing is switched off (not the tile): mark and title step back; the controls stay as they are. */
  inactive?: boolean;
  className?: string;
}) {
  const focusRing = 'has-[[data-tile-open]:focus-visible]:ring-2 has-[[data-tile-open]:focus-visible]:ring-focus';
  const compact = layout === 'compact';
  const controls = actions && <div className="relative flex shrink-0 items-center gap-1">{actions}</div>;
  return (
    <article className={cn('relative flex min-w-0 flex-col gap-3 rounded-card border border-line bg-elevated p-4 transition-colors hover:border-line-strong', focusRing,
      compact && 'group/row duration-[var(--duration-fast)] ease-[var(--ease-standard)] motion-safe:transition-[border-color,translate] motion-safe:hover:-translate-y-0.5 motion-safe:active:translate-y-0', className)}>
      <div className="flex min-w-0 items-start gap-3">
        <div className={cn('shrink-0', inactive && 'opacity-50')}>{media}</div>
        <div className="min-w-0 flex-1">
          <h4 className="flex min-w-0 items-center gap-2"><button type="button" data-tile-open disabled={disabled} aria-haspopup="dialog" onClick={onOpen} className={cn('min-w-0 truncate text-left text-sm font-medium outline-none after:absolute after:inset-0 after:rounded-card disabled:cursor-default', inactive ? 'text-fg-3' : 'text-fg')}>{title}</button>{badge}</h4>
          {meta && <p className="mt-0.5 truncate text-xs text-fg-3">{meta}</p>}
        </div>
        {compact && controls}
      </div>
      {(description || compact) && <p className={cn('line-clamp-2 break-words text-xs text-fg-2', compact && 'min-h-9')}>{description}</p>}
      {(facts || (!compact && actions)) && <div className="mt-auto flex min-h-7 items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-fg-4 *:relative [&_svg]:size-3.5">{facts}</div>
        {!compact && controls}
      </div>}
    </article>
  );
}

/** Cards with header controls need a wider column. Measure the content area, not the viewport. */
export function TileGrid({ children, className, layout = 'card' }: { children: ReactNode; className?: string; layout?: TileLayout }) {
  return <div className={cn('@container', className)}><div className={cn('grid grid-cols-1 gap-3', layout === 'compact' ? '@xl:grid-cols-2 @4xl:grid-cols-3' : '@lg:grid-cols-2 @3xl:grid-cols-3')}>{children}</div></div>;
}
