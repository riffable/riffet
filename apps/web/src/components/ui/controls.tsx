import * as React from 'react';
import { Switch as SwitchPrimitive } from 'radix-ui';
import { IconChevronDown, IconLoaderCircle, IconX } from '@/components/icons';
import { playLoop } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from './dropdown-menu';
import { Tip } from './tooltip';

export const fieldClass = 'w-full min-w-0 rounded-control border border-line-strong bg-elevated px-2.5 text-sm text-fg outline-none transition-[border-color,box-shadow] placeholder:text-fg-4 hover:border-fg-4/60 focus:border-accent focus:ring-3 focus:ring-accent/15 disabled:opacity-50';

export function Input({ className, ...props }: React.ComponentProps<'input'>) {
  return <input className={cn(fieldClass, 'h-8 touch-target:min-h-11', className)} {...props} />;
}

/** A field-sized select using the app's menu surface, including rich option previews. */
export function Select<T extends string>({ id, name, label, value, options, onChange, disabled, placeholder, appearance = 'field', triggerLabel, className }: {
  id?: string;
  /** Renders a hidden input so the value is included in a surrounding form's FormData. */
  name?: string;
  label: string;
  value: T;
  options: Array<{ value: T; label: string; detail?: string; description?: string; tone?: 'warning'; icon?: React.ReactNode; disabled?: boolean }>;
  onChange: (value: T) => void;
  disabled?: boolean;
  /** Shown when `value` matches no option. */
  placeholder?: string;
  /**
   * `heading` titles the sections after it and switches what they configure (which Agent, which
   * project): borderless, set at heading size. `field` is a form value.
   */
  appearance?: 'field' | 'heading' | 'inline';
  /** Compact summary for the closed control. Menu items keep their full labels. */
  triggerLabel?: string;
  className?: string;
}) {
  const valueId = React.useId();
  const selected = options.find(option => option.value === value);
  const hasDetail = options.some(option => option.detail);
  const hasDescription = options.some(option => option.description);
  return <>
    {name !== undefined && <input type="hidden" name={name} value={value} />}
    <DropdownMenu>
    <DropdownMenuTrigger
      id={id} aria-label={label} aria-describedby={valueId} disabled={disabled}
      className={cn(
        appearance === 'inline'
          ? 'inline-flex h-6 min-w-0 max-w-full items-center gap-1 rounded-small px-1.5 text-left text-xs font-medium text-fg-3 outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 data-[state=open]:bg-hover data-[state=open]:text-fg max-md:h-11 touch-target:h-11'
          : appearance === 'heading'
          ? '-mx-2 inline-flex h-9 min-w-0 max-w-full items-center gap-2 rounded-control px-2 text-left text-base font-medium text-fg outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 data-[state=open]:bg-hover max-md:h-11 [&_svg:not([class*=size-])]:size-4'
          : cn(fieldClass, 'flex h-8 items-center gap-2 text-left max-md:h-11 max-md:px-3 max-md:text-base data-[state=open]:border-accent data-[state=open]:ring-3 data-[state=open]:ring-accent/15'),
        className,
      )}
    >
      {selected?.icon}
      <span id={valueId} className={cn('min-w-0 truncate', appearance === 'field' && 'flex-1', !selected && 'text-fg-4', selected?.tone === 'warning' && 'text-warning')}>{triggerLabel ?? selected?.label ?? placeholder ?? value}</span>
      <IconChevronDown aria-hidden className={cn('shrink-0 text-fg-3', appearance === 'heading' ? 'size-4' : appearance === 'inline' ? 'size-3' : 'size-3.5')} />
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" className={cn(
      appearance === 'inline'
        ? 'min-w-36 max-w-80'
        : appearance === 'heading'
        ? 'min-w-52'
        : hasDescription
          ? 'min-w-[max(16rem,var(--radix-dropdown-menu-trigger-width))] max-w-[min(22rem,calc(100vw-16px))]'
          : hasDetail
            ? 'min-w-[max(8rem,var(--radix-dropdown-menu-trigger-width))] max-w-[min(28rem,calc(100vw-16px))]'
            : 'min-w-32 w-[var(--radix-dropdown-menu-trigger-width)]',
    )}>
      <DropdownMenuRadioGroup value={value} onValueChange={next => onChange(next as T)}>
        {options.map(option => <DropdownMenuRadioItem key={option.value} value={option.value} textValue={option.label} disabled={option.disabled} className={cn(hasDescription && 'h-auto items-start gap-2.5 py-2.5 md:py-2.5')}>
          {hasDescription && option.icon ? <span className="mt-0.5 flex shrink-0">{option.icon}</span> : option.icon}
          {hasDescription ? (
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className={cn('break-words font-medium leading-snug', option.tone === 'warning' && 'text-warning')}>{option.label}</span>
              {option.description && <span className="break-words text-xs leading-normal text-fg-3">{option.description}</span>}
            </span>
          ) : <>
            <span className={cn('min-w-0 flex-1 truncate', option.tone === 'warning' && 'text-warning')}>{option.label}</span>
            {option.detail && <span className="ml-2 max-w-48 shrink-0 truncate text-xs text-fg-3">{option.detail}</span>}
          </>}
        </DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
    </DropdownMenu>
  </>;
}

export function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return <textarea className={cn(fieldClass, 'min-h-20 resize-y py-2 leading-5', className)} {...props} />;
}

