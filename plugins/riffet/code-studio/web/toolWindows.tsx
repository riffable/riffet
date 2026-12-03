import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { usePluginHost, type IconComponent, type MenuEntry } from '@riffet/plugin-web';
import { cn } from './cn';
import type { Area, Layout } from './data';
import type { Messages } from './messages';

/*
 * The page's tool windows, as an IDE lays them out (docs/CODE-STUDIO-LAYOUT.md): three areas around the editor,
 * each showing one window at a time, opened from two icon stripes whose side says where the window goes. The
 * left stripe's upper group opens the left area, its lower group the bottom area; the right stripe the right one.
 */

export interface ToolWindow {
  id: string;
  title: string;
  icon: IconComponent;
  /** Where it opens until moved. */
  area: Area;
  /** A count on its stripe icon (changed files, running commands). */
  badge?: number;
  shortcut?: string;
}

/** What a window's header offers about the window itself: hide it, or move it to another area. */
export interface WindowFrame { id: string; area: Area; hide(): void; moveTo(area: Area): void }

/**
 * Which window each area shows, where each window sits, and which have been opened (they stay mounted, hidden,
 * so a terminal, a conversation or a half-written commit message survives switching). Kept in the layout.
 */
export function useToolWindows({ windows, layout, keepLayout, defaults, fallback }: {
  windows: readonly ToolWindow[];
  layout: Layout;
  keepLayout(patch: Partial<Layout>): void;
  /** What an area shows when the layout has never said. */
  defaults: Partial<Record<Area, string | null>>;
  /** What it shows instead of a window this project does not offer (Changes outside Git, another project's plugin view). */
  fallback: Partial<Record<Area, string>>;
}) {
  const areaOf = useCallback((id: string): Area | undefined => {
    const window = windows.find((item) => item.id === id);
    return window ? layout.placement?.[id] ?? window.area : undefined;
  }, [windows, layout.placement]);
  const shown = useMemo(() => {
    const result: Record<Area, string | undefined> = { left: undefined, right: undefined, bottom: undefined };
    for (const area of ['left', 'right', 'bottom'] as const) {
      const wanted = layout.open && area in layout.open ? layout.open[area] : defaults[area];
      if (!wanted) continue;
      const instead = areaOf(wanted) === undefined ? fallback[area] : wanted;
      if (instead && areaOf(instead) === area) result[area] = instead;
    }
    return result;
  }, [layout.open, defaults, fallback, areaOf]);
  const [mounted, setMounted] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const open = Object.values(shown).filter((id): id is string => Boolean(id));
    if (open.some((id) => !mounted.has(id))) setMounted((previous) => new Set([...previous, ...open]));
  }, [shown, mounted]);

  const setArea = useCallback((area: Area, id: string | null) => keepLayout({ open: { ...layout.open, [area]: id } }), [keepLayout, layout.open]);
  const open = useCallback((id: string) => { const area = areaOf(id); if (area) setArea(area, id); }, [areaOf, setArea]);
  const toggle = useCallback((id: string) => {
    const area = areaOf(id);
    if (area) setArea(area, shown[area] === id ? null : id);
  }, [areaOf, setArea, shown]);
  const hide = useCallback((id: string) => { const area = areaOf(id); if (area && shown[area] === id) setArea(area, null); }, [areaOf, setArea, shown]);
  const moveTo = useCallback((id: string, area: Area) => {
    const from = areaOf(id);
    if (!from || from === area) return;
    keepLayout({ placement: { ...layout.placement, [id]: area }, open: { ...layout.open, ...(shown[from] === id ? { [from]: null } : {}), [area]: id } });
  }, [areaOf, keepLayout, layout.placement, layout.open, shown]);
  const frame = useCallback((id: string): WindowFrame => ({ id, area: areaOf(id) ?? 'left', hide: () => hide(id), moveTo: (area) => moveTo(id, area) }), [areaOf, hide, moveTo]);
  return { shown, mounted, areaOf, open, toggle, hide, moveTo, frame, setArea };
}
export type ToolWindows = ReturnType<typeof useToolWindows>;

