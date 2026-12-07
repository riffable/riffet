import { lazy, Suspense, useEffect, useState } from 'react';
import { i18n } from '@lingui/core';
import { Trans, useLingui } from '@lingui/react/macro';
import { APPEARANCE_DEFAULT, CODE_THEME_AUTO, isKnownCodeThemeId, parseCodeThemeSelection, type AppearanceCatalog } from '@contracts';
import { IconCheck, IconPencilLine, IconPlus, IconSquareTerminal } from '@/components/icons';
import { AppIconTile, BrandMark } from '@/components/BrandMark';
import { AppearanceBackdrop } from '@/components/appearance-backdrop';
import { ThemeSwatch } from '@/components/theme-swatch';
import { Button } from '@/components/ui/button';
import { Badge, Select, Segmented } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { appIcons, setAppIcon, useAppIcon } from '@/lib/app-icon';
import { palettesOf, selectAppearanceItem, selectLocalMonoFont, selectPreset, syncAppearance, useAppearance } from '@/lib/appearance';
import { APPEARANCE_SELECTION_TEXT_LIMIT } from '@/lib/appearance-select';
import { BUILTIN_CODE_THEMES } from '@/lib/code-themes.generated';
import { promptDialog } from '@/lib/dialogs';
import { setDisplaySettings, TERMINAL_FONT_PRESETS, useDisplaySettings, type CornerStyle, type Density, type TextSize } from '@/lib/display-settings';
import { cachedHighlight, highlightCode } from '@/lib/highlight';
import { setThemeId, setThemeMode, useTheme, type ThemeMode } from '@/lib/theme';
import { localizedText } from '@/lib/plugins';
import { isCustomThemeId, syncThemeLibrary, useCurrentThemeLibrary, useThemeOptions } from '@/lib/theme-library';
import { type ThemeDefinition } from '@/lib/themes';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { PermissionGlyph, setPermissionIconStyle, usePermissionIconStyle, type PermissionIconStyle, type PermissionTier } from '../session/ApprovalPicker';
import { SettingsGroup as Group, SettingsRow as Row } from './SettingsLayout';

const ThemeEditor = lazy(() => import('./ThemeEditor').then((module) => ({ default: module.ThemeEditor })));
type ThemeEditorTarget = import('./ThemeEditor').ThemeEditorTarget;

/**
 * One palette in the gallery. The swatch is the shared `ThemeSwatch`, which paints the real theme
 * rather than a copied colour — see that component for why that is possible. A custom theme also
 * carries its edit button, beside the card rather than inside it so both stay real buttons.
 */
