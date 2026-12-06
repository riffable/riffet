import { useState, type ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { WEB_CORNER_STYLES } from '@contracts';
import { Button } from '@/components/ui/button';
import { Badge, Kbd, Segmented } from '@/components/ui/controls';
import { setDisplaySettings, useDisplaySettings, type CornerStyle } from '@/lib/display-settings';
import { cn } from '@/lib/utils';
import { Chapter, display, Frame, Matrix, Plate, Scrubber, Token, useRootValue, Value } from '../specimen';

type Tier = 'piece' | 'small' | 'control' | 'container' | 'card' | 'menu' | 'floating' | 'bubble';
const TIER_TOKEN: Record<Tier | 'xs' | 'nestFloor', string> = {
  xs: '--corner-xs',
  piece: '--corner-piece',
  small: '--corner-small',
  control: '--corner-control',
  container: '--corner-container',
  card: '--corner-card',
  menu: '--corner-menu',
  floating: '--corner-floating',
  bubble: '--corner-bubble',
  nestFloor: '--corner-nest-floor',
};

/** A tier's radius in px, as painted. */
export function useRadius(tier: Tier | 'xs' | 'nestFloor'): number {
  const painted = useRootValue(TIER_TOKEN[tier]);
  return Number.parseFloat(painted) || 0;
}

/** Drawn this many times its size, so a 4px inset can be seen. */
const NEST_SCALE = 3;

/** Radii nested by their padding: each inner radius is the outer one less the gap between them. */
function Nesting() {
  const { t } = useLingui();
  const floating = useRadius('floating');
  const card = useRadius('card');
  const control = useRadius('control');
  const floor = useRadius('nestFloor');
  const spec = Math.max(0, floating - card);
  const [chosen, setChosen] = useState<number | null>(null);
  const pad = chosen ?? spec;
  const mid = Math.max(floor, floating - pad);
  const inner = Math.max(floor, mid - pad);
  const k = NEST_SCALE;
  const levels: Array<[string, number, string, string]> = [
    [t`浮层`, floating, 'R', 'bg-elevated'],
    [t`卡片`, mid, `max(${floor}, ${floating} − ${pad})`, 'bg-subtle'],
    [t`控件`, inner, `max(${floor}, ${mid} − ${pad})`, 'bg-active'],
  ];
  const fit = 'transition-[border-radius,padding] duration-[var(--duration-base)] ease-[var(--ease-standard)]';
  return (
    <Frame className="grid items-center gap-10 p-10 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] max-md:p-6">
      <div className="relative">
        <div className={cn('bg-elevated shadow-[0_0_0_1px_var(--line-strong)]', fit)} style={{ borderRadius: floating * k, padding: pad * k }}>
          <div className={cn('bg-subtle shadow-[0_0_0_1px_var(--line-strong)]', fit)} style={{ borderRadius: mid * k, padding: pad * k }}>
            <div className={cn('h-28 bg-active shadow-[0_0_0_1px_var(--line-strong)]', fit)} style={{ borderRadius: inner * k }} />
          </div>
        </div>
        <span className="absolute -bottom-6 right-0 font-mono text-2xs text-fg-4">× {k}</span>
      </div>
      <div className="flex flex-col gap-8">
        <ol className="flex flex-col edge-t">
          {levels.map(([name, radius, formula, tone]) => (
            <li key={name} className="flex items-center gap-4 py-3 edge-b">
              <span className={cn('size-3 shrink-0 rounded-xs shadow-[0_0_0_1px_var(--line-strong)]', tone)} />
              <span className="w-12 font-medium tabular-nums text-fg" style={display(24, '2.4vw', 32)}>{radius}</span>
              <span className="text-sm text-fg">{name}</span>
              <Value className="ml-auto">{formula}</Value>
            </li>
          ))}
        </ol>
        <Scrubber label={t`内边距`} value={pad} min={0} max={12} onChange={setChosen} unit="px" marks={[spec]} />
        <span className="-mt-5 text-xs text-fg-3">{pad === spec && card === mid && control === inner ? t`当前为规范取值` : t`规范取值 ${spec}px`}</span>
      </div>
    </Frame>
  );
}

function RadiusTier({ tier, name, use }: { tier: Tier; name: string; use: string }) {
  const radius = useRadius(tier);
  return (
    <div className="flex flex-col gap-3">
      <div className="grid aspect-[4/3] place-items-center border border-fg-3" style={{ borderRadius: `var(${TIER_TOKEN[tier]})` }}>
        <span className="font-medium tabular-nums text-fg-2" style={display(24, '2.6vw', 36)}>{radius}</span>
      </div>
      <div className="flex flex-col gap-0.5">
        <span className="text-sm text-fg">{name}</span>
        <Token className="text-fg-3">{`rounded-${tier}`}</Token>
        <span className="mt-1 text-xs text-fg-3">{use}</span>
      </div>
    </div>
  );
}

/** Pieces 24 high or less skip the control tier: their radius steps down by height. */
function SmallPieces() {
  const { t } = useLingui();
  const control = useRadius('control');
  const small = useRadius('small');
  const piece = useRadius('piece');
  const rows: Array<[ReactNode, number, string, number]> = [
    [<Button key="sm" size="sm" variant="secondary">{t`继续`}</Button>, 28, 'rounded-control', control],
    [<Button key="xs" size="xs" variant="secondary">{t`继续`}</Button>, 24, 'rounded-small', small],
    [<Badge key="badge" tone="success">{t`已完成`}</Badge>, 20, 'rounded-piece', piece],
    [<Kbd key="kbd">⌘</Kbd>, 20, 'rounded-piece', piece],
  ];
  return (
    <Frame className="p-10 max-md:p-6">
      <ol className="flex flex-col edge-t">
        {rows.map(([pieceNode, height, token, radius]) => (
          <li key={token + height} className="grid grid-cols-[minmax(0,1fr)_5rem_8rem_2rem] items-center gap-4 py-3 edge-b">
            <span className="flex">{pieceNode}</span>
            <Value>{height}</Value>
            <Token className="text-fg-3">{token}</Token>
            <span className="text-right font-medium tabular-nums text-fg">{radius}</span>
          </li>
        ))}
      </ol>
    </Frame>
  );
}

/** A capsule's radius is half its height, so it stays pill-shaped across all corner styles. */
function PillTier({ name, use }: { name: string; use: string }) {
  const HEIGHT = 26;
  return (
    <div className="flex flex-col gap-3">
      <div className="grid aspect-[4/3] place-items-center border border-transparent">
        <span className="grid place-items-center rounded-full border border-fg-3 px-4 font-medium tabular-nums text-fg-2" style={{ height: HEIGHT * 2 }}>{HEIGHT} / 2</span>
      </div>
      <div className="flex flex-col gap-0.5">
        <span className="text-sm text-fg">{name}</span>
        <Token className="text-fg-3">rounded-full</Token>
        <span className="mt-1 text-xs text-fg-3">{use}</span>
      </div>
    </div>
  );
}

export function RadiusChapter() {
  const { t } = useLingui();
  const { cornerStyle } = useDisplaySettings();
  const tiers: Array<[Tier, string, string]> = [
    ['piece', t`微件`, t`徽标、按键`],
    ['small', t`小件`, t`24 高按钮、提示`],
    ['control', t`控件`, t`按钮、输入框、列表行`],
    ['container', t`容器`, t`代码块、图片、提示条`],
    ['card', t`卡片`, t`设置分组、面板卡`],
    ['menu', t`菜单`, t`菜单、弹出层`],
    ['floating', t`浮层`, t`弹窗、输入框`],
    ['bubble', t`气泡`, t`用户消息气泡`],
  ];
  const styles: Array<[CornerStyle, string]> = [
    ['square', t`直角`],
    ['sharp', t`锐利`],
    ['compact', t`紧凑`],
    ['standard', t`标准`],
    ['soft', t`柔和`],
  ];
  return (
    <Chapter title={t`圆角`} lede={t`圆角分 ${tiers.length} 档语义取值，胶囊另取高度的一半；设置 › 外观 › 排版可切换 5 档风格。`} source="packages/contracts/src/interface-styles.ts">
      <Plate number={1} title={t`档位`}>
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
          <Segmented<CornerStyle>
            size="xs"
            value={cornerStyle}
            onChange={(next) => setDisplaySettings({ cornerStyle: next })}
            ariaLabel={t`圆角风格`}
            options={styles.map(([value, label]) => ({ value, label }))}
          />
        </div>
        <div className="grid grid-cols-3 gap-5 max-md:grid-cols-2">
          {tiers.map(([tier, name, use]) => <RadiusTier key={tier} tier={tier} name={name} use={use} />)}
          <PillTier name={t`胶囊`} use={t`胶囊、圆形按钮、开关`} />
        </div>
      </Plate>
      <Plate number={2} title={t`嵌套`} note={t`内圆角 = 外圆角 − 内边距，下限随圆角风格。`}>
        <Nesting />
      </Plate>
      <Plate number={3} title={t`小件`} note={t`高 24 及以下，按高度依次降档。`}>
        <SmallPieces />
      </Plate>
      <Plate number={4} title={t`风格`} note={t`Web 默认取紧凑；胶囊在各风格下均保持全圆角。`}>
        <Matrix
          columns={[t`微件`, t`小件`, t`控件`, t`容器`, t`卡片`, t`菜单`, t`浮层`, t`气泡`]}
          rows={styles.map(([id, label]) => {
            const spec = WEB_CORNER_STYLES[id];
            return {
              label: id === 'compact' ? `${label} · ${t`默认`}` : label,
              cells: [spec.piece, spec.small, spec.control, spec.container, spec.card, spec.menu, spec.floating, spec.bubble].map((v, i) => (
                <Value key={i}>{v}</Value>
              )),
            };
          })}
        />
      </Plate>
    </Chapter>
  );
}
