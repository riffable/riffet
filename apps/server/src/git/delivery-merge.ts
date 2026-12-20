import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CHANGES_BUDGET, type GitDeliveryPreview, type GitDeliveryPreviewFile, type GitDeliveryPreviewFileRequest, type MergeResult, type Project, type WorkflowDelivery } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { atomicWritePrivateFile } from '../settings/private-file.js';
import {
  branchHead, changedTree, checked, deliveryCheckout, deliveryConflict, deliveryGit, deliveryIndex, ensureIdleCheckout,
  gitPathsFromResult, indexDigest, sameDelivery, visibleDeliveryPath, withDeliveryCapture, type DeliveryCapture, type DeliveryCheckout, type DeliveryGit, type TreeChange,
} from './deliveries.js';
import { MB, MAX_CHANGED_FILES, MAX_STAT_FILES, gitError, hash, type GitHost } from './shared.js';
import { numstat } from './branches.js';

type Options = { strategy?: MergeResult['strategy']; commitPending?: string; message?: string; removeWorktree?: boolean };
type Receipt = {
  fingerprint: string;
  sourceIndex: string;
  targetIndex: string;
  targetIndexHash?: string;
  targetHead?: string;
  targetRefStarted?: boolean;
  sourceHead?: string;
  commits?: number;
  result?: MergeResult;
};

function previewIdentity(preview: GitDeliveryPreview): unknown {
  const { versionId, targetProjectId, targetBranch, targetHead, strategy, commitPending, resultTree } = preview;
  return { versionId, targetProjectId, targetBranch, targetHead, strategy, commitPending, resultTree };
}

async function checkTarget(run: DeliveryGit): Promise<{ branch: string; head: string }> {
  await ensureIdleCheckout(run);
  const [ref, tracked, files] = await Promise.all([
    branchHead(run),
    checked(run, ['status', '--porcelain=v1', '-z', '--untracked-files=no'], { maxOutputBytes: MB }),
    checked(run, ['ls-files', '-v', '-z'], { maxOutputBytes: 8 * MB }),
  ]);
  if (tracked.stdout || gitPathsFromResult(files).some(line => line.startsWith('S ') || /^[a-z] /.test(line))) {
    throw new AppError('MERGE_TARGET_DIRTY', 'The target must have a clean, fully checked out index and working tree', 409);
  }
  return ref;
}

async function checkSource(run: DeliveryGit, branch: string, head: string | undefined) {
  const [ref, dirty] = await Promise.all([
    branchHead(run),
    checked(run, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { maxOutputBytes: MB }),
  ]);
  return ref.head === head && ref.branch === branch && !dirty.stdout;
}

async function commitTree(run: DeliveryGit, tree: string, parents: string[], message: string, preview = false): Promise<string> {
  const env = preview ? {
    GIT_AUTHOR_NAME: 'Riffet', GIT_AUTHOR_EMAIL: 'riffet@localhost',
    GIT_COMMITTER_NAME: 'Riffet', GIT_COMMITTER_EMAIL: 'riffet@localhost',
  } : undefined;
  return (await checked(run, ['commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', message], { env })).stdout.trim();
}

async function previewFileDiff(run: DeliveryGit, change: TreeChange): Promise<GitDeliveryPreviewFile> {
  const { path, beforeMode, afterMode } = change;
  const metadata = { path, beforeMode, afterMode };
  const blobs = [beforeMode === '000000' ? undefined : change.before, afterMode === '000000' ? undefined : change.after];
  const sizes = await Promise.all(blobs.map(async oid => oid ? Number((await checked(run, ['cat-file', '-s', oid])).stdout.trim()) : 0));
  if (sizes.some(size => !Number.isSafeInteger(size) || size < 0) || sizes[0]! + sizes[1]! > CHANGES_BUDGET.diffTextBytes) {
    return { ...metadata, kind: 'too-large' };
  }
  const contents = await Promise.all(blobs.map(async (oid, index) => {
    if (!oid) return null;
    const result = await run(['cat-file', 'blob', oid], { maxOutputBytes: CHANGES_BUDGET.diffTextBytes });
    if (result.code !== 0 || result.truncated || result.stdoutData.length !== sizes[index]) {
      throw new AppError('GIT_OPERATION_FAILED', 'Git could not read the merge preview file', 422);
    }
    return result.stdoutData.includes(0) || !Buffer.from(result.stdout).equals(result.stdoutData) ? undefined : result.stdout;
  }));
  const [before, after] = contents;
  return before === undefined || after === undefined ? { ...metadata, kind: 'binary' } : { ...metadata, kind: 'text', before, after };
}

