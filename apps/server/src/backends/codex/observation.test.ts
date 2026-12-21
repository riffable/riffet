import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModuleContextInjector } from '../shared/module-context.js';
import {
  POST_TOOL_USE_MATCHER,
  PRE_TOOL_USE_MATCHER,
  CodexObservation,
  bashWriteTarget,
  buildHookLaunchArgs,
  codexPreToolTarget,
  firstPatchFile,
} from './observation.js';

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Codex PreToolUse target extraction', () => {
  it('reads the first file from an apply_patch patch', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: src/core/a.ts',
      '@@',
      '-old',
      '+new',
      '*** Add File: src/core/b.ts',
      '+export const b = 1;',
      '*** End Patch',
    ].join('\n');
    expect(firstPatchFile(patch)).toBe('src/core/a.ts');
    expect(firstPatchFile(undefined)).toBeUndefined();
    expect(firstPatchFile('no headers')).toBeUndefined();
  });

  it('names Bash stdout redirect and tee destinations but not reads or stderr-only redirects', () => {
    expect(bashWriteTarget("printf 'x' > src/a.ts")).toBe('src/a.ts');
    expect(bashWriteTarget('echo x >> logs/run.log')).toBe('logs/run.log');
    expect(bashWriteTarget('cmd 1>out.txt')).toBe('out.txt');
    expect(bashWriteTarget('cmd &> both.txt')).toBe('both.txt');
    expect(bashWriteTarget('cmd 2> err.log')).toBeUndefined();
    expect(bashWriteTarget('cmd 2>&1')).toBeUndefined();
    expect(bashWriteTarget('ls -la')).toBeUndefined();
    expect(bashWriteTarget('cat src/a.ts')).toBeUndefined();
    expect(bashWriteTarget('make | tee build.log')).toBe('build.log');
    expect(bashWriteTarget('echo x > /dev/null')).toBeUndefined();
  });

  it('strips quotes from redirect targets and ignores operators inside quoted arguments', () => {
    expect(bashWriteTarget('echo x > "mod/a.ts"')).toBe('mod/a.ts');
    expect(bashWriteTarget("echo x > 'mod/a.ts'")).toBe('mod/a.ts');
    expect(bashWriteTarget('echo x>"mod/a.ts"')).toBe('mod/a.ts');
    expect(bashWriteTarget('echo x > "mod/a with spaces.ts"')).toBe('mod/a with spaces.ts');
    // The `>` and path live inside one quoted rg argument: read-only.
    expect(bashWriteTarget('rg "a > mod/a.ts"')).toBeUndefined();
    expect(bashWriteTarget("rg 'a > mod/a.ts'")).toBeUndefined();
    // A quoted operator is ignored, but the real redirect after the quote still wins.
    expect(bashWriteTarget('echo "a > b" > real.txt')).toBe('real.txt');
    // A quoted tee argument is not a tee invocation.
    expect(bashWriteTarget('echo "tee mod/a.ts"')).toBeUndefined();
  });

  it('supports combined-append &>> and tee --append / -a', () => {
    expect(bashWriteTarget('cmd &>> both.log')).toBe('both.log');
    expect(bashWriteTarget('cmd 2>> err.log')).toBeUndefined();
    expect(bashWriteTarget('make | tee --append build.log')).toBe('build.log');
    expect(bashWriteTarget('make | tee -a build.log')).toBe('build.log');
    expect(bashWriteTarget('make | tee --append "mod/a.ts"')).toBe('mod/a.ts');
  });

  it('keeps the PostToolUse matcher Bash-only while PreToolUse also matches apply_patch', () => {
    expect(PRE_TOOL_USE_MATCHER).toBe('^(Bash|apply_patch)$');
    expect(POST_TOOL_USE_MATCHER).toBe('^Bash$');
    const args = buildHookLaunchArgs('/bin/hook-cli');
    const pre = args.find(arg => arg.startsWith('hooks.PreToolUse='));
    const post = args.find(arg => arg.startsWith('hooks.PostToolUse='));
    expect(pre).toContain('matcher="^(Bash|apply_patch)$"');
    expect(post).toContain('matcher="^Bash$"');
    expect(post).not.toContain('apply_patch');
  });

  it('picks structured edit-tool paths across Codex flavors', () => {
    expect(codexPreToolTarget({ tool_name: 'Write', tool_input: { file_path: 'a/b.ts' } })).toBe('a/b.ts');
    expect(codexPreToolTarget({ tool_name: 'Edit', tool_input: { file_path: 'a/c.ts' } })).toBe('a/c.ts');
    expect(codexPreToolTarget({ tool_name: 'apply_patch', tool_input: { patch: '*** Begin Patch\n*** Add File: x.ts\n+1\n*** End Patch' } })).toBe('x.ts');
    expect(codexPreToolTarget({ tool_name: 'Bash', tool_input: { command: 'cp a b > out.txt' } })).toBe('out.txt');
    expect(codexPreToolTarget({ tool_name: 'Bash', tool_input: { command: 'git status' } })).toBeUndefined();
    expect(codexPreToolTarget({ tool_name: 'Read', tool_input: { file_path: 'a.ts' } })).toBeUndefined();
  });
});

