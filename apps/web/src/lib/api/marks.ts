import type { Mark, MarkCreateRequest, MarkFacets, MarkListPage, MarkListQuery, MarkLocation, MarkPrompt, MarkUpdateRequest } from '@contracts';
import { currentServer, locate, serverOfObject, serverPath } from '../server-routing';
import { json, request, requestList } from './transport';

export function marksApi(base: string) {
  return {
    /** 收藏, newest first. Read conditionally: a list push re-reads it, and an unchanged one costs a 304. */
    marks: async (query: MarkListQuery, etag?: string, signal?: AbortSignal) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (Array.isArray(value)) for (const item of value) params.append(key, String(item));
        else if (value !== undefined && value !== '') params.set(key, String(value));
      }
      const owner = query.sessionId ?? query.projectId;
      const server = currentServer() ?? serverOfObject(owner);
      const result = await requestList<MarkListPage>(`${base}?${params}`, etag, signal);
      // A late response must not repopulate the routing table after unlink.
      if (server && !signal?.aborted && serverOfObject(owner) === server && !result.unchanged) locate(result.data.marks.map(mark => mark.id), server);
      return result;
    },
    markFacets: (etag?: string, signal?: AbortSignal) => requestList<MarkFacets>(`${base}/facets`, etag, signal),
    /** Idempotent on the client-generated `id`; the same message again answers with the existing mark. */
    createMark: async (body: MarkCreateRequest) => {
      const server = currentServer() ?? serverOfObject(body.sessionId);
      const mark = await request<Mark>(serverPath(base, server), json('POST', body));
      // Re-saving the same message can return an existing mark with another id.
      if (server && serverOfObject(body.sessionId) === server) locate([mark.id], server);
      return mark;
    },
    updateMark: (id: string, body: MarkUpdateRequest) => request<Mark>(`${base}/${encodeURIComponent(id)}`, json('PATCH', body)),
    /** `keepalive` lets a delete sent while the page unloads outlive it. */
    deleteMarks: async (ids: string[], { keepalive = false } = {}) => {
      const groups = new Map<string | undefined, string[]>();
      for (const id of ids) {
        const server = currentServer() ?? serverOfObject(id);
        const group = groups.get(server);
        if (group) group.push(id);
        else groups.set(server, [id]);
      }
      const removed: string[] = [];
      const failed: { ids: string[]; error: unknown }[] = [];
      await Promise.all([...groups].map(async ([server, ids]) => {
        try {
          if (ids.length === 1) await request<void>(serverPath(`${base}/${encodeURIComponent(ids[0]!)}`, server), { method: 'DELETE', keepalive });
          else await request<void>(serverPath(`${base}/delete`, server), { ...json('POST', { ids }), keepalive });
          removed.push(...ids);
        } catch (error) { failed.push({ ids, error }); }
      }));
      return { removed, failed };
    },
    locateMark: (id: string, signal?: AbortSignal) => request<MarkLocation>(`${base}/${encodeURIComponent(id)}/locate`, { signal }),
    markPrompt: (id: string) => request<MarkPrompt>(`${base}/${encodeURIComponent(id)}/prompt`),
  };
}
