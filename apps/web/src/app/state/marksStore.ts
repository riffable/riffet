import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import type { Mark, MarkCreateRequest, MarkUpdateRequest } from '@contracts';
import { apiFor, etagRevision } from '@/lib/api';
import { serverOfObject } from '@/lib/server-routing';
import { createStore } from '@/lib/store';
import { toast } from '@/lib/toast';
import { errorMessage } from '@/lib/utils';
import type { ServerLists, ServerListsState } from './serverLists';

/** One conversation's marks are read in one request, at the server's largest page. */
const SESSION_LIMIT = 200;
/** A burst of list pushes (a running turn sends several) costs one conditional re-read. */
const PUSH_DEBOUNCE_MS = 250;

export const sessionMarksKey = (sessionId: string, serverId: string | undefined) => JSON.stringify([serverId, sessionId]);
export const markDeleteFailure = msg`无法删除收藏`;

export interface MarksState {
  /** Newest first, for conversations with an active reader and a completed first read. */
  bySession: ReadonlyMap<string, readonly Mark[]>;
  /** Signals to views that hold their own query. */
  revision: number;
}

interface Watch {
  key: string;
  sessionId: string;
  serverId: string | undefined;
  current: () => boolean;
  readers: number;
  etag?: string;
  reading?: AbortController;
  readFailed?: boolean;
}

interface ServerPush {
  current: () => boolean;
  revision: number | undefined;
  pending: boolean;
}

