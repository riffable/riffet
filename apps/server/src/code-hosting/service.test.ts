import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CODE_HOSTING_BUDGET,
  CODE_HOSTING_TOOL_GROUP,
  type BranchInfo,
  type ChangeRequestDetail,
  type PluginApprovalRequest,
  type Session,
} from '../../../../packages/contracts/src/index.js';
import type { CodeHostingProvider } from '../../../../packages/plugin-api/src/index.js';
import { classifyRoute } from '../access/capabilities.js';
import { AppError } from '../errors.js';
import type { ProcessResult } from '../git/exec.js';
import { classifyLinkRoute } from '../links/policy.js';
import { GITHUB_PROVIDER_ID, GitHubCodeHostingProvider, matchGitHubRemote } from './github-provider.js';
import { registerCodeHostingRoutes } from './routes.js';
import { CodeHostingService, type RegisteredCodeHostingProvider } from './service.js';
import { CODE_HOSTING_UNTRUSTED_HEADER, createCodeHostingAgentTools } from './tools.js';

function proc(stdout: string, options: { stderr?: string; code?: number | null; spawnErrorCode?: string } = {}): ProcessResult {
  const stderr = options.stderr ?? '';
  return {
    code: options.code === undefined ? 0 : options.code,
    stdout,
    stderr,
    stdoutData: Buffer.from(stdout),
    stderrData: Buffer.from(stderr),
    timedOut: false,
    truncated: false,
    ...(options.spawnErrorCode ? { spawnErrorCode: options.spawnErrorCode } : {}),
  };
}

const sampleBranch: BranchInfo = {
  branch: 'feat/demo',
  head: 'abc123',
  upstream: 'origin/feat/demo',
  ahead: 0,
  behind: 0,
  remotes: ['origin'],
};

function makeDetail(overrides: Partial<ChangeRequestDetail> = {}): ChangeRequestDetail {
  return {
    id: 'team/repo#42',
    number: 42,
    providerId: 'acme.code/host',
    repoPath: 'team/repo',
    title: 'Add hosting layer',
    state: 'open',
    draft: false,
    sourceBranch: 'feat/demo',
    targetBranch: 'main',
    author: { username: 'alice' },
    reviewDecision: 'changes_requested',
    mergeable: false,
    checksState: 'failure',
    checksFailed: 1,
    unresolvedThreads: 2,
    webUrl: 'https://code.example.com/team/repo/mr/42',
    failedGates: [{ name: 'Security Scan', passed: false, reason: 'Blocked by policy' }],
    checks: [
      {
        id: 'chk-1',
        name: 'ci/unit',
        state: 'failure',
        url: 'https://code.example.com/checks/1',
        logAvailable: true,
        operations: [{ id: 'retry', label: 'Retry', description: 'Rerun failed job' }],
      },
    ],
    ...overrides,
  };
}

