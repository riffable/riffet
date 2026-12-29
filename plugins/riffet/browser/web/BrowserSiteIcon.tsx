import { useState } from 'react';
import { Icon } from '@riffet/plugin-web';
import type { BrowserSite } from '../protocol';

/** Extracts a concise site host (preserving non-default port for local dev servers). */
export function hostOf(url: string): string {
  if (!url || url === 'about:blank') return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.host;
    return parsed.protocol.replace(/:$/, '');
  } catch {
    return url;
  }
}

/** Only display icons saved by the hosted browser. Opening the panel never contacts a website. */
export function BrowserSiteIcon({ site, variant }: { site?: BrowserSite; variant?: 'bookmark' | 'tab' }) {
  const [failed, setFailed] = useState<string>();
  const icon = site?.icon;
  const large = variant === 'bookmark';
  if (icon?.startsWith('data:image/png;base64,') && icon !== failed) {
    return <img src={icon} alt="" draggable={false} onError={() => setFailed(icon)}
      className={`shrink-0 object-contain dark:drop-shadow-xs dark:drop-shadow-fg-3 ${large ? 'size-6 @min-[501px]:size-7' : variant === 'tab' ? 'size-4' : 'size-4.5'}`} />;
  }
  if (variant === 'tab' || !site) return <Icon name="globe" className="size-4 text-fg-3" />;
  const host = hostOf(site.url).replace(/^www\./, '');
  return (
    <span aria-hidden className={large
      ? 'text-xl font-medium text-fg-2'
      : 'grid size-4.5 shrink-0 place-items-center rounded-piece bg-active text-2xs font-medium text-fg-2'}>
      {host.charAt(0).toUpperCase()}
    </span>
  );
}
