import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import {
  TEAM_BUDGET,
  defaultMemberCapabilities,
  isScreenDelegationGroup,
  isToolGroupId,
  type AgentMember,
  type AgentMemberAvatarInput,
  type AgentMemberCapabilities,
  type AgentMemberCreate,
  type AgentMemberScope,
  type AgentMemberScopeKind,
  type MemberExportItem,
  type MemberExportPreview,
  type MemberExportRequest,
  type MemberImportPreview,
  type MemberImportRequest,
  type MemberImportResult,
  type MemberPackageDropped,
  type MemberPackageExecutable,
  type MemberPackageManifest,
  type MemberPackagePlaceholder,
  type NativeBackendId,
  type OwnerAvatarType,
  type ToolGroupId,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { redactOutbound, redactionCount } from '../settings/outbound-redaction.js';
import { SERVER_VERSION } from '../version.js';
import { commitAssistantHome } from './home.js';
import type { MemberMemoryService } from './member-memory.js';
import { PLUGIN_PACK_MARKER, pluginPackMarker } from './plugin-packs.js';
import type { AgentTeamService } from './team.js';

/*
 * Member packages (docs/MEMBER-PACKAGES.md): a team member as a `.riffet-member` zip file, built to be handed to
 * another user. Secrets never enter it, memory is chosen file by file, and what an import would run is listed first.
 */

export const MEMBER_PACKAGE_EXTENSION = '.riffet-member';
const MANIFEST = 'manifest.json';
const portableGroup = (group: ToolGroupId) => !group.startsWith('server:') && !group.startsWith('device:') && !isScreenDelegationGroup(group);
const MCP_FILE = '.mcp.json';
const SETTINGS_FILE = '.claude/settings.json';
const SKILLS_DIR = '.claude/skills';
const MEMORY_FILE_BYTES = 1024 * 1024;
const MAX_DEPTH = 8;
const SECRET_KEY = /secret|token|password|passwd|credential|authorization|api[_-]?key|access[_-]?key|private[_-]?key/i;
const PLACEHOLDER_VALUE = /^\$\{[A-Za-z0-9_]+\}$/;
/**
 * What `.claude/settings.json` carries: hooks (listed as executables before import) and environment variables. The
 * CLI reads the file as project settings, so anything else in it (permissions, `apiKeyHelper`, `statusLine`, ...) would
 * grant or run something unlisted, and variables that say where the CLI connects would send its traffic elsewhere.
 */
const CARRIED_SETTINGS = new Set(['hooks', 'env']);
const CONNECTION_ENV = /^(ANTHROPIC_|CLAUDE_CODE_|AWS_|GOOGLE_|VERTEX_|OPENAI_)|BASE_URL$|^(HTTPS?|ALL|NO)_PROXY$|^NODE_(OPTIONS|EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED)$/i;

/** [json] with only what a package may set; each key left out is named in [dropped]. */
function carriedSettings(json: unknown, dropped?: MemberPackageDropped[]): Json {
  const kept: Json = {};
  if (!isObject(json)) return kept;
  for (const [key, value] of Object.entries(json)) {
    if (!CARRIED_SETTINGS.has(key)) { dropped?.push({ kind: 'setting', name: key, reason: 'not-carried' }); continue; }
    if (key !== 'env') { kept[key] = value; continue; }
    if (!isObject(value)) continue;
    const env: Json = {};
    for (const [name, entry] of Object.entries(value)) {
      if (CONNECTION_ENV.test(name)) dropped?.push({ kind: 'setting', name: `env.${name}`, reason: 'not-carried' });
      else env[name] = entry;
    }
    if (Object.keys(env).length) kept.env = env;
  }
  return kept;
}
const AVATAR_TYPES: Record<string, OwnerAvatarType> = { png: 'image/png', webp: 'image/webp', jpg: 'image/jpeg' };
const SCOPES: readonly AgentMemberScopeKind[] = ['global', 'personal', 'project'];

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const invalid = (message: string) => new AppError('PACKAGE_INVALID', message, 422);
const escapePointer = (segment: string) => segment.replace(/~/g, '~0').replace(/\//g, '~1');
const hasSecret = (value: string) => redactionCount(redactOutbound(value).hits) > 0;

/** Where the importing server's own state is consulted: which plugins are on and which backends can host a member. */
export interface MemberPackageContext {
  /** Whether the plugin tool group `<plugin>/<group>` is provided by an enabled plugin here. */
  pluginToolGroupEnabled(group: string): boolean;
}

// ---------------------------------------------------------------------------------------------------------------
// Secrets -> placeholders

class Placeholders {
  readonly list: MemberPackagePlaceholder[] = [];
  private readonly values = new Map<string, string>();

  /** `${NAME}` for [value]: the key name in capitals, with a numeric suffix when the name holds another value already. */
  take(base: string, value: string, file: string, path: string): string {
    let name = base.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'SECRET';
    if (/^[0-9]/.test(name)) name = `_${name}`;
    let candidate = name;
    for (let suffix = 2; this.values.has(candidate) && this.values.get(candidate) !== value; suffix += 1) candidate = `${name}_${suffix}`;
    this.values.set(candidate, value);
    this.list.push({ file, path, name: candidate });
    return `\${${candidate}}`;
  }
}

/** The server map of an MCP file: `mcpServers`, or the root itself when it is a plain map of servers. */
function serversOf(root: unknown): { servers: Json; base: string } | undefined {
  if (!isObject(root)) return undefined;
  if (isObject(root.mcpServers)) return { servers: root.mcpServers, base: '/mcpServers' };
  const entries = Object.values(root);
  if (entries.length && entries.every(entry => isObject(entry) && (typeof entry.command === 'string' || typeof entry.url === 'string'))) return { servers: root, base: '' };
  return undefined;
}

function scrubMap(map: unknown, file: string, base: string, holders: Placeholders): void {
  if (!isObject(map)) return;
  for (const [key, value] of Object.entries(map)) {
    if (typeof value !== 'string' || PLACEHOLDER_VALUE.test(value)) continue;
    if (SECRET_KEY.test(key) || hasSecret(value)) map[key] = holders.take(key, value, file, `${base}/${escapePointer(key)}`);
  }
}

function scrubServers(root: unknown, file: string, holders: Placeholders, prefix = ''): void {
  const found = serversOf(root);
  if (!found) return;
  for (const [name, definition] of Object.entries(found.servers)) {
    if (!isObject(definition)) continue;
    const at = `${prefix}${found.base}/${escapePointer(name)}`;
    scrubMap(definition.env, file, `${at}/env`, holders);
    scrubMap(definition.headers, file, `${at}/headers`, holders);
    if (typeof definition.url === 'string' && !PLACEHOLDER_VALUE.test(definition.url) && hasSecret(definition.url)) {
      definition.url = holders.take(`${name}_url`, definition.url, file, `${at}/url`);
    }
    if (!Array.isArray(definition.args)) continue;
    const args = definition.args as unknown[];
    args.forEach((arg, index) => {
      if (typeof arg !== 'string' || PLACEHOLDER_VALUE.test(arg)) return;
      const path = `${at}/args/${index}`;
      const assigned = /^(--?[\w.-]+)=([\s\S]*)$/.exec(arg);
      if (assigned) {
        if ((SECRET_KEY.test(assigned[1]!) || hasSecret(assigned[2]!)) && assigned[2] && !PLACEHOLDER_VALUE.test(assigned[2])) {
          args[index] = `${assigned[1]}=${holders.take(assigned[1]!.replace(/^-+/, ''), assigned[2], file, path)}`;
        }
        return;
      }
      const previous = index > 0 && typeof args[index - 1] === 'string' ? args[index - 1] as string : '';
      const afterSecretFlag = /^--?[\w.-]+$/.test(previous) && SECRET_KEY.test(previous);
      if (afterSecretFlag || hasSecret(arg)) args[index] = holders.take(afterSecretFlag ? previous.replace(/^-+/, '') : `${name}_arg_${index}`, arg, file, path);
    });
  }
}

function commandsIn(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) commandsIn(item, out);
  else if (isObject(value)) {
    if (typeof value.command === 'string' && value.command.trim()) out.push(value.command);
    for (const item of Object.values(value)) if (typeof item === 'object') commandsIn(item, out);
  }
  return out;
}

function parseJson(bytes: Uint8Array, file: string): unknown {
  try { return JSON.parse(strFromU8(bytes)); } catch { throw invalid(`${file} is not valid JSON`); }
}

// ---------------------------------------------------------------------------------------------------------------
// Export

interface Gathered { files: Map<string, Uint8Array>; bytes: number }

function addFile(gathered: Gathered, path: string, data: Uint8Array): void {
  gathered.bytes += data.length;
  if (gathered.files.size >= TEAM_BUDGET.packageFiles || gathered.bytes > TEAM_BUDGET.packageBytes) {
    throw new AppError('PACKAGE_TOO_LARGE', `A member package holds at most ${TEAM_BUDGET.packageFiles} files and ${TEAM_BUDGET.packageBytes} bytes`, 413);
  }
  gathered.files.set(path, data);
}

const stat = (path: string) => {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info?.isFile() && info.nlink !== 1 ? undefined : info;
};

/** Inventory and export share the walk. Never descend through a link, including at a group root. */
function* walk(dir: string, root: string, depth: number): Generator<{ path: string; bytes: number }> {
  if (depth > MAX_DEPTH) return;
  for (const name of readdirSync(join(dir, root)).sort()) {
    if (name === '.git' || name.includes('\\')) continue;
    const path = `${root}/${name}`;
    const info = stat(join(dir, path));
    if (info?.isDirectory()) yield* walk(dir, path, depth + 1);
    else if (info?.isFile()) yield { path, bytes: info.size };
  }
}

export interface MemberPackageExport {
  bytes: Uint8Array;
  filename: string;
  manifest: MemberPackageManifest;
  /** Credential matches removed from the carried memory files, in all. */
  redactions: number;
}

function readSource(path: string, bytes: number): Buffer {
  if (bytes > TEAM_BUDGET.packageBytes) throw new AppError('PACKAGE_TOO_LARGE', 'A member file exceeds the package limit', 413);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || file.size !== bytes) throw invalid('A member file changed during export');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

/** The two places a pack declares MCP servers. Other pack files are carried verbatim. */
function packFile(relative: string, path: string, raw: Uint8Array, holders: Placeholders): Uint8Array {
  if (relative === MCP_FILE) {
    const json = parseJson(raw, path);
    scrubServers(json, path, holders);
    return strToU8(`${JSON.stringify(json, null, 2)}\n`);
  }
  if (relative !== '.claude-plugin/plugin.json') return raw;
  let json: unknown;
  try { json = JSON.parse(strFromU8(raw)); } catch { return raw; }
  if (!isObject(json) || !isObject(json.mcpServers)) return raw;
  scrubServers({ mcpServers: json.mcpServers }, path, holders);
  return strToU8(`${JSON.stringify(json, null, 2)}\n`);
}

interface ExportSource {
  team: AgentTeamService;
  memberMemory: MemberMemoryService;
}

/** Only server-enumerated paths are selectable. A preview gathers the base package and stats the options. */
function gatherMemberPackage({ team, memberMemory }: ExportSource, memberId: string, request: MemberExportRequest, items?: MemberExportItem[]) {
  const member = team.get(memberId);
  const dir = team.memberDir(member.id);
  if (!stat(dir)?.isDirectory()) throw invalid('Member directory is unavailable');
  const gathered: Gathered = { files: new Map(), bytes: 0 };
  const holders = new Placeholders();
  const plugins = new Set<string>();
  const selected = request.include === undefined ? undefined : new Set(request.include);
  const take = (path: string) => selected === undefined || selected.delete(path);

  const instructions = join(dir, 'AGENTS.md');
  const info = stat(instructions);
  addFile(gathered, 'AGENTS.md', info?.isFile() ? readSource(instructions, info.size) : strToU8(''));

  const claude = stat(join(dir, '.claude'))?.isDirectory();
  for (const file of claude ? [MCP_FILE, SETTINGS_FILE] : [MCP_FILE]) {
    const source = join(dir, file);
    const info = stat(source);
    if (!info?.isFile()) continue;
    items?.push({ kind: 'config', path: file, files: 1, bytes: info.size });
    if (!take(file)) continue;
    const raw = readSource(source, info.size);
    const json = file === SETTINGS_FILE ? carriedSettings(parseJson(raw, file)) : parseJson(raw, file);
    if (file === MCP_FILE) scrubServers(json, file, holders);
    else scrubMap((json as Json).env, file, '/env', holders);
    addFile(gathered, file, strToU8(`${JSON.stringify(json, null, 2)}\n`));
  }

  for (const kind of ['skill', 'pack'] as const) {
    const base = kind === 'skill' ? SKILLS_DIR : 'packs';
    if (kind === 'skill' && !claude) continue;
    if (!stat(join(dir, base))?.isDirectory()) continue;
    for (const name of readdirSync(join(dir, base)).sort()) {
      if (name === '.git' || name.includes('\\') || (kind === 'pack' && name.startsWith('.'))) continue;
      const root = `${base}/${name}`;
      const source = join(dir, root);
      if (!stat(source)?.isDirectory()) continue;
      if (kind === 'pack' && stat(join(source, PLUGIN_PACK_MARKER))?.isFile()) {
        const marker = pluginPackMarker(source);
        if (marker) { plugins.add(marker.pluginId); continue; }
      }
      const include = take(root);
      if (!items && !include) continue;
      const item: MemberExportItem = { kind, path: root, files: 0, bytes: 0 };
      for (const { path, bytes } of walk(dir, root, kind === 'skill' ? 1 : 0)) {
        const relative = path.slice(root.length + 1);
        if (kind === 'pack' && relative === PLUGIN_PACK_MARKER) continue;
        item.files++;
        item.bytes += bytes;
        if (!include) continue;
        const raw = readSource(join(dir, path), bytes);
        addFile(gathered, path, kind === 'pack' ? packFile(relative, path, raw, holders) : raw);
      }
      if (item.files) items?.push(item);
      else if (include && selected) throw invalid('The selected directory is empty');
    }
  }

  let avatar: MemberPackageManifest['member']['avatar'];
  if (member.avatar?.kind === 'emoji') avatar = { kind: 'emoji', value: member.avatar.value };
  else if (member.avatar?.kind === 'image') {
    const found = team.avatarFile(member.id);
    const info = found && stat(found.path);
    if (found && info?.isFile()) {
      const file = `avatar${extname(found.path).toLowerCase()}`;
      items?.push({ kind: 'avatar', path: file, files: 1, bytes: info.size });
      if (take(file)) {
        addFile(gathered, file, readSource(found.path, info.size));
        avatar = { kind: 'image', file };
      }
    }
  }
  if (selected?.size) throw new AppError('INVALID_ARGUMENT', 'Unknown member export selection');

  const memory: MemberPackageManifest['memory'] = [];
  let redactions = 0;
  const chosen = new Set(request.memory);
  if (items || chosen.size) {
    for (const { name, bytes, modifiedAt } of memberMemory.exportFiles(member.id)) {
      if (name.startsWith('.') || name.includes('\\')) continue;
      const path = `memory/${name}`;
      items?.push({ kind: 'memory', path, files: 1, bytes, modifiedAt });
      if (!chosen.delete(name)) continue;
      if (bytes > MEMORY_FILE_BYTES) throw new AppError('INVALID_ARGUMENT', `${path} is too large`);
      const redacted = redactOutbound(readSource(join(dir, path), bytes).toString('utf8'));
      const count = redactionCount(redacted.hits);
      redactions += count;
      memory.push({ file: name, redactions: count });
      addFile(gathered, path, strToU8(redacted.text));
    }
    if (chosen.size) throw new AppError('INVALID_ARGUMENT', 'Unknown member memory selection');
  }

  const toolGroups = (member.toolGroups ?? []).filter(portableGroup);
  for (const group of toolGroups) if (group.includes('/')) plugins.add(group.slice(0, group.indexOf('/')));
  const now = new Date().toISOString();
  const manifest: MemberPackageManifest = {
    format: 1,
    packageId: member.origin?.packageId ?? randomUUID(),
    version: now,
    exportedAt: now,
    riffetVersion: SERVER_VERSION,
    member: {
      name: member.name,
      ...(member.description ? { description: member.description } : {}),
      ...(avatar ? { avatar } : {}),
      scope: { kind: member.scope.kind },
      ...(member.target?.backendId || member.target?.model
        ? { target: { ...(member.target.backendId ? { backendId: member.target.backendId } : {}), ...(member.target.model ? { model: member.target.model } : {}) } }
        : {}),
      capabilities: member.capabilities,
      ...(toolGroups.length ? { toolGroups } : {}),
      memory: { consolidation: member.memory.consolidation },
      budget: { dailyRuns: member.budget.dailyRuns },
    },
    placeholders: holders.list,
    memory,
    requires: {
      backends: member.target?.backendId ? [member.target.backendId] : [],
      plugins: [...plugins].sort(),
      project: member.scope.kind === 'project',
    },
  };

  addFile(gathered, MANIFEST, strToU8(`${JSON.stringify(manifest, null, 2)}\n`));
  return { gathered, manifest, redactions };
}

export function previewMemberExport(source: ExportSource, memberId: string): MemberExportPreview {
  const items: MemberExportItem[] = [];
  const { gathered, manifest } = gatherMemberPackage(source, memberId, { include: [] }, items);
  return {
    manifest, manifestBytes: gathered.files.get(MANIFEST)!.length,
    instructionsBytes: gathered.files.get('AGENTS.md')!.length, memoryFileLimit: MEMORY_FILE_BYTES, items,
  };
}

export function exportMemberPackage(source: ExportSource, memberId: string, request: MemberExportRequest = {}): MemberPackageExport {
  const { gathered, manifest, redactions } = gatherMemberPackage(source, memberId, request);
  const { member } = manifest;
  const entries: Record<string, Uint8Array> = {};
  for (const [path, data] of [...gathered.files].sort(([a], [b]) => a.localeCompare(b))) entries[path] = data;
  const bytes = zipSync(entries, { level: 6 });
  if (bytes.length > TEAM_BUDGET.packageBytes) throw new AppError('PACKAGE_TOO_LARGE', `A member package is at most ${TEAM_BUDGET.packageBytes} bytes`, 413);
  return { bytes, filename: `${member.name.replace(/[\\/:*?"<>|\0-\x1f]+/g, '_').trim() || 'member'}${MEMBER_PACKAGE_EXTENSION}`, manifest, redactions };
}

// ---------------------------------------------------------------------------------------------------------------
// Reading a package

export interface ParsedMemberPackage {
  manifest: MemberPackageManifest;
  files: Map<string, Uint8Array>;
  /** Entries that are not part of the format and were left out. */
  unsupported: string[];
}

/** A path that stays inside the package: relative, no `..`, no backslash, no drive letter. */
function safeName(name: string): string {
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!trimmed || name.includes('\\') || name.includes('\0') || trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) throw invalid(`${JSON.stringify(name)} is not a valid path`);
  if (trimmed.split('/').some(segment => !segment || segment === '.' || segment === '..')) throw invalid(`${JSON.stringify(name)} leaves the package`);
  return trimmed;
}

