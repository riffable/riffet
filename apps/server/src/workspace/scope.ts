import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { Project } from '../../../../packages/contracts/src/index.js';
import { assertWithin, isWithin, projectDirectory, resolveScopedPath } from '../../../../packages/plugin-api/src/kit/workspace.js';
import { canonicalPath, canonicalPathSync, isWithinCanonical, isWithinCanonicalSync, samePath, samePathSync } from '../../../../packages/plugin-api/src/kit/paths.js';
import { AppError } from '../errors.js';
import { assertTaskWorkspaceAvailable } from '../task-workspace-identity.js';

export type ProjectRef = Project | string;

export async function projectRoot(project: ProjectRef): Promise<string> {
  if (typeof project !== 'string') await assertTaskWorkspaceAvailable(project);
  return projectDirectory(project);
}

export { assertWithin, canonicalPath, canonicalPathSync, isWithin, isWithinCanonical, isWithinCanonicalSync, resolveScopedPath, samePath, samePathSync };

export function toProjectRelative(root: string, target: string): string {
  assertWithin(root, target);
  const relative = path.relative(root, target);
  return relative.split(path.sep).join('/');
}

/** Git metadata components, including equivalent spellings on case-insensitive and Windows filesystems. */
export function isGitMetadataPath(relative: string): boolean {
  return relative.split(path.sep).some(part => /^\.git[. ]*$/i.test(part));
}

export interface ReadOptions {
  allowOutside?: boolean;
  generatedImageHomes?: readonly string[];
}

interface ReadScope extends ReadOptions {
  directory?: boolean;
}

/** Keep a refused directory traversal distinct from a missing directory. */
export function directoryReadError(error: unknown): AppError {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR'
    ? new AppError('PATH_NOT_FOUND', 'Directory does not exist', 404)
    : new AppError('DIRECTORY_UNREADABLE', 'Directory cannot be read', 403);
}

/** An outside read names one existing file or one directory. Search and writes stay project-scoped. */
async function resolveExternalPath(real: string | undefined, options: ReadScope): Promise<string> {
  if (!real) throw new AppError(options.directory ? 'PATH_NOT_FOUND' : 'FILE_NOT_FOUND', 'Path does not exist', 404);
  const info = await stat(real).catch(error => {
    if (options.directory) throw directoryReadError(error);
    throw new AppError('FILE_NOT_FOUND', 'Path does not exist', 404);
  });
  if (!options.directory && !info.isFile()) throw new AppError('NOT_A_FILE', 'Path is not a regular file');
  return real;
}

/**
 * Credential stores refused by non-interactive boundaries (workbench file writes, multi-file HTML
 * site previews, workflow delivery review, and task-workspace root placement). Interactive single-file
 * reads and directory listings for an authenticated client do not consult this list.
 */
const SECRET_HOME_DIRECTORIES = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.config/gcloud', '.config/gh', '.riffet', '.local/share/riffet', '.trae'];
const SECRET_HOME_FILES = ['.netrc', '.git-credentials', '.npmrc', '.pypirc', '.claude.json', '.codex/auth.json', '.claude/.credentials.json', '.config/cursor/auth.json', '.factory/auth.json', '.claude/settings.json', '.cursor/cli-config.json', '.traecli.toml', '.gemini/oauth_creds.json', '.gemini/google_accounts.json', '.gemini/antigravity-cli/settings.json'];
const SECRET_NAME = /^(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.+\.(?:pem|key|p12|pfx|keystore|jks))$/i;
const SECRET_PROJECT_PATHS = [...SECRET_HOME_DIRECTORIES, ...SECRET_HOME_FILES];

/** History accepts portable relative paths and excludes credential names even outside the user's home. */
export function isProtectedProjectPath(relative: string): boolean {
  const parts = relative.split('/');
  if (Buffer.byteLength(relative) > 4096 || parts.length > 128 || relative.includes('\\') || relative.includes('\0')) return true;
  return parts.some((part, index) => {
    if (!part || part === '.' || part === '..' || isGitMetadataPath(part) || SECRET_NAME.test(part)) return true;
    const suffix = parts.slice(index).join('/');
    return SECRET_PROJECT_PATHS.some(secret => suffix === secret || suffix.startsWith(secret + '/'));
  });
}

const SESSION_ARTIFACT_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const GENERATED_IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,191}\.(?:png|jpe?g|gif|webp|bmp|avif)$/i;

/**
 * Whether `real` is a regular generated-image artifact written by Codex under
 * `<codexHome>/generated_images/<threadId>/<imageFile>`.
 */
