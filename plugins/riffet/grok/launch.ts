import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { access, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseSelection } from '@contracts';
import type { AgentContext, AgentHost, AgentOpenResult } from '@riffet/plugin-api/experimental/agent';
import { installHookScript } from './bridge.js';
import { GROK_KEY_ENV, grokHome, grokLaunchConfig, grokProfileEnvironment, isBuiltinProvider, launchModels, parseGrokProfile, prepareGrokHome } from './config.js';
import { attach, changed, sessionRoot, writeLaunch, type Hub, type Launch } from './runtime.js';

export const GROK_ENV_MANAGED = ['GROK_HOME', 'GROK_DISABLE_AUTOUPDATER', 'DISABLE_TELEMETRY', 'RIFFET_GROK_BRIDGE', 'RIFFET_GROK_NONCE', GROK_KEY_ENV] as const;

/** Riffet's approval modes as `--permission-mode` takes them. */
export function grokPermissionMode(approval: string | undefined): string {
  if (approval === 'allowlist') return 'default';
  if (approval === 'unrestricted') return 'bypassPermissions';
  return 'auto';
}

export const hasAuth = (home: string) => access(join(home, 'auth.json')).then(() => true, () => false);
const hasStoredSession = (sessionsDir: string, id: string) => access(join(sessionsDir, id, 'session.sqlite')).then(() => true, () => false);

export function open(hub: Hub, host: AgentHost, context: AgentContext): Promise<AgentOpenResult> {
  const id = context.session.id;
  const existing = hub.opening.get(id) as Promise<AgentOpenResult> | undefined;
  if (existing) return existing;
  const task = openOnce(hub, host, context).finally(() => {
    if (hub.opening.get(id) === task) hub.opening.delete(id);
  });
  hub.opening.set(id, task);
  return task;
}

async function openOnce(hub: Hub, host: AgentHost, context: AgentContext): Promise<AgentOpenResult> {
  const sessionId = context.session.id;
  if (hub.closed) throw host.error('AGENT_BACKEND_CLOSED', 'Grok Build is disabled', 409);
  const running = await attach(hub, host, sessionId);
  if (running) {
    return { terminalId: running.launch.terminalId, nativeSessionId: running.launch.nativeSessionId, status: running.status };
  }
  const session = host.view.session(sessionId) ?? context.session;
  if (session.terminalId && host.view.terminal(session.terminalId)?.state !== 'exited') {
    throw host.error('GROK_LAUNCH_UNKNOWN', 'The existing Grok Build terminal could not be verified', 409);
  }
  const profile = parseGrokProfile(await grokLaunchConfig(host, context.profile));
  const home = grokHome(hub.stateDir, context.profile.id);
  if (isBuiltinProvider(profile) && !(await hasAuth(home))) {
    throw host.error('GROK_LOGIN_REQUIRED', 'Grok Build has no signed-in account for this provider; use a custom provider', 409);
  }
  const custom = !isBuiltinProvider(profile);
  let catalog: string[] = [];
  if (custom && !profile.enabledModels) {
    const served = await host.modelSources.models(context.profile.id, profile.apiProtocol).catch(() => undefined);
    catalog = (served ?? []).map(model => model.value);
  }
  const models = custom ? launchModels(profile, session.model, catalog) : [];
  const selected = (session.model ? parseSelection(session.model).model : undefined) ?? profile.defaultModel ?? models[0];
  if (custom && !selected) throw host.error('GROK_MODEL_REQUIRED', 'Choose a model for this Grok Build provider', 409);
  const hookScript = hub.hookScript ?? (hub.hookScript = await installHookScript(hub.stateDir));
  const prepared = await prepareGrokHome(hub.stateDir, context.profile.id, {
    profile,
    models,
    hook: { command: process.execPath, script: hookScript },
  });
  if (prepared.unshared.length) {
    throw host.error('GROK_SHARED_DIR_CONFLICT', `Grok Build already keeps its own ${prepared.unshared.join(' and ')} in ${prepared.home}; move them away so conversations can be shared`, 409);
  }
  const modelKey = selected ? (prepared.keys.get(parseSelection(selected).model) ?? parseSelection(selected).model) : undefined;

  const resumed = session.nativeSessionId;
  const nativeSessionId = resumed ?? randomUUID();
  // Persisted before the CLI starts: a launch that dies midway still resumes under the same id.
  if (!resumed) await host.setNativeSessionId(sessionId, nativeSessionId);
  const sessionsDir = join(prepared.home, 'agent-host', 'sessions');
  const resume = await hasStoredSession(sessionsDir, nativeSessionId);

  const nonce = randomBytes(24).toString('hex');
  const root = sessionRoot(hub, sessionId);
  const dropDir = join(root, 'hooks');
  await rm(dropDir, { recursive: true, force: true });
  await mkdir(dropDir, { recursive: true, mode: 0o700 });
  const args = [
    resume ? '--resume' : '--session-id', nativeSessionId,
    '--trust',
    ...(modelKey ? ['-m', modelKey] : []),
    '--permission-mode', grokPermissionMode(session.approval),
  ];
  const env = {
    GROK_HOME: prepared.home,
    GROK_DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    RIFFET_GROK_BRIDGE: dropDir,
    RIFFET_GROK_NONCE: nonce,
  };
  const marker = createHash('sha256').update(JSON.stringify({ root, nonce, command: profile.executable, args })).digest('hex');
  const terminal = await host.terminals.launch(sessionId, {
    command: profile.executable,
    args,
    env,
    ...grokProfileEnvironment(profile),
    cwd: context.project.cwd,
    launchMarker: marker,
    title: 'Grok',
    reuseLive: false,
  });
  try {
    const launch: Launch = {
      terminalId: terminal.id, epoch: terminal.epoch, nonce, marker, nativeSessionId, home: prepared.home, dropDir,
      ...(selected ? { model: parseSelection(selected).model } : {}), startedAt: Date.now(),
    };
    await writeLaunch(hub, sessionId, launch);
    await host.updateSession(sessionId, { terminalId: terminal.id });
  } catch (error) {
    // A pane nothing records would run unowned.
    await host.terminals.stop(terminal.id).catch(() => undefined);
    throw error;
  }
  const runtime = await attach(hub, host, sessionId);
  if (runtime) changed(hub, runtime);
  return { terminalId: terminal.id, nativeSessionId, status: runtime?.status ?? { phase: 'starting' } };
}
