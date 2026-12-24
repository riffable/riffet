import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { api } from '@/lib/api';
import { defaultStatsUi } from '@/lib/stats-query';
import { hostInfo } from '@/lib/platform';
import { errorMessage } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { pageAddressUrl, type AddressPage } from './state/page-url';

/** Open the owner's Web without forwarding an entry token. */
export async function openLinkedPage(serverId: string, page: AddressPage | 'member', memberId?: string) {
  const tab = window.open('about:blank', '_blank');
  if (tab) tab.opener = null;
  try {
    const link = (await api.links()).links.find(item => item.serverId === serverId);
    const base = (hostInfo().local && link?.localWebUrl) || link?.webUrl;
    if (!base) throw new Error();
    const url = new URL(base);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    const relative = new URL(page === 'member' ? '/member' : pageAddressUrl({ page, stats: defaultStatsUi() }), url);
    url.pathname = url.pathname.replace(/\/$/, '') + relative.pathname;
    url.search = relative.search;
    if (page === 'member') {
      url.searchParams.set('dialog', memberId ? 'settings' : 'create');
      if (memberId) url.searchParams.set('id', memberId);
    }
    if (tab) tab.location.replace(url.href);
    else window.location.assign(url.href);
  } catch (error) {
    tab?.close();
    toast.error(errorMessage(error, i18n._(msg`无法打开互联服务器的网页`)));
  }
}
