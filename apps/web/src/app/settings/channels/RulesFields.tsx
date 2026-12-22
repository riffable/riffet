import { useMemo } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { type AgentMember, type NativeBackendId, type ChannelAccess, type ChannelAccountInfo, type ChannelChat, type ChannelHandler, type ChannelRules, type ChannelRulesPatch, type ChannelSessions, type ChannelTrigger } from '@contracts';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/controls';
import { useBackendLabel } from '@/lib/backends';
import { regularProjects } from '@/lib/project-family';
import { serverOfObject } from '@/lib/server-routing';
import { useCatalog, useLists } from '../../state/stores';
import { DefaultApprovalSetting } from '../DefaultApprovalSetting';
import { AgentModelField } from '../AgentModelField';
import type { AgentModelValue } from '../../session/agentModelChoice';
import { SettingsRow } from '../SettingsLayout';
import { RouteRules } from './RouteRules';

type Overrides = Partial<ChannelRules>;
type Option<T extends string> = { value: T; label: string };

/** Labels for the rule values; the chat page names the bot's value inside its follow option. */
export function useRuleLabels() {
  const { t } = useLingui();
  return useMemo(() => ({
    trigger: [
      { value: 'mention', label: t`每条都要 @` },
      { value: 'topic', label: t`开话题要 @` },
      { value: 'ambient', label: t`@ 了别人时不回` },
      { value: 'all', label: t`全部回复` },
    ] satisfies Option<ChannelTrigger>[],
    sessions: [
      { value: 'topic', label: t`每个话题一个会话` },
      { value: 'chat', label: t`整个聊天一个会话` },
    ] satisfies Option<ChannelSessions>[],
    access: [
      { value: 'owners', label: t`只有绑定的人` },
      { value: 'request', label: t`申请后可用` },
      { value: 'open', label: t`所有人` },
    ] satisfies Option<ChannelAccess>[],
  }), [t]);
}

/** A short line of what a chat overrides, for its row in the bot's list. */
export function useChatSummary() {
  const { t } = useLingui();
  const labels = useRuleLabels();
  const projects = useLists((state) => state.projects);
  const members = useLists((state) => state.teamMembers);
  const backendLabel = useBackendLabel();
  const label = <T extends string>(list: Option<T>[], value: T) => list.find((item) => item.value === value)?.label ?? value;
  // Out of its row 「所有人」 reads as a trigger; the summary says what it is about.
  const access = (value: ChannelAccess) => value === 'open' ? t`所有人可用` : label(labels.access, value);
  return (chat: ChannelChat): string => {
    const rules = chat.rules;
    const handler = rules.handler;
    const handlerLabel = handler && (handler.kind === 'member' ? members.find((item) => item.id === handler.memberId)?.name ?? t`成员` : handler.backendId ? backendLabel(handler.backendId as NativeBackendId) : t`默认 Agent`);
    return [
      rules.projectId && (projects.find((item) => item.id === rules.projectId)?.name ?? rules.projectId),
      handlerLabel,
      rules.routes?.length && t`${rules.routes.length} 条路由`,
      chat.chatType === 'group' && rules.trigger && label(labels.trigger, rules.trigger),
      rules.sessions && label(labels.sessions, rules.sessions),
      chat.chatType === 'p2p' && rules.access && access(rules.access),
      chat.chatType === 'group' && rules.groupAccess && access(rules.groupAccess),
    ].filter(Boolean).join(' · ');
  };
}

/**
 * The rules rows. On a bot every value is set; on a chat (`inherited` given) each row has a first
 * option that follows the bot and names the value it follows.
 */
