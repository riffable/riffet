/**
 * Full-duplex voice WebSocket route (`GET /api/voice/ws`, `docs/design/full-duplex-voice.md`).
 *
 * Class D entry service: authenticated with the standard API hook, revoked via `auth.onRevoke`,
 * bounded per-caller, and never forwarded over server links (`links/policy.ts`).
 */
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { REMOTE_SPEECH_RECOGNIZER, VOICE_LIMITS, VOICE_ROUTE } from '../../../../packages/contracts/src/index.js';
import { DictationError } from '../dictation/errors.js';
import { remoteRecognizer } from '../dictation/remote.js';
import { AppError } from '../errors.js';
import { sessionVisibleToClient } from '../native/client-features.js';
import type { TimelineService } from '../timeline/service.js';
import { VoiceConnection } from '../voice/connection.js';
import type { RouteDeps } from './deps.js';

export function registerVoiceRoutes(app: FastifyInstance, deps: RouteDeps & { timeline: TimelineService }): void {
  const { auth, settings, plugins, store, timeline, sessionCommands, nativeBackends, dispatch, readNativeInput } = deps;
  const remote = remoteRecognizer(() => settings.remoteSpeech());
  const openByCaller = new Map<string, number>();

  const callerKey = (request: Parameters<typeof auth.authenticate>[0]): string => {
    try {
      const ctx = auth.authenticate(request);
      if (ctx.deviceId) return `device:${ctx.deviceId}`;
      if (ctx.linkServerId) return `link:${ctx.linkServerId}`;
      if (ctx.webPeer) return `web:${ctx.webPeer}`;
      if (ctx.kind === 'cookie' && ctx.cookie) return `cookie:${ctx.cookie.slice(0, 24)}`;
      return ctx.kind;
    } catch {
      return 'anonymous';
    }
  };

  const resolveStt = async () => {
    const id = settings.getSettings().voiceInput?.recognizer;
    if (!id) throw new DictationError('DICTATION_OFF', 'Voice input is off', false);
    let owned: { recognizer: ReturnType<typeof remoteRecognizer>; signal?: AbortSignal } | undefined;
    if (id === REMOTE_SPEECH_RECOGNIZER) owned = { recognizer: remote };
    else {
      owned = plugins.speechRecognizer(id);
      if (!owned) throw new DictationError('RECOGNIZER_UNAVAILABLE', plugins.declaresSpeechRecognizer(id) ? `${id} is turned off` : `${id} is not installed`, false);
    }
    const status = await owned.recognizer.status();
    if (!status.ready) throw new DictationError('RECOGNIZER_NOT_READY', status.reason, false);
    return { ...owned, streaming: status.streaming };
  };

  app.get(VOICE_ROUTE, { websocket: true }, (socket, request) => {
    if (socket.readyState >= 2) return;
    const key = callerKey(request);
    const active = openByCaller.get(key) ?? 0;
    if (active >= VOICE_LIMITS.maxConnectionsPerUser) {
      socket.close(1013, 'Too many voice connections');
      return;
    }
    let unwatch: (() => void) | undefined;
    try {
      unwatch = auth.onRevoke(request, () => socket.terminate());
    } catch {
      socket.close(1008, 'Unauthorized');
      return;
    }
    openByCaller.set(key, active + 1);

    const assertSessionAccess = (sessionId: string) => {
      const session = store.getSession(sessionId);
      if (!sessionVisibleToClient(request.headers, session, id => store.findProject(id))) {
        throw new AppError('SESSION_FORBIDDEN', 'Conversation is not visible to this client', 403);
      }
    };

    const connection = new VoiceConnection({
      sendJson: msg => { if (socket.readyState === 1) socket.send(JSON.stringify(msg)); },
      sendBinary: frame => { if (socket.readyState === 1) socket.send(frame, { binary: true }); },
      close: (code, reason) => socket.close(code, reason),
      get bufferedAmount() { return socket.bufferedAmount; },
    }, {
      resolveStt,
      defaultLanguage: () => settings.getSettings().voiceInput?.language,
      async resolveTts({ voice, reply, signal }) {
        const direct = plugins.speechOutputDirect();
        if (!direct) return { engine: 'device' };
        const combined = AbortSignal.any([signal, direct.signal]);
        return direct.openStream({ voice, reply, signal: combined });
      },
      async readTurnAnswer(sessionId, turnId, rowKey) {
        await timeline.ready(sessionId, 'main');
        if (turnId) return timeline.turnText(sessionId, turnId)?.answer;
        if (rowKey) return timeline.turnText(sessionId, rowKey)?.answer;
        const last = timeline.outline(sessionId, 'main', 1).turns.at(-1);
        return last ? timeline.turnText(sessionId, last.turn)?.answer : undefined;
      },
      subscribeTimeline: (sessionId, listener) => timeline.subscribe(sessionId, 'main', listener),
      async submitTurn(sessionId, text) {
        const session = store.getSession(sessionId);
        if (session.kind !== 'native') throw new AppError('NOT_NATIVE', 'Only native conversations accept voice turns', 409);
        sessionCommands.admit(session);
        nativeBackends.assertAvailable(session);
        const commandId = `voice-${randomUUID()}`;
        const input = await readNativeInput({ commandId, text }, { validateAttachments: false });
        const run = store.acceptNativeRun(
          session.id,
          commandId,
          input,
          { model: session.model, mode: session.mode, approval: session.approval },
          undefined,
          undefined,
          undefined,
          { replaceInput: true },
        );
        deps.bindWorkbench?.(request, session, run);
        dispatch.kick(session.id);
        return { runId: run.id };
      },
      assertSessionAccess,
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      const next = (openByCaller.get(key) ?? 1) - 1;
      if (next <= 0) openByCaller.delete(key);
      else openByCaller.set(key, next);
      unwatch?.();
      connection.disconnect();
    };
    socket.once('close', cleanup);
    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[], binary: boolean) => {
      const buf = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      connection.message(buf, binary);
    });
    if (socket.readyState >= 2) cleanup();
  });
}
