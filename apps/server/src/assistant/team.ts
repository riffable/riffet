import { createHash, randomUUID } from 'node:crypto';
import { isPrivateMemberInteractiveSession } from '../session-audience.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  OWNER_AVATAR_MAX_BYTES,
  OWNER_AVATAR_TYPES,
  TEAM_BUDGET,
  TOOL_GROUP_MAX,
  defaultMemberCapabilities,
  isAssistantBackend,
  isScreenDelegationGroup,
  isToolGroupId,
  type AgentMember,
  type AgentMemberAvatar,
  type AgentMemberAvatarInput,
  type AgentMemberCapabilities,
  type AgentMemberCreate,
  type AgentMemberDispatch,
  type AgentMemberOrigin,
  type AgentMemberScope,
  type AgentMemberTarget,
  type AgentMemberUpdate,
  type AgentMemberUserProfile,
  type AssistantFile,
  type AssistantInstructions,
  type AssistantMemory,
  type LinkedTeamMember,
  type NativeBackendId,
  type OwnerAvatarGenerateRequest,
  type OwnerAvatarType,
  type Project,
  type PromptLanguage,
  type Session,
  type ToolGroupId,
} from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { requestPromptLanguage } from '../locale.js';
import { assistantInstructions } from '../prompts/index.js';
import type { Store } from '../store.js';
import type { LegacyAssistantSettings } from '../settings/index.js';
import {
  assistantFilePath,
  commitAssistantHome,
  ensureGlobalUserProfile,
  ensureMemberHome,
  listAssistantFiles,
  readAssistantMemory,
  readGlobalUserProfile,
  writeGlobalUserProfile,
  type AssistantHome,
  type MemberHomeOptions,
} from './home.js';

export const LEGACY_DEFAULT_MEMBER_ID = 'default';
const LEGACY_MIGRATED_SETTING_KEY = 'team:legacy-default-migrated';
const MEMBERS_SETTING_KEY = 'team:members';
const INSTRUCTIONS_FILE = 'AGENTS.md';
const CLAUDE_FILE = 'CLAUDE.md';
const CLAUDE_IMPORT_BEFORE = `@${INSTRUCTIONS_FILE}\n`;
const CLAUDE_IMPORT = '@AGENTS.md\n@USER.md\n'; // privacy: allow Claude Code file imports, not an address
const INSTRUCTIONS_LIMIT = 64_000;
const INITIAL_MEMORY_LIMIT = 32_000;
const NAME_LIMIT = 48;
const DESCRIPTION_LIMIT = 300;
const EMOJI_LIMIT = 16;
const DEFAULT_MEMBER_NAME = '个人助理';
const AVATAR_EXT_BY_TYPE: Record<OwnerAvatarType, string> = {
  'image/webp': 'webp',
  'image/png': 'png',
  'image/jpeg': 'jpg',
};
const AVATAR_TYPE_BY_EXT: Record<string, OwnerAvatarType> = {
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
};

export interface AgentTeamDeps {
  store: Store;
  stateDir: string;
  /**
   * What the retired 个人助理 settings (`AppSettings.assistant`) still hold, so a legacy install's migrated
   * member gets it once (docs/TEAM.md §7): `read` before the member is saved, `clear` after.
   */
  legacyAssistant?: { read(): LegacyAssistantSettings | undefined; clear(): void };
  /** Called right after a team member is deleted so runtime state (delegations, pending notes) can be cleaned up. */
  onMemberDeleted?: (memberId: string) => void;
  /** Checks whether a paired device still exists when syncing a member's `toolGroups` onto its standing main session. */
  isDevicePaired?: (deviceId: string) => boolean;
  /** Whether a live standing session needs `configPending` marked when its `toolGroups` change. */
  shouldMarkConfigPending?: (session: Session) => boolean;
  /** Notified after a member's `toolGroups` change is synced onto a private session, to trigger relaunch or idle restart. */
  onSessionToolGroupsChanged?: (session: Session, markedPending: boolean) => void;
  /** Renders a plugin-provided generated avatar PNG (same engine as Settings -> Profile). */
  renderAvatar?: (request: OwnerAvatarGenerateRequest, name?: string) => Promise<{ png: Buffer }>;
  /** Whether a backend supports isolated standing team members. Defaults to `isAssistantBackend`. */
  supportsMemberBackend?: (backendId: NativeBackendId) => boolean;
  /** Whether a session runs the direct model-chat runner, whose tool groups are never synced. */
  isModelChat: (backendId: NativeBackendId | undefined) => boolean;
  /** Owner's configured UI locale (`settings.assistant.locale`), used as fallback for member seed files. */
  ownerLocale?: () => string | undefined;
}

const nowIso = () => new Date().toISOString();

function readText(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); } catch { return undefined; }
}

