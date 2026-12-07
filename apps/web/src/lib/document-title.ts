import { useEffect, useSyncExternalStore } from 'react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { isRunningSession, type Session, type SessionState } from '@contracts';
import { setTabBadge, type TabBadge } from './app-icon';

export const APP_TITLE = 'Riffet';

/**
 * A conversation's tab shows its title alone: the tab icon already names the app, and a narrow tab
 * keeps the words that tell the tabs apart. Pages without a conversation keep the app name so they
 * stay findable in history. Running and unread live on the tab icon (`setTabBadge`); waiting is
 * also written out, since it is the one state that needs the reader.
 */
export function documentTitle({ title, state, page }: { title?: string; state?: SessionState; page?: string }): string {
  const name = title?.trim();
  if (name && state === 'waiting') return i18n._(msg`待确认 · ${name}`);
  if (name) return name;
  const pageName = page?.trim();
  return pageName ? `${pageName} · ${APP_TITLE}` : APP_TITLE;
}

export function tabBadge(state: SessionState | undefined, unreadElsewhere: boolean): TabBadge | undefined {
  if (state === 'waiting') return 'waiting';
  if (state && isRunningSession({ state })) return 'running';
  return unreadElsewhere ? 'unread' : undefined;
}

function subscribeVisibility(listener: () => void): () => void {
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}
const documentHidden = () => document.visibilityState === 'hidden';

/**
 * Title and tab icon for the open page. The sidebar's unread count marks the tab icon while the
 * tab is in the background and goes on the installed app's badge.
 */
export function useDocumentTitle(session: Session | undefined, unread: number, fallback?: string): void {
  const hidden = useSyncExternalStore(subscribeVisibility, documentHidden, () => false);
  const title = documentTitle({ title: session?.title, state: session?.state, page: fallback });
  const badge = tabBadge(session?.state, hidden && unread > 0);
  useEffect(() => { document.title = title; }, [title]);
  useEffect(() => { setTabBadge(badge); }, [badge]);
  useEffect(() => {
    if (!('setAppBadge' in navigator)) return;
    (unread > 0 ? navigator.setAppBadge(unread) : navigator.clearAppBadge()).catch(() => {});
  }, [unread]);
  useEffect(() => () => {
    document.title = APP_TITLE;
    setTabBadge(undefined);
    if ('clearAppBadge' in navigator) navigator.clearAppBadge().catch(() => {});
  }, []);
}
