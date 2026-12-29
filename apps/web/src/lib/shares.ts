import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { SessionShare, ShareCapability, ShareAppearanceRequest, ShareStatus, ShareDraft, ShareDraftEvent, ShareDraftProgress, ShareSelection, ShareTurnCatalog } from '@contracts';
import { request, requestResponse, sessionShareUrl, shareCapabilityUrl, shareReaderUrl, shareRecordUrl, sharesListUrl } from './api';
import { HttpError } from './errors';
import { serverPath } from './server-routing';

const post = (body?: unknown): RequestInit => ({ method: 'POST', ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

const prepareDraft = (route: 'draft' | 'print', path: (url: string) => string) => async (sessionId: string, onProgress?: (progress: ShareDraftProgress) => void, signal?: AbortSignal, selection?: ShareSelection, appearance?: ShareAppearanceRequest, author?: boolean, publisher?: string): Promise<ShareDraft> => {
  const response = await requestResponse(path(`${sessionShareUrl(sessionId)}/${route}`), { ...post({ ...(selection ? { selection } : {}), ...(appearance ? { appearance } : {}), ...(author ? { author } : {}), ...(publisher ? { publisher } : {}) }), headers: { Accept: 'application/x-ndjson' }, signal });
  if (!(response.headers.get('content-type') ?? '').includes('application/x-ndjson')) return response.json() as Promise<ShareDraft>;
  if (!response.body) throw new Error(i18n._(msg`预览连接已中断，请重试`));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let draft: ShareDraft | undefined;
  const receive = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as ShareDraftEvent;
    if (event.type === 'progress') onProgress?.(event.progress);
    else if (event.type === 'ready') draft = event.draft;
    else if (event.type === 'error') throw new HttpError(500, event.message, event.messageRef?.code, undefined, event.messageRef?.params);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        receive(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
      if (done) { receive(buffer); break; }
    }
    if (!draft) throw new Error(i18n._(msg`预览连接已中断，请重试`));
    return draft;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
};

/** Retain the source server for the lifetime of the UI that read the share, including while it is offline. */
export function sharesFor(serverId: string | undefined) {
  const path = (url: string) => serverPath(url, serverId);
  return {
    /** Of `publisher` when it is enabled, else of the one new shares use. */
    capability: (fresh = false, signal?: AbortSignal, publisher?: string) =>
      request<ShareCapability>(path(shareCapabilityUrl(fresh, publisher)), { signal }),
    status: (sessionId: string, fresh = false, signal?: AbortSignal, publisher?: string) => {
      const query = new URLSearchParams();
      if (fresh) query.set('fresh', 'true');
      if (publisher) query.set('publisher', publisher);
      return request<ShareStatus>(path(`${sessionShareUrl(sessionId)}/status${query.size ? `?${query}` : ''}`), { signal });
    },
    list: () => request<SessionShare[]>(path(sharesListUrl())),
    get: (sessionId: string, signal?: AbortSignal) => request<SessionShare | null>(path(sessionShareUrl(sessionId)), { signal }),
    turns: (sessionId: string, signal?: AbortSignal) => request<ShareTurnCatalog>(path(`${sessionShareUrl(sessionId)}/turns`), { signal }),
    draft: prepareDraft('draft', path),
    /** A print preview independent of a configured publisher or publishing account. */
    printDraft: prepareDraft('print', path),
    publish: (sessionId: string, draftId: string, expiryDays: number, publisher?: string) => request<SessionShare>(path(sessionShareUrl(sessionId)), post({ draftId, expiryDays, ...(publisher ? { publisher } : {}) })),
    remove: (id: string) => request<SessionShare>(path(shareRecordUrl(id)), { method: 'DELETE' }),
    reconcile: (id: string) => request<SessionShare>(path(`${shareRecordUrl(id)}/reconcile`), post()),
    retry: (id: string) => request<SessionShare>(path(`${shareRecordUrl(id)}/retry`), post()),
    reader: serverId ? (draft: ShareDraft, signal: AbortSignal) => linkedReader(serverId, draft, signal) : undefined,
  };
}

/** Settings and the plugin publisher page list the entry server's shares. */
export const shares = sharesFor(undefined);

export interface ShareReader { preview: string; print: string }

async function linkedReader(serverId: string, draft: ShareDraft, signal: AbortSignal): Promise<ShareReader> {
  const reader = shareReaderUrl();
  const preview = `${shareRecordUrl('drafts')}/${encodeURIComponent(draft.id)}/files/index.html`;
  const fail = () => new Error(i18n._(msg`无法加载预览`));
  if (!/^[a-f0-9]{32}$/.test(draft.id) || draft.previewUrl !== preview) throw fail();
  const origin = window.location.origin;
  const target = new URL(serverPath(preview, serverId), origin);
  const readDocument = async (url: string) => {
    const response = await requestResponse(url, { signal, redirect: 'error' });
    return response.text();
  };
  const [localDocument, linkedDocument] = await Promise.all([readDocument(reader), readDocument(target.pathname)]);
  // Template contents are inert. Only two attributes are read from the linked document.
  const peer = document.createElement('template');
  peer.innerHTML = linkedDocument;
  const data = peer.content.querySelector<HTMLMetaElement>('meta[name="riffet-share-data"]')?.content;
  if (!data || !/^\.\/data\/session-[a-f0-9]{64}\.json$/.test(data)) throw fail();
  const appearance = peer.content.querySelector<HTMLMetaElement>('meta[name="riffet-share-appearance"]')?.content;
  const page = new DOMParser().parseFromString(localDocument, 'text/html');
  const policy = page.head.querySelector('meta[http-equiv="Content-Security-Policy" i]');
  if (!policy) throw fail();
  // Pass the peer's data as text to our own reader. Resolve its JS, CSS and icons on this server.
  const own = new URL(reader, origin);
  for (const script of page.querySelectorAll('script[src]')) script.setAttribute('src', new URL(script.getAttribute('src')!, own).href);
  for (const link of page.querySelectorAll('link[href]')) link.setAttribute('href', new URL(link.getAttribute('href')!, own).href);
  const base = page.createElement('base');
  base.href = target.href;
  policy.after(base);
  const metadata = (name: string, content: string) => {
    const entry = page.querySelector<HTMLMetaElement>(`meta[name="${name}"]`) ?? page.createElement('meta');
    entry.name = name;
    entry.content = content;
    page.head.append(entry);
  };
  metadata('riffet-share-data', data);
  metadata('riffet-share-preview', 'true');
  metadata('riffet-share-linked-preview', 'true');
  if (appearance) metadata('riffet-share-appearance', appearance);
  const previewHtml = `<!doctype html>${page.documentElement.outerHTML}`;
  metadata('riffet-share-print', 'true');
  return { preview: previewHtml, print: `<!doctype html>${page.documentElement.outerHTML}` };
}

/** The publisher's own message when it gave one: only it knows which tool or account it needs. */
export function shareCapabilityMessage(capability: ShareCapability): string {
  if (capability.message) return capability.message;
  switch (capability.reason) {
    case 'missing_cli': return i18n._(msg`未安装发布所需的命令行工具`);
    case 'unsupported_cli': return i18n._(msg`请更新发布所需的命令行工具`);
    case 'login_required': return i18n._(msg`请先登录发布账号`);
    case 'permission_denied': return i18n._(msg`当前账号没有发布权限`);
    default: return i18n._(msg`分享服务暂不可用`);
  }
}

/** Why `share` cannot be checked or cancelled: another integration than the active publisher made it. With no publisher at all, the capability says so. */
export function shareManagedElsewhere(share: SessionShare, capability?: ShareCapability): string | undefined {
  return capability?.publisher && share.publisher && share.publisher !== capability.publisher.id ? i18n._(msg`发布此分享的插件未启用`) : undefined;
}
