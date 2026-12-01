import { useCallback, useMemo, type ComponentType } from 'react';
import { useLingui } from '@lingui/react/macro';
import type { ProjectTaskBarProps } from '@riffet/plugin-web';
import type { Task, TaskAction } from '@contracts';
import { IconChevronDown, IconEllipsis, IconListChecks, IconPlay, IconSquare } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { focusTask, useTaskActions } from '@/lib/tasks';
import { cn } from '@/lib/utils';
import type { ViewEntry } from './catalog';
import { useProjectViewEntries } from './ProjectViews';
import {
  ChoiceChip, isTaskOpen, partitionTaskActions, sharedChoices, TASK_ACTION_ICONS, taskChipClass,
  TaskMenuItems, usePickedTaskAction, useProviderTasks, useTaskChoices, useTaskRunner,
} from './taskControls';
import { viewIcon } from './viewIcons';

/** The task provider id of a declarative `tasks` view, or undefined for other views. */
function tasksProviderOf(view: ViewEntry): string | undefined {
  return view.render?.kind === 'declarative' && view.render.declaration.renderer?.kind === 'tasks'
    ? view.render.declaration.renderer.provider
    : undefined;
}

/**
 * Icon for a companion tool-window shortcut in the IDE header: uses the view's declared SVG when it has one,
 * else derives a semantic glyph from its task actions so sibling views (e.g. Logcat vs Configs) stay distinct.
 */
function CompanionIcon({ view, actions }: { view: ViewEntry; actions: readonly TaskAction[] }) {
  if (!view.iconSvg) {
    const provider = tasksProviderOf(view);
    if (provider) {
      const own = actions.filter((action) => action.providerId === provider);
      const { toolbar, sections } = partitionTaskActions(own);
      const firstIcon = toolbar[0]?.icon ?? (sections.length > 0 ? undefined : own[0]?.icon);
      if (firstIcon) {
        const ActionGlyph = TASK_ACTION_ICONS[firstIcon];
        return <ActionGlyph />;
      }
      if (sections.length > 0) return <IconListChecks />;
    }
  }
  const Icon = viewIcon(view);
  return <Icon />;
}

/**
 * Compact IDE-style project task toolbar for a `main` view's `headerActions` slot:
 * renders the primary task provider's shared choice chips, ungrouped icon actions (Run, Build, Sync…),
 * running stop control and grouped overflow menu, followed by shortcut icons for companion tool views.
 */
