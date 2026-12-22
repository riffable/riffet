import type { ModelInfo, NativeContext, NativeSlashItem, Run } from '@contracts';
import { cleanLabel } from '@/lib/utils';
import { runAllows } from '../../../../../packages/timeline/src/standing';

/*
 * The session view's shared vocabulary: the row and picker types every surface agrees on, and the
 * few event readers they all need. The rows and their readers come from `packages/timeline`, which
 * the server folds too; `toolView.ts` (tool rows) and `lineDiff.ts` (diffs) read them here.
 */

export type { ReasoningChannel, TaskNotificationResult, TaskNotificationStatus, UserAttachment } from '@contracts';
export { chunkText, nativeEventIds, nativeSourceIds, timelineItemTime, type TimelineItem } from '../../../../../packages/timeline/src/model';

/** `group` heads a run of adjacent choices, e.g. the provider a batch of models came from. */
export interface Choice {
  id: string;
  label: string;
  description?: string;
  group?: string;
  aliases?: readonly string[];
  costMultiplier?: number;
}

export function modelUsageAliases(item: Pick<ModelInfo, 'value' | 'aliases' | 'nativeVariants' | 'configOptions'>): string[] | undefined {
  const candidates = new Set<string>();
  for (const alias of item.aliases ?? []) if (alias && alias !== item.value) candidates.add(alias);
  for (const variant of item.nativeVariants ?? []) if (variant.value && variant.value !== item.value) candidates.add(variant.value);
  for (const option of item.configOptions ?? []) {
    if (option.id !== 'effort') continue;
    for (const choice of option.options) {
      if (choice.value && choice.value !== 'default') candidates.add(`${item.value}-${choice.value}`);
    }
  }
  return candidates.size > 0 ? [...candidates] : undefined;
}

export function catalogModelChoice(model: ModelInfo, id = model.value, group?: string): Choice {
  return {
    id, label: cleanLabel(model.name), group,
    aliases: modelUsageAliases(model), costMultiplier: model.costMultiplier,
  };
}

/** A `/` menu entry. `kind` absent means a command, which only works as the message's first token. */
export type SlashCommand = Omit<NativeSlashItem, 'kind'> & { kind?: NativeSlashItem['kind'] };

/**
 * A provider-reported meter, either window occupancy or the latest response against a compaction
 * budget. Estimated breakdowns have their own total. Absent when no measurement is reported.
 */
export interface ContextUsage extends Omit<NativeContext, 'breakdown'> {
  cost?: { amount: number; currency: string };
  breakdown?: NativeContext['breakdown'];
}

/** Only an explicit pre-delivery rejection can become a new sendable draft. */
export function canRestoreUnsentRun(run: Run | undefined): boolean {
  return runAllows(run, 'restore');
}
