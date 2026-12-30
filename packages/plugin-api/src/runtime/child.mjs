// Runs inside the process an installed plugin package lives in (docs/PLUGIN_ARCHITECTURE.md "独立包").
//
// The server starts this file with Node's permission model on: it may read this file, the package
// directory and the plugin's own state directory, write only the latter, and start no child
// process, worker, addon or WASI instance. It imports nothing but Node built-ins because nothing
// else is readable. The package's server entry is loaded here and handed a proxy `PluginHost`
// whose calls go back to the server over IPC; the server decides what each one may do.
//
// Protocol: JSON messages `{ id, method, params }` and `{ id, result | error }` in both directions, one per line:
// the server's on stdin, this process's on stdout (packages/plugin-api/src/runtime/protocol.ts). The package's
// own writes to stdout (`console.log`) go to stderr, which the server keeps only as the last lines of a failure.

import { AsyncLocalStorage } from 'node:async_hooks';
import { pathToFileURL } from 'node:url';
import { connect, createServer } from 'node:net';

const REQUEST_TIMEOUT_MS = 60_000;
const DISPOSE_STEP_MS = 2_000;

if (process.stdin.isTTY) throw new Error('this file is started by Riffet');

// Only this namespace can reach the bridge. The host owns and checks every destination on
// the other side of the mounted Unix socket. Both built-in fetch and http(s) use the proxy.
const [, , socketPath, connections] = process.argv;
if (socketPath) {
  const bridge = createServer(client => {
    const upstream = connect(socketPath);
    client.on('error', () => client.destroy());
    upstream.on('error', () => upstream.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  bridge.maxConnections = Number(connections);
  await new Promise((resolve, reject) => {
    bridge.once('error', reject);
    const proxy = new URL(process.env.HTTP_PROXY);
    bridge.listen(Number(proxy.port), proxy.hostname, resolve);
  });
  bridge.unref();
}

const writeOut = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
const send = message => { writeOut(`${JSON.stringify(message)}\n`); };

let nextId = 1;
const pending = new Map();
const state = { pluginId: '', stateDir: '', settings: {}, secrets: {}, executables: {}, modelSourcesInUse: [], granted: [] };
let plugin;
let activation;
const flows = new Map();
/** The `signal` of each command running now. */
const running = new Set();
/** Cancellation addresses the request on this pipe, including speech preheating. */
const runningQueries = new Map();
const gatewayCalls = new AsyncLocalStorage();

const describe = error => (error instanceof Error && error.message ? error.message : String(error));
const failure = error => {
  const params = error?.params;
  return {
    message: describe(error),
    ...(typeof error?.code === 'string' ? { code: error.code } : {}),
    ...(Number.isInteger(error?.statusCode) ? { statusCode: error.statusCode } : {}),
    // Copy scalars so an unexpected object can neither break JSON serialization nor add protocol fields.
    ...(params && typeof params === 'object' && !Array.isArray(params) ? {
      params: Object.fromEntries(Object.entries(params).filter(([, value]) => typeof value === 'string' || Number.isFinite(value))),
    } : {}),
  };
};

/** A request to the server. It stops waiting after a while, so a plugin never hangs on a server that no longer answers. */
function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, REQUEST_TIMEOUT_MS);
    timer.unref();
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    send({ id, method, params });
  });
}

const unsupported = what => Object.assign(new Error(`${what} is not available to an installed package`), { code: 'PLUGIN_HOST_UNSUPPORTED', statusCode: 501 });

// Pure helpers of the server's gateway module, copied because nothing outside the package is readable here.
const gatewayBaseUrl = (baseUrl, segment = '/v1') => {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = /\/v\d+$/.test(path) ? path : `${path}${segment}`;
  return url.toString().replace(/\/$/, '');
};
const gatewayRootUrl = baseUrl => {
  const url = new URL(baseUrl);
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/v\d+$/, '');
  return url.toString().replace(/\/$/, '');
};
const effortOption = (levels, declaredDefault) => {
  const unique = [...new Set(levels.filter(level => typeof level === 'string' && level.trim()).map(level => level.trim()))];
  if (!unique.length) return undefined;
  return {
    id: 'effort', name: 'Reasoning effort', category: 'thought_level', type: 'select',
    currentValue: declaredDefault && unique.includes(declaredDefault) ? declaredDefault : unique[0],
    options: unique.map(level => ({ value: level, name: level })),
  };
};

