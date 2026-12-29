import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { LinkInfo } from '@contracts';
import { api } from '@/lib/api';
import { defaultStatsUi } from '@/lib/stats-query';
import { hostInfo } from '@/lib/platform';
import { errorMessage } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { pageAddressUrl, type AddressPage } from './state/page-url';

/** Open the owner's Web without forwarding an entry token. */
export async function openLinkedPage(target: string | LinkInfo, page?: AddressPage | 'member', memberId?: string) {
  const tab = window.open('about:blank', '_blank');
  if (tab) tab.opener = null;
  try {
    const link = typeof target === 'string' ? (await api.links()).links.find(item => item.serverId === target) : target;
    const relay = hostInfo().local && link?.localWebUrl;
    const base = relay || link?.webUrl;
    if (!base || !link) throw new Error();
    const url = new URL(base);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    if (page) {
      const relative = new URL(page === 'member' ? '/member' : pageAddressUrl({ page, stats: defaultStatsUi() }), url);
      url.pathname = url.pathname.replace(/\/$/, '') + relative.pathname;
      url.search = relative.search;
    }
    if (page === 'member') {
      url.searchParams.set('dialog', memberId ? 'settings' : 'create');
      if (memberId) url.searchParams.set('id', memberId);
    }
    // Never put a credential on the direct URL. An unavailable grant leaves normal sign-in intact.
    if (relay && url.hostname.endsWith('.localhost') && link.protocol?.features.includes('link-web-login-v1')) {
      const result = await api.linkWebLogin(link.serverId).catch(() => undefined);
      if (result?.code) url.hash = new URLSearchParams({ handoff: `link.${result.code}` }).toString();
    }
    if (tab?.closed) return;
    if (tab) tab.location.replace(url.href);
    else window.location.assign(url.href);
  } catch (error) {
    tab?.close();
    toast.error(errorMessage(error, i18n._(msg`无法打开互联服务器的网页`)));
  }
}
