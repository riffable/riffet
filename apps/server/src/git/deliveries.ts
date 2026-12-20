import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { CHANGES_BUDGET, type Project, type WorkflowDeliveryIdentity, type WorkflowDeliveryImage } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { isProtectedProjectPath, isSecretPath, isWithin } from '../workspace/scope.js';
import { runProcess, type ProcessOptions, type ProcessResult } from './exec.js';
import { GIT_ENV, MAX_CHECKPOINT_FILES, MAX_DIFF_BYTES, MB, gitError, literalPath, parseStatus, type GitHost, type Repo } from './shared.js';

type GitOptions = Pick<ProcessOptions, 'input' | 'timeoutMs' | 'maxOutputBytes' | 'env'>;
export type DeliveryGit = (args: string[], options?: GitOptions) => Promise<ProcessResult>;
export type TreeChange = { path: string; beforeMode: string; afterMode: string; before: string; after: string; status: string };
export interface DeliveryCheckout {
  source: Repo;
  target: Repo;
  objects: string;
}
export interface DeliveryCapture {
  identity: WorkflowDeliveryIdentity;
  complete: boolean;
  entries: TreeChange[];
  files: WorkflowDeliveryImage[];
  run: DeliveryGit;
  directory: string;
  index: string;
  indexPath: string;
  recheck(): Promise<void>;
}

export const deliveryConflict = (message: string) => new AppError('DELIVERY_STALE', message, 409);

export async function checked(run: DeliveryGit, args: string[], options?: GitOptions): Promise<ProcessResult> {
  const result = await run(args, options);
  if (result.code !== 0 || result.truncated) throw gitError(result, args[0]!);
  return result;
}

export function deliveryGit(repo: Repo, env?: NodeJS.ProcessEnv): DeliveryGit {
  return (args, options) => runProcess('git', args, {
    cwd: repo.root, timeoutMs: 60_000, ...options, env: { ...GIT_ENV, GIT_NO_REPLACE_OBJECTS: '1', ...env, ...options?.env },
  });
}

export async function deliveryCheckout(host: GitHost, origin: Project, worktree: Project): Promise<DeliveryCheckout> {
  const [target, source] = await Promise.all([host.repo(origin), host.repo(worktree)]);
  const gitPath = async (repo: Repo, flag: string, argument?: string) => {
    const result = await checked(deliveryGit(repo), ['rev-parse', '--path-format=absolute', flag, ...(argument ? [argument] : [])]);
    return realpath(result.stdout.trim());
  };
  const [common, sourceCommon, objects] = await Promise.all([
    gitPath(target, '--git-common-dir'), gitPath(source, '--git-common-dir'), gitPath(source, '--git-path', 'objects'),
  ]);
  if (common !== sourceCommon || target.root === source.root) {
    throw new AppError('WORKTREE_NOT_FOUND', 'These projects are not worktrees of the same repository', 422);
  }
  return { source, target, objects };
}

export async function branchHead(run: DeliveryGit): Promise<{ branch: string; head: string }> {
  const [branch, head] = await Promise.all([
    run(['symbolic-ref', '--quiet', 'HEAD']),
    checked(run, ['rev-parse', '--verify', 'HEAD^{commit}']),
  ]);
  const prefix = 'refs/heads/';
  const name = branch.stdout.trim();
  if (branch.code !== 0 || branch.truncated || !name.startsWith(prefix) || name.length === prefix.length) {
    throw deliveryConflict('The checkout must be on a local branch');
  }
  return { branch: name.slice(prefix.length), head: head.stdout.trim() };
}

export async function deliveryIndex(run: DeliveryGit): Promise<string> {
  return (await checked(run, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).stdout.trim();
}

async function checkIndexFile(file: string): Promise<void> {
  const info = await lstat(file);
  if (!info.isFile() || info.size > CHANGES_BUDGET.captureBytes) {
    throw new AppError('INCOMPLETE_DELIVERY', 'The Git index cannot be captured within the delivery budget', 409);
  }
}

export async function indexDigest(file: string): Promise<string> {
  await checkIndexFile(file);
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk as Buffer);
  return digest.digest('hex');
}

