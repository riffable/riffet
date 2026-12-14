import { isOn, MAX_VALUE, paramKind, parseSelection, type ModelInfo, type ModelParam } from '@contracts';
import { cleanLabel } from './utils';

export {
  MAX_VALUE, catalogEntry, catalogParams, catalogSelection, contextChoices, isOn, maxOption, nativeFastUnavailable,
  normalizeNativeFastSelection, paramKind, paramsFromOptions, parseSelection, pickedSelection, serializeSelection, toggledValue,
} from '@contracts';
export type { ModelParam, ParamKind } from '@contracts';

const CLAUDE_MODEL_NAME_RE = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/i;

/** Formats a raw model identifier into a readable display label, preferring catalog names when available. */
export function displayModelLabel(id: string, catalog?: readonly Pick<ModelInfo, 'value' | 'name'>[]): string {
  const bare = parseSelection(id).model.trim();
  if (!bare) return '';
  const withoutContext = bare.replace(/(?:\[1m\])+$/i, '');
  const entry = catalog?.find((item) => item.value === bare || item.value === withoutContext);
  if (entry) return cleanLabel(entry.name);
  const match = CLAUDE_MODEL_NAME_RE.exec(withoutContext);
  if (match) {
    const family = match[1]!.toLowerCase();
    return `${family[0]!.toUpperCase()}${family.slice(1)} ${match[2]}${match[3] ? `.${match[3]}` : ''}`;
  }
  return cleanLabel(withoutContext);
}

// `xhigh` keeps the CLI's own token as its label; the CLI reports a friendlier
// "very high" for it, but the token is what users compare against in the CLI/TUI.
const effortLabels: Record<string, string> = { none: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'xhigh', 'extra-high': 'xhigh', max: 'Max' };

export function optionLabel(param: ModelParam, value: string): string {
  if (param.id === 'search') {
    if (value === 'true') return 'On';
    if (value === 'false') return 'Off';
  }
  if (paramKind(param) === 'effort') return effortLabels[value] ?? param.options.find((option) => option.value === value)?.label ?? value;
  return param.options.find((option) => option.value === value)?.label ?? value;
}

export function paramTitle(param: ModelParam): string {
  if (param.id === 'search') return 'Web search';
  switch (paramKind(param)) {
    case 'effort': return 'Effort';
    case 'fast': return 'Fast';
    case 'max': return 'Max';
    case 'toggle': return param.id === 'thinking' ? 'Thinking' : param.name;
    default: return param.id === 'optimize_for' ? 'Routing' : param.name;
  }
}

export function paramHint(param: ModelParam): string {
  switch (paramKind(param)) {
    case 'fast': return 'Faster responses, higher usage';
    // Max has no hint: the switch and the window strip are two rows over one parameter, and a hint
    // here only said again what the strip below it shows. The strip is hidden while Max is on, so
    // there is exactly one place that names the window at any moment.
    case 'max': return '';
    case 'toggle': return param.id === 'thinking' ? 'Reason before responding' : param.description ?? '';
    default: return '';
  }
}

export function selectionTags(params: ModelParam[]) {
  const effort = params.find((param) => paramKind(param) === 'effort');
  const thinking = params.find((param) => paramKind(param) === 'toggle' && param.id === 'thinking');
  const fast = params.find((param) => paramKind(param) === 'fast');
  const max = params.find((param) => paramKind(param) === 'max');
  const context = params.find((param) => param.id === 'context' && paramKind(param) === 'select');
  return {
    // An empty value means "the family's own default", which the model's name already says; only a
    // named effort is worth repeating next to it.
    effort: thinking && !isOn(thinking) ? 'No thinking' : effort?.value && effort.value !== 'default' ? optionLabel(effort, effort.value) : undefined,
    fast: Boolean(fast && isOn(fast)),
    max: Boolean(max && isOn(max)),
    context: context && context.value !== 'default' ? optionLabel(context, context.value) : undefined,
  };
}