export function Field({ label, hint, error, children, className }: { label: React.ReactNode; hint?: React.ReactNode; /** A failed validation, shown under the control and announced. */ error?: React.ReactNode; children: React.ReactNode; className?: string }) {
  const errorId = React.useId();
  const invalid = error !== undefined && error !== null && error !== false && error !== '';
  // A single control gets the error wired to it; a composite child (a fragment) is left as is.
  const control = invalid && React.isValidElement<Record<string, unknown>>(children) && children.type !== React.Fragment
    ? React.cloneElement(children, { 'aria-invalid': true, 'aria-describedby': [children.props['aria-describedby'], errorId].filter(Boolean).join(' ') })
    : children;
  // The label wraps only its text and the control: an error inside it would join the control's
  // name and be read twice, once more through aria-describedby.
  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <label className="flex min-w-0 flex-col gap-1.5">
        <span className="text-sm font-medium text-fg">{label}</span>
        {control}
      </label>
      {invalid ? <p id={errorId} role="alert" className="text-xs text-danger">{error}</p> : hint && <p className="text-xs text-fg-3">{hint}</p>}
    </div>
  );
}

export function Switch({ className, ...props }: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      className={cn('group/switch inline-flex h-[18px] w-8 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 touch-target:size-11', className)}
      {...props}
    >
      <span className="inline-flex h-[18px] w-8 shrink-0 items-center rounded-full bg-fg/[0.16] p-0.5 transition-colors duration-[var(--duration-fast)] ease-[var(--ease-standard)] group-data-[state=checked]/switch:bg-primary">
        <SwitchPrimitive.Thumb className="block size-3.5 rounded-full bg-white shadow-soft transition-[translate,background-color] duration-[var(--duration-fast)] ease-[var(--ease-standard)] data-[state=checked]:translate-x-3.5 data-[state=checked]:bg-primary-fg" />
      </span>
    </SwitchPrimitive.Root>
  );
}

export function Kbd({ children, className }: { children: React.ReactNode; className?: string }) {
  return <kbd className={cn('inline-flex h-5 min-w-5 items-center justify-center rounded-piece bg-muted px-1 font-sans text-2xs font-medium text-fg-3', className)}>{children}</kbd>;
}

const spin = { keyframes: [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], duration: 1000 };
const breathe = { keyframes: [{ opacity: 1, easing: 'ease-in-out' }, { opacity: 0.4, easing: 'ease-in-out' }, { opacity: 1 }], duration: 2400 };

export function spinnerRef(node: HTMLSpanElement | null) {
  return node ? playLoop(node, spin, breathe) : undefined;
}

export function Spinner({ className }: { className?: string }) {
  return (
    <span ref={spinnerRef} aria-hidden className={cn('ui-spinner grid size-3.5 place-items-center text-fg-3', className)}>
      <IconLoaderCircle className="size-full" />
    </span>
  );
}

const shimmerWindow = { keyframes: [{ transform: 'translateX(-100%)' }, { transform: 'translateX(100%)' }], duration: 2200 };
const shimmerCopy = { keyframes: [{ transform: 'translateX(100%)' }, { transform: 'translateX(-100%)' }], duration: 2200 };

