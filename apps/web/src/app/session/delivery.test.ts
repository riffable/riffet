import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InboxEntry, Run, RunStatus, Session, SessionControlSnapshot } from '@contracts';
import { removeNativeSendRequest, saveNativeSendRequest } from '@/lib/api';
import type { TimelineItem } from './model';
import { inQueue, queuedRowKeys, resolveQueuedRuns, takeTerminalResult } from './delivery';
import { isLocalCopy, mergeRun, snapshotWithLocalOutbox } from './nativeOutbox';
import { standingAt } from './standingSamples';

const at = '2026-12-14T10:06:54.708Z';

function makeRun(
  id: string,
  commandId: string,
  status: RunStatus,
  overrides: {
    fingerprint?: string;
    intent?: 'steer';
    createdAt?: string;
    state?: Run['state'];
    delivery?: NonNullable<Run['native']>['delivery'];
  } = {},
): Run {
  const kind = overrides.intent === 'steer' ? 'steer' : 'message';
  const state = overrides.state ?? (status === 'cancelled' || status === 'stopped' ? 'cancelled' : status === 'completed' ? 'completed' : status === 'running' ? 'running' : 'queued');
  const delivery = overrides.delivery ?? (status === 'cancelled' ? 'cancelled' : status === 'running' || status === 'completed' ? 'observed' : status === 'sending' ? 'preparing' : 'queued');
  return {
    id,
    sessionId: 's1',
    commandId,
    prompt: `msg-${id}`,
    state,
    createdAt: overrides.createdAt ?? at,
    updatedAt: overrides.createdAt ?? at,
    native: {
      standing: standingAt(status, kind),
      ...(overrides.intent ? { intent: overrides.intent } : {}),
      input: { text: `msg-${id}`, attachmentIds: [], context: [] },
      config: { mode: 'agent' },
      fingerprint: overrides.fingerprint ?? 'server-fp',
      delivery,
      attempt: status === 'queued' || status === 'submitting' ? 0 : 1,
      configRevision: 0,
    },
  };
}

function makeEntry(id: string, commandId: string, placement: InboxEntry['placement'], status: InboxEntry['status'] = placement === 'queued' ? 'queued' : 'sending'): InboxEntry {
  return {
    id,
    commandId,
    kind: 'message',
    placement,
    status,
    prompt: { text: `msg-${id}`, attachmentIds: [], context: [] },
    createdAt: at,
    updatedAt: at,
    actions: placement === 'queued' ? ['send_now', 'steer', 'edit', 'cancel'] : ['cancel'],
    standing: standingAt(placement === 'queued' ? 'queued' : 'sending'),
  };
}

function makeControl(overrides: Partial<SessionControlSnapshot> = {}): SessionControlSnapshot {
  return {
    revision: 1,
    runtime: 'ready',
    activeTurn: null,
    inbox: [],
    capabilities: { canStop: false, canSteer: false, canSendNow: false },
    interaction: null,
    activity: { compacting: false, background: 0 },
    ...overrides,
  };
}

function userItem(key: string, run?: Run, eventRunId?: string): TimelineItem {
  return {
    kind: 'user',
    key,
    text: run?.prompt ?? 'msg',
    attachments: [],
    ...(run ? { run } : {}),
    event: {
      sequence: 1,
      sessionId: 's1',
      type: 'user_message_chunk',
      data: {},
      createdAt: at,
      projectionKey: key,
      sourceEvents: [],
      ...(eventRunId ? { runId: eventRunId } : {}),
    },
  };
}

describe('terminal command receipts', () => {
  it('waits for the requested command, consumes it once and drops cancelled or uncertain requests', () => {
    const requests = new Set(['first', 'withdrawn', 'lost', 'failed']);
    const other = makeRun('r0', 'other-tab', 'completed');
    const delivered = makeRun('r1', 'first', 'completed');
    expect(takeTerminalResult(requests, [other, makeRun('r1', 'first', 'queued'),
      makeRun('r2', 'withdrawn', 'cancelled'), makeRun('r3', 'lost', 'unconfirmed'), makeRun('r4', 'failed', 'send_failed')])).toBe(false);
    expect([...requests]).toEqual(['first']);
    expect(takeTerminalResult(requests, [other, makeRun('r1', 'first', 'awaiting_receipt')])).toBe(false);
    expect(takeTerminalResult(requests, [other, delivered])).toBe(true);
    expect(takeTerminalResult(requests, [other, delivered])).toBe(false);
  });
});

