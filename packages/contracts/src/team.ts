/**
 * Team and members (docs/TEAM.md): evolves the single personal assistant into a set of configurable
 * standing roles (`AgentMember`) with isolated directories, memory, models, and capabilities.
 */
import type { NativeBackendId } from './agent-ids.js';
import type { AssistantChoice } from './assistant-choice.js';
import { assistantChoice } from './assistant-choice.js';
import type { NativeBackendCatalogEntry } from './backends.js';
import type { ToolGroupId } from './devices.js';
import type { OwnerAvatarGenerateRequest, OwnerAvatarType } from './owner.js';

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

export interface AgentMemberCapabilities {
  /** Change files when called with `mode: "work"` (bound project members; others work in their own directory). */
  workspace: boolean;
  /**
   * 调度 (docs/TEAM.md §4.1): plan, start and supervise tasks on the board, read the conversations of its scope,
   * and call other members and Agents without the owner's `@`. A project member does so within its projects.
   */
  orchestrate: boolean;
  /** Manage timed or event-driven background delegations (`delegation_*`). */
  delegations: boolean;
  /** Read server status and modify workbench/instance settings (owner turn only). */
  workbenchAdmin: boolean;
}

/** 开始任务前 (docs/TEAM.md §4.1): `edits` starts work that changes nothing at once; `all` leaves every planned task as a card the owner starts. */
export type AgentMemberDispatch = 'edits' | 'all';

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
  target?: AgentMemberTarget;
  capabilities: AgentMemberCapabilities;
  /**
   * Default Riffet tool groups granted to every conversation of this member (linked servers
   * `server:<id>`, paired devices `device:<id>`, plugin tool groups `<plugin>/<group>`,
   * `riffet.agents`, `riffet.sessions`).
   */
  toolGroups?: ToolGroupId[];
  /** Unset means `edits`. */
  dispatch?: AgentMemberDispatch;
  memory: { consolidation: boolean };
  budget: { dailyRuns: number };
  /**
   * Dedicated system project id (`system: 'assistant'`) for `personal`/`global` members;
   * primary bound code project id for `project` members.
   */
  projectId: string;
  pinned?: boolean;
  archivedAt?: string;
  /** Set when the member was imported from a member package (docs/MEMBER-PACKAGES.md). */
  origin?: AgentMemberOrigin;
  createdAt: string;
  updatedAt: string;
}

/** An active member shown on a linked server's workbench. Image URLs address the member's avatar on its own server. */
export type LinkedTeamMember = Pick<AgentMember, 'id' | 'name' | 'projectId' | 'scope' | 'avatar'>;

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
  target?: AgentMemberTarget;
  capabilities?: Partial<AgentMemberCapabilities>;
  toolGroups?: ToolGroupId[];
  dispatch?: AgentMemberDispatch;
  memory?: { consolidation?: boolean };
  budget?: { dailyRuns?: number };
  pinned?: boolean;
}

export interface AgentMemberUpdate {
  name?: string;
  avatar?: AgentMemberAvatarInput | null;
  description?: string | null;
  scope?: AgentMemberScope;
  target?: {
    backendId?: NativeBackendId | null;
    profileId?: string | null;
    model?: string | null;
    permissionMode?: string | null;
  } | null;
  capabilities?: Partial<AgentMemberCapabilities>;
  toolGroups?: ToolGroupId[] | null;
  dispatch?: AgentMemberDispatch;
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
  return {
    workspace: scope === 'project',
    orchestrate: true,
    delegations: scope !== 'project',
    workbenchAdmin: scope === 'global',
  };
}

/** Resolves a member's effective isolated backend, provider and model against the available backend catalog. */
export function memberChoice(target: AgentMemberTarget | undefined, backends: readonly NativeBackendCatalogEntry[]): AssistantChoice | undefined {
  if (target?.backendId && target.backendId !== 'traex' && backends.find(entry => entry.backendId === target.backendId)?.capabilities.supportsStandingMember === false) return undefined;
  return assistantChoice(target, backends);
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

export interface MemberExportItem {
  kind: 'config' | 'avatar' | 'skill' | 'pack' | 'memory';
  /** Package-relative file or whole directory, as enumerated by the server. */
  path: string;
  files: number;
  /** Last edit of a memory file. */
  modifiedAt?: string;
  /** Source bytes, before JSON formatting and redaction. */
  bytes: number;
}

export interface MemberExportPreview {
  /** The manifest for the minimal package, without optional files. */
  manifest: MemberPackageManifest;
  manifestBytes: number;
  instructionsBytes: number;
  memoryFileLimit: number;
  items: MemberExportItem[];
}

export interface MemberExportRequest {
  /** Optional paths from the preview, excluding memory. Omitted by legacy clients that carry all of them. */
  include?: string[];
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
