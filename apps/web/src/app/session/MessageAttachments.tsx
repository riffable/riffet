import { memo, useContext, useEffect, useState } from 'react';
import { FILE_BUDGET } from '@contracts';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconDownload, IconImage, IconPaperclip } from '@/components/icons';
import { Spinner } from '@/components/ui/controls';
import { ContentPreview } from '@/components/ContentPreview';
import { MediaPreview, mediaPreviewKind } from '@/components/MediaPreview';
import { PdfPreview } from '@/components/PdfPreview';
import { startDownload } from '@/lib/files';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Tip } from '@/components/ui/tooltip';
import { isPdfFile, mayPreviewFile, usePreviewTheme } from '@/lib/content-preview';
import { useServerDiagrams } from '@/lib/diagram-catalog';
import { api, attachmentPath, imageDisplayUrl, imageOriginalUrl } from '@/lib/api';
import { MessageCommandsContext } from './messageCommands';
import { boundedCache } from '@/lib/bounded-cache';
import { cn, pixelEdge } from '@/lib/utils';
import { AttachmentFileCard } from './AttachmentFileCard';
import { ImageViewer, loadedImageSize, rememberImageSize } from './ImageViewer';
import { ASSEMBLY_MS, useLingering } from './sessionLayout';
import { useImageSource } from './imageSource';
import type { UserAttachment } from './model';
import { useTranscriptResources, type TranscriptResources } from './transcriptResources';
import { PrintImage, PrintRenderingContext } from './printRendering';
import { registerBounded } from '@/lib/cache-registry';

/** Uniform square tile sizes per gallery tier (`docs/design/user-message-and-composer.md` §5.1). */
const TILE_MEDIUM = 96;
const TILE_GRID = 80;
const TILE = 72;
/** Maximum image tiles shown inline before folding overflow into a `+N` overlay on the 6th tile. */
const MAX_VISIBLE_IMAGES = 6;
/** Maximum non-image file cards shown inline before folding overflow behind a toggle button. */
const MAX_VISIBLE_FILES = 4;
/** Long edge of a lone image, clamped like DeepSeek Chat: extreme ratios are cropped, never squeezed. */
const SINGLE_LONG_EDGE = 240;
/** Aspect ratios outside this band are cropped (`object-fit: cover`) to keep a usable box. */
const MIN_RATIO = 0.25;
const MAX_RATIO = 4;
/**
 * Box shown while an image's pixel size is still unknown. Legacy attachments uploaded before sizes
 * were recorded land here; it keeps the slot occupied so the message cannot collapse to 0×0 and
 * jump once the bytes arrive.
 */
const UNKNOWN_BOX = { width: SINGLE_LONG_EDGE, height: SINGLE_LONG_EDGE, objectPosition: 'center' };

/** A usable pixel size from an untrusted payload, or undefined when either edge is unusable. */
function declaredSize(value: { width?: unknown; height?: unknown }): { width: number; height: number } | undefined {
  const width = pixelEdge(value.width);
  const height = pixelEdge(value.height);
  return width === undefined || height === undefined ? undefined : { width, height };
}

/**
 * `attachmentMetadata` answers by attachment id, kept for the session: a message the transcript
 * window mounts again starts from the size and MIME type already fetched, so its thumbnail does not
 * pass through the unknown-size box a second time.
 */
const metadataCache = boundedCache<string, UserAttachment>({ limit: 500 });
registerBounded('attachment-metadata', metadataCache, 500);

const attachmentChip = 'inline-flex min-h-7 min-w-0 max-w-[min(14rem,100%)] items-center gap-1 rounded-control border border-line bg-subtle px-2 text-xs text-fg-2 no-hover:min-h-11';

export type ImageGalleryVariant = 'single' | 'medium' | 'grid' | 'tile';

export interface ImageBox { width: number; height: number; objectPosition: string; }

/** One image's thumbnail box: `single` honours natural ratio; multi-image tiers crop to crisp squares. */
export function imageBox(variant: ImageGalleryVariant, size?: { width: number; height: number }): ImageBox {
  if (variant === 'medium') return { width: TILE_MEDIUM, height: TILE_MEDIUM, objectPosition: 'center' };
  if (variant === 'grid') return { width: TILE_GRID, height: TILE_GRID, objectPosition: 'center' };
  if (variant === 'tile') return { width: TILE, height: TILE, objectPosition: 'center' };
  // `pixelEdge` also rejects NaN/Infinity, which would otherwise round to NaN and collapse the box
  // this function exists to keep stable.
  const width = pixelEdge(size?.width);
  const height = pixelEdge(size?.height);
  if (width === undefined || height === undefined) return { ...UNKNOWN_BOX };
  size = { width, height };
  const natural = size.width / size.height;
  const ratio = Math.min(MAX_RATIO, Math.max(MIN_RATIO, natural));
  const box = ratio >= 1
    ? { width: SINGLE_LONG_EDGE, height: SINGLE_LONG_EDGE / ratio }
    : { width: SINGLE_LONG_EDGE * ratio, height: SINGLE_LONG_EDGE };
  // Never upscale past the original pixels; a small screenshot stays small and crisp.
  const scale = Math.min(1, size.width / box.width, size.height / box.height);
  return {
    width: Math.max(1, Math.round(box.width * scale)),
    height: Math.max(1, Math.round(box.height * scale)),
    // A very tall image keeps its top, a very wide one its left: that is where the content starts.
    objectPosition: natural < MIN_RATIO ? 'center top' : natural > MAX_RATIO ? 'left center' : 'center',
  };
}

