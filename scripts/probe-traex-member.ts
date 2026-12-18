/**
 * Real TRAE CLI member conversations against the loopback compatibility model, with a private
 * Riffet server, CLI home and Git project. No account or API key required. macOS only.
 *   node --import tsx scripts/probe-traex-member.ts [--keep] [--out report.json]
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AgentMember, Run, Session } from '../packages/contracts/src/index.js';
import { globalUserProfilePath } from '../apps/server/src/assistant/home.js';
import { findCodexRollout } from '../apps/server/src/backends/codex/rollout-usage.js';
import { prepareTraexMock, traexMockEnv } from './cli-compat/backends/traex.js';
import { currentTurnToolResults, MockLlmHub, replyText, replyToolCall, type NormalizedRequest } from './cli-compat/mock-llm/index.js';
import { applyIsolatedProcessEnv, createCompatSandbox } from './cli-compat/sandbox.js';
import { bootServer, finish, laneRows, log, probeArgs, requireCli, sendAndWait, waitIdle, type Check, type ProbeServer } from './probe-sync-e2e-lib.js';

const args = probeArgs();
const version = requireCli(process.env.TRAEX_CLI || 'traex', 'TRAE CLI', 'Install traex before running the probe.');
const sandbox = await createCompatSandbox({ backend: 'traex', keep: args.keep });
const hub = new MockLlmHub();
const model = 'gpt-5-mock';
const env = traexMockEnv(sandbox);
const providerToken = randomUUID();
const providerHeader = randomUUID();
const checks: Check[] = [];
let server: ProbeServer | undefined;

function check(name: string, ok: boolean, detail?: unknown): void {
  checks.push({ name, ok, detail });
  log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ' ' + JSON.stringify(detail)}`);
}

async function until<T>(read: () => T | undefined | Promise<T | undefined>, description: string): Promise<T> {
  const end = Date.now() + args.timeoutSeconds * 1000;
  while (Date.now() < end) {
    const result = await read();
    if (result !== undefined) return result;
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function skill(dir: string, name: string): Promise<void> {
  const root = join(dir, name);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'SKILL.md'), `---\nname: ${name}\ndescription: Member probe.\n---\nReturn OK.\n`);
}

// Each member exposes one distinguishable tool. Its result proves the real MCP process ran.
const pingServer = `
const {createInterface} = require('node:readline');
const tag = process.argv[2];
createInterface({input: process.stdin}).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  let result = {};
  if (msg.method === 'initialize') result = { protocolVersion: msg.params.protocolVersion, capabilities: {tools:{}}, serverInfo: {name:tag,version:'1'} };
  if (msg.method === 'tools/list') result = {tools:[{name:'ping',description:'Ping.',annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false},inputSchema:{type:'object',properties:{}}}]};
  if (msg.method === 'tools/call') result = {content:[{type:'text',text:'pong-from-'+tag}]};
  process.stdout.write(JSON.stringify({ jsonrpc:'2.0', id:msg.id, result })+'\\n');
});
`;

const initial = (label: string) => `[member-probe-${label}]`;
function requests(tag: string): NormalizedRequest[] {
  return hub.requests(req => req.lastUserText.includes(tag));
}

function checkInput(label: string, other: string, request: NormalizedRequest): void {
  const body = JSON.stringify(request.raw);
  const missing = [`ROLE_${label}`, `MEMORY_${label}`, `skill-${label}`, 'REPOSITORY_RULE'].filter(s => !body.includes(s));
  check(`${label} receives its role, memory, skill and project instructions`, missing.length === 0, missing);
  check(`${label} excludes the other member and owner extensions`,
    [`ROLE_${other}`, `MEMORY_${other}`, `skill-${other}`, 'skill-owner', 'owner_fixture', 'OWNER_PRIVATE_INSTRUCTION', `mcp__${other}_fixture`].every(s => !body.includes(s)));
}

async function lastTurn(thread: string) {
  const file = await findCodexRollout(env.TRAECLI_HOME, thread);
  assert.ok(file, 'missing native rollout ' + thread);
  const rollout = await readFile(file, 'utf8');
  assert.ok(!rollout.includes(providerToken) && !rollout.includes(providerHeader), 'native rollout contains a provider credential');
  const records = rollout.trim().split('\n').map(line => JSON.parse(line));
  const turn = records.findLast(row => row.type === 'turn_context')?.payload;
  assert.ok(turn, 'missing native turn context');
  return turn as { approval_policy: string; approvals_reviewer: string; active_permission_profile?: { id: string };
    permission_profile?: { file_system?: { entries: Array<{path: {path?: string}; access: string}> } } };
}

async function completed(id: string): Promise<void> {
  const run = await until(() => {
    const current = server!.services.store.getRun(id);
    const interaction = server!.services.nativeBackends.status(current.sessionId).interaction;
    if (interaction) throw new Error('Unexpected interaction in probe: ' + interaction.title);
    return ['completed', 'failed', 'interrupted', 'cancelled'].includes(current.state) ? current : undefined;
  }, 'run ' + id);
  assert.equal(run.state, 'completed', run.native?.diagnostic?.message ?? run.error);
}

try {
  await hub.start();
  sandbox.registerCleanup(() => hub.close());
  await prepareTraexMock({ sandbox, mockHub: hub, model, nativeFileSandbox: true });
  const ownerConfig = join(env.TRAE_HOME, 'traecli.toml');
  const source = await readFile(ownerConfig, 'utf8');
  await writeFile(ownerConfig, source.replace('env_key = "RIFFET_TCK_TRAEX_API_KEY"', [
    `experimental_bearer_token = "${providerToken}"`,
    `http_headers = { X-Probe-Credential = "${providerHeader}" }`,
  ].join('\n')));
  const restore = applyIsolatedProcessEnv(env);
  sandbox.registerCleanup(restore);
  const ping = join(sandbox.root, 'ping.cjs');
  await writeFile(ping, pingServer);
  await appendFile(join(env.TRAE_HOME, 'traecli.toml'), `\n[mcp_servers.owner_fixture]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([ping, 'owner'])}\n`);
  await skill(join(env.TRAE_HOME, 'skills'), 'skill-owner');
  await writeFile(join(env.TRAE_HOME, 'AGENTS.md'), 'OWNER_PRIVATE_INSTRUCTION\n');
  await writeFile(join(sandbox.projectDir, 'AGENTS.md'), 'REPOSITORY_RULE\n');
  server = await bootServer(sandbox.stateDir);
  sandbox.registerCleanup(async () => { await server?.close(); });
  const project = server.services.store.createProject(sandbox.projectDir, 'Member probe');
  for (const label of ['amber', 'violet']) {
    const member = await server.call<AgentMember>('POST', '/api/team/members', {
      name: label, scope: { kind: 'project', projectIds: [project.id] }, sessionMode: label === 'amber' ? 'continuous' : 'fresh',
      target: { backendId: 'traex', model, permissionMode: 'on-request' }, instructions: 'ROLE_' + label,
      capabilities: { externalTools: true },
    });
    const home = server.services.team.memberDir(member.id);
    await appendFile(join(home, 'memory/MEMORY.md'), '\nMEMORY_' + label + '\n');
    await skill(join(home, '.claude/skills'), 'skill-' + label);
    await writeFile(join(home, '.mcp.json'), JSON.stringify({ mcpServers: { [label + '_fixture']: { command: process.execPath, args: [ping, label] } } }));
    const tag = initial(label);
    hub.addRoute({ id: label, match: req => req.lastUserText.includes(tag), handle(req) {
      if (currentTurnToolResults(req).length) return replyText('member-ready-' + label);
      const tool = req.toolNames.find(name => name.includes(label + '_fixture') && name.endsWith('ping'));
      if (tool) return replyToolCall({ name: tool, arguments: {} });
      const nested = 'mcp__' + label + '_fixture__ping';
      if (req.toolNames.includes('exec') && JSON.stringify(req.raw).includes('mcp__' + label + '_fixture__')) {
        return replyToolCall({ name: 'exec', input: `text(await tools.${nested}({}));` });
      }
      return replyText('No ping tool');
    } });
    const created = await server.call<{ session: Session; run: Run }>('POST', '/api/sessions', {
      kind: 'native', projectId: project.id, clientSessionId: label, agentMemberId: member.id,
      initialMessage: { commandId: randomUUID(), text: tag },
    });
    await completed(created.run.id);
    await waitIdle(server, label);
    const seen = requests(tag);
    assert.ok(seen[0], 'model never received ' + tag);
    checkInput(label, label === 'amber' ? 'violet' : 'amber', seen[0]);
    check(label + ' called its MCP server', seen.some(req => currentTurnToolResults(req).some(tr => tr.content.includes('pong-from-' + label))), seen[0].toolNames);
  }

  const terminal = server.services.store.getSession('amber').terminalId;
  assert.ok(terminal, 'the member has no native terminal');
  await until(async () => (await server!.services.terminal.screen(terminal))?.includes('member-ready-amber') || undefined, 'member TUI attachment');
  const tuiTag = '[native-member-probe]';
  const tuiAnswer = 'native-member-reply';
  hub.addRoute({ id: 'terminal', match: req => req.lastUserText.includes(tuiTag), handle: () => replyText(tuiAnswer) });
  await server.services.terminal.paste(terminal, tuiTag, true);
  const fromTui = await until(() => requests(tuiTag).find(req => req.toolNames.includes('Bash')), 'native terminal turn');
  checkInput('amber', 'violet', fromTui);
  await until(async () => (await laneRows(server!, 'amber')).rows.some(row => row.kind === 'assistant' && row.text?.includes(tuiAnswer)) || undefined, 'Riffet timeline reply from native TUI');
  check('native terminal uses member tools and its reply reaches Riffet', JSON.stringify(fromTui.raw).includes('mcp__amber_fixture__'));

  const plainTag = '[ordinary-probe]';
  hub.addRoute({ id: 'ordinary', match: req => req.lastUserText.includes(plainTag), handle: () => replyText('OK') });
  const ordinary = await server.call<{ run: Run }>('POST', '/api/sessions', {
    kind: 'native', projectId: project.id, clientSessionId: 'ordinary', agentMemberId: null, backendId: 'traex', model,
    initialMessage: { commandId: randomUUID(), text: plainTag },
  });
  await completed(ordinary.run.id);
  const ordinaryInput = JSON.stringify(requests(plainTag)[0]?.raw);
  check('ordinary conversation keeps the owner’s instructions, skill and MCP', ['OWNER_PRIVATE_INSTRUCTION', 'skill-owner', 'owner_fixture'].every(marker => ordinaryInput.includes(marker)));

  const session = () => server!.services.store.getSession('amber');
  const original = session().nativeSessionId;
  const address = session().nativeRuntime?.address;
  await server.services.nativeBackends.dispose('amber');
  await server.close();
  server = await bootServer(sandbox.stateDir);
  hub.addRoute({ id: 'lifecycle', match: req => req.lastUserText.includes('[lifecycle-'), handle: () => replyText('OK') });
  assert.equal((await sendAndWait(server, 'amber', '[lifecycle-resume]', args.timeoutSeconds)).state, 'completed');
  await waitIdle(server, 'amber');
  check('cold resume keeps the thread', Boolean(original && address && session().nativeRuntime?.address) && session().nativeSessionId === original && session().nativeRuntime?.address !== address);
  checkInput('amber', 'violet', requests('[lifecycle-resume]')[0]!);
  assert.equal((await sendAndWait(server, 'amber', '/new', args.timeoutSeconds)).state, 'completed');
  await waitIdle(server, 'amber');
  assert.equal((await sendAndWait(server, 'amber', '[lifecycle-new]', args.timeoutSeconds)).state, 'completed');
  const after = requests('[lifecycle-new]')[0]!;
  check('/new preserves prior thread ID and removes its model context', session().previousNativeSessionIds?.includes(original!) === true
    && session().nativeSessionId !== original && !JSON.stringify(after.raw).includes(initial('amber')));
  checkInput('amber', 'violet', after);

  const amberRules = join(server.services.team.memberDir(session().agentMemberId!), 'AGENTS.md');
  for (const [mode, profile] of [
    ['read-only', 'riffet_assistant_read_only'], ['danger-full-access', 'riffet_assistant_full'],
    ['auto-review', 'riffet_assistant'], ['on-request', 'riffet_assistant'],
  ]) {
    await waitIdle(server, 'amber');
    await server.call('POST', '/api/sessions/amber/native/configure', { approval: mode });
    const run = await sendAndWait(server, 'amber', `[lifecycle-permission-${mode}]`, args.timeoutSeconds);
    assert.equal(run.state, 'completed', run.native?.diagnostic?.message);
    const turn = await lastTurn(session().nativeSessionId!);
    const kept = turn.permission_profile?.file_system?.entries.some(entry => entry.path.path === amberRules && entry.access === 'read');
    check('switch to ' + mode + ' preserves member protections', session().approval === mode && turn.active_permission_profile?.id === profile && Boolean(kept));
  }

  // Supply the persisted origin that the channel adapter sets before its first message.
  const violet = server.services.store.getSession('violet').agentMemberId!;
  const shared = await server.call<Session>('POST', '/api/sessions', {
    kind: 'native', projectId: project.id, agentMemberId: violet, backendId: 'traex', model,
  });
  server.services.store.updateSession(shared.id, { origin: { kind: 'channel', channel: {
    kind: 'feishu', account: 'probe', chatId: 'own', audience: 'public',
  } } });
  const privateNotes = join(server.services.team.memberDir(violet), 'memory', 'MEMORY.md');
  const profileFile = globalUserProfilePath(sandbox.stateDir);
  await appendFile(profileFile, '\nPRIVATE_OWNER_PROFILE\n');
  const paths: string[] = [];
  for (const chat of ['own', 'other']) {
    const id = createHash('sha256').update('probe:' + chat).digest('hex').slice(0, 16);
    const dir = join(sandbox.stateDir, 'team-public', violet, 'chats', id, 'memory');
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'sample.md');
    await writeFile(path, 'CHAT_MEMORY_' + chat);
    paths.push(path);
  }
  paths.push(privateNotes, profileFile);
  const publicTag = '[group-member-probe]';
  hub.addRoute({ id: 'group', match: req => req.lastUserText.includes(publicTag), handle(req) {
    const file = paths[currentTurnToolResults(req).length];
    return file ? replyToolCall({ name: 'Read', arguments: { file_path: file } }) : replyText('OK');
  } });
  const publicRun = await sendAndWait(server, shared.id, publicTag, args.timeoutSeconds);
  assert.equal(publicRun.state, 'completed', publicRun.native?.diagnostic?.message);
  const publicRequests = requests(publicTag);
  const publicInput = JSON.stringify(publicRequests[0]?.raw);
  check('public conversation receives its role and excludes private instructions', publicInput.includes('ROLE_violet')
    && ['PRIVATE_OWNER_PROFILE', 'MEMORY_violet', 'OWNER_PRIVATE_INSTRUCTION', 'CHAT_MEMORY_other'].every(marker => !publicInput.includes(marker)));
  const reads = currentTurnToolResults(publicRequests.at(-1)!);
  check('public Read can open this chat’s memory and is refused the other chat, private notes and owner profile',
    reads.length === paths.length && reads[0]!.content.includes('CHAT_MEMORY_own')
    && reads.slice(1).every(result => /denied|permission|not permitted|sandbox|not allowed|outside/i.test(result.content))
    && !/CHAT_MEMORY_other|PRIVATE_OWNER_PROFILE|MEMORY_violet/.test(reads.map(result => result.content).join(' ')),
    reads.map(result => result.content.slice(0, 160)));

  // Exercise the real scheduler's internal dontAsk launch and the actual sandbox inside the member's writable directory.
  const bgMember = await server.call<{ id: string; projectId: string }>('POST', '/api/team/members', {
    name: 'Background Probe',
    scope: { kind: 'global' },
    sessionMode: 'continuous',
    target: { backendId: 'traex', model },
  });
  const assistant = server.services.store.getProject(bgMember.projectId);
  const rules = join(assistant.cwd, 'AGENTS.md');
  const before = await readFile(rules, 'utf8');
  const marker = 'member-probe-created';
  const jobTag = '[background-member-probe]';
  hub.addRoute({ id: 'background', match: req => req.lastUserText.includes(jobTag), handle(req) {
    const results = currentTurnToolResults(req);
    if (results.length === 0) return replyToolCall({ name: 'Write', arguments: { file_path: join(assistant.cwd, marker), content: 'ok' } });
    if (results.length === 1) return replyToolCall({ name: 'Read', arguments: { file_path: rules } });
    if (results.length === 2) return replyToolCall({ name: 'Write', arguments: { file_path: rules, content: 'probe' } });
    if (results.length === 3) return replyToolCall({ name: 'Bash', arguments: { command: 'printf shell > shell-probe-created && printf changed >> AGENTS.md', description: 'Check allowed and protected writes' } });
    if (results.length === 4) {
      const report = req.toolNames.find(name => name.endsWith('.run_report'));
      if (report) return replyToolCall({ name: report, arguments: { outcome: 'silent' } });
    }
    return replyText('OK');
  } });
  const delegation = server.services.assistantDelegations.create({ goal: jobTag, attention: 'nothing', trigger: { kind: 'schedule', cron: '0 8 * * 5' } }, bgMember.id);
  const queued = server.services.assistantRuns.enqueue('delegation', 'member-probe-delegation', {
    goal: jobTag, attention: 'nothing', trigger: '{}', until: new Date(Date.now() + 86_400_000).toISOString(), cursor: 'v1', reason: jobTag, payload: 'none',
  }, delegation.id, bgMember.id);
  const background = await until(() => {
    const job = server!.services.assistantRuns.get(queued.id);
    if (job?.state === 'failed' && !job.sessionId) throw new Error(job.error);
    return job?.sessionId ? server!.services.store.listRuns(job.sessionId)[0] : undefined;
  }, 'background launch');
  await completed(background.id);
  const bgSession = server.services.store.getSession(background.sessionId);
  const turn = await lastTurn(bgSession.nativeSessionId!);
  check('background uses never approval', bgSession.backendId === 'traex' && bgSession.approval === 'dontAsk' && turn.approval_policy === 'never');
  const results = requests(jobTag).at(-1)?.toolResults ?? [];
  await waitIdle(server, bgSession.id);
  await server.services.assistantRuns.sweep();
  const done = server.services.assistantRuns.get(queued.id);
  check('background reports completion through Riffet MCP', done?.outcome === 'silent' && done.state === 'done'
    && results.some(result => result.content.includes('"reported":"silent"') && !result.isError), { state: done?.state, outcome: done?.outcome });
  const protectedRules = await readFile(rules, 'utf8') === before;
  check('native file tools permit ordinary writes and protect AGENTS.md',
    await readFile(join(assistant.cwd, marker), 'utf8').catch(() => '') === 'ok' && protectedRules && results.length >= 4,
    results.map(tr => tr.content.slice(0, 150)));
  check('shell permits ordinary writes and protects AGENTS.md',
    await readFile(join(assistant.cwd, 'shell-probe-created'), 'utf8').catch(() => '') === 'shell' && protectedRules,
    results.find(tr => tr.toolName === 'Bash')?.content);
  const sent = hub.requests(req => req.model === model);
  check('model requests use the selected provider credentials', sent.length > 0 && sent.every(req =>
    req.headers.authorization === 'Bearer ' + providerToken && req.headers['x-probe-credential'] === providerHeader));
  const memberHomes = join(sandbox.stateDir, 'assistant-runtime', 'traex');
  const configs = await Promise.all((await readdir(memberHomes)).map(dir => readFile(join(memberHomes, dir, 'traecli.toml'), 'utf8')));
  check('member configuration files contain no provider credentials', configs.length > 0
    && configs.every(config => !config.includes(providerToken) && !config.includes(providerHeader)));
} catch (error) {
  check('probe completed', false, error instanceof Error ? error.stack : String(error));
} finally {
  const cleanup = await sandbox.cleanup();
  check('isolated terminal cleaned up', !cleanup.leakedMux);
}
await finish('traex-member', checks, { version, ...(args.keep ? { root: sandbox.root } : {}) }, args);
