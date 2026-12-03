import { HttpError } from '../errors';

/**
 * Whether the entry server and each linked server answered the last request, as the request layer
 * observes it. Listeners are list stores that flip offline or recover without waiting for a poll.
 */
export interface ServerReachabilityEvent {
  /** The linked server id, or undefined for the entry server. */
  serverId?: string;
  reachable: boolean;
  /** True when a single timed-out read should trigger a probe instead of flipping an open stream offline at once. */
  probe?: boolean;
}

const reachabilityListeners = new Set<(event: ServerReachabilityEvent) => void>();

/**
 * Notifies listeners whenever a request proves a server reachable or unreachable, so list stores
 * flip to offline or recover without waiting for the next background poll.
 */
export function subscribeServerReachability(listener: (event: ServerReachabilityEvent) => void): () => void {
  reachabilityListeners.add(listener);
  return () => { reachabilityListeners.delete(listener); };
}

function emitServerReachability(event: ServerReachabilityEvent): void {
  for (const listener of reachabilityListeners) listener(event);
}

/** Codes the server returns before accepting work because it or a linked peer is stopping, starting, or offline. */
export const SERVER_UNAVAILABLE_CODES = new Set([
  'DISPATCH_STOPPED',
  'SERVICE_STARTING',
  'SERVICE_CLOSED',
  'TERMINAL_SERVICE_CLOSED',
  'LINK_OFFLINE',
]);

/**
 * The server could not be reached, a gateway in front of it answered for it (a restart behind a
 * proxy's 502/503/504), or a timed read never started. None of these say anything about the sign-in;
 * the app's own 500 does say something, and is shown as the error it is.
 */
export function isUnreachable(error: unknown): boolean {
  if (error instanceof HttpError) return error.status === 0 || error.status === 502 || error.status === 503 || error.status === 504;
  return (error as { name?: unknown } | undefined)?.name === 'TimeoutError';
}

/** No response arrived. `serverId` is the linked server the request was routed to, if any. */
export function reportRequestFailed(serverId: string | undefined, timedOut: boolean): void {
  emitServerReachability({
    ...(serverId ? { serverId } : {}),
    reachable: false,
    ...(timedOut ? { probe: true } : {}),
  });
}

/**
 * A response arrived. A request to a linked server passes through the entry server, so an answer
 * proves the entry server up even when the linked one is offline or stopping.
 */
export function reportResponse(serverId: string | undefined, status: number, ok: boolean, code?: string): void {
  if (ok) {
    emitServerReachability({ reachable: true });
    if (serverId) emitServerReachability({ serverId, reachable: true });
  } else if (code === 'LINK_OFFLINE' && serverId) {
    emitServerReachability({ reachable: true });
    emitServerReachability({ serverId, reachable: false });
  } else if (code && SERVER_UNAVAILABLE_CODES.has(code)) {
    if (serverId) emitServerReachability({ reachable: true });
    emitServerReachability({ ...(serverId ? { serverId } : {}), reachable: false });
  } else if (!code && (status === 502 || status === 503 || status === 504)) {
    emitServerReachability({ ...(serverId ? { serverId } : {}), reachable: false });
  } else {
    emitServerReachability({ reachable: true });
    if (serverId) emitServerReachability({ serverId, reachable: true });
  }
}
