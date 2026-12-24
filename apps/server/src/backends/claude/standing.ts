import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { canonicalPathSync, isWithinPath, samePathSync, scanSkillRoots } from '@riffet/plugin-api/kit';
import { AppError } from '../../errors.js';
import { cliTrustEnabled } from '../shared/cli-trust.js';
import type { StandingLaunch } from '../types.js';
import { STANDING_ISOLATION } from './launch.js';

/** A launch-scoped override, including when local or managed settings enable auto memory. */
export const CLAUDE_MEMBER_MEMORY_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } as const;

/** A project member runs in the repository. A shared chat has its own memory outside the member home. */
function outsideCwd(standing: StandingLaunch, cwd: string): boolean {
  return !samePathSync(dirname(standing.memoryDir), cwd);
}

/** Never turn a link in a member's writable directory into a grant for its target. */
function checkedPath(root: string, path: string): string {
  const expected = join(canonicalPathSync(root, { strict: true }), relative(root, path));
  if (!isWithinPath(root, path) || canonicalPathSync(path, { strict: true }) !== expected) {
    throw new AppError('PATH_OUTSIDE_PROJECT', 'The member directory must stay inside its storage location', 403);
  }
  return expected;
}

/** Settings grant file access without discovering code in the member's repository as --add-dir does. */
export function standingDirectories(standing: StandingLaunch, cwd: string): string[] {
  if (!outsideCwd(standing, cwd) || !cliTrustEnabled()) return [];
  const home = dirname(standing.memoryDir);
  const root = standing.publicStateRoot ?? dirname(home);
  const memory = checkedPath(root, standing.memoryDir);
  if (standing.publicStateRoot) return [memory];
  const files = checkedPath(root, join(home, 'files'));
  mkdirSync(files, { recursive: true, mode: 0o700 });
  return [memory, files];
}

/** Only expose the member's skills to the plugin loader. Passing .claude itself could load hooks too. */
function memberSkills(standing: StandingLaunch, cwd: string): string | undefined {
  if (standing.publicStateRoot || !outsideCwd(standing, cwd) || !cliTrustEnabled() || !existsSync(standing.skillsDir)) return;
  return checkedPath(dirname(dirname(standing.memoryDir)), standing.skillsDir);
}

async function extensionArgs(standing: StandingLaunch, skills: string | undefined, tempDir?: string, disabled: string[] = []): Promise<string[]> {
  const args = [...STANDING_ISOLATION, ...standing.pluginDirs.flatMap(dir => ['--plugin-dir', dir])];
  if (!skills || !tempDir) return args;
  const plugin = join(tempDir, 'member-skills');
  const link = join(plugin, 'skills');
  // A relaunch can reuse its overlay after the owner changes which skills are enabled.
  await rm(plugin, { recursive: true, force: true });
  mkdirSync(plugin, { mode: 0o700 });
  if (!disabled.length) symlinkSync(skills, link, 'junction');
  else {
    // Claude's skillOverrides does not cover plugins. Match both the old bare folder name and
    // the namespaced command, which may take its name from the skill's front matter.
    const off = new Set(disabled.map(name => name.replace(/^member-skills:/, '')));
    for (const item of await scanSkillRoots([skills])) {
      if (item.path && off.has(item.name)) off.add(basename(dirname(item.path)));
    }
    mkdirSync(link, { mode: 0o700 });
    for (const entry of await readdir(skills, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || off.has(entry.name) || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      symlinkSync(join(skills, entry.name), join(link, entry.name), 'junction');
    }
  }
  args.push('--plugin-dir', plugin);
  return args;
}

/** Probes have no hook overlay to own their temporary plugin. Keep the random path out of catalog keys. */
export async function withStandingProbe<T>(standing: StandingLaunch | undefined, cwd: string, probe: (args: string[]) => Promise<T>, disabled?: string[]): Promise<T> {
  if (!standing) return probe([]);
  const skills = memberSkills(standing, cwd);
  const tempDir = skills ? await mkdtemp(join(tmpdir(), 'riffet-claude-probe-')) : undefined;
  try {
    const args = await extensionArgs(standing, skills, tempDir, disabled);
    if (standing.mcpConfigFiles.length) args.push('--mcp-config', ...standing.mcpConfigFiles);
    return await probe(args);
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}

/** The member home loads its own rules and local profile through CLAUDE.md. Memory is always supplied explicitly. */
export async function standingLaunchArgs(standing: StandingLaunch, cwd: string, tempDir: string, disabled: string[]): Promise<string[]> {
  const args = ['--system-prompt-file', standing.systemPromptFile, ...await extensionArgs(standing, memberSkills(standing, cwd), tempDir, disabled)];
  const outside = outsideCwd(standing, cwd);
  const home = canonicalPathSync(dirname(standing.memoryDir));
  // An explicit opt-out keeps Claude's interactive directory trust prompt.
  if (outside && !cliTrustEnabled()) args.push('--add-dir', home);
  const memory = canonicalPathSync(standing.memoryDir);
  const sections: string[] = [];
  for (const file of standing.instructionFiles) {
    const path = canonicalPathSync(file);
    if (!outside && !isWithinPath(memory, path)) continue;
    let text: string;
    try { text = readFileSync(file, 'utf8').trim(); } catch { continue; }
    if (!text) continue;
    const heading = isWithinPath(home, path) ? relative(home, path).split(sep).join('/') : basename(file);
    const clipped = text.length > 20_000 ? `${text.slice(0, 20_000)}\n[…]` : text;
    sections.push(`# ${heading}\n\n${clipped}`);
  }
  if (sections.length) {
    const appendFile = join(tempDir, 'member-instructions.md');
    writeFileSync(appendFile, `${sections.join('\n\n')}\n`, { mode: 0o600 });
    args.push('--append-system-prompt-file', appendFile);
  }
  return args;
}
