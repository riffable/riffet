import { useEffect, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { isModelChatBackendId,
  CONVERSATION_RULE_CONTENT_MAX,
  CONVERSATION_RULE_NAME_MAX,
  CONVERSATION_RULES_MAX,
  matchConversationRules,
  stripModelParams,
  type AppSettings,
  type ConversationRule,
  type ConversationRuleContext,
  type ConversationRuleOrigin,
  type ConversationRuleScope,
  type NativeBackendCatalogEntry,
  type NativeBackendId,
  type Session,
} from '@contracts';
import { IconArrowDown, IconArrowUp, IconChevronDown, IconCopy, IconEllipsis, IconListChecks, IconPlus, IconSparkles, IconTrash2 } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { EmptyState, Field, Input, Segmented, Switch, Textarea, fieldClass } from '@/components/ui/controls';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SearchField } from '@/components/ui/search-field';
import { api } from '@/lib/api';
import { useDiscardGuard } from '@/lib/dialogs';
import { toast } from '@/lib/toast';
import { cn, errorMessage, newId } from '@/lib/utils';
import { useCatalog, useLists, useSettings, useStores, useUi } from '../state/stores';
import type { RuleSettingsTarget } from '../state/uiStore';
import { CONVERSATION_ORIGIN_CHOICES, RuleDirectoryField, useRuleOriginLabels } from './RuleConditionFields';
import { SettingsGroup } from './SettingsLayout';

type SaveProps = {
  settings: AppSettings;
  onSaved: (settings: AppSettings, patch: Partial<AppSettings>) => void;
  onError: (message: string) => void;
};

const LONG_RULE_CHARS = 2000;

interface RulePreset {
  id: string;
  label: string;
  rule: () => Omit<ConversationRule, 'id'>;
}

function useRuleSubjects() {
  const sessions = useLists((state) => state.sessions);
  const projects = useLists((state) => state.projects);
  const nativeBackendDefaults = useSettings((state) => state.nativeBackendDefaults);
  return useMemo(() => {
    const byProject = new Map(projects.map((project) => [project.id, project]));
    return sessions.filter((session) => !session.archivedAt).map((session) => {
      const project = byProject.get(session.projectId);
      const originProject = project?.worktree ? byProject.get(project.worktree.originProjectId) : undefined;
      const effectiveModel = nativeBackendDefaults?.[session.backendId ?? 'cursor']?.model;
      const context: ConversationRuleContext = {
        ...(project ? { project } : {}),
        ...(originProject ? { originProject } : {}),
        ...(effectiveModel ? { effectiveModel } : {}),
      };
      return { session, context };
    });
  }, [sessions, projects, nativeBackendDefaults]);
}

function estimateRuleTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 3));
}

