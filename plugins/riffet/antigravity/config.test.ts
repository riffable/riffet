import { lstat, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as kit from '@riffet/plugin-api/kit';
import { agyProfileEnvironment, agySelection, agySessionGeminiDir, agyToolPermission, parseAgyProfile, prepareAgySession, rememberPermission } from './config.js';
import { agyLaunchModel, parseAgyModels } from './models.js';
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'riffet-agy-config-'));
  roots.push(root);
  const source = join(root, 'source');
  const project = join(root, 'project');
  await mkdir(source);
  await mkdir(project);
  const put = async (name: string, value: unknown) => {
    const path = join(source, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  };
  return {
    root,
    source,
    project,
    put,
    input: () => ({
      stateDir: join(root, 'state'),
      projectCwd: project,
      sessionId: 'session-1',
      profile: parseAgyProfile({ sourceDir: source }),
    }),
  };
}

function versionResult(version: string): kit.ProcessResult {
  const stdout = `${version}\n`;
  return {
    code: 0, stdout, stderr: '', stdoutData: Buffer.from(stdout), stderrData: Buffer.alloc(0),
    timedOut: false, truncated: false,
  };
}

describe('Antigravity saved permissions', () => {
  it('adds a grant to the settings a dotfile link points to, once, and leaves other shapes alone', async () => {
    const f = await fixture();
    const managed = join(f.root, 'dotfiles', 'agy-settings.json');
    await mkdir(dirname(managed), { recursive: true });
    await writeFile(managed, JSON.stringify({ colorScheme: 'dark', permissions: { allow: ['command(printf)'], deny: ['command(rm)'] } }));
    await mkdir(join(f.source, 'antigravity-cli'), { recursive: true });
    await symlink(managed, join(f.source, 'antigravity-cli', 'settings.json'));
    await rememberPermission(f.source, 'command(sleep)');
    await rememberPermission(f.source, 'command(sleep)');
    expect((await lstat(join(f.source, 'antigravity-cli', 'settings.json'))).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(managed, 'utf8'))).toEqual({
      colorScheme: 'dark',
      permissions: { allow: ['command(printf)', 'command(sleep)'], deny: ['command(rm)'] },
    });
    await writeFile(managed, JSON.stringify({ permissions: { allow: 'command(*)' } }));
    await expect(rememberPermission(f.source, 'command(sleep)')).rejects.toThrow();
    expect(JSON.parse(await readFile(managed, 'utf8'))).toEqual({ permissions: { allow: 'command(*)' } });
  });
});

