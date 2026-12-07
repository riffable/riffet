import type { DiagramAvailability } from '@contracts';
import { useMemo } from 'react';
import { useTheme } from './theme';

/** Shared documents receive palette values, never access to the workbench's DOM or storage. */
export function usePreviewTheme(diagramRevision?: string): string {
  const { resolved, themeId, revision } = useTheme();
  return useMemo(() => {
    const params = new URLSearchParams({ scheme: resolved });
    if (diagramRevision) params.set('v', diagramRevision);
    const styles = getComputedStyle(document.documentElement);
    for (const [name, token] of [['color', '--fg'], ['background', '--bg'], ['line', '--line-strong'], ['accent', '--accent']]) {
      params.set(name!, styles.getPropertyValue(token!).trim());
    }
    return params.toString();
  }, [resolved, themeId, revision, diagramRevision]);
}

export const isPdfFile = (name: string, mimeType?: string): boolean =>
  /\.pdf$/i.test(name) || /^application\/pdf(?:;|$)/i.test(mimeType ?? '');

export function isPluginDiagramFile(name: string, diagrams?: DiagramAvailability): boolean {
  const filename = name.toLowerCase();
  return Boolean(diagrams?.fileSuffixes?.some(suffix => filename.endsWith(suffix))
    || diagrams?.extensions?.some(extension => filename.endsWith(`.${extension}`)));
}

/** The server remains authoritative about which file bytes can be rendered. */
export function mayPreviewFile(name: string, mimeType?: string, diagrams?: DiagramAvailability): boolean {
  if (isPluginDiagramFile(name, diagrams)) return true;
  if (/\.(?:docx?|docm|dotx|odt|ott|rtf|xlsx?|xlsm|xlsb|xltx?|xltm|ods|ots|numbers|pages|pptx?|pptm|ppsx?|potx?|odp|otp|odg|otg|key|epub|glb|gltf|obj|stl|ply|tiff?|heic|heif)$/i.test(name)) return false;
  return /\.(?:md|markdown|mdown|mkd|mdx|mdc|html?|xhtml|svg|ico|csv|tsv|json|jsonl|ndjson|ya?ml|xml|toml|ipynb|mmd|mermaid|mp3|m4a|aac|ogg|oga|opus|wav|flac|mp4|webm|mov|m4v|ogv|zip|jar|war|apk|ipa|tar|tgz|gz|gzip|sqlite3?|db3?|ttf|otf|woff2?)$/i.test(name)
    || /^(?:audio\/|video\/|application\/(?:json|xml)|text\/)/i.test(mimeType ?? '');
}
