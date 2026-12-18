import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { LINK_BUDGET, type ServerInfo, type Session } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { callRemoteTool, type LinkedServersSource } from './remote.js';
import {
  RemoteJobDelivery,
  formatRemoteJobBatchSummary,
  formatRemoteJobSummary,
  remoteJobCommandId,
  remoteJobSteerCommandId,
  type RemoteJobSessionDeliveryState,
  type RemoteJobSteerResult,
} from './remote-delivery.js';

function createStreamHarness() {
  const streams = new Map<string, PassThrough>();
  const links: LinkedServersSource = {
    servers: () => [],
    requestJson: vi.fn(),
    requestStream: vi.fn(async (_serverId, _method, path) => {
      const match = /\/api\/remote\/jobs\/([^/]+)\/events$/.exec(path);
      const jobId = match ? decodeURIComponent(match[1]!) : path;
      const stream = new PassThrough();
      streams.set(jobId, stream);
      return {
        status: 200,
        headers: {},
        stream,
        destroy: () => { stream.destroy(); },
      };
    }),
  };
  const emitExit = (jobId: string, data: Record<string, unknown>) => {
    const stream = streams.get(jobId);
    if (!stream) throw new Error(`no stream for ${jobId}`);
    stream.write(`event: exit\ndata: ${JSON.stringify(data)}\n\n`);
  };
  return { links, streams, emitExit };
}

const flushMicrotasks = async (turns = 4) => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

const sessionStub: Session = {
  id: 'sess-1',
  projectId: 'proj-1',
  title: 'test',
  kind: 'native',
  backendId: 'claude',
  mode: 'agent',
  state: 'running',
  configRevision: 0,
  createdAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
  tags: [],
};

const serverStub: ServerInfo = {
  id: 'srv-1',
  alias: 'macbook-pro-16',
  name: 'Macbook-Pro-16',
  online: true,
  compatible: true,
  inbound: true,
  outbound: true,
};

