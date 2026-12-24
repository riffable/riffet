/*
 * IM channels (docs/design/channels.md): what `GET /api/channels` and its writes exchange with the
 * Web settings page. Secret values never appear here: `secretSet` says they are stored, `secretHints` masks them.
 */

import type { LocalizedText } from './plugins.js';

/** The declaration id of the IM platform (`contributes.imChannels`), e.g. `riffet.channel-feishu/feishu`. Inputs still accept the bare `feishu` of older clients. */
export type ChannelKind = string;
/** @deprecated Legacy Feishu region string; new platforms store non-secret fields in `config`. */
export type ChannelDomain = string;

export interface ChannelConnectionStatus {
  state: 'disabled' | 'connecting' | 'connected' | 'disconnected' | 'error';
  /** Readable reason for `disconnected` / `error`. */
  error?: string;
  /** ISO time of the last event received from the platform. */
  lastEventAt?: string;
}

/** One option of a `select` credential/config field declared by a channel provider. */
export interface ChannelFieldOption {
  value: string;
  label: LocalizedText;
}

/** One manual setup / credential field declared by a channel provider. */
export interface ChannelFieldSpec {
  key: string;
  label: LocalizedText;
  kind: 'text' | 'secret' | 'select';
  required?: boolean;
  /** Collapsed under an optional section unless already filled or editing after a failure. */
  advanced?: boolean;
  /** Cannot be edited once the bot account has been created (e.g. Feishu App ID). */
  immutable?: boolean;
  /** Monospace font for IDs, tokens and URLs. */
  mono?: boolean;
  placeholder?: LocalizedText;
  defaultValue?: string;
  options?: ChannelFieldOption[];
}

/** Which turn-card customization toggles a channel platform honors. */
export interface ChannelCardCapabilities {
  process?: boolean;
  header?: boolean;
  stopButton?: boolean;
  mentionOnComplete?: boolean;
  footer?: boolean;
}

/** Short platform-specific facts shown in onboarding and account management. */
export interface ChannelProviderHints {
  /** One-line setup method shown under the platform name in the picker. */
  summary?: LocalizedText;
  /** One-line source of manual credentials shown above the form (e.g. "向 @BotFather 发送 /newbot 获取 Token"). */
  credentialSource?: LocalizedText;
  /** Link to the external console / bot creator alongside `credentialSource`. */
  credentialUrl?: string;
  credentialLinkLabel?: LocalizedText;
  /** Extra step in the platform console after connecting a manually configured bot (e.g. Feishu long connection). */
  manualSetupStep?: LocalizedText;
  /** Note shown when deleting a bot account (e.g. "飞书里的应用不会被删除"). */
  deleteNote?: LocalizedText;
}

/** Copyable platform identifier shown under the bot's name (e.g. Feishu App ID or Telegram @username). */
export interface ChannelAccountIdentity {
  label: LocalizedText;
  value: string;
}

/** How a bot's reply card looks, per bot. */
export interface ChannelCardOptions {
  /** The title bar with the conversation's title. */
  header: boolean;
  /** Thinking and tool steps as the platform's process message above the card. */
  process: boolean;
  /** 中断 while the turn runs. */
  stopButton: boolean;
  /** Mention the sender of a successful group turn. On by default where supported. */
  mentionOnComplete?: boolean;
  /** Footer, left: the model with its fast / effort marks. Right: line changes, context use, elapsed time. */
  footer: { model: boolean; changes: boolean; context: boolean; elapsed: boolean };
}

/** When a group message is for the bot (docs/design/channels.md「承接与规则」). Private chats always are. */
export type ChannelTrigger = 'mention' | 'topic' | 'ambient' | 'all';
/** `topic`: one conversation per thread; `chat`: one for the whole chat (formerly `flat`). */
export type ChannelSessions = 'topic' | 'chat';
/** `owners`: bound identities only; `request`: others ask a bound identity first; `open`: anyone the platform delivers. */
export type ChannelAccess = 'owners' | 'request' | 'open';

