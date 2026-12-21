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

function createHookRoutes(configDir: string, nativeSessionId: string, projectCwd = '/tmp/repo') {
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
    interactions: { announceToolUse: vi.fn(), confirmHookInteraction: vi.fn() },
    nativeSessionId,
    observer: undefined,
    project: { id: 'proj-1', name: 'repo', cwd: projectCwd },
    reads: { refreshTranscript },
    readyGate: {
      open: () => { opened = true; openGate(); },
      get opened() { return opened; },
    },
    sends: {},
    steerTools: new Set<string>(),
    steering: {},
    stops: { endJournalTurn: vi.fn(async () => undefined) },
    transcript: { setFile },
    watch: { screenDialogTask: undefined, refreshScreenState, questionAnnounced: vi.fn() },
    adoptClear: async () => undefined,
    disposed: () => false,
    nativeTurn: () => undefined,
    session: () => session,
    state: () => ({ process: 'starting', mainTurn: { phase: 'idle' } }),
    status: () => ({ phase: 'starting' }),
    dispatchSignal: vi.fn(() => ({ ended: undefined })),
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

describe('ClaudeHookRoutes PreToolUse AIF module context injection', () => {
  it('injects module context once per module on write tools in Riffet repos, skips Read, and resets on compact and SessionEnd', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'riffet-claude-aif-'));
    dirs.push(repo);
    const configDir = join(repo, '.claude');
    const modDir = join(repo, 'src', 'payments');
    mkdirSync(join(configDir, 'projects'), { recursive: true });
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    mkdirSync(modDir, { recursive: true });
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'riffet', private: true }));
    writeFileSync(join(repo, 'scripts', 'aif.ts'), 'export {};\n');

    writeFileSync(join(modDir, 'AGENTS.md'), [
      '---',
      'module: payments.core',
      'co-change:',
      '  - when: charge.ts#createCharge',
      '    with:',
      '      - src/audit/log.ts',
      '    reason: 扣款逻辑变更需同步审计日志',
      '---',
      '## 入口',
      '- `charge.ts#createCharge`：扣款入口。',
      '## 不变量',
      '- 扣款必须使用幂等键。',
    ].join('\n'));
    const chargeFile = join(modDir, 'charge.ts');
    const refundFile = join(modDir, 'refund.ts');
    writeFileSync(chargeFile, 'export function createCharge() {}\n');
    writeFileSync(refundFile, 'export function refund() {}\n');

    const nativeSessionId = '33333333-3333-4333-8333-333333333333';
    const { routes } = createHookRoutes(configDir, nativeSessionId, repo);

    // Read must NOT trigger module context injection.
    const readBeforeEdit = await routes.handleHook({
      hook_event_name: 'PreToolUse',
      session_id: nativeSessionId,
      cwd: repo,
      tool_name: 'Read',
      tool_use_id: 'tool-0',
      tool_input: { file_path: chargeFile },
    }, 'd-aif-0', new AbortController().signal);
    expect(readBeforeEdit).toEqual({});

    // First Edit in module injects PreToolUse additionalContext.
    const first = await routes.handleHook({
      hook_event_name: 'PreToolUse',
      session_id: nativeSessionId,
      cwd: repo,
      tool_name: 'Edit',
      tool_use_id: 'tool-1',
      tool_input: { file_path: chargeFile },
    }, 'd-aif-1', new AbortController().signal);

    expect(first).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('[AIF module: payments.core (src/payments/AGENTS.md)]'),
      },
    });
    const firstCtx = (first as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext;
    expect(firstCtx).toContain('扣款必须使用幂等键');
    expect(firstCtx).toContain('`src/audit/log.ts`');

    // Second Edit in the same module is deduplicated.
    const second = await routes.handleHook({
      hook_event_name: 'PreToolUse',
      session_id: nativeSessionId,
      cwd: repo,
      tool_name: 'Edit',
      tool_use_id: 'tool-2',
      tool_input: { file_path: refundFile },
    }, 'd-aif-2', new AbortController().signal);
    expect(second).toEqual({});

    // A subagent receives its own once-per-module injection on write tools, then deduplicates.
    const subagentFirst = await routes.handleHook({
      hook_event_name: 'PreToolUse',
      session_id: nativeSessionId,
      agent_id: 'sub-1',
      cwd: repo,
      tool_name: 'Edit',
      tool_use_id: 'tool-3',
      tool_input: { file_path: refundFile },
    }, 'd-aif-3', new AbortController().signal);
    expect(subagentFirst).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('[AIF module: payments.core'),
      },
    });

    // Compaction SessionStart resets dedup so the next write tool injects again.
    await routes.handleHook({
      hook_event_name: 'SessionStart',
      session_id: nativeSessionId,
      source: 'compact',
    }, 'd-aif-4', new AbortController().signal);

    const afterCompact = await routes.handleHook({
      hook_event_name: 'PreToolUse',
      session_id: nativeSessionId,
      cwd: repo,
      tool_name: 'Edit',
      tool_use_id: 'tool-4',
      tool_input: { file_path: 'src/payments/refund.ts' },
    }, 'd-aif-5', new AbortController().signal);
    expect(afterCompact).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('[AIF module: payments.core'),
      },
    });

    // SessionEnd also resets dedup.
    await routes.handleHook({
      hook_event_name: 'SessionEnd',
      session_id: nativeSessionId,
    }, 'd-aif-6', new AbortController().signal);

    const afterEnd = await routes.handleHook({
      hook_event_name: 'PreToolUse',
      session_id: nativeSessionId,
      cwd: repo,
      tool_name: 'Write',
      tool_use_id: 'tool-5',
      tool_input: { file_path: join(modDir, 'new-handler.ts') },
    }, 'd-aif-7', new AbortController().signal);
    expect(afterEnd).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('[AIF module: payments.core'),
      },
    });

    // Non-file tools (Bash) return empty reply.
    const bash = await routes.handleHook({
      hook_event_name: 'PreToolUse',
      session_id: nativeSessionId,
      cwd: repo,
      tool_name: 'Bash',
      tool_use_id: 'tool-6',
      tool_input: { command: 'ls' },
    }, 'd-aif-8', new AbortController().signal);
    expect(bash).toEqual({});
  });

  it('injects for any repository with module frontmatter, but stays silent without one', async () => {
    // A non-Riffet external repository with an AIF module doc is now supported (docs/guide/aif.md §3.8/§5.5).
    const repo = mkdtempSync(join(tmpdir(), 'other-claude-aif-'));
    dirs.push(repo);
    const configDir = join(repo, '.claude');
    const modDir = join(repo, 'src', 'payments');
    mkdirSync(join(configDir, 'projects'), { recursive: true });
    mkdirSync(modDir, { recursive: true });
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'other-project' }));
    writeFileSync(join(modDir, 'AGENTS.md'), [
      '---',
      'module: payments.core',
      '---',
      '## 不变量',
      '- External repo rule applies.',
    ].join('\n'));
    const chargeFile = join(modDir, 'charge.ts');
    writeFileSync(chargeFile, 'export function createCharge() {}\n');

    const nativeSessionId = '44444444-4444-4444-8444-444444444444';
    const { routes } = createHookRoutes(configDir, nativeSessionId, repo);

    const reply = await routes.handleHook({
      hook_event_name: 'PreToolUse',
      session_id: nativeSessionId,
      cwd: repo,
      tool_name: 'Edit',
      tool_use_id: 'tool-ext-1',
      tool_input: { file_path: chargeFile },
    }, 'd-aif-ext-1', new AbortController().signal);
    expect(reply).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('[AIF module: payments.core (src/payments/AGENTS.md)]'),
      },
    });

    // A different external repository with no module: frontmatter stays 100% untouched.
    const plainRepo = mkdtempSync(join(tmpdir(), 'plain-claude-aif-'));
    dirs.push(plainRepo);
    const plainConfig = join(plainRepo, '.claude');
    mkdirSync(join(plainConfig, 'projects'), { recursive: true });
    mkdirSync(join(plainRepo, 'src'), { recursive: true });
    writeFileSync(join(plainRepo, 'AGENTS.md'), '# Notes\n');
    const plainFile = join(plainRepo, 'src', 'thing.ts');
    writeFileSync(plainFile, 'export const x = 1;\n');
    const plainRoutes = createHookRoutes(plainConfig, '55555555-5555-5555-8555-555555555555', plainRepo).routes;
    const plainReply = await plainRoutes.handleHook({
      hook_event_name: 'PreToolUse',
      session_id: '55555555-5555-5555-8555-555555555555',
      cwd: plainRepo,
      tool_name: 'Edit',
      tool_use_id: 'tool-plain-1',
      tool_input: { file_path: plainFile },
    }, 'd-aif-plain-1', new AbortController().signal);
    expect(plainReply).toEqual({});
  });
});
