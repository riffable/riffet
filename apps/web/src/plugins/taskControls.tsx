import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentType } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { LocalizedText, Task, TaskAction, TaskActionIcon, TaskConfirmation, TaskParamField, TaskParams, TaskState } from '@contracts';
import {
  IconChevronDown, IconFileText, IconImage, IconListChecks, IconOctagonX, IconPackage, IconPlay, IconRotateCw, IconSearch, IconTrash2, type IconProps,
} from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { HttpError } from '@/lib/errors';
import { localizedText, pluginTitle, usePlugins } from '@/lib/plugins';
import { focusTask, taskConfirmation, tasksApi } from '@/lib/tasks';
import { toast } from '@/lib/toast';
import { useVisibleInterval } from '@/lib/use-visible-interval';
import { cn, errorMessage, newId } from '@/lib/utils';
import { useStores } from '../app/state/stores';
import { TaskConfirmDialog } from './TaskConfirmDialog';

/*
 * Shared task-action controls and state used by both the side-panel `TasksView` and the compact
 * IDE header `ProjectTaskBar`: action icons, choice pickers synced across instances, confirmation
 * dialogs, and provider task tracking.
 */

export const TASK_RECENT = 20;
const TASK_POLL_MS = 2000;

export const TASK_ACTION_ICONS: Record<TaskActionIcon, ComponentType<IconProps>> = {
  run: IconPlay, build: IconPackage, test: IconListChecks, inspect: IconSearch, clean: IconTrash2,
  crash: IconOctagonX, screenshot: IconImage, sync: IconRotateCw, log: IconFileText,
};

export const isTaskOpen = (task: Pick<Task, 'state'>): boolean => task.state === 'running' || task.state === 'cancelling';
/** A task only moves forward: a read that was in flight while a newer answer arrived must not take it back. */
const rank = (state: TaskState): number => (state === 'running' ? 0 : state === 'cancelling' ? 1 : 2);
const newest = (a: Task, b: Task): number => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0);

/** This provider's recent tasks in the project, kept current by the server's `task` events and a poll while one is open. */
export function useProviderTasks(projectId: string, provider: string, signal: AbortSignal | undefined, visible: boolean) {
  const { lists } = useStores();
  const [tasks, setTasks] = useState<Task[]>();

  // Reset when switching project or provider so stale tasks from another project are never flashed.
  useEffect(() => { setTasks(undefined); }, [projectId, provider]);

  const merge = useCallback((incoming: readonly Task[], replace: boolean) => setTasks((current) => {
    const byId = new Map((replace ? [] : current ?? []).map((task) => [task.id, task]));
    for (const task of incoming) {
      if (task.projectId !== projectId || task.providerId !== provider) continue;
      const known = (current ?? []).find((item) => item.id === task.id);
      byId.set(task.id, known && rank(known.state) > rank(task.state) ? known : task);
    }
    return [...byId.values()].sort(newest).slice(0, TASK_RECENT);
  }), [projectId, provider]);

  const refresh = useCallback(async () => {
    try {
      const list = await tasksApi.list(projectId, TASK_RECENT, signal);
      if (!signal?.aborted) merge(list, true);
    } catch { /* the next event or poll reads again; what is shown stays */ }
  }, [projectId, signal, merge]);

  // The list on arrival, whenever the view is shown again, and for each task event of this project.
  useEffect(() => {
    if (!visible) return;
    void refresh();
    let timer: number | undefined;
    const off = lists.onTask((event) => {
      if (event && event.projectId !== projectId) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), 150);
    });
    return () => { off(); window.clearTimeout(timer); };
  }, [visible, projectId, lists, refresh]);

  // An open task is also read directly, so a missed event costs seconds, not the state.
  const openIds = (tasks ?? []).filter(isTaskOpen).map((task) => task.id).join(',');
  useVisibleInterval(() => {
    for (const id of openIds.split(',')) {
      tasksApi.get(id, signal).then((task) => { if (!signal?.aborted) merge([task], false); }, () => undefined);
    }
  }, TASK_POLL_MS, visible && Boolean(openIds));

  return { tasks, merge };
}

