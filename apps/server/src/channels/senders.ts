import { createHash } from 'node:crypto';
import { CHANNEL_READ_BUDGET, type ChannelMessageContext, type NativeStatus, type Run } from '../../../../packages/contracts/src/index.js';
import { lifecycleOf, executionOfLifecycle } from '../store/run-lifecycle.js';
import type { ChannelAddress, ChannelConnection, ChannelMessage, InboundMessage } from './types.js';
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

/** Both messages must still belong to this chat and thread. A later queued turn may own the current anchor. */
export async function earlierParticipant(
  connection: ChannelConnection | undefined, message: ChannelMessageContext, originId: string, earlierId: string,
): Promise<ChannelMessage['sender'] | undefined> {
  if (!connection?.readMessage || originId === earlierId) return;
  const pair = await boundedRead(() => Promise.all([
    connection.readMessage!(message.chatId, originId),
    connection.readMessage!(message.chatId, earlierId),
  ]));
  if (!pair) return;
  const [origin, earlier] = pair;
  if (origin.id !== originId || earlier.id !== earlierId || origin.deleted || origin.sender.id !== message.senderId || !origin.threadId || origin.threadId !== earlier.threadId ||
    earlier.sender.bot || earlier.sender.self || earlier.deleted || !(Date.parse(earlier.time) < Date.parse(origin.time))) return;
  return earlier.sender;
}

export async function messageContext(
  message: InboundMessage, connection: ChannelConnection, conversation: StoredConversation | undefined,
  known: { chatName?: string; senderName?: string },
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
  const mentions = message.mentions?.filter(person => person.id && person.id !== 'all').map(person => ({
    id: person.id, name: memberName(address, person.id, person.name), ref: memberRef(address, person.id),
  }));
  return {
    account, chatId, chatType, senderId: sender.id, senderName, senderRef: memberRef(address, sender.id),
    ...(time && Number.isFinite(Date.parse(time)) ? { sentAt: new Date(time).toISOString() } : {}),
    ...(replyTo ? { replyTo } : {}), ...(chatName ? { chatName } : {}),
    ...(group ? { requestRef: memberRef(address, 'message:' + message.messageId) } : {}),
    ...(group && initiator ? { initiatorId: initiator.id, initiatorName: initiator.name, initiatorRef: memberRef(address, initiator.id) } : {}),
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
