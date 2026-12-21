import { createHash } from 'node:crypto';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionCreateTarget, ExtensionKind, ExtensionScope } from '../../../../packages/contracts/src/extensions.js';
import { AppError } from '../errors.js';
import { assertWithin, isWithin, projectRoot } from '../workspace/scope.js';
import { MAX_CONFIG_DOCUMENT_BYTES, readConfigDocumentBytes, redactSensitiveText } from '../settings/config-documents.js';
import type { AgentExtensionExtraRoot, AgentExtensionLayout } from '@riffet/plugin-api/experimental/agent';
import { abbreviateHomePath, canonicalPath, hasSymlinkBelow } from '@riffet/plugin-api/kit';
import { standingIsolatedProject } from './riffet-skills.js';
import type { ExtensionContext, ExtensionDocumentDescriptor } from './types.js';

export const MAX_SCAN_DEPTH = 7;
export const MAX_SCAN_FILES = 1200;
/** An Agent's plugin manifest sits in a `.<agent>-plugin` directory beside the plugin's own files. */
export const MANIFEST_DIRECTORY = /^\.[a-z0-9]+-plugin$/;

export type SharedRoot = NonNullable<AgentExtensionLayout['sharedRoot']>;
/**
 * A scanned root. `agent` is the layout's own user/project root; `shared` is the layout's
 * `sharedRoot` (a home root shared with other Agents); `extra` is one of the layout's `extraRoots`
 * (a special global root or an additional shared skill home).
 */
export interface SourceRoot { scope: 'user' | 'project'; root: string; displayRoot: string; role: 'agent' | 'shared' | 'extra'; shared?: SharedRoot; extra?: AgentExtensionExtraRoot; }
export interface PluginRoot { source: SourceRoot; root: string; itemId: string; }

export function sha(value: string): string { return createHash('sha256').update(value).digest('hex'); }
export function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
export function text(value: unknown): string | undefined { return typeof value === 'string' && value.trim() ? value.trim() : undefined; }
export function errMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
export function normalizeItemName(value: string): string { return redactSensitiveText(value).trim().slice(0, 160) || 'Unnamed extension'; }

function configuredPath(profile: ExtensionContext['profile'], key: 'configDir' | 'sourceDir'): string | undefined {
  const value = profile.config[key];
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return undefined;
  return path.resolve(value.trim().replace(/^~(?=\/|$)/, os.homedir()));
}

export function userRootFor(ctx: ExtensionContext): string {
  const profile = ctx.profile;
  const configured = configuredPath(profile, 'configDir');
  if (ctx.layout) return ctx.layout.userRoot(profile.config, configured);
  // A backend without an extension layout cannot declare where its extensions live; a configured
  // `configDir` is only its state home and must not silently become the extension root (e.g. a
  // layout-less plugin such as `riffet.grok`). Report the backend unsupported instead.
  throw new AppError('EXTENSION_BACKEND_UNSUPPORTED', 'This backend does not describe where its extensions live', 409);
}

export function sourceRoots(ctx: ExtensionContext, diagnostics: string[]): Promise<SourceRoot[]> {
  return (async () => {
    const configuredUserRoot = userRootFor(ctx);
    let userPath = path.resolve(configuredUserRoot);
    try { userPath = await realpath(userPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        diagnostics.push(`User extension config directory is missing: ${userRootDisplay(userPath)}`);
        userPath = await canonicalPath(userPath);
      } else diagnostics.push(`User config directory could not be resolved (${userRootDisplay(userPath)}): ${errMessage(error)}`);
    }
    const roots: SourceRoot[] = [{ scope: 'user', root: userPath, displayRoot: userRootDisplay(userPath), role: 'agent' }];
    const home = await canonicalPath(os.homedir());
    const configDir = configuredPath(ctx.profile, 'configDir');
    // The layout declares every special root: global provider config (Claude's `.claude.json`) and
    // shared skill homes (Codex/pi/Droid/DSH). Each is canonicalized like the roots they replace.
    for (const extra of ctx.layout?.extraRoots ?? []) {
      const raw = path.resolve(extra.root(ctx.profile.config, configDir));
      const root = await canonicalPath(raw);
      roots.push({ scope: 'user', root, displayRoot: userRootDisplay(root), role: 'extra', extra });
    }
    if (ctx.layout?.sharedRoot) roots.push({ scope: 'user', root: home, displayRoot: userRootDisplay(home), role: 'shared', shared: ctx.layout.sharedRoot });
    if (ctx.project) {
      const root = await projectRoot(ctx.project);
      roots.push({ scope: 'project', root, displayRoot: '.', role: 'agent' });
    }
    return roots;
  })();
}

export function userRootDisplay(root: string): string {
  const abbreviated = abbreviateHomePath(path.resolve(root), os.homedir());
  if (abbreviated === '~') return '~';
  if (abbreviated.startsWith('~/') || abbreviated.startsWith(`~${path.sep}`)) return abbreviated.split(path.sep).join('/');
  return 'profile';
}

