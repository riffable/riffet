import type { FastifyInstance } from 'fastify';
import { createReadStream, constants, openSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  ASSISTANT_BUDGET,
  OWNER_AVATAR_MAX_BYTES,
  TEAM_BUDGET,
  type AgentMember,
  type AgentMemberCreate,
  type AgentMemberList,
  type AgentMemberUpdate,
  type AgentMemberUserProfile,
  type AssistantDelegation,
  type AssistantFile,
  type AssistantInstructions,
  type AssistantMemory,
  type AssistantPack,
  type AssistantRunSummary,
  type AssistantRunUsage,
  type MemberMemoryEdit,
  type MemberExportRequest,
  type MemberImportPreview,
  type MemberImportRequest,
  type MemberImportResult,
  type Session,
} from '../../../../packages/contracts/src/index.js';
import { proxiedRequest } from '../auth.js';
import { isLoopbackHost } from '../connection-addresses.js';
import { AppError } from '../errors.js';
import { requestPromptLanguage } from '../locale.js';
import { clientSupportsFeature } from '../native/client-features.js';
import { decodePackage, exportMemberPackage, importMemberPackage, previewMemberExport, previewMemberImport, type MemberPackageContext } from '../assistant/member-package.js';
import { addAssistantPack, listAssistantPacks, removeAssistantPack } from '../assistant/packs.js';
import type { RouteDeps } from './deps.js';

/** Enough JSON body room for a 1 MiB base64 avatar upload alongside member metadata and rules. */
const TEAM_BODY_LIMIT = Math.ceil(OWNER_AVATAR_MAX_BYTES / 3) * 4 + 256 * 1024;

/** A member package travels as base64 in JSON like every other team body: no second parser, and the request layer sends it as it does the avatar. */
const PACKAGE_BODY_LIMIT = Math.ceil(TEAM_BUDGET.packageBytes / 3) * 4 + 64 * 1024;

