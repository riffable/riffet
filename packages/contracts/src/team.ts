/**
 * Team and members (docs/TEAM.md): evolves the single personal assistant into a set of configurable
 * standing roles (`AgentMember`) with isolated directories, memory, models, and capabilities.
 */
import type { NativeBackendId } from './agent-ids.js';
import type { AssistantChoice } from './assistant-choice.js';
import { ASSISTANT_BACKENDS, isStandingMemberBackend } from './assistant-choice.js';
import type { NativeBackendCatalogEntry } from './backends.js';
import type { ToolGroupId } from './devices.js';
import type { OwnerAvatarGenerateRequest, OwnerAvatarType } from './owner.js';

/** The default member migrated from the legacy singleton personal assistant. */
export const DEFAULT_AGENT_MEMBER_ID = 'default';

export type AgentMemberAvatar =
  | { kind: 'emoji'; value: string }
  | { kind: 'image'; url: string };

export type AgentMemberAvatarInput =
  | { kind: 'emoji'; value: string }
  | { kind: 'image'; type: OwnerAvatarType; data: string }
  | { kind: 'generated'; request: OwnerAvatarGenerateRequest };

export type AgentMemberScopeKind = 'global' | 'personal' | 'project';

export interface AgentMemberScope {
  kind: AgentMemberScopeKind;
  /** Bound code project ids when `kind === 'project'`. */
  projectIds?: string[];
}

/**
 * - `continuous`: keeps one standing conversation (with `/new` topic resets), e.g. general assistant or investing.
 * - `fresh`: opens a clean isolated conversation per invocation while retaining shared memory, e.g. QA or packager.
 */
export type AgentMemberSessionMode = 'continuous' | 'fresh';

export interface AgentMemberCapabilities {
  /** Read/run commands in the bound workspace (or member directory when personal). */
  workspace: boolean;
  /** Read/create tasks and inspect the full session directory (automatically narrowed to `scope.projectIds` for project members). */
  taskBoard: boolean;
  /** Manage timed or event-driven background delegations (`delegation_*`). */
  delegations: boolean;
  /** Autonomously call other team members (`agent_call` without explicit user `@`). */
  memberCalls: boolean;
  /** @deprecated Retained for wire compatibility; external tool grants are configured via `AgentMember.toolGroups`. */
  externalTools: boolean;
  /** Read server status and modify workbench/instance settings (owner turn only). */
  workbenchAdmin: boolean;
}

export interface AgentMemberTarget {
  backendId?: NativeBackendId;
  profileId?: string;
  model?: string;
  permissionMode?: string;
}

export interface AgentMember {
  id: string;
  name: string;
  avatar?: AgentMemberAvatar;
  description?: string;
  scope: AgentMemberScope;
  sessionMode: AgentMemberSessionMode;
  target?: AgentMemberTarget;
  capabilities: AgentMemberCapabilities;
  /**
   * Default Riffet tool groups granted to every conversation of this member (linked servers
   * `server:<id>`, paired devices `device:<id>`, plugin tool groups `<plugin>/<group>`,
   * `riffet.agents`, `riffet.sessions`).
   */
  toolGroups?: ToolGroupId[];
  memory: { consolidation: boolean };
  budget: { dailyRuns: number };
  /**
   * Dedicated system project id (`system: 'assistant'`) for `personal`/`global` members;
   * primary bound code project id for `project` members.
   */
  projectId: string;
  /** Current standing conversation id when `sessionMode === 'continuous'`. */
  mainSessionId?: string;
  pinned?: boolean;
  archivedAt?: string;
  /** Set when the member was imported from a member package (docs/MEMBER-PACKAGES.md). */
  origin?: AgentMemberOrigin;
  createdAt: string;
  updatedAt: string;
}

/** Which package a member came from; `version` is the exporting server's timestamp, compared as text. */
export interface AgentMemberOrigin {
  packageId: string;
  version: string;
}

export interface AgentMemberCreate {
  name: string;
  avatar?: AgentMemberAvatarInput | null;
  description?: string;
  instructions?: string;
  initialMemory?: string;
  scope: AgentMemberScope;
  sessionMode?: AgentMemberSessionMode;
  target?: AgentMemberTarget;
  capabilities?: Partial<AgentMemberCapabilities>;
  toolGroups?: ToolGroupId[];
  memory?: { consolidation?: boolean };
  budget?: { dailyRuns?: number };
  pinned?: boolean;
}

export interface AgentMemberUpdate {
  name?: string;
  avatar?: AgentMemberAvatarInput | null;
  description?: string | null;
  scope?: AgentMemberScope;
  sessionMode?: AgentMemberSessionMode;
  target?: {
    backendId?: NativeBackendId | null;
    profileId?: string | null;
    model?: string | null;
    permissionMode?: string | null;
  } | null;
  capabilities?: Partial<AgentMemberCapabilities>;
  toolGroups?: ToolGroupId[] | null;
  memory?: { consolidation?: boolean };
  budget?: { dailyRuns?: number };
  pinned?: boolean;
  archived?: boolean;
}

