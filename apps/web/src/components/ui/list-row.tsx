import * as React from 'react';
import { cn } from '@/lib/utils';

/**
 * The standard list row: 32 high (44 on a touch screen), 10 side padding, `control` radius. Rows that
 * carry their own buttons render a sibling row trigger `<button>` alongside the trailing actions so
 * interactive controls are never nested inside another button.
 */
export const listRowClass = 'group/row flex min-h-8 w-full min-w-0 items-center gap-2 rounded-control px-2.5 text-left text-sm outline-none transition-colors hover:bg-hover [&:active:not(:has(button:active))]:bg-active focus-visible:ring-2 focus-visible:ring-focus touch-target:min-h-11 [&_svg]:shrink-0';

/**
 * Trailing actions that wait for the row: shown while the pointer is on it, the keyboard is inside
 * it or one of their menus is open, and always on a touch screen. Hidden, they keep their place and
 * take no clicks. Put it on a wrapper inside a `ListRow` (or any `group/row`), not on the control: a disabled control's
 * own `disabled:opacity-50` outranks `opacity-0` and would show it.
 */
export const rowReveal = 'opacity-0 pointer-events-none transition-opacity group-hover/row:opacity-100 group-hover/row:pointer-events-auto group-focus-visible/row:opacity-100 group-focus-visible/row:pointer-events-auto group-has-[:focus-visible]/row:opacity-100 group-has-[:focus-visible]/row:pointer-events-auto group-has-[[data-state=open]]/row:opacity-100 group-has-[[data-state=open]]/row:pointer-events-auto no-hover:opacity-100 no-hover:pointer-events-auto';

/** The opposite half: something that gives its place to the revealed actions, e.g. a timestamp in the same grid cell. */
export const rowConceal = 'transition-opacity group-hover/row:pointer-events-none group-hover/row:opacity-0 group-focus-visible/row:pointer-events-none group-focus-visible/row:opacity-0 group-has-[:focus-visible]/row:pointer-events-none group-has-[:focus-visible]/row:opacity-0 group-has-[[data-state=open]]/row:pointer-events-none group-has-[[data-state=open]]/row:opacity-0 no-hover:pointer-events-none no-hover:opacity-0';

export function RowActions({ className, ...props }: React.ComponentProps<'span'>) {
  return <span className={cn('flex shrink-0 items-center', rowReveal, className)} {...props} />;
}

export interface ListRowProps extends React.ComponentProps<'button'> {
  /** The icon or indicator before the title, 16 wide. */
  leading?: React.ReactNode;
  /** The title, one line. */
  children: React.ReactNode;
  /** A short fact after the title: a count, a time. */
  meta?: React.ReactNode;
  /** Decoration at the end of a row, such as a chevron. Not interactive. */
  trailing?: React.ReactNode;
  /** Interactive controls at the end (usually a `RowActions`), rendered as siblings of the row button. */
  actions?: React.ReactNode;
  /** The current row. The caller passes the matching ARIA (`aria-current`, `aria-pressed`, `aria-selected`). */
  selected?: boolean;
}

export function ListRow({ leading, children, meta, trailing, actions, selected, disabled, className, onKeyDown, onClick, ...props }: ListRowProps) {
  const tone = selected ? 'bg-active text-fg' : 'text-fg-2 hover:text-fg';
  const body = <>
    {leading && <span className="grid size-4 shrink-0 place-items-center text-fg-3 [&_svg:not([class*='size-'])]:size-4">{leading}</span>}
    <span className="min-w-0 flex-1 truncate">{children}</span>
    {meta && <span className="shrink-0 text-xs tabular-nums text-fg-3">{meta}</span>}
    {trailing}
  </>;
  if (!actions) {
    return (
      <button type="button" disabled={disabled} className={cn(listRowClass, tone, disabled && 'pointer-events-none opacity-50', className)} onKeyDown={onKeyDown} onClick={onClick} {...props}>
        {body}
      </button>
    );
  }
  return (
    <div className={cn('group/row flex min-h-8 w-full min-w-0 items-center rounded-control transition-colors hover:bg-hover [&:has(>[data-row-trigger]:active)]:bg-active has-[>[data-row-trigger]:focus-visible]:ring-2 has-[>[data-row-trigger]:focus-visible]:ring-focus touch-target:min-h-11', tone, disabled && 'pointer-events-none opacity-50', className)}>
      <button
        type="button"
        data-row-trigger
        disabled={disabled}
        className="flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-control py-0 pl-2.5 pr-1 text-left text-sm outline-none touch-target:min-h-11 [&_svg]:shrink-0"
        onKeyDown={onKeyDown}
        onClick={onClick}
        {...props}
      >
        {body}
      </button>
      <span className="flex shrink-0 items-center pr-2">{actions}</span>
    </div>
  );
}
