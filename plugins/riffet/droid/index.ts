import { PLUGIN_API_VERSION, type DoctorCheck, type Plugin, type PluginHost } from '@riffet/plugin-api';
import { cliCheck, runProcess } from '@riffet/plugin-api/kit';
import type { DroidBackend } from './backend.js';

async function doctorChecks(host: PluginHost, versions: DroidBackend['cliVersions']): Promise<DoctorCheck[]> {
  const commands = [process.env.DROID_CLI?.trim() || 'droid'];
  let note = '';
  try {
    for (const profile of host.agentProfiles?.('droid') ?? []) {
      const executable = typeof profile.config.executable === 'string' ? profile.config.executable.trim() : '';
      if (executable) commands.push(executable);
    }
  } catch {
    note = '; saved profiles could not be read';
  }
  const check = await cliCheck({
    id: 'droid',
    name: 'Factory Droid',
    commands,
    note,
    versions,
    install: 'Install the Factory Droid CLI (`droid`), or set DROID_CLI / the profile executable.',
    readVersion: async executable => {
      const result = await runProcess(executable, ['--version'], { cwd: process.cwd(), timeoutMs: 8_000, maxOutputBytes: 64 * 1024 });
      return result.code === 0 ? `${result.stdout}\n${result.stderr}` : undefined;
    },
  });
  return [{ ...check, requiresTmux: false }];
}

export const droid: Plugin = {
  manifest: {
    id: 'riffet.droid',
    vendor: 'riffet',
    name: 'droid',
    apiVersion: PLUGIN_API_VERSION,
    defaultEnabled: false,
    version: '0.1.0',
    title: { en: 'Droid', 'zh-Hans': 'Droid' },
    contributes: { agentBackends: [{ id: 'droid', title: { en: 'Droid', 'zh-Hans': 'Droid' } }] },
  },
  async activate(host) {
    const { DroidBackend } = await import('./backend.js');
    const backend = new DroidBackend();
    return {
      agentBackends: [backend],
      doctorChecks: () => doctorChecks(host, backend.cliVersions),
      dispose: () => backend.close(),
    };
  },
};
