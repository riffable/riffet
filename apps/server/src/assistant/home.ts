import { execFile } from 'node:child_process';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { AssistantFile, AssistantMemory, PromptLanguage } from '../../../../packages/contracts/src/index.js';
import { assistantPublicSystemPrompt, assistantSystemPrompt, memberEnvironmentPart, riffetSkills, workbenchAdminPrompt } from '../prompts/index.js';
import { SERVER_VERSION } from '../version.js';

/*
 * The 助理's directory (docs/ASSISTANT.md §2): what its CLI reads besides `AGENTS.md`, which
 * `work-items/assistant.ts` owns. Everything here is plain Markdown the 助理 edits itself, kept under git
 * so a bad edit can be found and undone.
 */

const run = promisify(execFile);
const USER_FILE = 'USER.md';
const MEMORY_DIR = 'memory';
const MEMORY_INDEX = 'MEMORY.md';
export function USER_SEED(lang: PromptLanguage = 'en'): string {
  return lang === 'zh'
    ? '# 用户\n\n<!-- 用户是谁、希望怎么被帮助：稳定的事实和偏好，保持简短。 -->\n'
    : '# User\n\n<!-- Who the user is and how they prefer to be helped: stable facts and preferences, kept brief. -->\n';
}
export function MEMORY_SEED(lang: PromptLanguage = 'en'): string {
  return lang === 'zh'
    ? '# 记忆\n\n<!-- 每条一行；细节写在旁边的主题文件里。 -->\n'
    : '# Memory\n\n<!-- One item per line; put details in topic files beside this index. -->\n';
}
/** The CLI's own per-machine files, which are not the 助理's notes. */
const IGNORED = '.claude/settings.local.json\n.cursor/\n';
/**
 * What is kept under git: the 助理's rules, its notes and its skills. Anything else it leaves in the directory
 * (a download, an MCP file holding a token) stays out of a history that deleting the file would not clean.
 */
const SKILLS_DIR = '.claude/skills';
const COMMITTED = ['AGENTS.md', 'CLAUDE.md', USER_FILE, MEMORY_DIR, SKILLS_DIR, 'packs', '.gitignore'];
/**
 * Capability packs (docs/ASSISTANT.md §8.2): each folder here is a Claude Code plugin the owner put in (skills, the MCP
 * servers they need), loaded with Riffet's own. A pack's `memory.md` seeds a topic file of the same name once.
 */
const PACKS_DIR = 'packs';
export const PLUGIN_PACK_MARKER = '.riffet-plugin.json';
/**
 * The owner's files: the rules the 助理 runs under and what its CLI starts with. It reads them; a change is the
 * owner's to make. MCP files are here because the launch starts their servers without asking again.
 */
const PROTECTED = ['AGENTS.md', 'CLAUDE.md', '.mcp.json', '.claude/settings.json', '.claude/settings.local.json', '.cursor/**', `${PACKS_DIR}/**`];

export interface AssistantHome {
  /** Riffet's text, rewritten on every start; outside the directory, so the 助理 cannot edit what it runs under. */
  systemPromptFile: string;
  memoryDir: string;
  /** Riffet's own skills for the 助理, as a plugin directory its CLI loads for one launch (docs/ASSISTANT.md §8). */
  pluginDir: string;
  /** The capability packs the owner put in its `packs/` folder, read at each launch. */
  packDirs(): string[];
  /** The directory's own MCP servers, when it declares any. */
  mcpConfigFiles(): string[];
  protectedFiles: string[];
  /** What every session starts with, in order: the rules, the owner's profile, the memory index (`CLAUDE.md` and the CLI's memory, for Claude Code). */
  instructionFiles: string[];
  /** The skills the owner added. */
  skillsDir: string;
  /** What a conversation in a shared chat must not read even by absolute path: the profile, the memory, the files. */
  hiddenPaths?: string[];
  /** Riffet's state directory, for backends that restrict shared chats to their own files. */
  publicStateRoot?: string;
}

