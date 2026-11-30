import { randomUUID } from 'node:crypto';
import {
  isNativeBackendId,
  MODEL_CHAT_BUDGET,
  type AuxiliaryModelRef,
  type ModelChatConfigPatch,
  type ModelChatEffort,
  type ModelChatPinnedDoc,
  type ModelChatResponseFormat,
  type ModelConfigOption,
  type NativeBackendId,
} from '../../../../../packages/contracts/src/index.js';
import {
  AUXILIARY_MODEL_BACKENDS,
  gatewayProtocol,
  type ChatEffort,
} from '../../auxiliary/gateway.js';
import { AppError } from '../../errors.js';
import { estimateTokens } from '../../metrics/tokens.js';
import { parseNativeModelSelection, type NativeModelSelection } from '../shared/model-selection.js';

/** The plain conversation, without a preset. */
export const PLAIN_MODE = 'agent';
export const PRESET_MODE = 'preset:';

/** A chat model's value: the gateway model behind one backend profile, `<backend>:<profile>:<model>`, with `[effort=…,fast=…,search=…]` for its switches. */
export function chatModelValue(ref: AuxiliaryModelRef): string { return `${ref.backendId}:${ref.profileId}:${ref.model}`; }

const EFFORTS: readonly ChatEffort[] = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'adaptive'];
const MODEL_CHAT_EFFORTS = new Set<ModelChatEffort>(['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'adaptive']);
const MODEL_CHAT_STRATEGIES = new Set(['summary', 'window', 'full', 'stateless']);

export interface ChatModelRef extends AuxiliaryModelRef { search: boolean; effort?: ChatEffort; fast: boolean }

export function chatModelRef(value: string | undefined, discussion = false): ChatModelRef | undefined {
  const selection: NativeModelSelection = parseNativeModelSelection(value);
  const match = /^([^:]+):([^:]+):(.*)$/.exec(selection.model);
  if (!match || !isNativeBackendId(match[1]) || match[1] === 'chat') return undefined;
  if (discussion && !gatewayProtocol(match[1])) {
    // Native catalogs own the entire selector, including bracket parameters and provider namespaces.
    const model = value!.trim().slice(match[1].length + match[2]!.length + 2);
    return { backendId: match[1], profileId: match[2]!, model, search: false, fast: false };
  }
  if (!match[3] || !AUXILIARY_MODEL_BACKENDS.includes(match[1])) return undefined;
  const effort = EFFORTS.find(level => level === selection.params.effort);
  return { backendId: match[1] as NativeBackendId, profileId: match[2]!, model: match[3]!, search: selection.params.search === 'true', ...(effort ? { effort } : {}), fast: selection.params.fast === 'true' };
}

/** Only these gateways run a search themselves; any other model answers from what it knows. */
export const searches = (backendId: NativeBackendId) => { const protocol = gatewayProtocol(backendId); return protocol === 'anthropic' || protocol === 'responses'; };
/** OpenAI's priority tier exists only on the Responses API. */
export const fastens = (backendId: NativeBackendId) => gatewayProtocol(backendId) === 'responses';

/** The stored spelling of a ref: only switches its gateway honours, so a stale one cannot linger. */
export function chatSelection(ref: ChatModelRef): string {
  const params = [
    ...(ref.effort ? [`effort=${ref.effort}`] : []),
    ...(ref.fast && fastens(ref.backendId) ? ['fast=true'] : []),
    ...(ref.search && searches(ref.backendId) ? ['search=true'] : []),
  ];
  return params.length ? `${chatModelValue(ref)}[${params.join(',')}]` : chatModelValue(ref);
}

/** `default` sends nothing, so a model that cannot think is not asked to. */
export const EFFORT_OPTION: ModelConfigOption = {
  id: 'effort', name: 'Reasoning effort', category: 'thought_level', type: 'select', currentValue: 'default',
  options: [{ value: 'default', name: 'Default' }, ...['low', 'medium', 'high'].map(level => ({ value: level, name: level }))],
};
export const FAST_OPTION: ModelConfigOption = {
  id: 'fast', name: 'Fast', category: 'model_config', type: 'select', currentValue: 'false',
  options: [{ value: 'false', name: 'Off' }, { value: 'true', name: 'On' }],
};
export const SEARCH_OPTION: ModelConfigOption = {
  id: 'search', name: 'Web search', category: 'model_config', type: 'select', currentValue: 'false',
  options: [{ value: 'false', name: 'Off' }, { value: 'true', name: 'On' }],
};

export function resolveCompareTargets(
  primary: AuxiliaryModelRef & Partial<ChatModelRef>,
  primarySelection: string,
  compareModels: readonly string[] | undefined,
): Array<{ ref: AuxiliaryModelRef & Partial<ChatModelRef>; selection: string }> {
  const models: Array<{ ref: AuxiliaryModelRef & Partial<ChatModelRef>; selection: string }> = [
    { ref: primary, selection: primarySelection },
  ];
  for (const extra of compareModels ?? []) {
    if (models.length >= MODEL_CHAT_BUDGET.maxCompareModels) break;
    const ref = chatModelRef(extra);
    if (!ref) continue;
    const selection = chatSelection(ref);
    if (models.some(item => item.selection === selection)) continue;
    models.push({ ref, selection });
  }
  return models;
}

export function validateResponseFormat(value: unknown): ModelChatResponseFormat {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('INVALID_INPUT', 'responseFormat must be an object', 400);
  }
  const obj = value as Record<string, unknown>;
  if (obj.type === 'text') return { type: 'text' };
  if (obj.type === 'json_object') return { type: 'json_object' };
  if (obj.type === 'json_schema') {
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name || name.length > 128) throw new AppError('INVALID_INPUT', 'json_schema responseFormat requires a short name', 400);
    if (!obj.schema || typeof obj.schema !== 'object' || Array.isArray(obj.schema)) {
      throw new AppError('INVALID_INPUT', 'json_schema responseFormat requires a schema object', 400);
    }
    const strict = obj.strict === undefined ? undefined : Boolean(obj.strict);
    return { type: 'json_schema', name, schema: structuredClone(obj.schema as Record<string, unknown>), ...(strict !== undefined ? { strict } : {}) };
  }
  throw new AppError('INVALID_INPUT', 'Unsupported responseFormat.type', 400);
}