async function isGeneratedImagePath(real: string, generatedImageHomes: readonly string[]): Promise<boolean> {
  if (!generatedImageHomes.length || SECRET_NAME.test(path.basename(real))) return false;
  for (const candidate of generatedImageHomes) {
    const resolved = await realpath(candidate).catch(() => undefined);
    if (!resolved || !isWithin(resolved, real)) continue;
    const rel = path.relative(resolved, real);
    if (!rel) continue;
    const parts = rel.split(path.sep);
    if (parts.length === 3 && parts[0] === 'generated_images' && SESSION_ARTIFACT_SEGMENT.test(parts[1]!) && GENERATED_IMAGE_NAME.test(parts[2]!)) return true;
  }
  return false;
}

const WORKTREE_PROJECT_HASH = /^[0-9a-f]{24}$/;

/**
 * A managed git worktree directory when `root` is one: `<stateDir>/worktrees/<24-hex>/<branch>`,
 * where `<stateDir>` is one of [deniedRoots] (`git/worktrees.ts#createWorktree`). Unlike the state
 * files around it, a worktree is a normal repository checkout of the user's project, so reads and
 * writes inside it follow project policy (with `.git` and symlink escapes still refused).
 */
export async function worktreeProjectRoot(root: string, deniedRoots: readonly string[]): Promise<string | undefined> {
  const real = await realpath(root).catch(() => undefined);
  if (!real) return undefined;
  const branchDir = path.basename(real);
  const projectHashDir = path.dirname(real);
  const projectHash = path.basename(projectHashDir);
  const worktreesDir = path.dirname(projectHashDir);
  if (!branchDir || branchDir === '.' || branchDir === '..' || !WORKTREE_PROJECT_HASH.test(projectHash) || path.basename(worktreesDir) !== 'worktrees') return undefined;
  const container = path.dirname(worktreesDir);
  for (const candidate of deniedRoots) {
    if (await canonicalPath(candidate) === container) return real;
  }
  return undefined;
}

/** Resolve an absolute file path from one project to a registered managed descendant worktree. */
export async function managedWorktreeFile(
  origin: Project,
  input: string,
  stateDir: string,
  projects: () => readonly Project[],
  allowRoot = false,
): Promise<{ project: Project; path: string } | undefined> {
  const expanded = expandHomePath(input);
  if (!path.isAbsolute(expanded) || expanded.includes('\0')) return undefined;
  const rawAbsolute = path.resolve(expanded);
  const state = await canonicalPath(stateDir);
  const rawState = path.resolve(stateDir);
  // Paths emitted by a tool can use either spelling of the state directory (e.g. /tmp on macOS or symlinked $HOME).
  let relativeToState: string | undefined;
  if (isWithin(state, rawAbsolute)) relativeToState = path.relative(state, rawAbsolute);
  else if (isWithin(rawState, rawAbsolute)) relativeToState = path.relative(rawState, rawAbsolute);
  else {
    const canonicalAbsolute = await canonicalPath(rawAbsolute);
    if (isWithin(state, canonicalAbsolute)) relativeToState = path.relative(state, canonicalAbsolute);
  }
  if (!relativeToState) return undefined;
  const parts = relativeToState.split(path.sep);
  if (parts[0] !== 'worktrees' || !WORKTREE_PROJECT_HASH.test(parts[1] ?? '') || parts.length < (allowRoot ? 3 : 4)) return undefined;
  const root = path.join(state, ...parts.slice(0, 3));
  const relative = parts.slice(3).join(path.sep);
  if (await samePath(root, origin.cwd)) return { project: origin, path: path.join(root, relative) };

  const registered = projects();
  let owner: Project | undefined;
  for (const project of registered) {
    if (!project.system && project.worktree && await samePath(project.cwd, root)) {
      owner = project;
      break;
    }
  }
  if (!owner || owner.id === origin.id) return undefined;
  const byId = new Map(registered.map(project => [project.id, project]));
  const seen = new Set([owner.id]);
  let parent = owner.worktree?.originProjectId;
  while (parent !== origin.id) {
    if (!parent || seen.has(parent)) return undefined;
    seen.add(parent);
    parent = byId.get(parent)?.worktree?.originProjectId;
  }

  if (await worktreeProjectRoot(root, [stateDir]) !== root) return undefined;
  return { project: owner, path: relative ? await resolveManagedWorktreePath(root, relative) : root };
}

/** Keep paths read on behalf of a parent inside an already resolved worktree. */
export async function resolveManagedWorktreePath(root: string, relative: string): Promise<string> {
  const target = await resolveScopedPath(root, relative);
  const real = await canonicalPath(target);
  if ([target, real].some(file => isGitMetadataPath(path.relative(root, file)))) {
    throw new AppError('PATH_DENIED', 'Git\'s own files are not read across projects', 403);
  }
  return target;
}

