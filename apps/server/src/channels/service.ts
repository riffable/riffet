import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AgentMember, NativeBackendCatalogEntry, NativeInteraction, NativeSessionInput, Project, Run } from '../../../../packages/contracts/src/index.js';
import type {
  ChannelAccessDecision, ChannelAccountInfo, ChannelAccountInput, ChannelBindCandidateDecision, ChannelBindCode, ChannelChat, ChannelChatInput, ChannelHandler, ChannelRoute, ChannelRules, ChannelRulesPatch,
  ChannelHealth, ChannelRegistration, ChannelRegistrationInput, ChannelRegistrationState, ChannelsState,
} from '../../../../packages/contracts/src/channels.js';
import { AppError } from '../errors.js';
import { resolvePromptLanguage } from '../locale.js';
import { resolveNativeSessionInput } from '../native/session-input.js';
import { taskWorkspaceRequestDigest } from '../task-workspaces/index.js';
import { ChannelAccessRequests } from './access.js';
import { ChannelBindings, accountRules, addressKeys, chatKey, effectiveRules, type StoredRules } from './bindings.js';
import { commandOfAction, GUEST_COMMANDS, helpText, panelContent, parseCommand, REPLY, type ChannelCommand, type HelpRouteEntry } from './commands.js';
import { matchChannelRoute, routeSlotKey } from './routing.js';
import { applyRulesPatch, ChannelRuleChecks } from './rules.js';
import { ChannelIdentities } from './identity.js';
import { isTerminalRun } from './projector.js';
import { ChannelAccounts } from './accounts.js';
import { ChannelModelPicker } from './model-picker.js';
import { ChannelTurnTracker } from './turn-tracker.js';
import {
  ANSWER_WAIT_MS, answerKey, DEDUPE_WINDOW_MS, errorMessage, HOLD_MS,
  MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, REF_TTL_MS, UNCERTAIN_TEXT,
  type ChannelDeps, type ChannelSharedState, type ModelNameCacheEntry, type RefEntry,
  type Registration, type Runtime, type SessionFollow, type Tracker,
} from './shared.js';
import type {
  ActionReply, ChannelAddress, ChannelConnection, ChannelProvider, ImChannelProvider,
  InboundAction, InboundAttachment, InboundMessage, ReplyAnchor,
} from './types.js';
import { anchorKey, groupMessage, historyRef, messageContext, type MentionHistory } from './senders.js';
import { createChatReading, gatherMaterial, promptOf } from './reading.js';

/** What a message resolves to under the rules: where it runs and who takes it. */
type Plan =
  | { kind: 'agent'; projectId: string; handler: Extract<ChannelHandler, { kind: 'agent' }> }
  /** `workspace`: a public conversation of a personal or global member runs in a fresh projectless workspace. */
  | { kind: 'member'; member: AgentMember; handler: Extract<ChannelHandler, { kind: 'member' }>; projectId?: string; workspace: boolean; private: boolean };
type Resolution = Plan | { problem: 'project' | 'handler' };
type StoredSession = ReturnType<ChannelDeps['store']['getSession']>;

export type { ChannelDeps };

const withKind = new WeakMap<ImChannelProvider, Map<string, ChannelProvider>>();
/** The same object for the same provider and declaration, so a reconnect is needed only when the platform really changed. */
export function channelProvider(kind: string, provider: ImChannelProvider, title?: ChannelProvider['title']): ChannelProvider {
  let byKind = withKind.get(provider);
  if (!byKind) { byKind = new Map(); withKind.set(provider, byKind); }
  let wrapped = byKind.get(kind);
  if (!wrapped) { wrapped = Object.assign(Object.create(provider) as ImChannelProvider, { kind, ...(title ? { title } : {}) }); byKind.set(kind, wrapped); }
  return wrapped;
}

export class ChannelService {
  private readonly bindings: ChannelBindings;
  private readonly identities: ChannelIdentities;
  private readonly runtimes = new Map<string, Runtime>();
  private readonly trackers = new Map<string, Tracker>();
  private readonly follows = new Map<string, SessionFollow>();
  private readonly refs = new Map<string, RefEntry>();
  private readonly anchors: ChannelSharedState['anchors'] = new Map();
  private readonly recent = new Map<string, number>();
  private readonly submits = new Map<string, Promise<void>>();
  private readonly held = new Map<string, { message: InboundMessage; at: number }>();
  private readonly listeners = new Set<() => void>();
  private readonly registrations = new Map<string, Registration>();
  private readonly healthCache = new Map<string, { at: number; value: ChannelHealth }>();
  private readonly catalogs = new Map<string, { at: number; value: Promise<NativeBackendCatalogEntry> }>();
  private readonly backendList: { at: number; value?: Promise<Array<{ id: string; name: string }>> } = { at: 0 };
  private readonly modelNames = new Map<string, ModelNameCacheEntry>();
  private offRuns?: () => void;
  private offProviders?: () => void;
  private started?: Promise<void>;
  private closed = false;

  private readonly accounts: ChannelAccounts;
  private readonly models: ChannelModelPicker;
  private readonly turnTracker: ChannelTurnTracker;
  private readonly access: ChannelAccessRequests;
  private readonly checks: ChannelRuleChecks;

