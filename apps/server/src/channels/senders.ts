import { createHash } from 'node:crypto';
import { CHANNEL_READ_BUDGET, type ChannelMessageContext, type NativeStatus, type Run } from '../../../../packages/contracts/src/index.js';
import { lifecycleOf, executionOfLifecycle } from '../store/run-lifecycle.js';
import type { ChannelAddress, ChannelConnection, ChannelMessage, InboundMessage, TurnView } from './types.js';
import type { StoredConversation } from './bindings.js';

const label = (value?: string) => value?.replace(/\s+/g, ' ').trim().slice(0, 100) || undefined;

/** The same person in two groups gets two different labels. These references never grant access. */
function memberRef(address: ChannelAddress, userId: string): string {
  return createHash('sha256').update(JSON.stringify([address.account, address.chatId, userId])).digest('hex').slice(0, 12);
}

export function memberName(address: ChannelAddress, id: string, name?: string): string {
  return (name !== id ? label(name) : undefined) ?? `成员 ${memberRef(address, id).slice(0, 6)}`;
}

/** Optional IM reads must not hold up admission or card delivery. */
async function boundedRead<T>(read: () => Promise<T> | undefined): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const pending = read();
    if (!pending) return undefined;
    return await Promise.race([
      pending,
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), CHANNEL_READ_BUDGET.nameWaitMs); timer.unref?.(); }),
    ]);
  } catch { return undefined; }
  finally { clearTimeout(timer); }
}

async function lookup(read: () => Promise<string | undefined> | undefined): Promise<string | undefined> {
  return label(await boundedRead(read));
}

type Person = NonNullable<TurnView['inlineMentions']>[number];

/** History is scoped to the inbound turn, even if a later message changes the session anchor. */
export interface MentionHistory { threadId?: string; before: string; people: Person[] }

export function anchorKey(address: ChannelAddress, messageId: string): string {
  return JSON.stringify([address.account, address.chatId, messageId]);
}

function personRef(request: string, id: string): string {
  return createHash('sha256').update(JSON.stringify([request, id])).digest('hex').slice(0, 12);
}

/** Only expose participants of earlier, top-level messages read from this conversation. */
export function historyRef(history: MentionHistory, request: string, item: ChannelMessage, name: string): string | undefined {
  const { sender: { id, bot, self } } = item;
  if (!id || id === 'all' || bot || self || item.deleted || history.threadId !== item.threadId ||
      !(Date.parse(item.time) < Date.parse(history.before))) return;
  const known = history.people.find(person => person.id === id && person.name === name);
  if (known) return known.ref;
  if (history.people.length >= CHANNEL_READ_BUDGET.pageMax) return;
  const ref = personRef(request, id);
  history.people.push({ id, name, ref });
  return ref;
}

export function inlineMentions(message: ChannelMessageContext, history?: MentionHistory): Person[] {
  // A participant can have a fallback label in the original message and a resolved name later.
  // Accept either verified label, but never resolve a ref shared by two different accounts.
  const people = new Map<string, Person[]>();
  const add = (id?: string, name?: string, ref?: string) => {
    if (!id || id === 'all' || !name || name === id || !ref) return;
    const names = people.get(ref);
    if (!names) people.set(ref, [{ id, name, ref }]);
    else if (names[0]?.id !== id) people.set(ref, []);
    else if (!names.some(person => person.name === name)) names.push({ id, name, ref });
  };
  add(message.senderId, message.senderName, message.senderRef);
  add(message.initiatorId, message.initiatorName, message.initiatorRef);
  for (const person of message.mentions ?? []) add(person.id, person.name, person.ref);
  for (const person of history?.people ?? []) add(person.id, person.name, person.ref);
  return [...people.values()].flat();
}

export async function messageContext(
  message: InboundMessage, connection: ChannelConnection, conversation: StoredConversation | undefined,
  known: { chatName?: string; senderName?: string; request?: string },
): Promise<ChannelMessageContext> {
  const { address, sender, time, replyTo } = message;
  const { account, chatId, chatType } = address;
  const group = chatType === 'group';
  const [name, chatName] = await Promise.all([
    label(sender.name) ?? label(known.senderName) ?? lookup(() => connection.resolveSenderName?.(chatId, sender.id)),
    group ? label(address.chatName) ?? label(known.chatName) ?? (!conversation ? lookup(() => connection.resolveChatName?.(chatId)) : undefined) : undefined,
  ]);
  const senderName = memberName(address, sender.id, name);
  // A pre-upgrade topic has no reliable initiator. Never assign it to the next speaker.
  const initiator = conversation ? conversation.initiator : { id: sender.id, name: senderName };
  const ref = (id: string) => known.request ? personRef(known.request, id) : memberRef(address, id);
  const mentions = message.mentions?.filter(person => person.id && person.id !== 'all').map(person => ({
    id: person.id, name: memberName(address, person.id, person.name), ref: ref(person.id),
  }));
  return {
    account, chatId, chatType, senderId: sender.id, senderName, senderRef: ref(sender.id),
    ...(time && Number.isFinite(Date.parse(time)) ? { sentAt: new Date(time).toISOString() } : {}),
    ...(replyTo ? { replyTo } : {}), ...(chatName ? { chatName } : {}),
    ...(known.request ? { requestRef: known.request } : {}),
    ...(group && initiator ? { initiatorId: initiator.id, initiatorName: initiator.name, initiatorRef: ref(initiator.id) } : {}),
    ...(mentions?.length ? { mentions } : {}),
  };
}

/** Scope every reply and control to the account and chat that supplied the message. */
export function groupMessage(run: Run | undefined, address: ChannelAddress): ChannelMessageContext | undefined {
  const message = run?.native?.input.channelMessage;
  return address.chatType === 'group' && message?.chatType === 'group' && message.chatId === address.chatId && message.account === address.account ? message : undefined;
}

/** Queued inputs have no say in a live question, even if their anchors arrived last. */
export function currentMessageRun(runs: readonly Run[], status: NativeStatus): Run | undefined {
  const active = status.activeTurn;
  const live = runs.filter(run => {
    const life = lifecycleOf(run);
    return life?.role === 'message' && executionOfLifecycle(life)?.kind === 'running';
  });
  if (active?.ownerRunId) return live.find(run => run.id === active.ownerRunId);
  if (active) return live.find(run => run.native?.nativeTurnId === active.turnId && run.native.nativeSessionId === active.nativeSessionId);
  if (status.activeTurnId) return live.find(run => run.id === status.activeTurnId || run.native?.nativeTurnId === status.activeTurnId);
  return live.length === 1 ? live[0] : undefined;
}
