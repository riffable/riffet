import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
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
export function presentFailure(text: string, detail?: string, options?: { retrying?: boolean }): PresentedFailure {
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