/** The Agent, provider, model and permission a handler runs on; fields left out follow the defaults. */
export interface ChannelAgentChoice { backendId?: string; profileId?: string; model?: string; permissionMode?: string }

/**
 * Who takes a message: an Agent (its defaults are the project's and global ones) or a team member (its defaults are
 * the member's own `target`), each on the Agent and model chosen here when any.
 */
export type ChannelHandler =
  | ({ kind: 'agent' } & ChannelAgentChoice)
  | ({ kind: 'member'; memberId: string } & ChannelAgentChoice);

/** A prefix-triggered route: messages starting with `prefix` go to `handler` (and optional `projectId`). */
export interface ChannelRoute {
  prefix: string;
  handler: ChannelHandler;
  /** Optional project override; when omitted, inherits the chat or bot default project. */
  projectId?: string;
}

/**
 * How a bot handles a chat. The bot holds a complete set (`ChannelAccountInfo.rules`); a chat overrides some
 * (`ChannelChat.rules`), the rest follows the bot. A conversation keeps what was resolved when it was created.
 */
export interface ChannelRules {
  /** Where the conversation runs; not needed when the handler is a personal or global member. */
  projectId?: string;
  handler: ChannelHandler;
  /** Prefix-triggered routes; chat routes merge over the bot's by normalized prefix. */
  routes?: ChannelRoute[];
  /** Groups only. */
  trigger: ChannelTrigger;
  sessions: ChannelSessions;
  /** Private chats. `open` follows who the platform lets reach the bot (Feishu's app availability). */
  access: ChannelAccess;
  /** Groups. The platform does not limit who can @ a bot in a group, so `open` is everyone in the group. */
  groupAccess: ChannelAccess;
  card: ChannelCardOptions;
}

/**
 * A change to rules. On a bot, `null` puts the default back; on a chat, `null` follows the bot again.
 * `card` merges field by field like `ChannelAccountInput.card`.
 */
export type ChannelRulesPatch = {
  [K in Exclude<keyof ChannelRules, 'card'>]?: ChannelRules[K] | null;
} & { card?: (Partial<Omit<ChannelCardOptions, 'footer'>> & { footer?: Partial<ChannelCardOptions['footer']> }) | null };

export interface ChannelAccountInfo {
  id: string;
  kind: ChannelKind;
  /** Non-secret platform configuration values keyed by `ChannelFieldSpec.key`. */
  config: Record<string, string>;
  /** Legacy Feishu fields kept for older clients (e.g. frozen macOS settings). */
  appId: string;
  domain: ChannelDomain;
  enabled: boolean;
  /** The bot's display name and avatar, once known. */
  botName?: string;
  avatarUrl?: string;
  /** Optional short badge shown next to the bot name in the list (e.g. "Lark"). */
  badge?: string;
  /** Optional copyable identifier shown under the bot name on the detail page. */
  identity?: ChannelAccountIdentity;
  secretSet: boolean;
  /** Masked saved secrets by field key (`secrets.ts`); a short secret has none. */
  secretHints?: Record<string, string>;
  status: ChannelConnectionStatus;
  /** `open`: a chat with the bot in the platform's client; `console`: the app in the developer console. */
  links: { open?: string; console?: string };
  /** The bot's rules, every field resolved. */
  rules: ChannelRules;
  /** @deprecated Same as `rules.card`; kept for older clients. */
  card: ChannelCardOptions;
  /** @deprecated Same as `rules.projectId`; kept for older clients. */
  defaultProjectId?: string;
}

/**
 * Live checks behind the bot page's checklist (`GET /api/channels/accounts/:id/health`), cached
 * about a minute on the server. A check the platform could not answer is left undefined.
 */
