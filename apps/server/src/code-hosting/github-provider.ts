import {
  CODE_HOSTING_BUDGET,
  type ChangeRequestCheck,
  type ChangeRequestComment,
  type ChangeRequestDetail,
  type ChangeRequestDiff,
  type ChangeRequestFile,
  type ChangeRequestGate,
  type ChangeRequestListPage,
  type ChangeRequestListQuery,
  type ChangeRequestReviewDecision,
  type ChangeRequestState,
  type ChangeRequestSummary,
  type ChangeRequestThread,
  type CheckState,
  type CodeHostingAccount,
  type CodeHostingCapabilities,
  type CodeHostingHints,
  type CreateChangeRequestInput,
  type LocalizedText,
  type MergeChangeRequestInput,
  type RemoteRepoBinding,
  type SubmitReviewInput,
} from '../../../../packages/contracts/src/index.js';
import type { CodeHostingContext, CodeHostingProvider } from '../../../../packages/plugin-api/src/index.js';
import { AppError } from '../errors.js';
import { runProcess, type ProcessResult } from '../git/exec.js';
import { NON_INTERACTIVE_ENV, PR_FIELDS } from '../git/shared.js';

export const GITHUB_PROVIDER_ID = 'riffet.github/github';
export const GITHUB_PROVIDER_TITLE: LocalizedText = { 'zh-Hans': 'GitHub', en: 'GitHub' };
const GITHUB_HOSTS = ['github.com'] as const;
const GITHUB_CAPABILITIES: CodeHostingCapabilities = {
  changeRequests: true,
  createChangeRequest: true,
  reviewActions: true,
  mergeActions: true,
  checks: true,
  inlineComments: true,
};
const GITHUB_HINTS: CodeHostingHints = {
  cliName: 'gh',
  loginCommand: 'gh auth login',
  setup: {
    'zh-Hans': '运行 gh auth login 登录 GitHub CLI。',
    en: 'Run gh auth login to sign in to the GitHub CLI.',
  },
  fixChecksHint: 'Use `gh pr checks` and `gh run view --log-failed` to inspect failing checks.',
};

const PR_DETAIL_FIELDS = `${PR_FIELDS},body,author,createdAt,updatedAt,mergedAt,labels,reviews,reviewRequests,files,comments`;
const PR_LIST_FIELDS = 'number,url,title,state,isDraft,headRefName,baseRefName,author,labels,createdAt,updatedAt,mergedAt,reviewDecision,statusCheckRollup';
// perf-rules: allow bounded stdout ceiling for `gh` JSON/diff output, matching git/shared.ts MB cap
const GH_MAX_BYTES = 8 * 1024 * 1024;

function checkState(item: Record<string, unknown>): CheckState {
  const value = String(item.conclusion || item.state || '').toUpperCase();
  if (item.status && String(item.status).toUpperCase() !== 'COMPLETED') return 'pending';
  if (value === 'SUCCESS' || value === 'PASS') return 'success';
  if (['FAILURE', 'FAIL', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(value)) return 'failure';
  if (value === 'NEUTRAL') return 'neutral';
  if (value === 'SKIPPED' || value === 'STALE' || value === 'SKIPPING') return 'skipped';
  return 'pending';
}

function summarizeChecks(items: ChangeRequestCheck[]): {
  checksState: CheckState | 'none';
  checksPassed: number;
  checksFailed: number;
  checksPending: number;
} {
  let checksPassed = 0, checksFailed = 0, checksPending = 0;
  for (const item of items) {
    if (item.state === 'failure') checksFailed += 1;
    else if (item.state === 'pending') checksPending += 1;
    else if (item.state === 'success') checksPassed += 1;
  }
  const checksState: CheckState | 'none' = !items.length ? 'none'
    : checksFailed > 0 ? 'failure'
    : checksPending > 0 ? 'pending' : 'success';
  return { checksState, checksPassed, checksFailed, checksPending };
}

function safeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

function assertSafeGhToken(value: string, field: string): string {
  if (!value || !value.trim() || value.startsWith('-') || /[\0\r\n]/.test(value)) {
    throw new AppError('INVALID_INPUT', `${field} must be a non-empty value without leading '-' or control characters`, 400);
  }
  return value;
}

function assertSafeGhText(value: string, field: string): string {
  if (value.includes('\0')) {
    throw new AppError('INVALID_INPUT', `${field} must not contain null bytes`, 400);
  }
  return value;
}

function assertSafePrNumber(value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new AppError('INVALID_INPUT', 'number must be a positive integer', 400);
  }
  return value;
}