function shimmerRef(node: HTMLSpanElement | null) {
  if (!node?.firstElementChild) return;
  const stopWindow = playLoop(node, shimmerWindow);
  const stopCopy = playLoop(node.firstElementChild, shimmerCopy);
  return () => { stopWindow?.(); stopCopy?.(); };
}

/**
 * In-progress text: `fg-3`, with a band of `fg` sweeping across it while `active`. The band draws a
 * hidden copy of `children` over the padding box, so pass text, not controls, and put no padding on
 * it (the copy would sit off the text). Stands still under reduced motion.
 */
export function ShimmerText({ active = true, className, children }: { active?: boolean; className?: string; children: React.ReactNode }) {
  return (
    <span className={cn(active && 'ui-shimmer', className)}>
      {children}
      {active && <span ref={shimmerRef} aria-hidden className="ui-shimmer-band"><span>{children}</span></span>}
    </span>
  );
}

export interface SegmentOption<T extends string> {
  value: T; label: React.ReactNode; icon?: React.ReactNode; disabled?: boolean;
  /** `UnderlineTabs` only: the id of the panel this tab shows, set as `aria-controls`. */
  panelId?: string;
  /** `UnderlineTabs` with `onClose` only: the full name in a tooltip, where the label is cut short. */
  tooltip?: string;
}

/**
 * The stable id of the tab button paired with a panel id. The panel sets `aria-labelledby` to this;
 * a panel shared by every tab points at the selected value's id.
 */
export function underlineTabId(panelId: string, value: string) {
  return `${panelId}-tab-${value}`;
}

/**
 * Arrow Left/Right/Home/End move focus among the enabled options of a tablist or radiogroup; Enter,
 * Space or a click selects (APG's manual activation). Selection does not follow focus because many
 * callers persist or navigate on change, and a busy caller disables its options, which would drop
 * focus mid-way. Only the selected option is in the Tab order.
 */
export function useRoving<T extends string>(options: Array<Pick<SegmentOption<T>, 'value' | 'disabled'>>, value: T) {
  const group = React.useRef<HTMLDivElement>(null);
  const hasSelected = options.some(option => option.value === value && !option.disabled);
  const firstEnabled = options.find(option => !option.disabled)?.value;
  const tabIndexOf = (option: SegmentOption<T>) => (hasSelected ? option.value === value : option.value === firstEnabled) ? 0 : -1;
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const enabled = options.map((option, index) => ({ option, index })).filter(entry => !entry.option.disabled);
    if (enabled.length === 0 || event.altKey || event.ctrlKey || event.metaKey) return;
    // A tab's own close button is not an option.
    const buttons = [...(group.current?.querySelectorAll<HTMLElement>('button:not([data-roving-skip])') ?? [])];
    // From the focused option, so a group with nothing selected still steps one at a time.
    const focused = buttons.indexOf(document.activeElement as HTMLElement);
    const current = enabled.findIndex(entry => entry.index === focused);
    let next: number;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % enabled.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = current < 0 ? enabled.length - 1 : (current - 1 + enabled.length) % enabled.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = enabled.length - 1;
    else return;
    event.preventDefault();
    buttons[enabled[next]!.index]?.focus();
  };
  return { group, tabIndexOf, onKeyDown };
}

/**
 * Top-level view tabs: plain labels with an underline, so nested `Segmented` controls read as a sub-level.
 * With `onClose` the tabs are things the reader opened: each has a close button, faint until its tab
 * is selected or under the pointer, so every tab has the same spacing (a touch screen shows it on
 * the selected tab only, at 44); a middle click closes a tab too. Tabs narrow down to 80 before the
 * strip scrolls, as a browser's do.
 */
