import { afterEach, describe, it, expect, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { nextCronTime, parseCron } from './orchestration/cron.js';
import { SessionReferenceService } from './context-references/service.js';
import { seedNativeRun } from './store/testing.js';
import { createAppHarness } from '../../../tests/helpers/app-harness.js';

const { boot, cleanups, cleanup } = createAppHarness();
afterEach(cleanup);

describe('orchestration submissions', () => {
  it('returns a review receipt after model changes or archival without sending a second command', async () => {
    const { projectDir, store, dispatch, call } = await boot();
    await dispatch.close();
    const project = store.createProject(projectDir, 'review');
    const session = store.createSession({ projectId: project.id, kind: 'native', model: 'first-model' });
    const body = { commandId: 'review-command', comments: [{ path: 'file.ts', line: 1, body: 'fix this' }] };
    const first = await call('POST', `/api/sessions/${session.id}/review`, body);
    expect(first.statusCode).toBe(202);
    store.updateSession(session.id, { model: 'second-model', archivedAt: new Date().toISOString() });
    const retry = await call('POST', `/api/sessions/${session.id}/review`, body);
    expect(retry.statusCode).toBe(202);
    expect(retry.json().id).toBe(first.json().id);
    expect(store.listRuns(session.id)).toHaveLength(1);
    expect((await call('POST', `/api/sessions/${session.id}/review`, { ...body, comments: [{ path: 'file.ts', body: 'different request' }] })).statusCode).toBe(409);
  });

  it('carries imported native history into a fork and rechecks source activity after preparing a handoff', async () => {
    const { projectDir, store, nativeBackends, dispatch, call } = await boot();
    await dispatch.close();
    const project = store.createProject(projectDir, 'handoff');
    const source = store.createSession({ projectId: project.id, kind: 'native', title: 'Imported conversation',
      toolGroups: ['device:phone', 'share-screen:phone', 'share-open:phone'] });
    store.indexMessages([
      { sessionId: source.id, messageId: 'native-user', kind: 'user', text: 'Keep the migration backwards compatible', at: '2026-01-01T00:00:00.000Z' },
      { sessionId: source.id, messageId: 'native-assistant', kind: 'assistant', text: 'The old reader still accepts the new format', at: '2026-01-01T00:01:00.000Z' },
    ]);
    vi.spyOn(nativeBackends, 'indexableTranscript').mockResolvedValue([]);
    const fork = await call('POST', `/api/sessions/${source.id}/fork`, { clientSessionId: 'history-fork', commandId: 'fork-command' });
    expect(fork.statusCode).toBe(202);
    expect(fork.json().run).toBeUndefined();
    expect(store.getSession('history-fork').toolGroups).toEqual(['device:phone']);
    expect(store.listRuns('history-fork')).toHaveLength(0);
    // Retrying an idle fork with the same idempotency keys returns the created session.
    expect((await call('POST', `/api/sessions/${source.id}/fork`, { clientSessionId: 'history-fork', commandId: 'fork-command' })).json()).toMatchObject({ session: { id: 'history-fork' } });
    // The deferred brief rides along with the user's first message, stays idempotent on retry, and is not repeated.
    const firstSend = await call('POST', '/api/sessions/history-fork/native/send', { commandId: 'fork-first-msg', text: 'Continue with v2' });
    expect(firstSend.statusCode).toBe(202);
    expect(firstSend.json().prompt).toContain('Keep the migration backwards compatible');
    expect(firstSend.json().prompt).toContain('The old reader still accepts the new format');
    expect(firstSend.json().prompt).toContain('Continue with v2');
    const retrySend = await call('POST', '/api/sessions/history-fork/native/send', { commandId: 'fork-first-msg', text: 'Continue with v2' });
    expect(retrySend.statusCode).toBe(202);
    expect(retrySend.json().id).toBe(firstSend.json().id);
    const secondSend = await call('POST', '/api/sessions/history-fork/native/send', { commandId: 'fork-second-msg', text: 'Second turn only' });
    expect(secondSend.statusCode).toBe(202);
    expect(secondSend.json().prompt).toBe('Second turn only');
    vi.spyOn(nativeBackends, 'indexableTranscript').mockImplementationOnce(async () => {
      store.acceptNativeRun(source.id, 'new-source-command', { text: 'continue', attachmentIds: [], context: [] }, { mode: 'agent' });
      return [];
    });
    const handoff = await call('POST', `/api/sessions/${source.id}/handoff`, { clientSessionId: 'handoff-race', commandId: 'handoff-command', target: { backendId: 'cursor' } });
    expect(handoff.statusCode).toBe(409);
    expect(handoff.json()).toMatchObject({ error: { code: 'SESSION_BUSY' } });
    expect(store.listSessions().some(session => session.id === 'handoff-race')).toBe(false);
    const autonomous = store.createSession({ projectId: project.id, kind: 'native' });
    vi.spyOn(nativeBackends, 'status').mockReturnValue({ phase: 'busy' });
    const active = await call('POST', `/api/sessions/${autonomous.id}/handoff`, { clientSessionId: 'autonomous-handoff', commandId: 'handoff-command', target: { backendId: 'cursor' } });
    expect(active.json()).toMatchObject({ error: { code: 'SESSION_BUSY' } });
    expect(store.listSessions().some(session => session.id === 'autonomous-handoff')).toBe(false);
  });

  it('drafts a handoff from the transcript when the model fails, keeps an earlier brief whole, and sends the edited draft', async () => {
    const { projectDir, store, nativeBackends, dispatch, call } = await boot();
    await dispatch.close();
    const project = store.createProject(projectDir, 'drafted handoff');
    const earlier = `${'以下是更早的交接内容。'.repeat(400)}\nEARLIER-STATE-MARKER`;
    const source = store.createSession({ projectId: project.id, kind: 'native', title: 'Continued conversation', origin: { kind: 'handoff', sessionId: 'older' } });
    const opening = store.acceptNativeRun(source.id, 'opening', { text: earlier, attachmentIds: [], context: [] }, { mode: 'agent' });
    seedNativeRun(store, opening.id, ['queued'], { delivery: 'observed' }, { state: 'completed' });
    store.indexMessages([
      { sessionId: source.id, messageId: 'reply-start', kind: 'assistant', text: 'Looking at the reader first', at: new Date(Date.parse(opening.createdAt) + 1_000).toISOString() },
      { sessionId: source.id, messageId: 'edit', kind: 'tool', text: 'Edit src/reader.ts', at: new Date(Date.parse(opening.createdAt) + 2_000).toISOString() },
      { sessionId: source.id, messageId: 'reply-end', kind: 'assistant', text: 'The reader now accepts both formats', at: new Date(Date.parse(opening.createdAt) + 3_000).toISOString() },
    ]);
    vi.spyOn(nativeBackends, 'indexableTranscript').mockResolvedValue([]);
    expect((await call('POST', '/api/backends/dsh/profiles', { id: 'offline', name: 'Offline', apiEndpoint: 'http://127.0.0.1:9', enabledModels: ['m'] })).statusCode).toBe(200);
    expect((await call('PATCH', '/api/settings', { auxiliaryModels: { handoff: { backendId: 'dsh', profileId: 'offline', model: 'm' } } })).statusCode).toBe(200);

    const draft = await call('POST', `/api/sessions/${source.id}/handoff/draft`, { target: { backendId: 'cursor' }, goal: 'Finish the writer' });
    expect(draft.statusCode).toBe(200);
    expect(draft.json().generatedBy).toBeUndefined();
    expect(draft.json().fallbackReason).toBeTruthy();
    const text: string = draft.json().text;
    expect(text).toContain('EARLIER-STATE-MARKER');
    expect(text).toContain('Edit src/reader.ts');
    expect(text).toContain('The reader now accepts both formats');
    expect(text).toMatch(/Finish the writer$/);

    const edited = `${text}\n\nAlso keep the tests green`;
    const body = { clientSessionId: 'drafted-handoff', commandId: 'drafted-command', target: { backendId: 'cursor' }, text: edited };
    const handoff = await call('POST', `/api/sessions/${source.id}/handoff`, body);
    expect(handoff.statusCode).toBe(202);
    expect(handoff.json().run.prompt).toBe(edited);
    expect(store.getSession(source.id).handedOffTo).toBe('drafted-handoff');
    expect((await call('POST', `/api/sessions/${source.id}/handoff`, body)).json().session.id).toBe('drafted-handoff');
  });

  it('keeps an answer in its actual turn when the next prompt was queued before that answer', async () => {
    const { projectDir, store, nativeBackends, dispatch, call } = await boot();
    await dispatch.close();
    const project = store.createProject(projectDir, 'queued history');
    const session = store.createSession({ projectId: project.id, kind: 'native' });
    const first = store.acceptNativeRun(session.id, 'first', { text: 'first question', attachmentIds: [], context: [] }, { mode: 'agent' });
    const queued = store.acceptNativeRun(session.id, 'queued', { text: 'queued question', attachmentIds: [], context: [] }, { mode: 'agent' });
    const at = Date.parse(first.createdAt);
    seedNativeRun(store, first.id, ['queued'], { delivery: 'observed', timings: { dispatchAt: at, completedAt: at + 3_000 } }, { state: 'completed' });
    store.indexMessages([{ sessionId: session.id, messageId: 'answer-first', kind: 'assistant', text: 'answer to first question', at: new Date(at + 2_000).toISOString() }]);
    vi.spyOn(nativeBackends, 'indexableTranscript').mockResolvedValue([]);
    const fork = await call('POST', `/api/sessions/${session.id}/fork`, { clientSessionId: 'queued-fork', commandId: 'fork-command', runId: first.id, note: 'follow up' });
    expect(fork.statusCode).toBe(202);
    expect(fork.json().run.prompt).toContain('answer to first question');
    expect(fork.json().run.prompt).not.toContain('queued question');
    seedNativeRun(store, queued.id, ['queued'], { delivery: 'observed', timings: { dispatchAt: at + 4_000, completedAt: at + 6_000 } }, { state: 'completed' });
    store.indexMessages([{ sessionId: session.id, messageId: 'answer-queued', kind: 'assistant', text: 'answer to queued question', at: new Date(at + 5_000).toISOString() }]);
    const laterFork = await call('POST', `/api/sessions/${session.id}/fork`, { clientSessionId: 'later-queued-fork', commandId: 'fork-command', runId: first.id, note: 'follow up' });
    expect(laterFork.statusCode).toBe(202);
    expect(laterFork.json().run.prompt).toContain('answer to first question');
    expect(laterFork.json().run.prompt).not.toContain('answer to queued question');

    const rounded = store.createSession({ projectId: project.id, kind: 'native', backendId: 'codex' });
    const turnOne = store.acceptNativeRun(rounded.id, 'turn-1', { text: 'inspect spaces', attachmentIds: [], context: [] }, { mode: 'agent' });
    const turnTwo = store.acceptNativeRun(rounded.id, 'turn-2', { text: 'explain messages', attachmentIds: [], context: [] }, { mode: 'agent' });
    seedNativeRun(store, turnOne.id, ['queued'], { delivery: 'observed', timings: { dispatchAt: Date.parse('2026-01-01T00:00:01.483Z') } }, { state: 'completed' });
    seedNativeRun(store, turnTwo.id, ['queued'], { delivery: 'failed', timings: { dispatchAt: Date.parse('2026-01-01T00:01:02.777Z') } }, { state: 'failed' });
    store.journal.append(rounded.id, [
      { kind: 'user_message_chunk', nativeId: 'u1', at: '2026-01-01T00:00:05.000Z', payload: { type: 'user_message_chunk', nativeId: 'u1', createdAt: '2026-01-01T00:00:05.000Z', data: { content: { type: 'text', text: 'inspect spaces' } } } },
      { kind: 'agent_message_chunk', nativeId: 'a1', at: '2026-01-01T00:00:01.000Z', payload: { type: 'agent_message_chunk', nativeId: 'a1', createdAt: '2026-01-01T00:00:01.000Z', data: { content: { type: 'text', text: 'P0 P1 P2 proposal' } } } },
      { kind: 'user_message_chunk', nativeId: 'u2', at: '2026-01-01T00:01:05.000Z', payload: { type: 'user_message_chunk', nativeId: 'u2', createdAt: '2026-01-01T00:01:05.000Z', data: { content: { type: 'text', text: 'explain messages' } } } },
    ]);
    const roundedFork = await call('POST', `/api/sessions/${rounded.id}/fork`, { clientSessionId: 'rounded-fork', commandId: 'rounded-fork-command', runId: turnOne.id, note: 'follow up' });
    expect(roundedFork.statusCode).toBe(202);
    expect(roundedFork.json().run.prompt).toContain('P0 P1 P2 proposal');
    expect(roundedFork.json().run.prompt).not.toContain('explain messages');
  });

  it('rejects non-isolated fork while actively running, restores checkpoint in isolated fork, and enriches session references', async () => {
    const { projectDir, stateDir, store, nativeBackends, git, dispatch, call } = await boot();
    await dispatch.close();
    const project = store.createProject(projectDir, 'fork-and-ref');

    // 1) Non-isolated fork must reject an actively running conversation; isolated fork rolls back worktree on launch error.
    const active = store.createSession({ projectId: project.id, kind: 'native', title: 'Active task' });
    store.updateSession(active.id, { state: 'running' });
    const blocked = await call('POST', `/api/sessions/${active.id}/fork`, { clientSessionId: 'blocked-fork', commandId: 'blocked-cmd' });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ error: { code: 'SESSION_BUSY' } });

    // 2) Exact identity cutoff when two turns share identical prompt text.
    const dup = store.createSession({ projectId: project.id, kind: 'native', title: 'Repeated prompt' });
    const r1 = store.acceptNativeRun(dup.id, 'dup-1', { text: 'continue', attachmentIds: [], context: [] }, { mode: 'agent' });
    const r2 = store.acceptNativeRun(dup.id, 'dup-2', { text: 'continue', attachmentIds: [], context: [] }, { mode: 'agent' });
    seedNativeRun(store, r1.id, ['queued'], { delivery: 'observed', nativeMessageId: 'u-dup-1', nativeTurnId: 't-dup-1' }, { state: 'completed' });
    seedNativeRun(store, r2.id, ['queued'], { delivery: 'observed', nativeMessageId: 'u-dup-2', nativeTurnId: 't-dup-2' }, { state: 'completed' });
    store.journal.append(dup.id, [
      { kind: 'user_message_chunk', nativeId: 'u-dup-1', turnId: 't-dup-1', at: '2026-01-01T00:00:01.000Z', payload: { type: 'user_message_chunk', nativeId: 'u-dup-1', nativeTurnId: 't-dup-1', runId: r1.id, createdAt: '2026-01-01T00:00:01.000Z', data: { content: { type: 'text', text: 'continue' } } } },
      { kind: 'agent_message_chunk', nativeId: 'a-dup-1', turnId: 't-dup-1', at: '2026-01-01T00:00:02.000Z', payload: { type: 'agent_message_chunk', nativeId: 'a-dup-1', nativeTurnId: 't-dup-1', runId: r1.id, createdAt: '2026-01-01T00:00:02.000Z', data: { content: { type: 'text', text: 'FIRST-TURN-ONLY' } } } },
      { kind: 'user_message_chunk', nativeId: 'u-dup-2', turnId: 't-dup-2', at: '2026-01-01T00:00:03.000Z', payload: { type: 'user_message_chunk', nativeId: 'u-dup-2', nativeTurnId: 't-dup-2', runId: r2.id, createdAt: '2026-01-01T00:00:03.000Z', data: { content: { type: 'text', text: 'continue' } } } },
      { kind: 'agent_message_chunk', nativeId: 'a-dup-2', turnId: 't-dup-2', at: '2026-01-01T00:00:04.000Z', payload: { type: 'agent_message_chunk', nativeId: 'a-dup-2', nativeTurnId: 't-dup-2', runId: r2.id, createdAt: '2026-01-01T00:00:04.000Z', data: { content: { type: 'text', text: 'SECOND-TURN-EXCLUDED' } } } },
    ]);
    vi.spyOn(nativeBackends, 'indexableTranscript').mockResolvedValue([]);
    const midFork = await call('POST', `/api/sessions/${dup.id}/fork`, { clientSessionId: 'dup-mid-fork', commandId: 'dup-mid-cmd', runId: r1.id, note: 'Try approach B' });
    expect(midFork.statusCode).toBe(202);
    expect(midFork.json().run.prompt).toContain('FIRST-TURN-ONLY');
    expect(midFork.json().run.prompt).not.toContain('SECOND-TURN-EXCLUDED');
    expect(midFork.json().run.prompt).toContain('## Next step');
    expect(midFork.json().run.prompt).toContain('Try approach B');

    // 2b) Native fork without a note stays idle with cloned nativeSessionId and no auto-sent run.
    const nativeForkSpy = vi.spyOn(nativeBackends, 'forkNativeSession').mockResolvedValue({ nativeSessionId: 'native-fork-idle', inheritedBytes: 4096 });
    const nativeIdle = await call('POST', `/api/sessions/${dup.id}/fork`, { clientSessionId: 'native-idle-fork', commandId: 'native-idle-cmd', runId: r1.id });
    expect(nativeIdle.statusCode).toBe(202);
    expect(nativeIdle.json().run).toBeUndefined();
    expect(nativeIdle.json().session).toMatchObject({ id: 'native-idle-fork', state: 'idle', nativeSessionId: 'native-fork-idle', inheritedHistory: { nativeSessionId: 'native-fork-idle', bytes: 4096 } });
    expect(store.listRuns('native-idle-fork')).toHaveLength(0);
    // Sending a message on a natively forked session sends only the user's text (no deferred brief).
    const nativeMsg = await call('POST', '/api/sessions/native-idle-fork/native/send', { commandId: 'native-user-msg', text: 'Switch to approach B' });
    expect(nativeMsg.statusCode).toBe(202);
    expect(nativeMsg.json().prompt).toBe('Switch to approach B');
    // Late retry of the fork request still resolves idempotently after user turns exist.
    expect((await call('POST', `/api/sessions/${dup.id}/fork`, { clientSessionId: 'native-idle-fork', commandId: 'native-idle-cmd', runId: r1.id })).json()).toMatchObject({ session: { id: 'native-idle-fork' } });
    nativeForkSpy.mockRestore();

    // 3) Session reference skips fork/handoff brief boilerplate in excerpt and records compact tool summaries.
    const forkedSource = store.createSession({ projectId: project.id, kind: 'native', title: 'Forked thread' });
    const recipient = store.createSession({ projectId: project.id, kind: 'native', title: 'Reader' });
    store.journal.append(forkedSource.id, [
      { kind: 'user_message_chunk', nativeId: 'fu-1', turnId: 'ft-1', at: '2026-01-01T00:00:01.000Z', payload: { type: 'user_message_chunk', nativeId: 'fu-1', nativeTurnId: 'ft-1', createdAt: '2026-01-01T00:00:01.000Z', data: { content: { type: 'text', text: 'Below is the context of another conversation ("Old").\n\n## Next step\nRefactor auth token rotation' } } } },
      { kind: 'tool_call', nativeId: 'ftool-1', turnId: 'ft-1', at: '2026-01-01T00:00:02.000Z', payload: { type: 'tool_call', nativeId: 'ftool-1', nativeTurnId: 'ft-1', createdAt: '2026-01-01T00:00:02.000Z', data: { toolName: 'Edit', title: 'Edit src/auth.ts' } } },
      { kind: 'agent_message_chunk', nativeId: 'fa-1', turnId: 'ft-1', at: '2026-01-01T00:00:03.000Z', payload: { type: 'agent_message_chunk', nativeId: 'fa-1', nativeTurnId: 'ft-1', createdAt: '2026-01-01T00:00:03.000Z', data: { content: { type: 'text', text: 'Rotated tokens with sliding expiry.' } } } },
    ]);
    const refs = new SessionReferenceService(store, stateDir);
    const prepared = await refs.prepare(recipient.id, { text: 'check', attachmentIds: [], context: [], references: [{ kind: 'session', sessionId: forkedSource.id }] });
    expect(prepared[0]!.metadata.excerpt).toContain('Refactor auth token rotation');
    expect(prepared[0]!.metadata.excerpt).not.toContain('Below is the context of another conversation');
    const snapshot = JSON.parse(prepared[0]!.bytes!.toString('utf8'));
    expect(snapshot.messages[1].tools).toEqual(['Edit src/auth.ts']);
    expect(refs.markdown(snapshot)).toContain('Tools: Edit src/auth.ts');

    // 4) Isolated fork uses turn checkpoint when available.
    const checkpointSpy = vi.spyOn(git, 'checkpoints').mockResolvedValue([{ id: 'cp-1', sessionId: dup.id, runId: r1.id, createdAt: '2026-01-01T00:00:02.000Z', partial: false, excluded: [], files: 1 } as never]);
    const fromCpSpy = vi.spyOn(git, 'createWorktreeFromCheckpoint').mockResolvedValue(undefined);
    const wtSpy = vi.spyOn(git, 'createWorktree').mockResolvedValue({ path: projectDir, branch: 'fork-cp', head: '1234567890abcdef', locked: false, prunable: false, main: false } as never);
    const isolated = await call('POST', `/api/sessions/${dup.id}/fork`, { clientSessionId: 'iso-cp-fork', commandId: 'iso-cp-cmd', runId: r1.id, isolate: true });
    expect(isolated.statusCode).toBe(202);
    expect(fromCpSpy).toHaveBeenCalledWith(expect.objectContaining({ id: project.id }), expect.objectContaining({ checkpointId: 'cp-1' }));
    checkpointSpy.mockRestore();
    fromCpSpy.mockRestore();
    wtSpy.mockRestore();
  });
});

