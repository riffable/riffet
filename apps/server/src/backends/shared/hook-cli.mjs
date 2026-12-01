// Authenticated loopback transport for native CLI hooks. A transport failure exits 0 with no
// output, which a hook protocol reads as "no decision".
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultDescriptorPath, isHookTarget, readHookDescriptor } from './hook-target.mjs';

const maxBytes = 1024 * 1024;
const descriptorPollMs = 200;
// The person would have to move to the terminal if Claude's permission hook were dropped. Routine
// hooks return promptly while the server is down so working offline adds no delay to each tool.
const permissionBridgeWaitMs = 8_000;

// `node:http`, not `fetch`: fetch gives up on a response that has not started after five minutes,
// which would end every hook that waits on a person long before its own deadline.
function post(target, body, deadline, discoveryDeadline) {
  return new Promise(resolve => {
    let connected = false;
    let done = false;
    let timer;
    const finish = result => { if (!done) { done = true; clearTimeout(timer); resolve(result); } };
    const req = request(`${target.url}/hook`, {
      method: 'POST', headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, res => {
      const parts = [];
      let received = 0;
      res.on('data', part => {
        received += part.length;
        if (received > maxBytes) { req.destroy(); finish({}); }
        else parts.push(part);
      });
      res.on('end', () => finish({ text: res.statusCode >= 200 && res.statusCode < 300 ? Buffer.concat(parts).toString('utf8') : undefined }));
      res.on('error', () => finish({}));
      res.on('close', () => finish({}));
    });
    const expireAt = at => setTimeout(() => { req.destroy(); finish({}); }, Math.max(1, at - performance.now()));
    timer = expireAt(discoveryDeadline > performance.now() ? discoveryDeadline : deadline);
    const onConnect = () => {
      if (done) return;
      connected = true;
      clearTimeout(timer);
      timer = expireAt(deadline);
    };
    req.on('socket', socket => {
      if (socket.connecting) socket.once('connect', onConnect);
      else onConnect();
    });
    req.on('error', error => finish({ refused: !connected && error.code === 'ECONNREFUSED' }));
    req.end(body);
  });
}

async function runNativeHook() {
  const args = process.argv.slice(2);
  const flagged = new Set();
  const flagValue = flag => {
    const index = args.indexOf(flag);
    if (index < 0) return undefined;
    flagged.add(index); flagged.add(index + 1);
    return args[index + 1];
  };
  const configPath = flagValue('--config');
  const descriptorPath = flagValue('--descriptor');
  // The CLI names its own session, which `/clear` replaces; the owner is the Riffet conversation.
  const owner = flagValue('--owner');
  const timeoutArg = Number(args.find((arg, index) => !flagged.has(index) && /^\d+$/.test(arg)));
  const timeoutMs = timeoutArg > 0 && timeoutArg <= 2 ** 31 - 1 ? timeoutArg : 10 * 60_000;
  try {
    let target;
    if (configPath !== undefined) {
      const data = await readFile(configPath, 'utf8');
      if (data.length > 8192) return;
      const config = JSON.parse(data);
      if (!isHookTarget(config.url, config.token)) return;
      target = { url: config.url, token: config.token };
    } else if (descriptorPath === undefined) {
      // Registrations from before descriptors try their inherited address first.
      const url = process.env.RIFFET_HOOK_URL || process.env.RIFFET_CLAUDE_HOOK_URL;
      const token = process.env.RIFFET_HOOK_TOKEN || process.env.RIFFET_CLAUDE_HOOK_TOKEN;
      if (isHookTarget(url, token)) target = { url, token };
    }

    const chunks = [];
    let size = 0;
    for await (const part of process.stdin) {
      size += part.length;
      if (size > maxBytes) return;
      chunks.push(part);
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const body = JSON.stringify({ deliveryId: randomUUID(), payload: owner && payload && typeof payload === 'object' ? { ...payload, riffet_owner: owner } : payload });
    const startedAt = performance.now();
    const deadline = startedAt + timeoutMs;
    const waitMs = configPath === undefined && payload?.hook_event_name === 'PermissionRequest' ? permissionBridgeWaitMs : 0;
    const discoveryDeadline = Math.min(deadline, startedAt + waitMs);
    const descriptor = descriptorPath ?? defaultDescriptorPath();

    let result = target ? await post(target, body, deadline, discoveryDeadline) : undefined;
    if (configPath === undefined && (!result || result.refused)) {
      do {
        const found = readHookDescriptor(descriptor);
        if (found.state === 'live') {
          result = await post(found, body, deadline, discoveryDeadline);
          // Only a refused connection is known not to have delivered the hook. A connection that
          // drops after acceptance may already have applied effects, so leave it to the native CLI.
          if (!result.refused) break;
        }
        const remaining = discoveryDeadline - performance.now();
        if (remaining <= 0) break;
        await delay(Math.min(descriptorPollMs, remaining));
      } while (performance.now() < discoveryDeadline);
    }
    if (result?.text === undefined) return;
    const output = JSON.stringify(JSON.parse(result.text));
    await new Promise(resolve => process.stdout.write(`${output}\n`, resolve));
  } catch {
    // Never print prompts, credentials, or native hook diagnostics.
  }
}

await runNativeHook();