function mapChecks(raw: unknown): ChangeRequestCheck[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(entry => {
    const item = entry as Record<string, unknown>;
    const url = safeHttpUrl(item.detailsUrl || item.targetUrl || item.link);
    const id = item.id ?? item.databaseId;
    const conclusion = typeof item.conclusion === 'string' && item.conclusion ? item.conclusion : undefined;
    const summary = typeof item.description === 'string' && item.description ? item.description : undefined;
    return {
      ...(id !== undefined ? { id: String(id) } : {}),
      name: String(item.name || item.context || item.workflow || 'check'),
      state: checkState(item),
      ...(conclusion ? { conclusion } : {}),
      ...(summary ? { summary } : {}),
      ...(url ? { url } : {}),
    };
  });
}

function mapState(raw: unknown): ChangeRequestState {
  const value = String(raw ?? '').toUpperCase();
  if (value === 'MERGED') return 'merged';
  if (value === 'CLOSED') return 'closed';
  return 'open';
}

function mapReviewDecision(raw: unknown): ChangeRequestReviewDecision {
  const value = String(raw ?? '').toUpperCase();
  if (value === 'APPROVED') return 'approved';
  if (value === 'CHANGES_REQUESTED') return 'changes_requested';
  if (value === 'REVIEW_REQUIRED') return 'pending';
  return 'none';
}

function mapUser(raw: unknown): { username: string; displayName?: string; avatarUrl?: string } {
  if (!raw || typeof raw !== 'object') return { username: 'unknown' };
  const obj = raw as Record<string, unknown>;
  const username = String(obj.login || obj.username || obj.name || 'unknown');
  const displayName = typeof obj.name === 'string' && obj.name && obj.name !== username ? obj.name : undefined;
  const avatarUrl = safeHttpUrl(obj.avatarUrl);
  return { username, ...(displayName ? { displayName } : {}), ...(avatarUrl ? { avatarUrl } : {}) };
}

function mapLabels(raw: unknown): Array<{ name: string; color?: string; description?: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.map(entry => {
    const obj = entry as Record<string, unknown>;
    return {
      name: String(obj.name ?? ''),
      ...(typeof obj.color === 'string' && obj.color ? { color: obj.color.startsWith('#') ? obj.color : `#${obj.color}` } : {}),
      ...(typeof obj.description === 'string' && obj.description ? { description: obj.description } : {}),
    };
  }).filter(item => Boolean(item.name));
}

function mapFileStatus(raw: unknown): ChangeRequestFile['status'] {
  const value = String(raw ?? '').toUpperCase();
  if (value === 'ADDED') return 'added';
  if (value === 'DELETED' || value === 'REMOVED') return 'deleted';
  if (value === 'RENAMED') return 'renamed';
  return 'modified';
}

function mapMergeable(raw: unknown): boolean | null {
  const value = String(raw ?? '').toUpperCase();
  if (value === 'MERGEABLE') return true;
  if (value === 'CONFLICTING') return false;
  return null;
}

