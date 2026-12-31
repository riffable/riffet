import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { FILE_BUDGET, TEXT_CACHE_BYTES, type FilePreview } from '@contracts';
import type { CodeFileCommandName, CodeFileProps, FileIconProps } from '@riffet/plugin-web';
import { ContentPreview } from '@/components/ContentPreview';
import {
  IconArrowDownToLine,
  IconArrowLeft,
  IconBinary,
  IconColumns2,
  IconDownload,
  IconExternalLink,
  IconEye,
  IconFile,
  IconFileCode2,
  IconImage,
  IconRefreshCw,
} from '@/components/icons';
import { MediaPreview, mediaPreviewKind } from '@/components/MediaPreview';
import { PdfPreview } from '@/components/PdfPreview';
import { Button } from '@/components/ui/button';
import { EmptyState, Segmented, Spinner } from '@/components/ui/controls';
import { Notice } from '@/components/ui/notice';
import { Tip } from '@/components/ui/tooltip';
import { api, HttpError, isFileReference, projectImageUrl } from '@/lib/api';
import { registerCache } from '@/lib/cache-registry';
import { isPluginDiagramFile, usePreviewTheme } from '@/lib/content-preview';
import { useServerDiagrams } from '@/lib/diagram-catalog';
import { downloadProjectFile, openProjectFile, projectFileUrl } from '@/lib/files';
import { errorMessage, formatBytes } from '@/lib/utils';
import { useLists } from '../app/state/stores';
import { isAndroidDrawableXml, isNinePatchImage } from '../app/panels/androidDrawable';
import { HexView, TailView } from '../app/panels/ByteViews';
import { detectIndent, detectLineEnding } from '../app/panels/codeEditing';
import type { CodeCommand, CodeCommandName, CodeSelectionStats } from '../app/panels/CodeView';
import { DrawablePreview } from '../app/panels/DrawablePreview';
import { fileDrafts, useDraftsGuard } from '../app/panels/fileDrafts';
import { FileIcon as PanelFileIcon } from '../app/panels/fileVisuals';
import { HtmlPagePreview } from '../app/panels/HtmlPagePreview';
import { useFileEditing } from '../app/panels/useFileEditing';
import { ZoomPanImage } from '../app/session/ZoomPanImage';

const CodeView = lazy(() => import('../app/panels/CodeView').then((module) => ({ default: module.CodeView })));
const previewFallback = <div className="flex flex-1 justify-center py-10"><Spinner /></div>;

const isHtmlPath = (path: string) => /\.html?$/i.test(path);
const MAX_PAGE_HISTORY = 20;

const MAX_PREVIEW_ENTRIES = 32;
const MAX_PREVIEW_ENTRY_BYTES = FILE_BUDGET.previewTextBytes * 2;
const MAX_PREVIEW_CACHE_BYTES = Math.floor(TEXT_CACHE_BYTES.web / 4);

interface CachedPreview {
  preview: FilePreview;
  bytes: number;
}

// perf-rules: allow bounded LRU capped by MAX_PREVIEW_ENTRIES (32) and MAX_PREVIEW_CACHE_BYTES in putCachedPreview()
const previewCache = new Map<string, CachedPreview>();
let previewCacheBytes = 0;

function previewKey(projectId: string, path: string): string {
  return `${projectId}\0${path}`;
}

function estimatePreviewBytes(key: string, preview: FilePreview): number {
  return (key.length + preview.path.length + preview.content.length + preview.hash.length) * 2;
}

function removeCachedPreview(key: string): void {
  const existing = previewCache.get(key);
  if (!existing) return;
  previewCache.delete(key);
  previewCacheBytes -= existing.bytes;
}

function getCachedPreview(key: string): FilePreview | undefined {
  const existing = previewCache.get(key);
  if (!existing) return undefined;
  // Refresh LRU recency.
  previewCache.delete(key);
  previewCache.set(key, existing);
  return existing.preview;
}

function putCachedPreview(key: string, preview: FilePreview): void {
  removeCachedPreview(key);
  const bytes = estimatePreviewBytes(key, preview);
  if (bytes > MAX_PREVIEW_ENTRY_BYTES || bytes > MAX_PREVIEW_CACHE_BYTES) return;
  previewCache.set(key, { preview, bytes });
  previewCacheBytes += bytes;
  while (previewCache.size > MAX_PREVIEW_ENTRIES || previewCacheBytes > MAX_PREVIEW_CACHE_BYTES) {
    const oldest = previewCache.entries().next().value;
    if (!oldest) break;
    previewCache.delete(oldest[0]);
    previewCacheBytes -= oldest[1].bytes;
  }
}

