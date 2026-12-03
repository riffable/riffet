import { useMemo } from 'react';
import { useLingui } from '@lingui/react/macro';
import { parseSelection, type AgentMember, type NativeBackendCatalogEntry } from '@contracts';
import { IconChevronDown } from '@/components/icons';
import { fieldClass } from '@/components/ui/controls';
import { useBackendLabel } from '@/lib/backends';
import { cn } from '@/lib/utils';
import { useAgentModelChoice, type AgentModelMember, type AgentModelValue } from '../session/agentModelChoice';
import { ModelPicker } from '../session/ModelPicker';
import { MemberAvatar } from '../team/MemberAvatar';

/** Team members offered beside the agents, as the composer's model menu lists them for a call. */
export interface MemberChoices {
  list: readonly AgentMember[];
  /** The member chosen; the field then shows it rather than `choice`. */
  value?: string;
  onChange: (id: string) => void;
  /** The line under a member; by default its own Agent and model. */
  describe?: (member: AgentMember) => string | undefined;
}

/**
 * Team members as peers of the agents in the first column, each opening on the Agents that can run a member
 * and their models. `choice` is then what the chosen member is set to run instead of its own, and `onChange`
 * carries `memberId`.
 */
export interface TeamMemberChoices {
  list: readonly AgentMember[];
  value?: string;
}

/**
 * The Agent, provider and model menu of a settings row: the composer's model menu on a saved choice. With
 * `members` the same menu also lists team members, so "an Agent or a member" is one field.
 */
export function AgentModelField({ projectId, backends, choice, placeholder, disabled, allowDefault, members, team, fill, onChange }: {
  projectId: string;
  backends: readonly NativeBackendCatalogEntry[];
  choice: AgentModelValue | undefined;
  placeholder: string;
  disabled?: boolean;
  /** Lists "默认模型" under each provider, to clear an explicit model. */
  allowDefault?: boolean;
  members?: MemberChoices;
  team?: TeamMemberChoices;
  /** Takes the row's remaining width instead of the settings field width. */
  fill?: boolean;
  onChange: (value: AgentModelValue) => void;
}) {
  const { t } = useLingui();
  const backendLabel = useBackendLabel();
  const teamList = team?.list;
  const peers = useMemo((): AgentModelMember[] | undefined => teamList?.filter((member) => !member.archivedAt).map((member) => ({
    id: member.id,
    label: member.name,
    icon: <MemberAvatar member={member} size={16} />,
    ...(member.target ? { target: member.target } : {}),
  })), [teamList]);
  const runner = team?.value ? teamList?.find((member) => member.id === team.value) : undefined;
  // A member on its own defaults shows them as its choice.
  const own = runner?.target?.backendId ? { backendId: runner.target.backendId, ...(runner.target.profileId ? { profileId: runner.target.profileId } : {}), ...(runner.target.model ? { model: runner.target.model } : {}) } : undefined;
  const { picker, pick, params, withParam } = useAgentModelChoice({
    projectId,
    backends,
    choice: members?.value ? undefined : team?.value ? choice ?? own : choice,
    agents: true,
    allowDefault,
    ...(peers ? { members: peers } : {}),
    ...(team?.value ? { memberId: team.value } : {}),
  });
  // Under a member the trigger names the member, then what it was set to run instead of its own:
  // the model, else the Agent; a provider other than the Agent's default before either.
  const profiles = choice ? backends.find((entry) => entry.backendId === choice.backendId)?.profiles ?? [] : [];
  const provider = choice?.profileId && profiles.length > 1 && !profiles.find((profile) => profile.id === choice.profileId)?.isDefault
    ? profiles.find((profile) => profile.id === choice.profileId)?.name : undefined;
  const override = runner && choice ? [
    !choice.model && backendLabel(choice.backendId),
    provider,
    choice.model && (picker.models.find((item) => item.id === picker.value)?.label ?? parseSelection(choice.model).model),
  ].filter(Boolean).join(' · ') : undefined;
  const selectionLabel = team?.value ? [runner?.name ?? t`成员`, override].filter(Boolean).join(' · ') : undefined;
  const list = members?.list;
  const describe = members?.describe;
  const options = useMemo(() => list?.filter((member) => !member.archivedAt).map((member) => ({
    id: member.id,
    label: member.name,
    icon: <MemberAvatar member={member} size={16} />,
    description: describe ? describe(member) : [member.target?.backendId && backendLabel(member.target.backendId), parseSelection(member.target?.model).model].filter(Boolean).join(' · ') || undefined,
  })) ?? [], [list, describe, backendLabel]);
  const chosen = members?.value ? list?.find((member) => member.id === members.value) : undefined;
  const onMember = members?.onChange;
  const alternateChoices = useMemo(() => onMember ? { label: t`团队成员`, value: members?.value, options, onChange: onMember } : undefined, [onMember, members?.value, options, t]);
  return (
    <span className={cn('relative flex min-w-0', fill ? 'flex-1' : 'w-64 max-md:w-full')}>
      <ModelPicker
        side="bottom"
        align="end"
        disabled={disabled}
        {...picker}
        {...(alternateChoices ? { alternateChoices } : {})}
        {...(members?.value ? { leading: <MemberAvatar {...(chosen ? { member: chosen } : {})} size={16} /> } : {})}
        {...(team?.value ? { leading: <MemberAvatar {...(runner ? { member: runner } : {})} size={16} />, selectionLabel } : {})}
        placeholder={members?.value ? chosen?.name ?? t`成员` : placeholder}
        className={cn(fieldClass, 'h-8 w-full justify-start pr-8 text-fg hover:bg-elevated hover:text-fg data-[state=open]:border-accent data-[state=open]:bg-elevated data-[state=open]:text-fg data-[state=open]:ring-3 data-[state=open]:ring-accent/15 max-md:h-11 max-md:rounded-xl max-md:px-3 max-md:pr-8 max-md:text-base')}
        labelClassName="min-w-0 flex-1 max-w-none truncate text-left sm:max-w-none"
        params={members?.value ? [] : params}
        onParamChange={(id, value) => {
          const updated = withParam(id, value);
          if (updated) onChange(updated);
        }}
        onChange={(id) => {
          const picked = pick(id);
          if (picked) onChange(picked);
        }}
      />
      <IconChevronDown aria-hidden className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-fg-3" />
    </span>
  );
}
