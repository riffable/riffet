import type { MentionHistory } from './senders.js';
import type { ChannelCardOptions, ChannelChat, ChannelGrant, ChannelHandler, ChannelKind, ChannelRules } from '../../../../packages/contracts/src/channels.js';
import { CHANNEL_SEND_BUDGET } from '../../../../packages/contracts/src/budgets.js';
import type { Project } from '../../../../packages/contracts/src/index.js';
import type { Store } from '../store.js';
import { mergeChannelRoutes } from './routing.js';
import type { ChannelAddress, SurfaceState } from './types.js';

/*
 * Everything the channel core remembers, in the store's settings table under `channels:*`
 * (docs/design/channels.md, 持久化与恢复). Each read-modify-write is one synchronous step, so a
 * claim or a binding is atomic without a lock.
 */

const SEEN_TTL_MS = 7 * 24 * 60 * 60_000;
const SEEN_CAP = 2000;

export type CardPatch = Partial<Omit<ChannelCardOptions, 'footer'>> & { footer?: Partial<ChannelCardOptions['footer']> };
export const DEFAULT_CARD: ChannelCardOptions = { mentionOnComplete: true, header: true, process: true, stopButton: true, footer: { model: true, changes: true, context: true, elapsed: true } };

/** The full options: defaults, then the stored values, then the patch; footer field by field. */
export function mergeCard(...layers: Array<CardPatch | undefined>): ChannelCardOptions {
  return layers.reduce<ChannelCardOptions>((card, layer) => layer ? { ...card, ...pickBooleans(layer), footer: { ...card.footer, ...pickBooleans(layer.footer) } } as ChannelCardOptions : card, DEFAULT_CARD);
}
function pickBooleans(value: object | undefined): Record<string, boolean> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([key, item]) => key !== 'footer' && typeof item === 'boolean')) as Record<string, boolean>;
}

/** What a bot or chat sets itself (docs/design/channels.md「承接与规则」); the rest follows the layer below. `card` holds only changed fields. */
export type StoredRules = Partial<Omit<ChannelRules, 'card'>> & { card?: CardPatch };

const definedOnly = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;

/** Card patches layered; the footer merges field by field. Undefined when nothing is set. */
export function mergeCardPatch(...layers: Array<CardPatch | undefined>): CardPatch | undefined {
  let out: CardPatch | undefined;
  for (const layer of layers) {
    if (!layer) continue;
    const { footer, ...rest } = layer;
    const merged: CardPatch = { ...out, ...rest };
    const nextFooter = { ...out?.footer, ...footer };
    if (Object.keys(nextFooter).length) merged.footer = nextFooter; else delete merged.footer;
    out = merged;
  }
  return out && Object.keys(out).length ? out : undefined;
}

/** Defaults of a bot that has set nothing. */
const baseRules = (): Omit<ChannelRules, 'card'> => ({ handler: { kind: 'agent' }, trigger: 'mention', sessions: 'topic', access: 'owners', groupAccess: 'owners' });

/** What a bot sets: its stored rules, over the legacy `defaultProjectId` and `card` of records written before `rules`. */
export function accountStoredRules(account: Pick<StoredAccount, 'rules' | 'card' | 'defaultProjectId'>): StoredRules {
  const stored = account.rules ?? {};
  const card = mergeCardPatch(account.card, stored.card);
  return { ...(account.defaultProjectId ? { projectId: account.defaultProjectId } : {}), ...definedOnly(stored), ...(card ? { card } : {}) };
}

/** The bot's complete rules: defaults, then what it set. */
export function accountRules(account: Pick<StoredAccount, 'rules' | 'card' | 'defaultProjectId'>): ChannelRules {
  const { card, ...rest } = accountStoredRules(account);
  return { ...baseRules(), ...definedOnly(rest), card: mergeCard(card) };
}