const host = {
  logger: Object.fromEntries(['debug', 'info', 'warn', 'error'].map(level => [level, message => process.stderr.write(String(message) + '\n')])),
  get id() { return state.pluginId; },
  stateDir: async () => state.stateDir,
  settings: () => state.settings,
  secrets: {
    get: name => state.secrets[name],
    async set(name, value) {
      await call('host.secrets.set', { name, value });
      if (value === null) delete state.secrets[name]; else state.secrets[name] = value;
    },
  },
  // `process.exec`: a command the package declared runs on the host, outside this sandbox, in the package's state directory
  // (`options.cwd` is accepted and ignored). The package never learns a host path: `resolveCli` answers with the name.
  runProcess: async (file, args, options = {}) => {
    if (typeof file !== 'string' || !Object.hasOwn(state.executables, file)) throw unsupported('runProcess');
    const { timeoutMs, maxOutputBytes, env } = options;
    return call('host.exec', { command: file, args, ...(timeoutMs !== undefined ? { timeoutMs } : {}), ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}), ...(env ? { env } : {}) });
  },
  resolveCli: name => (typeof name === 'string' && Object.hasOwn(state.executables, name) && state.executables[name] === true ? name : undefined),
  modelSourceInUse: id => state.modelSourcesInUse.includes(id),
  gateway: {
    fetchModels(request) {
      if (typeof request?.select === 'function') return Promise.reject(unsupported('gateway.fetchModels with select'));
      const { signal: _signal, select: _select, ...plain } = request ?? {};
      return call('host.gateway.fetchModels', { request: plain, gatewayCall: gatewayCalls.getStore() });
    },
    fetchText(request) {
      if (request?.signal?.aborted) return Promise.reject(request.signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
      const { signal: _signal, ...plain } = request ?? {};
      return call('host.gateway.fetchText', { request: plain, gatewayCall: gatewayCalls.getStore() });
    },
    baseUrl: gatewayBaseUrl,
    rootUrl: gatewayRootUrl,
    effortOption,
  },
  invalidateModelCatalogs: () => { call('host.invalidateModelCatalogs').catch(() => undefined); },
  views: {
    invalidate: topic => { call('host.views.invalidate', topic !== undefined ? { topic } : {}).catch(() => undefined); },
  },
  get tasks() {
    return state.granted.includes('tasks.run') ? { start: (projectId, actionId, params, options) => call('host.tasks.start', { projectId, actionId, ...(params ? { params } : {}), ...(options?.providerId ? { providerId: options.providerId } : {}), ...(options?.confirm ? { confirm: options.confirm } : {}) }) } : undefined;
  },
  error: (code, message, statusCode, params) => Object.assign(new Error(message), { code, statusCode, params }),
};

/** A page context as the plugin reads it: no `path` on the page itself. */
const pageContext = (locale, path) => (path ? { locale, path } : { locale });

function projectOf({ handle, id, name }) {
  return {
    id, name,
    exists: path => call('project.exists', { handle, path }),
    readText: async (path, maxBytes) => (await call('project.readText', { handle, path, maxBytes })) ?? undefined,
    list: path => call('project.list', { handle, path }),
  };
}

const sourceOf = id => activation?.contributions.modelSources?.find(source => source.id === id);
const providerOf = id => {
  const provider = activation?.contributions.taskProviders?.find(item => item.id === id);
  if (!provider) throw new Error(`no task provider ${id}`);
  return provider;
};
const commandOf = id => {
  const commands = activation?.contributions.commands;
  const command = commands && Object.hasOwn(commands, id) ? commands[id] : undefined;
  if (!command || typeof command.run !== 'function') throw new Error(`no command ${id}`);
  return command;
};
const queryOf = id => {
  const queries = activation?.contributions.queries;
  const handler = queries && Object.hasOwn(queries, id) ? queries[id] : undefined;
  if (!handler || typeof handler.run !== 'function') throw new Error(`no query ${id}`);
  return handler;
};
const avatarStyleOf = id => {
  const styles = activation?.contributions.avatarStyles;
  const style = styles && Object.hasOwn(styles, id) ? styles[id] : undefined;
  if (!style || typeof style.generate !== 'function') throw new Error(`no avatar style ${id}`);
  return style;
};
const actionOf = id => {
  const actions = activation?.contributions.actions;
  const action = actions && Object.hasOwn(actions, id) ? actions[id] : undefined;
  if (!action) throw new Error(`no action ${id}`);
  return action;
};

async function bounded(run, ms) {
  let timer;
  try {
    await Promise.race([Promise.resolve().then(run), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`did not finish within ${ms / 1000}s`)), ms); })]);
  } finally { clearTimeout(timer); }
}

