import { describe, expect, it } from 'vitest';
import type { NativeStatus, Run, Session } from '../../../../packages/contracts/src/index.js';
import { buildSessionControlSnapshot, type ControlSnapshotInput } from './control.js';

const at = '2026-11-19T00:00:00.000Z';
const session: Session = {
  id: 's1', projectId: 'p1', kind: 'native', title: 'Chat', tags: [], state: 'idle', mode: 'agent',
  backendId: 'claude', createdAt: at, updatedAt: at,
};
const capable = { supportsInterrupt: true, supportsTargetedStop: true, supportsSteer: true };

function queued(id: string): Run {
  return {
    id, sessionId: session.id, commandId: `cmd-${id}`, prompt: 'hello', state: 'queued', createdAt: at, updatedAt: at,
    native: {
      input: { text: 'hello', attachmentIds: [], context: [] },
      config: { mode: 'agent' }, fingerprint: 'fp', delivery: 'queued', attempt: 1, configRevision: 0,
    },
  };
}

function snap(patch: Partial<ControlSnapshotInput> & Pick<ControlSnapshotInput, 'status' | 'queue' | 'runs'>): ReturnType<typeof buildSessionControlSnapshot> {
  return buildSessionControlSnapshot({ revision: 1, session, capabilities: capable, ...patch });
}

const running: NativeStatus = { phase: 'busy', activeTurn: { nativeSessionId: 'native-1', turnId: 'turn-1' } };

