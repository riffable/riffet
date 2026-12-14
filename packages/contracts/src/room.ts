import type { NativeBackendId } from './agent-ids.js';
import type { AgentMention, Run } from './run.js';

/**
 * Multi-participant room turns hosted inside a normal conversation: leading `@Agent` / `@Member`
 * mentions address those participants directly instead of injecting `agent_call` on the main Agent.
 */
export type RoomParticipantRole = 'main' | 'guest';

export interface RoomParticipant {
  id: string;
  roomSessionId: string;
  seatSessionId: string;
  role: RoomParticipantRole;
  backendId: NativeBackendId;
  backendProfileId?: string;
  model?: string;
  memberId?: string;
  label: string;
  createdAt: string;
  updatedAt: string;
}

export type RoomTurnStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';

export interface RoomTurn {
  id: string;
  roomSessionId: string;
  /** Submission id (`commandId`) shared by all turns opened from one multi-recipient send. */
  messageId: string;
  participantId: string;
  seatSessionId: string;
  seatRunId: string;
  backendId: NativeBackendId;
  model?: string;
  memberId?: string;
  speakerLabel: string;
  /** Raw user text including leading `@` mentions. */
  userText: string;
  /** User text with leading addressee mentions stripped. */
  userPrompt: string;
  mentions: AgentMention[];
  afterMainRunId?: string;
  status: RoomTurnStatus;
  answerText?: string;
  /** Live streaming preview while `status` is `running` or `waiting`. */
  draftText?: string;
  changedFiles?: string[];
  error?: string;
  createdAt: string;
  completedAt?: string;
}

export interface RoomSnapshot {
  participants: RoomParticipant[];
  turns: RoomTurn[];
}

export interface RoomSendRequest {
  commandId: string;
  text: string;
  targets: AgentMention[];
  /** Non-leading `@` mentions kept as `agent_call` grants for the addressee(s). */
  agents?: AgentMention[];
  /** True when the leading mentions also addressed the conversation's main Agent. */
  includeMain?: boolean;
}

export interface RoomSendResponse {
  turns: RoomTurn[];
  mainRun?: Run;
}

export type RoomStreamEvent =
  | { type: 'snapshot'; snapshot: RoomSnapshot }
  | { type: 'turn'; turn: RoomTurn }
  | { type: 'participant'; participant: RoomParticipant };

export interface LeadingMentionInput {
  backendId: NativeBackendId;
  memberId?: string;
  label?: string;
}

export interface ParsedLeadingMentions<T extends LeadingMentionInput> {
  leading: T[];
  inline: T[];
  prompt: string;
}

const AFTER_MENTION_REJECT = /[A-Za-z0-9_.-]/;

function mentionKey(mention: Pick<LeadingMentionInput, 'backendId' | 'memberId'>): string {
  return mention.memberId ? `member:${mention.memberId}` : `backend:${mention.backendId}`;
}

/**
 * Splits a message's `@Agent` / `@Member` mentions into leading room addressees vs inline `agent_call`
 * references. Only consecutive mentions at the start of `text` (separated by whitespace or commas)
 * with a non-empty prompt after them become leading addressees.
 */
export function parseLeadingAgentMentions<T extends LeadingMentionInput>(
  text: string,
  mentions: readonly T[],
  resolveLabel: (mention: T) => string = mention => mention.label || mention.memberId || mention.backendId,
): ParsedLeadingMentions<T> {
  if (!mentions.length || !text.trim()) return { leading: [], inline: [...mentions], prompt: text };

  const candidates = mentions
    .map(mention => ({ mention, key: mentionKey(mention), label: resolveLabel(mention).trim() }))
    .filter(item => item.label.length > 0)
    .sort((a, b) => b.label.length - a.label.length);

  if (!candidates.length) return { leading: [], inline: [...mentions], prompt: text };

  const leading: T[] = [];
  const leadingKeys = new Set<string>();
  let cursor = 0;

  while (cursor < text.length) {
    let next = cursor;
    while (next < text.length && /\s/.test(text[next]!)) next += 1;
    if (leading.length > 0 && next < text.length && (text[next] === ',' || text[next] === '，' || text[next] === '、')) {
      next += 1;
      while (next < text.length && /\s/.test(text[next]!)) next += 1;
    }
    if (next >= text.length || text[next] !== '@') break;

    let matched: (typeof candidates)[number] | undefined;
    for (const candidate of candidates) {
      const token = `@${candidate.label}`;
      if (!text.startsWith(token, next)) continue;
      const after = text[next + token.length];
      const endsWithAsciiIdent = AFTER_MENTION_REJECT.test(candidate.label[candidate.label.length - 1]!);
      if (endsWithAsciiIdent && after !== undefined && AFTER_MENTION_REJECT.test(after)) continue;
      matched = candidate;
      break;
    }
    if (!matched) break;

    if (!leadingKeys.has(matched.key)) {
      leadingKeys.add(matched.key);
      leading.push(matched.mention);
    }
    cursor = next + 1 + matched.label.length;
  }

  if (!leading.length) return { leading: [], inline: [...mentions], prompt: text };

  let promptStart = cursor;
  while (promptStart < text.length && /[ \t]/.test(text[promptStart]!)) promptStart += 1;
  if (promptStart < text.length && (text[promptStart] === ':' || text[promptStart] === '：' || text[promptStart] === ',' || text[promptStart] === '，')) {
    promptStart += 1;
  }
  while (promptStart < text.length && /\s/.test(text[promptStart]!)) promptStart += 1;
  const prompt = text.slice(promptStart);
  if (!prompt.trim()) return { leading: [], inline: [...mentions], prompt: text };

  const inline = mentions.filter(mention => !leadingKeys.has(mentionKey(mention)));
  return { leading, inline, prompt };
}
