import { projectImageUrl, sessionImageSnapshotUrl } from '@/lib/api';
import { createContext, useContext } from 'react';

/** Maps an image named by the transcript to its URL. Live tool results can carry a snapshot reference. */
export type ImageSource = (path: string, snapshot?: string) => string | undefined;

export const ImageSourceContext = createContext<ImageSource>(() => undefined);

export const useImageSource = () => useContext(ImageSourceContext);

export function sessionImageSource(projectId: string, sessionId: string): ImageSource {
  return (path, snapshot) => {
    if (snapshot) return sessionImageSnapshotUrl(sessionId, snapshot);
    if (path) return projectImageUrl(projectId, path);
    return undefined;
  };
}

const decode = (value: string) => { try { return decodeURIComponent(value); } catch { return value; } };

/**
 * Markdown image targets that name a local file: absolute or relative paths and `file://` URLs.
 * Remote, data and app URLs stay as written. Markdown percent-encodes destinations (spaces,
 * non-ASCII names), so the path is decoded back to what is on disk.
 */
export function localImagePath(src: string): string | undefined {
  let value = src.trim();
  // Codex prefixes absolute file references (links and images) with sandbox:.
  if (/^sandbox:\//i.test(value)) {
    value = value.slice('sandbox:'.length);
  }
  // servers-rules: allow pure path classification to exclude server URLs from local image resolution
  if (!value || value.startsWith('//') || value.startsWith('/api/') || value.startsWith('#') || value.startsWith('?')) return undefined;
  if (/^file:\/\//i.test(value)) {
    try { return decode(new URL(value).pathname) || undefined; } catch { return undefined; }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return undefined;
  return decode(value);
}
