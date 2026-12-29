// Page-local diagnostics. All listeners die with the page. A handoff invalidates even unfinished requests.
import type { CDPSession, Page, Request, Response } from 'playwright-core';
import { BROWSER_PLUGIN_BUDGET as budget } from '@contracts';
import type { AgentToolContext, AgentToolResult, PluginHost } from '@riffet/plugin-api';
import type { Tab } from './browsers.js';
import { bodyPreview, diagnosticText, diagnosticUrl, mapStack, projectMap, redactHeaders } from './diagnostic-data.js';
import { measureMemory, memoryDelta, metrics, PerformanceTrace, type Memory } from './diagnostic-performance.js';

export { redactHeaders };

export const inspectDescription = 'Read console, errors, network (requestId for redacted detail), waterfall, storage key names, metrics (buffered lab vitals and long tasks) or memory (delta from prior sample). trace: action=start, exercise this page, then action=stop for a tab CPU profile, memory, tasks and requests. throttle: replace tab limits; omit rates to reset.';

const kinds = ['console', 'errors', 'network', 'waterfall', 'storage', 'metrics', 'memory', 'trace', 'throttle'];
export const inspectProperties = {
  kind: { type: 'string', enum: kinds },
  since: { type: 'string', description: 'ISO timestamp for console, errors and requests.' },
  filter: { type: 'string', description: 'URL substring for requests.' },
  failedOnly: { type: 'boolean', description: 'Only failed or HTTP 4xx/5xx requests.' },
  requestId: { type: 'string', description: 'Network detail with bounded text body preview, e.g. r12.' },
  sourceMap: { type: 'string', description: 'Project .map file to map matching console, error or trace script frames.' },
  action: { type: 'string', enum: ['start', 'stop'], description: 'Trace only.' },
  cpuRate: { type: 'number', minimum: 1, maximum: 20, description: 'CPU slowdown factor.' },
  latencyMs: { type: 'number', minimum: 0 },
  downloadKbps: { type: 'number', minimum: 1 },
  uploadKbps: { type: 'number', minimum: 1 },
};

interface NetworkEntry {
  id: string;
  at: string;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  ok?: boolean;
  failure?: string;
  durationMs?: number;
  timing?: ReturnType<Request['timing']>;
  requestHeaders: Record<string, string>;
  responseHeaders?: Record<string, string>;
  response?: WeakRef<Response>;
}

interface Log { at: string; type: string; text: string; location?: string; line: number; column: number }
interface PageError { at: string; message: string; stack?: string }
interface NetworkLimits { offline: boolean; latencyMs: number; downloadKbps: number; uploadKbps: number }
export interface Diagnostics {
  console: Log[];
  errors: PageError[];
  network: NetworkEntry[];
  memory?: Memory;
  trace?: PerformanceTrace;
  limits: NetworkLimits;
  paused: boolean;
  epoch: number;
  setPaused(paused: boolean): void;
}

/** browser_open owns offline, browser_inspect owns rates. Both commands must preserve the other setting. */
export async function setNetworkConditions(tab: Tab, cdp: CDPSession, changes: Partial<NetworkLimits>) {
  const limits = { ...tab.diagnostics.limits, ...changes };
  const { offline, latencyMs: latency, downloadKbps, uploadKbps } = limits;
  const network = {
    offline, latency,
    downloadThroughput: downloadKbps > 0 ? downloadKbps * 125 : -1,
    uploadThroughput: uploadKbps > 0 ? uploadKbps * 125 : -1,
  };
  // Older Chromium requires the top-level offline flag. Newer versions also accept it per rule.
  const active = offline || latency || downloadKbps > 0 || uploadKbps > 0;
  await cdp.send('Network.emulateNetworkConditionsByRule', { offline, matchedNetworkConditions: active ? [{ urlPattern: '', ...network }] : [] });
  tab.diagnostics.limits = limits;
  await cdp.send('Network.overrideNetworkState', network);
}

function push<T>(list: T[], value: T) {
  list.push(value);
  if (list.length > budget.diagnosticEntries) list.shift();
}