function clearPreviewCache(): void {
  previewCache.clear();
  previewCacheBytes = 0;
}

export function invalidatePreviewCache(projectId: string, path: string): void {
  const target = previewKey(projectId, path);
  const prefix = `${target}/`;
  for (const key of [...previewCache.keys()]) {
    if (key === target || key.startsWith(prefix)) removeCachedPreview(key);
  }
}

export function movePreviewCache(projectId: string, from: string, to: string): void {
  if (from === to) return;
  const oldKey = previewKey(projectId, from);
  const oldPrefix = `${oldKey}/`;
  const moved: Array<[string, FilePreview]> = [];
  for (const [key, entry] of [...previewCache.entries()]) {
    if (key === oldKey) {
      removeCachedPreview(key);
      moved.push([previewKey(projectId, to), { ...entry.preview, path: to }]);
    } else if (key.startsWith(oldPrefix)) {
      removeCachedPreview(key);
      const nextPath = `${to}${key.slice(oldKey.length)}`;
      moved.push([previewKey(projectId, nextPath), { ...entry.preview, path: nextPath }]);
    }
  }
  for (const [nextKey, nextPreview] of moved) {
    putCachedPreview(nextKey, nextPreview);
  }
}

fileDrafts.onSaved(({ projectId, version, content }) => {
  const key = previewKey(projectId, version.path);
  const existing = previewCache.get(key);
  if (!existing) return;
  putCachedPreview(key, {
    ...existing.preview,
    content,
    hash: version.hash,
    size: version.size,
    truncated: false,
  });
});

registerCache('studio-file-previews', {
  size: () => previewCache.size,
  limit: MAX_PREVIEW_ENTRIES,
  weight: () => previewCacheBytes,
  maxWeight: MAX_PREVIEW_CACHE_BYTES,
  clear: clearPreviewCache,
  trim: clearPreviewCache,
});

function samePreview(a: FilePreview, b: FilePreview): boolean {
  return (
    a.path === b.path &&
    a.hash === b.hash &&
    a.size === b.size &&
    a.binary === b.binary &&
    a.truncated === b.truncated &&
    a.editable === b.editable &&
    a.content.length === b.content.length
  );
}

type Loaded =
  | { state: 'loading' }
  | { state: 'ready'; preview: FilePreview }
  | { state: 'missing' }
  | { state: 'failed'; message: string };

type DrawableMode = 'split' | 'source' | 'preview';

const isViewCommand = (name: CodeFileCommandName): name is CodeCommandName => name !== 'save' && name !== 'revert';

/**
 * `UiKit.CodeFile`: a project file read (and optionally edited) the way the files panel handles it,
 * for a plugin view that lays out its own surface (`plugins/riffet/code-studio`). When `editable` is
 * set and the server supports `file-write-v1`, it shares the host's draft pool, optimistic-hash
 * save, conflict merge (`unifiedMergeView`) and beforeunload guard.
 */