/** The rules of a chat of this bot: the chat's overrides over the bot's; the card field by field, routes merged by prefix. */
export function effectiveRules(account: Pick<StoredAccount, 'rules' | 'card' | 'defaultProjectId'>, chat?: Pick<ChannelChat, 'rules'>): ChannelRules {
  const base = accountRules(account);
  const { card, routes: chatRoutes, ...rest } = (chat?.rules ?? {}) as StoredRules;
  const routes = mergeChannelRoutes(base.routes, chatRoutes);
  return { ...base, ...definedOnly(rest), ...(routes.length ? { routes } : {}), card: mergeCard(accountStoredRules(account).card, card) };
}

export interface StoredAccount {
  id: string;
  kind: ChannelKind;
  /** Non-secret platform configuration values keyed by `ChannelFieldSpec.key`. */
  config?: Record<string, string>;
  /** Stable platform identifier for deduplicating scan-to-create (e.g. Feishu App ID). */
  externalId?: string;
  /** Legacy Feishu fields kept for reading pre-generalization records. */
  appId?: string;
  domain?: string;
  enabled: boolean;
  /** How it was added; records from before this field are manual. */
  source?: 'scan' | 'manual';
  /** What the bot sets of its rules; read through `accountRules`. */
  rules?: StoredRules;
  /** @deprecated Records from before `rules`; read as `rules.card`. */
  card?: CardPatch;
  /** @deprecated Records from before `rules`; read as `rules.projectId`. */
  defaultProjectId?: string;
}

/** A chat as stored; `projectId` and `flat` are from before `rules` and are read as rules. */
interface StoredChat {
  key: string; account: string; chatId: string; chatType: 'p2p' | 'group';
  name?: string; peerId?: string; updatedAt: string;
  rules?: StoredRules;
  projectId?: string; flat?: boolean;
}

/** Normalizes a stored account from either the legacy Feishu shape or the generic `config` shape. */
export function accountConfig(account: Pick<StoredAccount, 'config' | 'appId' | 'domain'>): Record<string, string> {
  const out: Record<string, string> = {};
  if (account.appId) out.appId = account.appId;
  if (account.domain) out.domain = account.domain;
  for (const [key, value] of Object.entries(account.config ?? {})) {
    if (typeof value === 'string' && value.length > 0) out[key] = value;
  }
  return out;
}
export interface StoredIdentity { id: string; account: string; userId: string; name?: string; boundAt: string }
/**
 * `anchorMessageId`: a real message of the chat to reply under (a topic's thread id is not one), and the
 * last message the conversation admitted, sent at `anchorAt`. `threadId`: the platform thread it lives in,
 * for reading it back.
 */
export interface StoredConversation { initiator?: { id: string; name: string }; sessionId: string; address: ChannelAddress; anchorMessageId?: string; anchorAt?: string; threadId?: string }

/** An admitted inbound message as a conversation's anchor. */
export interface AnchorInput { initiator?: StoredConversation['initiator']; messageId: string; at?: string; threadId?: string }
/** A turn card not yet finished: what a restart needs to take it over again. */
export interface StoredSurface {
  /** The process has closed, but the provider may still correct the inferred outcome. */
  correctionUntil?: number;
  history?: MentionHistory;
  account: string; address: ChannelAddress; sessionId: string; runId: string;
  source: 'channel' | 'other-client'; anchor?: { messageId: string; inThread: boolean }; state: SurfaceState;
}

/** What new conversations of a chat start on, set by `/model`; `model` is the full selection string. */
export interface ChatModelDefaults { backendId?: string; model?: string }

/** Kinds stored or sent before platforms became plugin declarations (docs/design/channels.md「插件化」). */
const LEGACY_KINDS: Record<string, ChannelKind> = {
  feishu: 'riffet.channel-feishu/feishu',
  'riffet.feishu/feishu': 'riffet.channel-feishu/feishu',
};
export const channelKind = (kind: string): ChannelKind => Object.hasOwn(LEGACY_KINDS, kind) ? LEGACY_KINDS[kind]! : kind;

export const chatKey = (account: string, chatId: string) => `${account}:${chatId}`;