export function trackDiagnostics(page: Page, paused = false): Diagnostics {
  let nextRequest = 1;
  let requests = new WeakMap<Request, NetworkEntry>();
  const state: Diagnostics = {
    console: [], errors: [], network: [], paused, epoch: 0,
    limits: { offline: false, latencyMs: 0, downloadKbps: -1, uploadKbps: -1 },
    setPaused(value) {
      if (state.paused === value) return;
      state.paused = value;
      state.epoch++;
      requests = new WeakMap();
      state.console.length = state.errors.length = state.network.length = 0;
      state.memory = undefined;
      void state.trace?.stop();
      state.trace = undefined;
    },
  };
  page.once('close', () => state.setPaused(true));
  page.on('console', message => {
    if (state.paused) return;
    const { url, lineNumber, columnNumber } = message.location();
    push(state.console, { at: new Date().toISOString(), type: message.type(), text: diagnosticText(message.text()),
      location: url ? diagnosticUrl(url) : undefined, line: lineNumber + 1, column: columnNumber + 1 });
  });
  page.on('pageerror', error => {
    if (state.paused) return;
    push(state.errors, { at: new Date().toISOString(), message: diagnosticText(error.message), stack: error.stack && diagnosticText(mapStack(error.stack.slice(0, budget.diagnosticChars))) });
  });
  page.on('request', request => {
    if (state.paused) return;
    const entry = {
      id: `r${nextRequest++}`, at: new Date().toISOString(), method: request.method(), url: diagnosticUrl(request.url()),
      resourceType: request.resourceType(), requestHeaders: redactHeaders(request.headers()),
    };
    requests.set(request, entry);
    push(state.network, entry);
  });
  page.on('response', response => {
    const request = response.request();
    const entry = requests.get(request);
    if (!entry) return;
    entry.status = response.status();
    entry.ok = entry.status < 400;
    entry.responseHeaders = redactHeaders(response.headers());
    entry.response = new WeakRef(response);
    entry.timing = request.timing();
  });
  const finish = (request: Request) => {
    const entry = requests.get(request);
    if (!entry) return;
    requests.delete(request);
    entry.timing = request.timing();
    entry.durationMs = entry.timing.responseEnd >= 0 ? entry.timing.responseEnd : Date.now() - Date.parse(entry.at);
    const failure = request.failure();
    if (failure) { entry.ok = false; entry.failure = diagnosticText(failure.errorText); }
  };
  page.on('requestfailed', finish);
  page.on('requestfinished', finish);
  return state;
}

/** Most calls need only timings. Materialize a body on explicit demand for a finished, small textual response. */
async function detail({ response, ...entry }: NetworkEntry) {
  const current = response?.deref();
  const type = current?.headers()['content-type'] ?? '';
  if (!current || entry.durationMs === undefined || !/\b(json|text|xml|javascript|ecmascript|html|x-www-form-urlencoded)\b/i.test(type)) return entry;
  const sizes = await current.request().sizes().catch(() => undefined);
  if (!sizes || sizes.responseBodySize > budget.bodyCaptureBytes) return entry;
  const body = await current.body().catch(() => undefined);
  return body && body.length <= budget.bodyCaptureBytes ? { ...entry, responseBody: bodyPreview(body.toString('utf8'), type) } : entry;
}

function summaries(entries: NetworkEntry[], waterfall: boolean, since?: number) {
  const origin = since ?? (entries.length ? Math.min(...entries.map(e => e.timing?.startTime || Date.parse(e.at))) : 0);
  return entries.map(({ requestHeaders, responseHeaders, response, timing, ...entry }) => ({
    ...entry, ...(waterfall ? { offsetMs: Math.round((timing?.startTime || Date.parse(entry.at)) - origin), timing } : {}),
  }));
}

