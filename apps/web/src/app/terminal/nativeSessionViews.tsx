import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { ComposerSlotProps } from '@riffet/plugin-web';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { ViewEntry } from '@/plugins/catalog';
import { viewIcon } from '@/plugins/viewIcons';
import { Composer, type ComposerProps } from '../session/Composer';
import { ASSEMBLY_MS } from '../session/sessionLayout';
import { useViewShortcut } from '../session/ViewDots';
import type { SessionView } from '../state/navStore';

/**
 * Where the view dots last sat, across sessions: each tab mounts its own session, and starting from
 * the previous offset rather than the centre keeps the dots still when switching tabs. Undefined
 * until the first conversation of this page load has settled, so a reload never shows them moving.
 */
let lastDotsShift: number | undefined;

/**
 * Places the view dots on the reading column's centre line, which an aside pushes left of the
 * session's own centre. The offset is measured in the transcript and kept while another view
 * shows, so switching views never moves them.
 */
export function useViewDotsShift(chosenView: SessionView, mobileViewport: boolean, sessionColumnRef: (element: HTMLDivElement | null) => void) {
  const [readingColumn, setReadingColumn] = useState<HTMLDivElement | null>(null);
  const readingColumnRef = useCallback((element: HTMLDivElement | null) => { sessionColumnRef(element); setReadingColumn(element); }, [sessionColumnRef]);
  const [dotsShift, setDotsShift] = useState(() => lastDotsShift ?? 0);
  // Hidden until placed: the first time, the dots wait out the conversation's assembly (aside,
  // fonts) and then appear where they belong rather than sliding there.
  const [dotsPlaced, setDotsPlaced] = useState(() => lastDotsShift !== undefined);
  useLayoutEffect(() => {
    const container = readingColumn?.parentElement;
    if (!readingColumn || !container) return;
    // Layout offsets, not client rects: the column slides by transform while the aside settles.
    const measure = () => setDotsShift(Math.round(readingColumn.offsetLeft + readingColumn.offsetWidth / 2 - container.clientWidth / 2));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(readingColumn);
    observer.observe(container);
    const placed = dotsPlaced ? undefined : window.setTimeout(() => setDotsPlaced(true), ASSEMBLY_MS);
    return () => { observer.disconnect(); window.clearTimeout(placed); };
  }, [readingColumn, dotsPlaced]);
  // Only a session that can show the dots speaks for where they sit; a phone has none.
  useEffect(() => { if (dotsPlaced && !mobileViewport) lastDotsShift = dotsShift; }, [dotsPlaced, dotsShift, mobileViewport]);
  // A session opened in the terminal or canvas has no column to measure: the centre is its place,
  // and the transcript must not hide them again when the reader turns to it.
  useEffect(() => { if (!dotsPlaced && chosenView !== 'chat') setDotsPlaced(true); }, [dotsPlaced, chosenView]);
  return { readingColumnRef, dotsShift, dotsPlaced };
}

/**
 * The session's views (对话, 终端, 画布...) as icons at the head of the header's actions, for a
 * reader who keeps the switch there. The current view is told by its ink alone: one is always
 * selected, so a fill would be a permanent pill.
 */
export function ViewSwitch({ views, value, onChange }: { views: ViewEntry[]; value: SessionView; onChange: (view: SessionView) => void }) {
  const { t } = useLingui();
  const viewShortcut = useViewShortcut();
  return (
    <div role="tablist" aria-label={t`会话视图`} className="flex items-center gap-0.5">
      {views.map((view, index) => {
        const Icon = viewIcon(view);
        return (
          <Tip key={view.id} label={view.title} kbd={viewShortcut(index)}>
            <Button size="icon-sm" variant="quiet" role="tab" aria-selected={value === view.id} aria-label={view.title} className={cn('size-7', value === view.id ? 'text-fg' : 'text-fg-4 hover:text-fg-2')} onClick={() => onChange(view.id)}><Icon /></Button>
          </Tip>
        );
      })}
    </div>
  );
}

/** The chat composer's props for the plugin view that draws it in place; absent where the conversation takes no message. */
export const ComposerSlotContext = createContext<ComposerProps | null>(null);

/**
 * The conversation's composer as a session view draws it. A module-level component, so its identity
 * never changes and a view that keeps it mounted keeps the caret; what changes reaches it through
 * the context. The draft key is the chat's, so a draft begun in either view is there in the other.
 */
export function SessionComposerSlot({ autoFocus, className, onSent }: ComposerSlotProps) {
  const shared = useContext(ComposerSlotContext);
  const sent = useRef(onSent);
  sent.current = onSent;
  const submit = shared?.onSubmit;
  const onSubmit = useCallback<ComposerProps['onSubmit']>(async (text, attachments, context, onStored) => {
    const ok = await submit!(text, attachments, context, onStored);
    if (ok) sent.current?.(text);
    return ok;
  }, [submit]);
  if (!shared) return null;
  return (
    <div className={className}>
      <Composer {...shared} autoFocus={autoFocus ?? false} onSubmit={onSubmit} />
    </div>
  );
}
