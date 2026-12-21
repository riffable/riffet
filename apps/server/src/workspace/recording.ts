import { CHANGES_BUDGET as budget, FILE_HISTORY_OPTIONS, type FileHistorySettings, type Project } from '@riffet/contracts';
import { AppError } from '../errors.js';
import { isWithin, projectRoot, toProjectRelative } from './scope.js';
import type { Store } from '../store.js';
import type { WorkspaceService } from './index.js';
import type { ChangesClient } from '../changes/client.js';

type Policy = Omit<FileHistorySettings, 'available'>;
type Target = { project: Project; excludePaths: string[] };
type Lease = { cwd: string; excludePaths: string[]; token?: string; degraded: boolean };

function matches(lease: Lease, target?: Target): boolean {
  return !!target && lease.cwd === target.project.cwd && lease.excludePaths.length === target.excludePaths.length
    && lease.excludePaths.every((path, index) => path === target.excludePaths[index]);
}
const settingsKey = 'fileHistory';
const defaults: Policy = {
  revision: 0, enabled: false, scope: 'all', includedProjectIds: [], excludedProjectIds: [],
  retentionDays: budget.retentionDays, storageBytes: budget.storageBytes,
};
const workspaceId = (id: string) => 'history:' + id;
const unavailable = () => new AppError('CHANGES_UNAVAILABLE', 'File history is unavailable', 503);
const changed = () => new AppError('FILE_HISTORY_CHANGED', 'File history settings changed', 409);
const invalid = () => new AppError('INVALID_SETTINGS', 'Invalid file history settings', 400);

function parsePolicy(input: FileHistorySettings, current: Policy, projects: Project[]): Policy {
  if (!input || typeof input.enabled !== 'boolean' || !['all', 'selected'].includes(input.scope)
    || !FILE_HISTORY_OPTIONS.retentionDays.some(days => days === input.retentionDays)
    || !FILE_HISTORY_OPTIONS.storageBytes.some(bytes => bytes === input.storageBytes)) throw invalid();
  if (input.revision !== current.revision) throw changed();
  const local = new Set(projects.filter(p => !p.system && !p.archivedAt).map(p => p.id));
  const archived = new Set(projects.filter(p => !p.system && p.archivedAt).map(p => p.id));
  // The editor only lists active projects. An archived exclusion must survive until the project returns.
  const ids = (list: string[], previous: string[]) => {
    if (!Array.isArray(list) || list.some(id => typeof id !== 'string')) throw invalid();
    if (list.some(id => !local.has(id))) throw changed();
    return [...new Set([...list, ...previous.filter(id => archived.has(id))])];
  };
  const includedProjectIds = ids(input.includedProjectIds, current.includedProjectIds);
  const excludedProjectIds = ids(input.excludedProjectIds, current.excludedProjectIds);
  if (input.enabled && input.scope === 'selected' && !input.includedProjectIds.length
    && (!current.enabled || current.scope !== 'selected' || current.includedProjectIds.some(id => local.has(id)))) throw invalid();
  return {
    revision: current.revision + 1, enabled: input.enabled, scope: input.scope, includedProjectIds, excludedProjectIds,
    retentionDays: input.retentionDays, storageBytes: input.storageBytes,
  };
}

