import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import type { NativeBackendCatalogEntry, Session, WorkItem, WorkItemStatus } from '@contracts';
import type { ProjectRecord } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Badge, EmptyState, Segmented, Select } from '@/components/ui/controls';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { listRowClass, RowActions, rowConceal } from '@/components/ui/list-row';
import { OfflineActionTip } from '@/components/ui/server-state';
import { SearchField } from '@/components/ui/search-field';
import { Tip } from '@/components/ui/tooltip';
import { IconCheck, IconChevronDown, IconChevronRight, IconCirclePause, IconList, IconListFilter, IconListTodo, IconMessageSquareText, IconPlay, IconPlus, IconSlash, IconSquareKanban } from '@/components/icons';
import { formatDateTime, relativeTime } from '@/lib/i18n/format';
import { MOBILE_LAYOUT_QUERY, useMediaQuery } from '@/lib/use-media-query';
import { cn, readStored, writeStored } from '@/lib/utils';
import { PageScaffold, usePageVisit } from '../PageScaffold';
import { ServerAction } from '../ServerAvailability';
import { readServerAvailability, useServerAvailability } from '../state/serverAvailability';
import { serverOfObject } from '@/lib/server-routing';
import { useLists, useNav, useStores, useWorkItems } from '../state/stores';
import { BOARD_STATUSES, WORK_ITEM_DRAG_TYPE, byAttention, byInbox, bySettled, DONE_SHOWN_MS, LIST_STATUSES, summarizeWorkItems, viewWorkItems, type WorkItemView } from './model';
import { activateWorkItem, AssigneeMark, LiveMark, SectionHeading, StatusIcon, useAssigneeLabel, useStatusLabel, useSubmissionClue, WorkItemNumber } from './parts';
import { NewWorkItemDialog, type NewWorkItemDraft } from './NewWorkItemDialog';
import { WorkItemCard } from './WorkItemCard';
import { WorkItemOverview } from './WorkItemOverview';
import { WorkItemPanel } from './WorkItemPanel';

type View = 'board' | 'list';
type DropZone = WorkItemStatus | 'watching';
const VIEW_KEY = 'riffet.workItems.view';
const PROJECT_KEY = 'riffet.workItems.project';
const FILTERS_KEY = 'riffet.workItems.filters';
const INBOX_OPEN_KEY = 'riffet.workItems.inboxOpen';
const WATCHING_OPEN_KEY = 'riffet.workItems.watchingOpen';
const ALL = '';
/** Rows or cards a section shows before 显示其余 N 项; a search shows every match. */
const SECTION_LIMIT = 10;

function readFilters(): Set<string> {
  const raw = readStored(FILTERS_KEY);
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? new Set(parsed.filter((entry): entry is string => typeof entry === 'string')) : new Set();
  } catch { return new Set(); }
}

export interface WorkItemsPageProps {
  projects: ProjectRecord[];
  sessions: Session[];
  backends: NativeBackendCatalogEntry[];
  sidebarCollapsed: boolean;
  onClose: () => void;
  onOpenSidebar: () => void;
  onExpandSidebar: () => void;
  onOpenSession: (sessionId: string) => void;
  /** Opens a conversation for the item with its assignee; false when it could not. */
  onStart: (item: WorkItem) => Promise<boolean>;
}