/** The `AGENTS.md` a new member starts with; how every member works is in its system prompt, not here. */
export function defaultMemberInstructions(name: string, description: string | undefined, lang: PromptLanguage = 'en'): string {
  if (lang === 'zh') {
    const duty = description?.trim() || '<!-- 这个成员负责什么。 -->';
    return `# ${name}\n\n## 职责\n\n${duty}\n\n<!-- 可以补充：交付标准（做到什么程度算完成）；红线（哪些事不做，或要先问用户）；对默认权限的调整（例如允许直接发起工单、允许推送临时分支）。 -->\n`;
  }
  const duty = description?.trim() || '<!-- What this member is responsible for. -->';
  return `# ${name}\n\n## Responsibilities\n\n${duty}\n\n<!-- Optional: acceptance bar (what counts as done); red lines (what not to do, or when to ask first); adjustments to default permissions (e.g., filing tickets directly, pushing temporary branches). -->\n`;
}

function normalizeScope(store: Store, raw: AgentMemberScope): AgentMemberScope {
  if (!raw || typeof raw !== 'object') throw new AppError('INVALID_ARGUMENT', 'scope is required');
  if (raw.kind === 'global' || raw.kind === 'personal') return { kind: raw.kind };
  if (raw.kind !== 'project') throw new AppError('INVALID_ARGUMENT', 'scope.kind must be global, personal, or project');
  const ids = Array.isArray(raw.projectIds) ? [...new Set(raw.projectIds.filter((id): id is string => typeof id === 'string' && Boolean(id.trim())))] : [];
  if (!ids.length) throw new AppError('INVALID_ARGUMENT', 'A project-scoped member requires at least one project');
  for (const id of ids) {
    const project = store.getProject(id);
    if (project.system) throw new AppError('INVALID_ARGUMENT', 'A member cannot bind to a system project');
    if (project.archivedAt) throw new AppError('ARCHIVED_PROJECT', 'Restore the project before binding a member to it', 409);
  }
  return { kind: 'project', projectIds: ids };
}

function normalizeTarget(
  raw: AgentMemberTarget | undefined,
  supportsMemberBackend: (backendId: NativeBackendId) => boolean = isAssistantBackend,
): AgentMemberTarget | undefined {
  if (!raw) return undefined;
  const target: AgentMemberTarget = {};
  if (raw.backendId !== undefined) {
    if (!supportsMemberBackend(raw.backendId)) {
      throw new AppError('ASSISTANT_BACKEND_UNSUPPORTED', 'This Agent backend does not support team member isolation');
    }
    target.backendId = raw.backendId;
  }
  if (typeof raw.profileId === 'string' && raw.profileId.trim()) target.profileId = raw.profileId.trim().slice(0, 120);
  if (typeof raw.model === 'string' && raw.model.trim()) target.model = raw.model.trim().slice(0, 200);
  if (typeof raw.permissionMode === 'string' && raw.permissionMode.trim()) target.permissionMode = raw.permissionMode.trim().slice(0, 64);
  return Object.keys(target).length ? target : undefined;
}

/** The keys 2026-12-10 retired; `taskBoard` and `memberCalls` became `orchestrate`. */
interface RetiredCapabilities { taskBoard?: unknown; memberCalls?: unknown }

/**
 * Saved members may still carry the retired `taskBoard`, `memberCalls` and `externalTools` keys: either of the first
 * two switched on carries over as `orchestrate`, both saved off keep it off, and the keys are dropped.
 */
function normalizeCapabilities(scope: AgentMemberScope['kind'], raw?: Partial<AgentMemberCapabilities> & RetiredCapabilities): AgentMemberCapabilities {
  const base = defaultMemberCapabilities(scope);
  if (!raw) return base;
  const retired = typeof raw.taskBoard === 'boolean' || typeof raw.memberCalls === 'boolean' ? raw.taskBoard === true || raw.memberCalls === true : undefined;
  return {
    workspace: typeof raw.workspace === 'boolean' ? raw.workspace : base.workspace,
    orchestrate: typeof raw.orchestrate === 'boolean' ? raw.orchestrate : retired ?? base.orchestrate,
    delegations: typeof raw.delegations === 'boolean' ? raw.delegations : base.delegations,
    workbenchAdmin: typeof raw.workbenchAdmin === 'boolean' ? raw.workbenchAdmin : base.workbenchAdmin,
  };
}

function normalizeDispatch(value: unknown): AgentMemberDispatch | undefined {
  if (value === undefined || value === null) return undefined;
  if (value !== 'edits' && value !== 'all') throw new AppError('INVALID_ARGUMENT', 'dispatch must be edits or all');
  return value === 'all' ? 'all' : undefined;
}

function normalizeDailyRuns(value: unknown, fallback: number = TEAM_BUDGET.defaultDailyRuns): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(TEAM_BUDGET.maxDailyRuns, Math.floor(value)));
}

function normalizeToolGroups(raw: unknown): ToolGroupId[] | undefined {
  if (!Array.isArray(raw) || raw.length > TOOL_GROUP_MAX) {
    throw new AppError('INVALID_TOOL_GROUPS', `toolGroups must list at most ${TOOL_GROUP_MAX} tool groups`);
  }
  const groups: ToolGroupId[] = [];
  for (const item of raw) {
    if (!isToolGroupId(item) || isScreenDelegationGroup(item)) throw new AppError('INVALID_TOOL_GROUPS', 'toolGroups contains an unknown tool group');
    if (item !== 'riffet.core' && !groups.includes(item)) groups.push(item);
  }
  return groups.length ? groups : undefined;
}

