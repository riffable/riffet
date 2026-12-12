import { useMemo } from 'react';
import { useLingui } from '@lingui/react/macro';
import {
  activeConversationRules,
  matchConversationRules,
  type ConversationRule,
  type ConversationRuleContext,
  type ConversationRuleSession,
} from '@contracts';
import type { RulePickItem } from './ToolsPicker';

/** Summarizes why [rule] matched in one compact label for ToolsPicker and SessionInfo. */
export function useRuleMatchReason(): (rule: ConversationRule) => string {
  const { t } = useLingui();
  return (rule: ConversationRule) => {
    const { models, agents, profiles, directories, origins } = rule.match;
    if (models?.length) return models.join(', ');
    if (profiles?.length || agents?.length) return t`指定配置`;
    if (directories?.length) return t`指定目录`;
    if (origins?.length) return t`指定来源`;
    return t`全局`;
  };
}

export function useMatchedConversationRules(
  rules: readonly ConversationRule[] | undefined,
  session: ConversationRuleSession | undefined,
  context: ConversationRuleContext | undefined,
  enabled = true,
): { matched: RulePickItem[]; active: ConversationRule[] } {
  const reasonOf = useRuleMatchReason();
  return useMemo(() => {
    if (!enabled || !rules?.length || !session || !context) return { matched: [], active: [] };
    const all = matchConversationRules(rules, session, context);
    const active = activeConversationRules(rules, session, context);
    return {
      matched: all.map((rule) => ({ id: rule.id, name: rule.name, reason: reasonOf(rule) })),
      active,
    };
  }, [enabled, rules, session, context, reasonOf]);
}
