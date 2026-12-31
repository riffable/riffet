import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CODE_INDEX_BUDGET, type CodeIndexStatus, type CodeModule, type CodeOutline, type GitLineChange } from '@contracts';
import {
  EmptyState, useCanWrite, useDirtyPaths, useMessages, usePluginHost, useProjects, useProjectViews, useServers,
  type CodeFileEditState, type CodeFileTarget, type CodeIndent, type CodeMenuAt, type CodeSymbolAt, type MenuEntry, type ViewProps,
} from '@riffet/plugin-web';
import { AgentWindow } from './AgentWindow';
import { BranchWidget } from './BranchWidget';
import { BreadcrumbDirMenu } from './BreadcrumbDirMenu';
import { CommitPane } from './CommitPane';
import { DefinitionPeek } from './DefinitionPeek';
import { DiffTabView } from './DiffTab';
import { type DiffTab, diffKey, isDiffKey, parseDiff } from './diffTabs';
import { GitLogPanel } from './GitLogPanel';
import { blameMenu, changeMenu, codeMenu, declarationMenu, type EditorCommand, fileMenu, folderMenu, lineMenu, type MenuActions, tidy } from './menus';
import { cn } from './cn';
import {
  clampSplitRatio, codeApi, type CodeApi, dirName, fileName, LAYOUT, type Layout, loadLayout, loadSaved, MAX_RECENT, projectPath, rememberProject, savedProject, SPLIT_RATIO, storeLayout, storeSaved,
  TEXT_OPTIONS, type Saved, type TextOptions,
} from './data';
import { EditorStatus } from './EditorStatus';
import { EditorTabs } from './EditorTabs';
import { useNavHistory, type Spot } from './history';
import { IndexStatus } from './IndexStatus';
import { KindMark } from './Kind';
import { catalogs } from './messages';
import { FileStructureDialog, Outline, scopeAt } from './Outline';
import { ResultsPanel } from './ResultsPanel';
import { scopeDir, SearchDialog, type Place, type SearchTab, type StudioAction } from './SearchDialog';
import { clearHoverPreviewCache, SymbolHoverCard } from './SymbolHoverCard';
import { moduleTree, useTree, type TreeMode, type TreeNode } from './tree';
import { ToolStripe, type ToolWindow, useMedia, useToolWindows, WindowHeader, windowMenu } from './toolWindows';
import { ProjectWindow } from './ProjectWindow';
import { useFindSessions } from './useFindSessions';
import { useGit } from './useGit';
import { changePaths, useVcs } from './useVcs';

const isApple = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = isApple ? '⌘' : 'Ctrl+';
const ALT = isApple ? '⌥' : 'Alt+';
const SHIFT = isApple ? '⇧' : 'Shift+';
const KEYS = {
  everywhere: '⇧⇧', classes: `${MOD}O`, files: `${MOD}${SHIFT}O`, symbols: `${MOD}${ALT}O`, text: `${MOD}${SHIFT}F`, find: `${MOD}F`, recent: `${MOD}E`, line: `${MOD}L`,
  back: isApple ? '⌘[' : 'Alt+←', forward: isApple ? '⌘]' : 'Alt+→', declaration: 'F12', usages: `${ALT}F7`, structure: `${MOD}F12`, foldAll: `${MOD}${SHIFT}-`, unfoldAll: `${MOD}${SHIFT}=`,
  commitWindow: `${ALT}0`, push: `${MOD}${SHIFT}K`, nextDiff: 'F7', terminal: isApple ? '⌃`' : 'Ctrl+`',
  save: `${MOD}S`, saveAll: `${MOD}${SHIFT}S`, undo: `${MOD}Z`, redo: isApple ? '⇧⌘Z' : 'Ctrl+Y', comment: `${MOD}/`, selectNext: `${MOD}D`, wrap: `${ALT}Z`, split: `${MOD}\\`,
};
const PANES = { tree: { min: 180, max: 640 }, outline: { min: 180, max: 720 }, results: { min: 120, max: 720 } };
/** The narrowest the right area is drawn while it shows a conversation or another plugin's view: those are made for the side panel's 320 and up. */
const TOOL_MIN = 340;
/** Renewed well within the server's `watchMs`, so a slow request does not let a build in sight lapse. */
const INDEX_WATCH_MS = CODE_INDEX_BUDGET.watchMs / 3;
/** How often the status is asked for while its details are open. */
const INDEX_DETAIL_MS = 1_000;
/** The longest gap between the two presses of a double Shift. */
const DOUBLE_SHIFT_MS = 350;
/** Closed tabs Reopen Closed Tab can bring back. */
const CLOSED_KEPT = 20;
const NARROW = '(max-width: 767px)';
const coarsePointer = () => typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
const renamePath = (path: string, from: string, to: string) => (path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : path);
const underPath = (path: string, target: string) => path === target || path.startsWith(`${target}/`);
const dedupe = (items: readonly string[]) => {
  const seen = new Set<string>();
  return items.filter((item) => (seen.has(item) ? false : (seen.add(item), true)));
};

type Menu = { at: { x: number; y: number }; entries: MenuEntry[] };
/** What an area shows instead of a window this project does not offer. */
const WINDOW_FALLBACK = { left: 'project', right: 'structure' } as const;
/** How a file is opened: in the preview tab (a single click in the tree or the results), or in a tab that stays. */
type Opening = 'preview' | 'keep';
type PaneId = 'main' | 'split';

/**
 * Studio: a project as an IDE window lays it out (docs/CODE-STUDIO-LAYOUT.md). Open files and diffs as tabs
 * (with an optional side-by-side split) in the middle; tool windows in three areas around them, opened from
 * two icon stripes: Project and Changes on the left, Agent, Structure and other plugins' views on the right,
 * Find, Git and Terminal at the bottom. The branch and its Git commands sit in the page header.
 * Desktop opens writable UTF-8 files ready to edit (multi-cursor, auto-closing brackets, language comments,
 * indentation, shared drafts, optimistic-hash save with inline conflict merge, and tree CRUD with undo),
 * while touch devices default to read-only with a lock toggle.
 */
