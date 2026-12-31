import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Trans, useLingui } from '@lingui/react/macro';
import { IconArrowDownToLine, IconArrowLeft, IconBinary, IconChevronRight, IconCopy, IconCornerUpRight, IconDownload, IconEllipsis, IconExternalLink, IconEye, IconFile, IconFileCode2, IconFilePlus, IconFolder, IconFolderOpen, IconFolderPlus, IconHistory, IconImage, IconPencilLine, IconPlus, IconRefreshCw, IconSearch, IconSquareArrowOutUpRight, IconStar, IconTarget, IconTrash2, IconX } from '@/components/icons';
import { WORKSPACE_PANE_BUDGET, type CodeLocation, type FileEntry, type FilePreview, type SearchHit } from '@contracts';
import { Button } from '@/components/ui/button';
import { ContentPreview } from '@/components/ContentPreview';
import { MediaPreview, mediaPreviewKind } from '@/components/MediaPreview';
import { PdfPreview } from '@/components/PdfPreview';
import { EmptyState, Segmented, Spinner } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ResizeHandle } from '@/components/ui/resize-handle';
import { OfflineActionTip } from '@/components/ui/server-state';
import { Tip } from '@/components/ui/tooltip';
import { api, HttpError, projectImageUrl, type ProjectRecord, type PromptContextReference } from '@/lib/api';
import { boundedCache } from '@/lib/bounded-cache';
import { registerBounded } from '@/lib/cache-registry';
import { FileHistoryDialog } from './FileHistoryDialog';
import { isAssistantProject } from '@/lib/project-family';
import { isApplePlatform, shortcutLabel } from '@/lib/platform';
import { matches, useShortcutHint } from '../shortcuts';
import { absolutePath, copyWithToast, downloadProjectFile, downloadProjectFolder, fileReadFailure, isExplicitFilePath, openProjectFile, parentFilePath, projectDirectoryAddress, projectFileUrl } from '@/lib/files';
import { serverOfObject } from '@/lib/server-routing';
import { HtmlPagePreview } from './HtmlPagePreview';
import { toast } from '@/lib/toast';
import { isPluginDiagramFile, usePreviewTheme } from '@/lib/content-preview';
import { useServerDiagrams } from '@/lib/diagram-catalog';
import { cn, errorMessage, formatBytes, writeStored } from '@/lib/utils';
import { OverlayScopeContext, useOverlayState } from '@/lib/overlay-navigation';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import { ImageViewer, loadedImageSize, rememberImageSize } from '../session/ImageViewer';
import { markFileNotPreviewable } from '../session/usePreviewableFile';
import { ZoomPanImage } from '../session/ZoomPanImage';
import { FavoriteMenu, FavoriteStar, favoriteName, useFolderFavorites } from '../FolderFavorites';
import type { SidebarBodyProps } from './sidebarViews';
import type { CodeTarget, SymbolAt } from './CodeView';
import { OpenFileBesideButton } from '../workspace/OpenFileBesideButton';
import { FileTree } from './FileTree';
import { useRevealInFinder } from './useRevealInFinder';
import { EditorTabs, useFileTabs, type TabOpenMode } from './FileTabs';
import { DirectoryHint, FileIcon, Matched, splitPath } from './fileVisuals';
import { QuickOpen, type QuickOpenMode } from './QuickOpen';
import { useRecentFiles } from './recentFiles';
import { HexView, TailView } from './ByteViews';
import { fileDrafts, useDraftPaths, useDraftsGuard } from './fileDrafts';
import { editorSessions } from './editorSessions';
import { useFileEditing } from './useFileEditing';
import { useFileOperations } from './useFileOperations';
import { useServerAvailability } from '../state/serverAvailability';
import { Notice } from '@/components/ui/notice';
import { useCatalog, useLists, useSettings, useStores, useUi } from '../state/stores';
import { quoteIntoComposer } from '../session/composerQuotes';
import { viewIcon } from '@/plugins/viewIcons';
import { PluginView } from '@/plugins/PluginView';
import { useFileViews } from './useSidebarViews';
const CodeView = lazy(() => import('./CodeView').then((module) => ({ default: module.CodeView })));
const previewFallback = <div className="flex flex-1 justify-center py-10"><Spinner /></div>;

const PAGE = 100;
/** Documents the browser should lay out rather than show as text. */
const isHtmlPath = (path: string) => /\.html?$/i.test(path);

const rowAction = 'grid size-5 shrink-0 place-items-center rounded text-fg-3 opacity-0 transition-opacity pointer-events-none hover:bg-active hover:text-fg group-hover/file:opacity-100 group-hover/file:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto data-[state=open]:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:bg-active no-hover:size-11 no-hover:opacity-100 no-hover:pointer-events-auto';

