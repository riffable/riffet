import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import type { AgentContext, AgentHost, AgentInteractionReceipt, AgentRunRef } from '@riffet/plugin-api/experimental/agent';
import { AntigravityBackend } from './backend.js';
import { writeJson } from './bridge.js';
import { AgySurfaceReader } from './composer.js';
import { required } from './lifecycle.js';
import type { AgyRecord, AgySnapshot } from './protocol.js';
import type { Hub } from './runtime.js';

export const hub = (backend: AntigravityBackend) => (backend as unknown as { hub: Hub }).hub;

export const conversationId = '11111111-1111-1111-1111-111111111111';
export const trajectoryId = '22222222-2222-2222-2222-222222222222';
export const otherId = '33333333-3333-3333-3333-333333333333';
export const directories: string[] = [];

export function user(executionId: string, stepIndex: number, text: string): AgyRecord {
  return {
    type: 'CORTEX_STEP_TYPE_USER_INPUT',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      executionId,
      createdAt: '2026-11-13T00:00:00Z',
      sourceTrajectoryStepInfo: { trajectoryId, stepIndex, cascadeId: conversationId },
    },
    userInput: { userResponse: text },
  };
}
export function snapshot(steps: AgyRecord[] = []): AgySnapshot {
  return { conversationId, trajectoryId, steps, executors: [], status: 'CASCADE_RUN_STATUS_IDLE' };
}

/** Narrow test host: only the external contract boundaries exercised below exist. */
export async function fixture() {
  const stateDir = await mkdtemp(join(tmpdir(), 'riffet-agy-backend-'));
  directories.push(stateDir);
  const root = join(stateDir, 'sessions', 'session'),
    geminiDir = join(root, 'native'),
    bridgeDir = join(root, 'workspace');
  const cwd = join(stateDir, 'project');
  await mkdir(cwd, { recursive: true });
  const session = {
    id: 'session',
    projectId: 'project',
    backendId: 'antigravity',
    nativeSessionId: conversationId,
    terminalId: 'terminal',
    configPending: false,
  };
  const context = { session, project: { id: 'project', cwd }, profile: { id: 'default', config: {} } } as unknown as AgentContext;
  const saved = new Map<string, AgentInteractionReceipt>(),
    pending: AgentRunRef[] = [];
  const inspect = vi.fn(async () => [12345]),
    emitEvent = vi.fn(),
    emit = vi.fn();
  const host = {
    error: (code: string, message: string) => Object.assign(new Error(message), { code }),
    view: { session: () => session, sessions: () => [session], terminal: () => ({ state: 'running' }) },
    terminals: {
      inspect,
      get: vi.fn(async () => ({ id: 'terminal', epoch: 1 })),
      screen: vi.fn(async () => '────────\n>\n────────'),
      interact: vi.fn(),
    },
    transcript: { wake: vi.fn() },
    emitEvent,
    emit,
    runs: { find: vi.fn(async () => pending) },
    commitDispatchFence: vi.fn(async () => {}),
    checkStopTarget: vi.fn(async () => {}),
    dialogs: { owns: () => false },
    interactionReceipts: {
      get: vi.fn(async (_id: string, requestId: string) => saved.get(requestId)),
      save: vi.fn(async (_id: string, requestId: string, receipt: AgentInteractionReceipt) => {
        saved.set(requestId, receipt);
        return receipt;
      }),
    },
  } as unknown as AgentHost;
  const runtime = {
    host,
    context,
    surface: new AgySurfaceReader(host.terminals, 'terminal'),
    launch: {
      root,
      geminiDir,
      bridgeDir,
      command: 'agy',
      args: [],
      marker: 'test-marker',
      nonce: 'test-nonce',
      terminalId: 'terminal',
      epoch: 1,
      startedAt: 1,
    },
    rpc: { snapshot: vi.fn(async () => runtime.snapshot), call: vi.fn(), stream: vi.fn(() => new Promise<void>(() => {})) },
    snapshot: snapshot(),
    status: { phase: 'idle', connection: { state: 'connected' } },
    models: [],
    stopped: false,
    stream: new AbortController(),
    streamId: conversationId,
    verifiedAt: Date.now(),
  } as any;
  const backend = new AntigravityBackend({ stateDir });
  vi.mocked(required).mockResolvedValue(runtime);
  const status = async (payload: AgyRecord) =>
    writeJson(join(root, 'bridge', 'status.json'), { nonce: runtime.launch.nonce, at: 10, payload });
  await status({ conversation_id: conversationId, agent_state: 'idle' });
  const hook = async (payload: AgyRecord) =>
    writeJson(join(root, 'bridge', `${conversationId}.json`), { nonce: runtime.launch.nonce, at: 10, payload });
  return { backend, runtime, host, context, session, root, geminiDir, bridgeDir, cwd, pending, saved, emitEvent, emit, status, hook };
}

export const realSetTimeout = globalThis.setTimeout;

export async function runFake<T>(task: Promise<T>, maxMs = 20_000): Promise<T> {
  let settled = false;
  void task.then(() => { settled = true; }, () => { settled = true; });
  let elapsed = 0;
  const wallDeadline = performance.now() + 10_000;
  while (!settled && performance.now() < wallDeadline) {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (settled) break;
    if (vi.getTimerCount() > 0 && elapsed < maxMs) {
      await vi.advanceTimersByTimeAsync(40);
      elapsed += 40;
    } else {
      await new Promise<void>(resolve => realSetTimeout(resolve, 5));
    }
  }
  return await task;
}
