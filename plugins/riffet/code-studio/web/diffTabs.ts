/**
 * A diff shown as an editor tab, as the IDE opens one: the file on disk against HEAD (`local`), or what one
 * commit changed in it. Kept among the tabs as a key no file path can be (it starts with a control
 * character), so the tab list, the preview tab and closing work as they do for files.
 */
export type DiffTab = { kind: 'local'; path: string } | { kind: 'commit'; hash: string; path: string; from?: string };

const PREFIX = '\u0001diff:';

export function diffKey(tab: DiffTab): string {
  return PREFIX + JSON.stringify(tab.kind === 'local' ? ['local', tab.path] : ['commit', tab.path, tab.hash, tab.from ?? '']);
}

export function parseDiff(key: string | undefined): DiffTab | undefined {
  if (!key?.startsWith(PREFIX)) return undefined;
  try {
    const [kind, path, hash, from] = JSON.parse(key.slice(PREFIX.length)) as string[];
    if (typeof path !== 'string') return undefined;
    if (kind === 'local') return { kind, path };
    if (kind === 'commit' && hash) return { kind, path, hash, ...(from ? { from } : {}) };
  } catch { /* Not one of ours. */ }
  return undefined;
}

export const isDiffKey = (key: string) => key.startsWith(PREFIX);
/** The file a tab shows: its path, or for a diff the file compared. */
export const tabFile = (key: string) => parseDiff(key)?.path ?? key;