describe('Antigravity launch configuration', () => {
  it('keeps profile credentials out of serialization and rejects ambiguous provider settings', () => {
    const profile = parseAgyProfile({
      apiEndpoint: 'http://127.0.0.1:18080/prefix/',
      apiProtocol: 'google-generative-ai',
      apiKey: 'fixture-private-key',
    });
    expect(JSON.stringify(profile)).not.toContain('fixture-private-key');
    expect(profile.apiEndpoint).toBe('http://127.0.0.1:18080/prefix');
    expect(agyProfileEnvironment(profile)).toEqual({
      env: { GOOGLE_GEMINI_BASE_URL: 'http://127.0.0.1:18080/prefix', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      secretEnv: { GEMINI_API_KEY: 'fixture-private-key' },
    });
    expect(agyProfileEnvironment(parseAgyProfile({ disableAutoUpdate: false }))).toEqual({ env: {}, secretEnv: {} });
    for (const config of [
      { apiProtocol: 'openai' },
      { apiEndpoint: 'http://127.0.0.1:18080' },
      { apiKey: 'a\nb' },
      { apiEndpoint: 'https://u:p@host', apiKey: 'key' },
      { apiEndpoint: 'https://host?key=secret', apiKey: 'key' },
      { sourceDir: '../native' },
    ])
      expect(() => parseAgyProfile(config)).toThrow();
    expect(() => agySelection('custom[effort=extreme]')).toThrow();
    expect(() => agySelection('custom[speed=fast]')).toThrow();
  });
  it('starts agy on the selected model: a built-in variant, or a gateway id registered as a custom model', () => {
    const native = parseAgyModels(
      'Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\ngemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)\n',
    );
    const key = { hasApiKey: true };
    // agy refuses --effort next to a variant id, so the effort picks the variant.
    expect(agyLaunchModel(agySelection('gemini-3.8-flash-high[effort=medium]'), native, key)).toEqual({
      model: 'gemini-3.8-flash-medium',
      labels: ['Gemini 3.8 Flash (Medium)'],
    });
    // An id agy does not know would make it fall back to its default model; xhigh is refused for custom models.
    expect(agyLaunchModel(agySelection('gemini-4-hydrogen-sonar[effort=high]'), native, key)).toEqual({
      model: 'gemini-4-hydrogen-sonar',
      effort: 'high',
      custom: 'gemini-4-hydrogen-sonar',
      labels: ['gemini-4-hydrogen-sonar'],
    });
    expect(agyLaunchModel(agySelection('gemini-4-hydrogen-sonar[effort=xhigh]'), native, key).effort).toBeUndefined();
    expect(agyLaunchModel(agySelection('gemini-4-hydrogen-sonar'), native, { hasApiKey: false }).custom).toBeUndefined();
  });
  it('runs new sessions on the provider data root without writing the user settings', async () => {
    const f = await fixture();
    await f.put('antigravity-cli/settings.json', {
      colorScheme: 'dark',
      model: 'Saved model',
      trustedWorkspaces: ['/elsewhere'],
      customModelsConfig: { customModels: { mine: { modelName: 'mine' } } },
    });
    const original = await readFile(join(f.source, 'antigravity-cli/settings.json'), 'utf8');
    const first = await prepareAgySession({ ...f.input(), mode: 'plan', approval: 'allowlist', customModel: 'gateway-model' });
    const canonicalSource = await realpath(f.source);
    expect(first.geminiDir).toBe(canonicalSource);
    const overlay = JSON.parse(await readFile(first.settingsPath, 'utf8'));
    // Only Riffet's own choices: everything else, including a model saved by /model, stays agy's to read.
    expect(overlay).toEqual({
      trustedWorkspaces: [...new Set(['/elsewhere', f.project, await realpath(f.project)])],
      customModelsConfig: { customModels: { mine: { modelName: 'mine' }, 'gateway-model': { modelName: 'gateway-model' } } },
      queuedMessages: 'queue',
      altScreenMode: 'always',
      showFeedbackSurvey: false,
      agentMode: 'plan',
      toolPermission: 'request-review',
    });
    expect((await stat(first.settingsPath)).mode & 0o777).toBe(0o600);
    expect(await readFile(join(f.source, 'antigravity-cli', 'settings.json'), 'utf8')).toBe(original);
    await expect(stat(join(first.root, 'native'))).rejects.toMatchObject({ code: 'ENOENT' });
    const second = await prepareAgySession(f.input());
    expect(second.geminiDir).toBe(canonicalSource);
    expect(second.bridgeDir).toBe(first.bridgeDir);
    expect(second.settingsPath).not.toBe(first.settingsPath);
    expect(agySessionGeminiDir(f.input().stateDir, 'session-1')).toBe(canonicalSource);
  });
  it('aligns a conflicting user colorScheme to the terminal appearance without modifying user settings', async () => {
    const f = await fixture();
    const dark = { foreground: '#d2d4d7', background: '#141416' };
    const light = { foreground: '#24292f', background: '#ffffff' };
    await f.put('antigravity-cli/settings.json', { colorScheme: 'colorblind-friendly light' });
    const original = await readFile(join(f.source, 'antigravity-cli/settings.json'), 'utf8');
    const onDark = await prepareAgySession({ ...f.input(), appearance: dark });
    expect(JSON.parse(await readFile(onDark.settingsPath, 'utf8')).colorScheme).toBe('colorblind-friendly dark');
    const onLight = await prepareAgySession({ ...f.input(), appearance: light });
    expect(JSON.parse(await readFile(onLight.settingsPath, 'utf8')).colorScheme).toBeUndefined();
    await f.put('antigravity-cli/settings.json', { colorScheme: 'tokyo night' });
    const tokyoOnLight = await prepareAgySession({ ...f.input(), appearance: light });
    expect(JSON.parse(await readFile(tokyoOnLight.settingsPath, 'utf8')).colorScheme).toBe('light');
    await f.put('antigravity-cli/settings.json', { colorScheme: 'terminal' });
    const terminalOnDark = await prepareAgySession({ ...f.input(), appearance: dark });
    expect(JSON.parse(await readFile(terminalOnDark.settingsPath, 'utf8')).colorScheme).toBeUndefined();
    await f.put('antigravity-cli/settings.json', { colorScheme: 'colorblind-friendly light' });
    expect(await readFile(join(f.source, 'antigravity-cli/settings.json'), 'utf8')).toBe(original);
  });
  it('resumes a session started before native history on its private root', async () => {
    const f = await fixture();
    const state = join(f.root, 'state');
    const root = join(state, 'sessions', 'session-1');
    await mkdir(join(root, 'native', 'antigravity-cli'), { recursive: true });
    await writeFile(join(root, 'initialized.json'), JSON.stringify({ version: 1, projectCwd: await realpath(f.project), sourceDir: f.source }));
    await writeFile(join(root, 'native', 'antigravity-cli', 'settings.json'), JSON.stringify({ colorScheme: 'light', model: 'Private model' }));
    const prepared = await prepareAgySession(f.input());
    expect(prepared.geminiDir).toBe(join(await realpath(state), 'sessions', 'session-1', 'native'));
    expect(JSON.parse(await readFile(prepared.settingsPath, 'utf8'))).toMatchObject({ colorScheme: 'light', model: 'Private model' });
    expect(JSON.parse(await readFile(join(prepared.geminiDir, 'antigravity-cli', 'settings.json'), 'utf8')).trustedWorkspaces).toContain(
      await realpath(f.project),
    );
    expect(agySessionGeminiDir(state, 'session-1')).toBe(join(state, 'sessions', 'session-1', 'native'));
  });
  it('enables the terminal sandbox for a Sandbox launch and restores the native setting on later launches', async () => {
    const f = await fixture();
    await f.put('antigravity-cli/settings.json', { enableTerminalSandbox: false, permissions: { ask: ['command(git push)'] } });
    for (const approval of ['proceed-in-sandbox', 'auto-review', 'request-review']) {
      const launch = await prepareAgySession({ ...f.input(), mode: 'agent', approval });
      const settings = JSON.parse(await readFile(launch.settingsPath, 'utf8'));
      expect(settings).toMatchObject({
        agentMode: '',
        toolPermission: approval === 'request-review' ? 'request-review' : 'proceed-in-sandbox',
      });
      expect(settings.enableTerminalSandbox).toBe(approval === 'request-review' ? undefined : true);
    }
  });
  it('refuses linked session state', async () => {
    const f = await fixture();
    const sessionParent = join(f.root, 'state', 'sessions');
    await mkdir(sessionParent, { recursive: true });
    await rm(sessionParent, { recursive: true });
    await symlink(f.project, sessionParent);
    await expect(prepareAgySession(f.input())).rejects.toThrow('unsafe');
  });
  it('binds session state to the original workspace', async () => {
    const f = await fixture();
    await prepareAgySession(f.input());
    const other = join(f.root, 'other');
    await mkdir(other);
    await expect(prepareAgySession({ ...f.input(), projectCwd: other })).rejects.toThrow('another');
    await expect(prepareAgySession({ ...f.input(), sessionId: '../escape' })).rejects.toThrow('identity');
    await expect(prepareAgySession({ ...f.input(), stateDir: join(f.project, 'state') })).rejects.toThrow('outside');
  });
  it('maps dontAsk approval, isolates standing geminiDirOverride, and prunes stale launches', async () => {
    expect(agyToolPermission('dontAsk')).toBe('always-proceed');
    const f = await fixture();
    await f.put('antigravity-cli/settings.json', {
      trustedWorkspaces: ['/owner-only'],
      statusLine: { command: 'echo owner' },
      useG1Credits: true,
    });
    const standingDir = join(f.root, 'standing-member');
    await mkdir(join(standingDir, 'antigravity-cli'), { recursive: true });
    const prepared = await prepareAgySession({
      ...f.input(),
      geminiDirOverride: standingDir,
      approval: 'dontAsk',
    });
    expect(prepared.geminiDir).toBe(await realpath(standingDir));
    const settings = JSON.parse(await readFile(prepared.settingsPath, 'utf8'));
    expect(settings.toolPermission).toBe('always-proceed');
    expect(settings.trustedWorkspaces).not.toContain('/owner-only');
    expect(settings.statusLine).toBeUndefined();
    expect(settings.useG1Credits).toBe(true);
    expect(agySessionGeminiDir(f.input().stateDir, 'session-1')).toBe(await realpath(standingDir));

    // Create 10 launches in sequence and verify stale launch dirs are pruned to 8.
    for (let i = 0; i < 10; i++) {
      await prepareAgySession({ ...f.input(), geminiDirOverride: standingDir });
    }
    const launches = await readdir(join(prepared.root, 'launches'));
    expect(launches.length).toBeLessThanOrEqual(8);
  });
  it('inherits completed setup for a fresh or untouched member cache under the same profile', async () => {
    vi.stubEnv('AGY_ADC_AUTH', undefined);
    const f = await fixture();
    const executable = join(f.root, 'agy');
    const version = vi.spyOn(kit, 'runProcess').mockResolvedValue(versionResult('1.5.18'));
    const cache = join('antigravity-cli', 'cache', 'onboarding.json');
    const done = { onboardingComplete: true, consumerOnboardingComplete: true, enterpriseOnboardingComplete: false };
    const untouched = { onboardingComplete: false, consumerOnboardingComplete: false, enterpriseOnboardingComplete: false };
    const partial = { ...untouched, consumerOnboardingComplete: true };
    const future = { ...untouched, termsVersion: 2 };
    await f.put(cache, done);
    for (const [sessionId, initial, eligible, expected] of [
      ['fresh', undefined, true, done],
      ['untouched', untouched, true, done],
      ['completed', done, true, done],
      ['partial', partial, true, partial],
      ['future', future, true, future],
      ['other-profile', untouched, false, untouched],
    ] as const) {
      const geminiDirOverride = join(f.input().stateDir, 'standing', sessionId);
      const target = join(geminiDirOverride, cache);
      await mkdir(dirname(target), { recursive: true });
      if (initial) await writeFile(target, JSON.stringify(initial));
      const canInheritMemberOnboarding = vi.fn(() => eligible);
      await prepareAgySession({
        ...f.input(), sessionId, geminiDirOverride, canInheritMemberOnboarding,
        profile: parseAgyProfile({ executable, sourceDir: f.source }),
      });
      expect(JSON.parse(await readFile(target, 'utf8'))).toEqual(expected);
      expect(canInheritMemberOnboarding).toHaveBeenCalledTimes(initial === undefined || initial === untouched ? 1 : 0);
    }
    expect(JSON.parse(await readFile(join(f.source, cache), 'utf8'))).toEqual(done);

    // A native Google Cloud selection belongs to its own configuration root.
    await f.put('antigravity-cli/settings.json', { gcp: { projectId: 'another-project' } });
    const geminiDirOverride = join(f.input().stateDir, 'standing', 'keyring-member');
    const canInheritMemberOnboarding = vi.fn(() => true);
    await prepareAgySession({
      ...f.input(), sessionId: 'keyring-member', geminiDirOverride, canInheritMemberOnboarding,
      profile: parseAgyProfile({ executable, sourceDir: f.source }),
    });
    await expect(readFile(join(geminiDirOverride, cache), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(canInheritMemberOnboarding).not.toHaveBeenCalled();
    expect(version).toHaveBeenCalledWith(executable, ['--version'], expect.objectContaining({ cwd: await realpath(f.project) }));
  });

  it('finishes onboarding inheritance once before preparing concurrent topics of the same member', async () => {
    const f = await fixture();
    const executable = join(f.root, 'agy');
    const version = vi.spyOn(kit, 'runProcess').mockResolvedValue(versionResult('1.5.18'));
    const cache = join('antigravity-cli', 'cache', 'onboarding.json');
    const done = { onboardingComplete: true, consumerOnboardingComplete: true, enterpriseOnboardingComplete: false };
    const geminiDirOverride = join(f.input().stateDir, 'standing', 'member');
    await mkdir(geminiDirOverride, { recursive: true });
    await f.put(cache, done);
    const canInheritMemberOnboarding = vi.fn(() => true);
    const input = {
      ...f.input(), geminiDirOverride, canInheritMemberOnboarding,
      profile: parseAgyProfile({ executable, sourceDir: f.source, apiKey: 'test-key' }),
    };
    await Promise.all([
      prepareAgySession({ ...input, sessionId: 'topic-1' }),
      prepareAgySession({ ...input, sessionId: 'topic-2' }),
    ]);
    expect(JSON.parse(await readFile(join(geminiDirOverride, cache), 'utf8'))).toEqual(done);
    expect(canInheritMemberOnboarding).toHaveBeenCalledTimes(1);
    version.mockResolvedValue(versionResult('1.5.17'));
    const olderRoot = join(f.input().stateDir, 'standing', 'older-member');
    await mkdir(olderRoot);
    await prepareAgySession({ ...input, sessionId: 'older-topic', geminiDirOverride: olderRoot });
    await expect(readFile(join(olderRoot, cache), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    version.mockResolvedValue(versionResult('1.5.18'));
    const externalRoot = join(f.root, 'other-native-root');
    const linkedRoot = join(f.input().stateDir, 'standing', 'linked');
    await mkdir(externalRoot);
    await symlink(externalRoot, linkedRoot);
    await prepareAgySession({ ...input, sessionId: 'linked-topic', geminiDirOverride: linkedRoot });
    await expect(readFile(join(externalRoot, cache), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(canInheritMemberOnboarding).toHaveBeenCalledTimes(1);
  });

  it('seeds onboarding for verified API-key profiles without an owner cache, and leaves unverified versions to the CLI', async () => {
    const f = await fixture();
    const executable = join(f.root, 'agy');
    const version = vi.spyOn(kit, 'runProcess').mockResolvedValue(versionResult('1.5.22'));
    const cache = join('antigravity-cli', 'cache', 'onboarding.json');
    const expected = { onboardingComplete: true, consumerOnboardingComplete: true, enterpriseOnboardingComplete: false };
    const untouched = { onboardingComplete: false, consumerOnboardingComplete: false, enterpriseOnboardingComplete: false };

    // Standing member with an API key when owner sourceDir does not even exist yet.
    const missingSource = join(f.root, 'missing-owner-gemini');
    const memberRoot = join(f.input().stateDir, 'standing', 'api-member');
    await mkdir(dirname(join(memberRoot, cache)), { recursive: true });
    await writeFile(join(memberRoot, cache), JSON.stringify(untouched));
    await prepareAgySession({
      ...f.input(),
      sessionId: 'api-member',
      geminiDirOverride: memberRoot,
      canInheritMemberOnboarding: () => true,
      profile: parseAgyProfile({ executable, sourceDir: missingSource, apiKey: 'test-key' }),
    });
    expect(JSON.parse(await readFile(join(memberRoot, cache), 'utf8'))).toEqual(expected);

    // Regular session with an API key on a fresh sourceDir.
    await prepareAgySession({
      ...f.input(),
      sessionId: 'api-regular',
      profile: parseAgyProfile({ executable, sourceDir: f.source, apiKey: 'test-key' }),
    });
    expect(JSON.parse(await readFile(join(f.source, cache), 'utf8'))).toEqual(expected);

    // Untested future CLI version stays conservative and does not seed onboarding.
    version.mockResolvedValue(versionResult('1.7.0'));
    const futureSource = join(f.root, 'future-source');
    await mkdir(futureSource);
    await prepareAgySession({
      ...f.input(),
      sessionId: 'api-future',
      profile: parseAgyProfile({ executable, sourceDir: futureSource, apiKey: 'test-key' }),
    });
    await expect(readFile(join(futureSource, cache), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('canonicalizes symlinked stateDir, sourceDir, and geminiDirOverride while still rejecting symlinks below stateRoot', async () => {
    const f = await fixture();
    const realHome = join(f.root, 'data00-home');
    const linkedHome = join(f.root, 'home-link');
    const realSource = join(realHome, '.gemini');
    const linkedSource = join(linkedHome, '.gemini');
    const linkedState = join(linkedHome, 'state');
    const linkedStanding = join(linkedState, 'standing', 'member-1');
    await mkdir(realSource, { recursive: true });
    await symlink(realHome, linkedHome);

    const profile = parseAgyProfile({ sourceDir: linkedSource });
    expect(profile.sourceDir).toBe(await realpath(realSource));

    // Pre-existing initialized.json saved with logical paths before canonicalization still matches.
    const sessionDir = join(realHome, 'state', 'sessions', 'symlink-session');
    await mkdir(sessionDir, { recursive: true });
    await writeFile(join(sessionDir, 'initialized.json'), JSON.stringify({
      version: 2,
      projectCwd: f.project,
      sourceDir: linkedSource,
      geminiDir: linkedStanding,
    }));

    const prepared = await prepareAgySession({
      stateDir: linkedState,
      projectCwd: f.project,
      sessionId: 'symlink-session',
      profile,
      geminiDirOverride: linkedStanding,
    });
    const canonicalHome = await realpath(realHome);
    expect(prepared.root).toBe(join(canonicalHome, 'state', 'sessions', 'symlink-session'));
    expect(prepared.geminiDir).toBe(join(canonicalHome, 'state', 'standing', 'member-1'));

    // A symlink inside managed stateDir is still rejected even when stateDir sits under a symlinked ancestor.
    const linkedSessionDir = join(realHome, 'state', 'sessions', 'linked-session');
    await symlink(f.project, linkedSessionDir);
    await expect(prepareAgySession({
      stateDir: linkedState,
      projectCwd: f.project,
      sessionId: 'linked-session',
      profile,
    })).rejects.toThrow('unsafe');
  });
});
