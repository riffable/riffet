import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  CODE_HOSTING_BUDGET,
  type BranchInfo, type BypassReviewInput, type ChangeRequestDetail, type ChangeRequestListQuery,
  type CodeHostingAccount, type CodeHostingProviderInfo, type CodeHostingState,
  type CreateChangeRequestCommentInput, type CreateChangeRequestInput, type LocalizedText,
  type MergeChangeRequestInput, type OperateCheckInput, type PluginApprovalRequest,
  type PullRequestInfo, type PullRequestStatus, type RemoteRepoBinding,
  type SubmitReviewInput, type TriggerPipelineInput, type UpdateAnalysisIssueInput, type UpdateChangeRequestInput,
} from '../../../../packages/contracts/src/index.js';
import type { CodeHostingContext, CodeHostingProvider } from '../../../../packages/plugin-api/src/index.js';
import { AppError } from '../errors.js';
import { runProcess } from '../git/exec.js';
import { projectRoot, type ProjectRef } from '../workspace/scope.js';
import { GITHUB_PROVIDER_ID, GITHUB_PROVIDER_TITLE, GitHubCodeHostingProvider } from './github-provider.js';

export const CORE_CODE_HOSTING_APPROVAL_PLUGIN_ID = 'riffet.code_hosting';
export interface RegisteredCodeHostingProvider { owner: string; id: string; title: LocalizedText; provider: CodeHostingProvider; signal: AbortSignal; builtin?: boolean; }
export interface CodeHostingApprovalSink { request(request: PluginApprovalRequest): unknown; withdraw?(id: string): void; }
interface PendingCodeApproval {
  id: string; kind: 'submit_review' | 'merge_cr' | 'trigger_pipeline' | 'operate_check';
  providerId?: string; repoPath: string; number?: number;
  status?: 'pending' | 'executing';
  review?: SubmitReviewInput; merge?: MergeChangeRequestInput; pipeline?: TriggerPipelineInput; checkOp?: OperateCheckInput;
  createdAt: number;
}
export interface CodeHostingServiceDeps {
  providers: () => RegisteredCodeHostingProvider[];
  onProvidersChanged?: (listener: () => void) => () => void;
  approvals?: () => CodeHostingApprovalSink | undefined;
  stateDir?: string;
  builtinGitHub?: GitHubCodeHostingProvider;
  listRemotes?: (project: ProjectRef) => Promise<Array<{ name: string; url: string }>>;
  persistApprovals?: { load(): PendingCodeApproval[]; save(items: PendingCodeApproval[]): void };
}

const DEFAULT_TIMEOUT_MS = 30_000;
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

function combineSignals(a: AbortSignal, timeoutMs = DEFAULT_TIMEOUT_MS): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Code-hosting provider timed out', 'TimeoutError')), timeoutMs);
  timer.unref();
  const onAbort = () => { if (!controller.signal.aborted) controller.abort(a.reason); };
  if (a.aborted) onAbort();
  else a.addEventListener('abort', onAbort, { once: true });
  return { signal: controller.signal, done: () => { clearTimeout(timer); a.removeEventListener('abort', onAbort); } };
}