/** Only this server controls its own recorder. Project reads and manual captures use the project's normal routing. */
export function createFileRecorder({ store, changes, workspace, maxWatches }: {
  store: Store; changes?: ChangesClient; workspace: Pick<WorkspaceService, 'prepareHistoryWatch' | 'hasNativeWatch'>;
  maxWatches?: number;
}, warn: (error: unknown) => void) {
  const watchLimit = Math.max(1, maxWatches ?? budget.maxWatches);
  let policy = store.getSetting<Policy>(settingsKey, defaults);
  const leases = new Map<string, Lease>();
  // Recent foreground projects only. A project returning after eviction resumes from its Index cursor.
  const recent = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  let saving = false;
  let projectRevision = store.projectRevision;
  let pending: Promise<void> | undefined;
  let dirty = false;
  let renew = false;

  function settings(): FileHistorySettings {
    const visible = (id: string) => {
      const p = store.findProject(id);
      return p && !p.archivedAt && !p.system;
    };
    return { ...policy, available: !!changes && workspace.hasNativeWatch(), includedProjectIds: policy.includedProjectIds.filter(visible),
      excludedProjectIds: policy.excludedProjectIds.filter(visible) };
  }

  function targets(config: Policy) {
    const selected = new Map<string, Target>();
    if (!config.enabled) return selected;
    const all = config.scope === 'all';
    const ids = new Set(all ? config.excludedProjectIds : config.includedProjectIds);
    const projects: Project[] = [];
    const excluded: string[] = [];
    for (const p of store.listProjects()) {
      if (p.system || p.archivedAt || (all ? ids.has(p.id) : !ids.has(p.id))) excluded.push(p.cwd);
      else projects.push(p);
    }
    if (projects.length > watchLimit) {
      if (!recent.size && !leases.size) {
        // On first enable and restart, use the existing conversation order, not project creation order.
        const eligible = new Set(projects.map(p => p.id));
        const seed = new Set<string>();
        for (const session of store.listSessions()) {
          if (eligible.has(session.projectId) && !session.archivedAt) seed.add(session.projectId);
          if (seed.size === watchLimit) break;
        }
        for (const id of [...seed].reverse()) recent.add(id);
      }
      const running = new Set(store.listActiveRuns().map(run => store.findSession(run.sessionId)?.projectId));
      const rank = new Map([...recent].map((id, i) => [id, i + 1]));
      projects.sort((a, b) => Number(running.has(b.id)) - Number(running.has(a.id))
        || (rank.get(b.id) ?? 0) - (rank.get(a.id) ?? 0) || b.updatedAt.localeCompare(a.updatedAt));
    }
    // Project roots are canonicalized on registration. The parent must not record an excluded child.
    for (const project of projects.slice(0, watchLimit)) {
      const excludePaths = excluded.filter(root => isWithin(project.cwd, root))
        .map(root => toProjectRelative(project.cwd, root)).sort();
      selected.set(project.id, { project, excludePaths });
    }
    return selected;
  }

  async function configure(config: Policy) {
    if (!changes) throw unavailable();
    const keepWorkspaces: string[] = [];
    for (const [id, target] of targets(config)) {
      const lease = leases.get(id);
      if (lease ? matches(lease, target) : !target.excludePaths.length) keepWorkspaces.push(workspaceId(id));
    }
    const result = await changes.request({ op: 'configure_history', workspaceId: 'settings',
      retentionDays: config.retentionDays, storageBytes: config.storageBytes, keepWorkspaces });
    if (result.retentionDays !== config.retentionDays || result.storageBytes !== config.storageBytes) throw unavailable();
  }

  async function reconcile(refresh: boolean) {
    if (!changes || closed) return;
    const plan = targets(policy);
    await Promise.all([...leases].map(async ([id, lease]) => {
      if (matches(lease, plan.get(id))) return;
      leases.delete(id);
      if (lease.token) await changes.request({ op: 'release_workspace', workspaceId: workspaceId(id), lease: lease.token });
    }));
    if (closed || saving || !plan.size) return;
    const needed = [...plan.values()].filter(({ project }) => refresh || !leases.get(project.id)?.token);
    if (!needed.length) return;
    const ready = await workspace.prepareHistoryWatch();
    await Promise.all(needed.map(async ({ project, excludePaths }) => {
      const lease: Lease = leases.get(project.id) ?? { cwd: project.cwd, excludePaths, degraded: true };
      leases.set(project.id, lease);
      try {
        if (!ready) throw unavailable();
        const root = await projectRoot(project);
        if (closed || saving || dirty) return;
        const result = await changes.request({ op: 'open_workspace', workspaceId: workspaceId(project.id), root, excludePaths });
        lease.token = String(result.lease);
        lease.degraded = result.degraded !== false;
      } catch {
        lease.degraded = true;
      }
    }));
  }

  // One pass at a time. A project change during an RPC replaces the next plan, never queues a stale plan.
  function schedule(refresh = false) {
    if (closed || !changes) return;
    dirty = true;
    renew ||= refresh;
    if (pending || saving) return;
    pending = Promise.resolve().then(async () => {
      while (dirty && !closed && !saving) {
        const refreshNow = renew;
        dirty = renew = false;
        await reconcile(refreshNow);
      }
    }).catch(warn)
      .finally(() => { pending = undefined; if (dirty && !saving) schedule(); });
  }

  function markActive(id: string) {
    if (closed || !policy.enabled) return;
    if (policy.scope === 'all' ? policy.excludedProjectIds.includes(id) : !policy.includedProjectIds.includes(id)) return;
    recent.delete(id);
    recent.add(id);
    if (recent.size > budget.maxWatches) recent.delete(recent.values().next().value!);
    if (leases.size >= budget.maxWatches && !leases.has(id)) schedule();
  }

  function apply() {
    if (policy.enabled && changes) {
      timer ??= setInterval(() => schedule(true), budget.leaseMs / 2).unref();
    } else {
      clearInterval(timer);
      timer = undefined;
      recent.clear();
    }
    schedule(true);
  }

  async function update(body: FileHistorySettings) {
    if (saving) throw changed();
    saving = true;
    try {
      await pending;
      const next = parsePolicy(body, policy, store.listProjects());
      if (!changes && (next.enabled || next.retentionDays !== policy.retentionDays || next.storageBytes !== policy.storageBytes)) throw unavailable();
      if (next.enabled && !workspace.hasNativeWatch()) throw unavailable();
      if (changes) await configure(next);
      try {
        store.setSetting(settingsKey, next);
      } catch (error) {
        if (changes) await configure(policy).catch(warn);
        throw error;
      }
      policy = next;
      return settings();
    } finally {
      saving = false;
      apply();
    }
  }

  const offProjects = store.onListsChanged(() => {
    if (projectRevision === store.projectRevision) return;
    projectRevision = store.projectRevision;
    if (policy.enabled) schedule();
  });
  const offSessions = store.onSessionState(session => {
    if (policy.enabled) store.afterTransaction(committed => { if (committed) markActive(session.projectId); });
  });
  async function start() {
    if (!changes || !policy.revision) return;
    await configure(policy).catch(warn);
    apply();
  }
  async function close() {
    closed = true;
    offProjects();
    offSessions();
    clearInterval(timer);
    await pending;
    leases.clear();
  }

  return { start, close, settings, update, markActive, status: (id: string) => policy.enabled ? leases.get(id) : undefined };
}
