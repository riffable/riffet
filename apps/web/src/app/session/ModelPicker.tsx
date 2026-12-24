import { useLingui } from '@lingui/react/macro';
import { useUsage } from '@/lib/usage-store';
import { presentFailure } from './failurePresentation';
import { useLingering, WAIT_GRACE_MS } from './sessionLayout';
import { useSessionViewShows } from './sessionViewPrefs';
import { ModelPickerView, type ModelPickerProps } from './ModelPickerView';

export { modelUsageStatus, selectionTags, sourceTitle, type ModelPickerProps, type ModelProviderChoices, type ProviderHeading } from './ModelPickerView';

/** The workbench supplies the catalog's diagnostics, usage subscription and session preferences. */
export function ModelPicker(props: ModelPickerProps) {
  const { t } = useLingui();
  const { usage, loading: usageLoading, reload: reloadUsage } = useUsage(props.usageTarget);
  const waited = useLingering(props.loading ?? false, WAIT_GRACE_MS);
  const shows = useSessionViewShows();
  const catalogError = props.error?.trim();
  const presentedCatalogError = catalogError ? presentFailure(catalogError) : undefined;
  return <ModelPickerView
    {...props}
    placeholder={props.placeholder ?? t`默认模型`}
    labelText={t({ message: '选择模型', context: 'session-model-picker-label' })}
    host={{
      usage, usageLoading, reloadUsage, waited, shows,
      fallback: (fallbackActualLabel, fallbackOriginalLabel) => fallbackOriginalLabel
        ? t`已由 ${fallbackOriginalLabel} 降级为 ${fallbackActualLabel}` : t`当前已切换为 ${fallbackActualLabel}`,
      failure: presentedCatalogError ? t`无法读取模型列表：${presentedCatalogError.title}` : undefined,
      failureHint: presentedCatalogError?.hint,
      failureDetail: presentedCatalogError?.detail,
      presentIssue: (issue: string) => {
        const presented = presentFailure(issue);
        return {
          title: presented.title,
          ...(presented.hint ? { hint: presented.hint } : {}),
          ...(presented.detail ? { detail: presented.detail } : {}),
        };
      },
      empty: t`没有可用模型`, reload: t`重新加载模型列表`, retry: t`重试`,
      searchMembers: t`搜索成员或模型`, members: t`成员与模型`, noMatches: t`没有匹配的成员或模型`, chooseMember: t`选择成员或模型`,
      multiplierLabel: t`消耗倍率`, supplementalBalance: t`补充余额`,
    }}
  />;
}
