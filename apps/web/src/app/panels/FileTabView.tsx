import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { FilePreview } from '@contracts';
import {
  IconArrowDownToLine,
  IconArrowLeft,
  IconBinary,
  IconDownload,
  IconEye,
  IconExternalLink,
  IconFile,
  IconFileCode2,
  IconImage,
  IconMessageSquareText,
  IconPencilLine,
  IconPlus,
  IconRefreshCw,
  IconSend,
} from '@/components/icons';
import { Button } from '@/components/ui/button';
import { ContentPreview } from '@/components/ContentPreview';
import { MediaPreview, mediaPreviewKind } from '@/components/MediaPreview';
import { PdfPreview } from '@/components/PdfPreview';
import { EmptyState, Input, Segmented, Spinner } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { OfflineActionTip } from '@/components/ui/server-state';
import { Tip } from '@/components/ui/tooltip';
import { api, HttpError, projectImageUrl, type ProjectRecord, type PromptContextReference } from '@/lib/api';
import { isAssistantProject } from '@/lib/project-family';
import { downloadProjectFile, fileReadFailure, openProjectFile, projectFileUrl } from '@/lib/files';
import { isPluginDiagramFile, usePreviewTheme } from '@/lib/content-preview';
import { useServerDiagrams } from '@/lib/diagram-catalog';
import { cn, errorMessage, formatBytes } from '@/lib/utils';
import { shortcutLabel } from '@/lib/platform';
import { ImageViewer, loadedImageSize, rememberImageSize } from '../session/ImageViewer';
import { markFileNotPreviewable } from '../session/usePreviewableFile';
import { ZoomPanImage } from '../session/ZoomPanImage';
import { useLists } from '../state/stores';
import { useServerAvailability } from '../state/serverAvailability';
import type { DiffScope, FileTabMode } from '../workspace/types';
import type { CodeTarget } from './CodeView';
import { FileHistoryButton } from './FileHistoryDialog';
import { FileDiffView } from './FileDiffDialog';
import { useDraftsGuard } from './fileDrafts';
import { useFileEditing } from './useFileEditing';
import { HexView, TailView } from './ByteViews';
import { HtmlPagePreview } from './HtmlPagePreview';

const CodeView = lazy(() => import('./CodeView').then((module) => ({ default: module.CodeView })));
const previewFallback = <div className="flex flex-1 justify-center py-10"><Spinner /></div>;

const isHtmlPath = (path: string) => /\.html?$/i.test(path);
const MAX_PAGE_HISTORY = 20;

export interface FileTabViewProps {
  project: ProjectRecord;
  path: string;
  view: FileTabMode;
  onViewChange: (view: FileTabMode) => void;
  diffScope?: DiffScope;
  onDiffScopeChange?: (scope: DiffScope) => void;
  /** Session owning the net snapshot diff when opened from session outputs or while a session is active. */
  sessionId?: string;
  preferSession?: boolean;
  outsideProject?: boolean;
  line?: number;
  column?: number;
  lineRequest?: number;
  active?: boolean;
  /** When false, the pane is off-screen but may stay mounted; disk watch still runs while visible. */
  visible?: boolean;
  claimAutoplay?: () => boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onReference?: (reference: PromptContextReference) => void;
  onOpenPath?: (path: string, line?: number) => void;
  onSendComment?: (sessionId: string, comment: string) => void;
  onError: (message: string) => void;
}

/**
 * Standalone file tab for workspace panes: loads a project file, shares drafts with Studio
 * and the files panel, and supports preview/editing with conflict merge and in-place code/diff views.
 */
