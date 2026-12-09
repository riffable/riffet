import { afterEach, expect, it, vi } from 'vitest';
import { cacheSnapshot, clearCaches } from '@/lib/cache-registry';
import { createCatalogStore } from './catalogStore';

afterEach(() => vi.unstubAllGlobals());

it.each(['', 'linked'])('reads the target again when its previous probe predates an install (%s)', async serverId => {
  const base = serverId ? '/api/servers/linked' : '/api';
  const entry = { backendId: 'pi', label: 'pi', profiles: [], models: [], capabilities: {} };
  let finishFirst!: (response: Response) => void;
  const stale = new Promise<Response>(resolve => { finishFirst = resolve; });
  const recheck = vi.fn()
    .mockReturnValueOnce(stale)
    .mockResolvedValueOnce(Response.json([{ ...entry, available: true }]));
  vi.stubGlobal('fetch', (path: string) => {
    if (path === base + '/backends?recheckMissing=1') return recheck();
    if (path === base + '/settings') return Promise.resolve(Response.json({}));
    throw new Error('Unexpected request ' + path);
  });
  const store = createCatalogStore({ offline: () => false });
  const first = store.recheckBackends(serverId);
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
  const reopened = store.recheckBackends(serverId);
  finishFirst(Response.json([{ ...entry, available: false, cliMissing: true }]));
  await Promise.all([first, reopened]);
  expect(recheck).toHaveBeenCalledTimes(2);
  const entries = serverId ? store.get().remoteBackends[serverId] : store.get().backends;
  expect(entries).toEqual([{ ...entry, available: true }]);
});

it('shows an oversized provider catalog without retaining it or evicting another provider', async () => {
  const store = createCatalogStore({ offline: () => false });
  const cache = () => cacheSnapshot().find(({ name }) => name === 'catalog-profiles')!;
  const profiles = ['small', 'large'].map((id) => ({ id, name: id, backendId: 'pi' as const }));
  const response = (description: string) => Response.json({
    backendId: 'pi', label: 'pi', profiles, available: true, capabilities: {},
    models: [{ value: 'm', name: 'model', configOptions: [{ description }] }],
  });
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(response('short'))
    .mockResolvedValueOnce(response('x'.repeat(cache().maxWeight! / 2))));
  store.loadProfiles('project', 'pi', profiles.slice(0, 1), 'small');
  await vi.waitFor(() => expect(store.get().profileCatalogs?.key).toBe('small'));
  store.loadProfiles('project', 'pi', profiles.slice(1), 'large');
  await vi.waitFor(() => expect(store.get().profileCatalogs?.key).toBe('large'));
  expect(cache().size).toBe(1);
  expect(store.peekProfiles('project', 'pi', profiles).map(({ profile }) => profile.id)).toEqual(['small']);
  clearCaches();
  expect(cache().weight).toBe(0);
  expect(store.get().profileCatalogs?.entries[0]?.profile.id).toBe('large');
});

it('isolates session catalog cache entries by backend and profile across provider switches', async () => {
  const store = createCatalogStore({ offline: () => false });
  const profiles = [
    { id: 'default', name: 'Cursor CLI', backendId: 'cursor' as const },
    { id: 'tmates', name: 'tmates', backendId: 'cursor' as const },
  ];
  const defaultEntry = {
    backendId: 'cursor', label: 'Cursor', available: true, profiles, capabilities: {},
    models: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', configOptions: [] }],
    continuations: [{ profile: profiles[1]!, models: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', configOptions: [] }] }],
  };
  const tmatesEntry = {
    backendId: 'cursor', label: 'Cursor', available: true, profiles, capabilities: {},
    models: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', configOptions: [] }],
    continuations: [{ profile: profiles[0]!, models: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', configOptions: [] }] }],
  };
  const removedPendingEntry = {
    backendId: 'cursor', label: 'Cursor', available: true, profiles, capabilities: {},
    models: [],
    continuations: [{ profile: profiles[0]!, models: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', configOptions: [] }] }],
  };

  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json(defaultEntry))
    .mockResolvedValueOnce(Response.json(tmatesEntry))
    .mockResolvedValueOnce(Response.json(removedPendingEntry)));

  await store.load({ projectId: 'proj', sessionId: 'sess-iso', backendId: 'cursor', profileId: 'default', key: 'k1' });
  expect(store.peek({ projectId: 'proj', sessionId: 'sess-iso', backendId: 'cursor', profileId: 'default' })).toEqual(defaultEntry);
  // Switching to tmates must not paint default's stale continuations containing tmates.
  expect(store.peek({ projectId: 'proj', sessionId: 'sess-iso', backendId: 'cursor', profileId: 'tmates' })).toBeUndefined();

  await store.load({ projectId: 'proj', sessionId: 'sess-iso', backendId: 'cursor', profileId: 'tmates', key: 'k2' });
  expect(store.peek({ projectId: 'proj', sessionId: 'sess-iso', backendId: 'cursor', profileId: 'tmates' })).toEqual(tmatesEntry);
  expect(store.peek({ projectId: 'proj', sessionId: 'sess-iso', backendId: 'cursor', profileId: 'default' })).toEqual(defaultEntry);

  // An explicit empty models array carrying continuations (pendingChoiceRemoved) replaces cached models.
  await store.load({ projectId: 'proj', sessionId: 'sess-iso', backendId: 'cursor', profileId: 'tmates', key: 'k3' });
  expect(store.get().result).toEqual({ key: 'k3', entry: removedPendingEntry });
});
