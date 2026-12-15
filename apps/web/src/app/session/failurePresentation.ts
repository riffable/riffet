import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { errorRecoveryTarget, type ErrorRecoveryTarget, type NativeBackendId, type Run } from '@contracts';
import { textOf } from '@/lib/errors';
import { safeDiagnostic } from '../../../../../packages/plugin-api/src/kit/error-diagnostics';
import type { WorkbenchStores } from '../state/stores';
import { classifyFailure, describeFailure, type FailureKind } from '../../../../../packages/timeline/src/failures';

export interface PresentedFailure {
  kind?: FailureKind;
  /** Short, user-facing headline describing what happened. */
  title: string;
  /** Optional one-sentence next step for the reader. */
  hint?: string;
  /** Single-line combined summary for compact slots like notices and menus. */
  summary: string;
  /** Raw upstream/provider diagnostic preserved behind an expandable disclosure. */
  detail?: string;
}

/** Only local, capability-checked callbacks. A code cannot supply a URL or authorize a retry. */
export type FailureNavigation = Partial<Record<ErrorRecoveryTarget, () => void>> & { remote?: boolean };

/** Resolve navigation against the rejected request, even if the user has since switched providers. */
export function failureSettings({ nav, ui }: Pick<WorkbenchStores, 'nav' | 'ui'>, backendId?: NativeBackendId, profileId?: string | null) {
  const open = (page: 'providers' | 'backends') => void nav.navigate(() => {
    if (page === 'providers') {
      if (backendId && profileId) ui.setProviderTarget({ kind: 'edit', backendId, profileId });
      else ui.clearProviderTarget();
    }
    nav.openSettings(page);
    ui.setMobileSidebar(false);
  }, { keepUnderlying: true, history: 'push' });
  return { provider: () => open('providers'), settings: () => open('backends') };
}

/** A specific diagnostic can accompany a generic RUN_NOT_SENT. Keep params on their own code. */
export function presentSendFailure(run: Pick<Run, 'error' | 'errorRef' | 'native'>) {
  const diagnostic = run.native?.diagnostic;
  const code = diagnostic?.code ?? run.errorRef?.code;
  const message = safeDiagnostic(diagnostic?.message || run.error || '');
  const cause = code && code !== run.errorRef?.code ? textOf({ code }, message) : undefined;
  const localized = cause || (run.errorRef && textOf(run.errorRef, message));
  const fallback = localized ? undefined : presentFailure(message);
  const hint = localized || fallback?.summary;
  const target = (code && errorRecoveryTarget(code)) || (run.errorRef && errorRecoveryTarget(run.errorRef.code)) || providerTarget(fallback?.kind);
  const detail = [message, code, diagnostic?.stage, diagnostic?.at].filter(Boolean).join('\n');
  return { hint, code, target, detail: detail && detail !== hint ? detail : undefined };
}

export function providerTarget(kind?: FailureKind) {
  return kind === 'auth' || kind === 'endpoint_not_found' ? 'provider' as const : undefined;
}

function localizedCopy(kind: FailureKind, retrying: boolean): { title: string; hint?: string } {
  switch (kind) {
    case 'network':
      return {
        title: retrying ? i18n._(msg`无法连接到模型服务，正在重试`) : i18n._(msg`无法连接到模型服务`),
        hint: i18n._(msg`请检查网络、VPN 或代理设置后重试`),
      };
    case 'upstream_unavailable':
      return {
        title: retrying ? i18n._(msg`模型服务暂时不可用，正在重试`) : i18n._(msg`模型服务暂时不可用`),
        hint: i18n._(msg`请稍后重试，或切换其他模型与提供商`),
      };
    case 'rate_limit':
      return {
        title: retrying ? i18n._(msg`请求受限，正在重试`) : i18n._(msg`请求限流或额度不足`),
        hint: i18n._(msg`请稍后重试，或切换其他模型与提供商`),
      };
    case 'auth':
      return {
        title: i18n._(msg`模型服务鉴权失败`),
        hint: i18n._(msg`请检查当前提供商的登录状态或 API 密钥`),
      };
    case 'endpoint_not_found':
      return {
        title: i18n._(msg`模型或接口地址不可用`),
        hint: i18n._(msg`请检查当前模型与提供商的接口地址配置`),
      };
    case 'safety':
      return {
        title: i18n._(msg`请求被模型安全策略拦截`),
      };
  }
}

/**
 * Turns a raw provider or transport failure into readable, localized copy while preserving the
 * original diagnostic in `detail`. When a caller explicitly supplied a custom summary (`text`)
 * alongside a raw `detail`, that summary is respected instead of overwritten.
 */
export function presentFailure(input: string, diagnostic?: string, options?: { retrying?: boolean }): PresentedFailure {
  // Historical rows and unstructured provider errors can predate host-side redaction.
  const text = safeDiagnostic(input);
  const detail = diagnostic && safeDiagnostic(diagnostic);
  const retrying = options?.retrying === true;
  const raw = (detail ?? text).trim();
  const isRawFromDescribe = !detail || text === detail || text === describeFailure(detail).message;
  if (isRawFromDescribe) {
    const kind = classifyFailure(raw);
    if (kind) {
      const { title, hint } = localizedCopy(kind, retrying);
      const summary = hint ? i18n._(msg`${title}，${hint}`) : title;
      return { kind, title, ...(hint ? { hint } : {}), summary, detail: raw };
    }
  }
  const description = detail ? { message: text, detail } : describeFailure(text);
  return {
    title: description.message,
    summary: description.message,
    ...(description.detail ? { detail: description.detail } : {}),
  };
}