export function parseConfigPatch(patch: ModelChatConfigPatch): {
  hasConfigPatch: boolean;
  configPatch: Record<string, unknown>;
  validatedDocs: ModelChatPinnedDoc[] | undefined;
  validatedSummary: string | undefined;
} {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new AppError('INVALID_INPUT', 'Config patch must be an object', 400);
  }
  const raw = patch as Record<string, unknown>;
  const configPatch: Record<string, unknown> = {};
  let hasConfigPatch = false;

  if ('systemPrompt' in raw && raw.systemPrompt !== undefined) {
    if (typeof raw.systemPrompt !== 'string' || raw.systemPrompt.length > 200_000) {
      throw new AppError('INVALID_INPUT', 'systemPrompt must be a string up to 200000 characters', 400);
    }
    configPatch.systemPrompt = raw.systemPrompt;
    hasConfigPatch = true;
  }
  if ('bareMode' in raw && raw.bareMode !== undefined) {
    if (typeof raw.bareMode !== 'boolean') throw new AppError('INVALID_INPUT', 'bareMode must be a boolean', 400);
    configPatch.bareMode = raw.bareMode;
    hasConfigPatch = true;
  }
  if ('effort' in raw && raw.effort !== undefined) {
    if (typeof raw.effort !== 'string' || !MODEL_CHAT_EFFORTS.has(raw.effort as ModelChatEffort)) {
      throw new AppError('INVALID_INPUT', 'Unsupported reasoning effort', 400);
    }
    configPatch.effort = raw.effort;
    hasConfigPatch = true;
  }
  if ('thinkingBudget' in raw) {
    if (raw.thinkingBudget === null || raw.thinkingBudget === undefined) {
      configPatch.thinkingBudget = null;
      hasConfigPatch = true;
    } else if (typeof raw.thinkingBudget === 'number' && Number.isInteger(raw.thinkingBudget) && raw.thinkingBudget >= 0 && raw.thinkingBudget <= 128_000) {
      configPatch.thinkingBudget = raw.thinkingBudget;
      hasConfigPatch = true;
    } else {
      throw new AppError('INVALID_INPUT', 'thinkingBudget must be an integer between 0 and 128000', 400);
    }
  }
  if ('temperature' in raw) {
    if (raw.temperature === null || raw.temperature === undefined) {
      configPatch.temperature = null;
      hasConfigPatch = true;
    } else if (typeof raw.temperature === 'number' && Number.isFinite(raw.temperature) && raw.temperature >= 0 && raw.temperature <= 2) {
      configPatch.temperature = raw.temperature;
      hasConfigPatch = true;
    } else {
      throw new AppError('INVALID_INPUT', 'temperature must be a number between 0 and 2', 400);
    }
  }
  if ('topP' in raw) {
    if (raw.topP === null || raw.topP === undefined) {
      configPatch.topP = null;
      hasConfigPatch = true;
    } else if (typeof raw.topP === 'number' && Number.isFinite(raw.topP) && raw.topP >= 0 && raw.topP <= 1) {
      configPatch.topP = raw.topP;
      hasConfigPatch = true;
    } else {
      throw new AppError('INVALID_INPUT', 'topP must be a number between 0 and 1', 400);
    }
  }
  if ('maxOutputTokens' in raw && raw.maxOutputTokens !== undefined) {
    if (typeof raw.maxOutputTokens !== 'number' || !Number.isInteger(raw.maxOutputTokens) || raw.maxOutputTokens < 1 || raw.maxOutputTokens > 200_000) {
      throw new AppError('INVALID_INPUT', 'maxOutputTokens must be an integer between 1 and 200000', 400);
    }
    configPatch.maxOutputTokens = raw.maxOutputTokens;
    hasConfigPatch = true;
  }
  if ('contextBudget' in raw && raw.contextBudget !== undefined) {
    if (typeof raw.contextBudget !== 'number' || !Number.isInteger(raw.contextBudget) || raw.contextBudget < 1_000 || raw.contextBudget > 2_000_000) {
      throw new AppError('INVALID_INPUT', 'contextBudget must be an integer between 1000 and 2000000', 400);
    }
    configPatch.contextBudget = raw.contextBudget;
    hasConfigPatch = true;
  }
  if ('contextStrategy' in raw && raw.contextStrategy !== undefined) {
    if (typeof raw.contextStrategy !== 'string' || !MODEL_CHAT_STRATEGIES.has(raw.contextStrategy)) {
      throw new AppError('INVALID_INPUT', 'Unsupported contextStrategy', 400);
    }
    configPatch.contextStrategy = raw.contextStrategy;
    hasConfigPatch = true;
  }
  if ('responseFormat' in raw && raw.responseFormat !== undefined) {
    configPatch.responseFormat = validateResponseFormat(raw.responseFormat);
    hasConfigPatch = true;
  }
  if ('webSearch' in raw && raw.webSearch !== undefined) {
    if (typeof raw.webSearch !== 'boolean') throw new AppError('INVALID_INPUT', 'webSearch must be a boolean', 400);
    configPatch.webSearch = raw.webSearch;
    hasConfigPatch = true;
  }
  if ('fast' in raw && raw.fast !== undefined) {
    if (typeof raw.fast !== 'boolean') throw new AppError('INVALID_INPUT', 'fast must be a boolean', 400);
    configPatch.fast = raw.fast;
    hasConfigPatch = true;
  }
  if ('promptCaching' in raw && raw.promptCaching !== undefined) {
    if (typeof raw.promptCaching !== 'boolean') throw new AppError('INVALID_INPUT', 'promptCaching must be a boolean', 400);
    configPatch.promptCaching = raw.promptCaching;
    hasConfigPatch = true;
  }
  if ('seed' in raw) {
    if (raw.seed === null || raw.seed === undefined) {
      configPatch.seed = null;
      hasConfigPatch = true;
    } else if (typeof raw.seed === 'number' && Number.isInteger(raw.seed)) {
      configPatch.seed = raw.seed;
      hasConfigPatch = true;
    } else {
      throw new AppError('INVALID_INPUT', 'seed must be an integer or null', 400);
    }
  }
  if ('stop' in raw) {
    if (raw.stop === null || raw.stop === undefined) {
      configPatch.stop = null;
      hasConfigPatch = true;
    } else if (Array.isArray(raw.stop) && raw.stop.length <= 16 && raw.stop.every(item => typeof item === 'string' && item.length <= 256)) {
      configPatch.stop = raw.stop;
      hasConfigPatch = true;
    } else {
      throw new AppError('INVALID_INPUT', 'stop must be an array of at most 16 short strings', 400);
    }
  }
  if ('compareModels' in raw) {
    if (raw.compareModels === null || raw.compareModels === undefined) {
      configPatch.compareModels = null;
      hasConfigPatch = true;
    } else if (Array.isArray(raw.compareModels) && raw.compareModels.length <= MODEL_CHAT_BUDGET.maxCompareModels && raw.compareModels.every(item => typeof item === 'string' && item.trim().length > 0)) {
      configPatch.compareModels = raw.compareModels.map(item => item.trim());
      hasConfigPatch = true;
    } else {
      throw new AppError('INVALID_INPUT', `compareModels may contain at most ${MODEL_CHAT_BUDGET.maxCompareModels} model selections`, 400);
    }
  }

  let validatedDocs: ModelChatPinnedDoc[] | undefined;
  if ('pinnedDocs' in raw && raw.pinnedDocs !== undefined) {
    if (!Array.isArray(raw.pinnedDocs)) throw new AppError('INVALID_INPUT', 'pinnedDocs must be an array', 400);
    if (raw.pinnedDocs.length > MODEL_CHAT_BUDGET.maxPinnedDocs) {
      throw new AppError('PINNED_DOCS_LIMIT', `At most ${MODEL_CHAT_BUDGET.maxPinnedDocs} pinned documents are allowed`, 400);
    }
    validatedDocs = raw.pinnedDocs.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new AppError('INVALID_INPUT', 'Each pinnedDoc must be an object', 400);
      const doc = item as Record<string, unknown>;
      const name = typeof doc.name === 'string' ? doc.name.trim() : '';
      if (!name || name.length > 256) throw new AppError('INVALID_INPUT', 'Each pinnedDoc needs a short name', 400);
      if (typeof doc.text !== 'string') throw new AppError('INVALID_INPUT', 'Each pinnedDoc needs text', 400);
      if (doc.text.length > MODEL_CHAT_BUDGET.maxPinnedDocChars) {
        throw new AppError('PINNED_DOC_TOO_LARGE', `Pinned document "${name}" exceeds ${MODEL_CHAT_BUDGET.maxPinnedDocChars} characters`, 400);
      }
      const id = typeof doc.id === 'string' && doc.id.trim() ? doc.id.trim().slice(0, 128) : randomUUID();
      const pinned = doc.pinned === undefined ? true : Boolean(doc.pinned);
      const sourcePath = typeof doc.sourcePath === 'string' && doc.sourcePath.trim() ? doc.sourcePath.trim().slice(0, 1024) : undefined;
      return {
        id,
        name,
        text: doc.text,
        tokens: estimateTokens(doc.text),
        pinned,
        ...(sourcePath ? { sourcePath } : {}),
      };
    });
  }

  let validatedSummary: string | undefined;
  if ('summary' in raw && raw.summary !== undefined) {
    if (typeof raw.summary !== 'string') throw new AppError('INVALID_INPUT', 'summary must be a string', 400);
    if (raw.summary.length > MODEL_CHAT_BUDGET.maxSummaryChars) {
      throw new AppError('SUMMARY_TOO_LARGE', `Summary exceeds ${MODEL_CHAT_BUDGET.maxSummaryChars} characters`, 400);
    }
    validatedSummary = raw.summary;
  }

  return { hasConfigPatch, configPatch, validatedDocs, validatedSummary };
}
