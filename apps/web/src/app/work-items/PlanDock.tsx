import { useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconChevronDown } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { serverOfObject } from '@/lib/server-routing';
import { useServerAvailability } from '../state/serverAvailability';
import { HttpError, errorMessage } from '@/lib/errors';
import { toast } from '@/lib/toast';
import { cn, readStored, writeStored } from '@/lib/utils';
import { useLists, useStores, useWorkItems } from '../state/stores';
import { useComposerFullscreen } from '../session/ComposerFullscreen';
import { AssigneeMark, StatusIcon, WorkItemNumber } from './parts';

const DISMISSED_KEY = 'riffet.assistant.dismissedPlans';
const MAX_DISMISSED = 200;

function readDismissed(): ReadonlySet<string> {
  try {
    const raw = readStored(DISMISSED_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []);
  } catch { return new Set(); }
}

function writeDismissed(ids: ReadonlySet<string>): void {
  writeStored(DISMISSED_KEY, ids.size ? JSON.stringify([...ids].slice(-MAX_DISMISSED)) : undefined);
}

/**
 * The conversation's planned tasks, above its composer (docs/TASK-BOARD.md §5.1): tasks created in
 * this conversation via `task_create` that wait for 开始. A task leaves once started, opened on the
 * board, or dismissed here (staying in 待办 on the board).
 */
export function PlanDock({ sessionId }: { sessionId: string }) {
  const { t } = useLingui();
  const fullscreen = useComposerFullscreen();
  const server = useServerAvailability({ objectId: sessionId });
  const linked = Boolean(serverOfObject(sessionId));
  const { workItems, nav } = useStores();
  const items = useWorkItems((state) => state.items);
  useEffect(() => { workItems.ensureLoaded(sessionId); }, [workItems, sessionId]);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(readDismissed);
  const planned = useMemo(
    () => items?.filter((item) => item.source === 'assistant' && item.sourceSessionId === sessionId && item.status === 'todo' && !dismissed.has(item.id)),
    [items, sessionId, dismissed],
  );
  const projects = useLists((state) => state.projects);
  const [starting, setStarting] = useState<string>();
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLElement>(null);
  const multiple = (planned?.length ?? 0) > 1;
  useEffect(() => {
    if (!multiple && open) setOpen(false);
  }, [multiple, open]);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node | null)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);
  if (!planned?.length) return null;

  const dismiss = (id: string) => setDismissed((current) => {
    if (current.has(id)) return current;
    const next = new Set(current);
    next.add(id);
    writeDismissed(next);
    return next;
  });

  const undismiss = (id: string) => setDismissed((current) => {
    if (!current.has(id)) return current;
    const next = new Set(current);
    next.delete(id);
    writeDismissed(next);
    return next;
  });

  const start = async (id: string) => {
    setStarting(id);
    dismiss(id);
    try {
      if (!await workItems.command(id, async (api) => (await api.startWorkItem(id)).item)) undismiss(id);
    } catch (error) {
      const settled = error instanceof HttpError && (error.code === 'WORK_ITEM_STARTED' || error.code === 'WORK_ITEM_DONE' || error.code === 'WORK_ITEM_NOT_FOUND');
      if (!settled) undismiss(id);
      toast.error(errorMessage(error, t`无法开始这个任务`));
    } finally {
      setStarting(undefined);
    }
  };

  const openItem = (id: string) => {
    dismiss(id);
    void nav.navigate(() => nav.openTaskDetail(id), { history: 'push' });
  };

  const renderRow = (item: (typeof planned)[number]) => (
    <li key={item.id} className="flex min-h-11 min-w-0 items-center gap-2 px-1.5 md:min-h-8">
      <StatusIcon status={item.status} />
      <button type="button" onClick={() => openItem(item.id)} className="flex min-w-0 flex-1 items-center gap-2 rounded-small text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-focus">
        <WorkItemNumber item={item} />
        <AssigneeMark assignee={item.assignee} itemId={item.id} />
        <span className="min-w-0 truncate text-fg hover:underline">{item.title}</span>
        <span className="shrink-0 truncate text-xs text-fg-3">{projects.find((project) => project.id === item.projectId)?.name}</span>
      </button>
      <span className="flex shrink-0 items-center gap-1.5">
        {!(linked && item.assignee.kind === 'member') && <Button size="xs" variant="secondary" disabled={server.offline} busy={starting === item.id} onClick={() => void start(item.id)}><Trans>开始</Trans></Button>}
        <Button size="xs" variant="secondary" onClick={() => dismiss(item.id)}><Trans>移除</Trans></Button>
      </span>
    </li>
  );

  if (!multiple) {
    return (
      <ul className="flex flex-col rounded-floating bg-elevated px-2 py-1 max-md:border max-md:border-line-strong md:shadow-composer" aria-label={t`待开始的任务`}>
        {renderRow(planned[0]!)}
      </ul>
    );
  }

  return (
    <section ref={containerRef} className="relative" aria-label={t`待开始的任务`}>
      {open && (
        <ul
          data-composer-overlay
          className={cn(
            'absolute inset-x-0 z-20 flex max-h-60 flex-col overflow-y-auto overscroll-contain rounded-floating border border-line-strong bg-elevated px-2 py-1 shadow-pop',
            fullscreen ? 'top-full mt-1.5' : 'bottom-full mb-1.5',
          )}
        >
          {planned.map(renderRow)}
        </ul>
      )}
      <div className="rounded-floating bg-elevated px-3 py-1 max-md:border max-md:border-line-strong max-md:shadow-soft md:shadow-composer">
        <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className="flex h-11 w-full min-w-0 items-center gap-2 text-left md:h-8">
          <StatusIcon status="todo" />
          <span className="shrink-0 text-sm font-medium text-fg">{t`待开始的任务`}</span>
          <span className="shrink-0 tabular-nums text-xs text-fg-3">{planned.length}</span>
          <span className="min-w-0 flex-1 truncate text-xs text-fg-3">{planned[0]!.title}</span>
          <IconChevronDown className={cn('size-3.5 shrink-0 text-fg-4 transition-transform duration-[var(--duration-base)] ease-[var(--ease-standard)]', open && 'rotate-180')} />
        </button>
      </div>
    </section>
  );
}