export interface ChannelHealth {
  connected: boolean;
  /** The bot capability is on and the app is installed. */
  activated?: boolean;
  /** Required scopes not granted yet; empty when all are. */
  missingScopes?: string[];
  /** Opens the console page that requests `missingScopes`. */
  grantUrl?: string;
  /** Scopes the bot works without but reads less (often reviewed by a tenant admin); never counted as pending. */
  optionalScopes?: Array<{ scope: string; granted: boolean; title?: LocalizedText }>;
  /** Opens the console page that requests the optional scopes not granted yet. */
  optionalGrantUrl?: string;
  /** Set once any message reached the bot. */
  lastEventAt?: string;
  /** Manual setup only: whether the platform console still needs a post-connect step (described by `provider.hints.manualSetupStep`). */
  needsLongConnection?: boolean;
}

/** `POST /api/channels/registrations`: the platform's scan-to-create flow; `externalId` (or legacy `appId`) re-authorizes an existing bot. */
export interface ChannelRegistrationInput { kind: ChannelKind; externalId?: string; appId?: string }
export interface ChannelRegistration {
  id: string;
  /** The verification URL the QR encodes; also opened directly in a browser. */
  url: string;
  /** The QR as an SVG document. */
  qr: string;
  expiresAt: string;
}
export interface ChannelRegistrationState {
  state: 'waiting' | 'done' | 'expired' | 'failed' | 'cancelled';
  /** Set when done: the bot created or re-authorized. */
  accountId?: string;
  error?: string;
}

/** A platform user allowed to drive this server through a channel. */
export interface ChannelIdentity {
  id: string;
  account: string;
  /** Platform-scoped user identifier (e.g. Feishu open_id, Telegram user id). */
  userId: string;
  name?: string;
  boundAt: string;
}

/** A chat the bot has been used in, and the rules it overrides. */
export interface ChannelChat {
  key: string;
  account: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  name?: string;
  /** Private chats: the platform user on the other side. */
  peerId?: string;
  /** Only what this chat overrides; the rest follows the bot. */
  rules: Partial<ChannelRules>;
  /** @deprecated Same as `rules.projectId`; kept for older clients. */
  projectId?: string;
  /** @deprecated `rules.sessions === 'chat'`; kept for older clients. */
  flat: boolean;
  updatedAt: string;
}

/** Someone other than the bound identities allowed to use a bot (`access: 'request'`), until removed. */
export interface ChannelGrant {
  id: string;
  account: string;
  userId: string;
  name?: string;
  /** `chat`: the chat it was asked in (`chatKey`); `account`: every chat of this bot. */
  scope: 'chat' | 'account';
  chatKey?: string;
  grantedAt: string;
}

/** Someone who asked to use a bot and is waiting for a bound identity; kept in memory for a day. */
export interface ChannelAccessRequest {
  id: string;
  account: string;
  userId: string;
  name?: string;
  chatKey: string;
  chatName?: string;
  chatType: 'p2p' | 'group';
  /** The start of the message that asked; it is sent once approved. */
  preview: string;
  at: string;
}

/** Someone who sent a private message to a bot with no bound identity yet; kept in memory until bound, dismissed or expired. */
export interface ChannelBindCandidate {
  id: string;
  account: string;
  userId: string;
  name?: string;
  /** The start of their latest private message, so the owner can recognize themselves. */
  preview: string;
  at: string;
}

/** An IM platform a plugin that is on provides; drives generic onboarding and settings UI. */
export interface ChannelProviderInfo {
  id: ChannelKind;
  title: LocalizedText;
  register: boolean;
  fields: ChannelFieldSpec[];
  capabilities: { edit: boolean; actions: 'forms' | 'buttons' | 'none'; threads: boolean; mirrorOtherClients?: boolean };
  card?: ChannelCardCapabilities;
  hints?: ChannelProviderHints;
}