function clipPreview(text: string | undefined, max: number = CODE_HOSTING_BUDGET.approvalPreviewChars): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function toPullRequestStatus(branch: BranchInfo, detail: ChangeRequestDetail | null, entry: RegisteredCodeHostingProvider, binding: RemoteRepoBinding): PullRequestStatus {
  const provider: NonNullable<PullRequestStatus['provider']> = {
    id: entry.id, title: entry.title, host: binding.host, repoPath: binding.repoPath,
    ...(entry.provider.hints?.cliName ? { cliName: entry.provider.hints.cliName } : {}),
    ...(entry.provider.hints?.loginCommand ? { loginCommand: entry.provider.hints.loginCommand } : {}),
    ...(entry.provider.hints?.fixChecksHint ? { fixChecksHint: entry.provider.hints.fixChecksHint } : {}),
  };
  if (!detail) return { branch, pullRequest: null, provider };
  const state: PullRequestInfo['state'] = detail.state === 'merged' ? 'MERGED' : detail.state === 'closed' ? 'CLOSED' : 'OPEN';
  const reviewDecision = detail.reviewDecision === 'approved' ? 'APPROVED'
    : detail.reviewDecision === 'changes_requested' ? 'CHANGES_REQUESTED'
    : detail.reviewDecision === 'pending' ? 'REVIEW_REQUIRED' : undefined;
  const failedGates = (detail.failedGates ?? []).filter(g => g.passed === false).map(g => ({ name: g.name, ...(g.reason ? { reason: g.reason } : {}) }));
  return {
    branch, provider,
    pullRequest: {
      number: detail.number, url: detail.webUrl, title: detail.title, state, isDraft: detail.draft,
      headRefName: detail.sourceBranch, baseRefName: detail.targetBranch,
      ...(detail.mergeable === true ? { mergeable: 'MERGEABLE' } : detail.mergeable === false ? { mergeable: 'CONFLICTING' } : {}),
      ...(reviewDecision ? { reviewDecision } : {}),
      providerId: entry.id, providerTitle: entry.title, repoPath: detail.repoPath || binding.repoPath,
      ...(failedGates.length ? { failedGates } : {}),
      ...(detail.unresolvedThreads !== undefined ? { unresolvedThreads: detail.unresolvedThreads } : {}),
      checks: {
        state: detail.checksState,
        items: detail.checks.map(c => ({
          ...(c.id ? { id: c.id } : {}), name: c.name, state: c.state,
          ...(c.url ? { url: c.url } : {}), ...(c.logAvailable ? { logAvailable: true } : {}),
          ...(c.operations?.length ? { operations: c.operations } : {}),
        })),
      },
    },
  };
}

async function readGitRemotes(project: ProjectRef): Promise<Array<{ name: string; url: string }>> {
  const cwd = await projectRoot(project);
  const result = await runProcess('git', ['remote', '-v'], { cwd, timeoutMs: 10_000, maxOutputBytes: 64 * 1024 });
  if (result.code !== 0) return [];
  const seen = new Map<string, string>();
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
    if (match && !seen.has(match[1]!)) seen.set(match[1]!, match[2]!);
  }
  return [...seen.entries()].map(([name, url]) => ({ name, url }));
}

function fileApprovalStore(stateDir: string): NonNullable<CodeHostingServiceDeps['persistApprovals']> {
  const filePath = path.join(stateDir, 'code-hosting-approvals.json');
  return {
    load(): PendingCodeApproval[] {
      if (!existsSync(filePath)) return [];
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
        return Array.isArray(parsed) ? parsed.filter((item): item is PendingCodeApproval => Boolean(item && typeof item === 'object' && typeof (item as PendingCodeApproval).id === 'string')) : [];
      } catch { return []; }
    },
    save(items: PendingCodeApproval[]): void {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmp, JSON.stringify(items), { mode: 0o600 });
      renameSync(tmp, filePath);
    },
  };
}

const clampLimit = (value: number | undefined): number =>
  Math.min(Math.max(Math.trunc(value ?? CODE_HOSTING_BUDGET.pageDefault), 1), CODE_HOSTING_BUDGET.pageMax);

function requireConfirmed(confirmed: boolean | undefined): void {
  if (confirmed !== true) throw new AppError('CODE_HOSTING_CONFIRM_REQUIRED', 'This high-risk action requires explicit confirmation', 400);
}

function requireCap<T>(fn: T | undefined, name: string): T {
  if (!fn) throw new AppError('CODE_HOSTING_UNSUPPORTED', `This code-hosting provider does not support ${name}`, 400);
  return fn;
}

/**
 * Core code-hosting service aggregating `contributes.codeHostingProviders` plugins plus the built-in GitHub fallback.
 * Credentials stay inside owning plugins/CLIs (Class B in docs/guide/multi-server.md).
 */
export class CodeHostingService {
  private readonly pendingApprovals = new Map<string, PendingCodeApproval>();
  private readonly builtinEntry: RegisteredCodeHostingProvider;
  private readonly builtinController = new AbortController();
  private readonly approvalStore?: NonNullable<CodeHostingServiceDeps['persistApprovals']>;
  private readonly listRemotesImpl: (project: ProjectRef) => Promise<Array<{ name: string; url: string }>>;
  private readonly listeners = new Set<() => void>();
  private unsubscribeProviders?: () => void;
  private cachedAccounts: CodeHostingAccount[] = [];
  private accountsLoaded = false;
  private accountsGeneration = 0;

