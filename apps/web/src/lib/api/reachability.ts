import { HttpError } from '../errors';

/**
 * Whether the entry server and each linked server answered the last request, as the request layer
 * observes it. Listeners are list stores that flip offline or recover without waiting for a poll.
 */
export interface ServerReachabilityEvent {
  /** The linked server id, or undefined for the entry server. */
  serverId?: string;
  reachable: boolean;
  /** A failed request or gateway response needs confirmation from the session list. */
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

function gatewayUnavailable(status: number, code?: string): boolean {
  return !code && (status === 502 || status === 503 || status === 504);
}

export function isUnreachable(error: unknown): boolean {
  if (error instanceof HttpError) {
    return error.status === 0 || gatewayUnavailable(error.status, error.code)
      || SERVER_UNAVAILABLE_CODES.has(error.code ?? '');
  }
  return (error as { name?: unknown } | undefined)?.name === 'TimeoutError';
}

/** A single failed fetch can be specific to that request. Check the affected server's list. */
export function reportRequestFailed(serverId?: string): void {
  emitServerReachability({ ...(serverId ? { serverId } : {}), reachable: false, probe: true });
}

/**
 * A response arrived. A request to a linked server passes through the entry server, so an answer
 * proves the entry server up even when the linked one is offline or stopping.
 */
export function reportResponse(serverId: string | undefined, status: number, ok: boolean, code?: string): void {
  if (ok) {
    emitServerReachability({ reachable: true });
    if (serverId) emitServerReachability({ serverId, reachable: true });
  } else if (code && SERVER_UNAVAILABLE_CODES.has(code)) {
    if (serverId) emitServerReachability({ reachable: true });
    emitServerReachability({ ...(serverId ? { serverId } : {}), reachable: false });
  } else if (gatewayUnavailable(status, code)) {
    reportRequestFailed(serverId);
  } else {
    emitServerReachability({ reachable: true });
    if (serverId) emitServerReachability({ serverId, reachable: true });
  }
}
