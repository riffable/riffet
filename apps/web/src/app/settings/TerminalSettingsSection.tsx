import { useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { type TerminalProfile, type TerminalServerSettings, type TerminalServerSettingsUpdate } from '@contracts';
import { IconArrowLeft, IconArrowRight, IconPlus, IconRotateCcw, IconTrash2, IconUpload, IconX } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import { Select, Input, Segmented, Switch } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import {
  ALL_TERMINAL_MOBILE_KEYS, DEFAULT_TERMINAL_MOBILE_KEYS, defaultDisplaySettings,
  MAX_TERMINAL_FONT_SIZE, MAX_TERMINAL_LETTER_SPACING, MAX_TERMINAL_LINE_HEIGHT,
  MAX_TERMINAL_PADDING_HORIZONTAL, MAX_TERMINAL_PADDING_VERTICAL, MAX_TERMINAL_SCROLL_SENSITIVITY,
  MIN_TERMINAL_FONT_SIZE, MIN_TERMINAL_LETTER_SPACING, MIN_TERMINAL_LINE_HEIGHT,
  MIN_TERMINAL_SCROLL_SENSITIVITY, setDisplaySettings, TERMINAL_CJK_FONT_PRESETS,
  TERMINAL_COLOR_SCHEMES, TERMINAL_FONT_PRESETS, TERMINAL_FONT_WEIGHTS,
  useDisplaySettings, type TerminalBellMode, type TerminalColorSchemeId, type TerminalCursorStyle,
  type TerminalFontWeight, type TerminalMobileKeyId, type TerminalRendererMode,
  type TerminalOsc52Policy, type TerminalRightClickBehavior,
} from '@/lib/display-settings';
import { parseTerminalThemeFile } from '@/lib/terminal-schemes';
import { useTheme } from '@/lib/theme';
import { customThemeAnsi } from '@/lib/theme-library';
import { resolveTerminalFontFamily, terminalTheme } from '@/lib/terminal-theme';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import { isApplePlatform } from '@/lib/platform';
import { SettingsGroup as Group, SettingsRow as Row } from './SettingsLayout';
import type { ServerSettingsProps } from './PreferencesSections';
import { TerminalDesktopPreviewCard, TerminalMobilePortraitPreview } from './TerminalPreviewCards';

/** 终端: local display preferences plus server-side shell defaults and profiles. */
export function TerminalSettingsSection({ settings, onSaved, onError }: ServerSettingsProps) {
  const { t } = useLingui();
  const display = useDisplaySettings();
  const { themeId, resolved, revision, pluginAnsi } = useTheme();
  const terminalDark = resolved === 'dark';
  const palette = useMemo(
    () => terminalTheme(
      themeId,
      terminalDark,
      pluginAnsi ? pluginAnsi[terminalDark ? 'dark' : 'light'] : customThemeAnsi(themeId, terminalDark),
      display.terminalColorScheme,
      display.terminalCustomScheme,
    ),
    [themeId, terminalDark, revision, pluginAnsi, display.terminalColorScheme, display.terminalCustomScheme],
  );
  const previewFontFamily = resolveTerminalFontFamily(display.terminalFontFamily, display.terminalCjkFontFamily);
  const themeFileInputRef = useRef<HTMLInputElement>(null);
  const serverTerminal = settings.terminal ?? {};
  const [defaultShell, setDefaultShell] = useState(serverTerminal.defaultShell ?? '');
  const [profileName, setProfileName] = useState('');
  const [profileCommand, setProfileCommand] = useState('');
  const [savingServer, setSavingServer] = useState(false);

  const importThemeFile = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = parseTerminalThemeFile(text, file.name);
      if (!parsed) {
        onError(t`无法解析主题文件，请使用 Ghostty 或 .itermcolors 格式`);
        return;
      }
      setDisplaySettings({ terminalCustomScheme: parsed, terminalColorScheme: 'custom' });
      toast.success(t`已导入终端配色：${parsed.name}`);
    } catch (error) {
      onError(errorMessage(error, t`无法读取主题文件`));
    }
  };

  useEffect(() => {
    setDefaultShell(settings.terminal?.defaultShell ?? '');
  }, [settings.terminal?.defaultShell]);

  const saveTerminalServer = async (next: TerminalServerSettingsUpdate) => {
    setSavingServer(true);
    try {
      const saved = await api.updateSettings({ terminal: next });
      onSaved(saved, { terminal: saved.terminal });
    } catch (error) {
      onError(errorMessage(error, t`无法保存终端设置`));
    } finally {
      setSavingServer(false);
    }
  };

  const commitDefaultShell = () => {
    const trimmed = defaultShell.trim();
    if (trimmed === (serverTerminal.defaultShell ?? '')) return;
    const next: TerminalServerSettingsUpdate = {
      ...serverTerminal,
      defaultShell: trimmed || null,
    };
    void saveTerminalServer(next);
  };

  const addProfile = () => {
    const name = profileName.trim();
    const parts = profileCommand.trim().split(/\s+/).filter(Boolean);
    if (!name || !parts.length) return;
    const id = `profile-${Date.now().toString(36)}`;
    const entry: TerminalProfile = {
      id,
      name,
      command: parts[0]!,
      ...(parts.length > 1 ? { args: parts.slice(1) } : {}),
    };
    const next: TerminalServerSettings = {
      ...serverTerminal,
      profiles: [...(serverTerminal.profiles ?? []), entry],
    };
    setProfileName('');
    setProfileCommand('');
    void saveTerminalServer(next);
  };

  const removeProfile = (id: string) => {
    const remaining = (serverTerminal.profiles ?? []).filter((item) => item.id !== id);
    const next: TerminalServerSettings = { ...serverTerminal, profiles: remaining };
    void saveTerminalServer(next);
  };

  const matchedPreset = TERMINAL_FONT_PRESETS.find((preset) => preset.toLowerCase() === display.terminalFontFamily.toLowerCase());
  const [customFontMode, setCustomFontMode] = useState(() => Boolean(display.terminalFontFamily && !matchedPreset));
  const [fontFamilyInput, setFontFamilyInput] = useState(display.terminalFontFamily);
  useEffect(() => {
    setFontFamilyInput(display.terminalFontFamily);
    if (display.terminalFontFamily && !TERMINAL_FONT_PRESETS.some((p) => p.toLowerCase() === display.terminalFontFamily.toLowerCase())) {
      setCustomFontMode(true);
    }
  }, [display.terminalFontFamily]);

  const fontSelectValue = customFontMode ? '__custom__' : (matchedPreset ?? '__default__');

  const commitFontFamily = () => {
    const trimmed = fontFamilyInput.trim();
    if (trimmed !== display.terminalFontFamily) setDisplaySettings({ terminalFontFamily: trimmed });
  };

  const mobileKeyLabels: Record<TerminalMobileKeyId, string> = {
    esc: 'Esc',
    tab: 'Tab',
    shiftTab: '⇧Tab',
    ctrlC: '^C',
    ctrlD: '^D',
    ctrlL: '^L',
    ctrlR: '^R',
    space: t`空格`,
    up: '↑',
    down: '↓',
    left: '←',
    right: '→',
    slash: '/',
    pipe: '|',
    tilde: '~',
    dash: '-',
    enter: '⏎',
  };

  const moveMobileKey = (index: number, delta: -1 | 1) => {
    const next = [...display.terminalMobileKeys];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target]!, next[index]!];
    setDisplaySettings({ terminalMobileKeys: next });
  };

  const removeMobileKey = (id: TerminalMobileKeyId) => {
    if (display.terminalMobileKeys.length <= 1) return;
    setDisplaySettings({ terminalMobileKeys: display.terminalMobileKeys.filter((item) => item !== id) });
  };

  const addMobileKey = (id: TerminalMobileKeyId) => {
    if (display.terminalMobileKeys.includes(id)) return;
    setDisplaySettings({ terminalMobileKeys: [...display.terminalMobileKeys, id] });
  };

  const availableMobileKeys = ALL_TERMINAL_MOBILE_KEYS.filter((id) => !display.terminalMobileKeys.includes(id));
  const isDefaultMobileKeys = display.terminalMobileKeys.length === DEFAULT_TERMINAL_MOBILE_KEYS.length
    && display.terminalMobileKeys.every((id, index) => id === DEFAULT_TERMINAL_MOBILE_KEYS[index]);

  const profiles = serverTerminal.profiles ?? [];
  const shellIntegration = serverTerminal.shellIntegration ?? true;

  return <div className="grid grid-cols-1 gap-8 @4xl:grid-cols-[minmax(0,1fr)_23rem] @4xl:items-start @4xl:gap-12">
    <div className="flex min-w-0 flex-col gap-6">
    <Group title={t`字体与排版`} action={<span className="text-2xs text-fg-4"><Trans>仅保存在这个浏览器</Trans></span>}>
      <Row title={t`配色方案`}>
        <div className="flex items-center gap-1.5">
          <Select
            label={t`终端配色方案`}
            value={display.terminalColorScheme}
            onChange={(value) => setDisplaySettings({ terminalColorScheme: value as TerminalColorSchemeId })}
            options={[
              { value: 'auto', label: t`跟随工作台` },
              ...TERMINAL_COLOR_SCHEMES.map((scheme) => ({ value: scheme.id, label: scheme.name })),
              ...(display.terminalCustomScheme ? [{ value: 'custom', label: display.terminalCustomScheme.name }] : []),
            ]}
          />
          <input
            ref={themeFileInputRef}
            type="file"
            accept=".itermcolors,.ghostty,.conf,.txt,text/plain,application/xml"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void importThemeFile(file);
            }}
          />
          <Tip label={t`导入 Ghostty 或 .itermcolors 主题`}>
            <Button
              size="icon-xs"
              variant="quiet"
              aria-label={t`导入终端主题`}
              onClick={() => themeFileInputRef.current?.click()}
            ><IconUpload /></Button>
          </Tip>
        </div>
      </Row>
      <Row title={t`字体`}>
        <Select
          label={t`终端字体`}
          value={fontSelectValue}
          onChange={(value) => {
            if (value === '__default__') {
              setCustomFontMode(false);
              setDisplaySettings({ terminalFontFamily: '' });
            } else if (value === '__custom__') {
              setCustomFontMode(true);
            } else {
              setCustomFontMode(false);
              setDisplaySettings({ terminalFontFamily: value });
            }
          }}
          options={[
            { value: '__default__', label: t`跟随默认等宽字体` },
            ...TERMINAL_FONT_PRESETS.map((preset) => ({ value: preset, label: preset })),
            { value: '__custom__', label: t`自定义字体…` },
          ]}
        />
      </Row>
      {customFontMode && (
        <Row title={t`自定义字体名`}>
          <div className="flex w-64 max-w-full items-center gap-1.5 max-md:w-full">
            <Input
              value={fontFamilyInput}
              onChange={(event) => setFontFamilyInput(event.target.value)}
              onBlur={commitFontFamily}
              onKeyDown={(event) => { if (event.key === 'Enter') commitFontFamily(); }}
              placeholder="Maple Mono, Menlo"
              aria-label={t`自定义字体名`}
              className="h-8 w-0 min-w-0 flex-1 font-mono text-xs"
            />
            <Tip label={t`恢复默认`}>
              <Button
                variant="quiet"
                size="icon-xs"
                className="shrink-0"
                aria-label={t`恢复默认：终端字体`}
                onClick={() => { setCustomFontMode(false); setDisplaySettings({ terminalFontFamily: '' }); }}
              ><IconRotateCcw /></Button>
            </Tip>
          </div>
        </Row>
      )}
      <Row title={t`中文回退字体`}>
        <Select
          label={t`中文回退字体`}
          value={display.terminalCjkFontFamily || '__auto__'}
          onChange={(value) => setDisplaySettings({ terminalCjkFontFamily: value === '__auto__' ? '' : value })}
          options={[
            { value: '__auto__', label: t`自动` },
            ...TERMINAL_CJK_FONT_PRESETS.map((preset) => ({ value: preset, label: preset })),
          ]}
        />
      </Row>
      <Row title={t`字体连字`}>
        <Switch checked={display.terminalLigatures} onCheckedChange={(terminalLigatures) => setDisplaySettings({ terminalLigatures })} aria-label={t`字体连字`} />
      </Row>
      <Row title={t`字号`}>
        <div className="flex w-64 max-w-full items-center gap-2 max-md:w-full">
          <Slider
            min={MIN_TERMINAL_FONT_SIZE}
            max={MAX_TERMINAL_FONT_SIZE}
            step={0.5}
            value={display.terminalFontSize}
            aria-label={t`终端字号`}
            className="min-w-0 flex-1"
            onValueChange={(value) => setDisplaySettings({ terminalFontSize: value })}
          />
          <span className="w-14 shrink-0 text-right text-xs tabular-nums text-fg-3">{display.terminalFontSize.toFixed(1)} px</span>
          <Tip label={t`恢复默认`}>
            <Button
              variant="quiet"
              size="icon-xs"
              aria-label={t`恢复默认：字号`}
              disabled={display.terminalFontSize === defaultDisplaySettings.terminalFontSize}
              onClick={() => setDisplaySettings({ terminalFontSize: defaultDisplaySettings.terminalFontSize })}
            ><IconRotateCcw /></Button>
          </Tip>
        </div>
      </Row>
      <Row title={t`行高`}>
        <div className="flex w-64 max-w-full items-center gap-2 max-md:w-full">
          <Slider
            min={MIN_TERMINAL_LINE_HEIGHT}
            max={MAX_TERMINAL_LINE_HEIGHT}
            step={0.1}
            value={display.terminalLineHeight}
            aria-label={t`行高`}
            className="min-w-0 flex-1"
            onValueChange={(value) => setDisplaySettings({ terminalLineHeight: value })}
          />
          <span className="w-12 shrink-0 text-right text-xs tabular-nums text-fg-3">{display.terminalLineHeight.toFixed(1)}</span>
          <Tip label={t`恢复默认`}>
            <Button
              variant="quiet"
              size="icon-xs"
              aria-label={t`恢复默认：行高`}
              disabled={display.terminalLineHeight === defaultDisplaySettings.terminalLineHeight}
              onClick={() => setDisplaySettings({ terminalLineHeight: defaultDisplaySettings.terminalLineHeight })}
            ><IconRotateCcw /></Button>
          </Tip>
        </div>
      </Row>
      <Row title={t`字距`}>
        <div className="flex w-64 max-w-full items-center gap-2 max-md:w-full">
          <Slider
            min={MIN_TERMINAL_LETTER_SPACING}
            max={MAX_TERMINAL_LETTER_SPACING}
            step={0.5}
            value={display.terminalLetterSpacing}
            aria-label={t`字距`}
            className="min-w-0 flex-1"
            onValueChange={(value) => setDisplaySettings({ terminalLetterSpacing: value })}
          />
          <span className="w-14 shrink-0 text-right text-xs tabular-nums text-fg-3">{display.terminalLetterSpacing.toFixed(1)} px</span>
          <Tip label={t`恢复默认`}>
            <Button
              variant="quiet"
              size="icon-xs"
              aria-label={t`恢复默认：字距`}
              disabled={display.terminalLetterSpacing === defaultDisplaySettings.terminalLetterSpacing}
              onClick={() => setDisplaySettings({ terminalLetterSpacing: defaultDisplaySettings.terminalLetterSpacing })}
            ><IconRotateCcw /></Button>
          </Tip>
        </div>
      </Row>
      <Row title={t`常规字重`}>
        <Select
          label={t`常规字重`}
          value={display.terminalFontWeight}
          onChange={(value) => setDisplaySettings({ terminalFontWeight: value as TerminalFontWeight })}
          options={TERMINAL_FONT_WEIGHTS.filter((w) => Number(w) <= 600).map((weight) => ({ value: weight, label: weight }))}
        />
      </Row>
      <Row title={t`粗体字重`}>
        <Select
          label={t`粗体字重`}
          value={display.terminalFontWeightBold}
          onChange={(value) => setDisplaySettings({ terminalFontWeightBold: value as TerminalFontWeight })}
          options={TERMINAL_FONT_WEIGHTS.filter((w) => Number(w) >= 500).map((weight) => ({ value: weight, label: weight }))}
        />
      </Row>
      {([
        { key: 'terminalPaddingHorizontal', label: t`水平边距`, max: MAX_TERMINAL_PADDING_HORIZONTAL },
        { key: 'terminalPaddingVertical', label: t`垂直边距`, max: MAX_TERMINAL_PADDING_VERTICAL },
      ] as const).map(({ key, label, max }) => (
        <Row key={key} title={label}>
          <div className="flex w-64 max-w-full items-center gap-2 max-md:w-full">
            <Slider
              min={0}
              max={max}
              step={2}
              value={display[key]}
              aria-label={label}
              className="min-w-0 flex-1"
              onValueChange={(value) => setDisplaySettings({ [key]: value })}
            />
            <span className="w-12 shrink-0 text-right text-xs tabular-nums text-fg-3">{display[key]} px</span>
            <Tip label={t`恢复默认`}>
              <Button
                variant="quiet"
                size="icon-xs"
                aria-label={t`恢复默认：${label}`}
                disabled={display[key] === defaultDisplaySettings[key]}
                onClick={() => setDisplaySettings({ [key]: defaultDisplaySettings[key] })}
              ><IconRotateCcw /></Button>
            </Tip>
          </div>
        </Row>
      ))}
    </Group>
    <Group title={t`光标与交互`}>
      <Row title={t`光标样式`}>
        <Segmented<TerminalCursorStyle>
          size="xs"
          value={display.terminalCursorStyle}
          onChange={(terminalCursorStyle) => setDisplaySettings({ terminalCursorStyle })}
          ariaLabel={t`光标样式`}
          options={[
            { value: 'block', label: t`方块` },
            { value: 'underline', label: t`下划线` },
            { value: 'bar', label: t`竖线` },
          ]}
        />
      </Row>
      <Row title={t`光标闪烁`}>
        <Switch checked={display.terminalCursorBlink} onCheckedChange={(terminalCursorBlink) => setDisplaySettings({ terminalCursorBlink })} aria-label={t`光标闪烁`} />
      </Row>
      <Row title={t`选中即复制`}>
        <Switch checked={display.terminalCopyOnSelect} onCheckedChange={(terminalCopyOnSelect) => setDisplaySettings({ terminalCopyOnSelect })} aria-label={t`选中即复制`} />
      </Row>
      <Row title={t`终端写入剪贴板`}>
        <Segmented<TerminalOsc52Policy>
          ariaLabel={t`终端写入剪贴板`}
          value={display.terminalOsc52Policy}
          onChange={(terminalOsc52Policy) => setDisplaySettings({ terminalOsc52Policy })}
          options={[
            { value: 'ask', label: t`询问` },
            { value: 'allow', label: t`允许` },
            { value: 'deny', label: t`拒绝` },
          ]}
        />
      </Row>
      <Row title={t`右键行为`}>
        <Segmented<TerminalRightClickBehavior>
          size="xs"
          value={display.terminalRightClick}
          onChange={(terminalRightClick) => setDisplaySettings({ terminalRightClick })}
          ariaLabel={t`右键行为`}
          options={[
            { value: 'menu', label: t`默认菜单` },
            { value: 'copyPaste', label: t`复制或粘贴` },
          ]}
        />
      </Row>
      {isApplePlatform && (
        <Row title={t`Option 作为 Meta 键`}>
          <Switch checked={display.terminalMacOptionIsMeta} onCheckedChange={(terminalMacOptionIsMeta) => setDisplaySettings({ terminalMacOptionIsMeta })} aria-label={t`Option 作为 Meta 键`} />
        </Row>
      )}
      <Row title={t`响铃提醒`}>
        <Segmented<TerminalBellMode>
          size="xs"
          value={display.terminalBell}
          onChange={(terminalBell) => setDisplaySettings({ terminalBell })}
          ariaLabel={t`响铃提醒`}
          options={[
            { value: 'none', label: t`关闭` },
            { value: 'visual', label: t`闪烁` },
            { value: 'sound', label: t`声音` },
          ]}
        />
      </Row>
    </Group>
    <Group title={t`滚动与渲染`}>
      <Row title={t`输入时滚到底部`}>
        <Switch checked={display.terminalScrollOnInput} onCheckedChange={(terminalScrollOnInput) => setDisplaySettings({ terminalScrollOnInput })} aria-label={t`输入时滚到底部`} />
      </Row>
      <Row title={t`新输出时滚到底部`}>
        <Switch checked={display.terminalScrollOnOutput} onCheckedChange={(terminalScrollOnOutput) => setDisplaySettings({ terminalScrollOnOutput })} aria-label={t`新输出时滚到底部`} />
      </Row>
      <Row title={t`滚轮速度`}>
        <div className="flex w-64 max-w-full items-center gap-2 max-md:w-full">
          <Slider
            min={MIN_TERMINAL_SCROLL_SENSITIVITY}
            max={MAX_TERMINAL_SCROLL_SENSITIVITY}
            step={0.1}
            value={display.terminalScrollSensitivity}
            aria-label={t`滚轮速度`}
            className="min-w-0 flex-1"
            onValueChange={(value) => setDisplaySettings({ terminalScrollSensitivity: value })}
          />
          <span className="w-12 shrink-0 text-right text-xs tabular-nums text-fg-3">{display.terminalScrollSensitivity.toFixed(1)}×</span>
          <Tip label={t`恢复默认`}>
            <Button
              variant="quiet"
              size="icon-xs"
              aria-label={t`恢复默认：滚轮速度`}
              disabled={display.terminalScrollSensitivity === defaultDisplaySettings.terminalScrollSensitivity}
              onClick={() => setDisplaySettings({ terminalScrollSensitivity: defaultDisplaySettings.terminalScrollSensitivity })}
            ><IconRotateCcw /></Button>
          </Tip>
        </div>
      </Row>
      <Row title={t`最小对比度`}>
        <Segmented<string>
          size="xs"
          value={String(display.terminalMinimumContrastRatio)}
          onChange={(value) => setDisplaySettings({ terminalMinimumContrastRatio: Number(value) })}
          ariaLabel={t`最小对比度`}
          options={[
            { value: '0', label: t`自动` },
            { value: '1', label: t({ message: '关闭', context: 'terminal-contrast' }) },
            { value: '3', label: '3:1' },
            { value: '4.5', label: '4.5:1' },
          ]}
        />
      </Row>
      <Row title={t`粗体提亮 ANSI 颜色`}>
        <Switch
          checked={display.terminalDrawBoldInBrightColors}
          onCheckedChange={(terminalDrawBoldInBrightColors) => setDisplaySettings({ terminalDrawBoldInBrightColors })}
          aria-label={t`粗体提亮 ANSI 颜色`}
        />
      </Row>
      <Row title={t`渲染器`}>
        <Segmented<TerminalRendererMode>
          size="xs"
          value={display.terminalRenderer}
          onChange={(terminalRenderer) => setDisplaySettings({ terminalRenderer })}
          ariaLabel={t`渲染器`}
          options={[
            { value: 'auto', label: t`自动 (WebGL)` },
            { value: 'dom', label: 'DOM' },
          ]}
        />
      </Row>
    </Group>
    <Group
      title={t`移动端快捷按键栏`}
      action={
        <Button
          size="xs"
          variant="quiet"
          disabled={isDefaultMobileKeys}
          onClick={() => setDisplaySettings({ terminalMobileKeys: [...DEFAULT_TERMINAL_MOBILE_KEYS] })}
        ><IconRotateCcw /><Trans>恢复默认</Trans></Button>
      }
    >
      <div className="flex flex-col gap-6 py-4 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <span className="text-xs text-fg-3"><Trans>已启用按键</Trans></span>
          <div className="flex flex-wrap gap-1.5">
            {display.terminalMobileKeys.map((id, index) => (
              <div key={id} className="inline-flex items-center gap-0.5 rounded-sm border border-line bg-elevated px-1.5 py-1 font-mono text-xs text-fg">
                <Button
                  size="icon-xs"
                  variant="quiet"
                  aria-label={t`左移 ${mobileKeyLabels[id]}`}
                  disabled={index === 0}
                  onClick={() => moveMobileKey(index, -1)}
                ><IconArrowLeft /></Button>
                <span className="px-1">{mobileKeyLabels[id]}</span>
                <Button
                  size="icon-xs"
                  variant="quiet"
                  aria-label={t`右移 ${mobileKeyLabels[id]}`}
                  disabled={index === display.terminalMobileKeys.length - 1}
                  onClick={() => moveMobileKey(index, 1)}
                ><IconArrowRight /></Button>
                <Button
                  size="icon-xs"
                  variant="quiet"
                  aria-label={t`移除 ${mobileKeyLabels[id]}`}
                  disabled={display.terminalMobileKeys.length <= 1}
                  onClick={() => removeMobileKey(id)}
                ><IconX /></Button>
              </div>
            ))}
          </div>
          {availableMobileKeys.length > 0 && (
            <div className="flex flex-col gap-1.5 pt-1">
              <span className="text-xs text-fg-3"><Trans>添加按键</Trans></span>
              <div className="flex flex-wrap gap-1.5">
                {availableMobileKeys.map((id) => (
                  <Button
                    key={id}
                    size="xs"
                    variant="quiet"
                    onClick={() => addMobileKey(id)}
                    className="border border-line font-mono text-xs"
                  ><IconPlus />{mobileKeyLabels[id]}</Button>
                ))}
              </div>
            </div>
          )}
        </div>
        <TerminalMobilePortraitPreview
          display={display}
          palette={palette}
          fontFamily={previewFontFamily}
          mobileKeyLabels={mobileKeyLabels}
        />
      </div>
    </Group>
    <Group title={t`Shell 环境`} action={<span className="text-2xs text-fg-4"><Trans>保存在当前服务器</Trans></span>}>
      <Row title={t`Shell Integration`} description={t`仅作用于 Riffet 启动的新 Shell，不修改本地 rc 文件`}>
        <Switch
          checked={shellIntegration}
          disabled={savingServer}
          onCheckedChange={(checked) => void saveTerminalServer({ ...serverTerminal, shellIntegration: checked })}
          aria-label={t`Shell Integration`}
        />
      </Row>
      <Row title={t`默认 Shell`}>
        <Input
          value={defaultShell}
          disabled={savingServer}
          onChange={(event) => setDefaultShell(event.target.value)}
          onBlur={commitDefaultShell}
          onKeyDown={(event) => { if (event.key === 'Enter') commitDefaultShell(); }}
          placeholder="/bin/zsh"
          aria-label={t`默认 Shell`}
          className="h-8 w-64 max-w-full font-mono text-xs max-md:w-full"
        />
      </Row>
    </Group>
    <Group title={t`Shell 预设`}>
      {profiles.map((profile) => (
        <Row
          key={profile.id}
          title={profile.name}
          description={[profile.command, ...(profile.args ?? [])].join(' ')}
        >
          <Tip label={t`删除预设`}>
            <Button
              size="icon-xs"
              variant="quiet"
              disabled={savingServer}
              aria-label={t`删除预设：${profile.name}`}
              onClick={() => removeProfile(profile.id)}
            ><IconTrash2 /></Button>
          </Tip>
        </Row>
      ))}
      <div className="flex flex-wrap items-center gap-2 py-3.5">
        <Input
          value={profileName}
          disabled={savingServer}
          onChange={(event) => setProfileName(event.target.value)}
          placeholder={t`名称`}
          aria-label={t`预设名称`}
          className="h-8 w-36 text-xs"
        />
        <Input
          value={profileCommand}
          disabled={savingServer}
          onChange={(event) => setProfileCommand(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') addProfile(); }}
          placeholder={t`命令，如 /bin/bash -l`}
          aria-label={t`预设命令`}
          className="h-8 min-w-44 flex-1 font-mono text-xs"
        />
        <Button
          size="sm"
          variant="secondary"
          disabled={savingServer || !profileName.trim() || !profileCommand.trim()}
          onClick={addProfile}
        ><IconPlus /><Trans>添加</Trans></Button>
      </div>
    </Group>
    </div>
    <aside className="order-first min-w-0 @4xl:order-none @4xl:sticky @4xl:top-6">
      <TerminalDesktopPreviewCard
        display={display}
        palette={palette}
        fontFamily={previewFontFamily}
      />
    </aside>
  </div>;
}
