import os from 'node:os';
import path from 'node:path';
import type { AgentExtensionLayout } from '@riffet/plugin-api/experimental/agent';
import { resolveCliExecutable } from '../shared/cli-resolve.js';
import { codexFlavor, traexFlavor, type CodexFlavor } from './flavors.js';

const HOOK_TEMPLATE = '{\n  "hooks": {}\n}\n';
const TOML_TEMPLATE = '# MCP servers\n# [mcp_servers.example]\n# command = "your-server-command"\n';

function configString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** The management command keeps the flavor's home env and executable env resolution. */
function commandFor(flavor: CodexFlavor): NonNullable<AgentExtensionLayout['command']> {
  return (config, args) => {
    const env = { ...process.env };
    const configDir = configString(config.configDir);
    // configDir stays verbatim (tilde included), exactly as the launch env sees it.
    if (configDir) Object.assign(env, flavor.env({ configDir }));
    const executable = configString(config.executable) ?? process.env[flavor.executableEnv] ?? flavor.command;
    return { command: resolveCliExecutable({ command: executable }).executable, args, env };
  };
}

/**
 * Where a Codex-family CLI keeps extensions. The two flavors differ only in their home/env names
 * and their user-level config file; everything else is the same layout.
 */
function codexFamilyLayout(flavor: CodexFlavor): AgentExtensionLayout {
  const trae = flavor.id === 'traex';
  const homeName = trae ? '.trae' : '.codex';
  const homeEnv = trae ? 'TRAE_HOME' : 'CODEX_HOME';
  const effect = trae
    ? 'New TRAE CLI sessions read this file; a running app-server may need a restart.'
    : 'New Codex sessions read this file; a running app-server may need a restart.';
  return {
    userRoot: (_config, configDir) => path.resolve(
      configDir ?? process.env[homeEnv]?.trim() ?? path.join(os.homedir(), homeName),
    ),
    applyEffect: effect,
    // The Codex family stores MCP/hook configuration in TOML and its skill toggle writes the
    // shared Agent configuration. An isolated assistant launch reads Claude-shaped project files.
    tomlConfig: true,
    skillToggleWritesConfig: true,
    assistantIsolatedProject: { skill: '.claude/skills', mcp: '.mcp.json' },
    ...(trae ? {} : {
      // Codex also reads skills from the home-level `.agents/skills` shared with other Agents and
      // can list its installed plugins as JSON.
      nativeInstalledPluginList: true,
      extraRoots: [
        { root: () => os.homedir(), directories: { skill: ['.agents/skills'] } },
      ],
    }),
    configFiles: trae
      ? { user: [{ relative: 'traecli.toml', kind: 'config' }], project: [] }
      : {
          user: [
            { relative: 'config.toml', kind: 'config' },
            { relative: 'hooks.json', kind: 'hook' },
          ],
          project: [
            { relative: '.codex/config.toml', kind: 'config' },
            { relative: '.codex/hooks.json', kind: 'hook' },
          ],
        },
    directories: trae
      ? {
          user: { skill: ['skills'], rule: ['rules'], command: [], plugin: ['plugins'] },
          project: { skill: ['.trae/skills', '.agents/skills'], rule: ['.trae/rules'], command: [], plugin: [] },
        }
      : {
          user: { skill: ['skills'], rule: ['rules'], command: ['prompts'], plugin: ['plugins'] },
          project: {
            skill: ['.agents/skills'],
            rule: ['.codex/rules'],
            command: ['.codex/prompts'],
            plugin: ['.codex/plugins'],
          },
        },
    ruleFiles: {
      user: ['AGENTS.override.md', 'AGENTS.md'],
      project: ['AGENTS.override.md', 'AGENTS.md'],
    },
    create: trae
      ? {
          user: [
            { id: 'skill', label: 'Skill', kind: 'skill', directory: 'skills' },
            { id: 'rule', label: 'Rule', kind: 'rule', directory: 'rules' },
            { id: 'mcp', label: 'MCP configuration', kind: 'mcp', directory: '', fileName: 'traecli.toml', template: TOML_TEMPLATE },
          ],
          project: [
            { id: 'rule', label: 'Rule', kind: 'rule', directory: '.trae/rules' },
          ],
        }
      : {
          user: [
            { id: 'skill', label: 'Skill', kind: 'skill', directory: 'skills' },
            { id: 'rule', label: 'Rule', kind: 'rule', directory: 'rules' },
            { id: 'command', label: 'Command', kind: 'command', directory: 'prompts' },
            { id: 'hook', label: 'Hook configuration', kind: 'hook', directory: '', fileName: 'hooks.json', template: HOOK_TEMPLATE },
            { id: 'mcp', label: 'MCP configuration', kind: 'mcp', directory: '', fileName: 'config.toml', template: TOML_TEMPLATE },
          ],
          project: [
            { id: 'skill', label: 'Skill', kind: 'skill', directory: '.agents/skills' },
            { id: 'rule', label: 'Rule', kind: 'rule', directory: '.codex/rules' },
            { id: 'command', label: 'Command', kind: 'command', directory: '.codex/prompts' },
            { id: 'hook', label: 'Hook configuration', kind: 'hook', directory: '.codex', fileName: 'hooks.json', template: HOOK_TEMPLATE },
            { id: 'mcp', label: 'MCP configuration', kind: 'mcp', directory: '.codex', fileName: 'config.toml', template: TOML_TEMPLATE },
          ],
        },
    command: commandFor(flavor),
  };
}

export const CODEX_EXTENSION_LAYOUT = codexFamilyLayout(codexFlavor);
export const TRAEX_EXTENSION_LAYOUT = codexFamilyLayout(traexFlavor);