/** The choices a provider's actions share, by key: one selector for each, whichever action is started. */
export function sharedChoices(actions: readonly TaskAction[]): TaskParamField[] {
  const byKey = new Map<string, TaskParamField>();
  for (const action of actions) for (const field of action.params ?? []) if (field.kind === 'choice' && field.options?.length && !byKey.has(field.key)) byKey.set(field.key, field);
  return [...byKey.values()];
}

/** What a start of `action` sends: the shared selections it declares, nothing it does not. */
export function paramsFor(action: TaskAction, values: Readonly<Record<string, string>>): TaskParams | undefined {
  const params: TaskParams = {};
  for (const field of action.params ?? []) if (field.kind === 'choice' && values[field.key] && field.options?.includes(values[field.key]!)) params[field.key] = values[field.key]!;
  return Object.keys(params).length ? params : undefined;
}

const groupKey = (group: LocalizedText | undefined): string => (group ? JSON.stringify(group) : '');

export interface TaskActionSection { key: string; group: LocalizedText; actions: TaskAction[] }

/**
 * Splits a provider's actions into ungrouped toolbar buttons and grouped menu sections.
 * A provider with grouped actions and no primary ungrouped action (e.g. Run Configurations, optionally
 * accompanied by extra top-level icons such as a workspace sync action) renders as a picker plus any toolbar actions.
 */
export function partitionTaskActions(actions: readonly TaskAction[]): { toolbar: TaskAction[]; sections: TaskActionSection[]; picking: boolean } {
  const toolbar = actions.filter((action) => !action.group).sort((a, b) => Number(Boolean(b.primary)) - Number(Boolean(a.primary)));
  const sections: TaskActionSection[] = [];
  for (const action of actions) {
    if (!action.group) continue;
    const key = groupKey(action.group);
    const section = sections.find((item) => item.key === key) ?? sections[sections.push({ key, group: action.group, actions: [] }) - 1]!;
    section.actions.push(action);
  }
  const hasPrimaryToolbar = toolbar.some((action) => action.primary);
  return { toolbar, sections, picking: !hasPrimaryToolbar && sections.length > 0 };
}

// ── Shared localStorage-backed store so header toolbar and side-panel view stay in sync ──

// perf-rules: allow bounded in-tab storage listeners, removed on unmount
const storageListeners = new Map<string, Set<() => void>>();
// perf-rules: allow memoized snapshots keyed by localStorage key, one per active project/provider
const rawCache = new Map<string, string | null>();

function subscribeStorage(key: string, listener: () => void): () => void {
  let set = storageListeners.get(key);
  if (!set) { set = new Set(); storageListeners.set(key, set); }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) { storageListeners.delete(key); rawCache.delete(key); }
  };
}

function readStorageRaw(key: string): string | null {
  try {
    const value = localStorage.getItem(key);
    rawCache.set(key, value);
    return value;
  } catch {
    return rawCache.get(key) ?? null;
  }
}

function writeStorageRaw(key: string, value: string): void {
  rawCache.set(key, value);
  // perf-rules: allow raw string store must keep an empty action id distinct from a missing key
  try { localStorage.setItem(key, value); } catch { /* kept in memory for this view only */ }
  const set = storageListeners.get(key);
  if (set) for (const listener of set) listener();
}

/** The selections of one provider in one project, synced across instances and kept on this device. */
export function useTaskChoices(projectId: string, provider: string, fields: readonly TaskParamField[]) {
  const key = `riffet.tasks.choices.v1.${projectId}.${provider}`;
  const raw = useSyncExternalStore(
    useCallback((listener) => subscribeStorage(key, listener), [key]),
    () => readStorageRaw(key),
  );
  let saved: Record<string, string> = {};
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') saved = parsed as Record<string, string>;
    } catch { /* ignore malformed storage */ }
  }
  const values: Record<string, string> = {};
  for (const field of fields) {
    const value = saved[field.key];
    values[field.key] = value && field.options?.includes(value) ? value : String(field.default ?? field.options?.[0] ?? '');
  }
  const choose = useCallback((field: string, value: string) => {
    let current: Record<string, string> = {};
    const existing = readStorageRaw(key);
    if (existing) {
      try {
        const parsed: unknown = JSON.parse(existing);
        if (parsed && typeof parsed === 'object') current = parsed as Record<string, string>;
      } catch { /* ignore */ }
    }
    writeStorageRaw(key, JSON.stringify({ ...current, [field]: value }));
  }, [key]);
  return { values, choose };
}

