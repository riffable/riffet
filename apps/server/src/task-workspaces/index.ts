import { constants } from 'node:fs';
import { access, lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { CHANGES_BUDGET, type NativeRunInput, type NativeSessionInput, type Project, type Run, type Session } from '../../../../packages/contracts/src/index.js';
import { AppError } from '../errors.js';
import { requestedNativeSessionId } from '../session-identity.js';
import type { SettingsService } from '../settings/index.js';
import type { Store } from '../store.js';
import { canonicalPath, isSecretPath, isWithin } from '../workspace/scope.js';
import type { ModelChatPredicate } from '../backends/types.js';
import { matchesTaskWorkspaceIdentity as matches, writeTaskWorkspaceIdentity, type TaskWorkspaceIdentity } from './identity.js';
export { TASK_WORKSPACE_MARKER, assertTaskWorkspaceAvailable } from './identity.js';

interface Reservation {
  digest: string; commandId: string; project: Project; input: NativeSessionInput;
  identity: TaskWorkspaceIdentity; root: string; date: string; stem: string; suffixLength: number;
  state: 'reserved' | 'ready';
}
export type TaskWorkspaceResult = { project: Project; session: Session; run: Run };
interface HistoryProjectReceipt { revisionId: string; projectId?: string }
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
/** Sort object keys so JSON transport order does not change a creation receipt. */
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
  return value;
}
export const taskWorkspaceRequestDigest = (request: unknown): string => digest(JSON.stringify(stable(request)));
function taskName(text: string): string {
  const line = text.split(/\r?\n/).find(item => item.trim()) ?? '';
  return [...line.normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')].slice(0, 24).join('').replace(/-+$/g, '') || 'task';
}
function calendarDate(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}
export class TaskWorkspaceService {
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly historyProjects = new Map<string, Promise<Project>>();
  constructor(private readonly options: { store: Store; settings: SettingsService; stateDir: string; defaultRoot?: string; deniedRoots?: () => readonly string[]; now?: () => Date; isModelChat: ModelChatPredicate }) {}
  private root(): { path: string; source: 'custom' | 'default' } {
    const custom = this.options.settings.getSettings().taskWorkspaceRoot;
    return { path: custom || this.options.defaultRoot || join(homedir(), ...(process.platform === 'darwin' ? ['Documents', 'Riffet'] : ['Riffet'])), source: custom ? 'custom' : 'default' };
  }
  /** Resolve through existing parents without creating anything; checks the actual filesystem boundary. */
  private async canonicalRoot(raw: string): Promise<string> {
    if (!isAbsolute(raw) || raw.length > 8192 || /[\0\r\n]/.test(raw)) throw new AppError('INVALID_TASK_WORKSPACE_ROOT', 'Choose an absolute task workspace directory');
    try {
      const canonical = await canonicalPath(raw, { strict: true });
      let actual = canonical;
      while (true) {
        try {
          if (!(await stat(actual)).isDirectory()) throw new AppError('INVALID_TASK_WORKSPACE_ROOT', 'The task workspace location must be a directory');
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOTDIR') throw new AppError('INVALID_TASK_WORKSPACE_ROOT', 'The task workspace location must be a directory');
          if (code !== 'ENOENT') throw error;
          const next = dirname(actual);
          if (next === actual) throw new AppError('INVALID_TASK_WORKSPACE_ROOT', 'The task workspace location is unavailable');
          actual = next;
        }
      }
      const denied = await Promise.all([
        this.options.stateDir,
        ...['.codex', '.claude', '.cursor', '.factory', '.pi/agent', '.config/cursor', '.gemini'].map(name => join(homedir(), name)),
        ...(this.options.deniedRoots?.() ?? []),
      ].map(directory => canonicalPath(directory, { strict: true })));
      if (await isSecretPath(canonical, denied, false)) throw new AppError('INVALID_TASK_WORKSPACE_ROOT', 'Task files cannot be stored with application state or credentials');
      await access(actual, constants.W_OK | constants.X_OK);
      return canonical;
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('INVALID_TASK_WORKSPACE_ROOT', 'The task workspace location is not writable');
    }
  }
  async location(): Promise<{ path: string; source: 'custom' | 'default'; available: boolean; error?: string }> {
    const root = this.root();
    try { return { ...root, path: await this.canonicalRoot(root.path), available: true }; }
    catch (error) { return { ...root, available: false, error: error instanceof AppError ? error.code : 'INVALID_TASK_WORKSPACE_ROOT' }; }
  }
  async validateRoot(raw: unknown): Promise<string | undefined> {
    if (raw === null || raw === '') return undefined;
    if (typeof raw !== 'string') throw new AppError('INVALID_TASK_WORKSPACE_ROOT', 'Choose an absolute task workspace directory');
    const root = await this.canonicalRoot(raw);
    try {
      await mkdir(root, { recursive: true });
      if (await realpath(root) !== root) throw new AppError('INVALID_TASK_WORKSPACE_ROOT', 'The task workspace location changed while saving');
      await access(root, constants.W_OK | constants.X_OK);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('INVALID_TASK_WORKSPACE_ROOT', 'The task workspace location is not writable');
    }
    return root;
  }
  /** Copy a fixed revision into a new directory and publish an ordinary project after export. */
  async createFromHistory(sourceId: string, revisionId: string, requestId: string, exportDirectory: (destination: string) => Promise<void>): Promise<Project> {
    const source = this.historySource(sourceId);
    const { store } = this.options;
    const key = `history-project-creation:${taskWorkspaceRequestDigest([sourceId, requestId])}`;
    const readReceipt = () => {
      const receipt = store.getSetting<HistoryProjectReceipt | undefined>(key, undefined);
      if (receipt && receipt.revisionId !== revisionId) {
        throw new AppError('TASK_WORKSPACE_CONFLICT', 'This request ID belongs to another history version', 409);
      }
      return receipt;
    };
    const receipt = readReceipt();
    if (receipt?.projectId) return store.getProject(receipt.projectId);
    const active = this.historyProjects.get(key);
    if (active) return active;
    if (this.historyProjects.size >= CHANGES_BUDGET.maxPending) throw new AppError('CHANGES_BUSY', 'Too many history requests', 429);
    store.transaction(() => {
      if (!readReceipt()) store.setSetting(key, { revisionId });
    });
    const pending = (async () => {
      const alreadyPublished = readReceipt()?.projectId;
      if (alreadyPublished) return store.getProject(alreadyPublished);
      const location = await this.location();
      if (!location.available) throw new AppError('INVALID_TASK_WORKSPACE_ROOT', 'The task workspace location is unavailable', 409);
      const root = location.path;
      const origin = await canonicalPath(source.cwd, { strict: true });
      if (isWithin(origin, root)) {
        throw new AppError('INVALID_TASK_WORKSPACE_ROOT', 'The task workspace location is inside the source project', 409);
      }
      if (await this.canonicalRoot(root) !== root) {
        throw new AppError('TASK_WORKSPACE_CONFLICT', 'The task workspace location changed', 409);
      }
      await mkdir(root, { recursive: true, mode: 0o700 });
      const getRoot = async () => {
        const current = await this.location();
        const stat = await lstat(root, { bigint: true });
        if (!current.available || current.path !== root || !stat.isDirectory() || await realpath(root) !== root) {
          throw new AppError('TASK_WORKSPACE_CONFLICT', 'The task workspace location changed', 409);
        }
        return stat;
      };
      const before = await getRoot();
      const destination = join(root, `project-${randomUUID()}`);
      if (isWithin(destination, origin)) {
        throw new AppError('INVALID_TASK_WORKSPACE_ROOT', 'The project export overlaps the source project', 409);
      }
      await exportDirectory(destination);
      const after = await getRoot();
      const exported = await lstat(destination);
      if (before.dev !== after.dev || before.ino !== after.ino || !exported.isDirectory() || await realpath(destination) !== destination) {
        throw new AppError('TASK_WORKSPACE_CONFLICT', 'The exported project directory changed', 409);
      }
      return store.transaction(() => {
        const existing = readReceipt()?.projectId;
        if (existing) return store.getProject(existing);
        const current = this.historySource(sourceId);
        if (current.cwd !== source.cwd || store.listProjects().some(project => project.cwd === destination)) {
          throw new AppError('TASK_WORKSPACE_CONFLICT', 'The project changed during history export', 409);
        }
        const project = store.createProject(destination, `${current.name.slice(0, 180)} · ${revisionId.slice(0, 8)}`);
        store.setSetting(key, { revisionId, projectId: project.id });
        return project;
      });
    })();
    this.historyProjects.set(key, pending);
    try { return await pending; }
    finally { this.historyProjects.delete(key); }
  }

  private historySource(id: string): Project {
    const source = this.options.store.getProject(id);
    if (source.system || source.archivedAt) throw new AppError('PROJECT_NOT_FOUND', 'Project does not exist', 404);
    return source;
  }

  async create(request: { clientSessionId: string; commandId: string; requestDigest: string; text: string }, resolveInput: (project: Project) => Promise<NativeSessionInput>, readInput: () => Promise<NativeRunInput>, validateReservedInput: (input: NativeSessionInput) => Promise<void> = async () => undefined, accept?: (project: Project, sessionInput: NativeSessionInput, input: NativeRunInput) => TaskWorkspaceResult): Promise<TaskWorkspaceResult> {
    const previous = this.pending.get(request.clientSessionId) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(() => this.createReserved(request, resolveInput, readInput, validateReservedInput, accept));
    this.pending.set(request.clientSessionId, operation);
    try { return await operation; }
    finally { if (this.pending.get(request.clientSessionId) === operation) this.pending.delete(request.clientSessionId); }
  }
  private async createReserved(request: { clientSessionId: string; commandId: string; requestDigest: string; text: string }, resolveInput: (project: Project) => Promise<NativeSessionInput>, readInput: () => Promise<NativeRunInput>, validateReservedInput: (input: NativeSessionInput) => Promise<void>, accept?: (project: Project, sessionInput: NativeSessionInput, input: NativeRunInput) => TaskWorkspaceResult): Promise<TaskWorkspaceResult> {
    const { store } = this.options;
    const key = `task-workspace-creation:${request.clientSessionId}`;
    let reservation = store.getSetting<Reservation | undefined>(key, undefined);
    if (reservation && reservation.digest !== request.requestDigest) throw new AppError('SESSION_ID_CONFLICT', 'This creation ID belongs to another request', 409);
    const accepted = (): TaskWorkspaceResult | undefined => {
      let session: Session;
      try { session = store.getSession(request.clientSessionId); } catch (error) {
        if (error instanceof AppError && error.code === 'SESSION_NOT_FOUND') return undefined;
        throw error;
      }
      if (!reservation || session.projectId !== reservation.project.id) throw new AppError('SESSION_ID_CONFLICT', 'This creation ID belongs to another request', 409);
      const run = store.findRunByCommand(session.id, reservation.commandId);
      if (!run) throw new AppError('TASK_WORKSPACE_CONFLICT', 'The accepted task receipt is incomplete', 409);
      return { session, run, project: store.getProject(session.projectId) };
    };
    const replay = accepted();
    if (replay) return replay;
    // Attachment checks precede allocation, but accepted retries above do not depend on live files.
    const input = await readInput();
    reservation = store.getSetting<Reservation | undefined>(key, undefined);
    if (reservation && reservation.digest !== request.requestDigest) throw new AppError('SESSION_ID_CONFLICT', 'This creation ID belongs to another request', 409);
    const validatedReplay = accepted();
    if (validatedReplay) return validatedReplay;
    if (reservation) await validateReservedInput(reservation.input);
    if (!reservation) {
      const now = (this.options.now ?? (() => new Date()))();
      const root = await this.canonicalRoot(this.root().path), date = calendarDate(now), stem = taskName(request.text), stamp = now.toISOString();
      const identity: TaskWorkspaceIdentity = { version: 1, projectId: randomUUID(), creationId: request.clientSessionId };
      const project: Project = { id: identity.projectId, cwd: join(root, date, `${stem}-${digest(request.clientSessionId).slice(0, 8)}`), name: stem, system: 'task-workspace', createdAt: stamp, updatedAt: stamp };
      const resolved = await resolveInput(project);
      if (this.options.isModelChat(resolved.backendId) || resolved.resumePicker || requestedNativeSessionId(resolved)) throw new AppError('INVALID_SUBMISSION', 'A projectless task must start a new agent conversation');
      reservation = { digest: request.requestDigest, commandId: request.commandId, project, input: resolved, identity, root, date, stem, suffixLength: 8, state: 'reserved' };
      store.transaction(() => {
        const existing = store.getSetting<Reservation | undefined>(key, undefined);
        if (existing) {
          if (existing.digest !== request.requestDigest) throw new AppError('SESSION_ID_CONFLICT', 'This creation ID belongs to another request', 409);
          reservation = existing;
        } else store.setSetting(key, reservation);
      });
    }
    // Another service may have accepted and promoted the task during provider validation.
    const concurrentReplay = accepted();
    if (concurrentReplay) return concurrentReplay;
    await this.allocate(key, reservation);
    const allocatedReplay = accepted();
    if (allocatedReplay) return allocatedReplay;
    return accept ? accept(reservation.project, reservation.input, input) : store.createTaskWorkspaceSubmission(reservation.project, request.clientSessionId, reservation.input, reservation.commandId, input);
  }
  private async allocate(key: string, reservation: Reservation): Promise<void> {
    if (reservation.state === 'ready') {
      if (!await matches(reservation.project.cwd, reservation.identity)) throw new AppError('TASK_WORKSPACE_CONFLICT', 'The reserved task directory is missing or belongs to another task', 409);
      return;
    }
    try {
      // Previously selected roots are pinned; symlink replacement must not redirect a retry.
      if (await this.canonicalRoot(reservation.root) !== reservation.root) throw new AppError('TASK_WORKSPACE_CONFLICT', 'The reserved task location changed', 409);
      await mkdir(join(reservation.root, reservation.date), { recursive: true });
      if (await realpath(join(reservation.root, reservation.date)) !== join(reservation.root, reservation.date)) throw new AppError('TASK_WORKSPACE_CONFLICT', 'The task date directory changed', 409);
      while (true) {
        const cwd = reservation.project.cwd;
        try {
          await mkdir(cwd, { mode: 0o700 });
          writeTaskWorkspaceIdentity(cwd, reservation.identity);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          if (!await matches(cwd, reservation.identity)) {
            // Never remove an unclaimed directory; extend the persisted candidate before trying again.
            if (reservation.suffixLength >= 64) throw new AppError('TASK_WORKSPACE_CONFLICT', 'The task directory identity is already occupied', 409);
            reservation.suffixLength += 4;
            reservation.project.cwd = join(reservation.root, reservation.date, `${reservation.stem}-${digest(reservation.identity.creationId).slice(0, reservation.suffixLength)}`);
            this.saveReservation(key, reservation, cwd);
            continue;
          }
        }
        if (!await matches(cwd, reservation.identity)) throw new AppError('TASK_WORKSPACE_CONFLICT', 'The task directory changed during allocation', 409);
        reservation.state = 'ready';
        this.saveReservation(key, reservation, cwd);
        return;
      }
    } catch (error) {
      if (error instanceof AppError && error.code === 'TASK_WORKSPACE_CONFLICT') {
        const current = this.options.store.getSetting<Reservation | undefined>(key, undefined);
        if (current?.digest === reservation.digest
          && (current.project.cwd !== reservation.project.cwd || current.state !== reservation.state)) {
          Object.assign(reservation, current);
          return this.allocate(key, reservation);
        }
      }
      if (error instanceof AppError) throw error;
      throw new AppError('TASK_WORKSPACE_UNAVAILABLE', 'The task directory could not be created', 409);
    }
  }
  /** Another daemon must not change a persisted candidate after it has become ready. */
  private saveReservation(key: string, next: Reservation, expectedCwd: string): void {
    const {store}=this.options;
    store.transaction(()=>{
      const current=store.getSetting<Reservation|undefined>(key,undefined);
      if(!current||current.digest!==next.digest||current.project.cwd!==expectedCwd||(current.state==='ready'&&current.project.cwd!==next.project.cwd))throw new AppError('TASK_WORKSPACE_CONFLICT','The task directory reservation changed during allocation',409);
      store.setSetting(key,next);
    });
  }
}
