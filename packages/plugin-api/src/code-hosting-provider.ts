// Code-hosting providers (`contributes.codeHostingProviders`): what a plugin implementing Codebase / BITS Code,
// GitHub, GitLab or Gerrit exports.
//
// The core owns remote-URL matching, the unified `/code` workbench UI, project `PublishSection` integration,
// the `code_*` Agent tools and inbox approvals for high-risk writes (merge, approve, bypass, pipeline trigger, etc.).
// A provider only translates its platform CLI/API into the shared code-hosting types and never touches sessions or approvals.

import type {
  BypassReviewInput,
  ChangeRequestCheck,
  ChangeRequestDetail,
  ChangeRequestDiff,
  ChangeRequestFile,
  ChangeRequestListPage,
  ChangeRequestListQuery,
  ChangeRequestThread,
  CodeAnalysisIssue,
  CodeBranch,
  CodeCommitSummary,
  CodeFileContent,
  CodeHostingAccount,
  CodeHostingCapabilities,
  CodeHostingDiagnostic,
  CodeHostingHints,
  CodeIssueDetail,
  CodeIssueSummary,
  CodePipeline,
  CodePipelineRun,
  CodeRepoDetail,
  CodeRepoSummary,
  CodeSearchResult,
  CodeSnippetSummary,
  CodeTreeEntry,
  CreateChangeRequestCommentInput,
  CreateChangeRequestInput,
  MergeChangeRequestInput,
  OperateCheckInput,
  RemoteRepoBinding,
  SubmitReviewInput,
  TriggerPipelineInput,
  UpdateAnalysisIssueInput,
  UpdateChangeRequestInput,
} from '@riffet/contracts';

export interface CodeHostingContext {
  /** Aborts when the caller cancels, times out, or the plugin is deactivated. */
  readonly signal: AbortSignal;
  /** Client BCP-47 locale tag when known (e.g. `zh-Hans`, `en`). */
  readonly locale?: string;
}

/** One code-hosting platform, keyed in `Contributions.codeHostingProviders` by the id declared in `contributes.codeHostingProviders`. */
export interface CodeHostingProvider {
  readonly capabilities: CodeHostingCapabilities;
  readonly hosts: readonly string[];
  readonly hints?: CodeHostingHints;

  /** Accounts currently visible to this provider (e.g. the logged-in Codebase / GitHub user). */
  accounts(context: CodeHostingContext): Promise<CodeHostingAccount[]>;

  /**
   * Matches a git remote URL (SSH or HTTPS) and returns the normalized repository binding when handled by this provider.
   * Must be pure and fast (no network calls).
   */
  matchRemote(remoteUrl: string): Pick<RemoteRepoBinding, 'host' | 'repoPath' | 'webUrl'> | null;

  // ── Change Requests (MR / PR) read ──────────────────────────────────────────

  listChangeRequests(query: ChangeRequestListQuery, context: CodeHostingContext): Promise<ChangeRequestListPage>;
  getChangeRequest(repoPath: string, selector: string | number, context: CodeHostingContext): Promise<ChangeRequestDetail | null>;
  getChangeRequestFiles(repoPath: string, number: number, context: CodeHostingContext): Promise<ChangeRequestFile[]>;
  getChangeRequestDiff(repoPath: string, number: number, options: { path?: string }, context: CodeHostingContext): Promise<ChangeRequestDiff[]>;
  listComments(repoPath: string, number: number, context: CodeHostingContext): Promise<ChangeRequestThread[]>;
  listChecks(repoPath: string, number: number, context: CodeHostingContext): Promise<ChangeRequestCheck[]>;
  getCheckLog?(repoPath: string, options: { checkRunId: string; jobRunId?: string; stepName?: string }, context: CodeHostingContext): Promise<{ text: string; truncated?: boolean; url?: string }>;

  // ── Repositories & Code browse/search ───────────────────────────────────────

