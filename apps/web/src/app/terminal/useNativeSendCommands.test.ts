import type { Run, RunStatus } from '@contracts';
import { describe, expect, it } from 'vitest';
import { findRetryableFailedRunId, resolveTranscriptTerminalAccess } from './nativeSessionState';

function nativeRun(overrides: Partial<Run> & { id: string; createdAt: string; status: RunStatus; text?: string; steer?: boolean }): Run {
  const { id, createdAt, status, text = 'retry this prompt', steer = false, ...rest } = overrides;
  return {
    id,
    sessionId: 'sess-1',
    commandId: `cmd-${id}`,
    prompt: text,
    state: status === 'task_failed' ? 'failed' : status === 'completed' ? 'completed' : 'running',
    createdAt,
    updatedAt: createdAt,
    native: {
      fingerprint: `fp-${id}`,
      delivery: 'observed',
      attempt: 1,
      configRevision: 0,
      config: { mode: 'default' },
      input: { text, attachmentIds: [], context: [] },
      standing: {
        kind: steer ? 'steer' : 'message',
        status,
        input: 'received',
        occupying: false,
        actions: [],
      },
      ...(steer ? { intent: 'steer' as const } : {}),
    },
    ...rest,
  };
}

describe('findRetryableFailedRunId', () => {
  it('returns the latest non-steer failed native run when conversation is structurally eligible', () => {
    const runs = [
      nativeRun({ id: 'run-1', createdAt: '2026-12-30T10:00:00.000Z', status: 'completed' }),
      nativeRun({ id: 'run-2', createdAt: '2026-12-30T10:01:00.000Z', status: 'task_failed' }),
      nativeRun({ id: 'run-3', createdAt: '2026-12-30T10:01:05.000Z', status: 'completed', steer: true }),
    ];
    expect(findRetryableFailedRunId(runs, true)).toBe('run-2');
  });

  it('clears retryable run only when structural eligibility is false or latest non-steer run is not retryable', () => {
    const failed = [nativeRun({ id: 'run-1', createdAt: '2026-12-30T10:00:00.000Z', status: 'task_failed' })];
    expect(findRetryableFailedRunId(failed, false)).toBeUndefined();

    const blankPrompt = [nativeRun({ id: 'run-2', createdAt: '2026-12-30T10:00:00.000Z', status: 'task_failed', text: '   ' })];
    expect(findRetryableFailedRunId(blankPrompt, true)).toBeUndefined();

    const succeededLater = [
      nativeRun({ id: 'run-1', createdAt: '2026-12-30T10:00:00.000Z', status: 'task_failed' }),
      nativeRun({ id: 'run-2', createdAt: '2026-12-30T10:01:00.000Z', status: 'completed' }),
    ];
    expect(findRetryableFailedRunId(succeededLater, true)).toBeUndefined();
  });
});

describe('resolveTranscriptTerminalAccess', () => {
  it('keeps historical FailureNotice terminal links mounted during transient blockages', () => {
    const duringReconfigure = resolveTranscriptTerminalAccess({
      supportsTerminal: true,
      terminalLive: true,
      drawer: false,
      archived: false,
      blockageOwnsTerminal: false,
    });
    expect(duringReconfigure).toEqual({ failureTerminal: true, userRunTerminal: true });

    const blockageOwns = resolveTranscriptTerminalAccess({
      supportsTerminal: true,
      terminalLive: true,
      drawer: false,
      archived: false,
      blockageOwnsTerminal: true,
    });
    expect(blockageOwns).toEqual({ failureTerminal: true, userRunTerminal: false });
  });

  it('disables both terminal links when the terminal cannot be opened', () => {
    expect(resolveTranscriptTerminalAccess({
      supportsTerminal: true,
      terminalLive: false,
      drawer: false,
      archived: false,
      blockageOwnsTerminal: false,
    })).toEqual({ failureTerminal: false, userRunTerminal: false });

    expect(resolveTranscriptTerminalAccess({
      supportsTerminal: true,
      terminalLive: true,
      drawer: true,
      archived: false,
      blockageOwnsTerminal: false,
    })).toEqual({ failureTerminal: false, userRunTerminal: false });

    expect(resolveTranscriptTerminalAccess({
      supportsTerminal: true,
      terminalLive: true,
      drawer: false,
      archived: true,
      blockageOwnsTerminal: false,
    })).toEqual({ failureTerminal: false, userRunTerminal: false });
  });
});
