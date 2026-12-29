import type {
  BrowserLinkApprove, BrowserLinkChallenge, BrowserLinkChallengeResult, BrowserLinkFinish, BrowserLinkStart,
  LinkAuditEntry, LinkInfo, LinkInviteRequest, LinkInviteResult, LinkJoinRequest, LinkSelfInfo, LinkUpdateRequest,
} from '@contracts';
import { json, request } from './transport';

export function linksApi(path: string) {
  const link = (serverId: string) => `${path}/${encodeURIComponent(serverId)}`;
  return {
    links: (signal?: AbortSignal) => request<{ links: LinkInfo[]; self?: LinkSelfInfo }>(path, { signal }),
    updateSelfLinkName: (name: string) => request<{ self: LinkSelfInfo }>(`${path}/self`, json('PATCH', { name })),
    createLinkInvite: (input: LinkInviteRequest) => request<LinkInviteResult>(`${path}/invites`, json('POST', input)),
    joinLink: (input: LinkJoinRequest) => request<{ link: LinkInfo }>(`${path}/join`, json('POST', input)),
    browserLinkStart: (input: BrowserLinkStart) => request<{ url: string }>(`${path}/browser/start`, json('POST', input)),
    browserLinkChallenge: (input: BrowserLinkChallenge) => request<BrowserLinkChallengeResult>(`${path}/browser/challenge`, json('POST', input)),
    browserLinkApprove: (input: BrowserLinkApprove) => request<{ url: string }>(`${path}/browser/approve`, json('POST', input)),
    browserLinkFinish: (input: BrowserLinkFinish) => request<{ link: LinkInfo }>(`${path}/browser/finish`, json('POST', input)),
    linkWebLogin: (serverId: string) => request<{ code?: string }>(`${link(serverId)}/web-login`, json('POST', {})),
    updateLink: (serverId: string, change: LinkUpdateRequest) => request<{ link: LinkInfo }>(link(serverId), json('PATCH', change)),
    /** Ends the link on both servers. */
    removeLink: (serverId: string) => request<{ removed: true }>(link(serverId), { method: 'DELETE' }),
    linkAudit: (serverId: string, signal?: AbortSignal) => request<{ entries: LinkAuditEntry[] }>(`${link(serverId)}/audit`, { signal }),
  };
}
