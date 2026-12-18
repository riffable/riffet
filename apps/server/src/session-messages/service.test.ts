import { afterAll, describe, expect, it, vi } from 'vitest';

const stubbedDom = vi.hoisted(() => {
  if (typeof globalThis.window === 'undefined') {
    vi.stubGlobal('window', Object.assign(new EventTarget(), {
      location: { pathname: '/', search: '', hash: '' },
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
    }));
  }
  if (typeof globalThis.document === 'undefined') {
    vi.stubGlobal('document', {
      documentElement: { dataset: {}, style: { setProperty() {} }, classList: { toggle() {}, add() {}, remove() {} } },
      head: { appendChild() {} },
      getElementById: () => null,
      querySelector: () => null,
      createElement: () => ({ id: '', textContent: '', setAttribute() {} }),
    });
  }
  if (typeof globalThis.getComputedStyle === 'undefined') {
    vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '' }));
  }
  return true;
});

import { SESSION_MESSAGE_BUDGET, SESSION_MESSAGE_TOOL_GROUP, type NativeRunInput, type Session } from '../../../../packages/contracts/src/index.js';
import { parsePeerMessage } from '../../../web/src/app/session/TranscriptRowView.js';
import { Store } from '../store.js';
import { SessionMessageService, type SessionMessageDeps } from './service.js';
import { seedNativeRun, seedRun } from '../store/testing.js';

afterAll(() => { if (stubbedDom) vi.unstubAllGlobals(); });

const input = (text: string, references?: string[]): NativeRunInput => ({
  text, attachmentIds: [], context: [], ...(references ? { references: references.map(sessionId => ({ kind: 'session' as const, sessionId })) } : {}),
});

/** Conversations over an in-memory store; a message is queued in the receiver as the composer's send would. */
function harness() {
  const store = new Store(':memory:');
  const project = store.createProject('/tmp/session-messages', 'Example');
  const deliver = vi.fn<SessionMessageDeps['deliver']>(async (sessionId, text, commandId) => ({
    run: store.acceptNativeRun(sessionId, commandId, input(text), { mode: 'default' }),
  }));
  const service = new SessionMessageService({
    store,
    directory: () => ({
      listedConversation: id => { try { return store.getSession(id); } catch { return undefined; } },
      messageList: (_args, keep) => ({ sessions: store.listSessions().filter(keep).map(session => session.id) }),
    }),
    deliver,
    takesTools: async () => true,
  });
  const conversation = (title: string, extra: Partial<Session> = {}): Session => {
    const { session, run } = store.createNativeSubmission(crypto.randomUUID(), { projectId: project.id, title, backendId: 'claude', ...extra }, crypto.randomUUID(), input('hello'));
    seedRun(store, run.id, { state: 'completed' });
    return store.updateSession(session.id, { state: 'idle' });
  };
  /** The owner sends another message in `session`. */
  const owner = (session: Session, references?: string[]) => store.acceptNativeRun(session.id, crypto.randomUUID(), input('from the owner', references), { mode: 'default' });
  const send = (from: Session, to: Session, message = 'hold off main') => service.send(store.getSession(from.id), { session: to.id, message });
  return { store, service, conversation, owner, send, deliver };
}