/** Reads the central directory: entry count and sizes before anything is inflated, and refuses symbolic links. */
function inspectZip(bytes: Uint8Array): Array<{ name: string; directory: boolean }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 0xffff); at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) { end = at; break; }
  }
  if (end < 0) throw invalid('not a zip file');
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (count > TEAM_BUDGET.packageFiles) throw new AppError('PACKAGE_TOO_LARGE', `A member package holds at most ${TEAM_BUDGET.packageFiles} files`, 413);
  const entries: Array<{ name: string; directory: boolean }> = [];
  const seen = new Set<string>();
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) throw invalid('the zip directory is damaged');
    const hostSystem = view.getUint8(at + 5);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const attributes = view.getUint32(at + 38, true);
    if (at + 46 + nameLength > bytes.length) throw invalid('the zip directory is damaged');
    const name = strFromU8(bytes.subarray(at + 46, at + 46 + nameLength));
    if (hostSystem === 3 && ((attributes >>> 16) & 0o170000) === 0o120000) throw invalid(`${name} is a symbolic link`);
    const path = safeName(name);
    if (seen.has(path)) throw invalid(`${path} appears twice`);
    seen.add(path);
    total += size;
    if (total > TEAM_BUDGET.packageBytes) throw new AppError('PACKAGE_TOO_LARGE', `A member package unpacks to at most ${TEAM_BUDGET.packageBytes} bytes`, 413);
    entries.push({ name: path, directory: name.endsWith('/') });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Where a package file may land inside the member's directory; undefined for anything outside the format. */
