import { useMemo } from 'react';
import type { ProjectViewInfo, ProjectViewProps } from '@riffet/plugin-web';
import { useStore } from '@/lib/store';
import { useProjectTypes, useTaskActions } from '@/lib/tasks';
import { useViewPrefs } from '../app/session/viewPrefs';
import { useHasGit } from '../app/state/gitStatusStore';
import { useStores } from '../app/state/stores';
import { matches, type ViewEntry } from './catalog';
import { PluginView } from './PluginView';
import { ProjectFileOpener } from './projectFileOpener';
import { useViewCatalog } from './registry';
import { viewIcon } from './viewIcons';

// perf-rules: allow immutable empty set shared across renders
const NO_CAPABILITIES: ReadonlySet<string> = new Set();
const GIT_CAPABILITIES: ReadonlySet<string> = new Set(['git']);

/** A declarative `tasks` view is hidden once the server reports no actions for its provider (e.g. a workspace handler replaced it). */
export function hasOfferedTaskActions(view: ViewEntry, offeredProviders: ReadonlySet<string> | undefined): boolean {
  if (!offeredProviders) return true;
  if (view.render?.kind !== 'declarative' || view.render.declaration.renderer?.kind !== 'tasks') return true;
  const provider = view.render.declaration.renderer.provider;
  return !provider || offeredProviders.has(provider);
}

/**
 * The side panel's plugin views of a project, for a page with no conversation: per-project views only (one that
 * belongs to a conversation has none here), judged by the same facts as the side panel (`useSidebarViews`) with
 * `hasSession` false, without the ones the reader hid there, nor the asking plugin's own.
 */
export function useProjectViewEntries(projectId: string | undefined, self: string | undefined): ViewEntry[] {
  const { lists } = useStores();
  const project = useStore(lists, (state) => state.projects.find((item) => item.id === projectId));
  const catalog = useViewCatalog();
  const hasGit = useHasGit(project);
  const projectTypes = useProjectTypes(project?.id);
  const taskActions = useTaskActions(project?.id);
  const offeredProviders = useMemo(() => (taskActions ? new Set(taskActions.actions.map((action) => action.providerId)) : undefined), [taskActions]);
  const hidden = useViewPrefs((state) => state.sidebarHidden);
  return useMemo(() => (project ? catalog.filter((view) => view.location === 'sidebar' && view.pluginId && view.pluginId !== self && view.instances === 'per-project' && !hidden.includes(view.id)
    && hasOfferedTaskActions(view, offeredProviders)
    && matches(view.when, { hasProject: true, hasSession: false, projectSystem: project.system, capabilities: hasGit ? GIT_CAPABILITIES : NO_CAPABILITIES, projectTypes })) : []),
  [catalog, project, self, hidden, hasGit, projectTypes, offeredProviders]);
}

const NO_VIEWS: readonly ProjectViewInfo[] = [];

/** `PluginHost.useProjectViews` for the plugin `self`: a hook, one function per plugin so it holds across renders. */
const hooks = new Map<string, (projectId: string | undefined) => readonly ProjectViewInfo[]>();
export function projectViewsHook(self: string | undefined): (projectId: string | undefined) => readonly ProjectViewInfo[] {
  const key = self ?? '';
  let hook = hooks.get(key);
  if (!hook) {
    hook = function useProjectViewInfos(projectId: string | undefined) {
      const views = useProjectViewEntries(projectId, self);
      return useMemo(() => (views.length ? views.map((view) => ({ id: view.id, title: view.title, icon: viewIcon(view) })) : NO_VIEWS), [views]);
    };
    hooks.set(key, hook);
  }
  return hook;
}

/** `UiKit.ProjectView`: one of those views drawn in the asking page, its file links handed to `onOpenFile`. */
export function PluginProjectView({ projectId, viewId, visible = true, onOpenFile }: ProjectViewProps) {
  const catalog = useViewCatalog();
  const entry = catalog.find((view) => view.id === viewId && view.location === 'sidebar');
  if (!entry) return null;
  return (
    <ProjectFileOpener.Provider value={onOpenFile}>
      <PluginView entry={entry} projectId={projectId} visible={visible} />
    </ProjectFileOpener.Provider>
  );
}
