/*
 * Reading a chat back (docs/design/channels.md「读取聊天」): one message with its forwarded bundle
 * expanded, or a page of a chat or thread. What the platform returns is checked against the chat
 * the core asked about, so a caller can never read beyond the conversation it is bound to.
 *
 * Verified against the platform: a bundle's messages come flattened in one `GET /messages/{id}`,
 * linked by `upper_message_id`, and keep their original chat; they cannot be fetched one by one,
 * and their files download only through the outermost message's id. Cards come back in a
 * compatibility form unless `card_msg_content_type=user_card_content` asks for the card as sent.
 * A chat's top level shows a thread by its first message only; a thread is its own container.
 */
import { CHANNEL_READ_BUDGET } from '@contracts';
import type { ChannelMessage, ChannelReadFailure, ChannelReadPage, ChannelReadQuery, InboundAttachment } from '@riffet/plugin-api';
import { isDowngradedCard, record, renderBody, text, tidy, type RenderHooks } from './content.js';
import { FeishuApiError, type FeishuApi } from './openapi.js';

type Loose = Record<string, unknown>;

const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp', 'image/heic': 'heic', 'video/mp4': 'mp4' };
const CARD_QUERY = { card_msg_content_type: 'user_card_content' };
const API_PAGE_MAX = 50;
const MEMBER_PAGE = 100;
/** Member pages read per chat; members past them show by a short id. */
const MEMBER_PAGES = 10;

const PERMISSION_CODES = new Set([99991672, 99991679, 230027]);
/** Not in this chat, no such message or thread, or withdrawn. */
const ABSENT_CODES = new Set([230001, 230002, 230011, 230110, 231003]);

/** A platform failure as the `ChannelReadFailure` the core expects. */
export function readFailure(error: unknown): Error {
  if (error instanceof Error && 'readFailure' in error) return error;
  let failure: ChannelReadFailure = { reason: 'failed' };
  let message = error instanceof Error ? error.message : String(error);
  if (error instanceof FeishuApiError) {
    if (error.code !== undefined && PERMISSION_CODES.has(error.code)) {
      const scopes = /\[([a-z0-9:._,\s-]+)\]/i.exec(error.msg)?.[1]?.split(',').map(scope => scope.trim()).filter(Boolean);
      failure = { reason: 'permission', ...(scopes?.length ? { scopes } : {}) };
      message = scopes?.length ? `missing permission: ${scopes.join(' or ')}` : 'missing permission';
    } else if (error.code !== undefined && ABSENT_CODES.has(error.code)) {
      failure = { reason: 'absent' };
      message = 'not in this chat, or no longer exists';
    }
  }
  return Object.assign(new Error(message), { readFailure: failure });
}

const absent = (): Error => Object.assign(new Error('not in this chat, or no longer exists'), { readFailure: { reason: 'absent' } satisfies ChannelReadFailure });

// ── Names ──

/** Display names by open_id: learned from mentions, then the chat's member list. */
export function createNames(api: FeishuApi) {
  const people = new Map<string, string>();
  const membersAt = new Map<string, number>();
  let membersDenied = false;

  const learn = (id: string | undefined, name: string | undefined): void => {
    if (!id || !name || !id.startsWith('ou_')) return;
    people.delete(id);
    people.set(id, name);
    if (people.size > CHANNEL_READ_BUDGET.names) people.delete(people.keys().next().value!);
  };

  async function loadMembers(chatId: string): Promise<void> {
    const at = membersAt.get(chatId);
    if (membersDenied || (at && Date.now() - at < CHANNEL_READ_BUDGET.memberListTtlMs)) return;
    membersAt.set(chatId, Date.now());
    if (membersAt.size > CHANNEL_READ_BUDGET.names) membersAt.delete(membersAt.keys().next().value!);
    let token: string | undefined;
    for (let page = 0; page < MEMBER_PAGES; page += 1) {
      const data = await api.call('GET', `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members`, {
        query: { member_id_type: 'open_id', page_size: String(MEMBER_PAGE), ...(token ? { page_token: token } : {}) }, label: 'chat-members',
      });
      for (const member of Array.isArray(data.items) ? data.items.map(record) : []) learn(text(member.member_id), text(member.name));
      token = data.has_more === true ? text(data.page_token) : undefined;
      if (!token) return;
    }
  }

  /** A permission the tenant has not granted is not asked again until the process restarts. */
  const denied = (error: unknown): boolean => error instanceof FeishuApiError && error.code !== undefined && PERMISSION_CODES.has(error.code);

  return {
    learn,
    get: (id: string): string | undefined => people.get(id),
    /** Best effort: names it cannot find stay unknown. */
    async resolve(chatId: string, ids: Iterable<string>): Promise<void> {
      const missing = () => [...new Set(ids)].filter(id => id.startsWith('ou_') && !people.has(id));
      if (!missing().length) return;
      await loadMembers(chatId).catch(error => { if (denied(error)) membersDenied = true; });
    },
  };
}

