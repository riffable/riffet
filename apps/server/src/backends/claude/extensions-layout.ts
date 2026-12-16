import os from 'node:os';
import path from 'node:path';
import type { AgentExtensionLayout, AgentSkillSettingsLayout } from '@riffet/plugin-api/experimental/agent';
import { resolveCliExecutable } from '../shared/cli-resolve.js';

const HOOK_TEMPLATE = '{\n  "hooks": {}\n}\n';

function configString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Claude Code records per-skill state in `skillOverrides`; only `off` disables a skill. */
export const CLAUDE_SKILL_SETTINGS: AgentSkillSettingsLayout = {
  minimumCliVersion: '2.1.129',
  files: [
    { scope: 'user', relative: 'settings.json', writable: true },
    { scope: 'project', relative: '.claude/settings.json' },
    { scope: 'project', relative: '.claude/settings.local.json', local: true, writable: true },
  ],
  state: {
    shape: 'map',
    key: 'skillOverrides',
    enabledValue: 'on',
    disabledValue: 'off',
    allowedValues: ['on', 'off', 'name-only', 'user-invocable-only'],
  },
  conflict: {
    code: 'SKILL_SETTING_OVERRIDDEN',
    message: 'A higher-priority project setting overrides this choice; no configuration was changed',
    statusCode: 409,
  },
};

/** Where Claude Code keeps its extensions and how its plugin CLI is launched. */
export const CLAUDE_EXTENSION_LAYOUT: AgentExtensionLayout = {
  userRoot: (_config, configDir) => path.resolve(
    configDir ?? process.env.CLAUDE_CONFIG_DIR?.trim() ?? path.join(os.homedir(), '.claude'),
  ),
  applyEffect: 'Claude Code may reload settings automatically; otherwise start a new session.',
  extraRoots: [
    {
      // The global `.claude.json` lives at the config root when one is set, else at the home directory.
      root: (_config, configDir) => path.resolve(configDir ?? process.env.CLAUDE_CONFIG_DIR?.trim() ?? os.homedir()),
      configFiles: [{ relative: '.claude.json', kind: 'mcp', projection: 'claudeMcpServers' }],
      create: [{ id: 'mcp', label: 'Global MCP servers', kind: 'mcp', directory: '', fileName: '.claude.json', projection: 'claudeMcpServers' }],
    },
  ],
  skillSettings: CLAUDE_SKILL_SETTINGS,
  configFiles: {
    user: [
      { relative: 'settings.json', kind: 'hook' },
      { relative: 'settings.local.json', kind: 'hook' },
    ],
    project: [
      { relative: '.mcp.json', kind: 'mcp' },
      { relative: '.claude/settings.json', kind: 'hook' },
      { relative: '.claude/settings.local.json', kind: 'hook' },
    ],
  },
  directories: {
    user: { skill: ['skills'], rule: ['rules'], command: ['commands'], plugin: ['plugins'] },
    project: {
      skill: ['.claude/skills'],
      rule: ['.claude/rules'],
      command: ['.claude/commands'],
      plugin: ['.claude/plugins'],
    },
  },
  ruleFiles: {
    user: ['CLAUDE.md'],
    project: ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md'],
  },
  create: {
    user: [
      { id: 'skill', label: 'Skill', kind: 'skill', directory: 'skills' },
      { id: 'rule', label: 'Rule', kind: 'rule', directory: 'rules' },
      { id: 'command', label: 'Command', kind: 'command', directory: 'commands' },
      { id: 'hook', label: 'Hook configuration', kind: 'hook', directory: '', fileName: 'settings.json', template: HOOK_TEMPLATE },
    ],
    project: [
      { id: 'skill', label: 'Skill', kind: 'skill', directory: '.claude/skills' },
      { id: 'rule', label: 'Rule', kind: 'rule', directory: '.claude/rules' },
      { id: 'command', label: 'Command', kind: 'command', directory: '.claude/commands' },
      { id: 'mcp', label: 'Project MCP servers', kind: 'mcp', directory: '', fileName: '.mcp.json' },
      { id: 'hook', label: 'Hook configuration', kind: 'hook', directory: '.claude', fileName: 'settings.json', template: HOOK_TEMPLATE },
    ],
  },
  command(config, args) {
    const env = { ...process.env };
    const configDir = configString(config.configDir);
    if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
    const executable = configString(config.executable) ?? process.env.CLAUDE_CLI ?? 'claude';
    return { command: resolveCliExecutable({ command: executable }).executable, args, env };
  },
};
