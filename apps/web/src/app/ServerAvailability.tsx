import type { ReactNode } from 'react';
import { OfflineActionTip, OfflineStatusPill } from '@/components/ui/server-state';
import { useServerAvailability, type ServerAvailability, type ServerAvailabilityOptions } from './state/serverAvailability';

/**
 * Shows the unified warning `StatusPill` whenever the target server is offline (patterns.md §5.4).
 * Returns `null` while online so headers and toolbars keep their normal layout.
 */
export function ServerOfflinePill({ serverId, objectId, transportOffline, onRetry, className }: ServerAvailabilityOptions & { className?: string }) {
  const availability = useServerAvailability({ serverId, objectId, transportOffline, onRetry });
  if (!availability.offline) return null;
  return <OfflineStatusPill label={availability.label} onRetry={availability.retry} className={className} />;
}

/**
 * Wraps a server-dependent action control: supplies `offline` and `reason` to the child and displays
 * the unified offline `Tip` on hover while disabled.
 */
export function ServerAction({ serverId, objectId, transportOffline, side = 'bottom', className, children }: ServerAvailabilityOptions & {
  side?: 'top' | 'bottom' | 'left' | 'right';
  className?: string;
  children: (availability: ServerAvailability) => ReactNode;
}) {
  const availability = useServerAvailability({ serverId, objectId, transportOffline });
  return (
    <OfflineActionTip offline={availability.offline} reason={availability.actionDisabledReason} side={side} className={className}>
      {children(availability)}
    </OfflineActionTip>
  );
}
