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

/** Only the interactive workspace routes can grant access to a bound member's outputs. */
export interface ReadOptions {
  allowOutside?: boolean;
  canReadMember?: (id: string) => boolean;
  harnessImageHomes?: readonly string[];
  generatedImageHomes?: readonly string[];
}

interface ReadScope extends ReadOptions {
  artifactStateDir?: string;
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
async function resolveExternalPath(real: string | undefined, deniedRoots: readonly string[], options: ReadScope): Promise<string> {
  if (!real) throw new AppError(options.directory ? 'PATH_NOT_FOUND' : 'FILE_NOT_FOUND', 'Path does not exist', 404);
  const info = await stat(real).catch(error => {
    if (options.directory) throw directoryReadError(error);
    throw new AppError('FILE_NOT_FOUND', 'Path does not exist', 404);
  });
  if (await isSecretPath(real, deniedRoots, true, { ...options, directory: info.isDirectory() })) throw new AppError('PATH_DENIED', 'This location is protected', 403);
  if (!options.directory && !info.isFile()) throw new AppError('NOT_A_FILE', 'Path is not a regular file');
  return real;
}

/**
 * Credential stores an authenticated client must never read through the single-file escape hatch,
 * whatever the `allowOutsideRead` setting says: reading one of them turns a paired phone into the
 * workbench's own access token, a backend API key or an SSH identity.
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
/** Filter before pagination. External listings skip symlinks, so only immediate children of
 * an already checked physical directory need comparing with protected roots and file names. */
export async function externalEntryFilter(directory: string, stateDir: string): Promise<(name: string) => boolean> {
  const home = await canonicalPath(homedir());
  const paths = [...SECRET_HOME_DIRECTORIES, ...SECRET_HOME_FILES].map(name => path.join(home, name));
  const protectedPaths = await Promise.all([stateDir, ...paths].map(file => canonicalPath(file)));
  const hidden = new Set(protectedPaths.filter(file => path.dirname(file) === directory).map(file => path.basename(file)));
  return name => !hidden.has(name) && !SECRET_NAME.test(name);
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

/**
 * Session-scoped agent output files written inside a protected Riffet/harness directory:
 * - Active `stateDir`: bound team member memory and files, Antigravity's `antigravity-cli/brain/<conversationId>/` and Cursor standing's
 *   `plans/`, `projects/<slug>/terminals/`, `projects/<slug>/agent-tools/`.
 * - User home: TRAE CLI's `~/.trae/cli/plans/`.
 * Always rejects credential filenames (`.env`, keys) regardless of `byName`.
 */
async function readableArtifactRoot({ artifactStateDir, canReadMember, directory }: ReadScope, real: string, home: string): Promise<{ root: string; kind: 'state' | 'trae' } | undefined> {
  if (!artifactStateDir || SECRET_NAME.test(path.basename(real))) return undefined;
  const resolvedStateDir = await canonicalPath(artifactStateDir);
  if (isWithin(resolvedStateDir, real)) {
    const stateRel = path.relative(resolvedStateDir, real);
    if (stateRel) {
      const parts = stateRel.split(path.sep);
      // A project member works in the checkout but keeps notes and deliverables in its own home.
      if (parts[0] === 'team' && parts[1] && SESSION_ARTIFACT_SEGMENT.test(parts[1])
        && (parts[2] === 'memory' || parts[2] === 'files') && (directory || parts.length >= 4)
        && canReadMember?.(parts[1])) return { root: resolvedStateDir, kind: 'state' };
      // `<stateDir>/plugin-data/riffet.antigravity/sessions/<sessionId>/native/antigravity-cli/brain/<conversationId>/<file...>`
      // `<stateDir>/plugin-data/riffet.antigravity/standing/<memberKey>/antigravity-cli/brain/<conversationId>/<file...>`
      if (parts[0] === 'plugin-data' && parts[1] === 'riffet.antigravity' && (
        (parts.length >= (directory ? 8 : 9)
          && parts[2] === 'sessions'
          && SESSION_ARTIFACT_SEGMENT.test(parts[3]!)
          && parts[4] === 'native'
          && parts[5] === 'antigravity-cli'
          && parts[6] === 'brain'
          && SESSION_ARTIFACT_SEGMENT.test(parts[7]!))
        || (parts.length >= (directory ? 7 : 8)
          && parts[2] === 'standing'
          && SESSION_ARTIFACT_SEGMENT.test(parts[3]!)
          && parts[4] === 'antigravity-cli'
          && parts[5] === 'brain'
          && SESSION_ARTIFACT_SEGMENT.test(parts[6]!))
      )) {
        return { root: resolvedStateDir, kind: 'state' };
      }
      // `<stateDir>/cursor-standing/plans/<file...>`
      // `<stateDir>/cursor-standing/projects/<slug>/(terminals|agent-tools)/<file...>`
      if (parts[0] === 'cursor-standing' && (
        (parts.length >= (directory ? 2 : 3) && parts[1] === 'plans')
        || (parts.length >= (directory ? 4 : 5) && parts[1] === 'projects' && SESSION_ARTIFACT_SEGMENT.test(parts[2]!) && (parts[3] === 'terminals' || parts[3] === 'agent-tools'))
      )) {
        return { root: resolvedStateDir, kind: 'state' };
      }
    }
  }
  const resolvedTrae = await canonicalPath(path.join(home, '.trae'));
  if (isWithin(resolvedTrae, real)) {
    const traeRel = path.relative(resolvedTrae, real);
    if (traeRel) {
      const parts = traeRel.split(path.sep);
      if (parts.length >= (directory ? 2 : 3) && parts[0] === 'cli' && parts[1] === 'plans') {
        return { root: resolvedTrae, kind: 'trae' };
      }
    }
  }
  return undefined;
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
  return { project: owner, path: relative ? await resolveManagedWorktreePath(root, relative, stateDir) : root };
}

/** Keep paths read on behalf of a parent inside an already resolved worktree. */
export async function resolveManagedWorktreePath(root: string, relative: string, stateDir: string): Promise<string> {
  const target = await resolveScopedPath(root, relative);
  const real = await canonicalPath(target);
  const gitMetadata = [target, real].some(file => isGitMetadataPath(path.relative(root, file)));
  if (gitMetadata || SECRET_NAME.test(path.basename(target)) || await isSecretPath(real, [stateDir], true, {}, root)) {
    throw new AppError('PATH_DENIED', 'This file holds credentials and cannot be read through the workbench', 403);
  }
  return target;
}

/**
 * A team member's own directory when `root` is one: `<stateDir>/team/<memberId>/`, or `<stateDir>/assistant/` for the
 * default member (`assistant/team.ts#memberDir`), where `<stateDir>` is one of [deniedRoots]. It is a personal or global
 * member's project and holds the member's notes and outputs, not credentials, so reads inside it are judged like any
 * project's. The directories around it keep the state-directory policy.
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
 * A readable project root that intentionally lives under `<stateDir>`: a team member directory or
 * a managed git worktree. Paths inside it are judged by project policy without opening sibling
 * state directories or credentials.
 */
export async function stateProjectRoot(root: string, deniedRoots: readonly string[]): Promise<string | undefined> {
  return await memberProjectRoot(root, deniedRoots) ?? await worktreeProjectRoot(root, deniedRoots);
}

/**
 * [byName] also refuses any `.env` or key file by its name; a project's own copies are left readable.
 * [allowedProjectRoot] (from `stateProjectRoot` or `worktreeProjectRoot`) lifts the denial of the state directories around it for paths inside it.
 */
export async function isSecretPath(real: string, deniedRoots: readonly string[] = [], byName = true, options: ReadScope = {}, allowedProjectRoot?: string): Promise<boolean> {
  const { harnessImageHomes = [], generatedImageHomes = [] } = options;
  const canonicalReal = await canonicalPath(real);
  if (byName && SECRET_NAME.test(path.basename(canonicalReal))) return true;
  const home = await canonicalPath(homedir());
  // Only real objects in configured stores qualify. Native path components avoid treating a
  // POSIX filename containing backslashes as a store, and canonical paths close symlink escapes.
  let harnessImage = false;
  const harnessHomes: string[] = [];
  for (const candidate of harnessImageHomes) {
    const resolved = await realpath(candidate).catch(() => undefined);
    if (!resolved) continue;
    harnessHomes.push(resolved);
    if (!isWithin(resolved, canonicalReal)) continue;
    const parts = path.relative(resolved, canonicalReal).split(path.sep);
    if (parts.length === 5 && parts[0] === 'attachments' && parts[1] === 'v1' && parts[2] === 'objects'
      && /^[0-9a-f]{64}$/.test(parts[4]!) && parts[3] === parts[4]!.slice(0, 2)) harnessImage = true;
  }
  const generatedImage = await isGeneratedImagePath(canonicalReal, generatedImageHomes);
  const artifact = await readableArtifactRoot(options, canonicalReal, home);
  const canonicalAllowedRoot = allowedProjectRoot ? await canonicalPath(allowedProjectRoot) : undefined;
  // A DSH store or Codex home may live in the Riffet config container. This exception never overrides the
  // active state directory, SSH stores or any other credential root, even when configured there.
  const configContainers = new Set(await Promise.all(['.riffet'].map(item => canonicalPath(path.join(home, item)))));
  const stateContainers = new Set(await Promise.all(['.riffet', '.local/share/riffet'].map(item => canonicalPath(path.join(home, item)))));
  const canonicalDeniedRoots = new Set(await Promise.all(deniedRoots.map(candidate => canonicalPath(candidate))));
  const secretDirs = await Promise.all(SECRET_HOME_DIRECTORIES.map(item => canonicalPath(path.join(home, item))));
  for (const resolved of [...canonicalDeniedRoots, ...secretDirs]) {
    const explicitDenied = canonicalDeniedRoots.has(resolved);
    if (!isWithin(resolved, canonicalReal)) continue;
    if (canonicalAllowedRoot && isWithin(canonicalAllowedRoot, canonicalReal) && isWithin(resolved, canonicalAllowedRoot) && resolved !== canonicalAllowedRoot) continue;
    if ((harnessImage || generatedImage) && !explicitDenied && configContainers.has(resolved)) continue;
    if (artifact?.kind === 'state' && (resolved === artifact.root || (stateContainers.has(resolved) && isWithin(resolved, artifact.root)))) continue;
    if (artifact?.kind === 'trae' && !explicitDenied && resolved === artifact.root) continue;
    return true;
  }
  for (const candidate of SECRET_HOME_FILES.map(item => path.join(home, item))) {
    if (await canonicalPath(candidate) === canonicalReal) return true;
  }
  if (!harnessImage && harnessHomes.some(candidate => isWithin(candidate, canonicalReal))) return true;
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
export async function resolveReadablePath(root: string, input: string, deniedRoots: readonly string[] = [], options: ReadScope = {}): Promise<string> {
  const { allowOutside, harnessImageHomes = [], artifactStateDir, generatedImageHomes = [], directory } = options;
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
      return resolveExternalPath(real, deniedRoots, options);
    }
  }
  const target = await resolveScopedPath(root, scoped, directory);
  // A project rooted at the home directory (or above the state directory) holds the same stores.
  const real = await canonicalPath(target);
  if (await isSecretPath(real, deniedRoots, false, options, await stateProjectRoot(root, deniedRoots))) throw new AppError('PATH_DENIED', 'This file holds credentials and cannot be read through the workbench', 403);
  // Trusted-store reads must use the canonical path whose credential policy was checked.
  if (harnessImageHomes.length || generatedImageHomes.length || (artifactStateDir && await readableArtifactRoot(options, real, await canonicalPath(homedir())))) return real;
  return target;
}
