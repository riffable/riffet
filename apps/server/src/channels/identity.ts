import { randomUUID } from 'node:crypto';
import { CHANNEL_ACCESS_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { ChannelBindCandidate, ChannelBindCode, ChannelIdentity } from '../../../../packages/contracts/src/channels.js';
import { createPairingCode, redeemPairingCode } from '../pairing.js';
import type { ChannelBindings } from './bindings.js';
import type { InboundMessage } from './types.js';

/*
 * Who may drive this server through a channel: accounts bound via scan-to-create, a one-time code
 * generated in the signed-in Web settings, or confirming a private-chat sender before the bot has
 * any bound identity (docs/design/channels.md, 身份与安全). The code pool is scoped to the account,
 * so a device pairing code, or another app's code, never binds.
 */

const purpose = (account: string) => `channel:${account}`;
const PREVIEW_CHARS = 80;

export interface PendingBindCandidate {
  view: ChannelBindCandidate;
  message: InboundMessage;
  atMs: number;
}

export class ChannelIdentities {
  private readonly pending = new Map<string, PendingBindCandidate>();

  constructor(private readonly bindings: ChannelBindings) {}

  list(): ChannelIdentity[] { return this.bindings.identities(); }
  /** Whether `account` already has at least one bound owner. */
  hasAny(account: string): boolean { return this.bindings.identities().some(item => item.account === account); }
  /** Whether this platform user may use the bot of `account`. */
  isBound(account: string, userId: string): boolean { return this.bindings.identity(account, userId) !== undefined; }

  private sweep(): void {
    const now = Date.now();
    for (const [id, item] of this.pending) {
      if (now - item.atMs > CHANNEL_ACCESS_BUDGET.requestTtlMs) this.pending.delete(id);
    }
  }

  candidates(): ChannelBindCandidate[] {
    this.sweep();
    return [...this.pending.values()].map(item => item.view);
  }

  /**
   * Remembers a private-chat sender for an unbound bot so the signed-in user can confirm them
   * on the Web without copying a bind code. Same sender updates in place with the latest preview.
   */
  noteCandidate(m: InboundMessage): boolean {
    if (m.address.chatType !== 'p2p' || this.hasAny(m.account)) return false;
    this.sweep();
    const now = Date.now();
    const preview = m.text.trim().slice(0, PREVIEW_CHARS) || '[附件]';
    let existing: PendingBindCandidate | undefined;
    for (const item of this.pending.values()) {
      if (item.view.account === m.account && item.view.userId === m.sender.id) { existing = item; break; }
    }
    const id = existing?.view.id ?? randomUUID();
    if (existing) this.pending.delete(id);
    while (this.pending.size >= CHANNEL_ACCESS_BUDGET.requests) this.pending.delete(this.pending.keys().next().value!);
    const name = m.sender.name ?? existing?.view.name;
    const view: ChannelBindCandidate = {
      id,
      account: m.account,
      userId: m.sender.id,
      ...(name ? { name } : {}),
      preview,
      at: new Date(now).toISOString(),
    };
    this.pending.set(id, { view, message: m, atMs: now });
    return true;
  }

  takeCandidate(id: string): PendingBindCandidate | undefined {
    this.sweep();
    const item = this.pending.get(id);
    if (!item) return undefined;
    this.pending.delete(id);
    return item;
  }

  clearCandidates(account: string): void {
    for (const [id, item] of this.pending) if (item.view.account === account) this.pending.delete(id);
  }

  issueCode(account: string): ChannelBindCode {
    const issued = createPairingCode(undefined, purpose(account));
    return { code: issued.code, expiresAt: new Date(issued.expiresAt).toISOString() };
  }

  /** Spends the code and binds the sender; false when the code is wrong, expired or already used. */
  redeem(account: string, code: string, sender: { id: string; name?: string }): boolean {
    if (!redeemPairingCode(code, purpose(account))) return false;
    this.bindKnown(account, sender);
    return true;
  }

  /** Binds a user the platform or signed-in owner vouched for; no-op when already bound. */
  bindKnown(account: string, sender: { id: string; name?: string }): void {
    if (!this.isBound(account, sender.id)) this.bindings.setIdentity({ id: `id-${randomUUID().slice(0, 8)}`, account, userId: sender.id, ...(sender.name ? { name: sender.name } : {}), boundAt: new Date().toISOString() });
    this.clearCandidates(account);
  }

  remove(id: string): boolean { return this.bindings.removeIdentity(id); }
}