export type Names = ReturnType<typeof createNames>;

// ── Messages ──

export interface ReaderDeps {
  api: FeishuApi;
  names: Names;
  botOpenId: string;
  appId: string;
  botName?: string;
}

interface Draft {
  message: ChannelMessage;
  /** People to name once the whole read is in; `undefined` when the name stayed unknown. */
  people: Array<{ id: string; apply: (name: string | undefined) => void }>;
}

/** One API message item, its body rendered; `owner` is the message id its files download through. */
function draft(item: Loose, deps: ReaderDeps, owner: string): Draft {
  const id = text(item.message_id) ?? '';
  const type = text(item.msg_type) ?? '';
  const sender = record(item.sender);
  const senderId = text(sender.id) ?? '';
  const self = senderId === deps.botOpenId || senderId === deps.appId;
  const people: Draft['people'] = [];
  const mentions = Array.isArray(item.mentions) ? item.mentions.map(record) : [];
  for (const mention of mentions) deps.names.learn(text(mention.id), text(mention.name));

  const attachments: InboundAttachment[] = [];
  // Placeholders stand for names resolved after the read; `\u0000` cannot occur in message text.
  const placeholders: string[] = [];
  const hooks: RenderHooks = {
    mention(key, fallback) {
      const mention = mentions.find(candidate => candidate.key === key || candidate.id === key);
      const openId = text(mention?.id) ?? (key.startsWith('ou_') ? key : undefined);
      if (openId === deps.botOpenId) return `@${deps.botName ?? text(mention?.name) ?? '机器人'}`;
      const known = text(mention?.name) ?? fallback ?? (openId ? deps.names.get(openId) : undefined);
      if (known || !openId) return `@${known ?? key}`;
      placeholders.push(openId);
      return `\u0000${placeholders.length - 1}\u0000`;
    },
    attach(kind, key, name) { attachments.push(downloadable(deps.api.downloadResource, owner, kind, key, name)); },
  };

  const deleted = item.deleted === true;
  let content: Loose = {};
  try { content = record(JSON.parse(text(record(item.body).content) ?? '{}')); } catch { /* an unreadable body is marked below */ }
  const nested = type === 'merge_forward' || (type === 'interactive' && isDowngradedCard(content));
  const body = deleted ? '[已撤回]' : type === 'merge_forward' ? '[聊天记录]' : nested ? '[卡片]' : renderBody(type, content, hooks) ?? `[${type || '消息'}]`;

  const time = Number(text(item.create_time));
  const message: ChannelMessage = {
    id,
    time: new Date(Number.isFinite(time) ? time : 0).toISOString(),
    sender: {
      id: senderId,
      ...(sender.sender_type !== 'user' ? { bot: true } : {}),
      ...(sender.sender_type === 'system' || type === 'system' ? { name: '系统' } : {}),
      ...(self ? { self: true, ...(deps.botName ? { name: deps.botName } : {}) } : {}),
    },
    markdown: tidy(body),
    attachments,
    ...(nested ? { nested: true } : {}),
    ...(text(item.parent_id) ? { replyTo: text(item.parent_id) } : {}),
    ...(text(item.thread_id) ? { threadId: text(item.thread_id) } : {}),
    ...(deleted ? { deleted: true } : {}),
  };
  if (placeholders.length) {
    people.push(...placeholders.map((openId, index) => ({
      id: openId,
      // A function replacer: a name may hold `$&` and the like.
      apply: (name: string | undefined) => { message.markdown = message.markdown.replace(`\u0000${index}\u0000`, () => `@${name ?? `成员${openId.slice(-4)}`}`); },
    })));
  }
  if (!self && senderId.startsWith('ou_')) people.push({ id: senderId, apply: name => { if (name) message.sender.name = name; } });
  return { message, people };
}

type Download = (messageId: string, key: string, kind: 'image' | 'file') => Promise<{ data: Buffer; mimeType: string }>;

/** A platform file handle; `owner` is the message id the file downloads through. */
export function downloadable(download: Download, owner: string, kind: 'image' | 'file', key: string, name?: string): InboundAttachment {
  return {
    kind,
    ...(name ? { name } : {}),
    async download() {
      const { data, mimeType } = await download(owner, key, kind);
      return { data, mimeType, name: name ?? `${kind}-${key.slice(-8)}${EXTENSIONS[mimeType] ? `.${EXTENSIONS[mimeType]}` : ''}` };
    },
  };
}

