import { usePluginHost, type CodeFileEditState, type CodeIndent, type MenuEntry } from '@riffet/plugin-web';
import { cn } from './cn';
import type { Messages } from './messages';

/**
 * The editor's end of the status bar: the caret (and selections) of the open file, its indentation, line ending,
 * word wrap and the read-only lock, as the IDE's status bar lists them.
 */
export function EditorStatus({ messages: m, keys, path, line, column, edit, indent, onIndent, wordWrap, onToggleWrap, readOnly, onToggleReadOnly, onGoToLine, onMenu }: {
  messages: Messages;
  keys: { line: string; wrap: string };
  /** The open file; absent while a diff tab is shown. */
  path: string | undefined;
  line: number;
  column: number | undefined;
  /** The focused editor's state (the split's when it has focus). */
  edit: CodeFileEditState | undefined;
  indent: CodeIndent | undefined;
  onIndent(indent: CodeIndent): void;
  wordWrap: boolean;
  onToggleWrap(): void;
  readOnly: boolean;
  /** Absent where nothing can be written. */
  onToggleReadOnly: (() => void) | undefined;
  onGoToLine(): void;
  onMenu(point: { x: number; y: number }, entries: MenuEntry[]): void;
}) {
  const { ui } = usePluginHost();
  const icon = (name: Parameters<typeof ui.icon>[0]) => { const Icon = ui.icon(name); return <Icon />; };
  const Lock = ui.icon('lock');
  const Pencil = ui.icon('pencil-line');
  const Wrap = ui.icon('wrap-text');
  const indentOption = (kind: CodeIndent['kind'], size: CodeIndent['size']): MenuEntry => ({
    kind: 'radio', label: kind === 'tabs' ? m.editor.tabs(size) : m.editor.spaces(size), checked: indent?.kind === kind && indent.size === size, onSelect: () => onIndent({ kind, size }),
  });
  return (
    <>
      {path && (
        <ui.Tip label={m.actions.goToLine} kbd={keys.line}>
          <button
            type="button" onClick={onGoToLine} className="rounded px-1 tabular-nums hover:bg-hover hover:text-fg"
            onContextMenu={(event) => {
              event.preventDefault();
              onMenu({ x: event.clientX, y: event.clientY }, [
                { kind: 'item', label: m.actions.goToLine, icon: icon('hash'), shortcut: keys.line, onSelect: onGoToLine },
                { kind: 'item', label: m.copy.withLine, icon: icon('link'), onSelect: () => { void ui.copy(`${path}:${line}`); } },
              ]);
            }}
          >
            {m.lineColumn(line, column)}
            {edit && edit.selections > 1 ? ` · ${m.editor.selections(edit.selections)}` : edit && edit.selectedChars > 0 ? ` · ${m.editor.selectedChars(edit.selectedChars)}` : ''}
          </button>
        </ui.Tip>
      )}
      {indent && ui.Menu && (
        <ui.Menu
          align="end" tip={m.editor.indentation}
          trigger={
            <button type="button" className="rounded px-1 tabular-nums hover:bg-hover hover:text-fg max-md:hidden">
              {indent.kind === 'tabs' ? m.editor.tabs(indent.size) : m.editor.spaces(indent.size)}
            </button>
          }
          entries={[{ kind: 'label', label: m.editor.indentation }, indentOption('spaces', 2), indentOption('spaces', 4), indentOption('tabs', 2), indentOption('tabs', 4)]}
        />
      )}
      {edit && <span className="px-1 max-md:hidden">{edit.lineEnding}</span>}
      {path && (
        <ui.Tip label={wordWrap ? m.actions.disableWrap : m.actions.enableWrap} kbd={keys.wrap}>
          <button type="button" onClick={onToggleWrap} aria-pressed={wordWrap} className={cn('flex items-center gap-1 rounded px-1 hover:bg-hover hover:text-fg max-md:hidden', wordWrap && 'text-fg')}>
            <Wrap className="size-3" />
            <span>{m.editor.wordWrap}</span>
          </button>
        </ui.Tip>
      )}
      {onToggleReadOnly && edit?.editable && (
        <ui.Tip label={readOnly ? m.actions.unlockEditing : m.actions.lockReadOnly}>
          <button type="button" onClick={onToggleReadOnly} aria-pressed={!readOnly} className="flex items-center gap-1 rounded px-1 hover:bg-hover hover:text-fg">
            {readOnly ? <Lock className="size-3" /> : <Pencil className="size-3" />}
            <span>{readOnly ? m.editor.readOnly : m.editor.editable}</span>
          </button>
        </ui.Tip>
      )}
    </>
  );
}