export interface MemberHomeOptions {
  /** Path to the shared read-only owner profile (`<stateDir>/team/USER.md`). */
  globalUserFile?: string;
  /** Whether this member works inside a bound code project (`scope.kind === 'project'`). */
  projectScoped?: boolean;
  /** The member the directory belongs to; names its system prompt file. */
  memberId?: string;
  /** Whether the member may query and change the workbench (`capabilities.workbenchAdmin`). */
  workbenchAdmin?: boolean;
  /** Whether the member has the task board and its skills (`capabilities.orchestrate`). Defaults to true. */
  orchestrate?: boolean;
  /** Whether the member has delegation tools (`capabilities.delegations`). Defaults to true for legacy callers. */
  delegations?: boolean;
  /**
   * 'public': a conversation in a shared chat. It gets the member's `AGENTS.md` only: not the owner's profile, not the member's memory
   * (its own empty memory directory under `<stateDir>/team-public/`), no workbench admin and no task board (docs/design/channels.md).
   */
  audience?: 'public';
  /** Language used when seeding missing `USER.md` / `MEMORY.md` templates. Defaults to `'en'`. */
  lang?: PromptLanguage;
}

/** Path to the cross-member read-only owner profile (docs/TEAM.md §3.1). */
export function globalUserProfilePath(stateDir: string): string {
  return join(stateDir, 'team', USER_FILE);
}

/** Ensures `<stateDir>/team/USER.md` exists, seeding from the legacy assistant `USER.md` when present. */
export function ensureGlobalUserProfile(stateDir: string, legacyAssistantDir?: string, lang: PromptLanguage = 'en'): string {
  const teamDir = join(stateDir, 'team');
  mkdirSync(teamDir, { recursive: true, mode: 0o700 });
  const target = join(teamDir, USER_FILE);
  if (!existsSync(target)) {
    const legacy = legacyAssistantDir ? read(join(legacyAssistantDir, USER_FILE)) : undefined;
    writeFileSync(target, legacy && legacy.trim() ? legacy : USER_SEED(lang), { mode: 0o600 });
  }
  return target;
}

/** Reads the shared global owner profile and its mtime. */
export function readGlobalUserProfile(stateDir: string): { text: string; updatedAt?: string } {
  const path = globalUserProfilePath(stateDir);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return { text: '' };
    return { text: readFileSync(path, 'utf8'), updatedAt: stat.mtime.toISOString() };
  } catch {
    return { text: '' };
  }
}

/** Writes the shared global owner profile (owner-only; members cannot write it). */
export function writeGlobalUserProfile(stateDir: string, text: string, lang: PromptLanguage = 'en'): { text: string; updatedAt: string } {
  const teamDir = join(stateDir, 'team');
  mkdirSync(teamDir, { recursive: true, mode: 0o700 });
  const path = join(teamDir, USER_FILE);
  const normalized = text.trim() ? `${text.trimEnd()}\n` : USER_SEED(lang);
  writeFileSync(path, normalized, { mode: 0o600 });
  const stat = lstatSync(path);
  return { text: normalized, updatedAt: stat.mtime.toISOString() };
}

/**
 * The shared way of working, then what holds for this member only: where its directory and the owner's profile are,
 * and what its working directory is. Who a member is comes from its `AGENTS.md` alone; the default member is not set apart.
 */
function memberSystemPrompt(options: MemberHomeOptions, memberDir: string, userFile: string, userWritable: boolean): string {
  const environment = [
    memberEnvironmentPart('head', { memberDir, userFile }),
    memberEnvironmentPart(options.projectScoped ? 'workdirProject' : 'workdirOwn'),
    memberEnvironmentPart(userWritable ? 'userWritable' : 'userReadOnly'),
    memberEnvironmentPart('conversation'),
  ].join('\n');
  const parts = [assistantSystemPrompt(), environment, ...(options.workbenchAdmin ? [workbenchAdminPrompt()] : [])];
  return `${parts.join('\n\n')}\n`;
}

/** The prompt of a conversation in a shared chat: nothing names the member directory, the owner's profile or the memory. */
function publicMemberSystemPrompt(options: MemberHomeOptions): string {
  const environment = [
    memberEnvironmentPart('headPublic'),
    ...(options.projectScoped ? [memberEnvironmentPart('workdirProjectPublic')] : []),
  ].join('\n');
  return `${[assistantPublicSystemPrompt(), environment].join('\n\n')}\n`;
}