export function PluginProjectTaskBar({ projectId, visible = true, onOpenView, activeViewId, self }: ProjectTaskBarProps & { self: string | undefined }) {
  const views = useProjectViewEntries(projectId, self);
  const offered = useTaskActions(projectId);
  const allActions = offered?.actions ?? [];

  // Primary provider: prefer a non-log build/run provider with a primary action, then a configuration picker
  // (e.g. Run Configurations), before falling back to any other tasks view (such as Logcat).
  const primary = useMemo(() => {
    const taskViews = views
      .map((view) => ({ view, provider: tasksProviderOf(view) }))
      .filter((item): item is { view: ViewEntry; provider: string } => Boolean(item.provider));
    const withActions = taskViews
      .map((item) => ({ ...item, actions: allActions.filter((action) => action.providerId === item.provider) }))
      .filter((item) => item.actions.length > 0);
    const isLogOnly = (actions: readonly TaskAction[]) => actions.every((action) => action.icon === 'log');
    return withActions.find((item) => !isLogOnly(item.actions) && item.actions.some((action) => !action.group && action.primary))
      ?? withActions.find((item) => !isLogOnly(item.actions) && partitionTaskActions(item.actions).picking)
      ?? withActions.find((item) => !isLogOnly(item.actions))
      ?? withActions[0];
  }, [views, allActions]);

  const companions = useMemo(
    () => views.filter((view) => view.id !== primary?.view.id),
    [views, primary],
  );

  if (!primary && companions.length === 0) return null;

  return (
    <div className="flex shrink-0 items-center gap-0.5 max-md:hidden">
      {primary && (
        <PrimaryTaskControls
          projectId={projectId}
          view={primary.view}
          provider={primary.provider}
          actions={primary.actions}
          visible={visible}
          onOpenView={onOpenView}
        />
      )}
      {primary && companions.length > 0 && <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-line" />}
      {companions.map((view) => (
        <Tip key={view.id} label={view.title}>
          <Button
            size="icon-sm"
            variant="quiet"
            aria-label={view.title}
            aria-pressed={activeViewId === view.id}
            className={cn(activeViewId === view.id && 'bg-active text-fg')}
            onClick={() => onOpenView?.(view.id)}
          >
            <CompanionIcon view={view} actions={allActions} />
          </Button>
        </Tip>
      ))}
      <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-line-strong" />
    </div>
  );
}

function PrimaryTaskControls({ projectId, view, provider, actions, visible, onOpenView }: {
  projectId: string;
  view: ViewEntry;
  provider: string;
  actions: readonly TaskAction[];
  visible: boolean;
  onOpenView?: ((viewId: string) => void) | undefined;
}) {
  const { t } = useLingui();
  const { tasks, merge } = useProviderTasks(projectId, provider, undefined, visible);
  const fields = useMemo(() => sharedChoices(actions), [actions]);
  const { values, choose } = useTaskChoices(projectId, provider, fields);
  const { toolbar, sections, picking } = useMemo(() => partitionTaskActions(actions), [actions]);
  const { picked: pickedAction, pick } = usePickedTaskAction(projectId, provider, actions);

  const openTask = useCallback((task: Task) => {
    focusTask(task.id);
    onOpenView?.(view.id);
  }, [onOpenView, view.id]);

  const openHolder = useCallback(() => {
    onOpenView?.(view.id);
  }, [onOpenView, view.id]);

  const { starting, cancelBusy, request, cancel, dialogs, text } = useTaskRunner({
    projectId, values, merge, onStarted: openTask, onBusyHolder: openHolder,
  });

  const openTaskNow = (tasks ?? []).find(isTaskOpen);
  const runningActions = useMemo(() => new Set((tasks ?? []).filter(isTaskOpen).map((task) => task.actionId)), [tasks]);
  const busyOf = (action: TaskAction) => starting === action.id || runningActions.has(action.id);

  const toolbarActionButton = (action: TaskAction) => {
    const Icon = action.icon ? TASK_ACTION_ICONS[action.icon] : IconPlay;
    const running = runningActions.has(action.id);
    const busy = busyOf(action);
    const label = text(action.title) ?? action.id;
    return (
      <Tip key={action.id} label={running ? t`${label}（运行中）` : label}>
        <Button
          size="icon-sm"
          variant="quiet"
          aria-label={label}
          disabled={!running && Boolean(starting)}
          onClick={() => {
            if (running && openTaskNow) {
              focusTask(openTaskNow.id);
              onOpenView?.(view.id);
              return;
            }
            if (!busy) request(action);
          }}
        >
          {busy ? <Spinner /> : <Icon className={action.primary ? 'text-success' : undefined} />}
        </Button>
      </Tip>
    );
  };

  return (
    <>
      {dialogs}
      {fields.map((field) => (
        <ChoiceChip
          key={field.key}
          field={field}
          value={values[field.key]!}
          label={text(field.label) ?? field.key}
          onChange={(value) => choose(field.key, value)}
          className="max-w-36"
        />
      ))}
      {picking && pickedAction && (() => {
        const label = text(pickedAction.title) ?? pickedAction.id;
        const running = runningActions.has(pickedAction.id);
        return (
          <>
            <DropdownMenu>
              <DropdownMenuTrigger className={cn(taskChipClass, 'max-w-52 font-sans')}>
                <span className="min-w-0 truncate text-left">{label}</span>
                <IconChevronDown aria-hidden className="size-3 shrink-0 text-fg-3" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="max-h-[min(36rem,70vh)] min-w-56 overflow-y-auto">
                <TaskMenuItems sections={sections} text={text} starting={starting} busyOf={busyOf} onSelect={pick} current={pickedAction} />
              </DropdownMenuContent>
            </DropdownMenu>
            <Tip label={running ? t`${label}（运行中）` : label}>
              <Button
                size="icon-sm"
                variant="quiet"
                aria-label={label}
                disabled={!running && Boolean(starting)}
                onClick={() => {
                  if (running && openTaskNow) {
                    focusTask(openTaskNow.id);
                    onOpenView?.(view.id);
                    return;
                  }
                  if (!busyOf(pickedAction)) request(pickedAction);
                }}
              >
                {busyOf(pickedAction) ? <Spinner /> : <IconPlay className="text-success" />}
              </Button>
            </Tip>
            {toolbar.map(toolbarActionButton)}
          </>
        );
      })()}
      {!picking && toolbar.map(toolbarActionButton)}
      {openTaskNow && (
        <Tip label={openTaskNow.state === 'cancelling' ? t`正在取消` : t`停止`}>
          <Button
            size="icon-sm"
            variant="quiet"
            aria-label={t`停止`}
            disabled={openTaskNow.state === 'cancelling' || cancelBusy}
            onClick={() => void cancel(openTaskNow)}
          >
            <IconSquare className="size-3 text-danger" />
          </Button>
        </Tip>
      )}
      {!picking && sections.length > 0 && (
        <DropdownMenu>
          <Tip label={t`更多操作`}>
            <DropdownMenuTrigger asChild>
              <Button size="icon-sm" variant="quiet" aria-label={t`更多操作`}>
                <IconEllipsis />
              </Button>
            </DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent align="end" className="max-h-96 min-w-44 overflow-y-auto">
            <TaskMenuItems sections={sections} text={text} starting={starting} busyOf={busyOf} onSelect={request} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
}

// perf-rules: allow bounded by the small number of built-in plugins that request a project task bar
const taskBars = new Map<string, ComponentType<ProjectTaskBarProps>>();

/** `UiKit.ProjectTaskBar` bound to the asking plugin `self`, stable across renders. */
export function projectTaskBarFor(self: string | undefined): ComponentType<ProjectTaskBarProps> {
  const key = self ?? '';
  let bar = taskBars.get(key);
  if (!bar) {
    bar = function BoundProjectTaskBar(props: ProjectTaskBarProps) {
      return <PluginProjectTaskBar {...props} self={self} />;
    };
    taskBars.set(key, bar);
  }
  return bar;
}
