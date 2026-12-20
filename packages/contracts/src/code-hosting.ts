// Unified code-hosting contracts shared by Riffet core, clients and `contributes.codeHostingProviders` plugins.

import type { CheckState } from './git.js';
import type { LocalizedText } from './plugins.js';

/** The contribution id of a code-hosting provider (`contributes.codeHostingProviders`), e.g. `bytedance.codebase/codebase`. */
export type CodeHostingProviderKind = string;

/** Standard cross-repository change-request dashboard buckets (Codebase / BITS Code / GitHub / GitLab). */
export const CHANGE_REQUEST_SCOPES = ['your_turn', 'mine', 'incoming_review', 'recently_merged', 'repo'] as const;
export type ChangeRequestScope = typeof CHANGE_REQUEST_SCOPES[number];

export const CHANGE_REQUEST_STATES = ['open', 'closed', 'merged'] as const;
export type ChangeRequestState = typeof CHANGE_REQUEST_STATES[number];

export type ChangeRequestReviewDecision = 'pending' | 'approved' | 'changes_requested' | 'none';

export const CODE_HOSTING_BUDGET = {
  pageDefault: 20,
  pageMax: 100,
  diffMaxChars: 80_000,
  logMaxChars: 40_000,
  toolTextChars: 14_000,
  approvalPreviewChars: 900,
  pollIntervalMs: 30_000,
} as const;

/** Feature capabilities advertised by a provider; UI and Agent tools gate features by these flags rather than vendor id. */
export interface CodeHostingCapabilities {
  repositories?: boolean;
  browseFiles?: boolean;
  blame?: boolean;
  codeSearch?: boolean;
  changeRequests?: boolean;
  createChangeRequest?: boolean;
  inlineComments?: boolean;
  fileReviewState?: boolean;
  reviewActions?: boolean;
  mergeActions?: boolean;
  mergeQueue?: boolean;
  reviewBypass?: boolean;
  conflictResolution?: boolean;
  checks?: boolean;
  checkLogs?: boolean;
  checkOperations?: boolean;
  pipelines?: boolean;
  codeAnalysis?: boolean;
  issues?: boolean;
  snippets?: boolean;
  diagnostics?: boolean;
}

export interface CodeHostingHints {
  /** Short localized status or onboarding note, e.g. required CLI login command. */
  setup?: LocalizedText;
  /** Command the user can run to sign in or refresh credentials. */
  loginCommand?: string;
  /** Human-facing CLI name, e.g. `bytedcli` or `gh`. */
  cliName?: string;
  /** Prompt hint passed when asking an Agent to diagnose failed checks on this provider. */
  fixChecksHint?: string;
}

export type CodeHostingAccountStatus = 'ready' | 'login_required' | 'unavailable';

/** One authenticated code-hosting identity exposed by a provider. Credentials never leave the owning plugin/CLI. */
export interface CodeHostingAccount {
  /** Globally unique within the server, typically `<providerKind>:<username>`. */
  id: string;
  providerId: CodeHostingProviderKind;
  providerTitle: LocalizedText;
  username: string;
  displayName?: string;
  email?: string;
  avatarUrl?: string;
  status: CodeHostingAccountStatus;
  statusMessage?: string;
  /** Git hostnames handled by this provider (e.g. `code.byted.org`, `github.com`). */
  hosts: string[];
  capabilities: CodeHostingCapabilities;
  hints?: CodeHostingHints;
  /** Last successful sync time (UTC ISO 8601). */
  syncedAt?: string;
}

/** Resolution from a local Git project's remote URL to a remote code-hosting repository. */
export interface RemoteRepoBinding {
  providerId: CodeHostingProviderKind;
  providerTitle: LocalizedText;
  accountId?: string;
  host: string;
  repoPath: string;
  repoId?: string;
  defaultBranch?: string;
  webUrl?: string;
  remoteName?: string;
}

export interface CodeHostingUser {
  id?: string;
  username: string;
  displayName?: string;
  email?: string;
  avatarUrl?: string;
}

export interface CodeLabel {
  id?: string;
  name: string;
  color?: string;
  description?: string;
}

export interface CodeRepoSummary {
  id: string;
  providerId: CodeHostingProviderKind;
  path: string;
  name: string;
  description?: string;
  defaultBranch?: string;
  archived?: boolean;
  language?: string;
  pinned?: boolean;
  updatedAt?: string;
  webUrl?: string;
  sshUrl?: string;
  cloneUrl?: string;
}

