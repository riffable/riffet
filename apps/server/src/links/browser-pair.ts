import { randomBytes } from 'node:crypto';
import { LINK_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import { LINK_BROWSER_PAGES, type BrowserLinkApprove, type BrowserLinkAuthorization, type BrowserLinkChallenge, type BrowserLinkFinish, type BrowserLinkStart } from '../../../../packages/contracts/src/servers.js';
import { AppError } from '../errors.js';
import { linkVerificationCode, sameFingerprint } from './identity.js';
import { decodeInvite } from './invite.js';
import type { LinkService } from './service.js';
import { loopbackWebHost } from './socket.js';

interface Browser {
  origin: string;
  cookie: string;
  local: boolean;
}

interface PendingPair {
  browser: Browser;
  peerOrigin: string;
  inbound: boolean;
  expiresAt: number;
  peerFingerprint?: string;
}

function address(raw: unknown): URL {
  if (typeof raw === 'string') {
    try {
      const url = new URL(raw);
      if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
        && url.pathname === '/' && !url.search && !url.hash) return url;
    } catch { /* reported below */ }
  }
  throw new AppError('INVALID_LINK_URL', 'Enter a server address starting with http:// or https://', 400);
}

function loopbackReturn(raw: unknown): string {
  const url = address(raw);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new AppError('INVALID_LINK_URL', 'Browser authorization can only return to the local Riffet server', 400);
  }
  return url.origin;
}

function requireLocal(browser: Browser): void {
  if (!browser.local) throw new AppError('LOCAL_ACCESS_ONLY', 'Open the local Riffet server to start or finish browser authorization', 403);
}

function verificationFingerprint(value: unknown): string {
  if (typeof value === 'string' && /^(?:[0-9a-f]{2}:){31}[0-9a-f]{2}$/i.test(value)) return value.toUpperCase();
  throw new AppError('LINK_MISMATCH', 'The server fingerprint is invalid', 400);
}

function requireInbound(input: { inbound?: unknown }): boolean {
  if (typeof input.inbound !== 'boolean') throw new AppError('INVALID_INPUT', 'inbound must be true or false', 400);
  return input.inbound;
}

function browserPage(origin: string, path: string, parameters: Record<string, string>): string {
  const url = new URL(path, origin);
  url.hash = new URLSearchParams(parameters).toString();
  return url.href;
}

/** The browser carries the request between servers. Only the initiating server stores pending requests. */
export class BrowserLinkPairing {
  private readonly pending = new Map<string, PendingPair>();

  constructor(private readonly links: LinkService) {}

  start(browser: Browser, input: Partial<BrowserLinkStart>) {
    requireLocal(browser);
    const returnOrigin = loopbackReturn(browser.origin);
    const peerAddress = address(input.peerOrigin);
    const peerOrigin = peerAddress.origin;
    // Authorization trusts the page this address serves, so check before navigating to it.
    if (peerAddress.protocol === 'http:' && !loopbackWebHost(peerAddress.hostname)) {
      throw new AppError('LINK_INSECURE_TRANSPORT', 'Use HTTPS for a remote browser authorization page', 403);
    }
    if (peerOrigin === returnOrigin) throw new AppError('LINK_SELF', 'Choose a different server to link', 400);
    // Browsers share a host-only session cookie across ports on the same host.
    if (peerAddress.hostname === new URL(returnOrigin).hostname) {
      throw new AppError('INVALID_LINK_URL', 'Use a different hostname for the other server so each keeps its own browser login', 400);
    }
    const inbound = requireInbound(input);
    const state = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + LINK_BUDGET.inviteTtlMs;
    this.prune();
    while (this.pending.size >= LINK_BUDGET.pendingInvites) this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(state, { browser, peerOrigin, inbound, expiresAt });
    return { url: browserPage(peerOrigin, LINK_BROWSER_PAGES.authorize, {
      state, returnOrigin, sourceFingerprint: this.links.identity.fingerprint, sourceName: this.links.selfName(),
    }) };
  }

