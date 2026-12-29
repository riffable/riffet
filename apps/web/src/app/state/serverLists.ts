import { LINK_BUDGET, type LinkedTeamMember, type ServerInfo, type Session, type TerminalInfo, type WorkflowEvent, type WorkItem, type WorkItemCreate } from '@contracts';
import { api, isUnreachable, type Bootstrap, type ProjectRecord } from '@/lib/api';
import { entryListCache, linkedListCache, type ListCache } from '@/lib/list-cache';
import { forgetServer, locate, serverOfObject } from '@/lib/server-routing';
import { createStore, type Store } from '@/lib/store';
import { invalidateModelUsage } from '@/lib/usage-store';
import { errorMessage } from '@/lib/utils';
import { createListsStore, type ChangeRevisions, type ListsDeps, type ListsState, type ListsStore } from './listsStore';
import type { WorkItemsState } from './workItemsStore';

export interface ServerListsState extends ListsState {
  /** This server first, then the servers linked with it (`server-links-v1`); empty on a server without links. */
  servers: ServerInfo[];
  /** Each linked server's lists: read (`fresh`), being read, or not reachable (`offline`). */
  linkedStatus: Readonly<Record<string, ListsState['status']>>;
  linkedDiagrams: Readonly<Record<string, ListsState['diagrams']>>;
  /** Display rosters keyed by the owning server id. An omitted server has provided no roster. */
  linkedTeams: Readonly<Record<string, readonly LinkedTeamMember[]>>;
}

interface Linked { store: ListsStore; cache: ListCache; workOnly: (state: ListsState) => ListsState; unsubscribe: () => void; disconnect?: () => void }

/**
 * The lists of every server this workbench reaches (docs/SERVER-LINKS.md §5). Each server's lists are kept by
 * their own `createListsStore`, which reads that server through the entry and follows its lists stream; this
 * merges them into the one set of lists the workbench shows. With no linked server it passes the entry's
 * lists through unchanged.
 *
 * A write goes to the store of the server the object lives on: its own id, then its project's, then the server
 * the caller names (a conversation or project just created on a linked server is in no list yet).
 */