/**
 * Manages Team members (`AgentMember`, docs/TEAM.md): migrates the legacy singleton personal assistant
 * into the `default` member, owns per-member isolated directories and shared `USER.md`, and resolves
 * which member owns any given project or session.
 */
export class AgentTeamService {
  private readonly listeners = new Set<() => void>();
  private readonly homes = new Map<string, AssistantHome>();
  private migrated = false;

  constructor(private readonly deps: AgentTeamDeps) {}

  private defaultLang(): PromptLanguage {
    return requestPromptLanguage(undefined, this.deps.ownerLocale?.());
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emitChanged(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* observer error */ }
    }
  }

  private readRaw(): AgentMember[] {
    const saved = this.deps.store.getSetting<Array<AgentMember & { sessionMode?: unknown; mainSessionId?: unknown }> | undefined>(MEMBERS_SETTING_KEY, undefined);
    return Array.isArray(saved)
      ? saved.map(({ sessionMode: _sm, mainSessionId: _ms, ...item }) => ({
        ...item,
        capabilities: normalizeCapabilities(item.scope?.kind ?? 'personal', item.capabilities),
      }))
      : [];
  }

  private writeRaw(members: AgentMember[]): void {
    this.deps.store.setSetting(MEMBERS_SETTING_KEY, members);
    this.emitChanged();
  }

  private hasLegacyAssistantRows(): boolean {
    for (const table of ['assistant_runs', 'assistant_delegations']) {
      try {
        const exists = this.deps.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
        if (exists && this.deps.store.db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) return true;
      } catch { /* ignore */ }
    }
    return false;
  }

  /**
   * Migrates a pre-Team legacy personal assistant into an ordinary `'default'` member once.
   * Fresh installs with no legacy data create nothing on disk or in SQLite and record the marker so
   * `'default'` is never fabricated or resurrected after deletion.
   */
  migrateLegacyAssistantOnce(): void {
    if (this.deps.store.getSetting<boolean>(LEGACY_MIGRATED_SETTING_KEY, false)) {
      this.migrated = true;
      return;
    }
    const existing = this.readRaw();
    const legacy = this.deps.legacyAssistant?.read();
    if (existing.length > 0) {
      if (legacy) {
        const found = existing.find(member => member.id === LEGACY_DEFAULT_MEMBER_ID);
        if (found) {
          const updated = this.withLegacy(found, legacy);
          if (updated !== found) {
            this.deps.store.setSetting(MEMBERS_SETTING_KEY, existing.map(item => item.id === found.id ? updated : item));
          }
        }
        this.deps.legacyAssistant?.clear();
      }
      this.deps.store.setSetting(LEGACY_MIGRATED_SETTING_KEY, true);
      this.migrated = true;
      return;
    }

    const legacyProject = this.deps.store.listProjects().find(p => p.system === 'assistant' && !p.agentMemberId);
    const legacyDir = join(this.deps.stateDir, 'assistant');
    let hasLegacyDir = false;
    try { hasLegacyDir = existsSync(legacyDir) && readdirSync(legacyDir).length > 0; } catch { hasLegacyDir = false; }
    const hasLegacyData = Boolean(legacyProject || hasLegacyDir || legacy !== undefined || this.hasLegacyAssistantRows());
    if (!hasLegacyData) {
      this.deps.store.setSetting(LEGACY_MIGRATED_SETTING_KEY, true);
      this.migrated = true;
      return;
    }

    const resolvedLang = this.defaultLang();
    mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
    const instructionsPath = join(legacyDir, INSTRUCTIONS_FILE);
    const currentInstructions = readText(instructionsPath);
    if (currentInstructions === undefined) {
      writeFileSync(instructionsPath, `${assistantInstructions(resolvedLang)}\n`, { mode: 0o600 });
    }
    const claudePath = join(legacyDir, CLAUDE_FILE);
    const currentClaude = readText(claudePath);
    if (currentClaude === undefined || currentClaude === currentInstructions || currentClaude === CLAUDE_IMPORT_BEFORE) {
      writeFileSync(claudePath, CLAUDE_IMPORT, { mode: 0o600 });
    }
    ensureGlobalUserProfile(this.deps.stateDir, legacyDir, resolvedLang);

    const project = legacyProject ?? this.deps.store.createProject(legacyDir, DEFAULT_MEMBER_NAME);
    const stamped = this.deps.store.updateProject(project.id, { system: 'assistant', agentMemberId: LEGACY_DEFAULT_MEMBER_ID });
    const stamp = nowIso();
    const member: AgentMember = this.withLegacy({
      id: LEGACY_DEFAULT_MEMBER_ID,
      name: DEFAULT_MEMBER_NAME,
      scope: { kind: 'global' },
      capabilities: defaultMemberCapabilities('global'),
      memory: { consolidation: true },
      budget: { dailyRuns: TEAM_BUDGET.defaultDailyRuns },
      projectId: stamped.id,
      createdAt: stamped.createdAt || stamp,
      updatedAt: stamp,
    }, legacy ?? {});
    this.deps.store.setSetting(MEMBERS_SETTING_KEY, [member]);
    if (legacy) this.deps.legacyAssistant?.clear();
    this.deps.store.setSetting(LEGACY_MIGRATED_SETTING_KEY, true);
    this.migrated = true;
  }

  /** The `default` member with what the retired 个人助理 settings held: a target it has none of, a switched-off consolidation, the daily cap, 开始任务前. */
  private withLegacy(member: AgentMember, legacy: LegacyAssistantSettings): AgentMember {
    const supportsMember = this.deps.supportsMemberBackend ?? isAssistantBackend;
    const next: AgentMember = { ...member };
    if (!member.target?.backendId && legacy.backendId && supportsMember(legacy.backendId)) {
      next.target = {
        ...member.target,
        backendId: legacy.backendId,
        ...(legacy.profileId ? { profileId: legacy.profileId } : {}),
        ...(legacy.model ? { model: legacy.model } : {}),
      };
    }
    if (legacy.consolidation === false) next.memory = { consolidation: false };
    if (legacy.dailyRuns !== undefined) next.budget = { dailyRuns: normalizeDailyRuns(legacy.dailyRuns, member.budget.dailyRuns) };
    if (legacy.dispatch === 'all') next.dispatch = 'all';
    return next;
  }

  private ensureReady(): AgentMember[] {
    if (!this.migrated) this.migrateLegacyAssistantOnce();
    return this.readRaw();
  }

  /** Directory storing this member's `AGENTS.md`, `memory/`, `.claude/skills/`, `files/`, `.mcp.json`. */
  memberDir(memberId: string): string {
    return memberId === LEGACY_DEFAULT_MEMBER_ID
      ? join(this.deps.stateDir, 'assistant')
      : join(this.deps.stateDir, 'team', memberId);
  }

  /** Returns the initialized `AssistantHome` launch configuration for a member. */
  memberHome(member: AgentMember, audience?: MemberHomeOptions['audience']): AssistantHome {
    const dir = this.memberDir(member.id);
    const lang = this.defaultLang();
    const globalUserFile = ensureGlobalUserProfile(this.deps.stateDir, undefined, lang);
    const cacheKey = `${audience ?? 'private'}:${member.id}:${member.scope.kind}:${member.capabilities.workbenchAdmin}:${member.capabilities.orchestrate}:${member.capabilities.delegations}`;
    const cached = this.homes.get(cacheKey);
    if (cached && existsSync(cached.memoryDir) && existsSync(cached.systemPromptFile) && existsSync(cached.pluginDir)) return cached;
    const home = ensureMemberHome(this.deps.stateDir, dir, {
      globalUserFile,
      projectScoped: member.scope.kind === 'project',
      memberId: member.id,
      workbenchAdmin: member.capabilities.workbenchAdmin,
      orchestrate: member.capabilities.orchestrate,
      delegations: member.capabilities.delegations,
      lang,
      ...(audience ? { audience } : {}),
    });
    this.homes.set(cacheKey, home);
    return home;
  }

  list(options: { includeArchived?: boolean } = {}): AgentMember[] {
    const all = this.ensureReady();
    const visible = options.includeArchived ? all : all.filter(member => !member.archivedAt);
    return visible.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return a.createdAt.localeCompare(b.createdAt);
    });
  }

  linkedMembers(order: readonly string[] = []): LinkedTeamMember[] {
    const ranks = new Map(order.map((id, index) => [id, index]));
    return this.list()
      .sort((a, b) => (ranks.get(a.id) ?? order.length) - (ranks.get(b.id) ?? order.length))
      .map(({ id, name, projectId, scope, avatar }) => ({
        id, name, projectId,
        scope: { kind: scope.kind, ...(scope.projectIds ? { projectIds: scope.projectIds } : {}) },
        ...(avatar?.kind === 'emoji' ? { avatar: { kind: 'emoji', value: avatar.value } }
          : avatar?.kind === 'image' && avatar.url.startsWith(`/api/team/members/${encodeURIComponent(id)}/avatar?v=`)
            ? { avatar: { kind: 'image', url: avatar.url } } : {}),
      }));
  }

  find(id: string): AgentMember | undefined {
    return this.ensureReady().find(member => member.id === id);
  }

  get(id: string): AgentMember {
    const member = this.find(id);
    if (!member) throw new AppError('TEAM_MEMBER_NOT_FOUND', 'Team member does not exist', 404);
    return member;
  }

  /** A session's stored member id can outlive a project binding. Check the current binding as well. */
  allowsMemoryProject(member: AgentMember, project: Project): boolean {
    if (member.archivedAt || project.archivedAt) return false;
    if (member.scope.kind !== 'project') return project.id === member.projectId || !project.system;
    const ids = member.scope.projectIds ?? [];
    if (ids.includes(project.id)) return true;
    if (!project.worktree) return false;
    try { return this.deps.store.originChain(project.id).some(id => ids.includes(id)); }
    catch { return false; }
  }

  /** Resolves which team member owns a project/session pair, or undefined for ordinary conversations. */
  resolveFor(project: Pick<Project, 'id' | 'system' | 'agentMemberId'>, session?: Pick<Session, 'agentMemberId'>): AgentMember | undefined {
    const members = this.ensureReady();
    if (session?.agentMemberId) {
      return members.find(member => member.id === session.agentMemberId);
    }
    if (project.agentMemberId) {
      return members.find(member => member.id === project.agentMemberId);
    }
    if (project.system === 'assistant') {
      return members.find(member => member.projectId === project.id);
    }
    return undefined;
  }

  /** Whether the Agent backend can run an isolated standing member on this server. */
  supportsBackend(backendId: NativeBackendId): boolean {
    return (this.deps.supportsMemberBackend ?? isAssistantBackend)(backendId);
  }

  /**
   * `origin` records the member package it was imported from. With `commit: false` the caller writes more files
   * into `memberDir` and commits them itself, so two commits never race for the repository's index lock.
   */
  async create(input: AgentMemberCreate, options: { origin?: AgentMemberOrigin; commit?: boolean; lang?: PromptLanguage } = {}): Promise<AgentMember> {
    const members = this.ensureReady();
    const activeCount = members.filter(member => !member.archivedAt).length;
    if (activeCount >= TEAM_BUDGET.maxMembers) {
      throw new AppError('TEAM_MEMBER_LIMIT', `At most ${TEAM_BUDGET.maxMembers} active team members are allowed`, 409);
    }
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name || name.length > NAME_LIMIT) {
      throw new AppError('INVALID_ARGUMENT', `name must be 1-${NAME_LIMIT} characters`);
    }
    const description = typeof input.description === 'string' && input.description.trim()
      ? input.description.trim().slice(0, DESCRIPTION_LIMIT)
      : undefined;
    const scope = normalizeScope(this.deps.store, input.scope);
    const target = normalizeTarget(input.target, this.deps.supportsMemberBackend);
    const capabilities = normalizeCapabilities(scope.kind, input.capabilities);
    const toolGroups = input.toolGroups !== undefined ? normalizeToolGroups(input.toolGroups) : undefined;
    const dailyRuns = normalizeDailyRuns(input.budget?.dailyRuns);
    const dispatch = normalizeDispatch(input.dispatch);
    const id = randomUUID();
    const dir = this.memberDir(id);
    let createdProjectId: string | undefined;
    try {
      // Validate and persist avatar before writing project rows so invalid avatar input leaves no orphan state.
      const avatar = input.avatar !== undefined ? await this.applyAvatar(id, input.avatar, name) : undefined;
      mkdirSync(dir, { recursive: true, mode: 0o700 });

      const lang = options.lang ?? this.defaultLang();
      const instructions = typeof input.instructions === 'string' && input.instructions.trim()
        ? `${input.instructions.trimEnd().slice(0, INSTRUCTIONS_LIMIT)}\n`
        : defaultMemberInstructions(name, description, lang);
      writeFileSync(join(dir, INSTRUCTIONS_FILE), instructions, { mode: 0o600 });
      writeFileSync(join(dir, CLAUDE_FILE), CLAUDE_IMPORT, { mode: 0o600 });

      const globalUserFile = ensureGlobalUserProfile(this.deps.stateDir, undefined, lang);
      const home = ensureMemberHome(this.deps.stateDir, dir, {
        globalUserFile,
        projectScoped: scope.kind === 'project',
        memberId: id,
        workbenchAdmin: capabilities.workbenchAdmin,
        orchestrate: capabilities.orchestrate,
        delegations: capabilities.delegations,
        lang,
      });

      if (typeof input.initialMemory === 'string' && input.initialMemory.trim()) {
        const notes = `${input.initialMemory.trimEnd().slice(0, INITIAL_MEMORY_LIMIT)}\n`;
        writeFileSync(join(home.memoryDir, 'initial-notes.md'), `# Initial Notes\n\n${notes}`, { mode: 0o600 });
        const indexPath = join(home.memoryDir, 'MEMORY.md');
        const existingIndex = readText(indexPath) ?? '';
        const entryLine = '- [Initial Notes](./initial-notes.md) — distilled baseline facts and pitfalls\n';
        if (!existingIndex.includes('initial-notes.md')) {
          writeFileSync(indexPath, `${existingIndex.trimEnd()}\n${entryLine}`, { mode: 0o600 });
        }
      }

      let projectId: string;
      if (scope.kind === 'project') {
        projectId = scope.projectIds![0]!;
      } else {
        const createdProject = this.deps.store.createProject(dir, name);
        createdProjectId = createdProject.id;
        const updated = this.deps.store.updateProject(createdProject.id, { system: 'assistant', agentMemberId: id });
        projectId = updated.id;
      }

      const stamp = nowIso();
      const member: AgentMember = {
        id,
        name,
        ...(avatar ? { avatar } : {}),
        ...(description ? { description } : {}),
        scope,
        ...(target ? { target } : {}),
        capabilities,
        ...(toolGroups ? { toolGroups } : {}),
        ...(dispatch ? { dispatch } : {}),
        memory: { consolidation: input.memory?.consolidation ?? true },
        budget: { dailyRuns },
        projectId,
        ...(input.pinned ? { pinned: true } : {}),
        ...(options.origin ? { origin: options.origin } : {}),
        createdAt: stamp,
        updatedAt: stamp,
      };
      this.writeRaw([...members, member]);
      if (options.commit !== false) void commitAssistantHome(dir);
      return member;
    } catch (error) {
      if (createdProjectId) {
        try { this.deps.store.updateProject(createdProjectId, { archivedAt: nowIso() }); } catch { /* ignore */ }
      }
      this.clearAvatarFiles(id);
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw error;
    }
  }

  async update(id: string, patch: AgentMemberUpdate): Promise<AgentMember> {
    const members = this.ensureReady();
    const index = members.findIndex(member => member.id === id);
    if (index < 0) throw new AppError('TEAM_MEMBER_NOT_FOUND', 'Team member does not exist', 404);
    const current = members[index]!;
    const next: AgentMember = { ...current };

    // Validate every pure field first so a later validation error never leaves partial SQLite or disk mutations.
    let renamed: string | undefined;
    if (patch.name !== undefined) {
      const name = typeof patch.name === 'string' ? patch.name.trim() : '';
      if (!name || name.length > NAME_LIMIT) throw new AppError('INVALID_ARGUMENT', `name must be 1-${NAME_LIMIT} characters`);
      next.name = name;
      renamed = name;
    }
    if (patch.description !== undefined) {
      if (patch.description === null || !patch.description.trim()) delete next.description;
      else next.description = patch.description.trim().slice(0, DESCRIPTION_LIMIT);
    }
    let validatedScope: AgentMemberScope | undefined;
    if (patch.scope !== undefined) {
      validatedScope = normalizeScope(this.deps.store, patch.scope);
      next.scope = validatedScope;
    }
    if (patch.target !== undefined) {
      if (patch.target === null) {
        delete next.target;
      } else {
        const merged: AgentMemberTarget = { ...current.target };
        if (patch.target.backendId === null) delete merged.backendId;
        else if (patch.target.backendId !== undefined) merged.backendId = patch.target.backendId;
        if (patch.target.profileId === null) delete merged.profileId;
        else if (patch.target.profileId !== undefined) merged.profileId = patch.target.profileId;
        if (patch.target.model === null) delete merged.model;
        else if (patch.target.model !== undefined) merged.model = patch.target.model;
        if (patch.target.permissionMode === null) delete merged.permissionMode;
        else if (patch.target.permissionMode !== undefined) merged.permissionMode = patch.target.permissionMode;
        const normalized = normalizeTarget(merged, this.deps.supportsMemberBackend);
        if (normalized) next.target = normalized;
        else delete next.target;
      }
    }
    if (patch.capabilities !== undefined) {
      next.capabilities = normalizeCapabilities(next.scope.kind, { ...current.capabilities, ...patch.capabilities });
    }
    let toolGroupsChanged = false;
    if (patch.toolGroups !== undefined) {
      if (patch.toolGroups === null) {
        delete next.toolGroups;
      } else {
        const normalized = normalizeToolGroups(patch.toolGroups);
        if (normalized) next.toolGroups = normalized;
        else delete next.toolGroups;
      }
      toolGroupsChanged = JSON.stringify(current.toolGroups ?? []) !== JSON.stringify(next.toolGroups ?? []);
    }
    if (patch.dispatch !== undefined) {
      const dispatch = normalizeDispatch(patch.dispatch);
      if (dispatch) next.dispatch = dispatch;
      else delete next.dispatch;
    }
    if (patch.memory?.consolidation !== undefined) {
      next.memory = { consolidation: Boolean(patch.memory.consolidation) };
    }
    if (patch.budget?.dailyRuns !== undefined) {
      next.budget = { dailyRuns: normalizeDailyRuns(patch.budget.dailyRuns, current.budget.dailyRuns) };
    }
    if (patch.pinned !== undefined) {
      if (patch.pinned) next.pinned = true;
      else delete next.pinned;
    }
    if (patch.archived !== undefined) {
      if (patch.archived) {
        next.archivedAt = nowIso();
      } else {
        delete next.archivedAt;
      }
    }

    // Apply side effects only after all synchronous validations have succeeded.
    if (patch.avatar !== undefined) {
      const nextAvatar = await this.applyAvatar(id, patch.avatar, next.name);
      if (nextAvatar) next.avatar = nextAvatar;
      else delete next.avatar;
    }
    if (validatedScope) {
      if (validatedScope.kind === 'project') {
        next.projectId = validatedScope.projectIds![0]!;
      } else {
        const existingStanding = this.deps.store.listProjects().find(p => p.system === 'assistant' && p.agentMemberId === id);
        if (existingStanding) {
          if (existingStanding.archivedAt) {
            this.deps.store.updateProject(existingStanding.id, { archivedAt: undefined });
          }
          next.projectId = existingStanding.id;
        } else {
          const dir = this.memberDir(id);
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          const created = this.deps.store.createProject(dir, next.name);
          next.projectId = this.deps.store.updateProject(created.id, { system: 'assistant', agentMemberId: id }).id;
        }
      }
    }
    if (renamed && next.scope.kind !== 'project') {
      try { this.deps.store.updateProject(next.projectId, { name: renamed }); } catch { /* missing */ }
    }
    next.updatedAt = new Date(Math.max(Date.now(), Date.parse(current.updatedAt) + 1)).toISOString();
    const updated = members.map((item, idx) => idx === index ? next : item);
    this.homes.clear();
    this.writeRaw(updated);
    if (toolGroupsChanged) {
      this.syncMemberToolGroups(next, current.toolGroups ?? [], next.toolGroups ?? []);
    }
    return next;
  }

  private syncMemberToolGroups(member: AgentMember, previous: readonly ToolGroupId[], next: readonly ToolGroupId[]): void {
    const removed = new Set(previous.filter(group => !next.includes(group)));
    const added = next.filter(group => !previous.includes(group));
    for (const session of this.privateSessions(member.id)) {
      if (this.deps.isModelChat(session.backendId)) continue;
      const currentGroups = session.toolGroups ?? [];
      const merged = [
        ...currentGroups.filter(group => !removed.has(group)),
        ...added.filter(group => !currentGroups.includes(group)),
      ]
        .filter(group => !isScreenDelegationGroup(group))
        .filter(group => !group.startsWith('device:') || !this.deps.isDevicePaired || this.deps.isDevicePaired(group.slice('device:'.length)))
        .slice(0, TOOL_GROUP_MAX);
      if (JSON.stringify(merged) === JSON.stringify(currentGroups)) continue;
      const markPending = Boolean(this.deps.shouldMarkConfigPending?.(session));
      const patch = {
        toolGroups: merged.length ? merged : undefined,
        ...(markPending ? { configPending: true } : {}),
      };
      const saved = markPending
        ? this.deps.store.bumpConfig(session.id, patch)
        : this.deps.store.updateSession(session.id, patch);
      this.deps.store.appendEvent(saved.id, 'session', { session: saved });
      this.deps.onSessionToolGroupsChanged?.(saved, markPending);
    }
  }

  delete(id: string): void {
    const members = this.ensureReady();
    const member = members.find(item => item.id === id);
    if (!member) throw new AppError('TEAM_MEMBER_NOT_FOUND', 'Team member does not exist', 404);
    const stamp = nowIso();
    for (const project of this.deps.store.listProjects()) {
      if (project.system === 'assistant' && !project.archivedAt && (project.agentMemberId === id || (member.scope.kind !== 'project' && project.id === member.projectId))) {
        this.deps.store.updateProject(project.id, { archivedAt: stamp });
      }
    }
    this.clearAvatarFiles(id);
    this.homes.clear();
    this.writeRaw(members.filter(item => item.id !== id));
    this.deps.onMemberDeleted?.(id);
  }

  /** Asserts that a member may open a new conversation. */
  assertCanStartConversation(member: AgentMember): void {
    if (member.archivedAt) throw new AppError('TEAM_MEMBER_ARCHIVED', 'Restore this team member before starting a conversation', 409);
  }

  /**
   * Lists unarchived private interactive conversations belonging to a member (newest first, excluding background
   * runs, shared/public chats, calls, councils, discussions, and rooms).
   */
  privateSessions(memberId: string, limit: number | 'all' = 50): Session[] {
    const member = this.find(memberId);
    if (!member || member.archivedAt) return [];
    const capped = limit === 'all' ? undefined : Math.max(1, Math.min(200, limit));
    return this.deps.store.listSessions()
      .filter(session => {
        if (!isPrivateMemberInteractiveSession(session)) return false;
        if (session.agentMemberId === member.id) return true;
        if (member.scope.kind !== 'project' && !session.agentMemberId && session.projectId === member.projectId) return true;
        return false;
      })
      .sort((a, b) => (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt))
      .slice(0, capped);
  }

  /** The member's most recently active unarchived private interactive conversation, if any. */
  latestPrivateSession(memberId: string): Session | undefined {
    return this.privateSessions(memberId, 1)[0];
  }

  /** Lists conversations belonging to a member (newest first, excluding background runs). */
  listSessions(memberId: string, options: { includeArchived?: boolean; limit?: number } = {}): Session[] {
    const member = this.get(memberId);
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    return this.deps.store.listSessions()
      .filter(session => {
        if (!options.includeArchived && session.archivedAt) return false;
        if (session.origin?.kind === 'assistant') return false;
        if (session.agentMemberId === member.id) return true;
        if (member.scope.kind !== 'project' && !session.agentMemberId && session.origin?.kind !== 'call' && session.projectId === member.projectId) return true;
        return false;
      })
      .sort((a, b) => (b.lastActivityAt ?? b.createdAt).localeCompare(a.lastActivityAt ?? a.createdAt))
      .slice(0, limit);
  }

  instructions(memberId: string, text?: string | null, lang?: PromptLanguage): AssistantInstructions {
    const member = this.get(memberId);
    const dir = this.memberDir(member.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, INSTRUCTIONS_FILE);
    if (text !== undefined) {
      if (text !== null && (typeof text !== 'string' || text.length > INSTRUCTIONS_LIMIT || text.includes('\0'))) {
        throw new AppError('INVALID_ARGUMENT', `Instructions are text of at most ${INSTRUCTIONS_LIMIT} characters`);
      }
      const next = text === null || !text.trim()
        ? defaultMemberInstructions(member.name, member.description, lang ?? this.defaultLang())
        : `${text.trimEnd()}\n`;
      writeFileSync(path, next, { mode: 0o600 });
      void commitAssistantHome(dir);
    }
    return { text: readText(path) ?? '', custom: true };
  }

  memory(memberId: string): AssistantMemory {
    const member = this.get(memberId);
    const globalUserFile = ensureGlobalUserProfile(this.deps.stateDir);
    return readAssistantMemory(this.memberDir(member.id), globalUserFile);
  }

  files(memberId: string): AssistantFile[] {
    const member = this.get(memberId);
    return listAssistantFiles(this.memberDir(member.id));
  }

  filePath(memberId: string, path: string): string | undefined {
    const member = this.get(memberId);
    return assistantFilePath(this.memberDir(member.id), path);
  }

  private avatarsDir(): string {
    return join(this.deps.stateDir, 'team-avatars');
  }

  private clearAvatarFiles(memberId: string): void {
    const dir = this.avatarsDir();
    for (const ext of Object.values(AVATAR_EXT_BY_TYPE)) {
      rmSync(join(dir, `${memberId}.${ext}`), { force: true });
    }
  }

  private storeAvatarBytes(memberId: string, bytes: Buffer, type: OwnerAvatarType): AgentMemberAvatar {
    if (!bytes.length || bytes.length > OWNER_AVATAR_MAX_BYTES) {
      throw new AppError('INVALID_ARGUMENT', `avatar image must be at most ${OWNER_AVATAR_MAX_BYTES} bytes`);
    }
    const dir = this.avatarsDir();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.clearAvatarFiles(memberId);
    const ext = AVATAR_EXT_BY_TYPE[type];
    writeFileSync(join(dir, `${memberId}.${ext}`), bytes, { mode: 0o600 });
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
    return { kind: 'image', url: `/api/team/members/${encodeURIComponent(memberId)}/avatar?v=${hash}` };
  }

  private async applyAvatar(memberId: string, input: AgentMemberAvatarInput | null, memberName?: string): Promise<AgentMemberAvatar | undefined> {
    if (input === null) {
      this.clearAvatarFiles(memberId);
      return undefined;
    }
    if (!input || typeof input !== 'object') throw new AppError('INVALID_ARGUMENT', 'avatar is invalid');
    if (input.kind === 'emoji') {
      const value = typeof input.value === 'string' ? input.value.trim() : '';
      if (!value || value.length > EMOJI_LIMIT || /[\0\r\n]/.test(value)) {
        throw new AppError('INVALID_ARGUMENT', 'avatar emoji is invalid');
      }
      this.clearAvatarFiles(memberId);
      return { kind: 'emoji', value };
    }
    if (input.kind === 'image') {
      if (!(OWNER_AVATAR_TYPES as readonly string[]).includes(input.type)) {
        throw new AppError('INVALID_ARGUMENT', 'avatar image type is not supported');
      }
      if (typeof input.data !== 'string' || !input.data.trim()) {
        throw new AppError('INVALID_ARGUMENT', 'avatar image data is required');
      }
      return this.storeAvatarBytes(memberId, Buffer.from(input.data, 'base64'), input.type);
    }
    if (input.kind === 'generated') {
      if (!this.deps.renderAvatar) throw new AppError('OWNER_AVATAR_STYLE_NOT_FOUND', 'No avatar generator is available', 404);
      const { png } = await this.deps.renderAvatar(input.request, memberName);
      return this.storeAvatarBytes(memberId, png, 'image/png');
    }
    throw new AppError('INVALID_ARGUMENT', 'avatar kind must be image, generated, or emoji');
  }

  avatarFile(memberId: string): { path: string; type: OwnerAvatarType } | undefined {
    const member = this.get(memberId);
    const dir = this.avatarsDir();
    for (const [ext, type] of Object.entries(AVATAR_TYPE_BY_EXT)) {
      const file = join(dir, `${member.id}.${ext}`);
      if (existsSync(file)) return { path: file, type };
    }
    return undefined;
  }

  userProfile(lang?: PromptLanguage): AgentMemberUserProfile {
    ensureGlobalUserProfile(this.deps.stateDir, undefined, lang ?? this.defaultLang());
    const { text, updatedAt } = readGlobalUserProfile(this.deps.stateDir);
    return { text, maxChars: TEAM_BUDGET.globalUserProfileChars, ...(updatedAt ? { updatedAt } : {}) };
  }

  updateUserProfile(text: string, lang?: PromptLanguage): AgentMemberUserProfile {
    if (typeof text !== 'string' || text.includes('\0')) {
      throw new AppError('INVALID_ARGUMENT', 'text must be a valid string');
    }
    if (text.trim().length > TEAM_BUDGET.globalUserProfileChars) {
      throw new AppError('INVALID_ARGUMENT', `Global owner profile cannot exceed ${TEAM_BUDGET.globalUserProfileChars} characters`);
    }
    const saved = writeGlobalUserProfile(this.deps.stateDir, text, lang ?? this.defaultLang());
    return { text: saved.text, maxChars: TEAM_BUDGET.globalUserProfileChars, updatedAt: saved.updatedAt };
  }
}