export async function ensureIdleCheckout(run: DeliveryGit): Promise<void> {
  const gitDir = (await checked(run, ['rev-parse', '--absolute-git-dir'])).stdout.trim();
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
    const exists = await lstat(path.join(gitDir, marker)).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (exists) throw new AppError('GIT_OPERATION_IN_PROGRESS', 'Finish or abort the current Git operation first', 409);
  }
}

export function gitPathsFromResult(result: ProcessResult): string[] {
  if (!Buffer.from(result.stdout).equals(result.stdoutData)) {
    throw new AppError('UNSUPPORTED_DELIVERY_PATH', 'A repository path cannot be represented as UTF-8', 409);
  }
  return result.stdout.split('\0').filter(Boolean);
}

export async function changedTree(run: DeliveryGit, from: string, to: string): Promise<TreeChange[]> {
  const result = await checked(run, ['diff-tree', '-r', '--no-commit-id', '--raw', '-z', '--no-renames', '--no-abbrev', from, to], { maxOutputBytes: 8 * MB });
  const parts = gitPathsFromResult(result);
  const entries: TreeChange[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const [beforeMode, afterMode, before, after, status] = parts[i]!.slice(1).split(' ');
    const file = parts[i + 1];
    if (!beforeMode || !afterMode || !before || !after || !status || !file) {
      throw new AppError('INCOMPLETE_DELIVERY', 'Git did not return a complete tree comparison', 409);
    }
    entries.push({ path: file, beforeMode, afterMode, before, after, status });
  }
  return entries;
}

export async function visibleDeliveryPath(host: GitHost, checkout: DeliveryCheckout, file: string): Promise<boolean> {
  if (isProtectedProjectPath(file)) return false;
  for (const repo of [checkout.source, checkout.target]) {
    const absolute = path.resolve(repo.root, file);
    if (!isWithin(repo.projectRoot, absolute) || absolute === repo.projectRoot
      || await isSecretPath(absolute, [host.stateDir], true, {}, repo.root)) return false;
  }
  return true;
}

const trackedMode = (mode: string) => mode === '000000' || mode === '100644' || mode === '100755' || mode === '120000';

async function fileImage(run: DeliveryGit, oid: string, mode: string): Promise<{ text: string | null; data?: Buffer } | undefined> {
  if (mode === '000000') return { text: null };
  const size = Number((await checked(run, ['cat-file', '-s', oid])).stdout.trim());
  if (!Number.isSafeInteger(size) || size < 0 || size > CHANGES_BUDGET.fileBytes) return undefined;
  const { stdout, stdoutData } = await checked(run, ['cat-file', 'blob', oid], { maxOutputBytes: CHANGES_BUDGET.fileBytes });
  return stdoutData.includes(0) || !Buffer.from(stdout).equals(stdoutData) ? { text: null, data: stdoutData } : { text: stdout };
}

async function captureFiles(host: GitHost, checkout: DeliveryCheckout, run: DeliveryGit, entries: TreeChange[]): Promise<{ files: WorkflowDeliveryImage[]; complete: boolean }> {
  const files: WorkflowDeliveryImage[] = [];
  let complete = entries.length <= MAX_CHECKPOINT_FILES;
  let bytes = 0;
  for (const entry of entries.slice(0, MAX_CHECKPOINT_FILES)) {
    if (!trackedMode(entry.beforeMode) || !trackedMode(entry.afterMode) || !await visibleDeliveryPath(host, checkout, entry.path)) {
      complete = false;
      continue;
    }
    const [before, after] = await Promise.all([fileImage(run, entry.before, entry.beforeMode), fileImage(run, entry.after, entry.afterMode)]);
    if (!before || !after) {
      complete = false;
      continue;
    }
    const file = {
      path: entry.path, before: before.text, after: after.text,
      ...(before.data ? { beforeBase64: before.data.toString('base64') } : {}),
      ...(after.data ? { afterBase64: after.data.toString('base64') } : {}),
      mode: entry.beforeMode + ':' + entry.afterMode,
    };
    bytes += Buffer.byteLength(JSON.stringify(file)) + 1;
    if (bytes > CHANGES_BUDGET.maxFrameBytes - MAX_DIFF_BYTES) {
      complete = false;
      break;
    }
    files.push(file);
  }
  return { files, complete };
}

