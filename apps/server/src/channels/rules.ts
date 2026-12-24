import type { ChannelAccess, ChannelAgentChoice, ChannelChat, ChannelHandler, ChannelRoute, ChannelRulesPatch, ChannelSessions, ChannelTrigger } from '../../../../packages/contracts/src/channels.js';
import { isNativeBackendId } from '../backends/registry.js';
import { AppError } from '../errors.js';
import { effectiveRules, mergeCardPatch, type CardPatch, type StoredAccount, type StoredRules } from './bindings.js';
import { MAX_CHANNEL_ROUTES, routePrefixKey, validateRoutePrefix } from './routing.js';
import type { ChannelSharedState } from './shared.js';

/*
 * Rules of a bot or a chat (docs/design/channels.md「承接与规则」): reading a patch, checking what it
 * names, and the one-bot-per-group limit on triggers that cover the whole group without an @.
 */

const MAX_ID_LEN = 200;

const CARD_FIELDS = ['header', 'process', 'stopButton', 'mentionOnComplete'] as const;
const FOOTER_FIELDS = ['model', 'changes', 'context', 'elapsed'] as const;

export function validCard(value: unknown): CardPatch {
  const record = (item: unknown, fields: readonly string[], where: string): Record<string, boolean> => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw new AppError('INVALID_CHANNEL_CARD', `card${where} must be an object`);
    const out: Record<string, boolean> = {};
    for (const [key, flag] of Object.entries(item)) {
      if (key === 'footer' && !where) continue;
      if (!fields.includes(key) || typeof flag !== 'boolean') throw new AppError('INVALID_CHANNEL_CARD', `card${where}.${key} must be a boolean`);
      out[key] = flag;
    }
    return out;
  };
  const top = record(value, CARD_FIELDS, '');
  const footer = (value as { footer?: unknown }).footer;
  return { ...top, ...(footer === undefined ? {} : { footer: record(footer, FOOTER_FIELDS, '.footer') }) };
}

const TRIGGERS: readonly ChannelTrigger[] = ['mention', 'topic', 'ambient', 'all'];
const SESSIONS: readonly ChannelSessions[] = ['topic', 'chat'];
const ACCESS: readonly ChannelAccess[] = ['owners', 'request', 'open'];
const RULE_KEYS = ['projectId', 'handler', 'routes', 'trigger', 'sessions', 'access', 'groupAccess', 'card'] as const;

function oneOf<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw new AppError('INVALID_CHANNEL_RULES', `${name} is invalid`);
  return value as T;
}
function optionalText(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > MAX_ID_LEN) throw new AppError('INVALID_CHANNEL_RULES', `${name} is invalid`);
  return value.trim() || undefined;
}

function readHandler(value: unknown): ChannelHandler {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new AppError('INVALID_CHANNEL_RULES', 'handler is invalid');
  const item = value as Record<string, unknown>;
  if (item.kind === 'member') {
    const memberId = optionalText(item.memberId, 'handler.memberId');
    if (!memberId) throw new AppError('INVALID_CHANNEL_RULES', 'handler.memberId is required');
    return { kind: 'member', memberId, ...readChoice(item) };
  }
  if (item.kind !== 'agent') throw new AppError('INVALID_CHANNEL_RULES', 'handler.kind is invalid');
  return { kind: 'agent', ...readChoice(item) };
}

/** The Agent, provider, model and permission a handler names, either kind. */
function readChoice(item: Record<string, unknown>): ChannelAgentChoice {
  const out: ChannelAgentChoice = {};
  for (const key of ['backendId', 'profileId', 'model', 'permissionMode'] as const) {
    const text = optionalText(item[key], `handler.${key}`);
    if (text) out[key] = text;
  }
  if (out.backendId && !isNativeBackendId(out.backendId)) throw new AppError('INVALID_BACKEND', 'Choose a supported agent');
  return out;
}

function readRoutes(value: unknown): ChannelRoute[] | undefined {
  if (!Array.isArray(value)) throw new AppError('INVALID_CHANNEL_RULES', 'routes must be an array');
  if (value.length > MAX_CHANNEL_ROUTES) throw new AppError('INVALID_CHANNEL_RULES', `Use at most ${MAX_CHANNEL_ROUTES} trigger routes`);
  const seen = new Set<string>();
  const out: ChannelRoute[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new AppError('INVALID_CHANNEL_RULES', 'route is invalid');
    const item = raw as Record<string, unknown>;
    const prefix = validateRoutePrefix(item.prefix);
    const key = routePrefixKey(prefix);
    if (seen.has(key)) throw new AppError('INVALID_CHANNEL_RULES', `Duplicate route prefix "${prefix}"`);
    seen.add(key);
    const handler = readHandler(item.handler);
    const projectId = optionalText(item.projectId, 'route.projectId');
    out.push({ prefix, handler, ...(projectId ? { projectId } : {}) });
  }
  return out.length ? out : undefined;
}