// Only the speech registration service is exposed. Each child owns one activation.
// The parent revalidates metadata, binds the package ID and pulls a single block per read.
function speechServices({ version, maxChunkBytes }, scope) {
  const providers = new Map();
  const streams = new Map();
  async function remove(key) {
    const provider = providers.get(key);
    if (!providers.delete(key)) return;
    try {
      if (!scope.signal.aborted) await call('speech.remove', { key });
    } finally { await provider.dispose?.(); }
  }
  const registry = {
    version,
    async register(provider) {
      scope.signal.throwIfAborted();
      const { id, title, capabilities, voices } = provider;
      if (provider.runtime || typeof provider.createSession !== 'function' || typeof provider.ready !== 'function') {
        throw unsupported('this speech provider');
      }
      const key = nextId++;
      providers.set(key, provider);
      try {
        await call('speech.register', { key, id, title, capabilities, voices, warm: typeof provider.warm === 'function' });
      } catch (error) { providers.delete(key); throw error; }
      return () => { void remove(key).catch(() => {}); };
    },
  };
  host.services = {
    get(plugin, name, range) {
      if (plugin === 'riffet.speech-output' && name === 'providers' && ['^1', '^1.0.0', version].includes(range)) return registry;
    },
  };
  async function* frames({ key, voice, text }, controller) {
    const { signal } = controller;
    const session = await providers.get(key).createSession({ voice, signal });
    const cancel = () => { void Promise.resolve().then(() => session.cancel()).catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) { cancel(); signal.throwIfAborted(); }
      // A provider may need its reader running before write or flush settles.
      const input = (async () => { await session.write(text); signal.throwIfAborted(); await session.flush(); })();
      void input.catch(() => controller.abort());
      for await (const block of session.audio) {
        signal.throwIfAborted();
        if (!(block instanceof Uint8Array) || !block.length || block.length % 2 || block.length > maxChunkBytes) throw Error('Invalid speech block');
        yield Buffer.from(block).toString('base64');
      }
      await input;
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', cancel);
      await session.close();
    }
  }
  async function stop({ handle }) {
    const job = streams.get(handle);
    if (!job) return null;
    streams.delete(handle);
    job.controller.abort();
    // Never block speech.cancel behind a slow/discard iterator.next(): a timeout kills the plugin process.
    const cleanup = Promise.resolve().then(() => job.iterator.return()).catch(() => {});
    let timer;
    await Promise.race([cleanup, new Promise(resolve => { timer = setTimeout(resolve, 1500); timer.unref?.(); })]);
    clearTimeout(timer);
    return null;
  }
  scope.onDispose(async () => {
    await Promise.allSettled([...streams.keys()].map(handle => stop({ handle })));
    await Promise.all([...providers.keys()].map(remove));
  });
  return {
    'speech.ready': ({ key }) => providers.get(key).ready(),
    async 'speech.warm'({ key }, requestId) {
      const controller = new AbortController();
      runningQueries.set(requestId, controller);
      try { await providers.get(key).warm(controller.signal); }
      finally { runningQueries.delete(requestId); }
    },
    async 'speech.read'({ start, handle }) {
      if (start) {
        const controller = new AbortController();
        streams.set(handle, { controller, iterator: frames(start, controller) });
      }
      const job = streams.get(handle);
      if (!job) return null;
      try {
        const part = await job.iterator.next();
        if (!part.done) return part.value;
        streams.delete(handle);
        return null;
      } catch (error) {
        streams.delete(handle);
        throw error;
      }
    },
    'speech.cancel': stop,
  };
}