function ThemeCard({ theme, selected, onSelect = () => setThemeId(theme.id), onEdit }: { theme: Pick<ThemeDefinition, 'id' | 'name'>; selected: boolean; onSelect?: () => void; onEdit?: () => void }) {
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

/** The choices of one appearance slot, led by the host's own. */
function AppearanceChoice({ label, items, value, onChange }: { label: string; items: ReadonlyArray<{ id: string; title: Record<string, string> }>; value: string | undefined; onChange: (id: string) => void }) {
  const { t } = useLingui();
  return <Select<string>
    label={label} className="w-48 max-md:w-full" value={value ?? APPEARANCE_DEFAULT} onChange={onChange}
    options={[{ value: APPEARANCE_DEFAULT, label: t`默认` }, ...items.map((item) => ({ value: item.id, label: localizedText(item.title) ?? item.id }))]}
  />;
}

/** The catalog's fonts of one role, for the typography page. */
const fontsOf = (catalog: AppearanceCatalog | undefined, role: 'ui' | 'mono') => (catalog?.fonts ?? []).filter((font) => font.role === role);

function themeCredits(themes: readonly ThemeDefinition[]): string {
  const credited = themes.filter((theme) => theme.credit).map((theme) => `${theme.name} (${theme.credit})`);
  return new Intl.ListFormat(i18n.locale, { type: 'conjunction' }).format(credited);
}

const CODE_PREVIEW_SNIPPET = `// Syntax preview
@tagged("api")
async function loadConfig(limit = 42): Promise<Config> {
  const mode = true;
  return { name: "riffet", count: limit };
}`;

function CodeThemePreview({ className }: { className?: string }) {
  const [html, setHtml] = useState<string | undefined>(() => cachedHighlight(CODE_PREVIEW_SNIPPET, 'typescript'));
  useEffect(() => {
    let active = true;
    if (html === undefined) {
      void highlightCode(CODE_PREVIEW_SNIPPET, 'typescript').then((result) => {
        if (active && result !== undefined) setHtml(result);
      });
    }
    return () => { active = false; };
  }, [html]);
  return (
    <div className={cn('py-3.5', className)}>
      <pre className="overflow-x-auto rounded-container bg-subtle px-3.5 py-3 font-mono text-xs leading-5 text-fg">
        {html ? <code className="font-mono" dangerouslySetInnerHTML={{ __html: html }} /> : <code className="font-mono">{CODE_PREVIEW_SNIPPET}</code>}
      </pre>
    </div>
  );
}

/** Live conversation sample beside Theme controls on wide screens so changes read in context. */
function ThemeLivePreview({ label }: { label: string }) {
  const [html, setHtml] = useState<string | undefined>(() => cachedHighlight(CODE_PREVIEW_SNIPPET, 'typescript'));
  useEffect(() => {
    let active = true;
    if (html === undefined) {
      void highlightCode(CODE_PREVIEW_SNIPPET, 'typescript').then((result) => {
        if (active && result !== undefined) setHtml(result);
      });
    }
    return () => { active = false; };
  }, [html]);
  return (
    <aside className="hidden @4xl:sticky @4xl:top-6 @4xl:flex @4xl:flex-col @4xl:gap-1">
      <div className="flex h-7 items-center justify-between">
        <span className="text-xs font-medium text-fg-3"><Trans>实时预览</Trans></span>
        <span className="truncate text-2xs text-fg-4">{label}</span>
      </div>
      <div className="relative overflow-hidden rounded-card border border-line bg-canvas p-2.5">
        <AppearanceBackdrop placement="underlay" />
        <div className="relative flex items-center gap-1.5 px-1 pb-2 text-xs font-semibold text-fg">
          <BrandMark className="size-4 shrink-0 text-fg" />
          <span>Riffet</span>
        </div>
        <div className="relative flex flex-col gap-3 rounded-container border border-line bg-card p-3.5">
          <div className="self-end rounded-bubble bg-bubble px-3 py-2 text-xs leading-5 text-fg">
            <Trans>检查一下当前主题和代码高亮</Trans>
          </div>
          <div className="flex flex-col gap-2 text-xs leading-5 text-fg">
            <div className="flex items-center gap-2 text-fg-3">
              <IconSquareTerminal className="size-3.5 shrink-0" />
              <span className="font-mono font-medium text-fg-2">Read</span>
              <span className="truncate font-mono">theme.config.ts</span>
            </div>
            <p className="text-fg-2">
              <Trans>正文字色、代码块纸底与按钮层级会随所选配色实时变化。</Trans>
            </p>
            <pre className="overflow-x-auto rounded-container border border-line bg-subtle px-3 py-2.5 font-mono text-2xs leading-4.5 text-fg">
              {html ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{CODE_PREVIEW_SNIPPET}</code>}
            </pre>
            <div className="flex items-center gap-2 pt-1">
              <span className="inline-flex h-6 items-center rounded-small bg-primary px-2.5 text-2xs font-medium text-primary-fg"><Trans>发送</Trans></span>
              <span className="inline-flex h-6 items-center rounded-small bg-fg/[0.07] px-2.5 text-2xs font-medium text-fg"><Trans>取消</Trans></span>
              <span className="ml-auto inline-flex h-5 items-center rounded-piece bg-success-soft px-2 text-2xs font-medium text-success"><Trans>已生效</Trans></span>
            </div>
          </div>
        </div>
        <AppearanceBackdrop placement="overlay" />
      </div>
    </aside>
  );
}

function PermissionIconPreview({ style }: { style: PermissionIconStyle }) {
  const { t } = useLingui();
  const items: ReadonlyArray<{ tier: PermissionTier; label: string }> = [
    { tier: 'read', label: t`只读` },
    { tier: 'ask', label: t`每次询问` },
    { tier: 'default', label: t`默认` },
    { tier: 'workspace', label: t`工作区` },
    { tier: 'auto', label: t`自动审查` },
    { tier: 'deny', label: t`拒绝` },
    { tier: 'full', label: t`全部放行` },
  ];
  return (
    <div className="py-3.5">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-container bg-subtle px-3.5 py-2.5 text-xs text-fg-2">
        {items.map(({ tier, label }) => (
          <span key={tier} className={cn('inline-flex items-center gap-1.5', tier === 'full' && 'text-warning')}>
            <PermissionGlyph tier={tier} iconStyle={style} className="size-4" />
            <span>{label}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

/** 主题: light or dark, the palette, and the shared library of custom themes. */
export function ThemeSection() {
  const { t } = useLingui();
  const { mode, themeId, paletteKey } = useTheme();
  const display = useDisplaySettings();
  const { catalog, selection, effective } = useAppearance();
  const plugins = palettesOf(catalog);
  // Built-ins plus whatever the shared library holds; a custom theme edited on another device
  // appears here without a reload.
  const themes = useThemeOptions();
  const customSyntaxThemes = useCurrentThemeLibrary().themes.filter((entry) => Boolean(entry.syntax));
  const selectedCustomSyntax = customSyntaxThemes.some((entry) => entry.id === display.codeTheme);
  const effectiveCodeValue = display.codeTheme.startsWith('custom-') && !selectedCustomSyntax ? CODE_THEME_AUTO : display.codeTheme;
  const credits = themeCredits(themes);
  const [editorOpen, setEditorOpen] = useState(false);
  /** Kept after closing, so the dialog animates out on the theme it showed. Null until first opened, which loads the editor. */
  const [editorTarget, setEditorTarget] = useState<ThemeEditorTarget | null>(null);
  const openEditor = (target: ThemeEditorTarget) => { setEditorTarget(target); setEditorOpen(true); };
  // Opening the picker is a natural moment to ask whether another device has changed the library.
  // The startup sync already ran; a failure here is silent and leaves the cached list in place.
  useEffect(() => { void syncThemeLibrary(); void syncAppearance(); }, []);
  const activeThemeName = paletteKey
    ? (localizedText(plugins.find((entry) => entry.key === paletteKey)?.palette.title) ?? paletteKey)
    : (themes.find((theme) => theme.id === themeId)?.name ?? themeId);
  return <div className="grid grid-cols-1 gap-8 @4xl:grid-cols-[minmax(0,1fr)_23rem] @4xl:items-start @4xl:gap-12">
    <div className="flex min-w-0 flex-col gap-6">
      <Group title={t`显示`} action={<span className="text-2xs text-fg-4"><Trans>仅保存在这个浏览器</Trans></span>}>
        <Row title={t`明暗`}>
          <Segmented<ThemeMode> size="xs" value={mode} onChange={setThemeMode} ariaLabel={t`明暗`} options={[{ value: 'system', label: t`跟随系统` }, { value: 'light', label: t`浅色` }, { value: 'dark', label: t`深色` }]} />
        </Row>
      </Group>
      {catalog && (catalog.presets.length > 0 || catalog.backgrounds.length > 0 || (catalog.logos?.length ?? 0) > 0) && <Group>
        {catalog.presets.length > 0 && <Row title={t`预设`}>
          <AppearanceChoice label={t`预设`} items={catalog.presets} value={catalog.presets.some((preset) => preset.id === selection.preset) ? selection.preset : undefined} onChange={(id) => selectPreset(id === APPEARANCE_DEFAULT ? undefined : id)} />
        </Row>}
        {catalog.backgrounds.length > 0 && <Row title={t`背景`}>
          <AppearanceChoice label={t`背景`} items={catalog.backgrounds} value={effective.background?.id} onChange={(id) => selectAppearanceItem('background', id)} />
        </Row>}
        {(catalog.logos?.length ?? 0) > 0 && <Row title={t`标志`}>
          <AppearanceChoice label={t`标志`} items={catalog.logos ?? []} value={effective.logo?.id} onChange={(id) => selectAppearanceItem('logo', id)} />
        </Row>}
      </Group>}
      <Group title={t`配色`}>
        <div className="grid grid-cols-2 gap-2 pt-3.5 pb-2 max-md:grid-cols-1">
          {themes.map((theme) => <ThemeCard key={theme.id} theme={theme} selected={!paletteKey && theme.id === themeId} onEdit={theme.builtin ? undefined : () => openEditor({ edit: theme.id })} />)}
          {/* A plugin's palette sits among the themes without replacing the one chosen above. */}
          {plugins.map(({ palette, key }) => <ThemeCard key={key} theme={{ id: key, name: localizedText(palette.title) ?? palette.id }} selected={paletteKey === key} onSelect={() => selectAppearanceItem('palette', palette.id)} />)}
          {/* A new theme starts from the one on screen: pick the closest, then reshape it. */}
          <button
            type="button"
            onClick={() => openEditor({ from: paletteKey ?? themeId })}
            className="flex min-h-11 items-center gap-3 rounded-container border border-dashed border-line-strong px-2.5 py-2 text-left text-sm text-fg-2 transition-colors hover:bg-hover hover:text-fg"
          >
            <span className="flex h-6 w-9 shrink-0 items-center justify-center"><IconPlus className="size-4" /></span>
            <Trans>新建主题</Trans>
          </button>
        </div>
        {/* Upstream credits sit under the gallery rather than in the cards, so every card is one line. */}
        {credits && <p className="pb-3.5 text-xs text-fg-3"><Trans>配色来源：{credits}</Trans></p>}
      </Group>
      <Group title={t`代码高亮`}>
        <Row title={t`风格`}>
          <div className="flex items-center gap-2 max-md:w-full">
            <Select<string>
              label={t`风格`}
              className="w-48 max-md:min-w-0 max-md:flex-1"
              value={effectiveCodeValue}
              onChange={(value) => setDisplaySettings({ codeTheme: parseCodeThemeSelection(value) })}
              options={[
                { value: CODE_THEME_AUTO, label: t`跟随界面主题` },
                ...BUILTIN_CODE_THEMES.map((item) => ({
                  value: item.id,
                  label: item.id === 'monochrome' ? t`极简墨色` : item.name,
                })),
                ...customSyntaxThemes.map((item) => ({
                  value: item.id,
                  label: item.name,
                })),
              ]}
            />
            <Button
              size="sm"
              onClick={() => {
                const syntaxFrom = isKnownCodeThemeId(effectiveCodeValue) ? effectiveCodeValue : undefined;
                if (selectedCustomSyntax) openEditor({ edit: display.codeTheme, openSyntax: true, syntaxFrom });
                else if (!paletteKey && isCustomThemeId(themeId)) openEditor({ edit: themeId, openSyntax: true, syntaxFrom });
                else openEditor({ from: paletteKey ?? themeId, openSyntax: true, syntaxFrom });
              }}
            >
              <Trans context="settings-code-theme-customize">自定义…</Trans>
            </Button>
          </div>
        </Row>
        <CodeThemePreview className="@4xl:hidden" />
      </Group>
      {editorTarget && <Suspense fallback={null}><ThemeEditor open={editorOpen} target={editorTarget} onOpenChange={setEditorOpen} /></Suspense>}
    </div>
    <ThemeLivePreview label={activeThemeName} />
  </div>;
}

/** Typography preferences with a sample of conversation text and code. */
export function TypographySection() {
  const { t } = useLingui();
  const display = useDisplaySettings();
  const { catalog, effective, selection } = useAppearance();
  const [uiFonts, monoFonts] = [fontsOf(catalog, 'ui'), fontsOf(catalog, 'mono')];
  const localFamily = selection.localMonoFont;
  const presetFamily = localFamily && TERMINAL_FONT_PRESETS.find((family) => family.toLowerCase() === localFamily.toLowerCase());
  const monoFontValue = localFamily ? `local:${presetFamily ?? localFamily}` : effective.monoFont?.id ?? APPEARANCE_DEFAULT;
  const monoFontChoices = [
    { value: APPEARANCE_DEFAULT, label: t`默认` },
    ...TERMINAL_FONT_PRESETS.map((family) => ({ value: `local:${family}`, label: family })),
    ...(localFamily && !presetFamily ? [{ value: monoFontValue, label: localFamily }] : []),
    ...monoFonts.map((font) => ({ value: font.id, label: localizedText(font.title) ?? font.id })),
    { value: 'custom', label: t`自定义字体…` },
  ];
  const chooseMonoFont = async (value: string) => {
    if (value === 'custom') {
      const name = await promptDialog({ title: t`自定义字体名`, initial: localFamily, placeholder: 'Maple Mono', confirmLabel: t`保存` });
      const family = name?.trim();
      if (!family) return;
      const limit = APPEARANCE_SELECTION_TEXT_LIMIT;
      if (family.length > limit) {
        toast.error(t`最多 ${limit} 个字符`);
        return;
      }
      selectLocalMonoFont(family);
    } else if (value.startsWith('local:')) {
      selectLocalMonoFont(value.slice('local:'.length));
    } else {
      selectAppearanceItem('monoFont', value);
    }
  };
  return <div className="grid grid-cols-1 gap-8 @4xl:grid-cols-[minmax(0,1fr)_23rem] @4xl:items-start @4xl:gap-12">
    <div className="flex min-w-0 flex-col gap-6">
      <Group title={t`文字`} action={<span className="text-2xs text-fg-4"><Trans>仅保存在这个浏览器</Trans></span>}>
        {uiFonts.length > 0 && <Row title={t`界面字体`}>
          <AppearanceChoice label={t`界面字体`} items={uiFonts} value={effective.uiFont?.id} onChange={(id) => selectAppearanceItem('uiFont', id)} />
        </Row>}
        <Row title={t`等宽字体`}>
          <Select label={t`等宽字体`} className="w-48 max-md:w-full" value={monoFontValue} options={monoFontChoices} onChange={(value) => void chooseMonoFont(value)} />
        </Row>
        <Row title={t`文字大小`}>
          <Segmented<TextSize> size="xs" value={display.textSize} onChange={(textSize) => setDisplaySettings({ textSize })} ariaLabel={t`文字大小`} options={[{ value: 'small', label: t`小` }, { value: 'standard', label: t`标准` }, { value: 'large', label: t`大` }, { value: 'extra-large', label: t`特大` }]} />
        </Row>
        <Row title={t`会话间距`}>
          <Segmented<Density> size="xs" value={display.density} onChange={(density) => setDisplaySettings({ density })} ariaLabel={t`会话间距`} options={[{ value: 'compact', label: t`紧凑` }, { value: 'standard', label: t`标准` }, { value: 'relaxed', label: t`宽松` }]} />
        </Row>
      </Group>
      <Group title={t`圆角`}>
        <Row title={t`风格`}>
          <Segmented<CornerStyle>
            size="xs"
            value={display.cornerStyle}
            onChange={(cornerStyle) => setDisplaySettings({ cornerStyle })}
            ariaLabel={t`圆角风格`}
            options={[
              { value: 'square', label: t`直角` },
              { value: 'sharp', label: t`锐利` },
              { value: 'compact', label: t`紧凑` },
              { value: 'standard', label: t`标准` },
              { value: 'soft', label: t`柔和` },
            ]}
          />
        </Row>
      </Group>
    </div>
    <div className="min-w-0 @4xl:sticky @4xl:top-6">
      <Group title={t`预览`}>
        <div className="flex flex-col py-4" style={{ gap: display.density === 'compact' ? 6 : display.density === 'relaxed' ? 14 : 10 }}>
          <div className="self-end rounded-bubble bg-bubble px-3 py-1.5 text-sm text-fg">
            <Trans>检查一下当前排版和圆角</Trans>
          </div>
          <p className="text-base font-medium text-fg"><Trans>今天的工作</Trans></p>
          <p className="text-sm text-fg-2"><Trans>检查项目进度，继续处理会话。</Trans></p>
          <CodeThemePreview className="py-0" />
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <span className="inline-flex h-7 items-center rounded-control border border-line-strong bg-elevated px-2.5 text-xs text-fg-4"><Trans>输入消息…</Trans></span>
            <Button size="sm" variant="primary"><Trans>发送</Trans></Button>
            <Button size="sm" variant="secondary"><Trans>取消</Trans></Button>
            <Badge tone="success" className="ml-auto"><Trans>已生效</Trans></Badge>
          </div>
        </div>
      </Group>
    </div>
  </div>;
}

/** 图标: the browser's app icon and the permission mode icon style. */
export function AppIconSection() {
  const { t } = useLingui();
  const appIcon = useAppIcon();
  const permissionIconStyle = usePermissionIconStyle();
  return <div className="flex flex-col gap-6">
    <Group title={t`应用图标`} action={<span className="text-2xs text-fg-4"><Trans>仅保存在这个浏览器</Trans></span>}>
      <div className="flex flex-wrap gap-2 pt-3.5 pb-2">
        {appIcons.map((icon) => <Tip key={icon.id} label={icon.name}><button
          type="button"
          aria-label={icon.name}
          aria-pressed={icon.id === appIcon}
          onClick={() => setAppIcon(icon.id)}
          className={cn('rounded-card border-2 p-0.5 transition-colors', icon.id === appIcon ? 'border-accent' : 'border-transparent hover:border-line-strong')}
        >
          <AppIconTile accent={icon.accent} className="size-10" />
        </button></Tip>)}
      </div>
      <p className="pb-3.5 text-xs text-fg-3"><Trans>已安装的 Web 应用图标不变。</Trans></p>
    </Group>
    <Group title={t`权限图标`}>
      <Row title={t`风格`}>
        <Segmented<PermissionIconStyle>
          size="xs"
          value={permissionIconStyle}
          onChange={setPermissionIconStyle}
          ariaLabel={t`权限图标风格`}
          options={[
            { value: 'shield', label: t`盾牌` },
            { value: 'semantic', label: t`语义` },
            { value: 'gate', label: t`门禁` },
            { value: 'ring', label: t`圆环` },
          ]}
        />
      </Row>
      <PermissionIconPreview style={permissionIconStyle} />
    </Group>
  </div>;
}
