import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { TUI_TOKEN_ENV } from '../../../apps/server/src/backends/codex/config.js';
import { listWorkbenchAppServers } from '../../../apps/server/src/backends/shared/app-server-daemons.js';
import { stopVerifiedGroup } from '../../../apps/server/src/backends/shared/child-process.js';
import { snapshot } from '../../../apps/server/src/process/index.js';
import { SANDBOX_EXEC } from '../../../apps/server/src/plugins-host/sandbox.js';
import { shellQuote } from '../../../apps/server/src/cli/source-update.js';
import { resolveCliExecutable } from '../../../packages/plugin-api/src/kit/cli-resolve.js';
import type { MockLlmHub } from '../mock-llm/index.js';
import { productionRiffetStateDir, type CompatSandbox } from '../sandbox.js';

// The native app-server, attached TUI and all children inherit this policy. Unix sockets
// are confined to the run. The mock hub and authenticated app-server listen on loopback.
const SEATBELT_PROFILE = [
  '(version 1)',
  '(allow default)',
  '(deny network*)',
  '(allow network-outbound (remote ip "localhost:*") (remote unix-socket (subpath (param "ROOT"))))',
  '(allow network-bind network-inbound (local ip "localhost:*") (local unix-socket (subpath (param "ROOT"))))',
  '(deny mach-lookup (global-name "com.apple.mDNSResponder") (global-name "com.apple.securityd") (global-name "com.apple.SecurityServer"))',
  '(deny file-write*)',
  '(allow file-write* (subpath (param "ROOT")) (literal "/dev/null") (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$"))',
  '(deny file-read* (subpath (param "TRAE_HOME")) (subpath (param "RIFFET_STATE")) (subpath (param "RIFFET_HOME")))',
].join('\n');

export function traexMockExecutable(sandbox: CompatSandbox, executable?: string): string {
  const command = executable?.trim();
  const suffix = command ? `-${createHash('sha256').update(command).digest('hex').slice(0, 12)}` : '';
  return join(sandbox.stubsDir, `traex${suffix}`);
}

export function traexMockEnv(sandbox: CompatSandbox) {
  const configDir = join(sandbox.cliHome, 'traex');
  return {
    HOME: sandbox.cliHome,
    TMPDIR: join(sandbox.root, 'tmp'),
    TRAE_HOME: configDir,
    TRAECLI_HOME: join(configDir, 'cli'),
    TRAEX_CLI: traexMockExecutable(sandbox),
  };
}

