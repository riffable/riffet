/*
 * The Feishu / Lark provider: a long connection in, cards and a native process message out.
 * Platform details stay in this directory; the channel core only sees `ImChannelProvider` (`contributes.imChannels`).
 */
import type {
  ChannelAccount, ChannelAddress, ChannelConnection, ChannelContext, ImChannelProvider, InteractionView, ProjectPickerView, ReplyAnchor, SentRef,
} from '@riffet/plugin-api';
import { interactionCard, noticeCard, panelCard, projectPickerCard } from './cards.js';
import { openSocket } from './connection.js';
import { text } from './content.js';
import { isOpenId, mentionIds } from './mentions.js';
import { onboarding } from './onboarding.js';
import { createFeishuApi, FeishuApiError, feishuDomain, type FeishuApi } from './openapi.js';
import { createNames, createReader } from './read.js';
import { closeOrphanedSurface, deliverCard, openTurnSurface, replyTarget, resumeTurnSurface, type SurfaceDeps } from './surface.js';

const REACTION_RECEIVED = 'Typing';
const REACTION_QUEUED = 'OneSecond';
const REACTION_DONE = 'DONE';
/** Tried in order; the first the platform accepts is used. */
const REACTION_FAILED = ['CrossMark', 'ERROR'];
const REACTION_MEMORY = 500;

type ReactionState = 'received' | 'queued' | 'done' | 'failed';

/** The reactions this process put on user messages, so the next state can replace them. */
export function createReactions(api: FeishuApi) {
  const placed = new Map<string, { id: string; state: ReactionState }>();
  // perf-rules: allow per-message in-flight reaction chains, removed in finally once settled
  const chains = new Map<string, Promise<void>>();
  const remember = (messageId: string, id: string, state: ReactionState): void => {
    placed.delete(messageId);
    if (id) placed.set(messageId, { id, state });
    if (placed.size > REACTION_MEMORY) placed.delete(placed.keys().next().value!);
  };

  async function clear(messageId: string, fallbackTypes: readonly string[]): Promise<void> {
    const known = placed.get(messageId);
    if (known) {
      placed.delete(messageId);
      await api.removeReaction(messageId, known.id);
      return;
    }
    // After a restart the id is gone: look the app's own pending markers up instead.
    for (const type of fallbackTypes) {
      const data = await api.call('GET', `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`, { query: { reaction_type: type, page_size: '20' }, label: 'list-reactions' });
      for (const item of Array.isArray(data.items) ? data.items as Array<Record<string, unknown>> : []) {
        const operator = item.operator as { operator_type?: string } | undefined;
        if (operator?.operator_type === 'app' && typeof item.reaction_id === 'string') await api.removeReaction(messageId, item.reaction_id);
      }
    }
  }

  async function add(messageId: string, state: ReactionState, emoji: string[]): Promise<void> {
    for (const type of emoji) {
      try {
        remember(messageId, await api.addReaction(messageId, type), state);
        return;
      } catch (error) {
        if (!(error instanceof FeishuApiError) || error.isRateLimit()) throw error;
      }
    }
  }

  async function apply(messageId: string, state: ReactionState): Promise<void> {
    const known = placed.get(messageId);
    if (known?.state === state) return;
    if (state === 'done' || state === 'failed') await clear(messageId, [REACTION_RECEIVED, REACTION_QUEUED]).catch(() => undefined);
    else if (known) await clear(messageId, []).catch(() => undefined);
    const emoji = state === 'queued' ? [REACTION_QUEUED, REACTION_RECEIVED]
      : state === 'received' ? [REACTION_RECEIVED]
      : state === 'done' ? [REACTION_DONE]
      : REACTION_FAILED;
    await add(messageId, state, emoji);
  }

  return {
    set(messageId: string, state: ReactionState): Promise<void> {
      const prev = chains.get(messageId) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(() => apply(messageId, state));
      const tracked = next.finally(() => { if (chains.get(messageId) === tracked) chains.delete(messageId); });
      chains.set(messageId, tracked);
      return next;
    },
  };
}