function accepted(path: string, avatarFile: string | undefined): boolean {
  const segments = path.split('/');
  if (segments.includes('.git')) return false;
  if (path === 'AGENTS.md' || path === MCP_FILE || path === SETTINGS_FILE || path === MANIFEST) return true;
  if (path === avatarFile && /^avatar\.(png|webp|jpg)$/.test(path)) return true;
  if (path.startsWith(`${SKILLS_DIR}/`)) return segments.length > 3;
  if (segments[0] === 'packs') return segments.length > 2 && !segments[1]!.startsWith('.') && segments[2] !== PLUGIN_PACK_MARKER;
  if (segments[0] === 'memory') return segments.length === 2 && /^[^.][^\\\0]*\.md$/.test(segments[1]!);
  return false;
}

function readManifest(data: Uint8Array): MemberPackageManifest {
  const raw = parseJson(data, MANIFEST);
  if (!isObject(raw) || raw.format !== 1) throw invalid('this package format is not supported');
  const text = (value: unknown, label: string, max = 300): string => {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid(`manifest ${label} is invalid`);
    return value;
  };
  const member = raw.member;
  if (!isObject(member) || !isObject(member.scope) || !SCOPES.includes(member.scope.kind as AgentMemberScopeKind)) throw invalid('manifest member is invalid');
  const capabilities = isObject(member.capabilities) ? member.capabilities : {};
  const flag = (key: keyof AgentMemberCapabilities) => capabilities[key] === true;
  const target = isObject(member.target) ? member.target : {};
  const avatar = isObject(member.avatar) ? member.avatar : undefined;
  const list = <T>(value: unknown, pick: (item: unknown) => T | undefined): T[] => (Array.isArray(value) ? value : []).flatMap(item => { const kept = pick(item); return kept === undefined ? [] : [kept]; });
  const holders = list<MemberPackagePlaceholder>(raw.placeholders, item => (
    isObject(item) && typeof item.file === 'string' && typeof item.path === 'string' && typeof item.name === 'string' && /^[A-Za-z0-9_]+$/.test(item.name) && item.path.startsWith('/')
      ? { file: item.file, path: item.path, name: item.name }
      : undefined
  ));
  const requires = isObject(raw.requires) ? raw.requires : {};
  const groups = list<ToolGroupId>(member.toolGroups, item => isToolGroupId(item) && portableGroup(item) ? item : undefined);
  const dailyRuns = typeof (member.budget as Json | undefined)?.dailyRuns === 'number' ? (member.budget as { dailyRuns: number }).dailyRuns : TEAM_BUDGET.defaultDailyRuns;
  return {
    format: 1,
    packageId: text(raw.packageId, 'packageId', 80),
    version: text(raw.version, 'version', 80),
    exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt.slice(0, 40) : '',
    riffetVersion: typeof raw.riffetVersion === 'string' ? raw.riffetVersion.slice(0, 40) : '',
    member: {
      name: text(member.name, 'member.name', 48),
      ...(typeof member.description === 'string' && member.description.trim() ? { description: member.description.slice(0, 300) } : {}),
      ...(avatar?.kind === 'emoji' && typeof avatar.value === 'string' ? { avatar: { kind: 'emoji' as const, value: avatar.value.slice(0, 16) } } : {}),
      ...(avatar?.kind === 'image' && typeof avatar.file === 'string' && /^avatar\.(png|webp|jpg)$/.test(avatar.file) ? { avatar: { kind: 'image' as const, file: avatar.file } } : {}),
      scope: { kind: member.scope.kind as AgentMemberScopeKind },
      ...(typeof target.backendId === 'string' || typeof target.model === 'string'
        ? { target: { ...(typeof target.backendId === 'string' ? { backendId: target.backendId as NativeBackendId } : {}), ...(typeof target.model === 'string' ? { model: target.model.slice(0, 200) } : {}) } }
        : {}),
      capabilities: {
        workspace: flag('workspace'), orchestrate: flag('orchestrate'), delegations: flag('delegations'), workbenchAdmin: flag('workbenchAdmin'),
      },
      ...(groups.length ? { toolGroups: groups } : {}),
      memory: { consolidation: (member.memory as Json | undefined)?.consolidation !== false },
      budget: { dailyRuns },
    },
    placeholders: holders,
    memory: list(raw.memory, item => (isObject(item) && typeof item.file === 'string' ? { file: item.file, redactions: typeof item.redactions === 'number' ? item.redactions : 0 } : undefined)),
    requires: {
      backends: list<NativeBackendId>(requires.backends, item => (typeof item === 'string' ? item as NativeBackendId : undefined)),
      plugins: list<string>(requires.plugins, item => (typeof item === 'string' ? item : undefined)),
      project: member.scope.kind === 'project',
    },
  };
}

