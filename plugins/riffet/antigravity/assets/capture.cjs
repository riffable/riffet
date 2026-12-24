/* global root, nonce, endpointPath */
/**
 * Antigravity observation & hook capture shim.
 *
 * `installCapture()` in `bridge.ts` prepends `'use strict';` and the session-scoped
 * `const root=..., nonce=..., endpointPath=...;` header when writing this script to
 * `<sessionRoot>/bridge/capture.cjs`.
 */
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');

const limit = 4194304;
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const kind = process.argv[2];
const defaultOut = kind === 'status' ? '' : kind === 'pretool' ? '{"decision":"allow"}' : '{}';

let size = 0;
let chunks = [];
let child;
let output = 0;
let done = false;

const timer = setTimeout(() => finish(), 4500);

function finish(out) {
  if (done) return;
  done = true;
  if (child && child.exitCode === null && child.signalCode === null && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }
  clearTimeout(timer);
  process.stdout.end(typeof out === 'string' ? out : defaultOut, () => process.exit(0));
}

function record(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function str(v, max = 8192) {
  return typeof v === 'string' && Buffer.byteLength(v) <= max && !v.includes('\0') ? v : undefined;
}

function pick(v, keys) {
  return record(v)
    ? Object.fromEntries(keys.filter(k => typeof v[k] === 'number' && Number.isFinite(v[k])).map(k => [k, v[k]]))
    : undefined;
}

function within(base, target) {
  const rel = path.relative(base, target);
  return rel !== '' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep) ? rel : undefined;
}

function safeBelow(base, file) {
  const baseStat = fs.lstatSync(base);
  if (!baseStat.isDirectory() || baseStat.isSymbolicLink()) throw Error();
  const rel = within(base, file);
  if (!rel) throw Error();
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = base;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = path.join(cur, parts[i]);
    const stat = fs.lstatSync(cur);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error();
  }
  cur = path.join(cur, parts[parts.length - 1]);
  try {
    const stat = fs.lstatSync(cur);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error();
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

function safe(file, boundary = root) {
  const resolved = path.resolve(file);
  if (boundary !== null) {
    safeBelow(path.resolve(boundary), resolved);
    return;
  }
  const stat = fs.lstatSync(resolved);
  if (!stat.isFile() || stat.isSymbolicLink()) throw Error();
}

function read(file, boundary = root) {
  safe(file, boundary);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw Error();
    const raw = Buffer.alloc(stat.size + 1);
    let n = 0;
    while (n < raw.length) {
      const got = fs.readSync(fd, raw, n, raw.length - n, null);
      if (!got) break;
      n += got;
    }
    if (n !== stat.size) throw Error();
    const value = JSON.parse(raw.subarray(0, n).toString());
    if (!record(value)) throw Error();
    return value;
  } finally {
    fs.closeSync(fd);
  }
}

function write(file, payload) {
  safe(file, root);
  const tmp = file + '.' + process.pid + '.' + require('node:crypto').randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), nonce, payload }) + '\n', { mode: 0o600, flag: 'wx' });
    safe(file, root);
    fs.renameSync(tmp, file);
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {}
  }
}

const WRITE_TOOLS = new Set([
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'edit_file',
  'write_file',
  'delete_file',
  'create_file',
  'move_file',
  'rename_file',
  'write',
  'edit',
  'strreplace',
  'multiedit',
  'delete',
]);

const READ_TOOLS = new Set(['read_file', 'view_file', 'grep_search', 'list_dir', 'find_by_name', 'read', 'glob', 'grep', 'ls']);

const SHELL_TOOLS = new Set([
  'run_command',
  'send_command_input',
  'run_shell_command',
  'execute_command',
  'shell',
  'bash',
  'terminal',
]);

const PATH_KEYS = [
  'TargetFile',
  'target_file',
  'AbsolutePath',
  'absolute_path',
  'FilePath',
  'file_path',
  'path',
  'Path',
  'destination',
  'DestinationPath',
  'dest',
  'target',
  'file',
  'source',
  'SourcePath',
  'source_path',
  'from',
  'old_path',
  'oldPath',
];

function canon(p) {
  let cur = path.resolve(p);
  const tail = [];
  let hops = 0;
  for (;;) {
    try {
      const r = fs.realpathSync(cur);
      return tail.length ? path.join(r, ...tail.reverse()) : r;
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') {
        return tail.length ? path.join(cur, ...tail.reverse()) : cur;
      }
    }
    let linkTarget;
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) linkTarget = fs.readlinkSync(cur);
    } catch {}
    if (linkTarget !== undefined) {
      hops += 1;
      if (hops > 40) return tail.length ? path.join(cur, ...tail.reverse()) : cur;
      const par = path.dirname(cur);
      let linkDir = par;
      try {
        linkDir = fs.realpathSync(par);
      } catch {}
      cur = path.resolve(linkDir, linkTarget);
      continue;
    }
    const par = path.dirname(cur);
    if (par === cur) return tail.length ? path.join(cur, ...tail.reverse()) : cur;
    tail.push(path.basename(cur));
    cur = par;
  }
}

