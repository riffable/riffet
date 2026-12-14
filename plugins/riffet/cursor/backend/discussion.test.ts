import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentDiscussionRequest } from '@riffet/plugin-api/experimental/agent';
import { afterEach, expect, it, vi } from 'vitest';
import * as cursorCli from '../cli-driver.js';
import { resolveCursorLaunchProfile } from '../cli-driver.js';
import { streamCursorDiscussion } from './discussion.js';

const owners: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(owners.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function fixture(output: string) {
  const owner = await mkdtemp(join(tmpdir(), 'riffet-discussion-profile-'));
  owners.push(owner);
  await writeFile(join(owner, 'cli-config.json'), JSON.stringify({
    network: { useHttp1ForAgent: true }, serverConfigCache: { cached: true }, approvalMode: 'unrestricted',
  }));
  const executable = join(owner, 'cursor');
  const capture = join(owner, 'capture.json');
  await writeFile(executable, `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
const { execSync } = require('node:child_process');
const config = process.env.CURSOR_CONFIG_DIR;
const hooks = JSON.parse(readFileSync(config + '/hooks.json'));
const rule = hooks.hooks.preToolUse[0];
let denied = false;
try { execSync(rule.command); } catch (error) { denied = error.status === 2; }
writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
  cwd: process.cwd(), home: require('node:os').homedir(), config, args: process.argv.slice(2), key: process.env.CURSOR_API_KEY,
  settings: JSON.parse(readFileSync(config + '/cli-config.json')), hook: { denied, failClosed: rule.failClosed },
  prompt: readFileSync(0, 'utf8'),
}));
const print = event => process.stdout.write(JSON.stringify(event) + '\\n');
const text = (s, extra = { timestamp_ms: 1700000000000 }) => print({ type: 'assistant', ...extra, message: { content: [{ type: 'text', text: s }] } });
${output}
`, { mode: 0o700 });
  const profile = resolveCursorLaunchProfile({ executable, configDir: owner, apiEndpoint: 'https://cursor.example', agentEndpoint: 'https://agent.example' }, undefined, 'test-only');
  const request: AgentDiscussionRequest = {
    model: 'auto', system: 'Freeze the source', messages: [{ role: 'user', content: 'First question' }, { role: 'assistant', content: 'Original answer' }, { role: 'user', content: 'Follow-up question' }],
    signal: new AbortController().signal, idleTimeoutMs: 10_000, maxOutputTokens: 100, onDelta: () => {},
  };
  return { profile, capture, request, owner };
}

it('runs a fresh tool-free Cursor question on the selected provider and streams each part once', async () => {
  const { capture, profile, request, owner } = await fixture(`
text('one'); text(' two'); text('one two', { timestamp_ms: 1700000000000, model_call_id: 'm1' }); print({ type: 'usage' });
text('!'); text('!'); text('!!'); print({ type: 'retry' });
text(' three'); text(' three', {}); text(process.env.CURSOR_API_KEY);
print({ type: 'result', subtype: 'success', result: 'one two!! three' + process.env.CURSOR_API_KEY });`);
  const deltas: string[] = [];
  await streamCursorDiscussion(profile, { ...request, onDelta: text => deltas.push(text) });
  expect(deltas).toEqual(['one', ' two', '!', '!', ' three', '[REDACTED]']);
  const launch = JSON.parse(await readFile(capture, 'utf8'));
  expect(launch.args).toEqual(expect.arrayContaining(['--mode', 'ask', '--allowed-tools=', '--endpoint', 'https://cursor.example', '--agent-endpoint', 'https://agent.example', '--model', 'auto']));
  expect(launch.args).not.toContain('--resume');
  expect(launch).toMatchObject({ key: 'test-only', settings: { network: { useHttp1ForAgent: true }, serverConfigCache: { cached: true } }, hook: { denied: true, failClosed: true } });
  expect(launch.settings.approvalMode).toBeUndefined();
  for (const content of [request.system, ...request.messages.map(message => message.content)]) expect(launch.prompt).toContain(content);
  expect(launch.config).not.toBe(owner);
  expect(launch.config).toBe(join(launch.home, '.cursor'));
  expect(launch.args).not.toContain('--exclude-workspace-context');
  expect(existsSync(launch.config)).toBe(false);
  expect(existsSync(launch.cwd)).toBe(false);
});

it('stops a CLI that reports a tool call and removes its temporary state', async () => {
  const { capture, profile, request } = await fixture("print({ type: 'tool_call', subtype: 'started' }); setInterval(() => {}, 1000);");
  await expect(streamCursorDiscussion(profile, request)).rejects.toThrow('requested a tool');
  const launch = JSON.parse(await readFile(capture, 'utf8'));
  expect(existsSync(launch.config)).toBe(false);
});

it('mounts only the Cursor login files in the isolated home and preserves the owner files on cleanup', async () => {
  const ownerHome = await mkdtemp(join(tmpdir(), 'riffet-discussion-home-'));
  owners.push(ownerHome);
  const authPath = process.platform === 'darwin' ? join(ownerHome, '.cursor', 'auth.json')
    : process.platform === 'win32' ? join(ownerHome, 'AppData', 'Roaming', 'Cursor', 'auth.json')
    : join(ownerHome, '.config', 'cursor', 'auth.json');
  await mkdir(dirname(authPath), { recursive: true });
  await writeFile(authPath, JSON.stringify({ accessToken: 'file-token' }));
  const keychainFile = join(ownerHome, 'Library', 'Keychains', 'login.keychain-db');
  if (process.platform === 'darwin') {
    await mkdir(dirname(keychainFile), { recursive: true });
    await writeFile(keychainFile, 'keychain-data');
    await writeFile(join(dirname(keychainFile), 'another.keychain-db'), 'unrelated');
  }
  const executable = join(ownerHome, 'cursor');
  const capture = join(ownerHome, 'capture.json');
  await writeFile(executable, `#!/usr/bin/env node
const { existsSync, lstatSync, readFileSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');
const home = homedir();
const authTarget = process.platform === 'darwin' ? join(home, '.cursor', 'auth.json')
  : process.platform === 'win32' ? join(home, 'AppData', 'Roaming', 'Cursor', 'auth.json')
  : join(home, '.config', 'cursor', 'auth.json');
const keychainDir = join(home, 'Library', 'Keychains');
const loginKeychain = join(keychainDir, 'login.keychain-db');
const auth = existsSync(authTarget) ? JSON.parse(readFileSync(authTarget, 'utf8')) : null;
writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
  home,
  auth,
  authMode: auth ? lstatSync(authTarget).mode & 0o777 : null,
  authIsLink: auth ? lstatSync(authTarget).isSymbolicLink() : null,
  credentialStore: process.env.AGENT_CLI_CREDENTIAL_STORE,
  keychain: existsSync(loginKeychain) ? readFileSync(loginKeychain, 'utf8') : null,
  sharesOtherKeychains: existsSync(join(keychainDir, 'another.keychain-db')),
}));
if (auth) writeFileSync(authTarget, JSON.stringify({ accessToken: 'refreshed-file-token' }));
const print = event => process.stdout.write(JSON.stringify(event) + '\\n');
print({ type: 'assistant', timestamp_ms: 1700000000000, message: { content: [{ type: 'text', text: 'ok' }] } });
print({ type: 'result', subtype: 'success', result: 'ok' });
`, { mode: 0o700 });
  vi.stubEnv('HOME', ownerHome);
  vi.stubEnv('USERPROFILE', ownerHome);
  vi.stubEnv('APPDATA', join(ownerHome, 'AppData', 'Roaming'));
  vi.stubEnv('XDG_CONFIG_HOME', join(ownerHome, '.config'));
  for (const env of ['CURSOR_API_KEY', 'CURSOR_AUTH_TOKEN', 'CURSOR_AUTH_TOKEN_FILE', 'CURSOR_API_ENDPOINT', 'CURSOR_AGENT_ENDPOINT']) {
    vi.stubEnv(env, undefined);
  }
  const settings = { executable, configDir: join(ownerHome, '.cursor') };
  const deltas: string[] = [];
  const request: AgentDiscussionRequest = {
    model: 'auto', system: 'Sys', messages: [{ role: 'user', content: 'Hi' }],
    signal: new AbortController().signal, idleTimeoutMs: 10_000, maxOutputTokens: 100,
    onDelta: text => deltas.push(text),
  };
  await streamCursorDiscussion(resolveCursorLaunchProfile(settings), request);
  expect(deltas).toEqual(['ok']);
  const launch = JSON.parse(await readFile(capture, 'utf8'));
  expect(launch.home).not.toBe(ownerHome);
  expect(launch).toMatchObject({ auth: { accessToken: 'file-token' }, authIsLink: false, sharesOtherKeychains: false });
  if (process.platform !== 'win32') expect(launch.authMode).toBe(0o600);
  if (process.platform === 'darwin') expect(launch.keychain).toBe('keychain-data');
  expect(existsSync(launch.home)).toBe(false);
  expect(JSON.parse(await readFile(authPath, 'utf8'))).toEqual({ accessToken: 'file-token' });
  if (process.platform === 'darwin') expect(await readFile(keychainFile, 'utf8')).toBe('keychain-data');

  const gateway = resolveCursorLaunchProfile({ ...settings, agentEndpoint: 'https://gateway.example' });
  await streamCursorDiscussion(gateway, request);
  expect(JSON.parse(await readFile(capture, 'utf8'))).toMatchObject({ auth: null, keychain: null, credentialStore: 'memory' });
});

it('retries with the flat fallback model when the CLI rejects a bracketed model and preserves long error headlines', async () => {
  vi.stubEnv('CURSOR_AUTH_TOKEN', 'synthetic-explicit-token');
  const { profile, request } = await fixture(`
const modelIdx = process.argv.indexOf('--model');
const model = modelIdx >= 0 ? process.argv[modelIdx + 1] : '';
if (model.includes('[')) {
  process.stderr.write('\\u001b[31mCannot use this model: ' + model + '. Available models:\\u001b[0m ' + process.env.CURSOR_API_KEY + ' ' + Array.from({ length: 120 }, (_, i) => 'model-' + i).join(', ') + '\\nLast cause ' + process.env.CURSOR_AUTH_TOKEN + ': request failed: Authorization: Bearer synthetic-unlisted-value\\nAuthorization: Basic another-unlisted-value');
  process.exit(1);
}
text('fallback ok');
print({ type: 'result', subtype: 'success', result: 'fallback ok' });`);
  const deltas: string[] = [];
  await streamCursorDiscussion(
    profile,
    { ...request, model: 'gemini-4-neon[context=1m,reasoning_effort=high]', onDelta: text => deltas.push(text) },
    { fallbackModel: 'gemini-4-neon-high' },
  );
  expect(deltas).toEqual(['fallback ok']);
  await expect(streamCursorDiscussion(profile, { ...request, model: 'gemini-4-neon[context=1m,reasoning_effort=high]' }))
    .rejects.toThrow(/^Cannot use this model: gemini-4-neon\[context=1m,reasoning_effort=high\]\. Available models: \[REDACTED\].{1,960}\nLast cause \[REDACTED\]: request failed: Authorization: \[REDACTED\]\nAuthorization: \[REDACTED\]$/);
});

const selector = 'gemini-4-neon[context=1m,reasoning_effort=high]';
it.each([
  ["text('partial answer');", `Cannot use this model: ${selector}. Available models: gemini-4-neon-high`],
  ['', `Cannot use this model: ${selector}-other. Available models: gemini-4-neon-high`],
  ['', 'Cannot use this model: Bedrock models are disabled for this user.'],
])('does not relaunch for output or an unrelated failure (%s %s)', async (output, stderr) => {
  const { profile, request, capture } = await fixture(`
${output}
process.stderr.write(${JSON.stringify(stderr)});
process.exitCode = 1;`);
  await expect(streamCursorDiscussion(profile, { ...request, model: selector }, { fallbackModel: 'gemini-4-neon-high' })).rejects.toThrow(stderr);
  expect(JSON.parse(await readFile(capture, 'utf8')).args).toContain(selector);
});

it('cancels a pending attempt and removes its isolated state', async () => {
  const { profile, request } = await fixture('');
  const abort = new AbortController();
  const reason = new Error('side chat cancelled');
  let markStarted!: (home: string) => void;
  const started = new Promise<string>(resolve => { markStarted = resolve; });
  const run = vi.spyOn(cursorCli, 'runCursor').mockImplementation(async (_launch, args, options) => {
    expect(args).toContain(selector);
    expect(options.signal).toBe(abort.signal);
    expect(typeof options.isolatedHome).toBe('string');
    const cancelled = new Promise<void>(resolve => abort.signal.addEventListener('abort', () => resolve(), { once: true }));
    markStarted(options.isolatedHome!);
    await cancelled;
    const stderr = `Cannot use this model: ${selector}. Available models: gemini-4-neon-high`;
    return { code: 1, stdout: '', stderr, stdoutData: Buffer.alloc(0), stderrData: Buffer.from(stderr), timedOut: false, truncated: false, aborted: true };
  });
  try {
    const pending = streamCursorDiscussion(profile, { ...request, model: selector, signal: abort.signal }, { fallbackModel: 'gemini-4-neon-high' });
    const home = await Promise.race([started, pending.then(() => { throw new Error('Discussion ended before launch'); })]);
    expect(existsSync(home)).toBe(true);
    abort.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(run).toHaveBeenCalledTimes(1);
    expect(existsSync(home)).toBe(false);
  } finally {
    abort.abort(reason);
    run.mockRestore();
  }
});
