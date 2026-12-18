import { PLUGIN_API_VERSION, type AccountUsageSnapshot, type Plugin } from '@riffet/plugin-api';
import type { AccountUsageSummary } from '@contracts';
import { codexAccountPage } from './page.js';

function summarize({ usage }: AccountUsageSnapshot): AccountUsageSummary['items'] {
  const items: AccountUsageSummary['items'] = [];
  const account = usage.account;
  const credits = account?.credits;
  // Credit-only accounts already have a balance row in the host.
  if (account?.windows.length && (credits?.unlimited || Number.isFinite(credits?.balance))) {
    items.push({ kind: 'credits' });
  }
  return items;
}

export const codexAccount: Plugin = {
  manifest: {
    id: 'riffet.codex-account', vendor: 'riffet', name: 'codex-account',
    apiVersion: PLUGIN_API_VERSION, defaultEnabled: true, version: '1.0.0',
    icon: { svg: 'assets/icon.svg' },
    title: { 'zh-Hans': 'Codex 账号', en: 'Codex Account' },
    description: { 'zh-Hans': '查看 Codex 套餐、额度、Credits 和重置卡。', en: 'View the Codex plan, quotas, Credits and reset cards.' },
    contributes: { page: { title: { 'zh-Hans': '额度', en: 'Usage' } } },
  },
  activate: host => ({ page: codexAccountPage(host), accountSummary: summarize }),
};