export function FileTabView({
  project,
  path,
  view,
  onViewChange,
  diffScope,
  onDiffScopeChange,
  sessionId,
  preferSession,
  outsideProject,
  line,
  column,
  lineRequest,
  active = true,
  visible = true,
  claimAutoplay,
  onDirtyChange,
  onReference,
  onOpenPath,
  onSendComment,
  onError,
}: FileTabViewProps) {
  const { t } = useLingui();
  const server = useServerAvailability({ objectId: project.id });
  const fileWrites = useLists((state) => state.fileWrites);
  const { diagrams } = useServerDiagrams(project.id);
  const previewTheme = usePreviewTheme(diagrams?.revision);
  const [preview, setPreview] = useState<FilePreview>();
  const [previewFailure, setPreviewFailure] = useState<ReturnType<typeof fileReadFailure>>();
  const [rendered, setRendered] = useState(!line);
  const [siteEntry, setSiteEntry] = useState<string>();
  const [pageHistory, setPageHistory] = useState<string[]>([]);
  const [pageReload, setPageReload] = useState(0);
  const [viewAs, setViewAs] = useState<'hex' | 'tail'>();
  const [refreshToken, setRefreshToken] = useState(0);
  const [imageLoadError, setImageLoadError] = useState(false);
  const [openImageKey, setOpenImageKey] = useState<string>();
  const previewImageThumb = useRef<HTMLImageElement>(null);
  const previewRequest = useRef(0);
  // The tab's loaded file. Following a link inside its HTML preview changes only `preview`.
  const [source, setSource] = useState<{ key: string; resolvedPath?: string }>();
  const [commentOpen, setCommentOpen] = useState(false);
  const [commentText, setCommentText] = useState('');

  useDraftsGuard();

  const edit = useFileEditing({
    projectId: project.id,
    preview,
    writable: fileWrites && !isAssistantProject(project),
    watching: visible && Boolean(preview) && !preview?.binary,
    onPreview: (next) => setPreview((current) => (current?.path === next.path ? next : current)),
  });

  useEffect(() => {
    onDirtyChange?.(edit.dirty);
  }, [edit.dirty, onDirtyChange]);

  const codeStateKey = preview ? `workspace:${project.id}:${preview.path}` : undefined;

  const previewPath = preview?.path ?? path;
  const parentDir = previewPath.includes('/') ? previewPath.replace(/\/[^/]+$/, '') : '';
  const sourceKey = `${project.id}\0${path}`;
  const currentSource = source?.key === sourceKey ? source : undefined;
  const imageKey = currentSource && preview?.image && visible && view === 'code' && !viewAs && !imageLoadError
    ? `${sourceKey}\0${preview.path}\0${preview.hash}`
    : undefined;
  // The portal belongs to the visible file version, even when React reuses this tab.
  if (openImageKey !== undefined && openImageKey !== imageKey) setOpenImageKey(undefined);
  const jump: CodeTarget | undefined = line && currentSource?.resolvedPath && currentSource.resolvedPath === preview?.path
    ? { line, column, token: lineRequest ?? 0 }
    : undefined;
  const latest = useRef({ line, source: currentSource, siteEntry, preview });
  latest.current = { line, source: currentSource, siteEntry, preview };

  useEffect(() => {
    previewRequest.current += 1;
    const request = previewRequest.current;
    latest.current.source = undefined;
    setSource(undefined);
    setPreview(undefined);
    setPreviewFailure(undefined);
    setImageLoadError(false);
    setViewAs(undefined);
    setRendered(!latest.current.line);
    setSiteEntry(undefined);
    setPageHistory([]);
    void (async () => {
      try {
        const result = await api.preview(project.id, path);
        if (request !== previewRequest.current) return;
        setSource({ key: sourceKey, resolvedPath: result.path });
        setPreview(result);
      } catch (error) {
        if (request !== previewRequest.current) return;
        setSource({ key: sourceKey });
        if (error instanceof HttpError && error.code === 'FILE_TOO_LARGE' && error.params?.size) {
          setPreview({ path, content: '', hash: '', size: Number(error.params.size), binary: false, truncated: true });
          setViewAs('tail');
          return;
        }
        if (error instanceof HttpError && (error.code === 'FILE_NOT_FOUND' || error.code === 'PATH_OUTSIDE_PROJECT' || error.code === 'PATH_DENIED')) {
          markFileNotPreviewable(project.id, path);
        }
        setPreviewFailure(fileReadFailure(error, 'file', path));
      }
    })();
    return () => { previewRequest.current += 1; };
  }, [project.id, path, sourceKey, refreshToken]);

  useEffect(() => {
    if (!line) return;
    setRendered(false);
    const { source, preview, siteEntry } = latest.current;
    if (!source) return;
    if (!source.resolvedPath) {
      if (!preview) setRefreshToken((value) => value + 1);
      return;
    }
    // The link targets the tab's file, even after following a link inside its HTML preview.
    if (siteEntry) {
      previewRequest.current += 1;
      setSiteEntry(undefined);
      setPageHistory([]);
      if (preview?.path !== source.resolvedPath) setRefreshToken((value) => value + 1);
    }
    setViewAs(undefined);
  }, [sourceKey, line, column, lineRequest]);

  const renderable = Boolean(preview && (preview.render || isHtmlPath(preview.path) || isPluginDiagramFile(preview.path, diagrams)));
  const showingRendered = renderable && rendered && !preview?.image && !edit.editing;
  const mediaKind = preview?.render?.kind === 'media' ? mediaPreviewKind(preview.path) : undefined;
  const showingHtml = showingRendered && Boolean(preview && isHtmlPath(preview.path));
  const fileName = previewPath.split('/').at(-1) ?? previewPath;
  const reference = onReference ?? (() => {});

  const followPage = async (page: string) => {
    const current = preview?.path ?? path;
    const site = siteEntry ?? current;
    setSiteEntry(site);
    setPageHistory((previous) => (
      previous.at(-1) === page
        ? previous.slice(0, -1)
        : current !== page
          ? [...previous, current].slice(-MAX_PAGE_HISTORY)
          : previous
    ));
    const request = ++previewRequest.current;
    try {
      const result = await api.preview(project.id, page);
      if (request === previewRequest.current) setPreview(result);
    } catch {
      // The frame already shows the navigated page; keep the last loaded metadata.
    }
  };

  const goBackPage = async () => {
    const previous = pageHistory.at(-1);
    if (!previous) return;
    const request = ++previewRequest.current;
    try {
      const result = await api.preview(project.id, previous);
      if (request === previewRequest.current) {
        setPageHistory((stack) => stack.slice(0, -1));
        setPreview(result);
      }
    } catch (error) {
      if (request === previewRequest.current) onError(errorMessage(error, t`无法打开文件`));
    }
  };

  const sendComment = () => {
    const text = commentText.trim();
    if (!text || !sessionId) return;
    onSendComment?.(sessionId, `${previewPath}: ${text}`);
    setCommentText('');
    setCommentOpen(false);
  };

  const codeBody = !preview ? previewFailure ? (
    <EmptyState title={previewFailure.title} description={previewFailure.description}>
      {previewFailure.retry && <Button variant="secondary" onClick={() => setRefreshToken((value) => value + 1)}><IconRefreshCw /><Trans>重试</Trans></Button>}
    </EmptyState>
  ) : (
    <div className="flex justify-center py-10"><Spinner /></div>
  ) : viewAs === 'hex' ? (
    <HexView key={preview.path} url={projectFileUrl(project.id, preview.path)} size={preview.size} />
  ) : viewAs === 'tail' ? (
    <TailView
      key={preview.path}
      url={projectFileUrl(project.id, preview.path)}
      preview={preview}
      active={visible}
      render={(tail) => (
        <Suspense fallback={previewFallback}>
          <CodeView preview={tail} stateKey={codeStateKey} onReference={reference} />
        </Suspense>
      )}
    />
  ) : preview.image ? imageLoadError ? (
    <EmptyState icon={<IconImage />} title={t`图片无法加载`} description={t`文件可能已更改，或超过图片预览大小上限。`} />
  ) : (() => {
    const imageSrc = projectImageUrl(project.id, preview.path, preview.hash);
    const imageName = preview.path.split('/').at(-1) ?? preview.path;
    const known = loadedImageSize(imageSrc);
    return (
      <>
        <ZoomPanImage
          src={imageSrc}
          alt={imageName}
          className="min-h-0 flex-1 bg-subtle/30"
          imgRef={previewImageThumb}
          initialSize={known ? { w: known.width, h: known.height } : undefined}
          onImageLoad={(size) => rememberImageSize(imageSrc, size.w, size.h)}
          onImageClick={() => setOpenImageKey(imageKey)}
          onError={() => setImageLoadError(true)}
        />
        <ImageViewer
          src={imageSrc}
          name={imageName}
          open={openImageKey !== undefined && openImageKey === imageKey}
          onOpenChange={(open) => setOpenImageKey(open ? imageKey : undefined)}
          thumb={() => previewImageThumb.current}
        />
      </>
    );
  })() : showingRendered && mediaKind ? (
    currentSource && (
      <MediaPreview
        key={`${project.id}:${preview.path}:${preview.hash}`}
        title={fileName}
        url={projectFileUrl(project.id, preview.path)}
        kind={mediaKind}
        visible={visible}
        claimAutoplay={claimAutoplay}
        onDownload={() => downloadProjectFile(project.id, preview.path)}
      />
    )
  ) : showingRendered && preview.render?.kind === 'pdf' ? (
    visible && (
      <PdfPreview
        key={`${project.id}:${preview.path}:${preview.hash}`}
        title={fileName}
        url={projectFileUrl(project.id, preview.path)}
        size={preview.size}
        onDownload={() => downloadProjectFile(project.id, preview.path)}
      />
    )
  ) : showingRendered ? (
    isHtmlPath(preview.path) ? (
      <HtmlPagePreview
        key={siteEntry ?? preview.path}
        projectId={project.id}
        site={siteEntry ?? preview.path}
        path={preview.path}
        version={preview.hash}
        reload={pageReload}
        title={fileName || t`HTML 预览`}
        onNavigate={(page) => void followPage(page)}
      />
    ) : (
      <ContentPreview
        key={`${preview.path}:${preview.hash ?? ''}`}
        title={fileName}
        url={`${projectFileUrl(project.id, preview.path)}&render=preview&${previewTheme}`}
        onDownload={() => downloadProjectFile(project.id, preview.path)}
      />
    )
  ) : preview.binary ? (
    <EmptyState icon={<IconFile />} title={t`二进制文件`} description={t`${formatBytes(preview.size)} · 无法在这里预览`}>
      <div className="flex flex-wrap justify-center gap-2">
        <Button variant="primary" onClick={() => downloadProjectFile(project.id, preview.path)}><IconDownload /><Trans>下载</Trans></Button>
        <Button variant="secondary" onClick={() => openProjectFile(project.id, preview.path)}><IconExternalLink /><Trans>在新标签页打开</Trans></Button>
        <Button variant="secondary" onClick={() => setViewAs('hex')}><IconBinary /><Trans>以十六进制查看</Trans></Button>
      </div>
    </EmptyState>
  ) : (
    <>
      {edit.editing && edit.conflict && (
        <Notice tone="warning" className="m-2 shrink-0">
          <p><Trans>这个文件在你编辑时被改过</Trans></p>
          <div className="mt-2 flex flex-wrap gap-1">
            <Button size="xs" variant="secondary" aria-pressed={edit.comparing} onClick={() => edit.setComparing((value) => !value)}>
              {edit.comparing ? <Trans>收起比较</Trans> : <Trans>比较</Trans>}
            </Button>
            <Button size="xs" variant="ghost" onClick={() => void edit.takeDisk()}><Trans>用磁盘上的版本</Trans></Button>
          </div>
        </Notice>
      )}
      <Suspense fallback={previewFallback}>
        <CodeView
          preview={preview}
          stateKey={codeStateKey}
          text={edit.text}
          editing={edit.editing}
          original={edit.original}
          target={jump}
          onReference={reference}
          onChange={edit.change}
          onSave={() => {
            if (server.offline) {
              onError(server.actionDisabledReason);
              return;
            }
            void edit.save();
          }}
          onEscape={edit.escape}
        />
      </Suspense>
      {preview.truncated && (
        <div className="flex shrink-0 items-center gap-2 edge-t px-4 py-1.5 text-xs text-fg-3">
          <span className="min-w-0 flex-1"><Trans>文件过大，仅显示前一部分</Trans></span>
          <Button size="xs" variant="ghost" onClick={() => setViewAs('tail')}><IconArrowDownToLine /><Trans>查看末尾</Trans></Button>
        </div>
      )}
    </>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-10 shrink-0 items-center gap-2 edge-b px-3">
        <Segmented<FileTabMode>
          size="xs"
          value={view}
          onChange={onViewChange}
          ariaLabel={t`文件视图`}
          options={[
            { value: 'code', label: t`源码` },
            { value: 'diff', label: t`Diff` },
          ]}
        />
        {view === 'code' && pageHistory.length > 0 && !edit.editing && (
          <Tip label={t`返回`}>
            <Button size="icon-xs" variant="quiet" aria-label={t`返回`} onClick={() => void goBackPage()}>
              <IconArrowLeft />
            </Button>
          </Tip>
        )}
        {(previewPath !== path || parentDir) && (
          <Tip label={previewPath}>
            <span className="hidden min-w-0 max-w-48 truncate font-mono text-2xs text-fg-4 sm:inline [direction:rtl]">
              <bdi>{previewPath !== path ? previewPath : `${parentDir}/`}</bdi>
            </span>
          </Tip>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {visible && active && !outsideProject && !edit.editing && currentSource && <FileHistoryButton
            key={sourceKey + previewPath} project={project} path={view === 'diff' ? path : previewPath} disabled={server.offline}
            onChanged={() => setRefreshToken(value => value + 1)} />}
          {view === 'code' ? (
            <>
              {edit.dirty && <span className="size-2 shrink-0 rounded-full bg-fg-3" aria-hidden />}
              {edit.editing && edit.dirty && (
                <OfflineActionTip offline={server.offline} reason={server.actionDisabledReason}>
                  <Tip label={edit.conflict ? t`覆盖保存` : t`保存`} {...(edit.conflict ? {} : { kbd: shortcutLabel('S') })} disabled={server.offline}>
                    <Button size="xs" variant="primary" disabled={server.offline} busy={edit.saving} onClick={() => void edit.save(edit.conflict)}>
                      {edit.conflict ? <Trans>覆盖保存</Trans> : <Trans>保存</Trans>}
                    </Button>
                  </Tip>
                </OfflineActionTip>
              )}
              {edit.editable && viewAs === undefined && (
                <Tip label={edit.editing ? t`结束编辑` : t`编辑`}>
                  <Button
                    size="icon-xs"
                    variant="quiet"
                    className={cn(edit.editing && 'bg-active text-fg')}
                    aria-label={edit.editing ? t`结束编辑` : t`编辑`}
                    aria-pressed={edit.editing}
                    onClick={() => { if (edit.editing) void edit.stop(); else { setRendered(false); edit.start(); } }}
                  >
                    <IconPencilLine />
                  </Button>
                </Tip>
              )}
              {showingHtml && preview && (
                <>
                  <Tip label={t`刷新`}>
                    <Button
                      size="icon-xs"
                      variant="quiet"
                      aria-label={t`刷新`}
                      onClick={() => setPageReload((value) => value + 1)}
                    >
                      <IconRefreshCw />
                    </Button>
                  </Tip>
                  <Tip label={t`在新标签页打开`}>
                    <Button
                      size="icon-xs"
                      variant="quiet"
                      aria-label={t`在新标签页打开`}
                      onClick={() => openProjectFile(project.id, preview.path)}
                    >
                      <IconExternalLink />
                    </Button>
                  </Tip>
                </>
              )}
              {renderable && preview && !preview.image && !preview.binary && !edit.editing && (
                <Tip label={rendered ? t`显示源码` : t({ message: '渲染预览', context: 'panels-render-preview-toggle' })}>
                  <Button
                    size="icon-xs"
                    variant="quiet"
                    aria-label={rendered ? t`显示源码` : t({ message: '渲染预览', context: 'panels-render-preview-toggle' })}
                    aria-pressed={rendered}
                    onClick={() => setRendered((value) => !value)}
                  >
                    {rendered ? <IconFileCode2 /> : <IconEye />}
                  </Button>
                </Tip>
              )}
              {onReference && (
                <Tip label={t`引用整个文件`}>
                  <Button size="icon-xs" variant="quiet" aria-label={t`引用整个文件`} onClick={() => onReference({ path: previewPath })}>
                    <IconPlus />
                  </Button>
                </Tip>
              )}
            </>
          ) : (
            <>
              {onReference && (
                <Tip label={t`引用整个文件`}>
                  <Button size="icon-xs" variant="quiet" aria-label={t`引用整个文件`} onClick={() => onReference({ path: previewPath })}>
                    <IconPlus />
                  </Button>
                </Tip>
              )}
              {onSendComment && sessionId && (
                <Tip label={t`批注并发给会话`}>
                  <Button
                    size="icon-xs"
                    variant="quiet"
                    className={cn(commentOpen && 'bg-active text-fg')}
                    aria-label={t`批注并发给会话`}
                    aria-pressed={commentOpen}
                    onClick={() => setCommentOpen((value) => !value)}
                  >
                    <IconMessageSquareText />
                  </Button>
                </Tip>
              )}
            </>
          )}
        </div>
      </div>

      {view === 'diff' && commentOpen && onSendComment && sessionId && (
        <div className="flex shrink-0 items-center gap-2 edge-b px-3 py-1.5">
          <Input
            value={commentText}
            onChange={(event) => setCommentText(event.target.value)}
            placeholder={t({ message: '批注', context: 'diff-review-comment' })}
            className="min-w-0 flex-1"
            onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); sendComment(); } }}
          />
          <Button size="xs" variant="primary" disabled={!commentText.trim()} onClick={sendComment} aria-label={t`发送`}>
            <IconSend />
          </Button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {view === 'code' ? codeBody : (
          <FileDiffView key={refreshToken}
            mode="pinned"
            embeddedInFileTab
            projectId={project.id}
            path={path}
            sessionId={sessionId}
            preferSession={preferSession}
            outsideProject={outsideProject}
            scope={diffScope}
            onScopeChange={onDiffScopeChange}
            onOpenFile={() => onViewChange('code')}
          />
        )}
      </div>
    </div>
  );
}