/** The keys one conversation is known by: its address, and every alias the platform may name the thread by. */
export function addressKeys(address: ChannelAddress, flat: boolean, slot?: string): string[] {
  const base = chatKey(address.account, address.chatId);
  const suffix = slot ? `:route:${slot}` : '';
  if (flat) return [`${base}:*${suffix}`];
  return [...new Set([address.threadKey ?? '*', ...(address.aliases ?? [])])].map(key => `${base}:${key}${suffix}`);
}

export class ChannelBindings {
  constructor(private readonly store: Store) {}

  private read<T>(key: string): Record<string, T> { return Object.assign(Object.create(null) as Record<string, T>, this.store.getSetting<Record<string, T>>(`channels:${key}`, {})); }
  private write<T>(key: string, value: Record<string, T>): void {
    if (key === 'conversations') this.sessionIndex = undefined;
    this.store.setSetting(`channels:${key}`, value);
  }
  /** Run changes are frequent; whether a session is bound must not parse the table each time. */
  private sessionIndex?: Map<string, StoredConversation>;

  // ---- accounts and identities -----------------------------------------------------------------

  accounts(): StoredAccount[] {
    return Object.values(this.read<StoredAccount>('accounts')).map(account => {
      const config = accountConfig(account);
      const externalId = account.externalId ?? config.appId;
      return { ...account, kind: channelKind(account.kind), config, ...(externalId ? { externalId } : {}) };
    });
  }
  setAccount(account: StoredAccount): void { const all = this.read<StoredAccount>('accounts'); all[account.id] = account; this.write('accounts', all); }
  removeAccount(id: string): void {
    const accounts = this.read<StoredAccount>('accounts'); delete accounts[id]; this.write('accounts', accounts);
    const identities = this.read<StoredIdentity>('identities');
    for (const [key, value] of Object.entries(identities)) if (value.account === id) delete identities[key];
    this.write('identities', identities);
    const chats = this.read<StoredChat>('chats');
    for (const [key, value] of Object.entries(chats)) if (value.account === id) delete chats[key];
    this.write('chats', chats);
    const grants = this.read<ChannelGrant>('grants');
    for (const [key, value] of Object.entries(grants)) if (value.account === id) delete grants[key];
    this.write('grants', grants);
    const models = this.read<ChatModelDefaults>('chat-models');
    for (const key of Object.keys(models)) if (key.startsWith(`${id}:`)) delete models[key];
    this.write('chat-models', models);
    const conversations = this.read<StoredConversation>('conversations');
    for (const [key, value] of Object.entries(conversations)) if (value.address.account === id) delete conversations[key];
    this.write('conversations', conversations);
    this.forgetSurfaces(address => address.account === id);
  }

  identities(): StoredIdentity[] { return Object.values(this.read<StoredIdentity>('identities')); }
  identity(account: string, userId: string): StoredIdentity | undefined { return this.identities().find(item => item.account === account && item.userId === userId); }
  setIdentity(identity: StoredIdentity): void { const all = this.read<StoredIdentity>('identities'); all[identity.id] = identity; this.write('identities', all); }
  removeIdentity(id: string): boolean {
    const all = this.read<StoredIdentity>('identities');
    if (!all[id]) return false;
    delete all[id]; this.write('identities', all);
    return true;
  }

  // ---- dedupe ------------------------------------------------------------------------------------

  /** Records `account:messageId` and says whether this was the first time. Rejected messages are recorded too. */
  claim(key: string, now = Date.now()): boolean {
    const seen = this.read<number>('seen');
    if (seen[key] !== undefined) return false;
    seen[key] = now;
    const entries = Object.entries(seen);
    if (entries.length > SEEN_CAP || entries.some(([, at]) => now - at > SEEN_TTL_MS)) {
      const kept = entries.filter(([, at]) => now - at <= SEEN_TTL_MS).sort((left, right) => right[1] - left[1]).slice(0, SEEN_CAP);
      this.write('seen', Object.fromEntries(kept));
    } else this.write('seen', seen);
    return true;
  }

  // ---- chats -------------------------------------------------------------------------------------

