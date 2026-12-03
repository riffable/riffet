import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  ModelChatConfig,
  ModelChatConfigPatch,
  ModelChatContextStrategy,
  ModelChatPinnedDoc,
  ModelChatTokenBreakdown,
} from '@contracts';
import { MODEL_CHAT_BUDGET } from '@contracts';
import { compactTokens } from '@/app/session/ComposerPickers';
import { IconPin, IconPinOff, IconPlus, IconSlash, IconTrash2 } from '@/components/icons';
import { Button } from '@/components/ui/button';
import { Field, Input, Segmented, Select, Switch, Textarea } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { cn, newId } from '@/lib/utils';
import { type ModelChatTurnView, estimateTextTokens } from './tree';

const CONTEXT_BUDGET_OPTIONS = [
  { value: '32000', label: '32k' },
  { value: '48000', label: '48k' },
  { value: '128000', label: '128k' },
  { value: '200000', label: '200k' },
] as const;

export const ContextTab = memo(function ContextTab({
  config,
  pinnedDocs,
  summary,
  tokenBreakdown,
  turns,
  readOnly = false,
  onUpdateConfig,
  onSetTurnFlags,
}: {
  config: ModelChatConfig;
  pinnedDocs: readonly ModelChatPinnedDoc[];
  summary: string;
  tokenBreakdown: ModelChatTokenBreakdown;
  turns: readonly ModelChatTurnView[];
  readOnly?: boolean;
  onUpdateConfig: (patch: ModelChatConfigPatch) => Promise<void>;
  onSetTurnFlags: (userId: string, flags: { pinned?: boolean; muted?: boolean }) => Promise<void>;
}) {
  const { t } = useLingui();
  const [addingDoc, setAddingDoc] = useState(false);
  const [docName, setDocName] = useState('');
  const [docText, setDocText] = useState('');
  const [summaryDraft, setSummaryDraft] = useState(summary);

  useEffect(() => {
    setSummaryDraft(summary);
  }, [summary]);

  useEffect(() => {
    if (readOnly) setAddingDoc(false);
  }, [readOnly]);

  const summaryFlushRef = useRef({
    draft: summaryDraft,
    saved: summary,
    readOnly,
    onUpdateConfig,
  });
  summaryFlushRef.current = {
    draft: summaryDraft,
    saved: summary,
    readOnly,
    onUpdateConfig,
  };
  useEffect(() => () => {
    const current = summaryFlushRef.current;
    if (current.readOnly) return;
    const clipped = current.draft.slice(0, MODEL_CHAT_BUDGET.maxSummaryChars);
    if (clipped !== current.saved) {
      void current.onUpdateConfig({ summary: clipped });
    }
  }, []);

  const budget = Math.max(1, tokenBreakdown.budget || config.contextBudget);
  const pct = (value: number) => `${Math.min(100, (value / budget) * 100).toFixed(2)}%`;

  const budgetValue = String(config.contextBudget);
  const budgetOptions = useMemo(() => {
    const exists = CONTEXT_BUDGET_OPTIONS.some((item) => item.value === budgetValue);
    if (exists) return [...CONTEXT_BUDGET_OPTIONS];
    return [...CONTEXT_BUDGET_OPTIONS, { value: budgetValue, label: compactTokens(config.contextBudget) }];
  }, [config.contextBudget, budgetValue]);

  const strategyOptions = useMemo(() => (
    [
      { value: 'summary' as const, label: 'Summary' },
      { value: 'window' as const, label: 'Window' },
      { value: 'full' as const, label: 'Full' },
      { value: 'stateless' as const, label: 'Stateless' },
    ].map((option) => (readOnly ? { ...option, disabled: true } : option))
  ), [readOnly]);

  const handleAddDoc = () => {
    if (readOnly) return;
    const name = docName.trim();
    const text = docText.trim().slice(0, MODEL_CHAT_BUDGET.maxPinnedDocChars);
    if (!name || !text) return;
    const nextDoc: ModelChatPinnedDoc = {
      id: newId(),
      name,
      text,
      pinned: true,
      tokens: estimateTextTokens(text),
    };
    const nextDocs = [...pinnedDocs, nextDoc].slice(0, MODEL_CHAT_BUDGET.maxPinnedDocs);
    void onUpdateConfig({ pinnedDocs: nextDocs });
    setDocName('');
    setDocText('');
    setAddingDoc(false);
  };

  const toggleDoc = (id: string, pinned: boolean) => {
    if (readOnly) return;
    void onUpdateConfig({
      pinnedDocs: pinnedDocs.map((doc) => (doc.id === id ? { ...doc, pinned } : doc)),
    });
  };

  const removeDoc = (id: string) => {
    if (readOnly) return;
    void onUpdateConfig({
      pinnedDocs: pinnedDocs.filter((doc) => doc.id !== id),
    });
  };

  const commitSummary = () => {
    if (readOnly) return;
    const clipped = summaryDraft.slice(0, MODEL_CHAT_BUDGET.maxSummaryChars);
    if (clipped !== summary) {
      void onUpdateConfig({ summary: clipped });
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-xs font-medium text-fg"><Trans>Token 构成</Trans></span>
          <span className="font-mono text-2xs tabular-nums text-fg-3">
            {compactTokens(tokenBreakdown.totalTokens)} / {compactTokens(budget)}
          </span>
        </div>

        <div className="flex h-2 w-full overflow-hidden rounded-full bg-subtle">
          {tokenBreakdown.systemTokens > 0 && (
            <span
              className="h-full"
              style={{ width: pct(tokenBreakdown.systemTokens), background: 'var(--chart-1)' }}
            />
          )}
          {tokenBreakdown.pinnedDocsTokens > 0 && (
            <span
              className="h-full"
              style={{ width: pct(tokenBreakdown.pinnedDocsTokens), background: 'var(--chart-2)' }}
            />
          )}
          {tokenBreakdown.summaryTokens > 0 && (
            <span
              className="h-full"
              style={{ width: pct(tokenBreakdown.summaryTokens), background: 'var(--chart-3)' }}
            />
          )}
          {tokenBreakdown.historyTokens > 0 && (
            <span
              className="h-full"
              style={{ width: pct(tokenBreakdown.historyTokens), background: 'var(--chart-4)' }}
            />
          )}
        </div>

        <div className="grid grid-cols-2 gap-1.5 text-2xs text-fg-2">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden className="size-2 rounded-full" style={{ background: 'var(--chart-1)' }} />
              <Trans>System</Trans>
            </span>
            <span className="tabular-nums text-fg-3">{compactTokens(tokenBreakdown.systemTokens)}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden className="size-2 rounded-full" style={{ background: 'var(--chart-2)' }} />
              <Trans>钉住材料</Trans>
            </span>
            <span className="tabular-nums text-fg-3">{compactTokens(tokenBreakdown.pinnedDocsTokens)}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden className="size-2 rounded-full" style={{ background: 'var(--chart-3)' }} />
              <Trans>摘要</Trans>
            </span>
            <span className="tabular-nums text-fg-3">{compactTokens(tokenBreakdown.summaryTokens)}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden className="size-2 rounded-full" style={{ background: 'var(--chart-4)' }} />
              <Trans>历史轮次</Trans>
            </span>
            <span className="tabular-nums text-fg-3">{compactTokens(tokenBreakdown.historyTokens)}</span>
          </div>
        </div>

        <Field label={t`上下文上限`}>
          <Select
            label={t`上下文上限`}
            value={budgetValue}
            disabled={readOnly}
            onChange={(value) => { if (!readOnly) void onUpdateConfig({ contextBudget: Number.parseInt(value, 10) }); }}
            options={budgetOptions}
          />
        </Field>

        <Field label={t`上下文策略`}>
          <Segmented
            fill
            value={config.contextStrategy}
            onChange={(value) => { if (!readOnly) void onUpdateConfig({ contextStrategy: value as ModelChatContextStrategy }); }}
            options={strategyOptions}
            ariaLabel={t`上下文策略`}
          />
        </Field>

        <div className="flex items-center justify-between gap-2 pt-1">
          <span className="text-xs font-medium text-fg"><Trans>Prompt Caching</Trans></span>
          <Switch
            checked={config.promptCaching}
            disabled={readOnly}
            onCheckedChange={(checked) => { if (!readOnly) void onUpdateConfig({ promptCaching: checked }); }}
            aria-label={t`Prompt Caching`}
          />
        </div>
      </section>

      <section className="flex flex-col gap-3 edge-t pt-5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-fg">
            <Trans>钉住材料 ({pinnedDocs.length}/{MODEL_CHAT_BUDGET.maxPinnedDocs})</Trans>
          </span>
          <Button
            variant="secondary"
            size="xs"
            disabled={readOnly || pinnedDocs.length >= MODEL_CHAT_BUDGET.maxPinnedDocs}
            onClick={() => setAddingDoc((open) => !open)}
          >
            <IconPlus aria-hidden className="size-3.5" />
            <Trans>添加</Trans>
          </Button>
        </div>

        {addingDoc && !readOnly && (
          <div className="flex flex-col gap-2 rounded-lg bg-subtle p-2.5">
            <Input
              value={docName}
              onChange={(event) => setDocName(event.target.value)}
              placeholder={t`材料名称`}
              aria-label={t`材料名称`}
            />
            <Textarea
              value={docText}
              onChange={(event) => setDocText(event.target.value)}
              rows={4}
              placeholder={t`粘贴只读参考片段`}
              aria-label={t`材料正文`}
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-2xs tabular-nums text-fg-3">
                {t`约 ${compactTokens(estimateTextTokens(docText))} tok`}
              </span>
              <div className="flex items-center gap-1.5">
                <Button variant="ghost" size="xs" onClick={() => setAddingDoc(false)}>
                  <Trans>取消</Trans>
                </Button>
                <Button
                  variant="primary"
                  size="xs"
                  disabled={!docName.trim() || !docText.trim()}
                  onClick={handleAddDoc}
                >
                  <Trans>钉住</Trans>
                </Button>
              </div>
            </div>
          </div>
        )}

        {pinnedDocs.length === 0 ? (
          <p className="text-xs text-fg-3"><Trans>暂无常驻参考材料。</Trans></p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {pinnedDocs.map((doc) => (
              <li
                key={doc.id}
                className="flex items-center justify-between gap-2 rounded-lg bg-subtle px-2.5 py-2"
              >
                <div className="min-w-0 flex-1">
                  <p className={cn('truncate text-xs font-medium text-fg', !doc.pinned && 'opacity-50')}>
                    {doc.name}
                  </p>
                  <p className="text-2xs tabular-nums text-fg-3">
                    {compactTokens(doc.tokens || estimateTextTokens(doc.text))} tok
                  </p>
                </div>
                <Switch
                  checked={doc.pinned}
                  disabled={readOnly}
                  onCheckedChange={(checked) => toggleDoc(doc.id, checked)}
                  aria-label={t`切换材料 ${doc.name}`}
                />
                <Tip label={t`移除材料`}>
                  <Button
                    variant="danger-ghost"
                    size="icon-xs"
                    disabled={readOnly}
                    aria-label={t`移除材料 ${doc.name}`}
                    onClick={() => removeDoc(doc.id)}
                  >
                    <IconTrash2 aria-hidden className="size-3.5" />
                  </Button>
                </Tip>
              </li>
            ))}
          </ul>
        )}
      </section>

      {turns.length > 0 && config.contextStrategy !== 'stateless' && (
        <section className="flex flex-col gap-2.5 edge-t pt-5">
          <span className="text-xs font-medium text-fg"><Trans>逐轮编排</Trans></span>
          <ul className="flex flex-col gap-1.5">
            {turns.map((turn) => (
              <li
                key={turn.id}
                className={cn(
                  'flex items-center justify-between gap-2 rounded-lg bg-subtle px-2.5 py-1.5',
                  turn.userNode.muted && 'opacity-60',
                )}
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs text-fg">
                    <span className="mr-1.5 font-mono text-2xs text-fg-3">#{turn.turnNumber}</span>
                    {turn.userNode.text}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Tip label={turn.userNode.pinned ? t`取消钉住` : t`钉住本轮`}>
                    <Button
                      variant="quiet"
                      size="icon-xs"
                      disabled={readOnly}
                      aria-label={turn.userNode.pinned ? t`取消钉住第 ${turn.turnNumber} 轮` : t`钉住第 ${turn.turnNumber} 轮`}
                      onClick={() => { if (!readOnly) void onSetTurnFlags(turn.userNode.id, { pinned: !turn.userNode.pinned }); }}
                      className={cn(turn.userNode.pinned && 'text-accent')}
                    >
                      {turn.userNode.pinned
                        ? <IconPinOff aria-hidden className="size-3.5" />
                        : <IconPin aria-hidden className="size-3.5" />}
                    </Button>
                  </Tip>
                  <Tip label={turn.userNode.muted ? t`恢复纳入上下文` : t`移出上下文`}>
                    <Button
                      variant="quiet"
                      size="icon-xs"
                      disabled={readOnly}
                      aria-label={turn.userNode.muted ? t`恢复第 ${turn.turnNumber} 轮上下文` : t`移出第 ${turn.turnNumber} 轮上下文`}
                      onClick={() => { if (!readOnly) void onSetTurnFlags(turn.userNode.id, { muted: !turn.userNode.muted }); }}
                      className={cn(turn.userNode.muted && 'text-warning')}
                    >
                      <IconSlash aria-hidden className="size-3.5" />
                    </Button>
                  </Tip>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {config.contextStrategy === 'summary' && (
        <section className="flex flex-col gap-2 edge-t pt-5">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-fg"><Trans>历史摘要</Trans></span>
            <span className="text-2xs tabular-nums text-fg-3">
              {compactTokens(estimateTextTokens(summaryDraft))} tok
            </span>
          </div>
          <Textarea
            value={summaryDraft}
            disabled={readOnly}
            onChange={(event) => setSummaryDraft(event.target.value)}
            onBlur={commitSummary}
            rows={5}
            placeholder={t`超出窗口的历史会自动压缩到此，也可直接改写。`}
            aria-label={t`历史摘要`}
          />
        </section>
      )}
    </div>
  );
});
