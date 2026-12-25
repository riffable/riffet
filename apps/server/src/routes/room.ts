import type { FastifyInstance } from 'fastify';
import type { ServerResponse } from 'node:http';
import type { RouteDeps } from './deps.js';
import type { RoomSendRequest, RoomStreamEvent } from '../../../../packages/contracts/src/index.js';
import { AppError, requireString } from '../errors.js';
import { agentMentionInputs } from '../native/agent-mentions.js';
import { requireSessionVisibleToClient } from '../native/client-features.js';
import type { Auth } from '../auth.js';
import type { RoomService } from '../room/service.js';
import type { Store } from '../store.js';

const HEARTBEAT_MS = 15_000;

function writeSse(res: ServerResponse, event: RoomStreamEvent): void {
  if (res.destroyed || res.writableEnded) return;
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

export function registerRoomRoutes(
  app: FastifyInstance,
  deps: { auth: Auth; store: Store; room: RoomService; streams: RouteDeps['streams'] },
): void {
  app.get<{ Params: { id: string } }>('/api/sessions/:id/room', async request => {
    const session = deps.store.getSession(request.params.id);
    requireSessionVisibleToClient(request.headers, session, id => deps.store.getProject(id));
    return deps.room.snapshot(session.id);
  });

  app.post<{ Params: { id: string }; Body: Partial<RoomSendRequest> }>('/api/sessions/:id/room/send', async (request, reply) => {
    const session = deps.store.getSession(request.params.id);
    requireSessionVisibleToClient(request.headers, session, id => deps.store.getProject(id));
    if (request.headers['x-riffet-link'] && (session.agentMemberId || deps.store.getProject(session.projectId).system === 'assistant'))
      throw new AppError('LINK_FORBIDDEN', 'Open a linked member conversation to send a message', 403);
    const body = request.body;
    if (!body || typeof body !== 'object') throw new AppError('INVALID_SUBMISSION', 'Request body is required');
    const commandId = requireString(body.commandId, 'commandId', 100);
    const text = requireString(body.text, 'text', 200_000);
    const targets = agentMentionInputs(body.targets);
    if (!targets?.length) throw new AppError('INVALID_SUBMISSION', 'At least one target mention is required');
    const agents = agentMentionInputs(body.agents);
    if (request.headers['x-riffet-link'] && [...targets, ...agents ?? []].some(target => target.memberId))
      throw new AppError('LINK_FORBIDDEN', 'Open a linked member conversation to send a message', 403);
    const result = await deps.room.send(session.id, {
      commandId,
      text,
      targets,
      ...(agents?.length ? { agents } : {}),
      ...(body.includeMain === true ? { includeMain: true } : {}),
    });
    reply.code(202);
    return result;
  });

  app.post<{ Params: { id: string; turnId: string } }>('/api/sessions/:id/room/turns/:turnId/cancel', async request => {
    const session = deps.store.getSession(request.params.id);
    requireSessionVisibleToClient(request.headers, session, id => deps.store.getProject(id));
    return { turn: await deps.room.cancelTurn(session.id, request.params.turnId) };
  });

  app.get<{ Params: { id: string } }>('/api/sessions/:id/room/stream', async (request, reply) => {
    const session = deps.store.getSession(request.params.id);
    requireSessionVisibleToClient(request.headers, session, id => deps.store.getProject(id));
    const unwatch = deps.auth.onRevoke(request, () => reply.raw.destroy());
    reply.raw.once('close', unwatch);
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    deps.streams.add(res);
    writeSse(res, { type: 'snapshot', snapshot: deps.room.snapshot(session.id) });
    const off = deps.room.subscribe(session.id, event => writeSse(res, event));
    const heartbeat = setInterval(() => {
      if (res.destroyed || res.writableEnded) return;
      res.write(': ping\n\n');
    }, HEARTBEAT_MS);
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      off();
      deps.streams.delete(res);
    };
    request.raw.on('close', cleanup);
    res.on('close', cleanup);
  });
}