export function parseMemberPackage(bytes: Uint8Array): ParsedMemberPackage {
  if (bytes.length > TEAM_BUDGET.packageBytes) throw new AppError('PACKAGE_TOO_LARGE', `A member package is at most ${TEAM_BUDGET.packageBytes} bytes`, 413);
  const entries = inspectZip(bytes);
  let unpacked: Record<string, Uint8Array>;
  try { unpacked = unzipSync(bytes); } catch { throw invalid('the zip file cannot be read'); }
  const manifestData = unpacked[MANIFEST];
  if (!manifestData) throw invalid('the package has no manifest.json');
  const manifest = readManifest(manifestData);
  const avatarFile = manifest.member.avatar?.kind === 'image' ? manifest.member.avatar.file : undefined;
  const files = new Map<string, Uint8Array>();
  const unsupported: string[] = [];
  let total = 0;
  for (const entry of entries) {
    if (entry.directory || entry.name === MANIFEST) continue;
    const data = unpacked[entry.name] ?? unpacked[`${entry.name}`];
    if (!data) continue;
    total += data.length;
    if (total > TEAM_BUDGET.packageBytes) throw new AppError('PACKAGE_TOO_LARGE', `A member package unpacks to at most ${TEAM_BUDGET.packageBytes} bytes`, 413);
    if (accepted(entry.name, avatarFile)) files.set(entry.name, data);
    else unsupported.push(entry.name);
  }
  return { manifest, files, unsupported };
}

