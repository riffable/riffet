import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { readCompleteTranscript } from '../plugins/riffet/cursor/native/transcript.js';
import { MockLlmHub, replyError, replyText, replyToolCall, routeByTag } from '../scripts/cli-compat/mock-llm/index.js';

/**
 * Runs the real `cursor-agent` against the hub's Cursor protocol. Skipped without the CLI.
 * The child gets an empty HOME and a preload that refuses every non-loopback connection, so the run
 * cannot reach the account, the user's `~/.cursor`, or the network (the CLI tries api2.cursor.sh and npm at startup).
 */
function findCli(): string | undefined {
  const candidates = [process.env.CURSOR_AGENT_CLI, join(homedir(), '.local', 'bin', 'cursor-agent')];
  for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate;
  const found = spawnSync('which', ['cursor-agent'], { encoding: 'utf8' });
  return found.status === 0 ? found.stdout.trim() || undefined : undefined;
}

const NET_GUARD = `
const net = require('node:net');
const original = net.Socket.prototype.connect;
const local = (host) => !host || host === 'localhost' || host === '127.0.0.1' || host === '::1';
net.Socket.prototype.connect = function (...args) {
  let options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof options === 'object' && options ? options.host : typeof args[1] === 'string' ? args[1] : undefined;
  const path = typeof options === 'object' && options ? options.path : typeof options === 'string' ? options : undefined;
  if (!path && !local(host)) { process.nextTick(() => this.destroy(new Error('offline: ' + host))); return this; }
  return original.apply(this, args);
};
`;

const cli = findCli();

interface CursorRun { code: number | null; lines: Array<Record<string, any>>; stderr: string; text: string }

