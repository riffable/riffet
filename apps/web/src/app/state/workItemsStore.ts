import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { summarizeWorkItem, type WorkItem, type WorkItemCreate, type WorkItemPatch, type WorkItemSummary } from '@contracts';
import { apiFor, etagRevision } from '@/lib/api';
import { HttpError } from '@/lib/errors';
import { reconcileById } from '@/lib/reconcile';
import { locate } from '@/lib/server-routing';
import { createStore } from '@/lib/store';
import { toast } from '@/lib/toast';
import { errorMessage, newId } from '@/lib/utils';

// Coalesce the list pushes from a running turn into one conditional read per server.
const PUSH_DEBOUNCE_MS = 250;

export interface WorkItemsState {
  summaries: WorkItemSummary[] | undefined;
  items: WorkItem[] | undefined;
  supported: boolean;
  /** A full list attempt has answered, including an unreachable server or a legacy endpoint. */
  settled: boolean;
}

function upsert<T extends { id: string }>(items: T[], item: T): T[] {
  return items.some((entry) => entry.id === item.id)
    ? items.map((entry) => entry.id === item.id ? item : entry)
    : [item, ...items];
}

/** Owns one server's tasks and its bootstrap/list revisions for the lifetime of that server's lists. */
export function createWorkItemsStore(
  serverId: string | undefined,
  initialSummaries: WorkItemSummary[] | undefined,
  onSummariesChanged: () => void,
  canWrite: () => boolean,
) {
  const api = apiFor(serverId);
  const store = createStore<WorkItemsState>({ summaries: initialSummaries, items: undefined, supported: true, settled: false });
  let etag: string | undefined;
  let knownRevision: number | undefined;
  let ticket = 0;
  let loaded = false;
  let wantFullList = false;
  let retired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: AbortController | undefined;
  let readAgain = false;
  // Remove each queue once its last action settles.
  const writes = new Map<string, Promise<unknown>>();
  let creating = 0;
  const optimistic = new Map<string, WorkItemSummary>();

  const record = (summaries: WorkItemSummary[]) => locate(summaries.map((item) => item.id), serverId);
  if (initialSummaries) record(initialSummaries);

  const publish = (incoming: WorkItemSummary[], update: Partial<WorkItemsState> = {}) => {
    const previous = store.get().summaries;
    const summaries = previous ? reconcileById(previous, incoming) : incoming;
    record(summaries);
    store.set({ ...update, summaries });
    // A server may confirm the exact optimistic summary already on screen.
    onSummariesChanged();
  };

  const invalidate = () => {
    ticket += 1;
    etag = undefined;
    knownRevision = undefined;
    if (inFlight) readAgain = true;
  };

  const read = async () => {
    if (retired) return;
    if (inFlight || writes.size || creating) { readAgain = true; return; }
    readAgain = false;
    const controller = new AbortController();
    inFlight = controller;
    const begun = ++ticket;
    try {
      const result = await api.workItems(etag, controller.signal);
      if (retired || begun !== ticket) return;
      ticket += 1;
      if (result.unchanged) return;
      etag = result.etag;
      knownRevision = etagRevision(etag);
      const current = store.get().items;
      const items = current ? reconcileById(current, result.data.items) : result.data.items;
      loaded = true;
      publish(items.map(summarizeWorkItem), { items, supported: true, settled: true });
    } catch (error) {
      if (retired || begun !== ticket) return;
      if (error instanceof HttpError && error.status === 404) {
        loaded = false;
        etag = undefined;
        knownRevision = undefined;
        publish([], { items: [], supported: false, settled: true });
      } else store.set({ settled: true });
    } finally {
      inFlight = undefined;
      if (readAgain) void read();
    }
  };

  const replace = (item: WorkItem) => publish(
    upsert(store.get().summaries ?? [], summarizeWorkItem(item)),
    { items: upsert(store.get().items ?? [], item), supported: true },
  );

  const serialize = <T,>(id: string, run: () => Promise<T>): Promise<T | undefined> => {
    const done = Promise.resolve(writes.get(id)).catch(() => undefined).then(async () => {
      if (retired || !canWrite()) return undefined;
      invalidate();
      try { return await run(); }
      catch (error) { readAgain = true; throw error; }
    }).finally(() => {
      if (writes.get(id) === done) writes.delete(id);
      if (readAgain) void read();
    });
    // Let a rejected request settle before the next write to this item.
    writes.set(id, done);
    return done;
  };

  return {
    get: store.get,
    subscribe: store.subscribe,
    ticket: () => ticket,
    cachedSummaries: () => {
      const { summaries } = store.get();
      return optimistic.size ? summaries?.map((entry) => optimistic.get(entry.id) ?? entry) : summaries;
    },
    absorbBootstrap(summaries: WorkItemSummary[] | undefined, revision: number | undefined, requestedTicket: number) {
      if (requestedTicket !== ticket || writes.size || creating) {
        if (loaded) void read();
        return;
      }
      if (summaries === undefined) {
        if (!loaded && store.get().supported) void read();
        return;
      }
      if (loaded && revision !== undefined && revision === etagRevision(etag)) return;
      ticket += 1;
      knownRevision = revision;
      publish(summaries, { supported: true });
      if (loaded || inFlight || wantFullList) void read();
    },
    changed(revision: number | undefined) {
      if (revision !== undefined && revision === knownRevision && (loaded || !wantFullList)) return;
      clearTimeout(timer);
      timer = setTimeout(() => void read(), PUSH_DEBOUNCE_MS);
    },
    ensureLoaded() {
      wantFullList = true;
      if (!loaded && !inFlight && store.get().supported) void read();
    },
    retire() {
      retired = true;
      clearTimeout(timer);
      inFlight?.abort();
    },
    async create(body: Omit<WorkItemCreate, 'id'>): Promise<WorkItem | undefined> {
      if (retired || !canWrite()) return undefined;
      creating += 1;
      invalidate();
      try {
        const item = await api.createWorkItem({ ...body, id: newId() });
        if (retired) return undefined;
        replace(item);
        return item;
      } catch (error) {
        readAgain = true;
        toast.error(errorMessage(error, i18n._(msg`无法创建任务`)));
        return undefined;
      } finally {
        creating -= 1;
        if (readAgain) void read();
      }
    },
    async update(id: string, body: WorkItemPatch): Promise<WorkItem | undefined> {
      try {
        return await serialize(id, async () => {
          const before = store.get();
          const item = before.items?.find((entry) => entry.id === id);
          const summary = before.summaries?.find((entry) => entry.id === id);
          const status = body.status ?? summary?.status;
          if (summary) optimistic.set(id, summary);
          const patch = Object.fromEntries(Object.entries(body).map(([key, value]) => [key, value ?? undefined]));
          store.set({
            ...(before.items && item ? { items: upsert(before.items, {
              ...item, ...patch,
              ...(status !== 'watching' ? { watch: undefined } : {}),
              ...(status && status !== item.status ? { statusAt: new Date().toISOString() } : {}),
            }) } : {}),
            ...(before.summaries && summary && (body.status || body.watch !== undefined) ? { summaries: upsert(before.summaries, {
              ...summary, status: status ?? summary.status,
              watchUntil: status === 'watching' && body.watch !== null ? body.watch?.until ?? summary.watchUntil : undefined,
            }) } : {}),
          });
          try {
            const saved = await api.updateWorkItem(id, body);
            optimistic.delete(id);
            if (retired) return undefined;
            replace(saved);
            return saved;
          } catch (error) {
            optimistic.delete(id);
            // Other items may have completed their own writes meanwhile.
            const current = store.get();
            if (!retired) store.set({
              ...(current.items && item ? { items: upsert(current.items, item) } : {}),
              ...(current.summaries && summary ? { summaries: upsert(current.summaries, summary) } : {}),
            });
            throw error;
          }
        });
      } catch (error) {
        toast.error(errorMessage(error, i18n._(msg`无法修改任务`)));
        return undefined;
      }
    },
    async remove(id: string): Promise<boolean> {
      try {
        return Boolean(await serialize(id, async () => {
          await api.deleteWorkItem(id);
          if (retired) return false;
          const { items, summaries } = store.get();
          publish(summaries?.filter((item) => item.id !== id) ?? [], { items: items
            ?.filter((item) => item.id !== id)
            .map((item) => item.parentId === id ? { ...item, parentId: undefined } : item) });
          return true;
        }));
      } catch (error) {
        toast.error(errorMessage(error, i18n._(msg`无法删除任务`)));
        return false;
      }
    },
    /** Other commands that return a fresh task use the same queue as status changes. */
    command(id: string, run: (api: ReturnType<typeof apiFor>) => Promise<WorkItem>) {
      return serialize(id, async () => {
        const item = await run(api);
        if (retired) return undefined;
        replace(item);
        return item;
      });
    },
    /** Task returned by the session-conversion route, whose id was unknown when the request started. */
    accept(item: WorkItem) {
      if (retired) return;
      invalidate();
      if (writes.has(item.id)) { readAgain = true; return; }
      replace(item);
    },
  };
}
