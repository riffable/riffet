import type { AgentExtensionLayout } from '@riffet/plugin-api/experimental/agent';
import { DSH_SKILL_DIRECTORIES } from '../shared/skill-files.js';
import { runtimeSettings } from './settings.js';
import type { NativeBackendProfileConfig } from '../types.js';

/**
 * Where DeepSeek Harness keeps a profile's extensions. The profile directory and its shared skill
 * homes are derived from the runtime settings, which depend on the profile id and configuration, so
 * the layout is built per profile by the adapter.
 */
export function createDshExtensionLayout(profile: NativeBackendProfileConfig): AgentExtensionLayout {
  const settings = runtimeSettings(profile);
  const sharedHomes = [...new Set([settings.profileHome, settings.agentsHome])];
  return {
    userRoot: () => settings.profileDir,
    applyEffect: 'DSH reads profile configuration when its runtime starts.',
    configFiles: {
      user: [
        { relative: 'package.json', kind: 'config' },
        { relative: 'cordis.patch.yml', kind: 'config' },
      ],
      project: [],
    },
    directories: {
      user: { skill: [], rule: [], command: [], plugin: ['plugins'] },
      project: { skill: DSH_SKILL_DIRECTORIES.project, rule: [], command: [], plugin: [] },
    },
    ruleFiles: { user: [], project: [] },
    create: { user: [], project: [] },
    // Every profile package manifest is maintained by DSH/Riffet.
    managedFiles: ['package.json'],
    packagePlugins: {
      bundlesPath: 'dsh.profile.bundles',
      dependencies: true,
      managedIds: [
        '@deepseek-ai/dsh-base',
        '@deepseek-ai/dsh-experimental-auto-review',
        '@riffet/dsh-native-bridge',
      ],
    },
    // Skills also live under the profile config home and the shared agents home.
    extraRoots: sharedHomes.map(root => ({
      root: () => root,
      directories: { skill: [DSH_SKILL_DIRECTORIES.user] },
    })),
  };
}
