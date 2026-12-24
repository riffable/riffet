import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NativeHookServer, runProcess } from '@riffet/plugin-api/kit';
import { agySessionPaths } from './config.js';
import { AgySteerHookServer, isAgyHookProcess } from './steer-hooks.js';
import { prepareBridge, readJson, writeJson } from './bridge.js';
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});
async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'riffet-agy-bridge-'));
  roots.push(base);
  const paths = agySessionPaths(await realpath(base), 'session');
  await writeJson(paths.settingsPath, { statusLine: { type: 'command', command: "printf 'original\\n'; cat", padding: 1 } });
  await mkdir(paths.bridgeDir, { recursive: true });
  const nonce = 'a'.repeat(48);
  await prepareBridge(paths, nonce);
  return { paths, nonce, script: join(paths.root, 'bridge', 'capture.cjs') };
}
describe('Antigravity observation bridge', () => {
  it('bounds JSON reads and refuses linked files and ancestors', async () => {
    const base = await mkdtemp(join(tmpdir(), 'riffet-agy-json-'));
    roots.push(base);
    const file = join(base, 'safe.json');
    await writeJson(file, { private: true });
    expect(await readJson(file)).toEqual({ private: true });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const link = join(base, 'linked.json');
    await symlink(file, link);
    expect(await readJson(link)).toBeUndefined();
    await expect(writeJson(link, {})).rejects.toThrow('regular');
    const directory = join(base, 'external');
    await mkdir(directory);
    await writeFile(join(directory, 'data.json'), '{}');
    await symlink(directory, join(base, 'linked-dir'));
    expect(await readJson(join(base, 'linked-dir', 'data.json'))).toBeUndefined();
    await expect(writeJson(join(base, 'linked-dir', 'data.json'), {})).rejects.toThrow('linked');
    const huge = join(base, 'huge.json');
    await writeFile(huge, '{}');
    await truncate(huge, 4 * 1024 * 1024 + 1);
    expect(await readJson(huge)).toBeUndefined();
    expect((await readdir(base)).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });
  it('records only bound status and identity while forwarding original stdout', async () => {
    const f = await fixture();
    const payload = {
      conversation_id: '11111111-1111-1111-1111-111111111111',
      agent_state: 'idle',
      version: '1.5.18',
      pending_input_count: 2,
      task_count: 1,
      cycle_mode: 'plan',
      token_count: 42,
      model: { id: 'model', effort: 'medium', secret: 'hidden' },
      subagents: [{ name: 'child', state: 'running', status: 'working', role: 'private-child-prompt' }],
      prompt: 'private-parent-prompt',
      apiKey: 'secret',
    };
    const raw = JSON.stringify(payload);
    const result = await runProcess(process.execPath, [f.script, 'status'], {
      cwd: f.paths.bridgeDir,
      input: Buffer.from(raw),
      timeoutMs: 6000,
      maxOutputBytes: 8192,
    });
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(`original\n${raw}`);
    const saved = await readJson(join(f.paths.root, 'bridge', 'status.json'));
    expect(saved?.nonce).toBe(f.nonce);
    expect(saved?.payload).toMatchObject({
      version: '1.5.18',
      pending_input_count: 2,
      task_count: 1,
      token_count: 42,
      cycle_mode: 'plan',
      subagents: [{ name: 'child', state: 'running', status: 'working' }],
    });
    expect(JSON.stringify(saved)).not.toContain('private-parent-prompt');
    expect(JSON.stringify(saved)).not.toContain('private-child-prompt');
    expect(JSON.stringify(saved)).not.toContain('secret');
    const id = payload.conversation_id;
    const hook = await runProcess(process.execPath, [f.script, 'hook'], {
      cwd: f.paths.bridgeDir,
      input: Buffer.from(
        JSON.stringify({
          conversationId: id,
          cwd: f.paths.bridgeDir,
          workspacePaths: [f.paths.bridgeDir],
          lastUserInput: 'private prompt',
        }),
      ),
      timeoutMs: 6000,
    });
    expect(hook.stdout).toBe('{}');
    expect((await readJson(join(f.paths.root, 'bridge', `${id}.json`)))?.payload).not.toHaveProperty('lastUserInput');
    await prepareBridge(f.paths, f.nonce);
    expect((await readJson(join(f.paths.root, 'bridge', 'statusline.json')))?.original.command).toBe("printf 'original\\n'; cat");
  });
  it('delivers only root invocation hooks and lets a running shim reconnect after a host restart', async () => {
    const f = await fixture();
    const id = '11111111-1111-1111-1111-111111111111';
    const servers: AgySteerHookServer[] = [];
    const invoke = async (extra = {}) => {
      const result = await runProcess(process.execPath, [f.script, 'hook'], {
        cwd: f.paths.bridgeDir,
        input: Buffer.from(JSON.stringify({ conversationId: id, hookEventName: 'PostInvocation', initialNumSteps: 1, ...extra })),
        timeoutMs: 6000,
      });
      return JSON.parse(result.stdout);
    };
    const endpointPath = join(f.paths.root, 'launches', 'current', 'steer-hook.json');
    // A server upgrade keeps the old CLI alive; its observation-only script was written by the old plugin.
    await writeFile(f.script, `const nonce=${JSON.stringify(f.nonce)},endpointPath=${JSON.stringify(endpointPath)};process.stdout.write('{}')`);
    try {
      for (const text of ['first', 'after restart']) {
        let calls = 0;
        const server = new AgySteerHookServer(async (session, nonce, hook) => {
          expect(session).toBe('session');
          expect(nonce).toBe(f.nonce);
          expect(hook).not.toHaveProperty('lastUserInput');
          if (!await isAgyHookProcess(hook.hookPid, process.pid)) return;
          calls++;
          return { injectSteps: [{ userMessage: text }], terminationBehavior: 'force_continue' };
        });
        servers.push(server);
        await server.bind({ ...f.paths, nonce: f.nonce }, 'session');
        expect(await invoke({ parentConversationId: id })).toEqual({});
        expect(await invoke({ hookEventName: 'Stop' })).toEqual({});
        expect(await invoke({ lastUserInput: 'private prompt' })).toEqual({
          injectSteps: [{ userMessage: text }], terminationBehavior: 'force_continue',
        });
        expect(calls).toBe(1);
        server.unbind('session', f.nonce);
        expect(await invoke()).toEqual({});
        await server.close();
        expect(await readJson(endpointPath)).toBeUndefined();
      }
      // After an unclean shutdown the descriptor can outlive the server that signed its replies.
      const stale = new NativeHookServer(async () => ({
        body: JSON.stringify({ injectSteps: [{ userMessage: 'stale reply' }] }),
        mac: '0'.repeat(64),
      }));
      try {
        await writeJson(endpointPath, { ...await stale.start(), sessionId: 'session', nonce: f.nonce, replyKey: 'local-test' });
        expect(await invoke()).toEqual({});
      } finally { await stale.close(); }
    } finally {
      await Promise.all(servers.map(server => server.close()));
    }
  });
  it('records status before killing a stalled original command within the native deadline', async () => {
    const f = await fixture();
    const settings = await readJson(f.paths.settingsPath);
    await writeJson(f.paths.settingsPath, { ...settings, statusLine: { command: 'sleep 20' } });
    await prepareBridge(f.paths, f.nonce);
    const start = Date.now();
    const result = await runProcess(process.execPath, [f.script, 'status'], {
      cwd: f.paths.bridgeDir,
      input: Buffer.from('{"agent_state":"idle"}'),
      timeoutMs: 6000,
    });
    expect(result.code).toBe(0);
    expect(Date.now() - start).toBeLessThan(5500);
    expect((await readJson(join(f.paths.root, 'bridge', 'status.json')))?.payload.agent_state).toBe('idle');
  });
  it('enforces standing PreToolUse guardrails and always returns explicit decision JSON', async () => {
    const f = await fixture();
    const protectedFile = join(f.paths.bridgeDir, 'AGENTS.md');
    const hiddenDir = join(f.paths.bridgeDir, 'other-project');
    await mkdir(hiddenDir);
    await writeFile(join(hiddenDir, 'note.md'), 'PRIVATE_OTHER_PROJECT');
    const readAlias = join(f.paths.bridgeDir, 'alias.md');
    await symlink(join(hiddenDir, 'note.md'), readAlias);
    await prepareBridge(f.paths, f.nonce, {
      memberDir: f.paths.bridgeDir,
      cwd: f.paths.bridgeDir,
      protectedFiles: [protectedFile],
      hiddenPaths: [hiddenDir],
      isBackgroundRun: true,
    });
    const hooks = await readJson(join(f.paths.bridgeDir, '.agents', 'plugins', 'riffet-antigravity', 'hooks.json'));
    expect(hooks?.['riffet-antigravity']?.PreToolUse?.[0]).toMatchObject({ matcher: '*' });

    const denyProtected = await runProcess(process.execPath, [f.script, 'pretool'], {
      cwd: f.paths.bridgeDir,
      input: Buffer.from(JSON.stringify({ tool_name: 'write_to_file', tool_input: { TargetFile: protectedFile } })),
      timeoutMs: 6000,
    });
    expect(JSON.parse(denyProtected.stdout)).toMatchObject({ decision: 'deny' });

    const denyShell = await runProcess(process.execPath, [f.script, 'pretool'], {
      cwd: f.paths.bridgeDir,
      input: Buffer.from(JSON.stringify({ tool_name: 'run_command', tool_input: { CommandLine: 'ls' } })),
      timeoutMs: 6000,
    });
    expect(JSON.parse(denyShell.stdout)).toMatchObject({ decision: 'deny' });

    const allowRead = await runProcess(process.execPath, [f.script, 'pretool'], {
      cwd: f.paths.bridgeDir,
      input: Buffer.from(JSON.stringify({ tool_name: 'view_file', tool_input: { AbsolutePath: protectedFile } })),
      timeoutMs: 6000,
    });
    expect(JSON.parse(allowRead.stdout)).toEqual({ decision: 'allow' });
    const denyPrivateRead = await runProcess(process.execPath, [f.script, 'pretool'], {
      cwd: f.paths.bridgeDir,
      input: Buffer.from(JSON.stringify({ tool_name: 'view_file', tool_input: { AbsolutePath: readAlias } })),
      timeoutMs: 6000,
    });
    expect(JSON.parse(denyPrivateRead.stdout)).toMatchObject({ decision: 'deny' });

    // Malformed stdin must still emit {"decision":"allow"}, never {}.
    const fallback = await runProcess(process.execPath, [f.script, 'pretool'], {
      cwd: f.paths.bridgeDir,
      input: Buffer.from('not-json'),
      timeoutMs: 6000,
    });
    expect(JSON.parse(fallback.stdout)).toEqual({ decision: 'allow' });
  });
  it('allows symlinked host ancestors outside managed state while still rejecting symlinks inside bridge state', async () => {
    const base = await mkdtemp(join(tmpdir(), 'riffet-agy-symlink-home-'));
    roots.push(base);
    const realHome = join(base, 'data00-home');
    const linkedHome = join(base, 'home-link');
    await mkdir(realHome, { recursive: true });
    await symlink(realHome, linkedHome);

    const paths = agySessionPaths(join(linkedHome, 'state'), 'session');
    await writeJson(paths.settingsPath, { statusLine: { type: 'command', command: "printf 'via-link\\n'; cat" } }, paths.root);
    await mkdir(paths.bridgeDir, { recursive: true });
    const nonce = 'b'.repeat(48);
    await prepareBridge(paths, nonce);

    const script = join(paths.root, 'bridge', 'capture.cjs');
    const scriptText = await readFile(script, 'utf8');
    const canonicalHome = await realpath(realHome);
    expect(scriptText).toContain(`root=${JSON.stringify(join(canonicalHome, 'state', 'sessions', 'session', 'bridge'))}`);
    expect(scriptText).toContain(`endpointPath=${JSON.stringify(join(canonicalHome, 'state', 'sessions', 'session', 'launches', 'current', 'steer-hook.json'))}`);

    // Status and steer hook capture work when invoked under the symlinked ancestor path.
    const conversationId = '11111111-1111-1111-1111-111111111111';
    const statusResult = await runProcess(process.execPath, [script, 'status'], {
      cwd: paths.bridgeDir,
      input: Buffer.from(JSON.stringify({ agent_state: 'idle', conversation_id: conversationId })),
      timeoutMs: 6000,
    });
    expect(statusResult.code).toBe(0);
    expect(statusResult.stdout).toContain('via-link\n');
    expect((await readJson(join(paths.root, 'bridge', 'status.json'), paths.root))?.payload.agent_state).toBe('idle');

    const server = new AgySteerHookServer(async (session, gotNonce) => {
      expect(session).toBe('session');
      expect(gotNonce).toBe(nonce);
      return { injectSteps: [{ userMessage: 'via-linked-home' }], terminationBehavior: 'force_continue' };
    });
    try {
      await server.bind({ ...paths, nonce }, 'session');
      const hookResult = await runProcess(process.execPath, [script, 'hook'], {
        cwd: paths.bridgeDir,
        input: Buffer.from(JSON.stringify({ conversationId, hookEventName: 'PostInvocation', initialNumSteps: 1 })),
        timeoutMs: 6000,
      });
      expect(JSON.parse(hookResult.stdout)).toEqual({
        injectSteps: [{ userMessage: 'via-linked-home' }],
        terminationBehavior: 'force_continue',
      });
    } finally {
      await server.close();
    }

    // A leaf symlink inside bridge state is refused by capture.cjs without overwriting its target.
    const externalFile = join(base, 'outside.json');
    await writeFile(externalFile, '{"untouched":true}\n');
    await rm(join(paths.root, 'bridge', 'status.json'), { force: true });
    await symlink(externalFile, join(paths.root, 'bridge', 'status.json'));
    await runProcess(process.execPath, [script, 'status'], {
      cwd: paths.bridgeDir,
      input: Buffer.from(JSON.stringify({ agent_state: 'working' })),
      timeoutMs: 6000,
    });
    expect(await readFile(externalFile, 'utf8')).toBe('{"untouched":true}\n');

    // A symlink inside the managed bridge directory is still rejected by bridge.ts.
    const externalDir = join(base, 'external-target');
    await mkdir(externalDir);
    await symlink(externalDir, join(paths.root, 'bridge', 'linked-sub'));
    await expect(writeJson(join(paths.root, 'bridge', 'linked-sub', 'data.json'), {}, paths.root)).rejects.toThrow('linked');
    expect(await readJson(join(paths.root, 'bridge', 'linked-sub', 'data.json'), paths.root)).toBeUndefined();

    // Replacing a managed directory under paths.root with a symlink is also rejected.
    await rm(join(paths.root, 'bridge'), { recursive: true, force: true });
    await symlink(externalDir, join(paths.root, 'bridge'));
    await expect(prepareBridge(paths, nonce)).rejects.toThrow('linked');
  });
});
