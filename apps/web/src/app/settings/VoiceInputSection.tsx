import { useEffect, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { REMOTE_SPEECH_RECOGNIZER, type AppSettings, type PluginDescriptor, type VoiceInputSettingsUpdate } from '@contracts';
import { Input, Select, Switch } from '@/components/ui/controls';
import { SecretInput } from '@/components/ui/secret-input';
import { api } from '@/lib/api';
import { localizedText } from '@/lib/plugins';
import { errorMessage } from '@/lib/utils';
import { SettingsGroup as Group, SettingsLinkRow, SettingsRow as Row } from './SettingsLayout';

const OFF = 'off';
const LANGUAGE_AUTO = 'auto';
/** Each language in its own name, whatever the interface language. */
const LANGUAGES = [{ value: 'zh', label: '中文' }, { value: 'en', label: 'English' }]; // i18n-ignore

/** The service's key: a new one is saved when the field loses focus or Enter is pressed. */
function KeyInput({ saved, hint, disabled, onCommit }: { saved: boolean; hint?: string; disabled?: boolean; onCommit: (value: string) => void }) {
  const { t } = useLingui();
  const [draft, setDraft] = useState('');
  const commit = () => { const value = draft.trim(); if (!value) return; onCommit(value); setDraft(''); };
  return <SecretInput aria-label="API Key" className="w-72 max-md:w-full" inputClassName="max-md:h-11" disabled={disabled} value={draft} onChange={setDraft}
    set={saved} hint={hint} placeholder={saved ? t`已保存，输入新 Key 替换` : undefined}
    reveal={saved ? async () => (await api.revealSecret({ kind: 'voice' })).value : undefined}
    onBlur={commit} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); commit(); } }} />;
}

/** A text field saved when it loses focus or Enter is pressed, if it changed. */
function CommitInput({ label, value, onCommit, disabled, type, placeholder }: { label: string; value: string; onCommit: (value: string) => void; disabled?: boolean; type?: 'url'; placeholder?: string }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => { if (draft.trim() !== value) onCommit(draft.trim()); };
  return <Input aria-label={label} type={type} autoComplete="off" spellCheck={false} placeholder={placeholder} disabled={disabled}
    className="h-8 w-72 font-mono max-md:h-11 max-md:w-full" value={draft} onChange={(event) => setDraft(event.target.value)} onBlur={commit}
    onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); commit(); } }} />;
}