export function displayPath(source: SourceRoot['root'], absolute: string, scope: ExtensionScope): string {
  const relative = path.relative(source, absolute).split(path.sep).join('/');
  if (scope === 'project') return relative || '.';
  const prefix = userRootDisplay(source);
  return relative ? `${prefix.replace(/\/$/, '')}/${relative}` : prefix;
}

export async function hasSymlinkAncestor(root: string, target: string): Promise<boolean> {
  return hasSymlinkBelow(root, target);
}

export function createTargetDocumentDescriptor(ctx: ExtensionContext, root: string, scope: 'user' | 'project', relativePath: string, kind: ExtensionKind, projection?: ExtensionDocumentDescriptor['projection']): ExtensionDocumentDescriptor {
  const absolutePath = path.resolve(root, relativePath);
  if (!isWithin(root, absolutePath)) throw new AppError('INVALID_EXTENSION_PATH', 'Extension path must stay inside its selected root', 403);
  const id = sha([ctx.backendId, ctx.profile.id, scope, root, relativePath, kind].join('\0')).slice(0, 40);
  const display = scope === 'project'
    ? relativePath.split(path.sep).join('/')
    : `${userRootDisplay(root).replace(/\/$/, '')}/${relativePath.split(path.sep).join('/')}`;
  return { id, path: display, absolutePath, relativePath, root, scope, language: languageFor(absolutePath), editable: true, applyEffect: applyEffect(ctx), ...(projection ? { projection } : {}) };
}

export function applyEffect(ctx: ExtensionContext): string {
  if (ctx.layout) return ctx.layout.applyEffect;
  return 'A new session may be needed to apply this change.';
}

export function languageFor(filePath: string): ExtensionDocumentDescriptor['language'] {
  switch (path.extname(filePath).toLowerCase()) {
    case '.json': return 'json';
    case '.toml': return 'toml';
    case '.yaml': case '.yml': return 'yaml';
    case '.md': case '.mdc': case '.rules': return 'markdown';
    default: return 'text';
  }
}

export function managedPath(relativePath: string, layout?: AgentExtensionLayout): boolean {
  const normalized = `/${relativePath.split(path.sep).join('/').toLowerCase()}/`;
  const base = path.basename(relativePath).toLowerCase();
  return normalized.includes('/plugins/cache/') || normalized.includes('/plugins/marketplaces/') || normalized.includes('/node_modules/')
    || /(?:^|\/)\.riffet-bridge[^/]*\.patch$/i.test(relativePath)
    || layout?.managedFiles?.some(name => name.toLowerCase() === base) === true;
}

export async function scanFiles(source: SourceRoot, relativeDir: string, matches: (base: string, relative: string) => boolean, diagnostics: string[], maxDepth = MAX_SCAN_DEPTH, realRoot?: string): Promise<Array<{ absolute: string; relative: string; symlink: boolean }>> {
  const result: Array<{ absolute: string; relative: string; symlink: boolean }> = [];
  const start = path.resolve(source.root, relativeDir);
  if (!isWithin(source.root, start)) return result;
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > maxDepth || result.length >= MAX_SCAN_FILES) return;
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return;
      diagnostics.push(`Cannot read extension directory ${displayPath(source.root, directory, source.scope)}: ${errMessage(error)}`);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      if (result.length >= MAX_SCAN_FILES) break;
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(source.root, absolute);
      if (!isWithin(source.root, absolute)) continue;
      if (entry.isSymbolicLink()) {
        if (matches(entry.name, relative)) result.push({ absolute, relative, symlink: true });
        else diagnostics.push(`Skipped shared extension symlink ${displayPath(source.root, absolute, source.scope)}; linked content is read-only.`);
      } else if (entry.isDirectory()) {
        if (entry.name !== '.git' && entry.name !== 'node_modules') await walk(absolute, depth + 1);
      } else if (entry.isFile() && matches(entry.name, relative)) result.push({ absolute, relative, symlink: false });
    }
  };
  try {
    const rootReal = realRoot ?? await realpath(source.root);
    const startReal = await realpath(start);
    assertWithin(rootReal, startReal);
    if (!(await stat(startReal)).isDirectory()) return result;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') diagnostics.push(`Cannot scan extension path ${displayPath(source.root, start, source.scope)}: ${errMessage(error)}`);
    return result;
  }
  await walk(start, 0);
  return result;
}

export async function readCandidate(filePath: string, root: string, realRoot?: string, knownRegularFile = false): Promise<{ content: string; raw: Buffer; symlink: boolean }> {
  const info = knownRegularFile ? undefined : await lstat(filePath);
  const symlink = info ? info.isSymbolicLink() : false;
  const resolvedRoot = realRoot ?? await canonicalPath(root);
  const target = symlink || !knownRegularFile ? await realpath(filePath) : await canonicalPath(filePath);
  assertWithin(resolvedRoot, target, 'EXTENSION_PATH_OUTSIDE_ROOT');
  if (symlink) {
    const targetInfo = await stat(target);
    if (!targetInfo.isFile()) throw new AppError('EXTENSION_NOT_FILE', 'Extension document is not a regular file', 409);
  } else if (info && !info.isFile()) {
    throw new AppError('EXTENSION_NOT_FILE', 'Extension document is not a regular file', 409);
  }
  const raw = await readConfigDocumentBytes(target, MAX_CONFIG_DOCUMENT_BYTES, 'EXTENSION_TOO_LARGE');
  return { content: raw.toString('utf8'), raw, symlink };
}