/** Fills resolved names in; an unresolved mention keeps a short id so it still reads as a person. */
async function name(deps: ReaderDeps, chatId: string, drafts: Draft[]): Promise<void> {
  const people = drafts.flatMap(item => item.people);
  if (!people.length) return;
  await deps.names.resolve(chatId, people.map(person => person.id));
  for (const person of people) person.apply(deps.names.get(person.id));
}

/** The bundle under `root`, rebuilt from the flattened list by `upper_message_id`, within the read limits. */
function bundle(root: Draft, items: Loose[], deps: ReaderDeps, owner: string, drafts: Draft[]): void {
  const byParent = new Map<string, Loose[]>();
  for (const item of items) {
    const parent = text(item.upper_message_id);
    if (parent) byParent.set(parent, [...(byParent.get(parent) ?? []), item]);
  }
  let kept = 0;
  const walk = (node: Draft, depth: number): void => {
    const children = byParent.get(node.message.id) ?? [];
    if (!children.length) return;
    if (depth >= CHANNEL_READ_BUDGET.forwardDepth) { node.message.omitted = children.length; return; }
    const out: ChannelMessage[] = [];
    for (const item of children) {
      if (kept >= CHANNEL_READ_BUDGET.forwardMessages) break;
      kept += 1;
      const child = draft(item, deps, owner);
      // Its thread and quote are in the chat it was forwarded from, out of reach from here.
      delete child.message.threadId;
      delete child.message.replyTo;
      drafts.push(child);
      if (child.message.nested && text(item.msg_type) === 'merge_forward') {
        walk(child, depth + 1);
        // A nested bundle whose messages are all here is no longer pending.
        if (child.message.children || child.message.omitted) delete child.message.nested;
      }
      out.push(child.message);
    }
    node.message.children = out;
    if (out.length < children.length) node.message.omitted = children.length - out.length;
  };
  walk(root, 0);
  if (root.message.children || root.message.omitted) delete root.message.nested;
}

export function createReader(deps: ReaderDeps) {
  const inChat = (item: Loose | undefined, chatId: string): item is Loose => Boolean(item) && text(item!.chat_id) === chatId;

  return {
    async readMessage(chatId: string, messageId: string): Promise<ChannelMessage> {
      let data: Loose;
      try {
        data = await deps.api.call('GET', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, { query: { ...CARD_QUERY, user_id_type: 'open_id' }, label: 'read-message' });
      } catch (error) { throw readFailure(error); }
      const items = Array.isArray(data.items) ? data.items.map(record) : [];
      const top = items.find(item => item.message_id === messageId) ?? items[0];
      // The bundle's messages keep their original chat; only the message asked for has to be in this one.
      if (!inChat(top, chatId)) throw absent();
      const root = draft(top, deps, messageId);
      const drafts = [root];
      if (text(top.msg_type) === 'merge_forward') bundle(root, items, deps, messageId, drafts);
      await name(deps, chatId, drafts);
      return root.message;
    },

    async readMessages(chatId: string, query: ChannelReadQuery): Promise<ChannelReadPage> {
      const seconds = (iso: string | undefined): string | undefined => {
        const ms = iso ? Date.parse(iso) : NaN;
        return Number.isFinite(ms) ? String(Math.floor(ms / 1000)) : undefined;
      };
      let data: Loose;
      try {
        data = await deps.api.call('GET', '/open-apis/im/v1/messages', {
          query: {
            container_id_type: query.threadId ? 'thread' : 'chat',
            container_id: query.threadId ?? chatId,
            sort_type: 'ByCreateTimeDesc',
            user_id_type: 'open_id',
            page_size: String(Math.max(1, Math.min(query.limit, API_PAGE_MAX))),
            ...(query.cursor ? { page_token: query.cursor } : {}),
            // The platform ignores time bounds for a thread.
            ...(!query.threadId ? { start_time: seconds(query.since), end_time: seconds(query.until) } : {}),
            ...CARD_QUERY,
          },
          label: 'read-messages',
        });
      } catch (error) { throw readFailure(error); }
      const items = Array.isArray(data.items) ? data.items.map(record) : [];
      // A thread id (or a cursor) names no chat; every message must belong to this one.
      if (items.some(item => !inChat(item, chatId))) throw absent();
      const drafts = items.map(item => draft(item, deps, text(item.message_id) ?? ''));
      await name(deps, chatId, drafts);
      const cursor = data.has_more === true ? text(data.page_token) : undefined;
      return { messages: drafts.map(item => item.message), ...(cursor ? { cursor } : {}) };
    },
  };
}