describe('automations', () => {
  it('applies both day constraints when a cron day field uses a wildcard step', () => {
    const next = nextCronTime(parseCron('0 9 */2 * 1'), new Date(Date.UTC(2026, 0, 5, 10)), 'UTC');
    // The 12th is a Monday but not an odd day; odd weekdays before the 19th are not Mondays.
    expect(next?.getTime()).toBe(Date.UTC(2026, 0, 19, 9));
  });

  it('reads cron in its own time zone, skips a time the clock jumps over and runs a repeated one once', () => {
    const zone = 'America/New_York';
    const at = (cron: string, after: string) => nextCronTime(parseCron(cron), new Date(after), zone)?.toISOString();
    expect(at('0 9 * * *', '2026-01-10T00:00:00Z')).toBe('2026-01-10T14:00:00.000Z');
    // 02:30 does not exist on 8 March 2026; the next run is the following day.
    expect(at('30 2 * * *', '2026-03-07T12:00:00Z')).toBe('2026-03-09T06:30:00.000Z');
    // 01:30 happens twice on 1 November 2026 and runs at the first.
    expect(at('30 1 * * *', '2026-10-31T12:00:00Z')).toBe('2026-11-01T05:30:00.000Z');
    expect(at('30 1 * * *', '2026-11-01T05:30:00Z')).toBe('2026-11-02T06:30:00.000Z');
  });

  it('coalesces concurrent runs and keeps the previous busy session when a new-session automation is edited', async () => {
    const { projectDir, orchestration, store, dispatch } = await boot();
    await dispatch.close();
    const project = store.createProject(projectDir, 'scheduled');
    const automation = orchestration.saveAutomation(undefined, { name: 'check', prompt: 'inspect', projectId: project.id });
    const [first, second] = await Promise.all([orchestration.fire(automation.id), orchestration.fire(automation.id)]);
    expect(first.result).toBe('started');
    expect(second.sessionId).toBe(first.sessionId);
    expect(store.listSessions()).toHaveLength(1);
    expect(orchestration.saveAutomation(automation.id, { name: 'renamed' }).lastSessionId).toBe(first.sessionId);
    expect((await orchestration.fire(automation.id)).result).toBe('skipped');
    expect(store.listSessions()).toHaveLength(1);
    expect(orchestration.runs(automation.id).map(run => run.result)).toEqual(['skipped', 'started']);
  });

  it('does not restore a stale lastSessionId when an automation changes project during a launch', async () => {
    const { projectDir, stateDir, store, orchestration, dispatch } = await boot();
    await dispatch.close();
    const first = store.createProject(projectDir, 'first');
    const second = store.createProject(stateDir, 'second');
    const automation = orchestration.saveAutomation(undefined, { name: 'check', prompt: 'inspect', projectId: first.id, delivery: 'same' });
    const internals = orchestration as unknown as { launchAutomation: (...args: unknown[]) => Promise<unknown> };
    const launch = internals.launchAutomation.bind(orchestration);
    let release!: () => void;
    let launched!: () => void;
    const ready = new Promise<void>(resolve => { launched = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(internals, 'launchAutomation').mockImplementationOnce(async (...args) => {
      const result = await launch(...args);
      launched();
      await gate;
      return result;
    });
    const firing = orchestration.fire(automation.id);
    await ready;
    orchestration.saveAutomation(automation.id, { projectId: second.id });
    release();
    await firing;
    expect(orchestration.automation(automation.id).lastSessionId).toBeUndefined();
    const next = await orchestration.fire(automation.id);
    expect(store.getSession(next.sessionId!).projectId).toBe(second.id);
  });

  // A timer that fires twice for one slot, or catches up on a slot missed while the server slept,
  // starts unattended agent runs nobody asked for.
  it('runs a due slot once, records a long-overdue one as missed under skip and catches up once under latest', async () => {
    const { projectDir, orchestration, call } = await boot();
    const project = (await call('POST', '/api/projects', { cwd: projectDir })).json() as { id: string };
    const trigger = { kind: 'cron', cron: '0 9 * * *', timeZone: 'Asia/Shanghai' };
    const create = async (catchUp: string) => (await call('POST', '/api/automations', { name: catchUp, prompt: 'check {{project}} on {{date}}', projectId: project.id, triggers: [trigger], catchUp })).json() as { id: string; nextRunAt: string };
    const started = async (id: string) => (await call('GET', '/api/sessions')).json().filter((item: { origin?: { automationId?: string } }) => item.origin?.automationId === id);

    const skipping = await create('skip');
    const due = new Date(Date.parse(skipping.nextRunAt) + 60_000);
    await orchestration.tick(due);
    await orchestration.tick(due);
    expect(await started(skipping.id)).toHaveLength(1);
    const fired = orchestration.automation(skipping.id);
    expect(fired.lastResult).toBe('started');
    expect(Date.parse(fired.nextRunAt!)).toBeGreaterThan(due.getTime());
    await orchestration.tick(new Date(Date.parse(fired.nextRunAt!) + 2 * 60 * 60_000));
    expect(orchestration.automation(skipping.id)).toMatchObject({ lastResult: 'missed' });
    expect(orchestration.runs(skipping.id)[0]).toMatchObject({ result: 'missed', reason: 'offline' });
    expect(await started(skipping.id)).toHaveLength(1);

    // Ten daily slots passed while the server was off; the latest (yesterday's) runs once.
    const catching = await create('latest');
    const back = new Date(Date.parse(catching.nextRunAt) + 10 * 24 * 60 * 60_000 + 60_000);
    await orchestration.tick(back);
    expect(await started(catching.id)).toHaveLength(1);
    const [caught] = orchestration.runs(catching.id);
    expect(caught).toMatchObject({ cause: 'catch-up', result: 'started' });
    expect(back.getTime() - Date.parse(caught!.scheduledFor!)).toBeLessThan(24 * 60 * 60_000);
  });

  it('sends a user follow-up once and never lets the request set who made it', async () => {
    const { projectDir, store, dispatch, orchestration, call } = await boot();
    await dispatch.close();
    const project = store.createProject(projectDir, 'later');
    const session = store.createSession({ projectId: project.id, kind: 'native' });
    const at = new Date(Date.now() + 60_000).toISOString();
    expect((await call('POST', '/api/automations', { prompt: 'ping', followUp: { sessionId: session.id, by: 'agent' }, triggers: [{ kind: 'once', at }] })).statusCode).toBe(400);
    const attachment = (await call('POST', `/api/projects/${project.id}/attachments`, { name: 'note.txt', mimeType: 'text/plain', dataBase64: Buffer.from('later').toString('base64') })).json() as { id: string };
    const created = (await call('POST', '/api/automations', { id: 'follow-up-client-id', prompt: 'ping', attachments: [{ id: attachment.id }], followUp: { sessionId: session.id }, triggers: [{ kind: 'once', at }] })).json() as { id: string; followUp: { by: string } };
    // A retry with the same id and content is the same follow-up; other content under the id is refused.
    expect((await call('POST', '/api/automations', { id: 'follow-up-client-id', prompt: 'ping', attachments: [{ id: attachment.id }], followUp: { sessionId: session.id }, triggers: [{ kind: 'once', at }] })).json()).toMatchObject({ id: created.id });
    expect((await call('POST', '/api/automations', { id: 'follow-up-client-id', prompt: 'other', followUp: { sessionId: session.id }, triggers: [{ kind: 'once', at }] })).statusCode).toBe(409);
    expect(created.followUp.by).toBe('user');
    // Waiting for its time, the follow-up still holds the attachment.
    expect(store.referencedAttachmentIds(new Date(Date.now() + 3_600_000).toISOString())).toContain(attachment.id);
    const due = new Date(Date.parse(at) + 1_000);
    await Promise.all([orchestration.tick(due), orchestration.tick(due)]);
    await orchestration.tick(new Date(due.getTime() + 60_000));
    const runs = store.listRuns(session.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ commandId: `follow-up-${created.id}`, prompt: 'ping', native: { input: { attachmentIds: [attachment.id] } } });
    expect(orchestration.automation(created.id)).toMatchObject({ enabled: false, lastResult: 'started' });
    expect((await call('DELETE', `/api/automations/${created.id}`)).statusCode).toBe(409);
    // A finished one-time task stays finished when a client re-encodes its time.
    const once = orchestration.saveAutomation(undefined, { name: 'once', prompt: 'x', projectId: project.id, triggers: [{ kind: 'once', at, timeZone: 'UTC' }] });
    await orchestration.tick(due);
    expect(orchestration.saveAutomation(once.id, { triggers: [{ kind: 'once', at: new Date(Date.now() - 7_200_000).toISOString(), timeZone: 'Asia/Shanghai' }] }).nextRunAt).toBeUndefined();
  });
});

describe('native startup workspace reservations', () => {
  it('serializes configuration changes while excluding project restores, and fences prewarm in both directions', async () => {
    const { store, projectDir, call, dispatch, nativeBackends } = await boot({ defaultBackendId: 'cursor' });
    const project = store.createProject(projectDir, 'startup fence');
    const session = store.createSession({ projectId: project.id, kind: 'native' });
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>(done => { resolve = done; });
      return { promise, resolve };
    };
    const entered = [deferred(), deferred()], gates = [deferred(), deferred()];
    const waitForEntry = (entry: Promise<void>, response: ReturnType<typeof call>) => Promise.race([
      entry,
      response.then(result => { throw new Error(`Request finished before reaching its gate: ${result.statusCode} ${result.body}`); }),
    ]);
    let count = 0;
    const configure = vi.spyOn(nativeBackends, 'configure').mockImplementation(async current => {
      const index = count++;
      entered[index]!.resolve();
      await gates[index]!.promise;
      return current;
    });
    try {
      const first = call('POST', `/api/sessions/${session.id}/native/configure`, { model: 'first' });
      await waitForEntry(entered[0]!.promise, first);
      const second = call('POST', `/api/sessions/${session.id}/native/configure`, { model: 'second' });
      expect(() => dispatch.reserveWorkspace([project.id])).toThrow(expect.objectContaining({ code: 'PROJECT_BUSY' }));
      gates[0]!.resolve();
      await waitForEntry(entered[1]!.promise, second);
      expect((await first).statusCode).toBe(200);
      expect(() => dispatch.reserveWorkspace([project.id])).toThrow(expect.objectContaining({ code: 'PROJECT_BUSY' }));
      gates[1]!.resolve();
      expect((await second).statusCode).toBe(200);
    } finally {
      for (const gate of gates) gate.resolve();
    }
    expect(configure).toHaveBeenCalledTimes(2);
    const release = dispatch.reserveWorkspace([project.id]);
    try {
      expect((await call('POST', `/api/sessions/${session.id}/native/configure`, { model: 'blocked' })).statusCode).toBe(409);
      expect((await call('POST', `/api/sessions/${session.id}/start`)).statusCode).toBe(409);
      expect((await call('POST', '/api/native/prewarm', { projectId: project.id })).json()).toEqual({ state: 'skipped', reason: 'workspace_busy' });
      expect(configure).toHaveBeenCalledTimes(2);
    } finally { release(); }
    const prewarmEntered = deferred(), prewarmGate = deferred();
    vi.spyOn(nativeBackends.registry.require('cursor') as { prewarm: NonNullable<import('./backends/types.js').NativeBackendDriver['prewarm']> }, 'prewarm').mockImplementation(async () => {
      prewarmEntered.resolve();
      await prewarmGate.promise;
      return { state: 'skipped', reason: 'test' };
    });
    // A claim reaches the driver even under memory pressure, when it can only renew.
    const prewarming = call('POST', '/api/native/prewarm', { projectId: project.id, claimId: 'reservation-test' });
    try {
      await waitForEntry(prewarmEntered.promise, prewarming);
      expect(() => dispatch.reserveWorkspace([project.id])).toThrow(expect.objectContaining({ code: 'PROJECT_BUSY' }));
    } finally {
      prewarmGate.resolve();
    }
    const prewarmed = await prewarming;
    expect(prewarmed.statusCode).toBe(200);
    expect(prewarmed.json()).toEqual({ state: 'skipped', reason: 'test' });
    dispatch.reserveWorkspace([project.id])();
  });
});

