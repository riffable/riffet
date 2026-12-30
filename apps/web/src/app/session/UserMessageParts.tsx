import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconChevronDown, IconCopy, IconTextQuote } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { copyWithToast } from '@/lib/files';
import { cn, formatBytes } from '@/lib/utils';
import type { PastedTextCard } from './composerPastedText';
import { Markdown } from './Markdown';
import { PrintRenderingContext } from './printRendering';
import { quoteLabel } from './quotes';
import { useRemembered } from './rememberedState';

/**
 * Leading block-quotes extracted from a sent user message, rendered above the bubble as quiet
 * context strips (`docs/design/user-message-and-composer.md` §5.4).
 */
export function UserMessageQuotes({ quotes }: { quotes: readonly string[] }) {
  if (!quotes.length) return null;
  return (
    <div className="flex w-full max-w-[min(80%,600px)] flex-col items-end gap-1 max-sm:max-w-[84%]">
      {quotes.map((quote, index) => (
        <Popover key={index}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="inline-flex min-h-7 max-w-full items-start gap-2 rounded-control border border-line bg-subtle/60 px-2.5 py-1.5 text-left text-xs text-fg-3 transition-colors hover:bg-hover hover:text-fg-2 focus-visible:ring-2 focus-visible:ring-focus data-[state=open]:bg-hover no-hover:min-h-11"
            >
              <span aria-hidden className="mt-0.5 h-3.5 w-0.5 shrink-0 rounded-full bg-line-strong" />
              <IconTextQuote aria-hidden className="mt-0.5 size-3 shrink-0 text-fg-4" />
              <span className="line-clamp-2 min-w-0 break-words leading-4">{quoteLabel(quote)}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" className="max-h-80 w-96 max-w-[90vw] overflow-y-auto px-4 py-3">
            <Markdown text={quote} />
          </PopoverContent>
        </Popover>
      ))}
    </div>
  );
}

/** Number of visible lines before a long user bubble collapses (§3.2). */
const COLLAPSE_VISIBLE_LINES = 8;
/** Minimum extra hidden lines required to show a collapse toggle (avoids folding 9 lines for 1). */
const COLLAPSE_MIN_EXTRA_LINES = 2;

/**
 * Wraps the inner text of a user message bubble: automatically collapses messages taller than
 * 8 lines (with at least 2 hidden lines) behind a bubble-tinted fade and an inline expand/collapse
 * toggle (`docs/design/user-message-and-composer.md` §3.2).
 */
export function CollapsibleUserBubble({
  rememberKey,
  disabled,
  children,
}: {
  rememberKey?: string;
  /** Disable local clamping when the server already truncated the prompt (`more` is shown). */
  disabled?: boolean;
  children: ReactNode;
}) {
  const printing = useContext(PrintRenderingContext);
  const [expanded, setExpanded] = useRemembered(rememberKey ? `user-bubble-expanded:${rememberKey}` : '', false);
  const [collapsible, setCollapsible] = useState(false);
  const [clampHeight, setClampHeight] = useState<number | undefined>(undefined);
  const contentRef = useRef<HTMLDivElement>(null);

  const bypass = Boolean(printing || disabled);

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el || bypass) {
      setCollapsible(false);
      return;
    }
    const measure = () => {
      const style = window.getComputedStyle(el);
      const parsedLine = parseFloat(style.lineHeight);
      const fontSize = parseFloat(style.fontSize) || 14;
      const lineHeight = Number.isFinite(parsedLine) && parsedLine > 0 ? parsedLine : fontSize * 1.65;
      const maxVisible = Math.round(lineHeight * COLLAPSE_VISIBLE_LINES);
      const threshold = Math.round(lineHeight * (COLLAPSE_VISIBLE_LINES + COLLAPSE_MIN_EXTRA_LINES));
      setClampHeight(maxVisible);
      setCollapsible(el.scrollHeight > threshold + 2);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [bypass, children]);

  // Expand automatically if browser find or transcript find targets content inside the bubble.
  useEffect(() => {
    const el = contentRef.current;
    if (!el || !collapsible || expanded) return;
    const reveal = () => setExpanded(true);
    el.addEventListener('beforematch', reveal);
    el.addEventListener('riffet:expand-for-find', reveal);
    return () => {
      el.removeEventListener('beforematch', reveal);
      el.removeEventListener('riffet:expand-for-find', reveal);
    };
  }, [collapsible, expanded, setExpanded]);

  const clamped = collapsible && !expanded && !bypass;

  return (
    <div className="min-w-0">
      <div
        ref={contentRef}
        className={cn('min-w-0', clamped && 'user-bubble-collapsed')}
        style={clamped && clampHeight ? { maxHeight: `${clampHeight}px` } : undefined}
      >
        {children}
      </div>
      {collapsible && !bypass && (
        <div className="mt-1 flex whitespace-normal">
          <Button
            size="xs"
            variant="quiet"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="-ml-2 text-fg-3"
          >
            <IconChevronDown aria-hidden className={cn('transition-transform', expanded && 'rotate-180')} />
            {expanded ? <Trans>收起</Trans> : <Trans>显示全部</Trans>}
          </Button>
        </div>
      )}
    </div>
  );
}

/**
 * Preview and edit dialog for a collapsed pasted text card inside Composer
 * (`docs/design/user-message-and-composer.md` §5.3).
 */
export function PastedTextDialog({
  card,
  open,
  onOpenChange,
  onUpdate,
  onConvertToBody,
}: {
  card?: PastedTextCard;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdate?: (nextText: string) => void;
  onConvertToBody?: () => void;
}) {
  const { t } = useLingui();
  const [draft, setDraft] = useState(card?.text ?? '');

  useEffect(() => {
    if (open && card) setDraft(card.text);
  }, [open, card]);

  if (!card) return null;

  const editable = Boolean(onUpdate);
  const changed = editable && draft !== card.text;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="content" className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="truncate">{card.title || t`粘贴的文本`}</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-2">
          <div className="text-xs text-fg-3 tabular-nums">
            <Trans>{card.lines} 行 · {formatBytes(card.bytes)}</Trans>
          </div>
          {editable ? (
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              aria-label={t`粘贴的文本`}
              rows={14}
              className="max-h-[55dvh] min-h-48 w-full resize-y rounded-container border border-line-strong bg-elevated p-3 font-mono text-xs leading-5 text-fg outline-none focus:border-accent focus:ring-3 focus:ring-accent/15"
            />
          ) : (
            <pre className="max-h-[60dvh] overflow-auto whitespace-pre-wrap break-words rounded-container bg-subtle p-3 font-mono text-xs leading-5 text-fg-2">
              {card.text}
            </pre>
          )}
        </DialogBody>
        <DialogFooter className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button size="sm" variant="quiet" onClick={() => void copyWithToast(editable ? draft : card.text)}>
              <IconCopy className="size-3.5" />
              <Trans>复制</Trans>
            </Button>
            {onConvertToBody && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  if (changed) onUpdate?.(draft);
                  onConvertToBody();
                  onOpenChange(false);
                }}
              >
                <Trans>转为正文</Trans>
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            {changed && (
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  onUpdate?.(draft);
                  onOpenChange(false);
                }}
              >
                <Trans>保存</Trans>
              </Button>
            )}
            <Button size="sm" variant="quiet" onClick={() => onOpenChange(false)}>
              <Trans>关闭</Trans>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
