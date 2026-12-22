import { MODEL_PICKER_BUDGET, type NativeBackendUsage } from '@contracts';
import { useLingui } from '@lingui/react/macro';
import { IconRefreshCw } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { formatNumber } from '@/lib/i18n/format';
import { localizedText, usePlugins } from '@/lib/plugins';
import type { UsageTarget } from '@/lib/usage-store';
import { useServerAvailability } from './state/serverAvailability';
import { useOptionalStores } from './state/stores';

interface SummaryItem { label: string; value: string }

export function AccountUsageSummaryRow({ items, openDetails }: { items: SummaryItem[]; openDetails?: () => void }) {
  const { t } = useLingui();
  const action = t`查看账号详情`;
  const figures = items.map(({ label, value }, index) => (
    <span key={index} className="flex min-w-0 flex-1 items-baseline justify-between gap-3 text-xs tabular-nums">
      <span className="min-w-0 truncate">{label}</span>
      <span className="min-w-0 truncate text-right font-medium text-fg-2">{value}</span>
    </span>
  ));
  if (!openDetails) return <div className="flex min-h-6 items-center gap-3 text-fg-3">{figures}</div>;
  // Extend the hover surface by the xs button inset so its text stays on the quota columns.
  return <div className="-mx-2 flex">
    <Button size="xs" variant="quiet" className="w-full min-w-0 justify-start gap-3 text-left font-normal no-hover:min-h-11"
      aria-label={[...items.map(({ label, value }) => `${label} ${value}`), action].join(' · ')} onClick={openDetails}>
      {items.length ? figures : action}
    </Button>
  </div>;
}

/** Uses the detail target issued by the same server that answered the usage request. */
export function useAccountUsageSummary(usage?: NativeBackendUsage, target?: UsageTarget, onOpen?: () => void) {
  const { t, i18n } = useLingui();
  const stores = useOptionalStores();
  const plugins = usePlugins();
  const { offline } = useServerAvailability({ serverId: target?.serverId });
  const summary = usage?.summary;
  if (!summary) return undefined;
  const details = summary.details;
  const local = target && !target.serverId;
  const installed = details && local && plugins?.some((plugin) =>
    plugin.id === details.pluginId && !plugin.rejected && plugin.enabled && !plugin.stopping && plugin.declared?.page);
  if (details && local && plugins && !installed) return undefined;

  const items: SummaryItem[] = [];
  const credits = usage.account?.windows.length && !usage.account.credits?.unit ? usage.account.credits : undefined;
  const summaryItems = Array.isArray(summary.items) ? summary.items.slice(0, MODEL_PICKER_BUDGET.summaryItems) : [];
  for (const item of summaryItems) {
    if (item?.kind === 'credits' && credits) {
      if (credits.unlimited) items.push({ label: 'Credits', value: t`不限额` });
      else if (credits.balance !== undefined) {
        const balance = formatNumber(credits.balance, credits.balance !== 0 && Math.abs(credits.balance) < 0.01
          ? { maximumSignificantDigits: 2 } : { maximumFractionDigits: 2 });
        items.push({ label: 'Credits', value: balance });
      }
    } else if (item?.kind === 'count' && Number.isSafeInteger(item.count) && item.count >= 0) {
      const label = localizedText(item.label, [i18n.locale]);
      if (label) items.push({ label, value: formatNumber(item.count) });
    }
  }
  // Linked workbenches have no direct peer URL in their server list. The linked usage request can
  // supply text, while this workbench's plugin management routes serve the entry server.
  const openDetails = details && installed && !offline && stores
    ? () => void stores.nav.navigate(() => {
      stores.nav.openPlugins(details.pluginId, '', 'page');
      stores.nav.setPluginSubpage({ kind: 'page', path: details.path });
    }, { history: 'push' }).then((opened) => { if (opened) onOpen?.(); })
    : undefined;
  return items.length || openDetails ? <AccountUsageSummaryRow items={items} openDetails={openDetails} /> : undefined;
}

export function UsageRefreshButton({ loading, refresh }: { loading?: boolean; refresh: () => void }) {
  const { t } = useLingui();
  const label = t`刷新额度`;
  return <Tip label={label}>
    <Button variant="ghost" size="icon-xs" className="no-hover:min-h-11 no-hover:min-w-11"
      aria-label={label} busy={loading} onClick={refresh}><IconRefreshCw /></Button>
  </Tip>;
}
