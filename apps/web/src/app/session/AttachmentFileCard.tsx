import type { ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import {
  IconBookOpen,
  IconFile,
  IconFileCode2,
  IconFileText,
  IconFolderArchive,
  IconLayoutGrid,
  IconPictureInPicture,
  IconVolume2,
  IconX,
} from '@/components/icons';
import { Spinner } from '@/components/ui/controls';
import { Tip } from '@/components/ui/tooltip';
import { cn, formatBytes } from '@/lib/utils';

export type FileCardCategory = 'pdf' | 'doc' | 'code' | 'sheet' | 'archive' | 'audio' | 'video' | 'pasted' | 'generic';

const CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift',
  'c', 'cc', 'cpp', 'h', 'hpp', 'cs', 'php', 'sh', 'bash', 'zsh', 'sql', 'json', 'yaml', 'yml',
  'toml', 'xml', 'html', 'css', 'scss', 'less', 'vue', 'svelte', 'gradle', 'dockerfile', 'env',
]);
const DOC_EXTS = new Set(['md', 'mdx', 'txt', 'rtf', 'doc', 'docx', 'pages', 'odt', 'rst', 'log']);
const SHEET_EXTS = new Set(['csv', 'tsv', 'xls', 'xlsx', 'numbers', 'ods']);
const ARCHIVE_EXTS = new Set(['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v']);

export function fileExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/** Classifies a non-image attachment into one of the 8 semantic file categories (plus pasted text). */
export function classifyFileCard(name: string, mimeType?: string): FileCardCategory {
  const ext = fileExtension(name);
  const mime = (mimeType ?? '').toLowerCase().split(';')[0]!.trim();
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (SHEET_EXTS.has(ext) || mime.includes('spreadsheet') || mime === 'text/csv') return 'sheet';
  if (ARCHIVE_EXTS.has(ext) || mime.includes('zip') || mime.includes('tar') || mime.includes('compressed')) return 'archive';
  if (AUDIO_EXTS.has(ext) || mime.startsWith('audio/')) return 'audio';
  if (VIDEO_EXTS.has(ext) || mime.startsWith('video/')) return 'video';
  if (CODE_EXTS.has(ext) || mime === 'application/json' || mime.startsWith('text/javascript')) return 'code';
  if (DOC_EXTS.has(ext) || mime.startsWith('text/') || mime.includes('wordprocessing') || mime.includes('document')) return 'doc';
  return 'generic';
}

/**
 * Middle-truncates a filename while preserving its extension so users can always distinguish
 * `architecture-…-v2.pdf` from `architecture-…-v2.md`.
 */
export function splitFilenameForDisplay(name: string): { stem: string; ext: string } {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1 || base.length - dot > 8) return { stem: base, ext: '' };
  return { stem: base.slice(0, dot), ext: base.slice(dot) };
}

function categoryIcon(category: FileCardCategory): ReactNode {
  switch (category) {
    case 'pdf': return <IconBookOpen className="size-3.5" />;
    case 'doc':
    case 'pasted': return <IconFileText className="size-3.5" />;
    case 'code': return <IconFileCode2 className="size-3.5" />;
    case 'sheet': return <IconLayoutGrid className="size-3.5" />;
    case 'archive': return <IconFolderArchive className="size-3.5" />;
    case 'audio': return <IconVolume2 className="size-3.5" />;
    case 'video': return <IconPictureInPicture className="size-3.5" />;
    case 'generic': return <IconFile className="size-3.5" />;
  }
}

/** Neutral monochrome badge per Riffet style (`docs/design/riffet-style.md` §4): status colour is reserved for actual errors. */
function categoryBadgeClass(error?: boolean): string {
  return error ? 'bg-danger-soft text-danger' : 'bg-muted text-fg-3';
}