export function decodePackage(encoded: unknown): Uint8Array {
  if (typeof encoded !== 'string' || !encoded) throw new AppError('INVALID_ARGUMENT', 'package must be the base64 of a .riffet-member file');
  if (encoded.length > Math.ceil(TEAM_BUDGET.packageBytes / 3) * 4 + 4) throw new AppError('PACKAGE_TOO_LARGE', `A member package is at most ${TEAM_BUDGET.packageBytes} bytes`, 413);
  return new Uint8Array(Buffer.from(encoded, 'base64'));
}

// ---------------------------------------------------------------------------------------------------------------
// Import

function executablesOf(files: Map<string, Uint8Array>): MemberPackageExecutable[] {
  const out: MemberPackageExecutable[] = [];
  const servers = (file: string, json: unknown, prefix = '') => {
    const found = serversOf(json);
    if (!found) return;
    for (const [name, definition] of Object.entries(found.servers)) {
      if (!isObject(definition)) continue;
      const command = typeof definition.command === 'string'
        ? [definition.command, ...(Array.isArray(definition.args) ? definition.args.filter((arg): arg is string => typeof arg === 'string') : [])].join(' ')
        : typeof definition.url === 'string' ? definition.url : '';
      if (command) out.push({ source: `${file}#${prefix}${name}`, kind: 'mcp', command });
    }
  };
  const hooks = (file: string, value: unknown) => { for (const command of commandsIn(value)) out.push({ source: file, kind: 'hook', command }); };
  for (const [file, data] of files) {
    const isPack = file.startsWith('packs/');
    const name = isPack ? file.split('/').slice(2).join('/') : file;
    if (name !== MCP_FILE && file !== SETTINGS_FILE && name !== 'hooks/hooks.json' && name !== '.claude-plugin/plugin.json') continue;
    let json: unknown;
    try { json = JSON.parse(strFromU8(data)); } catch { continue; }
    if (name === MCP_FILE) servers(file, json);
    else if (name === '.claude-plugin/plugin.json') { if (isObject(json)) { servers(file, { mcpServers: json.mcpServers }); hooks(file, json.hooks); } }
    else if (isObject(json)) hooks(file, json.hooks);
  }
  return out;
}