describe('RemoteJobDelivery', () => {
  it('steers compact completion directly into a steerable running turn without queuing an idle message', async () => {
    const { links, emitExit } = createStreamHarness();
    const deliver = vi.fn();
    const deliverSteer = vi.fn(async (_sid: string, _text: string, _cmdId: string): Promise<RemoteJobSteerResult> => ({ status: 'steered' }));
    const delivery = new RemoteJobDelivery({
      links: () => links,
      isSessionAllowed: () => true,
      sessionState: () => 'steerable',
      deliverSteer,
      deliver,
    });

    delivery.track({
      sessionId: 'sess-1',
      serverId: 'srv-1',
      serverLabel: 'Macbook-Pro-16',
      jobId: 'job-steer-1',
      command: `python3 -c "${'a'.repeat(8000)}"\necho second-line`,
    });
    await flushMicrotasks();

    const longPreview = 'x'.repeat(LINK_BUDGET.execSteerPreviewChars + 500);
    emitExit('job-steer-1', { status: 'exited', exitCode: 0, durationMs: 12_300, preview: longPreview });
    await flushMicrotasks();

    expect(deliverSteer).toHaveBeenCalledTimes(1);
    const [sid, text, cmdId] = deliverSteer.mock.calls[0]!;
    expect(sid).toBe('sess-1');
    expect(cmdId).toBe(remoteJobSteerCommandId('job-steer-1'));
    expect(text).toContain('[Remote Job Finished] Macbook-Pro-16: python3 -c');
    expect(text).not.toContain('second-line');
    expect(text).toContain('Log truncated; read full output with remote_read');
    expect(text.length).toBeLessThan(LINK_BUDGET.execSteerPreviewChars + 400);
    expect(deliver).not.toHaveBeenCalled();

    delivery.close();
  });

  it('parks exits while busy or steer-unsupported, drops foreground-consumed ones, and coalesces the rest on idle', async () => {
    const { links, emitExit } = createStreamHarness();
    let state: RemoteJobSessionDeliveryState = 'steerable';
    const deliver = vi.fn();
    const deliverSteer = vi.fn(async (): Promise<RemoteJobSteerResult> => ({ status: 'unavailable', reason: 'unsupported' }));
    const delivery = new RemoteJobDelivery({
      links: () => links,
      isSessionAllowed: () => true,
      sessionState: () => state,
      deliverSteer,
      deliver,
    });

    for (const id of ['job-a', 'job-b', 'job-c']) {
      delivery.track({
        sessionId: 'sess-1',
        serverId: 'srv-1',
        serverLabel: 'Macbook-Pro-16',
        jobId: id,
        command: `cmd-${id}`,
        label: `Label ${id}`,
      });
    }
    await flushMicrotasks();

    // Job A hits unsupported steer and parks; repeated session changes while still steerable must not re-call deliverSteer.
    emitExit('job-a', { status: 'exited', exitCode: 0, durationMs: 1000, preview: 'out-a' });
    await flushMicrotasks();
    expect(deliverSteer).toHaveBeenCalledTimes(1);
    expect(deliver).not.toHaveBeenCalled();

    delivery.onSessionChanged('sess-1');
    await flushMicrotasks();
    expect(deliverSteer).toHaveBeenCalledTimes(1);

    // Switch to busy: Job B and Job C finish and park in memory; Job B is then consumed in the foreground.
    state = 'busy';
    emitExit('job-b', { status: 'exited', exitCode: 0, durationMs: 2000, preview: 'out-b' });
    emitExit('job-c', { status: 'exited', exitCode: 1, durationMs: 3000, preview: 'out-c' });
    await flushMicrotasks();
    expect(deliver).not.toHaveBeenCalled();

    delivery.consume('sess-1', 'srv-1', 'job-b');

    // Session becomes idle: remaining Job A and Job C coalesce into a single wakeup message.
    state = 'idle';
    delivery.onSessionChanged('sess-1');
    await flushMicrotasks();

    expect(deliver).toHaveBeenCalledTimes(1);
    const [sid, text, cmdId] = deliver.mock.calls[0]!;
    expect(sid).toBe('sess-1');
    expect(cmdId).toMatch(/^remote-job-batch:[0-9a-f]{16}$/);
    expect(text).toContain('[Remote Job Finished] 2 background jobs finished');
    expect(text).toContain('Label job-a');
    expect(text).toContain('Label job-c');
    expect(text).not.toContain('Label job-b');

    delivery.close();
  });

  it('formats timed_out, stopped, and unknown outcomes in single-source English', () => {
    const timedOut = formatRemoteJobSummary(
      { sessionId: 's1', serverId: 'srv-1', serverLabel: 'BuildBox', jobId: 'job-12345678', command: 'cargo test' },
      { status: 'timed_out', exitCode: null, durationMs: 500 },
    );
    expect(timedOut).toBe('[Remote Job Finished] BuildBox: cargo test\nstatus timed out (unknown outcome) · duration 500ms · job job-1234');

    const stopped = formatRemoteJobBatchSummary([
      {
        entry: { sessionId: 's1', serverId: 'srv-1', serverLabel: 'BuildBox', jobId: 'job-87654321', command: 'make' },
        data: { status: 'stopped', exitCode: null, signal: 'SIGTERM', durationMs: 2500 },
      },
    ]);
    expect(stopped).toBe('[Remote Job Finished] BuildBox: make\nstatus stopped (signal SIGTERM) · duration 2.5s · job job-8765');
  });

  it('retracts undispatched steer_fallback queued Run when consumed during or after in-flight steer', async () => {
    const { links, emitExit } = createStreamHarness();
    const cancelQueued = vi.fn();
    let resolveSteer!: (value: RemoteJobSteerResult) => void;
    const deliverSteer = vi.fn(() => new Promise<RemoteJobSteerResult>(resolve => { resolveSteer = resolve; }));
    const delivery = new RemoteJobDelivery({
      links: () => links,
      isSessionAllowed: () => true,
      sessionState: () => 'steerable',
      deliverSteer,
      deliver: vi.fn(),
      cancelQueued,
    });

    delivery.track({
      sessionId: 'sess-1',
      serverId: 'srv-1',
      serverLabel: 'Macbook-Pro-16',
      jobId: 'job-race',
      command: 'sleep 5',
    });
    await flushMicrotasks();

    emitExit('job-race', { status: 'exited', exitCode: 0, durationMs: 5000 });
    await flushMicrotasks();
    expect(deliverSteer).toHaveBeenCalledTimes(1);

    // Caller consumes while steer is still in flight; steer then finishes as `queued` (steer_fallback).
    delivery.consume('sess-1', 'srv-1', 'job-race');
    resolveSteer({ status: 'queued' });
    await flushMicrotasks();

    expect(cancelQueued).toHaveBeenCalledWith('sess-1', [remoteJobCommandId('job-race'), remoteJobSteerCommandId('job-race')]);
    expect(cancelQueued).toHaveBeenCalledWith('sess-1', [remoteJobSteerCommandId('job-race')]);

    delivery.close();
  });

  it('discards parked exits on user_stop so stopping does not re-wake the session, while keeping still-running jobs tracked', async () => {
    const { links, emitExit } = createStreamHarness();
    let state: RemoteJobSessionDeliveryState = 'busy';
    const deliver = vi.fn();
    const delivery = new RemoteJobDelivery({
      links: () => links,
      isSessionAllowed: () => true,
      sessionState: () => state,
      deliver,
    });

    delivery.track({ sessionId: 'sess-1', serverId: 'srv-1', serverLabel: 'Macbook-Pro-16', jobId: 'job-parked', command: 'old' });
    delivery.track({ sessionId: 'sess-1', serverId: 'srv-1', serverLabel: 'Macbook-Pro-16', jobId: 'job-running', command: 'still-running' });
    await flushMicrotasks();

    emitExit('job-parked', { status: 'exited', exitCode: 0, durationMs: 1000 });
    await flushMicrotasks();

    const stopAt = Date.now();
    delivery.onUserStop('sess-1', 'run-stopped-1', stopAt);
    state = 'idle';
    delivery.onSessionChanged('sess-1');
    await flushMicrotasks();

    // Parked exit from the stopped turn must NOT wake the session back up.
    expect(deliver).not.toHaveBeenCalled();

    // A still-running job that finishes after the stop still delivers, and a duplicate late stop notification on the same runId does not drop it.
    emitExit('job-running', { status: 'exited', exitCode: 0, durationMs: 9000 });
    delivery.onUserStop('sess-1', 'run-stopped-1', stopAt);
    await flushMicrotasks();

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]![2]).toBe(remoteJobCommandId('job-running'));

    delivery.close();
  });

  it('holds foreground lease during remote_stop and remote_read so SSE exit cannot race ahead and deliver duplicates', async () => {
    const { links, emitExit } = createStreamHarness();
    const deliver = vi.fn();
    const deliverSteer = vi.fn(async (_sid: string, _text: string, _cmdId: string): Promise<RemoteJobSteerResult> => ({ status: 'steered' }));
    const cancelQueued = vi.fn();
    const delivery = new RemoteJobDelivery({
      links: () => links,
      isSessionAllowed: () => true,
      sessionState: () => 'steerable',
      deliverSteer,
      deliver,
      cancelQueued,
    });

    // 1. remote_stop race: SSE exit fires BEFORE the /stop HTTP response returns.
    delivery.track({ sessionId: 'sess-1', serverId: 'srv-1', serverLabel: 'Macbook-Pro-16', jobId: 'job-stop-race', command: 'cp -cR' });
    await flushMicrotasks();

    (links.requestJson as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      emitExit('job-stop-race', { status: 'stopped', exitCode: null, signal: 'SIGTERM', durationMs: 1000 });
      await flushMicrotasks();
      return { jobId: 'job-stop-race', status: 'stopped', exitCode: null, signal: 'SIGTERM', durationMs: 1000 };
    });

    await callRemoteTool(links, [serverStub], sessionStub, 'remote_stop', { server: 'macbook-pro-16', jobId: 'job-stop-race' }, undefined, { delivery });
    await flushMicrotasks();
    expect(deliverSteer).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();

    // 2. remote_read on a terminal job consumes and suppresses async delivery.
    delivery.track({ sessionId: 'sess-1', serverId: 'srv-1', serverLabel: 'Macbook-Pro-16', jobId: 'job-read-done', command: 'ls' });
    await flushMicrotasks();

    (links.requestJson as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      emitExit('job-read-done', { status: 'exited', exitCode: 0, durationMs: 500 });
      await flushMicrotasks();
      return { jobId: 'job-read-done', status: 'exited', stream: 'merged', mode: 'tail', content: 'ok', offset: 0, nextOffset: 2, totalBytes: 2, eof: true, truncated: false };
    });

    await callRemoteTool(links, [serverStub], sessionStub, 'remote_read', { server: 'macbook-pro-16', jobId: 'job-read-done' }, undefined, { delivery });
    await flushMicrotasks();
    expect(deliverSteer).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();

    // 3. remote_stop receiving REMOTE_JOB_NOT_FOUND still consumes and retracts any queued run.
    (links.requestJson as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new AppError('REMOTE_JOB_NOT_FOUND', 'not found', 404));
    await expect(
      callRemoteTool(links, [serverStub], sessionStub, 'remote_stop', { server: 'macbook-pro-16', jobId: 'job-gone' }, undefined, { delivery }),
    ).rejects.toThrow('not found');
    expect(cancelQueued).toHaveBeenCalledWith('sess-1', [remoteJobCommandId('job-gone'), remoteJobSteerCommandId('job-gone')]);

    delivery.close();
  });
});
