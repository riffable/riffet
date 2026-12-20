import { useCallback, useEffect, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { type CodeHostingAccount, type CodeHostingState, type PluginDescriptor } from '@contracts';
import { IconChevronRight, IconGitPullRequest } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { StatusDot } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { localizedText } from '@/lib/plugins';
import { cn, errorMessage } from '@/lib/utils';
import { SettingsGroup } from '../settings/SettingsLayout';

const declaredIds = (plugin: PluginDescriptor): string[] => plugin.declared?.codeHostingProviders?.map((item) => item.id) ?? [];

/** Whether the plugin provides at least one code-hosting provider, so its page gets the summary block. */
export function hasCodeHostingBlock(plugin: PluginDescriptor): boolean {
  return declaredIds(plugin).length > 0;
}

// Keep the last reading while navigating within plugin details; refresh in background.
let cached: CodeHostingState | undefined;

/**
 * Host-drawn `codeHostingProviders` summary block on a plugin's details page:
 * shows matched domains, account status and login command hint, with a link to `/code`.
 */
export function PluginCodeHostingBlock({ plugin, disabled, onOpenCode }: {
  plugin: PluginDescriptor;
  disabled?: boolean;
  onOpenCode?: () => void;
}) {
  const { t, i18n } = useLingui();
  const ids = useMemo(() => declaredIds(plugin), [plugin]);
  const [state, setState] = useState<CodeHostingState | undefined>(cached);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    api.codeHostingState(tick > 0, controller.signal)
      .then((next) => { cached = next; setState(next); setError(''); })
      .catch((failure) => { if (!controller.signal.aborted) setError(errorMessage(failure, t`无法读取代码托管状态`)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [tick, t]);

  const accounts = useMemo(
    () => (state?.accounts ?? []).filter((account) => ids.includes(account.providerId)),
    [state, ids],
  );
  const providers = useMemo(
    () => (state?.providers ?? []).filter((provider) => ids.includes(provider.id)),
    [state, ids],
  );
  const platform = localizedText(plugin.declared?.codeHostingProviders?.[0]?.title, [i18n.locale]) ?? localizedText(plugin.title, [i18n.locale]) ?? plugin.name;

  const summary = (account: CodeHostingAccount) => {
    switch (account.status) {
      case 'ready': return { tone: 'success' as const, label: t`已连接` };
      case 'login_required': return { tone: 'warning' as const, label: t`需要登录` };
      default: return { tone: 'danger' as const, label: t`不可用` };
    }
  };

  return (
    <SettingsGroup
      title={t({ message: '代码托管', context: 'plugin-code-hosting-section' })}
      loading={loading && !state}
      action={onOpenCode ? (
        <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={onOpenCode}>
          <IconGitPullRequest />
          <Trans>打开代码工作台</Trans>
        </Button>
      ) : undefined}
    >
      {error && (
        <div role="alert" className="flex items-center justify-between gap-3 py-4">
          <span className="min-w-0 break-words text-sm text-danger">{error}</span>
          <Button type="button" size="xs" variant="secondary" disabled={loading} onClick={reload}><Trans>重试</Trans></Button>
        </div>
      )}
      {providers.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pb-2 text-xs text-fg-3">
          {providers.flatMap((provider) => provider.hosts).filter((h, i, arr) => arr.indexOf(h) === i).map((host) => (
            <span key={host} className="rounded-piece bg-muted px-1.5 py-0.5 font-mono text-2xs text-fg-2">{host}</span>
          ))}
        </div>
      )}
      {state && accounts.length === 0 && !error && (
        <div className="flex flex-col items-center gap-2 py-6 text-center">
          <p className="text-sm text-fg-3"><Trans>还没有可用的{platform}账号</Trans></p>
          {providers[0]?.hints?.loginCommand && (
            <code className="rounded-md bg-subtle px-2 py-1 font-mono text-xs text-fg">{providers[0].hints.loginCommand}</code>
          )}
        </div>
      )}
      {accounts.length > 0 && (
        <div className={cn('flex flex-col transition-opacity duration-[var(--duration-fast)] [&>*+*]:edge-t', loading && 'opacity-60')} aria-busy={loading}>
          {accounts.map((account) => {
            const { tone, label } = summary(account);
            const name = account.displayName || account.username || platform;
            return (
              <div key={account.id} className="flex flex-col gap-1.5">
                <Tip label={account.statusMessage}>
                  <button
                    type="button"
                    disabled={disabled || !onOpenCode}
                    onClick={() => onOpenCode?.()}
                    className="card-row -mx-4 flex min-h-14 items-center gap-3 px-4 text-left outline-none max-md:-mx-3 max-md:px-3"
                  >
                    <IconGitPullRequest className="size-4 shrink-0 text-fg-3" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium text-fg">{name}</div>
                      {account.hosts.length > 0 && (
                        <div className="truncate font-mono text-2xs text-fg-4">{account.hosts.join(', ')}</div>
                      )}
                    </div>
                    <span className="flex shrink-0 items-center gap-1.5 text-sm text-fg-2"><StatusDot tone={tone} />{label}</span>
                    {onOpenCode && <IconChevronRight className="size-4 shrink-0 text-fg-4" />}
                  </button>
                </Tip>
                {account.status !== 'ready' && account.hints?.loginCommand && (
                  <code className="mb-2 self-start rounded-md bg-subtle px-2 py-1 font-mono text-xs text-fg">{account.hints.loginCommand}</code>
                )}
              </div>
            );
          })}
        </div>
      )}
    </SettingsGroup>
  );
}