export function ConversationRulesSection({ settings, onSaved, onError }: SaveProps) {
  const { t } = useLingui();
  const { ui } = useStores();
  const rules = settings.conversationRules ?? [];
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<{ rule?: ConversationRule; seed?: RuleSettingsTarget; key: number }>();
  const pendingTarget = useUi((state) => state.pendingRuleTarget);
  const subjects = useRuleSubjects();

  const presets: readonly RulePreset[] = useMemo(() => [
    {
      id: 'progress-sync',
      label: t`汇报阶段性进展（Gemini）`,
      rule: () => ({
        name: t`汇报阶段性进展`,
        content: t`- 首轮回复先用 1 句话说明排查或修改计划，再开始调用工具。\n- 阶段切换（检索完成准备修改、修改完成准备验证）或拿到关键结论时，用 2～3 句同步已确认事实与下一步动作。\n- 连续静默调用工具不超过 3 轮；第 4 轮前先输出 1～2 句说明当前线索。`,
        match: { models: ['*gemini*'] },
      }),
    },
    {
      id: 'concise-direct',
      label: t`简洁直接回复`,
      rule: () => ({
        name: t`简洁直接回复`,
        content: t`先给结论，再给必要依据；不写寒暄和重复复述。`,
        match: {},
      }),
    },
  ], [t]);

  useEffect(() => {
    if (!pendingTarget) return;
    setEditing({ seed: pendingTarget, key: Date.now() });
    ui.clearRuleTarget(pendingTarget.token);
  }, [pendingTarget, ui]);

  const counts = useMemo(() => {
    const result = new Map<string, number>();
    for (const rule of rules) result.set(rule.id, 0);
    for (const { session, context } of subjects) {
      for (const matched of matchConversationRules(rules, session, context)) {
        result.set(matched.id, (result.get(matched.id) ?? 0) + 1);
      }
    }
    return result;
  }, [rules, subjects]);

  const save = async (next: ConversationRule[], failure: string) => {
    setBusy(true);
    try {
      const saved = await api.updateSettings({ conversationRules: next });
      onSaved(saved, { conversationRules: saved.conversationRules });
      return true;
    } catch (error) {
      onError(errorMessage(error, failure));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const toggleEnabled = (rule: ConversationRule, enabled: boolean) => {
    const next = rules.map((item) => item.id === rule.id ? { ...item, ...(enabled ? { enabled: true } : { enabled: false }) } : item);
    void save(next, t`无法保存对话规则`);
  };

  const move = (index: number, by: number) => {
    const next = [...rules];
    const [rule] = next.splice(index, 1);
    next.splice(index + by, 0, rule!);
    void save(next, t`无法保存对话规则`);
  };

  const duplicate = (rule: ConversationRule) => {
    if (rules.length >= CONVERSATION_RULES_MAX) return;
    const copy: ConversationRule = {
      ...rule,
      id: newId(),
      name: `${rule.name} (${t`副本`})`.slice(0, CONVERSATION_RULE_NAME_MAX),
    };
    const index = rules.findIndex((item) => item.id === rule.id);
    const next = [...rules];
    next.splice(index + 1, 0, copy);
    void save(next, t`无法复制对话规则`);
  };

  const remove = async (rule: ConversationRule) => {
    const previous = rules;
    if (!await save(rules.filter((item) => item.id !== rule.id), t`无法删除对话规则`)) return;
    toast.success(t`已删除规则`, { action: { label: t`撤销`, onClick: () => void save(previous, t`无法恢复对话规则`) } });
  };

  const addBlank = () => setEditing({ key: Date.now() });
  const addPreset = (preset: RulePreset) => {
    const base = preset.rule();
    setEditing({
      seed: {
        name: base.name,
        content: base.content,
        ...(base.match.models ? { models: base.match.models } : {}),
        token: Date.now(),
      },
      key: Date.now(),
    });
  };

  return (
    <div className="flex flex-col gap-6">
      {rules.length === 0 ? (
        <EmptyState
          icon={<IconListChecks />}
          title={t`还没有对话规则`}
          description={t`按模型、Agent 或项目自动注入工作偏好，跨 CLI 生效，不改动各 Agent 原生配置。`}
        >
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button variant="primary" onClick={addBlank}><IconPlus /><Trans>添加规则</Trans></Button>
            {presets.map((preset) => (
              <Button key={preset.id} variant="secondary" onClick={() => addPreset(preset)}>
                <IconSparkles />{preset.label}
              </Button>
            ))}
          </div>
        </EmptyState>
      ) : (
        <SettingsGroup
          note={t`按从上到下顺序拼接注入；保存在这台服务器，不改动各 Agent 的原生配置文件`}
          action={rules.length < CONVERSATION_RULES_MAX && (
            <div className="flex items-center gap-1">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="xs" variant="ghost" disabled={busy}><IconSparkles /><Trans>从模板添加</Trans></Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {presets.map((preset) => (
                    <DropdownMenuItem key={preset.id} onSelect={() => addPreset(preset)}>
                      {preset.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
              <Button size="xs" variant="ghost" disabled={busy} onClick={addBlank}><IconPlus /><Trans>添加</Trans></Button>
            </div>
          )}
        >
          {rules.map((rule, index) => {
            const enabled = rule.enabled !== false;
            const hitCount = counts.get(rule.id) ?? 0;
            return (
              <div key={rule.id} className="card-row -mx-4 flex min-h-14 items-center gap-2 pr-2 max-md:-mx-3 max-md:pr-1">
                <button
                  type="button"
                  data-tile-open
                  disabled={busy}
                  onClick={() => setEditing({ rule, key: Date.now() })}
                  className={cn('flex min-h-14 min-w-0 flex-1 flex-col justify-center gap-0.5 px-4 text-left outline-none max-md:px-3', !enabled && 'opacity-55')}
                >
                  <span className="truncate text-sm font-medium text-fg">{rule.name}</span>
                  <ConversationRuleSummary rule={rule} />
                </button>
                <span className="shrink-0 text-xs tabular-nums text-fg-4">{enabled ? t`${hitCount} 个会话` : t`已停用`}</span>
                <Switch
                  aria-label={t`启用规则 ${rule.name}`}
                  checked={enabled}
                  disabled={busy}
                  onCheckedChange={(checked) => toggleEnabled(rule, checked)}
                />
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="icon-sm" variant="quiet" disabled={busy} aria-label={t`更多操作`}><IconEllipsis /></Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => setEditing({ rule, key: Date.now() })}><Trans>编辑</Trans></DropdownMenuItem>
                    {rules.length < CONVERSATION_RULES_MAX && (
                      <DropdownMenuItem onSelect={() => duplicate(rule)}><IconCopy /><Trans>复制</Trans></DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem disabled={index === 0} onSelect={() => move(index, -1)}><IconArrowUp /><Trans>上移</Trans></DropdownMenuItem>
                    <DropdownMenuItem disabled={index === rules.length - 1} onSelect={() => move(index, 1)}><IconArrowDown /><Trans>下移</Trans></DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="danger" onSelect={() => void remove(rule)}><IconTrash2 /><Trans>删除规则</Trans></DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            );
          })}
        </SettingsGroup>
      )}
      {editing && (
        <ConversationRuleEditor
          key={editing.key}
          rule={editing.rule}
          seed={editing.seed}
          busy={busy}
          onClose={() => setEditing(undefined)}
          onSave={async (nextRule) => {
            const exists = rules.some((item) => item.id === nextRule.id);
            const next = exists ? rules.map((item) => item.id === nextRule.id ? nextRule : item) : [...rules, nextRule];
            if (await save(next, t`无法保存对话规则`)) setEditing(undefined);
          }}
        />
      )}
    </div>
  );
}

function ConversationRuleSummary({ rule }: { rule: ConversationRule }) {
  const { t } = useLingui();
  const backends = useCatalog((state) => state.backends);
  const origins = useRuleOriginLabels();
  const { models, agents, profiles, directories, origins: from } = rule.match;
  const profileNames = new Map(backends.flatMap((backend) => backend.profiles.map((profile) => [profile.id, profile.name] as const)));
  const scopeLabel = rule.scope === 'member' ? t`仅团队成员` : rule.scope === 'all' ? t`含团队成员` : undefined;
  const parts = [
    ...(models?.length ? [t`模型 ${models.join(', ')}`] : []),
    ...(agents ?? []).map((id) => backends.find((item) => item.backendId === id)?.label ?? id),
    ...(profiles ?? []).map((id) => profileNames.get(id) ?? id),
    ...(directories ?? []),
    ...[...new Set((from ?? []).map((origin) => origins[origin]))],
    ...(scopeLabel ? [scopeLabel] : []),
  ];
  return (
    <span className="truncate text-xs text-fg-3">
      {parts.length ? parts.join(' · ') : t`所有普通会话`}
    </span>
  );
}

interface Draft {
  name: string;
  content: string;
  models: string;
  agents: string[];
  profiles: string[];
  directories: string;
  origins: ConversationRuleOrigin[];
  scope: ConversationRuleScope;
  enabled: boolean;
}

function draftOf(rule: ConversationRule | undefined, seed?: RuleSettingsTarget): Draft {
  return {
    name: rule?.name ?? seed?.name ?? '',
    content: rule?.content ?? seed?.content ?? '',
    models: (rule?.match.models ?? seed?.models ?? []).join(', '),
    agents: rule?.match.agents ?? seed?.agents ?? [],
    profiles: rule?.match.profiles ?? seed?.profiles ?? [],
    directories: (rule?.match.directories ?? []).join('\n'),
    origins: rule?.match.origins ?? [],
    scope: rule?.scope ?? 'standard',
    enabled: rule?.enabled !== false,
  };
}

function ruleOf(id: string, draft: Draft): ConversationRule {
  const list = (value: string, separator: RegExp) => [...new Set(value.split(separator).map((item) => item.trim()).filter(Boolean))];
  const models = list(draft.models, /[,，\n]/);
  const directories = list(draft.directories, /\n/);
  return {
    id,
    name: draft.name.trim(),
    content: draft.content.trim(),
    ...(draft.enabled ? {} : { enabled: false }),
    match: {
      ...(models.length ? { models } : {}),
      ...(draft.agents.length ? { agents: draft.agents } : {}),
      ...(draft.profiles.length ? { profiles: draft.profiles } : {}),
      ...(directories.length ? { directories } : {}),
      ...(draft.origins.length ? { origins: draft.origins } : {}),
    },
    ...(draft.scope !== 'standard' ? { scope: draft.scope } : {}),
  };
}

export interface RuleModelTarget {
  backendId: NativeBackendId;
  profileIds: string[];
}

export function ruleModelTargets(
  backends: readonly Pick<NativeBackendCatalogEntry, 'backendId' | 'available' | 'profiles'>[],
  selectedAgents: readonly string[],
  selectedProfiles: readonly string[],
): RuleModelTarget[] {
  const eligible = backends.filter((item) => !isModelChatBackendId(item.backendId));
  const filtered = selectedAgents.length
    ? eligible.filter((item) => selectedAgents.includes(item.backendId))
    : selectedProfiles.length
      ? eligible.filter((item) => item.profiles.some((profile) => selectedProfiles.includes(profile.id)))
      : eligible.filter((item) => item.available || item.profiles.length > 1);
  return filtered.flatMap((item) => {
    const matching = selectedProfiles.length
      ? item.profiles.filter((profile) => selectedProfiles.includes(profile.id))
      : item.profiles;
    if (selectedProfiles.length && !matching.length) return [];
    const ordered = [...matching].sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
    return [{ backendId: item.backendId, profileIds: ordered.map((profile) => profile.id) }];
  });
}

function ConversationRuleEditor({ rule, seed, busy, onClose, onSave }: {
  rule?: ConversationRule;
  seed?: RuleSettingsTarget;
  busy: boolean;
  onClose: () => void;
  onSave: (rule: ConversationRule) => Promise<void>;
}) {
  const { t } = useLingui();
  const [id] = useState(() => rule?.id ?? newId());
  const [initial] = useState(() => JSON.stringify(draftOf(rule)));
  const [draft, setDraft] = useState(() => draftOf(rule, seed));
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const discard = useDiscardGuard(rule ? JSON.stringify(draft) !== initial : Boolean(draft.name.trim() || draft.content.trim()), busy);
  const close = () => discard.close(onClose);
  const backends = useCatalog((state) => state.backends);
  const projects = useLists((state) => state.projects);
  const nativeBackendDefaults = useSettings((state) => state.nativeBackendDefaults);
  const subjects = useRuleSubjects();
  const originLabels = useRuleOriginLabels();

  const [modelOpen, setModelOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState('');
  const [extraModels, setExtraModels] = useState<string[]>([]);

  useEffect(() => {
    if (!modelOpen) return;
    const controller = new AbortController();
    const targets = ruleModelTargets(backends, draft.agents, draft.profiles);
    const found = new Set<string>();
    const merge = (values: Iterable<string | undefined>) => {
      if (controller.signal.aborted) return;
      let changed = false;
      for (const value of values) {
        const base = value ? stripModelParams(value) : '';
        if (base && !found.has(base)) {
          found.add(base);
          changed = true;
        }
      }
      if (changed) setExtraModels([...found]);
    };
    setExtraModels([]);
    for (const target of targets) {
      const selectedSet = draft.profiles.length ? new Set(target.profileIds) : undefined;
      void api.backendProfiles(target.backendId, controller.signal).then((response) => {
        const values: (string | undefined)[] = [];
        for (const profile of response.profiles) {
          if (selectedSet && !selectedSet.has(profile.id)) continue;
          values.push(profile.defaultModel, ...(profile.enabledModels ?? []));
        }
        merge(values);
      }).catch(() => undefined);

      const profileIds: Array<string | undefined> = target.profileIds.length ? target.profileIds : [undefined];
      for (const profileId of profileIds) {
        void api.backendCatalog(target.backendId, profileId, undefined, controller.signal).then((entry) => {
          merge([entry.defaultModel, ...(entry.models ?? []).map((model) => model.value)]);
        }).catch(() => undefined);
      }
    }
    return () => controller.abort();
  }, [modelOpen, backends, draft.agents, draft.profiles]);

  const knownModels = useMemo(() => {
    const values = new Set<string>(['*gemini*', '*claude*', '*gpt*']);
    for (const backend of backends) {
      for (const model of backend.models ?? []) {
        const base = stripModelParams(model.value);
        if (base) values.add(base);
      }
      if (backend.defaultModel) values.add(stripModelParams(backend.defaultModel));
      const fallback = nativeBackendDefaults?.[backend.backendId]?.model;
      if (fallback) values.add(stripModelParams(fallback));
    }
    for (const model of extraModels) values.add(model);
    for (const { session } of subjects) {
      if (session.model) values.add(stripModelParams(session.model));
    }
    return [...values].sort((a, b) => {
      const aWild = a.includes('*') || a.includes('?');
      const bWild = b.includes('*') || b.includes('?');
      if (aWild !== bWild) return aWild ? -1 : 1;
      return a.localeCompare(b);
    });
  }, [backends, nativeBackendDefaults, extraModels, subjects]);

  const selectedModels = useMemo(
    () => [...new Set(draft.models.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean))],
    [draft.models],
  );

  const setSelectedModels = (next: readonly string[]) => set({ models: [...new Set(next)].join(', ') });

  const toggleModelValue = (pattern: string, on: boolean) => {
    const next = on ? [...selectedModels, pattern] : selectedModels.filter((item) => item !== pattern);
    setSelectedModels(next);
  };

  const addModelFromQuery = () => {
    const value = modelQuery.trim();
    if (!value) return;
    if (!selectedModels.includes(value)) setSelectedModels([...selectedModels, value]);
    setModelQuery('');
  };

  const filteredModels = useMemo(() => {
    const list = [...new Set([...selectedModels, ...knownModels])];
    const needle = modelQuery.trim().toLowerCase();
    return needle ? list.filter((item) => item.toLowerCase().includes(needle)) : list;
  }, [selectedModels, knownModels, modelQuery]);

  const providerGroups = useMemo(() => backends
    .filter((backend) => !isModelChatBackendId(backend.backendId) && backend.profiles.length > 0)
    .map((backend) => ({
      backendId: backend.backendId,
      label: backend.label,
      profiles: backend.profiles,
    })), [backends]);

  const totalProfiles = providerGroups.reduce((sum, group) => sum + group.profiles.length, 0);
  const profileLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const group of providerGroups) {
      for (const profile of group.profiles) {
        map.set(profile.id, providerGroups.length > 1 ? `${group.label} · ${profile.name}` : profile.name);
      }
    }
    return map;
  }, [providerGroups]);

  const candidate = ruleOf(id, draft);
  const complete = Boolean(candidate.name && candidate.content);
  const charCount = draft.content.trim().length;
  const estTokens = estimateRuleTokens(draft.content);

  const preview = useMemo(() => {
    const checkRule: ConversationRule = { ...candidate, enabled: true };
    const examples: Array<{ id: string; title: string; detail: string }> = [];
    let count = 0;
    for (const { session, context } of subjects) {
      if (!matchConversationRules([checkRule], session, context).length) continue;
      count += 1;
      if (examples.length < 4) {
        const backendName = backends.find((item) => item.backendId === session.backendId)?.label ?? session.backendId ?? 'cursor';
        const model = session.model ?? context.effectiveModel;
        examples.push({
          id: session.id,
          title: session.title,
          detail: [backendName, model].filter(Boolean).join(' · '),
        });
      }
    }
    return { count, examples };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, subjects, backends]);

  const toggle = <T extends string>(list: T[], values: readonly T[], on: boolean) => (
    on ? [...new Set([...list, ...values])] : list.filter((item) => !values.includes(item))
  );

  const modelSummary = selectedModels.length
    ? selectedModels.join(', ')
    : t`全部模型`;
  const agentSummary = draft.agents.length === 0
    ? t`全部 Agent`
    : draft.agents.map((id) => backends.find((item) => item.backendId === id)?.label ?? id).join(', ');
  const providerSummary = draft.profiles.length === 0
    ? t`全部提供商`
    : draft.profiles.length === 1
      ? (profileLabelById.get(draft.profiles[0]!) ?? draft.profiles[0]!)
      : t`已选 ${draft.profiles.length} 个提供商`;
  const selectedOriginItems = CONVERSATION_ORIGIN_CHOICES.filter((item) => item.covers.some((value) => draft.origins.includes(value)));
  const originSummary = selectedOriginItems.length === 0
    ? t({ message: '全部来源', context: 'session-origin' })
    : selectedOriginItems.map((item) => originLabels[item.value]).join(', ');

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <DialogContent size="content" mobileFullscreen aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{rule ? t`编辑对话规则` : t`新建对话规则`}</DialogTitle>
        </DialogHeader>
        <DialogBody className="grid gap-x-6 gap-y-5 md:grid-cols-[minmax(0,1fr)_17.5rem]">
          <div className="flex min-w-0 flex-col gap-4">
            <Field label={t`名称`}>
              <Input
                autoFocus={!rule}
                maxLength={CONVERSATION_RULE_NAME_MAX}
                value={draft.name}
                placeholder={t`例如：汇报阶段性进展`}
                onChange={(event) => set({ name: event.target.value })}
              />
            </Field>
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-fg"><Trans>规则内容</Trans></span>
                <span className={cn('text-2xs tabular-nums', charCount > LONG_RULE_CHARS ? 'text-warning' : 'text-fg-4')}>
                  {t`${charCount}/${CONVERSATION_RULE_CONTENT_MAX} 字 · ~${estTokens} tokens`}
                </span>
              </div>
              <Textarea
                aria-label={t`规则内容`}
                rows={9}
                maxLength={CONVERSATION_RULE_CONTENT_MAX}
                className="min-h-44 resize-y font-mono text-xs leading-relaxed"
                value={draft.content}
                placeholder={t`写入希望 Agent 遵守的工作习惯或模型补充指令…`}
                onChange={(event) => set({ content: event.target.value })}
              />
              {charCount > LONG_RULE_CHARS && (
                <p className="text-xs text-warning"><Trans>规则较长，将在首轮与规则变更时占用较多上下文。</Trans></p>
              )}
            </div>
            <div className="flex min-w-0 flex-col gap-2 edge-t pt-4">
              <span className="text-sm font-medium text-fg">
                {preview.count > 0 ? t`当前匹配 ${preview.count} 个活跃会话` : <Trans>当前暂无匹配的活跃会话</Trans>}
              </span>
              {preview.examples.length > 0 && (
                <ul className="flex min-w-0 flex-col gap-1.5">
                  {preview.examples.map((example) => (
                    <li key={example.id} className="flex min-w-0 items-baseline justify-between gap-3 overflow-hidden text-xs">
                      <span className="min-w-0 flex-1 truncate text-fg-2">{example.title}</span>
                      <span className="min-w-0 max-w-[55%] truncate font-mono text-fg-4">{example.detail}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-5 max-md:edge-t max-md:pt-5 md:edge-l md:pl-6">
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-fg"><Trans>模型</Trans></span>
              <Popover open={modelOpen} onOpenChange={(next) => { setModelOpen(next); if (!next) setModelQuery(''); }}>
                <PopoverTrigger
                  type="button"
                  aria-label={t`模型`}
                  className={cn(fieldClass, 'flex h-8 items-center gap-2 text-left max-md:h-11 max-md:px-3 max-md:text-base data-[state=open]:border-accent data-[state=open]:ring-3 data-[state=open]:ring-accent/15')}
                >
                  <span className={cn('min-w-0 flex-1 truncate', selectedModels.length ? 'font-mono text-xs text-fg' : 'text-fg-4')}>{modelSummary}</span>
                  <IconChevronDown aria-hidden className="size-3.5 shrink-0 text-fg-3" />
                </PopoverTrigger>
                <PopoverContent mobileSheet align="end" className="w-[min(22rem,calc(100vw-16px))] p-2">
                  <SearchField
                    value={modelQuery}
                    onChange={setModelQuery}
                    placeholder={t`搜索或输入通配符，如 *gemini*`}
                    aria-label={t`搜索或输入模型`}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.nativeEvent.isComposing && modelQuery.trim()) {
                        event.preventDefault();
                        addModelFromQuery();
                      }
                    }}
                  />
                  {modelQuery.trim() && !selectedModels.includes(modelQuery.trim()) && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="mt-1.5 w-full justify-start font-mono text-xs"
                      onClick={addModelFromQuery}
                    >
                      <IconPlus />
                      <span>{t`添加「${modelQuery.trim()}」`}</span>
                    </Button>
                  )}
                  <div className="mt-1.5 flex max-h-56 flex-col gap-0.5 overflow-y-auto">
                    {filteredModels.map((model) => (
                      <label
                        key={model}
                        className="flex min-h-8 cursor-default items-center gap-2 rounded-menu-item px-2 text-sm text-fg hover:bg-hover max-md:min-h-11"
                      >
                        <Checkbox
                          checked={selectedModels.includes(model)}
                          onCheckedChange={(checked) => toggleModelValue(model, checked === true)}
                        />
                        <span className="min-w-0 flex-1 truncate font-mono text-xs">{model}</span>
                      </label>
                    ))}
                    {filteredModels.length === 0 && !modelQuery.trim() && (
                      <p className="px-2 py-3 text-xs text-fg-3"><Trans>暂无已发现的模型</Trans></p>
                    )}
                  </div>
                  {selectedModels.length > 0 && (
                    <div className="mt-1.5 flex justify-end edge-t pt-1.5">
                      <Button size="xs" variant="quiet" onClick={() => setSelectedModels([])}><Trans>清除</Trans></Button>
                    </div>
                  )}
                </PopoverContent>
              </Popover>
              <span className="text-2xs text-fg-3"><Trans>支持通配符 *；留空不限模型</Trans></span>
            </div>

            {backends.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-fg">Agent</span>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    type="button"
                    aria-label="Agent"
                    className={cn(fieldClass, 'flex h-8 items-center gap-2 text-left max-md:h-11 max-md:px-3 max-md:text-base data-[state=open]:border-accent data-[state=open]:ring-3 data-[state=open]:ring-accent/15')}
                  >
                    <span className={cn('min-w-0 flex-1 truncate', !draft.agents.length && 'text-fg-4')}>{agentSummary}</span>
                    <IconChevronDown aria-hidden className="size-3.5 shrink-0 text-fg-3" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="max-h-[min(60dvh,360px)] w-[var(--radix-dropdown-menu-trigger-width)] min-w-44 overflow-y-auto">
                    {backends.map((item) => (
                      <DropdownMenuCheckboxItem
                        key={item.backendId}
                        checked={draft.agents.includes(item.backendId)}
                        textValue={item.label}
                        onCheckedChange={(checked) => set({ agents: toggle(draft.agents, [item.backendId], checked === true) })}
                        onSelect={(event) => event.preventDefault()}
                      >
                        <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      </DropdownMenuCheckboxItem>
                    ))}
                    {draft.agents.length > 0 && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onSelect={() => set({ agents: [] })}>
                          <span className="text-fg-3"><Trans>清除</Trans></span>
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}

            {totalProfiles > 1 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-fg"><Trans>提供商</Trans></span>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    type="button"
                    aria-label={t`提供商`}
                    className={cn(fieldClass, 'flex h-8 items-center gap-2 text-left max-md:h-11 max-md:px-3 max-md:text-base data-[state=open]:border-accent data-[state=open]:ring-3 data-[state=open]:ring-accent/15')}
                  >
                    <span className={cn('min-w-0 flex-1 truncate', !draft.profiles.length && 'text-fg-4')}>{providerSummary}</span>
                    <IconChevronDown aria-hidden className="size-3.5 shrink-0 text-fg-3" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="max-h-[min(60dvh,360px)] w-[min(22rem,calc(100vw-16px))] overflow-y-auto">
                    {providerGroups.map((group, index) => (
                      <DropdownMenuGroup key={group.backendId}>
                        {index > 0 && <DropdownMenuSeparator />}
                        <DropdownMenuLabel>{group.label}</DropdownMenuLabel>
                        {group.profiles.map((profile) => (
                          <DropdownMenuCheckboxItem
                            key={`${group.backendId}:${profile.id}`}
                            checked={draft.profiles.includes(profile.id)}
                            textValue={`${group.label} ${profile.name}`}
                            onCheckedChange={(checked) => set({ profiles: toggle(draft.profiles, [profile.id], checked === true) })}
                            onSelect={(event) => event.preventDefault()}
                          >
                            <span className="min-w-0 flex-1 truncate">{profile.name}</span>
                          </DropdownMenuCheckboxItem>
                        ))}
                      </DropdownMenuGroup>
                    ))}
                    {draft.profiles.length > 0 && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onSelect={() => set({ profiles: [] })}>
                          <span className="text-fg-3"><Trans>清除</Trans></span>
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            )}

            <RuleDirectoryField value={draft.directories} projects={projects} onChange={(directories) => set({ directories })} />

            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-fg"><Trans>来源</Trans></span>
              <DropdownMenu>
                <DropdownMenuTrigger
                  type="button"
                  aria-label={t`来源`}
                  className={cn(fieldClass, 'flex h-8 items-center gap-2 text-left max-md:h-11 max-md:px-3 max-md:text-base data-[state=open]:border-accent data-[state=open]:ring-3 data-[state=open]:ring-accent/15')}
                >
                  <span className={cn('min-w-0 flex-1 truncate', !selectedOriginItems.length && 'text-fg-4')}>{originSummary}</span>
                  <IconChevronDown aria-hidden className="size-3.5 shrink-0 text-fg-3" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="max-h-[min(60dvh,360px)] w-[var(--radix-dropdown-menu-trigger-width)] min-w-44 overflow-y-auto">
                  {CONVERSATION_ORIGIN_CHOICES.map((item) => (
                    <DropdownMenuCheckboxItem
                      key={item.value}
                      checked={item.covers.some((value) => draft.origins.includes(value))}
                      textValue={originLabels[item.value]}
                      onCheckedChange={(checked) => set({ origins: toggle(draft.origins, item.covers, checked === true) })}
                      onSelect={(event) => event.preventDefault()}
                    >
                      <span className="min-w-0 flex-1 truncate">{originLabels[item.value]}</span>
                    </DropdownMenuCheckboxItem>
                  ))}
                  {selectedOriginItems.length > 0 && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onSelect={() => set({ origins: [] })}>
                        <span className="text-fg-3"><Trans>清除</Trans></span>
                      </DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            <div className="flex flex-col gap-2 edge-t pt-5">
              <span className="text-sm font-medium text-fg"><Trans>适用于</Trans></span>
              <Segmented<Draft['scope']>
                fill
                value={draft.scope}
                onChange={(scope) => set({ scope })}
                ariaLabel={t`适用于`}
                options={[
                  { value: 'standard', label: t`普通会话` },
                  { value: 'member', label: t`团队成员` },
                  { value: 'all', label: t`全部` },
                ]}
              />
            </div>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={close}><Trans context="tasks-cancel-action">取消</Trans></Button>
          <Button variant="primary" disabled={!complete} busy={busy} onClick={() => void onSave(candidate)}><Trans>保存</Trans></Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
