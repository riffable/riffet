// The owner picks a machine. Each live viewer and each call has its own cancellable tunnel.
// Peer sessions enter the local implementation directly, with no project and no forwarding.
import { randomUUID } from 'node:crypto';
import type { AgentToolContext, AgentToolGroup, AgentToolResult, PluginChannelHandler, PluginChannelSocket, PluginHost } from '@riffet/plugin-api';
import { DEFAULT_VIEWPORT, type Browsers, type SessionBrowser } from './browsers.js';
import { liveChannel } from './live.js';
import { BROWSER_PLUGIN_ID, BROWSER_LIVE_CHANNEL, type BrowserTargets } from './protocol.js';
import { toolGroup } from './tools.js';

const channel = `${BROWSER_PLUGIN_ID}/${BROWSER_LIVE_CHANNEL}`;
const unavailable = 'The selected browser is unavailable. Check the link, session access and Browser settings on the selected server.';
const wakeNote = 'The user finished the browser handoff. Read a fresh snapshot before continuing.';

function parse(data: string | Uint8Array): Record<string, unknown> {
  if (typeof data === 'string') {
    try {
      const value = JSON.parse(data);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* invalid message */ }
  }
  return {};
}

export function browserTargets(browsers: Browsers, host: PluginHost): { group: AgentToolGroup; live: PluginChannelHandler } {
  const local = toolGroup(browsers, host);
  const panel = liveChannel(browsers, host);
  const viewers = new Map<string, Set<PluginChannelSocket>>();
  const running = new Set<string>();
  const choices = (id: string): BrowserTargets => {
    const session = host.sessions?.get(id);
    const options = !session || session.archived || !host.links?.openChannel ? [] : host.links.list()
      .filter(link => link.outbound && session.serverIds?.includes(link.serverId))
      .map(link => ({ id: link.serverId, name: link.name }));
    return { type: 'targets', options, selected: browsers.library.target(id) };
  };

  // Tab and ref numbers are local to each machine. Never reuse a previous machine's observation.
  const observed = new WeakSet<SessionBrowser>();
  async function call(context: AgentToolContext, name: string, args: Record<string, unknown>) {
    const session = browsers.session(context.sessionId, context.projectId);
    if (name === 'browser_act' && !observed.has(session))
      throw host.error('BROWSER_STALE_REF', 'Read the current browser with browser_snapshot before acting', 409);
    const result = await dispatch(context, name, args);
    if (!result.isError && ['browser_open', 'browser_snapshot', 'browser_screenshot', 'browser_handoff'].includes(name)) observed.add(session);
    return result;
  }

  async function dispatch(context: AgentToolContext, name: string, args: Record<string, unknown>) {
    const { sessionId, signal } = context;
    const selected = browsers.library.target(sessionId);
    if (!selected) return local.call(context, name, args);
    if (!host.links?.openChannel || !choices(sessionId).options.some(option => option.id === selected))
      throw host.error('LINK_NOT_ALLOWED', unavailable, 403);
    if (running.has(sessionId)) throw host.error('BROWSER_BUSY', 'A browser operation is already running', 409);
    running.add(sessionId);
    const controller = new AbortController();
    try {
      const result = await new Promise<AgentToolResult>((resolve, reject) => {
        const fail = () => reject(host.error('LINK_FAILED', unavailable, 409));
        void host.links!.openChannel!(selected, channel, sessionId, {
          bufferedAmount: 0,
          send(data) {
            const msg = parse(data);
            if (msg.type === 'notice' && typeof msg.body === 'string') {
              host.sessions?.notify(sessionId, { title: 'Browser', body: msg.body });
            } else if (msg.type === 'result' && Array.isArray((msg.value as AgentToolResult)?.content)) {
              resolve(msg.value as AgentToolResult);
            } else if (typeof msg.code === 'string' && typeof msg.message === 'string') reject(host.error(msg.code, msg.message, 409));
            else fail();
          },
          close: fail,
        }, AbortSignal.any([signal, controller.signal])).then(socket => {
          signal.throwIfAborted();
          socket.send(JSON.stringify({ type: 'call', name, args }));
        }).catch(reject);
      });
      signal.throwIfAborted();
      const image = result.content.find(block => block.type === 'image');
      if (name === 'browser_screenshot' && image && image.mimeType === 'image/jpeg' && host.sessions?.saveImage) {
        const saved = await host.sessions.saveImage(sessionId, { name: 'screenshot.jpg', mimeType: image.mimeType, data: Buffer.from(image.data, 'base64') });
        const meta = result.content[0];
        if (meta?.type === 'text') meta.text = JSON.stringify({ ...parse(meta.text), screenshot: saved.path });
      }
      return result;
    } finally {
      controller.abort();
      running.delete(sessionId);
    }
  }

  const live: PluginChannelHandler = {
    openPeer(context, socket) {
      const allowed = () => host.settings().linkedControl === 'true' && context.canChat && !context.signal.aborted;
      if (!allowed()) { socket.close(4403); return; }
      const { sessionId, signal } = context;
      let viewer: ReturnType<PluginChannelHandler['open']>;
      let started = false;
      return { message(data, binary) {
        if (!allowed()) return socket.close(4403);
        if (started) return viewer?.message?.(data, binary);
        started = true;
        const { type, name, args } = parse(data);
        const session = browsers.session(sessionId);
        session.peer = true;
        if (type === 'watch') {
          viewer = panel.open(context, {
            get bufferedAmount() { return socket.bufferedAmount; },
            send: data => allowed() ? socket.send(data) : socket.close(4403),
            close: (code, reason) => socket.close(code, reason),
          });
          return;
        }
        if (type !== 'call' || typeof name !== 'string' || !local.tools.some(t => t.name === name) || !args || typeof args !== 'object' || Array.isArray(args)) return socket.close(4400);
        if (session.operation) return socket.send(JSON.stringify({ code: 'BROWSER_BUSY', message: 'Another operation is running' }));
        session.notifyPeer = notice => socket.send(JSON.stringify({ type: 'notice', body: notice.body }));
        void local.call({ sessionId, signal, callId: randomUUID() }, name, args as Record<string, unknown>).then(value => {
          if (allowed()) socket.send(JSON.stringify({ type: 'result', value }));
          else socket.close(4403);
        }, error => {
          socket.send(JSON.stringify({ code: error.code ?? 'BROWSER_FAILED', message: String(error.message) }));
        }).finally(() => { session.notifyPeer = undefined; });
      } };
    },

    open(context, socket) {
      const { sessionId, signal } = context;
      const targets = choices(sessionId);
      const { selected } = targets;
      const clients = viewers.get(sessionId) ?? new Set();
      viewers.set(sessionId, clients);
      clients.add(socket);
      const isOnline = () => host.links?.list().some(link => link.serverId === selected && link.outbound && link.state === 'online');
      let online = selected && isOnline();
      const sendOptions = () => {
        if (signal.aborted) return;
        const wasOnline = online;
        online = selected && isOnline();
        if (online && !wasOnline) socket.close(4000, 'Browser link restored');
        else socket.send(JSON.stringify(choices(sessionId)));
      };
      socket.send(JSON.stringify(targets));
      const unsubscribe = host.links?.onChange(sendOptions);
      signal.addEventListener('abort', () => {
        unsubscribe?.();
        clients.delete(socket);
        if (!clients.size && viewers.get(sessionId) === clients) viewers.delete(sessionId);
      }, { once: true });
      let peer: PluginChannelSocket | undefined;
      let waiting = false;
      const disconnected = () => {
        if (signal.aborted) return;
        peer = undefined;
        waiting = false;
        socket.send(JSON.stringify({ type: 'state', installed: false, running: false, tabs: [], viewport: DEFAULT_VIEWPORT }));
        socket.send(JSON.stringify({ type: 'error', code: 'LINK_FAILED', message: unavailable }));
      };
      const localView = selected ? undefined : panel.open(context, socket);
      if (selected) {
        if (!host.links?.openChannel || !targets.options.some(item => item.id === selected)) disconnected();
        else void host.links.openChannel(selected, channel, sessionId, {
          get bufferedAmount() { return socket.bufferedAmount; },
          close: disconnected,
          send(data) {
            if (typeof data === 'string') {
              const msg = parse(data);
              if (msg.type === 'wake') { host.sessions?.wake(sessionId, wakeNote); return; }
              if (msg.type === 'targets') return;
              if (msg.type === 'state') waiting = Boolean(msg.pending);
            }
            socket.send(data);
          },
        }, signal).then(connection => {
          peer = connection;
          peer.send(JSON.stringify({ type: 'watch' }));
        }, disconnected);
      }
      return { message(data, binary) {
        if (!context.canChat || signal.aborted || viewers.get(sessionId) !== clients) return;
        const msg = parse(data);
        if (msg.type === 'target') {
          const session = browsers.existing(sessionId);
          if (running.has(sessionId) || session?.operation || session?.pending || waiting)
            return socket.send(JSON.stringify({ type: 'error', code: 'BROWSER_BUSY', message: 'A browser operation is still running' }));
          if (typeof msg.id !== 'string' || (msg.id && !choices(sessionId).options.some(item => item.id === msg.id))) return;
          if (session) observed.delete(session);
          browsers.library.selectTarget(sessionId, msg.id);
          viewers.delete(sessionId);
          for (const client of clients) client.close(4000, 'Browser target changed');
        } else if (!selected) localView?.message?.(data, binary);
        else peer?.send(data);
      } };
    },
  };
  return { group: { tools: local.tools, call }, live };
}
