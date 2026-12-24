import type { Session, SessionOrigin } from '../../../packages/contracts/src/index.js';

const DISALLOWED_ASK_USER_ORIGINS: ReadonlySet<SessionOrigin['kind']> = new Set(['call', 'council', 'room', 'link']);
const PRIVATE_MEMBER_INTERACTIVE_ORIGINS: ReadonlySet<SessionOrigin['kind']> = new Set(['fork', 'handoff', 'attempt', 'template', 'channel']);

/**
 * A team member's conversation opened from a group chat or someone else's private chat (docs/design/channels.md):
 * it runs without the owner's profile and the member's memory, and its content is kept out of both.
 */
export function isPublicSession(session: Pick<Session, 'origin'> | undefined): boolean {
  return session?.origin?.kind === 'channel' && session.origin.channel?.audience === 'public';
}

/** A member conversation started by a linked server uses the guest launch and cannot inherit local workbench grants. */
export function isLinkedMemberSession(session: Pick<Session, 'origin' | 'agentMemberId'>): boolean {
  return session.origin?.kind === 'link' && Boolean(session.agentMemberId);
}

/**
 * Whether a conversation is an unarchived, owner-facing interactive session of a team member (excluding
 * background runs, agent calls, public chats, linked-server sessions, plugins, automations, schedules,
 * councils, rooms, discussions, flow editors, and unlisted sessions).
 */
export function isPrivateMemberInteractiveSession(
  session: Pick<Session, 'archivedAt' | 'state' | 'origin' | 'listed'> | undefined,
): boolean {
  if (!session || session.archivedAt || session.state === 'archived' || session.listed === false || isPublicSession(session)) return false;
  const origin = session.origin?.kind;
  return origin === undefined || PRIVATE_MEMBER_INTERACTIVE_ORIGINS.has(origin);
}

/**
 * Whether a conversation may place a question directly into the owner's personal inbox (`ask_user`).
 * Sub-calls (`agent_call`), council seats, shared rooms, linked sessions, and public chats work for
 * their caller or shared chat rather than pushing standalone inbox blockers to the owner.
 */
export function canSessionAskUser(session: Pick<Session, 'origin'> | undefined): boolean {
  if (!session || isPublicSession(session)) return false;
  const origin = session.origin?.kind;
  return !origin || !DISALLOWED_ASK_USER_ORIGINS.has(origin);
}

/**
 * Which shared chat a public conversation belongs to (`account:chatId`), '' for any other. A member keeps what it
 * notes in one shared chat to that chat, so its launch and its warm process are keyed by it.
 */
export function publicScopeOf(session: Pick<Session, 'origin'> | undefined): string {
  const channel = session?.origin?.channel;
  return isPublicSession(session) && channel ? `${channel.account}:${channel.chatId}` : '';
}