export async function inspect(tab: Tab, args: Record<string, unknown>, context: AgentToolContext, host: PluginHost, extras: Record<string, unknown>): Promise<AgentToolResult> {
  const { kind } = args;
  const { page, diagnostics: state } = tab;
  const { epoch } = state;
  const check = () => {
    context.signal.throwIfAborted();
    if (state.paused || epoch !== state.epoch) throw host.error('BROWSER_HANDOFF_PENDING', 'Diagnostics unavailable during handoff', 409);
  };
  check();
  if (typeof kind !== 'string' || !kinds.includes(kind)) throw host.error('INVALID_ARGUMENT', 'Unknown diagnostic kind');
  if (tab.pendingDialog && ['metrics', 'trace', 'storage', 'memory'].includes(kind)) throw host.error('BROWSER_FAILED', 'Respond to the dialog before inspecting this page', 409);
  if (kind !== 'throttle' && ['cpuRate', 'latencyMs', 'downloadKbps', 'uploadKbps'].some(key => args[key] !== undefined)) throw host.error('INVALID_ARGUMENT', 'Rate limits require kind=throttle');
  const text = (key: string, limit: number) => {
    const value = args[key];
    if (value === undefined) return;
    if (typeof value !== 'string' || value.length > limit) throw host.error('INVALID_ARGUMENT', `Invalid ${key}`);
    return value;
  };
  const since = text('since', 40);
  const from = since ? Date.parse(since) : 0;
  if (!Number.isFinite(from)) throw host.error('INVALID_ARGUMENT', 'since must be a timestamp');
  const map = await projectMap(args.sourceMap, context, host.error);
  check();
  const data = await collect();
  const title = tab.pendingDialog ? '' : await page.title().catch(() => '');
  check();
  const payload = { untrusted: true, tab: tab.id, title: diagnosticText(title), url: diagnosticUrl(page.url()), ...(tab.isolated ? { isolated: true } : {}), kind, ...data, ...extras };
  return { content: [{ type: 'text', text: JSON.stringify(payload) }] };

  async function collect(): Promise<Record<string, unknown>> {
    if (kind === 'console') return { entries: state.console.filter(e => Date.parse(e.at) > from).map(e => ({
      ...e, original: e.location && map?.({ url: e.location, line: e.line, column: e.column }),
    })) };
    if (kind === 'errors') return { entries: state.errors.filter(e => Date.parse(e.at) > from).map(e => ({
      ...e, stack: e.stack && map ? mapStack(e.stack, map) : e.stack,
    })) };
    if (kind === 'network' || kind === 'waterfall') {
      const id = text('requestId', 20);
      if (id) {
        const entry = state.network.find(e => e.id === id);
        if (!entry) throw host.error('INVALID_ARGUMENT', `No recorded network request ${id} on tab ${tab.id}`);
        return { request: await detail(entry) };
      }
      const filter = text('filter', 500)?.toLowerCase();
      const entries = state.network.filter(e => Date.parse(e.at) > from && (!filter || e.url.toLowerCase().includes(filter)) && (args.failedOnly !== true || e.ok === false));
      return { entries: summaries(entries, kind === 'waterfall') };
    }
    if (kind === 'storage') {
      const storage = await page.evaluate(limit => ({
        origin: location.origin,
        localStorage: Object.keys(localStorage).slice(0, limit).map(key => key.slice(0, limit)),
        sessionStorage: Object.keys(sessionStorage).slice(0, limit).map(key => key.slice(0, limit)),
        cookies: document.cookie.split(';').slice(0, limit).map(part => part.split('=')[0]!.trim().slice(0, limit)).filter(Boolean),
      }), budget.diagnosticEntries).catch(() => ({ error: 'Storage is unavailable on this page' }));
      return { storage };
    }
    if (kind === 'metrics') {
      const { viewport, ...reading } = await metrics(page);
      return { metrics: reading, viewport };
    }
    const cdp = tab.cdp ??= await page.context().newCDPSession(page);
    check();
    if (kind === 'memory') {
      const memory = await measureMemory(cdp);
      check();
      const delta = memoryDelta(state.memory, memory);
      state.memory = memory;
      return { memory, delta };
    }
    if (kind === 'trace') {
      if (args.action === 'start') {
        if (state.trace) throw host.error('INVALID_ARGUMENT', 'Stop the previous trace before starting another');
        const trace = state.trace = new PerformanceTrace(cdp);
        try { return { trace: await trace.start() }; }
        catch (cause) {
          if (state.trace === trace) state.trace = undefined;
          await trace.stop();
          throw cause;
        }
      }
      if (args.action !== 'stop' || !state.trace) throw host.error('INVALID_ARGUMENT', 'Start a trace on this tab before stopping it');
      const trace = state.trace;
      let report;
      try { report = await trace.report(map); }
      finally { if (state.trace === trace) state.trace = undefined; }
      if (!report) throw host.error('BROWSER_FAILED', 'Trace unavailable', 409);
      check();
      const entries = state.network.filter(e => Date.parse(e.at) >= report.since && Date.parse(e.at) <= report.since + report.durationMs);
      return { trace: report, waterfall: summaries(entries, true, report.since), metrics: await metrics(page, report.since, report.since + report.durationMs) };
    }
    const rate = (key: string, fallback: number, min: number, max: number) => {
      const value = args[key];
      if (value === undefined) return fallback;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw host.error('INVALID_ARGUMENT', `${key} must be ${min}–${max}`);
      return value;
    };
    const cpuRate = rate('cpuRate', 1, 1, 20);
    const latency = rate('latencyMs', 0, 0, 60_000);
    const download = rate('downloadKbps', -1, 1, 10_000_000);
    const upload = rate('uploadKbps', -1, 1, 10_000_000);
    await setNetworkConditions(tab, cdp, { latencyMs: latency, downloadKbps: download, uploadKbps: upload });
    check();
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
    return { cpuRate, ...state.limits };
  }
}