  constructor(private readonly deps: CodeHostingServiceDeps) {
    this.builtinEntry = {
      owner: 'riffet.github', id: GITHUB_PROVIDER_ID, title: GITHUB_PROVIDER_TITLE,
      provider: deps.builtinGitHub ?? new GitHubCodeHostingProvider(), signal: this.builtinController.signal, builtin: true,
    };
    this.listRemotesImpl = deps.listRemotes ?? readGitRemotes;
    this.approvalStore = deps.persistApprovals ?? (deps.stateDir ? fileApprovalStore(deps.stateDir) : undefined);
    this.loadApprovals();
    if (deps.onProvidersChanged) {
      this.unsubscribeProviders = deps.onProvidersChanged(() => {
        this.cachedAccounts = [];
        this.accountsLoaded = false;
        this.accountsGeneration += 1;
        for (const listener of [...this.listeners]) {
          try { listener(); } catch (error) { console.warn('[riffet] code-hosting listener failed:', error instanceof Error ? error.message : error); }
        }
      });
    }
  }

  onChange(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }

  stop(): void {
    this.unsubscribeProviders?.();
    this.unsubscribeProviders = undefined;
    this.builtinController.abort();
    this.listeners.clear();
  }

  private loadApprovals(): void {
    if (!this.approvalStore) return;
    const now = Date.now();
    let pruned = false;
    for (const item of this.approvalStore.load()) {
      if (now - item.createdAt > APPROVAL_TTL_MS) { pruned = true; continue; }
      this.pendingApprovals.set(item.id, item);
    }
    if (pruned) this.persistApprovals();
  }

  private persistApprovals(): void {
    if (!this.approvalStore) return;
    const now = Date.now();
    for (const [id, item] of [...this.pendingApprovals.entries()]) {
      if (now - item.createdAt > APPROVAL_TTL_MS) this.pendingApprovals.delete(id);
    }
    this.approvalStore.save([...this.pendingApprovals.values()]);
  }

  private registeredEntries(): RegisteredCodeHostingProvider[] {
    const external = this.deps.providers();
    return external.some(entry => entry.id === GITHUB_PROVIDER_ID) ? [...external] : [...external, this.builtinEntry];
  }

  providers(): CodeHostingProviderInfo[] {
    return this.registeredEntries().map(entry => ({
      id: entry.id, title: entry.title, pluginId: entry.owner, hosts: [...entry.provider.hosts],
      capabilities: entry.provider.capabilities, ...(entry.provider.hints ? { hints: entry.provider.hints } : {}),
    }));
  }

  hasAvailableProvider(): boolean { return this.registeredEntries().length > 0; }

  async listAccounts(options: { locale?: string; refresh?: boolean } = {}): Promise<CodeHostingAccount[]> {
    if (this.accountsLoaded && !options.refresh) return this.cachedAccounts;
    const generation = this.accountsGeneration;
    const entries = this.registeredEntries();
    const collected: CodeHostingAccount[] = [];
    await Promise.all(entries.map(async entry => {
      const { signal, done } = combineSignals(entry.signal, 15_000);
      try {
        const list = await entry.provider.accounts({ signal, ...(options.locale ? { locale: options.locale } : {}) });
        for (const account of list) {
          // Keep built-in GitHub out of global `/code` listings when unauthenticated/unavailable so internal setups stay clean.
          if (entry.builtin && account.status !== 'ready') continue;
          collected.push({
            ...account, providerId: entry.id, providerTitle: account.providerTitle ?? entry.title,
            hosts: account.hosts?.length ? account.hosts : [...entry.provider.hosts],
            capabilities: { ...entry.provider.capabilities, ...account.capabilities },
            ...(account.hints ?? entry.provider.hints ? { hints: account.hints ?? entry.provider.hints } : {}),
          });
        }
      } catch (error) {
        if (!entry.builtin) console.warn(`[riffet] code-hosting provider ${entry.id} failed to list accounts:`, error instanceof Error ? error.message : error);
      } finally { done(); }
    }));
    if (generation === this.accountsGeneration) {
      this.cachedAccounts = collected;
      this.accountsLoaded = true;
    }
    return collected;
  }

