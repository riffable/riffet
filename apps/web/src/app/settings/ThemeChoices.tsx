import { Trans, useLingui } from '@lingui/react/macro';
import { IconCheck, IconPencilLine, IconPlus } from '@/components/icons';
import { ThemeSwatch } from '@/components/theme-swatch';
import { Button } from '@/components/ui/button';
import { Segmented } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { palettesOf, selectAppearanceItem, useAppearance } from '@/lib/appearance';
import { localizedText } from '@/lib/plugins';
import { setThemeId, setThemeMode, useTheme, type ThemeMode } from '@/lib/theme';
import { useThemeOptions } from '@/lib/theme-library';
import { type ThemeDefinition } from '@/lib/themes';
import { cn } from '@/lib/utils';

/**
 * One palette in the gallery. The swatch is the shared `ThemeSwatch`, which paints the real theme
 * rather than a copied colour — see that component for why that is possible. A custom theme also
 * carries its edit button, beside the card rather than inside it so both stay real buttons.
 */
function ThemeCard({ theme, selected, onSelect = () => setThemeId(theme.id), onEdit }: { theme: Pick<ThemeDefinition, 'id' | 'name'>; selected: boolean; onSelect?: () => void; onEdit?: (() => void) | undefined }) {
  const { t } = useLingui();
  return (
    <div className="relative">
      <button
        type="button"
        onClick={onSelect}
        aria-pressed={selected}
        className={cn(
          'flex min-h-11 w-full items-center gap-3 rounded-container border px-2.5 py-2 text-left transition-colors',
          selected ? 'border-accent bg-accent-soft' : 'border-line hover:bg-hover',
          onEdit && 'pr-10',
        )}
      >
        <ThemeSwatch id={theme.id} />
        <span className="min-w-0 truncate text-sm font-medium text-fg">{theme.name}</span>
        {selected && <IconCheck className="ml-auto size-4 shrink-0 text-accent" />}
      </button>
      {onEdit && (
        <Tip label={t`编辑主题`}>
          <Button size="icon-sm" variant="quiet" aria-label={t`编辑“${theme.name}”`} className="absolute top-1/2 right-1.5 -translate-y-1/2" onClick={onEdit}><IconPencilLine /></Button>
        </Tip>
      )}
    </div>
  );
}

/** 明暗: follow the system, light or dark; this browser only. */
export function ThemeModeChoice({ size = 'xs', fill }: { size?: 'xs' | 'sm'; fill?: boolean }) {
  const { t } = useLingui();
  const { mode } = useTheme();
  return <Segmented<ThemeMode> size={size} fill={fill} value={mode} onChange={setThemeMode} ariaLabel={t`明暗`} options={[{ value: 'system', label: t`跟随系统` }, { value: 'light', label: t`浅色` }, { value: 'dark', label: t`深色` }]} />;
}

/**
 * 配色: the built-in and custom themes, then the plugins' palettes, two to a row. With `onEdit` a
 * custom theme carries its edit button, and with `onCreate` the gallery ends in 新建主题.
 */
export function ThemeGallery({ onEdit, onCreate, className }: { onEdit?: (id: string) => void; onCreate?: () => void; className?: string }) {
  const { themeId, paletteKey } = useTheme();
  const { catalog } = useAppearance();
  const plugins = palettesOf(catalog);
  // Built-ins plus whatever the shared library holds; a custom theme edited on another device
  // appears here without a reload.
  const themes = useThemeOptions();
  return (
    <div className={cn('grid grid-cols-2 gap-2 max-md:grid-cols-1', className)}>
      {themes.map((theme) => <ThemeCard key={theme.id} theme={theme} selected={!paletteKey && theme.id === themeId} onEdit={onEdit && !theme.builtin ? () => onEdit(theme.id) : undefined} />)}
      {/* A plugin's palette sits among the themes without replacing the one chosen above. */}
      {plugins.map(({ palette, key }) => <ThemeCard key={key} theme={{ id: key, name: localizedText(palette.title) ?? palette.id }} selected={paletteKey === key} onSelect={() => selectAppearanceItem('palette', palette.id)} />)}
      {/* A new theme starts from the one on screen: pick the closest, then reshape it. */}
      {onCreate && (
        <button
          type="button"
          onClick={onCreate}
          className="flex min-h-11 items-center gap-3 rounded-container border border-dashed border-line-strong px-2.5 py-2 text-left text-sm text-fg-2 transition-colors hover:bg-hover hover:text-fg"
        >
          <span className="flex h-6 w-9 shrink-0 items-center justify-center"><IconPlus className="size-4" /></span>
          <Trans>新建主题</Trans>
        </button>
      )}
    </div>
  );
}
