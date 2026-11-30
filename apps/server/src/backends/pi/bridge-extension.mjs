// Loaded by Pi inside the same process as the interactive session. Keep this file standalone.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';

// perf-rules: allow The standalone Pi extension must match PiRpcTransport's existing wire frame limit.
const FRAME_BYTES = 64 * 1024 * 1024;
const HANDSHAKE_MS = 5_000;
const RECONNECT_MS = 500;
const RECEIPT_TYPE = 'riffet-native-input';
const HEX = /^[a-f0-9]{64}$/;
const PROCESS_BRIDGE = Symbol.for('riffet.pi.bridge.state');
const INPUT_PREFIX = '\0riffet:';
const MODEL_CHANGED = 'The Pi model selection changed before this prompt';

function publicModel(model) {
  if (!model) return;
  const { provider, id, name, reasoning, thinkingLevelMap, contextWindow, maxTokens, input, cost } = model;
  return { provider, id, name, reasoning, thinkingLevelMap, contextWindow, maxTokens, input, cost };
}

function proof(token, direction, owner, challenge) {
  return createHmac('sha256', token).update(`riffet-pi:1:${direction}:${owner}:${challenge}`).digest('hex');
}

/** The descriptor's port changes on restart. A random challenge authenticates both peers. */
function connectBridge(descriptor, owner, token, onRequest) {
  let socket;
  let ready = false;
  let closed = false;
  let retry;
  let failedAttempts = 0;

  function write(target, frame) {
    const line = JSON.stringify(frame);
    const bytes = Buffer.byteLength(line) + 1;
    if (bytes > FRAME_BYTES) return false;
    if (target.writableLength + bytes > FRAME_BYTES) {
      target.destroy();
      return false;
    }
    target.write(`${line}\n`);
    return true;
  }

  function reconnect() {
    if (closed) return;
    const delay = Math.min(HANDSHAKE_MS, RECONNECT_MS * ++failedAttempts);
    retry = setTimeout(open, delay);
    retry.unref();
  }

  async function open() {
    try {
      const { version, port } = JSON.parse(await readFile(descriptor, 'utf8'));
      if (closed) return;
      if (version !== 1 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid descriptor');
      const target = net.createConnection({ host: '127.0.0.1', port });
      socket = target;
      target.unref();
      target.setNoDelay(true);
      const challenge = randomBytes(32).toString('hex');
      let phase = 'challenge';
      let buffers = [];
      let size = 0;
      const deadline = setTimeout(() => target.destroy(), HANDSHAKE_MS);
      deadline.unref();

      target.once('connect', () => target.write(`1 ${owner} ${challenge}\n`));
      target.on('error', () => target.destroy());
      target.once('close', () => {
        clearTimeout(deadline);
        if (socket !== target) return;
        socket = undefined;
        ready = false;
        reconnect();
      });
      target.on('data', chunk => {
        for (let offset = 0; offset < chunk.length && !target.destroyed;) {
          const newline = chunk.indexOf(0x0a, offset);
          const tail = chunk.subarray(offset, newline < 0 ? chunk.length : newline);
          size += tail.length;
          if (size > (phase === 'rpc' ? FRAME_BYTES : 512)) { target.destroy(); return; }
          buffers.push(tail);
          if (newline < 0) return;
          const line = Buffer.concat(buffers, size).toString('utf8');
          buffers = [];
          size = 0;
          offset = newline + 1;
          if (phase === 'challenge') {
            const [signature, serverChallenge, ...extra] = line.split(' ');
            const expected = proof(token, 'server', owner, challenge);
            if (!HEX.test(signature) || !HEX.test(serverChallenge) || extra.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
              target.destroy();
              return;
            }
            phase = 'ready';
            clearTimeout(deadline);
            target.write(`${proof(token, 'extension', owner, serverChallenge)}\n`);
          } else if (phase === 'ready') {
            if (line !== 'ready') { target.destroy(); return; }
            phase = 'rpc';
            ready = true;
            failedAttempts = 0;
          } else {
            let request;
            try { request = JSON.parse(line); } catch { target.destroy(); return; }
            if (!request || typeof request.id !== 'string' || typeof request.type !== 'string') continue;
            const respond = (success, answer) => {
              if (target.destroyed || socket !== target) return;
              const envelope = { type: 'response', id: request.id, command: request.type };
              if (!write(target, { ...envelope, success, ...(success ? { data: answer } : { error: answer }) }) && !target.destroyed) {
                write(target, { ...envelope, success: false, error: 'Pi bridge response exceeds the frame limit' });
              }
            };
            void Promise.resolve().then(() => {
              if (!target.destroyed && socket === target) return onRequest(request);
            }).then(
              data => respond(true, data),
              error => respond(false, error instanceof Error ? error.message : String(error)),
            ).catch(() => target.destroy());
          }
        }
      });
    } catch {
      reconnect();
    }
  }

  void open();
  return {
    send(frame) {
      if (!socket || !ready || socket.destroyed) return;
      try { if (!write(socket, frame)) socket.destroy(); } catch { socket.destroy(); }
    },
    close() {
      closed = true;
      clearTimeout(retry);
      socket?.end();
    },
  };
}

export default function riffetPiBridge(pi) {
  const descriptor = process.env.RIFFET_PI_BRIDGE_DESCRIPTOR;
  const owner = process.env.RIFFET_PI_BRIDGE_OWNER;
  const inherited = process.env.RIFFET_PI_BRIDGE_TOKEN;
  delete process.env.RIFFET_PI_BRIDGE_TOKEN;
  const saved = globalThis[PROCESS_BRIDGE];
  const token = inherited ?? (saved?.owner === owner ? saved.token : undefined);
  if (!descriptor || !owner || !token || !HEX.test(owner) || !HEX.test(token)) return;
  // Pi /reload creates a fresh extension runner even with input waiting in the old one.
  // Keep the launch credential and the exact in-flight submission inside the Pi process.
  const bridge = saved?.owner === owner && saved.token === token ? saved : {
    owner, token, submitted: new AsyncLocalStorage(), inputScopes: new WeakMap(),
    pending: undefined, eventSequence: 0, nextPromptId: 0, lastSettled: undefined,
  };
  globalThis[PROCESS_BRIDGE] = bridge;
  const { submitted } = bridge;

  let ctx;
  let uiPrompt;
  let compaction;
  let startedEntryId;
  let activeEntryId;
  let activeCommandId;
  let userMessage;
  let activeSubmission;
  let assistant;
  let settingModel = false;

  const connection = connectBridge(descriptor, owner, token, request);
  const send = frame => connection.send({ ...frame, eventSequence: ++bridge.eventSequence });

  function clearSubmission(submission) {
    if (bridge.pending === submission) bridge.pending = undefined;
    submission.input = undefined;
  }

  function unconfirmSubmission(submission, reason, outcome) {
    if (bridge.pending !== submission) return;
    clearSubmission(submission);
    send({
      type: 'riffet_input_unresolved', commandId: submission.commandId, reason,
      cancelled: outcome === 'cancelled', failed: outcome === 'failed',
    });
  }

  function matchesModel(expected) {
    return !expected || ((!expected.provider || expected.provider === ctx.model?.provider)
      && (!expected.modelId || expected.modelId === ctx.model?.id)
      && (!expected.thinkingLevel || expected.thinkingLevel === pi.getThinkingLevel()));
  }

  function guardActiveModel(context) {
    if (!activeSubmission || activeSubmission.cancelled || matchesModel(activeSubmission.expectedModel)) return;
    activeSubmission.cancelled = true;
    unconfirmSubmission(activeSubmission, MODEL_CHANGED, 'failed');
    context.abort();
  }

  // Pi emits message_end before it appends the message. The next extension event (or the next
  // task) sees the committed entry. Match the exact message object retained by Pi's manager.
  function confirmUserMessage() {
    if (!userMessage || !ctx) return;
    const { message, submission, previousLeaf } = userMessage;
    const manager = ctx.sessionManager;
    let candidate = manager.getLeafEntry();
    let entry;
    while (candidate && candidate.id !== previousLeaf) {
      if (candidate.type === 'message' && candidate.message === message) {
        entry = candidate;
        break;
      }
      candidate = candidate.parentId ? manager.getEntry(candidate.parentId) : undefined;
    }
    if (!entry) return;

    userMessage = undefined;
    if (startedEntryId) activeSubmission = undefined;
    startedEntryId ??= entry.id;
    activeEntryId = entry.id;
    activeCommandId = undefined;
    if (submission && submission === bridge.pending && !submission.cancelled) {
      const receipt = { commandId: submission.commandId, entryId: entry.id, parentId: entry.parentId, timestamp: entry.timestamp };
      // Custom entries belong to the native file and are excluded from model context. A surviving
      // TUI or a reopened transcript can prove the association even after a server restart.
      try {
        pi.appendEntry(RECEIPT_TYPE, receipt);
        activeCommandId = submission.commandId;
        clearSubmission(submission);
        send({ type: 'riffet_input_receipt', ...receipt });
      } catch {
        // Preserve the terminal turn when its durable receipt cannot be written.
        // The pending submission will be reported as uncertain when Pi settles.
      }
    }
    send({ type: 'riffet_active_entry', entryId: entry.id });
    send({ type: 'entry_appended' });
  }

  function state() {
    confirmUserMessage();
    if (!ctx) return {
      ready: false, pid: process.pid, isStreaming: false, projectTrust: uiPrompt?.type === 'project_trust',
      pendingSubmission: bridge.pending?.commandId, uiPrompt, eventSequence: bridge.eventSequence,
    };
    return {
      ready: true,
      pid: process.pid,
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      sessionName: pi.getSessionName(),
      leafId: ctx.sessionManager.getLeafId(),
      entryCount: ctx.sessionManager.getEntryCount?.(),
      model: publicModel(ctx.model),
      thinkingLevel: pi.getThinkingLevel(),
      isStreaming: !ctx.isIdle(),
      pendingMessageCount: ctx.hasPendingMessages() ? 1 : 0,
      pendingSubmission: bridge.pending?.commandId,
      startedEntryId,
      activeEntryId,
      uiPrompt,
      compaction,
      lastSettled: bridge.lastSettled,
      eventSequence: bridge.eventSequence,
    };
  }

  async function request(command) {
    if (command.type === 'get_state') return state();
    if (!ctx) throw new Error('Pi is still starting in the terminal');
    switch (command.type) {
      case 'get_entry_boundary': {
        confirmUserMessage();
        const leafId = ctx.sessionManager.getLeafId();
        return { lastEntryId: leafId, leafId, activeEntryId };
      }
      case 'get_entries': {
        confirmUserMessage();
        const entries = ctx.sessionManager.getEntries();
        const receipts = entries.flatMap(entry => entry.type === 'custom' && entry.customType === RECEIPT_TYPE ? [entry.data] : []);
        return { entries, receipts, leafId: ctx.sessionManager.getLeafId() };
      }
      case 'get_receipts': {
        confirmUserMessage();
        const ids = new Set(command.commandIds);
        if (ids.size === 0) return { receipts: [] };
        const manager = ctx.sessionManager;
        const receipts = manager.getEntries().flatMap(entry => {
          const receipt = entry.data;
          if (entry.type !== 'custom' || entry.customType !== RECEIPT_TYPE || !ids.has(receipt?.commandId)) return [];
          const user = manager.getEntry(receipt.entryId);
          if (user?.type !== 'message' || user.message.role !== 'user' || user.parentId !== receipt.parentId) return [];
          return [{ commandId: receipt.commandId, entryId: user.id, parentId: user.parentId, timestamp: user.timestamp }];
        });
        return { receipts };
      }
      case 'get_available_models':
        return { models: ctx.modelRegistry.getAvailable().map(publicModel) };
      case 'get_available_thinking_levels':
        return { levels: ctx.model ? getSupportedThinkingLevels(ctx.model) : [] };
      case 'get_session_stats':
        return { contextUsage: ctx.getContextUsage() };
      case 'set_model': {
        requireIdle();
        const model = ctx.modelRegistry.find(command.provider, command.modelId);
        if (!model) throw new Error('Pi cannot use the selected model');
        settingModel = true;
        try {
          if (!await pi.setModel(model)) throw new Error('Pi cannot use the selected model');
          return { model: publicModel(ctx.model), thinkingLevel: pi.getThinkingLevel() };
        } finally {
          settingModel = false;
        }
      }
      case 'set_thinking_level':
        requireIdle();
        if (!ctx.model || !getSupportedThinkingLevels(ctx.model).includes(command.level)) throw new Error('Pi cannot use the selected thinking level');
        pi.setThinkingLevel(command.level);
        return { level: pi.getThinkingLevel() };
      case 'set_session_name':
        if (typeof command.name !== 'string') throw new Error('Invalid Pi session name');
        pi.setSessionName(command.name);
        return {};
      case 'abort':
        return abort(command);
      case 'prompt':
        return prompt(command);
      default:
        throw new Error(`Unknown Pi bridge request ${command.type}`);
    }
  }

  function requireIdle() {
    if (settingModel || bridge.pending || !ctx.isIdle() || ctx.hasPendingMessages() || uiPrompt) {
      throw new Error('Pi is already processing input');
    }
  }

  function abort(command) {
    confirmUserMessage();
    const pending = bridge.pending;
    const targetsCommand = 'expectedCommandId' in command;
    const targetsEntry = 'expectedEntryId' in command;
    if ((targetsEntry && command.expectedEntryId !== (activeEntryId ?? null))
      || (targetsCommand && command.expectedCommandId !== activeCommandId && command.expectedCommandId !== pending?.commandId)) {
      throw new Error('The Pi turn to stop has changed');
    }
    if (pending && ((!targetsCommand && !targetsEntry) || command.expectedCommandId === pending.commandId)) {
      pending.cancelled = true;
      unconfirmSubmission(pending, 'Pi input was stopped before delivery', 'cancelled');
      // Preflight can coexist with an unrelated terminal turn. Cancel the pending submission
      // without sending Pi an abort meant for that other turn.
      if (targetsCommand && pending !== activeSubmission) return {};
    }
    // In TUI mode this clears the native queues and restores their text to the editor.
    ctx.abort();
    return {};
  }

  function prompt(command) {
    if (typeof command.commandId !== 'string' || typeof command.message !== 'string') throw new Error('Invalid Pi prompt');
    requireIdle();
    if ('expectedLeafId' in command && command.expectedLeafId !== ctx.sessionManager.getLeafId()) {
      throw new Error('The Pi session changed before this prompt');
    }
    if (!matchesModel(command.expectedModel)) throw new Error(MODEL_CHANGED);
    // The extension API cannot await a slash command or attest its effects on the session.
    const slash = command.message.startsWith('/') ? command.message.slice(1).split(' ', 1)[0] : undefined;
    if (slash && pi.getCommands().some(info => info.source === 'extension' && info.name === slash)) {
      throw new Error('Run this Pi command in its terminal.');
    }
    const envelope = INPUT_PREFIX + randomBytes(32).toString('hex');
    bridge.pending = {
      commandId: command.commandId, envelope, expectedModel: command.expectedModel, expectedLeafId: command.expectedLeafId,
      input: { text: command.message, images: command.images ?? [] },
    };
    try {
      // Pi may defer the entire prompt during agent_settled. It preserves this string but
      // invokes the deferred closure in its previous async scope.
      pi.sendUserMessage(envelope, { expandPromptTemplates: true });
    } catch (error) {
      clearSubmission(bridge.pending);
      throw error;
    }
    return { disposition: 'accepted' };
  }

  function startPrompt(event) {
    uiPrompt = { ...event, id: ++bridge.nextPromptId };
    send(uiPrompt);
  }

  function endPrompt(event) {
    const id = uiPrompt?.id;
    uiPrompt = undefined;
    send({ ...event, id });
  }

  pi.on('project_trust', (event, trustContext) => {
    // The hook runs even when Pi already has a saved decision. The same public UI context
    // is used by Pi's selector, so observe it only when a startup dialog actually opens.
    if (trustContext.hasUI) for (const kind of ['select', 'confirm', 'input']) {
      const show = trustContext.ui[kind].bind(trustContext.ui);
      trustContext.ui[kind] = async (...args) => {
        startPrompt({ ...event, kind });
        try { return await show(...args); }
        finally { endPrompt({ type: 'ui_prompt_end', reason: 'ui_prompt', kind }); }
      };
    }
    return { trusted: 'undecided' };
  });
  pi.on('session_start', (event, context) => {
    ctx = context;
    send({ ...event, ...state() });
  });
  // Riffet owns this pane's native session. Forking uses the backend's native transcript fork.
  pi.on('session_before_switch', () => ({ cancel: true }));
  pi.on('session_before_fork', () => ({ cancel: true }));
  pi.on('session_shutdown', event => {
    confirmUserMessage();
    if (event.reason !== 'reload') {
      if (bridge.pending) clearSubmission(bridge.pending);
      send(event);
    }
    ctx = undefined;
    connection.close();
  });

  pi.on('input', event => {
    if (event.source === 'extension' && event.text.startsWith(INPUT_PREFIX)) {
      const submission = bridge.pending;
      const input = submission?.input;
      if (!input || event.text !== submission.envelope) return { action: 'handled' };
      if (!matchesModel(submission.expectedModel)) {
        unconfirmSubmission(submission, MODEL_CHANGED, 'failed');
        return { action: 'handled' };
      }
      if (submission.expectedLeafId !== undefined && submission.expectedLeafId !== ctx.sessionManager.getLeafId()) {
        unconfirmSubmission(submission, 'The Pi session changed before this prompt', 'failed');
        return { action: 'handled' };
      }
      submission.input = undefined;
      submission.admitted = true;
      // Pi carries the transformed images array through to before_agent_start. Its
      // identity distinguishes this prompt from a nested extension send in the same scope.
      bridge.inputScopes.set(input.images, submission);
      // Pi awaits this synchronous hook before continuing through its other handlers,
      // template expansion, authentication, and the agent loop.
      submitted.enterWith(submission);
      send({ type: 'input', source: event.source, commandId: submission.commandId });
      return { action: 'transform', text: input.text, images: input.images };
    }
    // A nested sendUserMessage() from another extension cannot claim our receipt.
    const submission = submitted.getStore();
    if (submission?.admitted && !submission.started && event.source === 'extension') submission.ambiguous = true;
    send({ type: 'input', source: event.source });
  });
  pi.on('before_agent_start', (event, context) => {
    const scope = submitted.getStore();
    const submission = bridge.inputScopes.get(event.images) ?? (scope?.ambiguous ? undefined : scope);
    startedEntryId = undefined;
    activeEntryId = undefined;
    activeCommandId = undefined;
    assistant = undefined;
    activeSubmission = event.messageType === 'user' && submission?.admitted && !submission.started ? submission : undefined;
    if (activeSubmission) {
      activeSubmission.started = true;
      if (activeSubmission.cancelled) context.abort();
      else guardActiveModel(context);
    }
    send({ type: 'before_agent_start', messageType: event.messageType });
  });
  // agent_start is awaited before the first provider request. The context and payload hooks
  // also see selection changes made by extensions while preparing the request.
  pi.on('agent_start', (_event, context) => guardActiveModel(context));
  pi.on('context', (_event, context) => guardActiveModel(context));
  pi.on('before_provider_request', (_event, context) => guardActiveModel(context));
  pi.on('message_start', event => {
    confirmUserMessage();
    send({ type: event.type, message: { role: event.message.role, timestamp: event.message.timestamp } });
  });
  pi.on('message_update', event => {
    const { type, contentIndex, delta, content } = event.assistantMessageEvent;
    send({ type: event.type, message: { timestamp: event.message.timestamp }, assistantMessageEvent: { type, contentIndex, delta, content } });
  });
  pi.on('message_end', event => {
    confirmUserMessage();
    const { message } = event;
    if (message.role === 'user') {
      userMessage = {
        message, submission: startedEntryId ? undefined : activeSubmission, previousLeaf: ctx?.sessionManager.getLeafId(),
      };
      // If the user entry is the last Pi event before control returns to the TUI.
      setImmediate(confirmUserMessage).unref();
    } else if (message.role === 'assistant') {
      assistant = { stopReason: message.stopReason, errorMessage: message.errorMessage };
    }
    send(message.role === 'assistant' ? event : { type: event.type, message: { role: message.role, timestamp: message.timestamp } });
  });
  for (const name of ['agent_start', 'agent_end', 'turn_start', 'turn_end', 'tool_execution_start', 'tool_execution_update', 'tool_execution_end']) {
    pi.on(name, event => {
      confirmUserMessage();
      const { turnIndex, timestamp, toolCallId, toolName } = event;
      send({ type: name, turnIndex, timestamp, toolCallId, toolName });
    });
  }
  pi.on('agent_settled', event => {
    confirmUserMessage();
    const submission = submitted.getStore();
    if (submission === bridge.pending && submission?.started) {
      unconfirmSubmission(submission, 'Pi did not confirm this input.');
    }
    bridge.lastSettled = { type: event.type, aborted: event.aborted, entryId: activeEntryId, startedEntryId, assistant };
    startedEntryId = undefined;
    activeEntryId = undefined;
    activeCommandId = undefined;
    activeSubmission = undefined;
    send(bridge.lastSettled);
  });
  pi.on('session_before_compact', event => {
    compaction = { type: 'compaction_start', reason: event.reason };
    send(compaction);
  });
  pi.on('session_compact', () => {
    compaction = undefined;
    send({ type: 'compaction_end' });
  });
  pi.on('session_compact_failed', event => {
    compaction = undefined;
    send({ type: 'compaction_end', errorMessage: event.errorMessage, aborted: event.aborted });
  });
  pi.on('model_select', (event, context) => {
    guardActiveModel(context);
    send({ type: event.type, model: publicModel(event.model), source: event.source, thinkingLevel: pi.getThinkingLevel() });
  });
  pi.on('thinking_level_select', (event, context) => {
    guardActiveModel(context);
    send({ type: 'thinking_level_changed', level: event.level });
  });
  pi.on('session_info_changed', send);
  pi.on('session_tree', event => {
    const manager = ctx?.sessionManager;
    send({
      type: event.type, oldLeafId: event.oldLeafId, newLeafId: event.newLeafId,
      entryCount: manager?.getEntryCount?.() ?? manager?.getEntries().length,
    });
  });
  pi.on('ui_prompt_start', startPrompt);
  pi.on('ui_prompt_end', endPrompt);
}
