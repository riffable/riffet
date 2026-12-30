import { existsSync } from 'node:fs';
import { withStandingProbe } from './standing.js';
import { chmod, mkdtemp, realpath, symlink } from 'node:fs/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClaudeKit, createClaudeRoot, removeClaudeRoot, randomUUID, execFile, mkdir, readFile, writeFile, join, fetchGatewayModels, provideModelSources, STUB_CLI, commitPick, pick, appendRows, rows, startBackgroundAgent, finishBackgroundAgent, flagValue } from '../../../../../tests/helpers/claude-backend-harness.js';
import type { ModelSourceProvider, FakeHarness } from '../../../../../tests/helpers/claude-backend-harness.js';

let root = '';
const cleaning: Array<() => Promise<void>> = [];
const { makeHarness, collectCompatSignals, watchNativeId } = createClaudeKit({ getRoot: () => root, cleaning });

beforeAll(async () => { root = await createClaudeRoot(); });
afterEach(async () => { for (const clean of cleaning.splice(0)) await clean(); });
afterAll(async () => { await removeClaudeRoot(root); });

describe('Claude per-session Fast and gateway compatibility', () => {
  const overlay = async (h: FakeHarness): Promise<Record<string, any>> => JSON.parse(await readFile(flagValue(h.launches.at(-1)!.args, '--settings')!, 'utf8'));

  it('writes the conversation\'s switched-off skills and MCP servers into the launch overlay', async () => {
    const h = await makeHarness();
    h.store.update({ extensionsOff: ['skill:review', 'mcp:docs'] });
    await h.open();
    await h.deliverSessionStart('default');
    expect(await overlay(h)).toMatchObject({ skillOverrides: { 'auto-mode-setup': 'off', review: 'off' }, deniedMcpServers: [{ serverName: 'docs' }], skipAutoPermissionPrompt: true });
  });

  it.each(['project', 'shared'] as const)('grants only the %s member data directories at launch', async audience => {
    const h = await makeHarness();
    const state = await realpath(await mkdtemp(join(root, 'team-')));
    const home = join(state, 'team', 'member');
    const privateMemory = join(home, 'memory');
    const shared = audience === 'shared';
    const memoryDir = shared ? join(state, 'team-public', 'member', 'chats', 'room', 'memory') : privateMemory;
    const skillsDir = join(home, '.claude', 'skills');
    const rules = join(home, 'AGENTS.md');
    for (const skill of ['enabled', 'disabled']) {
      await mkdir(join(skillsDir, skill), { recursive: true });
      await writeFile(join(skillsDir, skill, 'SKILL.md'), `---\nname: alias-${skill}\n---\n${skill}`);
    }
    h.store.update({ extensionsOff: ['skill:member-skills:alias-disabled'] });
    await mkdir(memoryDir, { recursive: true });
    await writeFile(rules, 'Member instructions');
    const memoryIndex = join(memoryDir, 'MEMORY.md');
    await writeFile(memoryIndex, 'Member memory provided by Riffet');
    const managedProjects = join(privateMemory, 'projects');
    const projectIndex = join(managedProjects, 'current-project', 'MEMORY.md');
    await mkdir(join(managedProjects, 'current-project'), { recursive: true });
    await writeFile(projectIndex, 'Current project memory provided by Riffet');
    h.host.standing = { launch: () => ({
      systemPromptFile: join(state, 'system.md'), memoryDir, skillsDir, mcpConfigFiles: [], pluginDirs: [],
      protectedFiles: [rules], instructionFiles: shared ? [rules] : [rules, memoryIndex, projectIndex], allow: ['Read'],
      hiddenPaths: shared ? [privateMemory, join(home, 'files')] : [managedProjects],
      ...(shared ? { publicStateRoot: state } : {}),
    }) };
    await h.open();
    const args = h.launches.at(-1)!.args;
    expect(args).not.toContain('--add-dir');
    const settings = await overlay(h);
    expect(settings.autoMemoryEnabled).toBe(false);
    expect(settings).not.toHaveProperty('autoMemoryDirectory');
    expect(settings.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(settings.permissions.additionalDirectories).toEqual(shared ? [memoryDir] : [memoryDir, join(home, 'files')]);
    expect(settings.permissions.allow).toContain('Read');
    expect(settings.permissions.deny).toContain(`Edit(/${rules})`);
    const instructions = await readFile(flagValue(args, '--append-system-prompt-file')!, 'utf8');
    expect(instructions).toContain('Member instructions');
    expect(instructions.match(/Member memory provided by Riffet/g) ?? []).toHaveLength(shared ? 0 : 1);
    expect(instructions.includes('Current project memory provided by Riffet')).toBe(!shared);
    expect(settings.permissions.deny).toContain(`Read(/${shared ? privateMemory : managedProjects}/**)`);
    expect(existsSync(join(home, 'files'))).toBe(!shared);
    const plugin = flagValue(args, '--plugin-dir')!;
    expect(plugin).toBeDefined();
    expect(await realpath(join(plugin, 'skills', 'enabled'))).toBe(join(skillsDir, 'enabled'));
    expect(existsSync(join(plugin, 'skills', 'disabled'))).toBe(false);
  });

  it('probes shared member skills including linked checkouts without following links into private state', async () => {
    const state = await realpath(await mkdtemp(join(root, 'team-')));
    const home = join(state, 'team', 'member');
    const skillsDir = join(home, '.claude', 'skills');
    const memoryDir = join(state, 'team-public', 'member', 'chats', 'room', 'memory');
    const checkout = await realpath(await mkdtemp(join(root, 'checkout-')));
    const privateMemory = join(home, 'memory');
    for (const dir of [join(skillsDir, 'local'), privateMemory, checkout]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'SKILL.md'), 'skill');
    }
    await symlink(checkout, join(skillsDir, 'linked'), 'junction');
    await symlink(privateMemory, join(skillsDir, 'private'), 'junction');
    await mkdir(join(skillsDir, 'redirected'));
    await symlink(join(privateMemory, 'SKILL.md'), join(skillsDir, 'redirected', 'SKILL.md'), 'file');
    const standing = {
      systemPromptFile: join(state, 'system.md'), memoryDir, skillsDir, publicStateRoot: state,
      mcpConfigFiles: [], pluginDirs: [], protectedFiles: [], instructionFiles: [join(home, 'AGENTS.md')],
      hiddenPaths: [privateMemory],
    };
    const plugin = await withStandingProbe(standing, root, async args => {
      const dir = flagValue(args, '--plugin-dir')!;
      expect(dir).toBeDefined();
      expect(await realpath(join(dir, 'skills', 'linked'))).toBe(checkout);
      expect(await realpath(join(dir, 'skills', 'local'))).toBe(join(skillsDir, 'local'));
      expect(existsSync(join(dir, 'skills', 'private'))).toBe(false);
      expect(existsSync(join(dir, 'skills', 'redirected'))).toBe(false);
      expect(args).not.toContain('--add-dir');
      return dir;
    });
    expect(existsSync(plugin)).toBe(false);
  });

  it('does not grant the target of a redirected member output folder', async () => {
    const h = await makeHarness();
    const home = await mkdtemp(join(root, 'member-'));
    await mkdir(join(home, 'memory'));
    await symlink(root, join(home, 'files'), 'junction');
    h.host.standing = { launch: () => ({
      systemPromptFile: join(home, 'system.md'), memoryDir: join(home, 'memory'), skillsDir: join(home, '.claude', 'skills'),
      mcpConfigFiles: [], pluginDirs: [], protectedFiles: [], instructionFiles: [],
    }) };
    await expect(h.open()).rejects.toMatchObject({ code: 'PATH_OUTSIDE_PROJECT' });
    expect(h.launches).toHaveLength(0);
  });

  it.each(['http', 'stdio'] as const)('sets the Riffet MCP timeout in milliseconds for %s', async transport => {
    const h = await makeHarness();
    const stdio = { command: 'node', args: ['riffet-mcp.mjs'] };
    const http = { url: 'http://127.0.0.1:12345/mcp', headers: { Authorization: 'Bearer test-token' } };
    h.host.riffetMcp = {
      server: () => ({ name: 'riffet', credentialFile: 'test-credential.json', ...stdio, ...(transport === 'http' ? { http } : {}) }),
      signature: () => 'test-tools',
    };
    await h.open();
    await h.deliverSessionStart('default');
    const path = flagValue(h.launches.at(-1)!.args, '--mcp-config');
    expect(JSON.parse(await readFile(path!, 'utf8'))).toEqual({
      mcpServers: { riffet: { type: transport, ...(transport === 'http' ? http : stdio), timeout: 330_000 } },
    });
  });

  it('preserves effort, Fast and native 1M context across configuration changes without interrupting background work', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    expect(await overlay(h)).not.toHaveProperty('fastMode');
    expect(await overlay(h)).not.toHaveProperty('enableArtifact');
    const models = await h.adapter.listModels(h.host, h.host.getProject(h.getSession().projectId), h.profile, h.getSession());
    expect(models.find(model => model.value === 'opus')?.configOptions.find(option => option.id === 'fast')?.options.map(option => option.value)).toEqual(['default', 'true', 'false']);
    expect(models.find(model => model.value === 'opus')?.configOptions.find(option => option.id === 'fast')).toHaveProperty('category', 'model_config');
    expect(models.find(model => model.value === 'sonnet')?.configOptions.some(option => option.id === 'fast')).toBe(false);
    const legacy = await h.adapter.listModels(h.host, h.host.getProject(h.getSession().projectId), h.profile, { ...h.getSession(), model: 'opus[1m][effort=high,fast=true]' });
    expect(h.adapter.normalizeModel('opus[1m][effort=high,fast=true]')).toBe('opus[context=1m,effort=high,fast=true]');
    expect(h.adapter.normalizeModel('opus[1m][context=default,extra=keep]')).toBe('opus[context=default,extra=keep]');
    expect(legacy.filter(model => model.value === 'opus')).toHaveLength(1);
    expect(legacy.find(model => model.value === 'opus')?.configOptions.find(option => option.id === 'context')).toMatchObject({ category: 'model_config', currentValue: '1m', options: [{ value: 'default' }, { value: '1m' }] });
    const exact = await h.adapter.listModels(h.host, h.host.getProject(h.getSession().projectId), h.profile, { ...h.getSession(), model: 'claude-opus-5-5[1m][effort=high,fast=true]' });
    expect(exact.find(model => model.value === 'claude-opus-5-5')).toMatchObject({ name: 'Opus 5.5' });

    await pick(h, { model: 'claude-opus-5-5[1m][effort=high,fast=true,context=1m]' });
    expect(await overlay(h)).toHaveProperty('fastMode', true);
    expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('claude-opus-5-5[1m]');
    expect(flagValue(h.launches.at(-1)!.args, '--effort')).toBe('high');
    await h.deliverSessionStart('default');
    // A background agent is still working: relaunching the CLI would kill it, so the change waits.
    await startBackgroundAgent(h);
    const disabled = await h.adapter.configure(h.host, h.getSession(), h.profile, { model: 'claude-opus-5-5[effort=high,fast=false,context=1m]' });
    h.store.update(disabled);
    const stops = h.terminals.stopped.length;
    await expect(h.open({ takeover: true })).rejects.toMatchObject({ code: 'CLI_BUSY' });
    expect(h.terminals.stopped).toHaveLength(stops);
    expect(h.launches).toHaveLength(2);
    expect(h.control.pastes).toHaveLength(0);

    await finishBackgroundAgent(h);
    await h.open({ takeover: true });
    await h.deliverSessionStart('default');
    expect(await overlay(h)).toHaveProperty('fastMode', false);
    expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('claude-opus-5-5[1m]');
    await pick(h, { model: 'claude-opus-5-5[1m][effort=high,fast=default,context=default]' });
    expect(await overlay(h)).not.toHaveProperty('fastMode');
    expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('claude-opus-5-5');
    expect(flagValue(h.launches.at(-1)!.args, '--effort')).toBe('high');
  });

  // A dev server started in the background never ends, so a pick waiting on it would hold the queue for good.
  it('offers a pick that waits on background work to be applied now, ending that work with one relaunch', async () => {
    const h = await makeHarness();
    await h.open();
    await h.deliverSessionStart('default');
    await startBackgroundAgent(h);
    await commitPick(h, { model: 'haiku' });
    const oldControl = h.adapter.status(h.host, h.getSession()).runtimeControl;
    await commitPick(h, { model: 'opus' });
    const control = h.adapter.status(h.host, h.getSession()).runtimeControl;
    expect(control?.notice?.action?.id).toBe('apply-config');
    expect(control?.revision).not.toBe(oldControl?.revision);
    const launches = h.launches.length, stops = h.terminals.stopped.length;

    await expect(h.adapter.runtimeAction!(h.host, h.getSession(), h.profile, { action: 'apply-config', revision: oldControl!.revision })).rejects.toMatchObject({ code: 'RUNTIME_CONTROL_UNAVAILABLE' });
    expect(h.launches).toHaveLength(launches);

    await h.adapter.runtimeAction!(h.host, h.getSession(), h.profile, { action: 'apply-config', revision: control!.revision });
    expect(h.terminals.stopped).toHaveLength(stops + 1);
    expect(h.launches).toHaveLength(launches + 1);
    expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('opus');
    expect(h.getSession().configPending).toBe(false);
    expect(h.adapter.status(h.host, h.getSession()).runtimeControl).toBeUndefined();
  });

  it('rejects unverified Fast selections before touching a live terminal', async () => {
    const h = await makeHarness();
    for (const [model, name] of [
      ['claude-opus-5-5', 'Opus 5.5'],
      ['claude-opus-5-20261001', 'Opus 5'],
      ['gateway/claude-opus-5-20261001', 'gateway/claude-opus-5-20261001'],
      ['namespace/CLAUDE-OPUS-4-8', 'namespace/CLAUDE-OPUS-4-8'],
      ['claude-opus-5-5-fast', 'claude-opus-5-5-fast'],
    ]) {
      const selection = `${model}[effort=high,fast=true]`;
      const catalog = await h.adapter.listModels(h.host, h.host.getProject(h.getSession().projectId), h.profile, { ...h.getSession(), model: selection });
      expect(catalog.find(item => item.value === model)?.name).toBe(name);
      expect(catalog.find(item => item.value === model)?.configOptions.find(option => option.id === 'fast')).toMatchObject({ currentValue: 'true', category: 'model_config' });
      await expect(h.adapter.configure(h.host, h.getSession(), h.profile, { model: selection })).resolves.toMatchObject({ model: selection });
    }
    for (const model of ['sonnet', 'claude-opus-4-6', 'claude-opus-4-7']) {
      const selection = `${model}[fast=true]`;
      const catalog = await h.adapter.listModels(h.host, h.host.getProject(h.getSession().projectId), h.profile, { ...h.getSession(), model: selection });
      expect(catalog.find(item => item.value === model)?.configOptions.some(option => option.id === 'fast')).toBe(false);
      await expect(h.adapter.configure(h.host, h.getSession(), h.profile, { model: selection })).rejects.toMatchObject({ code: 'INVALID_MODEL_PARAMETER' });
    }
    for (const model of ['haiku[context=1m]', 'claude-opus-4-5[context=1m]', 'unknown[1m]', 'opus[context=max]']) {
      await expect(h.adapter.configure(h.host, h.getSession(), h.profile, { model })).rejects.toMatchObject({ code: 'INVALID_MODEL_PARAMETER' });
    }
    await expect(h.adapter.configure(h.host, h.getSession(), h.profile, { model: 'opus[fast=maybe]' })).rejects.toMatchObject({ code: 'INVALID_MODEL_PARAMETER' });
    const oldCli = join(root, `claude-old-${randomUUID()}`);
    await writeFile(oldCli, STUB_CLI.replace('2.1.252', '2.1.200'), { mode: 0o755 });
    h.profile.config.executable = oldCli;
    await expect(h.adapter.configure(h.host, h.getSession(), h.profile, { model: 'opus[fast=true]' })).rejects.toMatchObject({ code: 'INVALID_MODEL_PARAMETER' });
    expect(h.launches).toHaveLength(0);
    expect(h.terminals.stopped).toHaveLength(0);
  });

  it('isolates gateway credentials from saved login keys and disables account-only artifacts', async () => {
    const gateway = await makeHarness();
    gateway.profile.config.apiEndpoint = 'http://127.0.0.1:12345';
    gateway.profile.config.apiKey = 'fake-gateway-token';
    await gateway.open();
    expect(await overlay(gateway)).toMatchObject({ enableArtifact: false, env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:12345', ANTHROPIC_AUTH_TOKEN: '', RIFFET_CLAUDE_API_KEY: 'fake-gateway-token' } });
    const gatewaySettings = await overlay(gateway);
    expect(gatewaySettings.env.ANTHROPIC_API_KEY).toBe('');
    expect(gatewaySettings.apiKeyHelper).not.toContain('fake-gateway-token');
    const helperKey = await new Promise<string>((resolve, reject) => execFile('/bin/sh', ['-c', gatewaySettings.apiKeyHelper], { env: { ...process.env, ...gatewaySettings.env } }, (error, stdout) => error ? reject(error) : resolve(stdout.trim())));
    expect(helperKey).toBe('fake-gateway-token');
    expect((await overlay(gateway)).env).not.toHaveProperty('CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK');
    for (const fast of ['true', 'false', 'default']) {
      await gateway.deliverSessionStart('default');
      await pick(gateway, { model: `opus[fast=${fast}]` });
      if (fast === 'true') expect((await overlay(gateway)).env).toHaveProperty('CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK', '1');
      else expect((await overlay(gateway)).env).not.toHaveProperty('CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK');
    }
    const direct = await makeHarness();
    direct.profile.config.apiEndpoint = 'https://api.anthropic.com';
    direct.profile.config.apiKey = 'fake-api-key';
    direct.store.update({ model: 'opus[fast=true]' });
    await direct.open();
    expect(await overlay(direct)).not.toHaveProperty('enableArtifact');
    expect((await overlay(direct)).env).not.toHaveProperty('CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK');
    const keyOnly = await makeHarness();
    keyOnly.profile.config.apiKey = 'fake-key-only';
    await keyOnly.open();
    expect(await overlay(keyOnly)).toMatchObject({ env: { ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_API_KEY: '', RIFFET_CLAUDE_API_KEY: 'fake-key-only' } });
    expect((await overlay(keyOnly)).apiKeyHelper).toContain('process.env.RIFFET_CLAUDE_API_KEY');
  });

  /** Sources as plugins provide them; the driver sees only what they resolve to. */
  const sources: ModelSourceProvider[] = [
    {
      id: 'acme-gateway', label: 'Acme', backends: ['claude'],
      resolve: overrides => ({ claudeBaseUrl: overrides.apiEndpoint?.replace(/\/v1$/, ''), ...(overrides.apiKey ? { credential: { kind: 'static', key: overrides.apiKey } } : {}) }),
      catalog: async (_backend, overrides) => await fetchGatewayModels({ baseUrl: overrides.apiEndpoint!, apiKey: overrides.apiKey!, reasoningLevels: true }),
    },
    {
      id: 'acme-cli', label: 'Acme CLI', protocols: ['anthropic-messages', 'openai-responses'],
      resolve: () => ({
        endpoints: {
          'anthropic-messages': { baseUrl: 'https://cli-proxy.example', headers: { 'X-Acme-X-Client': 'claude-code' } },
          'openai-responses': { baseUrl: 'https://cli-proxy.example/v2', headers: { 'X-Acme-X-Client': 'codex' } },
        },
        credential: { kind: 'command', command: '/usr/local/bin/acme', args: ['auth', 'get-token'] },
      }),
      catalog: async () => [],
    },
  ];

  it('uses source-owned static credentials and the normalized Claude base without revealing the key in helper argv', async () => {
    provideModelSources(() => sources);
    try {
      const h = await makeHarness();
      Object.assign(h.profile.config, { modelSource: 'acme-gateway', apiEndpoint: 'https://source.example/v1', apiKey: 'source-owned-test-key' });
      await h.open();
      const settings = await overlay(h);
      expect(settings.env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://source.example', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_API_KEY: '', RIFFET_CLAUDE_API_KEY: 'source-owned-test-key' });
      expect(settings.env).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS');
      expect(settings.apiKeyHelper).not.toContain('source-owned-test-key');
      expect(settings.enableArtifact).toBe(false);
    } finally { provideModelSources(() => []); }
  });

  it('runs a source command credential as the helper, with its headers, instead of a stale static key', async () => {
    provideModelSources(() => sources);
    try {
      const h = await makeHarness();
      Object.assign(h.profile.config, { modelSource: 'acme-cli', apiKey: 'old-static-test-key' });
      await h.open();
      const settings = await overlay(h);
      expect(settings.apiKeyHelper).toBe("'/usr/local/bin/acme' 'auth' 'get-token'");
      expect(settings.env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://cli-proxy.example', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_API_KEY: '', CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: '', ANTHROPIC_CUSTOM_HEADERS: 'X-Acme-X-Client: claude-code' });
      expect(settings.env).not.toHaveProperty('RIFFET_CLAUDE_API_KEY');
      expect(JSON.stringify(settings)).not.toContain('old-static-test-key');
    } finally { provideModelSources(() => []); }
  });

  it('reports a source nothing provides as the reason it is unavailable', async () => {
    const h = await makeHarness();
    Object.assign(h.profile.config, { modelSource: 'acme-missing' });
    expect(await h.adapter.available(h.host, h.profile)).toEqual({ available: false, reason: '模型源「acme-missing」当前不可用：提供它的集成未开启' });
  });

  it('keeps declared source reasoning levels and native Claude effort when metadata is absent', async () => {
    provideModelSources(() => sources);
    const h = await makeHarness();
    Object.assign(h.profile.config, { modelSource: 'acme-gateway', apiEndpoint: 'https://declared-source.example/v1', apiKey: 'declared-test-key' });
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ data: [
      { id: 'declared-model', available_agents: ['claude-code'], supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh'], default_reasoning_level: 'medium' },
      { id: 'claude-sonnet-5-5', supported_reasoning_levels: ['low', 'high'], default_reasoning_level: 'high' },
      { id: 'claude-fable-5-2', object: 'model', created: 0, owned_by: 'gateway' },
      { id: 'undeclared-model', available_agents: ['claude-code'] },
    ] }), { status: 200 }));
    try {
      const models = await h.adapter.listModels(h.host, h.host.getProject(h.getSession().projectId), h.profile);
      const effort = models.find(model => model.value === 'declared-model')!.configOptions.find(option => option.id === 'effort')!;
      expect(effort.options.map(option => option.value)).toEqual(['low', 'medium', 'high', 'xhigh']);
      expect(effort.currentValue).toBe('medium');
      const nativeDeclared = models.find(model => model.value === 'claude-sonnet-5-5')!.configOptions.find(option => option.id === 'effort')!;
      expect(nativeDeclared.options.map(option => option.value)).toEqual(['low', 'high']);
      expect(nativeDeclared.currentValue).toBe('high');
      const fallback = models.find(model => model.value === 'claude-fable-5-2')!.configOptions.find(option => option.id === 'effort')!;
      expect(fallback.options.map(option => option.value)).toEqual(['default', 'low', 'medium', 'high', 'xhigh', 'max']);
      expect(fallback.currentValue).toBe('default');
      expect(models.find(model => model.value === 'undeclared-model')!.configOptions.some(option => option.id === 'effort')).toBe(false);
      h.store.update({ model: 'claude-fable-5-2[effort=xhigh]' });
      await h.open();
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('claude-fable-5-2');
      expect(flagValue(h.launches.at(-1)!.args, '--effort')).toBe('xhigh');
      const selected = await h.adapter.listModels(h.host, h.host.getProject(h.getSession().projectId), h.profile, h.getSession());
      expect(selected.find(model => model.value === 'claude-fable-5-2')!.configOptions.find(option => option.id === 'effort')!.currentValue).toBe('xhigh');
    } finally { request.mockRestore(); provideModelSources(() => []); }
  });
});

