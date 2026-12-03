import type { Session } from '../../../packages/contracts/src/index.js';

/**
 * A team member's conversation opened from a group chat or someone else's private chat (docs/design/channels.md):
 * it runs without the owner's profile and the member's memory, and its content is kept out of both.
 */
export function isPublicSession(session: Pick<Session, 'origin'> | undefined): boolean {
  return session?.origin?.kind === 'channel' && session.origin.channel?.audience === 'public';
}

/**
 * Which shared chat a public conversation belongs to (`account:chatId`), '' for any other. A member keeps what it
 * notes in one shared chat to that chat, so its launch and its warm process are keyed by it.
 */
export function publicScopeOf(session: Pick<Session, 'origin'> | undefined): string {
  const channel = session?.origin?.channel;
  return isPublicSession(session) && channel ? `${channel.account}:${channel.chatId}` : '';
}