// 75 s with the real CLI; the TCK covers the same paths, so this runs only on request.
describe.skipIf(!cli || !process.env.RIFFET_CURSOR_MOCK_E2E)('cursor-agent against the mock hub', () => {
  let root = '';
  let config = '';
  let project = '';
  let hub: MockLlmHub;
  const children = new Set<ChildProcess>();

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'cursor-mock-'));
    config = join(root, 'config');
    project = join(root, 'project');
    mkdirSync(config);
    mkdirSync(project);
    mkdirSync(join(root, 'home'));
    writeFileSync(join(root, 'net-guard.cjs'), NET_GUARD);
    writeFileSync(join(config, 'cli-config.json'), JSON.stringify({ network: { useHttp1ForAgent: true } }));
    writeFileSync(join(project, 'notes.txt'), 'alpha\nbeta\n');
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  afterEach(async () => {
    for (const child of children) child.kill('SIGKILL');
    children.clear();
    await hub?.close();
  });

  async function startHub(): Promise<void> {
    hub = new MockLlmHub({ strict: false });
    await hub.start();
  }

  function spawnCli(prompt: string, resume?: string): ChildProcess {
    const args = ['--endpoint', hub.url, '--agent-endpoint', hub.url, '--disable-auto-update', '--trust', '--force', '-p', '--output-format', 'stream-json', ...(resume ? ['--resume', resume] : []), prompt];
    const child = spawn(cli!, args, {
      cwd: project,
      env: {
        PATH: process.env.PATH, HOME: join(root, 'home'), SHELL: '/bin/sh', CURSOR_API_KEY: 'mock', CURSOR_WEBSITE_URL: hub.url,
        AGENT_CLI_CREDENTIAL_STORE: 'memory', CURSOR_CONFIG_DIR: config, CURSOR_DATA_DIR: config,
        NODE_OPTIONS: `--require ${join(root, 'net-guard.cjs')}`,
      },
    });
    children.add(child);
    return child;
  }

  function runCli(prompt: string, resume?: string): Promise<CursorRun> {
    const child = spawnCli(prompt, resume);
    let out = '';
    let stderr = '';
    child.stdout!.on('data', (chunk) => { out += chunk; });
    child.stderr!.on('data', (chunk) => { stderr += chunk; });
    return new Promise((resolve) => {
      child.on('close', (code) => {
        children.delete(child);
        const lines = out.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line) as Record<string, any>);
        resolve({ code, lines, stderr, text: lines.findLast((line) => line.type === 'result')?.result ?? '' });
      });
    });
  }

  const sessionOf = (run: CursorRun) => run.lines.find((line) => line.type === 'system')?.session_id as string;
  const storeOf = (sessionId: string) => {
    const [workspace] = readdirSync(join(config, 'chats'));
    return join(config, 'chats', workspace!, sessionId, 'store.db');
  };

  it('completes a turn, resumes it, and leaves a store the transcript reader decodes', async () => {
    await startHub();
    hub.addRoute({ id: 'echo', priority: 0, match: () => true, handle: (req) => replyText(`echo: ${req.lastUserText}`, { thinking: { text: 'considering' }, usage: { inputTokens: 111, outputTokens: 22 } }) });

    const first = await runCli('first question');
    expect(first.code).toBe(0);
    expect(first.text).toBe('echo: first question');
    expect(first.lines.find((line) => line.type === 'result')?.usage).toMatchObject({ inputTokens: 111, outputTokens: 22 });

    const second = await runCli('second question', sessionOf(first));
    expect(second.code).toBe(0);
    expect(second.text).toBe('echo: second question');
    // History comes back through the CLI's own blobs: the second call sees the whole conversation.
    const secondCall = hub.requests().at(-1)!;
    expect(secondCall.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(secondCall.messages[0]!.text).toBe('first question');

    const events = readCompleteTranscript(storeOf(sessionOf(first)), sessionOf(first));
    const text = JSON.stringify(events);
    expect(text).toContain('first question');
    expect(text).toContain('echo: first question');
    expect(text).toContain('second question');
    expect(text).toContain('echo: second question');
  }, 120_000);

  it('runs read, edit, shell and write in the CLI and feeds the results back', async () => {
    await startHub();
    const target = join(project, 'written.txt');
    const notes = join(project, 'notes.txt');
    hub.addRoute(routeByTag('TOOLS', (req) => {
      switch (req.toolResults.length) {
        case 0: return replyToolCall({ id: 'call_read', name: 'Read', arguments: { path: notes } });
        case 1: return replyToolCall({ id: 'call_edit', name: 'StrReplace', arguments: { path: notes, old_string: 'alpha', new_string: 'ALPHA' } });
        case 2: return replyToolCall({ id: 'call_shell', name: 'Shell', arguments: { command: 'echo shell-ok; exit 3', description: 'echo' } });
        // Two calls in one model step; the CLI runs them one after the other.
        case 3: return replyToolCall([
          { id: 'call_write', name: 'Write', arguments: { path: target, content: 'written\n' } },
          { id: 'call_read2', name: 'Read', arguments: { path: target } },
        ]);
        case 5: return replyToolCall({ id: 'call_task', name: 'Task', arguments: { description: 'x', prompt: 'y' } });
        default: return replyText('finished');
      }
    }));

    const run = await runCli('TOOLS go');
    expect(run.code).toBe(0);
    expect(run.text).toBe('finished');
    expect(readFileSync(target, 'utf8')).toBe('written\n');
    expect(readFileSync(notes, 'utf8')).toBe('ALPHA\nbeta\n');

    const last = hub.requests().at(-1)!;
    const byId = Object.fromEntries(last.toolResults.map((r) => [r.toolCallId, r]));
    expect(byId.call_read!.content).toBe('alpha\nbeta\n');
    expect(byId.call_edit!.isError).toBe(false);
    expect(byId.call_shell!.content).toContain('Exit code: 3');
    expect(byId.call_shell!.content).toContain('shell-ok');
    expect(byId.call_write!.isError).toBe(false);
    expect(byId.call_read2!.content).toBe('written\n');
    // Subagents are not modelled: the model is told so and the turn goes on.
    expect(byId.call_task!.isError).toBe(true);

    const events = readCompleteTranscript(storeOf(sessionOf(run)), sessionOf(run));
    const toolCalls = events.filter((event) => event.type === 'tool_call').map((event) => (event.data as { toolCallId: string }).toolCallId);
    expect(toolCalls).toEqual(['call_read', 'call_edit', 'call_shell', 'call_write', 'call_read2', 'call_task']);
    expect(JSON.stringify(events)).toContain('shell-ok');
    expect(JSON.stringify(events.find((event) => (event.data as { toolCallId?: string }).toolCallId === 'call_write' && event.type === 'tool_call_update'))).toContain('"created":true');
  }, 180_000);

  it('drops the hub reply when the client leaves mid-turn and serves the next run', async () => {
    await startHub();
    hub.addRoute({ id: 'slow', priority: 0, match: (req) => req.lastUserText.includes('SLOW'), handle: () => replyText('this never finishes', { gates: { beforeFirstToken: 'stop-gate' } }) });
    hub.addRoute({ id: 'ok', priority: 0, match: () => true, handle: () => replyText('recovered') });

    const child = spawnCli('SLOW start');
    await hub.waitForRequest((req) => req.lastUserText.includes('SLOW'), 60_000);
    child.kill('SIGINT');
    await new Promise((resolve) => child.once('close', resolve));
    children.delete(child);

    const next = await runCli('after the stop');
    expect(next.code).toBe(0);
    expect(next.text).toBe('recovered');
  }, 120_000);

  it('surfaces an error reply as a failed run', async () => {
    await startHub();
    hub.addRoute({ id: 'err', priority: 0, match: () => true, handle: () => replyError(400, 'mock request rejected') });
    const run = await runCli('please fail');
    expect(run.code).not.toBe(0);
    expect(`${run.stderr}${JSON.stringify(run.lines)}`).toContain('mock request rejected');
  }, 120_000);

  it.each(['tcp-disconnect', 'sse-error', 'malformed-sse'] as const)('recovers from a %s stream fault by resending the turn', async (mode) => {
    await startHub();
    let calls = 0;
    hub.addRoute({
      id: 'fault', priority: 0, match: () => true,
      handle: () => (++calls === 1
        ? { text: 'partial answer that is cut', chunkSize: 8, streamFault: { afterChunks: 1, mode } }
        : replyText('complete answer')),
    });
    const run = await runCli('break me');
    expect(run.text).toContain('complete answer');
    expect(calls).toBeGreaterThanOrEqual(2);
  }, 120_000);
});