export default function CodeStudio({ context, header: Header, headerActions: HeaderActions }: ViewProps) {
  const host = usePluginHost();
  const { ui } = host;
  const m = useMessages(catalogs);
  // Work on the server (the index build, searches, blame) runs only while the page is in sight: hidden in the app or in a background tab, it is stopped.
  const shown = useShown(context.visible);
  const all = useProjects();
  // The user's own projects: the app's quick chat, assistant and task folders are not code to browse.
  const projects = useMemo(() => all.filter((item) => !item.system && !item.archivedAt), [all]);
  const [projectId, setProjectId] = useState<string | undefined>(() => savedProject());
  const project = projects.find((item) => item.id === projectId) ?? projects[0];
  // The server and the project are chosen apart (one list of every server's projects is slow to scan), in the page header.
  const servers = useServers();
  const serverOf = host.sessions.serverOf;
  const selfId = servers.find((item) => item.self)?.id ?? '';
  const homeOf = useCallback((id: string) => serverOf?.(id) ?? selfId, [serverOf, selfId]);
  const serverId = project ? homeOf(project.id) : selfId;
  const onServer = useMemo(() => projects.filter((item) => homeOf(item.id) === serverId), [projects, homeOf, serverId]);
  const chooseProject = (id: string) => { setProjectId(id); rememberProject(id, homeOf(id)); };
  /** Any folder on a server, opened as a project (the app's chooser registers it if it is not one yet). */
  const openFolder = (server = serverId) => {
    const sameServer = project && homeOf(project.id) === server;
    void host.sessions.openDirectory?.({ ...(server && server !== selfId ? { server } : {}), ...(sameServer ? { initialPath: project.cwd } : {}) }).then((id) => { if (id) chooseProject(id); });
  };
  const chooseServer = (id: string) => {
    const remembered = savedProject(id);
    const next = projects.find((item) => item.id === remembered && homeOf(item.id) === id) ?? projects.find((item) => homeOf(item.id) === id);
    // A server with no project yet starts at its folders.
    if (next) chooseProject(next.id); else openFolder(id);
  };
  // A linked server by the name the user gave its link (the alias is its short code); this one by its own name.
  const serverName = (id: string) => servers.find((item) => item.id === id)?.name ?? id;
  // One client per project: reads, the tree and the index status start over only when the project changes.
  const request = useRef(host.request);
  request.current = host.request;
  const projectKey = project?.id;
  const api = useMemo(() => (projectKey ? codeApi(() => request.current, projectKey) : undefined), [projectKey]);
  const scope = `${context.serviceId}:${project?.id ?? ''}`;

  // ── Shared workspace editing state ────────────────────────────────────────
  const canWrite = useCanWrite();
  const dirtyPaths = useDirtyPaths(project?.id);
  const dirtySet = useMemo(() => new Set(dirtyPaths), [dirtyPaths]);
  const [readOnly, setReadOnly] = useState(coarsePointer);
  const [indentByPath, setIndentByPath] = useState<Record<string, CodeIndent>>({});
  const [mainEdit, setMainEdit] = useState<CodeFileEditState>();
  const [splitEdit, setSplitEdit] = useState<CodeFileEditState>();
  const [focusedPane, setFocusedPane] = useState<PaneId>('main');
  const [savingAll, setSavingAll] = useState(false);

  const history = useNavHistory();
  const [saved, setSaved] = useState<Saved>(() => loadSaved(scope));
  const clearFindRef = useRef<() => void>(undefined);
  useEffect(() => {
    const loaded = loadSaved(scope);
    tops.current = new Map(Object.entries(loaded.positions ?? {}));
    setSaved(loaded); setTarget(undefined); setSplitTarget(undefined); clearFindRef.current?.(); setIndentByPath({}); setMainEdit(undefined); setSplitEdit(undefined); setFocusedPane('main'); history.clear();
    // What the Git and Changes windows were asked about belongs to the project left.
    setGitLog({}); setGitSelect(undefined); setPushOpen(false); setCommitOnly(undefined);
  }, [scope]); // eslint-disable-line react-hooks/exhaustive-deps
  const update = useCallback((patch: Partial<Saved>) => setSaved((previous) => { const next = { ...previous, ...patch }; storeSaved(scope, next); return next; }), [scope]);
  const mode: TreeMode = saved.mode ?? 'modules';
  const activeTab = saved.active && saved.tabs.includes(saved.active) ? saved.active : saved.tabs.at(-1);
  // A diff tab is not a file: what reads "the open file" (outline, blame, path bar) sees none while one is shown.
  const activeDiff = parseDiff(activeTab);
  const active = activeDiff ? undefined : activeTab;
  const preview = saved.preview && saved.tabs.includes(saved.preview) ? saved.preview : undefined;
  const pinnedSet = useMemo(() => new Set((saved.pinned ?? []).filter((tab) => saved.tabs.includes(tab))), [saved.pinned, saved.tabs]);
  const splitFile = saved.split;
  const autoLocate = Boolean(saved.autoLocate);

  // Editing a preview tab promotes it immediately so the next single click in the tree does not replace it.
  useEffect(() => { if (preview && dirtySet.has(preview)) update({ preview: undefined }); }, [preview, dirtySet, update]);
  useEffect(() => { if (!splitFile) { setSplitEdit(undefined); setFocusedPane('main'); } }, [splitFile]);

  // ── Layout ────────────────────────────────────────────────────────────────
  const [layout, setLayoutState] = useState<Layout>(loadLayout);
  const resize = (patch: Partial<Layout>) => setLayoutState((previous) => ({ ...previous, ...patch }));
  const keepLayout = (patch: Partial<Layout>) => setLayoutState((previous) => { const next = { ...previous, ...patch }; storeLayout(next); return next; });
  const toggleWrap = useCallback(() => keepLayout({ wordWrap: !layout.wordWrap }), [layout.wordWrap]);
  // On a phone there are no areas: the tool window chosen covers the page until a file is opened from it.
  const isNarrow = useMedia(NARROW);
  const [cover, setCover] = useState<string>();
  useEffect(() => { if (!isNarrow) setCover(undefined); }, [isNarrow]);

  // ── Modules and the tree ──────────────────────────────────────────────────
  const [modules, setModules] = useState<{ api: CodeApi; list: CodeModule[] }>();
  const onError = useCallback((message: string) => host.notify.error(new Error(message), m.loadFailed), [host.notify, m.loadFailed]);
  const modulesRead = modules?.api === api;
  useEffect(() => {
    if (!api || !shown || modulesRead) return;
    const controller = new AbortController();
    api.modules(controller.signal).then((found) => setModules({ api, list: found.modules }), (error: unknown) => { if (!controller.signal.aborted) { setModules({ api, list: [] }); host.notify.error(error, m.loadFailed); } });
    return () => controller.abort();
  }, [api, shown, modulesRead]); // eslint-disable-line react-hooks/exhaustive-deps
  // By id and name: the project list is a new array whenever any conversation changes.
  const projectName = project?.name;
  const moduleList = modulesRead ? modules?.list : undefined;
  const roots = useMemo<TreeNode[] | undefined>(() => {
    if (projectName === undefined) return undefined;
    if (mode === 'project') return [{ id: 'd:', label: projectName, kind: 'dir', path: '' }];
    return moduleList ? moduleTree(moduleList, projectName) : undefined;
  }, [mode, moduleList, projectName]);
  const tree = useTree(api, roots, onError);
  const [focus, setFocus] = useState<{ path: string; token: number }>();
  const locate = useCallback((path: string) => {
    openWindowRef.current('project');
    void tree.reveal(path).then((found) => { if (found) setFocus({ path, token: Date.now() }); });
  }, [tree]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Tabs, the caret and the shown place ───────────────────────────────────
  const [target, setTarget] = useState<CodeFileTarget & { path: string }>();
  const [splitTarget, setSplitTarget] = useState<CodeFileTarget & { path: string }>();
  const [topLine, setTopLine] = useState(1);
  const [caret, setCaret] = useState<{ path: string; line: number; column: number }>();
  const [splitCaret, setSplitCaret] = useState<{ path: string; line: number; column: number }>();
  /** Where each open file was left, so its tab comes back to it. */
  const tops = useRef(new Map<string, number>(Object.entries(saved.positions ?? {})));
  /** Tabs closed lately, the last first, for Reopen Closed Tab. */
  const closedTabs = useRef<string[]>([]);
  const token = useRef(0);
  const shownCaret = caret && caret.path === active ? caret : undefined;
  const shownSplitCaret = splitCaret && splitCaret.path === splitFile ? splitCaret : undefined;
  const here = (): Spot | undefined => {
    if (focusedPane === 'split' && splitFile) {
      return { path: splitFile, line: shownSplitCaret?.line ?? tops.current.get(splitFile) ?? 1, ...(shownSplitCaret ? { column: shownSplitCaret.column } : {}) };
    }
    return active ? { path: active, line: shownCaret?.line ?? topLine, ...(shownCaret ? { column: shownCaret.column } : {}) } : undefined;
  };
  const hereRef = useRef(here);
  hereRef.current = here;

  const show = useCallback((place: Place, how: Opening = 'keep') => {
    setCover(undefined);
    setSaved((previous) => {
      const at = previous.tabs.indexOf(place.path);
      let { tabs } = previous;
      let previewTab = previous.preview && tabs.includes(previous.preview) && !dirtySet.has(previous.preview) && !(previous.pinned ?? []).includes(previous.preview) ? previous.preview : undefined;
      if (at >= 0) {
        if (how === 'keep' && previewTab === place.path) previewTab = undefined;
      } else if (how === 'preview' && previewTab !== undefined) {
        // The preview tab is reused in place.
        tabs = tabs.map((tab) => (tab === previewTab ? place.path : tab));
        previewTab = place.path;
      } else {
        // Next to the current tab, as the IDE opens one.
        const after = previous.active ? tabs.indexOf(previous.active) : -1;
        tabs = after >= 0 ? [...tabs.slice(0, after + 1), place.path, ...tabs.slice(after + 1)] : [...tabs, place.path];
        if (how === 'preview') previewTab = place.path;
      }
      const recent = isDiffKey(place.path) ? previous.recent ?? [] : [place.path, ...(previous.recent ?? []).filter((item) => item !== place.path)].slice(0, MAX_RECENT);
      const positions: Record<string, number> = {};
      for (const tab of tabs) {
        const remembered = tops.current.get(tab) ?? previous.positions?.[tab];
        if (remembered && remembered > 1) positions[tab] = remembered;
      }
      if (place.line && place.line > 1) {
        positions[place.path] = place.line;
        tops.current.set(place.path, place.line);
      }
      const next: Saved = { ...previous, tabs, active: place.path, recent, ...(Object.keys(positions).length ? { positions } : {}) };
      if (!Object.keys(positions).length) delete next.positions;
      if (previewTab === undefined) delete next.preview; else next.preview = previewTab;
      storeSaved(scope, next);
      return next;
    });
    const line = place.line ?? (place.path !== active ? tops.current.get(place.path) : undefined);
    if (line !== undefined) setTarget({ path: place.path, line, ...(place.column !== undefined ? { column: place.column } : {}), ...(place.line === undefined ? { restore: true } : {}), token: ++token.current });
  }, [scope, dirtySet, active]);
  const showInSplit = useCallback((place: Place) => {
    setSaved((previous) => {
      const tabs = previous.tabs.includes(place.path) ? previous.tabs : [...previous.tabs, place.path];
      const recent = [place.path, ...(previous.recent ?? []).filter((item) => item !== place.path)].slice(0, MAX_RECENT);
      const next: Saved = { ...previous, tabs, split: place.path, recent };
      storeSaved(scope, next);
      return next;
    });
    if (place.line !== undefined) {
      tops.current.set(place.path, place.line);
      setSplitTarget({ path: place.path, line: place.line, ...(place.column !== undefined ? { column: place.column } : {}), token: ++token.current });
    }
  }, [scope]);
  const { leave: leaveHistory } = history;
  /** A jump: the place left (or explicit `from` on ⌘-click) is recorded for Back. */
  const go = useCallback((place: Place, how: Opening = 'keep', from?: Spot) => {
    leaveHistory(from ?? hereRef.current());
    if (focusedPane === 'split' && splitFile && !isDiffKey(place.path) && from?.path === splitFile) {
      showInSplit(place);
      return;
    }
    show(place, how);
  }, [leaveHistory, show, showInSplit, focusedPane, splitFile]);
  const keep = (path: string) => { if (preview === path) update({ preview: undefined }); };
  const togglePin = useCallback((path: string) => {
    setSaved((previous) => {
      const current = new Set((previous.pinned ?? []).filter((tab) => previous.tabs.includes(tab)));
      if (current.has(path)) current.delete(path);
      else current.add(path);
      const pinned = [...current];
      const next: Saved = { ...previous, ...(pinned.length ? { pinned } : {}) };
      if (!pinned.length) delete next.pinned;
      if (current.has(path) && previous.preview === path) delete next.preview;
      storeSaved(scope, next);
      return next;
    });
  }, [scope]);
  const reorderTabs = useCallback((from: string, to: string) => {
    if (from === to) return;
    setSaved((previous) => {
      const fromIdx = previous.tabs.indexOf(from);
      const toIdx = previous.tabs.indexOf(to);
      if (fromIdx < 0 || toIdx < 0) return previous;
      const tabs = [...previous.tabs];
      tabs.splice(fromIdx, 1);
      tabs.splice(toIdx, 0, from);
      const next: Saved = { ...previous, tabs };
      storeSaved(scope, next);
      return next;
    });
  }, [scope]);
  const closeTabs = useCallback(async (closing: readonly string[]) => {
    if (!closing.length) return;
    if (project && host.workspace) {
      const ok = await host.workspace.confirmDiscard(project.id, closing);
      if (!ok) return;
    }
    const gone = new Set(closing);
    setSaved((previous) => {
      const tabs = previous.tabs.filter((item) => !gone.has(item));
      const pinned = (previous.pinned ?? []).filter((item) => !gone.has(item));
      const at = previous.active ? previous.tabs.indexOf(previous.active) : -1;
      // The tab to the left of the current one takes over when the current one closes, as in the IDE.
      const nextActive = previous.active && !gone.has(previous.active) ? previous.active : previous.tabs.slice(0, Math.max(0, at)).reverse().find((item) => !gone.has(item)) ?? tabs[0];
      const next: Saved = { ...previous, tabs, ...(nextActive ? { active: nextActive } : {}), ...(pinned.length ? { pinned } : {}) };
      if (!nextActive) delete next.active;
      if (!pinned.length) delete next.pinned;
      if (previous.preview && gone.has(previous.preview)) delete next.preview;
      if (previous.split && gone.has(previous.split)) delete next.split;
      storeSaved(scope, next);
      return next;
    });
    for (const path of closing) {
      tops.current.delete(path);
      if (project && !isDiffKey(path)) host.workspace?.dropSession?.(project.id, path);
    }
    closedTabs.current = [...[...closing].reverse(), ...closedTabs.current.filter((item) => !gone.has(item))].slice(0, CLOSED_KEPT);
  }, [project, host.workspace, scope]);
  const navigateTo = (to: Spot) => {
    if (focusedPane === 'split' && splitFile && !isDiffKey(to.path)) {
      showInSplit(to);
      return;
    }
    show(to);
    setFocusedPane('main');
  };
  const back = () => { const to = history.goBack(here()); if (to) navigateTo(to); };
  const forward = () => { const to = history.goForward(here()); if (to) navigateTo(to); };

  const openToSide = useCallback((path: string) => {
    setSaved((previous) => {
      const tabs = previous.tabs.includes(path) ? previous.tabs : [...previous.tabs, path];
      const next: Saved = { ...previous, tabs, split: path };
      storeSaved(scope, next);
      return next;
    });
    setFocusedPane('split');
  }, [scope]);
  const closeSplit = useCallback(() => {
    setSaved((previous) => {
      const next: Saved = { ...previous };
      delete next.split;
      storeSaved(scope, next);
      return next;
    });
    setFocusedPane('main');
  }, [scope]);

  // ── Tree CRUD operations (create, rename, delete with undo) ───────────────
  const createEntry = useCallback(async (kind: 'file' | 'directory', folder: string) => {
    if (!project || !host.workspace) return;
    const created = await host.workspace.create(project.id, kind, folder);
    if (!created) return;
    tree.refresh();
    if (kind === 'file') {
      go({ path: created });
      locate(created);
    }
  }, [project, host.workspace, tree, go, locate]);

  const renameEntry = useCallback(async (from: string) => {
    if (!project || !host.workspace) return;
    const to = await host.workspace.rename(project.id, from);
    if (!to) return;
    setSaved((previous) => {
      const next: Saved = {
        ...previous,
        tabs: dedupe(previous.tabs.map((tab) => renamePath(tab, from, to))),
        ...(previous.pinned?.length ? { pinned: dedupe(previous.pinned.map((tab) => renamePath(tab, from, to))) } : {}),
        ...(previous.active ? { active: renamePath(previous.active, from, to) } : {}),
        ...(previous.preview ? { preview: renamePath(previous.preview, from, to) } : {}),
        ...(previous.split ? { split: renamePath(previous.split, from, to) } : {}),
        ...(previous.recent ? { recent: dedupe(previous.recent.map((item) => renamePath(item, from, to))) } : {}),
      };
      storeSaved(scope, next);
      return next;
    });
    tree.refresh();
  }, [project, host.workspace, scope, tree]);

  const removeEntry = useCallback(async (targetPath: string) => {
    if (!project || !host.workspace) return;
    const removed = await host.workspace.remove(project.id, targetPath, { onRestored: () => tree.refresh() });
    if (!removed) return;
    setSaved((previous) => {
      const tabs = previous.tabs.filter((tab) => !underPath(tab, targetPath));
      const at = previous.active ? previous.tabs.indexOf(previous.active) : -1;
      const nextActive = previous.active && !underPath(previous.active, targetPath)
        ? previous.active
        : previous.tabs.slice(0, Math.max(0, at)).reverse().find((tab) => !underPath(tab, targetPath)) ?? tabs[0];
      const pinned = (previous.pinned ?? []).filter((tab) => !underPath(tab, targetPath));
      const next: Saved = {
        ...previous,
        tabs,
        ...(pinned.length ? { pinned } : {}),
        ...(nextActive ? { active: nextActive } : {}),
        ...(previous.recent ? { recent: previous.recent.filter((item) => !underPath(item, targetPath)) } : {}),
      };
      if (!nextActive) delete next.active;
      if (!pinned.length) delete next.pinned;
      if (previous.preview && underPath(previous.preview, targetPath)) delete next.preview;
      if (previous.split && underPath(previous.split, targetPath)) delete next.split;
      storeSaved(scope, next);
      return next;
    });
    tree.refresh();
  }, [project, host.workspace, scope, tree]);

  // ── The index ─────────────────────────────────────────────────────────────
  const [index, setIndex] = useState<CodeIndexStatus>();
  const [indexDetail, setIndexDetail] = useState(false);
  // Not `crypto.randomUUID`: a server reached over plain http on the LAN is not a secure context.
  const lease = useMemo(() => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`, []);
  useEffect(() => setIndex(undefined), [api]);
  // The index is built and checked only while this page is in sight: the watch is renewed while shown and dropped on
  // leaving, which stops a build at once (it goes on from there next time). Each renewal answers with the status.
  useEffect(() => {
    if (!api || !shown) return;
    const controller = new AbortController();
    const renew = () => { api.watch(lease, true, controller.signal).then(setIndex, () => undefined); };
    renew();
    const timer = window.setInterval(renew, indexDetail ? INDEX_DETAIL_MS : INDEX_WATCH_MS);
    return () => { window.clearInterval(timer); controller.abort(); };
  }, [api, shown, lease, indexDetail]);
  // Dropped on leaving (not when the details open or close, which only changes how often it is renewed).
  useEffect(() => {
    if (!api || !shown) return;
    return () => { api.watch(lease, false).catch(() => undefined); };
  }, [api, shown, lease]);
  // A ready index rechecking changed files keeps answering; only the first build is shown as progress.
  const building = index?.state === 'building';
  const rebuild = () => { api?.rebuild().then(setIndex, (error: unknown) => host.notify.error(error, m.loadFailed)); };

  // ── Outline ───────────────────────────────────────────────────────────────
  const [outline, setOutline] = useState<{ path: string; result?: CodeOutline }>();
  /** Goes up when HEAD moves (a checkout, a commit): the open file, its outline and the tree are read again. */
  const [revision, setRevision] = useState(0);
  /** Goes up after a file save: refreshes outline without remounting the editor or losing undo history. */
  const [outlineRevision, setOutlineRevision] = useState(0);
  useEffect(() => {
    if (!api || !active) return;
    const controller = new AbortController();
    setOutline({ path: active });
    api.outline(active, controller.signal).then((result) => setOutline({ path: active, result }), () => { if (!controller.signal.aborted) setOutline({ path: active, result: { path: active, items: [] } }); });
    return () => controller.abort();
  }, [api, active, revision, outlineRevision]);
  const outlineItems = outline && outline.path === active ? outline.result?.items : undefined;

  useEffect(() => { clearHoverPreviewCache(); }, [revision]);

  const onFileSaved = useCallback((savedPath: string) => {
    clearHoverPreviewCache();
    if (savedPath === active) setOutlineRevision((value) => value + 1);
  }, [active]);

  const saveAll = useCallback(async () => {
    if (!project || !host.workspace || savingAll) return;
    setSavingAll(true);
    try {
      const result = await host.workspace.saveAll(project.id);
      if (result.saved > 0) {
        clearHoverPreviewCache();
        setOutlineRevision((value) => value + 1);
      }
      if (result.conflicts.length) go({ path: result.conflicts[0]! });
    } finally {
      setSavingAll(false);
    }
  }, [project, host.workspace, savingAll, go]);

  // ── Other plugins' views of the project (Android build, Logcat), as right-hand tool windows ──
  const toolViews = useProjectViews(project?.id);
  // A file a tool window opens (a build error's file and line) opens here, in a tab that stays. Stable, as the view keys its host on it.
  const toolFile = useRef<(path: string, line?: number) => void>(undefined);
  toolFile.current = (path, line) => {
    const inProject = project ? projectPath(project.cwd, path) : undefined;
    if (inProject === undefined) { host.notify.error(new Error(m.outsideProject(path)), m.loadFailed); return; }
    go({ path: inProject, ...(line !== undefined ? { line } : {}) });
  };
  const openToolFile = useCallback((path: string, line?: number) => toolFile.current?.(path, line), []);
  const readingLine = shownCaret?.line ?? topLine;
  const symbolChain = scopeAt(outlineItems, readingLine);

  // ── Definitions, usages, peek & hover ────────────────────────────────────
  const findOptions: TextOptions = saved.find ?? TEXT_OPTIONS;
  // The open file's module: the deepest module directory that holds it.
  const moduleDir = useMemo(() => {
    if (!active || !moduleList) return undefined;
    let best: string | undefined;
    for (const item of moduleList) if (item.path && active.startsWith(`${item.path}/`) && (best === undefined || item.path.length > best.length)) best = item.path;
    return best;
  }, [active, moduleList]);
  const find = useFindSessions({
    api,
    shown,
    messages: m,
    findOptions,
    indexReady: index?.state === 'ready',
    notifyError: host.notify.error,
    errorText: host.notify.errorText,
    openFindWindow: () => openWindowRef.current('find'),
    jump: (place, from) => go(place, 'keep', from),
  });
  clearFindRef.current = find.clear;
  const { findUsages, goToDeclaration, textSearch: runTextSearch } = find;
  const textSearch = useCallback((query: string) => runTextSearch(query, scopeDir(findOptions, moduleDir)), [runTextSearch, findOptions, moduleDir]);

  // ── File structure quick popup (⌘F12) ─────────────────────────────────────
  const [structureOpen, setStructureOpen] = useState(false);
  const [structureFocus, setStructureFocus] = useState(0);
  const openStructureDialog = useCallback(() => {
    if (!active) return;
    setStructureOpen(true);
    setStructureFocus((value) => value + 1);
  }, [active]);

  // ── Split pane container width measurement for resizable split ────────────
  const splitContainerRef = useRef<HTMLDivElement>(null);
  const [splitContainerWidth, setSplitContainerWidth] = useState(0);
  useEffect(() => {
    const element = splitContainerRef.current;
    if (!element || !splitFile) return;
    const measure = () => setSplitContainerWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [splitFile]);
  const splitRatio = clampSplitRatio(layout.splitRatio ?? SPLIT_RATIO.default);

  // ── Git ───────────────────────────────────────────────────────────────────
  const git = useGit({ api, active, shown, onBlameError: (error) => host.notify.error(error, m.blameFailed) });
  const { head, annotate, setAnnotate } = git;
  const headHash = head?.head;
  const seenHead = useRef<string>(undefined);
  useEffect(() => {
    const before = seenHead.current;
    seenHead.current = headHash;
    if (!before || !headHash || before === headHash) return;
    // HEAD moved under the page: what is open is read again, where the reader was.
    setRevision((value) => value + 1);
    tree.refresh();
    const path = hereRef.current()?.path;
    if (path) setTarget({ path, line: tops.current.get(path) ?? 1, restore: true, token: ++token.current });
    if (api) api.modules().then((found) => setModules((previous) => (previous && JSON.stringify(previous.list) === JSON.stringify(found.modules) ? previous : { api, list: found.modules })), () => undefined);
  }, [headHash]); // eslint-disable-line react-hooks/exhaustive-deps
  // Commit, push, update and the rest, over the app's status of this project (kept current while the page is in sight).
  const vcs = useVcs({ api, projectId: project?.id, shown, enabled: Boolean(head), headBranch: head?.branch, onHeadMoved: git.readHead, messages: m });
  const changedPaths = useMemo(() => new Set((vcs.status?.entries ?? []).map((entry) => entry.path)), [vcs.status]);
  /** Renamed files go back with their old names. */
  const rollback = useCallback((paths: readonly string[]) => {
    const wanted = new Set(paths);
    const expanded = (vcs.status?.entries ?? []).filter((entry) => wanted.has(entry.path)).flatMap(changePaths);
    void vcs.rollback(expanded.length ? expanded : paths);
  }, [vcs]);
  /** Reverts a single changed hunk from the inline Git change gutter popover. */
  const revertHunk = useCallback(async (path: string, change: GitLineChange) => {
    if (!api) return;
    try {
      const diff = await api.diff(path, { base: 'HEAD' });
      if (!diff.version) return;
      await api.revertLines(path, change, diff.version, 'HEAD');
      vcs.refresh();
      git.readHead();
    } catch (error) {
      host.notify.error(error, m.diff.rollbackFailed);
    }
  }, [api, vcs, git, host.notify, m.diff.rollbackFailed]);
  const headMessage = useCallback(async () => {
    if (!api || !head) return undefined;
    const detail = await api.commit(head.head).catch(() => undefined);
    return detail ? [detail.subject, detail.body.trim()].filter(Boolean).join('\n\n') : undefined;
  }, [api, head]);

  // ── Search ────────────────────────────────────────────────────────────────
  const [searchTab, setSearchTab] = useState<SearchTab>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchFocus, setSearchFocus] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const openSearch = useCallback((tab: SearchTab, query?: string) => {
    setSearchTab(tab);
    if (query !== undefined) setSearchQuery(query);
    setSearchOpen(true);
    setSearchFocus((value) => value + 1);
  }, []);
  const findInFolder = (path: string) => {
    update({ find: path ? { ...findOptions, scope: 'folder', folder: path } : { ...findOptions, scope: 'project' } });
    openSearch('text');
  };

  // ── Tool windows ──────────────────────────────────────────────────────────
  const quote = host.navigation.quote;
  /** The Git log, of one path when `path` is set. */
  const [gitLog, setGitLog] = useState<{ path?: string }>({});
  /** A commit for the Git window to choose (a blame line's). */
  const [gitSelect, setGitSelect] = useState<{ hash: string; from?: string; token: number }>();
  const [commitFocus, setCommitFocus] = useState(0);
  const [commitOnly, setCommitOnly] = useState<{ path: string; token: number }>();
  const [pushOpen, setPushOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState<{ token: number; cwd?: string }>();
  const [terminals, setTerminals] = useState<{ shells: number; running: number }>();
  // Maximizing the editor hides every area until it is restored, as the IDE's double click on a tab does.
  const [maximized, setMaximized] = useState(false);
  const hasGit = Boolean(head);
  const changeCount = vcs.status?.entries.length ?? 0;
  const windows: ToolWindow[] = [
    { id: 'project', title: m.tools.project, icon: ui.icon('folder'), area: 'left' },
    ...(hasGit ? [{ id: 'changes', title: m.tools.changes, icon: ui.icon('git-commit-horizontal'), area: 'left' as const, badge: changeCount, shortcut: KEYS.commitWindow }] : []),
    { id: 'find', title: m.tools.find, icon: ui.icon('search'), area: 'bottom' },
    ...(hasGit ? [{ id: 'git', title: m.tools.git, icon: ui.icon('git-branch'), area: 'bottom' as const }] : []),
    ...(ui.ProjectTerminals ? [{ id: 'terminal', title: m.tools.terminal, icon: ui.icon('square-terminal'), area: 'bottom' as const, badge: terminals?.running ?? 0, shortcut: KEYS.terminal }] : []),
    ...(ui.Conversation ? [{ id: 'agent', title: m.tools.agent, icon: ui.icon('messages-square'), area: 'right' as const }] : []),
    { id: 'structure', title: m.tools.structure, icon: ui.icon('list-tree'), area: 'right' },
    ...toolViews.map((view) => ({ id: `view:${view.id}`, title: view.title, icon: view.icon, area: 'right' as const })),
  ];
  // Until the layout says, the left area shows what the page's earlier left pane did; the right one what its right pane did.
  const windowDefaults = useMemo(() => ({
    left: layout.treeHidden ? null : layout.left === 'commit' ? 'changes' : 'project',
    right: saved.outline ? (saved.side && saved.side !== 'structure' ? `view:${saved.side}` : 'structure') : null,
    bottom: null,
  }), [layout.treeHidden, layout.left, saved.outline, saved.side]);
  const tw = useToolWindows({ windows, layout, keepLayout, defaults: windowDefaults, fallback: WINDOW_FALLBACK });
  useEffect(() => {
    if (!autoLocate || !active || !shown || maximized || tw.shown.left !== 'project') return;
    void tree.reveal(active).then((found) => { if (found) setFocus({ path: active, token: Date.now() }); });
  }, [autoLocate, active, shown, maximized, tw.shown.left, tree]);
  const openWindow = (id: string) => {
    setMaximized(false);
    if (isNarrow) setCover(id); else tw.open(id);
  };
  const openWindowRef = useRef(openWindow);
  openWindowRef.current = openWindow;
  const toggleWindow = (id: string) => {
    if (isNarrow) setCover((previous) => (previous === id ? undefined : id));
    else if (maximized) { setMaximized(false); tw.open(id); } else tw.toggle(id);
  };
  const showCommit = useCallback((hash: string, from?: string) => {
    setGitSelect((previous) => ({ hash, ...(from ? { from } : {}), token: (previous?.token ?? 0) + 1 }));
    openWindowRef.current('git');
  }, []);
  const showLog = useCallback((path?: string) => {
    setGitLog(path ? { path } : {});
    openWindowRef.current('git');
  }, []);
  const openDiff = useCallback((tab: DiffTab, how: Opening = 'keep') => go({ path: diffKey(tab) }, how), [go]);
  const showDiff = useCallback((path: string, how: Opening = 'keep') => openDiff({ kind: 'local', path }, how), [openDiff]);
  const showCommitWindow = (focusMessage = false) => {
    openWindow('changes');
    if (focusMessage) setCommitFocus((value) => value + 1);
  };
  const openInTerminal = (path: string) => {
    setTerminalOpen((previous) => ({ token: (previous?.token ?? 0) + 1, ...(path ? { cwd: path } : {}) }));
    openWindow('terminal');
  };
  // The conversation the Agent window shows; a quote goes to it, else to a new conversation as before.
  const agentId = saved.agent;
  const quoteRef = (reference: { path: string; line?: number; text?: string }) => {
    if (!quote || !project) return;
    if (agentId && ui.Conversation && quote(project.id, reference, { sessionId: agentId })) { openWindow('agent'); return; }
    quote(project.id, reference);
  };

  // ── Menus & editor commands ───────────────────────────────────────────────
  const [menu, setMenu] = useState<Menu>();
  const openMenu = (point: { x: number; y: number }, entries: MenuEntry[]) => { if (entries.length) setMenu({ at: point, entries }); };
  const icon = (name: Parameters<typeof ui.icon>[0]): ReactNode => { const Icon = ui.icon(name); return <Icon />; };
  const [command, setCommand] = useState<{ name: EditorCommand; token: number }>();
  const [splitCommand, setSplitCommand] = useState<{ name: EditorCommand; token: number }>();
  const sendCommand = useCallback((name: EditorCommand, pane: PaneId = focusedPane) => {
    if (pane === 'split' && splitFile) setSplitCommand((previous) => ({ name, token: (previous?.token ?? 0) + 1 }));
    else setCommand((previous) => ({ name, token: (previous?.token ?? 0) + 1 }));
  }, [focusedPane, splitFile]);
  const activeEdit = focusedPane === 'split' && splitFile ? splitEdit : mainEdit;
  const activeEditPath = focusedPane === 'split' && splitFile ? splitFile : active;

  /** Annotate asked for another file: switched on once that file is the open one. */
  const annotateNext = useRef<string>(undefined);
  useEffect(() => { if (active && annotateNext.current === active) { annotateNext.current = undefined; setAnnotate(true); } }, [active]); // eslint-disable-line react-hooks/exhaustive-deps
  const menuActions: MenuActions = {
    m, icon, keys: KEYS, root: project?.cwd ?? '', hasGit: Boolean(head), canQuote: Boolean(quote && project),
    canWrite: canWrite && Boolean(host.workspace),
    isEditing: Boolean(activeEdit?.editing),
    isDirty: (path) => dirtySet.has(path),
    annotating: annotate,
    active, activePackage: outline && outline.path === active ? outline.result?.package : undefined,
    open: (path, line, column) => go({ path, ...(line !== undefined ? { line } : {}), ...(column !== undefined ? { column } : {}) }),
    openToSide,
    locate: (path) => locate(path),
    declaration: (path, at) => goToDeclaration(path, at),
    usages: (path, word) => findUsages(path, word, 'project'),
    findText: (query) => openSearch('text', query),
    findInFolder: (path) => findInFolder(path),
    copy: (text) => { void ui.copy(text); },
    showCommit,
    changed: (path) => changedPaths.has(path),
    showDiff: (path) => showDiff(path),
    showHistory: (path) => showLog(path),
    rollback,
    commitFile: (path) => { setCommitOnly((previous) => ({ path, token: (previous?.token ?? 0) + 1 })); showCommitWindow(true); },
    ...(ui.ProjectTerminals ? { openInTerminal } : {}),
    closeAnnotations: () => setAnnotate(false),
    quote: (path, line, text) => quoteRef({ path, ...(line !== undefined ? { line } : {}), ...(text !== undefined ? { text } : {}) }),
    annotate: (path) => { if (path === active) setAnnotate(true); else { annotateNext.current = path; go({ path }); } },
    editor: (name) => sendCommand(name),
    newFile: (folder) => { void createEntry('file', folder); },
    newFolder: (folder) => { void createEntry('directory', folder); },
    rename: (path) => { void renameEntry(path); },
    remove: (path) => { void removeEntry(path); },
  };
  const onSymbol = useCallback((path: string, at: CodeSymbolAt, intent: 'definition' | 'usages' | 'menu', pt?: { x: number; y: number }) => {
    if (intent === 'definition') goToDeclaration(path, at, pt);
    else if (intent === 'usages') findUsages(path, at.word, 'project');
  }, [goToDeclaration, findUsages]);
  const tabMenu = (path: string | undefined, point: { x: number; y: number }) => {
    const reopen = closedTabs.current.find((item) => !saved.tabs.includes(item));
    const closableAll = saved.tabs.filter((item) => !pinnedSet.has(item));
    const layoutEntries: MenuEntry[] = [
      { kind: 'item', label: maximized ? m.menu.restore : m.menu.maximize, icon: icon(maximized ? 'minimize' : 'maximize'), onSelect: () => setMaximized((value) => !value) },
      { kind: 'item', label: m.menu.reopenClosed, icon: icon('rotate-ccw'), disabled: !reopen, onSelect: () => { if (reopen) go({ path: reopen }); } },
    ];
    if (!path) { openMenu(point, [{ kind: 'item', label: m.menu.closeAll, icon: icon('square-x'), disabled: !closableAll.length, onSelect: () => { void closeTabs(closableAll); } }, { kind: 'separator' }, ...layoutEntries]); return; }
    const at = saved.tabs.indexOf(path);
    const isPinned = pinnedSet.has(path);
    const closableOthers = saved.tabs.filter((item) => item !== path && !pinnedSet.has(item));
    const closableRight = saved.tabs.slice(at + 1).filter((item) => !pinnedSet.has(item));
    openMenu(point, tidy([
      { kind: 'item', label: isPinned ? m.tabs.unpin : m.tabs.pin, icon: icon(isPinned ? 'pin-off' : 'pin'), onSelect: () => togglePin(path) },
      { kind: 'separator' },
      { kind: 'item', label: m.menu.close, icon: icon('x'), onSelect: () => { void closeTabs([path]); } },
      { kind: 'item', label: m.menu.closeOthers, icon: icon('copy-x'), disabled: !closableOthers.length, onSelect: () => { void closeTabs(closableOthers); } },
      { kind: 'item', label: m.menu.closeRight, icon: icon('arrow-right-to-line'), disabled: !closableRight.length, onSelect: () => { void closeTabs(closableRight); } },
      { kind: 'item', label: m.menu.closeAll, icon: icon('square-x'), disabled: !closableAll.length, onSelect: () => { void closeTabs(closableAll); } },
      ...(path === preview && !dirtySet.has(path) && !isPinned ? [{ kind: 'item' as const, label: m.menu.keep, icon: icon('pin'), onSelect: () => keep(path) }] : []),
      { kind: 'separator' },
      ...layoutEntries,
      { kind: 'separator' },
      ...diffTabMenu(path),
    ]));
  };
  /** A file's own commands, or for a diff tab those of the file it compares. */
  const diffTabMenu = (key: string): MenuEntry[] => {
    const diff = parseDiff(key);
    if (!diff) return fileMenu(menuActions, key);
    return tidy([
      { kind: 'item', label: m.diff.jumpToSource, icon: icon('file-code'), shortcut: 'F4', onSelect: () => go({ path: diff.path }) },
      ...(diff.kind === 'commit' ? [{ kind: 'item' as const, label: m.menu.copyRevision, icon: icon('copy'), onSelect: () => { void ui.copy(diff.hash); } }] : []),
      { kind: 'item', label: m.git.showHistory, icon: icon('history'), onSelect: () => showLog(diff.path) },
      ...(diff.kind === 'local' && changedPaths.has(diff.path) && canWrite ? [{ kind: 'separator' as const }, { kind: 'item' as const, label: m.git.rollback, icon: icon('undo-2'), danger: true, onSelect: () => rollback([diff.path]) }] : []),
    ]);
  };
  const treeMenu = (node: TreeNode | undefined, point: { x: number; y: number }) => {
    if (!node) {
      openMenu(point, tidy([
        ...(active ? [{ kind: 'item' as const, label: m.actions.locate, icon: icon('target'), onSelect: () => locate(active) }] : []),
        { kind: 'item', label: m.collapseAll, icon: icon('chevrons-down-up'), onSelect: tree.collapse },
        { kind: 'submenu', label: m.treeView, icon: icon('list-filter'), entries: [
          { kind: 'radio', label: m.views.modules, checked: mode === 'modules', onSelect: () => update({ mode: 'modules' }) },
          { kind: 'radio', label: m.views.project, checked: mode === 'project', onSelect: () => update({ mode: 'project' }) },
        ] },
        { kind: 'separator' },
        ...folderMenu(menuActions, ''),
      ]));
      return;
    }
    const { path } = node;
    if (path === undefined) return;
    if (node.kind === 'file') openMenu(point, tidy([{ kind: 'item', label: m.menu.openInTab, icon: icon('pin'), onSelect: () => go({ path }) }, ...fileMenu(menuActions, path)]));
    else openMenu(point, folderMenu(menuActions, path));
  };
  const codeMenuAt = (path: string, pane: PaneId, at: CodeMenuAt, point: { x: number; y: number }) => {
    setFocusedPane(pane);
    const paneEdit = pane === 'split' ? splitEdit : mainEdit;
    const actionsForPane: MenuActions = {
      ...menuActions,
      isEditing: Boolean(paneEdit?.editing),
      editor: (name) => sendCommand(name, pane),
    };
    openMenu(point, at.blame ? blameMenu(actionsForPane, path, at.blame) : codeMenu(actionsForPane, path, at, path === active ? scopeAt(outlineItems, at.line) : []));
  };

  // ── Keys ──────────────────────────────────────────────────────────────────
  const page = useRef<HTMLDivElement>(null);
  const visible = useRef(context.visible);
  visible.current = context.visible;
  const toggleSplit = useCallback(() => {
    if (splitFile) closeSplit();
    else if (active) openToSide(active);
  }, [splitFile, active, closeSplit, openToSide]);
  const toggleCommitWindow = () => { if (hasGit) toggleWindow('changes'); };
  const openPush = () => { if (!head) return; showCommitWindow(); setPushOpen(true); };
  const keyActions = useRef({ back, forward, save: () => sendCommand('save'), saveAll: () => { void saveAll(); }, toggleWrap, toggleSplit, toggleCommitWindow, openPush, openStructureDialog, toggleTerminal: () => toggleWindow('terminal') });
  keyActions.current = { back, forward, save: () => sendCommand('save'), saveAll: () => { void saveAll(); }, toggleWrap, toggleSplit, toggleCommitWindow, openPush, openStructureDialog, toggleTerminal: () => toggleWindow('terminal') };
  // The workbench's Toggle Terminal opens this page's Terminal window while the page is in sight, not the workbench's terminal area.
  const hasTerminals = Boolean(ui.ProjectTerminals);
  useEffect(() => {
    if (!shown || !hasTerminals || !host.commands) return;
    return host.commands.take('toggleTerminal', () => keyActions.current.toggleTerminal());
  }, [shown, hasTerminals, host.commands]);
  useEffect(() => {
    // Only while the page has focus or the pointer's last press was in it: the workbench keeps its own keys elsewhere.
    const inPage = () => visible.current && (page.current?.contains(document.activeElement) || document.activeElement === document.body);
    // Shift pressed twice with nothing between opens the All tab, as in the IDE.
    let shiftAt = 0;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Shift') shiftAt = 0;
      if (!inPage() || event.defaultPrevented) return;
      // Back and forward: ⌘[ ⌘] (and ⌃- ⌃⇧-) on a Mac, Alt+← Alt+→ elsewhere.
      const backKey = isApple ? (event.metaKey && !event.shiftKey && event.code === 'BracketLeft') || (event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === 'Minus') : event.altKey && !event.ctrlKey && event.key === 'ArrowLeft';
      const forwardKey = isApple ? (event.metaKey && !event.shiftKey && event.code === 'BracketRight') || (event.ctrlKey && !event.metaKey && event.shiftKey && event.code === 'Minus') : event.altKey && !event.ctrlKey && event.key === 'ArrowRight';
      if (backKey || forwardKey) { event.preventDefault(); keyActions.current[backKey ? 'back' : 'forward'](); return; }
      // Alt+Z toggles word wrap (VS Code convention).
      if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.code === 'KeyZ') { event.preventDefault(); keyActions.current.toggleWrap(); return; }
      // Alt+0 is the IDE's Commit tool window (Changes here).
      if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.code === 'Digit0') { event.preventDefault(); keyActions.current.toggleCommitWindow(); return; }
      if (!(isApple ? event.metaKey : event.ctrlKey)) return;
      // By physical key, so ⌥ on a Mac (which changes `key`) still reads as O.
      const key = event.code;
      if (key === 'Backslash' && !event.shiftKey && !event.altKey) { event.preventDefault(); keyActions.current.toggleSplit(); return; }
      if (key === 'KeyS' && !event.altKey) {
        event.preventDefault();
        if (event.shiftKey) keyActions.current.saveAll(); else keyActions.current.save();
        return;
      }
      if (key === 'KeyK' && event.shiftKey && !event.altKey) { event.preventDefault(); keyActions.current.openPush(); return; }
      if (key === 'F12' && !event.shiftKey && !event.altKey) { event.preventDefault(); keyActions.current.openStructureDialog(); return; }
      if (key === 'KeyE' && !event.shiftKey && !event.altKey) { event.preventDefault(); openSearch('files', ''); return; }
      if (key === 'KeyL' && !event.shiftKey && !event.altKey) { event.preventDefault(); openSearch('all', ':'); return; }
      const pick: SearchTab | undefined = key === 'KeyO' ? (event.altKey ? 'symbols' : event.shiftKey ? 'files' : 'classes')
        : key === 'KeyF' && event.shiftKey && !event.altKey ? 'text' : undefined;
      if (!pick) return;
      event.preventDefault();
      openSearch(pick);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key !== 'Shift' || event.metaKey || event.ctrlKey || event.altKey) { shiftAt = 0; return; }
      if (!inPage()) return;
      const now = event.timeStamp;
      if (shiftAt && now - shiftAt < DOUBLE_SHIFT_MS) { shiftAt = 0; openSearch('all'); return; }
      shiftAt = now;
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('keyup', onKeyUp); };
  }, [openSearch]);

  // The path bar keeps its end in view: the file and its package, not the repository's top folders.
  const crumbs = useRef<HTMLElement>(null);
  useEffect(() => { const bar = crumbs.current; if (bar) bar.scrollLeft = bar.scrollWidth; }, [active, symbolChain.length]);

  // The page's commands, for the search dialog's Actions tab.
  const actions: StudioAction[] = [];
  if (api && project) {
    if (active) {
      if (canWrite && dirtySet.has(active)) {
        actions.push({ id: 'save', label: m.actions.save, icon: icon('save'), shortcut: KEYS.save, run: () => sendCommand('save', 'main') });
        actions.push({ id: 'revert', label: m.actions.revert, icon: icon('rotate-ccw'), run: () => sendCommand('revert', 'main') });
      }
      if (canWrite && dirtyPaths.length > 0) {
        actions.push({ id: 'save-all', label: m.actions.saveAll, icon: icon('save'), shortcut: KEYS.saveAll, run: () => { void saveAll(); } });
      }
      actions.push({ id: 'split', label: splitFile ? m.actions.closeSplit : m.actions.splitEditor, icon: icon('columns-2'), shortcut: KEYS.split, run: toggleSplit });
      actions.push({ id: 'wrap', label: layout.wordWrap ? m.actions.disableWrap : m.actions.enableWrap, icon: icon('wrap-text'), shortcut: KEYS.wrap, run: toggleWrap });
      if (canWrite) actions.push({ id: 'readonly', label: readOnly ? m.actions.unlockEditing : m.actions.lockReadOnly, icon: icon(readOnly ? 'pencil-line' : 'lock'), run: () => setReadOnly((value) => !value) });
      actions.push({ id: 'locate', label: m.actions.locate, icon: icon('target'), run: () => locate(active) });
      if (quote) actions.push({ id: 'quote', label: m.actions.quote, icon: icon('text-quote'), run: () => quoteRef({ path: active }) });
      if (hasGit) actions.push({ id: 'annotate', label: annotate ? m.actions.closeAnnotate : m.actions.annotate, icon: icon('git-commit-horizontal'), run: () => setAnnotate((value) => !value) });
      if (hasGit) actions.push({ id: 'diff', label: m.git.showDiff, icon: icon('git-compare'), run: () => showDiff(active) });
      if (hasGit) actions.push({ id: 'history', label: m.git.showHistory, icon: icon('history'), run: () => showLog(active) });
      actions.push({ id: 'line', label: m.actions.goToLine, icon: icon('hash'), shortcut: KEYS.line, run: () => openSearch('all', ':') });
      actions.push({ id: 'file-structure', label: m.outline.quickTitle, icon: icon('list-tree'), shortcut: KEYS.structure, run: openStructureDialog });
      if (canWrite && host.workspace) {
        actions.push({ id: 'rename-file', label: m.actions.renameFile, icon: icon('pencil-line'), run: () => { void renameEntry(active); } });
        actions.push({ id: 'delete-file', label: m.actions.deleteFile, icon: icon('trash-2'), run: () => { void removeEntry(active); } });
      }
    }
    if (canWrite && host.workspace) {
      const targetDir = active ? dirName(active) : '';
      actions.push(
        { id: 'new-file', label: m.actions.newFile, icon: icon('file-plus'), run: () => { void createEntry('file', targetDir); } },
        { id: 'new-folder', label: m.actions.newFolder, icon: icon('folder-plus'), run: () => { void createEntry('directory', targetDir); } },
      );
    }
    actions.push(
      { id: 'back', label: m.actions.back, icon: icon('arrow-left'), shortcut: KEYS.back, run: back },
      { id: 'forward', label: m.actions.forward, icon: icon('arrow-right'), shortcut: KEYS.forward, run: forward },
      { id: 'recent', label: m.actions.recent, icon: icon('history'), shortcut: KEYS.recent, run: () => openSearch('files', '') },
      { id: 'maximize', label: maximized ? m.menu.restore : m.menu.maximize, icon: icon(maximized ? 'minimize' : 'maximize'), run: () => setMaximized((value) => !value) },
      { id: 'modules', label: m.actions.modules, icon: icon('package'), run: () => update({ mode: 'modules' }) },
      { id: 'files', label: m.actions.files, icon: icon('folder'), run: () => update({ mode: 'project' }) },
      { id: 'collapse', label: m.actions.collapse, icon: icon('chevrons-down-up'), run: tree.collapse },
      { id: 'rebuild', label: m.actions.rebuild, icon: icon('refresh-cw'), run: rebuild },
    );
    if (hasGit) {
      actions.push(
        { id: 'vcs-commit', label: m.vcs.commit, icon: icon('check'), shortcut: KEYS.commitWindow, run: () => showCommitWindow(true) },
        { id: 'vcs-push', label: m.vcs.push, icon: icon('arrow-up'), shortcut: KEYS.push, run: openPush },
        { id: 'vcs-update', label: m.vcs.update, icon: icon('arrow-down'), run: () => { void vcs.pull(); } },
        { id: 'vcs-fetch', label: m.vcs.fetch, icon: icon('download'), run: () => { void vcs.fetchAll(); } },
        { id: 'vcs-branch', label: m.vcs.newBranch, icon: icon('git-branch'), run: () => { void vcs.newBranch(); } },
        { id: 'vcs-log', label: m.changes.showLog, icon: icon('history'), run: () => showLog() },
      );
    }
    for (const window of windows) { const Icon = window.icon; actions.push({ id: `window:${window.id}`, label: m.showTool(window.title), icon: <Icon />, ...(window.shortcut ? { shortcut: window.shortcut } : {}), run: () => openWindow(window.id) }); }
    if (host.sessions.openDirectory) actions.push({ id: 'open-folder', label: m.openFolder, icon: icon('folder-open'), run: () => openFolder() });
    if (saved.tabs.length) actions.push({ id: 'close-tabs', label: m.actions.closeTabs, icon: icon('square-x'), run: () => { void closeTabs(saved.tabs); } });
  }

  const ServerIcon = ui.icon('server');
  const FolderIcon = ui.icon('folder');
  const FolderOpenIcon = ui.icon('folder-open');
  const ChevronDown = ui.icon('chevron-down');
  const ChevronRight = ui.icon('chevron-right');
  const scopeBar = Header && ui.Menu ? (
    <Header>
      {servers.length > 1 && (
        <>
          <ChevronRight className="size-3.5 shrink-0 text-fg-4" />
          <ui.Menu
            tip={m.server}
            trigger={<ui.Button size="xs" variant="quiet" className="min-w-0 max-w-56 text-fg-2"><ServerIcon /><span className="truncate">{serverName(serverId)}</span><ChevronDown className="text-fg-4" /></ui.Button>}
            entries={servers.map((item) => ({ kind: 'radio' as const, icon: <ServerIcon />, label: item.online || item.self ? item.name : `${item.name} · ${m.offline}`, checked: item.id === serverId, disabled: !item.online && !item.self, onSelect: () => chooseServer(item.id) }))}
          />
        </>
      )}
      <ChevronRight className="size-3.5 shrink-0 text-fg-4" />
      <ui.Menu
        tip={m.project}
        trigger={<ui.Button size="xs" variant="quiet" className="min-w-0 max-w-64 text-fg-2"><FolderIcon /><span className="truncate">{project?.name ?? m.noProjects}</span><ChevronDown className="text-fg-4" /></ui.Button>}
        entries={[
          ...(onServer.length ? onServer.map((item) => ({ kind: 'radio' as const, icon: <FolderIcon />, label: item.worktree ? `${item.name} · ${item.worktree.branch}` : item.name, checked: item.id === project?.id, onSelect: () => chooseProject(item.id) })) : [{ kind: 'label' as const, label: m.noProjectsOn }]),
          ...(host.sessions.openDirectory ? [{ kind: 'separator' as const }, { kind: 'item' as const, label: m.openFolder, icon: <FolderOpenIcon />, onSelect: () => openFolder() }] : []),
        ]}
      />
      {head && api && (
        <>
          <ChevronRight className="size-3.5 shrink-0 text-fg-4" />
          <BranchWidget
            api={api} head={head} vcs={vcs} messages={m} keys={{ commit: KEYS.commitWindow, push: KEYS.push }}
            onCommit={() => showCommitWindow(true)} onPush={openPush} onShowLog={() => showLog()} onSwitched={git.readHead}
          />
        </>
      )}
    </Header>
  ) : null;
  if (!project || !api) {
    return (
      <>
        {scopeBar}
        <EmptyState className="flex-1" title={m.noProjects}>{host.sessions.openDirectory && <ui.Button variant="secondary" onClick={() => openFolder()}>{m.openFolder}</ui.Button>}</EmptyState>
      </>
    );
  }
  const PanelLeft = ui.icon('panel-left');
  const ArrowLeft = ui.icon('arrow-left');
  const ArrowRight = ui.icon('arrow-right');
  const Chevron = ui.icon('chevron-right');
  const Quote = ui.icon('text-quote');
  const Search = ui.icon('search');
  const CloseIcon = ui.icon('x');
  const shownTarget = target && target.path === active ? target : undefined;
  const point = (event: { preventDefault(): void; clientX: number; clientY: number }) => { event.preventDefault(); return { x: event.clientX, y: event.clientY }; };
  const start: Array<{ label: string; keys: string; run(): void }> = [
    { label: m.start.everywhere, keys: KEYS.everywhere, run: () => openSearch('all') },
    { label: m.start.classes, keys: KEYS.classes, run: () => openSearch('classes') },
    { label: m.start.files, keys: KEYS.files, run: () => openSearch('files') },
    { label: m.start.recent, keys: KEYS.recent, run: () => openSearch('files', '') },
    { label: m.start.text, keys: KEYS.text, run: () => openSearch('text') },
  ];

  const mainDirty = Boolean(active && dirtySet.has(active));
  const splitDirty = Boolean(splitFile && dirtySet.has(splitFile));
  const currentIndent = activeEdit?.indent;
  const setIndent = (next: CodeIndent) => {
    if (!activeEditPath) return;
    setIndentByPath((previous) => ({ ...previous, [activeEditPath]: next }));
  };


  // ── The tool windows' contents ────────────────────────────────────────────
  const frameOf = (id: string) => (isNarrow ? { ...tw.frame(id), hide: () => setCover(undefined) } : tw.frame(id));
  const shownView = Object.values(tw.shown).find((id) => id?.startsWith('view:'));
  const renderWindow = (id: string, visible: boolean): ReactNode => {
    const frame = frameOf(id);
    switch (id) {
      case 'project': return (
        <>
          {/* A host before 2026-11 has no header slot: the choosers sit atop the tree there. */}
          {!scopeBar && ui.Select && (servers.length > 1 || onServer.length > 1) && (
            <div className="flex shrink-0 items-center gap-1.5 edge-b px-2 py-1.5">
              {servers.length > 1 && <ui.Select className="min-w-0 flex-1" label={m.server} value={serverId} onChange={chooseServer} options={servers.map((item) => ({ value: item.id, label: item.name }))} />}
              {onServer.length > 1 && <ui.Select className="min-w-0 flex-[1.4]" label={m.project} value={project.id} onChange={chooseProject} options={onServer.map((item) => ({ value: item.id, label: item.name }))} />}
            </div>
          )}
          <ProjectWindow
            messages={m} frame={frame} mode={mode} onMode={(next) => update({ mode: next })} onCollapse={tree.collapse}
            onNew={canWrite && host.workspace ? (kind) => { void createEntry(kind, active ? dirName(active) : ''); } : undefined}
            onLocate={active ? () => locate(active) : undefined}
            autoLocate={autoLocate}
            onToggleAutoLocate={() => update({ autoLocate: !autoLocate })}
            tree={roots ? {
              rows: tree.rows, active, dirty: dirtySet, focus, label: m.views[mode], newFileLabel: m.fileOps.newFile, onToggle: tree.toggle, onMenu: treeMenu,
              onOpen: (path) => go({ path }, 'preview'), onKeep: (path) => go({ path }),
              ...(canWrite && host.workspace ? { onNewFile: (folder: string) => { void createEntry('file', folder); } } : {}),
            } : undefined}
          />
        </>
      );
      case 'changes': return (
        <CommitPane
          key={project.id} vcs={vcs} projectId={project.id} messages={m} frame={frame} headMessage={headMessage} focusToken={commitFocus} only={commitOnly}
          onPreview={(path) => showDiff(path, 'preview')} onKeep={(path) => showDiff(path)} onSource={(path) => go({ path })}
          onMenu={(entry, paths, at) => openMenu(at, changeMenu(menuActions, entry.path, paths, { removed: entry.worktree === 'D' || entry.index === 'D', keepDiff: () => showDiff(entry.path) }))}
          push={{ api, open: pushOpen, onOpenChange: setPushOpen }} onShowLog={() => toggleWindow('git')}
        />
      );
      case 'find': return find.activeSession ? (
        <ResultsPanel
          results={find.activeSession.results}
          sessions={find.sessions}
          activeSessionId={find.activeId}
          onSelectSession={find.setActiveId}
          onCloseSession={find.closeSession}
          onTogglePinSession={find.togglePinSession}
          messages={m} frame={frame} current={shownTarget ? { path: shownTarget.path, line: shownTarget.line } : undefined}
          onOpen={(place) => go(place, 'preview')} onKeep={(place) => go(place)}
          onMenu={(targetItem, at, groups) => {
            const fold: MenuEntry[] = [{ kind: 'item', label: m.menu.expandResults, icon: icon('chevrons-up-down'), onSelect: groups.expand }, { kind: 'item', label: m.menu.collapseResults, icon: icon('chevrons-down-up'), onSelect: groups.collapse }];
            if (!targetItem) openMenu(at, fold);
            else if (targetItem.location) { const { location } = targetItem; openMenu(at, lineMenu(menuActions, location.path, location.line, location.text, () => go({ path: location.path, line: location.line, column: location.column }))); }
            else openMenu(at, tidy([{ kind: 'item', label: m.menu.open, icon: icon('file'), onSelect: () => go({ path: targetItem.path }) }, ...fold, { kind: 'separator' }, ...fileMenu(menuActions, targetItem.path)]));
          }}
          {...(find.activeSession.results.scope && find.activeSession.query?.kind === 'usages' ? { onScope: find.widenActiveScope } : {})}
        />
      ) : (
        <>
          <WindowHeader title={m.tools.find} frame={frame} messages={m} />
          <div className="grid w-full max-w-72 gap-0.5 p-2">
            {start.filter((item) => item.keys === KEYS.text || item.keys === KEYS.everywhere).map((item) => (
              <button key={item.label} type="button" onClick={item.run} className="flex h-7 items-center justify-between gap-6 rounded-md px-2 text-xs text-fg-2 hover:bg-hover hover:text-fg">
                <span>{item.label}</span>
                <kbd className="font-sans text-2xs text-fg-4">{item.keys}</kbd>
              </button>
            ))}
          </div>
        </>
      );
      case 'git': return (
        <GitLogPanel
          key={project.id} api={api} vcs={vcs} messages={m} frame={frame} visible={visible} head={headHash} path={gitLog.path} select={gitSelect} onPath={(path) => setGitLog(path ? { path } : {})}
          onOpenDiff={(tab, how) => openDiff(tab, how)} onMenu={openMenu}
        />
      );
      case 'terminal': return ui.ProjectTerminals ? (
        <section aria-label={m.tools.terminal} className="flex min-h-0 flex-1 flex-col">
          <WindowHeader title={m.tools.terminal} frame={frame} messages={m} />
          <ui.ProjectTerminals projectId={project.id} visible={visible} {...(terminalOpen ? { open: terminalOpen } : {})} onSummary={setTerminals} className="min-h-0 flex-1" />
        </section>
      ) : null;
      case 'agent': return (
        <AgentWindow
          projectId={project.id} sessionId={agentId} onSession={(id) => update({ agent: id })} visible={visible} frame={frame} messages={m}
          onOpenPath={(path, line) => toolFile.current?.(path, line)}
        />
      );
      case 'structure': return (
        <>
          <WindowHeader title={m.tools.structure} frame={frame} messages={m} />
          {active ? (
            <Outline
              items={outlineItems} loading={outline?.path === active && !outline.result}
              line={readingLine} messages={m} onJump={(line, column) => go({ path: active, line, column })}
              onMenu={(item, chain, at) => openMenu(at, declarationMenu(menuActions, active, item, chain))}
            />
          ) : <p className="px-3 py-2 text-xs text-fg-3">{m.noFile}</p>}
        </>
      );
      default: {
        const view = toolViews.find((item) => `view:${item.id}` === id);
        const ToolView = ui.ProjectView;
        return view && ToolView ? (
          <>
            <WindowHeader title={view.title} frame={frame} messages={m} />
            <ToolView projectId={project.id} viewId={view.id} visible={visible} onOpenFile={openToolFile} />
          </>
        ) : null;
      }
    }
  };
  /** An area's windows: the shown one, and those opened before kept mounted and hidden. */
  const areaWindows = (area: 'left' | 'right' | 'bottom') => {
    const current = tw.shown[area];
    const ids = new Set([...tw.mounted, ...(current ? [current] : [])]);
    return [...ids].filter((id) => tw.areaOf(id) === area).map((id) => (
      <div key={id} className={cn('flex min-h-0 flex-1 flex-col', id !== current && 'hidden')}>
        {renderWindow(id, id === current && shown && !maximized)}
      </div>
    ));
  };
  const areaOpen = (area: 'left' | 'right' | 'bottom') => Boolean(tw.shown[area]) && !maximized;
  const stripeShown = new Set(maximized ? [] : Object.values(tw.shown).filter((id): id is string => Boolean(id)));
  const inArea = (area: 'left' | 'right' | 'bottom') => windows.filter((window) => tw.areaOf(window.id) === area);
  const stripeToggle = (id: string) => toggleWindow(id);
  const stripeMenu = (id: string, at: { x: number; y: number }) => openMenu(at, windowMenu(m, tw.frame(id)));
  // The right area is as wide as a side panel while it shows a conversation or another plugin's view.
  const rightMin = tw.shown.right === 'structure' ? PANES.outline.min : TOOL_MIN;
  const rightWidth = Math.max(layout.outline, rightMin);

  return (
    <div
      ref={page} className="flex h-full min-h-0 flex-col"
      // Escape belongs to the editor/reader here, as in an IDE (close a find, collapse multi-cursor, restore a maximized editor): it never closes the page.
      onKeyDown={(event) => { if (event.key !== 'Escape' || event.defaultPrevented) return; event.preventDefault(); if (maximized) setMaximized(false); }}
    >
      {scopeBar}
      {HeaderActions && ui.ProjectTaskBar && (
        <HeaderActions><div className="md:-mr-2.5">
          <ui.ProjectTaskBar projectId={project.id} visible={shown} activeViewId={shownView && !maximized ? shownView.slice('view:'.length) : undefined} onOpenView={(id) => openWindow(`view:${id}`)} />
        </div></HeaderActions>
      )}
      <SearchDialog
        api={api} projectId={project.id} messages={m} open={searchOpen && shown} onOpenChange={setSearchOpen} tab={searchTab} onTabChange={setSearchTab} focusToken={searchFocus}
        query={searchQuery} onQueryChange={setSearchQuery} options={findOptions} onOptionsChange={(findOpts) => update({ find: findOpts })} module={moduleDir}
        recent={saved.recent ?? []} actions={actions} activeFile={active} onPick={(place) => go(place)} onTextResults={textSearch}
      />
      {active && (
        <FileStructureDialog
          open={structureOpen && shown}
          onOpenChange={setStructureOpen}
          items={outlineItems}
          loading={outline?.path === active && !outline.result}
          focusToken={structureFocus}
          line={readingLine}
          messages={m}
          onJump={(line, column) => go({ path: active, line, column })}
        />
      )}
      {find.peek && (
        <DefinitionPeek
          api={api}
          projectId={project.id}
          word={find.peek.word}
          locations={find.peek.locations}
          point={find.peek.point}
          messages={m}
          onPick={(place) => { const origin = find.peek?.from; find.setPeek(undefined); go(place, 'keep', origin); }}
          onOpenInFind={find.openPeekInFind}
          onClose={() => find.setPeek(undefined)}
        />
      )}
      {find.hover && !find.peek && !menu && (
        <SymbolHoverCard
          api={api}
          projectId={project.id}
          path={find.hover.path}
          at={find.hover.at}
          point={find.hover.point}
          messages={m}
          onJump={(place) => { const origin = find.hover ? { path: find.hover.path, line: find.hover.at.line, column: find.hover.at.column } : undefined; find.setHover(undefined); go(place, 'keep', origin); }}
          onClose={() => find.setHover(undefined)}
          onHoverEnter={find.keepHoverOpen}
          onHoverLeave={find.scheduleHoverDismiss}
        />
      )}
      {ui.ContextMenu && <ui.ContextMenu at={menu?.at} entries={menu?.entries ?? []} onClose={() => setMenu(undefined)} />}

      <div className="relative flex min-h-0 flex-1">
        {!isNarrow && (
          <>
            <ToolStripe side="left" label={m.windows.leftStripe} groups={[inArea('left'), inArea('bottom')]} shown={stripeShown} onToggle={stripeToggle} onMenu={stripeMenu} />
            <aside aria-label={windows.find((window) => window.id === tw.shown.left)?.title} style={{ width: layout.tree }} className={cn('relative flex min-h-0 shrink-0 flex-col edge-r bg-sidebar', !areaOpen('left') && 'hidden')}>
              {areaWindows('left')}
              {ui.ResizeHandle && (
                <ui.ResizeHandle
                  axis="x" grow={1} value={layout.tree} min={PANES.tree.min} max={PANES.tree.max} label={m.resizeTree} className="absolute inset-y-0 -right-1 w-2"
                  onPreview={(treeWidth) => resize({ tree: treeWidth })} onChange={(treeWidth) => keepLayout({ tree: treeWidth })} onReset={() => keepLayout({ tree: LAYOUT.tree })}
                />
              )}
            </aside>
          </>
        )}
        {/* On a phone the window chosen covers the page. */}
        {isNarrow && cover && tw.areaOf(cover) && (
          <div className="absolute inset-0 z-(--z-panel) flex min-h-0 flex-col bg-sidebar">{renderWindow(cover, shown)}</div>
        )}

        {/* Tabs, the file's place and the editor (single or split). */}
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="flex h-9 shrink-0 items-stretch edge-b">
            <div className="flex shrink-0 items-center gap-0.5 px-1.5">
              {isNarrow && ui.Menu && (
                <ui.Menu
                  align="start" tip={m.windows.menu}
                  trigger={<ui.Button size="icon-sm" variant="quiet" aria-label={m.windows.menu}><PanelLeft /></ui.Button>}
                  entries={windows.map((window) => { const Icon = window.icon; return { kind: 'item' as const, label: window.title, icon: <Icon />, onSelect: () => setCover(window.id) }; })}
                />
              )}
              <ui.Tip label={m.actions.back} kbd={KEYS.back}><ui.Button size="icon-sm" variant="quiet" aria-label={m.actions.back} disabled={!history.canBack} onClick={back}><ArrowLeft /></ui.Button></ui.Tip>
              <ui.Tip label={m.actions.forward} kbd={KEYS.forward}><ui.Button size="icon-sm" variant="quiet" aria-label={m.actions.forward} disabled={!history.canForward} onClick={forward}><ArrowRight /></ui.Button></ui.Tip>
            </div>
            <EditorTabs
              tabs={saved.tabs} active={activeTab} preview={preview} dirty={dirtySet} pinned={pinnedSet} messages={m} onMenu={tabMenu}
              onTogglePin={togglePin}
              onReorder={reorderTabs}
              // A preview tab is kept; any other maximizes the editor, or restores it, as the IDE's double click does.
              onDoubleClick={(path) => { if (path === preview && !dirtySet.has(path)) keep(path); else setMaximized((value) => !value); }}
              onSelect={(path) => { setFocusedPane('main'); if (path !== activeTab) go({ path }); }}
              onClose={(path) => { void closeTabs([path]); }}
            />
            <div className="flex shrink-0 items-center gap-0.5 px-1.5">
              <ui.Tip label={m.search} kbd={KEYS.everywhere}><ui.Button size="icon-sm" variant="quiet" aria-label={m.search} onClick={() => openSearch('all')}><Search /></ui.Button></ui.Tip>
            </div>
          </div>

          <div ref={splitContainerRef} className="relative flex min-h-0 flex-1">
            {/* Primary editor pane */}
            <div
              className="flex min-w-0 flex-col"
              style={splitFile ? { flexGrow: splitRatio, flexBasis: 0 } : { flex: '1 1 0%' }}
              onMouseDown={() => setFocusedPane('main')}
            >
              {active && (
                <div className="flex h-7 shrink-0 items-center gap-1 edge-b pr-1.5">
                  <nav ref={crumbs} aria-label={active} className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto whitespace-nowrap px-3 text-xs text-fg-3 scrollbar-none">
                    {active.split('/').map((segment, at, parts) => {
                      const path = parts.slice(0, at + 1).join('/');
                      const last = at === parts.length - 1;
                      return (
                        <span key={at} className="flex items-center gap-0.5">
                          {at > 0 && <Chevron className="size-3 text-fg-4" />}
                          {last ? (
                            <span onContextMenu={(event) => openMenu(point(event), fileMenu(menuActions, path))} className="rounded px-0.5 text-fg-2 hover:bg-hover">{segment}</span>
                          ) : (
                            <BreadcrumbDirMenu
                              api={api}
                              dirPath={path}
                              label={segment}
                              currentFile={active}
                              onSelectFile={(next) => go({ path: next })}
                              onContextMenu={(event) => openMenu(point(event), folderMenu(menuActions, path))}
                            />
                          )}
                        </span>
                      );
                    })}
                    {/* Where the caret is in the file's declarations, with a breadcrumb symbol picker (0px width cost). */}
                    {symbolChain.map((item, at) => {
                      const isLast = at === symbolChain.length - 1;
                      const list = isLast && item.children?.length ? item.children : at === 0 ? outlineItems : symbolChain[at - 1]?.children;
                      const labelEl = (
                        <button
                          type="button"
                          onClick={ui.Menu && list?.length ? undefined : () => go({ path: active, line: item.line, column: item.column })}
                          onContextMenu={(event) => openMenu(point(event), declarationMenu(menuActions, active, item, symbolChain.slice(0, at + 1)))}
                          className="flex items-center gap-1 rounded px-1 py-0.5 text-fg-2 hover:bg-hover hover:text-fg"
                        >
                          <KindMark kind={item.kind} className="size-3.5" />
                          <span>{item.name}</span>
                        </button>
                      );
                      return (
                        <span key={`${item.line}:${item.name}`} className="flex items-center gap-0.5">
                          <Chevron className="size-3 text-fg-4" />
                          {ui.Menu && list?.length ? (
                            <ui.Menu
                              align="start"
                              trigger={labelEl}
                              entries={list.slice(0, 80).map((entry) => ({
                                kind: 'radio' as const,
                                icon: <KindMark kind={entry.kind} className="size-3.5" />,
                                label: entry.name,
                                checked: entry.line === item.line && entry.name === item.name,
                                onSelect: () => go({ path: active, line: entry.line, column: entry.column }),
                              }))}
                            />
                          ) : labelEl}
                        </span>
                      );
                    })}
                  </nav>
                  {canWrite && mainDirty && (
                    <ui.Tip label={mainEdit?.conflict ? m.editor.overwrite : m.editor.save} {...(mainEdit?.conflict ? {} : { kbd: KEYS.save })}>
                      <ui.Button size="xs" variant="primary" busy={Boolean(mainEdit?.saving)} onClick={() => sendCommand('save', 'main')}>
                        {mainEdit?.conflict ? m.editor.overwrite : m.editor.save}
                      </ui.Button>
                    </ui.Tip>
                  )}
                  {quote && <ui.Tip label={m.quoteFile}><ui.Button size="icon-xs" variant="quiet" aria-label={m.quoteFile} onClick={() => quoteRef({ path: active })}><Quote /></ui.Button></ui.Tip>}
                </div>
              )}
              {activeDiff && activeTab ? (
                <DiffTabView
                  key={activeTab} api={api} tab={activeDiff} messages={m} layout={layout.diff ?? 'split'} onLayout={(diff) => keepLayout({ diff })}
                  revision={vcs.status} shown={shown} canRevert={canWrite && !readOnly}
                  onOpenSource={(path, line) => go({ path, ...(line !== undefined ? { line } : {}) })} onReverted={vcs.refresh}
                />
              ) : active && ui.CodeFile ? (
                <ui.CodeFile
                  key={`${active}:${revision}`}
                  projectId={project.id}
                  path={active}
                  editable={canWrite}
                  readOnly={readOnly}
                  watching={shown}
                  wordWrap={Boolean(layout.wordWrap)}
                  indent={indentByPath[active]}
                  stateKey={`main:${revision}\0${project.id}\0${active}`}
                  onEditState={setMainEdit}
                  onSaved={onFileSaved}
                  onSaveAll={() => { void saveAll(); }}
                  target={shownTarget}
                  outline={outlineItems}
                  stickyScroll
                  colorHints
                  onSymbol={(at, intent, pt) => onSymbol(active, at, intent, pt)}
                  onSymbolHover={(at, pt) => find.onSymbolHover(active, at, pt)}
                  onViewport={git.onViewport}
                  folding
                  command={command}
                  onMenu={(at, pt) => codeMenuAt(active, 'main', at, pt)}
                  onTopLine={(line: number) => { setTopLine(line); tops.current.set(active, line); }}
                  onCaret={(line: number, column: number) => setCaret({ path: active, line, column })}
                  baseline={git.baseline}
                  blame={git.blame}
                  onBlameCommit={(hash: string) => showCommit(hash, active)}
                  {...(canWrite && !readOnly && hasGit ? { onRevertChange: (change: GitLineChange) => revertHunk(active, change) } : {})}
                  {...(quote ? { onLine: (line: { path: string; line: number; text: string }) => quoteRef(line) } : {})}
                />
              ) : (
                <div className="flex flex-1 items-center justify-center p-6">
                  <div className="grid w-full max-w-72 gap-0.5">
                    {start.map((item) => (
                      <button key={item.label} type="button" onClick={item.run} className="flex h-8 items-center justify-between gap-6 rounded-md px-3 text-sm text-fg-2 hover:bg-hover hover:text-fg">
                        <span>{item.label}</span>
                        <kbd className="font-sans text-xs text-fg-4">{item.keys}</kbd>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Optional side-by-side split editor pane */}
            {splitFile && ui.CodeFile && (
              <div
                className="relative flex min-w-0 flex-col edge-l max-md:hidden"
                style={{ flexGrow: 1 - splitRatio, flexBasis: 0 }}
                onMouseDown={() => setFocusedPane('split')}
              >
                {ui.ResizeHandle && splitContainerWidth > 0 && (
                  <ui.ResizeHandle
                    axis="x"
                    grow={-1}
                    value={Math.round(splitContainerWidth * (1 - splitRatio))}
                    min={Math.max(200, Math.round(splitContainerWidth * 0.2))}
                    max={Math.round(splitContainerWidth * 0.8)}
                    label={m.editor.split}
                    className="absolute inset-y-0 -left-1 z-10 w-2"
                    onPreview={(rightPx) => resize({ splitRatio: clampSplitRatio(1 - rightPx / splitContainerWidth) })}
                    onChange={(rightPx) => keepLayout({ splitRatio: clampSplitRatio(1 - rightPx / splitContainerWidth) })}
                    onReset={() => keepLayout({ splitRatio: SPLIT_RATIO.default })}
                  />
                )}
                <div className="flex h-7 shrink-0 items-center gap-1 edge-b pl-3 pr-1">
                  {ui.Menu ? (
                    <ui.Menu
                      align="start"
                      trigger={
                        <button type="button" title={splitFile} className="flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-xs text-fg-2 hover:bg-hover hover:text-fg">
                          {ui.FileIcon && <ui.FileIcon name={fileName(splitFile)} className="size-3.5 shrink-0" />}
                          <span className="truncate">{fileName(splitFile)}</span>
                          {splitDirty && <span className="size-1.5 shrink-0 rounded-full bg-fg-3" />}
                          <ChevronDown className="size-3 shrink-0 text-fg-4" />
                        </button>
                      }
                      entries={saved.tabs.filter((tab) => !isDiffKey(tab)).map((tab) => ({
                        kind: 'radio' as const,
                        label: `${fileName(tab)}${dirtySet.has(tab) ? ' •' : ''}`,
                        checked: tab === splitFile,
                        onSelect: () => openToSide(tab),
                      }))}
                    />
                  ) : (
                    <span className="truncate text-xs text-fg-2">{fileName(splitFile)}</span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-2xs text-fg-4">{dirName(splitFile)}</span>
                  {canWrite && splitDirty && (
                    <ui.Tip label={splitEdit?.conflict ? m.editor.overwrite : m.editor.save} {...(splitEdit?.conflict ? {} : { kbd: KEYS.save })}>
                      <ui.Button size="xs" variant="primary" busy={Boolean(splitEdit?.saving)} onClick={() => sendCommand('save', 'split')}>
                        {splitEdit?.conflict ? m.editor.overwrite : m.editor.save}
                      </ui.Button>
                    </ui.Tip>
                  )}
                  <ui.Tip label={m.editor.closeSplit}>
                    <ui.Button size="icon-xs" variant="quiet" aria-label={m.editor.closeSplit} onClick={closeSplit}><CloseIcon /></ui.Button>
                  </ui.Tip>
                </div>
                <ui.CodeFile
                  key={`split:${splitFile}:${revision}`}
                  projectId={project.id}
                  path={splitFile}
                  editable={canWrite}
                  readOnly={readOnly}
                  watching={shown}
                  wordWrap={Boolean(layout.wordWrap)}
                  indent={indentByPath[splitFile]}
                  stateKey={`split:${revision}\0${project.id}\0${splitFile}`}
                  onEditState={setSplitEdit}
                  onSaved={onFileSaved}
                  onSaveAll={() => { void saveAll(); }}
                  target={splitTarget && splitTarget.path === splitFile ? splitTarget : undefined}
                  stickyScroll
                  colorHints
                  onSymbol={(at, intent, pt) => onSymbol(splitFile, at, intent, pt)}
                  onSymbolHover={(at, pt) => find.onSymbolHover(splitFile, at, pt)}
                  onCaret={(line: number, column: number) => setSplitCaret({ path: splitFile, line, column })}
                  onTopLine={(line: number) => { tops.current.set(splitFile, line); }}
                  folding
                  command={splitCommand}
                  onMenu={(at, pt) => codeMenuAt(splitFile, 'split', at, pt)}
                  {...(quote ? { onLine: (line: { path: string; line: number; text: string }) => quoteRef(line) } : {})}
                />
              </div>
            )}
          </div>

          {!isNarrow && (
            <div style={{ height: layout.results }} className={cn('relative flex shrink-0 flex-col edge-t', !areaOpen('bottom') && 'hidden')}>
              {ui.ResizeHandle && (
                <ui.ResizeHandle
                  axis="y" grow={-1} value={layout.results} min={PANES.results.min} max={PANES.results.max} label={m.resizeResults} className="absolute inset-x-0 -top-1 z-10 h-2"
                  onPreview={(value) => resize({ results: value })} onChange={(value) => keepLayout({ results: value })} onReset={() => keepLayout({ results: LAYOUT.results })}
                />
              )}
              {areaWindows('bottom')}
            </div>
          )}
        </main>

        {!isNarrow && (
          <>
            <aside aria-label={windows.find((window) => window.id === tw.shown.right)?.title} style={{ width: rightWidth }} className={cn('relative flex min-h-0 shrink-0 flex-col edge-l bg-sidebar', !areaOpen('right') && 'hidden')}>
              {ui.ResizeHandle && (
                <ui.ResizeHandle
                  axis="x" grow={-1} value={rightWidth} min={rightMin} max={PANES.outline.max} label={m.resizeOutline} className="absolute inset-y-0 -left-1 z-10 w-2"
                  onPreview={(value) => resize({ outline: value })} onChange={(value) => keepLayout({ outline: value })} onReset={() => keepLayout({ outline: rightMin === TOOL_MIN ? TOOL_MIN : LAYOUT.outline })}
                />
              )}
              {areaWindows('right')}
            </aside>
            <ToolStripe side="right" label={m.windows.rightStripe} groups={[inArea('right')]} shown={stripeShown} onToggle={stripeToggle} onMenu={stripeMenu} />
          </>
        )}
      </div>

      {/* Status bar: index, unsaved count, caret/selection, indent, line ending, wrap & read-only lock. The branch is in the page header. */}
      <div className="flex h-6 shrink-0 items-center gap-3 edge-t px-2 text-2xs text-fg-3">
        {index && <IndexStatus index={index} building={building} messages={m} onRebuild={rebuild} onOpenChange={setIndexDetail} />}
        {canWrite && dirtyPaths.length > 0 && (
          <ui.Tip label={m.editor.saveAll} kbd={KEYS.saveAll}>
            <button type="button" disabled={savingAll} onClick={() => { void saveAll(); }} className="flex items-center gap-1 rounded px-1 text-fg-2 hover:bg-hover hover:text-fg disabled:opacity-50">
              {savingAll ? <ui.Spinner className="size-3" /> : <span className="size-1.5 rounded-full bg-accent" />}
              <span>{m.editor.unsavedCount(dirtyPaths.length)}</span>
            </button>
          </ui.Tip>
        )}
        <span className="flex-1" />
        {(activeEditPath || activeEdit) && (
          <EditorStatus
            messages={m}
            keys={KEYS}
            path={activeEditPath}
            line={focusedPane === 'split' && splitFile ? (shownSplitCaret?.line ?? tops.current.get(splitFile) ?? 1) : (shownCaret?.line ?? topLine)}
            column={focusedPane === 'split' && splitFile ? shownSplitCaret?.column : shownCaret?.column}
            edit={activeEdit}
            indent={activeEditPath ? currentIndent : undefined}
            onIndent={setIndent}
            wordWrap={Boolean(layout.wordWrap)}
            onToggleWrap={toggleWrap}
            readOnly={readOnly}
            onToggleReadOnly={canWrite ? () => setReadOnly((value) => !value) : undefined}
            onGoToLine={() => openSearch('all', ':')}
            onMenu={openMenu}
          />
        )}
      </div>
    </div>
  );
}

/** Whether the view is in sight: shown by the host and its browser tab not in the background. */
function useShown(visible: boolean): boolean {
  const [foreground, setForeground] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const onChange = () => setForeground(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible && foreground;
}