  challenge(browser: Browser, input: Partial<BrowserLinkChallenge>) {
    if (input.kind === 'compare') {
      const [, pair] = this.request(browser, input.state);
      const fingerprint = verificationFingerprint(input.peerFingerprint);
      if (pair.peerOrigin !== address(input.peerOrigin).origin
        || (pair.peerFingerprint && !sameFingerprint(pair.peerFingerprint, fingerprint))) {
        throw new AppError('LINK_MISMATCH', 'The server is different from the one selected for this request', 403);
      }
      pair.peerFingerprint = fingerprint;
      return { verificationCode: linkVerificationCode(this.links.identity.fingerprint, fingerprint) };
    }
    if (input.kind !== 'authorize') throw new AppError('INVALID_INPUT', 'Choose authorize or compare', 400);
    const { returnOrigin, state } = this.authorization(input);
    return { compareUrl: browserPage(returnOrigin, LINK_BROWSER_PAGES.compare, {
      state, peerOrigin: browser.origin, peerFingerprint: this.links.identity.fingerprint,
    }) };
  }

  approve(browser: Browser, input: Partial<BrowserLinkApprove>) {
    const { returnOrigin, sourceFingerprint, state } = this.authorization(input);
    const verificationCode = linkVerificationCode(this.links.identity.fingerprint, sourceFingerprint);
    const inbound = requireInbound(input);
    if (typeof input.verificationCode !== 'string' || input.verificationCode.replaceAll(' ', '') !== verificationCode.replaceAll(' ', '')) {
      throw new AppError('LINK_MISMATCH', 'The verification code does not match', 403);
    }
    const { link } = this.links.createInvite({ url: browser.origin, inbound, peerFingerprint: sourceFingerprint });
    return { url: browserPage(returnOrigin, LINK_BROWSER_PAGES.complete, { state, invite: link }) };
  }

  finish(browser: Browser, input: Partial<BrowserLinkFinish>) {
    const [state, pair] = this.request(browser, input.state);
    if (typeof input.invite !== 'string') throw new AppError('INVALID_LINK', 'A link invitation is required', 400);
    const invite = decodeInvite(input.invite);
    if (!sameFingerprint(pair.peerFingerprint, invite.fingerprint) || pair.peerOrigin !== invite.url) {
      throw new AppError('LINK_MISMATCH', 'This invitation is not from the server you verified', 403);
    }
    // Only one request may begin the join, even if several tabs submit the same callback.
    this.pending.delete(state);
    return this.links.join({ link: input.invite, inbound: pair.inbound });
  }

  private authorization(input: Partial<BrowserLinkAuthorization>) {
    const returnOrigin = loopbackReturn(input.returnOrigin);
    const sourceFingerprint = verificationFingerprint(input.sourceFingerprint);
    if (sameFingerprint(this.links.identity.fingerprint, sourceFingerprint)) throw new AppError('LINK_SELF', 'Choose a different server to link', 400);
    const state = this.state(input.state);
    return { returnOrigin, sourceFingerprint, state };
  }

  private request(browser: Browser, rawState: unknown): [string, PendingPair] {
    requireLocal(browser);
    this.prune();
    const state = this.state(rawState);
    const pair = this.pending.get(state);
    if (!pair || pair.browser.origin !== browser.origin || pair.browser.cookie !== browser.cookie) {
      throw new AppError('LINK_EXPIRED', 'Start a new browser authorization from your local Riffet settings', 410);
    }
    return [state, pair];
  }

  private state(raw: unknown): string {
    if (typeof raw === 'string' && /^[A-Za-z0-9_-]{43}$/.test(raw)) return raw;
    throw new AppError('INVALID_LINK', 'This browser authorization request is incomplete', 400);
  }

  private prune() {
    const now = Date.now();
    for (const [state, request] of this.pending) if (request.expiresAt <= now) this.pending.delete(state);
  }
}
