import { homedir } from 'node:os';
import path from 'node:path';
import { AppError, resolveCliExecutable, samePathSync } from '@riffet/plugin-api/kit';
import type { AgentExtensionLayout, AgentSkillSettingsLayout } from '@riffet/plugin-api/experimental/agent';

// Mirrors apps/server/src/backends/shared/skill-files.ts#DROID_SKILL_DIRECTORIES; the plugin cannot
// import the core, so these path literals stay the plugin's own declaration.
const USER_SKILLS = 'skills';
const PROJECT_SKILLS = '.factory/skills';
const SHARED_SKILLS = ['.agents/skills', '.agent/skills'];

const HOOK_TEMPLATE = '{}\n';

/** Droid records disabled skills as a name array and also honors `enabled: false` in SKILL.md. */
export const DROID_SKILL_SETTINGS: AgentSkillSettingsLayout = {
  minimumCliVersion: '0.173.0',
  files: [
    { scope: 'user', relative: 'settings.json', writable: true },
    { scope: 'project', relative: '.factory/settings.json', writable: true },
  ],
  state: { shape: 'list', key: 'disabledSkills' },
  frontmatterEnabled: true,
  requireName: true,
  nameRule: 'lowercase-kebab',
  missingNameMessage: 'Droid Skill 缺少可识别的 name，无法安全匹配原生设置',
  conflict: {
    code: 'SKILL_STILL_DISABLED',
    message: 'disabledSkills in another scope, or enabled: false in SKILL.md, still disables this skill; no configuration was changed',
    statusCode: 409,
  },
};

function configString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/**
 * Where Factory's Droid keeps its extensions. User-level configuration lives under `~/.factory`
 * (or `$FACTORY_HOME_OVERRIDE/.factory`); the native runtime rejects a profile `configDir` it did
 * not choose, so both roots and the CLI command enforce the same constraint.
 */
export const DROID_EXTENSION_LAYOUT: AgentExtensionLayout = {
  userRoot(_config, configDir) {
    const factory = path.resolve(process.env.FACTORY_HOME_OVERRIDE || homedir(), '.factory');
    if (configDir && !samePathSync(configDir, factory)) {
      throw new AppError('EXTENSION_PROFILE_UNSUPPORTED', 'The Droid native runtime does not support a custom configDir; clear it before managing extensions', 409);
    }
    return factory;
  },
  applyEffect: 'New Droid sessions read this file.',
  // Droid's hook documents may carry the event map at the root instead of under `hooks`.
  hookMapLocation: 'root',
  skillSettings: DROID_SKILL_SETTINGS,
  // Shared skills are read from the home directory (or the Factory home override), beside `.factory`.
  extraRoots: [
    { root: () => path.resolve(process.env.FACTORY_HOME_OVERRIDE || homedir()), directories: { skill: SHARED_SKILLS } },
  ],
  configFiles: {
    user: [
      { relative: 'settings.json', kind: 'config' },
      { relative: 'mcp.json', kind: 'mcp' },
      { relative: 'hooks.json', kind: 'hook' },
      { relative: 'hooks/hooks.json', kind: 'hook' },
    ],
    project: [
      { relative: '.factory/settings.json', kind: 'config' },
      { relative: '.factory/mcp.json', kind: 'mcp' },
      { relative: '.factory/hooks.json', kind: 'hook' },
      { relative: '.factory/hooks/hooks.json', kind: 'hook' },
    ],
  },
  directories: {
    user: { skill: [USER_SKILLS], rule: ['rules'], command: ['commands'], plugin: ['plugins'] },
    project: {
      skill: [PROJECT_SKILLS, ...SHARED_SKILLS],
      rule: ['.factory/rules'],
      command: ['.factory/commands'],
      plugin: ['.factory/plugins'],
    },
  },
  ruleFiles: {
    user: ['AGENTS.md'],
    project: ['AGENTS.md', 'CLAUDE.md'],
  },
  create: {
    user: [
      { id: 'skill', label: 'Skill', kind: 'skill', directory: USER_SKILLS },
      { id: 'rule', label: 'Rule', kind: 'rule', directory: 'rules' },
      { id: 'command', label: 'Command', kind: 'command', directory: 'commands' },
      { id: 'mcp', label: 'MCP configuration', kind: 'mcp', directory: '', fileName: 'mcp.json' },
      { id: 'hook', label: 'Hook configuration', kind: 'hook', directory: '', fileName: 'hooks.json', template: HOOK_TEMPLATE },
    ],
    project: [
      { id: 'skill', label: 'Skill', kind: 'skill', directory: PROJECT_SKILLS },
      { id: 'rule', label: 'Rule', kind: 'rule', directory: '.factory/rules' },
      { id: 'command', label: 'Command', kind: 'command', directory: '.factory/commands' },
      { id: 'mcp', label: 'MCP configuration', kind: 'mcp', directory: '.factory', fileName: 'mcp.json' },
      { id: 'hook', label: 'Hook configuration', kind: 'hook', directory: '.factory', fileName: 'hooks.json', template: HOOK_TEMPLATE },
    ],
  },
  command(config, args) {
    const env = { ...process.env };
    const configDir = configString(config.configDir);
    // The management command's check uses the logical home without FACTORY_HOME_OVERRIDE, matching
    // the core fallback it replaced.
    if (configDir && !samePathSync(configDir.replace(/^~(?=\/|$)/, homedir()), path.join(homedir(), '.factory'))) {
      throw new AppError('EXTENSION_PROFILE_UNSUPPORTED', 'The Droid native runtime does not support a custom configDir; clear it before managing extensions', 409);
    }
    const executable = configString(config.executable) ?? 'droid';
    return { command: resolveCliExecutable({ command: executable }).executable, args, env };
  },
};
