import os from 'node:os';
import path from 'node:path';
import type { AgentExtensionLayout } from '@riffet/plugin-api/experimental/agent';
import { resolveCliExecutable } from '../shared/cli-resolve.js';
import { PI_SKILL_DIRECTORIES } from '../shared/skill-files.js';

function configString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Where pi keeps its agent/user and project extensions, and how its CLI is launched. */
export const PI_EXTENSION_LAYOUT: AgentExtensionLayout = {
  userRoot: (_config, configDir) => path.resolve(
    configDir ?? process.env.PI_CODING_AGENT_DIR?.trim() ?? path.join(os.homedir(), '.pi', 'agent'),
  ),
  applyEffect: 'New pi sessions read this file; a running session may need /reload or a restart.',
  // pi also reads shared skills from the home-level `.agents/skills` and loads code extensions
  // (`extensions/*.ts` at user level, `.pi/extensions` per project) that the manifest scanner handles.
  extraRoots: [
    { root: () => os.homedir(), directories: { skill: [PI_SKILL_DIRECTORIES.shared] } },
  ],
  codeExtensions: { user: 'extensions', project: '.pi/extensions' },
  configFiles: {
    user: [
      { relative: 'settings.json', kind: 'config' },
      { relative: 'mcp.json', kind: 'mcp' },
    ],
    project: [
      { relative: '.pi/settings.json', kind: 'config' },
      { relative: '.pi/mcp.json', kind: 'mcp' },
    ],
  },
  directories: {
    user: { skill: [PI_SKILL_DIRECTORIES.user], rule: [], command: ['prompts'], plugin: [] },
    project: {
      skill: [PI_SKILL_DIRECTORIES.project, PI_SKILL_DIRECTORIES.shared],
      rule: [],
      command: ['.pi/prompts'],
      plugin: [],
    },
  },
  ruleFiles: {
    user: ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', 'SYSTEM.md', 'APPEND_SYSTEM.md'],
    project: ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', '.pi/SYSTEM.md', '.pi/APPEND_SYSTEM.md'],
  },
  create: {
    user: [
      { id: 'skill', label: 'Skill', kind: 'skill', directory: PI_SKILL_DIRECTORIES.user },
      { id: 'command', label: 'Command', kind: 'command', directory: 'prompts' },
      { id: 'mcp', label: 'MCP configuration', kind: 'mcp', directory: '', fileName: 'mcp.json' },
    ],
    project: [
      { id: 'skill', label: 'Skill', kind: 'skill', directory: PI_SKILL_DIRECTORIES.project },
      { id: 'command', label: 'Command', kind: 'command', directory: '.pi/prompts' },
      { id: 'mcp', label: 'MCP configuration', kind: 'mcp', directory: '.pi', fileName: 'mcp.json' },
    ],
  },
  command(config, args) {
    const env = { ...process.env };
    const configDir = configString(config.configDir);
    if (configDir) env.PI_CODING_AGENT_DIR = path.resolve(configDir.replace(/^~(?=\/|$)/, os.homedir()));
    const executable = configString(config.executable) ?? process.env.PI_CLI ?? 'pi';
    return { command: resolveCliExecutable({ command: executable }).executable, args, env };
  },
};