interface Plan {
  preview: MemberImportPreview;
  toolGroups: ToolGroupId[];
  backendId?: NativeBackendId;
}

function plan(team: AgentTeamService, parsed: ParsedMemberPackage, context: MemberPackageContext): Plan {
  const { manifest } = parsed;
  const dropped: MemberPackageDropped[] = parsed.unsupported.map(name => ({ kind: 'file', name, reason: 'unsupported' }));
  const settings = parsed.files.get(SETTINGS_FILE);
  if (settings) carriedSettings(parseJson(settings, SETTINGS_FILE), dropped);
  const toolGroups: ToolGroupId[] = [];
  for (const group of manifest.member.toolGroups ?? []) {
    if (group.includes('/') && !context.pluginToolGroupEnabled(group)) dropped.push({ kind: 'tool-group', name: group, reason: 'plugin-disabled' });
    else toolGroups.push(group);
  }
  let backendId = manifest.member.target?.backendId;
  if (backendId && !team.supportsBackend(backendId)) {
    dropped.push({ kind: 'backend', name: backendId, reason: 'backend-unsupported' });
    backendId = undefined;
  }
  const warnings: string[] = [];
  const existing = team.list().find(member => member.origin?.packageId === manifest.packageId);
  if (existing) warnings.push(`A member imported from this package already exists: ${existing.name}`);
  return {
    preview: { manifest, executables: executablesOf(parsed.files), placeholders: manifest.placeholders, requires: manifest.requires, dropped, warnings },
    toolGroups,
    ...(backendId ? { backendId } : {}),
  };
}