describe('resolveQueuedRuns & queuedRowKeys', () => {
  it('never bounces a busy-session send into the transcript when POST or run frame arrives before control', () => {
    const busy = makeControl({
      activeTurn: { ownerRunId: 'run-0', turnId: 'turn-0', phase: 'running', canStop: true, canSteer: true },
    });
    const local = makeRun('cmd-1', 'cmd-1', 'submitting', { fingerprint: 'client-pending' });
    const accepted = makeRun('run-1', 'cmd-1', 'queued');

    // Frame 1: local optimistic copy before POST returns.
    expect(resolveQueuedRuns([local], busy, { sessionId: 's1', working: true }).map((r) => r.id)).toEqual(['cmd-1']);

    // Frame 2: POST 202 / SSE `run` replaces the local copy BEFORE SSE `control` lists `run-1`.
    expect(resolveQueuedRuns([accepted], busy, { sessionId: 's1', working: true }).map((r) => r.id)).toEqual(['run-1']);

    // Frame 3: SSE `control` arrives with `placement: 'queued'`.
    const withInbox = makeControl({ ...busy, inbox: [makeEntry('run-1', 'cmd-1', 'queued')] });
    expect(resolveQueuedRuns([accepted], withInbox, { sessionId: 's1', working: true }).map((r) => r.id)).toEqual(['run-1']);

    // Frame 4: turn finishes and SSE `run` moves `run-1` to `sending` ahead of `control`.
    const sending = makeRun('run-1', 'cmd-1', 'sending');
    expect(resolveQueuedRuns([sending], withInbox, { sessionId: 's1', working: true })).toEqual([]);
  });

  it('keeps an idle direct send in the transcript while docking a rapid second message before control arrives', () => {
    const idle = makeControl();
    const first = makeRun('run-1', 'cmd-1', 'queued', { createdAt: '2026-12-14T10:06:54.000Z' });
    const second = makeRun('cmd-2', 'cmd-2', 'submitting', { fingerprint: 'client-pending', createdAt: '2026-12-14T10:06:54.500Z' });

    expect(resolveQueuedRuns([first], idle, { sessionId: 's1', working: false })).toEqual([]);
    expect(resolveQueuedRuns([first, second], idle, { sessionId: 's1', working: false }).map((r) => r.id)).toEqual(['cmd-2']);

    // Once `first` is listed as `sending` in inbox, a second message still docks immediately.
    const withFirstSending = makeControl({ inbox: [makeEntry('run-1', 'cmd-1', 'sending')] });
    expect(resolveQueuedRuns([first, second], withFirstSending, { sessionId: 's1', working: false }).map((r) => r.id)).toEqual(['cmd-2']);
  });

  it('drops a queued entry immediately when a fresher run cancels or replaces it with steer ahead of control', () => {
    const staleControl = makeControl({
      activeTurn: { ownerRunId: 'run-0', phase: 'running', canStop: true, canSteer: true },
      inbox: [makeEntry('run-q', 'cmd-q', 'queued')],
    });
    const cancelled = makeRun('run-q', 'cmd-q', 'cancelled');
    const steer = makeRun('run-s', 'cmd-s', 'sending', { intent: 'steer' });

    expect(resolveQueuedRuns([cancelled, steer], staleControl, { sessionId: 's1', working: true })).toEqual([]);
    expect(inQueue(cancelled, staleControl)).toBe(false);
  });

  it('does not let a stale local unconfirmed placeholder hide a server-confirmed queued inbox entry', () => {
    const control = makeControl({
      activeTurn: { ownerRunId: 'run-0', phase: 'running', canStop: true, canSteer: true },
      inbox: [makeEntry('run-1', 'cmd-1', 'queued')],
    });
    const localUnconfirmed = makeRun('cmd-1', 'cmd-1', 'unconfirmed', { fingerprint: 'client-pending', state: 'interrupted', delivery: 'uncertain' });
    const queued = resolveQueuedRuns([localUnconfirmed], control, { sessionId: 's1', working: true });
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ id: 'run-1', commandId: 'cmd-1' });
  });

  it('synthesizes a dock run and hides its timeline row when control arrives before the run frame', () => {
    const control = makeControl({
      activeTurn: { ownerRunId: 'run-0', phase: 'running', canStop: true, canSteer: true },
      inbox: [makeEntry('run-remote', 'cmd-remote', 'queued')],
    });
    const queued = resolveQueuedRuns([], control, { sessionId: 's1', working: true });
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ id: 'run-remote', commandId: 'cmd-remote' });

    // Even if the timeline item has no attached `run` or only `event.runId` / `user:<commandId>` key,
    // `queuedRowKeys` still hides it from the main transcript.
    const timeline = [
      userItem('user:cmd-remote', undefined, 'run-remote'),
      userItem('user:other', makeRun('run-other', 'other', 'completed')),
    ];
    expect([...queuedRowKeys(timeline, queued)]).toEqual(['user:cmd-remote']);
  });
});