function norm(p) {
  const folder = p.endsWith(path.sep + '**') ? p.slice(0, -3) : undefined;
  return folder ? canon(folder) + path.sep + '**' : canon(p);
}

function protects(fp, policy) {
  const abs = path.isAbsolute(fp) ? fp : path.resolve(policy.cwd || '.', fp);
  const cand = norm(abs);
  const list = Array.isArray(policy.protectedFiles) ? policy.protectedFiles : [];
  return list
    .map(norm)
    .some(e => (e.endsWith(path.sep + '**') ? cand.startsWith(e.slice(0, -2)) || cand === e.slice(0, -3) : cand === e));
}

function evalPretool(p) {
  const toolName = String(p.tool_name || p.toolName || (record(p.tool) && p.tool.name) || '').trim();
  const lower = toolName.toLowerCase();
  let policy;
  try {
    policy = read(path.join(root, 'standing-guard.json'));
  } catch {
    if (WRITE_TOOLS.has(toolName) || WRITE_TOOLS.has(lower) || READ_TOOLS.has(lower) || SHELL_TOOLS.has(toolName) || SHELL_TOOLS.has(lower)) {
      return { decision: 'deny', reason: 'Standing guardrail policy could not be read.' };
    }
    return { decision: 'allow' };
  }
  let input = record(p.tool_input)
    ? p.tool_input
    : record(p.toolInput)
      ? p.toolInput
      : record(p.input)
        ? p.input
        : record(p.arguments)
          ? p.arguments
          : undefined;
  if (!input && typeof p.tool_input === 'string') {
    try {
      const parsed = JSON.parse(p.tool_input);
      if (record(parsed)) input = parsed;
    } catch {}
  }
  const write = WRITE_TOOLS.has(toolName) || WRITE_TOOLS.has(lower);
  if (write || READ_TOOLS.has(lower)) {
    const hidden = Array.isArray(policy.hiddenPaths) ? policy.hiddenPaths.map(canon) : [];
    for (const k of PATH_KEYS) {
      const v = input && input[k];
      if (typeof v !== 'string' || !v) continue;
      const target = canon(path.resolve(policy.cwd || '.', v));
      if (hidden.some(dir => target === dir || target.startsWith(dir + path.sep))) {
        return { decision: 'deny', reason: 'This path is private to the team member.' };
      }
      if (write && protects(v, policy)) {
        return { decision: 'deny', reason: 'This file is protected and read-only for this team member.' };
      }
    }
  }
  if (policy.isBackgroundRun && (SHELL_TOOLS.has(toolName) || SHELL_TOOLS.has(lower))) {
    return { decision: 'deny', reason: toolName + ' is blocked during autonomous background runs.' };
  }
  return { decision: 'allow' };
}

function handleStatus(p) {
  const payload = {};
  for (const k of [
    'conversation_id',
    'agent_state',
    'version',
    'cycle_mode',
    'approval',
    'tool_permission',
    'toolPermission',
    'model_id',
    'model_name',
  ]) {
    const v = str(p[k]);
    if (v !== undefined) payload[k] = v;
  }
  for (const k of ['pending_input_count', 'task_count', 'token_count', 'input_token_count', 'output_token_count']) {
    if (Number.isSafeInteger(p[k]) && p[k] >= 0) payload[k] = p[k];
  }
  if (typeof p.tool_confirmation_pending === 'boolean') {
    payload.tool_confirmation_pending = p.tool_confirmation_pending;
  }
  if (record(p.model)) {
    payload.model = Object.fromEntries(
      ['id', 'display_name', 'effort'].flatMap(k => (str(p.model[k], 1024) !== undefined ? [[k, p.model[k]]] : [])),
    );
  }
  if (record(p.context_window)) {
    payload.context_window = pick(p.context_window, [
      'total_input_tokens',
      'total_output_tokens',
      'context_window_size',
      'used_percentage',
      'remaining_percentage',
    ]);
    const usage = pick(p.context_window.current_usage, [
      'input_tokens',
      'output_tokens',
      'cache_creation_input_tokens',
      'cache_read_input_tokens',
    ]);
    if (usage) payload.context_window.current_usage = usage;
  }
  if (record(p.sandbox) && typeof p.sandbox.enabled === 'boolean') {
    payload.sandbox = { enabled: p.sandbox.enabled };
  }
  if (Array.isArray(p.subagents) && p.subagents.length <= 256) {
    payload.subagents = p.subagents
      .filter(record)
      .map(v =>
        Object.fromEntries(
          ['name', 'model', 'state', 'status', 'conversation_id', 'conversationId'].flatMap(k =>
            str(v[k], 1024) !== undefined ? [[k, v[k]]] : [],
          ),
        ),
      );
  }
  write(path.join(root, 'status.json'), payload);
}

