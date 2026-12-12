import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeHookRoutes, type ClaudeHookRoutesDeps } from './hook-routes.js';
import { ClaudeBackendAdapter } from './index.js';
import { readTaskOutputTail, taskOutputPath } from './activity.js';

const dirs: string[] = [];
const originalTmpdir = process.env.TMPDIR;

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (originalTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = originalTmpdir;
});

function createHookRoutes(configDir: string, nativeSessionId: string) {
  const setFile = vi.fn();
  const openGate = vi.fn();
  const refreshTranscript = vi.fn(async () => undefined);
  const refreshScreenState = vi.fn(async () => undefined);
  let opened = false;
  const session = { id: 'wb-1', projectId: 'proj-1', kind: 'native' as const, state: 'starting' as const, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
  const deps = {
    binding: {
      profile: { id: 'local', backendId: 'claude', name: 'Claude', isDefault: true, config: { configDir } },
      adoptApproval: () => 'auto',
      refreshTerminalStatus: vi.fn(),
    },
    changes: undefined,
    host: {},
    interactions: {},
    nativeSessionId,
    observer: undefined,
    project: { id: 'proj-1', name: 'repo', cwd: '/tmp/repo' },
    reads: { refreshTranscript },
    readyGate: {
      open: () => { opened = true; openGate(); },
      get opened() { return opened; },
    },
    sends: {},
    steerTools: new Set<string>(),
    steering: {},
    stops: {},
    transcript: { setFile },
    watch: { screenDialogTask: undefined, refreshScreenState },
    adoptClear: async () => undefined,
    disposed: () => false,
    nativeTurn: () => undefined,
    session: () => session,
    state: () => ({ process: 'starting', mainTurn: { phase: 'idle' } }),
    status: () => ({ phase: 'starting' }),
    dispatchSignal: vi.fn(),
    emit: vi.fn(),
    finishSteering: vi.fn(),
    markTurnOutput: vi.fn(),
    adoptPublishedTurn: vi.fn(),
    noteActivity: vi.fn(),
    noteObservedModel: vi.fn(),
    setSession: vi.fn(),
    setStatus: vi.fn(),
    steerTarget: () => undefined,
  } as unknown as ClaudeHookRoutesDeps;
  return { routes: new ClaudeHookRoutes(deps), setFile, openGate, refreshTranscript, refreshScreenState };
}

describe('Claude hook routes and path canonicalization', () => {
  it('accepts SessionStart when configDir and transcript_path differ only by a symlinked home', async () => {
    const base = mkdtempSync(join(tmpdir(), 'riffet-claude-hook-'));
    dirs.push(base);
    const physicalHome = join(base, 'data00', 'home', 'alice');
    const logicalHome = join(base, 'home', 'alice');
    mkdirSync(join(physicalHome, '.claude', 'projects'), { recursive: true });
    mkdirSync(join(base, 'home'), { recursive: true });
    symlinkSync(physicalHome, logicalHome);

    const nativeSessionId = '11111111-1111-4111-8111-111111111111';
    const { routes, setFile, openGate } = createHookRoutes(join(logicalHome, '.claude'), nativeSessionId);
    // File does not exist yet on disk, and Claude reports the physical path.
    const reported = join(realpathSync(physicalHome), '.claude', 'projects', '-repo', `${nativeSessionId}.jsonl`);

    await routes.handleHook({
      hook_event_name: 'SessionStart',
      session_id: nativeSessionId,
      transcript_path: reported,
    }, 'd-1', new AbortController().signal);

    expect(setFile).toHaveBeenCalledWith(reported);
    expect(openGate).toHaveBeenCalledTimes(1);
  });

  it('rejects SessionStart when transcript_path escapes configDir/projects via symlink', async () => {
    const base = mkdtempSync(join(tmpdir(), 'riffet-claude-hook-escape-'));
    dirs.push(base);
    const configDir = join(base, '.claude');
    const slugDir = join(configDir, 'projects', '-repo');
    mkdirSync(slugDir, { recursive: true });
    const outside = join(base, 'outside-secret.jsonl');
    writeFileSync(outside, 'secret\n');

    const nativeSessionId = '22222222-2222-4222-8222-222222222222';
    const link = join(slugDir, `${nativeSessionId}.jsonl`);
    symlinkSync(outside, link);

    const { routes, setFile, openGate } = createHookRoutes(configDir, nativeSessionId);
    await routes.handleHook({
      hook_event_name: 'SessionStart',
      session_id: nativeSessionId,
      transcript_path: link,
    }, 'd-2', new AbortController().signal);

    expect(setFile).not.toHaveBeenCalled();
    expect(openGate).not.toHaveBeenCalled();
  });

  it('canonicalizes continuationKey across symlinked configDir spellings', () => {
    const base = mkdtempSync(join(tmpdir(), 'riffet-claude-cont-'));
    dirs.push(base);
    const physical = join(base, 'physical', '.claude');
    const linkRoot = join(base, 'logical');
    mkdirSync(physical, { recursive: true });
    symlinkSync(join(base, 'physical'), linkRoot);

    const adapter = new ClaudeBackendAdapter();
    const logicalKey = adapter.continuationKey({ id: 'a', backendId: 'claude', name: 'A', isDefault: true, config: { configDir: join(linkRoot, '.claude') } });
    const physicalKey = adapter.continuationKey({ id: 'b', backendId: 'claude', name: 'B', isDefault: false, config: { configDir: physical } });
    expect(logicalKey).toBe(physicalKey);
    expect(logicalKey).toBe(realpathSync(physical));
  });

  it('reads task output tails under a symlinked TMPDIR while still rejecting escapes', async () => {
    const base = mkdtempSync(join(tmpdir(), 'riffet-claude-tmp-'));
    dirs.push(base);
    const physicalTmp = join(base, 'data00-tmp');
    const logicalTmp = join(base, 'tmp-link');
    mkdirSync(physicalTmp, { recursive: true });
    symlinkSync(physicalTmp, logicalTmp);
    process.env.TMPDIR = logicalTmp;

    const tasksDir = join(physicalTmp, 'claude-1000', '-repo', 'sess', 'tasks');
    mkdirSync(tasksDir, { recursive: true });
    const outputFile = join(tasksDir, 'task-1.output');
    writeFileSync(outputFile, 'line 1\nline 2\n');

    const logicalFile = join(logicalTmp, 'claude-1000', '-repo', 'sess', 'tasks', 'task-1.output');
    expect(taskOutputPath(logicalFile)).toBe(logicalFile);
    await expect(readTaskOutputTail(logicalFile)).resolves.toBe('line 1\nline 2\n');

    // A symlink inside tasks/ pointing outside the task directory must still be blocked.
    const outside = join(base, 'secret.txt');
    writeFileSync(outside, 'secret');
    const escaped = join(tasksDir, 'escape.output');
    symlinkSync(outside, escaped);
    await expect(readTaskOutputTail(join(logicalTmp, 'claude-1000', '-repo', 'sess', 'tasks', 'escape.output'))).resolves.toBeUndefined();
  });
});
