import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { registerOrchestrationRoutes } from '../routes/orchestration.js';
import { WorkflowEngine } from '../workflows/engine.js';
import { Store } from '../store.js';
import { OrchestrationService } from './service.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

describe('migrating templates, schedules and wake-ups', () => {
  it('turns the old settings keys into automations once, keeping wake-up ids', async () => {
    const store = new Store(':memory:');
    const project = store.createProject('/tmp', 'old');
    const session = store.createSession({ projectId: project.id, kind: 'native' });
    const stamp = '2026-01-01T00:00:00.000Z';
    store.setSetting('orchestration:templates', {
      used: { id: 'used', name: 'Nightly', prompt: 'check', backendId: 'claude', isolate: true, createdAt: stamp, updatedAt: stamp },
      loose: { id: 'loose', name: 'Loose', prompt: 'by hand', createdAt: stamp, updatedAt: stamp },
    });
    store.setSetting('orchestration:schedules', {
      plan: { id: 'plan', name: 'Plan', templateId: 'used', projectId: project.id, cron: '0 3 * * *', enabled: true, target: 'same', lastSessionId: session.id, createdAt: stamp, updatedAt: stamp },
    });
    const wakeup = (id: string, status: string, extra: object = {}) => ({ id, sessionId: session.id, dueAt: '2026-01-02T00:00:00.000Z', note: `note ${id}`, createdAt: stamp, status, ...extra });
    store.setSetting('orchestration:wakeups', {
      w1: wakeup('w1', 'pending'), w2: wakeup('w2', 'fired', { firedAt: '2026-01-02T00:00:01.000Z', runId: 'run-2' }),
      w3: wakeup('w3', 'failed', { firedAt: '2026-01-02T00:00:01.000Z', error: 'archived' }), w4: wakeup('w4', 'cancelled'),
    });
    const service = new OrchestrationService({ store, schedulerIntervalMs: 3_600_000, nativeBackends: { isModelChat: (id: string) => id === 'chat' } } as unknown as ConstructorParameters<typeof OrchestrationService>[0]);
    cleanup.push(async () => { await service.close(); store.close(); });

    const byId = Object.fromEntries(service.automations().map(item => [item.id, item]));
    expect(Object.keys(byId).sort()).toEqual(['loose', 'plan', 'w1', 'w2', 'w3', 'w4']);
    expect(byId.loose).toMatchObject({ triggers: [], delivery: 'new' });
    expect(byId.plan).toMatchObject({ prompt: 'check', backendId: 'claude', isolate: true, projectId: project.id, delivery: 'same', catchUp: 'latest', lastSessionId: session.id, triggers: [{ kind: 'cron', cron: '0 3 * * *' }] });
    expect(byId.w1).toMatchObject({ enabled: true, nextRunAt: '2026-01-02T00:00:00.000Z', followUp: { sessionId: session.id, by: 'agent' }, triggers: [{ kind: 'once', at: '2026-01-02T00:00:00.000Z' }] });
    expect(service.wakeups(session.id).map(item => [item.id, item.status])).toEqual([['w1', 'pending'], ['w2', 'fired'], ['w3', 'failed'], ['w4', 'cancelled']]);
    expect(service.wakeups(session.id).find(item => item.id === 'w2')).toMatchObject({ runId: 'run-2' });
    expect(service.runs('w3')).toEqual([expect.objectContaining({ result: 'failed', error: 'archived' })]);
    for (const key of ['templates', 'schedules', 'wakeups']) expect(store.getSetting(`orchestration:${key}`, null)).toBeNull();
  });

  it('allows rescheduling pending user follow-ups while keeping other follow-up edits read-only', async () => {
    const store = new Store(':memory:');
    const project = store.createProject('/tmp', 'proj');
    const session = store.createSession({ projectId: project.id, kind: 'native', backendId: 'claude' });
    const service = new OrchestrationService({ store, schedulerIntervalMs: 3_600_000, nativeBackends: { isModelChat: (id: string) => id === 'chat' } } as unknown as ConstructorParameters<typeof OrchestrationService>[0]);
    cleanup.push(async () => { await service.close(); store.close(); });

    const firstAt = new Date(Date.now() + 600_000).toISOString();
    const nextAt = new Date(Date.now() + 1_200_000).toISOString();
    const created = service.saveAutomation(undefined, {
      id: 'user-followup-1',
      prompt: 'ping later',
      followUp: { sessionId: session.id },
      triggers: [{ kind: 'once', at: firstAt }],
    });
    const updated = service.saveAutomation(created.id, { triggers: [{ kind: 'once', at: nextAt }] });
    expect(updated.nextRunAt).toBe(nextAt);
    expect(updated.triggers).toEqual([{ kind: 'once', at: nextAt }]);

    expect(() => service.saveAutomation(created.id, { prompt: 'changed', triggers: [{ kind: 'once', at: nextAt }] })).toThrow(/follow-up cannot be edited/i);
    const agentWakeup = service.scheduleWakeup(session.id, { dueAt: new Date(Date.now() + 600_000), note: 'agent note' });
    expect(() => service.saveAutomation(agentWakeup.id, { triggers: [{ kind: 'once', at: nextAt }] })).toThrow(/follow-up cannot be edited/i);
  });
});

