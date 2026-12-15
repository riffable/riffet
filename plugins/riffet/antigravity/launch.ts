import { randomBytes } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { AGENT_CALL_BUDGET } from '@contracts';
import type { AgentContext, AgentHost, AgentOpenResult } from '@riffet/plugin-api/experimental/agent';
import { canonicalPath, isWithinPath, parseVersion, runProcess, samePathSync, versionAtLeast } from '@riffet/plugin-api/kit';
import { prepareBridge, readJson, writeJson } from './bridge.js';
import { sha } from './composer.js';
import { agyAppearanceTone, agyLaunchConfig, agyProfileEnvironment, agySelection, agySessionGeminiDir, agySessionLayout, parseAgyProfile, prepareAgySession, type AgyProfile, type PreparedAgySession } from './config.js';
import { attach } from './lifecycle.js';
import { mcpConfigPath, mcpServerName } from './mcp-scope.js';
import { agyLaunchModel, nativeModels } from './models.js';
import { AGY_SHARED_ROOT_MIN_VERSION, agyConversationId, agyRecord } from './protocol.js';
import { refresh, schedule } from './poll.js';
import { assertCurrent, epochOf, verifyOwnership, type Hub, type Launch } from './runtime.js';
import { prepareStandingGeminiDir } from './standing.js';

export const RIFFET_MCP_TIMEOUT_SECONDS = AGENT_CALL_BUDGET.mcpToolTimeoutSeconds;

export function open(hub: Hub, host: AgentHost, context: AgentContext): Promise<AgentOpenResult> {
  const id = context.session.id;
  const existing = hub.opening.get(id);
  if (existing) return existing;
  const task = openOnce(hub, host, context).finally(() => {
    if (hub.opening.get(id) === task) hub.opening.delete(id);
  });
  hub.opening.set(id, task);
  return task;
}

/** Writes this session's Riffet MCP server where this launch's agy reads it (see `mcpConfigPath`), or removes it when the host offers none. */
async function writeMcpConfig(host: AgentHost, sessionId: string, paths: PreparedAgySession): Promise<void> {
  const mcp = await host.riffetMcp(sessionId);
  const mcpPath = mcpConfigPath(paths);
  const trustedRoot = isWithinPath(resolve(paths.root), resolve(mcpPath)) ? paths.root : paths.bridgeDir;
  await mkdir(dirname(mcpPath), { recursive: true, mode: 0o700 });
  const mcpConfig = (await readJson(mcpPath, trustedRoot)) ?? {};
  const servers = agyRecord(mcpConfig.mcpServers) ? mcpConfig.mcpServers : {};
  const mcpName = mcpServerName(sessionId);
  if (mcp) {
    servers[mcpName] = {
      ...(agyRecord(servers[mcpName]) ? servers[mcpName] : {}),
      command: mcp.command,
      args: mcp.args,
      timeoutSeconds: RIFFET_MCP_TIMEOUT_SECONDS,
    };
  } else delete servers[mcpName];
  await writeJson(mcpPath, { ...mcpConfig, mcpServers: servers }, trustedRoot);
}

/**
 * A new agy process resumes the running conversations it finds in its data root. Before 1.5.25 that included ones
 * another live process was still running, which then ended as cancelled with a rewritten history.
 */
async function assertSharedRootSafe(hub: Hub, host: AgentHost, context: AgentContext, profile: AgyProfile, geminiDir: string): Promise<void> {
  const root = await canonicalPath(geminiDir);
  let shared = false;
  for (const session of host.view.sessions()) {
    if (session.id === context.session.id || !session.terminalId || host.view.terminal(session.terminalId)?.state === 'exited') continue;
    let other: string | undefined;
    try {
      other = agySessionGeminiDir(hub.stateDir, session.id);
    } catch {
      continue;
    }
    if (other && (await canonicalPath(other)) === root) {
      shared = true;
      break;
    }
  }
  if (!shared) return;
  const result = await runProcess(profile.executable, ['--version'], { cwd: context.project.cwd, timeoutMs: 5000, maxOutputBytes: 4096 }).catch(() => undefined);
  const version = parseVersion(result?.stdout);
  // An unreadable version is left to agy itself; only a known-affected one is stopped.
  if (!version || versionAtLeast(version, AGY_SHARED_ROOT_MIN_VERSION)) return;
  throw host.error(
    'AGY_UPDATE_REQUIRED',
    `Antigravity CLI ${version.text} can take over another running conversation. Update agy to ${AGY_SHARED_ROOT_MIN_VERSION} or later to run more than one at a time.`,
    409,
    { currentVersion: version.text, minimumVersion: AGY_SHARED_ROOT_MIN_VERSION, versionKnown: 'yes' },
  );
}

function canInheritMemberOnboarding(hub: Hub, host: AgentHost, context: AgentContext, memberRoot: string, sourceDir: string): boolean {
  const memberId = context.session.agentMemberId ?? context.project.agentMemberId;
  return !host.view.sessions().some(session => {
    if (session.projectId !== context.project.id && (
      !memberId || (session.agentMemberId ?? host.view.project(session.projectId)?.agentMemberId) !== memberId
    )) return false;
    const layout = agySessionLayout(hub.stateDir, session.id);
    if (!layout || !samePathSync(layout.geminiDir, memberRoot)) return false;
    return (session.backendProfileId ?? 'default') !== context.profile.id
      || !layout.sourceDir
      || !samePathSync(layout.sourceDir, sourceDir)
      || Boolean(session.terminalId && host.view.terminal(session.terminalId)?.state !== 'exited');
  });
}

