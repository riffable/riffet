import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FILE_BUDGET } from '@contracts';
import { api, apiFor, attachmentPath, CLIENT_FEATURES, HttpError, pluginChannelSocketUrl, restoreContext, restoreNewSessionContext, mergeRestoredReferences, listNativeCreateRequests, nativeSubmissionFailure, removeNativeCreateRequest, saveNativeCreateRequest, withClientFeatures } from './api';
import { forgetServer, locate } from './server-routing';
import { acknowledgeRecoveredCreationDraft, creationDraftKey } from '../app/session/composerDraft';

beforeEach(() => {
  const values = new Map<string, string>();
  const persistent = new Map<string, string>();
  vi.stubGlobal('localStorage', { get length() { return persistent.size; }, key: (index: number) => [...persistent.keys()][index] ?? null, getItem: (key: string) => persistent.get(key) ?? null, setItem: (key: string, value: string) => persistent.set(key, value), removeItem: (key: string) => persistent.delete(key) });
  vi.stubGlobal('sessionStorage', {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('projectless request contract', () => {
  it('keeps creation, reference checks and draft acknowledgement on the peer after unlink', async () => {
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    const body = { clientSessionId: 'peer-creation', projectId: 'project', targetServerId: 'peer',
      initialMessage: { commandId: 'first', text: 'hello', references: [{ kind: 'session' as const, sessionId: 'source' }] } };
    saveNativeCreateRequest(body);
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ protocol: { features: ['session-references-v1'] } }))
      .mockResolvedValueOnce(Response.json({}));
    vi.stubGlobal('fetch', fetcher);
    locate(['project'], 'peer');
    const pending = api.createNativeSession(listNativeCreateRequests()[0]!);
    forgetServer('peer');
    await pending;
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/servers/peer/bootstrap', '/api/servers/peer/sessions']);
    expect(JSON.parse(fetcher.mock.calls[1]![1].body)).not.toHaveProperty('targetServerId');
    const localKey = 'riffet.draft.' + creationDraftKey();
    const draft = JSON.stringify({ projectId: 'project', text: 'hello', attachments: [], references: [] });
    const peerKey = 'riffet.draft.' + creationDraftKey(undefined, body.targetServerId);
    sessionStorage.setItem(localKey, draft);
    sessionStorage.setItem(peerKey, draft);
    expect(acknowledgeRecoveredCreationDraft(body)).toBe(true);
    expect(sessionStorage.getItem(peerKey)).toBeNull();
    expect(sessionStorage.getItem(localKey)).toBe(draft);
  });

  it('keeps the exact first-send identity without a project through retry and acknowledgement', () => {
    const body = { clientSessionId: 'creation-id', projectless: true, backendId: 'codex' as const, model: 'gpt-5.4?effort=high', initialMessage: { commandId: 'command-id', text: '分析文件', attachments: [{ id: 'attachment-id' }] } };
    saveNativeCreateRequest(body);
    expect(listNativeCreateRequests()).toEqual([body]);
    removeNativeCreateRequest(body.clientSessionId);
    expect(listNativeCreateRequests()).toEqual([]);
  });

  it('persists draft consumption separately from the submitted creation payload', async () => {
    const body = { clientSessionId: 'creation-id', projectless: true, backendId: 'codex' as const, initialMessage: { commandId: 'command-id', text: 'submitted task' } };
    saveNativeCreateRequest(body);
    saveNativeCreateRequest({ ...body, draftCleared: true });
    expect(listNativeCreateRequests()).toEqual([{ ...body, draftCleared: true }]);
    const fetcher = vi.fn().mockResolvedValue(new Response('{}', { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetcher);
    await api.createNativeSession(listNativeCreateRequests()[0]!);
    expect(JSON.parse(fetcher.mock.calls[0]?.[1].body)).toEqual({ ...body, kind: 'native' });
  });

  it('retains a definitively rejected creation with its complete input until recovery acknowledges it', async () => {
    const body = { clientSessionId: 'creation-id', projectless: true, draftCleared: true,
      initialMessage: { commandId: 'command-id', text: 'editable task', attachments: [{ id: 'image-id' }], context: [{ path: 'source.ts', line: 7 }] } };
    saveNativeCreateRequest(body);
    const failed = { ...body, rejected: true, invalidReason: 'The request was not accepted' };
    saveNativeCreateRequest(failed);
    expect(listNativeCreateRequests()).toEqual([failed]);
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(api.createNativeSession(listNativeCreateRequests()[0]!)).rejects.toThrow(failed.invalidReason);
    expect(fetcher).not.toHaveBeenCalled();
    // Only the draft-persistence acknowledgement removes the old identity. A subsequent submission
    // owns fresh IDs; recording the failure must not rewrite the old body or discard its files.
    expect(listNativeCreateRequests()[0]?.initialMessage).toEqual(body.initialMessage);
    removeNativeCreateRequest(body.clientSessionId);
    const edited = { clientSessionId: 'new-creation', projectless: true, initialMessage: { ...body.initialMessage, commandId: 'new-command', text: 'edited task' } };
    saveNativeCreateRequest(edited);
    expect(listNativeCreateRequests()).toEqual([edited]);
  });

  it('annotates the saved request with safe diagnostics and prevents a stale draft acknowledgement from clearing them', async () => {
    const body = { clientSessionId: 'creation-id', projectless: true, initialMessage: { commandId: 'command-id', text: 'submitted task' } };
    saveNativeCreateRequest(body);
    const failure = nativeSubmissionFailure(new HttpError(409, 'Model refused the request. Bearer example-token\nSet-Cookie: a=test; b=hidden', 'MODEL_UNAVAILABLE', { accepted: false, discarded: 'test payload' }, { model: 'example-model', apiKey: 'test sensitive value', signature: 'private', cookie: 'private' }));
    saveNativeCreateRequest({ ...body, rejected: true, failure }, true);
    sessionStorage.setItem('riffet.native-create.creation-id', JSON.stringify(body));
    saveNativeCreateRequest({ ...body, draftCleared: true }, true);
    const saved = listNativeCreateRequests();
    expect(saved).toEqual([{ ...body, draftCleared: true, rejected: true, failure: {
      error: 'Model refused the request. Bearer [REDACTED]\nSet-Cookie: [REDACTED]', errorRef: { code: 'MODEL_UNAVAILABLE', params: { model: 'example-model' } },
    } }]);
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(api.createNativeSession(saved[0]!)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    removeNativeCreateRequest(body.clientSessionId);
    saveNativeCreateRequest({ ...body, rejected: true, failure }, true);
    expect(listNativeCreateRequests()).toEqual([]);
  });

  it('does not choose or submit one of two conflicting migrated first messages', async () => {
    const body = { clientSessionId: 'creation-id', projectless: true, initialMessage: { commandId: 'command-id', text: 'first task' } };
    saveNativeCreateRequest(body);
    sessionStorage.setItem('riffet.native-create.creation-id', JSON.stringify({ ...body, initialMessage: { ...body.initialMessage, text: 'another task' } }));
    const restored = listNativeCreateRequests();
    expect(restored).toHaveLength(1);
    expect(restored[0]?.invalidReason).toBeTruthy();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    await expect(api.createNativeSession(restored[0]!)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('applies a late creation receipt only to the originating member, even for identical drafts in one project', () => {
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    const agent = { backendId: 'claude' as const };
    const draft = JSON.stringify({
      projectId: 'project', text: 'ask @Claude Code\u2003 first', attachments: [],
      references: [{ kind: 'agent', ...agent, label: 'Claude Code' }],
    });
    const key = (id?: string) => `riffet.draft.${creationDraftKey(id)}`;
    for (const id of ['a', 'b', undefined]) sessionStorage.setItem(key(id), draft);
    const request = {
      clientSessionId: 'created', projectId: 'project', agentMemberId: 'a', backendId: 'codex' as const,
      initialMessage: { commandId: 'command', text: 'ask @Claude Code first', agents: [agent] },
    };
    expect(acknowledgeRecoveredCreationDraft(request)).toBe(true);
    expect(sessionStorage.getItem(key('a'))).toBeNull();
    expect(sessionStorage.getItem(key('b'))).toBe(draft);
    expect(sessionStorage.getItem(key())).toBe(draft);

    const edited = { ...JSON.parse(draft), text: 'then ask @Claude Code\u2003' };
    sessionStorage.setItem(key('b'), JSON.stringify(edited));
    expect(acknowledgeRecoveredCreationDraft({ ...request, agentMemberId: 'b' })).toBe(true);
    expect(JSON.parse(sessionStorage.getItem(key('b'))!)).toEqual(edited);
  });

  it('preserves edits to the spacing after a Markdown quote when acknowledging a mention', () => {
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    const key = 'riffet.draft.new:home';
    const draft = { text: '> note\nask @Claude Code\u2003 first', attachments: [], references: [] };
    const request = {
      clientSessionId: 'created', projectId: 'project', backendId: 'codex' as const,
      initialMessage: { commandId: 'command', text: '> note\n\nask @Claude Code first' },
    };
    sessionStorage.setItem(key, JSON.stringify(draft));
    expect(acknowledgeRecoveredCreationDraft(request)).toBe(true);
    expect(sessionStorage.getItem(key)).toBe(JSON.stringify(draft));
    request.initialMessage.text = '> note\nask @Claude Code first';
    expect(acknowledgeRecoveredCreationDraft(request)).toBe(true);
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it('clears accepted attachment IDs while preserving newer draft input and another directory’s references', () => {
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    const attachment = (id: string) => ({ id, name: `${id}.txt`, mimeType: 'text/plain', path: id, size: 1 });
    const body = { clientSessionId: 'creation-id', projectless: true, backendId: 'codex' as const, initialMessage: { commandId: 'command-id', text: 'submitted task', attachments: [{ id: 'submitted' }] } };
    const newer = { text: 'next task', attachments: [attachment('submitted'), attachment('new')], references: [{ path: 'notes.md' }], projectId: 'new-project', keys: { submitted: 'old-key', new: 'new-key' } };
    sessionStorage.setItem('riffet.draft.new:home', JSON.stringify(newer));
    expect(acknowledgeRecoveredCreationDraft(body)).toBe(true);
    expect(JSON.parse(sessionStorage.getItem('riffet.draft.new:home')!)).toEqual({ ...newer, attachments: [attachment('new')], keys: { new: 'new-key' } });
  });

  it('clears only accepted file references in the original directory and keeps parked task references for chat', () => {
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    const draft = { text: 'submitted task', attachments: [], references: [{ path: 'sent.md' }, { path: 'new.md' }], projectId: 'project' };
    const body = { clientSessionId: 'creation-id', projectId: 'project', backendId: 'codex' as const, initialMessage: { commandId: 'command-id', text: 'submitted task', context: [{ path: 'sent.md' }] } };
    sessionStorage.setItem('riffet.draft.new:home', JSON.stringify(draft));
    expect(acknowledgeRecoveredCreationDraft(body)).toBe(true);
    expect(JSON.parse(sessionStorage.getItem('riffet.draft.new:home')!)).toEqual({ ...draft, text: '', references: [{ path: 'new.md' }] });
    sessionStorage.setItem('riffet.draft.new:home', JSON.stringify(draft));
    expect(acknowledgeRecoveredCreationDraft({ ...body, backendId: 'chat' })).toBe(true);
    expect(JSON.parse(sessionStorage.getItem('riffet.draft.new:home')!)).toEqual({ ...draft, text: '' });
  });

  it('drops recipient-bound snapshot reuse when restoring into a new home conversation', () => {
    const input = { references: [{ kind: 'session' as const, sessionId: 'source', fromRunId: 'old-recipient-run' }] };
    expect(restoreNewSessionContext(input)).toEqual([{ kind: 'session', sessionId: 'source' }]);
  });

  it('retains a chosen prior snapshot while recovering a rejected local submission', () => {
    const references = [{ kind: 'session' as const, sessionId: 'source', fromRunId: 'accepted-prior-run' }];
    const local = { id: 'local-command', native: { fingerprint: 'client-pending', contextSnapshots: undefined } } as never;
    expect(restoreContext({ references }, local)).toEqual(references);
    expect(mergeRestoredReferences([{ kind: 'session', sessionId: 'source' }], restoreContext({ references }, local))).toEqual(references);
  });

  it('clears accepted session references independently of the draft project while retaining newer references', () => {
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    const accepted = { kind: 'session' as const, sessionId: 'source', title: 'Research' };
    const newer = { kind: 'session' as const, sessionId: 'other', title: 'New research' };
    const draft = { text: 'submitted task', attachments: [], references: [accepted, newer, { path: 'notes.md' }], projectId: 'new-project' };
    sessionStorage.setItem('riffet.draft.new:home', JSON.stringify(draft));
    const body = { clientSessionId: 'created', projectless: true, backendId: 'codex' as const, initialMessage: { commandId: 'command', text: 'submitted task', references: [{ kind: 'session' as const, sessionId: 'source' }] } };
    expect(acknowledgeRecoveredCreationDraft(body)).toBe(true);
    expect(JSON.parse(sessionStorage.getItem('riffet.draft.new:home')!).references).toEqual([newer, { path: 'notes.md' }]);
  });

  it('does not clean a mounted composer’s persisted remainder again when newer input matches the submitted text', () => {
    const body = { clientSessionId: 'creation-id', projectless: true, backendId: 'codex' as const, initialMessage: { commandId: 'command-id', text: 'same task' } };
    const remainder = { text: 'same task', attachments: [{ id: 'new', name: 'new.txt', mimeType: 'text/plain', path: 'new', size: 1 }], references: [] };
    const persisted = JSON.stringify(remainder);
    const dispatchEvent = vi.fn((event: CustomEvent<{ handled: boolean; saved: boolean }>) => {
      // The mounted composer has already decided which input belongs to the remaining draft.
      sessionStorage.setItem('riffet.draft.new:home', persisted);
      event.detail.handled = true;
      event.detail.saved = true;
      return true;
    });
    vi.stubGlobal('window', { dispatchEvent });
    expect(acknowledgeRecoveredCreationDraft(body)).toBe(true);
    expect(dispatchEvent).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem('riffet.draft.new:home')).toBe(persisted);
  });

  it('queries global management scope and uploads before allocating a task', async () => {
    const fetcher = vi.fn().mockImplementation(async () => new Response('{}', { headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetcher);
    await api.backendCatalog('codex', 'profile');
    await api.backendUsage('codex', { scope: 'global', profileId: 'profile' });
    await api.slashCatalog('codex', { scope: 'global', profileId: 'profile' });
    await api.upload('', { name: 'file.txt', mimeType: 'text/plain', dataBase64: 'YQ==' });
    for (const [path, options] of fetcher.mock.calls.slice(0, 3)) {
      const query = new URL(path, 'https://riffet.test').searchParams;
      expect(query.get('scope')).toBe('global');
      expect(query.has('projectId')).toBe(false);
      expect(new Headers(options.headers).get('x-riffet-features')).toBe(CLIENT_FEATURES);
    }
    expect(fetcher.mock.calls[3]?.[0]).toBe('/api/attachments');
  });

  it('sends only the acknowledged slices to the same linked server and locates the resulting file there', async () => {
    const chunk = FILE_BUDGET.attachmentChunkBytes;
    const file = new File([new Uint8Array(chunk), 'abc'], '录屏 #1.mp4', { type: 'video/mp4' });
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ offset: chunk }))
      .mockResolvedValueOnce(Response.json({ id: 'video', size: file.size }));
    vi.stubGlobal('fetch', fetcher);
    const onProgress = vi.fn();
    const legacyData = vi.fn();
    const result = await apiFor('peer').upload('', { file, name: file.name, mimeType: file.type, onProgress, legacyData });
    expect(attachmentPath(result.id)).toBe('/api/servers/peer/attachments/video');
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual(Array(2).fill('/api/servers/peer/attachments'));
    const [first, last] = fetcher.mock.calls.map(([, init]) => init as RequestInit);
    const headers = new Headers(first.headers);
    expect(headers.get('content-type')).toBe('application/octet-stream');
    expect(headers.get('x-riffet-file-name')).toBe(encodeURIComponent(file.name));
    expect(headers.get('x-riffet-upload-size')).toBe(String(file.size));
    expect(headers.get('x-riffet-upload-offset')).toBe('0');
    expect((first.body as Blob).size).toBe(chunk);
    expect(new Headers(last.headers).get('x-riffet-upload-id')).toBe(headers.get('x-riffet-upload-id'));
    expect(new Headers(last.headers).get('x-riffet-upload-offset')).toBe(String(chunk));
    expect(await (last.body as Blob).text()).toBe('abc');
    expect(onProgress.mock.calls).toEqual([[chunk]]);
    expect(legacyData).not.toHaveBeenCalled();
  });

  it('cancels a partially accepted upload without sending the next chunk or reusing the aborted signal', async () => {
    const chunk = FILE_BUDGET.attachmentChunkBytes;
    const file = new File([new Uint8Array(chunk + 1)], 'data.bin');
    const controller = new AbortController();
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ offset: chunk }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetcher);
    await expect(apiFor('peer').upload('p', {
      file, name: file.name, mimeType: 'application/octet-stream', legacyData: vi.fn(),
      onProgress: () => controller.abort(),
    }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const [path, cleanup] = fetcher.mock.calls[1];
    expect(path).toBe('/api/servers/peer/projects/p/attachments');
    expect(cleanup.signal?.aborted).not.toBe(true);
    expect(new Headers(cleanup.headers).get('x-riffet-upload-abort')).toBe('1');
    expect(new Headers(cleanup.headers).get('x-riffet-upload-id')).toBe(new Headers(fetcher.mock.calls[0][1].headers).get('x-riffet-upload-id'));
  });

  it('only converts small files to base64 when an old server rejects the first binary request', async () => {
    const file = new File(['a'], 'a.txt');
    const legacyData = vi.fn().mockResolvedValue('YQ==');
    const body = { file, name: file.name, mimeType: 'text/plain', legacyData, onProgress: vi.fn() };
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(null, { status: 415 }))
      .mockResolvedValueOnce(Response.json({ id: 'small' }))
      .mockResolvedValueOnce(new Response(null, { status: 415 }));
    vi.stubGlobal('fetch', fetcher);
    await api.upload('', body);
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ name: file.name, mimeType: 'text/plain', dataBase64: 'YQ==' });
    const large = new File([new Uint8Array(FILE_BUDGET.inlineAttachmentBytes + 1)], file.name);
    await expect(api.upload('', { ...body, file: large })).rejects.toThrow();
    expect(legacyData).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('advertises browser capabilities on direct file and media URLs', () => {
    const path = withClientFeatures('/api/projects/p/file/raw?path=a%23b.md&download=1#L2');
    const url = new URL(path, 'https://riffet.test');
    expect(url.searchParams.get('features')).toBe(CLIENT_FEATURES);
    expect(url.searchParams.get('path')).toBe('a#b.md');
    expect(url.hash).toBe('#L2');
  });

  it('routes plugin channel WebSocket URLs to the session server with client capabilities', () => {
    vi.stubGlobal('window', { location: { href: 'https://riffet.test/sessions/s1' } });
    try {
      const local = new URL(pluginChannelSocketUrl('riffet.browser', 'live', 'session-local'));
      expect(local.protocol).toBe('wss:');
      expect(local.pathname).toBe('/api/integrations/riffet.browser/channels/live');
      expect(local.searchParams.get('sessionId')).toBe('session-local');
      expect(local.searchParams.get('features')).toBe(CLIENT_FEATURES);

      locate(['session-remote'], 'peer-1');
      const remote = new URL(pluginChannelSocketUrl('riffet.browser', 'live', 'session-remote'));
      expect(remote.pathname).toBe('/api/servers/peer-1/integrations/riffet.browser/channels/live');
      expect(remote.searchParams.get('sessionId')).toBe('session-remote');
      expect(remote.searchParams.get('features')).toBe(CLIENT_FEATURES);
    } finally {
      forgetServer('peer-1');
    }
  });
});