/** One stripe: icon buttons for the windows of its groups, the shown ones marked. */
export function ToolStripe({ side, groups, shown, onToggle, onMenu, label }: {
  side: 'left' | 'right';
  /** Upper and (left stripe only) lower group. */
  groups: ReadonlyArray<readonly ToolWindow[]>;
  shown: ReadonlySet<string>;
  onToggle(id: string): void;
  onMenu(id: string, point: { x: number; y: number }): void;
  label: string;
}) {
  const { ui } = usePluginHost();
  return (
    <nav aria-label={label} className={cn('flex w-8 shrink-0 flex-col items-center justify-between py-1.5 bg-sidebar max-md:hidden', side === 'left' ? 'edge-r' : 'edge-l')}>
      {groups.map((group, index) => (
        <div key={index} className="flex flex-col items-center gap-1">
          {group.map((window) => {
            const Icon = window.icon;
            const on = shown.has(window.id);
            return (
              <ui.Tip key={window.id} label={window.title} {...(window.shortcut ? { kbd: window.shortcut } : {})}>
                <button
                  type="button" aria-label={window.title} aria-pressed={on} onClick={() => onToggle(window.id)}
                  onContextMenu={(event) => { event.preventDefault(); onMenu(window.id, { x: event.clientX, y: event.clientY }); }}
                  className={cn(
                    'relative grid size-7 place-items-center rounded-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-focus',
                    on ? 'bg-active text-fg' : 'text-fg-3 hover:bg-hover hover:text-fg',
                  )}
                >
                  <Icon className="size-[18px]" />
                  {window.badge ? (
                    <span className="absolute -right-0.5 -top-0.5 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-fg-3 px-0.5 text-[9px] font-medium tabular-nums leading-none text-bg">{/* design-rules: allow a stripe badge is smaller than the type scale's smallest step */}
                      {window.badge > 99 ? '99+' : window.badge}
                    </span>
                  ) : null}
                </button>
              </ui.Tip>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

/** The right-click menu of a window (its stripe icon, the ⋯ in its header): move it to another area, or hide it. */
export function windowMenu(m: Messages, frame: WindowFrame): MenuEntry[] {
  return [
    { kind: 'submenu', label: m.windows.moveTo, entries: (['left', 'right', 'bottom'] as const).map((area) => ({ kind: 'radio' as const, label: m.windows.areas[area], checked: frame.area === area, onSelect: () => frame.moveTo(area) })) },
    { kind: 'item', label: m.windows.hide, onSelect: frame.hide },
  ];
}

/**
 * The header every tool window has: its title (or its own tabs), its tools, then ⋯ (Move to, Hide) and Hide,
 * at the tab row's height so the areas line up with the editor.
 */
export function WindowHeader({ title, frame, messages: m, children }: { title: ReactNode; frame: WindowFrame; messages: Messages; children?: ReactNode }) {
  const { ui } = usePluginHost();
  const Minus = ui.icon('minus');
  const More = ui.icon('ellipsis');
  return (
    <div className="flex h-9 shrink-0 items-center gap-1 edge-b pl-3 pr-1 text-xs">
      <div className="flex min-w-0 shrink items-center gap-2 font-medium text-fg-2">{title}</div>
      <div className="flex min-w-0 flex-1 items-center justify-end gap-0.5">{children}</div>
      {ui.Menu && (
        <ui.Menu
          align="end" tip={m.windows.options}
          trigger={<ui.Button size="icon-xs" variant="quiet" aria-label={m.windows.options}><More /></ui.Button>}
          entries={windowMenu(m, frame)}
        />
      )}
      <ui.Tip label={m.windows.hide}><ui.Button size="icon-xs" variant="quiet" aria-label={m.windows.hide} onClick={frame.hide}><Minus /></ui.Button></ui.Tip>
    </div>
  );
}

/** Whether a media query matches, kept current. */
export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const onChange = () => setMatches(list.matches);
    onChange();
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}
