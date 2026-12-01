import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { AgentDiscussionRequest } from '@riffet/plugin-api/experimental/agent';
import {
  MODEL_CHAT_BUDGET,
  MODEL_CHAT_DEFAULT_CONFIG,
  type AuxiliaryModelRef,
  type ModelChatMetrics,
  type ModelChatStreamEvent,
  type ModelChatTreeSnapshot,
  type ModelChatWireRecord,
  type NativeStatus,
  type Session,
} from '../../../../../packages/contracts/src/index.js';
import {
  acceptsPart,
  complete,
  GatewayHttpError,
  gatewayProtocol,
  redactSensitiveText,
  streamChat,
  type ChatEffort,
  type ChatPart,
  type ChatStreamResult,
  type GatewayEndpoint,
  type WirePreparedSnapshot,
} from '../../auxiliary/gateway.js';
import { auxiliaryEndpoint, type GatewayProfiles } from '../../auxiliary/models.js';
import type { AuxiliaryCallRecorder } from '../../auxiliary/telemetry.js';
import { AppError } from '../../errors.js';
import { estimatedTokens, estimateTokens } from '../../metrics/tokens.js';
import { measuredWindow } from '../../metrics/turn-metrics.js';
import { decodePreviewText } from '../../previews/formats.js';
import { historyCompactionPrompt } from '../../prompts/index.js';
import type { NativeBackendHost } from '../types.js';
import { fastens, searches, type ChatModelRef } from './config.js';
import { runAgentDiscussion } from './discussion.js';
import {
  activePathOf,
  answerEventId,
  appendRecord,
  assembleContext,
  buildChatTree,
  contextOf,
  readRecords,
  withAttachmentNames,
  type ChatAttachment,
  type ChatTreeNode,
  type ChatTreeState,
  type ChatTurnStatus,
} from './history.js';
import type { LiveStream } from './transcript.js';

export type AgentDiscussionRunner = (request: AgentDiscussionRequest) => Promise<void>;
export type ChatEndpoint = GatewayEndpoint | AgentDiscussionRunner;
export type DiscussionRoute = Pick<AgentDiscussionRequest, 'sourceSessionId' | 'sourceAttachment'>;

const MAX_OUTPUT_TOKENS = 8_192;
/** What earlier turns may cost in legacy/side-chat mode; the oldest go first. */
const CONTEXT_TOKENS = 48_000;
const IDLE_TIMEOUT_MS = 120_000;
/** What a summary of dropped turns may be; the turns it replaces were worth far more. */
const SUMMARY_TOKENS = 1_500;
/** Maximum redacted Wire snapshots retained per session on disk. */
const MAX_WIRE_FILES_PER_SESSION = 50;
/** A text file is sent inline up to this many characters; the rest is cut with a note. */
const TEXT_ATTACHMENT_CHARS = 200_000;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function safeWireSegment(value: string, field: string): string {
  if (!value || value.length > 200 || /[\0/\\]/.test(value) || value === '.' || value === '..') {
    throw new AppError('INVALID_INPUT', `Invalid ${field}`, 400);
  }
  return encodeURIComponent(value);
}

function wireDir(stateDir: string, sessionId: string): string {
  const root = resolve(stateDir, 'chat', 'wire');
  const dir = resolve(root, safeWireSegment(sessionId, 'sessionId'));
  if (!dir.startsWith(`${root}${sep}`)) throw new AppError('INVALID_INPUT', 'Invalid sessionId', 400);
  return dir;
}

function wireFile(stateDir: string, sessionId: string, assistantId: string): string {
  const dir = wireDir(stateDir, sessionId);
  const file = resolve(dir, `${safeWireSegment(assistantId, 'assistantId')}.json`);
  if (!file.startsWith(`${dir}${sep}`)) throw new AppError('INVALID_INPUT', 'Invalid assistantId', 400);
  return file;
}

