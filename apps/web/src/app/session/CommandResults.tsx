import { memo, useMemo, useState, type ReactNode } from 'react';
import { i18n, type MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  NativeActivity,
  NativeContextCommandCategory,
  NativeContextCommandResult,
  NativeContextCommandSection,
  NativeCostCommandResult,
} from '@contracts';
import { IconActivity, IconChevronRight, IconGauge, IconInfo, IconTriangleAlert } from '@/components/icons';
import { Tip } from '@/components/ui/tooltip';
import { displayModelLabel } from '@/lib/models';
import { cn } from '@/lib/utils';
import { compactTokens } from './ComposerPickers';
import { useRemembered } from './rememberedState';

const CHART_COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
  'var(--chart-7)',
  'var(--chart-8)',
] as const;

const GRID_CELLS = 100;

const CATEGORY_LABELS: Record<string, MessageDescriptor> = {
  system_prompt: msg`系统提示词`,
  system_tools: msg`系统工具`,
  tools: msg`工具定义`,
  mcp_tools: msg`MCP 工具`,
  mcp: msg`MCP 工具`,
  mcp_server_instructions: msg`MCP 服务指令`,
  memory_files: msg`记忆文件`,
  rules: msg`规则`,
  skills: msg`Skills`,
  subagents: msg`子 Agent`,
  custom_agents: msg`自定义 Agent`,
  workflows: msg`工作流`,
  plugins: msg`插件`,
  flows: msg`流程`,
  messages: msg`对话消息`,
  conversation: msg`对话消息`,
  user_messages: msg({ message: '用户消息', context: 'context-usage-category' }),
  agent_responses: msg`Agent 回复`,
  tool_calls: msg`工具调用`,
  system_messages: msg`系统消息`,
  cacheRead: msg`缓存读取`,
  cacheWrite: msg`缓存写入`,
  cached_input: msg`缓存输入`,
  input: msg`未缓存输入`,
  free_space: msg`剩余空间`,
  autocompact_buffer: msg`自动压缩缓冲`,
};

function categoryDisplayLabel(category: NativeContextCommandCategory): string {
  const descriptor = CATEGORY_LABELS[category.id];
  return descriptor ? i18n._(descriptor) : category.label;
}

function formatShare(category: NativeContextCommandCategory, size: number): string {
  const pct = category.percent ?? (category.tokens / Math.max(1, size)) * 100;
  if (category.tokens > 0 && pct > 0 && pct < 0.1) return '<0.1%';
  return `${Number(pct.toFixed(1))}%`;
}

interface GridCell {
  id: string;
  label: string;
  tokens: number;
  share: string;
  role: 'used' | 'buffer' | 'free';
  color?: string;
  soft?: boolean;
}

interface ColoredCategory {
  category: NativeContextCommandCategory;
  role: 'used' | 'buffer' | 'free';
  color?: string;
  displayLabel: string;
  share: string;
}

export function buildColoredCategories(report: NativeContextCommandResult): ColoredCategory[] {
  let colorIndex = 0;
  return report.categories.map((category) => {
    const role = category.role ?? 'used';
    const color = role === 'used' ? CHART_COLORS[colorIndex++ % CHART_COLORS.length] : undefined;
    return {
      category,
      role,
      color,
      displayLabel: categoryDisplayLabel(category),
      share: formatShare(category, report.size),
    };
  });
}

export function buildContextGrid(report: NativeContextCommandResult, colored: readonly ColoredCategory[]): GridCell[] {
  const size = Math.max(1, report.size);
  const usedList = colored.filter((item) => item.role === 'used' && item.category.tokens > 0);
  const bufferList = colored.filter((item) => item.role === 'buffer' && item.category.tokens > 0);
  const freeEntry = colored.find((item) => item.role === 'free');

  const bufferCells: GridCell[] = [];
  for (const item of bufferList) {
    const count = Math.max(1, Math.round((item.category.tokens / size) * GRID_CELLS));
    for (let i = 0; i < count && bufferCells.length < GRID_CELLS; i += 1) {
      bufferCells.push({
        id: item.category.id,
        label: item.displayLabel,
        tokens: item.category.tokens,
        share: item.share,
        role: 'buffer',
      });
    }
  }

  const maxUsedCells = Math.max(0, GRID_CELLS - bufferCells.length);
  const usedCells: GridCell[] = [];
  for (const item of usedList) {
    const exact = (item.category.tokens / size) * GRID_CELLS;
    const soft = exact < 0.5;
    const count = Math.max(1, Math.round(exact));
    for (let i = 0; i < count && usedCells.length < maxUsedCells; i += 1) {
      usedCells.push({
        id: item.category.id,
        label: item.displayLabel,
        tokens: item.category.tokens,
        share: item.share,
        role: 'used',
        color: item.color,
        soft: soft && i === 0,
      });
    }
  }

  const freeCount = Math.max(0, GRID_CELLS - usedCells.length - bufferCells.length);
  const freeTokens = freeEntry?.category.tokens ?? Math.max(0, report.size - report.used);
  const freeLabel = freeEntry?.displayLabel ?? i18n._(CATEGORY_LABELS.free_space!);
  const freeShare = freeEntry?.share ?? `${Number(((freeTokens / size) * 100).toFixed(1))}%`;
  const freeId = freeEntry?.category.id ?? 'free_space';
  const freeCells: GridCell[] = Array.from({ length: freeCount }, () => ({
    id: freeId,
    label: freeLabel,
    tokens: freeTokens,
    share: freeShare,
    role: 'free',
  }));

  return [...usedCells, ...freeCells, ...bufferCells];
}

