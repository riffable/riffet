import { useMemo } from 'react';
import type { ModelInfo } from '@contracts';
import type { PluginModelTarget } from '@riffet/plugin-api';
import { catalogParams, catalogSelection, displayModelLabel, parseSelection, type ModelParam } from '@/lib/models';
import { cleanLabel } from '@/lib/utils';
import { ModelPickerView, type ModelProviderChoices } from '../../app/session/ModelPickerView';

type PickerProps = {
  label: string;
  placeholder?: string;
  value: string;
  disabled?: boolean;
} & (
  | { targets: PluginModelTarget[]; effort?: string; defaultLabel: string; onChange: (id: string, effort?: string) => void }
  | { models: ModelInfo[]; onChange: (selection: string) => void }
);

// Keep target ids opaque. Two providers may serve a model with exactly the same name.
function groupTargets(targets: PluginModelTarget[]) {
  const groups = new Map<string, ModelProviderChoices>();
  for (const target of targets) {
    const id = target.providerId ?? target.backendId;
    let group = groups.get(id);
    if (!group) {
      group = {
        id, label: target.providerName ?? target.backendId, models: [],
        agent: { id: target.backendId, label: target.backendId, icon: null },
      };
      groups.set(id, group);
    }
    group.models.push({
      id: target.id, label: target.providerId ? target.model : target.label,
      group: [target.backendId, target.providerName].filter(Boolean).join(' · '),
    });
  }
  const providers = [...groups.values()];
  for (const source of providers) {
    const agent = source.agent!;
    if (source.label !== agent.label && !providers.some(other => other !== source && other.agent?.id === agent.id)) {
      agent.label = [agent.label, source.label].join(' · ');
    }
  }
  return { providers, models: providers.flatMap((source) => source.models) };
}

/** The frame owns a catalog, never a workbench account, session or usage subscription. */
export function ModelPicker(props: PickerProps) {
  const { label, placeholder, disabled, value } = props;
  const targets = 'targets' in props ? props.targets : undefined;
  const groups = useMemo(() => groupTargets(targets ?? []), [targets]);
  const field = {
    labelText: label, placeholder, disabled, paramsInTrigger: true, side: 'bottom' as const,
    className: 'h-8 w-full justify-start rounded-control border border-line-strong bg-elevated px-2.5 text-fg-2 max-md:h-11',
    labelClassName: 'min-w-0 flex-1 truncate text-left max-w-none sm:max-w-none',
  };
  if ('targets' in props) {
    const current = props.targets.find((item) => item.id === value);
    const params: ModelParam[] = current?.efforts?.length ? [{
      id: 'effort', category: 'thought_level', name: 'Effort', value: props.effort ?? 'default',
      options: [{ value: 'default', label: props.defaultLabel }, ...current.efforts.map(level => ({ value: level, label: level }))],
    }] : [];
    return <ModelPickerView
      {...field} {...groups} value={current?.id} activeProviderId={current?.providerId ?? current?.backendId}
      selectionDetail={current?.providerName ? [current.backendId, current.providerName].join(' / ') : undefined}
      params={params} onChange={id => props.onChange(id)}
      onParamChange={(_, next) => props.onChange(value, next === 'default' ? undefined : next)}
    />;
  }
  const { model, params } = parseSelection(value);
  return <ModelPickerView
    {...field} models={props.models.map(item => ({ id: item.value, label: cleanLabel(item.name) || displayModelLabel(item.value) }))}
    value={model} params={catalogParams(props.models, model, params)}
    onChange={id => props.onChange(catalogSelection(props.models, id))}
    onParamChange={(key, next) => props.onChange(catalogSelection(props.models, model, { ...params, [key]: next }, key))}
  />;
}