export function previewMemberImport(team: AgentTeamService, bytes: Uint8Array, context: MemberPackageContext): MemberImportPreview {
  return plan(team, parseMemberPackage(bytes), context).preview;
}

function pointerGet(root: unknown, pointer: string): { parent: Json | unknown[]; key: string } | undefined {
  const segments = pointer.split('/').slice(1).map(segment => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
  let node: unknown = root;
  for (const segment of segments.slice(0, -1)) {
    if (Array.isArray(node) ? !/^\d+$/.test(segment) : !isObject(node)) return undefined;
    node = (node as Json)[segment];
  }
  const key = segments.at(-1);
  return key !== undefined && (Array.isArray(node) || isObject(node)) ? { parent: node as Json, key } : undefined;
}

/** Fills the member-level placeholders of [file] with the importer's values; others stay as `${NAME}`. */
function fill(data: Uint8Array, file: string, holders: MemberPackagePlaceholder[], values: Record<string, string>, unresolved: Set<string>): Uint8Array {
  const own = holders.filter(holder => holder.file === file);
  if (!own.length) return data;
  const json = parseJson(data, file);
  for (const holder of own) {
    const value = values[holder.name];
    if (value === undefined) { unresolved.add(holder.name); continue; }
    const at = pointerGet(json, holder.path);
    const current = at ? (at.parent as Json)[at.key] : undefined;
    if (at && typeof current === 'string') (at.parent as Json)[at.key] = current.split(`\${${holder.name}}`).join(value);
  }
  return strToU8(`${JSON.stringify(json, null, 2)}\n`);
}

function placeholderValues(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (!isObject(raw)) throw new AppError('INVALID_ARGUMENT', 'placeholders must map names to values');
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (!/^[A-Za-z0-9_]+$/.test(name) || typeof value !== 'string' || value.length > 4096 || value.includes('\0')) throw new AppError('INVALID_ARGUMENT', `placeholder ${name} is invalid`);
    values[name] = value;
  }
  return values;
}

