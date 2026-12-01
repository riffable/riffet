#!/usr/bin/env node
// The Riffet MCP server a conversation's CLI spawns over stdio (docs/DEVICES.md §2). Standalone on
// purpose: it runs next to the CLI, not in the server, and only forwards `tools/list` and
// `tools/call` to the server's restricted route with the conversation's own credential. The
// credential file is named on the command line; the secret in it never appears there. The file is
// read on every request, so a server that restarted on another port is found again.
import { readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createInterface } from 'node:readline';

const SUPPORTED_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const argv = process.argv.slice(2);
const credentialIndex = argv.indexOf('--credential');
const credentialFile = credentialIndex >= 0 ? argv[credentialIndex + 1] : process.env.RIFFET_MCP_CREDENTIAL_FILE;

function send(message) { process.stdout.write(`${JSON.stringify(message)}\n`); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

/*
 * A device call waits for the device for up to 300 s (docs/DEVICES.md §3). `fetch` would give up on
 * the response headers after 300 s, so the request is made with node:http and its own limit.
 * Keep CALL_TIMEOUT_MS in sync with AGENT_CALL_BUDGET.mcpToolTimeoutSeconds.
 */
const CALL_TIMEOUT_MS = 330_000;
const LIST_TIMEOUT_MS = 60_000;
const CANCELLED_CODE = 'RIFFET_MCP_CANCELLED';
const inFlight = new Map();

function cancelledError() {
  return Object.assign(new Error('Request cancelled'), { code: CANCELLED_CODE, cancelled: true });
}
const isCancelled = error => error?.code === CANCELLED_CODE || error?.cancelled === true;
const requestKey = id => typeof id === 'string' || typeof id === 'number' ? `${typeof id}:${String(id)}` : undefined;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(cancelledError()); return; }
    const onAbort = () => { clearTimeout(timer); reject(cancelledError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function post(url, token, body, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(cancelledError()); return; }
    const target = new URL(`${url}/api/riffet-mcp`);
    const payload = Buffer.from(JSON.stringify(body));
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const request = (target.protocol === 'https:' ? httpsRequest : httpRequest)(target, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': payload.length },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => finish(resolve, { status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', error => finish(reject, error));
    });
    const onAbort = () => {
      const error = cancelledError();
      request.destroy(error);
      finish(reject, error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    request.setTimeout(timeoutMs, () => request.destroy(Object.assign(new Error('The Riffet server did not answer in time'), { code: 'ETIMEDOUT' })));
    request.on('error', error => finish(reject, error));
    request.end(payload);
  });
}

function credential() {
  if (!credentialFile) throw new Error('No Riffet credential file was given');
  const saved = JSON.parse(readFileSync(credentialFile, 'utf8'));
  if (typeof saved?.url !== 'string' || typeof saved?.credential !== 'string') throw new Error('The Riffet credential file is not usable yet; the server has not reported its address');
  return saved;
}

async function forward(method, params, signal) {
  let lastError;
  // A server restarting under the CLI is retried briefly; a tool call is only retried before it reached the server.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (signal?.aborted) throw cancelledError();
    let response;
    try {
      // An unreadable credential file means nothing was sent yet.
      const { url, credential: token } = credential();
      response = await post(url, token, { method, params }, method === 'tools/call' ? CALL_TIMEOUT_MS : LIST_TIMEOUT_MS, signal)
        .catch(error => {
          if (isCancelled(error)) throw error;
          throw Object.assign(new Error(error?.message ?? String(error)), { sent: error?.code !== 'ECONNREFUSED' });
        });
    } catch (error) {
      if (isCancelled(error) || signal?.aborted) throw cancelledError();
      lastError = error;
      // Only a refused connection proves the request never arrived; anything else may have run.
      if (method === 'tools/call' && error?.sent) break;
      await sleep(500 * (attempt + 1), signal);
      continue;
    }
    if (signal?.aborted) throw cancelledError();
    let data;
    try { data = JSON.parse(response.text); } catch { data = undefined; }
    if (response.status < 200 || response.status >= 300) throw new Error(`${data?.error?.code ?? `HTTP_${response.status}`}: ${data?.error?.message ?? response.text.slice(0, 300)}`);
    return data?.result;
  }
  throw new Error(`Riffet is unreachable: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function handle(message) {
  const { id, method, params } = message ?? {};
  const isRequest = id !== undefined && id !== null;
  if (typeof method !== 'string') { if (isRequest) fail(id, -32600, 'Invalid request'); return; }
  // Notifications (`notifications/initialized`, `notifications/cancelled`) need no answer.
  if (!isRequest) {
    if (method === 'notifications/cancelled' && params && typeof params === 'object' && !Array.isArray(params)) {
      const key = requestKey(params.requestId);
      if (key) inFlight.get(key)?.abort();
    }
    return;
  }
  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      reply(id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'riffet', version: '1' },
        instructions: 'Use only tools offered to this conversation. The personal assistant can discover read-only workbench capabilities with capability_find and run them with capability_read. Other tools read saved session references already delivered here, schedule a later wake-up of this same conversation, notify the user, list paired devices, and use the capabilities of the devices this conversation was given (device_* tools).',
      });
      return;
    }
    case 'ping': reply(id, {}); return;
    case 'tools/list':
    case 'tools/call': {
      const key = requestKey(id);
      const controller = new AbortController();
      if (key) {
        inFlight.get(key)?.abort();
        inFlight.set(key, controller);
      }
      try {
        const result = await forward(method, params, controller.signal);
        if (!controller.signal.aborted) reply(id, result);
      } catch (error) {
        if (controller.signal.aborted || isCancelled(error)) return;
        const text = error instanceof Error ? error.message : String(error);
        // A failed call is a tool error the agent can read; a failed listing is a protocol error.
        if (method === 'tools/call') reply(id, { content: [{ type: 'text', text }], isError: true });
        else fail(id, -32603, text);
      } finally {
        if (key && inFlight.get(key) === controller) inFlight.delete(key);
      }
      return;
    }
    case 'resources/list': reply(id, { resources: [] }); return;
    case 'prompts/list': reply(id, { prompts: [] }); return;
    default: fail(id, -32601, `Method not found: ${method}`);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const pending = new Set();
lines.on('line', line => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { fail(null, -32700, 'Parse error'); return; }
  const task = Promise.resolve(Array.isArray(message) ? Promise.all(message.map(handle)) : handle(message)).catch(() => undefined);
  pending.add(task);
  task.finally(() => pending.delete(task));
});
lines.on('close', () => { void Promise.allSettled([...pending]).then(() => process.exit(0)); });