export function createServerLists(deps: ListsDeps) {
  const entry = createListsStore(deps);
  const linked = new Map<string, Linked>();
  const workItemsState = createStore<WorkItemsState>(entry.workItems.get());
  let boardRequested = false;
  const mergeWorkItems = () => {
    const states = [entry.workItems.get(), ...[...linked.values()].map((peer) => peer.store.workItems.get())];
    const mergeField = <K extends 'summaries' | 'items'>(key: K): WorkItemsState[K] => {
      const parts = states.flatMap((state) => state[key] ? [state[key]!] : []);
      if (parts.length <= 1) return parts[0];
      const next = parts.flat() as NonNullable<WorkItemsState[K]>;
      const held = workItemsState.get()[key];
      return held?.length === next.length && held.every((item, index) => item === next[index]) ? held : next;
    };
    workItemsState.set({
      summaries: mergeField('summaries'),
      items: mergeField('items'),
      supported: states.some((state) => state.supported),
      settled: states.every((state) => state.settled),
    });
  };
  entry.workItems.subscribe(mergeWorkItems);
  const changeListeners = new Set<(revisions: ChangeRevisions, serverId: string | undefined) => void>();
  const announce = (revisions: ChangeRevisions, serverId?: string) => {
    for (const listener of [...changeListeners]) listener(revisions, serverId);
  };
  entry.onChanged((revisions) => announce(revisions));
  const workflowListeners = new Set<(event: WorkflowEvent | undefined) => void>();
  const agentCallListeners = new Set<(event: { callerSessionId: string } | undefined) => void>();
  entry.onWorkflowEvent((event) => {
    for (const listener of [...workflowListeners]) listener(event);
  });
  entry.onAgentCallsChanged((event) => {
    for (const listener of [...agentCallListeners]) listener(event);
  });
  let connected = false;
  const initialServers = entryListCache.load()?.bootstrap.servers ?? [];
  const store = createStore<ServerListsState>({ ...entry.get(), servers: initialServers, linkedStatus: {}, linkedDiagrams: {}, linkedTeams: {} });
  const statuses = (): ServerListsState['linkedStatus'] => {
    const next = Object.fromEntries([...linked].map(([id, item]) => [id, item.store.get().status]));
    const held = store.get().linkedStatus;
    const same = Object.keys(next).length === Object.keys(held).length && Object.entries(next).every(([id, status]) => held[id] === status);
    return same ? held : next;
  };

  /** Merged arrays are rebuilt only when one of their inputs changed, so selectors see stable references. */
  let lastInputs: unknown[] = [];
  let lastMerged: Pick<ListsState, 'sessions' | 'projects' | 'terminals'> | undefined;
  const merge = () => {
    const base = entry.get();
    const { linkedDiagrams: heldDiagrams, linkedTeams: heldTeams } = store.get();
    const peers = [...linked].map(([id, item]) => ({ id, item, state: item.store.get() }));
    const known = peers.filter(({ state }) => state.diagrams);
    const linkedDiagrams = known.length === Object.keys(heldDiagrams).length && known.every(({ id, state }) => heldDiagrams[id] === state.diagrams)
      ? heldDiagrams : Object.fromEntries(known.map(({ id, state }) => [id, state.diagrams]));
    const teams = peers.flatMap(({ id, state }) => state.loaded && state.linkedTeamMembers ? [[id, state.linkedTeamMembers] as const] : []);
    const linkedTeams = teams.length === Object.keys(heldTeams).length && teams.every(([id, members]) => heldTeams[id] === members)
      ? heldTeams : Object.fromEntries(teams);
    const others = peers.filter(({ state }) => state.loaded).map(({ item, state }) => item.workOnly(state));
    const linkedStatus = statuses();
    if (!others.length) {
      lastInputs = [];
      lastMerged = undefined;
      store.set({ ...base, linkedStatus, linkedDiagrams, linkedTeams });
      return;
    }
    const inputs = [base.sessions, base.projects, base.terminals, ...others.flatMap((state) => [state.sessions, state.projects, state.terminals])];
    if (!lastMerged || inputs.length !== lastInputs.length || inputs.some((value, index) => value !== lastInputs[index])) {
      lastInputs = inputs;
      lastMerged = {
        sessions: [base.sessions, ...others.map((state) => state.sessions)].flat()
          .sort((a, b) => (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt)),
        projects: [base.projects, ...others.map((state) => state.projects)].flat(),
        terminals: [base.terminals, ...others.map((state) => state.terminals)].flat(),
      };
    }
    store.set({ ...base, ...lastMerged, linkedStatus, linkedDiagrams, linkedTeams });
  };

  /** Records where a linked server's objects are, so requests about them reach it (`server-routing.ts`). */
  const located = new Map<string, unknown[]>();
  const record = (serverId: string, state: ListsState) => {
    const seen = located.get(serverId);
    if (seen && seen[0] === state.sessions && seen[1] === state.projects && seen[2] === state.terminals) return;
    located.set(serverId, [state.sessions, state.projects, state.terminals]);
    locate(state.projects.map((item) => item.id), serverId);
    locate(state.sessions.map((item) => item.id), serverId);
    locate(state.terminals.map((item) => item.id), serverId);
    // An attempt group is reached by its own id (`/api/attempts/<groupId>`); its conversations name it.
    locate(state.sessions.flatMap((item) => item.origin?.groupId ? [item.origin.groupId] : []), serverId);
  };

  const open = (serverId: string) => {
    let held: Linked | undefined;
    const reload = () => { if (held) void loadLinked(held.store); };
    const cache = linkedListCache(serverId);
    const linkedStore = createListsStore({
      settings: deps.settings,
      selectedSessionId: deps.selectedSessionId,
      handlers: { selectSession: (session) => deps.handlers.selectSession(session), reload },
      server: serverId,
      cache,
      retired: () => linked.get(serverId) !== held,
    });
    record(serverId, linkedStore.get());
    const stopStore = linkedStore.subscribe(() => { record(serverId, linkedStore.get()); merge(); });
    const stopWorkflow = linkedStore.onWorkflowEvent((event) => {
      if (event) {
        locate([
          event.projectId,
          ...(event.runId ? [event.runId] : []),
          ...(event.sessionId ? [event.sessionId] : []),
        ], serverId);
      }
      for (const listener of [...workflowListeners]) listener(event);
    });
    const stopAgentCalls = linkedStore.onAgentCallsChanged((event) => {
      if (event) locate([event.callerSessionId], serverId);
      for (const listener of [...agentCallListeners]) listener(event);
    });
    const stopChanges = linkedStore.onChanged((revisions) => announce(revisions, serverId));
    const stopWorkItems = linkedStore.workItems.subscribe(mergeWorkItems);
    const unsubscribe = () => { stopStore(); stopWorkflow(); stopAgentCalls(); stopChanges(); stopWorkItems(); };
    held = { store: linkedStore, cache, workOnly: createWorkOnly(), unsubscribe };
    linked.set(serverId, held);
    if (connected) { void loadLinked(linkedStore); held.disconnect = linkedStore.connect(); }
    if (boardRequested) linkedStore.workItems.ensureLoaded();
  };
  const close = (serverId: string) => {
    const held = linked.get(serverId);
    if (!held) return;
    held.disconnect?.();
    held.unsubscribe();
    held.store.workItems.retire();
    linked.delete(serverId);
    located.delete(serverId);
    forgetServer(serverId);
    // A read still in flight, or a write already scheduled, must not bring the kept copy back.
    held.cache.retire();
    held.cache.clear();
  };
  /** A linked server that cannot be reached keeps its last lists on screen, marked offline. */
  const loadLinked = (target: ListsStore) => target.load().catch((error: unknown) => {
    target.fail(errorMessage(error, ''), isUnreachable(error));
  });

  /**
   * Opens a store for each linked server this one may operate and whose protocol it speaks, and closes the rest.
   * A server that left the list takes its kept copy with it.
   */
  const adopt = (servers: ServerInfo[]) => {
    const wanted = new Set(servers.filter((item) => !item.self && item.outbound && item.compatible).map((item) => item.id));
    const listed = new Set(servers.map((item) => item.id));
    for (const item of store.get().servers) {
      if (!item.self && !listed.has(item.id)) invalidateModelUsage({ serverId: item.id }, { revalidate: false });
    }
    for (const id of [...linked.keys()]) if (!wanted.has(id)) close(id);
    for (const id of wanted) if (!linked.has(id)) open(id);
    store.set({ servers });
    merge();
    mergeWorkItems();
  };
  adopt(initialServers);

  // A slower server list read must not put a closed link back after a newer read removed it.
  let serverReads = 0, adoptedRead = 0;
  const adoptRead = (servers: ServerInfo[], read: number) => {
    if (read < adoptedRead) return;
    adoptedRead = read;
    adopt(servers);
  };
  const refreshServers = () => {
    const read = ++serverReads;
    void api.servers().then(({ servers }) => adoptRead(servers, read)).catch(() => { /* the next push or reconnect retries */ });
  };

  /** The store holding an object, found by the first of `ids` some server is known to hold; the entry's by default. */
  const holder = (serverId: string | undefined, ...ids: Array<string | undefined>): ListsStore | undefined => {
    const server = serverId ?? ids.map((id) => serverOfObject(id)).find(Boolean);
    if (!server) return entry;
    // A server whose store is closed (no longer linked, or no longer allowed) takes no writes.
    return linked.get(server)?.store;
  };
  const every = (): ListsStore[] => [entry, ...[...linked.values()].map((item) => item.store)];
  const workItemsForWrite = (serverId?: string) => {
    if (entry.get().status === 'offline' || (serverId && store.get().servers.find((server) => server.id === serverId)?.online === false)) return undefined;
    return holder(serverId)?.workItems;
  };
  const taskOwner = (id: string) => {
    const target = workItemsForWrite(serverOfObject(id));
    return target?.get().summaries?.some((item) => item.id === id) ? target : undefined;
  };
  const projectOnServer = (projectId: string, serverId: string | undefined) =>
    serverOfObject(projectId) === serverId && store.get().projects.some((project) => project.id === projectId);

  entry.subscribe(merge);

  return {
    get: store.get,
    /** A link removed and added again gets a new store, even if its server id is unchanged. */
    captureServer(serverId?: string) {
      const original = holder(serverId);
      return () => original !== undefined && holder(serverId) === original;
    },
    subscribe: store.subscribe,
    workItems: {
      get: workItemsState.get,
      subscribe: workItemsState.subscribe,
      ensureLoaded(sessionId?: string) {
        if (sessionId) holder(undefined, sessionId)?.workItems.ensureLoaded();
        else {
          boardRequested = true;
          for (const target of every()) target.workItems.ensureLoaded();
        }
      },
      async create(body: Omit<WorkItemCreate, 'id'>) {
        if (body.parentId && !taskOwner(body.parentId)) return undefined;
        const serverId = serverOfObject(body.parentId ?? body.projectId);
        if (body.projectId && !projectOnServer(body.projectId, serverId)) return undefined;
        return workItemsForWrite(serverId)?.create(body);
      },
      async update(id: string, body: Parameters<ListsStore['workItems']['update']>[1]) {
        if (body.projectId && !projectOnServer(body.projectId, serverOfObject(id))) return undefined;
        return taskOwner(id)?.update(id, body);
      },
      async remove(id: string) { return taskOwner(id)?.remove(id) ?? false; },
      async command(id: string, run: Parameters<ListsStore['workItems']['command']>[1]) { return taskOwner(id)?.command(id, run); },
      accept(item: WorkItem, serverId: string | undefined) { holder(serverId)?.workItems.accept(item); },
    },
    /** Writes the entry server's own fields; the merged lists follow from each server's store. */
    set: ((update) => entry.set(update as Parameters<ListsStore['set']>[0])) as Store<ServerListsState>['set'],
    /**
     * The entry's bootstrap with every server's lists, which the selection is judged against. A linked server already
     * kept is not waited for; one read for the first time is, up to `LINK_BUDGET.firstListWaitMs`.
     */
    async load(): Promise<Bootstrap> {
      const read = ++serverReads;
      const data = await entry.load();
      adoptRead(data.servers ?? [], read);
      const first: Array<Promise<unknown>> = [];
      for (const item of linked.values()) {
        const loading = loadLinked(item.store);
        if (!item.store.get().loaded) first.push(loading);
      }
      if (first.length) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.all(first), new Promise((resolve) => { timer = setTimeout(resolve, LINK_BUDGET.firstListWaitMs); })]);
        clearTimeout(timer);
      }
      const merged = store.get();
      return { ...data, projects: merged.projects, sessions: merged.sessions, terminals: merged.terminals };
    },
    connect(): () => void {
      connected = true;
      const stopEntry = entry.connect();
      for (const item of linked.values()) item.disconnect ??= item.store.connect();
      const stopServers = entry.onServers(refreshServers);
      return () => {
        connected = false;
        stopEntry();
        stopServers();
        for (const item of linked.values()) { item.disconnect?.(); item.disconnect = undefined; }
      };
    },
    // A new worktree's project is on its origin's server.
    upsertProject(project: ProjectRecord, serverId?: string) { holder(serverId, project.id, project.worktree?.originProjectId)?.upsertProject(project); },
    replaceProject(project: ProjectRecord) { holder(undefined, project.id)?.replaceProject(project); },
    upsertSession(session: Session, serverId?: string) {
      const target = holder(serverId, session.id, session.projectId);
      if (target === entry) {
        const { projects, sessions } = entry.get();
        // An answer arriving after unlink has lost its routing entry; accept only work owned here.
        if (!projects.some((item) => item.id === session.projectId) && !sessions.some((item) => item.id === session.id)) return;
      }
      target?.upsertSession(session);
    },
    upsertTerminal(terminal: TerminalInfo, serverId?: string) { holder(serverId, terminal.id, terminal.projectId)?.upsertTerminal(terminal); },
    removeTerminal(id: string) { holder(undefined, id)?.removeTerminal(id); },
    beginTerminalClose(id: string) { return holder(undefined, id)?.beginTerminalClose(id) ?? false; },
    settleTerminalClose(id: string, restore?: TerminalInfo) { holder(undefined, id, restore?.projectId)?.settleTerminalClose(id, restore); },
    markHandedOff(sessionId: string, to: string) { holder(undefined, sessionId)?.markHandedOff(sessionId, to); },
    adoptTerminal(found: TerminalInfo, sessionId: string) { holder(undefined, sessionId)?.adoptTerminal(found, sessionId); },
    removeSessions(ids: readonly string[]) { for (const target of every()) target.removeSessions(ids); },
    refreshCache() { for (const target of every()) target.refreshCache(); },
    // These writes belong to the entry's personal info and full team records.
    setOwner: entry.setOwner,
    upsertTeamMember: entry.upsertTeamMember,
    removeTeamMember: entry.removeTeamMember,
    fail: entry.fail,
    retryConnection(serverId?: string) {
      if (serverId) {
        linked.get(serverId)?.store.retryConnection();
        refreshServers();
      } else {
        entry.retryConnection();
      }
    },
    onChanged: entry.onChanged,
    onServerChanged(listener: (revisions: ChangeRevisions, serverId: string | undefined) => void): () => void {
      changeListeners.add(listener);
      return () => { changeListeners.delete(listener); };
    },
    onTask: entry.onTask,
    onPlugins: entry.onPlugins,
    onDevices: entry.onDevices,
    onChannels: entry.onChannels,
    onPluginApprovals: entry.onPluginApprovals,
    onInbox: entry.onInbox,
    onCouncil: entry.onCouncil,
    onWorkflowEvent(listener: (event: WorkflowEvent | undefined) => void): () => void {
      workflowListeners.add(listener);
      return () => { workflowListeners.delete(listener); };
    },
    onAgentCallsChanged(listener: (event: { callerSessionId: string } | undefined) => void): () => void {
      agentCallListeners.add(listener);
      return () => { agentCallListeners.delete(listener); };
    },
    isStreamOpen(objectId?: string): boolean {
      const serverId = objectId ? serverOfObject(objectId) : undefined;
      if (serverId) return linked.get(serverId)?.store.isStreamOpen() ?? false;
      return entry.isStreamOpen();
    },
    onServers: entry.onServers,
    onSecurity: entry.onSecurity,
  };
}

