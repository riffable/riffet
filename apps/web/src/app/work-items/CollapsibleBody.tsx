import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/** Collapsed height matches `.inbox-collapsed` (`10rem` at default 16px root); extra headroom avoids hiding <2 lines behind a toggle taller than the clipped text. */
const COLLAPSED_HEIGHT_PX = 160;
const OVERFLOW_GRACE_PX = 40;

/**
 * Collapses tall inbox card bodies cleanly with a soft bottom fade and a grace threshold so short
 * items are never sliced mid-line or paired with a redundant expand button.
 */
export function CollapsibleBody({ children, className }: { children: ReactNode; className?: string }) {
  const { t } = useLingui();
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = contentRef.current;
    if (!element) return;
    const measure = () => {
      const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const limit = (COLLAPSED_HEIGHT_PX / 16) * rootFontSize + OVERFLOW_GRACE_PX;
      const naturalHeight = element.scrollHeight;
      setOverflows(naturalHeight > limit);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [children]);

  const clamped = overflows && !expanded;

  return (
    <div className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <div className={cn('min-w-0', clamped && 'inbox-collapsed')}>
        <div ref={contentRef} className="min-w-0">
          {children}
        </div>
      </div>
      {(overflows || expanded) && (
        <Button size="xs" variant="quiet" className="-ml-2 self-start" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}>
          {expanded ? t`收起` : t`展开`}
        </Button>
      )}
    </div>
  );
}