/** The picked action of a provider that is a picker, synced across instances and kept on this device. */
export function usePickedTaskAction(projectId: string, provider: string, actions: readonly TaskAction[]) {
  const key = `riffet.tasks.picked.v1.${projectId}.${provider}`;
  const id = useSyncExternalStore(
    useCallback((listener) => subscribeStorage(key, listener), [key]),
    () => readStorageRaw(key) ?? undefined,
  );
  const picked = actions.find((action) => action.id === id) ?? actions.find((action) => action.group);
  const pick = useCallback((action: TaskAction) => { writeStorageRaw(key, action.id); }, [key]);
  return { picked, pick };
}

export const taskChipClass = 'flex h-7 min-w-0 items-center gap-1 rounded-md px-2 text-xs text-fg-2 outline-none hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus data-[state=open]:bg-hover data-[state=open]:text-fg max-md:h-10';

/** One shared selection as a compact menu; its name is the menu's label, the value is what shows. */
export function ChoiceChip({ field, value, label, onChange, className }: { field: TaskParamField; value: string; label: string; onChange: (value: string) => void; className?: string }) {
  return (
    <DropdownMenu>
      <Tip label={label}>
        <DropdownMenuTrigger
          aria-label={label}
          className={cn(taskChipClass, 'max-w-44 font-mono', className)}
        >
          <span className="min-w-0 truncate">{value}</span>
          <IconChevronDown aria-hidden className="size-3 shrink-0 text-fg-3" />
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent className="max-h-72 overflow-y-auto">
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          {field.options!.map((option) => <DropdownMenuRadioItem key={option} value={option} className="font-mono text-xs">{option}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Grouped task actions as dropdown menu items, either runnable directly or selectable as a picker. */
export function TaskMenuItems({ sections, text, starting, busyOf, onSelect, current }: {
  sections: readonly TaskActionSection[];
  text: (value: LocalizedText | undefined) => string | undefined;
  starting: string | undefined;
  busyOf: (action: TaskAction) => boolean;
  onSelect: (action: TaskAction) => void;
  current?: TaskAction;
}) {
  return (
    <>
      {sections.map((section, index) => (
        <DropdownMenuGroup key={section.key}>
          {index > 0 && <DropdownMenuSeparator />}
          <DropdownMenuLabel className="text-2xs">{text(section.group)}</DropdownMenuLabel>
          {section.actions.map((action) => {
            // In a picker the rows are names to choose from: only a glyph that sets one apart (a clean) is drawn.
            const Icon = action.icon && !(current && action.icon === 'run') ? TASK_ACTION_ICONS[action.icon] : current ? undefined : IconPlay;
            return (
              <DropdownMenuItem key={action.id} disabled={!current && (Boolean(starting) || busyOf(action))} onSelect={() => onSelect(action)} className={cn(current && 'pl-3', current?.id === action.id && 'bg-active')}>
                {busyOf(action) ? <Spinner /> : Icon ? <Icon /> : null}<span className="min-w-0 flex-1 truncate">{text(action.title) ?? action.id}</span>
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
      ))}
    </>
  );
}

/** The question of an action that asks before every start, in the provider's words. */
export function AskTaskDialog({ action, text, onConfirm, onCancel }: { action: TaskAction | undefined; text: (value: LocalizedText | undefined) => string | undefined; onConfirm: () => void; onCancel: () => void }) {
  // The content stays through the closing animation after `action` is cleared.
  const last = useRef(action);
  if (action) last.current = action;
  const shown = action ?? last.current;
  return (
    <Dialog open={Boolean(action)} onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{text(shown?.title) ?? shown?.id}</DialogTitle>
          <DialogDescription className="whitespace-pre-line">{text(shown?.confirm)}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}><Trans>取消</Trans></Button>
          <Button variant="primary" onClick={onConfirm}><Trans>运行</Trans></Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Starts and cancels actions of a project's task provider with idempotent request ids,
 * installed-package command confirmation, and per-action confirmation dialogs.
 */
export function useTaskRunner({ projectId, values, signal, merge, onStarted, onBusyHolder }: {
  projectId: string;
  values: Readonly<Record<string, string>>;
  signal?: AbortSignal | undefined;
  merge: (incoming: readonly Task[], replace: boolean) => void;
  onStarted?: (task: Task) => void;
  onBusyHolder?: (taskId: string) => void;
}) {
  const { i18n } = useLingui();
  const plugins = usePlugins();
  const [starting, setStarting] = useState<string>();
  const attempt = useRef<{ key: string; requestId: string } | undefined>(undefined);
  const [confirming, setConfirming] = useState<{ action: TaskAction; params?: TaskParams; confirmation: TaskConfirmation }>();
  const [asking, setAsking] = useState<TaskAction>();
  const [cancelBusy, setCancelBusy] = useState(false);

  const text = useCallback((value: LocalizedText | undefined) => localizedText(value, [i18n.locale]), [i18n.locale]);

  const start = useCallback(async (action: TaskAction, params: TaskParams | undefined, confirm?: string) => {
    if (starting) return;
    setStarting(action.id);
    const key = `${action.id}|${JSON.stringify(params ?? {})}`;
    const requestId = attempt.current?.key === key ? attempt.current.requestId : newId();
    attempt.current = { key, requestId };
    try {
      const task = await tasksApi.start({ requestId, projectId, providerId: action.providerId, actionId: action.id, ...(params ? { params } : {}), ...(confirm ? { confirm } : {}) });
      attempt.current = undefined;
      if (signal?.aborted) return;
      merge([task], false);
      onStarted?.(task);
    } catch (error) {
      if (error instanceof HttpError && error.status >= 400 && error.status < 500) attempt.current = undefined;
      if (signal?.aborted) return;
      const confirmation = taskConfirmation(error);
      if (confirmation) { setConfirming({ action, ...(params ? { params } : {}), confirmation }); return; }
      const holder = error instanceof HttpError && error.code === 'TASK_BUSY' ? (error.details as { taskId?: unknown } | undefined)?.taskId : undefined;
      if (typeof holder === 'string') {
        focusTask(holder);
        onBusyHolder?.(holder);
      } else {
        toast.error(errorMessage(error));
      }
    } finally { setStarting(undefined); }
  }, [starting, projectId, signal, merge, onStarted, onBusyHolder]);

  const request = useCallback((action: TaskAction) => {
    if (action.confirm) setAsking(action);
    else void start(action, paramsFor(action, values));
  }, [start, values]);

  const cancel = useCallback(async (task: Task) => {
    setCancelBusy(true);
    try {
      const updated = await tasksApi.cancel(task.id);
      if (!signal?.aborted) merge([updated], false);
    } catch (error) {
      if (!signal?.aborted) toast.error(errorMessage(error));
    } finally { setCancelBusy(false); }
  }, [signal, merge]);

  const dialogs = (
    <>
      <TaskConfirmDialog
        title={confirming ? pluginTitle(plugins, confirming.action.pluginId, [i18n.locale]) : ''}
        projectId={projectId}
        confirmation={confirming?.confirmation}
        onCancel={() => setConfirming(undefined)}
        onConfirm={() => {
          if (!confirming) return;
          const { action, params, confirmation } = confirming;
          setConfirming(undefined);
          void start(action, params, confirmation.fingerprint);
        }}
      />
      <AskTaskDialog
        action={asking}
        text={text}
        onCancel={() => setAsking(undefined)}
        onConfirm={() => {
          if (!asking) return;
          const action = asking;
          setAsking(undefined);
          void start(action, paramsFor(action, values));
        }}
      />
    </>
  );

  return { starting, cancelBusy, request, cancel, dialogs, text };
}