export type ServerLists = ReturnType<typeof createServerLists>;

/**
 * Work objects and the dedicated assistant projects named by the linked roster. Kept per server so
 * the merged work lists keep their references across connection and roster metadata updates.
 */
function createWorkOnly(): (state: ListsState) => ListsState {
  let last: { from: unknown[]; kept: Pick<ListsState, 'projects' | 'sessions' | 'terminals'> } | undefined;
  return (state) => {
    const from = [state.projects, state.sessions, state.terminals, state.linkedTeamMembers];
    if (!last || from.some((value, index) => value !== last!.from[index])) {
      const system = new Set(state.projects.filter((item) => item.system).map((item) => item.id));
      const members = new Map(state.linkedTeamMembers?.filter((member) => member.scope.kind !== 'project').map((member) => [member.projectId, member.id]));
      const assistant = new Map(state.projects.flatMap((item) => {
        const memberId = item.system === 'assistant' ? members.get(item.id) : undefined;
        return memberId && (!item.agentMemberId || item.agentMemberId === memberId) ? [[item.id, memberId] as const] : [];
      }));
      const previous = last?.kept;
      const keep = <T,>(incoming: T[], held: T[] | undefined): T[] =>
        held && incoming.length === held.length && incoming.every((item, index) => item === held[index]) ? held : incoming;
      last = {
        from,
        kept: system.size ? {
          projects: keep(state.projects.filter((item) => !system.has(item.id) || assistant.has(item.id)), previous?.projects),
          sessions: keep(state.sessions.filter((item) => {
            if (!system.has(item.projectId)) return true;
            const memberId = assistant.get(item.projectId);
            return memberId && (item.agentMemberId === memberId || (!item.agentMemberId && item.origin?.kind !== 'call'));
          }), previous?.sessions),
          terminals: keep(state.terminals.filter((item) => !system.has(item.projectId)), previous?.terminals),
        } : { projects: state.projects, sessions: state.sessions, terminals: state.terminals },
      };
    }
    return { ...state, ...last.kept };
  };
}
