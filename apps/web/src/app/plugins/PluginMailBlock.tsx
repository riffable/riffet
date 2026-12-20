import { useCallback, useEffect, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { type MailAccount, type MailState, type PluginDescriptor } from '@contracts';
import { IconChevronRight, IconInbox } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { StatusDot } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { api } from '@/lib/api';
import { localizedText } from '@/lib/plugins';
import { cn, errorMessage } from '@/lib/utils';
import { SettingsGroup } from '../settings/SettingsLayout';

const declaredIds = (plugin: PluginDescriptor): string[] => plugin.declared?.mailProviders?.map((item) => item.id) ?? [];

/** Whether the plugin provides at least one mail platform, so its page gets the mail accounts block. */
export function hasMailBlock(plugin: PluginDescriptor): boolean {
  return declaredIds(plugin).length > 0;
}

// Keep the last reading while navigating within plugin details; refresh in background.
let cached: MailState | undefined;

/**
 * Host-drawn `mailProviders` summary block on a plugin's details page (docs/design/system/plugins.md §6.3):
 * shows each account's address and authorization state, with a direct link into the unified Mail workbench.
 */
export function PluginMailBlock({ plugin, disabled, onOpenMail }: {
  plugin: PluginDescriptor;
  disabled?: boolean;
  onOpenMail?: () => void;
}) {
  const { t, i18n } = useLingui();
  const ids = useMemo(() => declaredIds(plugin), [plugin]);
  const [state, setState] = useState<MailState | undefined>(cached);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    api.mailState(controller.signal)
      .then((next) => { cached = next; setState(next); setError(''); })
      .catch((failure) => { if (!controller.signal.aborted) setError(errorMessage(failure, t`无法读取邮箱账号`)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [tick, t]);

  const accounts = useMemo(
    () => (state?.accounts ?? []).filter((account) => ids.includes(account.providerId)),
    [state, ids],
  );
  const platform = localizedText(plugin.declared?.mailProviders?.[0]?.title, [i18n.locale]) ?? localizedText(plugin.title, [i18n.locale]) ?? plugin.name;

  const summary = (account: MailAccount) => {
    switch (account.status) {
      case 'ready': return { tone: 'success' as const, label: t`已连接` };
      case 'login_required': return { tone: 'warning' as const, label: t`需要授权` };
      default: return { tone: 'danger' as const, label: t`不可用` };
    }
  };

  return (
    <SettingsGroup
      title={t({ message: '邮箱账号', context: 'plugin-mail-section' })}
      loading={loading && !state}
      action={onOpenMail ? (
        <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={onOpenMail}>
          <IconInbox />
          <Trans>打开邮箱</Trans>
        </Button>
      ) : undefined}
    >
      {error && (
        <div role="alert" className="flex items-center justify-between gap-3 py-4">
          <span className="min-w-0 break-words text-sm text-danger">{error}</span>
          <Button type="button" size="xs" variant="secondary" disabled={loading} onClick={reload}><Trans>重试</Trans></Button>
        </div>
      )}
      {state && accounts.length === 0 && !error && (
        <div className="flex flex-col items-center gap-3 py-6 text-center">
          <p className="text-sm text-fg-3"><Trans>还没有可用的{platform}账号</Trans></p>
        </div>
      )}
      {accounts.length > 0 && (
        <div className={cn('flex flex-col transition-opacity duration-[var(--duration-fast)] [&>*+*]:edge-t', loading && 'opacity-60')} aria-busy={loading}>
          {accounts.map((account) => {
            const { tone, label } = summary(account);
            const name = account.email || account.displayName || platform;
            return (
              <Tip key={account.id} label={account.statusMessage}>
                <button
                  type="button"
                  disabled={disabled || !onOpenMail}
                  onClick={() => onOpenMail?.()}
                  className="card-row -mx-4 flex min-h-14 items-center gap-3 px-4 text-left outline-none max-md:-mx-3 max-md:px-3"
                >
                  <IconInbox className="size-4 shrink-0 text-fg-3" />
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{name}</span>
                  <span className="flex shrink-0 items-center gap-1.5 text-sm text-fg-2"><StatusDot tone={tone} />{label}</span>
                  {onOpenMail && <IconChevronRight className="size-4 shrink-0 text-fg-4" />}
                </button>
              </Tip>
            );
          })}
        </div>
      )}
    </SettingsGroup>
  );
}