function mapPrSummary(repoPath: string, data: Record<string, unknown>): ChangeRequestSummary {
  const checks = mapChecks(data.statusCheckRollup);
  const checkStats = summarizeChecks(checks);
  const repoObj = data.repository && typeof data.repository === 'object' ? data.repository as Record<string, unknown> : undefined;
  const resolvedRepo = typeof repoObj?.nameWithOwner === 'string' && repoObj.nameWithOwner ? repoObj.nameWithOwner : repoPath;
  const labels = mapLabels(data.labels);
  const num = Number(data.number);
  return {
    id: `${resolvedRepo}#${num}`,
    number: num,
    providerId: GITHUB_PROVIDER_ID,
    repoPath: resolvedRepo,
    title: String(data.title ?? ''),
    state: mapState(data.state),
    draft: data.isDraft === true,
    sourceBranch: String(data.headRefName ?? ''),
    targetBranch: String(data.baseRefName ?? ''),
    author: mapUser(data.author),
    reviewDecision: mapReviewDecision(data.reviewDecision),
    mergeable: mapMergeable(data.mergeable),
    ...checkStats,
    ...(Array.isArray(data.files) ? { changedFiles: data.files.length } : {}),
    ...(labels.length ? { labels } : {}),
    ...(typeof data.createdAt === 'string' ? { createdAt: data.createdAt } : {}),
    ...(typeof data.updatedAt === 'string' ? { updatedAt: data.updatedAt } : {}),
    ...(typeof data.mergedAt === 'string' && data.mergedAt ? { mergedAt: data.mergedAt } : {}),
    webUrl: safeHttpUrl(data.url) ?? '',
  };
}

function mapPrDetail(repoPath: string, data: Record<string, unknown>): ChangeRequestDetail {
  const summary = mapPrSummary(repoPath, data);
  const checks = mapChecks(data.statusCheckRollup);
  const reviews = Array.isArray(data.reviews) ? data.reviews as Array<Record<string, unknown>> : [];
  const approvedBy = [...new Set(reviews.filter(r => String(r.state ?? '').toUpperCase() === 'APPROVED').map(r => mapUser(r.author).username))];
  const disapprovedBy = [...new Set(reviews.filter(r => String(r.state ?? '').toUpperCase() === 'CHANGES_REQUESTED').map(r => mapUser(r.author).username))];
  const failedGates: ChangeRequestGate[] = [];
  if (summary.reviewDecision === 'changes_requested') failedGates.push({ name: 'Review', passed: false, reason: 'Changes requested' });
  if (summary.mergeable === false) failedGates.push({ name: 'Merge conflicts', passed: false, reason: 'Branch has merge conflicts' });
  if (summary.checksState === 'failure') failedGates.push({ name: 'Checks', passed: false, reason: `${summary.checksFailed ?? 1} check(s) failed` });
  return {
    ...summary,
    ...(typeof data.body === 'string' ? { description: data.body } : {}),
    ...(approvedBy.length ? { approvedBy } : {}),
    ...(disapprovedBy.length ? { disapprovedBy } : {}),
    ...(failedGates.length ? { failedGates } : {}),
    checks,
  };
}

function splitUnifiedDiff(text: string, pathFilter?: string): ChangeRequestDiff[] {
  const sections = text.split(/(?=^diff --git )/m).filter(part => part.trim().startsWith('diff --git '));
  const diffs: ChangeRequestDiff[] = [];
  let totalChars = 0;
  for (const section of sections) {
    const header = /^diff --git a\/(.+?) b\/(.+?)(?:\r?\n|$)/.exec(section);
    const oldPath = header?.[1];
    const newPath = header?.[2] ?? oldPath ?? '';
    if (pathFilter && newPath !== pathFilter && oldPath !== pathFilter) continue;
    const binary = /^Binary files .+ differ$/m.test(section) || /^GIT binary patch$/m.test(section);
    const remaining = Math.max(0, CODE_HOSTING_BUDGET.diffMaxChars - totalChars);
    const truncated = section.length > remaining;
    const patch = truncated ? section.slice(0, remaining) : section;
    totalChars += patch.length;
    diffs.push({
      path: newPath,
      ...(oldPath && oldPath !== newPath ? { originalPath: oldPath } : {}),
      patch,
      ...(binary ? { binary: true } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
    if (totalChars >= CODE_HOSTING_BUDGET.diffMaxChars) break;
  }
  return diffs;
}

function ghError(result: ProcessResult, operation: string): AppError {
  if (result.code === null && (result.spawnErrorCode === 'ENOENT' || /ENOENT/.test(result.stderr))) {
    return new AppError('GH_UNAVAILABLE', 'GitHub CLI (gh) is not installed on this machine', 422);
  }
  const message = (result.stderr || result.stdout || `gh ${operation} failed`).trim().slice(0, 2000);
  return new AppError('GH_OPERATION_FAILED', message, 422, { operation, code: result.code, timedOut: result.timedOut });
}

function parseJson<T>(stdout: string, operation: string): T {
  try { return JSON.parse(stdout) as T; }
  catch { throw new AppError('GH_OPERATION_FAILED', `GitHub CLI returned unreadable output for ${operation}`, 502); }
}

export function matchGitHubRemote(remoteUrl: string): Pick<RemoteRepoBinding, 'host' | 'repoPath' | 'webUrl'> | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  let repoPath: string | undefined;
  const scpMatch = /^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (scpMatch) repoPath = scpMatch[1];
  else {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.toLowerCase() === 'github.com' && (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'ssh:' || parsed.protocol === 'git:')) {
        const cleaned = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
        if (/^[^/]+\/[^/]+$/.test(cleaned)) repoPath = cleaned;
      }
    } catch { return null; }
  }
  if (!repoPath) return null;
  return { host: 'github.com', repoPath, webUrl: `https://github.com/${repoPath}` };
}

