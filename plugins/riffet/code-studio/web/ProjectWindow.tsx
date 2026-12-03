import type { ComponentProps } from 'react';
import { usePluginHost } from '@riffet/plugin-web';
import type { Messages } from './messages';
import { WindowHeader, type WindowFrame } from './toolWindows';
import type { TreeMode } from './tree';
import { TreePane } from './TreePane';

/**
 * The Project tool window: the modules or folders, under a header with New (when the project can be written),
 * Select Opened File, Collapse All and the view (modules or files). The tree waits for the module list.
 */
export function ProjectWindow({ messages: m, frame, mode, onMode, onNew, onLocate, onCollapse, tree }: {
  messages: Messages;
  frame: WindowFrame;
  mode: TreeMode;
  onMode(mode: TreeMode): void;
  /** Absent where the project cannot be written. */
  onNew?: ((kind: 'file' | 'directory') => void) | undefined;
  /** Absent without an opened file. */
  onLocate?: (() => void) | undefined;
  onCollapse(): void;
  /** Undefined until the module list is read. */
  tree: ComponentProps<typeof TreePane> | undefined;
}) {
  const { ui } = usePluginHost();
  const icon = (name: Parameters<typeof ui.icon>[0]) => { const Icon = ui.icon(name); return <Icon />; };
  const Plus = ui.icon('plus');
  const Target = ui.icon('target');
  const Collapse = ui.icon('chevrons-down-up');
  const Filter = ui.icon('list-filter');
  return (
    <>
      <WindowHeader title={m.tools.project} frame={frame} messages={m}>
        {onNew && ui.Menu && (
          <ui.Menu
            align="end" tip={m.fileOps.new}
            trigger={<ui.Button size="icon-xs" variant="quiet" aria-label={m.fileOps.new}><Plus /></ui.Button>}
            entries={[
              { kind: 'item', label: m.fileOps.newFile, icon: icon('file-plus'), onSelect: () => onNew('file') },
              { kind: 'item', label: m.fileOps.newFolder, icon: icon('folder-plus'), onSelect: () => onNew('directory') },
            ]}
          />
        )}
        {onLocate && <ui.Tip label={m.locate}><ui.Button size="icon-xs" variant="quiet" aria-label={m.locate} onClick={onLocate}><Target /></ui.Button></ui.Tip>}
        <ui.Tip label={m.collapseAll}><ui.Button size="icon-xs" variant="quiet" aria-label={m.collapseAll} onClick={onCollapse}><Collapse /></ui.Button></ui.Tip>
        {ui.Menu && (
          <ui.Menu
            align="end" tip={m.treeView}
            trigger={<ui.Button size="icon-xs" variant="quiet" aria-label={m.treeView}><Filter /></ui.Button>}
            entries={[
              { kind: 'radio', label: m.views.modules, icon: icon('package'), checked: mode === 'modules', onSelect: () => onMode('modules') },
              { kind: 'radio', label: m.views.project, icon: icon('folder'), checked: mode === 'project', onSelect: () => onMode('project') },
            ]}
          />
        )}
      </WindowHeader>
      {tree ? <TreePane {...tree} /> : <div className="flex justify-center py-6"><ui.Spinner /></div>}
    </>
  );
}
