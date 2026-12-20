import type { FastifyInstance } from 'fastify';
import type {
  BypassReviewInput,
  ChangeRequestScope,
  ChangeRequestState,
  CreateChangeRequestCommentInput,
  CreateChangeRequestInput,
  MergeChangeRequestInput,
  OperateCheckInput,
  SubmitReviewInput,
  TriggerPipelineInput,
  UpdateChangeRequestInput,
} from '../../../../packages/contracts/src/index.js';
import { AppError, requireString } from '../errors.js';
import type { ProjectRef } from '../workspace/scope.js';
import type { CodeHostingService } from './service.js';

const REVIEW_ACTIONS = ['approve', 'request_changes', 'withdraw'] as const;
const COMMENT_SIDES = ['old', 'new'] as const;

function jsonBody<T>(value: unknown): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('INVALID_INPUT', 'A JSON object is required', 400);
  }
  return value as T;
}

function headerLocale(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.split(',')[0]?.trim() : undefined;
}

function optInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined;
}

function reqInt(value: unknown, field: string): number {
  const num = typeof value === 'number' ? value
    : typeof value === 'string' && /^\d+$/.test(value) ? Number(value)
    : Number.NaN;
  if (!Number.isInteger(num) || num <= 0) throw new AppError('INVALID_INPUT', `${field} must be a positive integer`, 400);
  return num;
}

function optIntBody(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  return reqInt(value, field);
}

function optStr(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) {
    throw new AppError('INVALID_INPUT', `${field} must be a string (max ${max} characters)`, 400);
  }
  return value;
}

function optNonEmptyStr(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value, field, max);
}

function optBool(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new AppError('INVALID_INPUT', `${field} must be a boolean`, 400);
  return value;
}

function reqBool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new AppError('INVALID_INPUT', `${field} must be a boolean`, 400);
  return value;
}

function optConfirmed(value: unknown): boolean {
  return optBool(value, 'confirmed') === true;
}

function reqEnum<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new AppError('INVALID_INPUT', `${field} must be one of: ${allowed.join(', ')}`, 400);
  }
  return value as T;
}

function optEnum<T extends string>(value: unknown, field: string, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  return reqEnum(value, field, allowed);
}

function optStringArray(value: unknown, field: string, maxItems = 50, maxLen = 200): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new AppError('INVALID_INPUT', `${field} must be an array of at most ${maxItems} strings`, 400);
  }
  return value.map((item, idx) => requireString(item, `${field}[${idx}]`, maxLen));
}

function optPlainObject(value: unknown, field: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('INVALID_INPUT', `${field} must be a JSON object`, 400);
  }
  return value as Record<string, unknown>;
}

function resolveProviderId(body: { providerId?: unknown; provider?: unknown }): string | undefined {
  const raw = body.providerId ?? body.provider;
  if (raw === undefined || raw === null) return undefined;
  return requireString(raw, 'providerId', 200);
}

function resolveRepoPath(body: { repoPath?: unknown; repo?: unknown }): string {
  return requireString(body.repoPath ?? body.repo, 'repoPath', 512);
}