export interface GitHubProviderOptions {
  /** Override process runner for tests. */
  runGh?: (args: string[], options: { timeoutMs?: number; signal?: AbortSignal }) => Promise<ProcessResult>;
}

/** Built-in default `CodeHostingProvider` backed by the local `gh` CLI. */
export class GitHubCodeHostingProvider implements CodeHostingProvider {
  readonly id = GITHUB_PROVIDER_ID;
  readonly title = GITHUB_PROVIDER_TITLE;
  readonly hosts = GITHUB_HOSTS;
  readonly capabilities = GITHUB_CAPABILITIES;
  readonly hints = GITHUB_HINTS;
  private readonly runGhImpl: (args: string[], options: { timeoutMs?: number; signal?: AbortSignal }) => Promise<ProcessResult>;

  constructor(options: GitHubProviderOptions = {}) {
    this.runGhImpl = options.runGh ?? ((args, opts) => runProcess('gh', args, {
      cwd: process.cwd(),
      timeoutMs: opts.timeoutMs ?? 60_000,
      maxOutputBytes: GH_MAX_BYTES,
      env: NON_INTERACTIVE_ENV,
      ...(opts.signal ? { signal: opts.signal } : {}),
    }));
  }

  private exec(args: string[], context: CodeHostingContext, timeoutMs = 60_000): Promise<ProcessResult> {
    return this.runGhImpl(args, { timeoutMs, signal: context.signal });
  }

  matchRemote(remoteUrl: string): Pick<RemoteRepoBinding, 'host' | 'repoPath' | 'webUrl'> | null {
    return matchGitHubRemote(remoteUrl);
  }

  async accounts(context: CodeHostingContext): Promise<CodeHostingAccount[]> {
    const result = await this.exec(['auth', 'status', '--hostname', 'github.com'], context, 10_000);
    const combined = `${result.stdout}\n${result.stderr}`;
    if (result.code === null && (result.spawnErrorCode === 'ENOENT' || /ENOENT/.test(combined))) {
      return [{
        id: `${GITHUB_PROVIDER_ID}:default`,
        providerId: GITHUB_PROVIDER_ID,
        providerTitle: GITHUB_PROVIDER_TITLE,
        username: '',
        status: 'unavailable',
        statusMessage: 'GitHub CLI (gh) is not installed',
        hosts: [...GITHUB_HOSTS],
        capabilities: GITHUB_CAPABILITIES,
        hints: GITHUB_HINTS,
      }];
    }
    if (result.code !== 0) {
      return [{
        id: `${GITHUB_PROVIDER_ID}:default`,
        providerId: GITHUB_PROVIDER_ID,
        providerTitle: GITHUB_PROVIDER_TITLE,
        username: '',
        status: 'login_required',
        statusMessage: 'Run gh auth login to sign in',
        hosts: [...GITHUB_HOSTS],
        capabilities: GITHUB_CAPABILITIES,
        hints: GITHUB_HINTS,
      }];
    }
    const userMatch = /(?:account|as)\s+([A-Za-z0-9-]+)\b/i.exec(combined);
    const username = userMatch?.[1] ?? 'github';
    return [{
      id: `${GITHUB_PROVIDER_ID}:${username}`,
      providerId: GITHUB_PROVIDER_ID,
      providerTitle: GITHUB_PROVIDER_TITLE,
      username,
      status: 'ready',
      hosts: [...GITHUB_HOSTS],
      capabilities: GITHUB_CAPABILITIES,
      hints: GITHUB_HINTS,
      syncedAt: new Date().toISOString(),
    }];
  }