export function saveWireRecord(stateDir: string, sessionId: string, wire: ModelChatWireRecord): void {
  const dir = wireDir(stateDir, sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = wireFile(stateDir, sessionId, wire.assistantId);
  let payload = JSON.stringify(wire);
  if (Buffer.byteLength(payload, 'utf8') > MODEL_CHAT_BUDGET.maxWireBytes) {
    const compact: ModelChatWireRecord = {
      ...wire,
      body: {
        ...(typeof wire.body.model === 'string' ? { model: wire.body.model } : {}),
        truncated: true,
      },
      truncated: true,
    };
    payload = JSON.stringify(compact);
  }
  writeFileSync(file, payload, { mode: 0o600 });
  try {
    const entries = readdirSync(dir)
      .filter(name => name.endsWith('.json'))
      .map(name => {
        const full = join(dir, name);
        let mtimeMs = 0;
        try { mtimeMs = statSync(full).mtimeMs; } catch { /* ignore */ }
        return { full, mtimeMs };
      });
    if (entries.length > MAX_WIRE_FILES_PER_SESSION) {
      entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const stale of entries.slice(MAX_WIRE_FILES_PER_SESSION)) {
        try { unlinkSync(stale.full); } catch { /* ignore */ }
      }
    }
  } catch { /* pruning is best-effort */ }
}

export function readWireRecord(stateDir: string, sessionId: string, assistantId: string): ModelChatWireRecord | undefined {
  let file: string;
  try { file = wireFile(stateDir, sessionId, assistantId); } catch { return undefined; }
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ModelChatWireRecord;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    return undefined;
  }
}

/**
 * The uploads of a turn as the model takes them: an image as an image, a PDF as a document where the
 * gateway reads one, anything that decodes as text inline. Anything else is refused before the turn
 * starts, so the reader is told rather than the file silently left out.
 */
export async function readChatAttachments(
  host: NativeBackendHost,
  ids: readonly string[],
  model: AuxiliaryModelRef | undefined,
): Promise<Array<{ attachment: ChatAttachment; part: ChatPart }>> {
  const protocol = model ? gatewayProtocol(model.backendId) : undefined;
  const files: Array<{ attachment: ChatAttachment; part: ChatPart }> = [];
  for (const id of ids) {
    const { attachment: stored, data } = await host.readAttachment(id);
    const attachment: ChatAttachment = {
      id: stored.id, name: stored.name, mimeType: stored.mimeType,
      ...(stored.width ? { width: stored.width } : {}), ...(stored.height ? { height: stored.height } : {}),
    };
    let part: ChatPart | undefined;
    if (IMAGE_TYPES.has(stored.mimeType)) part = { type: 'image', mimeType: stored.mimeType, data: data.toString('base64') };
    else if (stored.mimeType === 'application/pdf' || data.subarray(0, 5).toString('latin1') === '%PDF-') part = { type: 'pdf', name: stored.name, data: data.toString('base64') };
    else {
      const text = decodePreviewText(data);
      if (text !== undefined) {
        const clipped = text.length > TEXT_ATTACHMENT_CHARS ? `${text.slice(0, TEXT_ATTACHMENT_CHARS)}\n[cut at ${TEXT_ATTACHMENT_CHARS} characters]` : text;
        part = { type: 'text', text: `<file name="${stored.name.replace(/"/g, "'")}">\n${clipped}\n</file>` };
      }
    }
    if (!part) throw new AppError('CHAT_ATTACHMENT_UNSUPPORTED', `${stored.name} cannot be read by a model; attach an image, a PDF or a text file`, 400);
    if (!protocol && part.type !== 'text') throw new AppError('CHAT_ATTACHMENT_UNSUPPORTED', 'This side chat accepts text attachments', 400);
    if (protocol && !acceptsPart(protocol, part.type)) throw new AppError('CHAT_ATTACHMENT_UNSUPPORTED', `This model cannot read ${stored.name}; choose a Claude or Codex model for PDFs`, 400);
    files.push({ attachment, part });
  }
  return files;
}

export interface ChatAnswerRunnerDeps {
  stateDir: string;
  file: (sessionId: string) => string;
  gatewayProfiles: GatewayProfiles;
  fetchImpl?: typeof fetch;
  recordAuxiliaryCall?: AuxiliaryCallRecorder;
  resolveEndpoint: (model: AuxiliaryModelRef, discussion: boolean, signal?: AbortSignal) => Promise<ChatEndpoint>;
  scheduleDraft: (host: NativeBackendHost, sessionId: string) => void;
  emitTree: (sessionId: string, event: ModelChatStreamEvent) => void;
  removeLive: (sessionId: string, live: LiveStream) => void;
  status: (host: NativeBackendHost, session: Session) => NativeStatus;
  getTree: (sessionId: string, session?: Pick<Session, 'mode'>) => ModelChatTreeSnapshot;
  isDisposing: (sessionId: string) => boolean;
  lifetimeSignal: AbortSignal;
  summaries: Map<string, { abort: AbortController; done: Promise<void> }>;
}

