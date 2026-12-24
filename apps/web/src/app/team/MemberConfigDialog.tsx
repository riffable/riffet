import { useEffect, useId, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  SESSION_MESSAGE_TOOL_GROUP,
  TEAM_BUDGET,
  isStandingMemberBackend,
  memberChoice,
  type AgentMember,
  type AgentMemberCapabilities,
  type AgentMemberDispatch,
  type AgentMemberScope,
  type AgentMemberScopeKind,
  type AssistantDelegation,
  type ChannelsState,
  type MemberMemorySource,
  type ToolGroupId,
} from '@contracts';
import { IconBrain, IconDownload, IconFileText, IconSettings2, IconShieldCheck, IconTrash2 } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input, Segmented, Spinner, Switch, Textarea, UnderlineTabs, underlineTabId } from '@/components/ui/controls';
import { Dialog, DialogContent, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { ListRow } from '@/components/ui/list-row';
import { api, type ProjectRecord } from '@/lib/api';
import { confirmDialog, useDiscardGuard } from '@/lib/dialogs';
import { regularProjects } from '@/lib/project-family';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import type { AgentModelValue } from '../session/agentModelChoice';
import { phoneGroup, serverGroup, useControllablePhones, useLinkableServers, usePluginToolGroups } from '../session/ToolsPicker';
import { AgentModelField } from '../settings/AgentModelField';
import { SettingsGroup, SettingsLinkRow, SettingsRow } from '../settings/SettingsLayout';
import { useCatalog, useLists, useStores } from '../state/stores';
import { botName } from '../settings/channels/shared';
import { ExportMemberDialog } from './ExportMemberDialog';
import { MemberMemory, type MemberMemoryTarget } from './MemberMemory';
import { avatarDraftFromMember, avatarInputFromDraft, MemberAvatar, MemberAvatarControls, type MemberAvatarDraft } from './MemberAvatar';

/** A member's settings are its whole setup (docs/TEAM.md §5.2): what runs it, its duties, what it remembers, what it may do. */
export type MemberConfigTab = 'general' | 'rules' | 'memory' | 'capabilities';

interface Props {
  open: boolean;
  member: AgentMember | undefined;
  /** The page it opens on; 基础 when unset. */
  initialTab?: MemberConfigTab;
  memoryTarget?: MemberMemoryTarget;
  projects: ProjectRecord[];
  onClose: () => void;
  onOpenMemorySource: (source: MemberMemorySource, signal: AbortSignal) => Promise<boolean>;
  onUpdated: (member: AgentMember) => void;
  onDeleted: (memberId: string) => void;
}

/**
 * Workspace-sized configuration dialog for a team member (docs/TEAM.md §7.3, patterns.md §1.4 & §2.2):
 * fixed desktop height with a `bg-sidebar` left nav rail (`w-56`) and `SettingsGroup` / `SettingsRow` content.
 */
export function MemberConfigDialog({ open, member, initialTab, projects, memoryTarget, onClose, onOpenMemorySource, onUpdated, onDeleted }: Props) {
  const { t } = useLingui();
  const backends = useCatalog((state) => state.backends);
  const isolatedBackends = useMemo(() => backends.filter((entry) => isStandingMemberBackend(entry)), [backends]);
  const codeProjects = useMemo(() => regularProjects(projects).filter((item) => !item.archivedAt), [projects]);

  const [tab, setTab] = useState<MemberConfigTab>('general');
  const mobileTabPanelId = useId();
  const [avatar, setAvatar] = useState<MemberAvatarDraft>({ kind: 'none' });
  const [avatarBaseline, setAvatarBaseline] = useState<MemberAvatarDraft>({ kind: 'none' });
  const [name, setName] = useState('');
  const [target, setTarget] = useState<AgentModelValue | undefined>();
  const [targetBaseline, setTargetBaseline] = useState<AgentModelValue | undefined>();
  const [scopeKind, setScopeKind] = useState<AgentMemberScopeKind>('personal');
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [delegations, setDelegations] = useState<AssistantDelegation[]>();
  const [endingDelegation, setEndingDelegation] = useState<string>();
  const [dailyRuns, setDailyRuns] = useState('30');
  const [consolidation, setConsolidation] = useState(true);
  const [dispatch, setDispatch] = useState<AgentMemberDispatch>('edits');
  const [capabilities, setCapabilities] = useState<AgentMemberCapabilities>({
    workspace: false, orchestrate: true, delegations: true, workbenchAdmin: false,
  });
  const [toolGroups, setToolGroups] = useState<ToolGroupId[]>([]);
  const displayToolGroups = useMemo(
    () => [...new Set([...(member?.toolGroups ?? []), ...toolGroups])],
    [member?.toolGroups, toolGroups],
  );
  const linkedStatus = useLists((state) => state.linkedStatus);
  const { phones } = useControllablePhones(displayToolGroups);
  const pluginGroups = usePluginToolGroups(displayToolGroups);
  const linkedServers = useLinkableServers(displayToolGroups, open);

  const [instructionsText, setInstructionsText] = useState('');
  const [instructionsBaseline, setInstructionsBaseline] = useState('');
  const [instructionsCustom, setInstructionsCustom] = useState(false);
  const [loadingDocs, setLoadingDocs] = useState(false);
  const [busy, setBusy] = useState(false);
  const { nav, ui } = useStores();
  // The skills and MCP servers a launch of this member loads, and the page that manages them.
  const [extensionCount, setExtensionCount] = useState<number>();
  const extensionsBackend = targetBaseline?.backendId;
  const extensionsProfile = targetBaseline?.profileId;
  const extensionsProject = member?.scope.kind === 'project' ? (member.scope.projectIds?.[0] ?? member.projectId) : member?.projectId;
  useEffect(() => {
    if (!open || !extensionsBackend || !extensionsProject) return;
    setExtensionCount(undefined);
    const controller = new AbortController();
    api.loadedExtensions(extensionsBackend, extensionsProfile, extensionsProject, controller.signal)
      .then((loaded) => setExtensionCount(loaded.skills.length + loaded.mcp.length), () => undefined);
    return () => controller.abort();
  }, [open, extensionsBackend, extensionsProfile, extensionsProject]);
  const openExtensions = () => discard.close(() => {
    onClose();
    if (!extensionsBackend || !extensionsProject) return;
    void nav.navigate(() => {
      ui.set({ extensionsFocus: { projectId: extensionsProject, backendId: extensionsBackend, kind: 'skill', at: Date.now() } });
      nav.openPage('extensions');
    }, { history: 'push' });
  });
  const [channels, setChannels] = useState<ChannelsState>();
  useEffect(() => {
    if (!open || !member) return;
    const controller = new AbortController();
    setChannels(undefined);
    api.channels(controller.signal).then(setChannels, () => undefined);
    setDelegations(undefined);
    api.teamMemberDelegations(member.id).then(res => { if (!controller.signal.aborted) setDelegations(res.delegations); }, () => { if (!controller.signal.aborted) setDelegations([]); });
    return () => controller.abort();
  }, [open, member?.id]);
  /** Bots, and chats that override their bot, whose handler is this member. */
  const botLinks = useMemo(() => {
    if (!channels || !member) return [];
    const nameOf = (id: string) => { const account = channels.accounts.find((item) => item.id === id); return account ? botName(account) : id; };
    return [
      ...channels.accounts.filter((account) => account.rules.handler.kind === 'member' && account.rules.handler.memberId === member.id)
        .map((account) => ({ key: account.id, accountId: account.id, label: botName(account), chat: undefined as string | undefined })),
      ...channels.chats.filter((chat) => chat.rules.handler?.kind === 'member' && chat.rules.handler.memberId === member.id)
        .map((chat) => ({ key: chat.key, accountId: chat.account, label: `${nameOf(chat.account)} · ${chat.name || chat.chatId}`, chat: chat.key as string | undefined })),
    ];
  }, [channels, member]);

  useEffect(() => {
    if (!open || !member) return;
    setTab(initialTab ?? 'general');
    const initialAvatar = avatarDraftFromMember(member.avatar);
    setAvatar(initialAvatar);
    setAvatarBaseline(initialAvatar);
    setName(member.name);
    const initialTarget = memberChoice(member.target, isolatedBackends);
    setTarget(initialTarget);
    setTargetBaseline(initialTarget);
    setScopeKind(member.scope.kind);
    setProjectIds(member.scope.kind === 'project'
      ? (member.scope.projectIds?.length ? member.scope.projectIds : [member.projectId])
      : (codeProjects[0] ? [codeProjects[0].id] : []));
    setDailyRuns(String(member.budget.dailyRuns));
    setConsolidation(member.memory.consolidation);
    setDispatch(member.dispatch ?? 'edits');
    setCapabilities(member.capabilities);
    setToolGroups(member.toolGroups ?? []);

    let live = true;
    setLoadingDocs(true);
    api.teamMemberInstructions(member.id).then((inst) => {
      if (!live) return;
      setInstructionsText(inst.text);
      setInstructionsBaseline(inst.text);
      setInstructionsCustom(inst.custom);
    }, (caught) => {
      if (live) toast.error(errorMessage(caught, t`无法读取成员规则`));
    }).finally(() => {
      if (live) setLoadingDocs(false);
    });
    return () => { live = false; };
  }, [open, member?.id, initialTab]);

  useEffect(() => {
    if (!open || !member || target || !isolatedBackends.length) return;
    const resolved = memberChoice(member.target, isolatedBackends);
    setTarget(resolved);
    setTargetBaseline(resolved);
  }, [open, member, target, isolatedBackends]);

  const effectiveProjectId = scopeKind === 'project' && projectIds[0] ? projectIds[0] : (member?.projectId ?? '');
  const baselineProjectIds = member?.scope.kind === 'project'
    ? [...new Set(member.scope.projectIds?.length ? member.scope.projectIds : [member.projectId])].sort()
    : [];
  const sortedProjectIds = [...new Set(projectIds)].sort();

  const parsedRuns = Number(dailyRuns);
  const [exporting, setExporting] = useState<AgentMember>();
  const avatarDirty = JSON.stringify(avatar) !== JSON.stringify(avatarBaseline);
  const targetDirty = JSON.stringify(target ?? null) !== JSON.stringify(targetBaseline ?? null);
  const toolGroupsDirty = Boolean(member && JSON.stringify(toolGroups) !== JSON.stringify(member.toolGroups ?? []));
  const metaDirty = Boolean(member && (
    avatarDirty
    || targetDirty
    || name.trim() !== member.name
    || scopeKind !== member.scope.kind
    || (scopeKind === 'project' && member.scope.kind === 'project' && JSON.stringify(sortedProjectIds) !== JSON.stringify(baselineProjectIds))
    || (Number.isFinite(parsedRuns) && Math.round(parsedRuns) !== member.budget.dailyRuns)
    || consolidation !== member.memory.consolidation
    || dispatch !== (member.dispatch ?? 'edits')
    || JSON.stringify(capabilities) !== JSON.stringify(member.capabilities)
    || toolGroupsDirty
  ));
  const instructionsDirty = instructionsText !== instructionsBaseline;
  const dirty = open && (metaDirty || instructionsDirty);
  const discard = useDiscardGuard(dirty, busy);

  const tabOptions = useMemo(() => [
    { value: 'general' as const, label: t({ message: '基础', context: 'team-member-tab' }), icon: <IconSettings2 /> },
    { value: 'rules' as const, label: t({ message: '职责', context: 'team-member-tab' }), icon: <IconFileText /> },
    { value: 'memory' as const, label: t({ message: '记忆', context: 'team-member-tab' }), icon: <IconBrain /> },
    { value: 'capabilities' as const, label: t({ message: '能力', context: 'team-member-tab' }), icon: <IconShieldCheck /> },
  ], [t]);

  const scopeOptions: Array<{ value: AgentMemberScopeKind; label: string; disabled?: boolean }> = useMemo(() => [
    { value: 'personal', label: t`个人事务` },
    { value: 'project', label: t`绑定项目`, disabled: codeProjects.length === 0 },
    { value: 'global', label: t`跨项目通用` },
  ], [t, codeProjects.length]);

  const dispatchOptions: Array<{ value: AgentMemberDispatch; label: string }> = useMemo(() => [
    { value: 'edits', label: t`改代码的先问我` },
    { value: 'all', label: t`都先问我` },
  ], [t]);
  const setCapability = (key: keyof AgentMemberCapabilities, on: boolean) => setCapabilities((prev) => ({ ...prev, [key]: on }));

  const toggleToolGroup = (group: ToolGroupId, on: boolean) => {
    setToolGroups((prev) => (on ? (prev.includes(group) ? prev : [...prev, group]) : prev.filter((item) => item !== group)));
  };

  if (!member) return null;

  const displayName = name.trim() || member.name;
  const boundProjectNames = codeProjects.filter((item) => projectIds.includes(item.id)).map((item) => item.name);
  const scopeSummary = scopeKind === 'project'
    ? (boundProjectNames.length > 1 ? t`${boundProjectNames[0]} 等 ${boundProjectNames.length} 个项目` : boundProjectNames[0] ?? t`绑定项目`)
    : scopeKind === 'global' ? t`跨项目通用` : t`个人事务`;
  const activeTabLabel = tabOptions.find((item) => item.value === tab)?.label ?? '';

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) { toast.error(t`请填写成员名称`); return; }
    if (scopeKind === 'project' && !projectIds.length) { toast.error(t`请选择绑定的代码项目`); return; }
    setBusy(true);
    try {
      let latest = member;
      if (metaDirty) {
        const scope: AgentMemberScope = scopeKind === 'project'
          ? { kind: 'project', projectIds: [...new Set(projectIds)] }
          : { kind: scopeKind };
        const avatarInput = avatarDirty ? avatarInputFromDraft(avatar) : undefined;
        const updated = await api.updateTeamMember(member.id, {
          name: trimmed,
          ...(avatarInput !== undefined ? { avatar: avatarInput } : {}),
          ...(targetDirty && target ? {
            target: {
              backendId: target.backendId,
              ...(target.profileId ? { profileId: target.profileId } : {}),
              ...(target.model ? { model: target.model } : {}),
              ...(member.target?.permissionMode ? { permissionMode: member.target.permissionMode } : {}),
            },
          } : {}),
          scope,
          capabilities,
          dispatch,
          memory: { consolidation },
          ...(toolGroupsDirty ? { toolGroups } : {}),
          ...(Number.isFinite(parsedRuns) ? { budget: { dailyRuns: Math.round(parsedRuns) } } : {}),
        });
        latest = updated;
        onUpdated(updated);
      }
      if (instructionsDirty) {
        const saved = await api.saveTeamMemberInstructions(member.id, instructionsText);
        setInstructionsBaseline(saved.text);
        setInstructionsCustom(saved.custom);
      }
      toast.success(t`已保存「${latest.name}」`);
      onClose();
    } catch (caught) {
      toast.error(errorMessage(caught, t`无法保存`));
    } finally {
      setBusy(false);
    }
  };

  const resetInstructions = async () => {
    setBusy(true);
    try {
      const saved = await api.saveTeamMemberInstructions(member.id, null);
      setInstructionsText(saved.text);
      setInstructionsBaseline(saved.text);
      setInstructionsCustom(saved.custom);
      toast.success(t`已恢复默认规则`);
    } catch (caught) {
      toast.error(errorMessage(caught, t`无法恢复默认`));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const ok = await confirmDialog({
      title: t`删除「${member.name}」？`,
      description: t`成员目录与历史会话保留在磁盘上，不再出现在团队列表中。`,
      confirmLabel: t`删除成员`,
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api.deleteTeamMember(member.id);
      toast.success(t`已删除「${member.name}」`);
      onDeleted(member.id);
      onClose();
    } catch (caught) {
      toast.error(errorMessage(caught, t`无法删除成员`));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
    <Dialog open={open} onOpenChange={(next) => { if (!next) discard.close(onClose); }}>
      <DialogContent
        size="workspace"
        mobileFullscreen
        aria-describedby={undefined}
        className="overflow-hidden md:h-[min(680px,calc(100dvh-64px))]"
      >
        <DialogTitle className="sr-only">{displayName}</DialogTitle>

        <div className="flex min-h-0 flex-1 flex-col bg-grouped md:flex-row">
          {/* Desktop left rail: follows patterns.md §1.4 aside spec (w-56, bg-sidebar, edge-r). */}
          <aside className="hidden w-56 shrink-0 flex-col bg-sidebar edge-r md:flex">
            <div className="flex items-center gap-3 px-4 pb-4 pt-5">
              <MemberAvatar draft={avatar} name={displayName} size={36} className="ring-1 ring-line" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-fg">{displayName}</p>
                <p className="truncate text-2xs text-fg-3">{scopeSummary}</p>
              </div>
            </div>
            <nav aria-label={t`成员设置分类`} className="flex flex-col gap-0.5 px-2.5">
              {tabOptions.map((item) => (
                <ListRow
                  key={item.value}
                  selected={tab === item.value}
                  aria-current={tab === item.value ? 'page' : undefined}
                  leading={item.icon}
                  onClick={() => setTab(item.value)}
                >
                  {item.label}
                </ListRow>
              ))}
            </nav>
          </aside>

          {/* Mobile header with properly sized UnderlineTabs bar. */}
          <div className="shrink-0 md:hidden">
            <div className="flex items-center gap-3 px-5 pb-3 pt-5 pr-12">
              <MemberAvatar draft={avatar} name={displayName} size={28} className="ring-1 ring-line" />
              <span className="min-w-0 truncate text-lg font-semibold text-fg">{displayName}</span>
            </div>
            <div className="flex h-11 items-stretch edge-b px-5">
              <UnderlineTabs
                value={tab}
                options={tabOptions.map(({ value, label }) => ({ value, label, panelId: mobileTabPanelId }))}
                onChange={setTab}
                ariaLabel={t`成员设置分类`}
              />
            </div>
          </div>

          {/* Right content column with fixed section header, scrollable body, and anchored footer. */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="hidden shrink-0 items-center px-7 pb-4 pt-6 pr-14 md:flex">
              <h2 className="text-base font-semibold text-fg">{activeTabLabel}</h2>
            </div>

            <div id={mobileTabPanelId} role="tabpanel" aria-labelledby={underlineTabId(mobileTabPanelId, tab)} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-5 md:px-7 md:pb-6 md:pt-1">
              {tab === 'general' && (
                <div className="flex flex-col gap-6">
                  <SettingsGroup>
                    <div className="py-4">
                      <MemberAvatarControls value={avatar} name={name} disabled={busy} onChange={setAvatar} />
                    </div>
                    <SettingsRow title={t`名称`}>
                      <Input
                        value={name}
                        maxLength={64}
                        onChange={(event) => setName(event.target.value)}
                        className="w-64 max-md:w-full"
                      />
                    </SettingsRow>
                  </SettingsGroup>

                  <SettingsGroup title={t`运行设置`}>
                    <SettingsRow title={t`Agent 与模型`}>
                      <AgentModelField
                        projectId={effectiveProjectId}
                        backends={isolatedBackends}
                        choice={target}
                        placeholder={t`默认模型`}
                        disabled={!isolatedBackends.length}
                        onChange={setTarget}
                      />
                    </SettingsRow>

                    <SettingsRow title={t`作用范围`}>
                      <Segmented
                        value={scopeKind}
                        options={scopeOptions}
                        ariaLabel={t`作用范围`}
                        onChange={(next) => {
                          setScopeKind(next);
                          if (next === 'project' && !projectIds.length && codeProjects[0]) setProjectIds([codeProjects[0].id]);
                        }}
                      />
                    </SettingsRow>

                    {scopeKind === 'project' && (
                      <SettingsRow title={t`绑定项目`}>
                        <fieldset className="flex max-h-40 w-64 flex-col gap-1.5 overflow-y-auto max-md:w-full">
                          <legend className="sr-only">{t`绑定项目`}</legend>
                          {codeProjects.map((item) => {
                            const checked = projectIds.includes(item.id);
                            return (
                              <label key={item.id} className="flex min-w-0 cursor-pointer items-center gap-2 text-sm text-fg">
                                <Checkbox
                                  checked={checked}
                                  onCheckedChange={(on) => setProjectIds((prev) => on === true ? (prev.includes(item.id) ? prev : [...prev, item.id]) : prev.filter((id) => id !== item.id))}
                                />
                                <span className="truncate">{item.name}</span>
                              </label>
                            );
                          })}
                        </fieldset>
                      </SettingsRow>
                    )}

                    {scopeKind === 'project' && (
                      <SettingsRow title={t`读写代码目录`}>
                        <Switch checked={capabilities.workspace} onCheckedChange={(on) => setCapability('workspace', on)} aria-label={t`读写代码目录`} />
                      </SettingsRow>
                    )}

                    <SettingsRow title={t`每日运行上限`} description={t`1–${TEAM_BUDGET.maxDailyRuns} 次`}>
                      <Input
                        type="number"
                        min={1}
                        max={TEAM_BUDGET.maxDailyRuns}
                        value={dailyRuns}
                        onChange={(event) => setDailyRuns(event.target.value)}
                        className="w-28 max-md:w-full"
                      />
                    </SettingsRow>
                  </SettingsGroup>

                  {botLinks.length > 0 && (
                    <SettingsGroup>
                      <SettingsRow title={t`机器人`}>
                        <span className="flex flex-wrap justify-end gap-1 max-md:justify-start">
                          {botLinks.map((link) => (
                            <Button
                              key={link.key}
                              size="sm"
                              variant="secondary"
                              onClick={() => discard.close(() => {
                                onClose();
                                void nav.navigate(() => {
                                  nav.openSettings('channels');
                                  nav.setSettingsDetail({ kind: 'channel', accountId: link.accountId, ...(link.chat ? { chat: link.chat } : {}) });
                                }, { keepUnderlying: true, history: 'push' });
                              })}
                            >
                              {link.label}
                            </Button>
                          ))}
                        </span>
                      </SettingsRow>
                    </SettingsGroup>
                  )}

                  <SettingsGroup>
                    <SettingsRow title={t`导出成员`}>
                      <Button variant="secondary" size="sm" disabled={busy} onClick={() => setExporting(member)}>
                        <IconDownload />
                        <Trans>导出…</Trans>
                      </Button>
                    </SettingsRow>
                  </SettingsGroup>

                  <SettingsGroup>
                    <SettingsRow
                      title={<span className="text-danger"><Trans>删除成员</Trans></span>}
                      description={t`移除团队入口，保留磁盘目录`}
                    >
                      <Button variant="danger" size="sm" disabled={busy} onClick={() => void remove()}>
                        <IconTrash2 />
                        <Trans>删除</Trans>
                      </Button>
                    </SettingsRow>
                  </SettingsGroup>
                </div>
              )}

              {tab === 'rules' && (
                loadingDocs ? (
                  <div className="grid h-full min-h-60 place-items-center"><Spinner /></div>
                ) : (
                  <div className="flex h-full min-h-0 min-w-0 flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-fg">AGENTS.md</span>
                      {instructionsCustom && (
                        <Button variant="ghost" size="xs" disabled={busy} onClick={() => void resetInstructions()}>
                          <Trans>恢复默认</Trans>
                        </Button>
                      )}
                    </div>
                    <Textarea
                      value={instructionsText}
                      spellCheck={false}
                      aria-label={t({ message: '职责', context: 'team-member-tab' })}
                      onChange={(event) => setInstructionsText(event.target.value)}
                      className="min-h-64 flex-1 resize-none font-mono text-xs leading-relaxed"
                    />
                    <p className="text-xs text-fg-3"><Trans>下次启动生效</Trans></p>
                  </div>
                )
              )}

              {tab === 'memory' && (
                <div className="flex flex-col gap-6">
                  <SettingsGroup>
                    <SettingsRow title={t`后台整理`} description={t`关闭后，成员仍能在对话中记录记忆。`}>
                      <Switch checked={consolidation} onCheckedChange={setConsolidation} aria-label={t`后台整理`} />
                    </SettingsRow>
                  </SettingsGroup>
                  <MemberMemory
                    key={JSON.stringify([member.id, memoryTarget?.projectId, memoryTarget?.name])}
                    member={member}
                    target={memoryTarget}
                    projects={projects}
                    onOpenSource={async (source, signal) => {
                      if (await discard.confirm() && !signal.aborted && await onOpenMemorySource(source, signal)) onClose();
                    }}
                  />
                </div>
              )}

              {tab === 'capabilities' && (
                <div className="flex flex-col gap-6">
                  <SettingsGroup>
                    <SettingsRow title={t`调度`} description={scopeKind === 'project' ? t`派任务给成员和 Agent 并跟进，限绑定项目` : t`派任务给成员和 Agent 并跟进`}>
                      <Switch checked={capabilities.orchestrate} onCheckedChange={(on) => setCapability('orchestrate', on)} aria-label={t`调度`} />
                    </SettingsRow>
                    {capabilities.orchestrate && (
                      <SettingsRow title={t`开始任务前`}>
                        <Segmented value={dispatch} options={dispatchOptions} ariaLabel={t`开始任务前`} onChange={setDispatch} />
                      </SettingsRow>
                    )}
                    <SettingsRow title={t`后台委托`} description={t`创建定时或事件驱动的后台值守`}>
                      <Switch checked={capabilities.delegations} onCheckedChange={(on) => setCapability('delegations', on)} aria-label={t`后台委托`} />
                    </SettingsRow>
                    <SettingsRow title={t`工作台管理`} description={t`读取状态与修改外观设置`}>
                      <Switch checked={capabilities.workbenchAdmin} onCheckedChange={(on) => setCapability('workbenchAdmin', on)} aria-label={t`工作台管理`} />
                    </SettingsRow>
                  </SettingsGroup>

                  {delegations && delegations.some(item => item.state === 'active') && (
                    <SettingsGroup title={t`后台委托`}>
                      {delegations.filter(item => item.state === 'active').map((item) => (
                        <SettingsRow
                          key={item.id}
                          title={item.goal}
                          description={item.trigger.kind === 'schedule' ? t`定时 ${item.trigger.cron}` : item.trigger.kind === 'webhook' ? 'Webhook' : item.trigger.kind === 'plugin-event' ? item.trigger.topic : undefined}
                        >
                          <Button
                            size="xs"
                            variant="secondary"
                            busy={endingDelegation === item.id}
                            onClick={() => void (async () => {
                              if (!await confirmDialog({ title: t`结束这项委托？`, detail: item.goal, confirmLabel: t`结束`, destructive: true })) return;
                              setEndingDelegation(item.id);
                              try {
                                const ended = await api.endTeamDelegation(item.id);
                                setDelegations(prev => prev?.map(entry => entry.id === ended.id ? ended : entry));
                              } catch (error) {
                                toast.error(errorMessage(error, t`无法结束`));
                              } finally {
                                setEndingDelegation(undefined);
                              }
                            })()}
                          >
                            <Trans>结束</Trans>
                          </Button>
                        </SettingsRow>
                      ))}
                    </SettingsGroup>
                  )}

                  <SettingsGroup title={t`技能与工具`}>
                    <SettingsLinkRow title="Skill · MCP" value={extensionCount === undefined ? undefined : t`${extensionCount} 项`} onClick={openExtensions} />
                    <SettingsRow title={t`给其他会话发消息`}>
                      <Switch
                        checked={toolGroups.includes(SESSION_MESSAGE_TOOL_GROUP)}
                        onCheckedChange={(checked) => toggleToolGroup(SESSION_MESSAGE_TOOL_GROUP, checked)}
                        aria-label={t`给其他会话发消息`}
                      />
                    </SettingsRow>
                    {pluginGroups.rows.map((row) => (
                      <SettingsRow key={row.id} title={row.name} description={row.off ? t`已停用` : undefined}>
                        <Switch
                          checked={toolGroups.includes(row.id)}
                          disabled={row.off && !toolGroups.includes(row.id)}
                          onCheckedChange={(checked) => toggleToolGroup(row.id, checked)}
                          aria-label={row.name}
                        />
                      </SettingsRow>
                    ))}
                  </SettingsGroup>

                  {phones.length > 0 && (
                    <SettingsGroup title={t`手机`}>
                      {phones.map((device) => {
                        const group = phoneGroup(device.id);
                        const checked = toolGroups.includes(group);
                        const label = t`控制 ${device.name}`;
                        return (
                          <SettingsRow key={group} title={label} description={!device.online ? t`离线` : undefined}>
                            <Switch
                              checked={checked}
                              disabled={!device.online && !checked}
                              onCheckedChange={(on) => toggleToolGroup(group, on)}
                              aria-label={label}
                            />
                          </SettingsRow>
                        );
                      })}
                    </SettingsGroup>
                  )}

                  {linkedServers.servers.length > 0 && (
                    <SettingsGroup title={t`互联机器`}>
                      {linkedServers.servers.map((server) => {
                        const group = serverGroup(server.id);
                        const checked = toolGroups.includes(group);
                        const online = server.online && linkedStatus[server.id] !== 'offline';
                        const usable = online && server.compatible && server.outbound;
                        const status = !online ? t`离线` : !server.compatible ? t`版本不兼容` : !server.outbound ? t`未允许` : undefined;
                        const detail = status ?? (server.alias && server.alias !== server.name ? server.alias : undefined);
                        return (
                          <SettingsRow key={group} title={server.name} description={detail}>
                            <Switch
                              checked={checked}
                              disabled={!usable && !checked}
                              onCheckedChange={(on) => toggleToolGroup(group, on)}
                              aria-label={server.name}
                            />
                          </SettingsRow>
                        );
                      })}
                    </SettingsGroup>
                  )}
                </div>
              )}
            </div>

            <DialogFooter className="edge-t px-5 py-4 md:px-7">
              <Button variant="ghost" onClick={() => discard.close(onClose)}><Trans>取消</Trans></Button>
              <Button variant="primary" busy={busy} disabled={!dirty} onClick={() => void save()}>
                <Trans>保存</Trans>
              </Button>
            </DialogFooter>
          </div>
        </div>
      </DialogContent>
    </Dialog>
    <ExportMemberDialog member={exporting} onClose={() => setExporting(undefined)} />
    </>
  );
}
