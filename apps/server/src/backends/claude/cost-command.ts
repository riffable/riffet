import type {
  NativeCostCommandModelUsage,
  NativeCostCommandResult,
} from '../../../../../packages/contracts/src/index.js';
import { ACTIVITY_BLOB_LIMIT, clipDetail } from '../../journal/activity.js';
import { parseTokenCount } from './context-command.js';

const MAX_MODELS = 32;

const TOTAL_COST_LINE = /^Total cost:\s*(\$[\d,]+(?:\.\d+)?)\s*(?:\((.+)\))?$/i;
const DURATION_API_LINE = /^Total duration \(API\):\s*(.+)$/i;
const DURATION_WALL_LINE = /^Total duration \(wall\):\s*(.+)$/i;
const CODE_CHANGES_LINE = /^Total code changes:\s*([\d,]+)\s+lines?\s+added,\s*([\d,]+)\s+lines?\s+removed$/i;
const MODEL_USAGE_LINE = /^\s*(\S.*?):\s+(\d.+?)(?:\s*\((\$[\d,]+(?:\.\d+)?)\))?\s*$/;
const PROMPT_CACHE_LINE = /^Prompt cache(?:\s*\([^)]+\))?:\s*(.+)$/i;
const SPEND_LIMIT_LINE = /^Spend limit:\s*(.+)$/i;

function parseUsd(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw.replace(/[$,]/g, ''));
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseIntCount(raw: string): number | undefined {
  const value = Number(raw.replace(/,/g, ''));
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function parseModelMetrics(body: string): Omit<NativeCostCommandModelUsage, 'model' | 'costUsd' | 'costText'> | undefined {
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let cacheReadTokens: number | undefined;
  let cacheWriteTokens: number | undefined;
  let webSearchRequests: number | undefined;

  for (const segment of body.split(',').map(part => part.trim()).filter(Boolean)) {
    const match = /^([\d.,]+\s*[kKmMbB]?)\s+(.+)$/.exec(segment);
    if (!match) continue;
    const count = parseTokenCount(match[1]!);
    if (count === undefined) continue;
    const kind = match[2]!.trim().toLowerCase();
    if (kind === 'input') inputTokens = count;
    else if (kind === 'output') outputTokens = count;
    else if (kind === 'cache read') cacheReadTokens = count;
    else if (kind === 'cache write') cacheWriteTokens = count;
    else if (kind === 'web search' || kind === 'web searches') webSearchRequests = count;
  }

  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(webSearchRequests !== undefined ? { webSearchRequests } : {}),
  };
}

/**
 * Parses Claude Code's `/cost` local-command stdout into a backend-agnostic `NativeCostCommandResult`.
 * Returns `undefined` for subscription-only messages or unrecognized text so callers degrade cleanly.
 */
export function parseClaudeCostCommand(rawText: string): NativeCostCommandResult | undefined {
  const plain = clipDetail(rawText, ACTIVITY_BLOB_LIMIT);
  if (!plain) return undefined;

  const lines = plain.split('\n');
  let totalCostText: string | undefined;
  let totalCostUsd: number | undefined;
  let note: string | undefined;
  let apiDuration: string | undefined;
  let wallDuration: string | undefined;
  let codeChanges: { added: number; removed: number } | undefined;
  const models: NativeCostCommandModelUsage[] = [];
  let promptCache: string | undefined;
  let spendLimit: string | undefined;
  let inModelTable = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      inModelTable = false;
      continue;
    }

    const total = TOTAL_COST_LINE.exec(trimmed);
    if (total) {
      totalCostText = total[1]!.trim();
      totalCostUsd = parseUsd(totalCostText);
      note = total[2]?.trim() || undefined;
      inModelTable = false;
      continue;
    }
    const api = DURATION_API_LINE.exec(trimmed);
    if (api) {
      apiDuration = api[1]!.trim();
      inModelTable = false;
      continue;
    }
    const wall = DURATION_WALL_LINE.exec(trimmed);
    if (wall) {
      wallDuration = wall[1]!.trim();
      inModelTable = false;
      continue;
    }
    const changes = CODE_CHANGES_LINE.exec(trimmed);
    if (changes) {
      const added = parseIntCount(changes[1]!);
      const removed = parseIntCount(changes[2]!);
      if (added !== undefined && removed !== undefined) codeChanges = { added, removed };
      inModelTable = false;
      continue;
    }
    if (/^Usage by model:\s*$/i.test(trimmed)) {
      inModelTable = true;
      continue;
    }
    const cache = PROMPT_CACHE_LINE.exec(trimmed);
    if (cache) {
      promptCache = cache[1]!.trim();
      inModelTable = false;
      continue;
    }
    const spend = SPEND_LIMIT_LINE.exec(trimmed);
    if (spend) {
      spendLimit = spend[1]!.trim();
      inModelTable = false;
      continue;
    }
    if (inModelTable && models.length < MAX_MODELS) {
      const row = MODEL_USAGE_LINE.exec(rawLine);
      if (row) {
        const metrics = parseModelMetrics(row[2]!);
        if (metrics) {
          const costText = row[3]?.trim();
          const costUsd = parseUsd(costText);
          models.push({
            model: row[1]!.trim(),
            ...metrics,
            ...(costUsd !== undefined ? { costUsd } : {}),
            ...(costText ? { costText } : {}),
          });
        }
      }
    }
  }

  if (!totalCostText) return undefined;
  return {
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
    totalCostText,
    ...(note ? { note } : {}),
    ...(apiDuration ? { apiDuration } : {}),
    ...(wallDuration ? { wallDuration } : {}),
    ...(codeChanges ? { codeChanges } : {}),
    models,
    ...(promptCache ? { promptCache } : {}),
    ...(spendLimit ? { spendLimit } : {}),
  };
}

/** Readable plain-text fallback for clients that do not render structured `/cost` cards. */
export function formatCostCommandSummary(result: NativeCostCommandResult): string {
  const head = [
    `Total cost: ${result.totalCostText}`,
    result.apiDuration ? `API ${result.apiDuration}` : undefined,
    result.wallDuration ? `wall ${result.wallDuration}` : undefined,
  ].filter(Boolean).join(' · ');
  const lines = [head];
  if (result.codeChanges) {
    lines.push(`Code changes: +${result.codeChanges.added} / -${result.codeChanges.removed}`);
  }
  for (const model of result.models) {
    const cost = model.costText ? ` (${model.costText})` : '';
    lines.push(`${model.model}${cost}`);
  }
  return lines.join('\n');
}