  chats(): ChannelChat[] {
    const models = this.read<ChatModelDefaults>('chat-models');
    return Object.values(this.read<StoredChat>('chats')).map(raw => this.chatOf(raw, models));
  }
  chat(key: string): ChannelChat | undefined {
    const raw = this.read<StoredChat>('chats')[key];
    return raw ? this.chatOf(raw, this.read<ChatModelDefaults>('chat-models')) : undefined;
  }
  /** Reads the rules a chat overrides, converting the shapes older versions stored (no migration step). */
  private chatOf(raw: StoredChat, models: Record<string, ChatModelDefaults>): ChannelChat {
    const rules: StoredRules = { ...(raw.rules ?? {}) };
    if (rules.projectId === undefined && raw.projectId) {
      let project: Project | undefined;
      try { project = this.store.getProject(raw.projectId); } catch { project = undefined; }
      if (project?.system === 'assistant') { if (project.agentMemberId) rules.handler ??= { kind: 'member', memberId: project.agentMemberId }; }
      else rules.projectId = raw.projectId;
    }
    if (raw.flat && rules.sessions === undefined) rules.sessions = 'chat';
    const model = models[raw.key];
    if (!rules.handler && (model?.backendId || model?.model)) rules.handler = { kind: 'agent', ...(model.backendId ? { backendId: model.backendId } : {}), ...(model.model ? { model: model.model } : {}) };
    return {
      key: raw.key, account: raw.account, chatId: raw.chatId, chatType: raw.chatType,
      ...(raw.name ? { name: raw.name } : {}), ...(raw.peerId ? { peerId: raw.peerId } : {}),
      rules: definedOnly(rules) as Partial<ChannelRules>,
      ...(rules.projectId ? { projectId: rules.projectId } : {}),
      flat: rules.sessions === 'chat',
      updatedAt: raw.updatedAt,
    };
  }
  /** Creates the chat on first sight and returns it; `patch` fields replace stored ones. */
  touchChat(account: string, chatId: string, chatType: 'p2p' | 'group', patch: { name?: string; peerId?: string } = {}): ChannelChat {
    const key = chatKey(account, chatId);
    const all = this.read<StoredChat>('chats');
    const current = this.chat(key);
    const next: StoredChat = {
      key, account, chatId, chatType: current?.chatType ?? chatType,
      ...(current?.name ? { name: current.name } : {}), ...(current?.peerId ? { peerId: current.peerId } : {}),
      ...definedOnly(patch), rules: current?.rules as StoredRules | undefined ?? {}, updatedAt: new Date().toISOString(),
    };
    all[key] = next;
    this.write('chats', all);
    return this.chat(key)!;
  }
  /** Replaces what the chat overrides. The old `/model` default is dropped with it: it is read as a handler override. */
  setChatRules(key: string, rules: StoredRules): ChannelChat | undefined {
    const current = this.chat(key);
    if (!current) return undefined;
    const all = this.read<StoredChat>('chats');
    all[key] = { key, account: current.account, chatId: current.chatId, chatType: current.chatType, ...(current.name ? { name: current.name } : {}), ...(current.peerId ? { peerId: current.peerId } : {}), rules: definedOnly(rules), updatedAt: new Date().toISOString() };
    this.write('chats', all);
    this.setChatModel(key, {});
    return this.chat(key);
  }
  chatModel(key: string): ChatModelDefaults { return this.read<ChatModelDefaults>('chat-models')[key] ?? {}; }
  setChatModel(key: string, value: ChatModelDefaults): void {
    const all = this.read<ChatModelDefaults>('chat-models');
    if (value.backendId || value.model) all[key] = value; else if (all[key]) delete all[key]; else return;
    this.write('chat-models', all);
  }

  // ---- grants --------------------------------------------------------------------------------------