function isImageCandidate(attachment: UserAttachment, frozen?: TranscriptResources['resources']): boolean {
  const type = (attachment.id ? frozen?.[attachment.id]?.mimeType : undefined) ?? attachment.mimeType;
  if (type) return type.toLowerCase().startsWith('image/');
  return attachment.type !== 'file';
}

/**
 * Decided only from what the message carries before any fetch (its receipt, or a frozen transcript's
 * resources), so an id-only receipt resolving later cannot flip the gallery between tiers.
 */
export function messageImageVariant(attachments: readonly UserAttachment[], frozen?: TranscriptResources['resources']): 'single' | 'medium' | 'grid' {
  const images = attachments.filter(attachment => isImageCandidate(attachment, frozen)).length;
  if (images <= 1) return 'single';
  return images <= 3 ? 'medium' : 'grid';
}

function MessageAttachment({ attachment, variant, overflowCount, onExpandOverflow }: { attachment: UserAttachment; variant: ImageGalleryVariant; overflowCount?: number; onExpandOverflow?: () => void }) {
  const { t } = useLingui();
  const printing = useContext(PrintRenderingContext);
  const [previewOpen, setPreviewOpen] = useState(false);
  // The conversation the attachment was sent in, which finds the server it is on (docs/guide/multi-server.md §3.2).
  const ownerId = useContext(MessageCommandsContext)?.sessionId;
  const { diagrams } = useServerDiagrams(ownerId);
  const previewTheme = usePreviewTheme(diagrams?.revision);
  const resources = useTranscriptResources();
  const imageSource = useImageSource();
  const frozen = attachment.id ? resources?.resources[attachment.id] : undefined;
  const remembered = attachment.id && !resources ? metadataCache.get(attachment.id) : undefined;
  const [metadata, setMetadata] = useState<UserAttachment>(frozen ? { ...attachment, ...frozen } : remembered ?? attachment);
  const [size, setSize] = useState<{ width: number; height: number } | undefined>(declaredSize(frozen ?? remembered ?? attachment));
  const [unavailable, setUnavailable] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  // Set once the bytes arrive into a guessed box (a size this URL showed before, or none), so it eases to the image's own.
  const [easing, setEasing] = useState(false);
  const [retry, setRetry] = useState(0);
  const assembled = useLingering(true, ASSEMBLY_MS);

  useEffect(() => {
    const known = attachment.id && !resources ? metadataCache.get(attachment.id) : undefined;
    setMetadata(frozen ? { ...attachment, ...frozen } : known ?? attachment);
    setSize(declaredSize(frozen ?? known ?? attachment));
    setUnavailable(Boolean(resources && attachment.id && !frozen));
    setImageFailed(false);
    setLoaded(false);
    setEasing(false);
    if (resources || !attachment.id || known) return;
    // A CLI receipt names the file and its MIME type but never carries the pixel size, and the
    // upload metadata on disk does. Fetching it lets the thumbnail reserve its exact box before the
    // image decodes instead of resizing afterwards. Older id-only receipts need it regardless.
    if (attachment.mimeType && attachment.width && attachment.height) return;
    const controller = new AbortController();
    void api.attachmentMetadata(attachment.id, ownerId, controller.signal).then((value) => {
      if (controller.signal.aborted) return;
      const declared = declaredSize(value);
      const next: UserAttachment = { id: value.id, name: value.name, mimeType: value.mimeType, size: value.size, ...(declared ?? {}) };
      metadataCache.set(attachment.id!, next);
      setMetadata(next);
      if (declared) setSize(declared);
    }).catch(() => {
      // A known attachment is still renderable without its metadata; only an id-only receipt is
      // genuinely unusable, so it alone reports the failure.
      if (!controller.signal.aborted && !attachment.mimeType) setUnavailable(true);
    });
    return () => controller.abort();
  }, [attachment.id, attachment.name, attachment.mimeType, attachment.width, attachment.height, attachment.path, attachment.type, retry, resources, frozen, ownerId]);

  const name = metadata.name === metadata.id ? t`附件` : metadata.name;
  const isImage = metadata.mimeType ? metadata.mimeType.startsWith('image/') : metadata.type === 'image';
  // Uploaded images keep their stable id; a native CLI image path is read through the project route.
  const source = metadata.id
    ? resources ? frozen?.url : attachmentPath(metadata.id, ownerId)
    : isImage && metadata.path ? imageSource(metadata.path) : undefined;
  if (unavailable && resources) return <span className={attachmentChip}><IconPaperclip className="size-3 shrink-0" /><span><Trans>{name} · 附件不可用</Trans></span></span>;
  if (unavailable) return <Tip label={t`重新读取附件`}><button type="button" className={`${attachmentChip} hover:bg-hover`} aria-label={t`重新读取附件`} onClick={() => setRetry(value => value + 1)}><IconPaperclip className="size-3 shrink-0" /><span><Trans>附件不可用</Trans></span></button></Tip>;

  if (source && isImage) {
    const originalSource = resources ? source : imageOriginalUrl(source);
    if (printing) return <PrintImage key={originalSource} src={originalSource} name={name} />;
    const displaySource = resources ? source : imageDisplayUrl(originalSource);
    // An image that loaded before shows at once in the box it settled in.
    const seen = loadedImageSize(displaySource);
    const box = imageBox(variant, size ?? seen);
    if (imageFailed) {
      // Bytes that did not arrive keep the thumbnail's box, so the message does not shrink to a chip;
      // a retry runs the effect again, which clears the failure and mounts a fresh <img>. The label
      // is the composer's failed tile's, `{0}` and all, so it reads from a member expression.
      return (
        <Tip label={name}>
          <button
            type="button"
            aria-label={t`图片无法加载，重试：${metadata.name}`}
            onClick={() => setRetry(value => value + 1)}
            className="grid shrink-0 place-items-center rounded-container bg-muted text-fg-4 ring-[0.5px] ring-inset ring-line transition-colors hover:text-fg-3"
            style={{ width: box.width, height: box.height }}
          >
            <IconImage className="size-5" />
          </button>
        </Tip>
      );
    }
    const shown = loaded || seen !== undefined;
    // The thumbnail can fill in the display box, but only the attachment metadata describes the original.
    const originalSize = declaredSize(metadata);
    const tileButton = (
      /* design-rules: allow ImageViewer's DialogTrigger needs the button itself as its direct child, which a Tip wrapper would replace */
      <button
        type="button"
        aria-label={overflowCount ? t`展开其余 ${overflowCount} 张图片` : t`预览图片：${name}`}
        title={name}
        onClick={overflowCount && onExpandOverflow ? onExpandOverflow : undefined}
        className={cn('relative grid shrink-0 place-items-center overflow-hidden rounded-container bg-muted transition-opacity hover:opacity-90', easing && 'transition-[width,height,opacity] duration-[var(--duration-base)] ease-out-soft')}
        style={{ width: box.width, height: box.height }}
      >
        <img
          className={cn('size-full object-cover', !shown && 'opacity-0')}
          src={displaySource}
          alt={name}
          loading="lazy"
          decoding="async"
          style={{ objectPosition: box.objectPosition }}
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget;
            rememberImageSize(displaySource, naturalWidth, naturalHeight);
            // Self-heal legacy or wrong metadata, and a remembered size the file no longer has
            // (a native path rewritten in place), but never re-measure a box we already trust.
            if (naturalWidth && naturalHeight && !size) {
              // As the page assembles the thumbnail takes its box at once, with everything else.
              setEasing(assembled);
              setSize((current) => current ?? declaredSize({ width: naturalWidth, height: naturalHeight }));
            }
            setLoaded(true);
          }}
          onError={() => setImageFailed(true)}
        />
        <span aria-hidden className="pointer-events-none absolute inset-0 rounded-container ring-[0.5px] ring-inset ring-line" />
        {!shown && <Spinner className="absolute size-4 text-fg-4" />}
        {overflowCount && overflowCount > 0 && (
          <span className="absolute inset-0 grid place-items-center bg-black/55 text-sm font-medium tabular-nums text-white">
            +{overflowCount}
          </span>
        )}
      </button>
    );
    if (overflowCount && onExpandOverflow) return tileButton;
    return (
      <ImageViewer src={originalSource} name={name} originalSize={originalSize}>
        {/* design-rules: allow ImageViewer's DialogTrigger needs the button itself as its direct child, which a Tip wrapper would replace */}
        {tileButton}
      </ImageViewer>
    );
  }

  const previewUrl = metadata.id && resources ? frozen?.previewUrl : source ? `${source}${source.includes('?') ? '&' : '?'}render=preview&${previewTheme}` : undefined;
  const pdf = isPdfFile(name, metadata.mimeType);
  // Existing share packages serve the original as a generic download and keep its playable
  // copy in the frozen preview page. Only live attachments have a typed, range-readable URL.
  const mediaKind = resources ? undefined : mediaPreviewKind(name, metadata.mimeType);
  const canPreview = metadata.size === undefined || metadata.size <= FILE_BUDGET.inlineAttachmentBytes;
  if (source && (mediaKind || (canPreview && (pdf || (previewUrl && mayPreviewFile(name, metadata.mimeType, diagrams)))))) {
    return (
      <>
        <AttachmentFileCard
          name={name}
          mimeType={metadata.mimeType}
          size={metadata.size}
          onOpen={() => setPreviewOpen(true)}
        />
        <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
          <DialogContent mobileFullscreen size="workspace" className="h-[min(85dvh,900px)] overflow-hidden" aria-describedby={undefined}>
            <DialogHeader className="flex-row items-center gap-2">
              <DialogTitle className="min-w-0 flex-1 truncate text-sm" title={name}>{name}</DialogTitle>
              <Tip label={t`下载`}>
                <Button size="icon-xs" variant="quiet" asChild>
                  <a href={source} download={name} aria-label={t`下载`}><IconDownload /></a>
                </Button>
              </Tip>
            </DialogHeader>
            {pdf
              ? <PdfPreview key={source} title={name} url={source} size={metadata.size} onDownload={() => startDownload(source)} />
              : mediaKind
                ? <MediaPreview key={source} title={name} url={source} kind={mediaKind} onDownload={() => startDownload(source)} />
                : previewUrl && <ContentPreview title={name} url={previewUrl} onDownload={() => startDownload(source)} />}
          </DialogContent>
        </Dialog>
      </>
    );
  }
  return source && metadata.mimeType
    ? <AttachmentFileCard name={name} mimeType={metadata.mimeType} size={metadata.size} href={source} download={name} />
    : <AttachmentFileCard name={name} mimeType={metadata.mimeType} size={metadata.size} />;
}