export interface CodeRepoDetail extends CodeRepoSummary {
  createdAt?: string;
  mergeMethod?: string;
  allowedMergeMethods?: string[];
  extras?: CodeHostingExtraSection[];
}

export interface CodeTreeEntry {
  name: string;
  path: string;
  type: 'file' | 'dir' | 'submodule' | 'symlink';
  size?: number;
  sha?: string;
}

export interface CodeFileContent {
  path: string;
  revision: string;
  text?: string;
  binary?: boolean;
  truncated?: boolean;
  size?: number;
  totalLines?: number;
  webUrl?: string;
}

export interface CodeBranch {
  name: string;
  commitHash?: string;
  commitMessage?: string;
  updatedAt?: string;
  isDefault?: boolean;
  protected?: boolean;
}

export interface CodeCommitSummary {
  hash: string;
  shortHash?: string;
  title: string;
  message?: string;
  author?: string;
  email?: string;
  date?: string;
  webUrl?: string;
}

export interface CodeSearchHit {
  repoPath: string;
  path: string;
  line?: number;
  snippet: string;
  language?: string;
  webUrl?: string;
}

export interface CodeSearchResult {
  hits: CodeSearchHit[];
  totalCount?: number;
  truncated?: boolean;
  hiddenRepos?: Array<{ repoPath: string; hitCount: number }>;
  hint?: string;
}

export interface ChangeRequestGate {
  name: string;
  passed: boolean | null;
  reason?: string;
}

export interface ChangeRequestReviewRule {
  id?: string;
  name: string;
  required?: number;
  approvedBy: string[];
  pendingReviewers: string[];
  satisfied: boolean;
}

export interface ChangeRequestCheckOperation {
  id: string;
  label: string;
  description?: string;
}

export interface ChangeRequestCheck {
  id?: string;
  externalId?: string;
  name: string;
  state: CheckState;
  conclusion?: string;
  summary?: string;
  url?: string;
  logAvailable?: boolean;
  operations?: ChangeRequestCheckOperation[];
}

export interface ChangeRequestWorkItem {
  id: string;
  title?: string;
  url?: string;
  platform?: string;
}

export interface CodeHostingExtraItem {
  label: string;
  value: string;
  url?: string;
  tone?: 'ok' | 'warning' | 'danger' | 'neutral';
}

export interface CodeHostingExtraSection {
  id: string;
  title: string;
  items: CodeHostingExtraItem[];
}

export interface ChangeRequestSummary {
  id: string;
  number: number;
  providerId: CodeHostingProviderKind;
  repoPath: string;
  title: string;
  state: ChangeRequestState;
  draft: boolean;
  sourceBranch: string;
  targetBranch: string;
  sourceCommitId?: string;
  author: CodeHostingUser;
  reviewers?: CodeHostingUser[];
  attentionReason?: string;
  reviewDecision: ChangeRequestReviewDecision;
  approvedBy?: string[];
  disapprovedBy?: string[];
  mergeable?: boolean | null;
  mergeReason?: string;
  checksState: CheckState | 'none';
  checksPassed?: number;
  checksFailed?: number;
  checksPending?: number;
  changedFiles?: number;
  unresolvedThreads?: number;
  labels?: CodeLabel[];
  createdAt?: string;
  updatedAt?: string;
  mergedAt?: string;
  webUrl: string;
}

export interface ChangeRequestDetail extends ChangeRequestSummary {
  description?: string;
  mergeMethod?: string;
  allowedMergeMethods?: string[];
  failedGates?: ChangeRequestGate[];
  pendingGates?: ChangeRequestGate[];
  reviewRules?: ChangeRequestReviewRule[];
  checks: ChangeRequestCheck[];
  workItems?: ChangeRequestWorkItem[];
  extras?: CodeHostingExtraSection[];
}

export interface ChangeRequestFile {
  path: string;
  originalPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  added?: number;
  removed?: number;
  viewed?: boolean;
  binary?: boolean;
}

export interface ChangeRequestDiff {
  path: string;
  originalPath?: string;
  patch: string;
  before?: string;
  after?: string;
  binary?: boolean;
  truncated?: boolean;
}

export interface ChangeRequestComment {
  id: string;
  author: CodeHostingUser;
  body: string;
  createdAt?: string;
  updatedAt?: string;
  outdated?: boolean;
}

