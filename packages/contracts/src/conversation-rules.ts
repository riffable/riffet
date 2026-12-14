import type { Project, Session } from './session.js';
import type { TitleRuleOrigin } from './title-rules.js';

/**
 * 对话规则: workbench-managed instructions injected across Agent CLIs based on session,
 * agent, provider profile, model, and project conditions. Stored on the server in `AppSettings`
 * without mutating any CLI's native global configuration files.
 */

export type ConversationRuleOrigin = TitleRuleOrigin;
export type ConversationRuleScope = 'standard' | 'member' | 'all';

/**
 * Every non-empty condition must hold; within a condition, any value matches.
 * A rule with no conditions applies to every eligible conversation in its scope.
 */
export interface ConversationRuleMatch {
  /** Model selectors or glob patterns (case-insensitive, e.g. `*gemini*`, `gemini-2.5-pro`). */
  models?: string[];
  /** Agent ids (`NativeBackendId`). */
  agents?: string[];
  /** Backend profile ids (`Session.backendProfileId`). */
  profiles?: string[];
  /** Absolute directories; a project at or under one matches, and so does a worktree of one. */
  directories?: string[];
  /** Session origins (`manual` for composer-opened sessions). */
  origins?: ConversationRuleOrigin[];
}

export interface ConversationRule {
  id: string;
  name: string;
  content: string;
  /** Defaults to `true` when omitted. */
  enabled?: boolean;
  match: ConversationRuleMatch;
  /** `'standard'` (default, regular sessions), `'member'` (standing team members), or `'all'`. */
  scope?: ConversationRuleScope;
}

export const CONVERSATION_RULES_MAX = 50;
export const CONVERSATION_RULE_NAME_MAX = 80;
export const CONVERSATION_RULE_CONTENT_MAX = 8_000;
export const CONVERSATION_RULE_VALUES_MAX = 32;
/** Ceiling on total rendered rule characters injected into one conversation turn. */
export const CONVERSATION_RULE_INJECT_MAX = 24_000;
export const RULE_OFF_PREFIX = 'rule:';

/** Strips `rule:<id>` entries that only affect turn-level prompt injection, leaving CLI launch toggles (`mcp:`, `skill:`). */
export function launchExtensionsOff(items: readonly string[] | undefined): string[] | undefined {
  if (!items?.length) return undefined;
  const filtered = items.filter((item) => !item.startsWith(RULE_OFF_PREFIX));
  return filtered.length ? filtered : undefined;
}

export interface ConversationRuleContext {
  project?: Pick<Project, 'cwd' | 'system'>;
  originProject?: Pick<Project, 'cwd'>;
  /** Resolved model selector when `session.model` is unset (e.g. profile defaultModel). */
  effectiveModel?: string;
}

export type ConversationRuleSession = Pick<Session, 'backendId' | 'backendProfileId' | 'model' | 'origin' | 'agentMemberId' | 'extensionsOff'>;

/** Strips `[param=value]` suffixes from a Riffet model selector. */
export function stripModelParams(model: string): string {
  return model.replace(/\[[^\]]*\]$/, '').trim();
}

export function matchesModelPattern(pattern: string, model: string): boolean {
  const raw = pattern.trim().toLowerCase();
  if (!raw) return false;
  const full = model.trim().toLowerCase();
  if (!full) return false;
  const base = stripModelParams(full);
  if (!raw.includes('*') && !raw.includes('?')) {
    return full === raw || base === raw;
  }
  const escaped = raw.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.');
  const re = new RegExp(`^${escaped}$`);
  return re.test(base) || re.test(full);
}

/**
 * Returns all enabled rules matching [session] and [context], in priority order.
 * Quick chats (which use `quickChat.presets`) and model councils are excluded.
 */
export function matchConversationRules(
  rules: readonly ConversationRule[] | undefined,
  session: ConversationRuleSession,
  context: ConversationRuleContext,
): ConversationRule[] {
  if (!rules?.length) return [];
  if (
    session.backendId === 'chat'
    || context.project?.system === 'quick-chat'
    || context.project?.system === 'council'
    || session.origin?.kind === 'council'
  ) {
    return [];
  }
  const isMember = Boolean(session.agentMemberId || context.project?.system === 'assistant');
  return rules.filter((rule) => {
    if (rule.enabled === false) return false;
    const scope = rule.scope ?? 'standard';
    if (scope === 'standard' && isMember) return false;
    if (scope === 'member' && !isMember) return false;
    return matchesRuleConditions(rule.match, session, context);
  });
}

/** Returns matched rules that have not been switched off via `Session.extensionsOff`. */
export function activeConversationRules(
  rules: readonly ConversationRule[] | undefined,
  session: ConversationRuleSession,
  context: ConversationRuleContext,
): ConversationRule[] {
  const matched = matchConversationRules(rules, session, context);
  if (!session.extensionsOff?.length) return matched;
  const off = new Set(session.extensionsOff);
  return matched.filter((rule) => !off.has(`${RULE_OFF_PREFIX}${rule.id}`));
}

function matchesRuleConditions(match: ConversationRuleMatch, session: ConversationRuleSession, context: ConversationRuleContext): boolean {
  if (match.directories?.length) {
    const paths = [context.project?.cwd, context.originProject?.cwd].filter((item): item is string => Boolean(item));
    if (!match.directories.some((directory) => paths.some((item) => within(item, directory)))) return false;
  }
  if (match.agents?.length && !match.agents.includes(session.backendId ?? 'cursor')) return false;
  if (match.profiles?.length) {
    const profileId = session.backendProfileId ?? '';
    if (!profileId || !match.profiles.includes(profileId)) return false;
  }
  if (match.models?.length) {
    const model = session.model ?? context.effectiveModel ?? '';
    if (!model || !match.models.some((pattern) => matchesModelPattern(pattern, model))) return false;
  }
  if (match.origins?.length) {
    const kind = session.origin?.kind ?? 'manual';
    const aliases = kind === 'template' || kind === 'schedule' ? [kind, 'automation'] : [kind];
    if (!aliases.some((item) => (match.origins as readonly string[]).includes(item))) return false;
  }
  return true;
}

function within(candidate: string, directory: string): boolean {
  const root = directory.length > 1 ? directory.replace(/\/+$/, '') : directory;
  return candidate === root || candidate.startsWith(root.endsWith('/') ? root : `${root}/`);
}