export interface AttachmentFileCardProps {
  name: string;
  mimeType?: string;
  category?: FileCardCategory;
  size?: number;
  /** Overrides the default `EXT · SIZE` secondary line (e.g. `文本 · 48 行 · 3.2 KB` or upload progress). */
  subtitle?: ReactNode;
  /** Tooltip label; defaults to `name`. */
  title?: string;
  /** Leading icon state: `'uploading'` renders a Spinner in the badge slot. */
  status?: 'ready' | 'uploading' | 'error';
  disabled?: boolean;
  /** Primary card click (preview, edit pasted text, or retry upload). */
  onOpen?: () => void;
  /** Optional download link rendered when `onOpen` is absent. */
  href?: string;
  download?: string;
  /** When provided (Composer), shows the trailing remove button. */
  onRemove?: () => void;
  removeLabel?: string;
  /** Marks the focusable tile inside ComposerAttachments keyboard traversal. */
  focusTile?: boolean;
  className?: string;
}

/**
 * Shared 44px two-line structured file card for both Composer and UserMessage
 * (`docs/design/user-message-and-composer.md` §5.2).
 */
export function AttachmentFileCard({
  name,
  mimeType,
  category: explicitCategory,
  size,
  subtitle,
  title,
  status = 'ready',
  disabled,
  onOpen,
  href,
  download,
  onRemove,
  removeLabel,
  focusTile,
  className,
}: AttachmentFileCardProps) {
  const { t } = useLingui();
  const category = explicitCategory ?? classifyFileCard(name, mimeType);
  const { stem, ext } = splitFilenameForDisplay(name);
  const extBadge = ext ? ext.slice(1).toUpperCase() : '';
  const defaultMeta = [
    extBadge || (category === 'pasted' ? t`文本` : t`文件`),
    size !== undefined ? formatBytes(size) : '',
  ].filter(Boolean).join(' · ');

  const isError = status === 'error';
  const body = (
    <>
      <span
        aria-hidden
        className={cn(
          'grid size-7 shrink-0 place-items-center rounded-small',
          categoryBadgeClass(isError),
        )}
      >
        {status === 'uploading' ? <Spinner className="size-3.5 text-fg-3" /> : categoryIcon(category)}
      </span>
      <span className="flex min-w-0 flex-1 flex-col justify-center leading-tight">
        <span className="flex min-w-0 items-baseline text-xs font-medium text-fg">
          <span className="min-w-0 truncate">{stem}</span>
          {ext && <span className="shrink-0">{ext}</span>}
        </span>
        <span className={cn('truncate text-2xs tabular-nums', isError ? 'text-danger' : 'text-fg-3')}>
          {subtitle ?? defaultMeta}
        </span>
      </span>
    </>
  );

  const shellClass = cn(
    'group/filecard relative inline-flex h-11 min-w-[148px] max-w-[min(220px,100%)] items-center gap-2 rounded-container bg-subtle px-2.5 text-left transition-colors',
    (onOpen || href) && !disabled && 'hover:bg-hover',
    isError && 'ring-[0.5px] ring-inset ring-danger/35',
    onRemove && 'pr-8 no-hover:pr-11',
    className,
  );

  const triggerProps = focusTile ? { 'data-attachment-tile': '' as const } : {};

  return (
    <span className={shellClass}>
      <Tip label={title ?? name}>
        {onOpen ? (
          <button
            type="button"
            {...triggerProps}
            disabled={disabled}
            onClick={onOpen}
            aria-label={isError ? t`重试上传 ${name}` : t`预览：${name}`}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-small text-left outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50"
          >
            {body}
          </button>
        ) : href ? (
          <a
            href={href}
            download={download ?? name}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-small text-left outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            {body}
          </a>
        ) : (
          <span className="flex min-w-0 flex-1 items-center gap-2">{body}</span>
        )}
      </Tip>
      {onRemove && (
        <button
          type="button"
          {...triggerProps}
          aria-label={removeLabel ?? t`移除 ${name}`}
          disabled={disabled}
          onClick={onRemove}
          className="absolute right-1 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-small text-fg-4 transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus disabled:pointer-events-none disabled:opacity-50 no-hover:right-0 no-hover:size-11"
        >
          <IconX className="size-3.5" />
        </button>
      )}
    </span>
  );
}
