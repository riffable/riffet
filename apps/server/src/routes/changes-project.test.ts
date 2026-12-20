import Fastify from 'fastify';
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { AppSettings, Project } from '@riffet/contracts';
import { ChangesClient, changesExecutable } from '../changes/client.js';
import { AppError } from '../errors.js';
import type { SettingsService } from '../settings/index.js';
import { Store } from '../store.js';
import { TaskWorkspaceService } from '../task-workspaces/index.js';
import { changesTransport } from '../workspace/index-client.js';
import { registerChangesProjectRoutes } from './changes-project.js';
import type { RouteDeps } from './deps.js';

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function harness() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'riffet-history-project-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const origin = join(root, 'original');
  const tasks = join(root, 'projects');
  await mkdir(stateDir);
  await mkdir(origin);
  const settings: AppSettings = { taskWorkspaceRoot: tasks };
  const database = join(stateDir, 'workbench.db');
  const openStore = () => {
    const store = new Store(database);
    cleanups.push(() => store.close());
    return store;
  };
  const store = openStore();
  const source = store.createProject(origin, 'Original');
  const mount = (changes?: Pick<ChangesClient, 'request'>, saved = store) => {
    const app = Fastify();
    app.setErrorHandler((error, _request, reply) => reply.code(error instanceof AppError ? error.statusCode : 500).send({ code: error instanceof AppError ? error.code : 'ERROR' }));
    const taskWorkspaces = new TaskWorkspaceService({
      store: saved, settings: { getSettings: () => settings } as SettingsService, stateDir, isModelChat: () => false,
    });
    registerChangesProjectRoutes(app, { changes, store: saved, taskWorkspaces } as unknown as RouteDeps);
    cleanups.push(() => app.close());
    return (revisionId: string, payload: Record<string, unknown> = { requestId: 'copy-1' }) => app.inject({
      method: 'POST', url: `/api/projects/${source.id}/changes/${revisionId}/project`, payload,
    });
  };
  return { stateDir, origin, tasks, settings, openStore, store, source, mount };
}

const bin = changesExecutable();
it.runIf(bin)('exports fixed history bytes and executable modes into a normal project, then replays the committed receipt', async () => {
  const h = await harness();
  const client = new ChangesClient(changesTransport(h.stateDir, bin!, true), true);
  cleanups.push(() => client.close());
  const program = join(h.origin, 'run.sh');
  await writeFile(program, 'version A\n');
  await chmod(program, 0o755);
  await symlink('run.sh', join(h.origin, 'run-link'));
  const captured = await client.request({ op: 'capture', workspaceId: `history:${h.source.id}`, root: h.origin, requestId: 'capture' });
  const revisionId = (captured.revision as { id: string }).id;
  await writeFile(program, 'version B\n');
  // The historical project can be created after the live directory disappears.
  await rm(h.origin, { recursive: true });
  const request = vi.fn(client.request.bind(client));
  const post = h.mount({ request });
  const responses = await Promise.all([post(revisionId), post(revisionId)]);
  expect(responses.map(response => response.statusCode)).toEqual([200, 200]);
  const project = responses[0]!.json<Project>();
  expect(responses[1]!.json()).toEqual(project);
  expect(project).toMatchObject({ name: `Original · ${revisionId.slice(0, 8)}` });
  expect(project.system).toBeUndefined();
  expect(project.worktree).toBeUndefined();
  expect(project.cwd.startsWith(h.tasks + '/')).toBe(true);
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith({ op: 'export_project', workspaceId: `history:${h.source.id}`, revisionId, destination: project.cwd });
  expect(await readFile(join(project.cwd, 'run.sh'), 'utf8')).toBe('version A\n');
  expect((await lstat(join(project.cwd, 'run.sh'))).mode & 0o111).not.toBe(0);
  expect(await readlink(join(project.cwd, 'run-link'))).toBe('run.sh');
  expect(h.store.listSessions()).toEqual([]);
  await writeFile(join(project.cwd, 'run.sh'), 'continued work');
  const reopened = h.openStore();
  h.settings.taskWorkspaceRoot = h.stateDir;
  expect((await h.mount(undefined, reopened)(revisionId)).json()).toEqual(project);
  expect(await readFile(join(project.cwd, 'run.sh'), 'utf8')).toBe('continued work');
  expect(reopened.listProjects()).toHaveLength(2);
});

it('preserves a partially exported directory and allocates a fresh path on retry', async () => {
  const h = await harness();
  const paths: string[] = [];
  const request = vi.fn(async (input: Record<string, unknown>) => {
    const destination = input.destination as string;
    paths.push(destination);
    await mkdir(destination);
    await writeFile(join(destination, 'work.txt'), 'snapshot');
    if (paths.length === 1) throw new AppError('CHANGES_UNAVAILABLE', 'Disk write stopped', 503);
    return { root: destination, revisionId: input.revisionId, rootHash: 'a'.repeat(64) };
  });
  const post = h.mount({ request });
  expect((await post('revision')).statusCode).toBe(503);
  await writeFile(join(paths[0]!, 'work.txt'), 'keep my edits');
  const conflict = await post('other-revision');
  expect(conflict.statusCode).toBe(409);
  const completed = await post('revision');
  expect(completed.statusCode).toBe(200);
  expect(new Set(paths).size).toBe(2);
  expect(completed.json<Project>().cwd).toBe(paths[1]);
  expect(await readFile(join(paths[0]!, 'work.txt'), 'utf8')).toBe('keep my edits');
  expect(h.store.listProjects()).toHaveLength(2);
});

it('rejects a caller-chosen destination, a task root inside the source, and a replaced output directory', async () => {
  const h = await harness();
  const request = vi.fn(async (input: Record<string, unknown>) => {
    await symlink(h.origin, input.destination as string);
    return { root: input.destination, revisionId: input.revisionId, rootHash: 'a'.repeat(64) };
  });
  const post = h.mount({ request });
  expect((await post('revision', { requestId: 'outside', destination: '/tmp/outside' })).statusCode).toBe(400);
  h.settings.taskWorkspaceRoot = join(h.origin, 'nested');
  expect((await post('revision')).statusCode).toBe(409);
  expect(request).not.toHaveBeenCalled();
  await expect(lstat(h.settings.taskWorkspaceRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  h.settings.taskWorkspaceRoot = h.tasks;
  expect((await post('revision')).statusCode).toBe(409);
  const output = request.mock.calls[0]![0].destination as string;
  expect(await readlink(output)).toBe(h.origin);
  expect(h.store.listProjects()).toHaveLength(1);
});