const handlers = {
  async load({ entry, pluginId, stateDir, settings, secrets, executables, modelSourcesInUse, granted }) {
    Object.assign(state, { pluginId, stateDir, settings, secrets, executables: executables ?? {}, modelSourcesInUse: modelSourcesInUse ?? [], granted: granted ?? [] });
    const exported = (await import(pathToFileURL(entry).href)).default;
    if (!exported || typeof exported.activate !== 'function') throw new Error('the server entry must export default { activate }');
    plugin = exported;
    return { protocol: 1 };
  },
  state({ settings, secrets, executables, modelSourcesInUse }) { Object.assign(state, { settings, secrets, executables: executables ?? {}, modelSourcesInUse: modelSourcesInUse ?? [] }); return null; },

  async activate({ generation, speech }) {
    const controller = new AbortController();
    const disposers = [];
    const current = { controller, disposers, ended: false, contributions: {} };
    const scope = {
      generation, signal: controller.signal,
      onDispose(fn) {
        if (!current.ended) disposers.push(fn);
        else bounded(fn, DISPOSE_STEP_MS).catch(() => undefined);
      },
    };
    activation = current;
    if (speech) Object.assign(handlers, speechServices(speech, scope));
    const contributions = (await plugin.activate(host, scope)) ?? {};
    current.contributions = contributions;
    const unsupportedKinds = ['sharePublisher', 'runtimeHooks', 'agentBackends'].filter(key => contributions[key] !== undefined && !(Array.isArray(contributions[key]) && contributions[key].length === 0));
    return {
      modelSources: (contributions.modelSources ?? []).map(source => ({
        id: source.id, label: source.label,
        ...(source.role ? { role: source.role } : {}),
        ...(Array.isArray(source.protocols) ? { protocols: [...source.protocols] } : {}),
        ...(Array.isArray(source.backends) ? { backends: [...source.backends] } : {}),
        ...(source.defaultEndpoint ? { defaultEndpoint: source.defaultEndpoint } : {}),
        ...(source.overridable ? { overridable: [...source.overridable] } : {}),
        ...(source.loginAction ? { loginAction: source.loginAction } : {}),
        ...(source.hint ? { hint: { text: source.hint.text, ...(source.hint.command ? { command: source.hint.command } : {}) } } : {}),
        ...(typeof source.status === 'function' ? { status: true } : {}),
        ...(typeof source.usageKey === 'function' ? { usageKey: true } : {}),
        ...(typeof source.usage === 'function' ? { usage: true } : {}),
      })),
      taskProviders: (contributions.taskProviders ?? []).map(provider => ({ id: provider.id, diagnostics: typeof provider.diagnostics === 'function' })),
      actions: Object.entries(contributions.actions ?? {}).map(([id, action]) => ({ id, label: action.label, kind: action.kind })),
      commands: Object.keys(contributions.commands ?? {}),
      queries: Object.keys(contributions.queries ?? {}),
      avatarStyles: Object.keys(contributions.avatarStyles ?? {}),
      status: typeof contributions.status === 'function',
      doctorChecks: typeof contributions.doctorChecks === 'function',
      page: typeof contributions.page?.read === 'function',
      pageSet: typeof contributions.page?.set === 'function',
      unsupported: unsupportedKinds,
    };
  },

  async dispose() {
    const current = activation;
    if (!current) return { failures: [] };
    current.ended = true;
    current.controller.abort();
    for (const controller of running) controller.abort();
    for (const controller of runningQueries.values()) controller.abort();
    const failures = [];
    for (const dispose of [...(typeof current.contributions.dispose === 'function' ? [() => current.contributions.dispose()] : []), ...[...current.disposers].reverse()]) {
      try { await bounded(dispose, DISPOSE_STEP_MS); } catch (error) { failures.push(describe(error)); }
    }
    current.disposers.length = 0;
    flows.clear();
    return { failures };
  },

  async 'action.run'({ id }) {
    const now = Date.now();
    for (const [key, entry] of flows) if (entry.expiresAt <= now) flows.delete(key);
    while (flows.size >= 32) flows.delete(flows.keys().next().value);
    const outcome = await actionOf(id).run();
    if (outcome?.kind !== 'device-flow') return outcome;
    const flow = `${nextId++}`;
    flows.set(flow, outcome);
    return { kind: 'device-flow', ...(outcome.verificationUri !== undefined ? { verificationUri: outcome.verificationUri } : {}), ...(outcome.qrText !== undefined ? { qrText: outcome.qrText } : {}), ...(outcome.userCode ? { userCode: outcome.userCode } : {}), intervalMs: outcome.intervalMs, expiresAt: outcome.expiresAt, flow };
  },
  async 'flow.poll'({ flow }) {
    const started = flows.get(flow);
    if (!started) throw new Error('this sign-in is no longer pending');
    const step = await started.poll();
    if (step.kind !== 'pending' && step.kind !== 'slow_down') flows.delete(flow);
    return step;
  },
  status() { return activation.contributions.status(); },
  doctorChecks() { return activation.contributions.doctorChecks(); },
  'page.read'({ locale, path }) { return activation.contributions.page.read(pageContext(locale, path)); },
  async 'page.run'({ locale, path, action, item }) {
    const page = activation.contributions.page;
    if (typeof page.run !== 'function') throw new Error('this page has no buttons');
    return (await page.run(pageContext(locale, path), action, item)) ?? {};
  },
  async 'page.set'({ locale, path, key, value }) {
    const page = activation.contributions.page;
    if (typeof page.set !== 'function') throw new Error('this page keeps no values of its own');
    return (await page.set(pageContext(locale, path), key, value)) ?? {};
  },

  'modelSource.catalog'({ id, backend, overrides, protocol, gatewayCall }) {
    const source = sourceOf(id);
    if (!source) throw new Error(`no model source ${id}`);
    return gatewayCalls.run(gatewayCall, () => source.catalog(backend, overrides, protocol));
  },
  async 'modelSource.prepare'({ id, overrides }) {
    const source = sourceOf(id);
    if (!source) throw new Error(`no model source ${id}`);
    await source.prepare?.(overrides);
    return JSON.parse(JSON.stringify(source.resolve(overrides) ?? {}));
  },
  'modelSource.status'({ id }) { return sourceOf(id).status(); },
  async 'modelSource.usageKey'({ id }) { return (await sourceOf(id).usageKey()) ?? null; },
  'modelSource.usage'({ id, overrides, gatewayCall }) {
    const source = sourceOf(id);
    if (!source || typeof source.usage !== 'function') throw new Error(`no usage provider for model source ${id}`);
    return gatewayCalls.run(gatewayCall, () => source.usage(overrides));
  },

  'avatar.generate'({ id, request }) { return avatarStyleOf(id).generate(request); },

  async 'command.run'({ id, projectId, sessionId, args, message, selection, locale, timeoutMs }) {
    const command = commandOf(id);
    const controller = new AbortController();
    running.add(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    try {
      return await command.run({ ...(projectId ? { projectId } : {}), ...(sessionId ? { sessionId } : {}), args, ...(message ? { message } : {}), ...(selection ? { selection } : {}), ...(locale ? { locale } : {}), signal: controller.signal });
    } finally { clearTimeout(timer); running.delete(controller); }
  },

  async 'query.run'({ id, projectId, sessionId, params, locale, resultBytes }, requestId) {
    const handler = queryOf(id);
    const controller = new AbortController();
    runningQueries.set(requestId, controller);
    try {
      const value = await handler.run({ ...(projectId ? { projectId } : {}), ...(sessionId ? { sessionId } : {}), params, ...(locale ? { locale } : {}), signal: controller.signal });
      let json;
      try { json = JSON.stringify(value ?? null); } catch { /* refuse non-JSON data */ }
      if (json === undefined) throw Object.assign(new Error(`${id} returned non-JSON data`), { code: 'QUERY_FAILED' });
      if (Buffer.byteLength(json, 'utf8') > resultBytes) throw Object.assign(new Error(`${id} returned more than 1 MB`), { code: 'QUERY_TOO_LARGE' });
      return json;
    } finally { runningQueries.delete(requestId); }
  },

  'query.cancel'({ requestId }) {
    runningQueries.get(requestId)?.abort();
    return null;
  },

  'task.detect'({ provider, project }) { return providerOf(provider).detect(projectOf(project)); },
  'task.actions'({ provider, project }) { return providerOf(provider).actions(projectOf(project)); },
  'task.plan'({ provider, action, taskParams, project }) { return providerOf(provider).plan(action, taskParams, projectOf(project)); },
  async 'task.diagnostics'({ provider, logTail }) {
    const found = providerOf(provider);
    if (typeof found.diagnostics !== 'function') return [];
    return found.diagnostics(logTail, { relativize: path => path });
  },
};

async function receive(message) {
  if (!message || typeof message !== 'object' || typeof message.id !== 'number') return;
  if (typeof message.method !== 'string') {
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    if (message.error) waiting.reject(Object.assign(new Error(message.error.message), message.error.code ? { code: message.error.code } : {}, message.error.statusCode ? { statusCode: message.error.statusCode } : {}));
    else waiting.resolve(message.result ?? null);
    return;
  }
  const handler = Object.hasOwn(handlers, message.method) ? handlers[message.method] : undefined;
  try {
    if (!handler) throw new Error(`unknown method ${message.method}`);
    const result = await handler(message.params ?? {}, message.id);
    send({ id: message.id, result: result ?? null });
  } catch (error) {
    send({ id: message.id, error: failure(error) });
  }
}

let partial = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  const lines = chunk.split('\n');
  lines[0] = partial + lines[0];
  partial = lines.pop();
  for (const line of lines) if (line) void receive(JSON.parse(line));
});
// The server is gone or closed stdin: nothing is left to serve.
process.stdin.on('end', () => process.exit(0));