describe('buildSessionControlSnapshot', () => {
  it('places a new session first run as sending and does not offer send_now', () => {
    const run = queued('run-1');
    const snapshot = snap({ status: { phase: 'idle' }, queue: { next: run.id }, runs: [run] });
    expect(snapshot.activeTurn).toBeNull();
    expect(snapshot.inbox).toHaveLength(1);
    expect(snapshot.inbox[0]).toMatchObject({ id: run.id, placement: 'sending', status: 'queued' });
    expect(snapshot.inbox[0]!.actions).toEqual(['cancel']);
    expect(snapshot.inbox[0]!.actions).not.toContain('send_now');
    expect(snapshot.capabilities.canSendNow).toBe(false);
  });

  it('keeps the next run inline while only its own delivery holds it, and docks it behind anything else (A6)', () => {
    const fresh = { ...queued('run-1'), native: { ...queued('run-1').native!, attempt: 0 } };
    const tried = queued('run-1');
    const place = (run: Run, status: NativeStatus, held: NonNullable<ControlSnapshotInput['queue']['held']>, taken?: string) =>
      snap({ status, queue: { next: run.id, held }, runs: [run], ...(taken ? { taken } : {}) }).inbox[0]!.placement;
    const offline: NativeStatus = { phase: 'offline' };
    const starting: NativeStatus = { phase: 'starting' };
    // Its worker is waiting for the session lock, its refusal is backing off, the CLI it launched is starting.
    expect(place(fresh, offline, { reason: 'sending' }, fresh.id)).toBe('sending');
    expect(place(tried, starting, { reason: 'retrying' })).toBe('sending');
    expect(place(tried, starting, { reason: 'turn_running' })).toBe('sending');
    // Another run's worker, a CLI starting for nothing of ours, background work, an earlier message, a reserved workspace.
    expect(place(fresh, offline, { reason: 'sending' }, 'run-0')).toBe('queued');
    expect(place(fresh, starting, { reason: 'turn_running' })).toBe('queued');
    expect(place(tried, { phase: 'starting', activity: { compacting: false, background: 1 } }, { reason: 'turn_running' })).toBe('queued');
    expect(place(tried, starting, { reason: 'sending', runId: 'run-0' })).toBe('queued');
    expect(place(tried, offline, { reason: 'workspace' })).toBe('queued');
  });

  it('places a run behind a live turn in the queue and offers send_now, plus steer only when the turn can be steered', () => {
    const run = queued('run-q');
    const held = { next: run.id, held: { reason: 'turn_running' as const } };
    const retrying: NativeStatus = {
      ...running, turnProgress: { turnId: 'turn-1', kind: 'retrying', since: at },
    };
    const steered = snap({ status: retrying, queue: held, runs: [run] });
    expect(steered.activeTurn).toMatchObject({ phase: 'running', canStop: true, canSteer: true });
    expect(steered.activeTurn?.progress).toEqual({ kind: 'retrying', since: at });
    expect(steered.inbox[0]).toMatchObject({ placement: 'queued' });
    expect(steered.inbox[0]!.actions).toEqual(['send_now', 'steer', 'edit', 'cancel']);

    const plain = snap({ status: running, queue: held, runs: [run], capabilities: { supportsInterrupt: true, supportsTargetedStop: true } });
    expect(plain.activeTurn?.canSteer).toBe(false);
    expect(plain.activeTurn?.progress).toBeUndefined();
    const stopping = snap({ status: retrying, queue: { held: { reason: 'stopping' } }, runs: [run] });
    expect(stopping.activeTurn?.progress).toBeUndefined();
    expect(plain.inbox[0]!.actions).toEqual(['send_now', 'edit', 'cancel']);
    expect(plain.inbox[0]!.actions).not.toContain('steer');
  });

  it('omits steer from queued inbox actions when the queued message violates steerCapabilities', () => {
    const held = { next: 'run-q', held: { reason: 'turn_running' as const } };
    const runWith = (id: string, input: Partial<NonNullable<Run['native']>['input']>): Run => {
      const base = queued(id);
      return { ...base, prompt: input.text ?? base.prompt, native: { ...base.native!, input: { ...base.native!.input, ...input } } };
    };
    const claudeCaps = {
      ...capable,
      steerCapabilities: { attachments: 'files' as const, skills: false, maxChars: 6000 },
      compactCommand: 'compact',
    };
    const cursorCaps = {
      ...capable,
      steerCapabilities: { attachments: 'none' as const, skills: false, maxChars: 6000 },
    };
    const codexCaps = {
      ...capable,
      steerCapabilities: { attachments: 'all' as const, skills: true },
      compactCommand: 'compact',
    };
    const mimeById: Record<string, string> = { img1: 'image/png', txt1: 'text/plain' };
    const actionsFor = (run: Run, capabilities: ControlSnapshotInput['capabilities']) =>
      snap({ status: running, queue: held, runs: [run], capabilities, attachmentMime: id => mimeById[id] }).inbox[0]!.actions;

    // Claude: blocks images, unknown attachment MIME, leading /skill, and oversized text; allows non-image files and inline paths like /tmp.
    expect(actionsFor(runWith('r1', { attachmentIds: ['img1'] }), claudeCaps)).not.toContain('steer');
    expect(actionsFor(runWith('r2', { attachmentIds: ['unknown-id'] }), claudeCaps)).not.toContain('steer');
    expect(actionsFor(runWith('r3', { attachmentIds: ['txt1'] }), claudeCaps)).toContain('steer');
    expect(actionsFor(runWith('r4', { text: '/review 检查代码' }), claudeCaps)).not.toContain('steer');
    expect(actionsFor(runWith('r4b', { text: 'find /tmp /var/folders' }), claudeCaps)).toContain('steer');
    expect(actionsFor(runWith('r5', { text: 'a'.repeat(6001) }), claudeCaps)).not.toContain('steer');

    // Cursor: blocks any attachment (even plain text) and /skill.
    expect(actionsFor(runWith('r6', { attachmentIds: ['txt1'] }), cursorCaps)).not.toContain('steer');
    expect(actionsFor(runWith('r7', { text: '/review' }), cursorCaps)).not.toContain('steer');
    expect(actionsFor(runWith('r8', { text: 'focus on login' }), cursorCaps)).toContain('steer');

    // Codex: allows images & skills, blocks CLI slash commands.
    expect(actionsFor(runWith('r9', { attachmentIds: ['img1'], text: 'use /review here' }), codexCaps)).toContain('steer');
    expect(actionsFor(runWith('r10', { text: '/compact' }), codexCaps)).not.toContain('steer');
  });

  it('withholds send_now and steer while an unconfirmed delivery holds the queue', () => {
    const run = queued('run-q');
    const snapshot = snap({
      status: running,
      queue: { next: run.id, held: { reason: 'unconfirmed', runId: 'run-u' } },
      runs: [run],
    });
    expect(snapshot.activeTurn).toMatchObject({ canStop: true, canSteer: false });
    expect(snapshot.inbox[0]).toMatchObject({ placement: 'queued' });
    expect(snapshot.inbox[0]!.actions).toEqual(['edit', 'cancel']);
    expect(snapshot.inbox[0]!.actions).not.toContain('send_now');
    expect(snapshot.inbox[0]!.actions).not.toContain('steer');
    expect(snapshot.capabilities.canSendNow).toBe(false);
  });

  it('keeps an unsent message editable and cancellable while the CLI is showing setup', () => {
    const run = queued('first');
    const requiredAction = { reason: 'setup', target: 'terminal' } as const;
    const snapshot = snap({ status: { phase: 'attention', requiredAction },
      queue: { next: run.id, held: { reason: 'attention' } }, runs: [run] });
    expect(snapshot.requiredAction).toEqual(requiredAction);
    expect(snapshot.activeTurn).toBeNull();
    expect(snapshot.inbox[0]).toMatchObject({ placement: 'queued', actions: ['edit', 'cancel'] });
    expect(snapshot.capabilities.canSendNow).toBe(false);

    const duringTurn = snap({ status: { ...running, phase: 'attention', requiredAction },
      queue: { next: run.id, held: { reason: 'attention' } }, runs: [run] });
    expect(duringTurn.activeTurn?.canStop).toBe(true);
    expect(duringTurn.capabilities.canSendNow).toBe(false);
    expect(duringTurn.inbox[0]?.actions).toEqual(['edit', 'cancel']);
  });

  it('keeps uncertain and restorable failed deliveries inline (placement sending), never in the queue dock', () => {
    const uncertain: Run = {
      ...queued('run-u'),
      state: 'interrupted',
      error: '暂时无法确认是否已发送',
      native: { ...queued('run-u').native!, delivery: 'uncertain', stage: 'confirmation', timings: { dispatchAt: 1, inputSentAt: 2 } },
    };
    const restorableFailed: Run = {
      ...queued('run-f'),
      createdAt: '2026-11-19T00:00:01.000Z',
      state: 'failed',
      error: 'CLI failed before sending',
      native: { ...queued('run-f').native!, delivery: 'failed', stage: 'prepare' },
    };
    const snapshot = snap({
      status: running,
      queue: { held: { reason: 'unconfirmed', runId: uncertain.id } },
      runs: [uncertain, restorableFailed],
    });
    expect(snapshot.inbox.map(entry => [entry.id, entry.placement, entry.status, entry.actions])).toEqual([
      [uncertain.id, 'sending', 'uncertain', ['check']],
      [restorableFailed.id, 'sending', 'failed', ['restore']],
    ]);
    expect(snapshot.capabilities.canSendNow).toBe(false);
  });

  it('allows stopping without send_now when interrupt is supported but targeted stop is not', () => {
    const run = queued('run-q');
    const snapshot = snap({
      status: running,
      queue: { next: run.id, held: { reason: 'turn_running' } },
      runs: [run],
      capabilities: { supportsInterrupt: true, supportsTargetedStop: false },
    });
    expect(snapshot.activeTurn).toMatchObject({ phase: 'running', canStop: true });
    expect(snapshot.capabilities.canStop).toBe(true);
    expect(snapshot.capabilities.canSendNow).toBe(false);
    expect(snapshot.inbox[0]).toMatchObject({ placement: 'queued' });
    expect(snapshot.inbox[0]!.actions).not.toContain('send_now');
    expect(snapshot.inbox[0]!.actions).toEqual(['edit', 'cancel']);
  });

  it('keeps an idle direct send inline when only a transient provider readiness hold is active (A6)', () => {
    const first = { ...queued('run-1'), native: { ...queued('run-1').native!, attempt: 0 } };
    const second = { ...queued('run-2'), createdAt: '2026-11-19T00:00:01.000Z', native: { ...queued('run-2').native!, attempt: 0 } };
    const idle: NativeStatus = { phase: 'idle' };

    // Idle session before send: do not expose transient `turn_running` readiness hold to clients.
    const emptyIdle = snap({ status: idle, queue: { held: { reason: 'turn_running' } }, runs: [] });
    expect(emptyIdle.activeTurn).toBeNull();
    expect(emptyIdle.held).toBeUndefined();

    // First message stays inline (`sending`); a second message waiting behind it is still queued.
    const two = snap({ status: idle, queue: { next: first.id, held: { reason: 'turn_running' } }, runs: [first, second] });
    expect(two.activeTurn).toBeNull();
    expect(two.held).toBeUndefined();
    expect(two.inbox.map(entry => [entry.id, entry.placement])).toEqual([
      [first.id, 'sending'],
      [second.id, 'queued'],
    ]);

    // Real blockers on an idle session still keep `held` and dock the message.
    const withBackground = snap({
      status: { phase: 'idle', activity: { compacting: false, background: 1 } },
      queue: { next: first.id, held: { reason: 'turn_running' } },
      runs: [first],
    });
    expect(withBackground.held).toEqual({ reason: 'turn_running' });
    expect(withBackground.inbox[0]?.placement).toBe('queued');

    const withConfig = snap({
      session: { ...session, configPending: true },
      status: idle,
      queue: { next: first.id, held: { reason: 'turn_running' } },
      runs: [first],
    });
    expect(withConfig.held).toEqual({ reason: 'turn_running' });
    expect(withConfig.inbox[0]?.placement).toBe('queued');

    const withEarlier = snap({
      status: idle,
      queue: { next: first.id, held: { reason: 'turn_running', runId: 'run-0' } },
      runs: [first],
    });
    expect(withEarlier.held).toEqual({ reason: 'turn_running', runId: 'run-0' });
    expect(withEarlier.inbox[0]?.placement).toBe('queued');
  });
});