/** Unified voice settings (docs/VOICE.md §6, docs/design/full-duplex-voice.md): STT input and TTS output in one place. */
export function VoiceInputSection({ settings, onSaved, onError, onOpenPlugin, onOpenPluginPage }: {
  settings: AppSettings;
  onSaved: (settings: AppSettings, patch: Partial<AppSettings>) => void;
  onError: (message: string) => void;
  onOpenPlugin: (pluginId: string) => void;
  onOpenPluginPage: (pluginId: string) => void;
}) {
  const { t, i18n } = useLingui();
  const [busy, setBusy] = useState(false);
  const [plugins, setPlugins] = useState<PluginDescriptor[]>();
  const [outputPlugin, setOutputPlugin] = useState<PluginDescriptor>();
  useEffect(() => {
    const controller = new AbortController();
    void api.plugins(controller.signal).then((answer) => {
      setPlugins(answer.integrations.filter((plugin) => plugin.declared?.speechRecognizer));
      setOutputPlugin(
        answer.integrations.find((plugin) => plugin.id === 'riffet.speech-output')
          ?? answer.integrations.find((plugin) => plugin.declared?.speechOutput),
      );
    }, () => {});
    return () => controller.abort();
  }, []);
  const voice = settings.voiceInput ?? {};
  const recognizer = voice.recognizer ?? OFF;
  const plugin = plugins?.find((item) => item.id === recognizer);
  const persist = async (voiceInput: VoiceInputSettingsUpdate, lock = true): Promise<boolean> => {
    if (lock && busy) return false;
    if (lock) setBusy(true);
    try {
      const saved = await api.updateSettings({ voiceInput });
      onSaved(saved, { voiceInput: saved.voiceInput });
      return true;
    } catch (error) {
      onError(errorMessage(error, t`无法保存语音输入设置`));
      return false;
    } finally {
      if (lock) setBusy(false);
    }
  };
  const choose = async (next: string) => {
    if (busy || next === recognizer) return;
    setBusy(true);
    try {
      const saved = await persist({ recognizer: next === OFF ? null : next }, false);
      if (!saved) return;
      const chosen = plugins?.find((item) => item.id === next);
      // Choosing a plugin's recognizer is turning it on; its models are installed on its page.
      if (chosen && !chosen.enabled) {
        try {
          const updated = await api.updatePlugin(chosen.id, { enablement: 'on' });
          setPlugins((current) => current?.map((item) => item.id === updated.id ? updated : item));
        } catch (error) {
          onError(errorMessage(error, t`无法开启插件`));
        }
      }
    } finally {
      setBusy(false);
    }
  };
  const toggleOutput = async (enabled: boolean) => {
    if (busy || !outputPlugin) return;
    setBusy(true);
    try {
      const updated = await api.updatePlugin(outputPlugin.id, { enablement: enabled ? 'on' : 'off' });
      setOutputPlugin(updated);
    } catch (error) {
      onError(errorMessage(error, enabled ? t`无法开启插件` : t`无法关闭插件`));
    } finally {
      setBusy(false);
    }
  };
  const options = [
    { value: OFF, label: t({ message: '关闭', context: 'option-off' }) },
    { value: REMOTE_SPEECH_RECOGNIZER, label: t`语音识别服务` },
    ...(plugins ?? []).map((item) => ({ value: item.id, label: localizedText(item.declared?.speechRecognizer?.title, [i18n.locale]) ?? item.name })),
    // A saved recognizer whose plugin was uninstalled stays visible until another is chosen.
    ...(plugins && recognizer !== OFF && recognizer !== REMOTE_SPEECH_RECOGNIZER && !plugin ? [{ value: recognizer, label: t`${recognizer} · 不可用` }] : []),
  ];
  return <div className="flex flex-col gap-6">
    <Group title={t`语音输入`}>
      <Row title={t`识别方式`}>
        <Select label={t`识别方式`} value={recognizer} options={options} disabled={busy} onChange={(next) => void choose(next)} />
      </Row>
      {recognizer === REMOTE_SPEECH_RECOGNIZER && <>
        <Row title={t`服务地址`} description={t`录音会发送到这个地址`}>
          <CommitInput label={t`服务地址`} type="url" placeholder="https://api.openai.com/v1" value={voice.remote?.baseUrl ?? ''} disabled={busy} onCommit={(value) => void persist({ remote: { baseUrl: value || null } })} />
        </Row>
        <Row title={t`模型`}>
          <CommitInput label={t`模型`} placeholder="gpt-4o-transcribe" value={voice.remote?.model ?? ''} disabled={busy} onCommit={(value) => void persist({ remote: { model: value || null } })} />
        </Row>
        <Row title="API Key">
          <KeyInput saved={Boolean(voice.remote?.hasApiKey)} hint={voice.remote?.secretHint} disabled={busy} onCommit={(value) => void persist({ remote: { apiKey: value } })} />
        </Row>
      </>}
      {plugin && <SettingsLinkRow title={t`本机模型`} value={plugin.status && plugin.status.state !== 'ready' ? t`未下载模型` : undefined} onClick={() => onOpenPlugin(plugin.id)} />}
      {recognizer !== OFF && <Row title={t`语言`}>
        <Select label={t`语言`} value={voice.language ?? LANGUAGE_AUTO} disabled={busy} onChange={(next) => void persist({ language: next === LANGUAGE_AUTO ? null : next })}
          options={[{ value: LANGUAGE_AUTO, label: t`自动` }, ...LANGUAGES]} />
      </Row>}
    </Group>
    {outputPlugin && <Group title={t`语音输出`}>
      <Row title={t`朗读与播报`}>
        <Switch aria-label={t`朗读与播报`} checked={Boolean(outputPlugin.enabled)} disabled={busy} onCheckedChange={(next) => void toggleOutput(next)} />
      </Row>
      {outputPlugin.enabled && outputPlugin.declared?.page && (
        <SettingsLinkRow title={t`音色与模型`} onClick={() => onOpenPluginPage(outputPlugin.id)} />
      )}
    </Group>}
  </div>;
}