it('pins a project workflow, replays one command and skips a trigger while its workflow is waiting', async () => {
  const store = new Store(':memory:');
  const project = store.createProject('/tmp', 'Sample');
  const service = new OrchestrationService({ store, workflows: () => engine, schedulerIntervalMs: 3_600_000 } as unknown as ConstructorParameters<typeof OrchestrationService>[0]);
  const engine = new WorkflowEngine(store, id => service.workflowVersionsInUse(id));
  cleanup.push(async () => { await service.close(); store.close(); });
  const plan = { name: 'Original', steps: [{ id: 'check', title: 'Check', prompt: 'Approve?' }] };
  const def = engine.save({ projectId: project.id, plan });
  const scheduledFor = new Date(Date.now() + 3_600_000);
  const workflow = { definitionId: def.id, version: def.version };
  const draft = { name: 'Daily', workflow, prompt: 'Check {{project}}', triggers: [{ kind: 'once', at: scheduledFor.toISOString() }] };
  expect(() => service.saveAutomation(undefined, { ...draft, projectId: store.createProject('/', 'Other').id })).toThrow(/in this project/);
  const item = service.saveAutomation(undefined, { ...draft, projectId: project.id });
  engine.save({ id: def.id, projectId: project.id, plan: { ...plan, name: 'Changed' } });
  expect(() => engine.remove(def.id)).toThrow(/automation/);
  const request = { ids: { commandId: 'first' } };
  const launch = await service.fire(item.id, request);
  expect(launch.result).toBe('started');
  expect(await service.fire(item.id, request)).toEqual(launch);
  expect(engine.list(project.id)).toHaveLength(1);
  expect(engine.get(launch.workflowRunId!)).toMatchObject({ version: 1, input: 'Check Sample', plan: { name: 'Original' } });
  engine.claim(launch.workflowRunId!);
  await service.tick(scheduledFor);
  expect(service.runs(item.id)).toContainEqual(expect.objectContaining({ result: 'skipped', reason: 'busy' }));
  expect(engine.list(project.id)).toHaveLength(1);
  engine.act(launch.workflowRunId!, { kind: 'cancel' });
  const next = new Date(scheduledFor.getTime() + 60_000);
  service.saveAutomation(item.id, { triggers: [{ kind: 'once', at: next.toISOString() }] });
  await service.tick(next);
  await service.tick(next);
  expect(engine.list(project.id)).toHaveLength(2);
  expect(service.runs(item.id)).toContainEqual(expect.objectContaining({
    cause: 'schedule', result: 'started', workflowRunId: service.automation(item.id).lastWorkflowRunId, workflowProjectId: project.id,
  }));
  service.deleteAutomation(item.id);
  engine.remove(def.id);
});

it('does not let a linked server start a local member through an automation', async () => {
  const store = new Store(':memory:');
  const project = store.createProject('/tmp', 'Sample');
  const workflows = new WorkflowEngine(store);
  const orchestration = new OrchestrationService({ store, workflows: () => workflows } as unknown as ConstructorParameters<typeof OrchestrationService>[0]);
  const app = Fastify();
  cleanup.push(async () => { await app.close(); await orchestration.close(); store.close(); });
  registerOrchestrationRoutes(app, { store, orchestration } as Parameters<typeof registerOrchestrationRoutes>[1]);
  const def = workflows.save({ projectId: project.id, plan: { name: 'Check', steps: [{ id: 'check', title: 'Check', agent: 'member/local', prompt: 'Check' }] } });
  const payload = { projectId: project.id, name: def.plan.name, prompt: 'Run', workflow: { definitionId: def.id, version: def.version } };
  const item = orchestration.saveAutomation(undefined, payload);
  const headers = { 'x-riffet-link': 'peer' };
  expect((await app.inject({ method: 'POST', url: '/api/automations', headers, payload })).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: `/api/automations/${item.id}/run`, headers })).statusCode).toBe(403);
  expect(workflows.list(project.id)).toEqual([]);
});