export function configTargets(ctx: ExtensionContext, source: Pick<SourceRoot, 'scope' | 'role' | 'extra'>): Array<{ relative: string; kind: ExtensionKind; projection?: ExtensionDocumentDescriptor['projection'] }> {
  if (source.role === 'extra') return (source.extra?.configFiles ?? []).map(file => ({ relative: file.relative, kind: file.kind, ...(file.projection ? { projection: file.projection } : {}) }));
  if (source.role !== 'agent') return [];
  const standing = source.scope === 'project' ? standingIsolatedProject(ctx) : undefined;
  if (standing) return [{ relative: standing.mcp, kind: 'mcp' }];
  if (ctx.layout) return ctx.layout.configFiles[source.scope];
  // Without a layout (unit fixtures) no fixed configuration documents are known; every vendor's
  // config document list is declared by its own AgentExtensionLayout.
  return [];
}

export function markdownDirectories(ctx: ExtensionContext, source: Pick<SourceRoot, 'scope' | 'role' | 'shared' | 'extra'>, kind: 'skill' | 'rule' | 'command'): string[] {
  const { scope, role } = source;
  if (role === 'shared') return source.shared?.directories[kind] ?? [];
  if (role === 'extra') return source.extra?.directories?.[kind] ?? [];
  if (role !== 'agent') return [];
  const standing = scope === 'project' ? standingIsolatedProject(ctx) : undefined;
  if (standing) return kind === 'skill' ? [standing.skill] : [];
  if (ctx.layout) return ctx.layout.directories[scope][kind];
  // Vendor markdown directories are declared by each driver's AgentExtensionLayout; a context
  // without one (unit fixtures) scans no conventional markdown directories.
  return [];
}

export function pluginDirectories(ctx: ExtensionContext, scope: SourceRoot['scope'], role: SourceRoot['role']): string[] {
  if (role !== 'agent') return [];
  if (scope === 'project' && standingIsolatedProject(ctx)) return [];
  if (ctx.layout) return ctx.layout.directories[scope].plugin;
  return [];
}

/** A create target that may carry a document projection the service applies when creating it. */
export type DiscoveredCreateTarget = ExtensionCreateTarget & { projection?: ExtensionDocumentDescriptor['projection'] };

export function createTargetList(ctx: ExtensionContext, source: SourceRoot): DiscoveredCreateTarget[] {
  const scope = source.scope;
  if (source.role === 'extra') {
    return (source.extra?.create ?? []).map(target => ({
      ...target, id: `user:${target.id}`, scope: 'user' as const,
      directory: target.directory === '.' ? '' : target.directory,
      ...(target.projection ? { projection: target.projection } : {}),
    }));
  }
  if (source.role === 'shared') return (source.shared?.create ?? []).map(target => ({ ...target, id: `user:${target.id}`, scope: 'user' as const }));
  if (source.role !== 'agent') return [];
  const standing = scope === 'project' ? standingIsolatedProject(ctx) : undefined;
  if (standing) return [
    { id: 'project:skill', label: 'Skill', kind: 'skill', scope, directory: standing.skill },
    { id: 'project:mcp', label: 'Project MCP servers', kind: 'mcp', scope, directory: '', fileName: standing.mcp },
  ];
  // Every create target (markdown directories and fixed-file documents alike) is declared by the
  // backend's AgentExtensionLayout; a context without one (unit fixtures) offers no targets.
  if (!ctx.layout) return [];
  return ctx.layout.create[scope].map(target => ({ ...target, id: `${scope}:${target.id}`, scope, directory: target.directory === '.' ? '' : target.directory, ...(target.projection ? { projection: target.projection } : {}) }));
}

export function isMarkdown(name: string): boolean { return /\.(?:md|mdc|rules)$/i.test(name); }
export function isSkill(name: string): boolean { return name === 'SKILL.md' || name === 'SKILL.md.riffet-disabled'; }
export function builtinSkillPath(relative: string): boolean { return /(?:^|\/)skills\/\.system(?:\/|$)/.test(relative.split(path.sep).join('/')); }
export function skillIdentityPath(relative: string): string { return relative.replace(/SKILL\.md\.riffet-disabled$/, 'SKILL.md'); }
export function pluginManifest(name: string, relative: string): boolean {
  return name === 'plugin.json'
    || name === 'manifest.json' && /(?:^|\/)\.[a-z0-9]+-plugin\//.test(relative)
    || name === 'package.json' && /(?:^|\/)plugins\//.test(`/${relative.split(path.sep).join('/')}`);
}