/** `current` with `patch` applied; `null` puts a key back (a bot: its default, a chat: the bot's value). Nothing is checked against the store here. */
export function applyRulesPatch(current: StoredRules, patch: ChannelRulesPatch | undefined): { next: StoredRules; touched: Set<string> } {
  const touched = new Set<string>();
  if (patch === undefined) return { next: current, touched };
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) throw new AppError('INVALID_CHANNEL_RULES', 'rules must be an object');
  const next: StoredRules = { ...current };
  for (const key of Object.keys(patch)) if (!(RULE_KEYS as readonly string[]).includes(key)) throw new AppError('INVALID_CHANNEL_RULES', `${key} is not a rule`);
  const put = <K extends Exclude<keyof StoredRules, 'card'>>(key: K, read: (value: unknown) => StoredRules[K]) => {
    const value = (patch as Record<string, unknown>)[key];
    if (value === undefined) return;
    touched.add(key);
    if (value === null || value === '') delete next[key];
    else {
      const parsed = read(value);
      if (parsed === undefined) delete next[key]; else next[key] = parsed;
    }
  };
  put('projectId', value => optionalText(value, 'projectId'));
  put('handler', readHandler);
  put('routes', readRoutes);
  put('trigger', value => oneOf(value, TRIGGERS, 'trigger'));
  put('sessions', value => oneOf(value, SESSIONS, 'sessions'));
  put('access', value => oneOf(value, ACCESS, 'access'));
  put('groupAccess', value => oneOf(value, ACCESS, 'groupAccess'));
  if (patch.card !== undefined) {
    touched.add('card');
    if (patch.card === null) delete next.card;
    else {
      const card = mergeCardPatch(current.card, validCard(patch.card));
      if (card) next.card = card; else delete next.card;
    }
  }
  return { next, touched };
}

export class ChannelRuleChecks {
  constructor(private readonly state: ChannelSharedState) {}

  /** A project a chat can run in: it exists, is open, and is not one of the system's. */
  requireProject(id: string): void {
    const project = this.state.projectOf(id);
    if (!project || project.archivedAt || project.system) throw new AppError('INVALID_PROJECT', 'Choose an open project');
  }

  /** Checks what a save of `next` names; only what the patch touched is checked, so an old rule that went stale does not block an unrelated edit. */
  validate(next: StoredRules, touched: ReadonlySet<string>): void {
    if (touched.has('projectId') && next.projectId) this.requireProject(next.projectId);
    if (touched.has('handler') || touched.has('projectId')) this.validateHandler(next.handler, next.projectId);
    if (touched.has('routes')) {
      for (const route of next.routes ?? []) {
        if (route.projectId) this.requireProject(route.projectId);
        this.validateHandler(route.handler, route.projectId ?? next.projectId);
      }
    }
  }

  private validateHandler(handler: ChannelHandler | undefined, projectId: string | undefined): void {
    if (handler?.kind !== 'member') return;
    const member = this.state.deps.team?.()?.find(handler.memberId);
    if (!member || member.archivedAt) throw new AppError('TEAM_MEMBER_NOT_FOUND', 'Choose a team member who is not archived', 409);
    if (member.scope.kind === 'project' && projectId && !this.inScope(member.scope.projectIds ?? [], projectId)) {
      throw new AppError('INVALID_PROJECT', "Project is outside this team member's scope", 409);
    }
  }

  inScope(projectIds: readonly string[], projectId: string): boolean {
    if (projectIds.includes(projectId)) return true;
    try { return this.state.deps.store.originChain(projectId).some(id => projectIds.includes(id)); } catch { return false; }
  }

  /** In one group, at most one of this server's bots takes chat-wide messages without an @. */
  assertTriggerFree(account: StoredAccount, candidate: { account?: StoredAccount; chat?: ChannelChat }, only?: string): void {
    const accounts = this.state.bindings.accounts().map(item => item.id === candidate.account?.id ? candidate.account : item);
    const chats = this.state.bindings.chats().map(item => item.key === candidate.chat?.key ? candidate.chat : item);
    const open = (item: ChannelChat): boolean => {
      const owner = accounts.find(entry => entry.id === item.account);
      if (!owner) return false;
      const trigger = effectiveRules(owner, item).trigger;
      return trigger === 'ambient' || trigger === 'all';
    };
    for (const chat of chats) {
      if (chat.account !== account.id || chat.chatType !== 'group' || (only && chat.chatId !== only) || !open(chat)) continue;
      const clash = chats.find(other => other.account !== account.id && other.chatId === chat.chatId && other.chatType === 'group' && open(other)
        && accounts.find(entry => entry.id === other.account)?.kind === account.kind);
      if (clash) throw new AppError('CHANNEL_TRIGGER_CONFLICT', `Another bot already replies to every message in ${chat.name ?? chat.chatId}`, 409);
    }
  }

  /** The bot's rules with `next` as what it sets. */
  accountWith(account: StoredAccount, next: StoredRules): StoredAccount {
    const { card: _card, defaultProjectId: _project, ...rest } = account;
    return { ...rest, rules: next };
  }
}