/** The actions a file manager offers on an entry; also opened by right-clicking the row. */
function FileMenu({ projectId, root, path, kind, open, onOpenChange, onReference, onOpenInEditor, onRevealInFinder, favorited, onToggleFavorite, writes }: {
  projectId: string; root: string; path: string; kind: FileEntry['kind'];
  open: boolean; onOpenChange: (open: boolean) => void;
  onReference?: () => void; onOpenInEditor?: () => void; onRevealInFinder?: () => void;
  /** Folders only: whether it is one of the project's favorites, and the switch. */
  favorited?: boolean; onToggleFavorite?: () => void;
  /** Where the server writes files: creating inside a folder, renaming and deleting. */
  writes?: { onCreate: (kind: FileEntry['kind']) => void; onRename: () => void; onDelete: () => void } | undefined;
}) {
  const { t } = useLingui();
  const outside = isExplicitFilePath(path);
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={t`更多操作`} className={rowAction}><IconEllipsis className="size-3.5" /></button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-48">
        {kind === 'file' ? (
          <>
            {onReference && <DropdownMenuItem onSelect={onReference}><IconPlus /><Trans>引用到对话</Trans></DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => downloadProjectFile(projectId, path)}><IconDownload /><Trans>下载</Trans></DropdownMenuItem>
            <DropdownMenuItem onSelect={() => openProjectFile(projectId, path)}><IconExternalLink /><Trans>在新标签页打开</Trans></DropdownMenuItem>
          </>
        ) : !outside && (
          <>
            {onToggleFavorite && <DropdownMenuItem onSelect={onToggleFavorite}><IconStar />{favorited ? <Trans>取消收藏</Trans> : <Trans>收藏文件夹</Trans>}</DropdownMenuItem>}
            <DropdownMenuItem onSelect={() => void downloadProjectFolder(projectId, path)}><IconDownload /><Trans>下载为 ZIP</Trans></DropdownMenuItem>
          </>
        )}
        {onOpenInEditor && <DropdownMenuItem onSelect={onOpenInEditor}><IconSquareArrowOutUpRight /><Trans>在编辑器中打开</Trans></DropdownMenuItem>}
        {onRevealInFinder && <DropdownMenuItem onSelect={onRevealInFinder}><IconFolder /><Trans>在 Finder 中显示</Trans></DropdownMenuItem>}
        {writes && kind === 'directory' && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => writes.onCreate('file')}><IconFilePlus /><Trans>新建文件</Trans></DropdownMenuItem>
          <DropdownMenuItem onSelect={() => writes.onCreate('directory')}><IconFolderPlus /><Trans>新建文件夹</Trans></DropdownMenuItem>
        </>}
        {(!outside || kind === 'file') && <DropdownMenuSeparator />}
        {!outside && <DropdownMenuItem onSelect={() => void copyWithToast(path, t`已复制相对路径`)}><IconCopy /><Trans>复制相对路径</Trans></DropdownMenuItem>}
        <DropdownMenuItem onSelect={() => void copyWithToast(absolutePath(root, path), t`已复制绝对路径`)}><IconCopy /><Trans>复制绝对路径</Trans></DropdownMenuItem>
        {writes && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={writes.onRename}><IconPencilLine /><Trans>重命名</Trans></DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="danger" onSelect={writes.onDelete}><IconTrash2 /><Trans>删除</Trans></DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface DirectoryVisit { entries: FileEntry[]; hasMore: boolean; scrollTop: number }
/** Lightweight per-project navigation state kept across panel unmounts so reopening restores location without holding file contents. */
interface PanelViewState {
  path: string;
  previewPath?: string;
  temporaryTab?: string;
  topLine?: number;
  tabs?: string[];
}
/** `site` is the page a rendered HTML page was reached from, whose folder its site stays rooted at. */
interface Place { path: string; line?: number | undefined; site?: string | undefined }
/** A symbol's usages: the module's first, then the project's; `origin` is where it was asked for. */
interface Usages { word: string; origin: Place; locations: CodeLocation[]; complete: boolean; searching: boolean; history: Place[] }
const MAX_HISTORY = 50;
/** Narrow-mode directory listing LRU caps so browsing deep trees cannot grow memory without bound. */
const MAX_DIRECTORY_VISITS = 32;
const MAX_DIRECTORY_VISIT_ENTRIES = 4_000;
const MAX_TOP_LINES = 200;
const MAX_REMEMBERED_PROJECTS = 16;
const panelViewStates = boundedCache<string, PanelViewState>({ limit: MAX_REMEMBERED_PROJECTS });
registerBounded('files-panel-view-state', panelViewStates, MAX_REMEMBERED_PROJECTS);
const panelEditorKey = (projectId: string, path: string) => `panel\0${projectId}\0${path}`;
const TREE_WIDTH = { key: 'riffet.files.treeWidth.v1', default: 320, min: 200, max: 640 };
const savedTreeWidth = () => { const value = Number(localStorage.getItem(TREE_WIDTH.key)); return value >= TREE_WIDTH.min && value <= TREE_WIDTH.max ? value : TREE_WIDTH.default; };
const modifier = (event: { metaKey: boolean; ctrlKey: boolean }) => (isApplePlatform ? event.metaKey : event.ctrlKey);

/**
 * The files view of the side panel: a project's directory listing, search and file previews. The
 * panel keeps it mounted once shown, so where the reader was (directory, preview, search) survives
 * a visit to another view; while another view shows, it draws nothing.
 */
export function FilesPanel({ project, sessionId, previewTarget, shown, wide = false, headerSlot, show, onReference, onError, onClose }: SidebarBodyProps) {
  const server = useServerAvailability({ objectId: project.id });
  const { t } = useLingui();
  const { ui } = useStores();
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY);
  const panelOpen = useUi((state) => state.panelOpen);
  const [historyFor, setHistoryFor] = useState<{ projectId: string; path: string }>();
  const [searchOpen, setSearchOpen] = useState(false);
  const [path, setPath] = useState(() => panelViewStates.get(project.id)?.path ?? '');
  const outsideDirectory = isExplicitFilePath(path);
  const parentDir = parentFilePath(path);
  const projectParentDir = parentFilePath(project.cwd);
  const serverId = serverOfObject(project.id);
  const localOutsideRead = useSettings((settings) => settings.allowOutsideRead);
  const remoteOutsideRead = useCatalog((catalog) => serverId ? catalog.remoteSettings[serverId]?.allowOutsideRead : undefined);
  const allowOutsideRead = (serverId ? remoteOutsideRead : localOutsideRead) !== false;
  const directoryUp = !allowOutsideRead && outsideDirectory ? undefined : parentDir ?? (!path && allowOutsideRead ? projectParentDir : undefined);
  const [listingFailure, setListingFailure] = useState<ReturnType<typeof fileReadFailure>>();
  const [entries, setEntries] = useState<FileEntry[]>([]);
  /** This project's favorite folders, relative to its root; read while the files view shows. */
  const favorites = useFolderFavorites(project.id, panelOpen && shown);
  const favoriteAt = (folder: string) => favorites.favorites.find((favorite) => favorite.path === folder);
  const toggleFavorite = (folder: string) => {
    const existing = favoriteAt(folder);
    void (existing ? favorites.remove(existing.id) : favorites.add(folder));
  };
  const [hasMore, setHasMore] = useState(false);
  /** The listing (project, path) that last settled; empty is only shown for the one on screen. */
  const [listedKey, setListedKey] = useState<string>();
  const listingKey = `${project.id}\0${path}`;
  const [fetching, setFetching] = useState(false);
  const loading = fetching || listedKey !== listingKey;
  const [loadingMore, setLoadingMore] = useState(false);
  // A preview is a navigation destination even before its request finishes.
  const [previewPath, setPreviewPath] = useState<string>();
  const [preview, setPreview] = useState<FilePreview>();
  // The server normalizes project-local absolute paths; use that result for file actions.
  const previewFilePath = preview?.path ?? previewPath;
  useEffect(() => { setHistoryFor(undefined); }, [project.id, previewFilePath, panelOpen]);
  const previewFilePathRef = useRef(previewFilePath);
  previewFilePathRef.current = previewFilePath;
  const [rendered, setRendered] = useState(true);
  const { diagrams } = useServerDiagrams(project.id);
  const previewTheme = usePreviewTheme(diagrams?.revision);
  const fileWrites = useLists((state) => state.fileWrites);
  const writable = fileWrites && !isAssistantProject(project);
  const edit = useFileEditing({
    projectId: project.id, preview, writable,
    watching: panelOpen && shown && Boolean(preview) && !preview?.binary,
    onPreview: (next) => setPreview((current) => (current?.path === next.path ? next : current)),
  });
  useDraftsGuard();
  const drafts = useDraftPaths(project.id);
  const fileTabs = useFileTabs(project.id, drafts);
  const playedVideos = useRef(new Set<string>());
  useEffect(() => {
    // Only open tabs retain their first-play decision, even when the panel unmounts their bodies.
    for (const file of playedVideos.current) {
      if (!fileTabs.tabs.includes(file)) playedVideos.current.delete(file);
    }
  }, [fileTabs.tabs]);
  const recent = useRecentFiles(project.id, drafts);
  const operations = useFileOperations({
    projectId: project.id,
    onChanged: () => setRefreshToken((value) => value + 1),
    onCreated: (created, kind) => { if (kind === 'file') { edit.startOnOpen(created); void openPreviewRef.current(created, 'keep'); } },
    onMoved: (from, to) => {
      const moved = (file: string) => file === from || file.startsWith(`${from}/`);
      recent.move(from, to);
      fileTabs.move(from, to);
      const current = previewFilePathRef.current;
      if (current !== undefined && moved(current)) void openPreviewRef.current(to + current.slice(from.length));
    },
    onRemoved: (removed) => {
      const gone = (file: string) => file === removed || file.startsWith(`${removed}/`);
      for (const file of recent.files.map((item) => item.path).filter(gone)) recent.remove(file);
      const next = fileTabs.removeUnder(removed);
      const current = previewFilePathRef.current;
      if (current !== undefined && gone(current)) {
        if (next) void openPreviewRef.current(next);
        else clearPreviewRef.current();
      }
    },
  });
  const renderable = Boolean(preview && (preview.render || isHtmlPath(preview.path) || isPluginDiagramFile(preview.path, diagrams)));
  const showingRendered = renderable && rendered && !preview?.image && !edit.editing;
  const mediaKind = preview?.render?.kind === 'media' ? mediaPreviewKind(preview.path) : undefined;
  const [imageLoadError, setImageLoadError] = useState(false);
  const [openImageKey, setOpenImageKey] = useState<string>();
  const previewImageThumb = useRef<HTMLImageElement>(null);
  const [previewFailure, setPreviewFailure] = useState<ReturnType<typeof fileReadFailure>>();
  /** Another way to view the open file: hex, its end, or a plugin's view of it (its view id). */
  const [viewAs, setViewAs] = useState<'hex' | 'tail' | (string & {})>();
  const fileViews = useFileViews(project, previewFilePath);
  const pluginFileView = fileViews.find((view) => view.id === viewAs);
  const imageKey = preview?.image && panelOpen && shown && !pluginFileView && viewAs !== 'hex' && viewAs !== 'tail' && !imageLoadError
    ? `${project.id}\0${preview.path}\0${preview.hash}`
    : undefined;
  if (openImageKey !== undefined && openImageKey !== imageKey) setOpenImageKey(undefined);
  const previewRequest = useRef(0);
  /** `openPreview` / `clearPreview`, for handlers set up before them. */
  const openPreviewRef = useRef<(path: string, mode?: TabOpenMode) => Promise<void>>(async () => undefined);
  const clearPreviewRef = useRef<() => void>(() => undefined);
  /** The line (and column) the code view goes to, for the file it belongs to. */
  const [jump, setJump] = useState<CodeTarget & { path: string }>();
  /** Where ⌘-click jumps came from, newest last, for Back. */
  const [history, setHistory] = useState<Place[]>([]);
  /** The line last asked about in the open file, kept with it when a jump leaves it. */
  const here = useRef<Place | undefined>(undefined);
  const [usages, setUsages] = useState<Usages>();
  const usagesRequest = useRef(0);
  /** The searches in flight, aborted when a newer one replaces them so the server stops scanning. */
  const usagesAbort = useRef<AbortController | undefined>(undefined);
  const definitionAbort = useRef<AbortController | undefined>(undefined);
  const searchAbort = useRef<AbortController | undefined>(undefined);
  const renew = (holder: { current: AbortController | undefined }) => { holder.current?.abort(); holder.current = new AbortController(); return holder.current.signal; };
  const [symbolMenu, setSymbolMenu] = useState<{ at: SymbolAt; x: number; y: number; definitions?: CodeLocation[] }>();
  const [navigating, setNavigating] = useState(false);
  const definitionRequest = useRef(0);
  const [reveal, setReveal] = useState<{ path: string; token: number; expand?: boolean }>();
  /** Where each file was scrolled to when it was left, so coming back to it lands there. */
  const topLines = useRef(new Map<string, number>());
  const [quickOpen, setQuickOpen] = useState<QuickOpenMode>();
  /** The tree column's width in the wide layout, kept per browser; a drag paints it before it settles. */
  const [treeWidth, setTreeWidth] = useState(savedTreeWidth);
  const treeColumn = useRef<HTMLDivElement>(null);
  const settleTreeWidth = (width: number) => { setTreeWidth(width); writeStored(TREE_WIDTH.key, String(width)); };
  const [refreshToken, setRefreshToken] = useState(0);
  /** Bumped by Refresh: a rendered page reloads even when its file did not change, as a browser's would. */
  const [pageReload, setPageReload] = useState(0);
  /** The HTML file whose folder the open page's site is rooted at, once a link inside it was followed. */
  const [siteEntry, setSiteEntry] = useState<string>();
  const [searchMode, setSearchMode] = useState<'name' | 'content'>('name');
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<FileEntry[]>();
  const [hits, setHits] = useState<SearchHit[]>();
  const [searching, setSearching] = useState(false);
  const [menuPath, setMenuPath] = useState<string>();
  const directoryVisits = useRef(new Map<string, DirectoryVisit>());
  const directoryListRef = useRef<HTMLDivElement>(null);
  const searchListRef = useRef<HTMLDivElement>(null);
  const searchScroll = useRef(0);
  const focusSearch = useRef(false);
  const handledPreviewToken = useRef<number | undefined>(undefined);
  const pendingRestore = useRef<{ projectId: string; saved: PanelViewState | undefined } | undefined>(undefined);
  const syncedProject = useRef<string | undefined>(undefined);
  const justRestored = useRef(false);

  const getDirectoryVisit = useCallback((dir: string): DirectoryVisit | undefined => {
    const visit = directoryVisits.current.get(dir);
    if (!visit) return undefined;
    directoryVisits.current.delete(dir);
    directoryVisits.current.set(dir, visit);
    return visit;
  }, []);

  const setDirectoryVisit = useCallback((dir: string, visit: DirectoryVisit) => {
    directoryVisits.current.delete(dir);
    // An oversized listing can remain on screen, but returning to it starts from the first page.
    if (visit.entries.length > MAX_DIRECTORY_VISIT_ENTRIES) return;
    directoryVisits.current.set(dir, visit);
    let totalEntries = 0;
    for (const item of directoryVisits.current.values()) totalEntries += item.entries.length;
    if (directoryVisits.current.size <= MAX_DIRECTORY_VISITS && totalEntries <= MAX_DIRECTORY_VISIT_ENTRIES) return;
    for (const [key, item] of [...directoryVisits.current.entries()]) {
      if (directoryVisits.current.size <= MAX_DIRECTORY_VISITS && totalEntries <= MAX_DIRECTORY_VISIT_ENTRIES) break;
      if (key === dir) continue;
      directoryVisits.current.delete(key);
      totalEntries -= item.entries.length;
    }
  }, []);

  const rememberTopLine = useCallback((file: string, line: number) => {
    topLines.current.delete(file);
    topLines.current.set(file, line);
    while (topLines.current.size > MAX_TOP_LINES) {
      const oldest = topLines.current.keys().next().value;
      if (oldest === undefined) break;
      topLines.current.delete(oldest);
    }
    if (syncedProject.current === project.id) {
      const current = panelViewStates.get(project.id);
      if (current && current.previewPath === file && current.topLine !== line) {
        panelViewStates.set(project.id, { ...current, topLine: line });
      }
    }
  }, [project.id]);

  /** Bumped whenever an in-flight search or listing page stops belonging to what is on screen. */
  const searchRequest = useRef(0);
  const listingRequest = useRef(0);
  const paginationRequest = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    previewRequest.current += 1; searchRequest.current += 1; listingRequest.current += 1; usagesRequest.current += 1; definitionRequest.current += 1;
    for (const holder of [usagesAbort, definitionAbort, searchAbort]) holder.current?.abort();
    paginationRequest.current = undefined; handledPreviewToken.current = undefined; here.current = undefined;
    setHistory([]); setUsages(undefined); setSymbolMenu(undefined); setNavigating(false); setJump(undefined); setQuickOpen(undefined);
    setReveal(undefined); setSiteEntry(undefined); setViewAs(undefined); setPreviewFailure(undefined); setImageLoadError(false);
    topLines.current.clear();
    directoryVisits.current.clear(); searchScroll.current = 0; focusSearch.current = false;
    const saved = panelViewStates.get(project.id);
    if (saved?.previewPath && saved.topLine) topLines.current.set(saved.previewPath, saved.topLine);
    pendingRestore.current = { projectId: project.id, saved };
    syncedProject.current = undefined;
    setFetching(false); setSearching(false); setLoadingMore(false); setPath(saved?.path ?? ''); setPreviewPath(undefined); setPreview(undefined);
    setListingFailure(undefined);
    setEntries([]); setHasMore(false); setSearchOpen(false); setQuery(''); setFound(undefined); setHits(undefined); setMenuPath(undefined);
    return () => {
      previewRequest.current += 1; searchRequest.current += 1; listingRequest.current += 1; usagesRequest.current += 1; definitionRequest.current += 1;
      for (const holder of [usagesAbort, definitionAbort, searchAbort]) holder.current?.abort();
      syncedProject.current = undefined;
      directoryVisits.current.clear();
      topLines.current.clear();
    };
  }, [project.id]);

  useEffect(() => {
    const request = ++listingRequest.current;
    paginationRequest.current = undefined;
    setLoadingMore(false);
    if (!allowOutsideRead) {
      for (const dir of directoryVisits.current.keys()) if (isExplicitFilePath(dir)) directoryVisits.current.delete(dir);
    }
    if (outsideDirectory && !allowOutsideRead) {
      setPath(''); setEntries([]); setHasMore(false); setFetching(false); setListingFailure(undefined);
      return;
    }
    if (!panelOpen || !shown || (wide && !outsideDirectory)) return;
    const controller = new AbortController();
    const cached = getDirectoryVisit(path);
    setEntries(cached?.entries ?? []);
    setHasMore(cached?.hasMore ?? false);
    setListingFailure(undefined);
    setFetching(true);
    void (async () => {
      try {
        // Revalidate the whole visited range without collapsing a paginated list back to page one.
        const result: FileEntry[] = [];
        let more = false;
        do {
          const page = await api.files(project.id, path, PAGE, result.length, controller.signal);
          if (request !== listingRequest.current) return;
          result.push(...page);
          more = page.length === PAGE;
        } while (more && result.length < (cached?.entries.length ?? PAGE));
        setDirectoryVisit(path, { entries: result, hasMore: more, scrollTop: directoryVisits.current.get(path)?.scrollTop ?? 0 });
        setEntries(result); setHasMore(more);
      } catch (error) {
        if (request !== listingRequest.current) return;
        directoryVisits.current.delete(path);
        setEntries([]); setHasMore(false);
        setListingFailure(fileReadFailure(error, 'directory', path));
      }
      finally { if (request === listingRequest.current) { setFetching(false); setListedKey(listingKey); } }
    })();
    return () => {
      if (request === listingRequest.current) listingRequest.current += 1;
      controller.abort();
    };
  }, [project.id, path, listingKey, shown, panelOpen, refreshToken, wide, outsideDirectory, allowOutsideRead, getDirectoryVisit, setDirectoryVisit]);

  const rememberScroll = useCallback(() => {
    const visit = directoryVisits.current.get(path);
    if (visit && directoryListRef.current) visit.scrollTop = directoryListRef.current.scrollTop;
    if (searchListRef.current) searchScroll.current = searchListRef.current.scrollTop;
  }, [path]);

  const clearPreview = useCallback(() => {
    previewRequest.current += 1;
    definitionRequest.current += 1; definitionAbort.current?.abort(); setNavigating(false);
    here.current = undefined;
    setPreviewPath(undefined); setPreview(undefined);
    setHistory([]); setJump(undefined); setSiteEntry(undefined); setViewAs(undefined);
    setPreviewFailure(undefined); setImageLoadError(false);
  }, []);
  clearPreviewRef.current = clearPreview;

  const closePreviewTab = useCallback((file: string) => {
    if (fileTabs.preview === file && !fileDrafts.get(project.id, file)) {
      editorSessions.drop(panelEditorKey(project.id, file));
    }
    fileTabs.closePreview(file);
  }, [fileTabs.preview, fileTabs.closePreview, project.id]);

  const openDirectory = useCallback((address: string) => {
    const next = projectDirectoryAddress(project.cwd, address);
    rememberScroll();
    if (!wide) {
      if (previewFilePathRef.current !== undefined) closePreviewTab(previewFilePathRef.current);
      clearPreview();
    } else if (next && !isExplicitFilePath(next)) {
      setReveal((current) => ({ path: next, token: (current?.token ?? 0) + 1, expand: true }));
    }
    searchRequest.current += 1;
    setSearchOpen(false); setSearching(false); setMenuPath(undefined);
    focusSearch.current = false;
    usagesRequest.current += 1;
    usagesAbort.current?.abort();
    setUsages(undefined);
    if (next === path) return;
    // Invalidate before the next render, including a pending "load more" response.
    listingRequest.current += 1; paginationRequest.current = undefined;
    const cached = getDirectoryVisit(next);
    setEntries(cached?.entries ?? []); setHasMore(cached?.hasMore ?? false); setLoadingMore(false); setListingFailure(undefined);
    setPath(next);
  }, [rememberScroll, wide, closePreviewTab, clearPreview, path, getDirectoryVisit, project.cwd]);

  const goBack = () => {
    rememberScroll();
    setMenuPath(undefined);
    if (previewPath !== undefined && history.length) back();
    else if (previewPath !== undefined) {
      if (previewFilePath !== undefined) closePreviewTab(previewFilePath);
      clearPreview();
    } else if (usages) closeUsages();
    else if (searchOpen) {
      searchRequest.current += 1;
      setSearchOpen(false); setSearching(false); focusSearch.current = false;
    } else if (directoryUp !== undefined || path) openDirectory(directoryUp ?? '');
    else onClose();
  };
  const overlay = useOverlayState({
    open: mobile && panelOpen && shown && (previewPath !== undefined || searchOpen || Boolean(usages) || Boolean(path)),
    onOpenChange: (next) => { if (!next) goBack(); },
  });

  useLayoutEffect(() => {
    if (directoryListRef.current) directoryListRef.current.scrollTop = directoryVisits.current.get(path)?.scrollTop ?? 0;
    if (searchListRef.current) searchListRef.current.scrollTop = searchScroll.current;
  }, [path, shown, previewPath, searchOpen, entries, found, hits, loading, searching]);

  const openFileTab = useCallback((file: string, mode: TabOpenMode) => {
    const temporary = fileTabs.preview;
    if (mode === 'preview' && temporary !== undefined && !fileTabs.tabs.includes(file) && !fileDrafts.get(project.id, temporary)) {
      editorSessions.drop(panelEditorKey(project.id, temporary));
    }
    fileTabs.open(file, mode);
  }, [fileTabs.open, fileTabs.preview, fileTabs.tabs, project.id]);

  const openPreview = useCallback(async (filePath: string, line?: number, column?: number, mode: TabOpenMode = 'preview', revealTab = true) => {
    rememberScroll();
    focusSearch.current = false;
    openFileTab(filePath, mode);
    const request = ++previewRequest.current;
    // A definition still being looked up belonged to the file being left.
    definitionRequest.current += 1; definitionAbort.current?.abort(); setNavigating(false);
    here.current = { path: filePath, line };
    setJump(undefined);
    setPreviewPath(filePath);
    setSiteEntry(undefined);
    setPreview((current) => current?.path === filePath ? current : undefined);
    setMenuPath(undefined);
    setImageLoadError(false);
    setPreviewFailure(undefined);
    setViewAs(undefined);
    setRendered(!line);
    if (revealTab) show();
    try {
      const result = await api.preview(project.id, filePath);
      if (request === previewRequest.current) {
        const resolvedPath = result.path;
        if (!revealTab) playedVideos.current.add(resolvedPath);
        fileTabs.normalize(filePath, resolvedPath);
        here.current = { path: resolvedPath, line };
        const top = line ? undefined : topLines.current.get(resolvedPath);
        if (line) setJump({ path: resolvedPath, line, column, token: request });
        else if (top) setJump({ path: resolvedPath, line: top, restore: true, token: request });
        setPreviewPath(resolvedPath);
        setPreview(result);
        if (!result.binary || result.image) recent.touch(resolvedPath);
      }
    }
    catch (error) {
      if (request !== previewRequest.current) return;
      if (error instanceof HttpError && error.code === 'NOT_A_FILE') {
        fileTabs.close(filePath);
        clearPreview();
        openDirectory(filePath);
        return;
      }
      // Text too long to read whole: its end, which for a log is what is wanted.
      if (error instanceof HttpError && error.code === 'FILE_TOO_LARGE' && error.params?.size) {
        setPreview({ path: filePath, content: '', hash: '', size: Number(error.params.size), binary: false, truncated: true });
        setViewAs('tail');
        return;
      }
      if (error instanceof HttpError && (error.code === 'FILE_NOT_FOUND' || error.code === 'PATH_OUTSIDE_PROJECT' || error.code === 'PATH_DENIED')) {
        markFileNotPreviewable(project.id, filePath);
      }
      setPreview(undefined);
      setPreviewFailure(fileReadFailure(error, 'file', filePath));
    }
  }, [project.id, show, rememberScroll, recent.touch, openFileTab, fileTabs.normalize, fileTabs.close, clearPreview, openDirectory]);
  openPreviewRef.current = (file, mode) => openPreview(file, undefined, undefined, mode);

  /** Opens `to`, remembering the place it was asked from for Back. */
  const jumpTo = (to: Place & { column?: number }) => {
    const from = here.current;
    if (from && !(from.path === to.path && from.line === to.line)) {
      fileTabs.keep(from.path);
      setHistory((previous) => [...previous, from].slice(-MAX_HISTORY));
    }
    void openPreview(to.path, to.line, to.column);
  };
  /**
   * A link followed inside a rendered page: the frame already shows `page`, so the panel takes it as
   * the open file without clearing the preview it is drawn in. Back returns to the page it left; the
   * page's own Back, arriving at the page Back would open, takes that step off instead of adding one.
   */
  const followPage = async (page: string) => {
    const from = here.current;
    const site = siteEntry ?? preview?.path;
    if (history.at(-1)?.path === page) setHistory(history.slice(0, -1));
    else if (from) setHistory((previous) => [...previous, { ...from, site }].slice(-MAX_HISTORY));
    here.current = { path: page, site };
    setSiteEntry(site);
    openFileTab(page, 'preview');
    const request = ++previewRequest.current;
    setPreviewPath(page);
    try {
      const result = await api.preview(project.id, page);
      if (request === previewRequest.current) {
        fileTabs.normalize(page, result.path);
        setPreview(result);
        recent.touch(result.path);
      }
    }
    catch { /* the page is on screen already; the header keeps naming the one it came from */ }
  };
  const back = () => {
    const previous = history.at(-1);
    if (!previous) return;
    setHistory(history.slice(0, -1));
    void openPreview(previous.path, previous.line);
    setSiteEntry(previous.site);
  };

  const findUsages = (at: SymbolAt) => {
    const file = preview?.path;
    if (!file) return;
    const request = ++usagesRequest.current;
    const signal = renew(usagesAbort);
    const origin = { path: file, line: at.line };
    // The narrow panel shows one page at a time: the usages replace the file, and Back reopens it
    // with the jumps that led to it.
    const kept = wide ? [] : history;
    setUsages({ word: at.word, origin, locations: [], complete: false, searching: true, history: kept });
    setSearchOpen(false);
    if (!wide) { previewRequest.current += 1; setPreviewPath(undefined); setPreview(undefined); setPreviewFailure(undefined); setHistory([]); }
    void (async () => {
      for (const scope of ['module', 'project'] as const) {
        try {
          const result = await api.references(project.id, { path: file, word: at.word, scope }, signal);
          if (request !== usagesRequest.current) return;
          setUsages({ word: at.word, origin, locations: result.locations, complete: result.complete, searching: scope === 'module', history: kept });
        } catch (error) {
          if (request !== usagesRequest.current) return;
          setUsages((current) => current && { ...current, searching: false });
          onError(errorMessage(error, t`查找用法失败`));
          return;
        }
      }
    })();
  };
  const closeUsages = () => {
    usagesRequest.current += 1;
    usagesAbort.current?.abort();
    if (!usages) return;
    setUsages(undefined);
    if (!wide) { setHistory(usages.history); void openPreview(usages.origin.path, usages.origin.line); }
  };
  const openUsage = (location: CodeLocation) => {
    if (wide && preview) jumpTo(location);
    else void openPreview(location.path, location.line, location.column);
  };

  /** ⌘-click: the definition, a choice among several, or the usages when it is the definition. */
  const goToDefinition = async (at: SymbolAt, point: { x: number; y: number }) => {
    const file = preview?.path;
    if (!file) return;
    here.current = { path: file, line: at.line };
    const request = ++definitionRequest.current;
    const signal = renew(definitionAbort);
    setNavigating(true);
    try {
      const { locations } = await api.definition(project.id, { path: file, ...at }, signal);
      if (request !== definitionRequest.current) return;
      if (!locations.length) toast.info(t`没有找到 ${at.word} 的定义`);
      else if (locations.some((location) => location.path === file && location.line === at.line)) findUsages(at);
      else if (locations.length === 1) jumpTo(locations[0]!);
      else setSymbolMenu({ at, ...point, definitions: locations });
    } catch (error) {
      if (request === definitionRequest.current) onError(errorMessage(error, t`无法跳转到定义`));
    } finally {
      if (request === definitionRequest.current) setNavigating(false);
    }
  };
  const onSymbol = (at: SymbolAt, intent: 'definition' | 'usages' | 'menu', point: { x: number; y: number }) => {
    if (preview) here.current = { path: preview.path, line: at.line };
    if (intent === 'definition') void goToDefinition(at, point);
    else setSymbolMenu({ at, ...point });
  };

  const openInEditor = (filePath: string, line?: number) => {
    void api.openInEditor(project.id, filePath, line).catch((error) => onError(errorMessage(error, t({ message: '无法在编辑器中打开', context: 'panels-open-in-editor-failed' }))));
  };

  const quickOpenHint = useShortcutHint('quickOpen');
  const revealInFinder = useRevealInFinder(project.id, onError);

  const copyPreviewContent = async (file: FilePreview) => {
    let text = file.content;
    if (file.truncated) {
      try {
        const response = await fetch(projectFileUrl(project.id, file.path), { credentials: 'same-origin' });
        if (!response.ok) throw new Error(response.statusText);
        text = await response.text();
      } catch { toast.error(t`无法读取完整的文件内容`); return; }
    }
    await copyWithToast(text, t`已复制文件内容`);
  };

  // Restore lightweight location (open tabs, preview file path and draft tabs) after the panel remounts.
  useEffect(() => {
    const pending = pendingRestore.current;
    if (!pending || pending.projectId !== project.id) return;
    pendingRestore.current = undefined;
    syncedProject.current = project.id;
    playedVideos.current.clear();
    justRestored.current = true;
    const saved = pending.saved;
    const restoredTabs = saved?.tabs ?? [];
    for (const file of restoredTabs) {
      playedVideos.current.add(file);
      fileTabs.open(file, file === saved?.temporaryTab && !fileDrafts.get(project.id, file) ? 'preview' : 'keep');
    }
    for (const draftPath of fileDrafts.pathsOf(project.id)) fileTabs.open(draftPath, 'keep');
    const incomingPreview = previewTarget && handledPreviewToken.current !== previewTarget.token;
    if (!incomingPreview && saved?.previewPath) {
      const mode: TabOpenMode = (restoredTabs.includes(saved.previewPath) && saved.temporaryTab !== saved.previewPath)
        || Boolean(fileDrafts.get(project.id, saved.previewPath)) ? 'keep' : 'preview';
      void openPreview(saved.previewPath, undefined, undefined, mode, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per project mount after layout reset
  }, [project.id]);

  // Persist lightweight paths so closing and reopening the desktop panel returns to the same folder/file.
  useEffect(() => {
    if (syncedProject.current !== project.id) return;
    if (justRestored.current) { justRestored.current = false; return; }
    const tabs = fileTabs.tabs.slice(0, WORKSPACE_PANE_BUDGET.maxTabsPerPane);
    const topLine = previewFilePath ? topLines.current.get(previewFilePath) : undefined;
    panelViewStates.set(project.id, {
      path,
      ...(previewFilePath !== undefined ? { previewPath: previewFilePath } : {}),
      ...(fileTabs.preview !== undefined ? { temporaryTab: fileTabs.preview } : {}),
      ...(topLine !== undefined ? { topLine } : {}),
      ...(tabs.length > 0 ? { tabs } : {}),
    });
  }, [project.id, path, previewFilePath, fileTabs.tabs, fileTabs.preview]);

  // An external preview request opens the file here and jumps to the requested line.
  // Clear it from UI state once consumed so a later remount cannot reopen a closed file.
  useEffect(() => {
    if (!previewTarget || handledPreviewToken.current === previewTarget.token) return;
    handledPreviewToken.current = previewTarget.token;
    if (ui.get().previewTarget?.token === previewTarget.token) ui.set({ previewTarget: undefined });
    void openPreview(previewTarget.path, previewTarget.line);
    // `token` is bumped on every request so clicking the same file twice still re-opens it.
  }, [previewTarget?.token, openPreview, ui]);

  // Entering fullscreen reveals the open file (or current folder) in the newly mounted tree,
  // and brings back the origin file when usages had replaced the preview in narrow mode.
  const wasWide = useRef(wide);
  useEffect(() => {
    const entered = wide && !wasWide.current;
    wasWide.current = wide;
    if (!entered) return;
    if (previewFilePath && !isExplicitFilePath(previewFilePath)) {
      setReveal((current) => ({ path: previewFilePath, token: (current?.token ?? 0) + 1 }));
    } else if (usages && previewPath === undefined) {
      void openPreview(usages.origin.path, usages.origin.line);
    } else if (path && !outsideDirectory) {
      setReveal((current) => ({ path, token: (current?.token ?? 0) + 1, expand: true }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only react to entering wide mode
  }, [wide]);

  const runSearch = async () => {
    const value = query.trim();
    if (!value) return;
    const request = ++searchRequest.current;
    searchScroll.current = 0;
    setSearching(true);
    try {
      if (searchMode === 'name') {
        const result = await api.find(project.id, value);
        if (request === searchRequest.current) setFound(Array.isArray(result) ? result : result.entries ?? []);
      } else {
        const result = await api.search(project.id, value, renew(searchAbort));
        if (request === searchRequest.current) setHits(result);
      }
    } catch (error) { if (request === searchRequest.current) onError(errorMessage(error, t`搜索失败`)); }
    finally { if (request === searchRequest.current) setSearching(false); }
  };

  // By name the answer comes from the server's file list in a moment, so it follows the typing, as a
  // "Go to File" does; content search reads files and waits for Enter.
  useEffect(() => {
    if (!searchOpen || searchMode !== 'name' || !query.trim()) return;
    const timer = window.setTimeout(() => void runSearch(), 150);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runSearch reads the same query and mode.
  }, [query, searchMode, searchOpen]);

  // Quick open (⌘P, Ctrl+P by default) goes to a file while the wide layout shows, as in VS Code; the browser's print stays elsewhere.
  useEffect(() => {
    if (!wide || !shown || !panelOpen) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || !matches(event, 'quickOpen')) return;
      // Another dialog or the terminal keeps its keys (e.g. Ctrl+P for previous history command).
      if (document.activeElement?.closest('[role="dialog"], [data-terminal]')) return;
      event.preventDefault();
      setQuickOpen('name');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [wide, shown, panelOpen]);

  const loadMore = () => {
    if (loading || !hasMore || paginationRequest.current !== undefined) return;
    const request = listingRequest.current;
    paginationRequest.current = request;
    setLoadingMore(true);
    void api.files(project.id, path, PAGE, entries.length).then((next) => {
      if (request !== listingRequest.current) return;
      const combined = [...entries, ...next.filter((entry) => !entries.some((item) => item.name === entry.name))];
      const more = next.length === PAGE;
      setDirectoryVisit(path, { entries: combined, hasMore: more, scrollTop: directoryVisits.current.get(path)?.scrollTop ?? 0 });
      setEntries(combined); setHasMore(more);
    }).catch((error) => { if (request === listingRequest.current) onError(errorMessage(error, t`无法加载更多`)); })
      .finally(() => { if (paginationRequest.current === request) { paginationRequest.current = undefined; setLoadingMore(false); } });
  };

  const refreshDirectory = () => {
    rememberScroll();
    listingRequest.current += 1; paginationRequest.current = undefined;
    setFetching(true); setLoadingMore(false); setRefreshToken((value) => value + 1);
  };

  const refreshFiles = () => {
    setPageReload((value) => value + 1);
    refreshDirectory();
    // Refreshing a page reached by a link keeps the site it was reached in.
    if (previewPath !== undefined && (!previewFailure || previewFailure.retry)) {
      const site = siteEntry;
      void openPreview(previewPath);
      setSiteEntry(site);
    }
  };

  const crumbs = path && !outsideDirectory ? path.split('/') : [];

  const favoritesRow = (current: string | undefined, pick: (folder: string) => void) => favorites.favorites.length > 0 && (
    // The project's favorite folders, a jump away from wherever the listing is.
    <div className="flex shrink-0 flex-wrap gap-1 px-3 pb-2" aria-label={t`收藏的文件夹`}>
      {favorites.favorites.map((favorite) => (
        <div key={favorite.id} className={cn('group/fav flex h-6 max-w-full items-center rounded-small bg-subtle text-xs max-md:h-11 no-hover:h-11', favorite.path === current && 'bg-active')}>
          <Tip label={favorite.exists ? favorite.path : t`${favorite.path}（不存在）`}>
            <span className="flex h-full min-w-0">
              <button type="button" disabled={!favorite.exists} onClick={() => pick(favorite.path)} className="flex h-full min-w-0 items-center gap-1 pl-1.5 pr-1 text-fg-2 hover:text-fg disabled:text-fg-4">
                <FavoriteStar className={cn('size-3', !favorite.exists && 'text-fg-4')} />
                <span className="min-w-0 max-w-32 truncate">{favoriteName(favorite)}</span>
                {!favorite.exists && <span className="shrink-0 text-2xs"><Trans>不存在</Trans></span>}
              </button>
            </span>
          </Tip>
          <FavoriteMenu favorite={favorite} store={favorites} triggerClassName="grid size-5 shrink-0 place-items-center rounded text-fg-3 opacity-0 hover:bg-hover hover:text-fg group-hover/fav:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 no-hover:size-11 no-hover:opacity-100" />
        </div>
      ))}
    </div>
  );

  /** A row's hover actions and its menu, for the listing and the tree alike. */
  const rowActions = (entry: FileEntry, full: string) => {
    const menuOpen = menuPath === full;
    const outside = isExplicitFilePath(full);
    const canOpen = !outside || entry.kind === 'file';
    return (
      <>
        {entry.kind === 'file' && (
          <>
            <span className={cn('shrink-0 text-2xs text-fg-3 transition-opacity group-hover/file:opacity-0 max-md:hidden', menuOpen && 'opacity-0', wide && 'hidden')}>{formatBytes(entry.size)}</span>
            <Tip label={t`引用到对话`}><button type="button" aria-label={t`引用到对话`} onClick={() => onReference({ path: full })} className={rowAction}><IconPlus className="size-3.5" /></button></Tip>
          </>
        )}
        <FileMenu
          projectId={project.id} root={project.cwd} path={full} kind={entry.kind}
          open={menuOpen} onOpenChange={(open) => setMenuPath(open ? full : undefined)}
          {...(entry.kind === 'file' ? { onReference: () => onReference({ path: full }) } : {})}
          {...(canOpen ? { onOpenInEditor: () => openInEditor(full) } : {})}
          {...(canOpen && revealInFinder ? { onRevealInFinder: () => revealInFinder(full) } : {})}
          {...(entry.kind === 'directory' && !outside ? { favorited: Boolean(favoriteAt(full)), onToggleFavorite: () => toggleFavorite(full) } : {})}
          writes={writable && !outside ? { onCreate: (kind) => void operations.create(kind, full), onRename: () => void operations.rename(full), onDelete: () => void operations.remove(full) } : undefined}
        />
      </>
    );
  };

  const openSearch = () => { rememberScroll(); focusSearch.current = true; usagesRequest.current += 1; setUsages(undefined); setSearchOpen(true); setMenuPath(undefined); };
  const listingPage = (
    <div className={cn('flex min-h-0 flex-1 flex-col', wide && usages && 'hidden')}>
      <div className="flex h-9 shrink-0 items-center gap-0.5 overflow-x-auto px-3 text-xs no-hover:h-11">
        {directoryUp !== undefined && <Button size="icon-xs" variant="quiet" aria-label={t`返回上级目录`} onClick={() => openDirectory(directoryUp)}><IconArrowLeft /></Button>}
        <button type="button" onClick={() => openDirectory('')} className={cn('shrink-0 rounded px-1 py-0.5 hover:bg-hover no-hover:min-h-11 no-hover:px-2', path ? 'text-fg-3' : 'font-medium text-fg')}>{project.name}</button>
        {outsideDirectory && <>
          <IconChevronRight className="size-3 shrink-0 text-fg-4" />
          <Tip label={path}><span className="min-w-0 truncate text-left font-medium text-fg [direction:rtl]"><bdi>{path}</bdi></span></Tip>
        </>}
        {crumbs.map((part, index) => (
          <span key={index} className="flex shrink-0 items-center gap-0.5">
            <IconChevronRight className="size-3 text-fg-4" />
            <button type="button" onClick={() => openDirectory(crumbs.slice(0, index + 1).join('/'))} className={cn('rounded px-1 py-0.5 hover:bg-hover no-hover:min-h-11 no-hover:px-2', index === crumbs.length - 1 ? 'font-medium text-fg' : 'text-fg-3')}>{part}</button>
          </span>
        ))}
        {path && !outsideDirectory && (
          <Tip label={favoriteAt(path) ? t`取消收藏此文件夹` : t`收藏此文件夹`}>
            <button type="button" aria-label={favoriteAt(path) ? t`取消收藏此文件夹` : t`收藏此文件夹`} aria-pressed={Boolean(favoriteAt(path))} onClick={() => toggleFavorite(path)} className="ml-auto grid size-6 shrink-0 place-items-center rounded text-fg-3 hover:bg-hover hover:text-fg max-md:size-10">
              {favoriteAt(path) ? <FavoriteStar /> : <IconStar className="size-3.5" />}
            </button>
          </Tip>
        )}
      </div>
      {favoritesRow(path, openDirectory)}
      <div ref={directoryListRef} onScroll={(event) => { const visit = directoryVisits.current.get(path); if (visit) visit.scrollTop = event.currentTarget.scrollTop; }} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {loading && !entries.length && <div className="flex justify-center py-10"><Spinner /></div>}
        {entries.map((entry) => {
          const full = entry.path;
          return (
            <div key={full} onContextMenu={(event) => { event.preventDefault(); setMenuPath(full); }} className={cn('group/file flex h-7 items-center gap-2 rounded-control px-2 hover:bg-hover max-md:h-11 max-md:px-1 no-hover:h-11', menuPath === full && 'bg-hover')}>
              <button type="button" onClick={() => entry.kind === 'directory' ? openDirectory(full) : void openPreview(full)} className="flex h-full min-w-0 flex-1 items-center gap-2 text-left text-sm text-fg">
                <FileIcon entry={entry} />
                <span className="truncate">{entry.name}</span>
                {entry.kind === 'directory' && favoriteAt(full) && <FavoriteStar className="size-3" />}
              </button>
              {rowActions(entry, full)}
            </div>
          );
        })}
        {hasMore && (
          <Button size="xs" variant="ghost" className="mx-2 mt-1" disabled={loading || loadingMore} onClick={loadMore}>{loadingMore ? <Trans>加载中…</Trans> : <Trans>加载更多</Trans>}</Button>
        )}
        {!loading && !entries.length && (listingFailure ? (
          <EmptyState title={listingFailure.title} description={listingFailure.description}>
            {listingFailure.retry && <Button variant="secondary" onClick={refreshDirectory}><IconRefreshCw /><Trans>重试</Trans></Button>}
          </EmptyState>
        ) : <EmptyState title={t`空目录`} />)}
      </div>
    </div>
  );

  /** Closing the shown tab shows the one viewed before it. */
  const closeTab = async (file: string) => {
    if (!await edit.discard(file)) return;
    editorSessions.drop(panelEditorKey(project.id, file));
    if (syncedProject.current !== project.id) return;
    const next = fileTabs.close(file);
    topLines.current.delete(file);
    if (file !== previewFilePathRef.current) return;
    if (next) void openPreview(next);
    else clearPreview();
  };
  /** Creating a file or a folder in [folder], where the server writes files. */
  const newMenu = (folder: string) => writable && !isExplicitFilePath(folder) && (
    <DropdownMenu>
      <OfflineActionTip offline={server.offline} reason={server.actionDisabledReason}>
        <Tip label={t`新建`} disabled={server.offline}><DropdownMenuTrigger asChild><Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={t`新建`} disabled={server.offline}><IconPlus /></Button></DropdownMenuTrigger></Tip>
      </OfflineActionTip>
      <DropdownMenuContent align="end" className="min-w-40">
        <DropdownMenuItem disabled={server.offline} onSelect={() => void operations.create('file', folder)}><IconFilePlus /><Trans>新建文件</Trans></DropdownMenuItem>
        <DropdownMenuItem disabled={server.offline} onSelect={() => void operations.create('directory', folder)}><IconFolderPlus /><Trans>新建文件夹</Trans></DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const locate = () => { if (previewFilePath) setReveal((current) => ({ path: previewFilePath, token: (current?.token ?? 0) + 1 })); };
  // Kept mounted under the usages, so what was open in it stays open.
  const treePage = (
    <div className={cn('flex min-h-0 flex-1 flex-col', (usages || outsideDirectory) && 'hidden')}>
      <div className="flex h-9 shrink-0 items-center gap-1 pl-3 pr-1.5">
        {allowOutsideRead && projectParentDir !== undefined && <Tip label={t`返回上级目录`}><Button size="icon-xs" variant="quiet" aria-label={t`返回上级目录`} onClick={() => openDirectory(projectParentDir)}><IconArrowLeft /></Button></Tip>}
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg-2">{project.name}</span>
        {newMenu('')}
        <Tip label={t`定位当前文件`}><Button size="icon-xs" variant="quiet" aria-label={t`定位当前文件`} disabled={!previewFilePath || isExplicitFilePath(previewFilePath)} onClick={locate}><IconTarget /></Button></Tip>
      </div>
      {favoritesRow(undefined, openDirectory)}
      <FileTree
        projectId={project.id} active={previewFilePath} reveal={reveal} refreshToken={refreshToken}
        icon={(entry, open) => <FileIcon entry={entry} {...(open !== undefined ? { open } : {})} />} actions={rowActions}
        onOpen={(file) => { if (file !== previewFilePath) void openPreview(file); }}
        onKeep={(file) => { if (file === previewFilePath) fileTabs.keep(file); else void openPreview(file, undefined, undefined, 'keep'); }}
        onContextMenu={setMenuPath} onError={onError}
      />
    </div>
  );

  const outsideFile = previewFilePath !== undefined && isExplicitFilePath(previewFilePath);
  const containingFolder = outsideFile && preview ? parentFilePath(preview.path) : undefined;
  const previewPage = previewFilePath !== undefined && (
    <div
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => { if (modifier(event) && event.key === '[' && history.length) { event.preventDefault(); back(); } }}
    >
      {historyFor?.projectId === project.id && historyFor.path === previewFilePath &&
        <FileHistoryDialog key={project.id + previewFilePath} projectId={project.id} path={previewFilePath}
          close={() => setHistoryFor(undefined)} onChanged={() => void openPreview(previewFilePath)} />}
      <div className="flex h-9 shrink-0 items-center gap-1 edge-b px-2 max-md:h-12 no-hover:h-12">
        {(!wide || history.length > 0) && <Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={history.length || usages ? t`返回` : searchOpen ? t`返回搜索结果` : t`返回文件列表`} onClick={wide ? back : goBack}><IconArrowLeft /></Button>}
        {/* Cut at its start, so the file's name stays. */}
        <Tip label={previewFilePath}><span className={cn('min-w-0 flex-1 truncate text-left font-mono text-xs text-fg-2 [direction:rtl]', wide && !history.length && 'pl-1')}><bdi>{previewFilePath}</bdi></span></Tip>
        <div className="flex shrink-0 items-center">
          {navigating && <Spinner className="mx-1.5" />}
          {edit.editing && edit.dirty && (
            <OfflineActionTip offline={server.offline} reason={server.actionDisabledReason}>
              <Tip label={edit.conflict ? t`覆盖保存` : t`保存`} {...(edit.conflict ? {} : { kbd: shortcutLabel('S') })} disabled={server.offline}>
                <Button size="xs" variant="primary" className="mx-1 max-md:h-10" disabled={server.offline} busy={edit.saving} onClick={() => void edit.save(edit.conflict)}>{edit.conflict ? <Trans>覆盖保存</Trans> : <Trans>保存</Trans>}</Button>
              </Tip>
            </OfflineActionTip>
          )}
          {edit.editable && viewAs === undefined && (
            <Tip label={edit.editing ? t`结束编辑` : t`编辑`}>
              <Button size="icon-xs" variant="quiet" className={cn('max-md:size-10', edit.editing && 'bg-active text-fg')} aria-label={edit.editing ? t`结束编辑` : t`编辑`} aria-pressed={edit.editing} onClick={() => { if (edit.editing) void edit.stop(); else { fileTabs.keep(previewFilePath); setRendered(false); edit.start(); } }}><IconPencilLine /></Button>
            </Tip>
          )}
          {renderable && preview && !preview.image && !preview.binary && !edit.editing && (
            <Tip label={rendered ? t`显示源码` : t({ message: '渲染预览', context: 'panels-render-preview-toggle' })}>
              <Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={rendered ? t`显示源码` : t({ message: '渲染预览', context: 'panels-render-preview-toggle' })} aria-pressed={rendered} onClick={() => setRendered((value) => !value)}>
                {rendered ? <IconFileCode2 /> : <IconEye />}
              </Button>
            </Tip>
          )}
          {containingFolder !== undefined && allowOutsideRead && <Tip label={t`打开所在文件夹`}>
            <Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={t`打开所在文件夹`} onClick={() => openDirectory(containingFolder)}><IconFolderOpen /></Button>
          </Tip>}
          {preview && <OpenFileBesideButton
            file={{ projectId: project.id, path: previewFilePath, view: 'code', line: jump?.line ?? topLines.current.get(previewFilePath) }}
            onOpened={onClose}
          />}
          {preview && <Tip label={t`引用整个文件`}><Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={t`引用整个文件`} onClick={() => onReference({ path: previewFilePath })}><IconPlus /></Button></Tip>}
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={t`更多操作`}><IconEllipsis /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-48">
              {!outsideFile && !project.system && !edit.editing && <DropdownMenuItem disabled={server.offline}
                onSelect={() => setHistoryFor({ projectId: project.id, path: previewFilePath })}>
                <IconHistory /><Trans>文件历史</Trans>
              </DropdownMenuItem>}
              {preview && <>
                <DropdownMenuItem onSelect={() => openInEditor(previewFilePath)}><IconSquareArrowOutUpRight /><Trans>在编辑器中打开</Trans></DropdownMenuItem>
                {revealInFinder && <DropdownMenuItem onSelect={() => revealInFinder(previewFilePath)}><IconFolder /><Trans>在 Finder 中显示</Trans></DropdownMenuItem>}
                <DropdownMenuItem onSelect={() => openProjectFile(project.id, previewFilePath)}><IconExternalLink /><Trans>在新标签页打开</Trans></DropdownMenuItem>
                <DropdownMenuItem onSelect={() => downloadProjectFile(project.id, previewFilePath)}><IconDownload /><Trans>下载</Trans></DropdownMenuItem>
              </>}
              {preview && !preview.binary && <DropdownMenuItem onSelect={() => void copyPreviewContent(preview)}><IconCopy /><Trans>复制文件内容</Trans></DropdownMenuItem>}
              {preview && !edit.editing && <DropdownMenuSeparator />}
              {preview && !edit.editing && viewAs !== undefined && preview.hash && <DropdownMenuItem onSelect={() => setViewAs(undefined)}><IconEye /><Trans>返回预览</Trans></DropdownMenuItem>}
              {preview && !edit.editing && !preview.binary && viewAs !== 'tail' && <DropdownMenuItem onSelect={() => setViewAs('tail')}><IconArrowDownToLine /><Trans>查看末尾</Trans></DropdownMenuItem>}
              {preview && !edit.editing && viewAs !== 'hex' && <DropdownMenuItem onSelect={() => setViewAs('hex')}><IconBinary /><Trans>以十六进制查看</Trans></DropdownMenuItem>}
              {preview && !edit.editing && fileViews.filter((view) => view.id !== viewAs).map((view) => {
                const Icon = viewIcon(view);
                return <DropdownMenuItem key={view.id} onSelect={() => setViewAs(view.id)}><Icon />{view.title}</DropdownMenuItem>;
              })}
              {preview && <DropdownMenuSeparator />}
              <DropdownMenuItem onSelect={() => void copyWithToast(previewFilePath, t`已复制路径`)}><IconCopy /><Trans>复制路径</Trans></DropdownMenuItem>
              {!outsideFile && <DropdownMenuItem onSelect={() => void copyWithToast(absolutePath(project.cwd, previewFilePath), t`已复制绝对路径`)}><IconCopy /><Trans>复制绝对路径</Trans></DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {!preview ? previewFailure ? (
        <EmptyState title={previewFailure.title} description={previewFailure.description}>
          {previewFailure.retry && <Button variant="secondary" onClick={() => void openPreview(previewFilePath)}><IconRefreshCw /><Trans>重试</Trans></Button>}
        </EmptyState>
      ) : (
        <div className="flex justify-center py-10"><Spinner /></div>
      ) : pluginFileView ? (
        <PluginView entry={pluginFileView} projectId={project.id} path={preview.path} visible={panelOpen && shown} />
      ) : viewAs === 'hex' ? (
        <HexView key={preview.path} url={projectFileUrl(project.id, preview.path)} size={preview.size} />
      ) : viewAs === 'tail' ? (
        <TailView
          key={preview.path} url={projectFileUrl(project.id, preview.path)} preview={preview} active={panelOpen && shown}
          render={(tail) => <Suspense fallback={previewFallback}><CodeView preview={tail} onReference={onReference} /></Suspense>}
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
        <MediaPreview
          key={`${project.id}:${preview.path}:${preview.hash}`}
          title={preview.path.split('/').at(-1) ?? t`文件预览`}
          url={projectFileUrl(project.id, preview.path)}
          kind={mediaKind}
          visible={panelOpen && shown}
          claimAutoplay={() => {
            if (playedVideos.current.has(preview.path)) return false;
            playedVideos.current.add(preview.path);
            return true;
          }}
          onDownload={() => downloadProjectFile(project.id, preview.path)}
        />
      ) : showingRendered && preview.render?.kind === 'pdf' ? (
        panelOpen && shown && (
          <PdfPreview
            key={`${project.id}:${preview.path}:${preview.hash}`}
            title={preview.path.split('/').at(-1) ?? t`文件预览`}
            url={projectFileUrl(project.id, preview.path)}
            size={preview.size}
            onDownload={() => downloadProjectFile(project.id, preview.path)}
          />
        )
      ) : showingRendered ? (
        // A project page keeps its folder, so its links, styles and scripts load; the shared
        // renderer would keep only what is inline.
        isHtmlPath(preview.path) ? (
          <HtmlPagePreview key={siteEntry ?? preview.path} projectId={project.id} site={siteEntry ?? preview.path} path={preview.path} version={preview.hash} reload={pageReload} title={preview.path.split('/').at(-1) ?? t`HTML 预览`} onNavigate={(page) => void followPage(page)} />
        ) : (
          <ContentPreview
            key={`${preview.path}:${preview.hash ?? ''}`}
            title={preview.path.split('/').at(-1) ?? t`文件预览`}
            url={`${projectFileUrl(project.id, preview.path)}&render=preview&${previewTheme}`}
            onDownload={() => downloadProjectFile(project.id, preview.path)}
            // The passage itself, and where it is from: a quote carries no path of its own.
            onQuote={sessionId ? (text) => { if (!quoteIntoComposer(sessionId, `${text}\n\n— ${preview.path}`)) onReference({ path: preview.path }); } : undefined}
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
              {/* Under the sentence: beside it, the panel's 380 leaves the sentence a few characters a line. */}
              <div className="mt-2 flex flex-wrap gap-1">
                <Button size="xs" variant="secondary" aria-pressed={edit.comparing} onClick={() => edit.setComparing((value) => !value)}>{edit.comparing ? <Trans>收起比较</Trans> : <Trans>比较</Trans>}</Button>
                <Button size="xs" variant="ghost" onClick={() => void edit.takeDisk()}><Trans>用磁盘上的版本</Trans></Button>
              </div>
            </Notice>
          )}
          <Suspense fallback={previewFallback}><CodeView
            preview={preview} text={edit.text} editing={edit.editing} original={edit.original} stateKey={panelEditorKey(project.id, preview.path)}
            target={jump?.path === preview.path ? jump : undefined} onReference={onReference} onSymbol={onSymbol} onTopLine={(line) => rememberTopLine(preview.path, line)}
            onChange={edit.change} onSave={() => { if (server.offline) { onError(server.actionDisabledReason); return; } void edit.save(); }} onEscape={edit.escape}
          /></Suspense>
          {preview.truncated && (
            <div className="flex shrink-0 items-center gap-2 edge-t px-4 py-1.5 text-xs text-fg-3">
              <span className="min-w-0 flex-1"><Trans>文件过大，仅显示前一部分</Trans></span>
              <Button size="xs" variant="ghost" onClick={() => setViewAs('tail')}><IconArrowDownToLine /><Trans>查看末尾</Trans></Button>
            </div>
          )}
        </>
      )}
    </div>
  );

  const searchPage = (
    <div className="flex min-h-0 flex-1 flex-col">
      <form className="flex shrink-0 flex-col gap-2 p-3" onSubmit={(event) => { event.preventDefault(); void runSearch(); }}>
        <label className="relative flex items-center">
          <IconSearch className="pointer-events-none absolute left-2.5 size-3.5 text-fg-4" />
          <input autoFocus={focusSearch.current} value={query} onChange={(event) => { searchRequest.current += 1; searchScroll.current = 0; setSearching(false); setQuery(event.target.value); if (searchMode === 'content' || !event.target.value.trim()) setFound(undefined); setHits(undefined); }} placeholder={searchMode === 'name' ? t`按文件名查找` : t`搜索文件内容`} className="h-8 w-full rounded-control border border-line-strong bg-elevated pl-8 pr-2.5 text-sm text-fg outline-none placeholder:text-fg-4 focus:border-accent focus:ring-3 focus:ring-accent/15" />
        </label>
        <Segmented size="xs" value={searchMode} onChange={(value) => { searchRequest.current += 1; searchScroll.current = 0; setSearching(false); setSearchMode(value); setFound(undefined); setHits(undefined); }} ariaLabel={t`搜索方式`} options={[{ value: 'name', label: t`文件名` }, { value: 'content', label: t`内容` }]} />
      </form>
      <div ref={searchListRef} onScroll={(event) => { searchScroll.current = event.currentTarget.scrollTop; }} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {searching && (searchMode === 'content' || !found) && <div className="flex justify-center py-8"><Spinner /></div>}
        {searchMode === 'name' && !query.trim() && recent.byRecency.length > 0 && (
          <>
            <div className="px-2 pb-1 pt-1 text-xs text-fg-4"><Trans>最近查看</Trans></div>
            {recent.byRecency.map(({ path: file }) => {
              const { name, dir } = splitPath(file);
              return (
                <Tip key={file} label={file}>
                  <button type="button" onClick={() => void openPreview(file)} className="flex min-h-8 w-full items-center gap-2 rounded-control px-2 text-left hover:bg-hover max-md:min-h-12 no-hover:min-h-12">
                    <FileIcon entry={{ kind: 'file', name }} />
                    <span className="shrink-0 truncate text-sm text-fg-2">{name}</span>
                    <DirectoryHint dir={dir} />
                  </button>
                </Tip>
              );
            })}
          </>
        )}
        {/* Typing keeps the last names until the next ones arrive. */}
        {searchMode === 'name' && found?.map((entry) => (
          <Tip key={entry.path} label={entry.path}>
            <button type="button" onClick={() => entry.kind === 'directory' ? openDirectory(entry.path) : void openPreview(entry.path)} className={cn('flex min-h-8 w-full items-center gap-2 rounded-control px-2 text-left hover:bg-hover max-md:min-h-12 max-md:py-1.5 no-hover:min-h-12', wide && entry.path === previewFilePath && 'bg-active hover:bg-active')}>
              <span className="shrink-0"><FileIcon entry={entry} /></span>
              <span className={cn('flex min-w-0 flex-1 items-center gap-2 max-md:flex-col max-md:items-stretch max-md:gap-0.5', wide && 'flex-col items-stretch gap-0')}>
                <span className="min-w-0 shrink-0 truncate text-sm text-fg-2 max-md:shrink"><Matched text={entry.name} query={query} /></span>
                {/* The directory, cut at its start: its last folders tell same-named files apart. */}
                <span className="min-w-0 truncate text-left font-mono text-2xs text-fg-3 [direction:rtl]"><bdi>{entry.path.slice(0, Math.max(0, entry.path.length - entry.name.length - 1))}</bdi></span>
              </span>
            </button>
          </Tip>
        ))}
        {!searching && searchMode === 'content' && hits?.map((hit, index) => (
          <div key={`${hit.path}:${hit.line}:${index}`} className="group/hit flex flex-col gap-0.5 rounded-control px-2 py-1.5 hover:bg-hover">
            <div className="flex items-center gap-1">
              <button type="button" onClick={() => void openPreview(hit.path, hit.line)} className="min-w-0 truncate text-left font-mono text-2xs text-fg-3 hover:text-accent">{hit.path}:{hit.line}</button>
              <span className="ml-auto flex shrink-0 items-center opacity-0 transition-opacity pointer-events-none group-hover/hit:opacity-100 group-hover/hit:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto no-hover:opacity-100 no-hover:pointer-events-auto">
                <Tip label={t`引用到对话`}><button type="button" aria-label={t`引用到对话`} onClick={() => onReference(hit)} className="grid size-5 place-items-center rounded text-fg-3 hover:bg-active hover:text-fg no-hover:size-11"><IconPlus className="size-3.5" /></button></Tip>
                <Tip label={t`在编辑器中打开`}><button type="button" aria-label={t`在编辑器中打开`} onClick={() => openInEditor(hit.path, hit.line)} className="grid size-5 place-items-center rounded text-fg-3 hover:bg-active hover:text-fg no-hover:size-11"><IconSquareArrowOutUpRight className="size-3" /></button></Tip>
              </span>
            </div>
            <code className="truncate font-mono text-xs text-fg">{hit.text.trim()}</code>
          </div>
        ))}
        {!searching && ((searchMode === 'name' && found && !found.length) || (searchMode === 'content' && hits && !hits.length)) && <EmptyState title={t`没有找到匹配项`} />}
      </div>
    </div>
  );

  const usagesPage = usages && (() => {
    const groups = new Map<string, CodeLocation[]>();
    for (const location of usages.locations) { const group = groups.get(location.path); if (group) group.push(location); else groups.set(location.path, [location]); }
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex h-9 shrink-0 items-center gap-1.5 edge-b px-2 max-md:h-12 no-hover:h-12">
          <Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={t`关闭`} onClick={closeUsages}>{wide ? <IconX /> : <IconArrowLeft />}</Button>
          <span className="min-w-0 truncate font-mono text-xs font-medium text-fg">{usages.word}</span>
          {(usages.locations.length > 0 || !usages.searching) && <span className="shrink-0 text-2xs tabular-nums text-fg-3">{usages.locations.length}{usages.complete || usages.searching ? '' : '+'}</span>}
          {usages.searching && <Spinner className="ml-auto mr-1" />}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
          {[...groups].map(([file, locations]) => {
            const { name, dir } = splitPath(file);
            return (
              <div key={file} className="pt-2">
                <Tip label={file}>
                  <div className="flex h-6 min-w-0 items-center gap-1.5 px-1.5 text-xs">
                    <span className="shrink-0 truncate font-medium text-fg-2">{name}</span>
                    <span className="min-w-0 truncate font-mono text-2xs text-fg-4 [direction:rtl]"><bdi>{dir}</bdi></span>
                  </div>
                </Tip>
                {locations.map((location) => (
                  <button key={`${location.line}:${location.column}`} type="button" onClick={() => openUsage(location)} className={cn('flex w-full min-w-0 items-baseline gap-2 rounded px-1.5 py-0.5 text-left hover:bg-hover max-md:py-2', wide && jump?.path === location.path && jump.line === location.line && 'bg-active hover:bg-active')}>
                    <span className="w-9 shrink-0 text-right font-mono text-2xs tabular-nums text-fg-4">{location.line}</span>
                    <Occurrence location={location} word={usages.word} />
                  </button>
                ))}
              </div>
            );
          })}
          {!usages.searching && !usages.locations.length && <EmptyState title={t`没有找到用法`} />}
        </div>
      </div>
    );
  })();

  const narrowPage = previewPath !== undefined ? previewPage : usagesPage || (searchOpen ? searchPage : listingPage);

  return (
    <OverlayScopeContext.Provider value={overlay.scope}>
      {headerSlot && shown && createPortal(
        <>
        {wide && <Tip label={t`搜索文件`} kbd={quickOpenHint}><Button size="icon-xs" variant="quiet" aria-label={t`搜索文件`} onClick={() => setQuickOpen('name')}><IconSearch /></Button></Tip>}
        {!wide && previewPath === undefined && <Tip label={searchOpen ? t`返回文件列表` : t`搜索文件`}><Button size="icon-xs" variant="quiet" className={cn('max-md:size-10', searchOpen && 'bg-active text-fg')} aria-label={searchOpen ? t`返回文件列表` : t`搜索文件`} onClick={() => { if (searchOpen) goBack(); else openSearch(); }}>{searchOpen ? <IconArrowLeft /> : <IconSearch />}</Button></Tip>}
        {!wide && previewPath === undefined && !searchOpen && !usages && newMenu(path)}
        {!wide && previewPath === undefined && !searchOpen && !usages && !outsideDirectory && <Tip label={path ? t`下载此文件夹（ZIP）` : t`下载整个项目（ZIP）`}><Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={t`下载文件夹`} onClick={() => void downloadProjectFolder(project.id, path)}><IconDownload /></Button></Tip>}
        {(wide || !searchOpen || previewPath !== undefined) && (!previewFailure || previewFailure.retry || wide) && <Tip label={t`刷新`}><Button size="icon-xs" variant="quiet" className="max-md:size-10" aria-label={t`刷新`} onClick={refreshFiles}><IconRefreshCw /></Button></Tip>}
        </>,
        headerSlot,
      )}

      {shown && (wide ? (
        <div className="flex min-h-0 flex-1">
          <div ref={treeColumn} className="relative flex shrink-0 flex-col edge-r" style={{ width: treeWidth }}>
            {treePage}{outsideDirectory && listingPage}{usagesPage}
            <ResizeHandle
              axis="x" grow={1} value={treeWidth} min={TREE_WIDTH.min} max={TREE_WIDTH.max} label={t`调整文件树宽度`} className="absolute inset-y-0 -right-1 w-2"
              onPreview={(width) => { if (treeColumn.current) treeColumn.current.style.width = `${width}px`; }}
              onChange={settleTreeWidth} onReset={() => settleTreeWidth(TREE_WIDTH.default)}
            />
          </div>
          <div className="flex min-w-0 flex-1 flex-col">
            {fileTabs.tabs.length > 0 && (
              <EditorTabs
                files={fileTabs.tabs}
                active={previewFilePath}
                preview={fileTabs.preview}
                dirty={drafts}
                onOpen={(file) => { if (file !== previewFilePath) void openPreview(file); }}
                onKeep={fileTabs.keep}
                onClose={(file) => void closeTab(file)}
              />
            )}
            {previewPage || (quickOpenHint && <div className="m-auto text-sm text-fg-4"><Trans>按 {quickOpenHint} 搜索文件</Trans></div>)}
          </div>
        </div>
      ) : narrowPage)}

      {wide && shown && (
        <QuickOpen
          open={quickOpen !== undefined} onOpenChange={(open) => { if (!open) setQuickOpen(undefined); }} mode={quickOpen ?? 'name'}
          projectId={project.id} recent={recent.byRecency.map((file) => file.path)} current={previewFilePath}
          onOpenFile={(file, line) => void openPreview(file, line)} onShowFolder={openDirectory} onError={onError}
        />
      )}

      {/* The identifier menu and the choice among several definitions, at the pointer. */}
      <DropdownMenu open={Boolean(symbolMenu)} onOpenChange={(open) => { if (!open) setSymbolMenu(undefined); }}>
        {/* In the body: the panel is a containing block of its own, and the point is the window's. */}
        {createPortal(<DropdownMenuTrigger asChild><span aria-hidden className="pointer-events-none fixed size-0" style={{ left: symbolMenu?.x ?? 0, top: symbolMenu?.y ?? 0 }} /></DropdownMenuTrigger>, document.body)}
        <DropdownMenuContent align="start" className="min-w-52 max-w-[32rem]">
          {symbolMenu?.definitions ? symbolMenu.definitions.map((location) => {
            const { name, dir } = splitPath(location.path);
            return (
              <DropdownMenuItem key={`${location.path}:${location.line}`} onSelect={() => jumpTo(location)} title={`${location.path}:${location.line}`}>
                <IconFileCode2 />
                <span className="shrink-0">{name}</span>
                <span className="min-w-0 truncate font-mono text-2xs text-fg-3 [direction:rtl]"><bdi>{dir}</bdi></span>
                <span className="ml-auto shrink-0 pl-2 font-mono text-2xs tabular-nums text-fg-4">{location.line}</span>
              </DropdownMenuItem>
            );
          }) : symbolMenu && preview && (
            <>
              <DropdownMenuItem onSelect={() => void goToDefinition(symbolMenu.at, symbolMenu)}><IconCornerUpRight /><Trans>跳转到定义</Trans><span className="ml-auto pl-4 text-2xs text-fg-4">{isApplePlatform ? t`⌘ 点击` : t`Ctrl 点击`}</span></DropdownMenuItem>
              <DropdownMenuItem onSelect={() => findUsages(symbolMenu.at)}><IconSearch /><Trans>查找用法</Trans></DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => { const text = preview.content.split('\n')[symbolMenu.at.line - 1] ?? ''; onReference({ path: preview.path, line: symbolMenu.at.line, text }); }}><IconPlus /><Trans>引用这一行</Trans></DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void copyWithToast(symbolMenu.at.word, t`已复制`)}><IconCopy /><Trans>复制</Trans></DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </OverlayScopeContext.Provider>
  );
}

/** A usage's line, trimmed, with the occurrence at its column set apart. */
function Occurrence({ location, word }: { location: CodeLocation; word: string }) {
  const at = location.column - 1;
  const found = location.text.slice(at, at + word.length) === word;
  const before = found ? location.text.slice(0, at).trimStart() : location.text.trim();
  return (
    <code className="min-w-0 truncate whitespace-pre font-mono text-xs text-fg-2">
      {before}{found && <><span className="rounded-piece bg-accent-soft text-fg">{word}</span>{location.text.slice(at + word.length)}</>}
    </code>
  );
}