function writeInside(dir: string, relative: string, data: Uint8Array): void {
  const target = resolve(dir, relative);
  if (!target.startsWith(resolve(dir) + sep)) throw invalid(`${relative} leaves the member directory`);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(target, data, { mode: 0o600 });
}

export async function importMemberPackage(team: AgentTeamService, bytes: Uint8Array, request: Partial<MemberImportRequest>, context: MemberPackageContext): Promise<MemberImportResult> {
  const parsed = parseMemberPackage(bytes);
  const { preview, toolGroups, backendId } = plan(team, parsed, context);
  const { manifest, files } = parsed;
  const values = placeholderValues(request.placeholders);
  const kind = request.scope?.kind ?? manifest.member.scope.kind;
  const scope: AgentMemberScope = request.scope ? request.scope : { kind };
  if (scope.kind === 'project' && !scope.projectIds?.length) throw new AppError('INVALID_ARGUMENT', 'Choose the projects this member works in');

  // A request only: what the package asks for, narrowed by what this scope gets by default.
  const base = defaultMemberCapabilities(scope.kind);
  const asked = manifest.member.capabilities;
  const capabilities: AgentMemberCapabilities = {
    workspace: asked.workspace && base.workspace,
    // 调度 reads every conversation and calls any Agent on its own: the owner switches it on after import.
    orchestrate: false,
    delegations: asked.delegations && base.delegations,
    workbenchAdmin: false,
  };

  let avatar: AgentMemberAvatarInput | undefined;
  const packaged = manifest.member.avatar;
  if (packaged?.kind === 'emoji') avatar = { kind: 'emoji', value: packaged.value };
  else if (packaged?.kind === 'image') {
    const data = files.get(packaged.file);
    const type = AVATAR_TYPES[packaged.file.split('.').pop()!];
    if (data && type) avatar = { kind: 'image', type, data: Buffer.from(data).toString('base64') };
  }

  const instructions = files.get('AGENTS.md');
  const profileId = typeof request.profileId === 'string' && request.profileId.trim() ? request.profileId.trim() : undefined;
  const input: AgentMemberCreate = {
    name: manifest.member.name,
    ...(manifest.member.description ? { description: manifest.member.description } : {}),
    ...(avatar ? { avatar } : {}),
    ...(instructions ? { instructions: strFromU8(instructions) } : {}),
    scope,
    // permissionMode is never carried: the backend default applies.
    ...(backendId || profileId || manifest.member.target?.model
      ? { target: { ...(backendId ? { backendId } : {}), ...(profileId ? { profileId } : {}), ...(backendId && manifest.member.target?.model ? { model: manifest.member.target.model } : {}) } }
      : {}),
    capabilities,
    ...(toolGroups.length ? { toolGroups } : {}),
    memory: { consolidation: manifest.member.memory.consolidation },
    budget: { dailyRuns: manifest.member.budget.dailyRuns },
  };

  const member: AgentMember = await team.create(input, { origin: { packageId: manifest.packageId, version: manifest.version }, commit: false });
  const dir = team.memberDir(member.id);
  const unresolved = new Set<string>();
  try {
    for (const [path, data] of files) {
      if (path === 'AGENTS.md' || path === MANIFEST || /^avatar\./.test(path)) continue;
      // Packs keep their placeholders as written: they are committed, so no secret is written into them.
      const own = path === SETTINGS_FILE ? strToU8(JSON.stringify(carriedSettings(parseJson(data, path)))) : data;
      writeInside(dir, path, path === MCP_FILE || path === SETTINGS_FILE ? fill(own, path, manifest.placeholders, values, unresolved) : own);
    }
    await commitAssistantHome(dir);
  } catch (error) {
    try { team.delete(member.id); } catch { /* the member row is already gone */ }
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return { member: team.get(member.id), dropped: preview.dropped, unresolved: [...unresolved].sort() };
}
