import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AppError } from '../../errors.js';
import type { NativeBackendHost } from '../types.js';
import type { PiTerminalConnection } from './binding.js';
import { createPiTranscript, findPiTranscript, piSessionEnvOverride } from './history.js';
import { piLaunchCommand, piProfileAgentDir } from './models.js';
import { piProviderExtension, piRiffetMcpExtension } from './provider.js';
import { notify, str, type PiConversation, type PiDesired } from './runtime-shared.js';

// Pi's pi-ai env-api-keys.ts and provider docs, including ambient provider credentials.
const PI_CREDENTIAL_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_OAUTH_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN_FILE', 'ANT_LING_API_KEY', 'OPENAI_API_KEY', 'AZURE_OPENAI_API_KEY',
  'DEEPSEEK_API_KEY', 'NVIDIA_API_KEY', 'GEMINI_API_KEY', 'COPILOT_GITHUB_TOKEN',
  'MISTRAL_API_KEY', 'GROQ_API_KEY', 'CEREBRAS_API_KEY', 'XAI_API_KEY', 'OPENROUTER_API_KEY',
  'AI_GATEWAY_API_KEY', 'ZAI_API_KEY', 'ZAI_CODING_CN_API_KEY', 'OPENCODE_API_KEY', 'RADIUS_API_KEY',
  'TYPESAFE_API_KEY', 'HF_TOKEN', 'FIREWORKS_API_KEY', 'TOGETHER_API_KEY', 'BASETEN_API_KEY',
  'KIMI_API_KEY', 'META_API_KEY', 'MINIMAX_API_KEY', 'MINIMAX_CN_API_KEY', 'MOONSHOT_API_KEY',
  'QWEN_TOKEN_PLAN_API_KEY', 'QWEN_TOKEN_PLAN_CN_API_KEY',
  'QWEN_TOKEN_PLAN_TEAM_API_KEY', 'QWEN_TOKEN_PLAN_TEAM_CN_API_KEY',
  'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY', 'QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY',
  'XIAOMI_API_KEY', 'XIAOMI_TOKEN_PLAN_CN_API_KEY', 'XIAOMI_TOKEN_PLAN_AMS_API_KEY',
  'XIAOMI_TOKEN_PLAN_SGP_API_KEY', 'CLOUDFLARE_API_KEY', 'CLOUDFLARE_AI_GATEWAY_TOKEN',
  'GOOGLE_CLOUD_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_SHARED_CREDENTIALS_FILE',
] as const;

/** Provider routing and ambient credential metadata also used by other terminal programs. */
const PI_PROVIDER_ENV = [
  'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_ORGANIZATION_ID', 'ANTHROPIC_SERVICE_ACCOUNT_ID', 'ANTHROPIC_WORKSPACE_ID',
  'AZURE_OPENAI_BASE_URL', 'AZURE_OPENAI_RESOURCE_NAME', 'AZURE_OPENAI_DEPLOYMENT_NAME_MAP', 'AZURE_OPENAI_API_VERSION',
  'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_AI_GATEWAY_ID',
  'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION',
  'AWS_PROFILE', 'AWS_ROLE_ARN', 'AWS_ROLE_SESSION_NAME', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_CONFIG_FILE',
  'PI_OFFLINE', 'PI_SKIP_VERSION_CHECK',
] as const;

function processEnvironment(names: readonly string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of names) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  return env;
}

function environment(state: PiConversation, profile = state.profile): Record<string, string> {
  return {
    ...processEnvironment(PI_PROVIDER_ENV),
    PI_CODING_AGENT_DIR: piProfileAgentDir(profile),
    // tmux can outlive the service and inherit an old override. An empty value clears it.
    PI_CODING_AGENT_SESSION_DIR: piSessionEnvOverride(state.project.cwd) ?? '',
  };
}

export function piLaunchKey(state: PiConversation, profile = state.profile): string {
  return createHash('sha256').update(JSON.stringify([
    resolve(state.project.cwd), profile.id, profile.config, piLaunchCommand(profile), environment(state, profile), processEnvironment(PI_CREDENTIAL_ENV),
  ])).digest('hex');
}

async function sessionPath(host: NativeBackendHost, state: PiConversation, cwd: string, signal: AbortSignal): Promise<string> {
  const configDir = str(state.profile.config.configDir);
  const id = state.nativeSessionId;
  if (id) {
    const file = await findPiTranscript(id, cwd, configDir);
    if (!file) throw new AppError('NATIVE_SESSION_NOT_FOUND', 'Pi has no stored session for this conversation.', 409);
    return file;
  }

  // Write the header before binding the id. Even a managed pane that exits before its first
  // message has a durable native session. A missing pre-existing id is never treated as new.
  const created = await createPiTranscript(cwd, configDir);
  try {
    signal.throwIfAborted();
    const session = host.getSession(state.workbenchSessionId);
    if (session.archivedAt || session.terminalHold || session.nativeSessionId) {
      throw new AppError('NATIVE_LAUNCH_ABORTED', 'The Pi conversation changed before launch.', 409);
    }
    state.session = host.setNativeSessionId(state.workbenchSessionId, created.nativeSessionId);
    state.nativeSessionId = created.nativeSessionId;
    notify(state, { type: 'session', session: state.session });
    return created.path;
  } catch (error) {
    await rm(created.path, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function launchPiTerminal(
  host: NativeBackendHost,
  state: PiConversation,
  stateDir: string | undefined,
  desired: PiDesired,
  signal: AbortSignal,
): Promise<PiTerminalConnection> {
  const cwd = resolve(state.project.cwd);
  const profile = state.profile;
  const launch = piLaunchCommand(profile);
  const env = environment(state, profile);
  const secretEnv = processEnvironment(PI_CREDENTIAL_ENV);
  const launchKey = piLaunchKey(state, profile);
  const file = await sessionPath(host, state, cwd, signal);
  signal.throwIfAborted();
  const extensionDir = stateDir ?? join(tmpdir(), 'riffet-pi-runtime');
  const providerExtension = await piProviderExtension(profile, extensionDir, signal);
  const riffetMcp = host.riffetMcp?.server(state.workbenchSessionId);
  const riffetExtension = riffetMcp ? await piRiffetMcpExtension(riffetMcp, extensionDir) : undefined;
  signal.throwIfAborted();
  state.failure = undefined;
  return await state.terminal.launch(state.session, state.project, profile, {
    command: launch.command,
    args: [
      ...launch.args, '--session', file,
      ...(desired.provider ? ['--provider', desired.provider] : []),
      ...(desired.modelId ? ['--model', desired.modelId] : []),
      ...(desired.thinkingLevel ? ['--thinking', desired.thinkingLevel] : []),
      ...(providerExtension ? ['-e', providerExtension.path] : []),
      ...(riffetExtension ? ['-e', riffetExtension] : []),
    ],
    env,
    secretEnv: { ...secretEnv, ...providerExtension?.env },
  }, launchKey, signal);
}
