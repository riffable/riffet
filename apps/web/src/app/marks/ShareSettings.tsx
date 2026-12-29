import { useLayoutEffect, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { Button } from '@/components/ui/button';
import { Field, Input, Select, Segmented, Switch } from '@/components/ui/controls';
import { Slider } from '@/components/ui/slider';
import { ColorPicker } from '@/components/ui/color-picker';
import { IconBookmark, IconBookmarkPlus, IconImage, IconRotateCcw, IconX } from '@/components/icons';
import { Tip } from '@/components/ui/tooltip';
import { colorToHex, parseColor, SESSION_MARK_BUDGET } from '@contracts';
import { readUploadData } from '../session/image-upload';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { defaults, hasPreset, ranges, ratios, readLayout, saveLayout, themes, type Layout } from './shareLayout';

export function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return <label className="flex min-h-7 cursor-pointer no-hover:min-h-11 items-center justify-between gap-3 text-sm text-fg-2">{label}
    <Switch checked={checked} onCheckedChange={onChange} aria-label={label} /></label>;
}

type Props = { layout: Layout; update: (patch: Partial<Layout>) => void };
function NumberField({ label, value, change, range, unit }: {
  label: string; value: number; change: (value: number) => void; range: readonly number[]; unit?: string;
}) {
  return <div className="relative min-w-0 flex-1">
    <Input aria-label={label} type="number" key={value} min={range[0]} max={range[1]} step={range[2]} defaultValue={value}
      className={cn('[appearance:textfield] tabular-nums [&::-webkit-inner-spin-button]:appearance-none', unit ? 'pr-8' : 'h-7 px-1 text-center text-xs')}
      onFocus={event => event.currentTarget.select()}
      onBlur={({ currentTarget: input }) => {
        if (input.value && input.checkValidity() && input.valueAsNumber !== value) change(input.valueAsNumber);
        else input.value = String(value);
      }} onKeyDown={event => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
    {unit && <span className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-xs text-fg-3">{unit}</span>}
  </div>;
}

function RatioIcon({ ratio }: { ratio: string }) {
  const [a, b] = ratio.split(':').map(Number);
  const width = a ? Math.round(16 * a / Math.max(a, b)) : 11;
  const height = b ? Math.round(16 * b / Math.max(a, b)) : 16;
  return <svg aria-hidden viewBox="0 0 20 20" className="size-4 text-fg-2">
    <rect x={(20 - width) / 2} y={(20 - height) / 2} width={width} height={height} rx="2" fill="none"
      stroke="currentColor" strokeWidth="1.5" strokeDasharray={ratio === 'custom' ? '3 2' : undefined} />
    {ratio === 'long' && <path d="M8 6h4M8 10h4M8 14h4" stroke="currentColor" strokeLinecap="round" />}
  </svg>;
}

export function CanvasSettings({ layout, update, photo, setPhoto }: Props & { photo: string; setPhoto: (value: string) => void }) {
  const picker = useRef<HTMLInputElement>(null);
  const { t } = useLingui();
  const [saved, setSaved] = useState(hasPreset);
  const labels = { paper: t`纸白`, white: t`纯白`, book: t`书页`, slate: t`暖灰`, blue: t`蓝图`, dawn: t`晨光`,
    ink: t`墨黑`, terminal: t`终端`, transparent: t`透明`, theme: t`跟随主题` };
  const presets: [string, Partial<Layout>][] = [
    [t`文章`, { font: 'serif', typeSize: 18, indent: true, justify: true, theme: 'book' }],
    [t`技术`, { width: 'wide', language: true, numbers: true, striped: true, leading: 1.65, theme: 'blue' }],
    [t`极简`, { margin: 0, radius: 0, logo: false, shadow: false, theme: 'white' }],
    [t`海报`, { typeSize: 22, leading: 1.6, theme: 'dawn' }],
  ];
  const { meta, ratio, pixels, height } = layout;
  return <>
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium">{t`画布比例`}</span>
        <Select label={t`画布比例`} appearance="inline" value={ratio} onChange={ratio => update({ ratio })}
          options={['long' as const, ...ratios, 'custom' as const].map(value => ({
            value, icon: <RatioIcon ratio={value} />, label: value === 'long' ? t`自适应长图` : value === 'custom' ? t`自定义` : value,
          }))} />
      </div>
      <div className="grid grid-cols-[auto_1fr] items-center gap-3">
        <span className="text-sm text-fg-2">{ratio === 'custom' ? t`尺寸` : t`宽度`}</span>
        <div className="flex min-w-0 items-center gap-2">
          <NumberField label={t`宽度 (px)`} unit="px" range={ranges.pixels} value={pixels} change={pixels => update({ pixels })} />
          {ratio === 'custom' && <>
            <span className="text-fg-3">×</span>
            <NumberField label={t`高度 (px)`} unit="px" range={ranges.height} value={height} change={height => update({ height })} />
          </>}
        </div>
      </div>
      <Segmented fill value={String(pixels)} ariaLabel={t`导出宽度`} onChange={value => update({ pixels: Number(value) })}
        options={['1080', '1440', '2160'].map(value => ({ value, label: value }))} />
    </div>
    <div className="flex flex-col gap-3 border-t border-line pt-4">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium">{t`样式`}</span>
        <Button size="xs" variant="quiet" onClick={() => { setPhoto(''); update({ ...defaults, pixels, height, ratio, meta }); }}><IconRotateCcw />{t`重置样式`}</Button>
      </div>
      <div className="grid grid-cols-4 gap-2">
        {presets.map(([label, patch]) => <Button key={label} size="sm" className="min-w-0 px-1 text-xs no-hover:min-h-11" onClick={() => {
          setPhoto('');
          update({ ...defaults, pixels, height, ratio, meta, ...patch });
        }}><span className="truncate">{label}</span></Button>)}
      </div>
      <div className="grid grid-cols-5 gap-x-2 gap-y-3">
        {themes.map(theme => <Tip key={theme} label={labels[theme]}>
          <Button variant="ghost" aria-label={labels[theme]} aria-pressed={layout.theme === theme}
            className={cn('group relative h-auto min-w-0 flex-col gap-1 rounded-control p-0 text-xs hover:bg-transparent',
              layout.theme === theme ? 'text-fg' : 'text-fg-3')}
            onClick={() => {
              setPhoto('');
              update({ theme, background: '', accent: '', font: theme === 'book' ? 'serif' : theme === 'terminal' ? 'mono' :
                layout.theme === 'book' || layout.theme === 'terminal' ? 'sans' : layout.font });
            }}>
            <span aria-hidden className={cn('share-swatch grid h-12 w-full place-items-center rounded-control ring-1 ring-inset ring-line-strong group-hover:ring-fg-3',
              'share-' + theme, layout.theme === theme && 'outline-2 outline-offset-1 outline-accent')}>
              <span className="share-sample flex h-9 w-4/5 flex-col items-start justify-center gap-1 rounded-small px-1.5">
                Aa
                <span className="h-0.5 w-full rounded-full bg-current opacity-35" />
                <span className="h-0.5 w-2/3 rounded-full bg-current opacity-20" />
              </span>
            </span>
            <span className="max-w-full truncate">{labels[theme]}</span>
          </Button>
        </Tip>)}
      </div>
    </div>
    <div className="flex items-center gap-1 border-t border-line pt-4">
      <input hidden type="file" ref={picker} accept="image/png,image/jpeg,image/webp" onChange={async event => {
        const el = event.currentTarget;
        const file = el.files?.[0];
        el.value = '';
        if (!file) return;
        try {
          if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > SESSION_MARK_BUDGET.imageBytes) throw new RangeError();
          el.disabled = true;
          const image = await readUploadData(file);
          if (!image.width) throw new Error();
          if (el.isConnected) setPhoto('data:' + image.mimeType + ';base64,' + image.dataBase64);
        } catch { toast.error(t`请使用不超过 10 MB 的 PNG、JPEG 或 WebP 图片`); }
        finally { el.disabled = false; }
      }} />
      <Button size="sm" className="min-w-0 flex-1 no-hover:min-h-11" onClick={() => picker.current?.click()}>
        {photo ? <span className="size-5 rounded-piece bg-cover bg-center" style={{ backgroundImage: 'url(' + photo + ')' }} /> : <IconImage />}
        {t`背景图片`}
      </Button>
      {photo && <Tip label={t`移除背景图片`}><Button size="icon-sm" variant="ghost" aria-label={t`移除背景图片`} onClick={() => setPhoto('')}><IconX /></Button></Tip>}
    </div>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" className="flex-1 no-hover:min-h-11" onClick={() => { saveLayout(layout, true); setSaved(hasPreset()); }}><IconBookmarkPlus />{saved ? t`更新模板` : t`保存模板`}</Button>
      {saved && <Button size="sm" className="flex-1 no-hover:min-h-11" onClick={() => { setPhoto(''); update(readLayout(true)); }}><IconBookmark />{t`套用模板`}</Button>}
    </div>
  </>;
}

export function TypeSettings({ layout, update, card }: Props & { card: HTMLElement | null }) {
  const [colors, setColors] = useState({ background: '', accent: '' });
  useLayoutEffect(() => {
    if (!card) return;
    const css = getComputedStyle(card);
    const color = (key: string) => {
      const parsed = parseColor(css.getPropertyValue('--share-' + key));
      return parsed ? colorToHex(parsed).slice(0, 7) : '';
    };
    setColors({ background: color('canvas'), accent: color('accent') });
  }, [card, layout.theme, layout.accent, layout.background]);
  const { t } = useLingui();
  const labels = { typeSize: t`字号`, leading: t`行距`, paragraph: t`段距`, margin: t`外边距`, padding: t`内边距`, radius: t`圆角` };
  const toggles = { indent: t`首行缩进`, justify: t`两端对齐`, language: t`代码语言`, numbers: t`代码行号`, striped: t`表格间隔色`, shadow: t({ message: '阴影', context: 'share-image-meta' }), logo: t`Riffet 字标`, pageNumber: t`页码` };
  return <>
    <Field label={t`正文宽度`}>
      <Segmented fill value={layout.width} onChange={width => update({ width })} ariaLabel={t`正文宽度`}
        options={[{ value: 'auto', label: t`自动` }, { value: 'narrow', label: t`竖版` }, { value: 'wide', label: t`宽版` }, { value: 'extra', label: t`超宽` }]} />
    </Field>
    <Segmented fill value={layout.font} onChange={font => update({ font })} ariaLabel={t`字体`}
      options={[{ value: 'sans', label: t`黑体` }, { value: 'serif', label: t`宋体` }, { value: 'mono', label: t`等宽` }]} />
    {(Object.keys(labels) as (keyof typeof labels)[]).map(key => {
      const [min, max, step] = ranges[key];
      return <div key={key} className="grid grid-cols-[4rem_1fr_3.5rem] items-center gap-3 text-sm text-fg-2">
        <span className="truncate">{labels[key]}</span><Slider aria-label={labels[key]} min={min} max={max} step={step} value={layout[key]} onValueChange={value => update({ [key]: value })} />
        <NumberField label={labels[key]} range={ranges[key]} value={layout[key]} change={value => update({ [key]: value })} />
      </div>;
    })}
    <div className="flex flex-col gap-2 border-y border-line py-4">
      {(['background', 'accent'] as const).map(key => {
        const label = key === 'background' ? t`背景色` : t`强调色`;
        return <div key={key} className="flex items-center gap-2 text-sm text-fg-2">
          <span className="mr-auto">{label}</span>
          <ColorPicker label={label} value={layout[key] || colors[key] || '#ffffff'} onChange={value => update({ [key]: value })} />
          <Tip label={t`重置`}><Button size="icon-sm" variant="quiet" aria-label={t`重置`} disabled={!layout[key]} onClick={() => update({ [key]: '' })}><IconRotateCcw /></Button></Tip>
        </div>;
      })}
    </div>
    <div className="flex flex-col gap-1.5">
      {(Object.keys(toggles) as (keyof typeof toggles)[]).map(key => <Toggle key={key} label={toggles[key]} checked={layout[key]} onChange={value => update({ [key]: value })} />)}
    </div>
  </>;
}