export function UnderlineTabs<T extends string>({ value, options, onChange, onClose, closeLabel, className, ariaLabel, scrollable = false }: {
  value: T; options: SegmentOption<T>[]; onChange: (value: T) => void;
  onClose?: (value: T) => void;
  /** The close button's accessible name for a tab, e.g. 「关闭 变更」. */
  closeLabel?: (option: SegmentOption<T>) => string;
  className?: string; ariaLabel?: string; scrollable?: boolean;
}) {
  const roving = useRoving(options, value);
  // Only scroll this strip; scrollIntoView would also move the surrounding settings form.
  const reveal = React.useCallback((tab: HTMLElement | null) => {
    const strip = roving.group.current;
    if (!scrollable || !strip || !tab) return;
    const bounds = strip.getBoundingClientRect();
    const item = tab.getBoundingClientRect();
    if (item.left < bounds.left) strip.scrollLeft += item.left - bounds.left;
    else if (item.right > bounds.right) strip.scrollLeft += item.right - bounds.right;
  }, [scrollable, roving.group]);
  const keys = options.map(option => option.value).join('\u0000');
  React.useLayoutEffect(() => {
    const strip = roving.group.current;
    if (!scrollable || !strip) return;
    // A closable tab is revealed with its close button.
    const showSelected = () => { const tab = strip.querySelector<HTMLElement>('[aria-selected="true"]'); reveal(tab?.closest<HTMLElement>('[data-selected]') ?? tab); };
    showSelected();
    const resize = new ResizeObserver(showSelected);
    resize.observe(strip);
    for (const child of strip.children) resize.observe(child);
    return () => resize.disconnect();
  }, [value, keys, scrollable, reveal, roving.group]);
  // A closed tab takes keyboard focus with it; the tab shown next gets it once the closed one has
  // left, which may be after a confirmation or a request, so the reader stays in the strip.
  const refocus = React.useRef<T | undefined>(undefined);
  const close = (closed: T) => {
    if (roving.group.current?.contains(document.activeElement)) refocus.current = closed;
    onClose?.(closed);
  };
  React.useEffect(() => {
    const closed = refocus.current;
    if (closed === undefined || options.some((option) => option.value === closed)) return;
    refocus.current = undefined;
    const strip = roving.group.current;
    if (document.activeElement === document.body || strip?.contains(document.activeElement)) strip?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }, [keys, value, options, roving.group]);
  return (
    <div ref={roving.group} role="tablist" aria-label={ariaLabel} onKeyDown={roving.onKeyDown}
      onFocusCapture={(event) => { const tab = (event.target as HTMLElement).closest<HTMLElement>('[role="tab"]'); reveal(tab?.closest<HTMLElement>('[data-selected]') ?? tab); }}
      className={cn('flex h-full min-w-0 items-stretch gap-1', scrollable && 'max-w-full overflow-x-auto scrollbar-none', className)}>
      {options.map((option) => {
        const selected = value === option.value;
        // `.ui-underline-tab` turns on the selected tab: the button's aria-selected, or a closable tab's data-selected.
        const underline = 'ui-underline-tab after:bg-primary max-md:after:inset-x-3';
        const tab = (
          <button
            key={onClose ? undefined : option.value}
            role="tab"
            type="button"
            id={option.panelId ? underlineTabId(option.panelId, option.value) : undefined}
            aria-selected={selected}
            aria-controls={option.panelId}
            tabIndex={roving.tabIndexOf(option)}
            disabled={option.disabled}
            onClick={() => onChange(option.value)}
            // The close button stays out of the Tab order; Delete (Backspace on a Mac keyboard) closes the focused tab instead.
            aria-keyshortcuts={onClose ? 'Delete Backspace' : undefined}
            onKeyDown={onClose ? (event) => { if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); close(option.value); } } : undefined}
            className={cn(
              'relative inline-flex items-center gap-1.5 whitespace-nowrap px-2 text-sm font-medium text-fg-3 outline-none transition-colors hover:text-fg focus-visible:text-fg focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus disabled:opacity-50 max-md:px-3 max-md:text-base [&_svg]:size-3.5 [&_svg]:shrink-0',
              scrollable && !onClose && 'shrink-0',
              onClose ? 'min-w-0 flex-1 pr-1 max-md:pr-1' : underline,
              selected && 'text-fg',
            )}
          >
            {option.icon}
            {onClose ? <span className="min-w-0 truncate">{option.label}</span> : option.label}
          </button>
        );
        if (!onClose) return tab;
        return (
          <div
            key={option.value}
            role="none"
            data-selected={selected}
            onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
            onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); close(option.value); } }}
            className={cn('group/tab relative flex min-w-20 max-w-48 shrink items-stretch', underline)}
          >
            {option.tooltip ? <Tip label={option.tooltip}>{tab}</Tip> : tab}
            <span role="none" className="mr-1 grid w-5 shrink-0 place-items-center no-hover:mr-0 no-hover:w-auto">
              <button
                type="button"
                data-roving-skip
                tabIndex={-1}
                aria-hidden="true"
                aria-label={closeLabel?.(option)}
                onClick={() => close(option.value)}
                className="grid size-5 place-items-center rounded-small text-fg-4 outline-none hover:bg-active hover:text-fg focus-visible:ring-2 focus-visible:ring-focus group-hover/tab:text-fg-3 group-data-[selected=true]/tab:text-fg-3 no-hover:hidden no-hover:size-11 no-hover:group-data-[selected=true]/tab:grid [&_svg]:size-3"
              >
                <IconX />
              </button>
            </span>
          </div>
        );
      })}
    </div>
  );
}


