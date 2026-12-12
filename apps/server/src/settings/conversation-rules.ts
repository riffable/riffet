import os from 'node:os';
import path from 'node:path';
import { canonicalPathSync } from '@riffet/plugin-api/kit';
import {
  CONVERSATION_RULES_MAX,
  CONVERSATION_RULE_CONTENT_MAX,
  CONVERSATION_RULE_NAME_MAX,
  CONVERSATION_RULE_VALUES_MAX,
  type ConversationRule,
  type ConversationRuleMatch,
  type ConversationRuleOrigin,
  type ConversationRuleScope,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';

const ORIGINS: readonly ConversationRuleOrigin[] = ['manual', 'fork', 'handoff', 'attempt', 'automation', 'template', 'schedule', 'discussion', 'channel', 'assistant', 'call'];
const SCOPES: readonly ConversationRuleScope[] = ['standard', 'member', 'all'];

const invalid = (message: string) => new AppError('INVALID_SETTINGS', `conversationRules: ${message}`);

/** Validates `AppSettings.conversationRules`; `~/…` directories expand against this server's home. */
export function validateConversationRules(raw: unknown): ConversationRule[] {
  if (!Array.isArray(raw) || raw.length > CONVERSATION_RULES_MAX) {
    throw invalid(`must be a list of at most ${CONVERSATION_RULES_MAX} rules`);
  }
  const seen = new Set<string>();
  return raw.map((item, index): ConversationRule => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid(`rule ${index} must be an object`);
    const rule = item as Record<string, unknown>;
    if (Object.keys(rule).some((key) => !['id', 'name', 'content', 'enabled', 'match', 'scope'].includes(key))) {
      throw invalid(`rule ${index} has an unknown field`);
    }
    if (typeof rule.id !== 'string' || !/^[\w-]{1,64}$/.test(rule.id) || seen.has(rule.id)) {
      throw invalid(`rule ${index} needs a unique id`);
    }
    seen.add(rule.id);
    if (typeof rule.name !== 'string' || !rule.name.trim() || rule.name.trim().length > CONVERSATION_RULE_NAME_MAX || /[\0\r\n]/.test(rule.name)) {
      throw invalid(`rule ${index} needs a one-line name of at most ${CONVERSATION_RULE_NAME_MAX} characters`);
    }
    if (typeof rule.content !== 'string' || !rule.content.trim() || rule.content.length > CONVERSATION_RULE_CONTENT_MAX || rule.content.includes('\0')) {
      throw invalid(`rule ${index} needs content of at most ${CONVERSATION_RULE_CONTENT_MAX} characters`);
    }
    if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') {
      throw invalid(`rule ${index} enabled must be a boolean`);
    }
    if (rule.scope !== undefined && (typeof rule.scope !== 'string' || !(SCOPES as readonly string[]).includes(rule.scope))) {
      throw invalid(`rule ${index} scope must be standard, member, or all`);
    }
    return {
      id: rule.id,
      name: rule.name.trim(),
      content: rule.content.trim(),
      ...(rule.enabled === false ? { enabled: false } : {}),
      match: validateMatch(rule.match, index),
      ...(rule.scope && rule.scope !== 'standard' ? { scope: rule.scope as ConversationRuleScope } : {}),
    };
  });
}

function validateMatch(raw: unknown, index: number): ConversationRuleMatch {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid(`rule ${index} match must be an object`);
  const match = raw as Record<string, unknown>;
  if (Object.keys(match).some((key) => !['models', 'agents', 'profiles', 'directories', 'origins'].includes(key))) {
    throw invalid(`rule ${index} match has an unknown condition`);
  }
  const result: ConversationRuleMatch = {};
  const models = strings(match.models, index, 'models', 200);
  if (models) result.models = models;
  const agents = strings(match.agents, index, 'agents', 128);
  if (agents) result.agents = agents;
  const profiles = strings(match.profiles, index, 'profiles', 200);
  if (profiles) result.profiles = profiles;
  const directories = strings(match.directories, index, 'directories', 4096);
  if (directories) {
    result.directories = [...new Set(directories.map((value) => {
      const expanded = value === '~' ? os.homedir() : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
      if (!path.isAbsolute(expanded)) throw invalid(`rule ${index} directory ${value} must be absolute`);
      return canonicalPathSync(expanded);
    }))];
  }
  const origins = strings(match.origins, index, 'origins', 32);
  if (origins) {
    if (origins.some((origin) => !(ORIGINS as readonly string[]).includes(origin))) {
      throw invalid(`rule ${index} has an unknown origin`);
    }
    result.origins = origins as ConversationRuleOrigin[];
  }
  return result;
}

function strings(raw: unknown, index: number, name: string, max: number): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > CONVERSATION_RULE_VALUES_MAX || raw.some((value) => typeof value !== 'string' || !value.trim() || value.length > max || /[\0\r\n]/.test(value))) {
    throw invalid(`rule ${index} ${name} must be a list of at most ${CONVERSATION_RULE_VALUES_MAX} values`);
  }
  const values = [...new Set((raw as string[]).map((value) => value.trim()))];
  return values.length ? values : undefined;
}
