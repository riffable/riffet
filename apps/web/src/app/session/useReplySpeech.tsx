import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLingui } from '@lingui/react/macro';
import { PLUGIN_QUERY_ROUTE } from '@contracts';
import { request } from '@/lib/api';
import { usePlugins } from '@/lib/plugins';
import { toast } from '@/lib/toast';
import { LocalVoiceUnavailable } from './localSpeech';
import { readReply, ReplyTooLong } from './replySpeech';

/** One owner per visible conversation, shared by all of its answer menus. */
export function useReplySpeech(enabled: boolean, scope: string) {
  const { t } = useLingui();
  const plugins = usePlugins();
  const plugin = enabled && plugins?.find(item => item.enabled && !item.stopping && !item.rejected
    && item.compatibility?.web?.ok !== false && (item.declared?.speechOutput?.engine === 'device'
      || (item.declared?.speechOutput?.engine === 'adaptive' && item.source === 'builtin' && item.id === 'riffet.speech-output')));
  const adaptive = !!plugin && plugin.declared?.speechOutput?.engine === 'adaptive';
  const id = plugin && plugin.id;
  const voice = plugin ? plugin.declared?.speechOutput?.voice : undefined;
  const current = useRef<ReturnType<typeof readReply>>(undefined);
  const [playing, setPlaying] = useState<string>();

  useLayoutEffect(() => {
    if (!id) return;
    const stop = () => {
      current.current?.stop();
      current.current = undefined;
      setPlaying(undefined);
    };
    const hide = () => { if (document.hidden) stop(); };
    document.addEventListener('visibilitychange', hide);
    window.addEventListener('pagehide', stop);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      window.removeEventListener('pagehide', stop);
      stop();
    };
  }, [id, voice, adaptive, scope]);

  return useMemo(() => {
    if (!id || typeof window === 'undefined' || (!adaptive && (!window.speechSynthesis || !window.SpeechSynthesisUtterance))) return;
    return {
      id, playing,
      toggle(key: string, text: string) {
        if (document.hidden) return;
        if (playing === key) return current.current?.stop();
        const reader = readReply(text, voice, adaptive ? (params, signal) =>
          request(PLUGIN_QUERY_ROUTE(id, 'synthesize'), { method: 'POST', body: JSON.stringify({ params }), signal }) : undefined);
        if (!reader) return;
        current.current = reader;
        setPlaying(key);
        void reader.done.catch(error => {
          if (reader.signal.aborted || current.current !== reader) return;
          toast.error(error instanceof LocalVoiceUnavailable ? t`没有匹配的本机语音`
            : error instanceof ReplyTooLong ? t`回答过长，已停止朗读` : t`朗读已中断`);
        }).finally(() => {
          if (current.current !== reader) return;
          current.current = undefined;
          setPlaying(undefined);
        });
      },
    };
  }, [id, playing, voice, adaptive, t]);
}