export function CodeFile({
  projectId, path, target, command, editable = false, readOnly = false, watching = false, wordWrap = false, indent, stateKey,
  onEditState, onSaved, onSaveAll, onSymbol, onMenu, onTopLine, onLine, onViewport, onCaret, folding, baseline, blame, onBlameCommit,
  outline, stickyScroll, colorHints, onSymbolHover, onRevertChange,
}: CodeFileProps) {
  const { t } = useLingui();
  const fileWrites = useLists((state) => state.fileWrites);
  const { diagrams } = useServerDiagrams(projectId);
  const previewTheme = usePreviewTheme(diagrams?.revision);

  const fileKey = previewKey(projectId, path);
  const [loadedState, setLoadedState] = useState<{ key: string; value: Loaded }>(() => {
    const cached = getCachedPreview(fileKey);
    return { key: fileKey, value: cached ? { state: 'ready', preview: cached } : { state: 'loading' } };
  });
  const [attempt, setAttempt] = useState(0);
  const [imageFailed, setImageFailed] = useState(false);
  const [viewAs, setViewAs] = useState<'hex' | 'tail' | undefined>(undefined);
  const [drawableMode, setDrawableMode] = useState<DrawableMode>('split');
  const [richPreview, setRichPreview] = useState(false);
  const [siteEntry, setSiteEntry] = useState<string | undefined>(undefined);
  const [pageHistory, setPageHistory] = useState<string[]>([]);
  const [pageReload, setPageReload] = useState(0);
  const [selectionStats, setSelectionStats] = useState<CodeSelectionStats>({ line: 1, column: 1, selections: 1, selectedChars: 0 });
  const navRequest = useRef(0);

  // Synchronously swap to cached preview when switching files on a reused instance so CodeView mounts on frame 0.
  if (loadedState.key !== fileKey) {
    const cached = getCachedPreview(fileKey);
    navRequest.current += 1;
    setLoadedState({ key: fileKey, value: cached ? { state: 'ready', preview: cached } : { state: 'loading' } });
    setAttempt(0);
    setImageFailed(false);
    setViewAs(undefined);
    setRichPreview(false);
    setSiteEntry(undefined);
    setPageHistory([]);
    setSelectionStats({ line: 1, column: 1, selections: 1, selectedChars: 0 });
  }

  const loaded = loadedState.value;

  useEffect(() => {
    let live = true;
    const cached = getCachedPreview(fileKey);
    if (!cached) {
      setLoadedState({ key: fileKey, value: { state: 'loading' } });
    }
    api.preview(projectId, path).then(
      (fresh) => {
        if (!live) return;
        putCachedPreview(fileKey, fresh);
        setLoadedState((current) => {
          if (current.key === fileKey && current.value.state === 'ready' && samePreview(current.value.preview, fresh)) {
            return current;
          }
          return { key: fileKey, value: { state: 'ready', preview: fresh } };
        });
      },
      (error: unknown) => {
        if (!live) return;
        if (error instanceof HttpError && error.code === 'FILE_TOO_LARGE' && error.params?.size) {
          const synthetic: FilePreview = { path, content: '', hash: '', size: Number(error.params.size), binary: false, truncated: true };
          setLoadedState({ key: fileKey, value: { state: 'ready', preview: synthetic } });
          setViewAs('tail');
          return;
        }
        if (error instanceof HttpError && (error.status === 404 || error.code === 'FILE_NOT_FOUND')) {
          removeCachedPreview(fileKey);
          setLoadedState({ key: fileKey, value: { state: 'missing' } });
          return;
        }
        setLoadedState((current) => {
          if (current.key === fileKey && current.value.state === 'ready' && attempt === 0) {
            return current;
          }
          return { key: fileKey, value: { state: 'failed', message: errorMessage(error, t`无法打开文件`) } };
        });
      },
    );
    return () => { live = false; };
  }, [projectId, path, fileKey, attempt, t]);

  const preview = loaded.state === 'ready' ? loaded.preview : undefined;
  const onPreview = useCallback((next: FilePreview) => {
    putCachedPreview(fileKey, next);
    setLoadedState((current) => (
      current.key === fileKey && current.value.state === 'ready' && current.value.preview.path === next.path
        ? { key: fileKey, value: { state: 'ready', preview: next } }
        : current
    ));
  }, [fileKey]);

  const writable = Boolean(editable && fileWrites && !readOnly);
  const edit = useFileEditing({
    projectId,
    preview,
    onPreview,
    writable,
    watching: Boolean(editable && watching && preview && !preview.binary),
    defaultEditing: writable,
    ...(onSaved ? { onSaved } : {}),
  });
  useDraftsGuard();

  const editRef = useRef(edit);
  editRef.current = edit;
  const handledCommand = useRef(0);
  useEffect(() => {
    if (!command || command.token === handledCommand.current) return;
    if (command.name === 'save') {
      handledCommand.current = command.token;
      void editRef.current.save(editRef.current.conflict);
    } else if (command.name === 'revert') {
      handledCommand.current = command.token;
      void editRef.current.takeDisk();
    }
  }, [command]);

  const viewCommand: CodeCommand | undefined = useMemo(
    () => (command && isViewCommand(command.name) ? { name: command.name, token: command.token } : undefined),
    [command],
  );

  const detectedIndent = useMemo(
    () => (preview && !preview.binary && !preview.image ? detectIndent(preview.content, preview.path) : { kind: 'spaces' as const, size: 2 as const }),
    [preview?.path, preview?.hash], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const effectiveIndent = indent ?? detectedIndent;
  const lineEnding = useMemo(
    () => (preview && !preview.binary && !preview.image ? detectLineEnding(preview.content) : 'LF'),
    [preview?.path, preview?.hash], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const onEditStateRef = useRef(onEditState);
  onEditStateRef.current = onEditState;
  useEffect(() => {
    if (!preview || !onEditStateRef.current) return;
    onEditStateRef.current({
      path: preview.path,
      editable: Boolean(editable && fileWrites && preview.editable),
      editing: edit.editing,
      dirty: edit.dirty,
      saving: edit.saving,
      conflict: edit.conflict,
      truncated: Boolean(preview.truncated),
      lineEnding,
      indent: effectiveIndent,
      selections: selectionStats.selections,
      selectedChars: selectionStats.selectedChars,
    });
  }, [
    preview?.path, preview?.editable, preview?.truncated, editable, fileWrites,
    edit.editing, edit.dirty, edit.saving, edit.conflict,
    lineEnding, effectiveIndent.kind, effectiveIndent.size,
    selectionStats.selections, selectionStats.selectedChars,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  const drawableModeOptions = useMemo(
    () => [
      { value: 'split' as const, label: t`分栏`, icon: <IconColumns2 /> },
      { value: 'source' as const, label: t`源码`, icon: <IconFileCode2 /> },
      { value: 'preview' as const, label: t`预览`, icon: <IconEye /> },
    ],
    [t],
  );

  const followHtmlPage = async (page: string) => {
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
    const request = ++navRequest.current;
    try {
      const result = await api.preview(projectId, page);
      if (request === navRequest.current) {
        setLoadedState({ key: fileKey, value: { state: 'ready', preview: result } });
      }
    } catch {
      // The iframe already shows the navigated page; keep the last loaded metadata.
    }
  };

  const goBackHtmlPage = async () => {
    const previous = pageHistory.at(-1);
    if (!previous) return;
    const request = ++navRequest.current;
    try {
      const result = await api.preview(projectId, previous);
      if (request === navRequest.current) {
        setPageHistory((stack) => stack.slice(0, -1));
        setLoadedState({ key: fileKey, value: { state: 'ready', preview: result } });
      }
    } catch {
      // Keep current view if back navigation fails.
    }
  };

  if (loaded.state === 'loading') return <div className="flex flex-1 justify-center py-10"><Spinner /></div>;
  if (loaded.state === 'missing') return <EmptyState className="flex-1" title={t`文件不存在`} />;
  if (loaded.state === 'failed') {
    return (
      <EmptyState className="flex-1" title={loaded.message}>
        <Button variant="secondary" onClick={() => setAttempt((value) => value + 1)}>
          <IconRefreshCw /><Trans>重试</Trans>
        </Button>
      </EmptyState>
    );
  }

  const ready = loaded.preview;
  const fileName = ready.path.split('/').at(-1) ?? ready.path;

  if (viewAs === 'hex') {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-8 shrink-0 items-center justify-between gap-2 edge-b bg-surface px-3 text-xs text-fg-3">
          <span><Trans>十六进制</Trans> · {formatBytes(ready.size)}</span>
          <div className="flex items-center gap-1">
            <Button size="xs" variant="ghost" onClick={() => downloadProjectFile(projectId, ready.path)}>
              <IconDownload /><Trans>下载</Trans>
            </Button>
            <Button size="xs" variant="ghost" onClick={() => setViewAs(undefined)}>
              <Trans>返回</Trans>
            </Button>
          </div>
        </div>
        <HexView key={ready.path} url={projectFileUrl(projectId, ready.path)} size={ready.size} />
      </div>
    );
  }

  if (viewAs === 'tail') {
    return (
      <TailView
        key={ready.path}
        url={projectFileUrl(projectId, ready.path)}
        preview={ready}
        active
        render={(tail) => (
          <Suspense fallback={previewFallback}>
            <CodeView
              preview={tail}
              {...(stateKey ? { stateKey } : {})}
              wordWrap={wordWrap}
              onReference={(reference) => { if (isFileReference(reference) && reference.line !== undefined) onLine?.({ path: reference.path, line: reference.line, text: reference.text ?? '' }); }}
            />
          </Suspense>
        )}
      />
    );
  }

  if (ready.image) {
    if (imageFailed) return <EmptyState className="flex-1" icon={<IconImage />} title={t`图片无法加载`} />;
    const src = projectImageUrl(projectId, ready.path, ready.hash);
    if (isNinePatchImage(ready.path)) {
      return <DrawablePreview kind="nine-patch" src={src} name={fileName} onError={() => setImageFailed(true)} />;
    }
    return <ZoomPanImage src={src} alt={fileName} className="min-h-0 flex-1 bg-subtle/30" onError={() => setImageFailed(true)} />;
  }

  const mediaKind = ready.render?.kind === 'media' ? mediaPreviewKind(ready.path) : undefined;
  if (mediaKind) {
    return (
      <MediaPreview
        key={`${projectId}:${ready.path}:${ready.hash}`}
        title={fileName}
        url={projectFileUrl(projectId, ready.path)}
        kind={mediaKind}
        visible
        onDownload={() => downloadProjectFile(projectId, ready.path)}
      />
    );
  }

  if (ready.render?.kind === 'pdf') {
    return (
      <PdfPreview
        key={`${projectId}:${ready.path}:${ready.hash}`}
        title={fileName}
        url={projectFileUrl(projectId, ready.path)}
        size={ready.size}
        onDownload={() => downloadProjectFile(projectId, ready.path)}
      />
    );
  }

  if (ready.binary) {
    return (
      <EmptyState className="flex-1" icon={<IconFile />} title={t`二进制文件`} description={formatBytes(ready.size)}>
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="primary" onClick={() => downloadProjectFile(projectId, ready.path)}>
            <IconDownload /><Trans>下载</Trans>
          </Button>
          <Button variant="secondary" onClick={() => openProjectFile(projectId, ready.path)}>
            <IconExternalLink /><Trans>在新标签页打开</Trans>
          </Button>
          <Button variant="secondary" onClick={() => setViewAs('hex')}>
            <IconBinary /><Trans>以十六进制查看</Trans>
          </Button>
        </div>
      </EmptyState>
    );
  }

  const liveText = editable ? (edit.text ?? ready.content) : ready.content;
  const isDrawableXml = isAndroidDrawableXml(ready.path, liveText);
  const isHtml = isHtmlPath(ready.path);
  const isRichRenderable = !isDrawableXml && Boolean(ready.render || isHtml || isPluginDiagramFile(ready.path, diagrams));

  const codePane = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {editable && edit.conflict && (
        <Notice tone="warning" className="mx-3 mt-2 shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span><Trans>这个文件在你编辑时被改过</Trans></span>
            <div className="flex flex-wrap items-center gap-1">
              <Button size="xs" variant="secondary" aria-pressed={edit.comparing} onClick={() => edit.setComparing((value) => !value)}>
                {edit.comparing ? <Trans>收起比较</Trans> : <Trans>比较</Trans>}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => void edit.takeDisk()}><Trans>用磁盘上的版本</Trans></Button>
              <Button size="xs" variant="primary" busy={edit.saving} onClick={() => void edit.save(true)}><Trans>覆盖保存</Trans></Button>
            </div>
          </div>
        </Notice>
      )}
      <Suspense fallback={previewFallback}>
        <CodeView
          preview={ready}
          {...(editable ? { text: edit.text ?? ready.content, editing: edit.editing, original: edit.original } : {})}
          target={target}
          baseline={baseline}
          blame={blame}
          caret={Boolean(onCaret)}
          wordWrap={wordWrap}
          indent={effectiveIndent}
          {...(stateKey ? { stateKey } : {})}
          command={viewCommand}
          {...(onMenu ? { onMenu } : {})}
          folding={Boolean(folding)}
          {...(onCaret ? { onCaret } : {})}
          onSelectionStats={setSelectionStats}
          {...(onViewport ? { onViewport } : {})}
          {...(onBlameCommit ? { onBlameCommit } : {})}
          onReference={(reference) => { if (isFileReference(reference) && reference.line !== undefined) onLine?.({ path: reference.path, line: reference.line, text: reference.text ?? '' }); }}
          {...(onSymbol ? { onSymbol } : {})}
          {...(onTopLine ? { onTopLine } : {})}
          {...(outline !== undefined ? { outline } : {})}
          {...(stickyScroll !== undefined ? { stickyScroll } : {})}
          {...(colorHints !== undefined ? { colorHints } : {})}
          {...(onSymbolHover ? { onSymbolHover } : {})}
          {...(onRevertChange && !edit.dirty ? { onRevertChange } : {})}
          {...(editable ? {
            onChange: edit.change,
            onSave: () => void edit.save(),
            ...(onSaveAll ? { onSaveAll } : {}),
            ...(writable ? {} : { onEscape: edit.escape }),
          } : {})}
        />
      </Suspense>
      {ready.truncated && (
        <div className="flex shrink-0 items-center gap-2 edge-t px-4 py-1.5 text-xs text-fg-3">
          <span className="min-w-0 flex-1"><Trans>文件过大，仅显示前一部分</Trans></span>
          <Button size="xs" variant="ghost" onClick={() => setViewAs('tail')}>
            <IconArrowDownToLine /><Trans>查看末尾</Trans>
          </Button>
        </div>
      )}
    </div>
  );

  if (isDrawableXml) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-8 shrink-0 items-center justify-between gap-2 edge-b bg-surface px-2.5">
          <Segmented<DrawableMode>
            size="xs"
            value={drawableMode}
            onChange={setDrawableMode}
            ariaLabel={t`Drawable 视图`}
            options={drawableModeOptions}
          />
        </div>
        {drawableMode === 'split' ? (
          <div className="flex min-h-0 flex-1 max-md:flex-col">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col md:edge-r max-md:edge-b">
              {codePane}
            </div>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <DrawablePreview kind="xml" xml={liveText} path={ready.path} projectId={projectId} />
            </div>
          </div>
        ) : drawableMode === 'preview' ? (
          <DrawablePreview kind="xml" xml={liveText} path={ready.path} projectId={projectId} />
        ) : (
          codePane
        )}
      </div>
    );
  }

  if (isRichRenderable && richPreview) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-8 shrink-0 items-center gap-1 edge-b bg-surface px-2.5">
          {isHtml && pageHistory.length > 0 && (
            <Tip label={t`返回`}>
              <Button size="icon-xs" variant="quiet" aria-label={t`返回`} onClick={() => void goBackHtmlPage()}>
                <IconArrowLeft />
              </Button>
            </Tip>
          )}
          <div className="ml-auto flex items-center gap-1">
            {isHtml && (
              <>
                <Tip label={t`刷新`}>
                  <Button size="icon-xs" variant="quiet" aria-label={t`刷新`} onClick={() => setPageReload((value) => value + 1)}>
                    <IconRefreshCw />
                  </Button>
                </Tip>
                <Tip label={t`在新标签页打开`}>
                  <Button size="icon-xs" variant="quiet" aria-label={t`在新标签页打开`} onClick={() => openProjectFile(projectId, ready.path)}>
                    <IconExternalLink />
                  </Button>
                </Tip>
              </>
            )}
            <Button size="xs" variant="secondary" onClick={() => setRichPreview(false)}>
              <IconFileCode2 /><Trans>源码</Trans>
            </Button>
          </div>
        </div>
        {isHtml ? (
          <HtmlPagePreview
            key={siteEntry ?? ready.path}
            projectId={projectId}
            site={siteEntry ?? ready.path}
            path={ready.path}
            version={ready.hash}
            reload={pageReload}
            title={fileName || t`HTML 预览`}
            onNavigate={(page) => void followHtmlPage(page)}
          />
        ) : (
          <ContentPreview
            key={`${ready.path}:${ready.hash}`}
            title={fileName}
            url={`${projectFileUrl(projectId, ready.path)}&render=preview&${previewTheme}`}
            onDownload={() => downloadProjectFile(projectId, ready.path)}
          />
        )}
      </div>
    );
  }

  if (isRichRenderable) {
    return (
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div className="absolute right-3 top-2 z-10 flex items-center">
          <Button size="xs" variant="secondary" onClick={() => setRichPreview(true)}>
            <IconEye /><Trans>预览</Trans>
          </Button>
        </div>
        {codePane}
      </div>
    );
  }

  return codePane;
}

export function FileIcon({ name, directory, open, kind, className }: FileIconProps) {
  return (
    <PanelFileIcon
      entry={{ name, kind: directory ? 'directory' : 'file' }}
      {...(open !== undefined ? { open } : {})}
      {...(kind !== undefined ? { kind } : {})}
      {...(className ? { className } : {})}
    />
  );
}
