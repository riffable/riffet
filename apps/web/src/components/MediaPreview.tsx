import { useContext, useEffect, useEffectEvent, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { OverlayOpenContext } from '@/lib/overlay-navigation';
import { IconDownload, IconFile, IconPlay, IconRefreshCw } from './icons';
import { Button } from './ui/button';
import { EmptyState, Spinner } from './ui/controls';

type MediaKind = 'video' | 'audio';

export function mediaPreviewKind(name: string, mimeType?: string): MediaKind | undefined {
  if (/^video\//i.test(mimeType ?? '')) return 'video';
  if (/^audio\//i.test(mimeType ?? '')) return 'audio';
  if (/\.(?:mp4|webm|mov|m4v|ogv)$/i.test(name)) return 'video';
  if (/\.(?:mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i.test(name)) return 'audio';
  return undefined;
}

export function MediaPreview({ url, title, kind, visible = true, onDownload, claimAutoplay }: {
  url: string;
  title: string;
  kind: MediaKind;
  visible?: boolean;
  onDownload: () => void;
  /** File tabs can outlive a mounted player. Consume the automatic play attempt once per open tab. */
  claimAutoplay?: () => boolean;
}) {
  const { t } = useLingui();
  const overlayOpen = useContext(OverlayOpenContext);
  const showing = visible && overlayOpen;
  const video = useRef<HTMLVideoElement>(null);
  const audio = useRef<HTMLAudioElement>(null);
  const triedAutoplay = useRef(false);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);

  const play = (player: HTMLMediaElement) => {
    void player.play().catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'NotAllowedError' && player.isConnected) {
        setAutoplayBlocked(true);
      }
    });
  };

  const startAutoplay = useEffectEvent((player: HTMLMediaElement) => {
    if (kind !== 'video' || triedAutoplay.current || document.hidden) return;
    triedAutoplay.current = true;
    if (claimAutoplay?.() !== false) play(player);
  });

  useEffect(() => {
    const player = video.current ?? audio.current;
    if (!player || !showing) return;
    let active = true;
    // In development React sets up and cleans up the first effect before mounting it again.
    queueMicrotask(() => { if (active) startAutoplay(player); });
    const pauseIfHidden = () => { if (document.hidden) player.pause(); };
    document.addEventListener('visibilitychange', pauseIfHidden);
    return () => {
      active = false;
      player.pause();
      document.removeEventListener('visibilitychange', pauseIfHidden);
    };
  }, [showing]);

  const retry = () => {
    const player = video.current ?? audio.current;
    if (!player) return;
    setStatus('loading');
    setAutoplayBlocked(false);
    player.load();
    if (kind === 'video' && showing && !document.hidden) play(player);
  };

  const attributes = {
    src: url,
    preload: 'metadata',
    controls: true,
    'aria-label': title,
    onLoadedMetadata: () => setStatus('ready'),
    onError: () => setStatus('failed'),
    onPlay: () => {
      if (!showing || document.hidden) (video.current ?? audio.current)?.pause();
      else setAutoplayBlocked(false);
    },
  };

  return (
    <div className="relative flex min-h-0 w-full flex-1 flex-col items-center justify-center overflow-hidden">
      {kind === 'video'
        ? <video {...attributes} ref={video} playsInline hidden={status === 'failed'} className="absolute inset-0 size-full bg-black object-contain" />
        : <audio {...attributes} ref={audio} hidden={status === 'failed'} className="w-full max-w-sm" />}
      {status === 'failed' ? (
        <EmptyState icon={<IconFile />} title={t`无法预览此文件`}>
          <div className="flex flex-wrap justify-center gap-2">
            <Button variant="secondary" onClick={onDownload}><IconDownload /><Trans>下载</Trans></Button>
            <Button variant="quiet" onClick={retry}><IconRefreshCw /><Trans>重试</Trans></Button>
          </div>
        </EmptyState>
      ) : autoplayBlocked ? (
        <div className="pointer-events-none absolute inset-0 grid place-items-center">
          <Button className="pointer-events-auto" onClick={() => { if (video.current) play(video.current); }}>
            <IconPlay /><Trans>播放</Trans>
          </Button>
        </div>
      ) : status === 'loading' && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center"><Spinner className={kind === 'video' ? 'text-white' : undefined} /></div>
      )}
    </div>
  );
}