/** The files a conversation of a team member starts with; each is written only when missing. */
export function ensureMemberHome(stateDir: string, cwd: string, options: MemberHomeOptions = {}): AssistantHome {
  if (options.audience === 'public') return ensurePublicMemberHome(stateDir, cwd, options);
  const lang = options.lang ?? 'en';
  const memoryDir = join(cwd, MEMORY_DIR);
  mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
  seed(join(cwd, USER_FILE), USER_SEED(lang));
  seed(join(memoryDir, MEMORY_INDEX), MEMORY_SEED(lang));
  seed(join(cwd, '.gitignore'), IGNORED);
  const runtimeDir = join(stateDir, 'assistant-runtime');
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const taskBoard = options.orchestrate ?? true;
  const delegations = options.delegations ?? true;
  const pluginDir = taskBoard && delegations
    ? join(runtimeDir, 'riffet')
    : join(runtimeDir, 'riffet-skills', `t${Number(taskBoard)}d${Number(delegations)}`);
  writeSkillPlugin(pluginDir, { taskBoard, delegations });
  const mcp = join(cwd, '.mcp.json');
  const globalUserFile = options.globalUserFile && existsSync(options.globalUserFile) ? options.globalUserFile : undefined;
  const userFile = globalUserFile ?? join(cwd, USER_FILE);
  const systemPromptFile = join(runtimeDir, `system-prompt-${/^[\w-]+$/.test(options.memberId ?? '') ? options.memberId : 'assistant'}.md`);
  const text = memberSystemPrompt(options, cwd, userFile, !globalUserFile);
  if (read(systemPromptFile) !== text) writeFileSync(systemPromptFile, text, { mode: 0o600 });
  const protectedFiles = [
    ...PROTECTED.map(file => join(cwd, file)),
    join(stateDir, 'team', PACKS_DIR, '**'),
    ...(globalUserFile ? [globalUserFile] : []),
  ];
  return {
    systemPromptFile, memoryDir, pluginDir, packDirs: () => packs([join(cwd, PACKS_DIR), join(stateDir, 'team', PACKS_DIR)], memoryDir), mcpConfigFiles: () => existsSync(mcp) ? [mcp] : [], protectedFiles,
    instructionFiles: [join(cwd, 'AGENTS.md'), userFile, join(memoryDir, MEMORY_INDEX)], skillsDir: join(cwd, SKILLS_DIR),
  };
}

/**
 * The launch files of a member's conversation in a shared chat. The member's MCP servers, skills and packs are
 * the same; what is left out is everything the owner or the member wrote for itself: `USER.md` and the memory.
 */
function ensurePublicMemberHome(stateDir: string, cwd: string, options: MemberHomeOptions): AssistantHome {
  const id = /^[\w-]+$/.test(options.memberId ?? '') ? options.memberId! : 'assistant';
  const memoryDir = join(stateDir, 'team-public', id, MEMORY_DIR);
  mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
  const runtimeDir = join(stateDir, 'assistant-runtime');
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const delegations = options.delegations ?? true;
  const pluginDir = join(runtimeDir, 'riffet-skills', `t0d${Number(delegations)}`);
  writeSkillPlugin(pluginDir, { taskBoard: false, delegations });
  const mcp = join(cwd, '.mcp.json');
  const systemPromptFile = join(runtimeDir, `system-prompt-${id}-public.md`);
  const text = publicMemberSystemPrompt(options);
  if (read(systemPromptFile) !== text) writeFileSync(systemPromptFile, text, { mode: 0o600 });
  return {
    systemPromptFile, memoryDir, pluginDir, packDirs: () => packs([join(cwd, PACKS_DIR), join(stateDir, 'team', PACKS_DIR)], memoryDir), mcpConfigFiles: () => existsSync(mcp) ? [mcp] : [],
    protectedFiles: [...PROTECTED.map(file => join(cwd, file)), join(stateDir, 'team', PACKS_DIR, '**')],
    instructionFiles: [join(cwd, 'AGENTS.md')], skillsDir: join(cwd, SKILLS_DIR),
    hiddenPaths: [join(cwd, MEMORY_DIR), join(cwd, 'files'), join(cwd, USER_FILE), globalUserProfilePath(stateDir)],
    publicStateRoot: stateDir,
  };
}

/** The pack folders that are plugins across [roots] (earlier roots take precedence on name collisions); each one's memory seed is written once, beside the index, as `<pack>.md`. */
function packs(roots: readonly string[], memoryDir: string): string[] {
  const seen = new Set<string>();
  const found: string[] = [];
  for (const root of roots) {
    let names: string[];
    try { if (!lstatSync(root).isDirectory()) continue; names = readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (name.startsWith('.') || seen.has(name)) continue;
      const dir = join(root, name);
      try { if (!lstatSync(dir).isDirectory() || !lstatSync(join(dir, '.claude-plugin', 'plugin.json')).isFile()) continue; } catch { continue; }
      // Plugin-managed copies from the old assistant directory are superseded by the shared plugin sync.
      if (root === roots[0] && existsSync(join(dir, PLUGIN_PACK_MARKER))) continue;
      seen.add(name);
      const seedFile = join(dir, 'memory.md');
      try { if (lstatSync(seedFile).isFile() && /^[\w.-]+$/.test(name)) seed(join(memoryDir, `${name}.md`), readFileSync(seedFile, 'utf8')); } catch { /* no seed */ }
      found.push(dir);
    }
  }
  return found;
}

