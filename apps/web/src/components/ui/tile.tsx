import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** `card`: a bordered card with two lines about the thing and a footer. `row`: a divided row inside a group card, for things the reader mostly knows by name and mark. */
export type TileLayout = 'card' | 'row';

/**
 * One thing in a grid to pick from (components/navigation.md「Tile」), under an `h3` group heading: a mark, a title that opens
 * the thing, a line or two about it, and its own controls. The title's button is stretched over the tile, so the whole tile
 * opens it; the controls sit above that layer.
 */
export function Tile({ layout = 'card', media, title, badge, meta, description, facts, actions, onOpen, disabled, inactive, className }: {
  layout?: TileLayout;
  /** 40 square before the title on a card, 32 on a row. */
  media?: ReactNode;
  title: ReactNode;
  /** A short label after the title. */
  badge?: ReactNode;
  /** One line under the title: who made it, the version, where it is from. Cards only. */
  meta?: ReactNode;
  /** Clamped to two lines on a card, one on a row. */
  description?: ReactNode;
  /** Small icons or words at the start of the footer; give each its own tooltip. Cards only. */
  facts?: ReactNode;
  /** The tile's controls: at the end of a card's footer, at the end of a row. A row is `group/row`, so a control that only matters on demand can sit in a `rowReveal` wrapper. */
  actions?: ReactNode;
  onOpen(): void;
  disabled?: boolean;
  /** The thing is switched off (not the tile): mark and title step back; the controls stay as they are. */
  inactive?: boolean;
  className?: string;
}) {
  const focusRing = 'has-[[data-tile-open]:focus-visible]:ring-2 has-[[data-tile-open]:focus-visible]:ring-focus';
  const open = (rounded: string) => <button type="button" data-tile-open disabled={disabled} aria-haspopup="dialog" onClick={onOpen} className={cn('min-w-0 truncate text-left text-sm font-medium outline-none after:absolute after:inset-0 disabled:cursor-default', rounded, inactive ? 'text-fg-3' : 'text-fg')}>{title}</button>;
  if (layout === 'row') {
    // A full-width divided row of a group card (`SettingsGroup`), reaching to the card's edges like `SettingsLinkRow`.
    return (
      <article className={cn('group/row relative -mx-4 flex min-w-0 items-center gap-3 px-4 py-2.5 transition-colors hover:bg-hover has-[[data-tile-open]:focus-visible]:ring-2 has-[[data-tile-open]:focus-visible]:ring-inset has-[[data-tile-open]:focus-visible]:ring-focus max-md:-mx-3 max-md:px-3', className)}>
        <div className={cn('shrink-0', inactive && 'opacity-50')}>{media}</div>
        <div className="min-w-0 flex-1">
          <h4 className="flex min-w-0 items-center gap-2">{open('')}{badge}</h4>
          {description && <div className="truncate text-xs text-fg-3">{description}</div>}
        </div>
        {actions && <div className="relative flex shrink-0 items-center gap-1">{actions}</div>}
      </article>
    );
  }
  return (
    <article className={cn('relative flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-elevated p-4 transition-colors hover:border-line-strong', focusRing, className)}>
      <div className="flex min-w-0 items-start gap-3">
        <div className={cn('shrink-0', inactive && 'opacity-50')}>{media}</div>
        <div className="min-w-0 flex-1">
          <h4 className="flex min-w-0 items-center gap-2">{open('after:rounded-xl')}{badge}</h4>
          {meta && <p className="mt-0.5 truncate text-xs text-fg-3">{meta}</p>}
        </div>
      </div>
      {description && <p className="line-clamp-2 break-words text-xs text-fg-2">{description}</p>}
      {(facts || actions) && <div className="mt-auto flex min-h-7 items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-fg-4 *:relative [&_svg]:size-3.5">{facts}</div>
        {actions && <div className="relative flex shrink-0 items-center gap-1">{actions}</div>}
      </div>}
    </article>
  );
}

/** The grid cards sit in, sized by its own width: one column, two from 512, three from 768. */
export function TileGrid({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('@container', className)}><div className="grid grid-cols-1 gap-3 @lg:grid-cols-2 @3xl:grid-cols-3">{children}</div></div>;
}

/** Group cards of rows, one column, two from 768, each column packed by height so short groups do not leave holes. */
export function TileColumns({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('@container', className)}><div className="gap-6 @3xl:columns-2 [&>*]:mb-6 [&>*]:break-inside-avoid [&>*:last-child]:mb-0">{children}</div></div>;
}