/** REST routes for the unified Code Hosting workbench and project binding endpoints. */
export function registerCodeHostingRoutes(
  app: FastifyInstance,
  deps: { codeHosting: CodeHostingService; getProject: (id: string) => ProjectRef },
): void {
  const { codeHosting, getProject } = deps;

  app.get<{ Querystring: { refresh?: string } }>('/api/code-hosting', async request => (
    codeHosting.state({
      locale: headerLocale(request.headers['accept-language']),
      refresh: request.query.refresh === '1' || request.query.refresh === 'true',
    })
  ));

  app.get<{ Params: { id: string } }>('/api/projects/:id/hosting/binding', async request => {
    const { binding } = await codeHosting.resolveProjectBinding(getProject(request.params.id));
    return { binding };
  });

  app.post<{ Params: { id: string } }>('/api/projects/:id/hosting/checks/operate', async request => {
    const body = jsonBody<{ number?: unknown; checkRunId?: unknown; operationId?: unknown; operationLabel?: unknown; checkName?: unknown; confirmed?: unknown }>(request.body);
    const { binding } = await codeHosting.resolveProjectBinding(getProject(request.params.id));
    if (!binding) throw new AppError('CODE_HOSTING_REMOTE_UNMATCHED', 'No code-hosting provider matches this repository remote URL', 422);
    const operationId = optNonEmptyStr(body.operationId, 'operationId', 200);
    const operationLabel = optNonEmptyStr(body.operationLabel, 'operationLabel', 200);
    const checkName = optNonEmptyStr(body.checkName, 'checkName', 300);
    const result = await codeHosting.operateCheckConfirmed(
      binding.providerId,
      binding.repoPath,
      reqInt(body.number, 'number'),
      {
        checkRunId: requireString(body.checkRunId, 'checkRunId', 512),
        ...(operationId !== undefined ? { operationId } : {}),
        ...(operationLabel !== undefined ? { operationLabel } : {}),
        ...(checkName !== undefined ? { checkName } : {}),
      },
      optConfirmed(body.confirmed),
      headerLocale(request.headers['accept-language']),
    );
    return { ok: true, ...(result.message ? { message: result.message } : {}) };
  });

  app.get<{
    Querystring: { provider?: string; scope?: string; repo?: string; state?: string; q?: string; limit?: string; pageToken?: string };
  }>('/api/code-hosting/change-requests', async request => {
    const q = request.query;
    return codeHosting.listChangeRequests(q.provider || undefined, {
      ...(q.scope ? { scope: q.scope as ChangeRequestScope } : {}),
      ...(q.repo ? { repoPath: q.repo } : {}),
      ...(q.state ? { state: q.state as ChangeRequestState } : {}),
      ...(q.q ? { query: q.q } : {}),
      ...(optInt(q.limit) !== undefined ? { limit: optInt(q.limit) } : {}),
      ...(q.pageToken ? { pageToken: q.pageToken } : {}),
    }, headerLocale(request.headers['accept-language']));
  });

  app.get<{ Querystring: { provider?: string; repo?: string; selector?: string } }>('/api/code-hosting/change-request', async request => {
    const q = request.query;
    const selector = requireString(q.selector, 'selector', 300);
    const changeRequest = await codeHosting.getChangeRequest(q.provider || undefined, q.repo ?? '', selector, headerLocale(request.headers['accept-language']));
    return { changeRequest };
  });

  app.get<{ Querystring: { provider?: string; repo?: string; number?: string } }>('/api/code-hosting/change-request/files', async request => {
    const q = request.query;
    const files = await codeHosting.getChangeRequestFiles(q.provider || undefined, requireString(q.repo, 'repo', 512), reqInt(q.number, 'number'), headerLocale(request.headers['accept-language']));
    return { files };
  });

  app.get<{ Querystring: { provider?: string; repo?: string; number?: string; path?: string } }>('/api/code-hosting/change-request/diff', async request => {
    const q = request.query;
    const diffs = await codeHosting.getChangeRequestDiff(q.provider || undefined, requireString(q.repo, 'repo', 512), reqInt(q.number, 'number'), { ...(q.path ? { path: q.path } : {}) }, headerLocale(request.headers['accept-language']));
    return { diffs };
  });

  app.get<{ Querystring: { provider?: string; repo?: string; number?: string } }>('/api/code-hosting/change-request/comments', async request => {
    const q = request.query;
    const threads = await codeHosting.listComments(q.provider || undefined, requireString(q.repo, 'repo', 512), reqInt(q.number, 'number'), headerLocale(request.headers['accept-language']));
    return { threads };
  });

  app.get<{ Querystring: { provider?: string; repo?: string; number?: string } }>('/api/code-hosting/change-request/checks', async request => {
    const q = request.query;
    const checks = await codeHosting.listChecks(q.provider || undefined, requireString(q.repo, 'repo', 512), reqInt(q.number, 'number'), headerLocale(request.headers['accept-language']));
    return { checks };
  });

  app.get<{ Querystring: { provider?: string; repo?: string; checkRunId?: string; jobRunId?: string; stepName?: string } }>('/api/code-hosting/change-request/check-log', async request => {
    const q = request.query;
    return codeHosting.getCheckLog(q.provider || undefined, requireString(q.repo, 'repo', 512), {
      checkRunId: requireString(q.checkRunId, 'checkRunId', 512),
      ...(q.jobRunId ? { jobRunId: q.jobRunId } : {}),
      ...(q.stepName ? { stepName: q.stepName } : {}),
    }, headerLocale(request.headers['accept-language']));
  });

  app.get<{ Querystring: { provider?: string; repo?: string; number?: string } }>('/api/code-hosting/change-request/diagnostics', async request => {
    const q = request.query;
    const diagnostic = await codeHosting.getDiagnostics(q.provider || undefined, requireString(q.repo, 'repo', 512), reqInt(q.number, 'number'), headerLocale(request.headers['accept-language']));
    return { diagnostic };
  });

  app.get<{ Querystring: { provider?: string; repo?: string; number?: string } }>('/api/code-hosting/change-request/analysis', async request => {
    const q = request.query;
    const issues = await codeHosting.listAnalysisIssues(q.provider || undefined, requireString(q.repo, 'repo', 512), { ...(q.number ? { mrNumber: reqInt(q.number, 'number') } : {}) }, headerLocale(request.headers['accept-language']));
    return { issues };
  });

  app.post('/api/code-hosting/change-requests', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    const description = optStr(body.description, 'description', 60_000);
    const targetBranch = optNonEmptyStr(body.targetBranch, 'targetBranch', 300);
    const draft = optBool(body.draft, 'draft');
    const reviewers = optStringArray(body.reviewers, 'reviewers', 50, 200);
    const workItemIds = optStringArray(body.workItemIds, 'workItemIds', 50, 200);
    const input: CreateChangeRequestInput = {
      repoPath: resolveRepoPath(body),
      title: requireString(body.title, 'title', 300),
      sourceBranch: requireString(body.sourceBranch, 'sourceBranch', 300),
      ...(description !== undefined ? { description } : {}),
      ...(targetBranch !== undefined ? { targetBranch } : {}),
      ...(draft !== undefined ? { draft } : {}),
      ...(reviewers !== undefined ? { reviewers } : {}),
      ...(workItemIds !== undefined ? { workItemIds } : {}),
    };
    const changeRequest = await codeHosting.createChangeRequestConfirmed(
      resolveProviderId(body),
      input,
      optConfirmed(body.confirmed),
      headerLocale(request.headers['accept-language']),
    );
    return { changeRequest };
  });

  app.patch('/api/code-hosting/change-request', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    const title = optNonEmptyStr(body.title, 'title', 300);
    const description = optStr(body.description, 'description', 60_000);
    const targetBranch = optNonEmptyStr(body.targetBranch, 'targetBranch', 300);
    const draft = optBool(body.draft, 'draft');
    const addLabels = optStringArray(body.addLabels, 'addLabels', 50, 200);
    const removeLabels = optStringArray(body.removeLabels, 'removeLabels', 50, 200);
    const input: UpdateChangeRequestInput = {
      ...(title !== undefined ? { title } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(targetBranch !== undefined ? { targetBranch } : {}),
      ...(draft !== undefined ? { draft } : {}),
      ...(addLabels !== undefined ? { addLabels } : {}),
      ...(removeLabels !== undefined ? { removeLabels } : {}),
    };
    const changeRequest = await codeHosting.updateChangeRequest(
      resolveProviderId(body),
      resolveRepoPath(body),
      reqInt(body.number, 'number'),
      input,
      headerLocale(request.headers['accept-language']),
    );
    return { changeRequest };
  });

  app.post('/api/code-hosting/change-request/file-viewed', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    await codeHosting.markFileViewed(
      resolveProviderId(body),
      resolveRepoPath(body),
      reqInt(body.number, 'number'),
      requireString(body.path, 'path', 4096),
      reqBool(body.viewed, 'viewed'),
      headerLocale(request.headers['accept-language']),
    );
    return { ok: true };
  });

  app.post('/api/code-hosting/change-request/comments', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    const pathValue = optNonEmptyStr(body.path, 'path', 4096);
    const line = optIntBody(body.line, 'line');
    const side = optEnum(body.side, 'side', COMMENT_SIDES);
    const threadId = optNonEmptyStr(body.threadId, 'threadId', 512);
    const input: CreateChangeRequestCommentInput = {
      body: requireString(body.body, 'body', 60_000),
      ...(pathValue !== undefined ? { path: pathValue } : {}),
      ...(line !== undefined ? { line } : {}),
      ...(side !== undefined ? { side } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
    };
    await codeHosting.createComment(
      resolveProviderId(body),
      resolveRepoPath(body),
      reqInt(body.number, 'number'),
      input,
      headerLocale(request.headers['accept-language']),
    );
    return { ok: true };
  });

  app.post('/api/code-hosting/change-request/threads/resolve', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    const resolved = body.resolved === undefined ? true : reqBool(body.resolved, 'resolved');
    const reason = optStr(body.reason, 'reason', 2000);
    await codeHosting.resolveThread(
      resolveProviderId(body),
      resolveRepoPath(body),
      reqInt(body.number, 'number'),
      requireString(body.threadId, 'threadId', 512),
      resolved,
      { ...(reason !== undefined ? { reason } : {}) },
      headerLocale(request.headers['accept-language']),
    );
    return { ok: true };
  });

  app.post('/api/code-hosting/change-request/review', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    const reviewBody = optStr(body.body, 'body', 60_000);
    const input: SubmitReviewInput = {
      action: reqEnum(body.action, 'action', REVIEW_ACTIONS),
      ...(reviewBody !== undefined ? { body: reviewBody } : {}),
    };
    await codeHosting.submitReviewConfirmed(
      resolveProviderId(body),
      resolveRepoPath(body),
      reqInt(body.number, 'number'),
      input,
      optConfirmed(body.confirmed),
      headerLocale(request.headers['accept-language']),
    );
    return { ok: true };
  });

  app.post('/api/code-hosting/change-request/merge', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    const method = optNonEmptyStr(body.method, 'method', 64);
    const removeSourceBranch = optBool(body.removeSourceBranch, 'removeSourceBranch');
    const squash = optBool(body.squash, 'squash');
    const commitMessage = optStr(body.commitMessage, 'commitMessage', 20_000);
    const enqueue = optBool(body.enqueue, 'enqueue');
    const input: MergeChangeRequestInput = {
      ...(method !== undefined ? { method } : {}),
      ...(removeSourceBranch !== undefined ? { removeSourceBranch } : {}),
      ...(squash !== undefined ? { squash } : {}),
      ...(commitMessage !== undefined ? { commitMessage } : {}),
      ...(enqueue !== undefined ? { enqueue } : {}),
    };
    return codeHosting.mergeChangeRequestConfirmed(
      resolveProviderId(body),
      resolveRepoPath(body),
      reqInt(body.number, 'number'),
      input,
      optConfirmed(body.confirmed),
      headerLocale(request.headers['accept-language']),
    );
  });

  app.post('/api/code-hosting/change-request/bypass', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    const ruleId = optNonEmptyStr(body.ruleId, 'ruleId', 200);
    const reason = optStr(body.reason, 'reason', 2000);
    const input: BypassReviewInput = {
      commitId: requireString(body.commitId, 'commitId', 200),
      ...(ruleId !== undefined ? { ruleId } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
    await codeHosting.bypassReviewConfirmed(
      resolveProviderId(body),
      resolveRepoPath(body),
      reqInt(body.number, 'number'),
      input,
      optConfirmed(body.confirmed),
      headerLocale(request.headers['accept-language']),
    );
    return { ok: true };
  });

  app.post('/api/code-hosting/change-request/checks/operate', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    const operationId = optNonEmptyStr(body.operationId, 'operationId', 200);
    const operationLabel = optNonEmptyStr(body.operationLabel, 'operationLabel', 200);
    const checkName = optNonEmptyStr(body.checkName, 'checkName', 300);
    const input: OperateCheckInput = {
      checkRunId: requireString(body.checkRunId, 'checkRunId', 512),
      ...(operationId !== undefined ? { operationId } : {}),
      ...(operationLabel !== undefined ? { operationLabel } : {}),
      ...(checkName !== undefined ? { checkName } : {}),
    };
    const result = await codeHosting.operateCheckConfirmed(
      resolveProviderId(body),
      resolveRepoPath(body),
      reqInt(body.number, 'number'),
      input,
      optConfirmed(body.confirmed),
      headerLocale(request.headers['accept-language']),
    );
    return { ok: true, ...(result.message ? { message: result.message } : {}) };
  });

  app.post('/api/code-hosting/change-request/diagnostics/retry', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    const result = await codeHosting.retryDiagnosticItemConfirmed(
      resolveProviderId(body),
      resolveRepoPath(body),
      reqInt(body.number, 'number'),
      requireString(body.ref, 'ref', 512),
      optConfirmed(body.confirmed),
      headerLocale(request.headers['accept-language']),
    );
    return { ok: true, ...(result.message ? { message: result.message } : {}) };
  });

  app.get<{ Querystring: { provider?: string; scope?: string; q?: string; limit?: string; pageToken?: string } }>('/api/code-hosting/repos', async request => {
    const q = request.query;
    return codeHosting.listRepos(q.provider || undefined, {
      ...(q.scope ? { scope: q.scope as 'contributed' | 'managed' | 'starred' | 'all' } : {}),
      ...(q.q ? { query: q.q } : {}),
      ...(optInt(q.limit) !== undefined ? { limit: optInt(q.limit) } : {}),
      ...(q.pageToken ? { pageToken: q.pageToken } : {}),
    }, headerLocale(request.headers['accept-language']));
  });

  app.get<{ Querystring: { provider?: string; repo?: string } }>('/api/code-hosting/repo', async request => {
    const q = request.query;
    return { repo: await codeHosting.getRepo(q.provider || undefined, requireString(q.repo, 'repo', 512), headerLocale(request.headers['accept-language'])) };
  });

  app.get<{ Querystring: { provider?: string; repo?: string; path?: string; revision?: string; limit?: string; pageToken?: string } }>('/api/code-hosting/repo/tree', async request => {
    const q = request.query;
    return codeHosting.listDirectory(q.provider || undefined, requireString(q.repo, 'repo', 512), {
      ...(q.path ? { path: q.path } : {}),
      ...(q.revision ? { revision: q.revision } : {}),
      ...(optInt(q.limit) !== undefined ? { limit: optInt(q.limit) } : {}),
      ...(q.pageToken ? { pageToken: q.pageToken } : {}),
    }, headerLocale(request.headers['accept-language']));
  });

  app.get<{ Querystring: { provider?: string; repo?: string; path?: string; revision?: string; startLine?: string; endLine?: string } }>('/api/code-hosting/repo/file', async request => {
    const q = request.query;
    const file = await codeHosting.getFile(q.provider || undefined, requireString(q.repo, 'repo', 512), requireString(q.path, 'path', 4096), {
      ...(q.revision ? { revision: q.revision } : {}),
      ...(optInt(q.startLine) !== undefined ? { startLine: optInt(q.startLine) } : {}),
      ...(optInt(q.endLine) !== undefined ? { endLine: optInt(q.endLine) } : {}),
    }, headerLocale(request.headers['accept-language']));
    return { file };
  });

  app.get<{ Querystring: { provider?: string; repo?: string; q?: string; limit?: string } }>('/api/code-hosting/repo/branches', async request => {
    const q = request.query;
    const branches = await codeHosting.listBranches(q.provider || undefined, requireString(q.repo, 'repo', 512), {
      ...(q.q ? { query: q.q } : {}),
      ...(optInt(q.limit) !== undefined ? { limit: optInt(q.limit) } : {}),
    }, headerLocale(request.headers['accept-language']));
    return { branches };
  });

  app.get<{ Querystring: { provider?: string; repo?: string; revision?: string; path?: string; limit?: string } }>('/api/code-hosting/repo/commits', async request => {
    const q = request.query;
    const commits = await codeHosting.listCommits(q.provider || undefined, requireString(q.repo, 'repo', 512), {
      ...(q.revision ? { revision: q.revision } : {}),
      ...(q.path ? { path: q.path } : {}),
      ...(optInt(q.limit) !== undefined ? { limit: optInt(q.limit) } : {}),
    }, headerLocale(request.headers['accept-language']));
    return { commits };
  });

  app.get<{ Querystring: { provider?: string; repo?: string; branch?: string } }>('/api/code-hosting/repo/pipelines', async request => {
    const q = request.query;
    const pipelines = await codeHosting.listPipelines(q.provider || undefined, requireString(q.repo, 'repo', 512), { ...(q.branch ? { branch: q.branch } : {}) }, headerLocale(request.headers['accept-language']));
    return { pipelines };
  });

  app.get<{ Querystring: { provider?: string; repo?: string; branch?: string; pipeline?: string; status?: string; limit?: string } }>('/api/code-hosting/repo/pipeline-runs', async request => {
    const q = request.query;
    const runs = await codeHosting.listPipelineRuns(q.provider || undefined, requireString(q.repo, 'repo', 512), {
      ...(q.branch ? { branch: q.branch } : {}),
      ...(q.pipeline ? { pipeline: q.pipeline } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(optInt(q.limit) !== undefined ? { limit: optInt(q.limit) } : {}),
    }, headerLocale(request.headers['accept-language']));
    return { runs };
  });

  app.post('/api/code-hosting/repo/pipeline-run', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    const inputs = optPlainObject(body.inputs, 'inputs');
    const input: TriggerPipelineInput = {
      repoPath: resolveRepoPath(body),
      branch: requireString(body.branch, 'branch', 300),
      pipeline: requireString(body.pipeline, 'pipeline', 300),
      ...(inputs !== undefined ? { inputs } : {}),
    };
    const run = await codeHosting.triggerPipelineConfirmed(
      resolveProviderId(body),
      input,
      optConfirmed(body.confirmed),
      headerLocale(request.headers['accept-language']),
    );
    return { run };
  });

  app.get<{ Querystring: { provider?: string; q?: string; repoFilter?: string; language?: string; limit?: string } }>('/api/code-hosting/search/code', async request => {
    const q = request.query;
    return codeHosting.searchCode(q.provider || undefined, {
      query: requireString(q.q, 'q', 500),
      ...(q.repoFilter ? { repoFilter: q.repoFilter } : {}),
      ...(q.language ? { language: q.language } : {}),
      ...(optInt(q.limit) !== undefined ? { limit: optInt(q.limit) } : {}),
    }, headerLocale(request.headers['accept-language']));
  });

  app.get<{ Querystring: { provider?: string; repo?: string; state?: string; assignee?: string; q?: string; limit?: string; pageToken?: string } }>('/api/code-hosting/issues', async request => {
    const q = request.query;
    return codeHosting.listIssues(q.provider || undefined, {
      ...(q.repo ? { repoPath: q.repo } : {}),
      ...(q.state ? { state: q.state } : {}),
      ...(q.assignee ? { assignee: q.assignee } : {}),
      ...(q.q ? { query: q.q } : {}),
      ...(optInt(q.limit) !== undefined ? { limit: optInt(q.limit) } : {}),
      ...(q.pageToken ? { pageToken: q.pageToken } : {}),
    }, headerLocale(request.headers['accept-language']));
  });

  app.get<{ Querystring: { provider?: string; repo?: string; number?: string } }>('/api/code-hosting/issue', async request => {
    const q = request.query;
    const issue = await codeHosting.getIssue(q.provider || undefined, requireString(q.repo, 'repo', 512), reqInt(q.number, 'number'), headerLocale(request.headers['accept-language']));
    return { issue };
  });

  app.post('/api/code-hosting/issues', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    const description = optStr(body.description, 'description', 60_000);
    const labels = optStringArray(body.labels, 'labels', 50, 200);
    const issue = await codeHosting.createIssue(
      resolveProviderId(body),
      resolveRepoPath(body),
      {
        title: requireString(body.title, 'title', 300),
        ...(description !== undefined ? { description } : {}),
        ...(labels !== undefined ? { labels } : {}),
      },
      headerLocale(request.headers['accept-language']),
    );
    return { issue };
  });

  app.post('/api/code-hosting/issue/comments', async request => {
    const body = jsonBody<Record<string, unknown>>(request.body);
    await codeHosting.commentIssue(
      resolveProviderId(body),
      resolveRepoPath(body),
      reqInt(body.number, 'number'),
      requireString(body.body, 'body', 60_000),
      headerLocale(request.headers['accept-language']),
    );
    return { ok: true };
  });

  app.get<{ Querystring: { provider?: string; q?: string; limit?: string } }>('/api/code-hosting/snippets', async request => {
    const q = request.query;
    return codeHosting.listSnippets(q.provider || undefined, {
      ...(q.q ? { query: q.q } : {}),
      ...(optInt(q.limit) !== undefined ? { limit: optInt(q.limit) } : {}),
    }, headerLocale(request.headers['accept-language']));
  });

  app.get<{ Querystring: { provider?: string; id?: string } }>('/api/code-hosting/snippet', async request => {
    const q = request.query;
    const snippet = await codeHosting.getSnippet(q.provider || undefined, requireString(q.id, 'id', 256), headerLocale(request.headers['accept-language']));
    return { snippet };
  });
}
