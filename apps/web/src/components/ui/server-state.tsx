import type { ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { StatusPill } from './controls';
import { Tip } from './tooltip';
import { cn } from '@/lib/utils';

/**
 * Compact inline status pill for an offline entry server or linked peer (patterns.md §5.4).
 * Reuses `StatusPill` so hovering/focusing reveals the one-click reconnect action without shifting layout.
 */
export function OfflineStatusPill({ label, actionLabel, onRetry, title, className }: {
  label?: string;
  actionLabel?: string;
  onRetry: () => void;
  title?: string;
  className?: string;
}) {
  const { t } = useLingui();
  return (
    <StatusPill
      tone="warning"
      label={label ?? t`服务器离线`}
      actionLabel={actionLabel ?? t`重试连接`}
      onAction={onRetry}
      title={title}
      className={className}
    />
  );
}

/**
 * Wraps a disabled control in a non-disabled inline span so `Tip` still opens on pointer hover and
 * explains why the control is unavailable (Radix triggers do not receive pointer events on disabled
 * buttons). When `offline` is false, renders `children` untouched.
 */
export function OfflineActionTip({ offline, reason, side = 'bottom', className, children }: {
  offline: boolean;
  reason?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
  children: ReactNode;
}) {
  const { t } = useLingui();
  if (!offline) return <>{children}</>;
  return (
    <Tip label={reason ?? t`服务器离线`} side={side}>
      <span className={cn('inline-flex', className)}>{children}</span>
    </Tip>
  );
}
