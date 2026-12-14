import type { AccountActionResult, AccountUsageSnapshot, PluginHost, PluginManifest } from '@riffet/plugin-api';
import { MODEL_PICKER_BUDGET, type AccountUsageSummary, type NativeBackendId } from '@riffet/contracts';
import type { Entry } from './entry.js';
import { pagePath } from './page.js';

/** The application binds one built-in to one driver. A manifest alone grants no account access. */
export interface AccountUsageBinding {
  pluginId: PluginManifest['id'];
  backendId: NativeBackendId;
  reader: NonNullable<PluginHost['accountUsage']>;
  run?(profileId: string, ref: string, signal: AbortSignal): Promise<AccountActionResult>;
}

export function accountReader(binding: AccountUsageBinding | undefined, entry: Entry, signal: AbortSignal): PluginHost['accountUsage'] {
  if (!binding || entry.source !== 'builtin' || entry.plugin.manifest.id !== binding.pluginId) return;
  return {
    targets() { signal.throwIfAborted(); return binding.reader.targets(); },
    async read(id, options) {
      signal.throwIfAborted();
      const snapshot = await binding.reader.read(id, options);
      signal.throwIfAborted();
      return snapshot;
    },
  };
}

/** Project only bounded display values. The plugin cannot change the profile, destination or base usage. */
export function accountSummary(entry: Entry, profileId: string, snapshot: AccountUsageSnapshot): AccountUsageSummary | undefined {
  const active = entry.active?.contributions;
  if (entry.source !== 'builtin' || !active?.accountSummary || !active.page) return;
  const path = pagePath(profileId);
  if (!path) return;
  const items = active.accountSummary(structuredClone(snapshot));
  if (!Array.isArray(items) || items.length > MODEL_PICKER_BUDGET.summaryItems) return;
  const checked: AccountUsageSummary['items'] = [];
  for (const item of items) {
    if (item.kind === 'credits') {
      if (snapshot.usage.account?.credits) checked.push({ kind: 'credits' });
    } else if (item.kind === 'count' && Number.isSafeInteger(item.count) && item.count >= 0) {
      const label = Object.entries(item.label);
      if (!label.length || label.some(([locale, text]) => !locale || typeof text !== 'string' || !text.trim() || text.length > MODEL_PICKER_BUDGET.summaryLabelChars)) return;
      checked.push({ kind: 'count', label: Object.fromEntries(label), count: item.count });
    } else return;
  }
  return { items: checked, details: { pluginId: entry.plugin.manifest.id, path } };
}