/**
 * One choice among a few. The selection is a single thumb that slides from the old segment to the
 * new one (foundations §8: a state changes in place), so a choice reads as one object moving.
 *
 * `fill` makes every segment as wide as the widest label and spans the space it is given: the whole
 * row for a field stacked under its label, so it lines up with the inputs around it; its content
 * width where the parent shrinks to fit. Without it each segment hugs its own label.
 */
export function Segmented<T extends string>({ value, options, onChange, size = 'sm', fill, className, ariaLabel }: { value: T; options: SegmentOption<T>[]; onChange: (value: T) => void; size?: 'xs' | 'sm'; fill?: boolean; className?: string; ariaLabel?: string }) {
  const roving = useRoving(options, value);
  const track = roving.group;
  const thumb = React.useRef<HTMLSpanElement>(null);
  const keys = options.map(option => option.value).join('\u0000');
  // Puts the thumb over the selected segment; `instant` skips the slide (first paint, a resize).
  const place = React.useCallback((instant: boolean) => {
    const pill = thumb.current;
    const active = track.current?.querySelector<HTMLElement>('[aria-checked="true"]');
    if (!pill) return;
    pill.style.visibility = active ? '' : 'hidden';
    if (!active) return;
    if (instant) pill.style.transition = 'none';
    // Fractional, not offset*: `fill` columns are rarely whole pixels, and rounding left the thumb
    // up to a pixel off its segment. Rects carry ancestor transforms (a dialog scaling in as it
    // opens), so they are divided back by the track's own scale.
    const frame = track.current!.getBoundingClientRect();
    const box = active.getBoundingClientRect();
    const scale = frame.width / (track.current!.offsetWidth || frame.width || 1);
    pill.style.width = `${box.width / scale}px`;
    pill.style.transform = `translateX(${(box.left - frame.left) / scale}px)`;
    if (instant) { void pill.offsetWidth; pill.style.transition = ''; }
  }, []);
  const placed = React.useRef(false);
  React.useLayoutEffect(() => { place(!placed.current); placed.current = true; }, [value, keys, place]);
  React.useEffect(() => {
    const element = track.current;
    if (!element) return;
    const observer = new ResizeObserver(() => place(true));
    // The segments only: the thumb resizes during its own slide, and reacting to that would cut the slide short.
    for (const child of element.children) if (child !== thumb.current) observer.observe(child);
    return () => observer.disconnect();
  }, [keys, place]);
  return (
    <div
      role="radiogroup" aria-label={ariaLabel} onKeyDown={roving.onKeyDown}
      className={cn('min-w-0 max-w-full overflow-x-auto scrollbar-none', fill ? 'w-full' : 'inline-flex w-fit', className)}
    >
      {/* Scroll the whole track, including its backdrop. Only the paint is inset on touch screens. */}
      <div ref={track} className={cn(
        'relative px-0.5 py-0.5 touch-target:py-0 before:absolute before:inset-0 before:rounded-control before:bg-muted',
        size === 'xs' ? 'touch-target:before:inset-y-1.5' : 'touch-target:before:inset-y-1',
        fill ? 'grid min-w-min auto-cols-[minmax(max-content,1fr)] grid-flow-col' : 'flex flex-none items-center',
      )}>
        <span
          ref={thumb}
          aria-hidden
          className={cn(
            'pointer-events-none absolute left-0 inset-y-0.5 rounded-segment-thumb bg-elevated shadow-soft ring-[0.5px] ring-line-strong transition-[transform,width] duration-[var(--duration-base)] ease-[var(--ease-standard)] dark:bg-fg/[0.12]',
            size === 'xs' ? 'touch-target:inset-y-2' : 'touch-target:inset-y-1.5',
          )}
        />
        {options.map((option) => (
          <button
            key={option.value}
            role="radio"
            type="button"
            aria-checked={value === option.value}
            tabIndex={roving.tabIndexOf(option)}
            disabled={option.disabled}
            onClick={() => onChange(option.value)}
            className={cn(
              // Labels never shrink: a narrow track scrolls instead of squeezing the longest one.
              'relative inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-segment-thumb text-fg-2 outline-none transition-colors duration-[var(--duration-base)] ease-[var(--ease-standard)] hover:text-fg focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 touch-target:h-11 touch-target:min-w-11 [&_svg]:size-3.5',
              !fill && 'flex-none',
              size === 'xs' ? 'h-6 px-2.5 text-xs' : 'h-7 px-3 text-sm',
              value === option.value && 'font-medium text-fg',
            )}
          >
            {option.icon}
            {/* Only the chosen label is 500; a hidden 500 copy holds every label at that width so choosing doesn't nudge its neighbours. */}
            <span className="inline-grid">
              <span className="col-start-1 row-start-1">{option.label}</span>
              <span aria-hidden className="invisible col-start-1 row-start-1 font-medium">{option.label}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

const statusPulse = { keyframes: [{ opacity: 1, easing: 'ease-in-out' }, { opacity: 0.35, easing: 'ease-in-out' }, { opacity: 1 }], duration: 1400 };

function pulseRef(node: HTMLSpanElement | null) {
  return node ? playLoop(node, statusPulse) : undefined;
}

/** `ring` is the hollow variant, so two states that differ only by hue still differ by shape. */
export function StatusDot({ tone, pulse, shape = 'dot', label, className }: { tone: 'success' | 'warning' | 'danger' | 'accent' | 'idle'; pulse?: boolean; shape?: 'dot' | 'ring'; label?: string; className?: string }) {
  const color = shape === 'ring'
    ? { success: 'border-success', warning: 'border-warning', danger: 'border-danger', accent: 'border-accent', idle: 'border-fg-4' }[tone]
    : { success: 'bg-success', warning: 'bg-warning', danger: 'bg-danger', accent: 'bg-accent', idle: 'bg-fg-4' }[tone];
  return (
    <span
      ref={pulse ? pulseRef : undefined}
      {...(label ? { role: 'img', 'aria-label': label, title: label } : { 'aria-hidden': true })}
      className={cn('inline-block size-1.5 shrink-0 rounded-full', shape === 'ring' && 'border-[1.5px]', color, pulse && 'ui-pulse-dot', className)}
    />
  );
}

type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
const badgeClass = 'inline-flex h-5 shrink-0 items-center gap-1 rounded-piece px-1.5 text-2xs font-medium [&_svg]:size-3';
const badgeTones: Record<BadgeTone, string> = {
  neutral: 'bg-muted text-fg-2',
  accent: 'bg-accent-soft text-accent',
  success: 'bg-success-soft text-success',
  warning: 'bg-warning-soft text-warning',
  danger: 'bg-danger-soft text-danger',
};

/** `title` is shown in a `Tip`: the detail behind the badge, or its full text where it is cut short. */
export function Badge({ children, tone = 'neutral', className, title }: { children: React.ReactNode; tone?: BadgeTone; className?: string; title?: string }) {
  return <Tip label={title}><span className={cn(badgeClass, badgeTones[tone], className)}>{children}</span></Tip>;
}

/**
 * False where a status pill sits inside another control (the phone header's title button), so it
 * stays a plain badge instead of nesting one button in another; the action is then reached from
 * that control's own sheet.
 */
export const StatusPillActions = React.createContext(true);

/**
 * A status whose remedy is one safe action. Hovering or focusing it says the action and a click
 * runs it; a touch screen has no hover to find that by, so there it reads as the action from the
 * start. Both labels share one grid cell, so the pill keeps the wider one's width as they swap.
 */
export function StatusPill({ tone = 'neutral', label, actionLabel, onAction, disabled, busy, title, icon, actionIcon, className }: {
  tone?: BadgeTone;
  label: string;
  actionLabel: string;
  onAction: () => void;
  disabled?: boolean;
  /** The action is under way: still focusable, so keyboard focus is not dropped while it runs. */
  busy?: boolean;
  /** The detail behind the status, e.g. the error a retry would clear. */
  title?: string;
  /**
   * A quiet status that needs nothing from the reader is a glyph, its words in the tooltip, like
   * the spinner beside it. `actionIcon` takes its place where `actionLabel` would.
   */
  icon?: React.ReactNode;
  actionIcon?: React.ReactNode;
  className?: string;
}) {
  const actions = React.useContext(StatusPillActions);
  if (icon) {
    const actionable = actions && !disabled && !busy;
    const glyphs = busy ? <Spinner className="size-3" /> : (
      <span aria-hidden className="grid place-items-center">
        <span className={cn('col-start-1 row-start-1 flex transition-opacity', actionable && 'can-hover:group-hover/pill:opacity-0 group-focus-visible/pill:opacity-0 no-hover:opacity-0')}>{icon}</span>
        {actionable && <span className="col-start-1 row-start-1 flex opacity-0 transition-opacity can-hover:group-hover/pill:opacity-100 group-focus-visible/pill:opacity-100 no-hover:opacity-100">{actionIcon ?? icon}</span>}
      </span>
    );
    const glyphClass = cn("inline-flex size-5 shrink-0 items-center justify-center rounded-piece text-fg-3 [&_svg:not([class*='size-'])]:size-3.5", className);
    if (!actions) return <Tip label={title ?? label}><span role="img" aria-label={label} className={glyphClass}>{glyphs}</span></Tip>;
    return (
      <Tip label={title ?? (actionable ? actionLabel : label)}>
      <span className="inline-flex shrink-0">
        <span className="sr-only">{label}</span>
        <button
          type="button"
          onClick={() => { if (actionable) onAction(); }}
          aria-disabled={!actionable || undefined}
          aria-busy={busy || undefined}
          aria-label={actionLabel}
          aria-description={title}
          className={cn(glyphClass, 'group/pill outline-none focus-visible:ring-2 focus-visible:ring-focus', actionable ? 'hover:bg-hover hover:text-fg' : 'aria-disabled:opacity-50')}
        >
          {glyphs}
        </button>
      </span>
      </Tip>
    );
  }
  if (!actions) return <Badge tone={tone} title={title} className={className}>{busy && <Spinner className="size-3 text-current" />}{label}</Badge>;
  const actionable = !disabled && !busy;
  return (
    // The status is spoken before the button, so a live region around the pill announces what
    // happened and not only what can be done about it. The tip is on this wrapper because a
    // disabled button takes no pointer events, and the reason it is disabled is what `title` says.
    <Tip label={title}>
    <span className="inline-flex shrink-0">
      <span className="sr-only">{label}</span>
      <button
        type="button"
        onClick={() => { if (actionable) onAction(); }}
        disabled={disabled && !busy}
        aria-disabled={busy || undefined}
        aria-busy={busy || undefined}
        aria-label={actionLabel}
        aria-description={title}
        className={cn(badgeClass, badgeTones[tone], 'group/pill outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50 aria-disabled:opacity-50', className)}
      >
        {busy && <Spinner className="size-3 text-current" />}
        <span aria-hidden className="grid">
          <span className={cn('col-start-1 row-start-1 transition-opacity', actionable && 'can-hover:group-hover/pill:opacity-0 group-focus-visible/pill:opacity-0 no-hover:opacity-0')}>{label}</span>
          <span className={cn('col-start-1 row-start-1 opacity-0 transition-opacity', actionable && 'can-hover:group-hover/pill:opacity-100 group-focus-visible/pill:opacity-100 no-hover:opacity-100')}>{actionLabel}</span>
        </span>
      </button>
    </span>
    </Tip>
  );
}

export function EmptyState({ icon, title, description, children, className }: { icon?: React.ReactNode; title: React.ReactNode; description?: React.ReactNode; children?: React.ReactNode; className?: string }) {
  return (
    <div className={cn('flex flex-col items-center justify-center gap-3 px-6 py-10 text-center', className)}>
      {icon && <div className="grid size-10 place-items-center rounded-card bg-muted text-fg-3 [&_svg]:size-5">{icon}</div>}
      <div className="flex max-w-sm flex-col gap-1">
        <p className="text-base font-medium text-fg">{title}</p>
        {description && <p className="text-sm text-fg-3">{description}</p>}
      </div>
      {children}
    </div>
  );
}