  async state(options: { locale?: string; refresh?: boolean } = {}): Promise<CodeHostingState> {
    const accounts = await this.listAccounts(options);
    const activeIds = new Set(accounts.map(item => item.providerId));
    const externalIds = new Set(this.deps.providers().map(item => item.id));
    return { providers: this.providers().filter(info => externalIds.has(info.id) || activeIds.has(info.id)), accounts };
  }

  resolveProvider(providerId?: string): RegisteredCodeHostingProvider {
    const all = this.registeredEntries();
    if (providerId) {
      const match = all.find(entry => entry.id === providerId);
      if (!match) throw new AppError('CODE_HOSTING_PROVIDER_NOT_FOUND', `Code-hosting provider "${providerId}" was not found`, 404);
      return match;
    }
    const external = this.deps.providers()[0];
    if (external) return external;
    const readyBuiltin = this.cachedAccounts.find(account => account.status === 'ready');
    return (readyBuiltin && all.find(entry => entry.id === readyBuiltin.providerId)) || all[0] || this.builtinEntry;
  }

  async resolveProjectBinding(project: ProjectRef): Promise<{ binding: RemoteRepoBinding | null; entry?: RegisteredCodeHostingProvider }> {
    const remotes = await this.listRemotesImpl(project);
    if (!remotes.length) return { binding: null };
    const ordered = [...remotes].sort((a, b) => Number(b.name === 'origin') - Number(a.name === 'origin'));
    const entries = this.registeredEntries();
    for (const remote of ordered) {
      for (const entry of entries) {
        let matched: ReturnType<CodeHostingProvider['matchRemote']> = null;
        try {
          matched = entry.provider.matchRemote(remote.url);
        } catch (error) {
          console.warn(`[riffet] code-hosting provider ${entry.id} failed to match remote:`, error instanceof Error ? error.message : error);
          continue;
        }
        if (matched) {
          return { entry, binding: { providerId: entry.id, providerTitle: entry.title, host: matched.host, repoPath: matched.repoPath, ...(matched.webUrl ? { webUrl: matched.webUrl } : {}), remoteName: remote.name } };
        }
      }
    }
    return { binding: null };
  }

  private async run<T>(providerId: string | undefined, locale: string | undefined, fn: (entry: RegisteredCodeHostingProvider, ctx: CodeHostingContext) => Promise<T>): Promise<T> {
    const entry = this.resolveProvider(providerId);
    const { signal, done } = combineSignals(entry.signal);
    try { return await fn(entry, { signal, ...(locale ? { locale } : {}) }); }
    finally { done(); }
  }

  private async runConfirmed<T>(providerId: string | undefined, confirmed: boolean | undefined, locale: string | undefined, fn: (entry: RegisteredCodeHostingProvider, ctx: CodeHostingContext) => Promise<T>): Promise<T> {
    requireConfirmed(confirmed);
    return this.run(providerId, locale, fn);
  }

  async pullRequestForProject(project: ProjectRef, branch: BranchInfo, locale?: string): Promise<PullRequestStatus> {
    const { binding, entry } = await this.resolveProjectBinding(project);
    if (!binding || !entry) return { branch, pullRequest: null };
    const { signal, done } = combineSignals(entry.signal);
    try {
      const detail = await entry.provider.getChangeRequest(binding.repoPath, branch.branch, { signal, ...(locale ? { locale } : {}) });
      return toPullRequestStatus(branch, detail, entry, binding);
    } finally { done(); }
  }

  async createPullRequestForProject(project: ProjectRef, branch: BranchInfo, options: { title?: string; body?: string; base?: string; draft?: boolean } = {}, locale?: string): Promise<PullRequestStatus> {
    const { binding, entry } = await this.resolveProjectBinding(project);
    if (!binding || !entry) throw new AppError('CODE_HOSTING_REMOTE_UNMATCHED', 'No code-hosting provider matches this repository remote URL', 422);
    const create = requireCap(entry.provider.createChangeRequest?.bind(entry.provider), 'createChangeRequest');
    const { signal, done } = combineSignals(entry.signal, 120_000);
    try {
      const detail = await create({ repoPath: binding.repoPath, title: options.title?.trim() || branch.branch, ...(options.body !== undefined ? { description: options.body } : {}), sourceBranch: branch.branch, ...(options.base ? { targetBranch: options.base } : {}), ...(options.draft ? { draft: true } : {}) }, { signal, ...(locale ? { locale } : {}) });
      return toPullRequestStatus(branch, detail, entry, binding);
    } finally { done(); }
  }