  constructor(private readonly deps: ChannelDeps) {
    this.bindings = new ChannelBindings(deps.store);
    this.identities = new ChannelIdentities(this.bindings);
    const shared: ChannelSharedState = {
      deps,
      bindings: this.bindings,
      identities: this.identities,
      runtimes: this.runtimes,
      trackers: this.trackers,
      follows: this.follows,
      refs: this.refs,
      anchors: this.anchors,
      registrations: this.registrations,
      healthCache: this.healthCache,
      catalogs: this.catalogs,
      backendList: this.backendList,
      modelNames: this.modelNames,
      isClosed: () => this.closed,
      provider: kind => this.provider(kind),
      connectionOf: account => this.connectionOf(account),
      changed: () => this.changed(),
      addRef: entry => this.addRef(entry),
      projectOf: id => this.projectOf(id),
      threadAnchor: (sessionId, address) => this.threadAnchor(sessionId, address),
      reply: (connection, address, anchor, text) => this.reply(connection, address, anchor, text),
      notify: (sessionId, text) => this.notify(sessionId, text),
    };
    this.accounts = new ChannelAccounts(shared, {
      onInbound: inbound => this.inbound(inbound),
      onAction: action => this.action(action),
      onResume: (account, connection) => this.turnTracker.resume(account, connection),
      onTrackPending: runId => this.turnTracker.trackPending(runId),
      onRulesChanged: account => this.releaseHeld(account),
    });
    this.checks = new ChannelRuleChecks(shared);
    this.access = new ChannelAccessRequests(shared, message => this.proceed(message));
    this.models = new ChannelModelPicker(shared, sessionId => this.turnTracker.scheduleForSession(sessionId));
    this.turnTracker = new ChannelTurnTracker(shared, this.models);
  }

  start(): Promise<void> {
    this.started ??= (async () => {
      this.offRuns = this.deps.store.onRunChanged(run => this.turnTracker.runChanged(run));
      this.offProviders = this.deps.onProvidersChanged?.(() => this.providersChanged());
      await Promise.allSettled(this.bindings.accounts().filter(account => account.enabled).map(account => this.accounts.connect(account.id)));
    })();
    return this.started;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.offRuns?.();
    this.offProviders?.();
    for (const registration of this.registrations.values()) registration.abort.abort();
    for (const tracker of this.trackers.values()) clearTimeout(tracker.timer);
    for (const follow of this.follows.values()) follow.following.close();
    this.follows.clear();
    await Promise.allSettled([...this.runtimes.keys()].map(id => this.accounts.disconnect(id)));
  }