/** 任务看板 (docs/TASK-BOARD.md §9): the inbox and watching strip over a board or a list, and one item's panel beside them. */
export function WorkItemsPage({ projects, sessions, backends, sidebarCollapsed, onClose, onOpenSidebar, onExpandSidebar, onOpenSession, onStart }: WorkItemsPageProps) {
  const { t } = useLingui();
  const { nav, workItems, lists } = useStores();
  const server = useServerAvailability();
  const servers = useLists((state) => state.servers);
  const items = useWorkItems((state) => state.items);
  const listsSettled = useWorkItems((state) => state.settled);
  useEffect(() => { workItems.ensureLoaded(); }, [workItems]);
  const statusLabel = useStatusLabel();
  const assigneeLabel = useAssigneeLabel();
  const visit = usePageVisit('tasks');
  const visitId = visit.id;
  const selectedId = useNav((state) => state.taskId);
  const savedBoard = visit.state.taskBoard;
  const [defaultBoard] = useState(() => ({
    view: (readStored(VIEW_KEY) === 'list' ? 'list' : 'board') as View,
    projectId: readStored(PROJECT_KEY) ?? ALL,
    filters: [...readFilters()],
    query: '',
    expanded: [] as string[],
    scrollTop: 0,
  }));
  const board = savedBoard ?? defaultBoard;
  const { view: chosenView, projectId, query } = board;
  const expanded = useMemo(() => new Set(board.expanded), [board.expanded]);
  const filters = useMemo(() => new Set(board.filters), [board.filters]);
  const boardScroll = useRef<HTMLDivElement>(null);
  const detailScroll = useRef<HTMLDivElement>(null);
  // A phone has no room for columns side by side: it always lists (docs/TASK-BOARD.md §9).
  const mobile = useMediaQuery(MOBILE_LAYOUT_QUERY);
  const view: View = mobile ? 'list' : chosenView;
  const [inboxOpen, setInboxOpen] = useState(() => readStored(INBOX_OPEN_KEY) !== '0');
  const [watchingOpen, setWatchingOpen] = useState(() => readStored(WATCHING_OPEN_KEY) !== '0');
  const [draft, setDraft] = useState<NewWorkItemDraft>();
  const [dropTarget, setDropTarget] = useState<DropZone>();
  const [draggingId, setDraggingId] = useState<string>();
  const [starting, setStarting] = useState<string>();

  const liveProjects = useMemo(() => projects.filter((project) => !project.archivedAt && !project.system), [projects]);
  // Reset saved project filter if that project was archived or removed.
  const activeProjectId = projectId !== ALL && !liveProjects.some((project) => project.id === projectId) ? ALL : projectId;
  const projectName = (id: string | undefined) => id ? projects.find((project) => project.id === id)?.name : undefined;
  const views = useMemo(() => viewWorkItems(items ?? [], sessions), [items, sessions]);
  const assigneeKey = (item: WorkItem) => {
    const { assignee } = item;
    if (assignee.kind === 'member') {
      const serverId = serverOfObject(item.id);
      return serverId ? `member:${serverId}:${assignee.memberId}` : `member:${assignee.memberId}`;
    }
    return assignee.kind === 'owner' ? 'owner' : `agent:${assignee.backendId}`;
  };
  const needle = query.trim().toLowerCase();

  const shown = useMemo(() => views.filter((entry) => {
    const { item } = entry;
    if (activeProjectId !== ALL && item.projectId !== activeProjectId) return false;
    if (![...filters].every((filter) => filter.startsWith('label:') ? item.labels.includes(filter.slice(6)) : assigneeKey(item) === filter)) return false;
    if (!needle) return true;
    const project = projectName(item.projectId)?.toLowerCase() ?? '';
    const serverId = serverOfObject(item.id);
    const serverName = servers.find((server) => serverId ? server.id === serverId : server.self)?.name ?? '';
    return `#${item.number}`.includes(needle)
      || entry.title.toLowerCase().includes(needle)
      || (item.description?.toLowerCase().includes(needle) ?? false)
      || (item.watch?.note?.toLowerCase().includes(needle) ?? false)
      || project.includes(needle)
      || serverName.toLowerCase().includes(needle)
      || item.labels.some((label) => label.toLowerCase().includes(needle));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [views, activeProjectId, filters, needle, projects, servers]);

  const inbox = useMemo(() => shown.filter((entry) => entry.inInbox).sort(byInbox), [shown]);
  const watching = useMemo(() => shown.filter((entry) => entry.item.status === 'watching').sort(byAttention), [shown]);
  const today = new Date().setHours(0, 0, 0, 0);
  const overview = useMemo(() => summarizeWorkItems(shown, today), [shown, today]);
  const selected = views.find((entry) => entry.item.id === selectedId);
  const family = useMemo(() => familyOf(views), [views]);
  const boardReady = items !== undefined;
  const detailReady = Boolean(selected);

  useLayoutEffect(() => {
    if (!boardReady) return;
    const saved = nav.readVisitState(visitId)?.taskBoard;
    if (boardScroll.current) boardScroll.current.scrollTop = saved?.scrollTop ?? 0;
  }, [nav, visitId, boardReady]);
  useLayoutEffect(() => {
    if (detailReady && detailScroll.current) detailScroll.current.scrollTop = nav.readVisitState(visitId)?.taskBoard?.panelScrollTop ?? 0;
  }, [nav, visitId, detailReady]);

  useLayoutEffect(() => nav.captureVisit(() => nav.getVisit().id === visitId ? ({
    taskBoard: { ...board, scrollTop: boardScroll.current?.scrollTop ?? board.scrollTop, panelScrollTop: detailScroll.current?.scrollTop },
  }) : undefined), [nav, board, visitId]);

  const updateBoard = (change: Partial<typeof board>) => nav.updateVisit({ taskBoard: { ...board, ...change } });
  const changeView = (next: View) => { updateBoard({ view: next }); writeStored(VIEW_KEY, next === 'board' ? undefined : next); };
  const changeProject = (next: string) => { updateBoard({ projectId: next }); writeStored(PROJECT_KEY, next || undefined); };
  const toggleFilter = (key: string) => {
    const next = new Set(filters);
    if (next.has(key)) next.delete(key); else next.add(key);
    updateBoard({ filters: [...next] });
    writeStored(FILTERS_KEY, next.size ? JSON.stringify([...next]) : undefined);
  };
  const clearFilters = () => { updateBoard({ filters: [] }); writeStored(FILTERS_KEY, undefined); };
  const toggleExpanded = (key: string) => {
    const next = new Set(expanded);
    if (!next.delete(key)) next.add(key);
    updateBoard({ expanded: [...next] });
  };
  /** The first [SECTION_LIMIT] of a section unless it is expanded or a search is on. */
  const limited = (key: string, entries: WorkItemView[]) => needle || expanded.has(key) ? entries : entries.slice(0, SECTION_LIMIT);
  const moreToggle = (key: string, total: number, className?: string) => !needle && total > SECTION_LIMIT
    ? <MoreToggle hidden={total - SECTION_LIMIT} expanded={expanded.has(key)} onToggle={() => toggleExpanded(key)} className={className} />
    : null;
  const toggleInbox = () => setInboxOpen((open) => { const next = !open; writeStored(INBOX_OPEN_KEY, next ? undefined : '0'); return next; });
  const toggleWatching = () => setWatchingOpen((open) => { const next = !open; writeStored(WATCHING_OPEN_KEY, next ? undefined : '0'); return next; });

  const closeDetail = () => nav.back(() => nav.openTaskDetail(selected?.item.parentId));
  const open = (id: string) => {
    if (selectedId === id) { closeDetail(); return; }
    void nav.navigate(() => nav.openTaskDetail(id), {
      history: 'push',
      state: { taskBoard: { ...board, scrollTop: boardScroll.current?.scrollTop ?? board.scrollTop, panelScrollTop: 0 } },
    });
  };
  const start = async (item: WorkItem) => {
    if (readServerAvailability(lists.get(), { objectId: item.id }).offline) return false;
    setStarting(item.id);
    try { return await onStart(item); } finally { setStarting(undefined); }
  };
  /** Moving a card to 进行中 that has never run starts it, as 开始 would. */
  const move = (entry: WorkItemView, status: WorkItemStatus) => {
    if (entry.item.status === status) return;
    if (readServerAvailability(lists.get(), { objectId: entry.item.id }).offline) return;
    if (status === 'doing' && entry.item.status === 'todo' && !entry.sessions.length && entry.item.assignee.kind !== 'owner') { void start(entry.item); return; }
    void workItems.update(entry.item.id, { status });
  };

  const assignees = useMemo(() => {
    const seen = new Map<string, WorkItem>();
    for (const { item } of views) seen.set(assigneeKey(item), item);
    return [...seen.entries()];
  }, [views]);
  const labels = useMemo(() => [...new Set(views.flatMap(({ item }) => item.labels))].sort(), [views]);

  const empty = listsSettled && views.length === 0;
  const newDraft = (overrides: Partial<NewWorkItemDraft> = {}): NewWorkItemDraft => ({ projectId: activeProjectId || liveProjects[0]?.id, ...overrides });

  return <>
    <PageScaffold
      title={t`任务看板`}
      column="board"
      sidebarCollapsed={sidebarCollapsed}
      onClose={selectedId ? closeDetail : onClose}
      onOpenSidebar={onOpenSidebar}
      onExpandSidebar={onExpandSidebar}
      scrollRef={boardScroll}
      // A phone's top bar takes icons only (mobile.md §10.2), as 自动化's 新建 does.
      actions={(
        <ServerAction>
          {({ offline }) => mobile
            ? <Button size="icon-sm" variant="quiet" className="size-11" aria-label={t`新建任务`} disabled={offline} onClick={() => setDraft(newDraft())}><IconPlus /></Button>
            : <Button size="sm" variant="primary" disabled={offline} onClick={() => setDraft(newDraft())}><IconPlus /><Trans>新建任务</Trans></Button>}
        </ServerAction>
      )}
      pinned={selected && (
        <WorkItemPanel
          key={selected.item.id}
          view={selected}
          views={views}
          projects={liveProjects}
          backends={backends}
          starting={starting === selected.item.id}
          onStart={start}
          onOpenSession={onOpenSession}
          onOpenItem={open}
          onNewChild={(parent) => setDraft(newDraft({ parentId: parent.id, projectId: parent.projectId }))}
          onClose={closeDetail}
          scrollRef={detailScroll}
        />
      )}
    >
      {selectedId && listsSettled && !selected ? (
        <EmptyState className="mt-16" title={t`任务不可用`}>
          <Button size="sm" variant="secondary" onClick={closeDetail}><Trans>返回</Trans></Button>
        </EmptyState>
      ) : empty ? (
        <EmptyState
          className="mt-16"
          icon={<IconSquareKanban />}
          title={t`还没有任务`}
        >
          <ServerAction>
            {({ offline }) => <Button variant="secondary" disabled={offline} onClick={() => setDraft(newDraft())}><IconPlus /><Trans>新建任务</Trans></Button>}
          </ServerAction>
        </EmptyState>
      ) : <>
        <div className="mb-4 flex min-w-0 flex-wrap items-center gap-2">
          <Select
            appearance="heading"
            label={t`项目`}
            value={activeProjectId}
            onChange={changeProject}
            options={[{ value: ALL, label: t`全部项目` }, ...liveProjects.map((project) => ({ value: project.id, label: project.name }))]}
          />
          {view === 'board' && watching.length === 0 && draggingId ? (
            <div
              onDragOver={(event) => { if (!event.dataTransfer.types.includes(WORK_ITEM_DRAG_TYPE)) return; event.preventDefault(); setDropTarget('watching'); }}
              onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(undefined); }}
              onDrop={(event) => {
                setDropTarget(undefined);
                const entry = views.find(({ item }) => item.id === event.dataTransfer.getData(WORK_ITEM_DRAG_TYPE));
                if (entry) { event.preventDefault(); move(entry, 'watching'); }
              }}
              className={cn(
                'mx-2 flex h-8 flex-1 items-center justify-center gap-1.5 rounded-md border border-dashed px-3 text-xs transition-colors max-md:hidden',
                dropTarget === 'watching' ? 'border-line-strong bg-hover text-fg' : 'border-line text-fg-3',
              )}
            >
              <IconCirclePause className="size-3.5" />
              <Trans>拖到这里暂缓</Trans>
            </div>
          ) : (
            <span className="flex-1 max-md:hidden" />
          )}
          <SearchField
            value={query}
            onChange={(query) => updateBoard({ query })}
            placeholder={t`搜索任务、#编号…`}
            aria-label={t`搜索任务`}
            className="w-56 max-md:order-last max-md:w-full"
          />
          <DropdownMenu>
            <Tip label={t`筛选`}>
              <DropdownMenuTrigger asChild>
                {filters.size
                  ? <Button size="sm" variant="secondary" aria-label={t`筛选`}><IconListFilter /><span className="tabular-nums">{filters.size}</span></Button>
                  : <Button size="icon-sm" variant="quiet" aria-label={t`筛选`}><IconListFilter /></Button>}
              </DropdownMenuTrigger>
            </Tip>
            <DropdownMenuContent align="end" className="w-56" mobileSheet>
              <DropdownMenuLabel><Trans>执行者</Trans></DropdownMenuLabel>
              {assignees.map(([key, item]) => (
                <DropdownMenuCheckboxItem key={key} checked={filters.has(key)} onSelect={(event) => event.preventDefault()} onCheckedChange={() => toggleFilter(key)}>
                  <AssigneeMark assignee={item.assignee} itemId={item.id} size={16} />{assigneeLabel(item.assignee, item.id)}
                </DropdownMenuCheckboxItem>
              ))}
              {labels.length > 0 && <>
                <DropdownMenuSeparator />
                <DropdownMenuLabel><Trans>标签</Trans></DropdownMenuLabel>
                {labels.map((label) => (
                  <DropdownMenuCheckboxItem key={label} checked={filters.has(`label:${label}`)} onSelect={(event) => event.preventDefault()} onCheckedChange={() => toggleFilter(`label:${label}`)}>{label}</DropdownMenuCheckboxItem>
                ))}
              </>}
              {filters.size > 0 && <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={clearFilters}><Trans>清除筛选</Trans></DropdownMenuItem>
              </>}
            </DropdownMenuContent>
          </DropdownMenu>
          {!mobile && <Segmented
            value={view}
            onChange={changeView}
            ariaLabel={t`视图`}
            options={[{ value: 'board', label: t`看板`, icon: <IconSquareKanban /> }, { value: 'list', label: t`列表`, icon: <IconList /> }]}
          />}
        </div>

        {items !== undefined && <WorkItemOverview data={overview} />}

        {inbox.length > 0 && (
          <section className="mb-5">
            <CollapsibleHeader open={inboxOpen} onToggle={toggleInbox}>
              <SectionHeading icon={<IconListTodo />} count={inbox.length}><Trans>待处理</Trans></SectionHeading>
            </CollapsibleHeader>
            <Collapse open={inboxOpen} keep>
              <div className="rounded-card p-1 shadow-[inset_0_0_0_1px_var(--line)]">
                {limited('inbox', inbox).map((entry) => (
                  <InboxRow
                    key={entry.item.id}
                    entry={entry}
                    projectName={activeProjectId === ALL ? projectName(entry.item.projectId) : undefined}
                    selected={entry.item.id === selectedId}
                    onOpen={() => open(entry.item.id)}
                    onOpenSession={onOpenSession}
                    onDone={() => void workItems.update(entry.item.id, { status: 'done' })}
                    onResume={() => void workItems.update(entry.item.id, { status: 'doing' })}
                    onDismiss={() => void workItems.update(entry.item.id, { status: 'cancelled' })}
                  />
                ))}
                {moreToggle('inbox', inbox.length, 'm-1')}
              </div>
            </Collapse>
          </section>
        )}

        {view === 'board' && watching.length > 0 && (
          <section
            aria-label={statusLabel('watching')}
            className={cn('mb-5 rounded-card transition-colors duration-[var(--duration-fast)]', dropTarget === 'watching' && 'bg-hover')}
            onDragOver={(event) => { if (!event.dataTransfer.types.includes(WORK_ITEM_DRAG_TYPE)) return; event.preventDefault(); setDropTarget('watching'); }}
            onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(undefined); }}
            onDrop={(event) => {
              setDropTarget(undefined);
              const entry = views.find(({ item }) => item.id === event.dataTransfer.getData(WORK_ITEM_DRAG_TYPE));
              if (entry) { event.preventDefault(); move(entry, 'watching'); }
            }}
          >
            <CollapsibleHeader open={watchingOpen} onToggle={toggleWatching}>
              <SectionHeading icon={<StatusIcon status="watching" />} count={watching.length}>{statusLabel('watching')}</SectionHeading>
            </CollapsibleHeader>
            <Collapse open={watchingOpen} keep>
              <div className="rounded-card p-1 shadow-[inset_0_0_0_1px_var(--line)]">
                {limited('watching', watching).map((entry) => (
                  <WatchingRow
                    key={entry.item.id}
                    entry={entry}
                    projectName={activeProjectId === ALL ? projectName(entry.item.projectId) : undefined}
                    selected={entry.item.id === selectedId}
                    onDragStart={() => setDraggingId(entry.item.id)}
                    onDragEnd={() => { setDraggingId(undefined); setDropTarget(undefined); }}
                    onOpen={() => open(entry.item.id)}
                    onResume={() => void workItems.update(entry.item.id, { status: 'doing' })}
                    onDone={() => void workItems.update(entry.item.id, { status: 'done' })}
                    onDismiss={() => void workItems.update(entry.item.id, { status: 'cancelled' })}
                  />
                ))}
                {moreToggle('watching', watching.length, 'm-1')}
              </div>
            </Collapse>
          </section>
        )}

        {view === 'board' ? (
          <div className="-mx-1 overflow-x-auto px-1 pb-1">
            <div className="grid min-w-[912px] grid-cols-4 items-start gap-4">
              {BOARD_STATUSES.map((status) => {
                const isDoneColumn = status === 'done';
                const now = Date.now();
                const column = isDoneColumn
                  ? shown.filter(({ item }) => (item.status === 'done' || item.status === 'cancelled') && (Boolean(needle) || now - Date.parse(item.statusAt) < DONE_SHOWN_MS)).sort(bySettled)
                  : shown.filter(({ item }) => item.status === status).sort(byAttention);
                // 进行中 lists the active ones above the idle ones, so the limit keeps the active first.
                const allIdle = status === 'doing' ? column.filter((entry) => entry.live === undefined) : [];
                const allColumn = status === 'doing' ? [...column.filter((entry) => entry.live !== undefined), ...allIdle] : column;
                const sectionKey = `board:${status}`;
                const visibleColumn = limited(sectionKey, allColumn);
                const activeDoing = status === 'doing' ? visibleColumn.filter((entry) => entry.live !== undefined) : [];
                const idleDoing = status === 'doing' ? visibleColumn.filter((entry) => entry.live === undefined) : [];
                const splitDoing = status === 'doing' && activeDoing.length > 0 && idleDoing.length > 0;
                const renderCard = (entry: WorkItemView) => (
                  <WorkItemCard
                    key={entry.item.id}
                    entry={entry}
                    progress={family.children.get(entry.item.id)}
                    parentNumber={entry.item.parentId ? family.numbers.get(entry.item.parentId) : undefined}
                    projectName={activeProjectId === ALL ? projectName(entry.item.projectId) : undefined}
                    selected={entry.item.id === selectedId}
                    onDragStart={() => setDraggingId(entry.item.id)}
                    onDragEnd={() => { setDraggingId(undefined); setDropTarget(undefined); }}
                    onOpen={() => open(entry.item.id)}
                    onOpenSession={onOpenSession}
                    onWatch={() => void workItems.update(entry.item.id, { status: 'watching' })}
                    onDone={() => void workItems.update(entry.item.id, { status: 'done' })}
                    onDismiss={() => void workItems.update(entry.item.id, { status: 'cancelled' })}
                  />
                );
                return (
                  <section
                    key={status}
                    aria-label={statusLabel(status)}
                    className={cn('flex min-w-0 flex-col rounded-card transition-colors duration-[var(--duration-fast)]', dropTarget === status && 'bg-muted ring-1 ring-inset ring-line-strong')}
                    onDragOver={(event) => { if (!event.dataTransfer.types.includes(WORK_ITEM_DRAG_TYPE)) return; event.preventDefault(); setDropTarget(status); }}
                    onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(undefined); }}
                    onDrop={(event) => {
                      setDropTarget(undefined);
                      const entry = views.find(({ item }) => item.id === event.dataTransfer.getData(WORK_ITEM_DRAG_TYPE));
                      if (entry) { event.preventDefault(); move(entry, status); }
                    }}
                  >
                    <div className="flex h-9 items-center gap-2 px-2">
                      <StatusIcon status={status} />
                      <span className="text-sm font-medium text-fg">{statusLabel(status)}</span>
                      <span className="text-xs tabular-nums text-fg-4">{allColumn.length}</span>
                      {status === 'todo' && (
                        <OfflineActionTip offline={server.offline} reason={server.actionDisabledReason} className="ml-auto">
                          <Tip label={t`新建任务`} disabled={server.offline}>
                            <Button size="icon-xs" variant="quiet" className={server.offline ? undefined : 'ml-auto'} aria-label={t`新建任务`} disabled={server.offline} onClick={() => setDraft(newDraft())}><IconPlus /></Button>
                          </Tip>
                        </OfflineActionTip>
                      )}
                    </div>
                    <div className="flex min-h-24 flex-col gap-2 pt-1">
                      {splitDoing ? <>
                        {activeDoing.map(renderCard)}
                        <div className="mt-1 flex items-center gap-2 px-1 text-2xs text-fg-4">
                          <span><Trans>停下待处理</Trans></span>
                          <span className="tabular-nums">{allIdle.length}</span>
                          <span className="h-px flex-1 bg-line" />
                        </div>
                        {idleDoing.map(renderCard)}
                      </> : visibleColumn.map(renderCard)}
                      {moreToggle(sectionKey, allColumn.length)}
                    </div>
                  </section>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {LIST_STATUSES.map((status) => {
              const group = shown.filter(({ item }) => item.status === status).sort(status === 'done' || status === 'cancelled' ? bySettled : byAttention);
              if (!group.length) return null;
              return (
                <section key={status}>
                  <SectionHeading icon={<StatusIcon status={status} />} count={group.length}>{statusLabel(status)}</SectionHeading>
                  <div className="rounded-card p-1 shadow-[inset_0_0_0_1px_var(--line)]">
                    {limited(`list:${status}`, group).map((entry) => (
                      <ListRow
                        key={entry.item.id}
                        entry={entry}
                        projectName={activeProjectId === ALL ? projectName(entry.item.projectId) : undefined}
                        selected={entry.item.id === selectedId}
                        onOpen={() => open(entry.item.id)}
                      />
                    ))}
                    {moreToggle(`list:${status}`, group.length, 'm-1')}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </>}
    </PageScaffold>
    <NewWorkItemDialog
      draft={draft}
      projects={liveProjects}
      backends={backends}
      parents={views.filter(({ item }) => !item.parentId && item.status !== 'done' && item.status !== 'cancelled')}
      onClose={() => setDraft(undefined)}
      onCreated={(item, startNow) => { open(item.id); if (startNow) void start(item); }}
    />
  </>;
}

function CollapsibleHeader({ open, onToggle, children }: { open: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="group/toggle mb-0.5 inline-flex items-center gap-1 rounded-md px-0.5 text-left outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-focus"
    >
      {children}
      <span className="text-fg-4 transition-colors group-hover/toggle:text-fg-2">
        {open ? <IconChevronDown className="size-3.5" /> : <IconChevronRight className="size-3.5" />}
      </span>
    </button>
  );
}

/** Subtask progress per parent, and each item's number, for the cards. */
interface Family { children: Map<string, { done: number; total: number }>; numbers: Map<string, number> }
function familyOf(views: readonly WorkItemView[]): Family {
  const children = new Map<string, { done: number; total: number }>();
  const numbers = new Map<string, number>();
  for (const { item } of views) {
    numbers.set(item.id, item.number);
    if (!item.parentId || item.status === 'cancelled') continue;
    const count = children.get(item.parentId) ?? { done: 0, total: 0 };
    count.total += 1;
    if (item.status === 'done') count.done += 1;
    children.set(item.parentId, count);
  }
  return { children, numbers };
}

const attentionRowClass = 'min-h-9 cursor-default select-none text-fg max-md:flex-wrap max-md:gap-y-0 max-md:py-1';

function AttentionRowEnd({ reason, tone, item, time, children }: {
  reason: string;
  tone: string;
  item: WorkItem;
  time: string;
  children: ReactNode;
}) {
  return (
    <div className="grid w-64 shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 max-lg:w-52 max-md:w-full max-md:pl-6">
      <span className={cn('min-w-0 truncate text-xs', tone)}>{reason}</span>
      <AssigneeMark assignee={item.assignee} itemId={item.id} />
      <div className="grid w-20 items-center justify-items-end no-hover:w-35">
        <span className={cn('col-start-1 row-start-1 whitespace-nowrap text-right text-2xs tabular-nums text-fg-4 no-hover:sr-only', rowConceal)}>{relativeTime(time)}</span>
        <RowActions className="col-start-1 row-start-1 gap-1" onClick={(event) => event.stopPropagation()}>{children}</RowActions>
      </div>
    </div>
  );
}

export function InboxRow({
  entry, projectName, selected, onOpen, onOpenSession, onDone, onResume, onDismiss,
}: {
  entry: WorkItemView;
  projectName: string | undefined;
  selected: boolean;
  onOpen: () => void;
  onOpenSession: (sessionId: string) => void;
  onDone: () => void;
  onResume: () => void;
  onDismiss: () => void;
}) {
  const { t } = useLingui();
  const statusLabel = useStatusLabel();
  const { item, title, live, liveSession, watchDue, sessions } = entry;
  const server = useServerAvailability({ objectId: item.id });
  const stuck = live !== 'waiting' ? item.stuck : undefined;
  const targetSession = liveSession ?? sessions[0];
  const reviewClue = useSubmissionClue(item);

  const reason = stuck ? stuck.note.split('\n')[0]
    : live === 'failed' ? liveSession?.error?.split('\n')[0] || t`失败`
    : entry.question && !(liveSession && liveSession.id !== entry.question.sessionId) ? entry.question.text.split('\n')[0]
      : live === 'waiting' ? t({ message: '待确认', context: 'workbench-session-pending' })
      : watchDue ? (item.watch?.note?.split('\n')[0] || t`暂缓到期`)
      : item.status === 'review' ? (live === 'running' ? t`运行中 · 待验收` : reviewClue || statusLabel('review'))
      : statusLabel(item.status);

  const tone = live === 'waiting' || stuck || watchDue ? 'text-warning' : live === 'failed' ? 'text-danger' : 'text-fg-3';
  const showPrimaryAction = item.status === 'review' || item.status === 'watching';

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      data-work-item=""
      onClick={onOpen}
      onKeyDown={activateWorkItem(onOpen)}
      className={cn(listRowClass, attentionRowClass, selected && 'bg-active')}
    >
      <span className="grid size-4 shrink-0 place-items-center">
        {live && live !== 'running'
          ? <LiveMark live={live} words={false} />
          : <StatusIcon status={item.status} running={live === 'running'} />}
      </span>
      <WorkItemNumber item={item} className="w-9" />
      {projectName && <span className="hidden max-w-24 shrink-0 truncate text-xs text-fg-4 sm:inline">{projectName}</span>}
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <AttentionRowEnd item={item} time={item.updatedAt} tone={tone} reason={reason}>
        {targetSession && (
          <Tip label={t`打开会话`}>
            <Button size="icon-xs" variant="quiet" aria-label={t`打开会话`} onClick={() => onOpenSession(targetSession.id)}><IconMessageSquareText /></Button>
          </Tip>
        )}
        {showPrimaryAction && (
          item.status === 'review'
            ? (
              <OfflineActionTip offline={server.offline} reason={server.actionDisabledReason}>
                <Tip label={t`完成`} disabled={server.offline}>
                  <Button size="icon-xs" variant="secondary" aria-label={t`完成`} disabled={server.offline} onClick={onDone}><IconCheck /></Button>
                </Tip>
              </OfflineActionTip>
            )
            : (
              <OfflineActionTip offline={server.offline} reason={server.actionDisabledReason}>
                <Tip label={t`继续`} disabled={server.offline}>
                  <Button size="icon-xs" variant="secondary" aria-label={t`继续`} disabled={server.offline} onClick={onResume}><IconPlay /></Button>
                </Tip>
              </OfflineActionTip>
            )
        )}
        <OfflineActionTip offline={server.offline} reason={server.actionDisabledReason}>
          <Tip label={t`取消任务`} disabled={server.offline}>
            <Button size="icon-xs" variant="quiet" aria-label={t`取消任务`} disabled={server.offline} onClick={onDismiss}><IconSlash /></Button>
          </Tip>
        </OfflineActionTip>
      </AttentionRowEnd>
    </div>
  );
}

function WatchingRow({
  entry, projectName, selected, onDragStart, onDragEnd, onOpen, onResume, onDone, onDismiss,
}: {
  entry: WorkItemView;
  projectName: string | undefined;
  selected: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onOpen: () => void;
  onResume: () => void;
  onDone: () => void;
  onDismiss: () => void;
}) {
  const { t } = useLingui();
  const { item, title, live, watchDue } = entry;
  const server = useServerAvailability({ objectId: item.id });
  const [dragging, setDragging] = useState(false);
  const metaParts: string[] = [];
  if (item.watch?.delegationId) metaParts.push(t`自动追踪`);
  if (item.watch?.until) metaParts.push(watchDue ? t`已到期` : formatDateTime(item.watch.until));
  if (item.watch?.note) metaParts.push(item.watch.note.split('\n')[0]!);
  const meta = metaParts.join(' · ') || t`未设提醒`;

  return (
    <div
      role="button"
      tabIndex={0}
      draggable={!server.offline}
      aria-pressed={selected}
      data-work-item=""
      onClick={onOpen}
      onKeyDown={activateWorkItem(onOpen)}
      onDragStart={(event: DragEvent) => { event.dataTransfer.setData(WORK_ITEM_DRAG_TYPE, item.id); event.dataTransfer.effectAllowed = 'move'; setDragging(true); onDragStart(); }}
      onDragEnd={() => { setDragging(false); onDragEnd(); }}
      className={cn(
        listRowClass, attentionRowClass,
        selected && 'bg-active',
        dragging && 'opacity-40',
      )}
    >
      <span className="grid size-4 shrink-0 place-items-center"><StatusIcon status="watching" running={live === 'running'} /></span>
      <WorkItemNumber item={item} className="w-9" />
      {projectName && <span className="hidden max-w-24 shrink-0 truncate text-xs text-fg-4 sm:inline">{projectName}</span>}
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <AttentionRowEnd item={item} time={item.statusAt} tone={watchDue ? 'text-warning' : 'text-fg-3'} reason={meta}>
        <OfflineActionTip offline={server.offline} reason={server.actionDisabledReason}>
          <Tip label={t`继续`} disabled={server.offline}>
            <Button size="icon-xs" variant="quiet" aria-label={t`继续`} disabled={server.offline} onClick={onResume}><IconPlay /></Button>
          </Tip>
        </OfflineActionTip>
        <OfflineActionTip offline={server.offline} reason={server.actionDisabledReason}>
          <Tip label={t`完成`} disabled={server.offline}>
            <Button size="icon-xs" variant="quiet" aria-label={t`完成`} disabled={server.offline} onClick={onDone}><IconCheck /></Button>
          </Tip>
        </OfflineActionTip>
        <OfflineActionTip offline={server.offline} reason={server.actionDisabledReason}>
          <Tip label={t`取消任务`} disabled={server.offline}>
            <Button size="icon-xs" variant="quiet" aria-label={t`取消任务`} disabled={server.offline} onClick={onDismiss}><IconSlash /></Button>
          </Tip>
        </OfflineActionTip>
      </AttentionRowEnd>
    </div>
  );
}

function ListRow({ entry, projectName, selected, onOpen }: { entry: WorkItemView; projectName: string | undefined; selected: boolean; onOpen: () => void }) {
  const { item, title, live } = entry;
  const closed = item.status === 'done' || item.status === 'cancelled';
  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      data-work-item=""
      onClick={onOpen}
      onKeyDown={activateWorkItem(onOpen)}
      className={cn('flex min-h-9 w-full min-w-0 cursor-default select-none items-center gap-2 rounded-md px-2.5 text-sm outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-focus no-hover:min-h-11', selected && 'bg-active')}
    >
      <StatusIcon status={item.status} running={live === 'running'} />
      <WorkItemNumber item={item} className="w-9" />
      {projectName && <span className="hidden max-w-24 shrink-0 truncate text-xs text-fg-4 sm:inline">{projectName}</span>}
      <span className={cn('min-w-0 flex-1 truncate', closed ? 'text-fg-2' : 'text-fg')}>{title}</span>
      {item.labels.map((label) => <Badge key={label} className="max-md:hidden">{label}</Badge>)}
      {live !== 'running' && <LiveMark live={live} />}
      <AssigneeMark assignee={item.assignee} itemId={item.id} />
      <span className="w-12 shrink-0 text-right text-xs tabular-nums text-fg-3">{relativeTime(closed ? item.statusAt : item.updatedAt)}</span>
    </div>
  );
}

/** Ends a section cut to [SECTION_LIMIT]: shows the rest, then folds them away again. */
function MoreToggle({ hidden, expanded, onToggle, className }: { hidden: number; expanded: boolean; onToggle: () => void; className?: string }) {
  const { t } = useLingui();
  return (
    <Button size="xs" variant="quiet" className={cn('self-start text-fg-3', className)} aria-expanded={expanded} onClick={onToggle}>
      <IconChevronDown className={expanded ? 'rotate-180' : undefined} />
      {expanded ? t`收起` : t`显示其余 ${hidden} 项`}
    </Button>
  );
}
