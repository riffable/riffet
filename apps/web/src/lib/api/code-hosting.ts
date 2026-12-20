import type {
  BypassReviewInput,
  ChangeRequestCheck,
  ChangeRequestDetail,
  ChangeRequestDiff,
  ChangeRequestFile,
  ChangeRequestListPage,
  ChangeRequestScope,
  ChangeRequestState,
  ChangeRequestThread,
  CodeAnalysisIssue,
  CodeBranch,
  CodeCommitSummary,
  CodeFileContent,
  CodeHostingDiagnostic,
  CodeHostingState,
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
  UpdateChangeRequestInput,
} from '@contracts';
import { json, queryString, request } from './transport';

export const codeHostingApi = {
  projectHostingBinding: (projectId: string, signal?: AbortSignal) =>
    request<{ binding: RemoteRepoBinding | null }>(`/api/projects/${encodeURIComponent(projectId)}/hosting/binding`, { signal }),
  projectHostingOperateCheck: (projectId: string, body: OperateCheckInput & { number: number; confirmed: true }) =>
    request<{ ok: true; message?: string }>(`/api/projects/${encodeURIComponent(projectId)}/hosting/checks/operate`, json('POST', body)),
  codeHostingState: (refresh = false, signal?: AbortSignal) =>
    request<CodeHostingState>(`/api/code-hosting${refresh ? '?refresh=1' : ''}`, { signal }),
  codeHostingChangeRequests: (params: { provider?: string; scope?: ChangeRequestScope; repo?: string; state?: ChangeRequestState; q?: string; limit?: number; pageToken?: string }, signal?: AbortSignal) =>
    request<ChangeRequestListPage>(`/api/code-hosting/change-requests${queryString(params)}`, { signal }),
  codeHostingChangeRequest: (params: { provider?: string; repo: string; selector: string | number }, signal?: AbortSignal) =>
    request<{ changeRequest: ChangeRequestDetail | null }>(`/api/code-hosting/change-request${queryString({ provider: params.provider, repo: params.repo, selector: String(params.selector) })}`, { signal }),
  codeHostingChangeRequestFiles: (params: { provider?: string; repo: string; number: number }, signal?: AbortSignal) =>
    request<{ files: ChangeRequestFile[] }>(`/api/code-hosting/change-request/files${queryString(params)}`, { signal }),
  codeHostingChangeRequestDiff: (params: { provider?: string; repo: string; number: number; path?: string }, signal?: AbortSignal) =>
    request<{ diffs: ChangeRequestDiff[] }>(`/api/code-hosting/change-request/diff${queryString(params)}`, { signal }),
  codeHostingChangeRequestComments: (params: { provider?: string; repo: string; number: number }, signal?: AbortSignal) =>
    request<{ threads: ChangeRequestThread[] }>(`/api/code-hosting/change-request/comments${queryString(params)}`, { signal }),
  codeHostingChangeRequestChecks: (params: { provider?: string; repo: string; number: number }, signal?: AbortSignal) =>
    request<{ checks: ChangeRequestCheck[] }>(`/api/code-hosting/change-request/checks${queryString(params)}`, { signal }),
  codeHostingChangeRequestCheckLog: (params: { provider?: string; repo: string; checkRunId: string; jobRunId?: string; stepName?: string }, signal?: AbortSignal) =>
    request<{ text: string; truncated?: boolean; url?: string }>(`/api/code-hosting/change-request/check-log${queryString(params)}`, { signal }),
  codeHostingChangeRequestDiagnostics: (params: { provider?: string; repo: string; number: number }, signal?: AbortSignal) =>
    request<{ diagnostic: CodeHostingDiagnostic | null }>(`/api/code-hosting/change-request/diagnostics${queryString(params)}`, { signal }),
  codeHostingChangeRequestAnalysis: (params: { provider?: string; repo: string; number: number }, signal?: AbortSignal) =>
    request<{ issues: CodeAnalysisIssue[] }>(`/api/code-hosting/change-request/analysis${queryString(params)}`, { signal }),
  codeHostingCreateChangeRequest: (body: CreateChangeRequestInput & { providerId: string; confirmed: true }) =>
    request<{ changeRequest: ChangeRequestDetail }>('/api/code-hosting/change-requests', json('POST', body)),
  codeHostingUpdateChangeRequest: (body: UpdateChangeRequestInput & { providerId: string; repoPath: string; number: number }) =>
    request<{ changeRequest: ChangeRequestDetail }>('/api/code-hosting/change-request', json('PATCH', body)),
  codeHostingSetFileViewed: (body: { providerId: string; repoPath: string; number: number; path: string; viewed: boolean }) =>
    request<{ ok: true }>('/api/code-hosting/change-request/file-viewed', json('POST', body)),
  codeHostingCommentChangeRequest: (body: CreateChangeRequestCommentInput & { providerId: string; repoPath: string; number: number }) =>
    request<{ ok: true }>('/api/code-hosting/change-request/comments', json('POST', body)),
  codeHostingResolveThread: (body: { providerId: string; repoPath: string; number: number; threadId: string; resolved: boolean; reason?: string }) =>
    request<{ ok: true }>('/api/code-hosting/change-request/threads/resolve', json('POST', body)),
  codeHostingReviewChangeRequest: (body: SubmitReviewInput & { providerId: string; repoPath: string; number: number; confirmed: true }) =>
    request<{ ok: true }>('/api/code-hosting/change-request/review', json('POST', body)),
  codeHostingMergeChangeRequest: (body: MergeChangeRequestInput & { providerId: string; repoPath: string; number: number; confirmed: true }) =>
    request<{ merged: boolean; message?: string }>('/api/code-hosting/change-request/merge', json('POST', body)),
  codeHostingBypassChangeRequest: (body: BypassReviewInput & { providerId: string; repoPath: string; number: number; confirmed: true }) =>
    request<{ ok: true }>('/api/code-hosting/change-request/bypass', json('POST', body)),
  codeHostingOperateCheck: (body: OperateCheckInput & { providerId: string; repoPath: string; number: number; confirmed: true }) =>
    request<{ ok: true; message?: string }>('/api/code-hosting/change-request/checks/operate', json('POST', body)),
  codeHostingRetryDiagnostic: (body: { providerId: string; repoPath: string; number: number; ref: string; confirmed: true }) =>
    request<{ ok: true; message?: string }>('/api/code-hosting/change-request/diagnostics/retry', json('POST', body)),
  codeHostingRepos: (params: { provider?: string; scope?: string; q?: string; limit?: number; pageToken?: string }, signal?: AbortSignal) =>
    request<{ repos: CodeRepoSummary[]; nextPageToken?: string; hasMore: boolean }>(`/api/code-hosting/repos${queryString(params)}`, { signal }),
  codeHostingRepo: (params: { provider?: string; repo: string }, signal?: AbortSignal) =>
    request<{ repo: CodeRepoDetail }>(`/api/code-hosting/repo${queryString(params)}`, { signal }),
  codeHostingRepoTree: (params: { provider?: string; repo: string; path?: string; revision?: string; limit?: number; pageToken?: string }, signal?: AbortSignal) =>
    request<{ entries: CodeTreeEntry[]; nextPageToken?: string; hasMore: boolean }>(`/api/code-hosting/repo/tree${queryString(params)}`, { signal }),
  codeHostingRepoFile: (params: { provider?: string; repo: string; path: string; revision?: string; startLine?: number; endLine?: number }, signal?: AbortSignal) =>
    request<{ file: CodeFileContent }>(`/api/code-hosting/repo/file${queryString(params)}`, { signal }),
  codeHostingRepoBranches: (params: { provider?: string; repo: string; q?: string; limit?: number }, signal?: AbortSignal) =>
    request<{ branches: CodeBranch[] }>(`/api/code-hosting/repo/branches${queryString(params)}`, { signal }),
  codeHostingRepoCommits: (params: { provider?: string; repo: string; revision?: string; path?: string; limit?: number }, signal?: AbortSignal) =>
    request<{ commits: CodeCommitSummary[] }>(`/api/code-hosting/repo/commits${queryString(params)}`, { signal }),
  codeHostingRepoPipelines: (params: { provider?: string; repo: string; branch?: string }, signal?: AbortSignal) =>
    request<{ pipelines: CodePipeline[] }>(`/api/code-hosting/repo/pipelines${queryString(params)}`, { signal }),
  codeHostingRepoPipelineRuns: (params: { provider?: string; repo: string; branch?: string; pipeline?: string; status?: string; limit?: number }, signal?: AbortSignal) =>
    request<{ runs: CodePipelineRun[] }>(`/api/code-hosting/repo/pipeline-runs${queryString(params)}`, { signal }),
  codeHostingTriggerPipeline: (body: TriggerPipelineInput & { providerId: string; confirmed: true }) =>
    request<{ run: CodePipelineRun }>('/api/code-hosting/repo/pipeline-run', json('POST', body)),
  codeHostingSearchCode: (params: { provider?: string; q: string; repoFilter?: string; language?: string; limit?: number }, signal?: AbortSignal) =>
    request<CodeSearchResult>(`/api/code-hosting/search/code${queryString(params)}`, { signal }),
  codeHostingIssues: (params: { provider?: string; repo?: string; state?: string; assignee?: string; q?: string; limit?: number; pageToken?: string }, signal?: AbortSignal) =>
    request<{ issues: CodeIssueSummary[]; nextPageToken?: string; hasMore: boolean }>(`/api/code-hosting/issues${queryString(params)}`, { signal }),
  codeHostingIssue: (params: { provider?: string; repo: string; number: number }, signal?: AbortSignal) =>
    request<{ issue: CodeIssueDetail }>(`/api/code-hosting/issue${queryString(params)}`, { signal }),
  codeHostingCreateIssue: (body: { providerId: string; repoPath: string; title: string; description?: string; labels?: string[] }) =>
    request<{ issue: CodeIssueDetail }>('/api/code-hosting/issues', json('POST', body)),
  codeHostingCommentIssue: (body: { providerId: string; repoPath: string; number: number; body: string }) =>
    request<{ ok: true }>('/api/code-hosting/issue/comments', json('POST', body)),
  codeHostingSnippets: (params: { provider?: string; q?: string; limit?: number }, signal?: AbortSignal) =>
    request<{ snippets: CodeSnippetSummary[] }>(`/api/code-hosting/snippets${queryString(params)}`, { signal }),
  codeHostingSnippet: (params: { provider?: string; id: string }, signal?: AbortSignal) =>
    request<{ snippet: CodeSnippetSummary }>(`/api/code-hosting/snippet${queryString(params)}`, { signal }),
};