function ContextSection({ section }: { section: NativeContextCommandSection }) {
  const [open, setOpen] = useRemembered(`ctx-sec:${section.id}`, false);
  const grouped = useMemo(() => {
    const groups: Array<{ group?: string; items: NativeContextCommandSection['items'] }> = [];
    for (const item of section.items) {
      const last = groups[groups.length - 1];
      if (!last || last.group !== item.group) groups.push({ group: item.group, items: [item] });
      else last.items.push(item);
    }
    return groups;
  }, [section.items]);
  const shown = section.items.length;
  const total = section.totalItems ?? shown;

  return (
    <div className="border-t border-line pt-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 rounded-control py-0.5 text-left text-xs text-fg-2 transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        <IconChevronRight className={cn('size-3.5 shrink-0 text-fg-3 transition-transform', open && 'rotate-90')} />
        <span className="font-medium text-fg">{section.title}</span>
        {section.command && <span className="font-mono text-2xs text-fg-3">/{section.command}</span>}
        <span className="ml-auto flex items-center gap-2 tabular-nums text-fg-3">
          <span><Trans>{total} 项</Trans></span>
          {section.totalTokens !== undefined && <span>{compactTokens(section.totalTokens)}</span>}
        </span>
      </button>
      {open && (
        <div className="mt-1.5 max-h-56 overflow-y-auto pl-5 pr-1">
          <div className="flex flex-col gap-2">
            {grouped.map((entry, groupIdx) => (
              <div key={`${entry.group ?? ''}-${groupIdx}`} className="flex flex-col gap-1">
                {entry.group && <div className="text-2xs font-medium text-fg-3">{entry.group}</div>}
                <ul className="flex flex-col gap-0.5">
                  {entry.items.map((item, idx) => (
                    <li key={`${item.name}-${idx}`} className="flex items-baseline justify-between gap-3 text-xs">
                      <span className="min-w-0 truncate font-mono text-fg-2">{item.name}</span>
                      <span className="shrink-0 tabular-nums text-fg-3">
                        {item.tokensText ?? (item.tokens !== undefined ? compactTokens(item.tokens) : '')}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            {total > shown && (
              <div className="text-2xs text-fg-3">
                <Trans>已显示前 {shown} / {total} 项</Trans>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** Reusable 10×10 interactive grid + category breakdown, shared by native `/context` cards and inline fallback queries. */
export function ContextUsageGrid({ report }: { report: NativeContextCommandResult }) {
  const { t, i18n: activeI18n } = useLingui();
  const [hoveredId, setHoveredId] = useState<string | undefined>();
  const colored = useMemo(() => buildColoredCategories(report), [report, activeI18n.locale]);
  const cells = useMemo(() => buildContextGrid(report, colored), [report, colored]);
  const percent = report.percent ?? Math.round((report.used / Math.max(1, report.size)) * 100);

  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
      <div
        role="img"
        aria-label={t`上下文用量网格，已用 ${Number(percent.toFixed(1))}%`}
        className="grid shrink-0 grid-cols-10 gap-1 self-start rounded-control border border-line bg-bg/70 p-2"
      >
        {cells.map((cell, index) => {
          const active = hoveredId === cell.id;
          const dimmed = hoveredId !== undefined && !active;
          return (
            <Tip key={index} label={`${cell.label} · ${compactTokens(cell.tokens)} (${cell.share})`} side="top">
              <span
                onMouseEnter={() => setHoveredId(cell.id)}
                onMouseLeave={() => setHoveredId(undefined)}
                className={cn(
                  'block size-3 rounded-xs transition-opacity',
                  cell.role === 'free' && 'border border-line-strong bg-transparent',
                  cell.role === 'buffer' && 'border border-line-strong bg-muted',
                  active && 'ring-1 ring-fg',
                  dimmed && 'opacity-30',
                )}
                style={
                  cell.role === 'used'
                    ? { backgroundColor: cell.color, opacity: dimmed ? 0.25 : cell.soft ? 0.45 : 1 }
                    : cell.role === 'buffer'
                      ? { backgroundImage: 'repeating-linear-gradient(135deg, transparent 0 2px, var(--line-strong) 2px 3px)' }
                      : undefined
                }
              />
            </Tip>
          );
        })}
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        {report.estimated && (
          <div className="text-2xs text-fg-3"><Trans>分类估算用量</Trans></div>
        )}
        <ul className="flex flex-col gap-1">
          {colored.map(({ category, role, color, displayLabel, share }) => {
            const active = hoveredId === category.id;
            const dimmed = hoveredId !== undefined && !active;
            return (
              <li
                key={`${category.id}-${category.label}`}
                onMouseEnter={() => setHoveredId(category.id)}
                onMouseLeave={() => setHoveredId(undefined)}
                className={cn(
                  'flex items-center gap-2 rounded-sm px-1 py-0.5 transition-opacity',
                  active && 'bg-hover',
                  dimmed && 'opacity-45',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-2.5 shrink-0 rounded-xs',
                    role === 'free' && 'border border-line-strong bg-transparent',
                    role === 'buffer' && 'border border-line-strong bg-muted',
                  )}
                  style={
                    role === 'used'
                      ? { backgroundColor: color }
                      : role === 'buffer'
                        ? { backgroundImage: 'repeating-linear-gradient(135deg, transparent 0 2px, var(--line-strong) 2px 3px)' }
                        : undefined
                  }
                />
                <span className="min-w-0 flex-1 truncate text-fg-2">{displayLabel}</span>
                <span className="shrink-0 tabular-nums text-fg-3">{compactTokens(category.tokens)}</span>
                <span className="w-12 shrink-0 text-right tabular-nums text-fg-3">{share}</span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

function ContextCommandCard({ activity, report, rawDetails }: {
  activity: NativeActivity;
  report: NativeContextCommandResult;
  rawDetails?: ReactNode;
}) {
  const [showRaw, setShowRaw] = useRemembered('ctx-raw', false);
  const percent = report.percent ?? Math.round((report.used / Math.max(1, report.size)) * 100);
  const modelLabel = report.model ? displayModelLabel(report.model) : undefined;
  const commandName = activity.command?.name ?? 'context';

  return (
    <div className="my-1.5 flex min-w-0 flex-col gap-3 rounded-card border border-line bg-subtle/50 px-4 py-3.5 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <IconGauge className="size-3.5 shrink-0 text-fg-3" />
          <span className="text-sm font-medium text-fg"><Trans>上下文用量</Trans></span>
          <span className="font-mono text-2xs text-fg-3">/{commandName}</span>
        </div>
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 tabular-nums text-fg-3">
          {modelLabel && <span className="font-medium text-fg-2">{modelLabel}</span>}
          <span>
            {compactTokens(report.used)} / {compactTokens(report.size)} tokens ({Number(percent.toFixed(1))}%)
          </span>
        </div>
      </div>

      <ContextUsageGrid report={report} />

      {report.autoCompact && (report.autoCompact.tokens !== undefined || report.autoCompact.note) && (
        <div className="border-t border-line pt-2 text-fg-3">
          {report.autoCompact.tokens !== undefined && (
            <span className="tabular-nums">
              <Trans>自动压缩阈值：{compactTokens(report.autoCompact.tokens)} tokens</Trans>
            </span>
          )}
          {report.autoCompact.note && (
            <span>{report.autoCompact.tokens !== undefined ? ` · ${report.autoCompact.note}` : report.autoCompact.note}</span>
          )}
        </div>
      )}

      {report.sections && report.sections.length > 0 && (
        <div className="flex flex-col gap-2">
          {report.sections.map((section, index) => (
            <ContextSection key={`${section.id}-${index}`} section={section} />
          ))}
        </div>
      )}

      {report.suggestions && report.suggestions.length > 0 && (
        <div className="flex flex-col gap-1.5 border-t border-line pt-2">
          {report.suggestions.map((suggestion, idx) => (
            <div key={idx} className="flex items-start gap-2 text-fg-2">
              {suggestion.tone === 'warning'
                ? <IconTriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />
                : <IconInfo className="mt-0.5 size-3.5 shrink-0 text-fg-3" />}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-fg">{suggestion.title}</span>
                  {suggestion.savings && (
                    <span className="rounded-pill bg-muted px-1.5 py-0.5 text-2xs tabular-nums text-fg-2">
                      {suggestion.savings}
                    </span>
                  )}
                </div>
                {suggestion.detail && <div className="mt-0.5 text-fg-3">{suggestion.detail}</div>}
              </div>
            </div>
          ))}
        </div>
      )}

      {rawDetails && (
        <div className="border-t border-line pt-2">
          <button
            type="button"
            aria-expanded={showRaw}
            onClick={() => setShowRaw(!showRaw)}
            className="flex items-center gap-1 rounded-control text-2xs text-fg-3 transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            <IconChevronRight className={cn('size-3 shrink-0 transition-transform', showRaw && 'rotate-90')} />
            <Trans>原始输出</Trans>
          </button>
          {showRaw && <div className="mt-2">{rawDetails}</div>}
        </div>
      )}
    </div>
  );
}

function CostCommandCard({ activity, report, rawDetails }: {
  activity: NativeActivity;
  report: NativeCostCommandResult;
  rawDetails?: ReactNode;
}) {
  const [showRaw, setShowRaw] = useRemembered('cost-raw', false);
  const commandName = activity.command?.name ?? 'cost';

  return (
    <div className="my-1.5 flex min-w-0 flex-col gap-3 rounded-card border border-line bg-subtle/50 px-4 py-3.5 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <IconActivity className="size-3.5 shrink-0 text-fg-3" />
          <span className="text-sm font-medium text-fg"><Trans>会话费用</Trans></span>
          <span className="font-mono text-2xs text-fg-3">/{commandName}</span>
        </div>
        <span className="text-sm font-medium tabular-nums text-fg">{report.totalCostText}</span>
      </div>

      {report.note && <div className="text-2xs text-fg-3">{report.note}</div>}

      {(report.apiDuration || report.wallDuration || report.codeChanges) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 tabular-nums text-fg-3">
          {report.apiDuration && <span><Trans>API 耗时</Trans> <span className="text-fg-2">{report.apiDuration}</span></span>}
          {report.wallDuration && <span><Trans>总耗时</Trans> <span className="text-fg-2">{report.wallDuration}</span></span>}
          {report.codeChanges && (
            <span>
              <Trans>代码变更</Trans>{' '}
              <span className="text-success">+{report.codeChanges.added}</span>{' '}
              <span className="text-danger">-{report.codeChanges.removed}</span>
            </span>
          )}
        </div>
      )}

      {report.models.length > 0 && (
        <div className="flex flex-col gap-1.5 border-t border-line pt-2.5">
          <div className="text-2xs text-fg-3"><Trans>按模型用量</Trans></div>
          <ul className="flex flex-col gap-1.5">
            {report.models.map((item) => (
              <li key={item.model} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                <span className="font-medium text-fg-2">{displayModelLabel(item.model)}</span>
                <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 tabular-nums text-fg-3">
                  <span>{compactTokens(item.inputTokens)} in</span>
                  <span>{compactTokens(item.outputTokens)} out</span>
                  {item.cacheReadTokens !== undefined && item.cacheReadTokens > 0 && (
                    <span>{compactTokens(item.cacheReadTokens)} cache read</span>
                  )}
                  {item.cacheWriteTokens !== undefined && item.cacheWriteTokens > 0 && (
                    <span>{compactTokens(item.cacheWriteTokens)} cache write</span>
                  )}
                  {item.webSearchRequests !== undefined && item.webSearchRequests > 0 && (
                    <span>{item.webSearchRequests} web search</span>
                  )}
                  {item.costText && <span className="font-medium text-fg-2">{item.costText}</span>}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {(report.promptCache || report.spendLimit) && (
        <div className="flex flex-col gap-1 border-t border-line pt-2 text-2xs text-fg-3">
          {report.promptCache && <div>{report.promptCache}</div>}
          {report.spendLimit && <div>{report.spendLimit}</div>}
        </div>
      )}

      {rawDetails && (
        <div className="border-t border-line pt-2">
          <button
            type="button"
            aria-expanded={showRaw}
            onClick={() => setShowRaw(!showRaw)}
            className="flex items-center gap-1 rounded-control text-2xs text-fg-3 transition-colors hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            <IconChevronRight className={cn('size-3 shrink-0 transition-transform', showRaw && 'rotate-90')} />
            <Trans>原始输出</Trans>
          </button>
          {showRaw && <div className="mt-2">{rawDetails}</div>}
        </div>
      )}
    </div>
  );
}

/** Whether `activity` carries a structured command result that has a dedicated inline renderer. */
export function hasStructuredCommandResult(activity: NativeActivity): boolean {
  const result = activity.command?.result;
  return Boolean(
    (result?.kind === 'context' && result.context)
    || (result?.kind === 'cost' && result.cost),
  );
}

/** Extensible inline renderer for structured `local_command` results. */
export const CommandResultCard = memo(function CommandResultCard({ activity, rawDetails }: {
  activity: NativeActivity;
  rawDetails?: ReactNode;
}) {
  const result = activity.command?.result;
  if (result?.kind === 'context' && result.context) {
    return <ContextCommandCard activity={activity} report={result.context} rawDetails={rawDetails} />;
  }
  if (result?.kind === 'cost' && result.cost) {
    return <CostCommandCard activity={activity} report={result.cost} rawDetails={rawDetails} />;
  }
  return null;
});