export interface AgentMemberList {
  members: AgentMember[];
}

export interface AgentMemberUserProfile {
  text: string;
  maxChars: number;
  updatedAt?: string;
}

export function defaultMemberCapabilities(scope: AgentMemberScopeKind): AgentMemberCapabilities {
  if (scope === 'global') {
    return { workspace: false, taskBoard: true, delegations: true, memberCalls: true, externalTools: true, workbenchAdmin: true };
  }
  if (scope === 'project') {
    return { workspace: true, taskBoard: false, delegations: false, memberCalls: false, externalTools: true, workbenchAdmin: false };
  }
  return { workspace: false, taskBoard: false, delegations: true, memberCalls: false, externalTools: true, workbenchAdmin: false };
}

/** Resolves a member's effective isolated backend, provider and model against the available backend catalog. */
export function memberChoice(target: AgentMemberTarget | undefined, backends: readonly NativeBackendCatalogEntry[]): AssistantChoice | undefined {
  const backend = (target?.backendId ? backends.find((entry) => entry.backendId === target.backendId && isStandingMemberBackend(entry)) : undefined)
    ?? ASSISTANT_BACKENDS.map((id) => backends.find((entry) => entry.backendId === id && entry.available && isStandingMemberBackend(entry))).find(Boolean)
    ?? backends.find((entry) => entry.available && isStandingMemberBackend(entry));
  if (!backend) return undefined;
  const own = backend.backendId === target?.backendId;
  const profileKept = own && (!target?.profileId || backend.profiles.some((profile) => profile.id === target.profileId));
  return {
    backendId: backend.backendId,
    ...(profileKept && target?.profileId ? { profileId: target.profileId } : {}),
    ...(profileKept && target?.model ? { model: target.model } : {}),
  };
}

/** A value replaced by `${name}` in a package; the importer supplies it again (`MemberImportRequest.placeholders`). */
export interface MemberPackagePlaceholder {
  /** Package file holding the placeholder, e.g. `.mcp.json` or `packs/<id>/.mcp.json`. */
  file: string;
  /** JSON Pointer (RFC 6901) of the string inside that file. */
  path: string;
  name: string;
}

/** `manifest.json` of a `.riffet-member` file (docs/MEMBER-PACKAGES.md). */
export interface MemberPackageManifest {
  format: 1;
  /** Stable across exports of the same member; imports record it in `AgentMember.origin`. */
  packageId: string;
  /** ISO timestamp of the export, unique per export of one `packageId`. */
  version: string;
  exportedAt: string;
  riffetVersion: string;
  member: {
    name: string;
    description?: string;
    /** An emoji, or the name of an image file inside the package. */
    avatar?: { kind: 'emoji'; value: string } | { kind: 'image'; file: string };
    scope: { kind: AgentMemberScopeKind };
    sessionMode: AgentMemberSessionMode;
    target?: { backendId?: NativeBackendId; model?: string };
    /** A request: the importer intersects it with the defaults of its own scope. */
    capabilities: AgentMemberCapabilities;
    toolGroups?: ToolGroupId[];
    memory: { consolidation: boolean };
    budget: { dailyRuns: number };
  };
  placeholders: MemberPackagePlaceholder[];
  /** Memory files carried, with how many credential matches were removed from each. */
  memory: Array<{ file: string; redactions: number }>;
  requires: MemberPackageRequires;
}

export interface MemberPackageRequires {
  backends: NativeBackendId[];
  /** Plugins whose packs or tool groups the member uses. */
  plugins: string[];
  /** Whether the member was bound to code projects, which the importer must choose again. */
  project: boolean;
}

/** Something the package would run on the importing machine. */
export interface MemberPackageExecutable {
  /** Package file, with `#<server name>` for an MCP server. */
  source: string;
  kind: 'mcp' | 'hook';
  command: string;
}

export interface MemberPackageDropped {
  kind: 'tool-group' | 'backend' | 'file' | 'setting';
  name: string;
  /** `not-carried`: a `.claude/settings.json` key a package may not set (permissions, commands, where the CLI connects). */
  reason: 'plugin-disabled' | 'backend-unsupported' | 'unsupported' | 'not-carried';
}

export interface MemberExportRequest {
  /** File names inside the member's `memory/` to carry; none by default. */
  memory?: string[];
}

export interface MemberImportRequest {
  /** The `.riffet-member` file, base64. */
  package: string;
  /** Required when the package member was project-scoped. */
  scope?: AgentMemberScope;
  profileId?: string;
  /** Values for the placeholders of the member's own files, by name. */
  placeholders?: Record<string, string>;
}

export interface MemberImportPreview {
  manifest: MemberPackageManifest;
  executables: MemberPackageExecutable[];
  placeholders: MemberPackagePlaceholder[];
  requires: MemberPackageRequires;
  dropped: MemberPackageDropped[];
  warnings: string[];
}

export interface MemberImportResult {
  member: AgentMember;
  dropped: MemberPackageDropped[];
  /** Placeholder names left as `${name}` because no value was given. */
  unresolved: string[];
}
