import { useCallback, useEffect, useRef, useState } from 'react';
import type { BranchInfo, GitEntry } from '@contracts';
import { useGitStatus, usePluginHost } from '@riffet/plugin-web';
import type { CodeApi } from './data';
import type { Messages } from './messages';

/** What a Git command is doing, one at a time, as the IDE's background task does. */
export type VcsBusy = 'commit' | 'push' | 'pull' | 'fetch' | 'rollback' | 'branch';

export const isUntracked = (entry: GitEntry) => entry.index === '?';
/** The paths a change covers: a rename is its old name going as well as its new one arriving. */
export const changePaths = (entry: GitEntry) => (entry.originalPath ? [entry.path, entry.originalPath] : [entry.path]);

/**
 * The page's Git commands over the app's status (pushed by the server while the page is in sight) and the
 * branch's distance from its upstream: commit chosen files, push, update (fast-forward only), fetch, roll
 * back to HEAD, new branch. Each reports its own failure; after one the status is read fresh and HEAD again.
 */
export function useVcs({ api, projectId, shown, enabled, headBranch, onHeadMoved, messages: m }: {
  api: CodeApi | undefined;
  projectId: string | undefined;
  shown: boolean;
  /** Only in a Git checkout. */
  enabled: boolean;
  headBranch: string | undefined;
  onHeadMoved(): void;
  messages: Messages;
}) {
  const host = usePluginHost();
  const entry = useGitStatus(enabled ? projectId : undefined, shown && enabled);
  const status = entry?.status;
  const [branch, setBranch] = useState<BranchInfo>();
  const [busy, setBusy] = useState<VcsBusy>();
  const busyRef = useRef(busy);
  busyRef.current = busy;

  // Ahead and behind, read again when the checkout changes or the page comes back (a fetch elsewhere moves them).
  const readBranch = useCallback(() => {
    if (!api || !enabled || !shown) return;
    api.branch().then(setBranch, () => setBranch(undefined));
  }, [api, enabled, shown]);
  const statusBranch = status?.branch;
  useEffect(() => { setBranch(undefined); }, [api]);
  useEffect(() => { readBranch(); }, [readBranch, headBranch, statusBranch]);

  const settle = useCallback(() => {
    if (projectId) void host.git?.refresh(projectId, true);
    onHeadMoved();
    readBranch();
  }, [projectId, host.git, onHeadMoved, readBranch]);

  const run = useCallback(async <T>(kind: VcsBusy, work: () => Promise<T>, failed: string): Promise<T | undefined> => {
    if (busyRef.current) return undefined;
    setBusy(kind);
    busyRef.current = kind;
    try { return await work(); }
    catch (error) { host.notify.error(error, failed); return undefined; }
    finally { busyRef.current = undefined; setBusy(undefined); settle(); }
  }, [host.notify, settle]);

  const push = useCallback(async () => {
    if (!api) return false;
    const pushed = await run('push', () => api.push(), m.vcs.pushFailed);
    if (pushed) host.notify.success(m.vcs.pushed(pushed.branch.branch));
    return Boolean(pushed);
  }, [api, run, host.notify, m]);

  const commit = useCallback(async (message: string, paths: readonly string[], amend: boolean, andPush: boolean) => {
    if (!api) return false;
    const done = await run('commit', () => api.commitPaths(message, paths, amend), m.vcs.commitFailed);
    if (!done) return false;
    host.notify.success(amend ? m.vcs.amended(done.hash.slice(0, 8)) : m.vcs.committed(paths.length, done.hash.slice(0, 8)));
    if (andPush) await push();
    return true;
  }, [api, run, push, host.notify, m]);

  const pull = useCallback(async () => {
    if (!api) return;
    const done = await run('pull', () => api.pull(), m.vcs.pullFailed);
    if (done) host.notify.success(m.vcs.updated);
  }, [api, run, host.notify, m]);

  const fetchAll = useCallback(async () => {
    if (!api) return;
    const done = await run('fetch', () => api.fetchRemotes(), m.vcs.fetchFailed);
    if (done) host.notify.success(m.vcs.fetched);
  }, [api, run, host.notify, m]);

  /** Back to HEAD after asking: a checkpoint of the files is kept, but the change leaves the working tree. */
  const rollback = useCallback(async (paths: readonly string[]) => {
    if (!api || !paths.length) return false;
    const confirmed = host.dialogs
      ? await host.dialogs.confirm({ title: m.vcs.rollbackTitle(paths.length), ...(paths.length === 1 ? { description: paths[0]! } : {}), confirmLabel: m.vcs.rollback, destructive: true })
      : window.confirm(m.vcs.rollbackTitle(paths.length));
    if (!confirmed) return false;
    return Boolean(await run('rollback', () => api.rollback(paths), m.vcs.rollbackFailed));
  }, [api, run, host.dialogs, m]);

  const newBranch = useCallback(async (from?: { rev: string; label: string }) => {
    if (!api) return;
    const name = host.dialogs
      ? await host.dialogs.prompt({ title: m.vcs.newBranchTitle, ...(from ? { description: m.vcs.newBranchFrom(from.label) } : {}), label: m.vcs.branchName, confirmLabel: m.vcs.create })
      : window.prompt(m.vcs.newBranchTitle);
    if (!name?.trim()) return;
    await run('branch', () => api.newBranch(name.trim(), from?.rev), m.vcs.branchFailed);
  }, [api, run, host.dialogs, m]);

  const checkout = useCallback(async (target: { local?: string; remote?: string }) => {
    if (!api) return;
    await run('branch', () => (target.remote ? api.checkoutRemote(target.remote) : api.switchBranch(target.local!)), m.branches.switchFailed);
  }, [api, run, m]);

  return { entry, status, branch, busy, commit, push, pull, fetchAll, rollback, newBranch, checkout, refresh: settle };
}
export type Vcs = ReturnType<typeof useVcs>;