  grants(): ChannelGrant[] { return Object.values(this.read<ChannelGrant>('grants')); }
  addGrant(grant: ChannelGrant): void { const all = this.read<ChannelGrant>('grants'); all[grant.id] = grant; this.write('grants', all); }
  removeGrant(id: string): boolean {
    const all = this.read<ChannelGrant>('grants');
    if (!all[id]) return false;
    delete all[id]; this.write('grants', all);
    return true;
  }
  /** Forgets the chat and every conversation binding under it. */
  removeChat(key: string): boolean {
    const all = this.read<StoredChat>('chats');
    if (!all[key]) return false;
    delete all[key]; this.write('chats', all);
    const grants = this.read<ChannelGrant>('grants');
    for (const [id, value] of Object.entries(grants)) if (value.chatKey === key) delete grants[id];
    this.write('grants', grants);
    const models = this.read<ChatModelDefaults>('chat-models');
    delete models[key]; this.write('chat-models', models);
    const conversations = this.read<StoredConversation>('conversations');
    for (const [name, value] of Object.entries(conversations)) if (chatKey(value.address.account, value.address.chatId) === key) delete conversations[name];
    this.write('conversations', conversations);
    this.forgetSurfaces(address => chatKey(address.account, address.chatId) === key);
    return true;
  }

  // ---- conversations -----------------------------------------------------------------------------

  conversations(): StoredConversation[] { return Object.values(this.read<StoredConversation>('conversations')); }
  /** Checks topic admission without adding aliases for the incoming message. */
  hasBoundTopic(address: ChannelAddress, flat: boolean, threadId?: string): boolean {
    if (!address.threadKey) return false;
    const keys = addressKeys(address, flat);
    const all = this.read<StoredConversation>('conversations');
    if (!flat) return keys.some(key => all[key] !== undefined);

    // A chat-wide binding only grants implicit admission in the topic it points to.
    const entry = all[keys[0]!];
    if (entry?.threadId && threadId) return entry.threadId === threadId;
    const topic = entry?.threadId ?? entry?.address.threadKey;
    return topic !== undefined && (topic === address.threadKey || topic === threadId || address.aliases?.includes(topic) === true);
  }
  /** The conversation any key of the address names; the keys it was missing are written, so the next lookup hits either. */
  conversation(address: ChannelAddress, flat: boolean, slot?: string): StoredConversation | undefined {
    const keys = addressKeys(address, flat, slot);
    const all = this.read<StoredConversation>('conversations');
    const hit = keys.map(key => all[key]).find(value => value !== undefined);
    if (hit && keys.some(key => all[key] === undefined)) { for (const key of keys) all[key] ??= hit; this.write('conversations', all); }
    return hit;
  }
  bind(address: ChannelAddress, flat: boolean, sessionId: string, anchor?: AnchorInput, slot?: string): void {
    const all = this.read<StoredConversation>('conversations');
    const { aliases: _aliases, chatName: _chatName, ...primary } = address;
    const kept = anchor ? { ...(anchor.initiator ? { initiator: anchor.initiator } : {}), anchorMessageId: anchor.messageId, ...(anchor.at ? { anchorAt: anchor.at } : {}), ...(anchor.threadId ? { threadId: anchor.threadId } : {}) } : {};
    const entry: StoredConversation = { sessionId, address: primary, ...kept };
    // Always point the active conversation slot here so unprefixed follow-ups continue this session.
    for (const key of addressKeys(address, flat)) all[key] = entry;
    if (slot) for (const key of addressKeys(address, flat, slot)) all[key] = entry;
    this.write('conversations', all);
  }
  /**
   * Remembers the latest inbound message of a bound conversation as where unprompted replies attach, and
   * the thread it came in: a topic opened by the bot's reply has a thread id only from the second message on.
   */
  setAnchor(sessionId: string, chatId: string, anchor: AnchorInput): void {
    const all = this.read<StoredConversation>('conversations');
    let changed = false;
    for (const value of Object.values(all)) {
      if (value.sessionId !== sessionId) continue;
      if (value.anchorMessageId !== anchor.messageId) { value.anchorMessageId = anchor.messageId; changed = true; }
      // When and where it came in belong to that chat: a main conversation bound to two keeps each its own.
      if (value.address.chatId !== chatId) continue;
      if (value.anchorAt !== anchor.at) { if (anchor.at) value.anchorAt = anchor.at; else delete value.anchorAt; changed = true; }
      if (anchor.threadId && value.threadId !== anchor.threadId) { value.threadId = anchor.threadId; changed = true; }
    }
    if (changed) this.write('conversations', all);
  }
  unbind(address: ChannelAddress, flat: boolean, slot?: string): void {
    const all = this.read<StoredConversation>('conversations');
    const hit = this.conversation(address, flat, slot);
    for (const key of addressKeys(address, flat, slot)) delete all[key];
    // The aliases and matching route/active slot pointing to the same conversation in this chat are cleared together.
    if (hit) for (const [key, value] of Object.entries(all)) if (value.sessionId === hit.sessionId && value.address.chatId === address.chatId) delete all[key];
    this.write('conversations', all);
  }
  /** The address a session's turns are written back to. */
  addressOf(sessionId: string): ChannelAddress | undefined { return this.conversationOf(sessionId)?.address; }
  /** The reply anchor message stored with the session's conversation. */
  anchorOf(sessionId: string): string | undefined { return this.conversationOf(sessionId)?.anchorMessageId; }
  /** The last message the session's conversation admitted, and when it was sent, if known. */
  admittedOf(sessionId: string): { id: string; at?: string } | undefined {
    const value = this.conversationOf(sessionId);
    return value?.anchorMessageId ? { id: value.anchorMessageId, ...(value.anchorAt ? { at: value.anchorAt } : {}) } : undefined;
  }
  /** The platform thread the session's conversation lives in, once known. */
  threadOf(sessionId: string): string | undefined { return this.conversationOf(sessionId)?.threadId; }
  private conversationOf(sessionId: string): StoredConversation | undefined {
    if (!this.sessionIndex) this.sessionIndex = new Map(Object.values(this.read<StoredConversation>('conversations')).map(value => [value.sessionId, value]));
    return this.sessionIndex.get(sessionId);
  }