function makeCustomProvider(overrides: Partial<CodeHostingProvider> = {}): CodeHostingProvider {
  return {
    hosts: ['code.example.com'],
    capabilities: {
      repositories: true,
      changeRequests: true,
      createChangeRequest: true,
      reviewActions: true,
      mergeActions: true,
      checks: true,
      checkLogs: true,
      checkOperations: true,
      pipelines: true,
      codeAnalysis: true,
      diagnostics: true,
    },
    hints: { cliName: 'acme-cli', loginCommand: 'acme login', fixChecksHint: 'Use acme-cli logs' },
    accounts: vi.fn(async () => [{
      id: 'acme.code/host:alice',
      providerId: 'acme.code/host',
      providerTitle: { 'zh-Hans': 'Acme Code', en: 'Acme Code' },
      username: 'alice',
      status: 'ready' as const,
      hosts: ['code.example.com'],
      capabilities: { changeRequests: true },
    }]),
    matchRemote: vi.fn((url: string) => {
      const m = /code\.example\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url.trim());
      return m ? { host: 'code.example.com', repoPath: m[1]!, webUrl: `https://code.example.com/${m[1]}` } : null;
    }),
    listChangeRequests: vi.fn(async () => ({ items: [makeDetail()], hasMore: false })),
    getChangeRequest: vi.fn(async () => makeDetail()),
    getChangeRequestFiles: vi.fn(async () => []),
    getChangeRequestDiff: vi.fn(async () => [{ path: 'a.ts', patch: 'x'.repeat(CODE_HOSTING_BUDGET.toolTextChars + 5000) }]),
    listComments: vi.fn(async () => []),
    listChecks: vi.fn(async () => makeDetail().checks),
    createComment: vi.fn(async () => undefined),
    createChangeRequest: vi.fn(async () => makeDetail()),
    submitReview: vi.fn(async () => undefined),
    mergeChangeRequest: vi.fn(async () => ({ merged: true, message: 'Merged' })),
    bypassReview: vi.fn(async () => undefined),
    operateCheck: vi.fn(async () => ({ message: 'Retried' })),
    triggerPipeline: vi.fn(async () => ({ id: 'run-1', pipeline: 'build', status: 'running' })),
    updateAnalysisIssues: vi.fn(async () => undefined),
    retryDiagnosticItem: vi.fn(async () => ({ message: 'Retried gate' })),
    ...overrides,
  };
}

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'riffet-code-hosting-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('matchGitHubRemote', () => {
  it('parses SSH and HTTPS github.com remotes and rejects non-GitHub URLs', () => {
    expect(matchGitHubRemote('git@github.com:org/repo.git')).toEqual({
      host: 'github.com',
      repoPath: 'org/repo',
      webUrl: 'https://github.com/org/repo',
    });
    expect(matchGitHubRemote('https://github.com/org/repo.git')).toEqual({
      host: 'github.com',
      repoPath: 'org/repo',
      webUrl: 'https://github.com/org/repo',
    });
    expect(matchGitHubRemote('ssh://git@github.com:22/org/repo')).toEqual({
      host: 'github.com',
      repoPath: 'org/repo',
      webUrl: 'https://github.com/org/repo',
    });
    expect(matchGitHubRemote('git@code.example.com:team/repo.git')).toBeNull();
  });
});

