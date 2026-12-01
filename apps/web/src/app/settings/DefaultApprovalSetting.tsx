import { useEffect, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { defaultBackendMode, defaultBackendPermission, type NativeBackendCapabilities, type NativeBackendId, type NativeBackendOption } from '@contracts';
import { Button } from '@/components/ui/button';
import { Select, Spinner } from '@/components/ui/controls';
import { api } from '@/lib/api';
import { cn, errorMessage } from '@/lib/utils';
import { isWarnedPermission, modeDescriptionOf, modeIconOf, PermissionIcon } from '../session/ApprovalPicker';
import { SettingsRow } from './SettingsLayout';

function useAgentCapabilities(backendId: NativeBackendId, offeredCapabilities: NativeBackendCapabilities | undefined, loadError: string) {
  const { t } = useLingui();
  const supplied = offeredCapabilities?.backendId === backendId ? offeredCapabilities : undefined;
  const [read, setRead] = useState<{ backendId: NativeBackendId; capabilities?: NativeBackendCapabilities; loading: boolean; error: string }>();
  const [retry, setRetry] = useState(0);
  const current = read?.backendId === backendId ? read : undefined;
  const capabilities = supplied ?? current?.capabilities;
  const loading = !capabilities && (!current || current.loading);
  const error = capabilities ? '' : current?.error ?? '';
  useEffect(() => {
    let active = true;
    if (supplied) {
      setRead({ backendId, capabilities: supplied, loading: false, error: '' });
      return () => { active = false; };
    }
    setRead((previous) => ({ backendId, capabilities: previous?.backendId === backendId ? previous.capabilities : undefined, loading: true, error: '' }));
    void api.backends().then((entries) => {
      if (!active) return;
      const entry = entries.find((item) => item.backendId === backendId);
      if (!entry) throw new Error(t`该 Agent 尚未配置提供商`);
      setRead({ backendId, capabilities: entry.capabilities, loading: false, error: '' });
    }).catch((failure) => {
      if (active) setRead((previous) => ({ backendId, capabilities: previous?.backendId === backendId ? previous.capabilities : undefined, loading: false, error: errorMessage(failure, loadError) }));
    });
    return () => { active = false; };
  }, [backendId, supplied, retry, loadError, t]);
  return { capabilities, loading, error, retry: () => setRetry((value) => value + 1) };
}

export function DefaultModeSetting({ backendId, capabilities: offeredCapabilities, value, disabled, onChange }: {
  backendId: NativeBackendId;
  capabilities?: NativeBackendCapabilities;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useLingui();
  const { capabilities } = useAgentCapabilities(backendId, offeredCapabilities, t`无法加载工作模式，请重试`);
  const modes = capabilities?.supportsModeSelection ? capabilities.modes : [];
  const options = useMemo(() => modes.map((item) => {
    const ModeIcon = modeIconOf(item.id);
    return {
      value: item.id,
      label: item.label,
      description: modeDescriptionOf(item),
      icon: <ModeIcon className="size-4 shrink-0 text-fg-3" />,
    };
  }), [modes]);
  if (modes.length <= 1) return null;
  const selected = (value && modes.some((item) => item.id === value) ? value : undefined) ?? defaultBackendMode(capabilities);
  return <SettingsRow title={t`默认工作模式`}>
    <Select label={t`默认工作模式`} className="w-64 max-md:w-full" value={selected} disabled={disabled} options={options} onChange={onChange} />
  </SettingsRow>;
}

export function DefaultApprovalSetting({ backendId, capabilities: offeredCapabilities, value, disabled, onChange }: {
  backendId: NativeBackendId;
  profileId?: string;
  /** Already read by the containing Agent page; the fallback also works outside StoresContext. */
  capabilities?: NativeBackendCapabilities;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useLingui();
  const { capabilities, loading, error, retry } = useAgentCapabilities(backendId, offeredCapabilities, t`无法加载权限模式，请重试`);
  const permissions = capabilities?.supportsPermissionSelection ? capabilities.permissions : [];
  const defaultPermissionId = capabilities?.defaultPermission ? defaultBackendPermission(capabilities) : undefined;
  const defaultPermissionOption = defaultPermissionId ? permissions.find((item) => item.id === defaultPermissionId) : undefined;
  const defaultLabel = defaultPermissionOption ? t`默认（${defaultPermissionOption.label}）` : t`沿用 CLI 默认`;
  const options = useMemo(() => {
    const list: NativeBackendOption[] = [{ id: '', label: defaultLabel, ...(defaultPermissionOption?.description ? { description: defaultPermissionOption.description } : {}) }, ...permissions];
    return list.map((item) => {
      const iconMode = item.id || defaultPermissionId || '';
      const warning = Boolean(item.id) && isWarnedPermission(permissions, item.id);
      return {
        value: item.id,
        label: item.label,
        description: item.description,
        tone: warning ? ('warning' as const) : undefined,
        icon: <PermissionIcon mode={iconMode} className={cn('size-4 shrink-0', warning ? 'text-warning' : 'text-fg-3')} />,
      };
    });
  }, [permissions, defaultLabel, defaultPermissionId, defaultPermissionOption?.description]);
  return <SettingsRow title={t`默认权限模式`} description={error || undefined}>
    {loading ? <Spinner /> : error ? <Button size="sm" variant="secondary" disabled={disabled} onClick={retry}><Trans>重试</Trans></Button>
      : permissions.length ? <Select label={t`默认权限模式`} className="w-64 max-md:w-full" value={value} disabled={disabled} options={options} onChange={onChange} />
        : <span className="text-xs text-fg-3"><Trans>暂不支持选择</Trans></span>}
  </SettingsRow>;
}