function read(path: string): string | undefined { try { return readFileSync(path, 'utf8'); } catch { return undefined; } }

const TASK_BOARD_SKILLS = new Set(['tasks', 'briefing', 'progress']);
const DELEGATION_SKILLS = new Set(['delegations']);

/**
 * Riffet's skills for a standing member, laid out as the plugin `riffet`, so its CLI lists them as `riffet:<name>`
 * beside the directory's own. Filtered to the capabilities the member actually has so disabled tools are not
 * advertised in its prompt. Rewritten on every start outside the member directory so the member cannot edit them.
 */
function writeSkillPlugin(dir: string, caps: { taskBoard: boolean; delegations: boolean }): void {
  const pluginMetaDir = join(dir, '.claude-plugin');
  const skillsDir = join(dir, 'skills');
  mkdirSync(pluginMetaDir, { recursive: true, mode: 0o700 });
  mkdirSync(skillsDir, { recursive: true, mode: 0o700 });
  const manifestPath = join(pluginMetaDir, 'plugin.json');
  const manifest = `${JSON.stringify({ name: 'riffet', version: SERVER_VERSION, description: "Riffet's own skills for the personal assistant" }, null, 2)}\n`;
  if (read(manifestPath) !== manifest) writeFileSync(manifestPath, manifest, { mode: 0o600 });
  const wanted = new Set<string>();
  for (const skill of riffetSkills('assistant')) {
    if (!caps.taskBoard && TASK_BOARD_SKILLS.has(skill.name)) continue;
    if (!caps.delegations && DELEGATION_SKILLS.has(skill.name)) continue;
    wanted.add(skill.name);
    const skillDir = join(skillsDir, skill.name);
    mkdirSync(skillDir, { recursive: true, mode: 0o700 });
    const skillPath = join(skillDir, 'SKILL.md');
    if (read(skillPath) !== skill.text) writeFileSync(skillPath, skill.text, { mode: 0o600 });
  }
  for (const entry of readdirSync(skillsDir)) {
    if (!wanted.has(entry)) rmSync(join(skillsDir, entry), { recursive: true, force: true });
  }
}

/** Longest text of one memory file the owner is shown, how many topic files, and how many names are looked at to find them. */
const MEMORY_FILE_CHARS = 20_000;
const MEMORY_FILES = 200;
const MEMORY_SCANNED = 2000;

/**
 * What the 助理 remembers, for its owner to read. The workspace file routes refuse the state directory, where
 * this lives, so its memory has a reader of its own: `USER.md`, the index, and the Markdown files beside the
 * index. A link the 助理 left there (a file, or the memory directory itself) is not followed, so this never
 * reads outside its memory; a file is read up to its cap, and only the newest files are read at all.
 */
export function readAssistantMemory(cwd: string, globalUserFile?: string): AssistantMemory {
  let updatedAt = '';
  const stamp = (path: string): string | undefined => {
    try { const stat = lstatSync(path); return stat.isFile() ? stat.mtime.toISOString() : undefined; } catch { return undefined; }
  };
  const file = (path: string, modifiedAt = stamp(path)): { text: string; modifiedAt: string } | undefined => {
    if (!modifiedAt) return undefined;
    let fd: number | undefined;
    try {
      // A character is at most four bytes; one more byte than that tells a longer file from one that fits.
      const buffer = Buffer.alloc(MEMORY_FILE_CHARS * 4 + 1);
      fd = openSync(path, 'r');
      const text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString('utf8');
      if (modifiedAt > updatedAt) updatedAt = modifiedAt;
      return { text: text.length > MEMORY_FILE_CHARS ? `${text.slice(0, MEMORY_FILE_CHARS)}\n…` : text, modifiedAt };
    } catch { return undefined; }
    finally { if (fd !== undefined) closeSync(fd); }
  };
  const dir = join(cwd, MEMORY_DIR);
  let own = false;
  try { own = lstatSync(dir).isDirectory(); } catch { /* no memory yet */ }
  let names: string[] = [];
  if (own) try { names = readdirSync(dir).filter(name => name.endsWith('.md') && name !== MEMORY_INDEX).slice(0, MEMORY_SCANNED); } catch { /* unreadable: nothing to show */ }
  const entries = names.flatMap(name => { const modifiedAt = stamp(join(dir, name)); return modifiedAt ? [{ name, modifiedAt }] : []; })
    .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, MEMORY_FILES)
    .flatMap(({ name, modifiedAt }) => { const read = file(join(dir, name), modifiedAt); return read ? [{ name, ...read }] : []; });
  const profilePath = globalUserFile && existsSync(globalUserFile) ? globalUserFile : join(cwd, USER_FILE);
  return { profile: file(profilePath)?.text ?? '', index: own ? file(join(dir, MEMORY_INDEX))?.text ?? '' : '', entries, ...(updatedAt ? { updatedAt } : {}) };
}
/**
 * The owner removes one topic file of the 助理's memory. Only a regular Markdown file beside the index, named as
 * `readAssistantMemory` lists it; the removal is committed at once, so the history can bring it back.
 */