  onChange(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed(): void { for (const listener of [...this.listeners]) { try { listener(); } catch { /* a closed stream */ } } }

  connected(id: string): Promise<void> { return this.runtimes.get(id)?.settled ?? Promise.resolve(); }
  private provider(kind: string): ChannelProvider | undefined { return this.deps.providers().find(item => item.kind === kind); }
  private connectionOf(account: string): ChannelConnection | undefined { return this.runtimes.get(account)?.connection; }

  /** The chat a session is bound to, on its live connection: all `im_history` / `im_message` may read. */
  chatOf(sessionId: string): { address: ChannelAddress; connection: ChannelConnection; chatId: string; threadId?: string } | undefined {
    const address = this.bindings.addressOf(sessionId);
    const connection = address ? this.connectionOf(address.account) : undefined;
    if (!address || !connection) return undefined;
    const threadId = this.bindings.threadOf(sessionId);
    return { address, connection, chatId: address.chatId, ...(threadId ? { threadId } : {}) };
  }

  isGroup(sessionId: string): boolean {
    return this.bindings.addressOf(sessionId)?.chatType === 'group';
  }

  historyReader(sessionId: string) {
    return this.turnTracker.historyReader(sessionId);
  }

  /** The chat-reading tools of the Riffet MCP (docs/design/channels.md「读取聊天」). */
  readonly chatReading = createChatReading(this);

  private providersChanged(): void {
    if (this.closed) return;
    let changed = false;
    for (const account of this.bindings.accounts()) {
      if (!account.enabled) continue;
      const runtime = this.runtimes.get(account.id);
      if (runtime && runtime.provider === this.provider(account.kind)) continue;
      void this.accounts.connect(account.id);
      changed = true;
    }
    if (changed) this.changed();
  }

  state(): ChannelsState {
    return {
      providers: this.deps.providers().map(item => ({
        id: item.kind,
        title: item.title ?? { en: item.kind.slice(item.kind.lastIndexOf('/') + 1) },
        register: Boolean(item.register),
        fields: item.meta?.fields ?? [],
        capabilities: item.capabilities,
        ...(item.meta?.card ? { card: item.meta.card } : {}),
        ...(item.meta?.hints ? { hints: item.meta.hints } : {}),
      })),
      accounts: this.bindings.accounts().map(account => this.accounts.info(account)),
      identities: this.identities.list(),
      chats: this.bindings.chats(),
      grants: this.bindings.grants(),
      requests: this.access.list(),
      bindCandidates: this.identities.candidates(),
    };
  }

  createAccount(input: ChannelAccountInput): Promise<ChannelAccountInfo> { return this.accounts.createAccount(input); }
  /** A saved credential's value, for the reveal route (`routes/secrets.ts`); undefined when none is saved. */
  secret(accountId: string, key: string): string | undefined { this.accounts.account(accountId); return this.accounts.readSecrets(accountId)[key] || undefined; }
  updateAccount(id: string, patch: Partial<ChannelAccountInput>): Promise<ChannelAccountInfo> { return this.accounts.updateAccount(id, patch); }
  async deleteAccount(id: string): Promise<void> {
    await this.accounts.deleteAccount(id);
    this.identities.clearCandidates(id);
    this.access.forgetAccount(id);
    for (const key of this.held.keys()) if (key.startsWith(`${id}:`)) this.held.delete(key);
  }
  health(id: string, refresh = false): Promise<ChannelHealth> { return this.accounts.health(id, refresh); }
  startRegistration(input: ChannelRegistrationInput): Promise<ChannelRegistration> { return this.accounts.startRegistration(input); }
  registration(id: string): ChannelRegistrationState { return this.accounts.registration(id); }
  cancelRegistration(id: string): void { this.accounts.cancelRegistration(id); }

  bindCode(accountId: string): ChannelBindCode { this.accounts.account(accountId); return this.identities.issueCode(accountId); }
  decideBindCandidate(id: string, input: ChannelBindCandidateDecision): void {
    if (input.decision !== 'confirm' && input.decision !== 'dismiss') throw new AppError('INVALID_INPUT', 'decision must be confirm or dismiss');
    const item = this.identities.takeCandidate(id);
    if (!item) throw new AppError('CHANNEL_BIND_CANDIDATE_NOT_FOUND', 'This binding request has expired or was already handled', 404);
    if (input.decision === 'confirm') {
      this.accounts.account(item.view.account);
      // Persist dedupe on the triggering message so a restart or redelivery cannot replay it as a new turn.
      this.bindings.claim(`${item.view.account}:${item.message.messageId}`, Date.now());
      const name = item.view.name ?? this.deps.owner.get().name;
      this.identities.bindKnown(item.view.account, { id: item.view.userId, ...(name ? { name } : {}) });
      this.touch(item.message, this.bindings.chat(chatKey(item.view.account, item.message.address.chatId)));
      const connection = this.connectionOf(item.view.account);
      if (connection) void this.reply(connection, item.message.address, item.message.anchor, REPLY.bound);
    }
    this.changed();
  }
  unbind(identityId: string): void {
    if (!this.identities.remove(identityId)) throw new AppError('CHANNEL_IDENTITY_NOT_FOUND', 'No such bound account', 404);
    this.changed();
  }

  /** The rules a chat save asks for: `rules`, over the older `projectId` and `flat` inputs (an assistant project there is the personal assistant as handler). */
  private chatPatchOf(chat: ChannelChat, input: ChannelChatInput): ChannelRulesPatch {
    const patch: ChannelRulesPatch = { ...(input.rules ?? {}) };
    if (input.projectId !== undefined && patch.projectId === undefined) {
      const project = typeof input.projectId === 'string' && input.projectId ? this.projectOf(input.projectId) : undefined;
      if (project?.system === 'assistant' && project.agentMemberId && chat.chatType === 'p2p' && patch.handler === undefined) {
        patch.handler = { kind: 'member', memberId: project.agentMemberId };
        patch.projectId = null;
      } else patch.projectId = input.projectId || null;
    }
    if (input.flat !== undefined && patch.sessions === undefined) patch.sessions = input.flat ? 'chat' : null;
    return patch;
  }

  patchChat(key: string, input: ChannelChatInput): ChannelChat {
    const chat = this.bindings.chat(key);
    if (!chat) throw new AppError('CHANNEL_CHAT_NOT_FOUND', 'No such chat', 404);
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new AppError('INVALID_INPUT', 'A JSON object is required');
    const { next, touched } = applyRulesPatch(chat.rules as StoredRules, this.chatPatchOf(chat, input));
    // A chat names a project or a handler against the other half the bot may hold, so the pair is checked as it will run.
    const bot = accountRules(this.accounts.account(chat.account));
    this.checks.validate({ ...next, projectId: next.projectId ?? bot.projectId, handler: next.handler ?? bot.handler }, touched);
    if (touched.has('trigger')) this.checks.assertTriggerFree(this.accounts.account(chat.account), { chat: { ...chat, rules: next as ChannelChat['rules'] } }, chat.chatId);
    const updated = this.bindings.setChatRules(key, next)!;
    this.changed();
    this.releaseHeld(chat.account, key);
    return updated;
  }

  deleteChat(key: string): void {
    if (!this.bindings.removeChat(key)) throw new AppError('CHANNEL_CHAT_NOT_FOUND', 'No such chat', 404);
    this.held.delete(key);
    this.changed();
  }

  removeGrant(id: string): void {
    if (!this.bindings.removeGrant(id)) throw new AppError('CHANNEL_GRANT_NOT_FOUND', 'No such grant', 404);
    this.changed();
  }

  /** The Web's yes or no to a request; approving sends the held message. */
  decideRequest(id: string, input: ChannelAccessDecision): void {
    if (input?.decision !== 'approve' && input?.decision !== 'deny') throw new AppError('INVALID_INPUT', 'decision must be approve or deny');
    if (input.scope !== undefined && input.scope !== 'chat' && input.scope !== 'account') throw new AppError('INVALID_INPUT', 'scope must be chat or account');
    if (!this.access.decide(id, input.decision, input.scope ?? 'chat')) throw new AppError('CHANNEL_REQUEST_NOT_FOUND', 'This request was already decided or has expired', 404);
  }

  /** Sends what was held for want of a project, now that the rules of the bot or chat may name one. */
  private releaseHeld(account: string, onlyKey?: string): void {
    const connection = this.connectionOf(account);
    for (const [key, entry] of [...this.held]) {
      if (!key.startsWith(`${account}:`) || (onlyKey && key !== onlyKey)) continue;
      if (Date.now() - entry.at >= HOLD_MS) { this.held.delete(key); continue; }
      const chat = this.bindings.chat(key);
      if (!chat || !connection) continue;
      const routed = matchChannelRoute(entry.message.text, this.rulesOf(chat).routes);
      if ('problem' in this.resolve(entry.message, chat, routed?.route)) continue;
      this.held.delete(key);
      // The rules that named a project may also have closed the chat to the person who wrote.
      if (!this.mayUse(account, entry.message.sender.id, chat)) continue;
      void this.submit(entry.message, connection, routed);
    }
  }

  private threadAnchor(sessionId: string, address: ChannelAddress): ReplyAnchor | undefined {
    const messageId = this.bindings.anchorOf(sessionId);
    return messageId ? { messageId, inThread: address.chatType === 'group' } : undefined;
  }

  private reply(connection: ChannelConnection, address: ChannelAddress, anchor: ReplyAnchor | undefined, text: string): Promise<unknown> {
    return connection.send(address, text, anchor).catch(error => console.warn('[channels] reply failed', errorMessage(error)));
  }

  private rulesOf(chat: ChannelChat | undefined, account: string = chat!.account): ChannelRules {
    return effectiveRules(this.accounts.account(account), chat);
  }

  private touch(m: InboundMessage, existing: ChannelChat | undefined): ChannelChat {
    const name = m.address.chatName?.trim();
    const peerId = m.address.chatType === 'p2p' ? m.sender.id : undefined;
    if (existing && (!name || existing.name === name) && (!peerId || existing.peerId === peerId)) return existing;
    const chat = this.bindings.touchChat(m.account, m.address.chatId, m.address.chatType, { ...(name ? { name } : {}), ...(peerId ? { peerId } : {}) });
    this.changed();
    return chat;
  }

  /** Whether a group message is for this bot under the chat's `trigger`. */
  private triggered(rules: ChannelRules, m: InboundMessage): boolean {
    if (m.mentionsBot) return true;
    switch (rules.trigger) {
      case 'mention': return false;
      case 'topic': return m.inThread && m.mentionsOthers === false && this.bindings.hasBoundTopic(m.address, rules.sessions === 'chat', m.threadId);
      case 'ambient': return m.mentionsOthers === false;
      case 'all': return true;
    }
  }

  /** Whether a person who is not bound may use this chat now. */
  private mayUse(account: string, userId: string, chat: ChannelChat): boolean {
    if (this.identities.isBound(account, userId)) return true;
    // A private chat is one person's: a card forwarded out of it gives nobody else a say there.
    if (chat.chatType === 'p2p' && chat.peerId !== userId) return false;
    const rules = this.rulesOf(chat);
    const mode = chat.chatType === 'p2p' ? rules.access : rules.groupAccess;
    return mode === 'open' || (mode === 'request' && this.access.granted(account, userId, chat.key));
  }

  private async inbound(m: InboundMessage): Promise<void> {
    const runtime = this.runtimes.get(m.account);
    const connection = runtime?.connection;
    if (this.closed || !runtime || !connection) return;
    runtime.status = { ...runtime.status, lastEventAt: new Date().toISOString() };
    const key = `${m.account}:${m.messageId}`;
    const now = Date.now();
    for (const [name, at] of this.recent) if (now - at > DEDUPE_WINDOW_MS) this.recent.delete(name);
    if (this.recent.has(key)) return;
    this.recent.set(key, now);
    if (m.sender.bot) { this.bindings.claim(key, now); return; }
    const command = parseCommand(m.text);
    const bound = this.identities.isBound(m.account, m.sender.id);
    if (!bound && command?.name === 'bind' && m.address.chatType === 'p2p') {
      if (!this.bindings.claim(key, now)) return;
      if (this.identities.redeem(m.account, command.code, m.sender)) { this.touch(m, this.bindings.chat(chatKey(m.account, m.address.chatId))); this.changed(); await this.reply(connection, m.address, m.anchor, REPLY.bound); }
      else await this.reply(connection, m.address, m.anchor, REPLY.bindFailed);
      return;
    }
    const account = this.bindings.accounts().find(item => item.id === m.account);
    if (!account) return;
    let chat = this.bindings.chat(chatKey(m.account, m.address.chatId));
    const rules = effectiveRules(account, chat);
    if (m.address.chatType === 'group' && !this.triggered(rules, m)) return;
    if (bound) this.touch(m, chat);
    else {
      const mode = m.address.chatType === 'p2p' ? rules.access : rules.groupAccess;
      if (mode === 'owners') {
        if (!this.bindings.claim(key, now)) return;
        if (m.address.chatType === 'group' && !m.mentionsBot) return;
        if (this.identities.noteCandidate(m)) this.changed();
        await this.reply(connection, m.address, m.anchor, REPLY.accessDenied);
        return;
      }
      chat = this.touch(m, chat);
      if (mode === 'request' && !this.access.granted(m.account, m.sender.id, chat.key)) {
        if (this.bindings.claim(key, now)) await this.access.ask(m, chat, connection);
        return;
      }
    }
    if (!this.bindings.claim(key, now)) return;
    await this.proceed(m);
  }

  /** Everything after the gate: commands, then the conversation. A held message of an approved request comes back through here. */
  private async proceed(m: InboundMessage): Promise<void> {
    const connection = this.connectionOf(m.account);
    const chat = this.bindings.chat(chatKey(m.account, m.address.chatId));
    if (!connection || !chat) return;
    const guest = !this.identities.isBound(m.account, m.sender.id);
    // An approved request is replayed later; the chat may have been closed to guests since.
    if (guest && !this.mayUse(m.account, m.sender.id, chat)) return;
    const rules = this.rulesOf(chat);
    const flat = rules.sessions === 'chat';
    const routed = matchChannelRoute(m.text, rules.routes);
    const slot = routed ? routeSlotKey(routed.route) : undefined;
    const conversation = this.bindings.conversation(m.address, flat, slot);
    const textForCommand = routed ? routed.rest : m.text;
    const parsed = textForCommand ? parseCommand(textForCommand) : undefined;
    if (guest && chat.chatType === 'group' && parsed) {
      const allowed = GUEST_COMMANDS.has(parsed.name) && (parsed.name !== 'new' || !conversation ||
        (conversation.initiator?.id === m.sender.id && !this.deps.store.listActiveRuns(conversation.sessionId).length));
      if (!allowed) { await this.reply(connection, m.address, m.anchor, REPLY.botOwnerOnly); return; }
    }
    const command = parsed && (!guest || GUEST_COMMANDS.has(parsed.name)) ? parsed : undefined;
    if (command) { await this.command(command, m, chat, conversation?.sessionId, connection, routed?.route); return; }
    const effectiveText = routed ? routed.rest : m.text;
    if (!effectiveText.trim() && !m.attachments.length && !m.nested) return;
    const submitKey = addressKeys(m.address, flat)[0]!;
    const busy = Boolean(this.submits.has(submitKey) || (conversation && (
      this.deps.store.listActiveRuns(conversation.sessionId).length > 0
      || this.turnTracker.hasActive(conversation.sessionId)
    )));
    const queuedAck = busy && Boolean(this.runtimes.get(m.account)?.provider?.capabilities.queuedAck);
    void connection.acknowledge(m.anchor, queuedAck ? 'queued' : 'received').catch(() => undefined);
    await this.submit(m, connection, routed, queuedAck);
  }

  private async command(command: ChannelCommand, m: InboundMessage, chat: ChannelChat, sessionId: string | undefined, connection: ChannelConnection, route?: ChannelRoute): Promise<void> {
    switch (command.name) {
      case 'bind': await this.reply(connection, m.address, m.anchor, REPLY.bound); return;
      case 'new': {
        this.bindings.unbind(m.address, this.rulesOf(chat).sessions === 'chat', route ? routeSlotKey(route) : undefined);
        await this.reply(connection, m.address, m.anchor, REPLY.newSession);
        return;
      }
      case 'stop': {
        if (!sessionId) { await this.reply(connection, m.address, m.anchor, REPLY.noSession); return; }
        try {
          if (chat.chatType === 'group' && !this.identities.isBound(m.account, m.sender.id)) {
            const run = this.turnTracker.current(sessionId);
            if (!run || groupMessage(run, m.address)?.senderId !== m.sender.id) {
              await this.reply(connection, m.address, m.anchor, run ? REPLY.turnOwnerOnly : REPLY.nothingRunning);
              return;
            }
            await this.stopRun(run);
            await this.reply(connection, m.address, m.anchor, REPLY.stopped);
          } else await this.reply(connection, m.address, m.anchor, await this.stop(sessionId) ? REPLY.stopped : REPLY.nothingRunning);
        }
        catch (error) { await this.reply(connection, m.address, m.anchor, REPLY.failed(errorMessage(error))); }
        return;
      }
      case 'status': await this.reply(connection, m.address, m.anchor, this.statusText(m, chat, sessionId, route)); return;
      case 'model': await this.models.askModel(m, sessionId, connection); return;
      case 'help': await this.showHelp(m, chat, connection); return;
    }
  }

  private helpRoutes(chat: ChannelChat): HelpRouteEntry[] {
    return (this.rulesOf(chat).routes ?? []).map(route => ({
      usage: route.prefix,
      description: this.handlerLabel(route.handler),
    }));
  }

  private handlerLabel(handler: ChannelHandler): string {
    if (handler.kind === 'member') {
      const member = this.deps.team?.()?.find(handler.memberId);
      return member?.name ?? '成员不可用';
    }
    return handler.backendId ?? '默认 Agent';
  }

  private async showHelp(m: InboundMessage, chat: ChannelChat, connection: ChannelConnection): Promise<void> {
    const routes = this.helpRoutes(chat);
    if (this.runtimes.get(m.account)?.provider?.capabilities.actions === 'none') {
      await this.reply(connection, m.address, m.anchor, helpText(routes));
      return;
    }
    try {
      const ref = this.addRef({ kind: 'panel', account: m.account, address: m.address, anchor: m.anchor, at: Date.now() });
      await connection.showPanel(m.address, { kind: 'command-panel', ref, ...panelContent(routes) }, m.anchor);
    } catch { await this.reply(connection, m.address, m.anchor, helpText(routes)); }
  }

  private pressCommand(a: InboundAction, entry: Extract<RefEntry, { kind: 'panel' }>): ActionReply {
    const command = commandOfAction(a.action);
    const connection = this.connectionOf(a.account);
    if (!command || !connection) return {};
    const m: InboundMessage = {
      account: a.account, messageId: `action:${a.eventId}`, address: entry.address, sender: { id: a.operator.id }, text: `/${command.name}`,
      attachments: [], mentionsBot: true, inThread: Boolean(entry.address.threadKey), anchor: entry.anchor ?? { messageId: '', inThread: false },
    };
    const chat = this.bindings.chat(chatKey(m.account, m.address.chatId)) ?? this.bindings.touchChat(m.account, m.address.chatId, m.address.chatType);
    const sessionId = this.bindings.conversation(m.address, this.rulesOf(chat).sessions === 'chat')?.sessionId;
    void this.command(command, m, chat, sessionId, connection).catch(error => console.warn('[channels] command failed', errorMessage(error)));
    return {};
  }

  private statusText(m: InboundMessage, chat: ChannelChat, sessionId: string | undefined, route?: ChannelRoute): string {
    const lines: string[] = [];
    const rules = this.rulesOf(chat);
    const plan = this.resolve(m, chat, route);
    const handler = route?.handler ?? rules.handler;
    lines.push(`${route ? `路由 ${route.prefix} 承接` : '承接'}：${this.handlerLabel(handler)}`);
    const projectId = 'problem' in plan ? (route?.projectId ?? rules.projectId) : plan.projectId;
    lines.push(`项目：${(projectId ? this.projectOf(projectId)?.name : undefined) ?? (!('problem' in plan) && plan.kind === 'member' && plan.workspace ? '新建任务目录' : '未选择')}`);
    if (sessionId) {
      try {
        const session = this.deps.store.getSession(sessionId);
        const phase = this.deps.nativeBackends.status(sessionId).phase;
        const readableModel = this.models.modelName(session) ?? session.model;
        lines.push(`会话：${session.displayTitle ?? session.title}`, `状态：${phase === 'busy' ? '进行中' : phase === 'attention' ? '等待回答' : '空闲'}`, `模型：${[session.backendId, readableModel].filter(Boolean).join(' · ') || '默认'}`);
      } catch { lines.push('会话：已不存在'); }
    } else lines.push('会话：新消息会开新会话');
    if (!route && rules.routes?.length) lines.push(`触发路由：${rules.routes.map(item => `${item.prefix}→${this.handlerLabel(item.handler)}`).join('，')}`);
    if (chat.chatType === 'group') lines.push(rules.sessions === 'chat' ? '整群共用一个会话' : '按话题分会话');
    return lines.join('\n');
  }

  private projectOf(id: string): Project | undefined { try { return this.deps.store.getProject(id); } catch { return undefined; } }

  /** Where this message runs and who takes it, by the chat's rules (or a matched trigger route); `problem` says what is missing. */
  private resolve(m: InboundMessage, chat: ChannelChat, route?: ChannelRoute): Resolution {
    const rules = this.rulesOf(chat);
    const handler = route?.handler ?? rules.handler;
    const ruleProjectId = route?.projectId ?? rules.projectId;
    if (handler.kind === 'agent') {
      const project = ruleProjectId ? this.projectOf(ruleProjectId) : undefined;
      return project && !project.archivedAt && !project.system ? { kind: 'agent', projectId: project.id, handler } : { problem: 'project' };
    }
    const member = this.deps.team?.()?.find(handler.memberId);
    if (!member || member.archivedAt) return { problem: 'handler' };
    // Only the bound person's own private chat is a private context; a group, or anyone else, sees none of the member's memory.
    const priv = m.address.chatType === 'p2p' && this.identities.isBound(m.account, m.sender.id);
    if (member.scope.kind === 'project') {
      const projectId = ruleProjectId && this.checks.inScope(member.scope.projectIds ?? [], ruleProjectId) ? ruleProjectId : member.projectId;
      const project = this.projectOf(projectId);
      return project && !project.archivedAt ? { kind: 'member', member, handler, projectId, workspace: false, private: priv } : { problem: 'project' };
    }
    if (!priv) return { kind: 'member', member, handler, workspace: true, private: false };
    const home = this.projectOf(member.projectId);
    return home && !home.archivedAt ? { kind: 'member', member, handler, projectId: home.id, workspace: false, private: true } : { problem: 'handler' };
  }

  private submit(m: InboundMessage, connection: ChannelConnection, routed?: { route: ChannelRoute; rest: string }, queuedAck = false): Promise<void> {
    const chat = this.bindings.chat(chatKey(m.account, m.address.chatId));
    const key = addressKeys(m.address, chat ? this.rulesOf(chat).sessions === 'chat' : false)[0]!;
    const next = (this.submits.get(key) ?? Promise.resolve()).then(() => this.submitNow(m, connection, routed, queuedAck));
    this.submits.set(key, next);
    void next.finally(() => { if (this.submits.get(key) === next) this.submits.delete(key); });
    return next;
  }

  /** The session a plan opens, with the rules' own choices first; an explicit Agent choice the backend refuses gives way to the defaults. */
  private async sessionInputFor(plan: Plan, reserved?: Project): Promise<NativeSessionInput> {
    const { backendId, profileId, model, permissionMode } = plan.handler;
    const explicit = { ...(backendId ? { backendId } : {}), ...(profileId ? { backendProfileId: profileId } : {}), ...(model ? { model } : {}), ...(permissionMode ? { approval: permissionMode } : {}) };
    // A stale backend, profile or model gives way to the defaults; the permission mode does not, so a refused one fails.
    const kept = permissionMode ? { approval: permissionMode } : {};
    const fallback = <T>(first: Promise<T>, retry: () => Promise<T>) => first.catch(error => backendId || profileId || model ? retry() : Promise.reject(error));
    if (plan.kind === 'agent') {
      const base = { projectId: plan.projectId, agentMemberId: null };
      return fallback(resolveNativeSessionInput(this.deps, { ...base, ...explicit }, undefined), () => resolveNativeSessionInput(this.deps, { ...base, ...kept }, undefined));
    }
    // A member's own defaults are its `target`.
    const { member } = plan;
    const base = { ...(plan.projectId ? { projectId: plan.projectId } : {}), agentMemberId: member.id };
    return fallback(
      resolveNativeSessionInput(this.deps, { ...base, ...explicit }, undefined, reserved),
      () => resolveNativeSessionInput(this.deps, { ...base, ...kept }, undefined, reserved),
    );
  }

  private async submitNow(m: InboundMessage, connection: ChannelConnection, routed?: { route: ChannelRoute; rest: string }, queuedAck = false): Promise<void> {
    const { store, dispatch, nativeBackends, sessionCommands, taskWorkspaces } = this.deps;
    const key = anchorKey(m.address, m.messageId);
    let created: string | undefined;
    let flat = false;
    const slot = routed ? routeSlotKey(routed.route) : undefined;
    try {
      const chat = this.bindings.chat(chatKey(m.account, m.address.chatId))!;
      flat = this.rulesOf(chat).sessions === 'chat';
      const plan = this.resolve(m, chat, routed?.route);
      const existing = this.bindings.conversation(m.address, flat, slot);
      let session = existing ? (() => { try { return store.getSession(existing.sessionId); } catch { return undefined; } })() : undefined;
      // The last message the conversation admitted, read before this one becomes the anchor.
      let previous = session && existing?.anchorMessageId ? { id: existing.anchorMessageId, ...(existing.anchorAt ? { at: existing.anchorAt } : {}) } : undefined;
      if (!session && 'problem' in plan) { await this.hold(m, chat, plan.problem, connection); return; }
      if (m.attachments.length > MAX_ATTACHMENTS) throw new AppError('TOO_MANY_ATTACHMENTS', `Use at most ${MAX_ATTACHMENTS} attachments`);
      const request = m.address.chatType === 'group' && this.runtimes.get(m.account)?.provider?.meta?.card?.mentionOnComplete
        ? createHash('sha256').update(key).digest('hex').slice(0, 12) : undefined;
      const history: MentionHistory | undefined = request && (m.threadId || flat)
        ? { threadId: m.threadId, before: m.time ?? new Date().toISOString(), people: [] } : undefined;
      const bodyText = routed ? routed.rest : m.text;
      const ownerLocale = this.deps.settings.getSettings().assistant?.locale;
      const lang = resolvePromptLanguage({ text: bodyText, ownerLocale, fallback: 'en' });
      const [channelMessage, material] = await Promise.all([
        messageContext(m, connection, session ? existing : undefined, {
          request, chatName: chat.name, senderName: m.address.chatType === 'p2p' ? this.bindings.identity(m.account, m.sender.id)?.name : undefined,
        }),
        gatherMaterial({
          message: m, text: bodyText, ownerLocale, connection, previous, flat, slots: MAX_ATTACHMENTS - m.attachments.length,
          participant: history && request ? (item, name) => historyRef(history, request, item, name) : undefined,
        }),
      ]);
      if (channelMessage.chatName && !chat.name) this.bindings.touchChat(m.account, chat.chatId, chat.chatType, { name: channelMessage.chatName });
      const anchor = {
        messageId: m.anchor.messageId, at: m.time, threadId: m.threadId,
        initiator: session ? existing?.initiator : { id: channelMessage.senderId, name: channelMessage.senderName },
      };
      const projectId = session?.projectId ?? (!('problem' in plan) ? plan.projectId : undefined);
      // The sender's own attachments must all arrive; a file read from the chat is left out if it fails.
      const attachmentIds = [...await this.upload(m.attachments, projectId), ...await this.upload(material.files, projectId, true)];
      const effectiveLang = material.lang ?? lang;
      const input = {
        text: promptOf(bodyText, material, m.attachments.length > 0, effectiveLang) || (effectiveLang === 'zh' ? '请查看附件' : 'Please check the attachments.'),
        attachmentIds, context: [], channelMessage,
      };
      this.anchors.set(key, { anchor: m.anchor, history, ...(queuedAck ? { queuedAck: true } : {}) });
      if (!session) {
        if ('problem' in plan) throw new AppError('INVALID_PROJECT', 'Choose a project');
        const sessionId = randomUUID();
        // Only the bound person's own private chat is private; anywhere else others read the replies or write the prompts.
        const shared = !(m.address.chatType === 'p2p' && this.identities.isBound(m.account, m.sender.id));
        const origin = { kind: 'channel' as const, channel: { kind: this.accounts.account(m.account).kind, account: m.account, chatId: m.address.chatId, ...(shared ? { audience: 'public' as const } : {}) } };
        this.bindings.bind(m.address, flat, sessionId, anchor, slot);
        created = sessionId;
        let run: Run;
        if (plan.kind === 'member' && plan.workspace) {
          run = (await taskWorkspaces.create(
            { clientSessionId: sessionId, commandId: m.messageId, requestDigest: taskWorkspaceRequestDigest({ sessionId, commandId: m.messageId }), text: input.text },
            async project => ({ ...(await this.sessionInputFor(plan, project)), origin }),
            async () => input,
          )).run;
        } else {
          const sessionInput = { ...(await this.sessionInputFor(plan)), origin };
          run = store.transaction(() => store.createNativeSubmission(sessionId, sessionInput, m.messageId, input)).run;
        }
        dispatch.kick();
        this.turnTracker.track(run);
      } else {
        // Switching via a route prefix also activates that route's session for subsequent unprefixed follow-ups.
        if (slot) this.bindings.bind(m.address, flat, session.id, anchor, slot);
        else this.bindings.setAnchor(session.id, m.address.chatId, anchor);
        if (!queuedAck && this.runtimes.get(m.account)?.provider?.capabilities.queuedAck
          && (store.listActiveRuns(session.id).length > 0 || this.turnTracker.hasActive(session.id))) {
          queuedAck = true;
          this.anchors.set(key, { anchor: m.anchor, history, queuedAck: true });
          void connection.acknowledge(m.anchor, 'queued').catch(() => undefined);
        }
        const found = store.findRunByCommand(session.id, m.messageId);
        const run = found ? store.acceptNativeRun(session.id, m.messageId, input, found.native!.config) : (() => {
          sessionCommands.admit(session!);
          nativeBackends.assertAvailable(session!);
          return store.acceptNativeRun(session!.id, m.messageId, input, { model: session!.model, mode: session!.mode, approval: session!.approval });
        })();
        dispatch.kick();
        this.turnTracker.track(run);
      }
      this.changed();
    } catch (error) {
      this.anchors.delete(key);
      if (created) this.bindings.unbind(m.address, flat, slot);
      void connection.acknowledge(m.anchor, 'failed').catch(() => undefined);
      await this.reply(connection, m.address, m.anchor, REPLY.failed(error instanceof AppError && error.statusCode < 500 ? error.message : '服务暂时不可用'));
    }
  }

  /** No project (or no usable member) yet: say so, and keep the message for ten minutes in case the rules are set meanwhile. */
  private async hold(m: InboundMessage, chat: ChannelChat, problem: 'project' | 'handler', connection: ChannelConnection): Promise<void> {
    const now = Date.now();
    for (const [key, entry] of this.held) if (now - entry.at >= HOLD_MS) this.held.delete(key);
    this.held.set(chat.key, { message: m, at: now });
    await this.reply(connection, m.address, m.anchor, problem === 'project' ? REPLY.projectRequiredInRiffet : REPLY.handlerUnavailable);
  }

  /** Attachments go to the project the conversation runs in; without one yet (a fresh task workspace) they are kept on their own. */
  private async upload(attachments: InboundAttachment[], projectId: string | undefined, skipFailures = false): Promise<string[]> {
    if (!attachments.length) return [];
    const project = projectId ? this.deps.store.getProject(projectId) : undefined;
    const ids: string[] = [];
    for (const attachment of attachments) {
      try {
        let file;
        try { file = await attachment.download(); }
        catch (error) { throw new AppError('ATTACHMENT_UNAVAILABLE', `An attachment could not be downloaded: ${errorMessage(error)}`); }
        if (file.data.byteLength > MAX_ATTACHMENT_BYTES) throw new AppError('ATTACHMENT_TOO_LARGE', 'An attachment is larger than 24 MB');
        ids.push((await this.deps.workspace.upload(project, { name: file.name, mimeType: file.mimeType, dataBase64: file.data.toString('base64') })).id);
      } catch (error) {
        if (!skipFailures) throw error;
      }
    }
    return ids;
  }

  private async stop(sessionId: string): Promise<boolean> {
    const { store, nativeBackends, dispatch } = this.deps;
    const session = store.getSession(sessionId);
    if (!store.listActiveRuns(sessionId).length) return false;
    const active = nativeBackends.status(sessionId).activeTurn;
    const nativeSessionId = active?.nativeSessionId ?? session.nativeSessionId;
    if (!nativeSessionId) return false;
    await dispatch.interrupt(sessionId, { requestId: randomUUID(), nativeSessionId, ...(active ? { turnId: active.turnId } : {}) });
    return true;
  }

  private async stopRun(run: Run): Promise<void> {
    // A queued card can cross the dispatch fence between the click and the stop.
    await this.deps.dispatch.interrupt(run.sessionId, { requestId: randomUUID(), commandId: run.commandId });
  }

  private addRef(entry: RefEntry): string {
    const now = Date.now();
    for (const [ref, item] of this.refs) if ('at' in item && now - item.at > REF_TTL_MS) this.refs.delete(ref);
    const ref = randomBytes(9).toString('base64url');
    this.refs.set(ref, entry);
    return ref;
  }

  private async action(a: InboundAction): Promise<ActionReply> {
    if (this.closed) return { toast: { tone: 'warning', text: '服务正在关闭' } };
    const bound = this.identities.isBound(a.account, a.operator.id);
    const entry = this.refs.get(a.ref);
    if (!entry || entry.account !== a.account) return bound ? { toast: { tone: 'info', text: '这张卡片已失效' } } : { toast: { tone: 'error', text: '没有权限' } };
    // Group guests must also own the specific turn, checked after resolving the live action.
    if (!bound && !((entry.kind === 'stop' || entry.kind === 'interaction') && this.guestOf(entry.sessionId, a))) return { toast: { tone: 'error', text: '没有权限' } };
    if (!this.bindings.claim(`${a.account}:action:${a.eventId}`)) return {};
    if (entry.kind === 'stop') {
      let run: Run | undefined;
      try { run = this.deps.store.getRun(entry.runId); } catch { run = undefined; }
      if (!run || isTerminalRun(run)) return { toast: { tone: 'info', text: '这个回合已结束' } };
      const address = this.bindings.addressOf(entry.sessionId);
      if (!bound && address?.chatType === 'group' && groupMessage(run, address)?.senderId !== a.operator.id) return { toast: { tone: 'error', text: REPLY.turnOwnerOnly } };
      void this.stopRun(run).catch(error => this.notify(entry.sessionId, REPLY.failed(errorMessage(error))));
      return { toast: { tone: 'info', text: REPLY.stopped } };
    }
    if (entry.kind === 'access') return this.access.press(a, entry);
    if (entry.kind === 'panel') return this.pressCommand(a, entry);
    if (entry.kind === 'model') return this.models.pressModel(a, a.ref, entry);
    return this.answer(a, entry, bound);
  }

  /** Whether the operator may use the chat this session answers in. */
  private guestOf(sessionId: string, a: InboundAction): boolean {
    const address = this.bindings.addressOf(sessionId);
    const chat = address && this.bindings.chat(chatKey(address.account, address.chatId));
    return Boolean(chat && chat.account === a.account && this.mayUse(a.account, a.operator.id, chat));
  }

  private async answer(a: InboundAction, entry: Extract<RefEntry, { kind: 'interaction' }>, bound: boolean): Promise<ActionReply> {
    const { nativeBackends, sessionLock, store } = this.deps;
    const current = nativeBackends.status(entry.sessionId).interaction;
    const follow = this.follows.get(entry.sessionId);
    if (!current || current.id !== entry.interactionId || current.revision !== entry.revision) {
      if (follow) this.turnTracker.syncInteraction(follow, current);
      return { toast: { tone: 'warning', text: '已在其他端处理' } };
    }
    // Permissions always need a bound identity. A group guest may answer their own question.
    if (!bound && current.kind !== 'question' && current.kind !== 'choice') return { toast: { tone: 'error', text: REPLY.approvalOwnerOnly } };
    const address = this.bindings.addressOf(entry.sessionId);
    if (!bound && address?.chatType === 'group' && groupMessage(this.turnTracker.current(entry.sessionId), address)?.senderId !== a.operator.id) {
      return { toast: { tone: 'error', text: REPLY.turnOwnerOnly } };
    }
    const key = answerKey(entry.interactionId, entry.revision);
    if (follow?.answered.has(key)) return { toast: { tone: 'info', text: '已提交过' } };
    follow?.answered.add(key);
    const otherText = a.otherText?.trim() || undefined;
    const selectedIds = otherText && !current.multiple ? undefined : a.selectedIds;
    let slow = false;
    const pending = (async (): Promise<'sent' | 'uncertain' | 'failed'> => {
      try {
        const result = await sessionLock.withSession(entry.sessionId, () => nativeBackends.respondInteraction(store.getSession(entry.sessionId), {
          interactionId: entry.interactionId, revision: entry.revision, requestId: a.eventId, action: a.action,
          ...(selectedIds ? { selectedIds } : {}), ...(otherText !== undefined ? { otherText } : {}),
        }));
        if (result.status !== 'uncertain') return 'sent';
        if (slow) this.notify(entry.sessionId, UNCERTAIN_TEXT);
        return 'uncertain';
      } catch (error) {
        this.follows.get(entry.sessionId)?.answered.delete(key);
        this.notify(entry.sessionId, REPLY.failed(errorMessage(error)));
        return 'failed';
      }
    })();
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([pending, new Promise<'slow'>(resolve => { timer = setTimeout(() => resolve('slow'), ANSWER_WAIT_MS); timer.unref?.(); })]);
    clearTimeout(timer);
    if (outcome === 'slow') slow = true;
    if (outcome === 'failed') return { toast: { tone: 'error', text: '没有提交' } };
    return {
      toast: outcome === 'uncertain' ? { tone: 'warning', text: UNCERTAIN_TEXT } : { tone: 'success', text: '已提交' },
      redraw: this.turnTracker.interactionView(current, a.ref, { outcome: 'answered' }),
    };
  }

  private notify(sessionId: string, text: string): void {
    const address = this.bindings.addressOf(sessionId);
    const connection = address && this.connectionOf(address.account);
    if (address && connection) void connection.send(address, text, this.threadAnchor(sessionId, address)).catch(() => undefined);
  }

  private syncInteraction(follow: SessionFollow, next: NativeInteraction | undefined): void {
    this.turnTracker.syncInteraction(follow, next);
  }
}
