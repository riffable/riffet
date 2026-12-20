import type {
  ChangeRequestReviewDecision,
  ChangeRequestState,
  CheckState,
  LocalizedText,
} from '@contracts';
import { relativeTime } from '@/lib/utils';

export type StatusDotTone = 'success' | 'warning' | 'danger' | 'accent' | 'idle';
export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

export function checkTone(state: CheckState | 'none' | undefined): StatusDotTone {
  switch (state) {
    case 'success': return 'success';
    case 'failure': return 'danger';
    case 'pending': return 'warning';
    default: return 'idle';
  }
}

export function reviewTone(decision: ChangeRequestReviewDecision | undefined): BadgeTone {
  switch (decision) {
    case 'approved': return 'success';
    case 'changes_requested': return 'danger';
    case 'pending': return 'warning';
    default: return 'neutral';
  }
}

export function crStateTone(state: ChangeRequestState | undefined): BadgeTone {
  switch (state) {
    case 'merged': return 'accent';
    case 'closed': return 'danger';
    default: return 'success';
  }
}

export function extraItemTone(tone: 'ok' | 'warning' | 'danger' | 'neutral' | undefined): BadgeTone {
  switch (tone) {
    case 'ok': return 'success';
    case 'warning': return 'warning';
    case 'danger': return 'danger';
    default: return 'neutral';
  }
}

export function shortBranch(branch: string, maxLen = 28): string {
  if (!branch) return '';
  if (branch.length <= maxLen) return branch;
  const parts = branch.split('/');
  if (parts.length > 2) {
    const compact = `${parts[0]}/…/${parts[parts.length - 1]}`;
    if (compact.length <= maxLen) return compact;
  }
  return `${branch.slice(0, maxLen - 1)}…`;
}

export function shortRepo(repoPath: string): string {
  const parts = repoPath.split('/').filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1]! : repoPath;
}

export function formatShortTime(iso: string | undefined): string {
  return relativeTime(iso);
}

export function resolveTitle(title: LocalizedText | undefined, locale?: string): string {
  if (!title) return '';
  if (locale && title[locale]) return title[locale]!;
  return title['zh-Hans'] ?? title.en ?? Object.values(title)[0] ?? '';
}

export function formatFileSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface PatchLine {
  kind: 'meta' | 'hunk' | 'add' | 'del' | 'context';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export function splitFilePath(path: string): { name: string; dir: string } {
  const clean = path.replace(/^\/+/, '');
  const idx = clean.lastIndexOf('/');
  if (idx < 0) return { name: clean, dir: '' };
  const dir = clean.slice(0, idx);
  const compactDir = dir.length > 34 ? `…/${dir.slice(-32).replace(/^[^/]*\//, '') || dir.slice(-30)}` : dir;
  return { name: clean.slice(idx + 1), dir: compactDir };
}

export function parsePatchLines(patch: string): PatchLine[] {
  let oldNum = 0;
  let newNum = 0;
  let inHunk = false;
  return patch.split('\n').map((line) => {
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldNum = Number(hunk[1]);
      newNum = Number(hunk[2]);
      inHunk = true;
      return { kind: 'hunk', text: line };
    }
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('\\ No newline')) {
      return { kind: 'meta', text: line };
    }
    if (line.startsWith('+')) {
      const current = inHunk ? newNum++ : undefined;
      return { kind: 'add', text: line.slice(1), ...(current !== undefined ? { newLine: current } : {}) };
    }
    if (line.startsWith('-')) {
      const current = inHunk ? oldNum++ : undefined;
      return { kind: 'del', text: line.slice(1), ...(current !== undefined ? { oldLine: current } : {}) };
    }
    const o = inHunk ? oldNum++ : undefined;
    const n = inHunk ? newNum++ : undefined;
    return {
      kind: 'context',
      text: line.startsWith(' ') ? line.slice(1) : line,
      ...(o !== undefined ? { oldLine: o } : {}),
      ...(n !== undefined ? { newLine: n } : {}),
    };
  });
}

export function joinRepoPath(base: string, name: string): string {
  const cleanBase = base.replace(/^\/+|\/+$/g, '');
  const cleanName = name.replace(/^\/+|\/+$/g, '');
  return cleanBase ? `${cleanBase}/${cleanName}` : cleanName;
}

export function safeHttpUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}