export function sameDelivery(a: WorkflowDeliveryIdentity, b: WorkflowDeliveryIdentity): boolean {
  return a.base === b.base && a.branch === b.branch && a.head === b.head && a.indexTree === b.indexTree
    && a.indexHash === b.indexHash && a.tree === b.tree && a.pending === b.pending;
}

/**
 * Git does the same clean filters, mode and ignore checks as a normal add. Both the index and
 * newly created objects live outside the checkout until a versioned write authorizes promotion.
 */
export async function withDeliveryCapture<T>(
  host: GitHost, checkout: DeliveryCheckout, base: string, withFiles: boolean, use: (capture: DeliveryCapture) => Promise<T>,
): Promise<T> {
  const parent = path.join(host.stateDir, 'git-delivery-tmp');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(path.join(parent, 'capture-'));
  try {
    const objects = path.join(directory, 'objects');
    await mkdir(objects);
    const live = deliveryGit(checkout.source);
    const indexPath = await deliveryIndex(live);
    const originalIndex = path.join(directory, 'original-index');
    await checkIndexFile(indexPath);
    await copyFile(indexPath, originalIndex);
    const [{ branch, head }, indexHash] = await Promise.all([branchHead(live), indexDigest(originalIndex)]);
    await ensureIdleCheckout(live);
    const ancestor = await live(['merge-base', '--is-ancestor', base, head]);
    if (ancestor.code !== 0) throw deliveryConflict('The source branch no longer descends from the worktree starting commit');
    const index = path.join(directory, 'index');
    const execute = deliveryGit(checkout.source, {
      GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(checkout.objects),
    });
    const run: DeliveryGit = (args, options) => execute(['-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false', ...args], options);
    const createTree = async () => {
      await copyFile(originalIndex, index);
      const flags = gitPathsFromResult(await checked(run, ['ls-files', '-v', '-z'], { maxOutputBytes: 8 * MB }));
      if (flags.some(line => line.startsWith('S ') || /^[a-z] /.test(line))) {
        throw new AppError('INCOMPLETE_DELIVERY', 'Sparse or assume-unchanged files prevent a complete delivery', 409);
      }
      const indexTree = (await checked(run, ['write-tree'])).stdout.trim();
      const status = await checked(run, ['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'], { maxOutputBytes: 8 * MB });
      gitPathsFromResult(status);
      const paths: string[] = [];
      let restricted = false;
      let bytes = 0;
      for (const item of parseStatus(status.stdout).paths) {
        if (!await visibleDeliveryPath(host, checkout, item.path)) {
          restricted = true;
          continue;
        }
        if (item.status[1] === ' ') continue;
        const info = await lstat(path.join(checkout.source.root, item.path)).catch(error => {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
          throw error;
        });
        if (paths.length >= MAX_CHECKPOINT_FILES
          || (info && ((!info.isFile() && !info.isSymbolicLink()) || bytes + info.size > CHANGES_BUDGET.captureBytes))) {
          restricted = true;
          continue;
        }
        bytes += info?.size ?? 0;
        paths.push(literalPath(item.path));
      }
      if (paths.length) await checked(run, ['add', '--all', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        input: Buffer.from(paths.join('\0') + '\0'), maxOutputBytes: MB,
      });
      const tree = (await checked(run, ['write-tree'])).stdout.trim();
      return { indexTree, tree, restricted };
    };
    const [{ indexTree, tree, restricted }, headTree] = await Promise.all([
      createTree(), checked(run, ['rev-parse', head + '^{tree}']).then(result => result.stdout.trim()),
    ]);
    const entries = await changedTree(run, base, tree);
    const { files, complete } = withFiles ? await captureFiles(host, checkout, run, entries) : { files: [], complete: true };
    const recheck = async () => {
      const again = await createTree();
      const [after, afterIndex] = await Promise.all([branchHead(live), indexDigest(indexPath)]);
      if (head !== after.head || branch !== after.branch || indexHash !== afterIndex
        || tree !== again.tree || indexTree !== again.indexTree || restricted !== again.restricted) {
        throw deliveryConflict('Files or the Git index changed while capturing this delivery');
      }
    };
    await recheck();
    const identity = { base, branch, head, indexTree, indexHash, tree, pending: headTree !== tree || indexTree !== tree };
    return await use({ identity, entries, files, complete: complete && !restricted, run, directory, index, indexPath, recheck });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
