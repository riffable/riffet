import type { BrowserLinkApprove, BrowserLinkChallenge, BrowserLinkChallengeResult, BrowserLinkFinish, BrowserLinkStart, LinkInfo } from '@contracts';
import { json, request } from './transport';

export function browserLinkApi(path: string) {
  return {
    browserLinkStart: (input: BrowserLinkStart) => request<{ url: string }>(`${path}/start`, json('POST', input)),
    browserLinkChallenge: (input: BrowserLinkChallenge) => request<BrowserLinkChallengeResult>(`${path}/challenge`, json('POST', input)),
    browserLinkApprove: (input: BrowserLinkApprove) => request<{ url: string }>(`${path}/approve`, json('POST', input)),
    browserLinkFinish: (input: BrowserLinkFinish) => request<{ link: LinkInfo }>(`${path}/finish`, json('POST', input)),
  };
}
