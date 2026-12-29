import type { ReactNode } from 'react';
import { IconChevronRight } from '@/components/icons';
import { cn } from '@/lib/utils';

export function SidebarSectionHeading({ title, mobile, expanded, onToggle, className, children }: {
  title: ReactNode;
  mobile: boolean;
  expanded?: boolean;
  onToggle?: () => void;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <div data-touch-row className={cn('flex items-center px-2', mobile ? 'h-8 pt-1' : 'mt-2 h-7', className)}>
      <div role="heading" aria-level={2} className={cn('min-w-0 font-medium text-fg-3', mobile ? 'text-xs' : 'text-sm')}>
        {onToggle ? (
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onToggle}
            className="flex min-h-6 max-w-full items-center gap-1 rounded-small transition-colors hover:text-fg-2 focus-visible:outline-2 focus-visible:outline-focus"
          >
            <span className="truncate">{title}</span>
            <IconChevronRight aria-hidden className={cn('size-3 shrink-0 transition-transform duration-[var(--duration-fast)] motion-reduce:transition-none', expanded && 'rotate-90')} />
          </button>
        ) : <div className="truncate">{title}</div>}
      </div>
      {children}
    </div>
  );
}

export function SidebarGroupHeading({ children, mobile }: { children: ReactNode; mobile: boolean }) {
  return (
    <div role="heading" aria-level={3} className={cn('flex h-7 px-2 font-medium', mobile ? 'items-end pb-1 text-xs text-fg-3' : 'items-center text-2xs text-fg-4')}>
      {children}
    </div>
  );
}