  async listChangeRequests(query: ChangeRequestListQuery, context: CodeHostingContext): Promise<ChangeRequestListPage> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? CODE_HOSTING_BUDGET.pageDefault), 1), CODE_HOSTING_BUDGET.pageMax);
    if (query.repoPath) {
      const safeRepo = assertSafeGhToken(query.repoPath, 'repoPath');
      const state = query.state ?? 'open';
      if (state !== 'open' && state !== 'closed' && state !== 'merged') {
        throw new AppError('INVALID_INPUT', 'state must be open, closed, or merged', 400);
      }
      const args = ['pr', 'list', `--repo=${safeRepo}`, `--state=${state}`, `--limit=${String(limit)}`, '--json', PR_LIST_FIELDS];
      if (query.query?.trim()) {
        const search = query.query.trim();
        if (/[\0\r\n]/.test(search)) throw new AppError('INVALID_INPUT', 'query must not contain control characters', 400);
        args.push(`--search=${search}`);
      }
      if (query.sourceBranch) args.push(`--head=${assertSafeGhToken(query.sourceBranch, 'sourceBranch')}`);
      if (query.targetBranch) args.push(`--base=${assertSafeGhToken(query.targetBranch, 'targetBranch')}`);
      const result = await this.exec(args, context);
      if (result.code !== 0) throw ghError(result, 'pr list');
      const rows = parseJson<Array<Record<string, unknown>>>(result.stdout, 'pr list');
      return { items: rows.map(row => mapPrSummary(safeRepo, row)), hasMore: rows.length >= limit };
    }
    const args = ['search', 'prs', `--limit=${String(limit)}`, '--json', 'number,title,state,isDraft,url,repository,author,createdAt,updatedAt,labels'];
    const scope = query.scope ?? 'mine';
    if (scope === 'mine') args.push('--author=@me');
    else if (scope === 'incoming_review') args.push('--review-requested=@me');
    else if (scope === 'your_turn') args.push('--involves=@me');
    if (scope === 'recently_merged' || query.state === 'merged') args.push('--merged');
    else if (query.state === 'closed') args.push('--state=closed');
    else args.push('--state=open');
    if (query.query?.trim()) {
      const search = query.query.trim();
      if (/[\0\r\n]/.test(search)) throw new AppError('INVALID_INPUT', 'query must not contain control characters', 400);
      args.push('--', search);
    }
    const result = await this.exec(args, context);
    if (result.code !== 0) throw ghError(result, 'search prs');
    const rows = parseJson<Array<Record<string, unknown>>>(result.stdout, 'search prs');
    return { items: rows.map(row => mapPrSummary('', row)), hasMore: rows.length >= limit };
  }

  async getChangeRequest(repoPath: string, selector: string | number, context: CodeHostingContext): Promise<ChangeRequestDetail | null> {
    const safeSelector = assertSafeGhToken(String(selector), 'selector');
    const safeRepo = repoPath ? assertSafeGhToken(repoPath, 'repoPath') : '';
    const args = ['pr', 'view'];
    if (safeRepo) args.push(`--repo=${safeRepo}`);
    args.push('--json', PR_DETAIL_FIELDS, '--', safeSelector);
    const result = await this.exec(args, context);
    if (result.code !== 0) {
      if (/no (open )?pull requests? found|could not resolve to a pullrequest/i.test(result.stderr)) return null;
      throw ghError(result, 'pr view');
    }
    return mapPrDetail(safeRepo, parseJson<Record<string, unknown>>(result.stdout, 'pr view'));
  }

  async getChangeRequestFiles(repoPath: string, number: number, context: CodeHostingContext): Promise<ChangeRequestFile[]> {
    const safeRepo = assertSafeGhToken(repoPath, 'repoPath');
    const safeNumber = assertSafePrNumber(number);
    const result = await this.exec(['pr', 'view', `--repo=${safeRepo}`, '--json', 'files', '--', String(safeNumber)], context);
    if (result.code !== 0) throw ghError(result, 'pr view files');
    const data = parseJson<{ files?: Array<Record<string, unknown>> }>(result.stdout, 'pr view files');
    return (data.files ?? []).map(file => ({
      path: String(file.path ?? ''),
      status: mapFileStatus(file.changeType),
      ...(typeof file.additions === 'number' ? { added: file.additions } : {}),
      ...(typeof file.deletions === 'number' ? { removed: file.deletions } : {}),
    }));
  }

  async getChangeRequestDiff(repoPath: string, number: number, options: { path?: string }, context: CodeHostingContext): Promise<ChangeRequestDiff[]> {
    const safeRepo = assertSafeGhToken(repoPath, 'repoPath');
    const safeNumber = assertSafePrNumber(number);
    const result = await this.exec(['pr', 'diff', `--repo=${safeRepo}`, '--', String(safeNumber)], context);
    if (result.code !== 0) throw ghError(result, 'pr diff');
    return splitUnifiedDiff(result.stdout, options.path);
  }

  async listComments(repoPath: string, number: number, context: CodeHostingContext): Promise<ChangeRequestThread[]> {
    const safeRepo = assertSafeGhToken(repoPath, 'repoPath');
    const safeNumber = assertSafePrNumber(number);
    const result = await this.exec(['pr', 'view', `--repo=${safeRepo}`, '--json', 'comments,reviews', '--', String(safeNumber)], context);
    if (result.code !== 0) throw ghError(result, 'pr comments');
    const data = parseJson<{ comments?: Array<Record<string, unknown>>; reviews?: Array<Record<string, unknown>> }>(result.stdout, 'pr comments');
    const threads: ChangeRequestThread[] = [];
    for (const item of data.comments ?? []) {
      const id = String(item.id ?? `comment-${threads.length}`);
      const comment: ChangeRequestComment = {
        id,
        author: mapUser(item.author),
        body: String(item.body ?? ''),
        ...(typeof item.createdAt === 'string' ? { createdAt: item.createdAt } : {}),
      };
      threads.push({ id, resolved: false, comments: [comment] });
    }
    for (const item of data.reviews ?? []) {
      const body = String(item.body ?? '').trim();
      if (!body) continue;
      const id = String(item.id ?? `review-${threads.length}`);
      threads.push({
        id,
        resolved: false,
        comments: [{
          id,
          author: mapUser(item.author),
          body,
          ...(typeof item.submittedAt === 'string' ? { createdAt: item.submittedAt } : {}),
        }],
      });
    }
    return threads;
  }

  async listChecks(repoPath: string, number: number, context: CodeHostingContext): Promise<ChangeRequestCheck[]> {
    const safeRepo = assertSafeGhToken(repoPath, 'repoPath');
    const safeNumber = assertSafePrNumber(number);
    const result = await this.exec(['pr', 'checks', `--repo=${safeRepo}`, '--json', 'name,state,bucket,link,description,workflow', '--', String(safeNumber)], context);
    if (result.code === 0) {
      const rows = parseJson<Array<Record<string, unknown>>>(result.stdout, 'pr checks');
      return mapChecks(rows.map(row => ({ ...row, state: row.bucket || row.state })));
    }
    const fallback = await this.exec(['pr', 'view', `--repo=${safeRepo}`, '--json', 'statusCheckRollup', '--', String(safeNumber)], context);
    if (fallback.code !== 0) throw ghError(result, 'pr checks');
    const data = parseJson<{ statusCheckRollup?: unknown }>(fallback.stdout, 'pr view checks');
    return mapChecks(data.statusCheckRollup);
  }

  async createComment(repoPath: string, number: number, input: { body: string }, context: CodeHostingContext): Promise<void> {
    const safeRepo = assertSafeGhToken(repoPath, 'repoPath');
    const safeNumber = assertSafePrNumber(number);
    const result = await this.exec(['pr', 'comment', `--repo=${safeRepo}`, `--body=${assertSafeGhText(input.body, 'body')}`, '--', String(safeNumber)], context);
    if (result.code !== 0) throw ghError(result, 'pr comment');
  }

  async createChangeRequest(input: CreateChangeRequestInput, context: CodeHostingContext): Promise<ChangeRequestDetail> {
    const safeRepo = assertSafeGhToken(input.repoPath, 'repoPath');
    const safeHead = assertSafeGhToken(input.sourceBranch, 'sourceBranch');
    const args = ['pr', 'create', `--repo=${safeRepo}`, `--head=${safeHead}`];
    if (input.targetBranch) args.push(`--base=${assertSafeGhToken(input.targetBranch, 'targetBranch')}`);
    const title = input.title.trim();
    if (title) args.push(`--title=${assertSafeGhText(title, 'title').slice(0, 300)}`, `--body=${assertSafeGhText(input.description ?? '', 'description').slice(0, 60_000)}`);
    else {
      args.push('--fill');
      if (input.description !== undefined) args.push(`--body=${assertSafeGhText(input.description, 'description').slice(0, 60_000)}`);
    }
    if (input.draft) args.push('--draft');
    for (const reviewer of input.reviewers ?? []) args.push(`--reviewer=${assertSafeGhToken(reviewer, 'reviewer')}`);
    const created = await this.exec(args, context, 120_000);
    if (created.code !== 0) throw ghError(created, 'pr create');
    const detail = await this.getChangeRequest(safeRepo, safeHead, context);
    if (!detail) throw new AppError('GH_OPERATION_FAILED', 'Pull request was created but could not be reloaded', 502);
    return detail;
  }

  async submitReview(repoPath: string, number: number, input: SubmitReviewInput, context: CodeHostingContext): Promise<void> {
    const safeRepo = assertSafeGhToken(repoPath, 'repoPath');
    const safeNumber = assertSafePrNumber(number);
    const flag = input.action === 'approve' ? '--approve' : input.action === 'request_changes' ? '--request-changes' : '--comment';
    const args = ['pr', 'review', `--repo=${safeRepo}`, flag];
    if (input.body?.trim()) args.push(`--body=${assertSafeGhText(input.body.trim(), 'body')}`);
    args.push('--', String(safeNumber));
    const result = await this.exec(args, context);
    if (result.code !== 0) throw ghError(result, 'pr review');
  }

  async mergeChangeRequest(repoPath: string, number: number, input: MergeChangeRequestInput, context: CodeHostingContext): Promise<{ merged: boolean; message?: string }> {
    const safeRepo = assertSafeGhToken(repoPath, 'repoPath');
    const safeNumber = assertSafePrNumber(number);
    const args = ['pr', 'merge', `--repo=${safeRepo}`];
    if (input.squash || input.method === 'squash') args.push('--squash');
    else if (input.method === 'rebase') args.push('--rebase');
    else args.push('--merge');
    if (input.enqueue) args.push('--auto');
    if (input.removeSourceBranch) args.push('--delete-branch');
    if (input.commitMessage?.trim()) args.push(`--subject=${assertSafeGhText(input.commitMessage.trim(), 'commitMessage')}`);
    args.push('--', String(safeNumber));
    const result = await this.exec(args, context);
    if (result.code !== 0) throw ghError(result, 'pr merge');
    const message = (result.stdout || result.stderr).trim();
    return { merged: !input.enqueue, ...(message ? { message } : {}) };
  }
}