async function calculatePreview(
  host: GitHost, checkout: DeliveryCheckout, capture: DeliveryCapture, version: WorkflowDelivery,
  strategy: MergeResult['strategy'], commitPending: boolean, file?: GitDeliveryPreviewFileRequest,
): Promise<GitDeliveryPreview> {
  if (!version.complete || !capture.complete) throw new AppError('INCOMPLETE_DELIVERY', 'This delivery has files outside its readable scope or capture budget', 409);
  if (!sameDelivery(capture.identity, version)) throw deliveryConflict('The source changed after this delivery');
  if (version.pending && !commitPending) throw new AppError('WORKTREE_DIRTY', 'Choose whether to commit the pending files', 409);
  const target = await checkTarget(deliveryGit(checkout.target));
  if (target.branch === version.branch) throw deliveryConflict('The source and target must be on different branches');
  if (file && (file.targetBranch !== target.branch || file.targetHead !== target.head)) throw deliveryConflict('The merge target changed after preview');
  const preview: GitDeliveryPreview = {
    versionId: version.versionId, targetProjectId: checkout.target.projectId,
    targetBranch: target.branch, targetHead: target.head, strategy, commitPending, files: [], filesTotal: 0, conflicts: [],
  };
  const source = version.pending
    ? await commitTree(capture.run, version.tree, [version.head], 'Preview delivery', true)
    : version.head;
  const run = deliveryGit(checkout.target, {
    GIT_OBJECT_DIRECTORY: path.join(capture.directory, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(checkout.objects),
  });
  if (strategy === 'merge') {
    const commits = await checked(run, ['rev-list', target.head + '..' + source], { maxOutputBytes: 8 * MB });
    if (commits.stdout.trim()) {
      const touched = await checked(run, ['diff-tree', '--stdin', '--no-commit-id', '--root', '-r', '-m', '--name-only', '-z', '--no-renames'], {
        input: commits.stdoutData, maxOutputBytes: 8 * MB,
      });
      for (const file of new Set(gitPathsFromResult(touched))) {
        if (!await visibleDeliveryPath(host, checkout, file)) {
          throw new AppError('INCOMPLETE_DELIVERY', 'A commit in the merge includes paths outside the delivery scope', 409);
        }
      }
    }
  }
  const merge = await run(['merge-tree', '--write-tree', '--name-only', '-z', target.head, source], { maxOutputBytes: 8 * MB });
  const [tree, ...parts] = merge.stdout.split('\0');
  if (merge.truncated || (merge.code !== 0 && merge.code !== 1) || !tree || !/^[a-f0-9]{40,64}$/.test(tree)) {
    throw new AppError('GIT_OPERATION_FAILED', 'Git could not generate a complete merge preview', 422);
  }
  if (merge.code === 1) {
    if (file) throw deliveryConflict('The merge preview now has conflicts');
    const end = parts.indexOf('');
    for (const file of parts.slice(0, end)) if (await visibleDeliveryPath(host, checkout, file)) preview.conflicts.push(file);
    return preview;
  }
  const changes = await changedTree(run, target.head, tree);
  for (const change of changes) {
    if (!await visibleDeliveryPath(host, checkout, change.path) || change.beforeMode === '160000' || change.afterMode === '160000') {
      throw new AppError('INCOMPLETE_DELIVERY', 'The merge result includes files outside the delivery scope', 409);
    }
    if (change.status === 'A') {
      const occupied = await lstat(path.join(checkout.target.root, change.path)).then(() => true, error => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw error;
      });
      if (occupied) preview.conflicts.push(change.path);
    }
  }
  if (file) {
    if (preview.conflicts.length || file.resultTree !== tree) throw deliveryConflict('The merge result changed after preview');
    const change = changes.find(change => change.path === file.path);
    if (!change) throw new AppError('NOT_FOUND', 'The file is not part of this merge preview', 404);
    preview.fileDiff = await previewFileDiff(run, change);
  }
  const stats = changes.length <= MAX_STAT_FILES
    ? numstat((await checked(run, ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', target.head, tree])).stdout)
    : undefined;
  preview.files = changes.slice(0, MAX_CHANGED_FILES).map(change => ({
    path: change.path, status: change.status, ...stats?.get(change.path),
  }));
  preview.filesTotal = changes.length;
  if (!preview.conflicts.length) preview.resultTree = tree;
  return preview;
}

export async function previewDelivery(
  host: GitHost, origin: Project, worktree: Project, version: WorkflowDelivery, strategy: MergeResult['strategy'], commitPending: boolean,
  file?: GitDeliveryPreviewFileRequest,
): Promise<GitDeliveryPreview> {
  try {
    const checkout = await deliveryCheckout(host, origin, worktree);
    return await withDeliveryCapture(host, checkout, version.base, false, capture => calculatePreview(host, checkout, capture, version, strategy, commitPending, file));
  } catch (error) {
    // A failed Git command may include unfiltered paths in its diagnostics.
    if (error instanceof AppError && error.code === 'GIT_OPERATION_FAILED') {
      throw new AppError('GIT_OPERATION_FAILED', 'Git could not generate a complete merge preview', 422);
    }
    throw error;
  }
}

async function promoteObjects(capture: DeliveryCapture, checkout: DeliveryCheckout): Promise<void> {
  const objects = path.join(capture.directory, 'objects');
  for (const prefix of await readdir(objects)) {
    if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
    const dest = path.join(checkout.objects, prefix);
    await mkdir(dest, { recursive: true });
    for (const entry of await readdir(path.join(objects, prefix))) {
      if (!/^[0-9a-f]{38,62}$/.test(entry)) continue;
      await copyFile(path.join(objects, prefix, entry), path.join(dest, entry), constants.COPYFILE_EXCL).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
  }
}

function indexAnchor(index: string, key: string): string { return index + '.riffet-' + key; }

async function releaseIndex(index: string, key: string): Promise<void> {
  const anchor = indexAnchor(index, key);
  const lock = index + '.lock';
  const [owned, held] = await Promise.all([lstat(anchor).catch(() => undefined), lstat(lock).catch(() => undefined)]);
  if (owned && owned.dev === held?.dev && owned.ino === held.ino) await rm(lock, { force: true });
  await rm(anchor, { force: true });
  await rm(anchor + '.next', { force: true });
}

async function lockIndex(index: string, key: string): Promise<{ install: (from: string) => Promise<void>; release: () => Promise<void> }> {
  const anchor = indexAnchor(index, key);
  await writeFile(anchor, '', { flag: 'wx', mode: 0o600 });
  try {
    await link(anchor, index + '.lock');
  } catch (error) {
    await rm(anchor, { force: true });
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new AppError('GIT_OPERATION_IN_PROGRESS', 'A Git operation already holds the index lock', 409);
    throw error;
  }
  return {
    install: async from => {
      const next = anchor + '.next';
      await copyFile(from, next, constants.COPYFILE_EXCL);
      await rename(next, index);
    },
    release: () => releaseIndex(index, key),
  };
}

const recoveryRequired = () =>
  new AppError('MERGE_RECOVERY_REQUIRED', 'The prior merge was interrupted. Check both Git worktrees before creating a new request.', 409);

function updateTarget(run: DeliveryGit, preview: GitDeliveryPreview, head: string, message: string) {
  return run(['update-ref', '-m', message, 'refs/heads/' + preview.targetBranch, head, preview.targetHead]);
}

async function recoverTarget(
  checkout: DeliveryCheckout, receipt: Receipt, directory: string, key: string, preview: GitDeliveryPreview,
  sourceBranch: string, message: string, startRefUpdate: () => void, guard: () => void,
): Promise<string> {
  const target = deliveryGit(checkout.target);
  const source = deliveryGit(checkout.source);
  const [targetIndex, sourceIndex] = await Promise.all([deliveryIndex(target), deliveryIndex(source)]);
  if (targetIndex !== receipt.targetIndex || sourceIndex !== receipt.sourceIndex) throw recoveryRequired();
  await Promise.all([releaseIndex(sourceIndex, key), releaseIndex(targetIndex, key)]);
  const { targetHead, targetIndexHash, targetRefStarted } = receipt;
  if (!targetHead || !preview.resultTree) throw recoveryRequired();

  const lock = await lockIndex(targetIndex, key);
  try {
    await ensureIdleCheckout(target);
    const current = await branchHead(target);
    if (current.branch !== preview.targetBranch) throw recoveryRequired();
    const alreadyMoved = current.head === targetHead;
    if (alreadyMoved) {
      const status = await checkTarget(target).catch(error => {
        if (!(error instanceof AppError) || error.code !== 'MERGE_TARGET_DIRTY') throw error;
        return undefined;
      });
      if (status?.branch === current.branch && status.head === targetHead) return targetHead;
    } else if (current.head !== preview.targetHead || targetRefStarted) {
      // The reference hook may have run before Git reached the ref update.
      throw recoveryRequired();
    }
    if (!targetIndexHash || await indexDigest(targetIndex) !== targetIndexHash) throw recoveryRequired();
    const tree = (await checked(target, ['rev-parse', targetHead + '^{tree}'])).stdout.trim();
    if (tree !== preview.resultTree) throw recoveryRequired();
    if (!alreadyMoved && !await checkSource(source, sourceBranch, receipt.sourceHead)) throw recoveryRequired();

    const temporary = await mkdtemp(path.join(directory, 'recover-'));
    try {
      const candidate = path.join(temporary, 'index');
      const candidateGit = deliveryGit(checkout.target, { GIT_INDEX_FILE: candidate });
      const run = (args: string[]) => candidateGit([
        '-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false', '-c', 'core.ignoreStat=false',
        '-c', 'core.hooksPath=' + path.join(temporary, 'no-hooks'), ...args,
      ]);
      // Recreate the index from the reviewed tree. Refresh checks the actual files without editing them.
      await checked(run, ['read-tree', '--no-sparse-checkout', tree]);
      const clean = await run(['update-index', '--really-refresh']);
      if (clean.code !== 0 || clean.truncated) throw recoveryRequired();
      // Refresh sees only files in the result. Confirm removals against the original, verified index.
      const deleted = (await changedTree(target, preview.targetHead, tree)).filter(change => change.status === 'D');
      if (deleted.length) {
        const missing = await checked(target, ['diff-files', '--no-renames', '--name-only', '--diff-filter=D', '-z', '--'], { maxOutputBytes: 8 * MB });
        const absent = new Set(gitPathsFromResult(missing));
        if (deleted.some(change => !absent.has(change.path))) throw recoveryRequired();
      }
      const latest = await branchHead(target);
      if (latest.branch !== current.branch || latest.head !== current.head || await indexDigest(targetIndex) !== targetIndexHash) {
        throw recoveryRequired();
      }
      if (!alreadyMoved) {
        guard();
        startRefUpdate();
        if ((await updateTarget(target, preview, targetHead, message)).code !== 0) throw recoveryRequired();
      }
      await lock.install(candidate);
      const applied = await checkTarget(target);
      if (applied.branch !== current.branch || applied.head !== targetHead) throw recoveryRequired();
      return targetHead;
    } finally { await rm(temporary, { recursive: true, force: true }); }
  } finally { await lock.release(); }
}

/** Rechecks the immutable source within Git's repository lock. The old target commit is a CAS precondition. */
export async function mergeDelivery(
  host: GitHost, origin: Project, worktree: Project, version: WorkflowDelivery,
  expected: GitDeliveryPreview, requestId: string, options: Options, guard: () => void,
): Promise<MergeResult> {
  const key = hash(JSON.stringify([origin.id, requestId]));
  const directory = path.join(host.stateDir, 'git-delivery-merges');
  const filename = path.join(directory, key + '.json');
  const strategy = options.strategy ?? 'merge';
  const message = options.message?.trim() || `Merge ${version.branch} into ${expected.targetBranch}`;
  const fingerprint = hash(JSON.stringify([origin.id, worktree.id, previewIdentity(expected), strategy, options.commitPending, options.message, options.removeWorktree === true]));
  const readReceipt = async () => readFile(filename, 'utf8').then(data => JSON.parse(data) as Receipt, error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  const checkReceipt = (receipt: Receipt) => {
    if (receipt.fingerprint !== fingerprint) throw new AppError('REQUEST_ID_CONFLICT', 'This request was already used for another merge', 409);
    return receipt.result;
  };
  const prior = await readReceipt();
  if (prior) {
    const result = checkReceipt(prior);
    if (result) return result;
  }
  const checkout = await deliveryCheckout(host, origin, worktree);
  return await host.mutate(checkout.target, async () => {
    const recover = async (existing: Receipt): Promise<MergeResult> => {
      const head = await recoverTarget(checkout, existing, directory, key, expected, version.branch, message, () => {
        existing.targetRefStarted = true;
        atomicWritePrivateFile(filename, JSON.stringify(existing));
      }, guard);
      const merged: MergeResult = { merged: true, strategy, branch: version.branch, into: expected.targetBranch, head, commits: existing.commits ?? 0 };
      atomicWritePrivateFile(filename, JSON.stringify({ ...existing, result: merged }));
      return merged;
    };
    const existing = await readReceipt();
    const result = existing ? checkReceipt(existing) ?? await recover(existing) : await withDeliveryCapture(host, checkout, version.base, false, async capture => {
      guard();
      const preview = await calculatePreview(host, checkout, capture, version, strategy, Boolean(options.commitPending));
      if (!preview.resultTree || JSON.stringify(previewIdentity(preview)) !== JSON.stringify(previewIdentity(expected))) {
        throw deliveryConflict('The merge result or target changed after preview');
      }
      const target = deliveryGit(checkout.target);
      const source = deliveryGit(checkout.source);
      const targetIndex = await deliveryIndex(target);
      const receipt: Receipt = { fingerprint, sourceIndex: capture.indexPath, targetIndex };
      await mkdir(directory, { recursive: true, mode: 0o700 });
      atomicWritePrivateFile(filename, JSON.stringify(receipt));
      const sourceLock = await lockIndex(capture.indexPath, key);
      try {
        const targetLock = await lockIndex(targetIndex, key);
        try {
          const sourceNow = await branchHead(source);
          if (sourceNow.branch !== version.branch || sourceNow.head !== version.head || await indexDigest(capture.indexPath) !== version.indexHash) {
            throw deliveryConflict('The source branch or index changed after the delivery was captured');
          }
          const targetNow = await checkTarget(target);
          if (targetNow.branch !== preview.targetBranch || targetNow.head !== preview.targetHead) throw deliveryConflict('The merge target changed');
          await capture.recheck();
          let sourceHead = version.head;
          if (version.pending) {
            guard();
            await promoteObjects(capture, checkout);
            const committed = await source(['commit', '--message', options.commitPending!], {
              env: { GIT_INDEX_FILE: capture.index }, timeoutMs: 120_000, maxOutputBytes: 2 * MB,
            });
            if (committed.code !== 0) throw gitError(committed, 'commit delivery');
            const next = await branchHead(source);
            await sourceLock.install(capture.index);
            const [parents, tree] = await Promise.all([
              checked(source, ['rev-list', '--parents', '-n', '1', next.head]),
              checked(source, ['rev-parse', next.head + '^{tree}']),
            ]);
            if (next.branch !== version.branch || parents.stdout.trim() !== next.head + ' ' + version.head || tree.stdout.trim() !== version.tree) {
              throw deliveryConflict('The source commit differs from the delivery. The commit remains in the source worktree.');
            }
            sourceHead = next.head;
          }
          guard();
          const commits = Number((await checked(source, ['rev-list', '--count', preview.targetHead + '..' + sourceHead])).stdout.trim());
          const result: MergeResult = { merged: false, strategy, branch: version.branch, into: preview.targetBranch, head: preview.targetHead, commits };
          if (!commits || (strategy === 'squash' && preview.resultTree === (await checked(target, ['rev-parse', preview.targetHead + '^{tree}'])).stdout.trim())) {
            atomicWritePrivateFile(filename, JSON.stringify({ ...receipt, result }));
            return result;
          }
          const fastForward = strategy === 'merge' && (await source(['merge-base', '--is-ancestor', preview.targetHead, sourceHead])).code === 0;
          const mergeHead = fastForward ? sourceHead : await commitTree(
            capture.run, preview.resultTree, strategy === 'merge' ? [preview.targetHead, sourceHead] : [preview.targetHead], message,
          );
          await promoteObjects(capture, checkout);
          const confirmedTree = (await checked(target, ['rev-parse', mergeHead + '^{tree}'])).stdout.trim();
          if (confirmedTree !== preview.resultTree) throw deliveryConflict('The Git result differs from the preview');
          const candidate = path.join(capture.directory, 'target-index');
          await copyFile(targetIndex, candidate);
          const prepared: Receipt = { ...receipt, targetHead: mergeHead, targetIndexHash: await indexDigest(candidate), sourceHead, commits };
          const checkoutGit = deliveryGit(checkout.target, { GIT_INDEX_FILE: candidate });
          const latest = await checkTarget(target);
          if (latest.branch !== preview.targetBranch || latest.head !== preview.targetHead) throw deliveryConflict('The target changed after preview');
          if (!await checkSource(source, version.branch, sourceHead)) throw deliveryConflict('The source changed while preparing the merge');
          guard();
          atomicWritePrivateFile(filename, JSON.stringify(prepared));
          await checked(checkoutGit, ['read-tree', '-m', '-u', preview.targetHead, preview.resultTree]);
          const restoreCheckout = async () => {
            const unchanged = await checkoutGit(['diff-files', '--quiet', '--']);
            if (unchanged.code === 0) await checked(checkoutGit, ['read-tree', '-m', '-u', preview.resultTree!, preview.targetHead]);
          };
          const atUpdate = await branchHead(target);
          if (atUpdate.branch !== preview.targetBranch || atUpdate.head !== preview.targetHead) {
            await restoreCheckout();
            throw deliveryConflict('The target changed during checkout. Check the working tree before retrying.');
          }
          try { guard(); }
          catch (error) {
            await restoreCheckout();
            throw error;
          }
          prepared.targetRefStarted = true;
          atomicWritePrivateFile(filename, JSON.stringify(prepared));
          const updated = await updateTarget(target, preview, mergeHead, message);
          if (updated.code !== 0) {
            await restoreCheckout();
            throw deliveryConflict('Git refused the target update. Check the target before retrying.');
          }
          await targetLock.install(candidate);
          const applied = await checkTarget(target);
          if (applied.branch !== preview.targetBranch || applied.head !== mergeHead) {
            throw deliveryConflict('The target changed during the update. Check the working tree before retrying.');
          }
          const merged: MergeResult = { ...result, merged: true, head: mergeHead };
          atomicWritePrivateFile(filename, JSON.stringify({ ...prepared, result: merged }));
          return merged;
        } finally { await targetLock.release(); }
      } finally { await sourceLock.release(); }
    });
    if (!result.merged || !options.removeWorktree || result.removedWorktree !== undefined) return result;
    const receipt = await readReceipt();
    const source = deliveryGit(checkout.source);
    const [ref, status] = await Promise.all([
      branchHead(source).catch(() => undefined),
      source(['status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=normal'], { maxOutputBytes: MB }),
    ]);
    const remove = ref?.head === receipt?.sourceHead && ref?.branch === version.branch && status.code === 0 && !status.truncated && !status.stdout
      ? await deliveryGit(checkout.target)(['worktree', 'remove', '--', checkout.source.root], { timeoutMs: 120_000 }) : undefined;
    const final = { ...result, removedWorktree: remove?.code === 0 };
    if (receipt) atomicWritePrivateFile(filename, JSON.stringify({ ...receipt, result: final }));
    return final;
  });
}