/**
 * A team member's own directory when `root` is one: `<stateDir>/team/<memberId>/`, or `<stateDir>/assistant/` for the
 * default member (`assistant/team.ts#memberDir`), where `<stateDir>` is one of [deniedRoots]. It is a personal or global
 * member's project and holds the member's notes and outputs, not credentials, so multi-file HTML previews inside it are
 * judged like any project's. The directories around it keep the state-directory policy.
 */
export async function memberProjectRoot(root: string, deniedRoots: readonly string[]): Promise<string | undefined> {
  const real = await realpath(root).catch(() => undefined);
  if (!real) return undefined;
  const member = path.basename(path.dirname(real)) === 'team' && SESSION_ARTIFACT_SEGMENT.test(path.basename(real));
  if (!member && path.basename(real) !== 'assistant') return undefined;
  const container = member ? path.dirname(path.dirname(real)) : path.dirname(real);
  // Only the active state directory, named by the caller: another instance's members are not this one's projects.
  for (const candidate of deniedRoots) {
    if (await canonicalPath(candidate) === container) return real;
  }
  return undefined;
}

/**
 * A project root that intentionally lives under `<stateDir>`: a team member directory or
 * a managed git worktree. Paths inside it are judged by project policy without opening sibling
 * state directories or credentials.
 */
export async function stateProjectRoot(root: string, deniedRoots: readonly string[]): Promise<string | undefined> {
  return await memberProjectRoot(root, deniedRoots) ?? await worktreeProjectRoot(root, deniedRoots);
}

/**
 * Whether [real] hits a credential store or [deniedRoots].
 * [byName] also refuses any `.env` or key file by its name.
 * [allowedProjectRoot] (from `stateProjectRoot` or `worktreeProjectRoot`) lifts the denial of the state directories around it for paths inside it.
 */
export async function isSecretPath(real: string, deniedRoots: readonly string[] = [], byName = true, allowedProjectRoot?: string): Promise<boolean> {
  const canonicalReal = await canonicalPath(real);
  if (byName && SECRET_NAME.test(path.basename(canonicalReal))) return true;
  const home = await canonicalPath(homedir());
  const canonicalAllowedRoot = allowedProjectRoot ? await canonicalPath(allowedProjectRoot) : undefined;
  const canonicalDeniedRoots = await Promise.all(deniedRoots.map(candidate => canonicalPath(candidate)));
  const secretDirs = await Promise.all(SECRET_HOME_DIRECTORIES.map(item => canonicalPath(path.join(home, item))));
  for (const resolved of [...new Set([...canonicalDeniedRoots, ...secretDirs])]) {
    if (!isWithin(resolved, canonicalReal)) continue;
    if (canonicalAllowedRoot && isWithin(canonicalAllowedRoot, canonicalReal) && isWithin(resolved, canonicalAllowedRoot) && resolved !== canonicalAllowedRoot) continue;
    return true;
  }
  for (const candidate of SECRET_HOME_FILES.map(item => path.join(home, item))) {
    if (await canonicalPath(candidate) === canonicalReal) return true;
  }
  return false;
}

/**
 * Expand a leading `~` or `~/` to the server user's home directory, mirroring project picker and
 * settings inputs. Bare `~user/...` stays untouched.
 */
export function expandHomePath(input: string): string {
  if (input === '~') return homedir();
  if (input.startsWith('~/')) return path.join(homedir(), input.slice(2));
  return input;
}

/**
 * Resolve a path for reading. Project paths keep the strict scoping; an explicit absolute
 * (or `~/`) path outside the project may grant a single-file read or a directory listing.
 * Read-only image callers may also pass `generatedImageHomes` to allow agent-generated images
 * under `<home>/generated_images/<thread>/<image>` even when general outside reads are disabled.
 */
export async function resolveReadablePath(root: string, input: string, options: ReadScope = {}): Promise<string> {
  const { allowOutside, generatedImageHomes = [], directory } = options;
  if (typeof input !== 'string' || input.includes('\0')) throw new AppError('INVALID_PATH', 'Path is invalid');
  const expanded = expandHomePath(input);
  let scoped = expanded;
  if (path.isAbsolute(expanded) && !isWithin(root, path.resolve(expanded))) {
    const realRoot = await canonicalPath(root);
    const real = await realpath(path.resolve(expanded)).catch(error => {
      if (directory && allowOutside) throw directoryReadError(error);
      return undefined;
    });
    if (real && isWithin(realRoot, real)) {
      scoped = real;
    } else if (allowOutside || (generatedImageHomes.length && real && await isGeneratedImagePath(real, generatedImageHomes))) {
      return resolveExternalPath(real, options);
    }
  }
  return resolveScopedPath(root, scoped, directory);
}