/** Writes a native provider config and wrappers before TCK boots a server or probes the executable. */
export async function prepareTraexMock(input: {
  sandbox: CompatSandbox; mockHub: MockLlmHub; model: string; executable?: string; prevExecutable?: string;
  /** Exercise TRAE’s own macOS file sandbox. macOS refuses to apply it inside the TCK network sandbox. */
  nativeFileSandbox?: boolean;
}): Promise<void> {
  const { sandbox, mockHub, model, executable, prevExecutable } = input;
  const env = traexMockEnv(sandbox);
  const { TRAE_HOME: configDir, TRAECLI_HOME: cliState, TMPDIR: tmp, HOME: suiteHome } = env;
  const credentialDir = join(suiteHome, '.riffet', 'traex', 'endpoints');
  const realHome = userInfo().homedir;
  const useSeatbelt = process.platform === 'darwin' && !input.nativeFileSandbox;
  const policyArgs = useSeatbelt
    ? [
        '-D', `ROOT=${sandbox.root}`,
        '-D', `TRAE_HOME=${join(realHome, '.trae')}`,
        '-D', `RIFFET_STATE=${productionRiffetStateDir(realHome)}`,
        '-D', `RIFFET_HOME=${join(realHome, '.riffet')}`,
        '-p', SEATBELT_PROFILE,
      ]
    : [];
  if (useSeatbelt) {
    execFileSync(SANDBOX_EXEC, [...policyArgs, '/usr/bin/true'], { stdio: 'pipe', timeout: 5_000 });
  }

  await Promise.all([
    mkdir(tmp, { recursive: true, mode: 0o700 }),
    mkdir(cliState, { recursive: true, mode: 0o700 }),
  ]);
  await writeFile(join(configDir, 'traecli.toml'), [
    `model = ${JSON.stringify(model)}`,
    'model_provider = "riffet_tck"',
    'check_for_update_on_startup = false',
    'cli_auth_credentials_store = "file"',
    'web_search = "disabled"',
    '',
    '[features]',
    'plugins = false',
    'hooks = false',
    'codex_git_commit = false',
    'apps = false',
    'memories = false',
    'default_mode_request_user_input = true',
    '',
    '[skills.bundled]',
    'enabled = false',
    '',
    '[model_providers.riffet_tck]',
    'name = "Riffet compat mock"',
    `base_url = ${JSON.stringify(`${mockHub.url}/v1`)}`,
    'wire_api = "responses"',
    'env_key = "RIFFET_TCK_TRAEX_API_KEY"',
    'requires_openai_auth = false',
    'supports_websockets = false',
    'request_max_retries = 0',
    'stream_max_retries = 0',
    '',
  ].join('\n'), { mode: 0o600 });

  const configuredTraex = executable?.trim() || process.env.TRAEX_CLI?.trim() || 'traex';
  const launch = async (wrapper: string, command: string) => {
    const resolved = resolveCliExecutable({ command, home: realHome });
    if (!resolved.resolved || resolved.source === 'shell-function') {
      throw new Error(`TRAE CLI mock requires an executable file; could not resolve "${command}".`);
    }
    const binary = await realpath(resolved.executable);
    const args = [
      ...(useSeatbelt ? [SANDBOX_EXEC, ...policyArgs] : []),
      '/usr/bin/env', '-i',
      `HOME=${suiteHome}`, `TMPDIR=${tmp}`,
      'PATH=/opt/homebrew/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
      'SHELL=/bin/bash', 'LANG=en_US.UTF-8', 'GIT_CONFIG_NOSYSTEM=1',
      'TRAECLI_AUTO_UPDATE_ON_STARTUP=0', 'TRAEX_AUTO_UPDATE_ON_STARTUP=0',
      'TRAECLI_SKIP_MIN_VERSION_CHECK=1', 'TRAEX_SKIP_MIN_VERSION_CHECK=1',
      'RIFFET_TCK_TRAEX_API_KEY=tck-mock-traex-key',
      ...(!useSeatbelt ? [
        `TRAE_API_BASE_URL=${mockHub.url}`,
        `HTTP_PROXY=${mockHub.url}`, `HTTPS_PROXY=${mockHub.url}`, `ALL_PROXY=${mockHub.url}`,
        `http_proxy=${mockHub.url}`, `https_proxy=${mockHub.url}`, `all_proxy=${mockHub.url}`,
        'NO_PROXY=127.0.0.1,localhost,::1', 'no_proxy=127.0.0.1,localhost,::1',
      ] : []),
    ];
    await writeFile(wrapper, [
      '#!/bin/sh',
      // Production may select a private TRAE_HOME for a member. Accept only real directories inside this run.
      `root=${shellQuote(sandbox.root)}`,
      'home_within_suite() { (cd -P "$1" && case "$PWD/" in "$root/"*) pwd -P ;; *) exit 1 ;; esac); }',
      `default_config=${shellQuote(configDir)}`, `default_state=${shellQuote(cliState)}`,
      'config=$(home_within_suite "${TRAE_HOME:-$default_config}") || exit 2',
      'state=$(home_within_suite "${TRAECLI_HOME:-$default_state}") || exit 2',
      // The TUI auth token is only present when Riffet starts its isolated terminal.
      `exec ${args.map(shellQuote).join(' ')} "TRAE_HOME=$config" "TRAECLI_HOME=$state" "TERM=\${TERM:-xterm-256color}" "${TUI_TOKEN_ENV}=\${${TUI_TOKEN_ENV}:-}" ${shellQuote(binary)} "$@"`,
      '',
    ].join('\n'), { mode: 0o700 });
  };
  await launch(traexMockExecutable(sandbox), configuredTraex);
  if (executable?.trim()) await launch(traexMockExecutable(sandbox, executable), configuredTraex);
  const previous = prevExecutable?.trim();
  if (previous && previous !== executable?.trim()) {
    await launch(traexMockExecutable(sandbox, previous), previous);
  }

  // Fastify shuts down before this hook and can leave its native app-servers running for takeover.
  // Only daemons with the token file or socket in this sandbox belong to this run.
  sandbox.registerCleanup(async () => {
    const table = await snapshot();
    if (!table?.complete) throw new Error('Could not verify the TRAE CLI sandbox processes');
    const servers = await listWorkbenchAppServers([credentialDir], table);
    await Promise.all(servers
      .filter(server => server.tokenFile?.startsWith(`${credentialDir}/`) || server.directory?.startsWith(`${tmp}/`))
      .map(async server => {
        if (!await stopVerifiedGroup(table.rows.get(server.pid)!, table)) throw new Error('TRAE CLI sandbox shutdown unconfirmed');
      }));
  });
}