export async function runChatModelAnswer(
  deps: ChatAnswerRunnerDeps,
  host: NativeBackendHost,
  sessionId: string,
  live: LiveStream,
  tree: ChatTreeState,
  text: string,
  chosen: (AuxiliaryModelRef & Partial<ChatModelRef>) | undefined,
  defaultSystemPrompt: string,
  parts: ChatPart[],
  contextOptions: { parentId?: string; rerunUserId?: string; extraSystemPrompt?: string },
  inherited: { endpoint: ChatEndpoint; route: DiscussionRoute } | undefined,
  isDiscussion: boolean,
): Promise<void> {
  const startedAt = Date.now();
  let result: ChatStreamResult | undefined, status: ChatTurnStatus = 'completed', error: string | undefined;
  let requiredAction: NativeStatus['requiredAction'];
  let system: string | undefined;
  let messages: Array<{ role: 'user' | 'assistant'; content: string; parts?: ChatPart[] }>;
  let dropped = 0;

  if (isDiscussion) {
    const fullSystem = [defaultSystemPrompt, contextOptions.extraSystemPrompt].filter(Boolean).join('\n\n');
    const legacyRecords = readRecords(deps.file(sessionId)).filter(r => r.id !== live.parentId);
    const legacy = contextOf(legacyRecords, text, Math.max(0, CONTEXT_TOKENS - estimateTokens(fullSystem)));
    dropped = legacy.dropped;
    system = legacy.summary ? `${fullSystem}\n\n<earlier_conversation>\n${legacy.summary}\n</earlier_conversation>` : fullSystem;
    messages = parts.length ? [...legacy.messages.slice(0, -1), { ...legacy.messages.at(-1)!, parts }] : legacy.messages;
  } else {
    const assembled = assembleContext(tree, {
      defaultSystemPrompt,
      ...(contextOptions.extraSystemPrompt ? { extraSystemPrompt: contextOptions.extraSystemPrompt } : {}),
      nextUserText: text,
      ...(parts.length ? { nextUserParts: parts } : {}),
      ...(contextOptions.parentId !== undefined ? { parentId: contextOptions.parentId } : {}),
      ...(contextOptions.rerunUserId !== undefined ? { rerunUserId: contextOptions.rerunUserId } : {}),
    });
    system = assembled.system;
    messages = assembled.messages;
    dropped = assembled.dropped;
  }

  const model = chosen;
  const config = tree.config;
  let endpoint: ChatEndpoint | undefined;
  let authMs = 0;
  let firstTextAt: number | undefined;
  let firstDeltaAt: number | undefined;
  let lastDeltaAt: number | undefined;
  let requestStartedAt = startedAt;
  let savedWire: ModelChatWireRecord | undefined;

  try {
    if (!model) throw new AppError('MODEL_PROVIDER_NOT_CONFIGURED', 'No model is available. Add a model provider with an API endpoint.', 409);
    const authStartedAt = Date.now();
    if (!isDiscussion && !inherited && !deps.gatewayProfiles(model.backendId).some(profile => profile.id === model.profileId)) {
      throw new AppError('MODEL_PROVIDER_NOT_CONFIGURED', 'This model provider is no longer configured. Check the model provider settings.', 409);
    }
    endpoint = inherited?.endpoint ?? await auxiliaryEndpoint(model, deps.gatewayProfiles, live.abort.signal);
    authMs = Math.max(0, Date.now() - authStartedAt);
    requestStartedAt = Date.now();
    const onDelta = (kind: 'text' | 'reasoning', piece: string) => {
      if (piece) {
        const now = Date.now();
        firstDeltaAt ??= now;
        lastDeltaAt = now;
        if (kind === 'text' && firstTextAt === undefined) firstTextAt = now;
      }
      if (kind === 'text') live.text += piece;
      else live.reasoning += piece;
      deps.scheduleDraft(host, sessionId);
      if (piece) {
        deps.emitTree(sessionId, { type: 'delta', assistantId: live.assistantId, parentId: live.parentId, kind, text: piece });
      }
    };

    const maxOutputTokens = isDiscussion ? MAX_OUTPUT_TOKENS : config.maxOutputTokens;
    const baseRequest = {
      messages,
      maxOutputTokens,
      idleTimeoutMs: IDLE_TIMEOUT_MS,
      signal: live.abort.signal,
      ...(system !== undefined ? { system } : {}),
    };

    if (typeof endpoint === 'function') {
      result = await runAgentDiscussion(endpoint, { ...baseRequest, system: system ?? '', ...inherited?.route, model: model.model, onDelta: piece => onDelta('text', piece) });
    } else {
      const effectiveEffort: ChatEffort | undefined = isDiscussion
        ? model.effort
        : (config.effort !== 'default' ? config.effort : model.effort);
      const effectiveSearch = !isDiscussion && Boolean(config.webSearch) && searches(model.backendId);
      const effectiveFast = (isDiscussion ? Boolean(model.fast) : Boolean(config.fast)) && fastens(model.backendId);
      const onWirePrepared = (wire: WirePreparedSnapshot) => {
        savedWire = {
          assistantId: live.assistantId,
          protocol: wire.protocol,
          endpoint: wire.endpoint,
          headers: wire.headers,
          body: wire.body,
          at: new Date().toISOString(),
          ...(wire.truncated ? { truncated: true } : {}),
        };
        try { saveWireRecord(deps.stateDir, sessionId, savedWire); } catch { /* wire persistence never fails an answer */ }
      };
      result = await streamChat({
        ...endpoint,
        ...baseRequest,
        onDelta,
        ...(effectiveSearch ? { search: true } : {}),
        ...(effectiveEffort ? { effort: effectiveEffort } : {}),
        ...(inherited && endpoint.protocol === 'anthropic' ? { adaptiveThinking: true } : {}),
        ...(!isDiscussion && config.thinkingBudget !== undefined ? { thinkingBudget: config.thinkingBudget } : {}),
        ...(!isDiscussion && config.temperature !== undefined ? { temperature: config.temperature } : {}),
        ...(!isDiscussion && config.topP !== undefined ? { topP: config.topP } : {}),
        ...(!isDiscussion && config.seed !== undefined ? { seed: config.seed } : {}),
        ...(!isDiscussion && config.stop?.length ? { stop: config.stop } : {}),
        ...(!isDiscussion && config.responseFormat ? { responseFormat: config.responseFormat } : {}),
        ...(!isDiscussion ? { promptCaching: config.promptCaching } : {}),
        ...(effectiveFast ? { fast: true } : {}),
        onWirePrepared,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
    }
  } catch (failure) {
    if (live.abort.signal.aborted) status = 'cancelled';
    else {
      status = 'failed';
      if (failure instanceof GatewayHttpError && (failure.status === 401 || failure.status === 403)) {
        error = 'The model provider refused access. Check the credentials and permissions for this model.';
        requiredAction = { reason: 'configuration', target: 'provider' };
      } else {
        if (failure instanceof AppError && failure.code === 'MODEL_PROVIDER_NOT_CONFIGURED') requiredAction = { reason: 'configuration', target: 'provider' };
        error = redactSensitiveText(failure instanceof Error ? failure.message : 'The model could not answer');
      }
    }
  }
  // An answer the output budget stopped reads as whole but is not; it stays, marked as what it is.
  if (result?.cutOff) { status = 'interrupted'; error = 'The answer reached the output limit and was cut off'; }
  const endedAt = Date.now();
  const ttftMs = firstTextAt !== undefined ? Math.max(0, firstTextAt - requestStartedAt) : null;
  const durationMs = Math.max(0, endedAt - requestStartedAt);
  const metrics: ModelChatMetrics = {
    ...(endpoint && typeof endpoint !== 'function' ? { protocol: endpoint.protocol } : {}),
    authMs,
    ttftMs,
    durationMs,
    ...(result?.inputTokens !== undefined ? { inputTokens: result.inputTokens } : {}),
    ...(result?.cacheReadTokens !== undefined ? { cacheReadTokens: result.cacheReadTokens } : {}),
    ...(result?.cacheWriteTokens !== undefined ? { cacheWriteTokens: result.cacheWriteTokens } : {}),
    ...(result?.outputTokens !== undefined ? { outputTokens: result.outputTokens } : {}),
    ...(result?.reasoningTokens !== undefined ? { reasoningTokens: result.reasoningTokens } : {}),
    ...(result?.stopReason ? { stopReason: result.stopReason } : {}),
  };
  if (savedWire) {
    savedWire = { ...savedWire, metrics };
    try { saveWireRecord(deps.stateDir, sessionId, savedWire); } catch { /* best-effort metrics update */ }
  }
  if (model && endpoint && status !== 'cancelled') {
    deps.recordAuxiliaryCall?.({
      kind: 'chat', preset: 'stream', source: 'live',
      backendId: model.backendId, profileId: model.profileId, model: model.model,
      transport: (typeof endpoint === 'function' || endpoint.executeComplete || endpoint.executeStreamChat) ? 'cli-process' : 'http',
      ...(typeof endpoint !== 'function' ? { protocol: endpoint.protocol } : {}),
      ok: status === 'completed',
      authMs,
      ttftMs,
      durationMs,
      inputTokens: result?.inputTokens ?? null,
      outputTokens: result?.outputTokens ?? null,
      reasoningTokens: result?.reasoningTokens ?? null,
      reasoningChars: (result?.reasoning ?? live.reasoning).length,
      thinkingDetected: (result?.reasoningTokens ?? 0) > 0 || Boolean((result?.reasoning ?? live.reasoning).length),
      streaming: true,
      ...(status === 'completed' ? {} : { errorCode: result?.cutOff ? 'CUT_OFF' : 'ERROR' }),
    });
  }
  const answer = result?.text ?? live.text, reasoning = result?.reasoning ?? live.reasoning;
  try {
    appendRecord(deps.file(sessionId), {
      kind: 'assistant',
      id: live.assistantId,
      parentId: live.parentId,
      turnId: live.turnId,
      runId: live.runId,
      at: new Date().toISOString(),
      text: answer,
      ...(reasoning ? { reasoning } : {}),
      status,
      ...(error ? { error } : {}),
      ...(requiredAction ? { requiredAction } : {}),
      ...(result?.model ?? model?.model ? { model: result?.model ?? model!.model } : {}),
      ...(live.modelSelection ? { modelSelection: live.modelSelection } : {}),
      ...(dropped ? { dropped } : {}),
      ...(live.compareGroupId ? { compareGroupId: live.compareGroupId } : {}),
      ...(savedWire ? { wireBlobRef: live.assistantId } : {}),
      metrics,
    });
  } catch (failure) {
    // The turn cannot be recorded as ended; the journal ends it so its run settles and the chat is free again.
    void host.transcript?.endTurn(sessionId, live.turnId, 'failed', new Date().toISOString(), failure instanceof Error ? failure.message : 'The answer could not be saved');
  } finally {
    deps.removeLive(sessionId, live);
  }
  if (answer || result) {
    const outputTokens = result?.outputTokens ?? estimatedTokens(answer + reasoning);
    const range = measuredWindow({
      streamStart: firstDeltaAt,
      streamEnd: lastDeltaAt,
      fallbackStart: requestStartedAt,
      outputTokens,
      now: endedAt,
    }) ?? { startedAt: requestStartedAt, endedAt, window: 'observed' as const };
    host.stats.recordUsage(sessionId, live.runId, {
      stepId: live.assistantId, ...(result?.model ?? model?.model ? { model: result?.model ?? model!.model } : {}),
      startedAt: range.startedAt, endedAt: range.endedAt, durationMs: Math.max(0, range.endedAt - range.startedAt),
      nativeMessageId: answerEventId(live.assistantId, 'text'),
      ...(result?.inputTokens !== undefined ? { inputTokens: result.inputTokens } : {}),
      outputTokens,
      tokenSource: result?.outputTokens !== undefined ? 'provider' : 'estimated', window: range.window,
    });
  }
  host.transcript?.wake(sessionId);
  let currentSession: Session | undefined;
  try {
    currentSession = host.getSession(sessionId);
    host.emit(sessionId, { type: 'status', status: deps.status(host, currentSession) });
  } catch { /* the conversation was deleted */ }
  deps.emitTree(sessionId, {
    type: 'turn_done',
    assistantId: live.assistantId,
    status,
    ...(error ? { error } : {}),
    snapshot: deps.getTree(sessionId, currentSession),
  });
  const latestTree = buildChatTree(readRecords(deps.file(sessionId)), MODEL_CHAT_DEFAULT_CONFIG);
  const shouldSummarize = dropped > 0
    && status === 'completed'
    && model
    && (isDiscussion || config.contextStrategy === 'summary')
    && !tree.summaryManual
    && !latestTree.summaryManual
    && !deps.isDisposing(sessionId)
    && !deps.lifetimeSignal.aborted
    && !deps.summaries.has(sessionId);
  if (shouldSummarize) {
    const abort = new AbortController();
    const budget = isDiscussion ? CONTEXT_TOKENS : config.contextBudget;
    const done = summarizeChatHistory(deps, sessionId, model, inherited?.route, budget, AbortSignal.any([abort.signal, deps.lifetimeSignal]))
      .catch(() => undefined).finally(() => deps.summaries.delete(sessionId));
    deps.summaries.set(sessionId, { abort, done });
  }
}

/**
 * Turns that no longer fit are condensed once, behind the answer, into a summary the next turns
 * start from; until it is written they are simply left out. The previous summary is folded in.
 */
async function summarizeChatHistory(
  deps: Pick<ChatAnswerRunnerDeps, 'file' | 'resolveEndpoint' | 'fetchImpl' | 'isDisposing'>,
  sessionId: string,
  model: AuxiliaryModelRef,
  route: DiscussionRoute | undefined,
  budget: number,
  signal: AbortSignal,
): Promise<void> {
  const file = deps.file(sessionId);
  const records = readRecords(file);
  const tree = buildChatTree(records, MODEL_CHAT_DEFAULT_CONFIG);
  if (tree.summaryManual) return;
  const fullPath = activePathOf(tree.nodes, tree.activeLeafId);
  const clearIdx = fullPath.findLastIndex(node => node.kind === 'clear');
  let relevantPath = fullPath.slice(clearIdx + 1);
  let existingSummary = '';
  if (tree.summary.trim() && tree.summaryUpTo) {
    const coveredIdx = relevantPath.findIndex(node => node.id === tree.summaryUpTo);
    if (coveredIdx >= 0) {
      existingSummary = tree.summary.trim();
      relevantPath = relevantPath.slice(coveredIdx + 1);
    }
  }
  const turns: Array<{ end: string; user: string; assistant: string }> = [];
  let pendingUser: Extract<ChatTreeNode, { kind: 'user' }> | undefined;
  for (const node of relevantPath) {
    if (node.kind === 'user') pendingUser = node;
    else if (node.kind === 'assistant') {
      if (pendingUser && node.text.trim()) {
        turns.push({ end: node.id, user: withAttachmentNames(pendingUser), assistant: node.text });
      }
      pendingUser = undefined;
    }
  }
  // Keep the newest half of the budget verbatim; everything older is condensed.
  let kept = 0, spent = 0;
  while (kept < turns.length) {
    const turn = turns[turns.length - 1 - kept]!;
    spent += estimatedTokens(turn.user) + estimatedTokens(turn.assistant);
    if (spent > budget / 2) break;
    kept += 1;
  }
  const older = turns.slice(0, turns.length - kept);
  if (!older.length) return;
  const transcript = older.map(turn => `User: ${turn.user}\n\nAssistant: ${turn.assistant}`).join('\n\n---\n\n');
  const endpoint = await deps.resolveEndpoint(model, Boolean(route), signal);
  const content = `${existingSummary ? `<summary_so_far>\n${existingSummary}\n</summary_so_far>\n\n` : ''}<conversation>\n${transcript.slice(-400_000)}\n</conversation>`;
  const system = historyCompactionPrompt(), maxOutputTokens = SUMMARY_TOKENS * 2;
  const result = typeof endpoint === 'function' ? await runAgentDiscussion(endpoint, {
    ...route, model: model.model, system, messages: [{ role: 'user', content }], maxOutputTokens,
    idleTimeoutMs: IDLE_TIMEOUT_MS, signal: AbortSignal.any([signal, AbortSignal.timeout(IDLE_TIMEOUT_MS)]), onDelta: () => {},
  }) : await complete({
    ...endpoint, system, maxOutputTokens, timeoutMs: IDLE_TIMEOUT_MS, content, signal,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
  signal.throwIfAborted();
  if (deps.isDisposing(sessionId)) return;
  const latest = buildChatTree(readRecords(file), MODEL_CHAT_DEFAULT_CONFIG);
  if (latest.summaryManual) return;
  const text = typeof result === 'string' ? result : result.cutOff ? '' : result.text;
  const clipped = text.trim().slice(0, MODEL_CHAT_BUDGET.maxSummaryChars);
  if (clipped) appendRecord(file, { kind: 'summary', id: randomUUID(), at: new Date().toISOString(), upTo: older.at(-1)!.end, text: clipped });
}
