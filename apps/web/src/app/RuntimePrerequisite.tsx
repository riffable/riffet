import type { ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { RuntimePrerequisite } from '@contracts';
import { IconRefreshCw } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Notice } from '@/components/ui/notice';
import { HttpError } from '@/lib/errors';
import { cn } from '@/lib/utils';

/** Extracts a structured host prerequisite (e.g. missing/old tmux) from a server error payload. */
export function prerequisiteFromError(error: unknown): RuntimePrerequisite | undefined {
  if (!(error instanceof HttpError)) return undefined;
  if (error.code !== 'TMUX_MISSING' && error.code !== 'TMUX_TOO_OLD') return undefined;
  const candidate = (error.details as { prerequisite?: unknown } | undefined)?.prerequisite;
  if (!candidate || typeof candidate !== 'object') return undefined;
  const record = candidate as Partial<RuntimePrerequisite>;
  if (record.kind !== 'tmux') return undefined;
  if (record.status !== 'missing' && record.status !== 'too_old') return undefined;
  if (typeof record.minVersion !== 'string' || typeof record.installCommand !== 'string') return undefined;
  return {
    kind: 'tmux',
    status: record.status,
    ...(typeof record.version === 'string' && record.version ? { version: record.version } : {}),
    minVersion: record.minVersion,
    installCommand: record.installCommand,
  };
}

/** Localized short tag, title and factual description for a missing or outdated host prerequisite. */
export function usePrerequisiteCopy(
  prerequisite: RuntimePrerequisite,
  options?: { subject?: string; serverName?: string },
) {
  const { t } = useLingui();
  const { subject, serverName } = options ?? {};
  const shortTag = prerequisite.status === 'too_old' ? t`tmux 过旧` : t`需要 tmux`;
  const title = subject
    ? t`${subject} 需要 tmux ${prerequisite.minVersion}+`
    : t`需要 tmux ${prerequisite.minVersion}+`;
  const description = serverName
    ? prerequisite.status === 'too_old'
      ? prerequisite.version
        ? t`${serverName} 当前为 tmux ${prerequisite.version}，升级后无需重启服务`
        : t`${serverName} 的 tmux 版本过低，升级后无需重启服务`
      : t`在 ${serverName} 安装后即可使用，无需重启服务`
    : prerequisite.status === 'too_old'
      ? prerequisite.version
        ? t`当前为 tmux ${prerequisite.version}，升级后无需重启服务`
        : t`当前 tmux 版本过低，升级后无需重启服务`
      : t`用于保持会话与终端，安装后无需重启服务`;
  return { shortTag, title, description };
}

/** Single-line copyable shell command snippet matching the onboarding install bar. */
export function CommandSnippet({ command, className }: { command: string; className?: string }) {
  return (
    <div className={cn('flex h-9 w-full items-center gap-2 rounded-control bg-subtle pl-3 pr-1.5 ring-1 ring-line ring-inset', className)}>
      <code className="min-w-0 flex-1 truncate font-mono text-xs text-fg select-all">{command}</code>
      <CopyButton text={command} size="xs" />
    </div>
  );
}

/** In-place panel for Popover / Sheet views (ModelPicker right pane, mobile model sheet). */
export function PrerequisitePanel({ prerequisite, subject, icon, serverName, rechecking = false, onRecheck, className }: {
  prerequisite: RuntimePrerequisite;
  subject?: string;
  icon?: ReactNode;
  serverName?: string;
  rechecking?: boolean;
  onRecheck?: () => void;
  className?: string;
}) {
  const copy = usePrerequisiteCopy(prerequisite, { ...(subject ? { subject } : {}), ...(serverName ? { serverName } : {}) });
  return (
    <div role="status" className={cn('flex min-h-0 flex-1 flex-col justify-center gap-3 overflow-y-auto p-4', className)}>
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2 text-sm font-medium text-fg">
          {icon}
          <span className="min-w-0 truncate">{copy.title}</span>
        </div>
        <p className="text-xs leading-relaxed text-fg-3">{copy.description}</p>
      </div>
      <CommandSnippet command={prerequisite.installCommand} />
      {onRecheck && (
        <div className="flex items-center justify-end">
          <Button size="xs" variant="secondary" busy={rechecking} onClick={onRecheck}>
            <IconRefreshCw />
            <Trans>重新检测</Trans>
          </Button>
        </div>
      )}
    </div>
  );
}

/** Standing warning notice for composer / settings surfaces; tint is the boundary, no frame. */
export function PrerequisiteNotice({ prerequisite, subject, serverName, rechecking = false, onRecheck, className }: {
  prerequisite: RuntimePrerequisite;
  subject?: string;
  serverName?: string;
  rechecking?: boolean;
  onRecheck?: () => void;
  className?: string;
}) {
  const copy = usePrerequisiteCopy(prerequisite, { ...(subject ? { subject } : {}), ...(serverName ? { serverName } : {}) });
  return (
    <Notice tone="warning" className={cn('text-xs', className)}>
      <div className="flex flex-col gap-2">
        <div>
          <p className="font-medium text-fg">{copy.title}</p>
          <p className="mt-0.5 text-fg-3">{copy.description}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex h-7 max-w-full items-center gap-1 rounded-small bg-bg/80 pl-2 pr-1 ring-1 ring-line ring-inset">
            <code className="min-w-0 truncate font-mono text-xs text-fg select-all">{prerequisite.installCommand}</code>
            <CopyButton text={prerequisite.installCommand} size="xs" />
          </span>
          {onRecheck && (
            <Button size="xs" variant="quiet" busy={rechecking} onClick={onRecheck}>
              <IconRefreshCw />
              <Trans>重新检测</Trans>
            </Button>
          )}
        </div>
      </div>
    </Notice>
  );
}
