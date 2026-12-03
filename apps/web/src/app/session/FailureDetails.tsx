import { useEffect, useId, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { IconChevronRight } from '@/components/icons';
import { Collapse } from '@/components/ui/collapse';
import { CopyButton } from '@/components/ui/copy-button';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { presentFailure } from './failurePresentation';
import { useRemembered } from './rememberedState';

/** A readable reason stays visible; provider diagnostics are available without filling the page. */
export function FailureDetails({ text, detail, leading, trailing, className, reveal, retrying }: { text: string; detail?: string; leading?: ReactNode; trailing?: ReactNode; className?: string; reveal?: number; retrying?: boolean }) {
  const { t } = useLingui();
  const description = presentFailure(text, detail, { retrying });
  const [open, setOpen] = useRemembered(`failure:${detail ?? text}`, false);
  const id = useId();
  useEffect(() => { if (reveal !== undefined) setOpen(true); }, [reveal, setOpen]);
  return <div className={cn('grid min-w-0 grid-cols-[minmax(0,1fr)] [overflow-wrap:anywhere]', leading && 'grid-cols-[auto_minmax(0,1fr)] gap-x-2', className)}>
    {leading && <span className="col-start-1 row-start-1 grid place-items-center">{leading}</span>}
    <div className={cn('flex min-h-6 min-w-0 items-center gap-1 no-hover:min-h-11', leading && 'col-start-2 row-start-1')}>
      {/* With diagnostics behind it the reason keeps to one line until opened; the arrow beside it opens both. */}
      <Tip label={description.detail && !open ? description.summary : undefined}><span className={cn('min-w-0 select-text', description.detail && !open ? 'truncate' : 'whitespace-pre-wrap')}>{description.summary}</span></Tip>
      {description.detail && <Tip label={t`详情`}><button type="button" aria-expanded={open} aria-controls={id} aria-label={t`详情`} onClick={() => setOpen(!open)} className="inline-grid size-6 shrink-0 place-items-center rounded-sm text-fg-3 hover:bg-hover hover:text-fg no-hover:size-11">
          <IconChevronRight aria-hidden className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
        </button></Tip>}
      {trailing}
    </div>
    {description.detail && <Collapse open={open} className={leading ? 'col-start-2 row-start-2' : undefined}>
        <span id={id} className="relative mt-1 block rounded-lg bg-subtle text-xs text-fg-3">
          <span className="block max-h-48 select-text overflow-auto whitespace-pre-wrap break-words p-3 pr-10 font-mono no-hover:pr-12">{description.detail}</span>
          <CopyButton text={description.detail} className="absolute right-1 top-1 no-hover:right-0 no-hover:top-0" />
        </span>
      </Collapse>}
  </div>;
}