describe('service monitor', () => {
  it('stops only a process in its own tree, never itself or anything outside', async () => {
    const { call } = await boot();
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    const exited = new Promise(resolve => child.once('exit', (_code, signal) => resolve(signal)));
    cleanups.push(async () => { child.kill('SIGKILL'); });
    const snapshot = (await call('GET', '/api/system/monitor')).json();
    expect(snapshot.processes[0]).toMatchObject({ pid: process.pid, kind: 'server', canTerminate: false });
    const target = snapshot.processes.find((item: { pid: number }) => item.pid === child.pid);
    expect(target).toMatchObject({ kind: 'child' });
    expect(snapshot.requests.total).toBeGreaterThan(0);
    expect((await call('POST', `/api/system/processes/${process.pid}/terminate`)).statusCode).toBe(403);
    for (const pid of [process.ppid, 1]) expect((await call('POST', `/api/system/processes/${pid}/terminate`)).statusCode).toBe(404);
    expect((await call('POST', '/api/system/processes/-1/terminate')).statusCode).toBe(400);
    const url = `/api/system/processes/${child.pid}/terminate`;
    if (!target.canTerminate) {
      expect(target.instance).toBeUndefined();
      expect((await call('POST', url)).statusCode).toBe(403);
      return;
    }
    expect((await call('POST', url)).statusCode).toBe(409);
    expect((await call('POST', url, { instance: 'stale' })).statusCode).toBe(409);
    expect((await call('POST', url, { instance: target.instance })).json()).toEqual({ ok: true });
    expect(await exited).toBe('SIGTERM');
    expect((await call('GET', '/api/system/monitor')).json().requests.inFlight).toBe(1);
  });
});