  // ---- unfinished turn cards -----------------------------------------------------------------------

  // The global run listener receives every session's updates, including non-channel turns.
  private correctionIds?: Set<string>;

  correction(runId: string): StoredSurface | undefined {
    this.correctionIds ??= new Set(this.surfaces().filter(item => item.correctionUntil !== undefined).map(item => item.runId));
    if (!this.correctionIds.has(runId)) return undefined;
    return this.surfaces().find(item => item.runId === runId);
  }

  surfaces(): StoredSurface[] {
    const all = this.read<StoredSurface>('surfaces');
    const now = Date.now();
    let expired = false;
    for (const item of Object.values(all)) {
      if (item.correctionUntil !== undefined && item.correctionUntil <= now) { delete all[item.runId]; this.correctionIds?.delete(item.runId); expired = true; }
    }
    if (expired) this.write('surfaces', all);
    return Object.values(all);
  }
  setSurface(surface: StoredSurface): void {
    const all = this.read<StoredSurface>('surfaces');
    all[surface.runId] = surface;
    if (surface.correctionUntil !== undefined) {
      const pending = Object.values(all).filter(item => item.correctionUntil !== undefined)
        .sort((a, b) => b.correctionUntil! - a.correctionUntil!);
      for (const item of pending.slice(CHANNEL_SEND_BUDGET.correctionCards)) delete all[item.runId];
    }
    this.write('surfaces', all);
    if (surface.correctionUntil !== undefined) this.correctionIds = undefined;
    else this.correctionIds?.delete(surface.runId);
  }
  private forgetSurfaces(matches: (address: ChannelAddress) => boolean): void {
    const all = this.read<StoredSurface>('surfaces');
    for (const surface of Object.values(all)) {
      if (matches(surface.address)) delete all[surface.runId];
    }
    this.write('surfaces', all);
    this.correctionIds = undefined;
  }
  removeSurface(runId: string): void {
    const all = this.read<StoredSurface>('surfaces');
    if (!all[runId]) return;
    delete all[runId]; this.write('surfaces', all);
    this.correctionIds?.delete(runId);
  }
}