describe('session messages', () => {
  it('reaches only conversations the owner referenced, granted, or that wrote first', async () => {
    const h = harness();
    const a = h.conversation('A'), b = h.conversation('B'), c = h.conversation('C');
    await expect(h.send(a, b)).rejects.toMatchObject({ code: 'SESSION_MESSAGE_NOT_ALLOWED' });
    h.owner(a, [b.id]);
    await expect(h.send(a, b)).resolves.toMatchObject({ delivery: 'queued', session: b.id });
    // B may answer A, which wrote to it, but not C.
    await expect(h.send(b, a, 'done')).resolves.toMatchObject({ delivery: 'queued' });
    await expect(h.send(b, c)).rejects.toMatchObject({ code: 'SESSION_MESSAGE_NOT_ALLOWED' });
    expect((h.service.list(h.store.getSession(b.id), {}) as { sessions: string[] }).sessions).toEqual([a.id]);
    // The grant opens every conversation; never itself, and never from a conversation a call opened.
    h.store.updateSession(c.id, { toolGroups: [SESSION_MESSAGE_TOOL_GROUP] });
    await expect(h.send(c, b)).resolves.toMatchObject({ delivery: 'queued' });
    await expect(h.send(c, c)).rejects.toMatchObject({ code: 'INVALID_SESSION_MESSAGE' });
    const called = h.conversation('Called', { origin: { kind: 'call', sessionId: a.id }, toolGroups: [SESSION_MESSAGE_TOOL_GROUP] });
    await expect(h.send(called, a)).rejects.toMatchObject({ code: 'TOOL_NOT_AVAILABLE' });
    // What B received names its sender, so its reply is addressed and the web client can show who wrote.
    const received = h.store.listRuns(b.id).filter(run => run.commandId.startsWith('peer-'));
    expect(received.map(run => run.commandId.endsWith(a.id) || run.commandId.endsWith(c.id))).toEqual([true, true]);
    expect(received[0]!.native!.input.text).toMatch(new RegExp(`^\\[Riffet Session Message\\] From claude session "A" \\(id ${a.id}\\)\\.`));
    expect(parsePeerMessage(received[0]!.native!.input.text)).toEqual({
      backendId: 'claude',
      title: 'A',
      sessionId: a.id,
      body: 'hold off main',
    });
  });

  it('sanitizes sender titles containing quotes or newlines so web parsePeerMessage round-trips cleanly', async () => {
    const h = harness();
    const sender = h.conversation('Fix "auth"\nflow', { toolGroups: [SESSION_MESSAGE_TOOL_GROUP] });
    const receiver = h.conversation('Receiver');
    await h.send(sender, receiver, 'check line 42');
    const delivered = h.store.listRuns(receiver.id).find(run => run.commandId.startsWith('peer-'))!.native!.input.text;
    expect(delivered).toContain('Reply using session_send with this session id.');
    expect(parsePeerMessage(delivered)).toEqual({
      backendId: 'claude',
      title: "Fix 'auth' flow",
      sessionId: sender.id,
      body: 'check line 42',
    });
  });

  it('stops two Agents answering each other until the owner writes again', async () => {
    const h = harness();
    const a = h.conversation('A', { toolGroups: [SESSION_MESSAGE_TOOL_GROUP] }), b = h.conversation('B');
    for (let sent = 0; sent < SESSION_MESSAGE_BUDGET.autonomous; sent++) await h.send(a, b);
    await expect(h.send(a, b)).rejects.toMatchObject({ code: 'SESSION_MESSAGE_LIMIT' });
    // A turn a reply started is not the owner's: the count goes on.
    await h.send(b, a, 'ok');
    await expect(h.send(a, b)).rejects.toMatchObject({ code: 'SESSION_MESSAGE_LIMIT' });
    h.owner(a);
    await expect(h.send(a, b)).resolves.toMatchObject({ remaining: SESSION_MESSAGE_BUDGET.autonomous - 1 });
  });

  it('reserves the autonomous counter atomically across concurrent sends and rolls back failed deliveries', async () => {
    const h = harness();
    const a = h.conversation('A', { toolGroups: [SESSION_MESSAGE_TOOL_GROUP] }), b = h.conversation('B');
    // Pre-fill counter to 1 below budget.
    for (let sent = 0; sent < SESSION_MESSAGE_BUDGET.autonomous - 1; sent++) await h.send(a, b);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.deliver.mockImplementationOnce(async (sessionId, text, commandId) => {
      await gate;
      return { run: h.store.acceptNativeRun(sessionId, commandId, input(text), { mode: 'default' }) };
    });
    const first = h.send(a, b, 'winner');
    const second = h.send(a, b, 'racer');
    await expect(second).rejects.toMatchObject({ code: 'SESSION_MESSAGE_LIMIT' });
    release();
    await expect(first).resolves.toMatchObject({ remaining: 0 });
    // Roll back on thrown delivery error so a slot is not permanently leaked.
    h.owner(a);
    h.deliver.mockRejectedValueOnce(new Error('network blip'));
    await expect(h.send(a, b, 'flaky')).rejects.toThrow('network blip');
    await expect(h.send(a, b, 'retry')).resolves.toMatchObject({ remaining: SESSION_MESSAGE_BUDGET.autonomous - 1 });
  });

  it('reports the recorded delivery path and native receipt independently', async () => {
    const h = harness();
    const sender = h.conversation('Sender', { toolGroups: [SESSION_MESSAGE_TOOL_GROUP] });
    const receiver = h.conversation('Receiver', { backendId: 'cursor', nativeSessionId: 'chat' });
    const acceptSteer = (sessionId: string, text: string, commandId: string) => h.store.acceptNativeRun(
      sessionId, commandId, input(text), { mode: 'default' }, undefined,
      { target: { nativeSessionId: 'chat', turnId: 'turn' } },
    );

    h.deliver.mockImplementationOnce(async (...args) => {
      const steer = acceptSteer(...args);
      return { run: h.store.requeueSteer(steer.id)!, steered: true };
    });
    const fallback = await h.send(sender, receiver);
    expect(fallback).toMatchObject({ delivery: 'queued', received: false });
    expect(h.store.getRun(fallback.runId as string)).toMatchObject({ sessionId: receiver.id, native: { stage: 'steer_fallback' } });

    h.deliver.mockImplementationOnce(async (...args) => {
      const steer = acceptSteer(...args);
      const run = seedNativeRun(h.store, steer.id, ['queued'], { delivery: 'preparing', stage: 'steer_waiting_boundary' })!;
      return { run, steered: true };
    });
    await expect(h.send(sender, receiver)).resolves.toMatchObject({ delivery: 'steered', received: false });

    h.deliver.mockImplementationOnce(async (...args) => {
      const steer = acceptSteer(...args);
      const run = seedNativeRun(h.store, steer.id, ['queued'], { delivery: 'observed', nativeMessageId: 'receipt' }, { state: 'running' })!;
      return { run, steered: true };
    });
    await expect(h.send(sender, receiver)).resolves.toMatchObject({ delivery: 'steered', received: true });
  });
});
