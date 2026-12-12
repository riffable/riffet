import { PLUGIN_API_VERSION, type DoctorCheck, type Plugin, type PluginHost } from '@riffet/plugin-api';
import { canonicalPath, cliCheck, parseVersion, resolveCliExecutable, runProcess } from '@riffet/plugin-api/kit';
import { GrokBackend } from './backend.js';
import { installHookScript } from './bridge.js';

async function doctorChecks(host: PluginHost, versions: GrokBackend['cliVersions']): Promise<DoctorCheck[]> {
  const commands = ['grok'];
  let note = '';
  try {
    for (const profile of host.agentProfiles?.('riffet.grok') ?? []) {
      const executable = typeof profile.config.executable === 'string' ? profile.config.executable.trim() : '';
      if (executable) commands.push(resolveCliExecutable({ command: executable }).executable);
    }
  } catch {
    note = '; saved profiles could not be read';
  }
  return [
    await cliCheck({
      id: 'grok',
      name: 'Grok Build CLI',
      commands,
      note,
      versions,
      install: 'Install Grok Build (`grok`), or configure its executable path in the Grok Build provider.',
      readVersion: async executable => {
        const result = await runProcess(executable, ['--version'], { cwd: process.cwd(), timeoutMs: 5000, maxOutputBytes: 4096 }).catch(() => undefined);
        return result?.code === 0 ? parseVersion(result.stdout)?.text : undefined;
      },
    }),
  ];
}

/** Enabled automatically when `grok` is installed or a Grok Build provider is saved. */
async function detect(host: PluginHost): Promise<boolean> {
  if ((host.agentProfiles?.('riffet.grok') ?? []).length > 0) return true;
  return Boolean(host.resolveCli('grok'));
}

export const grok: Plugin = {
  manifest: {
    id: 'riffet.grok',
    vendor: 'riffet',
    name: 'grok',
    apiVersion: PLUGIN_API_VERSION,
    defaultEnabled: 'auto',
    version: '0.1.0',
    title: { en: 'Grok Build', 'zh-Hans': 'Grok Build' },
    description: { 'zh-Hans': '运行 Grok Build Agent 会话，管理模型提供商与 CLI。', en: 'Run Grok Build Agent sessions and manage model providers and the CLI.' },
    // The mark is xAI's Grok logo, used only to identify the Agent (provenance in AGENTS.md).
    contributes: { agentBackends: [{ id: 'riffet.grok', title: { en: 'Grok Build', 'zh-Hans': 'Grok Build' }, icon: { svg: 'assets/grok.svg' } }] },
  },
  detect,
  async activate(host) {
    const stateDir = await canonicalPath(await host.stateDir());
    const backend = new GrokBackend({ stateDir, ...(host.logger ? { logger: host.logger } : {}), hookScript: await installHookScript(stateDir) });
    return {
      agentBackends: [backend],
      doctorChecks: () => doctorChecks(host, backend.cliVersions),
      dispose: () => backend.close(),
    };
  },
};
