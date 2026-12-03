import { randomUUID } from 'node:crypto';
import { CHANNEL_ACCESS_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { ChannelAccessRequest, ChannelChat } from '../../../../packages/contracts/src/channels.js';
import { REPLY } from './commands.js';
import { errorMessage, type ChannelSharedState, type RefEntry } from './shared.js';
import type { AccessRequestView, ActionReply, ChannelAddress, ChannelConnection, InboundAction, InboundMessage, SentRef } from './types.js';

/*
 * People who are not bound ask a bound identity before they may use a bot (`access: 'request'`,
 * docs/design/channels.md「承接与规则」). Requests live in memory for a day and hold the message that asked;
 * approving adds a grant and sends that message once.
 */

const PREVIEW_CHARS = 80;

interface Card { address: ChannelAddress; ref: string; sent?: SentRef }
interface Pending { view: ChannelAccessRequest; message: InboundMessage; cards: Card[]; atMs: number }

export class ChannelAccessRequests {
  private readonly pending = new Map<string, Pending>();
  /** `account\nuser\nchat` of whoever was asked for lately: not asked again until the day is over. */
  private readonly asked = new Map<string, number>();

  constructor(
    private readonly state: ChannelSharedState,
    /** Sends the held message once the person is allowed. */
    private readonly replay: (m: InboundMessage) => Promise<void>,
  ) {}

  /** Whether a grant lets this person into this chat of the bot. */
  granted(account: string, userId: string, chatKey: string): boolean {
    return this.state.bindings.grants().some(grant => grant.account === account && grant.userId === userId && (grant.scope === 'account' || grant.chatKey === chatKey));
  }

  list(): ChannelAccessRequest[] {
    this.sweep();
    return [...this.pending.values()].map(item => item.view);
  }

  forgetAccount(account: string): void {
    for (const [id, item] of this.pending) if (item.view.account === account) this.pending.delete(id);
    for (const key of this.asked.keys()) if (key.startsWith(`${account}\n`)) this.asked.delete(key);
  }

  /** The person's message needs a bound identity's yes; asking twice in a day stays silent. */
  async ask(m: InboundMessage, chat: ChannelChat, connection: ChannelConnection): Promise<void> {
    this.sweep();
    const key = `${m.account}\n${m.sender.id}\n${chat.key}`;
    if (this.asked.has(key)) return;
    const now = Date.now();
    this.asked.set(key, now);
    while (this.asked.size > CHANNEL_ACCESS_BUDGET.requests) this.asked.delete(this.asked.keys().next().value!);
    while (this.pending.size >= CHANNEL_ACCESS_BUDGET.requests) this.close(this.pending.keys().next().value!, 'expired');
    const preview = m.text.trim().slice(0, PREVIEW_CHARS) || '[附件]';
    const view: ChannelAccessRequest = {
      id: randomUUID(), account: m.account, userId: m.sender.id, ...(m.sender.name ? { name: m.sender.name } : {}),
      chatKey: chat.key, ...(chat.name ? { chatName: chat.name } : {}), chatType: chat.chatType, preview, at: new Date(now).toISOString(),
    };
    const item: Pending = { view, message: m, cards: [], atMs: now };
    this.pending.set(view.id, item);
    this.state.changed();
    await Promise.allSettled([this.notify(item, connection), this.state.reply(connection, m.address, m.anchor, REPLY.requestSent)]);
  }

  /** Sends the request to the private chat of each bound identity; without one it is only on the Web. */
  private async notify(item: Pending, connection: ChannelConnection): Promise<void> {
    const { account } = item.view;
    const cards = this.state.runtimes.get(account)?.provider?.capabilities.actions !== 'none';
    for (const identity of this.state.identities.list().filter(entry => entry.account === account)) {
      const chat = this.state.bindings.chats().find(entry => entry.account === account && entry.chatType === 'p2p' && entry.peerId === identity.userId);
      if (!chat) continue;
      const address: ChannelAddress = { account, chatId: chat.chatId, chatType: 'p2p' };
      const card: Card = { address, ref: this.state.addRef({ kind: 'access', account, requestId: item.view.id, at: Date.now() }) };
      if (cards) {
        try { card.sent = await connection.showPanel(address, this.cardView(item, card.ref)); item.cards.push(card); continue; }
        catch (error) { console.warn('[channels] access card failed', errorMessage(error)); }
      }
      this.state.refs.delete(card.ref);
      const who = item.view.name ?? item.view.userId;
      const where = item.view.chatType === 'group' ? `群「${item.view.chatName ?? item.view.chatKey}」里` : '私聊里';
      await this.state.reply(connection, address, undefined, `${who} 在${where}想使用这个机器人：${item.view.preview}。请在 Riffet 的机器人设置里批准。`);
    }
  }

  private cardView(item: Pending, ref: string, closed?: AccessRequestView['closed']): AccessRequestView {
    const { view } = item;
    return {
      kind: 'access-request', ref, requester: { id: view.userId, ...(view.name ? { name: view.name } : {}) },
      chat: { ...(view.chatName ? { name: view.chatName } : {}), chatType: view.chatType }, preview: view.preview,
      ...(closed ? { closed } : {}),
    };
  }

  private expired(item: Pending): boolean { return Date.now() - item.atMs > CHANNEL_ACCESS_BUDGET.requestTtlMs; }

  private sweep(): void {
    const now = Date.now();
    for (const [id, item] of this.pending) if (this.expired(item)) this.close(id, 'expired');
    for (const [key, at] of this.asked) if (now - at > CHANNEL_ACCESS_BUDGET.requestTtlMs) this.asked.delete(key);
  }

  /** Takes the request out and closes its cards, except the one just pressed (its redraw is the reply). */
  private close(id: string, outcome: 'approved' | 'denied' | 'expired', pressed?: string): Pending | undefined {
    const item = this.pending.get(id);
    if (!item) return undefined;
    this.pending.delete(id);
    const connection = this.state.connectionOf(item.view.account);
    const label = outcome === 'approved' ? '已批准' : outcome === 'denied' ? '已拒绝' : '已过期';
    for (const card of item.cards) {
      this.state.refs.delete(card.ref);
      if (card.ref === pressed || !card.sent || !connection) continue;
      void connection.updatePanel(card.sent, this.cardView(item, card.ref, { outcome, label })).catch(() => undefined);
    }
    return item;
  }

  /** The Web's decision or a card press: false when the request is gone (decided elsewhere or expired). */
  decide(id: string, decision: 'approve' | 'deny', scope: 'chat' | 'account', pressed?: string): boolean {
    const found = this.pending.get(id);
    if (found && this.expired(found)) { this.close(id, 'expired', pressed); return false; }
    const item = this.close(id, decision === 'approve' ? 'approved' : 'denied', pressed);
    if (!item) return false;
    const { view } = item;
    if (decision === 'approve') {
      this.state.bindings.addGrant({
        id: randomUUID(), account: view.account, userId: view.userId, ...(view.name ? { name: view.name } : {}),
        scope, ...(scope === 'chat' ? { chatKey: view.chatKey } : {}), grantedAt: new Date().toISOString(),
      });
    }
    this.state.changed();
    if (decision === 'approve') void this.replay(item.message).catch(error => console.warn('[channels] held message failed', errorMessage(error)));
    return true;
  }

  press(a: InboundAction, entry: Extract<RefEntry, { kind: 'access' }>): ActionReply {
    const item = this.pending.get(entry.requestId);
    if (!item) return { toast: { tone: 'info', text: '已在其他地方处理' } };
    if (this.expired(item)) { this.close(entry.requestId, 'expired', a.ref); return { toast: { tone: 'info', text: '已过期' }, redraw: this.cardView(item, a.ref, { outcome: 'expired', label: '已过期' }) }; }
    const decision = a.action === 'deny' ? 'deny' : a.action === 'approve-chat' || a.action === 'approve-account' ? 'approve' : undefined;
    if (!decision) return {};
    const outcome = decision === 'approve' ? 'approved' as const : 'denied' as const;
    const label = decision === 'approve' ? '已批准' : '已拒绝';
    this.decide(entry.requestId, decision, a.action === 'approve-account' ? 'account' : 'chat', a.ref);
    return { toast: { tone: 'success', text: label }, redraw: this.cardView(item, a.ref, { outcome, label }) };
  }
}
