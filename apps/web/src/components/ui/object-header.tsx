import { createContext, useContext, useEffect, useRef, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

/**
 * Set by a page whose header bar shows its title: an `ObjectHeader` on screen says the title is shown in the content,
 * and the bar hides its own until the header scrolls away (docs/design/system/components/display.md「ObjectHeader」).
 */
export const PageTitleContext = createContext<((shownInContent: boolean) => void) | undefined>(undefined);

/** The bar over a page: 48 on a phone, 52 on a desktop (patterns.md §1.2); the header counts as gone once under it. */
const BAR_MARGIN = '-52px 0px 0px 0px';

/**
 * The head of a page about one object (a plugin, a member, a provider): its mark, its name in the page title tier, one
 * line on what it is, and its state. At most one action, on the right.
 */
export function ObjectHeader({ media, title, description, status, actions, className }: {
  media?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  status?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  const setTitleInContent = useContext(PageTitleContext);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const element = heading.current;
    if (!setTitleInContent || !element) return;
    const observer = new IntersectionObserver(([entry]) => setTitleInContent(Boolean(entry?.isIntersecting)), { rootMargin: BAR_MARGIN });
    observer.observe(element);
    return () => { observer.disconnect(); setTitleInContent(false); };
  }, [setTitleInContent]);
  return (
    <header className={cn('flex min-w-0 items-start gap-3.5', className)}>
      {media && <div className="shrink-0">{media}</div>}
      <div className="flex min-w-0 flex-1 flex-col">
        <h2 ref={heading} className="min-w-0 break-words text-xl font-semibold text-fg">{title}</h2>
        {description && <p className="mt-0.5 text-sm text-fg-3">{description}</p>}
        {status && <div className="mt-2.5 flex min-w-0 items-center gap-2 text-sm text-fg-2">{status}</div>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </header>
  );
}
