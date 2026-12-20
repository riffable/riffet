import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:os';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { SERVER_BUDGET } from '@riffet/contracts';
import type { ChangesClient, ChangesDiff } from '../changes/client.js';
import { changedSymbols } from '../changes/symbols.js';
import { WorkspaceIndexEngine } from '../workspace/index-engine.js';
import { shellQuote } from './source-update.js';
import { UsageError } from './ui.js';

export interface ChangesCommandContext {
  client: ChangesClient;
  workspaceId: string;
  stateDir: string;
}

function commandKey(argv: string[]): string {
  const encoded = JSON.stringify(argv);
  if (!argv[0] || argv.some(arg => arg.includes('\0')) || Buffer.byteLength(encoded) > SERVER_BUDGET.processArgvBytes) {
    throw new UsageError('Give a test program and its arguments after --');
  }
  return createHash('sha256').update(encoded).digest('hex');
}

function output(value: unknown): void {
  process.stdout.write(JSON.stringify(value) + '\n');
}

type TestExecutionError = 'command_start_failed' | 'background_processes';
type TestExecution = { exitCode: number | null; signal: NodeJS.Signals | null; elapsedMs: number; executionError?: TestExecutionError };

/** The caller explicitly supplies argv. Output stays on stderr and the isolated directory is kept. */
async function execute(argv: string[], cwd: string): Promise<TestExecution> {
  const { OLDPWD: _previousDirectory, INIT_CWD: _initialDirectory, ...env } = process.env;
  const started = performance.now();
  return await new Promise(resolve => {
    let interrupted: NodeJS.Signals | null = null;
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd, env: { ...env, PWD: cwd }, detached: true, shell: false,
      stdio: ['ignore', process.stderr, process.stderr],
    });
    const stop = (signal: NodeJS.Signals) => {
      interrupted ??= signal;
      const pid = child.pid;
      if (pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-pid, signal); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(signal);
        }
      }
    };
    const interrupt = () => stop('SIGINT');
    const terminate = () => stop('SIGTERM');
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null, executionError?: TestExecutionError) => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      resolve({
        exitCode: interrupted ? null : exitCode, signal: interrupted ?? signal,
        elapsedMs: Math.round(performance.now() - started), ...(executionError ? { executionError } : {}),
      });
    };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    child.once('error', () => finish(null, null, 'command_start_failed'));
    child.once('exit', (exitCode, signal) => {
      let background: TestExecutionError | undefined;
      if (child.pid) {
        try { process.kill(-child.pid, 0); background = 'background_processes'; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') background = 'background_processes'; }
      }
      finish(exitCode, signal, background);
    });
  });
}

export async function runVersionTest(context: ChangesCommandContext, revisionId: string, argv: string[]): Promise<void> {
  const { client, stateDir, workspaceId } = context;
  const command = commandKey(argv);
  const attempt = randomUUID();
  const fork = await client.request({
    op: 'fork', workspaceId, revisionId, requestId: `${attempt}:fork`, name: 'test',
  });
  const branchId = (fork.branch as { id?: unknown } | undefined)?.id;
  if (typeof branchId !== 'string' || !/^[a-f0-9-]{36}$/.test(branchId)) throw new Error('Invalid Changes branch receipt');
  const cleanup = `riffet --state-dir ${shellQuote(stateDir)} changes drop ${branchId} --discard`;
  const branch = { workspaceId, revisionId, branchId, commandKey: command };
  let root: string | undefined;
  let execution: TestExecution | undefined;
  try {
    const materialized = await client.request({ op: 'materialize', workspaceId, branchId, requestId: `${attempt}:materialize` });
    if (typeof materialized.root !== 'string' || materialized.revisionId !== revisionId || materialized.branchId !== branchId) {
      throw new Error('Invalid Changes materialization receipt');
    }
    const expected = join(await realpath(stateDir), 'changes', 'materialized', branchId);
    root = await realpath(materialized.root);
    if (root !== expected) throw new Error('Changes materialized the test outside its branch directory');
    process.stderr.write(`Test directory: ${root}\nCleanup: ${cleanup}\n`);
    const checkId = `${attempt}:check`;
    const preflight = await client.request({ op: 'check_test', ...branch, requestId: checkId });
    if (preflight.versionCheck !== 'same') {
      output({ status: 'unverified', reason: preflight.reason ?? 'preflight_mismatch', versionCheck: preflight.versionCheck, revisionId, branchId, root, cleanup });
      process.exitCode = 1;
      return;
    }
    execution = await execute(argv, root);
    const requestId = `${attempt}:result`;
    const record = await client.request({
      op: 'record_test', ...branch, requestId, checkId,
      ...execution,
    }).catch(async () => {
      const known = await client.request({ op: 'lookup_request', workspaceId, requestId });
      if (!known.revision) throw new Error('Could not save the test result');
      return known;
    });
    const revision = record.revision as { id?: string; createdAt?: string; meta?: { test?: Record<string, unknown> } } | undefined;
    const test = revision?.meta?.test;
    if (!revision?.id || !test || test.revisionId !== revisionId || test.branchId !== branchId || test.commandKey !== command) {
      throw new Error('Invalid Changes test receipt');
    }
    output({ id: revision.id, recordedAt: revision.createdAt, ...test, root, cleanup });
    process.exitCode = test.status === 'passed' ? 0
      : execution.signal ? 128 + constants.signals[execution.signal]
        : execution.exitCode || 1;
  } catch (error) {
    output({
      status: 'unverified', reason: execution ? 'test_receipt_unavailable' : 'test_setup_unavailable',
      revisionId, branchId, root, cleanup,
      ...(execution ? { exitCode: execution.exitCode, signal: execution.signal } : {}),
    });
    throw error;
  }
}

export async function versionTestResults(context: ChangesCommandContext, argv: string[], cursor?: string): Promise<void> {
  const { client, workspaceId } = context;
  output(await client.request({ op: 'test_history', workspaceId, commandKey: commandKey(argv), cursor }));
}

export async function changesSincePass(
  context: ChangesCommandContext,
  revisionId: string,
  argv: string[],
  options: { path?: string; cursor?: string; testResult?: string },
): Promise<void> {
  const { client, workspaceId, stateDir } = context;
  if (options.cursor && !options.testResult) throw new UsageError('Use --test-result with the receipt from the first comparison page');
  const history = await client.request({
    op: 'test_history', workspaceId, commandKey: commandKey(argv), passedOnly: true, limit: 1, resultId: options.testResult,
  });
  const baseline = (history.results as Array<{ id: string; recordedAt: string; test: { revisionId: string } }> | undefined)?.[0];
  if (!baseline) {
    output({ status: 'unknown', reason: 'no_passing_test', revisionId, retentionBoundary: history.retentionBoundary });
    return;
  }
  const diff = await client.request({
    op: 'diff', workspaceId, revisionId, baseId: baseline.id, path: options.path, cursor: options.cursor,
  });
  let symbols;
  if (options.path) {
    const index = new WorkspaceIndexEngine({ stateDir, ephemeral: true });
    try { symbols = await changedSymbols(diff as ChangesDiff, (path, text) => index.outlineText(path, text)); }
    finally { await index.close(); }
  }
  output({
    status: diff.complete === false ? 'partial' : 'compared', revisionId, testResultId: baseline.id,
    testedRevisionId: baseline.test.revisionId, testedAt: baseline.recordedAt,
    diff: { ...diff, ...(options.path ? { symbols: symbols ?? null } : {}) },
  });
}
