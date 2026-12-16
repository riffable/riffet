import { homedir } from 'node:os';
import path from 'node:path';
import type { AgentExtensionLayout } from '@riffet/plugin-api/experimental/agent';
import { resolveCliExecutable } from '../shared/cli-resolve.js';

const HOOK_TEMPLATE = '{\n  "hooks": {}\n}\n';

function configString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Where Claude Code keeps its extensions and how its plugin CLI is launched. */
export const CLAUDE_EXTENSION_LAYOUT: AgentExtensionLayout = {
  userRoot: (_config, configDir) => path.resolve(
    configDir ?? process.env.CLAUDE_CONFIG_DIR?.trim() ?? path.join(homedir(), '.claude'),
  ),
  applyEffect: 'Claude Code may reload settings automatically; otherwise start a new session.',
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