describe('Claude gateway-declared context windows', () => {
  it('applies exact metadata only to the selected custom model and preserves explicit native context requests', async () => {
    const h = await makeHarness();
    const custom = 'opensource/deepseek_v4_1_flash';
    const rows = [
      { id: custom, display_name: 'DeepSeek V4.1 Flash', context_length: 1048576 },
      { id: 'custom-small', context_window: 524288 },
      { id: 'custom-unknown' },
      { id: 'custom-long[1m]' },
      { id: 'claude-opus-5-5', context_length: 1048576 },
    ];
    h.profile.config.apiEndpoint = 'https://metadata.example.invalid';
    h.profile.config.apiKey = 'fake-gateway-key';
    h.store.update({ model: `${custom}[effort=high,fast=false]` });
    let unavailable = false;
    const originalFetch = globalThis.fetch;
    const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (String(input) === 'https://metadata.example.invalid/v1/models') {
        return unavailable ? new Response('unavailable', { status: 503 }) : new Response(JSON.stringify({ data: rows }), { status: 200 });
      }
      return await originalFetch(input, init);
    });
    const overlay = async (): Promise<Record<string, any>> => JSON.parse(await readFile(flagValue(h.launches.at(-1)!.args, '--settings')!, 'utf8'));
    const configure = async (model: string) => {
      await h.deliverSessionStart('default');
      await pick(h, { model });
    };
    try {
      const models = await h.adapter.listModels(h.host, h.host.getProject(h.getSession().projectId), h.profile, h.getSession());
      expect(models.find(model => model.value === custom)).toMatchObject({ name: 'DeepSeek V4.1 Flash', contextWindow: 1048576 });
      expect(models.find(model => model.value === custom)?.configOptions.find(option => option.id === 'context')).toMatchObject({ currentValue: 'default', options: [{ value: 'default' }, { value: '1m' }] });
      for (const id of ['custom-small', 'custom-unknown']) {
        expect(models.find(model => model.value === id)?.configOptions.some(option => option.id === 'context')).toBe(false);
      }

      await h.open();
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe(custom);
      expect(flagValue(h.launches.at(-1)!.args, '--effort')).toBe('high');
      expect(await overlay()).toMatchObject({ fastMode: false, env: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576' } });

      await configure(`${custom}[context=1m,effort=high,fast=false]`);
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe(`${custom}[1m]`);
      expect(flagValue(h.launches.at(-1)!.args, '--effort')).toBe('high');
      expect((await overlay()).env).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
      expect(await overlay()).toHaveProperty('fastMode', false);

      await configure(`${custom}[1m][context=default,effort=high,fast=false]`);
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe(custom);
      expect((await overlay()).env).toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS', '1048576');

      await configure('custom-small[effort=high,fast=false]');
      expect((await overlay()).env).toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS', '524288');
      const stops = h.terminals.stopped.length;
      for (const model of ['custom-small[context=1m]', 'custom-unknown[context=1m]']) {
        await expect(h.adapter.configure(h.host, h.getSession(), h.profile, { model })).rejects.toMatchObject({ code: 'INVALID_MODEL_PARAMETER' });
      }
      expect(h.terminals.stopped).toHaveLength(stops);

      // A window the profile declares stands in for the one the gateway never gave.
      h.profile.config.modelContextWindows = { 'custom-unknown': 1048576 };
      const declared = await h.adapter.listModels(h.host, h.host.getProject(h.getSession().projectId), h.profile, h.getSession());
      expect(declared.find(model => model.value === 'custom-unknown')?.configOptions.some(option => option.id === 'context')).toBe(true);
      await configure('custom-unknown[context=1m]');
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('custom-unknown[1m]');
      // The CLI sizes a `claude-` id from its own table and takes no window for it but `[1m]`.
      h.profile.config.modelContextWindows = { 'claude-fable-9': 1048576, 'claude-haiku-9': 200000 };
      const declaredNative = await h.adapter.listModels(h.host, h.host.getProject(h.getSession().projectId), h.profile, h.getSession());
      expect(declaredNative.find(model => model.value === 'claude-fable-9')?.configOptions.some(option => option.id === 'context')).toBe(true);
      await configure('claude-fable-9[effort=high]');
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('claude-fable-9[1m]');
      await configure('claude-fable-9[context=1m]');
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('claude-fable-9[1m]');
      await configure('claude-haiku-9[effort=high]');
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('claude-haiku-9');
      // An explicit profile override below 1M takes precedence over a 1M gateway catalog entry.
      h.profile.config.modelContextWindows = { 'claude-opus-5-5': 200000, 'custom-long': 200000 };
      const limited = await h.adapter.listModels(h.host, h.host.getProject(h.getSession().projectId), h.profile, h.getSession());
      expect(limited.find(model => model.value === 'custom-long')?.configOptions.some(option => option.id === 'context')).toBe(false);
      await configure('claude-opus-5-5[effort=high,fast=true]');
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('claude-opus-5-5');
      delete h.profile.config.modelContextWindows;

      await configure('custom-unknown[effort=high,fast=false]');
      expect((await overlay()).env).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
      await configure('custom-long[effort=high]');
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('custom-long[1m]');
      expect((await overlay()).env).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
      await configure('custom-long[context=1m]');
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('custom-long[1m]');
      expect((await overlay()).env).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
      await configure('claude-opus-5-5[effort=high,fast=true]');
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('claude-opus-5-5[1m]');
      expect((await overlay()).env).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
      expect(await overlay()).toHaveProperty('fastMode', true);

      // The catalog was read once for all of the above, and a gateway that stops answering keeps it.
      expect(requests.mock.calls.filter(([input]) => String(input) === 'https://metadata.example.invalid/v1/models')).toHaveLength(1);
      unavailable = true;
      await configure(`${custom}[context=1m]`);
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe(`${custom}[1m]`);
      // A provider whose catalog was never read cannot vouch for 1M, and says why.
      h.profile.config.apiKey = 'rotated-gateway-key';
      await expect(h.adapter.listModels(h.host, h.host.getProject(h.getSession().projectId), h.profile, h.getSession())).rejects.toThrow(/503/);
      await expect(h.adapter.configure(h.host, h.getSession(), h.profile, { model: `${custom}[context=1m]` })).rejects.toMatchObject({ code: 'NATIVE_MODEL_CATALOG_UNAVAILABLE' });
      requests.mockClear();
      await configure(`${custom}[effort=high,fast=false]`);
      expect(requests.mock.calls.filter(([input]) => String(input) === 'https://metadata.example.invalid/v1/models')).toHaveLength(1);
      expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe(custom);
      expect((await overlay()).env).not.toHaveProperty('CLAUDE_CODE_MAX_CONTEXT_TOKENS');
    } finally { requests.mockRestore(); }
  });

  it('does not inject --autocompact for standing launches unless compactAtTokens is explicitly set', async () => {
    const h = await makeHarness();
    const standingCli = join(root, `claude-autocompact-${randomUUID()}`);
    await writeFile(standingCli, STUB_CLI.replace('--permission-mode', '--permission-mode --autocompact'), { mode: 0o755 });
    h.profile.config.executable = standingCli;
    h.store.update({ model: 'claude-opus-5-5[context=1m]' });
    h.host.standing = {
      launch: () => ({
        systemPromptFile: join(root, 'sys.md'), memoryDir: join(root, 'mem'), mcpConfigFiles: [],
        pluginDirs: [], protectedFiles: [], instructionFiles: [], skillsDir: join(root, 'skills'),
      }),
    };
    await h.open();
    expect(h.launches.at(-1)!.args).not.toContain('--autocompact');
    expect(flagValue(h.launches.at(-1)!.args, '--model')).toBe('claude-opus-5-5[1m]');
  });
});