export function RulesFields({ rules, inherited, chatType, busy, onPatch }: {
  rules: Overrides;
  inherited?: ChannelAccountInfo['rules'];
  chatType?: 'p2p' | 'group';
  busy: boolean;
  onPatch: (patch: ChannelRulesPatch) => void;
}) {
  const { t } = useLingui();
  const labels = useRuleLabels();
  const projects = useLists((state) => state.projects);
  const members = useLists((state) => state.teamMembers);
  const backends = useCatalog((state) => state.backends);
  const backendLabel = useBackendLabel();
  const follow = Boolean(inherited);
  const group = chatType !== 'p2p';
  const private_ = chatType !== 'group';

  const projectOptions = useMemo(() => regularProjects(projects)
    .filter((project) => !project.archivedAt && !serverOfObject(project.id))
    .map((project) => ({ value: project.id, label: project.name })), [projects]);

  const named = (list: { value: string; label: string }[], value: string | undefined) => list.find((item) => item.value === value)?.label ?? '—';
  const followLabel = (inheritedLabel: string) => t`跟随机器人（${inheritedLabel}）`;
  const withFollow = <T extends string>(options: Option<T>[], inheritedLabel: string): Option<T | ''>[] =>
    follow ? [{ value: '', label: followLabel(inheritedLabel) }, ...options] : options;

  const handler = rules.handler;
  const projectId = rules.projectId ?? inherited?.projectId ?? '';
  const memberOf = (id: string | undefined) => id ? members.find((member) => member.id === id) : undefined;
  /** How a handler reads in one line: the member or Agent, then an Agent chosen for it. */
  const handlerName = (value: ChannelHandler | undefined) => {
    if (!value) return t`默认 Agent`;
    const who = value.kind === 'member' ? memberOf(value.memberId)?.name ?? t`成员` : undefined;
    const agentName = value.backendId ? backendLabel(value.backendId as NativeBackendId) : undefined;
    return [who, agentName].filter(Boolean).join(' · ') || t`默认 Agent`;
  };

  // Who takes the message, in one menu: an Agent, or a member and the Agent it runs on.
  const member = handler?.kind === 'member' ? memberOf(handler.memberId) : undefined;
  const choice = handler?.backendId ? { backendId: handler.backendId as NativeBackendId, ...(handler.profileId ? { profileId: handler.profileId } : {}), ...(handler.model ? { model: handler.model } : {}) } : undefined;
  const defaultProfile = (backendId: string) => backends.find((entry) => entry.backendId === backendId)?.profiles.find((profile) => profile.isDefault)?.id;
  /** Picking a member's own Agent and model is that member on its own defaults. */
  const isOwn = (picked: AgentModelValue, target: AgentMember['target']) => Boolean(target?.backendId) && target!.backendId === picked.backendId
    && (target!.profileId ?? defaultProfile(picked.backendId)) === (picked.profileId ?? defaultProfile(picked.backendId))
    && (target!.model ?? '') === (picked.model ?? '');
  const setHandler = (picked: AgentModelValue) => {
    const keep = handler?.permissionMode && handler.backendId === picked.backendId ? { permissionMode: handler.permissionMode } : {};
    const runs = { backendId: picked.backendId, ...(picked.profileId ? { profileId: picked.profileId } : {}), ...(picked.model ? { model: picked.model } : {}), ...keep };
    if (!picked.memberId) { onPatch({ handler: { kind: 'agent', ...runs } }); return; }
    onPatch({ handler: isOwn(picked, memberOf(picked.memberId)?.target) ? { kind: 'member', memberId: picked.memberId } : { kind: 'member', memberId: picked.memberId, ...runs } });
  };
  // A chat clears back to the bot's; a bot back to the default Agent.
  const clearable = follow ? Boolean(handler) : Boolean(handler && (handler.kind === 'member' || handler.backendId));

  const pick = <T extends string>(title: string, key: 'trigger' | 'sessions' | 'access' | 'groupAccess', options: Option<T>[]) => {
    const own = rules[key] as T | undefined;
    const fallback = inherited?.[key] as T | undefined;
    return <SettingsRow title={title}>
      <Select
        label={title}
        className="w-64 max-md:w-full"
        value={(own ?? '') as T | ''}
        disabled={busy}
        options={withFollow(options, named(options, fallback))}
        onChange={(value) => onPatch({ [key]: value === '' ? null : value } as ChannelRulesPatch)}
      />
    </SettingsRow>;
  };

  return <>
    <SettingsRow title={t`项目`}>
      <Select
        label={t`项目`}
        className="w-64 max-md:w-full"
        value={rules.projectId ?? ''}
        disabled={busy}
        options={[
          { value: '', label: follow ? followLabel(named(projectOptions, inherited?.projectId)) : '—' },
          ...projectOptions,
        ]}
        onChange={(value) => onPatch({ projectId: value || null })}
      />
    </SettingsRow>
    <SettingsRow title={t`承接`}>
      <div className="flex min-w-0 items-center justify-end gap-2 max-md:w-full">
        {clearable && <Button type="button" size="xs" variant="secondary" disabled={busy} onClick={() => onPatch({ handler: null })}><Trans>清除</Trans></Button>}
        <AgentModelField
          projectId={projectId}
          backends={backends}
          choice={choice}
          allowDefault
          team={{ list: members, ...(member ? { value: member.id } : {}) }}
          placeholder={follow && !handler ? followLabel(handlerName(inherited?.handler)) : t`默认 Agent`}
          disabled={busy}
          onChange={setHandler}
        />
      </div>
    </SettingsRow>
    {handler?.backendId && <DefaultApprovalSetting
      backendId={handler.backendId as NativeBackendId}
      value={handler.permissionMode ?? ''}
      disabled={busy}
      onChange={(value) => {
        const { permissionMode: _, ...rest } = handler;
        onPatch({ handler: value ? { ...rest, permissionMode: value } : rest });
      }}
    />}
    <RouteRules
      routes={rules.routes}
      inherited={inherited?.routes}
      projectId={projectId}
      backends={backends}
      members={members}
      busy={busy}
      onSave={(routes) => onPatch({ routes })}
    />
    {group && pick(t`群里何时回复`, 'trigger', labels.trigger)}
    {pick(t`会话`, 'sessions', labels.sessions)}
    {private_ && pick(t`私聊谁能用`, 'access', labels.access)}
    {group && pick(t`群聊谁能用`, 'groupAccess', labels.access)}
  </>;
}