/** Each open conversation owns its list. Writes and list-stream notifications follow its server. */
export function createMarksStore(lists: Pick<ServerLists, 'onServerChanged' | 'captureServer' | 'subscribe'> & { get: () => Pick<ServerListsState, 'servers'> }) {
  const store = createStore<MarksState>({ bySession: new Map(), revision: 0 });
  const active = new Map<string, Watch>();
  const pushes = new Map<string | undefined, ServerPush>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const change = () => store.set((state) => ({ revision: state.revision + 1 }));
  const publish = (key: string, marks?: readonly Mark[]) => store.set((state) => {
    if (state.bySession.get(key) === marks) return {};
    const bySession = new Map(state.bySession);
    if (marks) bySession.set(key, marks);
    else bySession.delete(key);
    return { bySession };
  });

  const read = async (watch: Watch) => {
    if (!watch.current()) return;
    watch.reading?.abort();
    const controller = new AbortController();
    watch.reading = controller;
    try {
      const result = await apiFor(watch.serverId).marks({ sessionId: watch.sessionId, limit: SESSION_LIMIT }, watch.etag, controller.signal);
      if (controller.signal.aborted || !watch.current()) return;
      watch.readFailed = false;
      if (result.unchanged) return;
      watch.etag = result.etag;
      publish(watch.key, result.data.marks);
    } catch {
      if (!controller.signal.aborted) watch.readFailed = true;
    } finally {
      if (watch.reading === controller) watch.reading = undefined;
    }
  };

  const release = (watch: Watch) => {
    if (active.get(watch.key) !== watch) return;
    watch.reading?.abort();
    active.delete(watch.key);
    publish(watch.key);
  };

  const patch = (watch: Watch, update: (marks: readonly Mark[]) => readonly Mark[]) => {
    if (!watch.current()) return;
    const marks = store.get().bySession.get(watch.key);
    watch.etag = undefined;
    if (marks) publish(watch.key, update(marks));
    if (watch.reading || !marks) void read(watch);
  };

  lists.subscribe(() => {
    for (const watch of active.values()) if (!watch.current()) release(watch);
    for (const [serverId, push] of pushes) if (!push.current()) pushes.delete(serverId);
  });
  lists.onServerChanged(({ marks }, serverId) => {
    const prior = pushes.get(serverId);
    const repeated = marks !== undefined && prior?.revision === marks;
    if (repeated && ![...active.values()].some((watch) => watch.serverId === serverId && watch.readFailed)) return;
    pushes.set(serverId, { current: lists.captureServer(serverId), revision: marks, pending: true });
    timer ??= setTimeout(() => {
      timer = undefined;
      for (const [serverId, push] of pushes) {
        if (!push.pending || !push.current()) continue;
        push.pending = false;
        for (const watch of active.values()) {
          if (watch.serverId === serverId && (watch.readFailed || push.revision === undefined || push.revision !== etagRevision(watch.etag))) void read(watch);
        }
      }
      change();
    }, PUSH_DEBOUNCE_MS);
  });

  const actions = {
    watch(sessionId: string, serverId = serverOfObject(sessionId)): () => void {
      const key = sessionMarksKey(sessionId, serverId);
      let watch = active.get(key);
      if (!watch) {
        const current = lists.captureServer(serverId);
        if (!current()) return () => {};
        watch = { key, sessionId, serverId, current, readers: 0 };
        active.set(key, watch);
        void read(watch);
      }
      const held = watch;
      held.readers += 1;
      return () => { if (--held.readers === 0) release(held); };
    },
    async create(body: MarkCreateRequest, serverId = serverOfObject(body.sessionId)): Promise<Mark | undefined> {
      const current = lists.captureServer(serverId);
      try {
        if (!current()) throw new Error();
        const mark = await apiFor(serverId).createMark(body);
        if (!current()) return undefined;
        const watch = active.get(sessionMarksKey(mark.sessionId, serverId));
        if (watch) patch(watch, (marks) => marks.some((item) => item.id === mark.id)
          ? marks.map((item) => item.id === mark.id ? mark : item) : [mark, ...marks].slice(0, SESSION_LIMIT));
        change();
        return mark;
      } catch (error) { toast.error(errorMessage(error, i18n._(msg`无法收藏`))); return undefined; }
    },
    async update(id: string, body: MarkUpdateRequest, serverId = serverOfObject(id)): Promise<Mark | undefined> {
      const current = lists.captureServer(serverId);
      try {
        if (!current()) throw new Error();
        const mark = await apiFor(serverId).updateMark(id, body);
        if (!current()) return undefined;
        const watch = active.get(sessionMarksKey(mark.sessionId, serverId));
        if (watch) patch(watch, (marks) => marks.map((item) => item.id === id ? mark : item));
        change();
        return mark;
      } catch (error) { toast.error(errorMessage(error, i18n._(msg`无法修改收藏`))); return undefined; }
    },
    async remove(ids: string[], serverId?: string): Promise<string[]> {
      const owners = new Map(ids.map((id) => [id, serverId ?? serverOfObject(id)]));
      const current = new Map([...new Set(owners.values())].map((server) => [server, lists.captureServer(server)]));
      const { servers } = lists.get();
      try {
        if (serverId && !current.get(serverId)?.()) throw new Error();
        const { removed, failed } = await apiFor(serverId).deleteMarks(ids);
        const deleted = new Set(removed);
        const deletedServers = new Set(removed.map((id) => owners.get(id)));
        const failedServers = new Set(failed.flatMap(({ ids: group }) => group.map((id) => owners.get(id))));
        for (const watch of active.values()) {
          if (!current.get(watch.serverId)?.()) continue;
          if (failedServers.has(watch.serverId)) { void read(watch); continue; }
          if (!deletedServers.has(watch.serverId)) continue;
          const marks = store.get().bySession.get(watch.key);
          const remains = marks?.filter((mark) => owners.get(mark.id) !== watch.serverId || !deleted.has(mark.id));
          if (remains && remains.length !== marks?.length) patch(watch, () => remains);
          else if (!marks || watch.reading) void read(watch);
        }
        if (removed.length || failed.length) change();
        for (const { ids: group, error } of failed) {
          const server = owners.get(group[0]!);
          const name = servers.find((item) => server ? item.id === server : item.self)?.name;
          toast.error(errorMessage(error, i18n._(markDeleteFailure)), { details: name });
        }
        return removed;
      } catch (error) { toast.error(errorMessage(error, i18n._(markDeleteFailure))); return []; }
    },
  };
  return { ...store, ...actions };
}

export type MarksStore = ReturnType<typeof createMarksStore>;