  listRepos?(query: { query?: string; scope?: 'contributed' | 'managed' | 'starred' | 'all'; limit?: number; pageToken?: string }, context: CodeHostingContext): Promise<{ repos: CodeRepoSummary[]; nextPageToken?: string; hasMore: boolean }>;
  getRepo?(repoPath: string, context: CodeHostingContext): Promise<CodeRepoDetail>;
  listDirectory?(repoPath: string, options: { path?: string; revision?: string; pageToken?: string; limit?: number }, context: CodeHostingContext): Promise<{ entries: CodeTreeEntry[]; nextPageToken?: string; hasMore: boolean }>;
  getFile?(repoPath: string, path: string, options: { revision?: string; startLine?: number; endLine?: number }, context: CodeHostingContext): Promise<CodeFileContent>;
  listBranches?(repoPath: string, options: { query?: string; limit?: number }, context: CodeHostingContext): Promise<CodeBranch[]>;
  listCommits?(repoPath: string, options: { revision?: string; path?: string; limit?: number }, context: CodeHostingContext): Promise<CodeCommitSummary[]>;
  searchCode?(query: { query: string; repoFilter?: string; language?: string; limit?: number }, context: CodeHostingContext): Promise<CodeSearchResult>;

  // ── Issues, Snippets, Pipelines, Analysis & Diagnostics ─────────────────────

  listIssues?(query: { repoPath?: string; state?: string; assignee?: string; query?: string; limit?: number; pageToken?: string }, context: CodeHostingContext): Promise<{ issues: CodeIssueSummary[]; nextPageToken?: string; hasMore: boolean }>;
  getIssue?(repoPath: string, number: number, context: CodeHostingContext): Promise<CodeIssueDetail>;
  createIssue?(repoPath: string, input: { title: string; description?: string; labels?: string[] }, context: CodeHostingContext): Promise<CodeIssueDetail>;
  commentIssue?(repoPath: string, number: number, body: string, context: CodeHostingContext): Promise<void>;

  listSnippets?(query: { query?: string; limit?: number }, context: CodeHostingContext): Promise<{ snippets: CodeSnippetSummary[] }>;
  getSnippet?(id: string, context: CodeHostingContext): Promise<CodeSnippetSummary>;

  listPipelines?(repoPath: string, options: { branch?: string }, context: CodeHostingContext): Promise<CodePipeline[]>;
  listPipelineRuns?(repoPath: string, options: { branch?: string; pipeline?: string; status?: string; limit?: number }, context: CodeHostingContext): Promise<CodePipelineRun[]>;
  listAnalysisIssues?(repoPath: string, options: { mrNumber?: number; severities?: string[]; limit?: number }, context: CodeHostingContext): Promise<CodeAnalysisIssue[]>;
  getDiagnostics?(repoPath: string, number: number, context: CodeHostingContext): Promise<CodeHostingDiagnostic | null>;

  // ── Reversible / low-risk writes ────────────────────────────────────────────

  markFileViewed?(repoPath: string, number: number, path: string, viewed: boolean, context: CodeHostingContext): Promise<void>;
  createComment?(repoPath: string, number: number, input: CreateChangeRequestCommentInput, context: CodeHostingContext): Promise<void>;
  resolveThread?(repoPath: string, number: number, threadId: string, resolved: boolean, options: { reason?: string }, context: CodeHostingContext): Promise<void>;
  updateChangeRequest?(repoPath: string, number: number, input: UpdateChangeRequestInput, context: CodeHostingContext): Promise<ChangeRequestDetail>;

  // ── High-risk writes (invoked by core only after explicit confirm / inbox approval) ──

  createChangeRequest?(input: CreateChangeRequestInput, context: CodeHostingContext): Promise<ChangeRequestDetail>;
  submitReview?(repoPath: string, number: number, input: SubmitReviewInput, context: CodeHostingContext): Promise<void>;
  mergeChangeRequest?(repoPath: string, number: number, input: MergeChangeRequestInput, context: CodeHostingContext): Promise<{ merged: boolean; message?: string }>;
  bypassReview?(repoPath: string, number: number, input: BypassReviewInput, context: CodeHostingContext): Promise<void>;
  operateCheck?(repoPath: string, number: number, input: OperateCheckInput, context: CodeHostingContext): Promise<{ message?: string }>;
  triggerPipeline?(input: TriggerPipelineInput, context: CodeHostingContext): Promise<CodePipelineRun>;
  updateAnalysisIssues?(input: UpdateAnalysisIssueInput, context: CodeHostingContext): Promise<void>;
  retryDiagnosticItem?(repoPath: string, number: number, ref: string, context: CodeHostingContext): Promise<{ message?: string }>;
}
