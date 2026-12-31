import type { ReactNode } from 'react';
import { Progress } from '@/components/ui/progress';
import { formatDuration as formatElapsed } from '@/lib/format-duration';
import { cn } from '@/lib/utils';
import { Spark } from '../stats/KpiCards';
import { useAnimatedNumber, useReducedMotion } from '../stats/chart-shared';

export type MonitorTone = 'accent' | 'success' | 'warning' | 'danger';

export const TONE_CHIP: Record<MonitorTone, string> = {
  accent: 'bg-accent-soft text-accent',
  success: 'bg-success-soft text-success',
  warning: 'bg-warning-soft text-warning',
  danger: 'bg-danger-soft text-danger',
};

export const TONE_TEXT: Record<MonitorTone, string> = {
  accent: 'text-accent',
  success: 'text-success',
  warning: 'text-warning',
  danger: 'text-danger',
};

export const formatCpu = (value: number) => `${value.toFixed(value >= 10 ? 0 : 1)}%`;
export const formatLoad = (value: number) => value.toFixed(2);

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  if (days < 1) return formatElapsed(seconds * 1000);
  return `${days}d ${Math.floor((seconds % 86_400) / 3600)}h`;
}

export function MonitorMeter({ value, tone, label }: { value: number; tone: MonitorTone; label: ReactNode }) {
  const share = Math.max(0, Math.min(1, value));
  return (
    <div className="flex flex-col gap-1">
      <Progress role="meter" value={share} tone={tone} label={typeof label === 'string' ? label : ''} />
      <span className="truncate text-2xs tabular-nums text-fg-3">{label}</span>
    </div>
  );
}

export function MonitorTile({ icon, label, value, format, unit, tone = 'accent', spark, badge, footer }: {
  icon: ReactNode;
  label: string;
  value: number;
  format: (value: number) => string;
  unit?: string;
  tone?: MonitorTone;
  spark?: number[];
  badge?: ReactNode;
  footer: ReactNode;
}) {
  const reduced = useReducedMotion();
  const shown = useAnimatedNumber(value, reduced) ?? value;
  return (
    <article className="group-card flex min-w-0 flex-col gap-2.5 rounded-card bg-elevated p-3.5">
      <div className="flex min-h-5 items-center gap-2">
        <span className={cn('grid size-6 shrink-0 place-items-center rounded-small [&_svg]:size-3.5', TONE_CHIP[tone])}>{icon}</span>
        <h3 className="truncate text-xs text-fg-3">{label}</h3>
        {badge && <span className="ml-auto">{badge}</span>}
      </div>
      <div className="flex items-end justify-between gap-2">
        <p className="shrink-0 whitespace-nowrap text-2xl font-semibold leading-7 tracking-tight text-fg tabular-nums">
          {format(shown)}
          {unit && <span className="ml-1 text-xs font-normal tracking-normal text-fg-3">{unit}</span>}
        </p>
        {/* The figure is the reading; the trend gives way to it and scales down in a narrow tile. */}
        {spark && spark.length > 0 && (
          <span className="flex min-w-0 max-w-[76px] flex-1 justify-end">
            <Spark values={spark} width={76} height={28} className={cn('mb-0.5 h-auto w-full', TONE_TEXT[tone])} />
          </span>
        )}
      </div>
      {footer}
    </article>
  );
}

export function MonitorFact({ label, children, mono }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-2xs text-fg-4">{label}</dt>
      <dd className={cn('truncate text-sm text-fg tabular-nums', mono && 'font-mono text-xs leading-5')}>{children}</dd>
    </div>
  );
}

export function MonitorCounter({ icon, label, value, detail }: { icon: ReactNode; label: string; value: ReactNode; detail?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 rounded-container bg-subtle px-3 py-2.5">
      <span className="grid size-8 shrink-0 place-items-center rounded-control bg-elevated text-fg-3 shadow-soft [&_svg]:size-4">{icon}</span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-2xs text-fg-3">{label}</span>
        <span className="truncate text-sm font-medium tabular-nums text-fg">{value}{detail && <span className="ml-1 text-xs font-normal text-fg-3">{detail}</span>}</span>
      </span>
    </div>
  );
}
