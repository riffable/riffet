import { AppError } from './errors.js';

/**
 * Fault-isolation boundaries for callbacks that run outside Fastify's `setErrorHandler` (raw TCP/TLS
 * connections, HTTP/2 streams, WebSocket handlers, internal listener fan-out). A bug or peer-triggered
 * edge case on one connection or subscriber is logged and contained to that connection rather than
 * unwinding into an uncaught exception that takes the entire server down.
 */

interface ClosableSocket {
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  close?: (code?: number, reason?: string) => void;
  terminate?: () => void;
  destroy?: () => void;
  readyState?: number;
}

function logBoundaryError(scope: string, error: unknown): void {
  if (error instanceof AppError && error.statusCode < 500) {
    console.warn(`[riffet] ${scope} rejected (${error.code}): ${error.message}`);
    return;
  }
  console.error(`[riffet] ${scope} error:`, error instanceof Error ? error.stack ?? error.message : error);
}

/** Wraps an event/connection callback so synchronous or async throws stay contained. */
export function guardCallback<Args extends unknown[]>(
  scope: string,
  fn: (...args: Args) => unknown,
  onError?: (error: unknown, ...args: Args) => void,
): (...args: Args) => void {
  return (...args: Args) => {
    const handle = (error: unknown) => {
      logBoundaryError(scope, error);
      try { onError?.(error, ...args); } catch { /* cleanup must never throw */ }
    };
    try {
      const result = fn(...args);
      if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(result).catch(handle);
      }
    } catch (error) {
      handle(error);
    }
  };
}

/**
 * Wraps a WebSocket route handler: ensures the socket always has an `'error'` listener and isolates
 * both synchronous and asynchronous handler failures to closing that single socket.
 */
export function guardWebSocket<Socket extends ClosableSocket, Request>(
  scope: string,
  fn: (socket: Socket, request: Request) => unknown,
): (socket: Socket, request: Request) => void {
  return (socket: Socket, request: Request) => {
    socket.on?.('error', () => undefined);
    const cleanup = (error: unknown) => {
      try {
        if (error instanceof AppError && error.statusCode < 500 && typeof socket.close === 'function') {
          socket.close(1008, error.message.slice(0, 120));
        } else if (typeof socket.terminate === 'function') {
          socket.terminate();
        } else if (typeof socket.close === 'function') {
          socket.close(1011, 'Internal server error');
        } else {
          socket.destroy?.();
        }
      } catch { /* socket already closed */ }
    };
    guardCallback(scope, fn, cleanup)(socket, request);
  };
}

/** Fans out an internal event to listeners so one failing subscriber cannot break the emitter or peers. */
export function emitSafe<Args extends unknown[]>(
  listeners: Iterable<(...args: Args) => void>,
  scope: string,
  ...args: Args
): void {
  for (const listener of [...listeners]) {
    try { listener(...args); }
    catch (error) { logBoundaryError(`${scope} listener`, error); }
  }
}
