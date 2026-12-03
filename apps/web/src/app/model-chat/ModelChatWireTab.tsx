import { memo, useEffect, useMemo } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ModelChatWireRecord, ModelInfo } from '@contracts';
import { compactTokens } from '@/app/session/ComposerPickers';
import { formatTokensPerSecond, tokensPerSecond } from '@/app/session/speed';
import { IconCopy, IconFileCode2, IconRefreshCw, IconTerminal } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Badge, EmptyState, Select, Spinner } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { Tip } from '@/components/ui/tooltip';
import { copyWithToast } from '@/lib/files';
import {
  type ModelChatBranchAnswer,
  type ModelChatTurnView,
  assistantRunMetrics,
  buildWireCurl,
  cacheHitPercent,
  resolveModelLabel,
} from './tree';

export const WireTab = memo(function WireTab({
  turns,
  models,
  selectedWireId,
  onSelectWireId,
  wireCache,
  wireLoadingId,
  onLoadWire,
}: {
  turns: readonly ModelChatTurnView[];
  models: readonly ModelInfo[] | undefined;
  selectedWireId: string | undefined;
  onSelectWireId: (assistantId: string | undefined) => void;
  wireCache: Record<string, ModelChatWireRecord>;
  wireLoadingId: string | undefined;
  onLoadWire: (assistantId: string, force?: boolean) => Promise<ModelChatWireRecord | undefined>;
}) {
  const { t } = useLingui();

  const wireChoices = useMemo(() => {
    const items: Array<{ id: string; label: string; answer: ModelChatBranchAnswer }> = [];
    for (const turn of turns) {
      for (const answer of turn.assistantSiblings) {
        if (answer.streaming) continue;
        const modelLabel = resolveModelLabel(answer.modelSelection ?? answer.model, models) || t`默认模型`;
        items.push({
          id: answer.id,
          label: `#${turn.turnNumber} · ${modelLabel}`,
          answer,
        });
      }
    }
    return items.reverse();
  }, [turns, models, t]);

  const effectiveId = useMemo(() => {
    if (selectedWireId && wireChoices.some((item) => item.id === selectedWireId)) {
      return selectedWireId;
    }
    return wireChoices[0]?.id;
  }, [selectedWireId, wireChoices]);

  const activeChoice = useMemo(
    () => wireChoices.find((item) => item.id === effectiveId),
    [wireChoices, effectiveId],
  );
  const hasWire = activeChoice?.answer.hasWire;

  useEffect(() => {
    if (effectiveId && hasWire !== false && !wireCache[effectiveId]) {
      void onLoadWire(effectiveId);
    }
  }, [effectiveId, hasWire, wireCache, onLoadWire]);

  const wire = effectiveId ? wireCache[effectiveId] : undefined;
  const loading = Boolean(effectiveId && wireLoadingId === effectiveId && !wire);

  const metrics = wire?.metrics ?? activeChoice?.answer.metrics;
  const runMetrics = useMemo(() => assistantRunMetrics(metrics), [metrics]);
  const rate = runMetrics ? tokensPerSecond(runMetrics) : undefined;
  const speed = rate !== undefined ? formatTokensPerSecond(rate) : '—';
  const ttft = typeof metrics?.ttftMs === 'number' && metrics.ttftMs > 0
    ? (metrics.ttftMs >= 1000 ? `${(metrics.ttftMs / 1000).toFixed(2)}s` : `${Math.round(metrics.ttftMs)}ms`)
    : '—';
  const authLabel = typeof metrics?.authMs === 'number' && metrics.authMs >= 0
    ? `Auth ${Math.round(metrics.authMs)}ms`
    : '—';
  const cachePct = cacheHitPercent(metrics);
  const formattedJson = useMemo(() => (wire ? JSON.stringify(wire.body, null, 2) : ''), [wire]);

  if (wireChoices.length === 0) {
    return (
      <EmptyState
        icon={<IconFileCode2 aria-hidden className="size-5" />}
        title={t`暂无 Wire 报文`}
      />
    );
  }

  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <Select
            label={t`选择要检查的回复轮次`}
            value={effectiveId ?? ''}
            onChange={(value) => onSelectWireId(value)}
            options={wireChoices.map((item) => ({ value: item.id, label: item.label }))}
          />
        </div>
        {effectiveId && (
          <Tip label={t`重新拉取报文`}>
            <Button
              variant="secondary"
              size="icon-sm"
              aria-label={t`重新拉取报文`}
              onClick={() => void onLoadWire(effectiveId, true)}
            >
              <IconRefreshCw aria-hidden className="size-3.5" />
            </Button>
          </Tip>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="flex flex-col gap-0.5 rounded-lg bg-subtle p-3">
          <span className="text-2xs text-fg-3"><Trans>TTFT / Auth</Trans></span>
          <span className="font-mono text-sm font-medium tabular-nums text-fg">{ttft}</span>
          <span className="truncate text-2xs tabular-nums text-fg-3">{authLabel}</span>
        </div>
        <div className="flex flex-col gap-0.5 rounded-lg bg-subtle p-3">
          <span className="text-2xs text-fg-3"><Trans>吞吐速度</Trans></span>
          <span className="font-mono text-sm font-medium tabular-nums text-fg">{speed}</span>
          <span className="truncate text-2xs text-fg-3">{wire?.protocol ?? metrics?.protocol ?? '—'}</span>
        </div>
        <div className="flex flex-col gap-0.5 rounded-lg bg-subtle p-3">
          <span className="text-2xs text-fg-3"><Trans>Input / Cache Read</Trans></span>
          <span className="font-mono text-sm font-medium tabular-nums text-fg">
            {metrics?.inputTokens !== undefined ? compactTokens(metrics.inputTokens) : '—'}
          </span>
          <span className="truncate text-2xs tabular-nums text-fg-3">
            {cachePct !== undefined ? t`缓存命中 ${cachePct}%` : t`无缓存命中`}
          </span>
        </div>
        <div className="flex flex-col gap-0.5 rounded-lg bg-subtle p-3">
          <span className="text-2xs text-fg-3"><Trans>Output / Stop</Trans></span>
          <span className="font-mono text-sm font-medium tabular-nums text-fg">
            {metrics?.outputTokens !== undefined ? compactTokens(metrics.outputTokens) : '—'}
          </span>
          <span className="truncate text-2xs text-fg-3">{metrics?.stopReason ?? '—'}</span>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-10 text-xs text-fg-3">
          <Spinner />
          <Trans>加载脱敏报文…</Trans>
        </div>
      ) : wire ? (
        <div className="flex flex-col gap-2.5 edge-t pt-4">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-mono text-2xs text-fg-2">{wire.endpoint}</span>
            <Badge tone="neutral">{wire.protocol}</Badge>
          </div>

          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="xs"
              onClick={() => void copyWithToast(formattedJson, t`已复制 JSON`)}
            >
              <IconCopy aria-hidden className="size-3.5" />
              <Trans>复制 JSON</Trans>
            </Button>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => void copyWithToast(buildWireCurl(wire), t`已复制 cURL`)}
            >
              <IconTerminal aria-hidden className="size-3.5" />
              <Trans>复制 cURL</Trans>
            </Button>
          </div>

          <pre className="max-h-96 overflow-auto rounded-lg bg-subtle p-3 font-mono text-xs leading-relaxed text-fg-2">
            {formattedJson}
          </pre>
        </div>
      ) : (
        <Notice tone="neutral">
          <Trans>该回复未保留 Wire 快照。仅记录当前服务内发出的脱敏请求报文。</Trans>
        </Notice>
      )}
    </div>
  );
});