export async function forgetAssistantMemory(cwd: string, name: string): Promise<void> {
  const dir = join(cwd, MEMORY_DIR);
  const valid = /^[^/\\\0]+\.md$/.test(name) && name !== MEMORY_INDEX && !name.startsWith('.');
  let file = false;
  try { file = valid && lstatSync(dir).isDirectory() && lstatSync(join(dir, name)).isFile(); } catch { file = false; }
  if (!file) throw Object.assign(new Error('No such memory'), { code: 'MEMORY_NOT_FOUND' });
  rmSync(join(dir, name));
  await commitAssistantHome(cwd);
}

/** Where the 助理 leaves what it made for the owner: drafts, research, exports (docs/ASSISTANT.md §3.2). */
export const FILES_DIR = 'files';
const LISTED_FILES = 200;

/**
 * The files the 助理 made for the owner, newest first: regular files directly in `files/` and one folder below it.
 * Links are not followed, so nothing outside the folder is listed or served.
 */
export function listAssistantFiles(cwd: string): AssistantFile[] {
  const root = join(cwd, FILES_DIR);
  try { if (!lstatSync(root).isDirectory()) return []; } catch { return []; }
  const found: AssistantFile[] = [];
  const visit = (relative: string, depth: number) => {
    let names: string[];
    try { names = readdirSync(join(root, relative)); } catch { return; }
    for (const name of names.slice(0, MEMORY_SCANNED)) {
      if (name.startsWith('.')) continue;
      const path = relative ? `${relative}/${name}` : name;
      let stat;
      try { stat = lstatSync(join(root, path)); } catch { continue; }
      if (stat.isDirectory() && depth < 1) visit(path, depth + 1);
      else if (stat.isFile()) found.push({ path, size: stat.size, modifiedAt: stat.mtime.toISOString() });
    }
  };
  visit('', 0);
  return found.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, LISTED_FILES);
}

/** The absolute path of one listed file, or undefined for anything that is not one. */
export function assistantFilePath(cwd: string, path: string): string | undefined {
  return listAssistantFiles(cwd).some(file => file.path === path) ? join(cwd, FILES_DIR, path) : undefined;
}

function seed(path: string, text: string): void { if (!existsSync(path)) writeFileSync(path, text, { mode: 0o600 }); }

const GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'user.name=Riffet', '-c', 'user.email=riffet@localhost', '-c', 'commit.gpgsign=false'];

/**
 * Records the directory's current files as a commit when anything changed. History is the undo for what the 助理
 * writes to its own memory; a host without git simply has none. Returns whether a commit was made.
 */
export async function commitAssistantHome(cwd: string, at = new Date()): Promise<boolean> {
  const git = (...args: string[]) => run('git', [...GIT, ...args], { cwd, timeout: 20_000, maxBuffer: 1024 * 1024 });
  try {
    if (!existsSync(join(cwd, '.git'))) await git('init', '-q');
    const [present, gone] = [COMMITTED.filter(path => existsSync(join(cwd, path))), COMMITTED.filter(path => !existsSync(join(cwd, path)))];
    if (present.length) await git('add', '-A', '--', ...present);
    // A path removed whole is not something `add` can be pointed at: its files leave the index here.
    if (gone.length) await git('rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...gone);
    // Exits 1 when something is staged, which is the one case there is a commit to make.
    const staged = await git('diff', '--cached', '--quiet').then(() => false, () => true);
    if (!staged) return false;
    await git('commit', '-q', '-m', at.toISOString());
    return true;
  } catch {
    return false;
  }
}
