import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type {
  ModelChatConfig,
  ModelChatConfigPatch,
  ModelChatEffort,
  ModelChatProtocol,
  ModelChatResponseFormat,
} from '@contracts';
import { MODEL_CHAT_DEFAULT_CONFIG } from '@contracts';
import { Field, Input, Segmented, Select, Switch, Textarea } from '@/components/ui/controls';
import { Slider } from '@/components/ui/slider';
import { formatNumber } from '@/lib/i18n/format';
import { cn } from '@/lib/utils';
import { isSamplingLocked, protocolCapabilities } from './tree';

export const ParamsTab = memo(function ParamsTab({
  config,
  protocol,
  readOnly = false,
  onUpdateConfig,
}: {
  config: ModelChatConfig;
  protocol: ModelChatProtocol;
  readOnly?: boolean;
  onUpdateConfig: (patch: ModelChatConfigPatch) => Promise<void>;
}) {
  const { t } = useLingui();
  const caps = useMemo(() => protocolCapabilities(protocol), [protocol]);
  const samplingLocked = isSamplingLocked(protocol, config.effort);
  const stopList = config.stop ?? [];
  const stopKey = stopList.join('\n');
  const formatKey = JSON.stringify(config.responseFormat);
  const defaultMaxOutput = config.maxOutputTokens || MODEL_CHAT_DEFAULT_CONFIG.maxOutputTokens;

  const [systemDraft, setSystemDraft] = useState(config.systemPrompt);
  const [temperatureDraft, setTemperatureDraft] = useState<number | undefined>(config.temperature);
  const [topPDraft, setTopPDraft] = useState<number | undefined>(config.topP);
  const [maxOutputDraft, setMaxOutputDraft] = useState(defaultMaxOutput);
  const [seedDraft, setSeedDraft] = useState(
    config.seed !== undefined && config.seed !== null ? String(config.seed) : '',
  );
  const [stopDraft, setStopDraft] = useState(stopList.join(', '));
  const [schemaNameDraft, setSchemaNameDraft] = useState(
    config.responseFormat.type === 'json_schema' ? config.responseFormat.name : 'response',
  );
  const [schemaJsonDraft, setSchemaJsonDraft] = useState(
    config.responseFormat.type === 'json_schema'
      ? JSON.stringify(config.responseFormat.schema, null, 2)
      : '{\n  "type": "object",\n  "properties": {},\n  "required": []\n}',
  );
  const [schemaError, setSchemaError] = useState<string>();

  useEffect(() => {
    setSystemDraft(config.systemPrompt);
  }, [config.systemPrompt]);

  useEffect(() => {
    setTemperatureDraft(config.temperature);
  }, [config.temperature]);

  useEffect(() => {
    setTopPDraft(config.topP);
  }, [config.topP]);

  useEffect(() => {
    setMaxOutputDraft(defaultMaxOutput);
  }, [defaultMaxOutput]);

  useEffect(() => {
    setSeedDraft(config.seed !== undefined && config.seed !== null ? String(config.seed) : '');
  }, [config.seed]);

  useEffect(() => {
    setStopDraft(stopKey ? stopKey.split('\n').join(', ') : '');
  }, [stopKey]);

  useEffect(() => {
    if (config.responseFormat.type === 'json_schema') {
      setSchemaNameDraft(config.responseFormat.name);
      setSchemaJsonDraft(JSON.stringify(config.responseFormat.schema, null, 2));
      setSchemaError(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- synced by stable serialized formatKey
  }, [formatKey]);

  const systemFlushRef = useRef({
    draft: systemDraft,
    saved: config.systemPrompt,
    readOnly,
    onUpdateConfig,
  });
  systemFlushRef.current = {
    draft: systemDraft,
    saved: config.systemPrompt,
    readOnly,
    onUpdateConfig,
  };
  useEffect(() => () => {
    const current = systemFlushRef.current;
    if (!current.readOnly && current.draft !== current.saved) {
      void current.onUpdateConfig({ systemPrompt: current.draft });
    }
  }, []);

  const commitSystem = () => {
    if (readOnly) return;
    if (systemDraft !== config.systemPrompt) {
      void onUpdateConfig({ systemPrompt: systemDraft });
    }
  };

  const effortOptions = useMemo(() => {
    const labelOf = (value: ModelChatEffort): string => {
      switch (value) {
        case 'default': return 'Default';
        case 'off': return 'Off';
        case 'minimal': return 'Minimal';
        case 'low': return 'Low';
        case 'medium': return 'Medium';
        case 'high': return 'High';
        case 'xhigh': return 'XHigh';
        case 'max': return 'Max';
        case 'adaptive': return 'Adaptive';
      }
    };
    return caps.effortOptions.map((value) => ({
      value,
      label: labelOf(value),
      ...(readOnly ? { disabled: true } : {}),
    }));
  }, [caps.effortOptions, readOnly]);

  const currentEffort = caps.effortOptions.includes(config.effort)
    ? config.effort
    : caps.effortOptions[0]!;

  const commitSeed = () => {
    if (readOnly) return;
    const trimmed = seedDraft.trim();
    if (!trimmed) {
      if (config.seed !== undefined && config.seed !== null) void onUpdateConfig({ seed: null });
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (Number.isFinite(parsed) && parsed !== config.seed) {
      void onUpdateConfig({ seed: parsed });
    }
  };

  const commitStop = () => {
    if (readOnly) return;
    const next = stopDraft
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (next.join('\n') !== stopKey) {
      void onUpdateConfig({ stop: next });
    }
  };

  const handleFormatTypeChange = (nextType: string) => {
    if (readOnly) return;
    if (nextType === 'text') {
      void onUpdateConfig({ responseFormat: { type: 'text' } });
      return;
    }
    if (nextType === 'json_object') {
      void onUpdateConfig({ responseFormat: { type: 'json_object' } });
      return;
    }
    try {
      const parsed = JSON.parse(schemaJsonDraft) as Record<string, unknown>;
      setSchemaError(undefined);
      const nextFormat: ModelChatResponseFormat = {
        type: 'json_schema',
        name: schemaNameDraft.trim() || 'response',
        schema: parsed,
        strict: true,
      };
      void onUpdateConfig({ responseFormat: nextFormat });
    } catch {
      const fallback: Record<string, unknown> = { type: 'object', properties: {}, required: [] };
      setSchemaJsonDraft(JSON.stringify(fallback, null, 2));
      setSchemaError(undefined);
      void onUpdateConfig({
        responseFormat: {
          type: 'json_schema',
          name: schemaNameDraft.trim() || 'response',
          schema: fallback,
          strict: true,
        },
      });
    }
  };

  const commitSchema = (nextName = schemaNameDraft, nextJson = schemaJsonDraft) => {
    if (readOnly) return;
    try {
      const parsed = JSON.parse(nextJson) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setSchemaError(t`JSON Schema 顶层必须是对象`);
        return;
      }
      setSchemaError(undefined);
      void onUpdateConfig({
        responseFormat: {
          type: 'json_schema',
          name: nextName.trim() || 'response',
          schema: parsed as Record<string, unknown>,
          strict: true,
        },
      });
    } catch {
      setSchemaError(t`JSON 语法无效，请检查括号与引号`);
    }
  };

  const temperatureValue = temperatureDraft ?? 1;
  const topPValue = topPDraft ?? 1;

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-fg">
            System Prompt
          </span>
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-fg-2">
            <span>Raw</span>
            <Switch
              checked={config.bareMode}
              disabled={readOnly}
              onCheckedChange={(checked) => { if (!readOnly) void onUpdateConfig({ bareMode: checked }); }}
              aria-label={t`Raw（不发送系统提示）`}
            />
          </label>
        </div>

        <Textarea
          value={systemDraft}
          disabled={readOnly || config.bareMode}
          onChange={(event) => setSystemDraft(event.target.value)}
          onBlur={commitSystem}
          rows={4}
          placeholder={config.bareMode ? t`Raw 模式不发送 System Prompt` : t`输入 System Prompt`}
          aria-label="System Prompt"
        />
      </section>

      <section className="flex flex-col gap-4 edge-t pt-5">
        <Field label="Reasoning Effort">
          {effortOptions.length <= 4 ? (
            <Segmented
              fill
              value={currentEffort}
              onChange={(value) => { if (!readOnly) void onUpdateConfig({ effort: value }); }}
              options={effortOptions}
              ariaLabel="Reasoning Effort"
            />
          ) : (
            <Select
              label="Reasoning Effort"
              value={currentEffort}
              disabled={readOnly}
              onChange={(value) => { if (!readOnly) void onUpdateConfig({ effort: value as ModelChatEffort }); }}
              options={effortOptions}
            />
          )}
        </Field>

        <div className="flex flex-col gap-3">
          <div className={cn('flex flex-col gap-1.5', samplingLocked && 'opacity-45')}>
            <div className="flex items-center justify-between text-xs">
              <span className="text-fg-2">
                <Trans>Temperature</Trans>
              </span>
              <span className="inline-flex items-center gap-1.5">
                {temperatureDraft !== undefined && !readOnly && !samplingLocked && (
                  <button
                    type="button"
                    onClick={() => {
                      setTemperatureDraft(undefined);
                      void onUpdateConfig({ temperature: null });
                    }}
                    className="rounded text-2xs text-fg-3 transition-colors hover:text-fg focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    <Trans>重置</Trans>
                  </button>
                )}
                <span className="font-mono text-2xs tabular-nums text-fg-3">
                  {temperatureDraft !== undefined ? temperatureDraft.toFixed(2) : t`默认`}
                </span>
              </span>
            </div>
            <Slider
              aria-label={t`Temperature`}
              min={0}
              max={2}
              step={0.05}
              value={temperatureValue}
              disabled={readOnly || samplingLocked}
              onValueChange={(value) => setTemperatureDraft(Number(value.toFixed(2)))}
              onValueCommit={(value) => {
                if (readOnly || samplingLocked) return;
                const next = Number(value.toFixed(2));
                setTemperatureDraft(next);
                if (next !== config.temperature) void onUpdateConfig({ temperature: next });
              }}
            />
          </div>

          <div className={cn('flex flex-col gap-1.5', samplingLocked && 'opacity-45')}>
            <div className="flex items-center justify-between text-xs">
              <span className="text-fg-2">
                <Trans>Top P</Trans>
              </span>
              <span className="inline-flex items-center gap-1.5">
                {topPDraft !== undefined && !readOnly && !samplingLocked && (
                  <button
                    type="button"
                    onClick={() => {
                      setTopPDraft(undefined);
                      void onUpdateConfig({ topP: null });
                    }}
                    className="rounded text-2xs text-fg-3 transition-colors hover:text-fg focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    <Trans>重置</Trans>
                  </button>
                )}
                <span className="font-mono text-2xs tabular-nums text-fg-3">
                  {topPDraft !== undefined ? topPDraft.toFixed(2) : t`默认`}
                </span>
              </span>
            </div>
            <Slider
              aria-label={t`Top P`}
              min={0.05}
              max={1}
              step={0.05}
              value={topPValue}
              disabled={readOnly || samplingLocked}
              onValueChange={(value) => setTopPDraft(Number(value.toFixed(2)))}
              onValueCommit={(value) => {
                if (readOnly || samplingLocked) return;
                const next = Number(value.toFixed(2));
                setTopPDraft(next);
                if (next !== config.topP) void onUpdateConfig({ topP: next });
              }}
            />
          </div>

          {samplingLocked && (
            <p className="text-2xs text-fg-3">
              {t`开启推理时不可调采样`}
            </p>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-fg-2"><Trans>Max Output Tokens</Trans></span>
            <span className="font-mono text-2xs tabular-nums text-fg-3">
              {formatNumber(maxOutputDraft)}
            </span>
          </div>
          <Slider
            aria-label={t`Max Output Tokens`}
            min={256}
            max={32768}
            step={256}
            value={maxOutputDraft}
            disabled={readOnly}
            onValueChange={(value) => setMaxOutputDraft(Math.round(value))}
            onValueCommit={(value) => {
              if (readOnly) return;
              const next = Math.round(value);
              setMaxOutputDraft(next);
              if (next !== config.maxOutputTokens) void onUpdateConfig({ maxOutputTokens: next });
            }}
          />
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <Field label={t`Seed`}>
            <Input
              value={seedDraft}
              disabled={readOnly || !caps.supportsSeed}
              onChange={(event) => setSeedDraft(event.target.value)}
              onBlur={commitSeed}
              inputMode="numeric"
              placeholder={caps.supportsSeed ? t`留空随机` : t`当前协议不支持`}
            />
          </Field>
          <Field label={t`Stop 序列`}>
            <Input
              value={stopDraft}
              disabled={readOnly}
              onChange={(event) => setStopDraft(event.target.value)}
              onBlur={commitStop}
              placeholder={t`逗号分隔`}
            />
          </Field>
        </div>
      </section>

      <section className="flex flex-col gap-3 edge-t pt-5">
        <Field label={t`Response Format`}>
          <Select
            label={t`Response Format`}
            value={config.responseFormat.type}
            disabled={readOnly}
            onChange={handleFormatTypeChange}
            options={[
              { value: 'text', label: t`纯文本` },
              { value: 'json_object', label: 'JSON Object' },
              { value: 'json_schema', label: 'JSON Schema' },
            ]}
          />
        </Field>

        {config.responseFormat.type === 'json_schema' && (
          <div className="flex flex-col gap-2">
            <Field label={t`Schema 名称`}>
              <Input
                value={schemaNameDraft}
                disabled={readOnly}
                onChange={(event) => setSchemaNameDraft(event.target.value)}
                onBlur={() => commitSchema(schemaNameDraft, schemaJsonDraft)}
              />
            </Field>
            <Field label={t`JSON Schema`} error={schemaError}>
              <Textarea
                value={schemaJsonDraft}
                disabled={readOnly}
                onChange={(event) => setSchemaJsonDraft(event.target.value)}
                onBlur={() => commitSchema(schemaNameDraft, schemaJsonDraft)}
                rows={6}
                className="font-mono text-xs"
              />
            </Field>
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pt-1">
          <div className="flex flex-col">
            <span className="text-xs font-medium text-fg"><Trans>Web Search</Trans></span>
            {!caps.supportsWebSearch && (
              <span className="text-2xs text-fg-3"><Trans>当前协议不支持联网检索</Trans></span>
            )}
          </div>
          <Switch
            checked={config.webSearch && caps.supportsWebSearch}
            disabled={readOnly || !caps.supportsWebSearch}
            onCheckedChange={(checked) => { if (!readOnly) void onUpdateConfig({ webSearch: checked }); }}
            aria-label={t`Web Search`}
          />
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          <div className="flex flex-col">
            <span className="text-xs font-medium text-fg"><Trans>Fast 模式</Trans></span>
            {!caps.supportsFast && (
              <span className="text-2xs text-fg-3"><Trans>仅 Responses 协议支持</Trans></span>
            )}
          </div>
          <Switch
            checked={config.fast && caps.supportsFast}
            disabled={readOnly || !caps.supportsFast}
            onCheckedChange={(checked) => { if (!readOnly) void onUpdateConfig({ fast: checked }); }}
            aria-label={t`Fast 模式`}
          />
        </div>
      </section>
    </div>
  );
});
