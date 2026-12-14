import { Trans, useLingui } from '@lingui/react/macro';
import type { TitleRuleOrigin } from '@contracts';
import { IconFolderPlus } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Textarea } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { ProjectRecord } from '@/lib/api';

/** Origin choices shared across session rule editors; `automation` covers retired template/schedule origins. */
export const TITLE_ORIGIN_CHOICES: ReadonlyArray<{ value: TitleRuleOrigin; covers: TitleRuleOrigin[] }> = [
  { value: 'manual', covers: ['manual'] },
  { value: 'automation', covers: ['automation', 'template', 'schedule'] },
  { value: 'channel', covers: ['channel'] },
  { value: 'fork', covers: ['fork'] },
  { value: 'handoff', covers: ['handoff'] },
  { value: 'attempt', covers: ['attempt'] },
  { value: 'discussion', covers: ['discussion'] },
];

export const CONVERSATION_ORIGIN_CHOICES: ReadonlyArray<{ value: TitleRuleOrigin; covers: TitleRuleOrigin[] }> = [
  { value: 'manual', covers: ['manual'] },
  { value: 'automation', covers: ['automation', 'template', 'schedule'] },
  { value: 'channel', covers: ['channel'] },
  { value: 'fork', covers: ['fork'] },
  { value: 'handoff', covers: ['handoff'] },
  { value: 'attempt', covers: ['attempt'] },
  { value: 'call', covers: ['call'] },
];

export function useRuleOriginLabels(): Record<TitleRuleOrigin, string> {
  const { t } = useLingui();
  return {
    manual: t`手动新建`,
    automation: t`自动化`,
    template: t`自动化`,
    schedule: t`自动化`,
    channel: t`机器人`,
    assistant: t`团队成员`,
    fork: t`分支`,
    handoff: t({ message: '交接', context: 'session-origin' }),
    attempt: t`尝试`,
    discussion: t`侧边聊天`,
    call: t({ message: '调用', context: 'session-origin' }),
    link: t`互联的服务器`,
    plugin: t`插件`,
  };
}

/** Choices a rule matches any of; none checked means the condition is not used. */
export function RuleCheckList<T extends string>({ label, options, selected, onChange }: {
  label: string;
  options: Array<{ value: T; label: string; covers: T[] }>;
  selected: T[];
  onChange: (values: T[], on: boolean) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-sm font-medium text-fg">{label}</legend>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1">
        {options.map((option) => (
          <label key={option.value} className="flex min-h-8 min-w-0 items-center gap-2 text-sm text-fg-2 max-md:min-h-11">
            <Checkbox checked={option.covers.some((value) => selected.includes(value))} onCheckedChange={(checked) => onChange(option.covers, checked === true)} />
            <span className="min-w-0 truncate">{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Multi-line absolute/tilde directory condition with project quick-pick menu. */
export function RuleDirectoryField({ value, projects, onChange }: {
  value: string;
  projects: readonly ProjectRecord[];
  onChange: (next: string) => void;
}) {
  const { t } = useLingui();
  const pickable = projects.filter((project) => !project.system && !project.archivedAt && !project.worktree);
  const addDirectory = (cwd: string) => {
    const current = value.split('\n').map((item) => item.trim()).filter(Boolean);
    if (!current.includes(cwd)) onChange([...current, cwd].join('\n'));
  };
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-fg"><Trans>目录</Trans></span>
        {pickable.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-xs" variant="quiet" aria-label={t`添加项目目录`}><IconFolderPlus /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-[min(60dvh,360px)] overflow-y-auto">
              {pickable.map((project) => (
                <DropdownMenuItem key={project.id} onSelect={() => addDirectory(project.cwd)}>
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate">{project.name}</span>
                    <span className="truncate text-xs text-fg-3">{project.cwd}</span>
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      <Textarea aria-label={t`目录`} rows={3} className="resize-none font-mono" value={value} placeholder="~/work" onChange={(event) => onChange(event.target.value)} />
    </div>
  );
}