async function openOnce(hub: Hub, host: AgentHost, context: AgentContext): Promise<AgentOpenResult> {
  if (hub.closed) throw host.error('AGENT_BACKEND_CLOSED', 'Antigravity is disabled', 409);
  let runtime = await attach(hub, host, context);
  const epoch = epochOf(hub, context.session.id);
  if (hub.closed) throw host.error('AGENT_BACKEND_CLOSED', 'Antigravity is disabled', 409);
  if (runtime) {
    await verifyOwnership(host, runtime);
    // An explicit open is the retry of a failed runtime: polling resumes once ownership holds again.
    if (runtime.failure) {
      runtime.failure = undefined;
      await refresh(hub, runtime);
      schedule(hub, runtime);
    }
    return {
      terminalId: runtime.launch.terminalId,
      nativeSessionId: host.view.session(context.session.id)?.nativeSessionId,
      status: runtime.status,
    };
  }
  if (context.session.terminalId && host.view.terminal(context.session.terminalId)?.state !== 'exited') {
    throw host.error('AGY_LAUNCH_UNKNOWN', 'The existing Antigravity terminal could not be verified', 409);
  }
  const config = await agyLaunchConfig(host, context.profile);
  const profile = parseAgyProfile(config);
  const standing = host.standing?.launch(context.project, context.session);
  const preparedStanding = standing
    ? prepareStandingGeminiDir({
        stateDir: hub.stateDir,
        cwd: context.project.cwd,
        launch: standing,
        isBackgroundRun: Boolean(standing.allow),
      })
    : undefined;
  const selection = agySelection(context.session.model ?? (typeof config.defaultModel === 'string' ? config.defaultModel : undefined));
  const model = agyLaunchModel(selection, selection ? await nativeModels(hub, profile) : [], profile);
  const paths = await prepareAgySession({
    stateDir: hub.stateDir,
    sessionId: context.session.id,
    projectCwd: context.project.cwd,
    profile,
    ...(preparedStanding ? {
      geminiDirOverride: preparedStanding.standingDir,
      canInheritMemberOnboarding: () => canInheritMemberOnboarding(hub, host, context, preparedStanding.standingDir, profile.sourceDir),
    } : {}),
    model: context.session.model,
    ...(model.custom ? { customModel: model.custom } : {}),
    mode: context.session.mode,
    approval: context.session.approval,
    ...(context.session.terminalAppearance ? { appearance: context.session.terminalAppearance } : {}),
  });
  await assertSharedRootSafe(hub, host, context, profile, paths.geminiDir);
  const nonce = randomBytes(24).toString('hex');
  await prepareBridge(paths, nonce, preparedStanding?.guard);
  await writeMcpConfig(host, context.session.id, paths);
  const token = randomBytes(32).toString('base64url');
  const args = [
    `--gemini_dir=${paths.geminiDir}`,
    `--csrf_token=${token}`,
    '--settings',
    paths.settingsPath,
    '--add-dir',
    paths.bridgeDir,
    '--log-file',
    paths.logPath,
  ];
  if (preparedStanding) {
    for (const dir of preparedStanding.extraDirs) args.push('--add-dir', dir);
  }
  if (model.model) args.push('--model', model.model);
  if (model.effort) args.push('--effort', model.effort);
  if (context.session.nativeSessionId) args.push('--conversation', agyConversationId(context.session.nativeSessionId));
  const marker = sha(
    JSON.stringify({ root: paths.root, nonce, command: profile.executable, project: await realpath(context.project.cwd) }),
  );
  assertCurrent(hub, context.session.id, epoch);
  // Keep this temporary startup guard installed until `attach` replaces it with the real `validateMcp`;
  // `bindRiffetMcp` disposes by validator reference, so `unbind()` in `finally` is a no-op once attached.
  const unbind = host.bindRiffetMcp(context.session.id, async () => {
    throw new Error('Antigravity is starting');
  });
  try {
    const terminal = await host.terminals.launch(context.session.id, {
      command: profile.executable,
      args,
      ...agyProfileEnvironment(profile),
      cwd: context.project.cwd,
      launchMarker: marker,
      title: 'Antigravity',
      reuseLive: false,
    });
    try {
      if (hub.closed || epochOf(hub, context.session.id) !== epoch) {
        throw host.error('AGENT_BACKEND_CLOSED', 'Antigravity launch was cancelled', 409);
      }
      const appearanceTone = agyAppearanceTone(context.session.terminalAppearance);
      const launch: Launch = {
        config: { model: context.session.model, mode: context.session.mode, approval: context.session.approval },
        ...(model.model && model.labels.length ? { requestedModel: { id: model.model, labels: model.labels } } : {}),
        configRevision: context.session.configRevision,
        ...(appearanceTone ? { appearanceTone } : {}),
        ...paths,
        command: profile.executable,
        args,
        nonce,
        token,
        marker,
        terminalId: terminal.id,
        epoch: terminal.epoch,
        startedAt: Date.now() - 1000,
      };
      await writeJson(join(paths.root, 'launch.json'), launch, paths.root);
      assertCurrent(hub, context.session.id, epoch);
      await host.updateSession(context.session.id, { terminalId: terminal.id });
    } catch (error) {
      // A pane nothing records would run agy unowned: no runtime polls it and the next launch starts another.
      await host.terminals.stop(terminal.id).catch(() => undefined);
      throw error;
    }
    assertCurrent(hub, context.session.id, epoch);
    runtime = await attach(hub, host, { ...context, session: await host.session(context.session.id) });
    return {
      terminalId: terminal.id,
      ...(context.session.nativeSessionId ? { nativeSessionId: context.session.nativeSessionId } : {}),
      status: runtime?.status ?? { phase: 'starting' as const },
    };
  } finally {
    unbind();
  }
}
