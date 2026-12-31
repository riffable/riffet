import { createContext, useLayoutEffect, useRef, type ReactNode } from 'react';
import { IconChevronRight, IconExternalLink } from '@/components/icons';
import { Spinner, useRoving } from '@/components/ui/controls';
import { cn } from '@/lib/utils';

/**
 * Where a page may put something that stays while its settings scroll: a band between the page's
 * header and its scroller (the 会话 page's preview). Only the dialog has one; elsewhere it is null and
 * the page keeps the thing in its own flow.
 */
export const SettingsPinnedSlot = createContext<HTMLElement | null>(null);

export function SettingsRow({ title, description, children }: { title: ReactNode; description?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 py-3.5 max-md:flex-col max-md:items-stretch max-md:gap-2 max-md:py-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-sm text-fg">{title}</span>
        {description && <span className="text-xs text-fg-3">{description}</span>}
      </div>
      <div className="flex shrink-0 items-center max-md:min-h-11 max-md:w-full max-md:justify-start max-md:[&_button:not([role=switch])]:min-h-11">{children}</div>
    </div>
  );
}

/**
 * A row that opens a subpage. `value` is the state behind it, before the chevron, as a phone's settings show it;
 * `description` is a line under the title and `meta` sits right after the title (a badge).
 */
export function SettingsLinkRow({ title, value, description, meta, disabled, onClick }: { title: ReactNode; value?: ReactNode; description?: ReactNode; meta?: ReactNode; disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} className={cn('card-row -mx-4 flex min-h-12 items-center gap-3 px-4 text-left outline-none disabled:pointer-events-none disabled:opacity-50 max-md:-mx-3 max-md:px-3', description && 'py-2.5')}>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-sm text-fg">{title}</span>
          {meta}
        </span>
        {description && <span className="truncate text-xs text-fg-3">{description}</span>}
      </span>
      {value && <span className="shrink-0 text-sm text-fg-3">{value}</span>}
      <IconChevronRight className="size-4 shrink-0 text-fg-4" />
    </button>
  );
}

/** A row that opens an external address in a new tab. */
export function SettingsExternalLinkRow({ title, value, href }: { title: ReactNode; value?: ReactNode; href: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="card-row -mx-4 flex min-h-12 items-center gap-3 px-4 text-left outline-none max-md:-mx-3 max-md:px-3">
      <span className="min-w-0 flex-1 truncate text-sm text-fg">{title}</span>
      {value && <span className="shrink-0 text-sm text-fg-3">{value}</span>}
      <IconExternalLink className="size-4 shrink-0 text-fg-4" />
    </a>
  );
}

/** The card a group's rows sit in: white, with a hairline that `group-card` drops on the grouped floor (`bg-grouped`). */
export const settingsCardClass = 'group-card flex flex-col overflow-hidden [&>*+*]:edge-t rounded-card bg-elevated px-4 max-md:px-3';

/**
 * Without a title (one that would only repeat the section's) the card starts the section. `note`
 * is the one line under the card, for what the rows cannot show: where it is saved, what it costs.
 */
export function SettingsGroup({ title, action, note, children, loading }: { title?: string; action?: ReactNode; note?: ReactNode; children: ReactNode; loading?: boolean }) {
  const body = useRef<HTMLDivElement>(null);
  const settledHeight = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const element = body.current;
    if (!element || loading === undefined || loading) return;
    const measure = () => { settledHeight.current = element.getBoundingClientRect().height; };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [loading]);
  return (
    <section className="flex min-w-0 flex-col">
      {(title || action) && <div className="mb-1 flex h-7 items-center justify-between">
        {title && <h3 className="text-sm font-semibold text-fg">{title}</h3>}
        {action}
      </div>}
      <div ref={body} aria-busy={loading || undefined} style={loading && settledHeight.current ? { minHeight: settledHeight.current } : undefined} className={cn(settingsCardClass, 'flex-1')}>
        {loading ? <div className="flex flex-1 items-center justify-center py-6"><Spinner /></div> : children}
      </div>
      {note && <p className="mt-2 text-xs text-fg-3">{note}</p>}
    </section>
  );
}

/** A choice between layouts, each shown as a miniature drawn by `thumb` and named under it. */
export function SettingsThumbChoice<T extends string>({ label, value, options, onChange, thumb }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (value: T) => void; thumb: (value: T, selected: boolean) => ReactNode }) {
  // Same manual activation as `Segmented`: arrows move focus, Enter, Space or a click selects.
  const roving = useRoving(options, value);
  return (
    <div ref={roving.group} role="radiogroup" aria-label={label} onKeyDown={roving.onKeyDown} className="flex gap-3 py-4 max-md:flex-col">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          tabIndex={roving.tabIndexOf(option)}
          onClick={() => onChange(option.value)}
          className={cn('flex flex-1 flex-col items-center gap-2 rounded-card text-xs outline-none focus-visible:ring-2 focus-visible:ring-focus', value === option.value ? 'font-medium text-fg' : 'text-fg-2')}
        >
          {thumb(option.value, value === option.value)}
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** The frame every layout miniature is drawn in: the workbench at 16:10, ringed when chosen. */
export const thumbFrame = (selected: boolean) => cn('flex aspect-[16/10] w-full gap-[5px] rounded-container bg-canvas p-1.5 transition-shadow', selected ? 'shadow-[0_0_0_2px_var(--accent)]' : 'shadow-[0_0_0_1px_var(--line-strong)]');

/** The miniature's sidebar: a few rows down its left. */
export function ThumbSidebar() {
  return (
    <span className="flex w-[26%] flex-col gap-[3px] pt-1">
      {[0, 1, 2, 3].map((row) => <i key={row} className="h-[3px] rounded-xs bg-fg-4 opacity-50" />)}
    </span>
  );
}