describe('snapshotWithLocalOutbox', () => {
  const storage = new Map<string, string>();
  const session: Session = {
    id: 's-outbox',
    projectId: 'p1',
    kind: 'native',
    title: 'Chat',
    tags: [],
    state: 'running',
    mode: 'agent',
    backendId: 'cursor',
    createdAt: at,
    updatedAt: at,
  };

  afterEach(() => {
    removeNativeSendRequest(session.id, 'cmd-inflight');
    removeNativeSendRequest(session.id, 'cmd-other');
    storage.clear();
    vi.unstubAllGlobals();
  });

  it('preserves submitting status only for the in-flight commandId when hello or runs arrives', () => {
    vi.stubGlobal('localStorage', {
      get length() { return storage.size; },
      key: (index: number) => [...storage.keys()][index] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    });
    saveNativeSendRequest({
      sessionId: session.id,
      body: { commandId: 'cmd-other', text: 'older unknown' },
      createdAt: '2026-12-14T10:06:50.000Z',
    });
    saveNativeSendRequest({
      sessionId: session.id,
      body: { commandId: 'cmd-inflight', text: 'still posting' },
      createdAt: at,
    });

    const duringPost = snapshotWithLocalOutbox(session, [], undefined, 'cmd-inflight');
    expect(duringPost.map((run) => [run.commandId, run.native?.standing?.status])).toEqual([
      ['cmd-other', 'unconfirmed'],
      ['cmd-inflight', 'submitting'],
    ]);

    // Without an in-flight POST (e.g. after a reload), every saved outbox entry is unconfirmed.
    const afterReload = snapshotWithLocalOutbox(session, [], undefined, undefined);
    expect(afterReload.map((run) => [run.commandId, run.native?.standing?.status])).toEqual([
      ['cmd-other', 'unconfirmed'],
      ['cmd-inflight', 'unconfirmed'],
    ]);
  });

  it('keeps a rejected retry on its original steering row until an authoritative receipt arrives', () => {
    const body = { commandId: 'cmd-other', text: 'retain this response', attachments: [{ id: 'file-id' }] };
    const entry = { sessionId: session.id, body, createdAt: at, version: 2 as const, steerTarget: { nativeSessionId: 'thread', turnId: 'turn' } };
    vi.stubGlobal('localStorage', {
      get length() { return storage.size; },
      key: (index: number) => [...storage.keys()][index] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    });
    saveNativeSendRequest(entry);
    const [pending] = snapshotWithLocalOutbox(session, []);
    const checked = { ...pending!, updatedAt: '2026-12-14T10:07:00.000Z' };
    const failure = { error: 'The turn changed', errorRef: { code: 'STEER_TARGET_CHANGED' } };
    saveNativeSendRequest({ ...entry, failure }, true);
    const [rejected] = snapshotWithLocalOutbox(session, []);
    expect(isLocalCopy(rejected!)).toBe(true);
    expect(mergeRun([checked], rejected!)).toEqual([expect.objectContaining({ id: body.commandId, ...failure, native: expect.objectContaining({ input: expect.objectContaining({ attachmentIds: ['file-id'] }), standing: expect.objectContaining({ status: 'send_failed', actions: ['restore'] }) }) })]);
    expect(mergeRun([rejected!], checked)).toEqual([rejected]);
    const accepted = { ...makeRun('server-run', body.commandId, 'running', { intent: 'steer' }), sessionId: session.id };
    expect(snapshotWithLocalOutbox(session, [accepted])).toEqual([accepted]);
    expect(snapshotWithLocalOutbox(session, [])).toEqual([]);
  });

  it('persists sanitized uncertainReason on local unconfirmed copies without treating them as send_failed', () => {
    const body = { commandId: 'cmd-other', text: 'check tunnel failure' };
    const entry = { sessionId: session.id, body, createdAt: at };
    vi.stubGlobal('localStorage', {
      get length() { return storage.size; },
      key: (index: number) => [...storage.keys()][index] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    });
    saveNativeSendRequest(entry);
    const uncertainReason = { error: 'The linked server could not answer: ECONNRESET', errorRef: { code: 'LINK_FAILED' } };
    saveNativeSendRequest({ ...entry, uncertainReason }, true);

    const [unconfirmed] = snapshotWithLocalOutbox(session, []);
    expect(unconfirmed?.native?.standing).toEqual({
      status: 'unconfirmed',
      kind: 'message',
      input: 'unwritten',
      occupying: true,
      actions: ['retry', 'check'],
    });
    expect(unconfirmed?.error).toBe('The linked server could not answer: ECONNRESET');
    expect(unconfirmed?.errorRef).toEqual({ code: 'LINK_FAILED' });

    // While a retry is actively in flight, the placeholder stays `submitting` without surfacing the prior uncertain error.
    const [retrying] = snapshotWithLocalOutbox(session, [], undefined, 'cmd-other');
    expect(retrying?.native?.standing?.status).toBe('submitting');
    expect(retrying?.error).toBeUndefined();
    expect(retrying?.errorRef).toBeUndefined();
  });
});