  listChangeRequests(providerId: string | undefined, query: ChangeRequestListQuery, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => e.provider.listChangeRequests({ ...query, limit: clampLimit(query.limit) }, ctx));
  }
  getChangeRequest(providerId: string | undefined, repoPath: string, selector: string | number, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => e.provider.getChangeRequest(repoPath, selector, ctx));
  }
  getChangeRequestFiles(providerId: string | undefined, repoPath: string, number: number, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => e.provider.getChangeRequestFiles(repoPath, number, ctx));
  }
  getChangeRequestDiff(providerId: string | undefined, repoPath: string, number: number, options: { path?: string }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => e.provider.getChangeRequestDiff(repoPath, number, options, ctx));
  }
  listComments(providerId: string | undefined, repoPath: string, number: number, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => e.provider.listComments(repoPath, number, ctx));
  }
  listChecks(providerId: string | undefined, repoPath: string, number: number, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => e.provider.listChecks(repoPath, number, ctx));
  }
  getCheckLog(providerId: string | undefined, repoPath: string, options: { checkRunId: string; jobRunId?: string; stepName?: string }, locale?: string) {
    return this.run(providerId, locale, async (e, ctx) => {
      const result = await requireCap(e.provider.getCheckLog?.bind(e.provider), 'getCheckLog')(repoPath, options, ctx);
      return result.text.length <= CODE_HOSTING_BUDGET.logMaxChars ? result : { ...result, text: result.text.slice(-CODE_HOSTING_BUDGET.logMaxChars), truncated: true };
    });
  }
  getDiagnostics(providerId: string | undefined, repoPath: string, number: number, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => e.provider.getDiagnostics ? e.provider.getDiagnostics(repoPath, number, ctx) : Promise.resolve(null));
  }
  listAnalysisIssues(providerId: string | undefined, repoPath: string, options: { mrNumber?: number; severities?: string[]; limit?: number }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => e.provider.listAnalysisIssues ? e.provider.listAnalysisIssues(repoPath, options, ctx) : Promise.resolve([]));
  }
  listRepos(providerId: string | undefined, query: { query?: string; scope?: 'contributed' | 'managed' | 'starred' | 'all'; limit?: number; pageToken?: string }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.listRepos?.bind(e.provider), 'listRepos')({ ...query, limit: clampLimit(query.limit) }, ctx));
  }
  getRepo(providerId: string | undefined, repoPath: string, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.getRepo?.bind(e.provider), 'getRepo')(repoPath, ctx));
  }
  listDirectory(providerId: string | undefined, repoPath: string, options: { path?: string; revision?: string; pageToken?: string; limit?: number }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.listDirectory?.bind(e.provider), 'listDirectory')(repoPath, { ...options, limit: clampLimit(options.limit) }, ctx));
  }
  getFile(providerId: string | undefined, repoPath: string, filePath: string, options: { revision?: string; startLine?: number; endLine?: number }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.getFile?.bind(e.provider), 'getFile')(repoPath, filePath, options, ctx));
  }
  listBranches(providerId: string | undefined, repoPath: string, options: { query?: string; limit?: number }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.listBranches?.bind(e.provider), 'listBranches')(repoPath, { ...options, limit: clampLimit(options.limit) }, ctx));
  }
  listCommits(providerId: string | undefined, repoPath: string, options: { revision?: string; path?: string; limit?: number }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.listCommits?.bind(e.provider), 'listCommits')(repoPath, { ...options, limit: clampLimit(options.limit) }, ctx));
  }
  searchCode(providerId: string | undefined, query: { query: string; repoFilter?: string; language?: string; limit?: number }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.searchCode?.bind(e.provider), 'searchCode')({ ...query, limit: clampLimit(query.limit) }, ctx));
  }
  listPipelines(providerId: string | undefined, repoPath: string, options: { branch?: string }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.listPipelines?.bind(e.provider), 'listPipelines')(repoPath, options, ctx));
  }
  listPipelineRuns(providerId: string | undefined, repoPath: string, options: { branch?: string; pipeline?: string; status?: string; limit?: number }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.listPipelineRuns?.bind(e.provider), 'listPipelineRuns')(repoPath, { ...options, limit: clampLimit(options.limit) }, ctx));
  }
  listIssues(providerId: string | undefined, query: { repoPath?: string; state?: string; assignee?: string; query?: string; limit?: number; pageToken?: string }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.listIssues?.bind(e.provider), 'listIssues')({ ...query, limit: clampLimit(query.limit) }, ctx));
  }
  getIssue(providerId: string | undefined, repoPath: string, number: number, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.getIssue?.bind(e.provider), 'getIssue')(repoPath, number, ctx));
  }
  createIssue(providerId: string | undefined, repoPath: string, input: { title: string; description?: string; labels?: string[] }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.createIssue?.bind(e.provider), 'createIssue')(repoPath, input, ctx));
  }
  commentIssue(providerId: string | undefined, repoPath: string, number: number, body: string, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.commentIssue?.bind(e.provider), 'commentIssue')(repoPath, number, body, ctx));
  }
  listSnippets(providerId: string | undefined, query: { query?: string; limit?: number }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.listSnippets?.bind(e.provider), 'listSnippets')({ ...query, limit: clampLimit(query.limit) }, ctx));
  }
  getSnippet(providerId: string | undefined, id: string, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.getSnippet?.bind(e.provider), 'getSnippet')(id, ctx));
  }
  markFileViewed(providerId: string | undefined, repoPath: string, number: number, filePath: string, viewed: boolean, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.markFileViewed?.bind(e.provider), 'markFileViewed')(repoPath, number, filePath, viewed, ctx));
  }
  createComment(providerId: string | undefined, repoPath: string, number: number, input: CreateChangeRequestCommentInput, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.createComment?.bind(e.provider), 'createComment')(repoPath, number, input, ctx));
  }
  resolveThread(providerId: string | undefined, repoPath: string, number: number, threadId: string, resolved: boolean, options: { reason?: string }, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.resolveThread?.bind(e.provider), 'resolveThread')(repoPath, number, threadId, resolved, options, ctx));
  }
  updateChangeRequest(providerId: string | undefined, repoPath: string, number: number, input: UpdateChangeRequestInput, locale?: string) {
    return this.run(providerId, locale, (e, ctx) => requireCap(e.provider.updateChangeRequest?.bind(e.provider), 'updateChangeRequest')(repoPath, number, input, ctx));
  }

  createChangeRequestConfirmed(providerId: string | undefined, input: CreateChangeRequestInput, confirmed: boolean | undefined, locale?: string) {
    return this.runConfirmed(providerId, confirmed, locale, (e, ctx) => requireCap(e.provider.createChangeRequest?.bind(e.provider), 'createChangeRequest')(input, ctx));
  }
  submitReviewConfirmed(providerId: string | undefined, repoPath: string, number: number, input: SubmitReviewInput, confirmed: boolean | undefined, locale?: string) {
    return this.runConfirmed(providerId, confirmed, locale, (e, ctx) => requireCap(e.provider.submitReview?.bind(e.provider), 'submitReview')(repoPath, number, input, ctx));
  }
  mergeChangeRequestConfirmed(providerId: string | undefined, repoPath: string, number: number, input: MergeChangeRequestInput, confirmed: boolean | undefined, locale?: string) {
    return this.runConfirmed(providerId, confirmed, locale, (e, ctx) => requireCap(e.provider.mergeChangeRequest?.bind(e.provider), 'mergeChangeRequest')(repoPath, number, input, ctx));
  }
  bypassReviewConfirmed(providerId: string | undefined, repoPath: string, number: number, input: BypassReviewInput, confirmed: boolean | undefined, locale?: string) {
    return this.runConfirmed(providerId, confirmed, locale, (e, ctx) => requireCap(e.provider.bypassReview?.bind(e.provider), 'bypassReview')(repoPath, number, input, ctx));
  }
  operateCheckConfirmed(providerId: string | undefined, repoPath: string, number: number, input: OperateCheckInput, confirmed: boolean | undefined, locale?: string) {
    return this.runConfirmed(providerId, confirmed, locale, (e, ctx) => requireCap(e.provider.operateCheck?.bind(e.provider), 'operateCheck')(repoPath, number, input, ctx));
  }
  triggerPipelineConfirmed(providerId: string | undefined, input: TriggerPipelineInput, confirmed: boolean | undefined, locale?: string) {
    return this.runConfirmed(providerId, confirmed, locale, (e, ctx) => requireCap(e.provider.triggerPipeline?.bind(e.provider), 'triggerPipeline')(input, ctx));
  }
  updateAnalysisIssuesConfirmed(providerId: string | undefined, input: UpdateAnalysisIssueInput, confirmed: boolean | undefined, locale?: string) {
    return this.runConfirmed(providerId, confirmed, locale, (e, ctx) => requireCap(e.provider.updateAnalysisIssues?.bind(e.provider), 'updateAnalysisIssues')(input, ctx));
  }
  retryDiagnosticItemConfirmed(providerId: string | undefined, repoPath: string, number: number, ref: string, confirmed: boolean | undefined, locale?: string) {
    return this.runConfirmed(providerId, confirmed, locale, (e, ctx) => requireCap(e.provider.retryDiagnosticItem?.bind(e.provider), 'retryDiagnosticItem')(repoPath, number, ref, ctx));
  }

  private enqueueApproval(record: PendingCodeApproval, title: string, body: string, confirmLabel: string, tone: 'primary' | 'danger', sessionId?: string): { approvalId: string } {
    const sink = this.deps.approvals?.();
    if (!sink) throw new AppError('CODE_HOSTING_APPROVAL_UNAVAILABLE', 'Inbox approvals are unavailable on this server', 503);
    sink.request({
      id: record.id, title, body,
      actions: [{ id: 'confirm', label: confirmLabel, tone }, { id: 'cancel', label: '取消', tone: 'neutral' }],
      expiresAt: new Date(record.createdAt + APPROVAL_TTL_MS).toISOString(),
      ...(sessionId ? { sessionId } : {}),
    });
    this.pendingApprovals.set(record.id, record);
    try {
      this.persistApprovals();
    } catch (error) {
      this.pendingApprovals.delete(record.id);
      try { sink.withdraw?.(record.id); } catch { /* ignore withdraw error */ }
      throw error;
    }
    return { approvalId: record.id };
  }

  requestReviewApproval(params: { providerId?: string; repoPath: string; number: number; input: SubmitReviewInput; sessionId?: string }): { approvalId: string } {
    const providerId = this.resolveProvider(params.providerId).id;
    const label = params.input.action === 'approve' ? '批准评审' : params.input.action === 'request_changes' ? '要求修改' : '撤回评审';
    const body = [`仓库：${params.repoPath} #${params.number}`, `动作：${params.input.action}`, ...(params.input.body ? [clipPreview(params.input.body)] : [])].join('\n');
    return this.enqueueApproval({ id: `review-${randomUUID().slice(0, 12)}`, kind: 'submit_review', providerId, repoPath: params.repoPath, number: params.number, status: 'pending', review: params.input, createdAt: Date.now() }, `${label}：${params.repoPath} #${params.number}`, body, `确认${label}`, params.input.action === 'request_changes' ? 'danger' : 'primary', params.sessionId);
  }

  requestMergeApproval(params: { providerId?: string; repoPath: string; number: number; input: MergeChangeRequestInput; sessionId?: string }): { approvalId: string } {
    const providerId = this.resolveProvider(params.providerId).id;
    const verb = params.input.enqueue ? '加入合并队列' : '合并';
    const body = [`仓库：${params.repoPath} #${params.number}`, ...(params.input.method ? [`方式：${params.input.method}`] : []), ...(params.input.commitMessage ? [clipPreview(params.input.commitMessage)] : [])].join('\n');
    return this.enqueueApproval({ id: `merge-${randomUUID().slice(0, 12)}`, kind: 'merge_cr', providerId, repoPath: params.repoPath, number: params.number, status: 'pending', merge: params.input, createdAt: Date.now() }, `${verb}：${params.repoPath} #${params.number}`, body, `确认${verb}`, 'danger', params.sessionId);
  }

  requestPipelineApproval(params: { providerId?: string; input: TriggerPipelineInput; sessionId?: string }): { approvalId: string } {
    const providerId = this.resolveProvider(params.providerId).id;
    const body = [`仓库：${params.input.repoPath}`, `分支：${params.input.branch}`, `流水线：${params.input.pipeline}`].join('\n');
    return this.enqueueApproval({ id: `pipe-${randomUUID().slice(0, 12)}`, kind: 'trigger_pipeline', providerId, repoPath: params.input.repoPath, status: 'pending', pipeline: params.input, createdAt: Date.now() }, `触发流水线：${params.input.pipeline}`, body, '确认触发', 'primary', params.sessionId);
  }

  requestCheckOperateApproval(params: { providerId?: string; repoPath: string; number: number; input: OperateCheckInput; sessionId?: string }): { approvalId: string } {
    const providerId = this.resolveProvider(params.providerId).id;
    const label = params.input.operationLabel || params.input.operationId || 'rerun';
    const body = [`仓库：${params.repoPath} #${params.number}`, `检查：${params.input.checkName || params.input.checkRunId}`, `动作：${label}`].join('\n');
    return this.enqueueApproval({ id: `check-${randomUUID().slice(0, 12)}`, kind: 'operate_check', providerId, repoPath: params.repoPath, number: params.number, status: 'pending', checkOp: params.input, createdAt: Date.now() }, `操作检查：${params.input.checkName || params.input.checkRunId}`, body, '确认执行', 'primary', params.sessionId);
  }

  async decideApproval(id: string, actionId: string): Promise<{ message?: LocalizedText }> {
    const pending = this.pendingApprovals.get(id);
    if (!pending || Date.now() - pending.createdAt > APPROVAL_TTL_MS) {
      if (pending) { this.pendingApprovals.delete(id); this.persistApprovals(); }
      throw new AppError('CODE_HOSTING_APPROVAL_EXPIRED', 'This code-hosting approval is no longer active. Create a new request.', 409);
    }
    if (pending.status === 'executing') {
      throw new AppError('CODE_HOSTING_APPROVAL_EXPIRED', 'This code-hosting approval was already started or interrupted before completion. Check the remote state before creating a new request.', 409);
    }
    if (actionId === 'cancel') {
      this.pendingApprovals.delete(id); this.persistApprovals();
      return { message: { 'zh-Hans': '已取消', en: 'Cancelled' } };
    }
    if (actionId !== 'confirm') throw new AppError('INVALID_ACTION', `Unknown approval action "${actionId}"`, 400);
    if (pending.kind === 'submit_review' && pending.number && pending.review) {
      pending.status = 'executing'; this.persistApprovals();
      await this.submitReviewConfirmed(pending.providerId, pending.repoPath, pending.number, pending.review, true);
      this.pendingApprovals.delete(id); this.persistApprovals();
      return { message: { 'zh-Hans': '已提交评审', en: 'Review submitted' } };
    }
    if (pending.kind === 'merge_cr' && pending.number && pending.merge) {
      pending.status = 'executing'; this.persistApprovals();
      const result = await this.mergeChangeRequestConfirmed(pending.providerId, pending.repoPath, pending.number, pending.merge, true);
      this.pendingApprovals.delete(id); this.persistApprovals();
      return { message: { 'zh-Hans': result.merged ? '已合并' : '已加入合并队列', en: result.merged ? 'Merged' : 'Enqueued for merge' } };
    }
    if (pending.kind === 'trigger_pipeline' && pending.pipeline) {
      pending.status = 'executing'; this.persistApprovals();
      await this.triggerPipelineConfirmed(pending.providerId, pending.pipeline, true);
      this.pendingApprovals.delete(id); this.persistApprovals();
      return { message: { 'zh-Hans': '已触发流水线', en: 'Pipeline triggered' } };
    }
    if (pending.kind === 'operate_check' && pending.number && pending.checkOp) {
      pending.status = 'executing'; this.persistApprovals();
      await this.operateCheckConfirmed(pending.providerId, pending.repoPath, pending.number, pending.checkOp, true);
      this.pendingApprovals.delete(id); this.persistApprovals();
      return { message: { 'zh-Hans': '已执行检查操作', en: 'Check operation executed' } };
    }
    throw new AppError('INVALID_INPUT', 'Malformed pending code-hosting approval', 400);
  }
}
