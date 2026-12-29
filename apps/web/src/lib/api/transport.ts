import type { ApiError, AppLocale } from '@contracts';
import { CLIENT_FEATURES_HEADER, CLIENT_LOCALE_HEADER, PLUGIN_CAPABILITIES_HEADER, TERMINAL_APPEARANCE_HEADER, pluginCapabilitiesValue } from '@contracts';
import { i18n } from '@lingui/core';
import { HttpError } from '../errors';
import { serverPath } from '../server-routing';
import { pageTerminalAppearance } from '../terminal-theme';
import { reportRequestFailed, reportResponse } from './reachability';

/**
 * What this web client can decode. Every request names it in the features header; a stream that
 * cannot set headers (the browser's `EventSource`) carries the same value in its URL instead.
 */
export const CLIENT_FEATURES = 'quick-chat,pi-agent,antigravity-agent,projectless-tasks,plugin-agents,session-references-v1,linked-team-v1';

/** Native browser loads cannot send the feature header used by JSON requests. Also addresses the path to its server. */
export function withClientFeatures(path: string): string {
  const [url, hash] = serverPath(path).split('#', 2);
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}features=${encodeURIComponent(CLIENT_FEATURES)}${hash ? `#${hash}` : ''}`;
}

/** What this client draws of a plugin's interface: the server filters views, page items and command results by it (`PLUGIN_CLIENT_CAPABILITIES.web`). */
const PLUGIN_CAPABILITIES = pluginCapabilitiesValue('web');

let csrfToken = '';

export function setCsrfToken(value: string | undefined): void {
  csrfToken = value ?? '';
}

/**
 * Status and poll reads give up when no response has started after this long. Each poller lets one
 * read run at a time, so a half-open connection that never answers would otherwise freeze it while
 * it still looks current. Only the wait for the response is timed: a large list arriving slowly over
 * a weak link is still arriving, and cutting its body off would turn "slow" into "never".
 */
const STATUS_TIMEOUT_MS = 15_000;
const responseDeadlines = new WeakMap<AbortSignal, () => void>();
/** Signals their deadline aborted: an engine may reject with a plain AbortError rather than the reason. */
const expired = new WeakSet<AbortSignal>();
export function timeout(ms = STATUS_TIMEOUT_MS, cancellation?: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const signal = cancellation ? AbortSignal.any([controller.signal, cancellation]) : controller.signal;
  const timer = setTimeout(() => {
    if (signal.aborted) return;
    expired.add(signal);
    controller.abort(new DOMException('The server did not answer in time', 'TimeoutError'));
  }, ms);
  responseDeadlines.set(signal, () => clearTimeout(timer));
  return signal;
}

let unauthenticatedHandler: (() => void) | undefined;

/** Called when the server says the browser's sign-in is gone (not a backend's own 401). */
export function onUnauthenticated(handler: (() => void) | undefined): void {
  unauthenticatedHandler = handler;
}

let sessionDeletedHandler: ((sessionId: string) => void) | undefined;

/** Called with the conversation a request named when the server answers `410 SESSION_DELETED`. */
export function onSessionDeletedResponse(handler: ((sessionId: string) => void) | undefined): void {
  sessionDeletedHandler = handler;
}

async function responsePayload(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') ?? '';
  return contentType.includes('application/json') ? response.json() : response.text();
}

const LINKED_API_PATH = /^\/api\/servers\/([^/?#]+)\//;

export function routedServerId(path: string): string | undefined {
  const match = LINKED_API_PATH.exec(path);
  return match ? decodeURIComponent(match[1]!) : undefined;
}

/** Shared authentication and errors for JSON requests and streamed responses. */
export async function requestResponse(path: string, init: RequestInit = {}): Promise<Response> {
  // Before anything is awaited, so a request inside `withServer` is addressed to that server.
  path = serverPath(path);
  const targetServerId = routedServerId(path);
  const headers = new Headers(init.headers);
  // The web has the quick-chat and pi surfaces, so every read asks the server to include them.
  headers.set(CLIENT_FEATURES_HEADER, CLIENT_FEATURES);
  if (!headers.has(CLIENT_LOCALE_HEADER)) {
    const active = i18n.locale;
    const locale: AppLocale = active === 'en' || active === 'pseudo' ? 'en' : 'zh-Hans';
    headers.set(CLIENT_LOCALE_HEADER, locale);
  }
  // A caller may name another client's set (the plugin preview in plugin management).
  if (!headers.has(PLUGIN_CAPABILITIES_HEADER)) headers.set(PLUGIN_CAPABILITIES_HEADER, PLUGIN_CAPABILITIES);
  // A FormData body gets its multipart boundary from the browser.
  if (init.body !== undefined && !(init.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (init.method && !['GET', 'HEAD', 'OPTIONS'].includes(init.method.toUpperCase())) {
    headers.set('X-CSRF-Token', csrfToken);
    if (typeof document !== 'undefined' && typeof getComputedStyle === 'function') {
      const appearance = pageTerminalAppearance();
      headers.set(TERMINAL_APPEARANCE_HEADER, `${appearance.foreground};${appearance.background}`);
    }
  }
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers, credentials: 'same-origin' });
    init.signal?.throwIfAborted();
  } catch (error) {
    // A timed read that went quiet is a lost connection; only the caller's own abort is passed through.
    if (init.signal?.aborted && !expired.has(init.signal)) throw error;
    // Best-effort keepalive beacons (e.g. tab-hide metrics/jank uploads) are subject to browser
    // 64 KB quotas and lifecycle aborts; their failure must not mark the workbench offline.
    if (!init.keepalive) reportRequestFailed(targetServerId);
    throw new HttpError(0, error instanceof Error ? error.message : 'Network request failed');
  } finally {
    if (init.signal) responseDeadlines.get(init.signal)?.();
  }
  if (!response.ok && !(response.status === 304 && headers.has('If-None-Match'))) {
    const payload = await responsePayload(response);
    init.signal?.throwIfAborted();
    const apiError = payload as ApiError | undefined;
    const code = apiError?.error?.code;
    if (response.status === 401 && code === 'UNAUTHENTICATED') unauthenticatedHandler?.();
    if (response.status === 410 && code === 'SESSION_DELETED') {
      // Only the id the server names: a fork or handoff of a live source may fail on a deleted new id.
      const details: unknown = apiError?.error?.details;
      const named = typeof details === 'object' && details !== null ? (details as { sessionId?: unknown }).sessionId : undefined;
      if (typeof named === 'string' && named) sessionDeletedHandler?.(named);
    }
    reportResponse(targetServerId, response.status, false, code);
    throw new HttpError(
      response.status,
      apiError?.error?.message ?? (typeof payload === 'string' ? payload : response.statusText),
      code,
      apiError?.error?.details,
      apiError?.error?.params,
    );
  }
  reportResponse(targetServerId, response.status, true);
  return response;
}

export async function readSseStream(
  response: Response,
  onEvent: (event: string, data: string) => void,
): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const dispatch = (block: string) => {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length) onEvent(event, data.join('\n'));
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let end: RegExpExecArray | null;
      while ((end = /\r?\n\r?\n/.exec(buffer))) {
        dispatch(buffer.slice(0, end.index));
        buffer = buffer.slice(end.index + end[0].length);
      }
    }
    const rest = buffer + decoder.decode();
    if (rest.trim()) dispatch(rest);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** One round trip; `response` is kept for callers that need headers (a list's `ETag`). */
async function send<T>(path: string, init: RequestInit): Promise<{ data: T; response: Response }> {
  const response = await requestResponse(path, init);
  // Conditional list reads have no payload when the server returns 304.
  if (response.status === 204 || response.status === 304) return { data: undefined as T, response };
  return { data: await responsePayload(response) as T, response };
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  return (await send<T>(path, init)).data;
}

/** A list read that may be answered "unchanged since `etag`" instead of with the list. */
export type ConditionalList<T> = { unchanged: true } | { unchanged: false; data: T; etag?: string };

/**
 * Sends `If-None-Match` when the caller holds an ETag. A server without ETag support answers 200
 * with no header, which reads as a changed list with nothing to remember, so nothing is skipped.
 */
export async function requestList<T>(path: string, etag?: string, signal?: AbortSignal): Promise<ConditionalList<T>> {
  const { data, response } = await send<T>(path, { ...(etag ? { headers: { 'If-None-Match': etag } } : {}), ...(signal ? { signal } : {}) });
  if (response.status === 304) return { unchanged: true };
  return { unchanged: false, data, ...(response.headers.get('ETag') ? { etag: response.headers.get('ETag')! } : {}) };
}

/** The revision a list ETag (`W/"12"`) names, or undefined for anything else. */
export function etagRevision(etag: string | undefined): number | undefined {
  const match = etag ? /^(?:W\/)?"(\d+)"$/.exec(etag) : null;
  return match ? Number(match[1]) : undefined;
}

export const queryString = (params: object): string => {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '' && value !== false) query.set(key, value === true ? '1' : String(value));
  const text = query.toString();
  return text ? `?${text}` : '';
};

export const json = (method: string, body?: unknown): RequestInit => ({
  method,
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

/** The live source of an assistant request stays in the transport, outside the durable outbox. */
export const workbenchPost = (body: unknown, connectionId?: string): RequestInit => ({
  ...json('POST', body),
  ...(connectionId ? { headers: { 'X-Riffet-Workbench': connectionId } } : {}),
});
