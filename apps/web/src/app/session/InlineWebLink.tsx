import { Fragment, type ReactNode } from 'react';
import {
  IconBookOpen,
  IconCodebase,
  IconFileText,
  IconFolder,
  IconGitCommitHorizontal,
  IconGitPullRequest,
  IconLayoutGrid,
  IconLink,
  IconPictureInPicture,
} from '@/components/icons';
import { Tip } from '@/components/ui/tooltip';
import { useUrlTitle } from './useUrlTitle';
import { classifyUserLink, splitBreakableUrl, type LinkSourceKind } from './userLinkPresentation';

/** Matches `.md a` (`docs/design/DECISIONS.md` 2026-11-18): accent text with an always-visible subtle underline. */
const INLINE_LINK = 'text-accent underline decoration-line-strong decoration-1 underline-offset-3 [overflow-wrap:anywhere] hover:decoration-accent';
/** Pure inline resolved link matching `.md a`: no permanent chip box, same body size, wraps naturally with prose. */
const RESOLVED_LINK = 'rounded-piece text-accent underline decoration-line-strong decoration-1 underline-offset-3 transition-colors hover:bg-fg/[0.05] hover:decoration-accent';

function linkSourceIcon(kind: LinkSourceKind): ReactNode {
  switch (kind) {
    case 'lark-doc': return <IconFileText aria-hidden className="size-3 shrink-0" />;
    case 'lark-wiki': return <IconBookOpen aria-hidden className="size-3 shrink-0" />;
    case 'lark-sheet':
    case 'lark-base': return <IconLayoutGrid aria-hidden className="size-3 shrink-0" />;
    case 'lark-board':
    case 'lark-slides':
    case 'lark-minutes': return <IconPictureInPicture aria-hidden className="size-3 shrink-0" />;
    case 'lark-drive': return <IconFolder aria-hidden className="size-3 shrink-0" />;
    case 'github-pr': return <IconGitPullRequest aria-hidden className="size-3 shrink-0" />;
    case 'github-commit': return <IconGitCommitHorizontal aria-hidden className="size-3 shrink-0" />;
    case 'github-issue':
    case 'github-repo': return <IconCodebase aria-hidden className="size-3 shrink-0" />;
    case 'linear':
    case 'figma':
    case 'notion':
    case 'web': return <IconLink aria-hidden className="size-3 shrink-0" />;
  }
}

export function renderBreakableText(segments: readonly string[]): ReactNode {
  if (segments.length <= 1) return segments[0] ?? '';
  return segments.map((segment, index) => (
    <Fragment key={index}>
      {segment}
      {index < segments.length - 1 && <wbr />}
    </Fragment>
  ));
}

/**
 * Shared inline bare-link renderer for both user messages and assistant Markdown prose.
 *
 * Strategy A (zero layout shift):
 * - When a resolved title is already cached (from Composer prefetch or SQLite batch hydration),
 *   renders the pure inline document/page title with a leading 12px source icon and subtle underline.
 * - On cold cache miss (or while streaming), renders the original URL with semantic `<wbr>` breaks
 *   and `overflow-wrap: anywhere` — never collapsing to a short 4-char stub that would later grow
 *   and jump the transcript height.
 */
export function InlineWebLink({
  href,
  rawText,
  resolveTitle = true,
}: {
  href: string;
  rawText: string;
  /** Disable title resolution while streaming incomplete tokens or in non-autolink contexts. */
  resolveTitle?: boolean;
}) {
  const presentation = classifyUserLink(href, rawText);
  const shouldResolve = resolveTitle && presentation.mode === 'pill';
  const resolved = useUrlTitle(href, shouldResolve);

  if (resolved?.title) {
    return (
      <Tip label={rawText}>
        <a href={href} target="_blank" rel="noreferrer noopener" className={RESOLVED_LINK}>
          <span aria-hidden className="mr-1 inline-flex align-[-0.14em] text-accent/80">{linkSourceIcon(presentation.kind)}</span>
          <span>{resolved.title}</span>
        </a>
      </Tip>
    );
  }

  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={INLINE_LINK}>
      {renderBreakableText(splitBreakableUrl(rawText))}
    </a>
  );
}