describe('GitHubCodeHostingProvider', () => {
  it('handles unavailable, login_required and ready auth states', async () => {
    const controller = new AbortController();
    const ctx = { signal: controller.signal };

    const missing = new GitHubCodeHostingProvider({ runGh: async () => proc('', { code: null, spawnErrorCode: 'ENOENT', stderr: 'spawn gh ENOENT' }) });
    expect((await missing.accounts(ctx))[0]).toMatchObject({ status: 'unavailable', hints: { loginCommand: 'gh auth login' } });

    const loggedOut = new GitHubCodeHostingProvider({ runGh: async () => proc('', { code: 1, stderr: 'You are not logged into any GitHub hosts.' }) });
    expect((await loggedOut.accounts(ctx))[0]).toMatchObject({ status: 'login_required' });

    const ready = new GitHubCodeHostingProvider({ runGh: async () => proc('Logged in to github.com account octocat (keyring)') });
    expect((await ready.accounts(ctx))[0]).toMatchObject({ status: 'ready', username: 'octocat', id: `${GITHUB_PROVIDER_ID}:octocat` });
  });

  it('parses PR details, diffs and comments from gh CLI', async () => {
    const controller = new AbortController();
    const ctx = { signal: controller.signal };
    const runGh = vi.fn(async (args: string[]) => {
      if (args[1] === 'view' && args.some(a => a.includes('body,author,createdAt'))) {
        return proc(JSON.stringify({
          number: 7,
          url: 'https://github.com/org/repo/pull/7',
          title: 'Ship feature',
          state: 'OPEN',
          isDraft: false,
          headRefName: 'feat/demo',
          baseRefName: 'main',
          mergeable: 'MERGEABLE',
          reviewDecision: 'APPROVED',
          author: { login: 'octocat' },
          reviews: [{ state: 'APPROVED', author: { login: 'reviewer' } }],
          statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/check/1' }],
        }));
      }
      if (args[1] === 'diff') {
        return proc('diff --git a/foo.ts b/foo.ts\n--- a/foo.ts\n+++ b/foo.ts\n@@ -1 +1 @@\n-old\n+new\n');
      }
      if (args[1] === 'view' && args.includes('comments,reviews')) {
        return proc(JSON.stringify({
          comments: [{ id: 'c1', body: 'Looks good', author: { login: 'dev' } }],
          reviews: [{ id: 'r1', body: 'Approved note', author: { login: 'reviewer' } }],
        }));
      }
      return proc('');
    });
    const gh = new GitHubCodeHostingProvider({ runGh });
    const detail = await gh.getChangeRequest('org/repo', 'feat/demo', ctx);
    expect(detail).toMatchObject({
      number: 7,
      providerId: GITHUB_PROVIDER_ID,
      reviewDecision: 'approved',
      approvedBy: ['reviewer'],
      checksState: 'success',
      checksPassed: 1,
    });
    const diffs = await gh.getChangeRequestDiff('org/repo', 7, {}, ctx);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.path).toBe('foo.ts');
    const comments = await gh.listComments('org/repo', 7, ctx);
    expect(comments).toHaveLength(2);
  });

  it('filters non-http(s) URLs in PR and check payloads', async () => {
    const ctx = { signal: new AbortController().signal };
    const gh = new GitHubCodeHostingProvider({
      runGh: async () => proc(JSON.stringify({
        number: 9,
        url: 'javascript:alert(1)',
        title: 'XSS URL test',
        state: 'OPEN',
        isDraft: false,
        headRefName: 'feat/xss',
        baseRefName: 'main',
        author: { login: 'mallory', avatarUrl: 'data:text/html,<script>alert(1)</script>' },
        statusCheckRollup: [
          { name: 'bad', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'javascript:alert(2)' },
          { name: 'good', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/org/repo/runs/1' },
        ],
      })),
    });
    const detail = await gh.getChangeRequest('org/repo', 9, ctx);
    expect(detail?.webUrl).toBe('');
    expect(detail?.author.avatarUrl).toBeUndefined();
    expect(detail?.checks[0]?.url).toBeUndefined();
    expect(detail?.checks[1]?.url).toBe('https://github.com/org/repo/runs/1');
  });

  it('defends gh CLI arguments against flag injection and control characters', async () => {
    const ctx = { signal: new AbortController().signal };
    const calls: string[][] = [];
    const gh = new GitHubCodeHostingProvider({
      runGh: async args => {
        calls.push(args);
        if (args[0] === 'search') return proc('[]');
        if (args[0] === 'pr' && args[1] === 'view') {
          return proc(JSON.stringify({ number: 1, url: 'https://github.com/org/repo/pull/1', title: 'T', state: 'OPEN', headRefName: 'feat/a', baseRefName: 'main' }));
        }
        return proc('');
      },
    });

    await gh.listChangeRequests({ query: '-author:bot fix' }, ctx);
    expect(calls[0]!.slice(-2)).toEqual(['--', '-author:bot fix']);

    await gh.submitReview('org/repo', 1, { action: 'approve', body: '--request-changes' }, ctx);
    expect(calls[1]).toContain('--body=--request-changes');
    expect(calls[1]!.slice(-2)).toEqual(['--', '1']);

    await gh.mergeChangeRequest('org/repo', 1, { squash: true, commitMessage: '--delete-branch' }, ctx);
    expect(calls[2]).toContain('--subject=--delete-branch');

    await gh.createChangeRequest({ repoPath: 'org/repo', title: '-weird title', sourceBranch: 'feat/a', targetBranch: 'main', description: '--draft' }, ctx);
    expect(calls[3]).toContain('--title=-weird title');
    expect(calls[3]).toContain('--body=--draft');

    await expect(gh.getChangeRequest('org/repo', '--help', ctx)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(gh.getChangeRequest('-org/repo', 1, ctx)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(gh.getChangeRequest('org/repo\n', 1, ctx)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(gh.getChangeRequestDiff('org/repo', 1, {}, ctx)).resolves.toEqual([]);
    await expect(gh.listChangeRequests({ query: 'bad\nquery' }, ctx)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(gh.createChangeRequest({ repoPath: 'org/repo', title: 'T', sourceBranch: '-bad' }, ctx)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('CodeHostingService', () => {
  it('prefers external providers over built-in GitHub and hides unready built-in GitHub in global state', async () => {
    const controller = new AbortController();
    const customProvider = makeCustomProvider();
    const customEntry: RegisteredCodeHostingProvider = {
      owner: 'acme.code',
      id: 'acme.code/host',
      title: { 'zh-Hans': 'Acme Code', en: 'Acme Code' },
      provider: customProvider,
      signal: controller.signal,
    };
    const service = new CodeHostingService({
      providers: () => [customEntry],
      builtinGitHub: new GitHubCodeHostingProvider({ runGh: async () => proc('', { code: 1, stderr: 'not logged in' }) }),
      listRemotes: async () => [
        { name: 'backup', url: 'git@github.com:org/repo.git' },
        { name: 'origin', url: 'git@code.example.com:team/repo.git' },
      ],
    });

    const state = await service.state({ refresh: true });
    expect(state.providers.map(p => p.id)).toEqual(['acme.code/host']);
    expect(state.accounts.map(a => a.providerId)).toEqual(['acme.code/host']);

    const { binding } = await service.resolveProjectBinding('/tmp/project');
    expect(binding).toMatchObject({ providerId: 'acme.code/host', host: 'code.example.com', repoPath: 'team/repo', remoteName: 'origin' });

    const status = await service.pullRequestForProject('/tmp/project', sampleBranch);
    expect(status.provider).toMatchObject({ id: 'acme.code/host', cliName: 'acme-cli', loginCommand: 'acme login', fixChecksHint: 'Use acme-cli logs' });
    expect(status.pullRequest).toMatchObject({
      number: 42,
      providerId: 'acme.code/host',
      repoPath: 'team/repo',
      unresolvedThreads: 2,
      failedGates: [{ name: 'Security Scan', reason: 'Blocked by policy' }],
      checks: {
        state: 'failure',
        items: [{ id: 'chk-1', name: 'ci/unit', state: 'failure', logAvailable: true, operations: [{ id: 'retry', label: 'Retry', description: 'Rerun failed job' }] }],
      },
    });
  });

  it('enforces explicit confirmation on all high-risk writes', async () => {
    const controller = new AbortController();
    const provider = makeCustomProvider();
    const service = new CodeHostingService({
      providers: () => [{ owner: 'acme.code', id: 'acme.code/host', title: { 'zh-Hans': 'Acme', en: 'Acme' }, provider, signal: controller.signal }],
    });

    await expect(service.createChangeRequestConfirmed(undefined, { repoPath: 'team/repo', title: 'T', sourceBranch: 'a' }, false)).rejects.toMatchObject({ code: 'CODE_HOSTING_CONFIRM_REQUIRED' });
    await expect(service.submitReviewConfirmed(undefined, 'team/repo', 1, { action: 'approve' }, false)).rejects.toMatchObject({ code: 'CODE_HOSTING_CONFIRM_REQUIRED' });
    await expect(service.mergeChangeRequestConfirmed(undefined, 'team/repo', 1, {}, false)).rejects.toMatchObject({ code: 'CODE_HOSTING_CONFIRM_REQUIRED' });
    await expect(service.bypassReviewConfirmed(undefined, 'team/repo', 1, { commitId: 'abc' }, false)).rejects.toMatchObject({ code: 'CODE_HOSTING_CONFIRM_REQUIRED' });
    await expect(service.operateCheckConfirmed(undefined, 'team/repo', 1, { checkRunId: 'c1' }, false)).rejects.toMatchObject({ code: 'CODE_HOSTING_CONFIRM_REQUIRED' });
    await expect(service.triggerPipelineConfirmed(undefined, { repoPath: 'team/repo', branch: 'main', pipeline: 'build' }, false)).rejects.toMatchObject({ code: 'CODE_HOSTING_CONFIRM_REQUIRED' });
    await expect(service.updateAnalysisIssuesConfirmed(undefined, { repoPath: 'team/repo', issueIds: ['i1'], action: 'wont_fix' }, false)).rejects.toMatchObject({ code: 'CODE_HOSTING_CONFIRM_REQUIRED' });
    await expect(service.retryDiagnosticItemConfirmed(undefined, 'team/repo', 1, 'ref-1', false)).rejects.toMatchObject({ code: 'CODE_HOSTING_CONFIRM_REQUIRED' });

    expect(provider.mergeChangeRequest).not.toHaveBeenCalled();
    await service.mergeChangeRequestConfirmed(undefined, 'team/repo', 1, { squash: true }, true);
    expect(provider.mergeChangeRequest).toHaveBeenCalledTimes(1);
  });

  it('persists pending approvals across service restarts and executes on confirm', async () => {
    const stateDir = makeTempDir();
    const controller = new AbortController();
    const provider = makeCustomProvider();
    const entry: RegisteredCodeHostingProvider = { owner: 'acme.code', id: 'acme.code/host', title: { 'zh-Hans': 'Acme', en: 'Acme' }, provider, signal: controller.signal };
    const requests: PluginApprovalRequest[] = [];

    const first = new CodeHostingService({
      stateDir,
      providers: () => [entry],
      approvals: () => ({ request: req => requests.push(req) }),
    });
    const { approvalId } = first.requestMergeApproval({ providerId: 'acme.code/host', repoPath: 'team/repo', number: 42, input: { squash: true }, sessionId: 'sess-1' });
    expect(requests).toHaveLength(1);
    expect(provider.mergeChangeRequest).not.toHaveBeenCalled();
    first.stop();

    // Simulate server restart by constructing a new CodeHostingService pointing at the same stateDir.
    const second = new CodeHostingService({ stateDir, providers: () => [entry] });
    const decided = await second.decideApproval(approvalId, 'confirm');
    expect(decided.message?.en).toBe('Merged');
    expect(provider.mergeChangeRequest).toHaveBeenCalledWith('team/repo', 42, { squash: true }, expect.any(Object));
    await expect(second.decideApproval(approvalId, 'confirm')).rejects.toMatchObject({ code: 'CODE_HOSTING_APPROVAL_EXPIRED' });
    second.stop();
  });

  it('wires MCP tools with untrusted header, truncation and approval gating', async () => {
    const stateDir = makeTempDir();
    const controller = new AbortController();
    const provider = makeCustomProvider();
    const requests: PluginApprovalRequest[] = [];
    const service = new CodeHostingService({
      stateDir,
      providers: () => [{ owner: 'acme.code', id: 'acme.code/host', title: { 'zh-Hans': 'Acme', en: 'Acme' }, provider, signal: controller.signal }],
      approvals: () => ({ request: req => requests.push(req) }),
    });
    const tools = createCodeHostingAgentTools(service);
    const enabledSession = { id: 's1', toolGroups: [CODE_HOSTING_TOOL_GROUP] } as unknown as Session;
    const disabledSession = { id: 's2', toolGroups: [] } as unknown as Session;

    expect(tools.allowed(enabledSession)).toBe(true);
    expect(tools.allowed(disabledSession)).toBe(false);

    const diffRes = await tools.call(enabledSession, 'code_mr_diff', { repo: 'team/repo', number: 42 });
    const diffText = diffRes.content[0]!.type === 'text' ? diffRes.content[0]!.text : '';
    expect(diffText.startsWith(CODE_HOSTING_UNTRUSTED_HEADER)).toBe(true);
    expect(diffText).toContain('truncated at');

    await tools.call(enabledSession, 'code_mr_comment', { repo: 'team/repo', number: 42, body: 'LGTM note' });
    expect(provider.createComment).toHaveBeenCalledWith('team/repo', 42, { body: 'LGTM note' }, expect.any(Object));

    const reviewRes = await tools.call(enabledSession, 'code_request_review', { repo: 'team/repo', number: 42, action: 'approve' });
    expect(reviewRes.content[0]!.type === 'text' ? reviewRes.content[0]!.text : '').toContain('approval_requested');
    expect(provider.submitReview).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    service.stop();
  });

  it('does not leave orphan approval records when sink rejects the request', () => {
    const stateDir = makeTempDir();
    const provider = makeCustomProvider();
    const service = new CodeHostingService({
      stateDir,
      providers: () => [{ owner: 'acme.code', id: 'acme.code/host', title: { 'zh-Hans': 'Acme', en: 'Acme' }, provider, signal: new AbortController().signal }],
      approvals: () => ({
        request: () => { throw new AppError('PLUGIN_APPROVAL_LIMIT', 'limit reached', 429); },
      }),
    });

    expect(() => service.requestMergeApproval({
      repoPath: 'team/repo',
      number: 42,
      input: { squash: true },
    })).toThrow(/limit reached/);

    const persistedPath = path.join(stateDir, 'code-hosting-approvals.json');
    expect(() => readFileSync(persistedPath, 'utf8')).toThrow();
    service.stop();
  });

  it('pins the resolved providerId when enqueueing approvals to prevent provider drift', async () => {
    const controller = new AbortController();
    const firstProvider = makeCustomProvider();
    const secondProvider = makeCustomProvider();
    let entries: RegisteredCodeHostingProvider[] = [
      { owner: 'first', id: 'first/host', title: { 'zh-Hans': 'First', en: 'First' }, provider: firstProvider, signal: controller.signal },
    ];
    const requests: PluginApprovalRequest[] = [];
    const service = new CodeHostingService({
      providers: () => entries,
      approvals: () => ({ request: req => requests.push(req) }),
    });

    const { approvalId } = service.requestMergeApproval({ repoPath: 'team/repo', number: 42, input: { squash: true } });
    // Prepend another provider before the user confirms; execution must still target `first/host`.
    entries = [
      { owner: 'second', id: 'second/host', title: { 'zh-Hans': 'Second', en: 'Second' }, provider: secondProvider, signal: controller.signal },
      ...entries,
    ];

    await service.decideApproval(approvalId, 'confirm');
    expect(firstProvider.mergeChangeRequest).toHaveBeenCalledTimes(1);
    expect(secondProvider.mergeChangeRequest).not.toHaveBeenCalled();
    service.stop();
  });

  it('marks approvals executing before remote writes and refuses to replay interrupted executing records', async () => {
    const stateDir = makeTempDir();
    const provider = makeCustomProvider({
      mergeChangeRequest: vi.fn(async () => { throw new Error('network timeout after send'); }),
    });
    const entry: RegisteredCodeHostingProvider = { owner: 'acme.code', id: 'acme.code/host', title: { 'zh-Hans': 'Acme', en: 'Acme' }, provider, signal: new AbortController().signal };
    const first = new CodeHostingService({
      stateDir,
      providers: () => [entry],
      approvals: () => ({ request: () => undefined }),
    });

    const { approvalId } = first.requestMergeApproval({ providerId: entry.id, repoPath: 'team/repo', number: 42, input: { squash: true } });
    await expect(first.decideApproval(approvalId, 'confirm')).rejects.toThrow('network timeout after send');
    const persisted = JSON.parse(readFileSync(path.join(stateDir, 'code-hosting-approvals.json'), 'utf8')) as Array<{ id: string; status?: string }>;
    expect(persisted).toEqual([expect.objectContaining({ id: approvalId, status: 'executing' })]);
    first.stop();

    // After restart, an `executing` approval must not replay automatically.
    const replayProvider = makeCustomProvider();
    const second = new CodeHostingService({
      stateDir,
      providers: () => [{ ...entry, provider: replayProvider }],
    });
    await expect(second.decideApproval(approvalId, 'confirm')).rejects.toMatchObject({ code: 'CODE_HOSTING_APPROVAL_EXPIRED' });
    expect(replayProvider.mergeChangeRequest).not.toHaveBeenCalled();
    second.stop();

    // Also handle manually seeded executing state.
    writeFileSync(path.join(stateDir, 'code-hosting-approvals.json'), JSON.stringify([{
      id: 'merge-seed',
      kind: 'merge_cr',
      providerId: entry.id,
      repoPath: 'team/repo',
      number: 7,
      status: 'executing',
      merge: { squash: true },
      createdAt: Date.now(),
    }]));
    const third = new CodeHostingService({
      stateDir,
      providers: () => [{ ...entry, provider: replayProvider }],
    });
    await expect(third.decideApproval('merge-seed', 'confirm')).rejects.toMatchObject({ code: 'CODE_HOSTING_APPROVAL_EXPIRED' });
    expect(replayProvider.mergeChangeRequest).not.toHaveBeenCalled();
    third.stop();
  });

  it('continues matching remaining providers when one matchRemote throws', async () => {
    const controller = new AbortController();
    const broken = makeCustomProvider({ matchRemote: vi.fn(() => { throw new Error('boom'); }) });
    const working = makeCustomProvider();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const service = new CodeHostingService({
        providers: () => [
          { owner: 'broken', id: 'broken/host', title: { 'zh-Hans': 'Broken', en: 'Broken' }, provider: broken, signal: controller.signal },
          { owner: 'acme.code', id: 'acme.code/host', title: { 'zh-Hans': 'Acme', en: 'Acme' }, provider: working, signal: controller.signal },
        ],
        listRemotes: async () => [{ name: 'origin', url: 'git@code.example.com:team/repo.git' }],
      });
      const { binding } = await service.resolveProjectBinding('/tmp/project');
      expect(binding?.providerId).toBe('acme.code/host');
      service.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('invalidates cached accounts immediately and drops stale in-flight listAccounts responses', async () => {
    const controller = new AbortController();
    let onChanged: (() => void) | undefined;
    let resolveSlow!: (value: Awaited<ReturnType<CodeHostingProvider['accounts']>>) => void;
    const provider = makeCustomProvider({
      accounts: vi.fn()
        .mockImplementationOnce(() => new Promise(resolve => { resolveSlow = resolve; }))
        .mockResolvedValueOnce([{
          id: 'acme.code/host:bob',
          providerId: 'acme.code/host',
          providerTitle: { 'zh-Hans': 'Acme', en: 'Acme' },
          username: 'bob',
          status: 'ready',
          hosts: ['code.example.com'],
          capabilities: { changeRequests: true },
        }]),
    });
    const service = new CodeHostingService({
      providers: () => [{ owner: 'acme.code', id: 'acme.code/host', title: { 'zh-Hans': 'Acme', en: 'Acme' }, provider, signal: controller.signal }],
      builtinGitHub: new GitHubCodeHostingProvider({ runGh: async () => proc('', { code: 1, stderr: 'not logged in' }) }),
      onProvidersChanged: listener => { onChanged = listener; return () => { onChanged = undefined; }; },
    });

    const staleCall = service.listAccounts({ refresh: true });
    onChanged?.();
    resolveSlow([{
      id: 'acme.code/host:alice',
      providerId: 'acme.code/host',
      providerTitle: { 'zh-Hans': 'Acme', en: 'Acme' },
      username: 'alice',
      status: 'ready',
      hosts: ['code.example.com'],
      capabilities: { changeRequests: true },
    }]);
    await staleCall;

    // Stale result must not populate the cache; next call must refetch fresh `bob`.
    const fresh = await service.listAccounts();
    expect(fresh.map(a => a.username)).toEqual(['bob']);
    expect(provider.accounts).toHaveBeenCalledTimes(2);
    service.stop();
  });
});

describe('code-hosting REST routes and access/link policies', () => {
  it('accepts Web providerId/repoPath fields and rejects invalid payloads on write routes', async () => {
    const provider = makeCustomProvider();
    const service = new CodeHostingService({
      providers: () => [{ owner: 'acme.code', id: 'acme.code/host', title: { 'zh-Hans': 'Acme', en: 'Acme' }, provider, signal: new AbortController().signal }],
    });
    const app = Fastify();
    app.setErrorHandler((error, _req, reply) => {
      if (error instanceof AppError) {
        void reply.code(error.statusCode).send({ error: { code: error.code, message: error.message } });
        return;
      }
      void reply.code(500).send({ error: { code: 'INTERNAL', message: String(error) } });
    });
    registerCodeHostingRoutes(app, { codeHosting: service, getProject: id => id });
    await app.ready();

    try {
      // Valid Web payloads using providerId + repoPath
      expect((await app.inject({
        method: 'POST',
        url: '/api/code-hosting/change-requests',
        payload: { providerId: 'acme.code/host', repoPath: 'team/repo', title: 'New MR', sourceBranch: 'feat/x', confirmed: true },
      })).statusCode).toBe(200);
      expect(provider.createChangeRequest).toHaveBeenCalledWith(expect.objectContaining({ repoPath: 'team/repo', title: 'New MR', sourceBranch: 'feat/x' }), expect.any(Object));

      expect((await app.inject({
        method: 'POST',
        url: '/api/code-hosting/change-request/review',
        payload: { providerId: 'acme.code/host', repoPath: 'team/repo', number: 42, action: 'approve', confirmed: true },
      })).statusCode).toBe(200);

      expect((await app.inject({
        method: 'POST',
        url: '/api/code-hosting/change-request/bypass',
        payload: { providerId: 'acme.code/host', repoPath: 'team/repo', number: 42, commitId: 'abc123', confirmed: true },
      })).statusCode).toBe(200);

      expect((await app.inject({
        method: 'POST',
        url: '/api/code-hosting/repo/pipeline-run',
        payload: { providerId: 'acme.code/host', repoPath: 'team/repo', branch: 'main', pipeline: 'build', confirmed: true },
      })).statusCode).toBe(200);

      expect((await app.inject({
        method: 'POST',
        url: '/api/code-hosting/change-request/checks/operate',
        payload: { providerId: 'acme.code/host', repoPath: 'team/repo', number: 42, checkRunId: 'chk-1', confirmed: true },
      })).statusCode).toBe(200);

      expect((await app.inject({
        method: 'POST',
        url: '/api/code-hosting/change-request/diagnostics/retry',
        payload: { providerId: 'acme.code/host', repoPath: 'team/repo', number: 42, ref: 'gate-1', confirmed: true },
      })).statusCode).toBe(200);

      // Invalid payloads must fail with 400 INVALID_INPUT
      const badCases = [
        { url: '/api/code-hosting/change-requests', payload: { providerId: 'acme.code/host', repoPath: 'team/repo', sourceBranch: 'feat/x', confirmed: true } },
        { url: '/api/code-hosting/change-request/review', payload: { providerId: 'acme.code/host', repoPath: 'team/repo', number: 42, action: 'lgtm', confirmed: true } },
        { url: '/api/code-hosting/change-request/bypass', payload: { providerId: 'acme.code/host', repoPath: 'team/repo', number: 42, confirmed: true } },
        { url: '/api/code-hosting/repo/pipeline-run', payload: { providerId: 'acme.code/host', repoPath: 'team/repo', branch: 'main', confirmed: true } },
        { url: '/api/code-hosting/change-request/checks/operate', payload: { providerId: 'acme.code/host', repoPath: 'team/repo', number: 42, confirmed: true } },
        { url: '/api/code-hosting/change-request/diagnostics/retry', payload: { providerId: 'acme.code/host', repoPath: 'team/repo', number: 42, confirmed: true } },
        { url: '/api/code-hosting/change-request/file-viewed', payload: { providerId: 'acme.code/host', repoPath: 'team/repo', number: 42, path: 'a.ts', viewed: 'yes' } },
        { url: '/api/code-hosting/change-request/review', payload: { providerId: 'acme.code/host', repoPath: 'team/repo', number: 42, action: 'approve', confirmed: 'true' } },
      ];
      for (const bad of badCases) {
        const res = await app.inject({ method: 'POST', url: bad.url, payload: bad.payload });
        expect(res.statusCode, `${bad.url} ${JSON.stringify(bad.payload)}`).toBe(400);
        expect(res.json().error.code).toBe('INVALID_INPUT');
      }
    } finally {
      await app.close();
      service.stop();
    }
  });

  it('requires read/admin capabilities and denies link forwarding for /api/projects/:id/hosting/*', () => {
    expect(classifyRoute('GET', '/api/projects/:id/hosting/binding')).toBe('read');
    expect(classifyRoute('POST', '/api/projects/:id/hosting/checks/operate')).toBe('admin');
    expect(classifyRoute('POST', '/api/projects/:id/hosting/other')).toBe('admin');
    expect(classifyLinkRoute('GET', '/api/projects/:id/hosting/binding')).toBe('deny');
    expect(classifyLinkRoute('POST', '/api/projects/:id/hosting/checks/operate')).toBe('deny');
  });
});
