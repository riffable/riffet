import { afterEach, expect, it, vi } from 'vitest';
import { MODEL_PICKER_BUDGET } from '@contracts';
import { invalidateModelUsage, usageStore, type UsageTarget } from './usage-store';

const local: UsageTarget = { backendId: 'claude', profileId: 'account' };
const peer: UsageTarget = { ...local, serverId: 'peer' };
const reading = (fetchedAt: string) => Response.json({ models: {}, fetchedAt });

function pendingResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => {
  invalidateModelUsage(undefined, { revalidate: false });
  vi.unstubAllGlobals();
});

it('shares one reading, supersedes an older request and isolates the linked server', async () => {
  const older = pendingResponse();
  const newer = pendingResponse();
  const fetcher = vi.fn<typeof fetch>()
    .mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise).mockResolvedValueOnce(reading('peer'));
  vi.stubGlobal('fetch', fetcher);
  const plugin = vi.fn(() => usageStore.read(local).usage?.fetchedAt);
  const picker = vi.fn(() => usageStore.read({ ...local, serverId: '' }).usage?.fetchedAt);
  const stopPlugin = usageStore.subscribe(plugin);
  const stopPicker = usageStore.subscribe(picker);
  try {
    const first = usageStore.load(local);
    expect(usageStore.load({ ...local, serverId: '' })).toBe(first);
    await Promise.resolve();
    expect(fetcher).toHaveBeenCalledOnce();

    const manual = usageStore.load(local, true);
    expect(usageStore.load(local, true)).toBe(manual);
    await usageStore.load(peer);
    expect(fetcher.mock.calls.map(([path]) => String(path))).toEqual([
      '/api/backends/claude/usage?scope=global&profileId=account&wait=1',
      '/api/backends/claude/usage?scope=global&profileId=account&wait=1&refresh=1',
      '/api/servers/peer/backends/claude/usage?scope=global&profileId=account&wait=1',
    ]);
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    newer.resolve(reading('new'));
    await manual;
    older.resolve(reading('old'));
    await first;
    expect(plugin).toHaveLastReturnedWith('new');
    expect(picker).toHaveLastReturnedWith('new');
    expect(usageStore.read(peer).usage?.fetchedAt).toBe('peer');
  } finally {
    stopPlugin();
    stopPicker();
  }
});

it('revalidates only the invalidated mounted scope and drops its late result', async () => {
  const pending = pendingResponse();
  const fetcher = vi.fn<typeof fetch>().mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(reading('peer')).mockResolvedValueOnce(reading('after change'));
  vi.stubGlobal('fetch', fetcher);
  const stop = usageStore.observe(local);
  try {
    const first = usageStore.load(local);
    await usageStore.load(peer);
    invalidateModelUsage({ serverId: '', backendId: local.backendId, profileId: local.profileId });
    await usageStore.load(local);
    pending.resolve(reading('before change'));
    await first;
    expect(usageStore.read(local).usage?.fetchedAt).toBe('after change');
    expect(usageStore.read(peer).usage?.fetchedAt).toBe('peer');
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    stop();
  }
});

it('bounds cached readings and keeps a successful reading through a failed refresh', async () => {
  const values = new Map<string, string>();
  vi.stubGlobal('window', { localStorage: {
    getItem: (key: string) => values.get(key),
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => reading('saved'));
  vi.stubGlobal('fetch', fetcher);
  for (let index = 0; index <= MODEL_PICKER_BUDGET.storedScopes; index++) {
    await usageStore.load({ ...local, profileId: String(index) });
  }
  const last = { ...local, profileId: String(MODEL_PICKER_BUDGET.storedScopes) };
  fetcher.mockRejectedValueOnce(new Error('offline'));
  await usageStore.load(last, true);
  expect(usageStore.read(last)).toMatchObject({ usage: { fetchedAt: 'saved' }, loading: false, error: expect.any(Error) });
  expect(usageStore.read({ ...local, profileId: '0' }).usage).toBeUndefined();
  expect(JSON.parse(values.get('riffet.modelUsage')!)).toHaveLength(MODEL_PICKER_BUDGET.storedScopes);
});
