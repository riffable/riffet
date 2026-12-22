import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { TerminalServerMessage } from '@contracts';
import { confirmDialog } from '@/lib/dialogs';

type UrlHandoffMessage = Extract<TerminalServerMessage, { type: 'urlHandoff' }>;
type DeviceAuthMessage = Extract<TerminalServerMessage, { type: 'deviceAuth' }>;

/**
 * Shell URL-open requests (the Riffet BROWSER/xdg-open shim) are confirmed
 * before leaving the terminal. The confirm click is the user gesture that lets
 * the popup open.
 */
export async function handleTerminalUrlHandoff(message: UrlHandoffMessage, isActive: () => boolean): Promise<void> {
  if (!isActive()) return;
  const allowed = await confirmDialog({
    title: i18n._(msg`终端请求打开链接`),
    detail: message.url,
    confirmLabel: i18n._(msg`打开`),
    ifIdle: true,
  });
  if (!allowed || !isActive()) return;
  window.open(message.url, '_blank', 'noopener,noreferrer');
}

/**
 * OAuth device-authorization codes detected in output: copy the code and, when
 * a verification page is known, open it.
 */
export async function handleTerminalDeviceAuth(message: DeviceAuthMessage, isActive: () => boolean): Promise<void> {
  if (!isActive()) return;
  const uri = message.verificationUri;
  const allowed = await confirmDialog({
    title: i18n._(msg`设备授权码`),
    description: message.code,
    detail: uri,
    confirmLabel: i18n._(uri ? msg`复制并打开授权页` : msg`复制代码`),
    ifIdle: true,
  });
  if (!allowed || !isActive()) return;
  await navigator.clipboard?.writeText(message.code).catch(() => undefined);
  if (uri) window.open(uri, '_blank', 'noopener,noreferrer');
}