/**
 * Claude Code states the context window only through the command configured as its status line:
 * no transcript record, config file or API frame carries it. The launch therefore installs the
 * collector through `--settings`, and a reader who had a status line of their own keeps it.
 */
describe('Claude context meter from the status line', () => {
  // The command prefix chooses the native `riffet-mux statusline` binary whenever one is built or
  // installed, so the JS collector assertions pin `RIFFET_NATIVE_HOOK=0` explicitly instead of
  // depending on whether `bin/mux` happens to exist on the machine running the suite.
  const previousNativeHook = process.env.RIFFET_NATIVE_HOOK;
  const previousMux = process.env.RIFFET_MUX;
  beforeEach(() => { process.env.RIFFET_NATIVE_HOOK = '0'; delete process.env.RIFFET_MUX; });
  afterEach(() => {
    if (previousNativeHook === undefined) delete process.env.RIFFET_NATIVE_HOOK;
    else process.env.RIFFET_NATIVE_HOOK = previousNativeHook;
    if (previousMux === undefined) delete process.env.RIFFET_MUX;
    else process.env.RIFFET_MUX = previousMux;
  });

  it('publishes the window the CLI states and forwards a status line the reader already had', async () => {
    const h = await makeHarness();
    await writeFile(join(h.profile.config.configDir as string, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: '~/.claude/scripts/statusline.py' } }));
    await h.open();
    await h.deliverSessionStart('default');
    const messages = h.listen();

    const overlay = JSON.parse(await readFile(flagValue(h.launches.at(-1)!.args, '--settings')!, 'utf8')) as { statusLine?: { type?: string; command?: string } };
    expect(overlay.statusLine?.type).toBe('command');
    expect(overlay.statusLine?.command).toMatch(/(?:statusline-cli\.mjs|\bstatusline\b)/);
    expect(overlay.statusLine?.command).toContain("--forward '~/.claude/scripts/statusline.py'");

    const sessionId = h.getSession().nativeSessionId;
    // A status line frame carries no `hook_event_name`; it is the CLI's own window and occupancy.
    expect(await h.deliver({ session_id: sessionId, model: { id: 'claude-opus-5-5' }, context_window: { context_window_size: 1_000_000, total_input_tokens: 274_244, used_percentage: 27 } })).toEqual({});
    expect(messages.filter(message => message.type === 'context').at(-1)).toEqual({
      type: 'context', context: { used: 274_244, size: 1_000_000, breakdown: [] },
    });

    // A frame that states no window leaves the meter alone instead of inventing a denominator,
    // and another session's frame is never this conversation's meter.
    await h.deliver({ session_id: sessionId, context_window: { total_input_tokens: 10 } });
    await h.deliver({ session_id: 'another-session', context_window: { context_window_size: 200_000, total_input_tokens: 5 } });
    expect(messages.filter(message => message.type === 'context')).toHaveLength(1);

    // `/compact` and a session's first frame both read zero, which clears the ring rather than
    // leaving the compacted occupancy on screen.
    await h.deliver({ session_id: sessionId, context_window: { context_window_size: 1_000_000, total_input_tokens: 0, current_usage: null } });
    expect(messages.filter(message => message.type === 'context').at(-1)).toEqual({
      type: 'context', context: { used: 0, size: 1_000_000, breakdown: [] },
    });
  });

  it('installs the collector without a forward target when the reader has no status line', async () => {
    const h = await makeHarness();
    await h.open();
    const overlay = JSON.parse(await readFile(flagValue(h.launches.at(-1)!.args, '--settings')!, 'utf8')) as { statusLine?: { command?: string } };
    expect(overlay.statusLine?.command).toMatch(/(?:statusline-cli\.mjs|\bstatusline\b)/);
    expect(overlay.statusLine?.command).not.toContain('--forward');
  });

  it('uses the native mux statusline prefix when the native hook is enabled and a mux is resolvable', async () => {
    // A tiny executable stands in for `riffet-mux`; only command-prefix resolution is under test.
    const fakeMux = join(root, `fake-riffet-mux-${randomUUID()}`);
    await writeFile(fakeMux, '#!/bin/sh\nexit 0\n');
    await chmod(fakeMux, 0o755);
    process.env.RIFFET_NATIVE_HOOK = '1';
    process.env.RIFFET_MUX = fakeMux;
    const h = await makeHarness();
    await h.open();
    const overlay = JSON.parse(await readFile(flagValue(h.launches.at(-1)!.args, '--settings')!, 'utf8')) as { statusLine?: { command?: string } };
    expect(overlay.statusLine?.command).toContain(`'${fakeMux}' statusline`);
    expect(overlay.statusLine?.command).not.toContain('statusline-cli.mjs');
  });

  it('prefers the status line of the project over the one in the reader’s own settings', async () => {
    const h = await makeHarness();
    await writeFile(join(h.profile.config.configDir as string, 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'user-bar' } }));
    await mkdir(join(h.host.getProject(h.getSession().projectId).cwd, '.claude'), { recursive: true });
    await writeFile(join(h.host.getProject(h.getSession().projectId).cwd, '.claude', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'project-bar' } }));
    await h.open();
    const overlay = JSON.parse(await readFile(flagValue(h.launches.at(-1)!.args, '--settings')!, 'utf8')) as { statusLine?: { command?: string } };
    expect(overlay.statusLine?.command).toContain("--forward 'project-bar'");
  });

  it('publishes the provider’s Auto check warning without changing the active permission', async () => {
    const h = await makeHarness();
    h.store.update({ approval: 'auto' });
    await h.open();
    await h.deliverSessionStart('auto');
    expect(h.adapter.status(h.host, h.getSession()).approvalWarning).toBeUndefined();
    await appendRows(h, { type: 'system', subtype: 'informational', uuid: 'auto-check', content: "Auto mode can't check actions in this session." });
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshTranscript(): Promise<void> }> }).runtimes.get(h.getSession().id)!;
    await runtime.refreshTranscript();
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({ approval: 'auto', approvalWarning: { en: expect.any(String) } });
    await h.deliverSessionStart('acceptEdits');
    expect(h.adapter.status(h.host, h.getSession()).approvalWarning).toBeUndefined();
  });

  it('publishes modelFallback from transcript refusal fallback or statusLine mismatch and clears it when reconfigured', async () => {
    const h = await makeHarness();
    h.store.update({ model: 'claude-opus-5-5[effort=high,fast=true]' });
    await h.open();
    await h.deliverSessionStart('default');
    const sessionId = h.getSession().nativeSessionId!;

    // Status line reporting a different concrete model surfaces modelFallback without overwriting session.model.
    await h.deliver({ session_id: sessionId, model: { id: 'claude-opus-5' }, context_window: { context_window_size: 200_000, total_input_tokens: 100 } });
    expect(h.adapter.status(h.host, h.getSession())).toMatchObject({
      model: 'claude-opus-5',
      modelFallback: { model: 'claude-opus-5', originalModel: 'claude-opus-5-5' },
    });
    expect(h.getSession().model).toBe('claude-opus-5-5[effort=high,fast=true]');

    // Switching the session to the fallback model or another concrete model clears the fallback warning.
    await commitPick(h, { model: 'claude-opus-5' });
    expect(h.adapter.status(h.host, h.getSession()).modelFallback).toBeUndefined();

    // Explicit `model_refusal_fallback` row preserves the explanation even after SessionStart / transcript refresh.
    h.store.update({ model: 'claude-opus-5-5[effort=high]', configPending: false });
    await appendRows(h,
      { type: 'system', subtype: 'model_refusal_fallback', uuid: 'fb-1', level: 'warning', trigger: 'refusal', scope: 'session', originalModel: 'claude-opus-5-5', fallbackModel: 'claude-opus-5', content: 'Opus 5 is answering instead.' },
      { type: 'assistant', uuid: 'a-fb', message: { id: 'm-fb', role: 'assistant', model: 'claude-opus-5', content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn' } },
    );
    const runtime = (h.adapter as unknown as { runtimes: Map<string, { refreshTranscript(): Promise<void> }> }).runtimes.get(h.getSession().id)!;
    await runtime.refreshTranscript();
    expect(h.adapter.status(h.host, h.getSession()).modelFallback).toEqual({
      model: 'claude-opus-5',
      originalModel: 'claude-opus-5-5',
      trigger: 'refusal',
      scope: 'session',
      reason: 'Opus 5 is answering instead.',
    });
  });
});