function handleHook(p) {
  if (!idPattern.test(p.conversationId || '')) return finish();
  const payload = {};
  for (const k of [
    'conversationId',
    'parentConversationId',
    'rootConversationId',
    'cwd',
    'artifactDirectoryPath',
    'hookEventName',
  ]) {
    const v = str(p[k]);
    if (v !== undefined) payload[k] = v;
  }
  if (Array.isArray(p.workspacePaths) && p.workspacePaths.length <= 128 && p.workspacePaths.every(v => str(v) !== undefined)) {
    payload.workspacePaths = p.workspacePaths;
  }
  write(path.join(root, p.conversationId + '.json'), payload);

  if (
    !['PreInvocation', 'PostInvocation'].includes(p.hookEventName)
    || p.parentConversationId
    || (p.rootConversationId && p.rootConversationId !== p.conversationId)
  ) {
    return finish();
  }
  if (!Number.isSafeInteger(p.initialNumSteps) || p.initialNumSteps < 0) return finish();

  const sessionRoot = path.dirname(path.resolve(root));
  const endpoint = read(endpointPath, within(sessionRoot, path.resolve(endpointPath)) ? sessionRoot : null);
  if (endpoint.nonce !== nonce || typeof endpoint.url !== 'string') return finish();
  const target = new URL(endpoint.url);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port || target.origin !== endpoint.url) {
    return finish();
  }

  payload.initialNumSteps = p.initialNumSteps;
  payload.invocationNum = p.invocationNum;
  payload.hookPid = process.pid;

  const crypto = require('node:crypto');
  const deliveryId = crypto.randomUUID();
  const body = JSON.stringify({ deliveryId, payload: { sessionId: endpoint.sessionId, nonce, hook: payload } });
  const req = require('node:http').request(
    endpoint.url + '/hook',
    {
      method: 'POST',
      headers: { authorization: 'Bearer ' + endpoint.token, 'content-type': 'application/json' },
    },
    res => {
      let bytes = 0;
      const parts = [];
      res.on('error', () => finish());
      res.on('data', part => {
        bytes += part.length;
        if (bytes > 65536) {
          req.destroy();
          return finish();
        }
        parts.push(part);
      });
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) return finish();
          const reply = JSON.parse(Buffer.concat(parts).toString('utf8'));
          if (!record(reply) || typeof reply.body !== 'string' || typeof reply.mac !== 'string') return finish();
          const mac = crypto.createHmac('sha256', endpoint.replyKey).update(deliveryId).update(reply.body).digest('hex');
          finish(reply.mac === mac ? reply.body : undefined);
        } catch {
          finish();
        }
      });
    },
  );
  req.on('error', () => finish());
  req.end(body);
}

function forwardStatusLine(raw) {
  try {
    const conf = read(path.join(root, 'statusline.json')).original;
    const command = record(conf) && conf.enabled !== false ? str(conf.command, 65536) : undefined;
    if (!command) return finish();
    child = cp.spawn('/bin/sh', ['-c', command.replace(/^~/, require('node:os').homedir())], {
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    child.stdin.on('error', () => {});
    child.stdin.end(raw);
    child.stdout.on('data', x => {
      output += x.length;
      if (output > limit) return finish();
      if (!process.stdout.write(x)) child.stdout.pause();
    });
    process.stdout.on('drain', () => child?.stdout.resume());
    child.on('error', () => finish());
    child.on('close', () => finish());
  } catch {
    finish();
  }
}

process.stdin.on('data', x => {
  size += x.length;
  if (size > limit) return finish();
  chunks.push(x);
});

process.stdin.on('end', () => {
  let raw;
  try {
    raw = Buffer.concat(chunks);
    chunks = [];
    const p = JSON.parse(raw.toString());
    if (!record(p)) return finish();
    if (kind === 'status') {
      handleStatus(p);
    } else if (kind === 'hook') {
      handleHook(p);
      return;
    } else if (kind === 'pretool') {
      return finish(JSON.stringify(evalPretool(p)));
    } else {
      return finish();
    }
  } catch {
    return finish();
  }
  forwardStatusLine(raw);
});

process.stdin.on('error', () => finish());