export const MessageAttachments = memo(function MessageAttachments({ attachments }: { attachments: UserAttachment[] }) {
  const resources = useTranscriptResources();
  const [filesExpanded, setFilesExpanded] = useState(false);
  const [imagesExpanded, setImagesExpanded] = useState(false);
  if (!attachments.length) return null;

  const images = attachments.filter(attachment => isImageCandidate(attachment, resources?.resources));
  const files = attachments.filter(attachment => !isImageCandidate(attachment, resources?.resources));
  const variant = messageImageVariant(attachments, resources?.resources);

  const visibleImages = !imagesExpanded && images.length > MAX_VISIBLE_IMAGES ? images.slice(0, MAX_VISIBLE_IMAGES) : images;
  const hiddenImageCount = !imagesExpanded && images.length > MAX_VISIBLE_IMAGES ? images.length - MAX_VISIBLE_IMAGES : 0;
  const visibleFiles = !filesExpanded && files.length > MAX_VISIBLE_FILES ? files.slice(0, MAX_VISIBLE_FILES) : files;
  const hiddenFileCount = !filesExpanded && files.length > MAX_VISIBLE_FILES ? files.length - MAX_VISIBLE_FILES : 0;

  return (
    <div className="flex w-full max-w-[min(80%,600px)] flex-col items-end gap-2 max-sm:max-w-[84%]">
      {visibleImages.length > 0 && (
        <div
          className={cn(
            'flex flex-wrap justify-end',
            variant === 'grid' ? 'max-w-[248px] gap-1' : 'gap-2',
          )}
        >
          {visibleImages.map((attachment, index) => {
            const isOverflowTile = hiddenImageCount > 0 && index === visibleImages.length - 1;
            return (
              <MessageAttachment
                key={`${attachment.id ?? attachment.name}:${index}`}
                attachment={attachment}
                variant={variant}
                overflowCount={isOverflowTile ? hiddenImageCount : undefined}
                onExpandOverflow={isOverflowTile ? () => setImagesExpanded(true) : undefined}
              />
            );
          })}
        </div>
      )}
      {visibleFiles.length > 0 && (
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          {visibleFiles.map((attachment, index) => (
            <MessageAttachment
              key={`${attachment.id ?? attachment.name}:${index}`}
              attachment={attachment}
              variant={variant}
            />
          ))}
          {hiddenFileCount > 0 && (
            <button
              type="button"
              onClick={() => setFilesExpanded(true)}
              className="inline-flex h-11 items-center rounded-container border border-line bg-subtle px-3 text-xs text-fg-2 transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus"
            >
              <Trans>还有 {hiddenFileCount} 个文件</Trans>
            </button>
          )}
        </div>
      )}
    </div>
  );
});