describe('Claude launch TUI mode', () => {
  it('defaults to fullscreen TUI in the --settings overlay when no settings file specifies tui', async () => {
    const h = await makeHarness();
    await h.open();
    const overlay = JSON.parse(await readFile(flagValue(h.launches.at(-1)!.args, '--settings')!, 'utf8')) as { tui?: string };
    expect(overlay.tui).toBe('fullscreen');
  });

  it('defers to an explicit tui preference in user or project settings', async () => {
    const userHarness = await makeHarness();
    await writeFile(join(userHarness.profile.config.configDir as string, 'settings.json'), JSON.stringify({ tui: 'default' }));
    await userHarness.open();
    const userOverlay = JSON.parse(await readFile(flagValue(userHarness.launches.at(-1)!.args, '--settings')!, 'utf8')) as { tui?: string };
    expect(userOverlay.tui).toBeUndefined();

    const projectHarness = await makeHarness();
    const projectCwd = projectHarness.host.getProject(projectHarness.getSession().projectId).cwd;
    await mkdir(join(projectCwd, '.claude'), { recursive: true });
    await writeFile(join(projectCwd, '.claude', 'settings.local.json'), JSON.stringify({ tui: 'default' }));
    await projectHarness.open();
    const projectOverlay = JSON.parse(await readFile(flagValue(projectHarness.launches.at(-1)!.args, '--settings')!, 'utf8')) as { tui?: string };
    expect(projectOverlay.tui).toBeUndefined();
  });

  it('ignores user settings tui when standing isolation excludes user settings', async () => {
    const { readConfiguredTui } = await import('./launch.js');
    const h = await makeHarness();
    const configDir = h.profile.config.configDir as string;
    const cwd = h.host.getProject(h.getSession().projectId).cwd;
    await writeFile(join(configDir, 'settings.json'), JSON.stringify({ tui: 'default' }));
    expect(await readConfiguredTui(configDir, cwd)).toBe('default');
    expect(await readConfiguredTui(configDir, cwd, { includeUser: false })).toBeUndefined();

    await mkdir(join(cwd, '.claude'), { recursive: true });
    await writeFile(join(cwd, '.claude', 'settings.json'), JSON.stringify({ tui: 'default' }));
    expect(await readConfiguredTui(configDir, cwd, { includeUser: false })).toBe('default');
  });
});