async function connect(account: ChannelAccount, ctx: ChannelContext): Promise<ChannelConnection> {
  ctx.status({ state: 'connecting' });
  const api = createFeishuApi({ appId: account.config.appId ?? '', appSecret: account.secrets.appSecret ?? '', domain: feishuDomain(account.config.domain) });
  const fail = (error: unknown): never => {
    ctx.status({ state: 'error', error: error instanceof Error ? error.message : String(error) });
    throw error;
  };

  // The bot's own open_id is what tells a mention of the bot from any other.
  const bot = await api.botInfo().catch(fail);
  const names = createNames(api);
  const socket = await openSocket({ account, api, botOpenId: bot.openId, names, ctx }).catch(fail);
  ctx.log.info('feishu connected', { bot: bot.name });

  const surfaces: SurfaceDeps = { api, log: ctx.log, botOpenId: bot.openId };
  const reactions = createReactions(api);
  const reader = createReader({ api, names, botOpenId: bot.openId, appId: api.appId, ...(bot.name ? { botName: bot.name } : {}) });
  let closed = false;

  const send = async (address: ChannelAddress, card: Record<string, unknown>, anchor?: ReplyAnchor): Promise<SentRef> => ({
    messageId: await deliverCard(api, address.chatId, replyTarget(address, anchor), card),
  });

  const connection: ChannelConnection = {
    botName: bot.name,
    ...(bot.avatarUrl ? { avatarUrl: bot.avatarUrl } : {}),
    openTurn: (address, view, anchor) => openTurnSurface(surfaces, address, view, anchor),
    async resumeTurn(address, state) {
      const surface = await resumeTurnSurface(surfaces, address, state);
      if (!surface) await closeOrphanedSurface(surfaces, state);
      return surface;
    },
    showInteraction: (address, view: InteractionView, anchor) => send(address, interactionCard(view, mentionIds(view.mentionUserIds, bot.openId)), anchor),
    async updateInteraction(sent, view) {
      try { await api.patchCard(sent.messageId, interactionCard(view)); } catch (error) { ctx.log.warn('feishu interaction update failed', { error: String(error) }); }
    },
    showProjectPicker: (address, view: ProjectPickerView, anchor) => send(address, projectPickerCard(view), anchor),
    showPanel: (address, view, anchor) => send(address, panelCard(view), anchor),
    async updatePanel(sent, view) {
      try { await api.patchCard(sent.messageId, panelCard(view)); } catch (error) { ctx.log.warn('feishu panel update failed', { error: String(error) }); }
    },
    send: (address, markdown, anchor) => send(address, noticeCard(markdown), anchor),
    async acknowledge(anchor, state) {
      try { await reactions.set(anchor.messageId, state); } catch { /* a missing reaction is not worth a failure */ }
    },
    readMessage: (chatId, messageId) => reader.readMessage(chatId, messageId),
    readMessages: (chatId, query) => reader.readMessages(chatId, query),
    async resolveSenderName(chatId, userId) {
      if (!isOpenId(userId)) return undefined;
      await names.resolve(chatId, [userId]);
      return names.get(userId);
    },
    async resolveChatName(chatId) {
      try {
        const data = await api.call('GET', `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, { label: 'chat-info' });
        return text(data.name)?.trim() || undefined;
      } catch { return undefined; }
    },
    async close() {
      if (closed) return;
      closed = true;
      socket.close();
    },
  };
  ctx.signal.addEventListener('abort', () => void connection.close(), { once: true });
  if (ctx.signal.aborted) await connection.close();
  return connection;
}

export const feishuProvider: ImChannelProvider = {
  capabilities: { edit: true, actions: 'forms', threads: true, queuedAck: true },
  meta: {
    fields: [
      { key: 'appId', label: { 'zh-Hans': 'App ID', en: 'App ID' }, kind: 'text', required: true, immutable: true, mono: true },
      { key: 'appSecret', label: { 'zh-Hans': 'App Secret', en: 'App Secret' }, kind: 'secret', required: true, mono: true },
      {
        key: 'domain',
        label: { 'zh-Hans': '域名', en: 'Region' },
        kind: 'select',
        required: true,
        defaultValue: 'feishu',
        options: [
          { value: 'feishu', label: { 'zh-Hans': '飞书', en: 'Feishu' } },
          { value: 'lark', label: { 'zh-Hans': 'Lark', en: 'Lark' } },
        ],
      },
    ],
    card: { process: true, header: true, stopButton: true, footer: true, mentionOnComplete: true },
    hints: {
      summary: { 'zh-Hans': '扫码创建或填应用凭据', en: 'Scan to create or enter app credentials' },
      credentialSource: { 'zh-Hans': '从开放平台应用凭证页获取 App ID 与 App Secret', en: 'Copy App ID and App Secret from the Developer Console' },
      credentialUrl: 'https://open.feishu.cn/app',
      credentialLinkLabel: { 'zh-Hans': '打开开放平台', en: 'Developer Console' },
      manualSetupStep: { 'zh-Hans': '确认事件订阅使用长连接', en: 'Confirm event subscription uses long connection' },
      deleteNote: { 'zh-Hans': '飞书里的应用不会被删除', en: 'The app in Feishu will not be deleted' },
    },
  },
  badge: ({ config }) => config.domain === 'lark' ? 'Lark' : undefined,
  identity: ({ config }) => config.appId ? { label: { 'zh-Hans': 'App ID', en: 'App ID' }, value: config.appId } : undefined,
  connect,
  ...onboarding,
};