describe('CodexObservation module context injection', () => {
  function setupRepo(): { repo: string; stateDir: string; observation: CodexObservation } {
    const repo = tempDir('riffet-codex-ctx-repo-');
    const stateDir = tempDir('riffet-codex-ctx-state-');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'mod'), { recursive: true });
    writeFileSync(join(repo, 'mod', 'AGENTS.md'), [
      '---',
      'module: acme.mod',
      '---',
      '## 不变量',
      '- Codex-only invariant marker.',
    ].join('\n'));
    writeFileSync(join(repo, 'mod', 'a.ts'), 'export const a = 1;\n');
    const observation = new CodexObservation(stateDir, { moduleContext: new ModuleContextInjector({ env: () => ({}) }) });
    observation.attach('sess-codex', () => 'thread-1');
    return { repo, stateDir, observation };
  }

  async function preToolUse(observation: CodexObservation, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return (observation as unknown as { onHook(p: Record<string, unknown>): Promise<Record<string, unknown>> }).onHook({
      tool_use_id: 'call-1',
      session_id: 'thread-1',
      hook_event_name: 'PreToolUse',
      ...payload,
    });
  }

  it('returns Codex additionalContext for a Bash redirect into a module', async () => {
    const { repo, observation } = setupRepo();
    const reply = await preToolUse(observation, {
      tool_name: 'Bash',
      cwd: repo,
      tool_input: { command: 'printf "export const a = 2" > mod/a.ts' },
    });
    expect(reply.hookSpecificOutput).toMatchObject({ hookEventName: 'PreToolUse' });
    const output = (reply.hookSpecificOutput as { additionalContext?: string }).additionalContext ?? '';
    expect(output).toContain('[AIF module: acme.mod (mod/AGENTS.md)]');
    expect(output).toContain('Codex-only invariant marker.');
  });

  it('returns context for apply_patch and deduplicates per session module', async () => {
    const { repo, observation } = setupRepo();
    const patch = '*** Begin Patch\n*** Update File: mod/a.ts\n@@\n-export const a = 1;\n+export const a = 2;\n*** End Patch';
    const first = await preToolUse(observation, {
      tool_use_id: 'call-patch-1',
      tool_name: 'apply_patch',
      cwd: repo,
      tool_input: { patch },
    });
    expect((first.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext).toContain('acme.mod');

    // Same session + module is injected once; the second apply_patch call gets no context.
    const second = await preToolUse(observation, {
      tool_use_id: 'call-patch-2',
      tool_name: 'apply_patch',
      cwd: repo,
      tool_input: { patch },
    });
    expect(second).toEqual({});
  });

  it('stays silent for read-only Bash and unknown threads', async () => {
    const { repo, observation } = setupRepo();
    const readOnly = await preToolUse(observation, {
      tool_name: 'Bash',
      cwd: repo,
      tool_input: { command: 'cat mod/a.ts' },
    });
    expect(readOnly).toEqual({});

    const unknownThread = await (observation as unknown as { onHook(p: Record<string, unknown>): Promise<Record<string, unknown>> }).onHook({
      tool_use_id: 'call-x',
      session_id: 'other-thread',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd: repo,
      tool_input: { command: 'echo x > mod/a.ts' },
    });
    expect(unknownThread).toEqual({});
  });

  it('resets module dedup on detach and clears module state on close', async () => {
    const stateDir = tempDir('riffet-codex-lifecycle-state-');
    const moduleContext = new ModuleContextInjector({ env: () => ({}) });
    const resetSpy = vi.spyOn(moduleContext, 'resetSession');
    const clearSpy = vi.spyOn(moduleContext, 'clear');
    const observation = new CodexObservation(stateDir, { moduleContext });
    const detach = observation.attach('sess-life', () => 'thread-life');

    detach();
    expect(resetSpy).toHaveBeenCalledWith('sess-life');
    // A second detach is a no-op and must not reset twice.
    detach();
    expect(resetSpy).toHaveBeenCalledTimes(1);

    await observation.close();
    expect(clearSpy).toHaveBeenCalledOnce();
  });
});