export interface ChannelsState {
  /** What a new bot can be added for; an account of a platform not listed stays, but cannot connect. */
  providers: ChannelProviderInfo[];
  accounts: ChannelAccountInfo[];
  identities: ChannelIdentity[];
  chats: ChannelChat[];
  grants: ChannelGrant[];
  requests: ChannelAccessRequest[];
  /** Private-chat senders waiting to be confirmed as the bot's first bound identity. */
  bindCandidates?: ChannelBindCandidate[];
}

/** `POST /api/channels/accounts` (create) and `PATCH /api/channels/accounts/:id` (all optional). */
export interface ChannelAccountInput {
  kind: ChannelKind;
  /** Non-secret platform configuration values keyed by `ChannelFieldSpec.key`. */
  config?: Record<string, string>;
  /** Secret values keyed by `ChannelFieldSpec.key`; omitted keys on PATCH keep stored values. */
  secrets?: Record<string, string>;
  /** Legacy Feishu inputs accepted for backward compatibility with older clients. */
  appId?: string;
  /** Omitted on PATCH keeps the stored secret. */
  appSecret?: string;
  domain?: ChannelDomain;
  enabled?: boolean;
  /** PATCH only; a partial value is merged (and `footer` field by field). Changing it never reconnects. */
  card?: Partial<Omit<ChannelCardOptions, 'footer'>> & { footer?: Partial<ChannelCardOptions['footer']> };
  /** PATCH only. Never reconnects. */
  rules?: ChannelRulesPatch;
  /** @deprecated Use `rules.projectId`. `null` or `""` clears it without reconnecting. */
  defaultProjectId?: string | null;
}

/** `PATCH /api/channels/chats/:key`. */
export interface ChannelChatInput {
  rules?: ChannelRulesPatch;
  /** @deprecated Use `rules.projectId`. */
  projectId?: string | null;
  /** @deprecated Use `rules.sessions`. */
  flat?: boolean;
}

/** `POST /api/channels/requests/:id`. Approving sends the message that asked. */
export interface ChannelAccessDecision { decision: 'approve' | 'deny'; scope?: 'chat' | 'account' }

/** `POST /api/channels/bind-candidates/:id`. Confirming binds the sender as a channel owner. */
export interface ChannelBindCandidateDecision { decision: 'confirm' | 'dismiss' }

/** `POST /api/channels/accounts/:id/bind-code`: the user sends `/bind <code>` to the bot in a private chat. */
export interface ChannelBindCode { code: string; expiresAt: string }

/*
 * Routes (all behind the normal login):
 *   GET    /api/channels                          → ChannelsState
 *   POST   /api/channels/accounts                 ChannelAccountInput → ChannelAccountInfo
 *   PATCH  /api/channels/accounts/:id             Partial<ChannelAccountInput> → ChannelAccountInfo
 *   DELETE /api/channels/accounts/:id             → { ok: true }
 *   POST   /api/channels/accounts/:id/bind-code   → ChannelBindCode
 *   POST   /api/channels/bind-candidates/:id      ChannelBindCandidateDecision → { ok: true }
 *   DELETE /api/channels/identities/:id           → { ok: true }
 *   PATCH  /api/channels/chats/:key               ChannelChatInput → ChannelChat
 *   DELETE /api/channels/chats/:key               → { ok: true }   (forgets the chat and its conversation bindings)
 *   DELETE /api/channels/grants/:id               → { ok: true }
 *   POST   /api/channels/requests/:id             ChannelAccessDecision → { ok: true }
 *   GET    /api/channels/accounts/:id/health      → ChannelHealth
 *   POST   /api/channels/registrations            ChannelRegistrationInput → ChannelRegistration
 *   GET    /api/channels/registrations/:id        → ChannelRegistrationState   (the page polls every 2s)
 *   DELETE /api/channels/registrations/:id        → { ok: true }
 * Changes are also announced on `/api/lists/stream` as `event: channels` (no payload) so the page refetches.
 */