export interface ChangeRequestThread {
  id: string;
  path?: string;
  line?: number;
  side?: 'old' | 'new';
  resolved: boolean;
  resolveReason?: string | null;
  comments: ChangeRequestComment[];
}

export interface CodePipeline {
  name: string;
  file?: string;
  branch?: string;
  webUrl?: string;
}

export interface CodePipelineRun {
  id: string;
  runSeq?: number;
  pipeline: string;
  branch?: string;
  status: string;
  triggerBy?: string;
  createdAt?: string;
  updatedAt?: string;
  failReason?: string;
  webUrl?: string;
  steps?: Array<{ name: string; status: string }>;
}

export interface CodeAnalysisIssue {
  id: string;
  rule?: string;
  severity: string;
  path?: string;
  line?: number;
  message: string;
  status: string;
  webUrl?: string;
}

export interface CodeHostingDiagnosticItem {
  ref: string;
  kind: string;
  title: string;
  reason?: string;
  logAvailable?: boolean;
  retryable?: boolean;
  url?: string;
}

export interface CodeHostingDiagnostic {
  status: 'ok' | 'blocked' | 'unknown';
  summary: string;
  blockingItems: CodeHostingDiagnosticItem[];
  webUrl?: string;
}

export interface CodeIssueSummary {
  id: string;
  number: number;
  providerId: CodeHostingProviderKind;
  repoPath: string;
  title: string;
  state: string;
  author?: CodeHostingUser;
  assignees?: CodeHostingUser[];
  labels?: CodeLabel[];
  createdAt?: string;
  updatedAt?: string;
  webUrl?: string;
}

export interface CodeIssueDetail extends CodeIssueSummary {
  description?: string;
  comments?: ChangeRequestThread[];
}

export interface CodeSnippetSummary {
  id: string;
  providerId: CodeHostingProviderKind;
  title: string;
  description?: string;
  visibility?: string;
  author?: CodeHostingUser;
  files: Array<{ path: string; content?: string }>;
  updatedAt?: string;
  webUrl?: string;
}

export interface ChangeRequestListQuery {
  scope?: ChangeRequestScope;
  repoPath?: string;
  state?: ChangeRequestState;
  query?: string;
  sourceBranch?: string;
  targetBranch?: string;
  limit?: number;
  pageToken?: string;
}

export interface ChangeRequestListPage {
  items: ChangeRequestSummary[];
  nextPageToken?: string;
  hasMore: boolean;
}

export interface CreateChangeRequestInput {
  repoPath: string;
  title: string;
  description?: string;
  sourceBranch: string;
  targetBranch?: string;
  draft?: boolean;
  reviewers?: string[];
  workItemIds?: string[];
}

export interface UpdateChangeRequestInput {
  title?: string;
  description?: string;
  targetBranch?: string;
  draft?: boolean;
  addLabels?: string[];
  removeLabels?: string[];
}

export interface CreateChangeRequestCommentInput {
  body: string;
  path?: string;
  line?: number;
  side?: 'old' | 'new';
  threadId?: string;
}

export interface SubmitReviewInput {
  action: 'approve' | 'request_changes' | 'withdraw';
  body?: string;
}

export interface MergeChangeRequestInput {
  method?: string;
  removeSourceBranch?: boolean;
  squash?: boolean;
  commitMessage?: string;
  enqueue?: boolean;
}

export interface BypassReviewInput {
  commitId: string;
  ruleId?: string;
  reason?: string;
}

export interface OperateCheckInput {
  checkRunId: string;
  operationId?: string;
  operationLabel?: string;
  checkName?: string;
}

export interface TriggerPipelineInput {
  repoPath: string;
  branch: string;
  pipeline: string;
  inputs?: Record<string, unknown>;
}

export interface UpdateAnalysisIssueInput {
  repoPath: string;
  issueIds: string[];
  action: 'false_positive' | 'delay_fix' | 'wont_fix' | 'reopen';
  reason?: string;
}

export interface CodeHostingProviderInfo {
  id: CodeHostingProviderKind;
  title: LocalizedText;
  pluginId: string;
  hosts: string[];
  capabilities: CodeHostingCapabilities;
  hints?: CodeHostingHints;
}

export interface CodeHostingState {
  providers: CodeHostingProviderInfo[];
  accounts: CodeHostingAccount[];
}
