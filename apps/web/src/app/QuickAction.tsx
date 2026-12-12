import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * A card-sized action on a start page. `row` (the new-conversation page): an icon on a plate, a
 * title, a short note. `stacked` (the side panel's start page, a 概览面): the icon above the title
 * with no plate, a short reading such as a count at the end of the title's line, on a filled card.
 */
export function QuickAction({ icon, title, note, meta, onClick, disabled, layout = 'row' }: {
  icon: ReactNode;
  title: string;
  note?: string;
  /** `stacked` only: a short reading after the title. */
  meta?: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  layout?: 'row' | 'stacked';
}) {
  if (layout === 'stacked') {
    return (
      <button type="button" onClick={onClick} disabled={disabled} className="flex min-h-19 w-full min-w-0 flex-col items-start justify-between gap-3 rounded-card bg-subtle p-3 text-left text-fg-2 outline-none transition-[background-color,scale] duration-[var(--duration-fast)] ease-[var(--ease-standard)] hover:bg-muted focus-visible:ring-2 focus-visible:ring-focus active:scale-[0.97] disabled:opacity-50 [&_svg]:size-4.5">
        {icon}
        <span className="flex w-full min-w-0 items-baseline gap-2">
          <span className="min-w-0 truncate text-sm text-fg">{title}</span>
          {meta !== undefined && <span className="ml-auto shrink-0 text-2xs tabular-nums text-fg-3">{meta}</span>}
        </span>
      </button>
    );
  }
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={cn('group/action flex w-full min-w-0 items-center gap-3 rounded-xl border border-line bg-elevated px-3.5 py-3 text-left transition-[border-color,background-color] hover:border-line-strong hover:bg-subtle disabled:opacity-50')}>
      <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-fg-2 [&_svg]:size-4">{icon}</span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-sm font-medium text-fg">{title}</span>
        {note && <span className="truncate text-xs text-fg-3">{note}</span>}
      </span>
    </button>
  );
}