/** Team management stays on the owning server. A linked workbench can read an active member's avatar. */
export function registerTeamRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const team = () => {
    const service = deps.team?.();
    if (!service) throw new AppError('SERVICE_STARTING', 'The workbench is starting', 503);
    return service;
  };
  const reqLang = (headers: import('node:http').IncomingHttpHeaders) =>
    requestPromptLanguage(headers, deps.settings.getSettings().assistant?.locale);

  app.get<{ Querystring: { includeArchived?: string } }>('/api/team/members', async (request): Promise<AgentMemberList> => ({
    members: team().list({ includeArchived: request.query.includeArchived === '1' || request.query.includeArchived === 'true' }),
  }));

  app.post<{ Body: AgentMemberCreate }>('/api/team/members', { bodyLimit: TEAM_BODY_LIMIT }, async (request, reply): Promise<AgentMember> => {
    const member = await team().create(request.body, { lang: reqLang(request.headers) });
    reply.code(201);
    return member;
  });

  app.get<{ Params: { id: string } }>('/api/team/members/:id', async (request): Promise<AgentMember> => team().get(request.params.id));

  app.patch<{ Params: { id: string }; Body: AgentMemberUpdate }>('/api/team/members/:id', { bodyLimit: TEAM_BODY_LIMIT }, async (request): Promise<AgentMember> => (
    team().update(request.params.id, request.body ?? {})
  ));

  app.delete<{ Params: { id: string } }>('/api/team/members/:id', async (request, reply) => {
    team().delete(request.params.id);
    reply.code(204);
  });

  app.get('/api/team/user-profile', async (request): Promise<AgentMemberUserProfile> => team().userProfile(reqLang(request.headers)));

  app.put<{ Body: { text?: unknown } }>('/api/team/user-profile', async (request): Promise<AgentMemberUserProfile> => {
    const text = request.body?.text;
    if (typeof text !== 'string') throw new AppError('INVALID_ARGUMENT', 'text must be a string');
    return team().updateUserProfile(text, reqLang(request.headers));
  });

  app.get<{ Params: { id: string } }>('/api/team/members/:id/instructions', async (request): Promise<AssistantInstructions> => (
    team().instructions(request.params.id)
  ));

  app.put<{ Params: { id: string }; Body: { text?: unknown } }>('/api/team/members/:id/instructions', async (request): Promise<AssistantInstructions> => {
    const text = request.body?.text;
    if (text !== null && typeof text !== 'string') throw new AppError('INVALID_ARGUMENT', 'text must be text or null');
    return team().instructions(request.params.id, text, reqLang(request.headers));
  });

  // The /api/team policy covers all of these routes. Only the owner can mutate memory.
  const memory = deps.memberMemory;
  const consolidation = (id: string) => {
    team().get(id);
    const service = deps.consolidation?.();
    if (!service) throw new AppError('SERVICE_STARTING', 'The workbench is starting', 503);
    return service;
  };
  const snapshot = (id: string): AssistantMemory => ({ ...memory.snapshot(id), status:consolidation(id).status(id) });
  type MemberParams = { id:string };
  app.get<{ Params: MemberParams; Querystring:{ managed?:string } }>('/api/team/members/:id/memory', async (request, reply) =>
    reply.header('Cache-Control','no-store').send(request.query.managed === '1' ? snapshot(request.params.id) : memory.legacy(request.params.id)));
  app.get<{ Params: MemberParams }>('/api/team/members/:id/memory/status', async ({params}) => consolidation(params.id).status(params.id));
  app.post<{ Params: MemberParams }>('/api/team/members/:id/memory/consolidate', async ({params}) => consolidation(params.id).trigger(params.id));
  app.get<{ Params: MemberParams & {changeId:string} }>('/api/team/members/:id/memory/changes/:changeId', async ({params},reply) =>
    reply.header('Cache-Control','no-store').send(memory.detail(params.id, params.changeId)));
  app.post<{ Params: MemberParams; Body:MemberMemoryEdit }>('/api/team/members/:id/memory/edit', async ({params,body}) => {
    memory.edit(params.id,body);
    return snapshot(params.id);
  });
  app.post<{ Params: MemberParams & {changeId:string}; Body:{revision:string} }>('/api/team/members/:id/memory/changes/:changeId/undo', async ({params,body}) => {
    memory.undo(params.id,body?.revision,{changeId:params.changeId});
    return snapshot(params.id);
  });
  app.post<{ Params: MemberParams & {runId:string}; Body:{revision:string} }>('/api/team/members/:id/memory/runs/:runId/undo', async ({params,body}) => {
    memory.undo(params.id,body?.revision,{runId:params.runId});
    return snapshot(params.id);
  });
  app.delete<{ Params: MemberParams & {name:string} }>('/api/team/members/:id/memory/:name', async ({params},reply) => {
    memory.edit(params.id,{name:params.name,revision:memory.revision(params.id),text:null});
    reply.code(204);
  });

  app.get<{ Params: { id: string } }>('/api/team/members/:id/avatar', async (request, reply) => {
    const service = team();
    if (request.headers['x-riffet-link']) {
      if (!clientSupportsFeature(request.headers, 'linked-team-v1')) throw new AppError('LINK_FORBIDDEN', 'The linked client must support team members', 403);
      const member = service.find(request.params.id);
      if (member?.archivedAt || member?.avatar?.kind !== 'image') throw new AppError('FILE_NOT_FOUND', 'Avatar not found', 404);
    }
    const found = service.avatarFile(request.params.id);
    if (!found) throw new AppError('FILE_NOT_FOUND', 'Avatar not found', 404);
    return reply.type(found.type)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'")
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .send(createReadStream(found.path, { fd: openSync(found.path, constants.O_RDONLY | constants.O_NOFOLLOW) }));
  });

  app.get<{ Params: { id: string } }>('/api/team/members/:id/files', async (request): Promise<{ files: AssistantFile[] }> => ({
    files: team().files(request.params.id),
  }));

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>('/api/team/members/:id/file', async (request, reply) => {
    const path = typeof request.query.path === 'string' ? request.query.path : '';
    const file = path && path.length <= 1024 ? team().filePath(request.params.id, path) : undefined;
    if (!file) throw new AppError('FILE_NOT_FOUND', 'No such file', 404);
    const size = (await stat(file)).size;
    if (size > ASSISTANT_BUDGET.servedFileBytes) throw new AppError('FILE_TOO_LARGE', 'This file is too large to download here', 413);
    const name = basename(file);
    reply.header('Content-Type', 'application/octet-stream')
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'no-store');
    return reply.send(createReadStream(file, { fd: openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW) }));
  });

  // Opens Finder on the server's Mac, so only a browser on that Mac may ask (as `/api/projects/:id/reveal`).
  app.post<{ Params: { id: string }; Body: { path?: string } }>('/api/team/members/:id/files/reveal', async (request) => {
    if (!isLoopbackHost(request.ip) || proxiedRequest(request.headers)) throw new AppError('LOCAL_ACCESS_ONLY', 'Finder actions only accept direct local connections', 403);
    const path = typeof request.body?.path === 'string' ? request.body.path : '';
    const file = path && path.length <= 1024 ? team().filePath(request.params.id, path) : undefined;
    if (!file) throw new AppError('FILE_NOT_FOUND', 'No such file', 404);
    return deps.workspace.revealFile(file);
  });

  app.get<{ Params: { id: string }; Querystring: { includeArchived?: string; limit?: string } }>('/api/team/members/:id/sessions', async (request): Promise<{ sessions: Session[] }> => {
    const limit = request.query.limit ? Number(request.query.limit) : undefined;
    return {
      sessions: team().listSessions(request.params.id, {
        includeArchived: request.query.includeArchived === '1' || request.query.includeArchived === 'true',
        ...(limit && Number.isFinite(limit) ? { limit } : {}),
      }),
    };
  });

  const delegations = () => {
    const service = deps.assistantDelegations?.();
    if (!service) throw new AppError('SERVICE_STARTING', 'The workbench is starting', 503);
    return service;
  };
  const runs = () => {
    const service = deps.assistantRuns?.();
    if (!service) throw new AppError('SERVICE_STARTING', 'The workbench is starting', 503);
    return service;
  };
  const teamPacksCwd = join(deps.stateDir, 'team');

  app.get('/api/team/delegations', async (): Promise<{ delegations: AssistantDelegation[] }> => ({
    delegations: delegations().list(),
  }));

  app.post<{ Params: { id: string } }>('/api/team/delegations/:id/end', async (request): Promise<AssistantDelegation> => {
    return delegations().end(request.params.id, 'owner');
  });

  app.get('/api/team/packs', async (request): Promise<{ packs: AssistantPack[] }> => ({
    packs: listAssistantPacks(teamPacksCwd, reqLang(request.headers)),
  }));

  app.put<{ Params: { id: string } }>('/api/team/packs/:id', async (request): Promise<{ packs: AssistantPack[] }> => {
    const packs = await addAssistantPack(teamPacksCwd, request.params.id, reqLang(request.headers));
    deps.restartMemberSessions?.();
    return { packs };
  });

  app.delete<{ Params: { id: string } }>('/api/team/packs/:id', async (request): Promise<{ packs: AssistantPack[] }> => {
    const packs = await removeAssistantPack(teamPacksCwd, request.params.id, reqLang(request.headers));
    deps.restartMemberSessions?.();
    return { packs };
  });

  app.get('/api/team/runs/usage', async (): Promise<AssistantRunUsage> => runs().usage());

  app.get<{ Params: { id: string } }>('/api/team/members/:id/delegations', async (request) => {
    const member = team().get(request.params.id);
    if (!member.capabilities.delegations) return { delegations: [] };
    return { delegations: delegations().list(member.id) };
  });

  app.get<{ Params: { id: string } }>('/api/team/members/:id/runs/usage', async (request): Promise<AssistantRunUsage> => {
    const member = team().get(request.params.id);
    return runs().usage(member.id);
  });

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>('/api/team/members/:id/runs', async (request): Promise<{ runs: AssistantRunSummary[] }> => {
    const member = team().get(request.params.id);
    const rawLimit = request.query.limit ? Number(request.query.limit) : 20;
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 20;
    return { runs: runs().recentSummaries(limit, member.id) };
  });

  const packageContext = (): MemberPackageContext => ({
    pluginToolGroupEnabled: group => deps.plugins.agentToolGroups().some(entry => entry.declaration.id === group),
  });

  // Like export, the inventory is local admin only.
  app.post<{ Params: { id: string } }>('/api/team/members/:id/export/preview', async (request, reply) => {
    return reply.header('Cache-Control', 'no-store').send(previewMemberExport({ team: team(), memberMemory: memory }, request.params.id));
  });

  app.post<{ Params: { id: string }; Body: MemberExportRequest | undefined }>('/api/team/members/:id/export', async (request, reply) => {
    const { memory: names, include } = request.body ?? {};
    if (include !== undefined && !Array.isArray(include)) throw new AppError('INVALID_ARGUMENT', 'include must list export items');
    if (names !== undefined && !Array.isArray(names)) throw new AppError('INVALID_ARGUMENT', 'memory must list file names');
    const exported = exportMemberPackage({ team: team(), memberMemory: memory }, request.params.id, { memory: names, include });
    const ascii = exported.filename.replace(/[^\x20-\x7e]+/g, '_').replace(/"/g, '');
    return reply.type('application/zip')
      .header('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(exported.filename)}`)
      .header('X-Riffet-Redactions', String(exported.redactions))
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'no-store')
      .send(Buffer.from(exported.bytes));
  });

  app.post<{ Body: MemberImportRequest }>('/api/team/import/preview', { bodyLimit: PACKAGE_BODY_LIMIT }, async (request): Promise<MemberImportPreview> => (
    previewMemberImport(team(), decodePackage(request.body?.package), packageContext())
  ));

  app.post<{ Body: MemberImportRequest }>('/api/team/import', { bodyLimit: PACKAGE_BODY_LIMIT }, async (request, reply): Promise<MemberImportResult> => {
    const result = await importMemberPackage(team(), decodePackage(request.body?.package), request.body, packageContext());
    reply.code(201);
    return result;
  });
}
