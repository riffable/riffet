import { useContext, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Trans, useLingui } from '@lingui/react/macro';
import { SETTING_DEFAULTS, sessionViewShows, type OutputRate, type RunMetrics, type SessionViewChoices, type SessionViewElement } from '@contracts';
import { Switch } from '@/components/ui/controls';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/utils';
import { AssistantMessage, WorkingIndicator } from '../session/Timeline';
import { SessionViewContext } from '../session/sessionViewPrefs';
import type { ContextUsage } from '../session/model';
import { ComposerCard } from '../design/surfaces/ComposerFigure';
import { SettingsGroup as Group, SettingsPinnedSlot, SettingsRow as Row } from './SettingsLayout';
import type { ServerSettingsProps } from './PreferencesSections';

const SAMPLE_RATE: OutputRate = { state: 'live', windowSeconds: 180, outputTokens: 2_000, tokensPerSecond: 42, tokens: 'provider' };
const SAMPLE_LIVE: RunMetrics = { outputTokens: 23_600, durationMs: 560_000, tokens: 'provider', window: 'stream', steps: 12 };
const SAMPLE_SETTLED: RunMetrics = { outputTokens: 2_300, durationMs: 41_000, tokens: 'provider', window: 'stream', steps: 3 };
const SAMPLE_CONTEXT: ContextUsage = { used: 92_000, size: 200_000, breakdown: [] };

interface Pending { sessionView?: SessionViewChoices; composerSendLater?: boolean }

/** 外观 › 会话: which optional parts of the session view show, with the parts drawn above or beside the switches. */
export function SessionViewSection({ settings, onSaved, onError }: ServerSettingsProps) {
  const { t } = useLingui();
  // The switch and the preview move at once; the server's answer replaces this, a failure restores it.
  const [pending, setPending] = useState<Pending | null>(null);
  const pinnedSlot = useContext(SettingsPinnedSlot);
  const choices = useMemo<SessionViewChoices>(() => ({ ...settings.sessionView, ...pending?.sessionView }), [settings.sessionView, pending]);
  const sendLater = pending?.composerSendLater ?? settings.composerSendLater ?? SETTING_DEFAULTS.composerSendLater;
  const persist = async (patch: Pending) => {
    setPending(patch);
    try { onSaved(await api.updateSettings(patch), patch); }
    catch (error) { onError(errorMessage(error, t`无法保存会话显示设置`)); }
    finally { setPending(null); }
  };
  // The server merges per element, so only the one that changed is sent.
  const row = (element: SessionViewElement, title: string) => (
    <Row title={title}>
      <Switch aria-label={title} checked={sessionViewShows(choices, element)} disabled={pending !== null} onCheckedChange={(value) => void persist({ sessionView: { [element]: value } })} />
    </Row>
  );

  return <div className="grid grid-cols-1 gap-8 @4xl:grid-cols-[minmax(0,1fr)_23rem] @4xl:items-start @4xl:gap-12">
    <div className="flex min-w-0 flex-col gap-6">
      <Group title={t({ message: '处理中', context: 'settings-session-view' })}>
        {row('workingElapsed', t`计时`)}
        {row('workingTokens', t`输出 token 数`)}
        {row('workingRate', t`输出速度`)}
      </Group>
      <Group title={t`回复脚注`}>
        {row('footerTime', t({ message: '时间', context: 'settings-session-view' }))}
        {row('footerModel', t`模型名`)}
        {row('footerTokens', t`输出 token 数`)}
        {row('footerRate', t`输出速度`)}
      </Group>
      <Group title={t`输入框`}>
        {row('composerVoice', t`语音输入`)}
        <Row title={t`稍后发送`}>
          <Switch aria-label={t`稍后发送`} checked={sendLater} disabled={pending !== null} onCheckedChange={(value) => void persist({ composerSendLater: value })} />
        </Row>
        {row('composerPermission', t`权限模式`)}
        {row('composerFullscreen', t`全屏编辑`)}
        {row('composerContext', t`上下文用量`)}
      </Group>
      <Group title={t`模型按钮`} note={t`保存在服务器，所有设备生效。`}>
        {row('composerEffort', t`推理强度`)}
        {row('composerFast', 'Fast')}
        {row('composerMax', 'MAX')}
        {row('composerContextWindow', t`上下文窗口`)}
      </Group>
    </div>
    {/*
      The dialog holds the preview above its scroller, so the switches scroll below it and it keeps the
      dialog's own surface (glass over a wallpaper). A full page keeps it here: beside the switches in
      two columns, at the top of one column while they scroll under it (pulled up over the column's
      padding so nothing shows above it). A phone has no room to hold it.
    */}
    {pinnedSlot
      ? createPortal(<div className="pb-3"><SessionViewPreview choices={choices} sendLater={sendLater} /></div>, pinnedSlot)
      : (
        <aside className="sticky -top-6 z-10 order-first -mt-6 min-w-0 bg-bg pb-4 pt-6 max-md:static max-md:mt-0 max-md:bg-transparent max-md:pt-0 @4xl:order-none @4xl:top-6 @4xl:mt-0 @4xl:bg-transparent @4xl:p-0">
          <SessionViewPreview choices={choices} sendLater={sendLater} />
        </aside>
      )}
  </div>;
}

/** The real working line and footer, and the composer as the design page draws it, under the draft choice. */
function SessionViewPreview({ choices, sendLater }: { choices: SessionViewChoices; sendLater: boolean }) {
  const { t } = useLingui();
  const [startedAt] = useState(() => Date.now() - 107_000);
  const shows = (element: SessionViewElement) => sessionViewShows(choices, element);
  const modelTags = [shows('composerEffort') && 'High', shows('composerFast') && 'Fast', shows('composerMax') && 'MAX', shows('composerContextWindow') && '1M'].filter((tag): tag is string => Boolean(tag));
  return (
    <div className="flex flex-col" aria-hidden inert>
      <div className="mb-1 flex h-7 items-center">
        <span className="text-xs font-medium text-fg-3"><Trans>实时预览</Trans></span>
      </div>
      <div className="flex flex-col gap-5 overflow-hidden rounded-xl border border-line bg-bg p-4 shadow-sm">
        <SessionViewContext.Provider value={choices}>
          <AssistantMessage
            text={t`焦点在弹窗关闭后回到了页面顶部。已改为回到打开弹窗的按钮，并补上 Esc 的处理。`}
            showActions={false}
            time={new Date(startedAt - 600_000).toISOString()}
            modelLabel="Opus 5.5"
            footerPinned
            metrics={SAMPLE_SETTLED}
          />
          <WorkingIndicator startedAt={startedAt} outputRate={SAMPLE_RATE} metrics={SAMPLE_LIVE} />
        </SessionViewContext.Provider>
        <ComposerCard
          placeholder=""
          draft={t`按 Esc 关闭时也回到这个按钮吗`}
          {...(modelTags.length ? { modelTags } : {})}
          parts={{
            voice: shows('composerVoice'),
            sendLater,
            permission: shows('composerPermission'),
            fullscreen: shows('composerFullscreen'),
            ...(shows('composerContext') ? { context: SAMPLE_CONTEXT } : {}),
          }}
        />
      </div>
    </div>
  );
}
